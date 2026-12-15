import dataclasses
import unittest

from settle.htlc import Contract, sha256
from settle.parity import OrderBook
from settle.planner import (
    Planner, PlannerConfig, Plan, check_plan_integrity, check_timelock_safety,
)
from tests.helpers import det_config, gap_plan, triangle_quotes


class PlannerTests(unittest.TestCase):
    def test_cycle_plan_structure(self):
        plan, planner, book, gap = gap_plan()
        self.assertEqual(plan.kind, "cycle")
        self.assertTrue(check_plan_integrity(plan).ok)
        self.assertTrue(check_timelock_safety(plan, min_margin=100, now=1000).ok)
        n = len(plan.legs)
        self.assertEqual(n, len(gap.edges) + 1)
        # Ring parties are distinct; leg i goes party i -> party i+1.
        self.assertEqual(plan.secret_holder, plan.legs[0].from_party)
        for i, leg in enumerate(plan.legs):
            self.assertEqual(leg.from_party, plan.legs[i].from_party)
            self.assertEqual(leg.to_party, plan.legs[(i + 1) % n].from_party)
            self.assertEqual(leg.asset, plan.path[i])
            self.assertEqual(leg.amount, plan.amounts[i] if hasattr(plan, "amounts") else gap.amounts[i])
            self.assertEqual(leg.secret_hash, plan.secret_hash)
            self.assertEqual(leg.contract_hex, leg.contract().script_hex())
            self.assertEqual(bytes.fromhex(plan.secret_hash), sha256(bytes.fromhex(plan.secret)))
            Contract.parse(bytes.fromhex(leg.contract_hex))
        # Descending timelock ladder with configured margin.
        for i in range(1, n):
            self.assertGreaterEqual(plan.legs[i - 1].locktime, plan.legs[i].locktime + 100)
        self.assertGreater(plan.legs[-1].locktime, 1000)
        # Amounts match the gap conversions and profit.
        self.assertEqual(plan.input_amount, gap.input_amount)
        self.assertEqual(plan.output_amount, gap.output_amount)
        self.assertGreater(plan.output_amount, plan.input_amount)
        self.assertEqual(plan.expected_profit, gap.profit)

    def test_deterministic_secret_factory_and_plan_id(self):
        p1, _, _, _ = gap_plan()
        p2, _, _, _ = gap_plan()
        self.assertEqual(p1.plan_id, p2.plan_id)
        self.assertEqual(p1.secret, p2.secret)

    def test_random_secret_factory_produces_valid_plan(self):
        cfg = PlannerConfig(now=5000, base_lock_seconds=600, timelock_margin_seconds=60)
        book = OrderBook()
        book.add_quotes(triangle_quotes())
        gap = book.find_gaps()[0]
        p = Planner(cfg).build_cycle_plan(gap)
        self.assertTrue(check_plan_integrity(p).ok)
        self.assertTrue(check_timelock_safety(p, 60, now=5000).ok)
        self.assertNotEqual(len(p.secret), 0)
        with self.assertRaises(ValueError):
            Planner(PlannerConfig(now=1, secret_factory=lambda label: b"short")).build_cycle_plan(gap)

    def test_prover_pay_plan(self):
        planner = Planner(det_config(now=1000))
        req = {"row_id": "r1", "payer": "treasury", "prover": "p1", "asset": "QWEN",
               "chain": "qwen", "amount": 5000, "lock_seconds": 600, "ts": 10}
        plan = planner.build_prover_pay_plan(req)
        self.assertEqual(plan.kind, "prover_pay")
        self.assertEqual(len(plan.legs), 1)
        self.assertEqual(plan.secret_holder, "p1")
        self.assertEqual(plan.legs[0].from_party, "treasury")
        self.assertEqual(plan.legs[0].to_party, "p1")
        self.assertEqual(plan.legs[0].locktime, 1600)
        self.assertEqual(plan.legs[0].asset, "QWEN")
        self.assertTrue(check_plan_integrity(plan).ok)
        self.assertTrue(check_timelock_safety(plan, now=1000).ok)
        # Validation
        for bad in [
            {**req, "prover": "treasury"},
            {**req, "amount": 0},
            {**req, "asset": "bad ticker"},
            {k: v for k, v in req.items() if k != "row_id"},
        ]:
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    planner.build_prover_pay_plan(bad)

    def test_integrity_detects_tampering(self):
        plan, _, _, _ = gap_plan()
        # Wrong secret.
        bad = dataclasses.replace(plan, secret="00" * 32)
        self.assertFalse(check_plan_integrity(bad).ok)
        # Zero amount detected; locktime not reflected in contract detected.
        legs = list(plan.legs)
        legs[1] = dataclasses.replace(legs[1], amount=0)
        self.assertFalse(check_plan_integrity(dataclasses.replace(plan, legs=tuple(legs))).ok)
        legs = list(plan.legs)
        legs[1] = dataclasses.replace(legs[1], locktime=legs[1].locktime - 1)
        self.assertFalse(check_plan_integrity(dataclasses.replace(plan, legs=tuple(legs))).ok)
        # Hashlock mismatch between legs.
        legs = list(plan.legs)
        legs[2] = dataclasses.replace(legs[2], secret_hash="11" * 32)
        self.assertFalse(check_plan_integrity(dataclasses.replace(plan, legs=tuple(legs))).ok)
        # Broken ring closure.
        legs = list(plan.legs)
        legs[1] = dataclasses.replace(legs[1], to_party="stranger")
        self.assertFalse(check_plan_integrity(dataclasses.replace(plan, legs=tuple(legs))).ok)

    def test_timelock_safety_catches_unsafe_ladder(self):
        plan, _, _, _ = gap_plan()
        legs = list(plan.legs)
        # Make party 1's incoming (leg 0) expire before its outgoing (leg 1).
        legs[0] = dataclasses.replace(legs[0], locktime=legs[1].locktime)
        unsafe = dataclasses.replace(plan, legs=tuple(legs))
        rep = check_timelock_safety(unsafe, min_margin=100, now=1000)
        self.assertFalse(rep.ok)
        self.assertTrue(any("party" in p for p in rep.problems))
        # Margin too small.
        rep = check_timelock_safety(plan, min_margin=10_000, now=1000)
        self.assertFalse(rep.ok)
        # Now after locktime.
        rep = check_timelock_safety(plan, min_margin=1, now=plan.legs[-1].locktime)
        self.assertFalse(rep.ok)
        # Broken ring continuity.
        legs = list(plan.legs)
        legs[1] = dataclasses.replace(legs[1], to_party="someone-else")
        rep = check_timelock_safety(dataclasses.replace(plan, legs=tuple(legs)), min_margin=1)
        self.assertFalse(rep.ok)
        # Secret holder not party 0.
        rep = check_timelock_safety(dataclasses.replace(plan, secret_holder=plan.legs[1].from_party),
                                    min_margin=1)
        self.assertFalse(rep.ok)

    def test_chain_mapping_for_external_sha256_chain(self):
        cfg = det_config(now=1000, chain_of={"BTC": "bitcoin"})
        planner = Planner(cfg)
        self.assertEqual(planner.chain_for("BTC"), "bitcoin")
        self.assertEqual(planner.chain_for("HF1"), "hf1")
        book = OrderBook()
        book.add_quotes([
            {"base": "QWEN", "quote": "HF1", "bid": [2, 1], "ask": [2, 1]},
            {"base": "HF1", "quote": "BTC", "bid": [3, 1], "ask": [3, 1]},
            {"base": "QWEN", "quote": "BTC", "bid": [5, 1], "ask": [5, 1]},
        ])
        gap = book.find_gaps()[0]
        plan = planner.build_cycle_plan(gap)
        chains = {leg.asset: leg.chain for leg in plan.legs}
        self.assertEqual(chains["BTC"], "bitcoin")
        self.assertEqual(chains["HF1"], "hf1")
        self.assertEqual(chains["QWEN"], "qwen")
        self.assertTrue(check_plan_integrity(plan).ok)

    def test_planner_config_validation(self):
        for kwargs in [
            {"now": -1},
            {"now": 0, "base_lock_seconds": 1},
            {"now": 0, "timelock_margin_seconds": 0},
            {"now": 0, "chain_of": {"bad ticker": "x"}},
        ]:
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(ValueError):
                    PlannerConfig(**kwargs)


if __name__ == "__main__":
    unittest.main()
