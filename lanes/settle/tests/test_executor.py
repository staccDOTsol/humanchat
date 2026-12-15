import unittest

from settle.executor import (
    ChainError, DryRunExecutor, REAL_NETWORK_MESSAGE, RealNetworkDisabled,
    RealNetworkExecutor, SimulatedChain, SimulatedExecutor, dry_run_plan, require_human_enable,
)
from settle.htlc import secret_for
from settle.planner import Planner
from tests.helpers import balances_for_plan, det_config, gap_plan


class SimulatedChainTests(unittest.TestCase):
    def setUp(self):
        plan, self.planner, _, _ = gap_plan()
        self.plan = plan
        self.leg = plan.legs[0]
        self.secret = bytes.fromhex(plan.secret)
        self.other_secret, _ = secret_for("wrong")
        self.chain = SimulatedChain(self.leg.asset, start_time=1000,
                                    balances={self.leg.from_party: self.leg.amount * 3},
                                    chain_id=self.leg.chain)

    def _fund(self):
        txid = self.chain.broadcast_fund(self.leg)
        recs = self.chain.mine_block(advance_seconds=1)
        self.assertTrue(recs and recs[0].ok, recs)
        self.assertEqual(recs[0].txid, txid)
        return recs[0]

    def test_fund_claim_and_conservation(self):
        before = self.chain.total_supply()
        self._fund()
        self.assertEqual(self.chain.balance(self.leg.from_party), self.leg.amount * 2)
        self.assertEqual(self.chain.locked_of(self.leg.from_party), self.leg.amount)
        self.assertEqual(self.chain.total_supply(), before)
        self.chain.broadcast_claim(self.leg.leg_id, self.secret, self.leg.to_party)
        recs = self.chain.mine_block(1)
        self.assertTrue(recs[0].ok, recs)
        self.assertEqual(self.chain.balance(self.leg.to_party), self.leg.amount)
        self.assertEqual(self.chain.locked_total(), 0)
        self.assertEqual(self.chain.secret_log[self.leg.secret_hash], self.secret.hex())
        self.assertEqual(self.chain.htlcs[self.leg.leg_id].status, "claimed")
        self.assertEqual(self.chain.total_supply(), before)
        # Cannot claim twice or refund after claim.
        self.chain.broadcast_claim(self.leg.leg_id, self.secret, self.leg.to_party)
        self.assertFalse(self.chain.mine_block(1)[0].ok)
        self.chain.broadcast_refund(self.leg.leg_id, self.leg.from_party)
        self.assertFalse(self.chain.mine_block(1)[0].ok)

    def test_claim_rejections(self):
        self._fund()
        # Wrong secret
        self.chain.broadcast_claim(self.leg.leg_id, self.other_secret, self.leg.to_party)
        r = self.chain.mine_block(1)[0]
        self.assertFalse(r.ok)
        self.assertIn("secret", r.error)
        # Wrong recipient
        self.chain.broadcast_claim(self.leg.leg_id, self.secret, "stranger")
        r = self.chain.mine_block(1)[0]
        self.assertFalse(r.ok)
        self.assertIn("recipient", r.error)
        # Wrong secret length even if hash prefix? use short
        self.chain.broadcast_claim(self.leg.leg_id, b"short", self.leg.to_party)
        self.assertFalse(self.chain.mine_block(1)[0].ok)
        # Still funded and claimable.
        self.assertEqual(self.chain.htlcs[self.leg.leg_id].status, "funded")
        self.chain.broadcast_claim(self.leg.leg_id, self.secret, self.leg.to_party)
        self.assertTrue(self.chain.mine_block(1)[0].ok)

    def test_refund_only_after_locktime_and_only_by_funder(self):
        self._fund()
        # Early refund fails and leaves the HTLC funded.
        self.chain.broadcast_refund(self.leg.leg_id, self.leg.from_party)
        r = self.chain.mine_block(1)[0]
        self.assertFalse(r.ok)
        self.assertIn("locktime", r.error)
        # Wrong refund key fails even after locktime.
        need = self.leg.locktime - self.chain.time
        self.chain.mine_block(advance_seconds=need)
        self.chain.broadcast_refund(self.leg.leg_id, "stranger")
        r = self.chain.mine_block(1)[0]
        self.assertFalse(r.ok)
        self.assertIn("refund", r.error)
        # Correct refund succeeds and conserves supply.
        before = self.chain.total_supply()
        self.chain.broadcast_refund(self.leg.leg_id, self.leg.from_party)
        r = self.chain.mine_block(1)[0]
        self.assertTrue(r.ok, r)
        self.assertEqual(self.chain.htlcs[self.leg.leg_id].status, "refunded")
        self.assertEqual(self.chain.balance(self.leg.from_party), self.leg.amount * 3)
        self.assertEqual(self.chain.total_supply(), before)

    def test_fund_rejections_and_insufficient_balance(self):
        poor = SimulatedChain(self.leg.asset, start_time=1000, balances={self.leg.from_party: 1})
        poor.broadcast_fund(self.leg)
        r = poor.mine_block(1)[0]
        self.assertFalse(r.ok)
        self.assertIn("insufficient", r.error)
        self.assertEqual(poor.htlcs, {})
        self.chain.broadcast_fund(self.leg)
        self.assertTrue(self.chain.mine_block(1)[0].ok)
        # Same leg twice rejected.
        self.chain.balances[self.leg.from_party] = self.leg.amount * 3
        self.chain.broadcast_fund(self.leg)
        self.assertFalse(self.chain.mine_block(1)[0].ok)

    def test_reorg_reverts_claim_and_resurfaces_tx(self):
        self._fund()
        self.chain.broadcast_claim(self.leg.leg_id, self.secret, self.leg.to_party)
        r = self.chain.mine_block(1)[0]
        self.assertTrue(r.ok)
        self.assertEqual(self.chain.height, 2)
        self.assertEqual(self.chain.balance(self.leg.to_party), self.leg.amount)
        self.assertIn(self.leg.secret_hash, self.chain.secret_log)
        resurfaced = self.chain.reorg(1)
        self.assertEqual(len(resurfaced), 1)
        self.assertEqual(self.chain.height, 1)
        self.assertEqual(self.chain.htlcs[self.leg.leg_id].status, "funded")
        self.assertEqual(self.chain.balance(self.leg.to_party), 0)
        self.assertNotIn(self.leg.secret_hash, self.chain.secret_log)
        self.assertEqual(len(self.chain.mempool), 1)
        # Mining again replays the claim from the mempool.
        self.assertTrue(self.chain.mine_block(0)[0].ok)
        self.assertEqual(self.chain.htlcs[self.leg.leg_id].status, "claimed")
        self.assertEqual(self.chain.balance(self.leg.to_party), self.leg.amount)

    def test_reorg_reverts_funding(self):
        self._fund()
        self.assertEqual(self.chain.height, 1)
        self.assertEqual(self.chain.balance(self.leg.from_party), self.leg.amount * 2)
        self.chain.reorg(1)
        self.assertEqual(self.chain.height, 0)
        self.assertEqual(self.chain.htlcs, {})
        self.assertEqual(self.chain.balance(self.leg.from_party), self.leg.amount * 3)
        self.assertEqual(len(self.chain.mempool), 1)
        self.assertEqual(self.chain.mempool[0]["kind"], "fund")
        # Can choose not to replay the orphaned funding: clearing mempool leaves no HTLC.
        self.chain.mempool.clear()
        self.chain.mine_block(1)
        self.assertEqual(self.chain.htlcs, {})
        self.assertEqual(self.chain.balance(self.leg.from_party), self.leg.amount * 3)

    def test_reorg_reverts_refund(self):
        self._fund()
        self.chain.mine_block(advance_seconds=self.leg.locktime - self.chain.time)
        self.chain.broadcast_refund(self.leg.leg_id, self.leg.from_party)
        self.assertTrue(self.chain.mine_block(1)[0].ok)
        self.assertEqual(self.chain.htlcs[self.leg.leg_id].status, "refunded")
        self.chain.reorg(1)
        self.assertEqual(self.chain.htlcs[self.leg.leg_id].status, "funded")
        self.assertEqual(self.chain.balance(self.leg.from_party), self.leg.amount * 2)
        self.assertEqual(self.chain.mempool[0]["kind"], "refund")
        self.assertTrue(self.chain.mine_block(0)[0].ok)
        self.assertEqual(self.chain.htlcs[self.leg.leg_id].status, "refunded")

    def test_reorg_bounds(self):
        with self.assertRaises(ChainError):
            self.chain.reorg(1)
        self._fund()
        with self.assertRaises(ChainError):
            self.chain.reorg(2)
        with self.assertRaises(ChainError):
            self.chain.reorg(0)

    def test_claim_after_locktime_still_valid_if_unspent(self):
        self._fund()
        self.chain.mine_block(advance_seconds=self.leg.locktime - self.chain.time + 5)
        self.chain.broadcast_claim(self.leg.leg_id, self.secret, self.leg.to_party)
        self.assertTrue(self.chain.mine_block(1)[0].ok)
        self.assertEqual(self.chain.htlcs[self.leg.leg_id].status, "claimed")


