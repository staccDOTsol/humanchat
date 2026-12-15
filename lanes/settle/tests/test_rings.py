import unittest

from settle.ledger import Ledger
from settle.rings import detect_rings


def lock(l, rid, voucher, newcomer, ticker, fork=None):
    l.apply({"id": rid, "kind": "vouch_lock", "voucher": voucher, "newcomer": newcomer,
             "fork": fork or f"f-{newcomer}", "ticker": ticker, "amount": 25})


class RingTests(unittest.TestCase):
    def test_two_member_mutual_ring(self):
        l = Ledger()
        lock(l, "l1", "alice", "bob", "HB")
        lock(l, "l2", "bob", "alice", "HA")
        rings = detect_rings(l)
        self.assertEqual(len(rings), 1)
        r = rings[0]
        self.assertEqual(r.members, ("alice", "bob"))
        self.assertEqual(r.size, 2)
        self.assertTrue(r.mutual)
        self.assertEqual(r.cycles, (("alice", "bob"),))

    def test_three_member_cycle_and_complete_mutual(self):
        l = Ledger()
        lock(l, "l1", "alice", "bob", "HB")
        lock(l, "l2", "bob", "carol", "HC")
        lock(l, "l3", "carol", "alice", "HA")
        rings = detect_rings(l)
        self.assertEqual(len(rings), 1)
        r = rings[0]
        self.assertEqual(r.members, ("alice", "bob", "carol"))
        self.assertFalse(r.mutual)
        self.assertEqual(r.cycles, (("alice", "bob", "carol"),))

        l2 = Ledger()
        lock(l2, "l1", "alice", "bob", "HB")
        lock(l2, "l2", "bob", "carol", "HC")
        lock(l2, "l3", "carol", "alice", "HA")
        lock(l2, "l4", "alice", "carol", "HC")
        lock(l2, "l5", "bob", "alice", "HA")
        lock(l2, "l6", "carol", "bob", "HB")
        rings2 = detect_rings(l2)
        self.assertEqual(len(rings2), 1)
        self.assertTrue(rings2[0].mutual)
        self.assertEqual(rings2[0].size, 3)
        self.assertEqual(len(rings2[0].edges), 6)

    def test_no_ring_for_chain_or_single_edge(self):
        l = Ledger()
        lock(l, "l1", "alice", "bob", "HB")
        lock(l, "l2", "bob", "carol", "HC")
        lock(l, "l3", "carol", "dave", "HD")
        self.assertEqual(detect_rings(l), [])

    def test_ring_is_removed_by_unlock_keeps_holding(self):
        # Unlock frees stake but holding stays, so the ring remains flagged.
        l = Ledger()
        lock(l, "l1", "alice", "bob", "HB")
        lock(l, "l2", "bob", "alice", "HA")
        l.apply({"id": "u1", "kind": "unlock", "voucher": "alice", "newcomer": "bob",
                 "fork": "f-bob", "ticker": "HB", "amount": 25})
        self.assertEqual(len(detect_rings(l)), 1)

    def test_ring_removed_by_slash_and_delist(self):
        l = Ledger()
        lock(l, "l1", "alice", "bob", "HB")
        lock(l, "l2", "bob", "alice", "HA")
        l.apply({"id": "s1", "kind": "slash", "voucher": "alice", "newcomer": "bob",
                 "fork": "f-bob", "ticker": "HB", "amount": 25})
        self.assertEqual(detect_rings(l), [])

        l2 = Ledger()
        lock(l2, "l1", "alice", "bob", "HB")
        lock(l2, "l2", "bob", "alice", "HA")
        l2.apply({"id": "d1", "kind": "fork_delisted", "fork": "f-bob", "ticker": "HB"})
        self.assertEqual(detect_rings(l2), [])

    def test_max_members_and_multiple_rings(self):
        l = Ledger()
        # 4-cycle
        names = ["u1", "u2", "u3", "u4"]
        for i, a in enumerate(names):
            b = names[(i + 1) % 4]
            lock(l, f"l{i}", a, b, "H" + str(i))
        self.assertEqual(detect_rings(l, max_members=3), [])
        rings = detect_rings(l, max_members=4)
        self.assertEqual(len(rings), 1)
        self.assertEqual(rings[0].size, 4)
        # A separate 2-ring in the same graph
        lock(l, "x1", "x", "y", "HX")
        lock(l, "x2", "y", "x", "HY")
        rings = detect_rings(l, max_members=4)
        self.assertEqual([r.members for r in rings], [("x", "y"), ("u1", "u2", "u3", "u4")])
        with self.assertRaises(ValueError):
            detect_rings(l, max_members=1)

    def test_edges_override(self):
        rings = detect_rings(Ledger(), edges=[("a", "b", "HB"), ("b", "a", "HA"), ("b", "b", "HB")])
        self.assertEqual(len(rings), 1)
        self.assertEqual(rings[0].members, ("a", "b"))


if __name__ == "__main__":
    unittest.main()
