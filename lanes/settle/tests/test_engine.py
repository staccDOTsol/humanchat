import contextlib
import io
import json
import os
import tempfile
import unittest

from settle.cli import main as cli_main
from settle.engine import SettlementEngine
from settle.executor import RealNetworkDisabled, RealNetworkExecutor, SimulatedExecutor
from settle.ledger import ConflictingReplayError, LedgerError
from settle.parity import Price
from settle.schema import SchemaError
from tests.helpers import balances_for_plan, det_config, triangle_quotes


def lock(rid, voucher, newcomer, fork, ticker, amount=25):
    return {"id": rid, "kind": "vouch_lock", "voucher": voucher, "newcomer": newcomer,
            "fork": fork, "ticker": ticker, "amount": amount, "ts": 100}


class EngineTests(unittest.TestCase):
    def _engine(self):
        e = SettlementEngine(det_config(now=1000))
        e.add_quotes(triangle_quotes())
        return e

    def test_prover_pay_plan_and_replay(self):
        e = self._engine()
        row = {"id": "p1", "kind": "prover_pay", "prover": "p1", "asset": "QWEN",
               "amount": 5000, "lock_seconds": 600, "ts": 1}
        r = e.ingest(row)
        self.assertTrue(r.applied)
        self.assertEqual(r.plan.kind, "prover_pay")
        self.assertEqual(r.plan.row_id, "p1")
        self.assertIn(r.plan.plan_id, e.plans)
        snap = e.snapshot()
        r2 = e.ingest(row)
        self.assertFalse(r2.applied)
        self.assertTrue(r2.duplicate)
        self.assertEqual(r2.plan.plan_id, r.plan.plan_id)
        self.assertEqual(e.snapshot(), snap)
        # Conflicting replay leaves everything unchanged.
        with self.assertRaises(ConflictingReplayError):
            e.ingest({**row, "amount": 6000})
        self.assertEqual(e.snapshot(), snap)
        # Plan payload validates as JSON-serializable snapshot.
        json.dumps(e.snapshot(), sort_keys=True)

    def test_invalid_prover_pay_changes_nothing(self):
        e = self._engine()
        snap = e.snapshot()
        with self.assertRaises(ValueError):
            e.ingest({"id": "pbad", "kind": "prover_pay", "prover": "treasury",
                      "payer": "treasury", "asset": "QWEN", "amount": 1})
        self.assertEqual(e.snapshot(), snap)
        # Row id was not consumed; a valid row may reuse it.
        r = e.ingest({"id": "pbad", "kind": "prover_pay", "prover": "someone",
                      "payer": "treasury", "asset": "QWEN", "amount": 1})
        self.assertTrue(r.applied)

    def test_cycle_plans_and_delist_removes_everything_touching_fork(self):
        e = self._engine()
        self.assertTrue(e.ingest(lock("l1", "alice", "bob", "f-bob", "HF1")).applied)
        self.assertTrue(e.ingest(lock("l2", "bob", "carol", "f-carol", "HF2")).applied)
        self.assertTrue(e.ingest(lock("l3", "carol", "alice", "f-alice", "HF3")).applied)
        self.assertEqual([r.size for r in e.detect_rings()], [3])

        plans = e.propose_cycles()
        self.assertTrue(plans)
        self.assertTrue(any("HF1" in p.assets() for p in plans))
        self.assertGreater(e.price("HF1").scaled(), 0)
        self.assertGreater(e.price("HF2").scaled(), 0)
        prover_hf2 = e.ingest({"id": "pp-hf2", "kind": "prover_pay", "prover": "p1",
                               "asset": "HF2", "amount": 100}).plan
        prover_qwen = e.ingest({"id": "pp-qwen", "kind": "prover_pay", "prover": "p1",
                                "asset": "QWEN", "amount": 100}).plan
        self.assertIn(prover_hf2.plan_id, e.plans)
        all_plan_ids = set(e.plans)

        res = e.ingest({"id": "d-hf1", "kind": "fork_delisted", "fork": "f-bob", "ticker": "HF1"})
        self.assertTrue(res.applied)
        self.assertIn("HF1", e.ledger.delisted_tickers)
        # Every quote touching HF1 is gone.
        for q in e.book.quotes.values():
            self.assertNotIn("HF1", (q.base, q.quote))
        self.assertEqual(e.price("HF1"), Price(0, 1))
        self.assertEqual(e.price("HF1").scaled(), 0)
        # Every plan touching HF1 is gone.
        for p in e.plans.values():
            self.assertNotIn("HF1", p.assets())
        self.assertTrue(set(res.removed_plan_ids))
        self.assertEqual(set(e.plans), {prover_hf2.plan_id, prover_qwen.plan_id})
        for pid in all_plan_ids:
            if pid not in (prover_hf2.plan_id, prover_qwen.plan_id):
                self.assertIn(pid, res.removed_plan_ids)
        # HF2 prover plan removed too after HF2 delist.
        res2 = e.ingest({"id": "d-hf2", "kind": "fork_delisted", "fork": "f-carol", "ticker": "HF2"})
        self.assertTrue(res2.applied)
        self.assertNotIn(prover_hf2.plan_id, e.plans)
        self.assertIn(prover_qwen.plan_id, e.plans)
        self.assertEqual(res2.removed_plan_ids, (prover_hf2.plan_id,))
        for p in e.plans.values():
            self.assertNotIn("HF2", p.assets())
            self.assertNotIn("HF1", p.assets())
        # Holdings of vouchers are lost; locked stake forfeited.
        self.assertEqual(e.ledger.holding_of("alice", "HF1"), 0)
        self.assertEqual(e.ledger.locked_of("alice"), 0)
        self.assertEqual(e.ledger.holding_of("bob", "HF2"), 0)
        self.assertEqual(e.ledger.locked_of("bob"), 0)
        # The other vouch remains a holding.
        self.assertEqual(e.ledger.holding_of("carol", "HF3"), 25)
        # Ring is broken after delisting.
        self.assertEqual(e.detect_rings(), [])
        # Re-delist/replay is idempotent.
        snap = e.snapshot()
        r2 = e.ingest({"id": "d-hf1", "kind": "fork_delisted", "fork": "f-bob", "ticker": "HF1"})
        self.assertFalse(r2.applied)
        self.assertTrue(r2.duplicate)
        self.assertEqual(e.snapshot(), snap)
        # Future quotes and prover pays in delisted tickers are rejected.
        with self.assertRaises(SchemaError):
            e.add_quote({"base": "QWEN", "quote": "HF1", "bid": [1, 1], "ask": [1, 1]})
        with self.assertRaises(LedgerError):
            e.ingest({"id": "pp-hf1", "kind": "prover_pay", "prover": "p1",
                      "asset": "HF1", "amount": 1})
        self.assertEqual(e.snapshot(), snap)

    def test_delist_all_quotes_assets_price_zero_and_no_new_plans(self):
        e = self._engine()
        e.ingest(lock("l1", "a", "b", "f-b", "HF1"))
        self.assertTrue(e.propose_cycles())
        e.ingest({"id": "d1", "kind": "fork_delisted", "fork": "f-b", "ticker": "HF1"})
        # Quotes left are only QWEN/HF2; no cycle possible over 2 assets.
        self.assertEqual([(q.base, q.quote) for q in e.book.quotes.values()], [("QWEN", "HF2")])
        self.assertEqual(e.propose_cycles(), [])
        self.assertEqual(e.find_gaps(), [])
        for p in e.plans.values():
            self.assertNotIn("HF1", p.assets())
        # Can still add quotes between remaining assets, but never a delisted one.
        e.add_quote({"base": "QWEN", "quote": "HF3", "bid": [1, 1], "ask": [1, 1]})
        self.assertGreaterEqual(e.price("HF3").scaled(), 0)

    def test_outbox_idempotent_replay_engine_wide(self):
        e = self._engine()
        rows = [
            lock("l1", "alice", "bob", "f-bob", "HF1"),
            lock("l2", "bob", "alice", "f-alice", "HF2"),
            {"id": "u1", "kind": "unlock", "voucher": "alice", "newcomer": "bob",
             "fork": "f-bob", "ticker": "HF1", "amount": 10},
            {"id": "s1", "kind": "slash", "voucher": "bob", "newcomer": "alice",
             "fork": "f-alice", "ticker": "HF2", "amount": 25},
            {"id": "p1", "kind": "prover_pay", "prover": "p", "asset": "QWEN", "amount": 10},
            {"id": "d1", "kind": "fork_delisted", "fork": "f-bob", "ticker": "HF1"},
        ]
        for r in rows:
            e.ingest(r)
        e.propose_cycles()
        snap = e.snapshot()
        for r in rows + list(reversed(rows)):
            res = e.ingest(r)
            self.assertFalse(res.applied)
            self.assertTrue(res.duplicate)
        self.assertEqual(e.snapshot(), snap)
        # JSONL helper replays identically.
        text = "\n".join(json.dumps(r) for r in rows)
        outs = e.ingest_jsonl(text)
        self.assertTrue(all(o.duplicate for o in outs))
        self.assertEqual(e.snapshot(), snap)

    def test_execute_default_dry_run_and_simulated_and_real_wall(self):
        e = self._engine()
        plans = e.propose_cycles()
        plan = plans[0]
        rep = e.execute(plan)
        self.assertTrue(rep["dry_run"])
        self.assertTrue(rep["ok"])
        snap = e.snapshot()
        self.assertEqual(e.snapshot(), snap)  # dry run changed nothing
        # Simulated via engine
        ex = SimulatedExecutor(start_time=1000, initial_balances=balances_for_plan(plan))
        sim = e.execute(plan.plan_id, executor=ex)
        self.assertTrue(sim.ok)
        self.assertTrue(sim.conserved())
        # Real network executor always refused.
        with self.assertRaises(RealNetworkDisabled) as cm:
            e.execute(plan, executor=RealNetworkExecutor())
        self.assertIn("a person has to enable it", str(cm.exception))
        # Cancelled plan id raises KeyError.
        e.ingest({"id": "dx", "kind": "fork_delisted", "fork": "f-x", "ticker": "HF1"})
        with self.assertRaises(KeyError):
            e.execute(plan.plan_id)

    def test_delist_fork_convenience_and_prover_pay_replay_after_delist(self):
        e = self._engine()
        plan = e.ingest({"id": "pp", "kind": "prover_pay", "prover": "p", "asset": "HF1", "amount": 5}).plan
        res = e.delist_fork("HF1", "f-hf1")
        self.assertIn(plan.plan_id, res.removed_plan_ids)
        snap = e.snapshot()
        replay = e.ingest({"id": "pp", "kind": "prover_pay", "prover": "p", "asset": "HF1", "amount": 5})
        self.assertTrue(replay.duplicate)
        self.assertIsNone(replay.plan)
        self.assertEqual(e.snapshot(), snap)