class SimulatedExecutorTests(unittest.TestCase):
    def setUp(self):
        self.plan, self.planner, self.book, self.gap = gap_plan()
        self.initial = balances_for_plan(self.plan)
        self.executor = SimulatedExecutor(start_time=1000, initial_balances=self.initial)

    def test_all_honest_settles_and_conserves(self):
        rep = self.executor.execute(self.plan)
        self.assertTrue(rep.ok, rep.notes)
        self.assertEqual(rep.claims, len(self.plan.legs))
        self.assertEqual(rep.refunds, 0)
        self.assertTrue(rep.conserved())
        self.assertEqual(rep.locked_after[self.plan.legs[0].chain], {})
        # Every leg claimed.
        for leg in self.plan.legs:
            self.assertEqual(self.executor.chains[leg.chain].htlcs[leg.leg_id].status, "claimed")
        # Trader starts with x0 of asset a0 and ends with xk > x0.
        trader = self.plan.secret_holder
        a0 = self.plan.input_asset
        chain = self.executor.chains[self.plan.legs[0].chain]
        self.assertEqual(chain.balance(trader), self.plan.output_amount)
        self.assertGreater(chain.balance(trader), self.initial[a0][trader])
        # Every maker ends with the leg it was owed (the previous leg's asset/amount).
        n = len(self.plan.legs)
        for i in range(1, n):
            party = self.plan.legs[i].from_party
            received = self.plan.legs[i - 1]
            self.assertEqual(self.executor.chains[received.chain].balance(party), received.amount)
            self.assertEqual(self.executor.chains[self.plan.legs[i].chain].balance(party), 0)

    def test_disappear_never_funds_refunds_honest(self):
        absent = self.plan.legs[1].from_party
        ex = SimulatedExecutor(start_time=1000, initial_balances=self.initial)
        rep = ex.execute(self.plan, absent={absent: "never_funds"})
        self.assertTrue(rep.ok, rep.notes)
        self.assertEqual(rep.claims, 0)
        self.assertEqual(rep.refunds, len(self.plan.legs) - 1)
        self.assertTrue(rep.conserved())
        # Honest parties recovered exactly their outgoing funds.
        for leg in self.plan.legs:
            chain = ex.chains[leg.chain]
            if leg.from_party != absent:
                self.assertEqual(chain.balance(leg.from_party), self.initial[leg.asset][leg.from_party])
        # The absent party never spent its initial coins and has no locked HTLC.
        leg1 = self.plan.legs[1]
        self.assertEqual(ex.chains[leg1.chain].balance(absent),
                         self.initial[leg1.asset][absent])
        self.assertEqual(ex.chains[leg1.chain].locked_of(absent), 0)
        self.assertIn(absent, " ".join(rep.notes))

    def test_secret_holder_disappears_others_refund(self):
        holder = self.plan.secret_holder
        ex = SimulatedExecutor(start_time=1000, initial_balances=self.initial)
        rep = ex.execute(self.plan, absent={holder: "funds_then_silent"})
        self.assertTrue(rep.ok, rep.notes)
        self.assertEqual(rep.claims, 0)
        self.assertEqual(rep.refunds, len(self.plan.legs) - 1)
        self.assertTrue(rep.conserved())
        # Honest makers recovered their outgoing leg; the holder's leg stays locked.
        for leg in self.plan.legs:
            chain = ex.chains[leg.chain]
            if leg.from_party != holder:
                self.assertEqual(chain.balance(leg.from_party), self.initial[leg.asset][leg.from_party])
        self.assertEqual(ex.chains[self.plan.legs[0].chain].locked_of(holder),
                         self.plan.legs[0].amount)

    def test_maker_disappears_after_funding_honest_parties_safe(self):
        n = len(self.plan.legs)
        for absent_idx in range(1, n):
            with self.subTest(absent_idx=absent_idx):
                absent = self.plan.legs[absent_idx].from_party
                ex = SimulatedExecutor(start_time=1000, initial_balances=self.initial)
                rep = ex.execute(self.plan, absent={absent: "funds_then_silent"})
                self.assertTrue(rep.ok, rep.notes)
                self.assertTrue(rep.conserved())
                # Honest parties: never both gave their outgoing and missed incoming.
                self._assert_honest_not_lose_both(ex, self.plan, {absent})

    def test_claims_then_silent_and_multiple_absent(self):
        parties = list(self.plan.parties())
        for mode in ("never_funds", "funds_then_silent", "claims_then_silent"):
            absent = {parties[0]: mode, parties[1]: mode}
            ex = SimulatedExecutor(start_time=1000, initial_balances=self.initial)
            rep = ex.execute(self.plan, absent=absent)
            self.assertTrue(rep.conserved())
            self._assert_honest_not_lose_both(ex, self.plan, set(absent))

    def _assert_honest_not_lose_both(self, ex, plan, absent):
        for p in plan.parties():
            if p in absent:
                continue
            outgoing = [l for l in plan.legs if l.from_party == p]
            incoming = [l for l in plan.legs if l.to_party == p]
            for o in outgoing:
                ost = ex.chains[o.chain].htlcs[o.leg_id].status
                if ost == "claimed":
                    for inc in incoming:
                        ist = ex.chains[inc.chain].htlcs[inc.leg_id].status
                        self.assertEqual(
                            ist, "claimed",
                            f"honest {p} lost both legs: outgoing {o.leg_id} claimed, incoming {inc.leg_id} {ist}",
                        )

    def test_unknown_absent_party_or_mode(self):
        with self.assertRaises(ValueError):
            self.executor.execute(self.plan, absent={"nobody": "never_funds"})
        with self.assertRaises(ValueError):
            self.executor.execute(self.plan, absent={self.plan.secret_holder: "explode"})

    def test_insufficient_funding_fails_and_refunds_rest(self):
        short = {k: dict(v) for k, v in self.initial.items()}
        party = self.plan.legs[0].from_party
        short[self.plan.legs[0].asset][party] = 0
        ex = SimulatedExecutor(start_time=1000, initial_balances=short)
        rep = ex.execute(self.plan)
        self.assertFalse(rep.ok)
        self.assertEqual(rep.claims, 0)
        self.assertTrue(rep.conserved())

    def test_prover_pay_honest_and_disappear(self):
        planner = Planner(det_config(now=1000))
        plan = planner.build_prover_pay_plan({
            "row_id": "r1", "payer": "treasury", "prover": "p1",
            "asset": "QWEN", "chain": "qwen", "amount": 5000, "lock_seconds": 600,
        })
        init = {"QWEN": {"treasury": 5000}}
        ex = SimulatedExecutor(start_time=1000, initial_balances=init)
        rep = ex.execute(plan)
        self.assertTrue(rep.ok, rep.notes)
        self.assertEqual(rep.claims, 1)
        self.assertEqual(rep.refunds, 0)
        self.assertTrue(rep.conserved())
        self.assertEqual(ex.chains["qwen"].balance("p1"), 5000)
        self.assertEqual(ex.chains["qwen"].balance("treasury"), 0)

        # Prover disappears: treasury refunds after locktime and recovers.
        ex2 = SimulatedExecutor(start_time=1000, initial_balances=init)
        rep2 = ex2.execute(plan, absent={"p1": "funds_then_silent"})
        self.assertTrue(rep2.ok, rep2.notes)
        self.assertEqual(rep2.claims, 0)
        self.assertEqual(rep2.refunds, 1)
        self.assertTrue(rep2.conserved())
        self.assertEqual(ex2.chains["qwen"].balance("treasury"), 5000)
        self.assertEqual(ex2.chains["qwen"].balance("p1"), 0)

        # Payer disappears before funding: nothing locks.
        ex3 = SimulatedExecutor(start_time=1000, initial_balances=init)
        rep3 = ex3.execute(plan, absent={"treasury": "never_funds"})
        self.assertTrue(rep3.conserved())
        self.assertEqual(rep3.actions, [])

    def test_timeout_refunds_every_leg_after_locktime(self):
        ex = SimulatedExecutor(start_time=1000, initial_balances=self.initial)
        rep = ex.execute(self.plan, timeout=True)
        self.assertEqual(rep.policy, "timeout")
        self.assertTrue(rep.ok, rep.notes)
        self.assertEqual(rep.claims, 0)
        self.assertEqual(rep.refunds, len(self.plan.legs))
        self.assertTrue(rep.conserved())
        for leg in self.plan.legs:
            chain = ex.chains[leg.chain]
            self.assertEqual(chain.htlcs[leg.leg_id].status, "refunded")
            self.assertEqual(chain.balance(leg.from_party), self.initial[leg.asset][leg.from_party])
        by_id = {leg.leg_id: leg for leg in self.plan.legs}
        refunds = [a for a in rep.actions if a.action == "refund"]
        self.assertEqual(len(refunds), len(self.plan.legs))
        for action in refunds:
            self.assertGreaterEqual(action.time, by_id[action.leg_id].locktime)
        self.assertIn("timeout", " ".join(rep.notes))

    def test_executor_reorg_claim_replay(self):
        # Manual reorg with the executor wrapper.
        leg0 = self.plan.legs[0]
        ex = SimulatedExecutor(start_time=1000, initial_balances=self.initial)
        r = ex.fund(leg0, self.plan)
        self.assertTrue(r.ok)
        r = ex.claim(leg0, bytes.fromhex(self.plan.secret), by=leg0.to_party)
        self.assertTrue(r.ok)
        chain = ex.chains[leg0.chain]
        self.assertEqual(chain.htlcs[leg0.leg_id].status, "claimed")
        ex.reorg(leg0.chain, 1)
        self.assertEqual(chain.htlcs[leg0.leg_id].status, "funded")
        self.assertEqual(chain.balance(leg0.to_party), 0)
        before = chain.total_supply()
        receipts = chain.mine_block(0)
        self.assertTrue(receipts[0].ok)
        self.assertEqual(chain.htlcs[leg0.leg_id].status, "claimed")
        self.assertEqual(chain.total_supply(), before)

    def test_executor_chain_asset_mismatch_rejected(self):
        # A chain id carrying a different native asset is refused (no wrapped coins).
        plan = self.plan
        bad_leg = plan.legs[0]
        existing = SimulatedChain("OTHER", start_time=1000, chain_id=bad_leg.chain)
        ex = SimulatedExecutor(start_time=1000, initial_balances=self.initial,
                               chains={bad_leg.chain: existing})
        rep = ex.execute(plan)
        self.assertFalse(rep.ok)
        self.assertTrue(any("native asset" in n for n in rep.notes))


