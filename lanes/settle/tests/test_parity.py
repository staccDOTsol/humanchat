import copy
import unittest

from settle.htlc import secret_for
from settle.parity import CrossPairGap, Edge, Gap, OrderBook, Price, Quote
from settle.schema import SchemaError


class QuoteTests(unittest.TestCase):
    def test_quote_validation(self):
        q = Quote.from_dict({"pair": ["A1", "B2"], "bid": [2, 1], "ask": [3, 1],
                             "fee_bps": 10, "risk_bps": 5})
        self.assertEqual((q.base, q.quote), ("A1", "B2"))
        self.assertEqual(q.mid(), (5, 2))
        for bad in [
            {"base": "A1", "quote": "A1", "bid": [1, 1], "ask": [1, 1]},
            {"base": "A1", "quote": "B2", "bid": [0, 1], "ask": [1, 1]},
            {"base": "A1", "quote": "B2", "bid": [3, 1], "ask": [2, 1]},  # crossed
            {"base": "A1", "quote": "B2", "bid": [1, 1], "ask": [1, 1], "fee_bps": -1},
            {"base": "A1", "quote": "B2", "bid": [1, 1], "ask": [1, 1], "risk_bps": 10001},
            {"base": "a1", "quote": "B2", "bid": [1, 1], "ask": [1, 1]},
            {"base": "A1", "quote": "B2"},
        ]:
            with self.subTest(bad=bad):
                with self.assertRaises(SchemaError):
                    Quote.from_dict(bad)


