"""Behind-the-scenes settlement swaps for pending fork settlement intents.

Humans never do swaps themselves; settlement is done for them, out of sight.
Every pending fork_settlement outbox row (adapted to a fork_delisted
settlement intent) is planned here as two-party SHA-256 HTLC atomic swaps into
each configured SHA-256 target chain (BTC, qwencoin and other SHA-256 chains),
and each plan is run only on the in-memory SimulatedExecutor.

Nothing here signs a real transaction, broadcasts, opens a socket or moves
funds. A real-network executor is refused (require_human_enable). Source rows
carry no amount, so legs use a nominal simulated notional (no real value).

The only thing a human screen may receive is settle.behind.human_projection:
{"message": "Settlement is handled out of sight."}.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Sequence, Tuple

from .behind import human_projection
from .executor import SimulatedExecutor, require_human_enable
from .planner import Plan, check_plan_integrity, check_timelock_safety
from .schema import TICKER_RE

DEFAULT_NUMERAIRE = "QWEN"
SHA256_TARGETS: Tuple[str, ...] = (
    "BTC", "QWEN", "BCH", "BSV", "NMC", "PPC", "XEC",
    "LTC", "DOGE", "DASH", "QTUM", "DGB", "SYS", "FTC", "VIA",
)
DEFAULT_NOTIONAL = 100_000  # nominal simulated units per leg; not a real amount
SETTLEMENT_SWAP_KIND = "settlement_swap"
SWAPPABLE_INTENT_KINDS = frozenset({"fork_delisted"})
DISAPPEARING_MODES: Tuple[str, ...] = ("never_funds", "funds_then_silent")


@dataclass
class BehindRun:
    plans: List[Plan] = field(default_factory=list)
    simulations: List[Dict[str, Any]] = field(default_factory=list)
    skipped: List[Dict[str, Any]] = field(default_factory=list)
    timeout_simulations: List[Dict[str, Any]] = field(default_factory=list)
    disappearing_simulations: List[Dict[str, Any]] = field(default_factory=list)

    def operator_view(self) -> Dict[str, Any]:
        """Internal/operator detail. Never send this to a human screen."""
        return {
            "mode": "simulated",
            "executed_on_real_network": False,
            "signed": False,
            "broadcast": False,
            "plans": [p.to_dict() for p in self.plans],
            "simulations": self.simulations,
            "timeout_simulations": self.timeout_simulations,
            "disappearing_simulations": self.disappearing_simulations,
            "skipped": self.skipped,
        }

    def human_view(self) -> Dict[str, Any]:
        return human_projection(self)


def _pair_for(target: str, numeraire: str) -> Tuple[str, str]:
    """(give, get): escrow gives the numeraire; for the numeraire target it gives BTC."""
    if target == numeraire:
        return ("BTC" if numeraire != "BTC" else "QWEN", target)
    return (numeraire, target)


def build_settlement_swap_plan(engine: Any, intent_id: str, give: str, get: str,
                               amount: int = DEFAULT_NOTIONAL) -> Plan:
    """Two-leg SHA-256 HTLC swap: escrow gives 'give', a maker gives 'get'.

    Leg 0 (escrow -> maker) has the later locktime; leg 1 (maker -> escrow)
    the earlier one. The escrow holds the secret, claims leg 1 (revealing it),
    then the maker claims leg 0.
    """
    for a in (give, get):
        if not TICKER_RE.fullmatch(a):
            raise ValueError(f"bad asset {a!r}")
    if give == get:
        raise ValueError("a settlement swap needs two different assets")
    if not isinstance(amount, int) or isinstance(amount, bool) or amount <= 0:
        raise ValueError("amount must be a positive integer")
    planner = engine.planner
    cfg = planner.config
    escrow = f"escrow:{intent_id}"
    maker = f"maker:{give}->{get}"
    label = f"settlement_swap:{intent_id}:{give}->{get}:{amount}:{cfg.now}"
    secret, secret_hash = planner._secret(label)
    plan_id = planner._plan_id(label, secret_hash)
    base = cfg.now + cfg.base_lock_seconds
    margin = cfg.timelock_margin_seconds
    legs = (
        planner._leg(plan_id, 0, escrow, maker, give, amount, secret_hash, base + margin),
        planner._leg(plan_id, 1, maker, escrow, get, amount, secret_hash, base),
    )
    return Plan(
        plan_id=plan_id, kind=SETTLEMENT_SWAP_KIND, secret=secret.hex(),
        secret_hash=secret_hash.hex(), secret_holder=escrow, legs=legs,
        input_asset=give, input_amount=amount, output_amount=amount,
        expected_profit=0, profit_bps=0, path=(give, get, give),
        source="behind_the_scenes", row_id=intent_id, created_at=cfg.now,
    )


def _initial_balances(plan: Plan) -> Dict[str, Dict[str, int]]:
    initial: Dict[str, Dict[str, int]] = {}
    for leg in plan.legs:
        bals = initial.setdefault(leg.asset, {})
        bals[leg.from_party] = bals.get(leg.from_party, 0) + leg.amount
    return initial


def _simulate(plan: Plan, now: int, *, absent: Dict[str, str] | None = None,
              timeout: bool = False) -> Dict[str, Any]:
    executor = SimulatedExecutor(start_time=now, initial_balances=_initial_balances(plan))
    if getattr(executor, "is_real_network", False):  # defensive; never true
        require_human_enable("execute")
    return executor.execute(plan, absent=absent, timeout=timeout).to_dict()


def _honest_parties_safe(plan: Plan, report: Dict[str, Any],
                         absent_parties: Sequence[str]) -> bool:
    """True when no non-absent party gave an outgoing leg and missed incoming."""
    claimed = {a["leg_id"] for a in report.get("actions", [])
               if a.get("ok") and a.get("action") == "claim"}
    absent = set(absent_parties)
    for party in plan.parties():
        if party in absent:
            continue
        outgoing = [leg for leg in plan.legs if leg.from_party == party]
        incoming = [leg for leg in plan.legs if leg.to_party == party]
        if any(leg.leg_id in claimed for leg in outgoing):
            if not all(leg.leg_id in claimed for leg in incoming):
                return False
    return True


def simulate_timeout(plan: Plan, now: int) -> Dict[str, Any]:
    """Simulate an all-honest timeout: no secret revealed, every leg refunds."""
    result = _simulate(plan, now, timeout=True)
    result["scenario"] = "timeout"
    result["honest_parties_safe"] = _honest_parties_safe(plan, result, ())
    return result


def simulate_disappearing(plan: Plan, now: int, party: str,
                          mode: str = "never_funds") -> Dict[str, Any]:
    """Simulate ``party`` disappearing in ``mode`` on a behind-the-scenes plan."""
    result = _simulate(plan, now, absent={party: mode})
    result["scenario"] = "disappearing"
    result["absent_party"] = party
    result["absent_mode"] = mode
    result["honest_parties_safe"] = _honest_parties_safe(plan, result, (party,))
    return result


def _delisted_tickers(engine: Any) -> set[str]:
    delisted: set[str] = set()
    ledger = getattr(engine, "ledger", None)
    if ledger is not None:
        delisted.update(getattr(ledger, "delisted_tickers", ()))
    book = getattr(engine, "book", None)
    if book is not None:
        delisted.update(getattr(book, "delisted", ()))
    return delisted


def _find_existing_plan(engine: Any, intent_id: str, give: str, get: str,
                        amount: int) -> Plan | None:
    """Find an already-stored behind-the-scenes plan for this intent/pair."""
    for plan in engine.plans.values():
        if (plan.kind == SETTLEMENT_SWAP_KIND and plan.source == "behind_the_scenes"
                and plan.row_id == intent_id and plan.input_amount == amount
                and len(plan.legs) == 2
                and plan.legs[0].asset == give and plan.legs[1].asset == get
                and plan.legs[0].amount == amount and plan.legs[1].amount == amount):
            return plan
    return None


def plan_behind_the_scenes(engine: Any, *, targets: Sequence[str] = SHA256_TARGETS,
                           numeraire: str = DEFAULT_NUMERAIRE,
                           amount: int = DEFAULT_NOTIONAL,
                           simulate: bool = True) -> BehindRun:
    """Plan (and simulate) swaps for every pending fork settlement intent.

    Re-running on the same engine reuses the already-planned swap for each
    (intent, target) pair, so plan ids are stable and no duplicate plans are
    stored even when the planner's secret factory is non-deterministic.
    Delisted assets (including a delisted requested target) are skipped and
    never appear in a plan.  Honest, timeout-refund and disappearing-
    counterparty simulations all run only on the in-memory SimulatedExecutor.
    """
    run = BehindRun()
    delisted = _delisted_tickers(engine)
    for intent in engine.intents():
        iid, kind = intent.get("id"), intent.get("kind")
        if intent.get("status") != "pending" or kind not in SWAPPABLE_INTENT_KINDS:
            run.skipped.append({"id": iid, "kind": kind, "reason": "not a pending fork settlement"})
            continue
        for target in targets:
            give, get = _pair_for(target, numeraire)
            if target in delisted or give in delisted or get in delisted:
                run.skipped.append({
                    "id": iid, "target": target, "reason": "delisted target or asset",
                    "delisted": sorted({a for a in (target, give, get) if a in delisted}),
                })
                continue
            existing = _find_existing_plan(engine, iid, give, get, amount)
            if existing is not None:
                plan = existing
            else:
                plan = build_settlement_swap_plan(engine, iid, give, get, amount)
                # Never store or emit a plan touching a delisted ticker.
                if any(asset in delisted for asset in plan.assets()):
                    run.skipped.append({
                        "id": iid, "target": target, "reason": "delisted target or asset",
                        "delisted": sorted(a for a in plan.assets() if a in delisted),
                    })
                    continue
            integrity = check_plan_integrity(plan)
            timing = check_timelock_safety(plan, now=engine.config.now)
            if not (integrity.ok and timing.ok):
                run.skipped.append({"id": iid, "target": target, "reason": "unsafe plan",
                                    "problems": list(integrity.problems) + list(timing.problems)})
                continue
            if plan.plan_id not in engine.plans:
                engine.plans[plan.plan_id] = plan
            run.plans.append(plan)
            if simulate:
                now = engine.config.now
                run.simulations.append(_simulate(plan, now))
                run.timeout_simulations.append(simulate_timeout(plan, now))
                for party in (plan.legs[0].from_party, plan.legs[1].from_party):
                    for mode in DISAPPEARING_MODES:
                        run.disappearing_simulations.append(
                            simulate_disappearing(plan, now, party, mode)
                        )
    return run
