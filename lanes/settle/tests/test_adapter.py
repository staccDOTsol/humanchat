import contextlib
import hashlib
import io
import json
import os
import sqlite3
import tempfile
import unittest

from settle import (
    AdapterError, ConflictingReplayError, SettlementEngine, fork_ticker,
    parse_source_text,
)
from settle.cli import main as cli_main
from settle.htlc import sha256
from settle.parity import Price
from settle.planner import check_plan_integrity
from settle.schema import validate_row
from tests.helpers import det_config


COMMITMENT = "ab" * 32


def outbox_row(rid=1, kind="fork_settlement", human_id="human-removed",
               payload=None, status="pending", created_at=1000):
    if payload is None:
        payload = {"commitment": COMMITMENT, "action": "delisted"}
    if not isinstance(payload, str):
        payload = json.dumps(payload)
    return {
        "id": rid, "kind": kind, "human_id": human_id,
        "payload": payload, "status": status, "created_at": created_at,
    }


def ledger_row(rid=1, human_id="alice", delta=-25, kind="vouch_lock",
               ref="code-a", created_at=1000):
    return {
        "id": rid, "human_id": human_id, "delta": delta, "kind": kind,
        "ref": ref, "created_at": created_at,
    }


def quotes_for_ticker(ticker, mult=5):
    return [
        {"base": "QWEN", "quote": ticker, "bid": {"num": 2, "den": 1},
         "ask": {"num": 2, "den": 1}, "fee_bps": 30, "risk_bps": 10},
        {"base": ticker, "quote": "HF2", "bid": {"num": 3, "den": 1},
         "ask": {"num": 3, "den": 1}, "fee_bps": 30, "risk_bps": 10},
        {"base": "QWEN", "quote": "HF2", "bid": {"num": mult, "den": 1},
         "ask": {"num": mult, "den": 1}, "fee_bps": 30, "risk_bps": 10},
    ]


