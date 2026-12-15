import io
import json
import unittest
from contextlib import redirect_stdout, redirect_stderr

from settle import cli
from settle.background import (
    SHA256_TARGETS, plan_behind_the_scenes, simulate_disappearing, simulate_timeout,
)
from settle.behind import HUMAN_MESSAGE, check_human_payload
from settle.engine import SettlementEngine
from settle.executor import RealNetworkExecutor, RealNetworkDisabled
from settle.planner import (
    PlannerConfig, check_plan_integrity, check_timelock_safety,
)
from tests.helpers import det_config


def fork_row(rid=1, commitment="fork-abc123", status="pending"):
    return {"id": rid, "kind": "fork_settlement", "human_id": "human-removed",
            "payload": json.dumps({"commitment": commitment, "action": "delisted"}),
            "status": status, "created_at": 1700000000}


class BehindTheScenesSwapTests(unittest.TestCase):
    def engine_with_rows(self, rows):
        eng = SettlementEngine(det_config())
        eng.ingest_source_rows(rows)
        return eng

    def test_pending_fork_settlement_is_planned_into_every_sha256_target(self):
        eng = self.engine_with_rows([fork_row()])
        run = plan_behind_the_scenes(eng)
        self.assertEqual(len(run.plans), len(SHA256_TARGETS))
        gets = sorted(p.legs[1].asset for p in run.plans)
        self.assertEqual(gets, sorted(SHA256_TARGETS))
        for p in run.plans:
            self.assertEqual(p.kind, "settlement_swap")
            self.assertTrue(check_plan_integrity(p).ok, check_plan_integrity(p).problems)
            self.assertTrue(check_timelock_safety(p, now=eng.config.now).ok)
            self.assertGreater(p.legs[0].locktime, p.legs[1].locktime)

    def test_simulated_execution_completes_and_conserves(self):
        eng = self.engine_with_rows([fork_row()])
        run = plan_behind_the_scenes(eng)
        self.assertEqual(len(run.simulations), len(run.plans))
        for sim in run.simulations:
            self.assertTrue(sim.get("conserved"), sim)
            self.assertEqual(sim.get("claims"), 2, sim)
            self.assertEqual(sim.get("refunds"), 0, sim)
        op = run.operator_view()
        self.assertFalse(op["executed_on_real_network"])
        self.assertFalse(op["broadcast"])
        self.assertFalse(op["signed"])

    def test_human_view_is_only_the_out_of_sight_notice(self):
        eng = self.engine_with_rows([fork_row()])
        run = plan_behind_the_scenes(eng)
        self.assertEqual(run.human_view(), {"message": HUMAN_MESSAGE})
        check_human_payload(run.human_view())
        text = json.dumps(run.human_view()).lower()
        for word in ("swap", "token", "chain", "btc", "qwen", "ordinal", "inscription"):
            self.assertNotIn(word, text)

    def test_non_fork_rows_are_not_swapped(self):
        row = {"id": 2, "kind": "presale_hold", "human_id": "h-1",
               "payload": json.dumps({"kind": "presale_hold"}), "status": "pending",
               "created_at": 1700000000}
        eng = self.engine_with_rows([row])
        run = plan_behind_the_scenes(eng)
        self.assertEqual(run.plans, [])
        self.assertTrue(run.skipped)

    def test_real_network_executor_still_refused(self):
        eng = self.engine_with_rows([fork_row()])
        run = plan_behind_the_scenes(eng, simulate=False)
        with self.assertRaises(RealNetworkDisabled):
            eng.execute(run.plans[0], executor=RealNetworkExecutor())

    def test_cli_live_refuses_and_behind_is_simulated(self):
        err = io.StringIO()
        with redirect_stderr(err), redirect_stdout(io.StringIO()):
            self.assertEqual(cli.main(["--live", "--behind"]), 3)

    def test_expanded_sha256_targets_and_pair_rule(self):
        expected = {
            "BTC", "QWEN", "BCH", "BSV", "NMC", "PPC", "XEC",
            "LTC", "DOGE", "DASH", "QTUM", "DGB", "SYS", "FTC", "VIA",
        }
        self.assertEqual(set(SHA256_TARGETS), expected)
        self.assertEqual(len(SHA256_TARGETS), len(expected))
        eng = self.engine_with_rows([fork_row()])
        run = plan_behind_the_scenes(eng)
        self.assertEqual(len(run.plans), len(expected))
        by_target = {p.legs[1].asset: p for p in run.plans}
        self.assertEqual(set(by_target), expected)
        for target, plan in by_target.items():
            if target == "QWEN":
                self.assertEqual(plan.legs[0].asset, "BTC")
            else:
                self.assertEqual(plan.legs[0].asset, "QWEN")
            self.assertEqual(plan.legs[1].asset, target)
            self.assertEqual(plan.legs[1].chain, target.lower())
        # The delisted fork ticker never appears in a plan.
        delisted_forks = set(eng.ledger.delisted_tickers)
        for plan in run.plans:
            self.assertFalse(set(plan.assets()) & delisted_forks, plan.assets())

    def test_replay_is_idempotent_with_random_default_secrets(self):
        # Default PlannerConfig has no deterministic secret factory; replay must
        # still reuse stored plans rather than mint new ids/secrets.
        eng = SettlementEngine(PlannerConfig(now=1000))
        eng.ingest_source_rows([fork_row()])
        first = plan_behind_the_scenes(eng)
        stored_ids = sorted(eng.plans)
        second = plan_behind_the_scenes(eng)
        self.assertEqual([p.plan_id for p in first.plans],
                         [p.plan_id for p in second.plans])
        self.assertEqual(sorted(eng.plans), stored_ids)
        self.assertEqual(len(eng.plans), len(SHA256_TARGETS))
        self.assertEqual(len(set(stored_ids)), len(SHA256_TARGETS))
        self.assertEqual([p.secret for p in first.plans],
                         [p.secret for p in second.plans])

    def test_timeout_simulation_refunds_after_locktime_and_conserves(self):
        eng = self.engine_with_rows([fork_row()])
        run = plan_behind_the_scenes(eng)
        self.assertEqual(len(run.timeout_simulations), len(run.plans))
        for plan, sim in zip(run.plans, run.timeout_simulations):
            self.assertTrue(sim["ok"], sim)
            self.assertEqual(sim["claims"], 0, sim)
            self.assertEqual(sim["refunds"], 2, sim)
            self.assertTrue(sim["conserved"], sim)
            self.assertTrue(sim["honest_parties_safe"], sim)
            self.assertFalse(any(sim["locked_after"].values()), sim["locked_after"])
            legs = {leg.leg_id: leg for leg in plan.legs}
            for action in sim["actions"]:
                if action["action"] == "refund" and action["ok"]:
                    self.assertGreaterEqual(
                        action["time"], legs[action["leg_id"]].locktime
                    )
            # Every funder got back exactly its outgoing leg.
            for leg in plan.legs:
                self.assertEqual(sim["balances"][leg.chain][leg.from_party], leg.amount)
        # Public helper agrees with the per-plan timeout simulation.
        helper = simulate_timeout(run.plans[0], eng.config.now)
        self.assertEqual(helper["claims"], 0)
        self.assertEqual(helper["refunds"], 2)
        self.assertTrue(helper["conserved"])

    def test_disappearing_counterparty_refunds_and_no_honest_party_loses_both(self):
        eng = self.engine_with_rows([fork_row()])
        run = plan_behind_the_scenes(eng)
        self.assertTrue(run.disappearing_simulations)
        self.assertEqual(
            len(run.disappearing_simulations),
            len(run.plans) * 2 * 2,
        )
        seen_modes = set()
        for sim in run.disappearing_simulations:
            seen_modes.add(sim["absent_mode"])
            self.assertTrue(sim["ok"], sim)
            self.assertTrue(sim["conserved"], sim)
            self.assertTrue(sim["honest_parties_safe"], sim)
            self.assertGreaterEqual(sim["refunds"], 1, sim)
            if sim["absent_mode"] == "never_funds":
                self.assertEqual(sim["claims"], 0, sim)
        self.assertEqual(seen_modes, {"never_funds", "funds_then_silent"})
        plan = run.plans[0]
        party = plan.legs[1].from_party
        helper = simulate_disappearing(plan, eng.config.now, party, "never_funds")
        self.assertTrue(helper["conserved"])
        self.assertTrue(helper["honest_parties_safe"])
        self.assertEqual(helper["refunds"], 1)

    def test_delisted_target_is_skipped_and_never_planned(self):
        eng = self.engine_with_rows([fork_row()])
        eng.ingest({"id": "d-ltc", "kind": "fork_delisted",
                    "fork": "f-ltc", "ticker": "LTC"})
        run = plan_behind_the_scenes(eng, targets=("LTC", "BTC", "QWEN"))
        self.assertTrue(run.plans)
        for plan in run.plans:
            self.assertNotIn("LTC", plan.assets())
            for leg in plan.legs:
                self.assertNotEqual(leg.asset, "LTC")
        self.assertTrue(any(
            s.get("target") == "LTC" and "delisted" in s.get("reason", "")
            for s in run.skipped
        ))
        # The default target sweep also skips the delisted ticker.
        default_run = plan_behind_the_scenes(eng)
        self.assertEqual(len(default_run.plans), 2 * (len(SHA256_TARGETS) - 1))
        for plan in default_run.plans:
            self.assertNotIn("LTC", plan.assets())
        delisted = set(eng.ledger.delisted_tickers) | set(eng.book.delisted)
        for plan in default_run.plans:
            self.assertFalse(set(plan.assets()) & delisted, plan.assets())


if __name__ == "__main__":
    unittest.main()
