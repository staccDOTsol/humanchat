import contextlib
import io
import os
import subprocess
import sys
import unittest

from settle import (
    ConflictingReplayError, HUMAN_MESSAGE, SettlementEngine, human_projection,
)
from settle.cli import main as cli_main
from tests.helpers import det_config


def ledger_row(rid, human_id, delta, kind="founder_standing", ref=None, created_at=1000):
    return {
        "id": rid, "human_id": human_id, "delta": delta, "kind": kind,
        "ref": ref, "created_at": created_at,
    }


class StandingRankPowerTests(unittest.TestCase):
    def setUp(self):
        self.engine = SettlementEngine(det_config(now=1000))

    def ingest(self, *rows):
        return [self.engine.ingest_source_row(row) for row in rows]

    def snap(self):
        return self.engine.ledger.snapshot()

    def test_founder_standing_and_daily_earn_update_standing_and_power(self):
        self.ingest(
            ledger_row(1, "alice", 1000, "founder_standing"),
            ledger_row(2, "alice", 3, "daily_earn", "2026-12-15"),
        )
        snap = self.snap()
        self.assertEqual(snap["standing"]["alice"], 1003)
        self.assertEqual(snap["power"]["alice"], 40)  # floor(1003 / 25)
        self.assertEqual(self.engine.ledger.standing_of("alice"), 1003)
        self.assertEqual(self.engine.ledger.power_of("alice"), 40)
        self.assertEqual(self.engine.plans, {})
        self.assertEqual(self.engine.book.quotes, {})

    def test_false_flag_lowers_standing_and_power(self):
        self.ingest(
            ledger_row(1, "alice", 100, "founder_standing"),
            ledger_row(2, "alice", -5, "false_flag", "target"),
        )
        snap = self.snap()
        self.assertEqual(snap["standing"]["alice"], 95)
        self.assertEqual(snap["power"]["alice"], 3)  # floor(95 / 25)

    def test_vouch_lock_lowers_available_standing(self):
        self.ingest(
            ledger_row(1, "alice", 100, "founder_standing"),
            ledger_row(2, "alice", -25, "vouch_lock", "code-a"),
        )
        snap = self.snap()
        self.assertEqual(snap["standing"]["alice"], 75)
        self.assertEqual(snap["power"]["alice"], 3)
        self.assertEqual(self.engine.ledger.locked_of("alice"), 25)
        # Unlock and slash deltas also reconstruct the standing sum.
        self.ingest(
            ledger_row(3, "alice", 25, "vouch_unlock", "code-a"),
            ledger_row(4, "alice", -10, "chain_slash", "removed"),
        )
        self.assertEqual(self.snap()["standing"]["alice"], 90)
        self.assertEqual(self.snap()["power"]["alice"], 3)

    def test_equal_standings_share_rank_and_next_rank_skips(self):
        self.ingest(
            ledger_row(1, "alice", 100, "founder_standing"),
            ledger_row(2, "bob", 50, "founder_standing"),
            ledger_row(3, "carol", 50, "founder_standing"),
            ledger_row(4, "dave", 25, "founder_standing"),
            ledger_row(5, "zero", 0, "daily_earn"),
        )
        snap = self.snap()
        self.assertEqual(snap["rank"], {
            "alice": 1, "bob": 2, "carol": 2, "dave": 4, "zero": 5,
        })
        self.assertIn("zero", snap["standing"])
        self.assertEqual(snap["standing"]["zero"], 0)

    def test_ranks_update_after_a_later_row(self):
        self.ingest(
            ledger_row(1, "alice", 100, "founder_standing"),
            ledger_row(2, "bob", 50, "founder_standing"),
            ledger_row(3, "carol", 50, "founder_standing"),
            ledger_row(4, "dave", 25, "founder_standing"),
        )
        self.assertEqual(self.snap()["rank"]["dave"], 4)
        self.ingest(ledger_row(5, "dave", 10, "daily_earn"))
        snap = self.snap()
        self.assertEqual(snap["standing"]["dave"], 35)
        self.assertEqual(snap["rank"], {
            "alice": 1, "bob": 2, "carol": 2, "dave": 4,
        })
        self.ingest(ledger_row(6, "dave", 30, "daily_earn"))
        snap = self.snap()
        self.assertEqual(snap["standing"]["dave"], 65)
        self.assertEqual(snap["rank"], {
            "alice": 1, "dave": 2, "bob": 3, "carol": 3,
        })
        self.assertEqual(snap["power"]["dave"], 2)  # floor(65 / 25)

    def test_replay_does_not_double_count_and_conflict_leaves_standing_unchanged(self):
        row = ledger_row(1, "alice", 100, "founder_standing")
        self.ingest(row)
        snap = self.snap()
        replay = self.engine.ingest_source_row(dict(row))
        self.assertFalse(replay.applied)
        self.assertTrue(replay.duplicate)
        self.assertEqual(self.snap(), snap)
        self.assertEqual(self.snap()["standing"]["alice"], 100)
        with self.assertRaises(ConflictingReplayError):
            self.engine.ingest_source_row({**row, "delta": 200})
        self.assertEqual(self.snap(), snap)
        self.assertEqual(self.snap()["standing"]["alice"], 100)

    def test_power_is_floor_standing_over_25_and_never_negative(self):
        self.ingest(
            ledger_row(1, "a", 74, "founder_standing"),
            ledger_row(2, "b", 25, "founder_standing"),
            ledger_row(3, "c", 24, "founder_standing"),
            ledger_row(4, "d", 0, "founder_standing"),
            ledger_row(5, "e", -50, "chain_slash", "removed"),
        )
        snap = self.snap()
        self.assertEqual(snap["power"], {"a": 2, "b": 1, "c": 0, "d": 0, "e": 0})
        self.assertEqual(snap["standing"]["e"], -50)
        self.assertTrue(all(p >= 0 for p in snap["power"].values()))

    def test_other_integer_ledger_deltas_count_and_do_not_create_swaps(self):
        self.ingest(
            ledger_row(1, "alice", 42, "mystery_credit", "x"),
            ledger_row(2, "alice", -2, "mystery_debit", "y"),
        )
        snap = self.snap()
        self.assertEqual(snap["standing"]["alice"], 40)
        self.assertEqual(snap["rank"]["alice"], 1)
        self.assertEqual(snap["power"]["alice"], 1)
        self.assertIn("ledger:1", self.engine.ledger.ignored_intents)
        self.assertEqual(self.engine.plans, {})
        self.assertEqual(self.engine.book.quotes, {})
        self.assertTrue(all(i["status"] == "pending" for i in self.engine.intents()))

    def test_synthetic_outbox_vouch_does_not_double_count_real_ledger_vouch(self):
        self.ingest(
            ledger_row(1, "alice", 100, "founder_standing"),
            ledger_row(2, "alice", -25, "vouch_lock", "code-a"),
        )
        self.assertEqual(self.snap()["standing"]["alice"], 75)
        # Internal synthetic outbox lock for the same vouch: tracks locked/free
        # stake but must not subtract 25 from the real-ledger standing again.
        self.engine.ingest({
            "id": "outbox-lock-1", "kind": "vouch_lock", "voucher": "alice",
            "newcomer": "bob", "fork": "f-bob", "ticker": "HF1",
            "amount": 25, "ts": 1001,
        })
        snap = self.snap()
        self.assertEqual(snap["standing"]["alice"], 75)
        self.assertEqual(snap["power"]["alice"], 3)

    def test_human_projection_unchanged_after_standing_updates(self):
        self.ingest(
            ledger_row(1, "alice", 1000, "founder_standing"),
            ledger_row(2, "alice", 3, "daily_earn"),
            ledger_row(3, "bob", -5, "false_flag"),
        )
        snapshot = self.snap()
        self.assertIn("standing", snapshot)
        self.assertIn("rank", snapshot)
        self.assertIn("power", snapshot)
        projection = human_projection(snapshot)
        self.assertEqual(projection, {"message": HUMAN_MESSAGE})
        self.assertEqual(projection, {"message": "Settlement is handled out of sight."})

    def test_live_still_exits_3(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            rc = cli_main(["--live"])
        self.assertEqual(rc, 3)
        self.assertIn("a person has to enable it", err.getvalue())
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        proc = subprocess.run(
            [sys.executable, "-m", "settle", "--live"],
            cwd=root, capture_output=True, text=True,
        )
        self.assertEqual(proc.returncode, 3)


if __name__ == "__main__":
    unittest.main()