class RealOutboxAdapterTests(unittest.TestCase):
    def test_fork_settlement_delisted_maps_commitment_and_derived_ticker(self):
        row = outbox_row(7)
        adapted = validate_row(__import__("settle").adapt_row(row))
        self.assertEqual(adapted["id"], "outbox:7")
        self.assertEqual(adapted["kind"], "fork_delisted")
        self.assertEqual(adapted["fork"], COMMITMENT)
        self.assertEqual(adapted["ticker"], fork_ticker(COMMITMENT))
        self.assertEqual(adapted["ts"], 1000)
        self.assertRegex(adapted["ticker"], r"^[A-Z][A-Z0-9]{1,9}$")
        self.assertEqual(adapted["ticker"], "HF" + hashlib.sha256(COMMITMENT.encode()).hexdigest()[:8].upper())

    def test_fork_settlement_with_explicit_ticker(self):
        row = outbox_row(8, payload={"commitment": COMMITMENT, "action": "delisted", "ticker": "HF9"})
        adapted = validate_row(__import__("settle").adapt_row(row))
        self.assertEqual(adapted["ticker"], "HF9")
        self.assertEqual(adapted["fork"], COMMITMENT)

    def test_fork_settlement_other_action_is_ignored_intent(self):
        e = SettlementEngine(det_config(now=1000))
        row = outbox_row(9, payload={"commitment": COMMITMENT, "action": "minted"})
        res = e.ingest_source_row(row)
        self.assertTrue(res.applied)
        self.assertEqual(res.kind, "ignored_intent")
        self.assertIn("outbox:9", e.ledger.ignored_intents)
        self.assertEqual(e.plans, {})
        self.assertEqual(e.book.quotes, {})

    def test_presale_hold_and_cancelled_are_pending_intents_only(self):
        e = SettlementEngine(det_config(now=1000))
        before = json.dumps(e.ledger.snapshot(), sort_keys=True)
        held = e.ingest_source_row(outbox_row(
            1, kind="presale_hold", human_id="human-1",
            payload={"kind": "presale_hold"}, status="pending", created_at=1001,
        ))
        cancelled = e.ingest_source_row(outbox_row(
            2, kind="presale_hold", human_id="human-2",
            payload={"kind": "presale_hold"}, status="cancelled", created_at=1002,
        ))
        self.assertTrue(held.applied)
        self.assertEqual(held.kind, "presale_hold")
        self.assertTrue(cancelled.applied)
        self.assertEqual(cancelled.kind, "presale_cancel")
        snap = e.ledger.snapshot()
        self.assertEqual(snap["presale_intents"]["outbox:1"]["kind"], "presale_hold")
        self.assertEqual(snap["presale_intents"]["outbox:1"]["status"], "pending")
        self.assertEqual(snap["presale_intents"]["outbox:2"]["kind"], "presale_cancel")
        self.assertEqual(snap["presale_intents"]["outbox:2"]["status"], "pending")
        # No balance, holding, quote or plan was created.
        self.assertEqual(snap["free"], {})
        self.assertEqual(snap["locked"], {})
        self.assertEqual(snap["holdings"], {})
        self.assertEqual(snap["vouches"], {})
        self.assertEqual(e.plans, {})
        self.assertEqual(e.book.quotes, {})
        # Only the pending-intent bookkeeping changed.
        before_snap = json.loads(before)
        self.assertEqual(snap["free"], before_snap["free"])
        self.assertEqual(snap["total_slashed"], 0)
        self.assertTrue(all(i["status"] == "pending" for i in e.intents()))

    def test_unknown_outbox_kind_is_ignored_intent_not_swap(self):
        e = SettlementEngine(det_config(now=1000))
        row = outbox_row(3, kind="mystery_kind", human_id="human-x",
                         payload={"whatever": 1}, status="pending")
        res = e.ingest_source_row(row)
        self.assertTrue(res.applied)
        self.assertEqual(res.kind, "ignored_intent")
        self.assertIsNone(res.plan)
        entry = e.ledger.ignored_intents["outbox:3"]
        self.assertEqual(entry["source"], "outbox")
        self.assertEqual(entry["source_kind"], "mystery_kind")
        self.assertEqual(entry["status"], "pending")
        self.assertEqual(e.plans, {})
        self.assertEqual(e.book.quotes, {})
        self.assertEqual(e.ledger.free, {})
        self.assertEqual(e.ledger.locked, {})

    def test_delisting_via_fork_settlement_removes_quotes_and_plans(self):
        e = SettlementEngine(det_config(now=1000))
        ticker = fork_ticker(COMMITMENT)
        e.add_quotes(quotes_for_ticker(ticker))
        # A vouch holding in that fork and a prover-pay plan touching the fork
        # should also be wiped by the adapted delisting row.
        e.ingest({
            "id": "lock-1", "kind": "vouch_lock", "voucher": "alice",
            "newcomer": "bob", "fork": COMMITMENT, "ticker": ticker,
            "amount": 25, "ts": 900,
        })
        prover_plan = e.ingest({
            "id": "pp-1", "kind": "prover_pay", "prover": "p1",
            "asset": ticker, "amount": 100,
        }).plan
        cycle_plans = e.propose_cycles()
        self.assertTrue(cycle_plans)
        touching = [p.plan_id for p in e.plans.values() if p.touches(ticker)]
        self.assertIn(prover_plan.plan_id, touching)
        self.assertGreater(e.price(ticker).scaled(), 0)

        res = e.ingest_source_row(outbox_row(11))
        self.assertTrue(res.applied)
        self.assertEqual(res.kind, "fork_delisted")
        self.assertTrue(res.removed_quotes)
        self.assertTrue(set(touching).issubset(set(res.removed_plan_ids)))
        self.assertIn(ticker, e.ledger.delisted_tickers)
        self.assertIn(COMMITMENT, e.ledger.delisted_forks)
        for q in e.book.quotes.values():
            self.assertNotIn(ticker, (q.base, q.quote))
        for plan in e.plans.values():
            self.assertNotIn(ticker, plan.assets())
            self.assertTrue(check_plan_integrity(plan).ok)
            for leg in plan.legs:
                self.assertEqual(len(leg.secret_hash), 64)
        self.assertEqual(e.price(ticker), Price(0, 1))
        self.assertEqual(e.ledger.holding_of("alice", ticker), 0)
        self.assertEqual(e.ledger.locked_of("alice"), 0)
        self.assertEqual(e.propose_cycles(), [])
        # No swap plan was created by the adaptation itself.
        self.assertNotIn(prover_plan.plan_id, e.plans)