class ParityTests(unittest.TestCase):
    def setUp(self):
        self.book = OrderBook()
        self.book.add_quotes([
            {"base": "QWEN", "quote": "HF1", "bid": [2, 1], "ask": [2, 1], "fee_bps": 30, "risk_bps": 10},
            {"base": "HF1", "quote": "HF2", "bid": [3, 1], "ask": [3, 1], "fee_bps": 30, "risk_bps": 10},
            {"base": "QWEN", "quote": "HF2", "bid": [5, 1], "ask": [5, 1], "fee_bps": 30, "risk_bps": 10},
        ])

    def test_integer_edges_and_exact_floor(self):
        edges = self.book.best_edges()
        e = edges[("HF1", "HF2")]
        net = (10000 - 30) * (10000 - 10)
        self.assertEqual(e.convert(1_000_000), (1_000_000 * 3 * net) // (1 * 100_000_000))
        self.assertEqual(e.convert(1), (1 * 3 * net) // 100_000_000)  # integer floor
        self.assertEqual(e.convert(0), 0)
        self.assertIsInstance(e.convert(1234567), int)

    def test_finds_profitable_triangular_gap(self):
        gaps = self.book.find_gaps(min_profit_bps=100)
        self.assertTrue(gaps)
        g = gaps[0]
        self.assertEqual(g.kind, "triangular")
        self.assertEqual(len(g.path), 4)
        self.assertEqual(g.path[0], g.path[-1])
        self.assertEqual(len(set(g.path[:-1])), 3)
        self.assertEqual(g.amounts[0], g.input_amount)
        self.assertEqual(g.amounts[-1], g.output_amount)
        self.assertEqual(g.output_amount, g.input_amount + g.profit)
        self.assertGreater(g.profit, 0)
        # Recompute the integer conversion by hand.
        edges = self.book.best_edges()
        x = g.input_amount
        for a, b in zip(g.path, g.path[1:]):
            x = edges[(a, b)].convert(x)
        self.assertEqual(x, g.output_amount)
        self.assertEqual(g.profit_bps, (g.profit * 10000) // g.input_amount)
        self.assertNotIn("HF", "".join(c for c in str(g.profit_bps) if c.isalpha()))

    def test_fees_and_timelock_risk_can_remove_gap(self):
        # Raw rates imply 1.2x, but 5% fee + 5% risk per hop kills it.
        book = OrderBook()
        book.add_quotes([
            {"base": "QWEN", "quote": "HF1", "bid": [2, 1], "ask": [2, 1], "fee_bps": 500, "risk_bps": 500},
            {"base": "HF1", "quote": "HF2", "bid": [3, 1], "ask": [3, 1], "fee_bps": 500, "risk_bps": 500},
            {"base": "QWEN", "quote": "HF2", "bid": [5, 1], "ask": [5, 1], "fee_bps": 500, "risk_bps": 500},
        ])
        self.assertEqual(book.find_gaps(), [])
        # Same book with zero haircuts has the gap.
        book2 = OrderBook()
        book2.add_quotes([
            {"base": "QWEN", "quote": "HF1", "bid": [2, 1], "ask": [2, 1]},
            {"base": "HF1", "quote": "HF2", "bid": [3, 1], "ask": [3, 1]},
            {"base": "QWEN", "quote": "HF2", "bid": [5, 1], "ask": [5, 1]},
        ])
        self.assertTrue(book2.find_gaps())
        # Risk alone also removes it.
        book3 = OrderBook()
        book3.add_quotes([
            {"base": "QWEN", "quote": "HF1", "bid": [2, 1], "ask": [2, 1], "risk_bps": 1000},
            {"base": "HF1", "quote": "HF2", "bid": [3, 1], "ask": [3, 1], "risk_bps": 1000},
            {"base": "QWEN", "quote": "HF2", "bid": [5, 1], "ask": [5, 1], "risk_bps": 1000},
        ])
        self.assertEqual(book3.find_gaps(), [])

    def test_no_gap_at_parity(self):
        book = OrderBook()
        book.add_quotes([
            {"base": "QWEN", "quote": "HF1", "bid": [2, 1], "ask": [2, 1]},
            {"base": "HF1", "quote": "HF2", "bid": [3, 1], "ask": [3, 1]},
            {"base": "QWEN", "quote": "HF2", "bid": [6, 1], "ask": [6, 1]},
        ])
        self.assertEqual(book.find_gaps(), [])
        with_fee = OrderBook()
        with_fee.add_quotes([
            {"base": "QWEN", "quote": "HF1", "bid": [2, 1], "ask": [2, 1], "fee_bps": 1},
            {"base": "HF1", "quote": "HF2", "bid": [3, 1], "ask": [3, 1], "fee_bps": 1},
            {"base": "QWEN", "quote": "HF2", "bid": [6, 1], "ask": [6, 1], "fee_bps": 1},
        ])
        self.assertEqual(with_fee.find_gaps(), [])

    def test_cross_pair_4_asset_gap(self):
        book = OrderBook()
        book.add_quotes([
            {"base": "AAA", "quote": "BBB", "bid": [2, 1], "ask": [2, 1]},
            {"base": "BBB", "quote": "CCC", "bid": [2, 1], "ask": [2, 1]},
            {"base": "CCC", "quote": "DDD", "bid": [2, 1], "ask": [2, 1]},
            {"base": "AAA", "quote": "DDD", "bid": [7, 1], "ask": [7, 1]},
        ])
        self.assertEqual(book.find_gaps(max_cycle_len=3), [])
        gaps = book.find_gaps(max_cycle_len=4)
        self.assertEqual(len(gaps), 1)
        self.assertEqual(gaps[0].kind, "cross_pair")
        self.assertEqual(len(gaps[0].path), 5)
        self.assertEqual(gaps[0].profit, gaps[0].output_amount - gaps[0].input_amount)
        # Default max_cycle_len=4 finds it, and it builds/simulates as a 5-leg ring.
        from settle.planner import Planner, PlannerConfig, check_plan_integrity, check_timelock_safety
        from settle.executor import SimulatedExecutor
        cfg = PlannerConfig(now=1000, base_lock_seconds=1000, timelock_margin_seconds=100,
                            secret_factory=lambda label: secret_for(label)[0])
        plan = Planner(cfg).build_cycle_plan(gaps[0])
        self.assertEqual(len(plan.legs), 5)
        self.assertTrue(check_plan_integrity(plan).ok)
        self.assertTrue(check_timelock_safety(plan, 100, now=1000).ok)
        initial = {}
        for leg in plan.legs:
            initial.setdefault(leg.asset, {})[leg.from_party] = (
                initial.setdefault(leg.asset, {}).get(leg.from_party, 0) + leg.amount)
        rep = SimulatedExecutor(start_time=1000, initial_balances=initial).execute(plan)
        self.assertTrue(rep.ok and rep.conserved())
        self.assertEqual(rep.claims, 5)

    def test_cross_pair_discrepancies(self):
        gaps = self.book.cross_pair_discrepancies(notional=1_000_000)
        self.assertTrue(gaps)
        for g in gaps:
            self.assertGreater(g.advantage, 0)
            self.assertEqual(g.advantage, g.synthetic_output - g.direct_output)
            self.assertEqual(g.advantage_bps, g.advantage * 10000 // g.direct_output)
            self.assertEqual(len(g.path), 3)
        # At parity there are none.
        book = OrderBook()
        book.add_quotes([
            {"base": "QWEN", "quote": "HF1", "bid": [2, 1], "ask": [2, 1]},
            {"base": "HF1", "quote": "HF2", "bid": [3, 1], "ask": [3, 1]},
            {"base": "QWEN", "quote": "HF2", "bid": [6, 1], "ask": [6, 1]},
        ])
        self.assertEqual(book.cross_pair_discrepancies(), [])

    def test_crossed_multi_venue_2cycle_is_cross_pair_gap(self):
        book = OrderBook()
        book.add_quote({"base": "AAA", "quote": "BBB", "bid": [100, 1], "ask": [101, 1], "venue": "v1"})
        book.add_quote({"base": "AAA", "quote": "BBB", "bid": [110, 1], "ask": [111, 1], "venue": "v2"})
        gaps = book.find_gaps(notional=1_000_000)
        self.assertTrue(any(g.kind == "cross_pair" and len(g.path) == 3 for g in gaps))

    def test_max_cycle_len_4_and_notional_mapping(self):
        gaps = self.book.find_gaps(notional={"HF1": 500_000}, max_cycle_len=4)
        self.assertTrue(gaps)
        if any(g.input_asset == "HF1" for g in gaps):
            g = next(g for g in gaps if g.input_asset == "HF1")
            self.assertEqual(g.input_amount, 500_000)

    def test_delist_removes_quotes_and_zero_price(self):
        self.assertGreater(self.book.price("HF1").scaled(), 0)
        removed = self.book.delist("HF1")
        self.assertEqual(len(removed), 2)  # QWEN/HF1 and HF1/HF2
        self.assertTrue(self.book.is_delisted("HF1"))
        self.assertEqual(self.book.price("HF1").scaled(), 0)
        self.assertEqual(self.book.price("HF1").num, 0)
        for q in self.book.quotes.values():
            self.assertNotIn("HF1", (q.base, q.quote))
        with self.assertRaises(SchemaError):
            self.book.add_quote({"base": "QWEN", "quote": "HF1", "bid": [1, 1], "ask": [1, 1]})
        # No remaining gap touches the delisted ticker.
        for g in self.book.find_gaps():
            self.assertNotIn("HF1", g.path)

    def test_price_unknown_and_numeraire(self):
        self.assertEqual(self.book.price("QWEN"), Price(1, 1))
        self.assertEqual(self.book.price("NOPE"), Price(0, 1))
        self.assertGreater(self.book.price("HF1").scaled(), 0)
        self.assertGreater(self.book.price("HF2").scaled(), 0)

    def test_deterministic_gap_order(self):
        b1 = copy.deepcopy(self.book)
        b2 = copy.deepcopy(self.book)
        self.assertEqual([g.to_dict() for g in b1.find_gaps()], [g.to_dict() for g in b2.find_gaps()])
        # Notional validation.
        with self.assertRaises(SchemaError):
            self.book.find_gaps(notional=0)
        with self.assertRaises(SchemaError):
            self.book.find_gaps(min_profit_bps=-1)
        with self.assertRaises(SchemaError):
            self.book.find_gaps(max_cycle_len=1)


if __name__ == "__main__":
    unittest.main()
