import io
import json
import unittest
from contextlib import redirect_stdout, redirect_stderr

from settle import cli
from settle.background import SHA256_TARGETS, plan_behind_the_scenes
from settle.behind import HUMAN_MESSAGE, check_human_payload
from settle.engine import SettlementEngine
from settle.executor import RealNetworkExecutor, RealNetworkDisabled
from settle.planner import check_plan_integrity, check_timelock_safety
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


if __name__ == "__main__":
    unittest.main()