class RealLedgerAdapterTests(unittest.TestCase):
    def _ingest(self, rows, engine=None):
        e = engine or SettlementEngine(det_config(now=1000))
        for row in rows:
            e.ingest_source_row(row)
        return e

    def test_ledger_vouch_kinds_map_using_exact_source_deltas(self):
        rows = [
            ledger_row(1, "alice", -13, "vouch_lock", "code-a", 1001),
            ledger_row(2, "alice", 13, "vouch_expire", "code-a", 1002),
            ledger_row(3, "alice", -10, "chain_slash", "removed-human", 1003),
            ledger_row(4, "bob", -25, "vouch_lock", "code-b", 1004),
            ledger_row(5, "bob", 25, "vouch_unlock", "code-b", 1005),
            ledger_row(6, "bob", -25, "vouch_slash", "removed-human-2", 1006),
            ledger_row(7, "carol", -7, "vouch_lock", "code-c", 1007),
            ledger_row(8, "carol", 7, "vouch_cancel", "code-c", 1008),
        ]
        e = self._ingest(rows)
        self.assertEqual(e.ledger.locked_of("alice"), 0)
        self.assertEqual(e.ledger.free_of("alice"), 3)
        self.assertEqual(e.ledger.locked_of("bob"), 0)
        self.assertEqual(e.ledger.free_of("bob"), 0)
        self.assertEqual(e.ledger.locked_of("carol"), 0)
        self.assertEqual(e.ledger.free_of("carol"), 7)
        self.assertEqual(e.ledger.total_slashed, 35)
        vl = e.ledger.vouch_ledger
        self.assertEqual(vl["ledger:1"]["kind"], "vouch_lock")
        self.assertEqual(vl["ledger:1"]["bucket"], "vouch_lock")
        self.assertEqual(vl["ledger:1"]["delta"], -13)
        self.assertEqual(vl["ledger:2"]["kind"], "vouch_expire")
        self.assertEqual(vl["ledger:2"]["bucket"], "unlock")
        self.assertEqual(vl["ledger:2"]["delta"], 13)
        self.assertEqual(vl["ledger:3"]["kind"], "chain_slash")
        self.assertEqual(vl["ledger:3"]["bucket"], "slash")
        self.assertEqual(vl["ledger:3"]["delta"], -10)
        self.assertEqual(vl["ledger:5"]["bucket"], "unlock")
        self.assertEqual(vl["ledger:6"]["bucket"], "slash")
        self.assertEqual(vl["ledger:8"]["kind"], "vouch_cancel")
        self.assertEqual(vl["ledger:8"]["bucket"], "unlock")
        self.assertTrue(all(entry["status"] == "pending" for entry in vl.values()))
        # No swap plans were produced by ledger projection.
        self.assertEqual(e.plans, {})

    def test_ledger_non_settlement_and_unknown_kinds_are_ignored(self):
        rows = [
            ledger_row(1, "alice", 1000, "founder_standing", None, 1001),
            ledger_row(2, "alice", 3, "daily_earn", "2026-12-15", 1002),
            ledger_row(3, "alice", -5, "false_flag", "target", 1003),
            ledger_row(4, "alice", -99, "mystery_debit", "x", 1004),
        ]
        e = self._ingest(rows)
        for rid in (1, 2, 3, 4):
            entry = e.ledger.ignored_intents[f"ledger:{rid}"]
            self.assertEqual(entry["source"], "ledger")
            self.assertEqual(entry["status"], "pending")
        self.assertEqual(e.ledger.ignored_intents["ledger:4"]["source_kind"], "mystery_debit")
        # Balances are not invented from ignored rows.
        self.assertEqual(e.ledger.free_of("alice"), 0)
        self.assertEqual(e.ledger.locked_of("alice"), 0)
        self.assertEqual(e.ledger.total_slashed, 0)
        self.assertEqual(e.plans, {})

    def test_slash_without_prior_credit_never_invents_balance(self):
        e = self._ingest([ledger_row(1, "dave", -50, "vouch_slash", "removed", 1001)])
        self.assertEqual(e.ledger.free_of("dave"), 0)
        self.assertEqual(e.ledger.locked_of("dave"), 0)
        entry = e.ledger.vouch_ledger["ledger:1"]
        self.assertEqual(entry["uncovered"], 50)
        self.assertEqual(entry["delta"], -50)
        self.assertGreaterEqual(e.ledger.free_of("dave"), 0)
        self.assertGreaterEqual(e.ledger.locked_of("dave"), 0)


