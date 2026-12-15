import copy
import unittest

from settle.ledger import ConflictingReplayError, Ledger, LedgerError


def lock_row(rid="l1", voucher="alice", newcomer="bob", fork="f-bob", ticker="HF1", amount=25, ts=1):
    return {"id": rid, "kind": "vouch_lock", "voucher": voucher, "newcomer": newcomer,
            "fork": fork, "ticker": ticker, "amount": amount, "ts": ts}


class LedgerTests(unittest.TestCase):
    def test_lock_unlock_keeps_holding(self):
        l = Ledger()
        r = l.apply(lock_row())
        self.assertTrue(r.applied)
        self.assertEqual(l.locked_of("alice"), 25)
        self.assertEqual(l.free_of("alice"), 0)
        self.assertEqual(l.holding_of("alice", "HF1"), 25)
        r = l.apply({"id": "u1", "kind": "unlock", "voucher": "alice", "newcomer": "bob",
                     "fork": "f-bob", "ticker": "HF1", "amount": 25})
        self.assertTrue(r.applied)
        self.assertEqual(l.locked_of("alice"), 0)
        self.assertEqual(l.free_of("alice"), 25)
        self.assertEqual(l.holding_of("alice", "HF1"), 25)

    def test_slash_locked_then_free(self):
        l = Ledger()
        l.apply(lock_row())
        l.apply({"id": "s1", "kind": "slash", "voucher": "alice", "newcomer": "bob",
                 "fork": "f-bob", "ticker": "HF1", "amount": 25})
        self.assertEqual(l.locked_of("alice"), 0)
        self.assertEqual(l.free_of("alice"), 0)
        self.assertEqual(l.holding_of("alice", "HF1"), 0)
        self.assertEqual(l.total_slashed, 25)

    def test_slash_after_unlock_takes_free_and_blocks_negative(self):
        l = Ledger()
        l.apply(lock_row())
        l.apply({"id": "u1", "kind": "unlock", "voucher": "alice", "newcomer": "bob",
                 "fork": "f-bob", "ticker": "HF1", "amount": 25})
        l.apply({"id": "s1", "kind": "slash", "voucher": "alice", "newcomer": "bob",
                 "fork": "f-bob", "ticker": "HF1", "amount": 25})
        self.assertEqual(l.free_of("alice"), 0)
        self.assertEqual(l.locked_of("alice"), 0)
        self.assertEqual(l.holding_of("alice", "HF1"), 0)
        # A different vouch with no free standing cannot be slashed -> no negative.
        l.apply(lock_row(rid="l2", newcomer="carol", fork="f-carol", ticker="HF2"))
        l.apply({"id": "u2", "kind": "unlock", "voucher": "alice", "newcomer": "carol",
                 "fork": "f-carol", "ticker": "HF2", "amount": 20})
        snap = l.snapshot()
        with self.assertRaises(LedgerError):
            l.apply({"id": "s2", "kind": "slash", "voucher": "alice", "newcomer": "carol",
                     "fork": "f-carol", "ticker": "HF2", "amount": 30})
        self.assertEqual(l.snapshot(), snap)
        self.assertGreaterEqual(l.free_of("alice"), 0)

    def test_partial_slash_does_not_strand_locked_stake(self):
        l = Ledger()
        l.apply(lock_row(amount=25))
        l.apply({"id": "s1", "kind": "slash", "voucher": "alice", "newcomer": "bob",
                 "fork": "f-bob", "ticker": "HF1", "amount": 10})
        self.assertEqual(l.locked_of("alice"), 15)
        self.assertEqual(l.holding_of("alice", "HF1"), 0)
        # Remaining locked stake can still be unlocked, and a second slash is a no-op.
        l.apply({"id": "u1", "kind": "unlock", "voucher": "alice", "newcomer": "bob",
                 "fork": "f-bob", "ticker": "HF1", "amount": 15})
        self.assertEqual(l.locked_of("alice"), 0)
        self.assertEqual(l.free_of("alice"), 15)
        l.apply({"id": "s2", "kind": "slash", "voucher": "alice", "newcomer": "bob",
                 "fork": "f-bob", "ticker": "HF1", "amount": 25})
        self.assertEqual(l.free_of("alice"), 15)

    def test_delist_wipes_holdings_and_forfeits_stake(self):
        l = Ledger()
        l.apply(lock_row("l1", "alice", "bob", "f-bob", "HF1", 25))
        l.apply(lock_row("l2", "carol", "bob", "f-bob", "HF1", 25))
        l.apply({"id": "u1", "kind": "unlock", "voucher": "carol", "newcomer": "bob",
                 "fork": "f-bob", "ticker": "HF1", "amount": 25})
        res = l.apply({"id": "d1", "kind": "fork_delisted", "fork": "f-bob", "ticker": "HF1"})
        self.assertTrue(res.applied)
        self.assertIn("fork_delisted", res.effects)
        self.assertEqual(l.holding_of("alice", "HF1"), 0)
        self.assertEqual(l.holding_of("carol", "HF1"), 0)
        self.assertEqual(l.total_holding("HF1"), 0)
        # alice had locked 25 -> forfeited; carol had unlocked -> loses 25 free.
        self.assertEqual(l.locked_of("alice"), 0)
        self.assertEqual(l.free_of("alice"), 0)
        self.assertEqual(l.locked_of("carol"), 0)
        self.assertEqual(l.free_of("carol"), 0)
        self.assertTrue(l.is_delisted("HF1"))
        # Future vouch for the delisted fork is refused.
        snap = l.snapshot()
        with self.assertRaises(LedgerError):
            l.apply(lock_row("l3", "dave", "eve", "f-bob", "HF1", 25))
        self.assertEqual(l.snapshot(), snap)

    def test_delist_then_slash_does_not_double_charge(self):
        l = Ledger()
        l.apply(lock_row("l1", "alice", "bob", "f-bob", "HF1", 25))
        l.apply({"id": "d1", "kind": "fork_delisted", "fork": "f-bob", "ticker": "HF1"})
        snap = l.snapshot()
        l.apply({"id": "s1", "kind": "slash", "voucher": "alice", "newcomer": "bob",
                 "fork": "f-bob", "ticker": "HF1", "amount": 25})
        self.assertEqual(l.free_of("alice"), 0)
        self.assertEqual(l.locked_of("alice"), 0)
        self.assertEqual(l.total_slashed, 25)
        self.assertEqual(l.holding_of("alice", "HF1"), 0)

    def test_replay_is_idempotent_and_conflict_raises(self):
        l = Ledger()
        rows = [
            lock_row("l1", "alice", "bob", "f-bob", "HF1", 25),
            {"id": "l2", "kind": "vouch_lock", "voucher": "bob", "newcomer": "carol",
             "fork": "f-carol", "ticker": "HF2", "amount": 25},
            {"id": "u1", "kind": "unlock", "voucher": "alice", "newcomer": "bob",
             "fork": "f-bob", "ticker": "HF1", "amount": 10},
            {"id": "s1", "kind": "slash", "voucher": "bob", "newcomer": "carol",
             "fork": "f-carol", "ticker": "HF2", "amount": 25},
            {"id": "p1", "kind": "prover_pay", "prover": "p", "asset": "QWEN", "amount": 7},
        ]
        for r in rows:
            self.assertTrue(l.apply(r).applied)
        snap = l.snapshot()
        for r in rows + list(reversed(rows)):
            res = l.apply(r)
            self.assertFalse(res.applied)
            self.assertTrue(res.duplicate)
            self.assertEqual(l.snapshot(), snap)
        with self.assertRaises(ConflictingReplayError):
            l.apply({**rows[0], "amount": 30})
        self.assertEqual(l.snapshot(), snap)

    def test_apply_is_atomic_on_failure(self):
        l = Ledger()
        l.apply(lock_row())
        snap = l.snapshot()
        for bad in [
            {"id": "u-bad", "kind": "unlock", "voucher": "alice", "newcomer": "bob",
             "fork": "f-bob", "ticker": "HF1", "amount": 30},
            {"id": "u-none", "kind": "unlock", "voucher": "zed", "newcomer": "bob",
             "fork": "f-bob", "ticker": "HF1", "amount": 25},
            lock_row("l-dup", "alice", "bob", "f-bob", "HF1", 25),
            lock_row("l-self", "alice", "alice", "f-a", "HF9", 25),
        ]:
            with self.subTest(bad=bad):
                with self.assertRaises(LedgerError):
                    l.apply(bad)
                self.assertEqual(l.snapshot(), snap)
        # The failed row id was not remembered: a later valid row may use it.
        ok = l.apply({"id": "u-bad", "kind": "unlock", "voucher": "alice", "newcomer": "bob",
                      "fork": "f-bob", "ticker": "HF1", "amount": 5})
        self.assertTrue(ok.applied)

    def test_prover_pay_rejected_for_delisted_asset(self):
        l = Ledger()
        l.apply({"id": "d1", "kind": "fork_delisted", "fork": "f-hf1", "ticker": "HF1"})
        snap = l.snapshot()
        with self.assertRaises(LedgerError):
            l.apply({"id": "p1", "kind": "prover_pay", "prover": "p", "asset": "HF1", "amount": 1})
        self.assertEqual(l.snapshot(), snap)
        res = l.apply({"id": "p2", "kind": "prover_pay", "prover": "p", "asset": "QWEN", "amount": 1})
        self.assertEqual(res.plan_request["asset"], "QWEN")


if __name__ == "__main__":
    unittest.main()
