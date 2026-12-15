"""Deterministic randomized property tests (stdlib only, no hypothesis).

Properties covered:
* every gap found is profitable after integer fees/risk, and every plan built
  from a gap has safe descending timelocks (checked against a brute-force
  predicate, including tampered locktimes);
* simulated execution conserves each asset on every chain and no honest party
  ever loses both legs, across random plans, disappearance modes and subsets;
* outbox row replay is idempotent and conflicting replay is rejected;
* delisted forks never appear in quotes or plans, their price is zero and
  voucher holdings are lost.
"""

import copy
import dataclasses
import random
import unittest

from settle.engine import SettlementEngine
from settle.executor import SimulatedExecutor
from settle.htlc import secret_for
from settle.ledger import ConflictingReplayError, LedgerError
from settle.parity import OrderBook
from settle.planner import (
    Planner, PlannerConfig, check_plan_integrity, check_timelock_safety,
)
from settle.schema import SchemaError
from tests.helpers import balances_for_plan


def random_problem(rng, seed, pool=None):
    pool = pool or ["QWEN", "HF1", "HF2", "HF3"]
    a, b, c = rng.sample(pool, 3)
    r1 = rng.randint(2, 5)
    r2 = rng.randint(2, 5)
    parity = r1 * r2
    # Direct a/c ask is below the synthetic a->b->c rate: guaranteed gap.
    ask_direct = max(1, parity - rng.randint(1, max(1, parity - 1)))
    fee = rng.randint(0, 20)
    risk = rng.randint(0, 20)
    quotes = [
        {"base": a, "quote": b, "bid": [r1, 1], "ask": [r1, 1], "fee_bps": fee, "risk_bps": risk},
        {"base": b, "quote": c, "bid": [r2, 1], "ask": [r2, 1], "fee_bps": fee, "risk_bps": risk},
        {"base": a, "quote": c, "bid": [ask_direct, 1], "ask": [ask_direct, 1],
         "fee_bps": fee, "risk_bps": risk},
    ]
    cfg = PlannerConfig(
        now=rng.randint(0, 1_700_000_000),
        base_lock_seconds=rng.randint(60, 30_000),
        timelock_margin_seconds=rng.randint(1, 3_000),
        secret_factory=lambda label, s=seed: secret_for(f"{s}:{label}")[0],
    )
    notional = rng.choice([50_000, 100_000, 1_000_000, 10_000_000])
    return quotes, cfg, notional


def brute_safe(plan, margin, now):
    legs = plan.legs
    if not legs:
        return False
    if any(l.locktime <= now for l in legs):
        return False
    n = len(legs)
    for i in range(n):
        if legs[i].to_party != legs[(i + 1) % n].from_party:
            return False
    for i in range(1, n):
        if legs[i - 1].locktime < legs[i].locktime + margin:
            return False
    return legs[0].from_party == plan.secret_holder