class ReplayAndSourceTests(unittest.TestCase):
    def test_idempotent_replay_and_conflicting_replay(self):
        e = SettlementEngine(det_config(now=1000))
        ob = outbox_row(1, kind="presale_hold", human_id="human-1",
                        payload={"kind": "presale_hold"}, status="pending")
        lr = ledger_row(1, "alice", -25, "vouch_lock", "code-a")
        e.ingest_source_row(ob)
        e.ingest_source_row(lr)
        # Same outbox id 1 and ledger id 1 coexist because ids are namespaced.
        self.assertIn("outbox:1", e.ledger.presale_intents)
        self.assertIn("ledger:1", e.ledger.vouch_ledger)
        snap = e.snapshot()
        replay_ob = e.ingest_source_row(ob)
        replay_lr = e.ingest_source_row(lr)
        self.assertFalse(replay_ob.applied)
        self.assertTrue(replay_ob.duplicate)
        self.assertFalse(replay_lr.applied)
        self.assertTrue(replay_lr.duplicate)
        self.assertEqual(e.snapshot(), snap)
        # Equivalent JSON payload with different key order is the same content.
        reordered = outbox_row(1, kind="presale_hold", human_id="human-1",
                               payload='{"kind": "presale_hold"}', status="pending")
        self.assertTrue(e.ingest_source_row(reordered).duplicate)
        self.assertEqual(e.snapshot(), snap)

        # Conflicting replay of same outbox id: status changed to cancelled.
        with self.assertRaises(ConflictingReplayError):
            e.ingest_source_row({**ob, "status": "cancelled"})
        self.assertEqual(e.snapshot(), snap)
        # Conflicting replay of same ledger id: delta changed.
        with self.assertRaises(ConflictingReplayError):
            e.ingest_source_row({**lr, "delta": -26})
        self.assertEqual(e.snapshot(), snap)
        # Same fork_settlement id with different commitment conflicts.
        fs = outbox_row(2)
        e.ingest_source_row(fs)
        snap2 = e.snapshot()
        with self.assertRaises(ConflictingReplayError):
            e.ingest_source_row(outbox_row(2, payload={
                "commitment": "cd" * 32, "action": "delisted",
            }))
        self.assertEqual(e.snapshot(), snap2)

    def test_json_array_jsonl_and_envelope_parsing(self):
        rows = [
            outbox_row(1, kind="presale_hold", human_id="human-1",
                       payload={"kind": "presale_hold"}),
            ledger_row(1, "alice", -25, "vouch_lock", "code-a"),
        ]
        # JSON array
        e1 = SettlementEngine(det_config(now=1000))
        e1.ingest_source_text(json.dumps(rows))
        # JSONL
        e2 = SettlementEngine(det_config(now=1000))
        e2.ingest_source_text("\n".join(json.dumps(r) for r in rows) + "\n")
        # Envelope
        e3 = SettlementEngine(det_config(now=1000))
        e3.ingest_source_text(json.dumps({
            "outbox": [rows[0]], "ledger": [rows[1]],
        }))
        self.assertEqual(e1.snapshot(), e2.snapshot())
        self.assertEqual(e1.snapshot(), e3.snapshot())
        self.assertEqual(len(e1.intents()), 2)

    def test_bad_rows_fail_without_changing_state(self):
        e = SettlementEngine(det_config(now=1000))
        e.ingest_source_row(ledger_row(1, "alice", -25, "vouch_lock", "code-a"))
        snap = e.snapshot()
        with self.assertRaises(AdapterError):
            e.ingest_source_row({"id": "not-an-int", "kind": "presale_hold",
                                 "human_id": "x", "payload": "{}",
                                 "status": "pending", "created_at": 1})
        with self.assertRaises(AdapterError):
            e.ingest_source_row(ledger_row(2, "alice", 5, "vouch_lock", "code-b"))
        with self.assertRaises(AdapterError):
            e.ingest_source_row(ledger_row(3, "alice", -5, "vouch_unlock", "code-c"))
        self.assertEqual(e.snapshot(), snap)
        self.assertEqual(parse_source_text(""), [])

    def test_sqlite_file_is_opened_read_only_and_ingests_both_tables(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "humanchat.sqlite")
            conn = sqlite3.connect(path)
            conn.executescript(
                """
                CREATE TABLE outbox (
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  kind TEXT NOT NULL,
                  human_id TEXT NOT NULL,
                  payload TEXT NOT NULL,
                  status TEXT NOT NULL DEFAULT 'pending',
                  created_at INTEGER NOT NULL
                );
                CREATE TABLE ledger (
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  human_id TEXT NOT NULL,
                  delta INTEGER NOT NULL,
                  kind TEXT NOT NULL,
                  ref TEXT,
                  created_at INTEGER NOT NULL
                );
                """
            )
            conn.execute(
                "INSERT INTO outbox(kind, human_id, payload, status, created_at) VALUES (?, ?, ?, ?, ?)",
                ("fork_settlement", "h-removed",
                 json.dumps({"commitment": COMMITMENT, "action": "delisted"}),
                 "pending", 1000),
            )
            conn.execute(
                "INSERT INTO outbox(kind, human_id, payload, status, created_at) VALUES (?, ?, ?, ?, ?)",
                ("presale_hold", "h-1", json.dumps({"kind": "presale_hold"}),
                 "pending", 1001),
            )
            conn.execute(
                "INSERT INTO outbox(kind, human_id, payload, status, created_at) VALUES (?, ?, ?, ?, ?)",
                ("presale_hold", "h-2", json.dumps({"kind": "presale_hold"}),
                 "cancelled", 1002),
            )
            conn.execute(
                "INSERT INTO outbox(kind, human_id, payload, status, created_at) VALUES (?, ?, ?, ?, ?)",
                ("mystery", "h-3", json.dumps({"x": 1}), "pending", 1003),
            )
            conn.execute(
                "INSERT INTO ledger(human_id, delta, kind, ref, created_at) VALUES (?, ?, ?, ?, ?)",
                ("alice", -25, "vouch_lock", "code-a", 1004),
            )
            conn.execute(
                "INSERT INTO ledger(human_id, delta, kind, ref, created_at) VALUES (?, ?, ?, ?, ?)",
                ("alice", 25, "vouch_expire", "code-a", 1005),
            )
            conn.execute(
                "INSERT INTO ledger(human_id, delta, kind, ref, created_at) VALUES (?, ?, ?, ?, ?)",
                ("alice", -10, "chain_slash", "removed", 1006),
            )
            conn.execute(
                "INSERT INTO ledger(human_id, delta, kind, ref, created_at) VALUES (?, ?, ?, ?, ?)",
                ("alice", 3, "daily_earn", "2026-12-15", 1007),
            )
            conn.commit()
            conn.close()
            with open(path, "rb") as fh:
                before = fh.read()
            os.chmod(path, 0o444)
            try:
                e = SettlementEngine(det_config(now=1000))
                results = e.ingest_sqlite(path)
                self.assertEqual(len(results), 8)
                self.assertTrue(all(r.status == "pending" for r in results))
                self.assertIn(COMMITMENT, e.ledger.delisted_forks)
                self.assertIn(fork_ticker(COMMITMENT), e.ledger.delisted_tickers)
                self.assertEqual(e.ledger.presale_intents["outbox:2"]["kind"], "presale_hold")
                self.assertEqual(e.ledger.presale_intents["outbox:3"]["kind"], "presale_cancel")
                self.assertEqual(e.ledger.ignored_intents["outbox:4"]["source_kind"], "mystery")
                self.assertEqual(e.ledger.ignored_intents["ledger:4"]["source_kind"], "daily_earn")
                self.assertEqual(e.ledger.free_of("alice"), 15)
                self.assertEqual(e.ledger.locked_of("alice"), 0)
                self.assertEqual(e.ledger.total_slashed, 10)
                self.assertEqual(len(e.intents()), 8)
                # Re-ingesting the same file is idempotent.
                snap = e.snapshot()
                again = e.ingest_sqlite(path)
                self.assertTrue(all(r.duplicate and not r.applied for r in again))
                self.assertEqual(e.snapshot(), snap)
            finally:
                os.chmod(path, 0o644)
            with open(path, "rb") as fh:
                after = fh.read()
            self.assertEqual(before, after)
            self.assertFalse(os.path.exists(path + "-wal"))

    def test_cli_source_file_defaults_to_dry_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = os.path.join(tmp, "source.json")
            rows = [
                outbox_row(1, kind="presale_hold", human_id="human-1",
                           payload={"kind": "presale_hold"}, status="cancelled"),
                ledger_row(1, "alice", -25, "vouch_lock", "code-a"),
            ]
            with open(source, "w") as fh:
                json.dump(rows, fh)
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli_main(["--source", source, "--now", "1000"])
            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())
            self.assertTrue(out["dry_run"])
            self.assertNotIn("simulations", out)
            self.assertIn("intents", out)
            self.assertTrue(all(i["status"] == "pending" for i in out["intents"]))
            self.assertTrue(all(r["status"] == "pending" for r in out["results"]))
            self.assertEqual(out["plans"], [])

    def test_live_is_still_refused_with_human_enable_message(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            rc = cli_main(["--live"])
        self.assertEqual(rc, 3)
        self.assertIn("a person has to enable it", err.getvalue())


if __name__ == "__main__":
    unittest.main()