class RealNetworkWallTests(unittest.TestCase):
    def test_real_executor_always_refuses_with_human_enable_message(self):
        plan, _, _, _ = gap_plan()
        ex = RealNetworkExecutor()
        leg = plan.legs[0]
        calls = [
            lambda: ex.fund(leg, plan),
            lambda: ex.claim(leg, bytes.fromhex(plan.secret)),
            lambda: ex.refund(leg),
            lambda: ex.execute(plan),
            lambda: require_human_enable("test"),
        ]
        for i, call in enumerate(calls):
            with self.subTest(i=i):
                with self.assertRaises(RealNetworkDisabled) as cm:
                    call()
                msg = str(cm.exception)
                self.assertIn("a person has to enable it", msg)
                self.assertIn("real network", msg)
                self.assertEqual(REAL_NETWORK_MESSAGE in msg or msg == REAL_NETWORK_MESSAGE or "a person has to enable it" in msg, True)

    def test_dry_run_touches_nothing(self):
        plan, _, _, _ = gap_plan()
        ex = DryRunExecutor()
        rep = ex.execute(plan)
        self.assertTrue(rep["dry_run"])
        self.assertTrue(rep["ok"])
        self.assertNotIn("balances", rep)
        rep2 = dry_run_plan(plan, now=1000, min_margin=100)
        self.assertTrue(rep2["ok"])
        self.assertTrue(rep2["dry_run"])
        # tampered plan not ok
        import dataclasses
        bad = dataclasses.replace(plan, secret_holder="stranger")
        self.assertFalse(dry_run_plan(bad)["ok"])


if __name__ == "__main__":
    unittest.main()