class PropertyTests(unittest.TestCase):
    def test_property_gaps_profitable_and_timelocks_always_safe(self):
        checked_plans = 0
        for seed in range(40):
            rng = random.Random(1000 + seed)
            quotes, cfg, notional = random_problem(rng, seed)
            book = OrderBook()
            book.add_quotes(quotes)
            gaps = book.find_gaps(notional=notional, max_cycle_len=rng.choice([3, 4]))
            self.assertTrue(gaps, f"seed {seed}: expected gap")
            edges = book.best_edges()
            planner = Planner(cfg)
            for gap in gaps:
                # Integer profitability is reproducible edge by edge.
                x = gap.input_amount
                self.assertEqual(gap.amounts[0], x)
                for idx, (src, dst) in enumerate(zip(gap.path, gap.path[1:])):
                    x = edges[(src, dst)].convert(x)
                    self.assertEqual(gap.amounts[idx + 1], x)
                self.assertEqual(gap.output_amount, x)
                self.assertGreater(gap.profit, 0)
                self.assertEqual(gap.profit, gap.output_amount - gap.input_amount)
                self.assertEqual(gap.profit_bps, gap.profit * 10000 // gap.input_amount)
                plan = planner.build_cycle_plan(gap)
                checked_plans += 1
                self.assertTrue(check_plan_integrity(plan).ok)
                margin = cfg.timelock_margin_seconds
                rep = check_timelock_safety(plan, min_margin=margin, now=cfg.now)
                self.assertTrue(rep.ok, rep.problems)
                self.assertTrue(brute_safe(plan, margin, cfg.now))
                for i in range(1, len(plan.legs)):
                    self.assertGreaterEqual(
                        plan.legs[i - 1].locktime, plan.legs[i].locktime + margin)
                self.assertGreaterEqual(plan.legs[-1].locktime, cfg.now + cfg.base_lock_seconds)
                # Tamper one locktime; checker must agree with brute force.
                legs = list(plan.legs)
                j = rng.randrange(len(legs))
                legs[j] = dataclasses.replace(
                    legs[j], locktime=legs[j].locktime + rng.randint(-2 * margin - 1, 2 * margin + 1))
                tampered = dataclasses.replace(plan, legs=tuple(legs))
                expected = brute_safe(tampered, margin, cfg.now)
                got = check_timelock_safety(tampered, min_margin=margin, now=cfg.now).ok
                self.assertEqual(got, expected, f"seed {seed} tampered locktime mismatch")
        self.assertGreaterEqual(checked_plans, 40)

    def test_property_simulation_conservation_and_no_party_loses_both_legs(self):
        total_runs = 0
        for seed in range(30):
            rng = random.Random(5000 + seed)
            quotes, cfg, notional = random_problem(rng, seed)
            book = OrderBook()
            book.add_quotes(quotes)
            gap = book.find_gaps(notional=notional)[0]
            plan = Planner(cfg).build_cycle_plan(gap)
            initial = balances_for_plan(plan, extra=rng.randint(0, 500))
            parties = list(plan.parties())

            # All honest.
            ex = SimulatedExecutor(start_time=cfg.now, initial_balances=initial)
            for leg in plan.legs:
                ex.ensure_chain(leg)
            before = {cid: c.total_supply() for cid, c in ex.chains.items()}
            rep = ex.execute(plan)
            total_runs += 1
            self.assertTrue(rep.ok, f"seed {seed}: {rep.notes}")
            self.assertEqual(rep.claims, len(plan.legs))
            self.assertEqual(rep.refunds, 0)
            self.assertTrue(rep.conserved())
            for cid in rep.supply_before:
                self.assertEqual(rep.supply_before[cid], rep.supply_after[cid])
            self._assert_no_honest_loses_both(ex, plan, set())

            # Random disappearance scenarios.
            for _ in range(5):
                k = rng.randint(0, len(parties))
                chosen = rng.sample(parties, k)
                absent = {p: rng.choice(SimulatedExecutor.ABSENT_MODES) for p in chosen}
                ex2 = SimulatedExecutor(start_time=cfg.now, initial_balances=initial)
                rep2 = ex2.execute(plan, absent=absent)
                total_runs += 1
                self.assertTrue(rep2.conserved(), f"seed {seed}: supply changed")
                for cid in rep2.supply_before:
                    self.assertEqual(rep2.supply_before[cid], rep2.supply_after[cid])
                self.assertTrue(rep2.ok, f"seed {seed} absent={absent}: {rep2.notes}")
                # Every chain's total (balances + locked HTLCs) is unchanged.
                for cid, chain in ex2.chains.items():
                    self.assertEqual(chain.total_supply(), before[cid])
                self._assert_no_honest_loses_both(ex2, plan, set(absent))
        self.assertGreater(total_runs, 100)

    def _assert_no_honest_loses_both(self, ex, plan, absent):
        for p in plan.parties():
            if p in absent:
                continue
            outgoing = [l for l in plan.legs if l.from_party == p]
            incoming = [l for l in plan.legs if l.to_party == p]
            for o in outgoing:
                if ex.chains[o.chain].htlcs[o.leg_id].status == "claimed":
                    for inc in incoming:
                        self.assertEqual(
                            ex.chains[inc.chain].htlcs[inc.leg_id].status, "claimed",
                            f"honest party {p} lost both legs: {o.leg_id} claimed, "
                            f"{inc.leg_id} not claimed",
                        )

    def test_property_prover_pay_simulation(self):
        for seed in range(20):
            rng = random.Random(7000 + seed)
            cfg = PlannerConfig(
                now=rng.randint(0, 100_000),
                base_lock_seconds=rng.randint(60, 1000),
                timelock_margin_seconds=rng.randint(1, 100),
                secret_factory=lambda label, s=seed: secret_for(f"pp{s}:{label}")[0],
            )
            amount = rng.randint(1, 10**7)
            lock_seconds = rng.randint(60, 100_000)
            asset = rng.choice(["QWEN", "HF1", "HF2"])
            plan = Planner(cfg).build_prover_pay_plan({
                "row_id": f"row-{seed}", "payer": "treasury", "prover": "prover",
                "asset": asset, "chain": asset.lower(), "amount": amount,
                "lock_seconds": lock_seconds,
            })
            self.assertTrue(check_plan_integrity(plan).ok)
            self.assertTrue(check_timelock_safety(plan, now=cfg.now).ok)
            initial = {asset: {"treasury": amount + rng.randint(0, 100)}}
            for absent in (None, {"prover": "funds_then_silent"}, {"treasury": "never_funds"}):
                ex = SimulatedExecutor(start_time=cfg.now, initial_balances=copy.deepcopy(initial))
                rep = ex.execute(plan, absent=absent)
                self.assertTrue(rep.conserved())
                self.assertTrue(rep.ok, rep.notes)
                chain = ex.chains[asset.lower()]
                if absent is None:
                    self.assertEqual(chain.balance("prover"), amount)
                    self.assertEqual(chain.balance("treasury"), initial[asset]["treasury"] - amount)
                elif "prover" in absent:
                    self.assertEqual(chain.balance("treasury"), initial[asset]["treasury"])
                    self.assertEqual(chain.balance("prover"), 0)
                else:
                    self.assertEqual(rep.actions, [])
                    self.assertEqual(chain.balance("treasury"), initial[asset]["treasury"])

    def test_property_idempotent_outbox_replay(self):
        for seed in range(15):
            rng = random.Random(9000 + seed)
            engine = SettlementEngine(PlannerConfig(
                now=1000 + seed,
                secret_factory=lambda label, s=seed: secret_for(f"e{s}:{label}")[0],
            ))
            engine.add_quotes([
                {"base": "QWEN", "quote": "HF1", "bid": [2, 1], "ask": [2, 1],
                 "fee_bps": 20, "risk_bps": 10},
                {"base": "HF1", "quote": "HF2", "bid": [3, 1], "ask": [3, 1],
                 "fee_bps": 20, "risk_bps": 10},
                {"base": "QWEN", "quote": "HF2", "bid": [5, 1], "ask": [5, 1],
                 "fee_bps": 20, "risk_bps": 10},
            ])
            humans = [f"h{i}" for i in range(rng.randint(3, 5))]
            tickers = ["HF1", "HF2", "HF3"]
            rows = []
            keys = set()
            locked_remaining = {}
            for j in range(rng.randint(3, 8)):
                v, n = rng.sample(humans, 2)
                t = rng.choice(tickers)
                key = (v, n, f"f-{n}", t)
                if key in keys:
                    continue
                keys.add(key)
                amount = rng.randint(5, 40)
                locked_remaining[key] = amount
                rows.append({"id": f"l{seed}-{j}", "kind": "vouch_lock", "voucher": v,
                             "newcomer": n, "fork": f"f-{n}", "ticker": t, "amount": amount,
                             "ts": j})
            applied_rows = []
            for r in rows:
                res = engine.ingest(r)
                if res.applied:
                    applied_rows.append(r)
            # Unlocks and some prover pays.
            for idx, r in enumerate(list(applied_rows)):
                if r["kind"] == "vouch_lock" and rng.random() < 0.3:
                    key = (r["voucher"], r["newcomer"], r["fork"], r["ticker"])
                    rem = locked_remaining[key]
                    part = rng.randint(1, rem)
                    u = {"id": f"u{seed}-{idx}", "kind": "unlock", "voucher": r["voucher"],
                         "newcomer": r["newcomer"], "fork": r["fork"], "ticker": r["ticker"],
                         "amount": part, "ts": 50 + idx}
                    res = engine.ingest(u)
                    if res.applied:
                        applied_rows.append(u)
                        locked_remaining[key] -= part
            for j in range(rng.randint(1, 3)):
                p = {"id": f"p{seed}-{j}", "kind": "prover_pay", "prover": f"prover{j}",
                     "asset": rng.choice(["QWEN", "HF1", "HF2"]),
                     "amount": rng.randint(1, 1000), "lock_seconds": rng.randint(60, 5000)}
                res = engine.ingest(p)
                if res.applied:
                    applied_rows.append(p)
            if rng.random() < 0.5:
                d = {"id": f"d{seed}", "kind": "fork_delisted",
                     "fork": f"f-{rng.choice(humans)}", "ticker": rng.choice(tickers)}
                res = engine.ingest(d)
                if res.applied:
                    applied_rows.append(d)
            self.assertTrue(applied_rows)
            engine.propose_cycles()
            snap = engine.snapshot()
            for _ in range(3):
                shuffled = list(applied_rows)
                rng.shuffle(shuffled)
                for r in shuffled:
                    res = engine.ingest(r)
                    self.assertFalse(res.applied)
                    self.assertTrue(res.duplicate)
                    self.assertEqual(engine.snapshot(), snap)
            # Conflicting replay of one row with an id and amount is rejected atomically.
            candidates = [r for r in applied_rows if "amount" in r]
            if candidates:
                bad = dict(rng.choice(candidates))
                bad["amount"] = bad["amount"] + 1
                with self.assertRaises(ConflictingReplayError):
                    engine.ingest(bad)
                self.assertEqual(engine.snapshot(), snap)

    def test_property_delisted_forks_never_appear_in_plans(self):
        for seed in range(20):
            rng = random.Random(11000 + seed)
            quotes, cfg, notional = random_problem(rng, seed)
            engine = SettlementEngine(cfg, notional=notional)
            engine.add_quotes(quotes)
            all_assets = set(engine.book.assets())
            for a in sorted(all_assets):
                engine.ingest({"id": f"l-{seed}-{a}", "kind": "vouch_lock",
                               "voucher": "alice", "newcomer": f"h-{a}",
                               "fork": f"f-{a}", "ticker": a, "amount": 25})
                if rng.random() < 0.5:
                    engine.ingest({"id": f"pp-{seed}-{a}", "kind": "prover_pay",
                                   "prover": "p", "asset": a, "amount": rng.randint(1, 999)})
            engine.propose_cycles()
            self.assertTrue(engine.plans)
            delisted = set()
            delist_rows = []
            for round_no in range(3):
                live = sorted(a for a in all_assets if a not in delisted)
                if not live:
                    break
                ticker = rng.choice(live)
                row = {"id": f"d-{seed}-{round_no}", "kind": "fork_delisted",
                       "fork": f"f-{ticker}", "ticker": ticker}
                res = engine.ingest(row)
                self.assertTrue(res.applied)
                delist_rows.append(row)
                delisted.add(ticker)
                # No quote, no plan, price zero, holding lost.
                for q in engine.book.quotes.values():
                    self.assertNotIn(ticker, (q.base, q.quote))
                for p in engine.plans.values():
                    self.assertNotIn(ticker, p.assets())
                self.assertEqual(engine.price(ticker).scaled(), 0)
                self.assertEqual(engine.price(ticker).num, 0)
                self.assertEqual(engine.ledger.total_holding(ticker), 0)
                self.assertEqual(engine.ledger.holding_of("alice", ticker), 0)
                # New cycles (if any) never touch any delisted ticker.
                new_plans = engine.propose_cycles()
                for p in new_plans:
                    for a in p.assets():
                        self.assertNotIn(a, delisted)
                for p in engine.plans.values():
                    for a in p.assets():
                        self.assertNotIn(a, delisted)
                    for leg in p.legs:
                        self.assertNotIn(leg.asset, delisted)
                # Adding quotes for delisted tickers refused.
                other = "QWEN" if ticker != "QWEN" else "HF1"
                with self.assertRaises(SchemaError):
                    engine.add_quote({"base": ticker, "quote": other,
                                      "bid": [1, 1], "ask": [1, 1]})
                # Prover pay in delisted ticker refused.
                with self.assertRaises(LedgerError):
                    engine.ingest({"id": f"pp-bad-{seed}-{round_no}", "kind": "prover_pay",
                                   "prover": "p", "asset": ticker, "amount": 1})
                # Add fresh profitable quotes among remaining assets; plans still clean.
                remaining = [a for a in ["QWEN", "HF1", "HF2", "HF3"] if a not in delisted]
                if len(remaining) >= 3:
                    fresh_quotes, cfg2, _ = random_problem(rng, seed + 500 + round_no, pool=remaining)
                    engine.planner = Planner(cfg2)
                    engine.config = cfg2
                    for q in fresh_quotes:
                        # quotes among remaining assets never touch delisted
                        engine.add_quote(q)
                    for p in engine.propose_cycles():
                        for a in p.assets():
                            self.assertNotIn(a, delisted)
            # Replay delist rows idempotently.
            engine.propose_cycles()
            snap = engine.snapshot()
            for row in delist_rows + list(reversed(delist_rows)):
                res = engine.ingest(row)
                self.assertFalse(res.applied)
                self.assertTrue(res.duplicate)
                self.assertEqual(engine.snapshot(), snap)


if __name__ == "__main__":
    unittest.main()