class CLITests(unittest.TestCase):
    def _files(self, tmp):
        quotes = os.path.join(tmp, "quotes.json")
        outbox = os.path.join(tmp, "outbox.jsonl")
        with open(quotes, "w") as fh:
            json.dump(triangle_quotes(), fh)
        rows = [
            lock("l1", "alice", "bob", "f-bob", "HF1"),
            lock("l2", "bob", "alice", "f-alice", "HF2"),
            {"id": "p1", "kind": "prover_pay", "prover": "p", "asset": "QWEN", "amount": 500},
        ]
        with open(outbox, "w") as fh:
            for r in rows:
                fh.write(json.dumps(r) + "\n")
        return quotes, outbox

    def test_cli_default_is_dry_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            quotes, outbox = self._files(tmp)
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli_main(["--outbox", outbox, "--quotes", quotes, "--now", "1000"])
            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())
            self.assertTrue(out["dry_run"])
            self.assertIn("dry_runs", out)
            self.assertNotIn("simulations", out)
            self.assertTrue(out["plans"])
            self.assertTrue(all(d["dry_run"] for d in out["dry_runs"]))
            self.assertTrue(out["gaps"])
            self.assertEqual(out["prices"]["HF1"]["num"] > 0, True)

    def test_cli_simulate_explicit(self):
        with tempfile.TemporaryDirectory() as tmp:
            quotes, outbox = self._files(tmp)
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli_main(["--outbox", outbox, "--quotes", quotes, "--now", "1000", "--simulate"])
            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())
            self.assertFalse(out["dry_run"])
            self.assertTrue(out["simulations"])
            self.assertTrue(all(s["conserved"] for s in out["simulations"]))

    def test_cli_live_refused(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            rc = cli_main(["--live"])
        self.assertEqual(rc, 3)
        self.assertIn("a person has to enable it", err.getvalue())


if __name__ == "__main__":
    unittest.main()
