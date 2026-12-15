from settle.htlc import secret_for
from settle.parity import Quote
from settle.planner import Planner, PlannerConfig


def det_config(now=1000, base_lock_seconds=1000, timelock_margin_seconds=100, **kwargs):
    return PlannerConfig(
        now=now, base_lock_seconds=base_lock_seconds,
        timelock_margin_seconds=timelock_margin_seconds,
        secret_factory=lambda label: secret_for(label)[0], **kwargs,
    )


def triangle_quotes(mult=5):
    """Profitable HF1 -> HF2 -> QWEN -> HF1 when mult < 6 (the QWEN/HF2 ask is cheap)."""
    return [
        {"base": "QWEN", "quote": "HF1", "bid": {"num": 2, "den": 1},
         "ask": {"num": 2, "den": 1}, "fee_bps": 30, "risk_bps": 10},
        {"base": "HF1", "quote": "HF2", "bid": {"num": 3, "den": 1},
         "ask": {"num": 3, "den": 1}, "fee_bps": 30, "risk_bps": 10},
        {"base": "QWEN", "quote": "HF2", "bid": {"num": mult, "den": 1},
         "ask": {"num": mult, "den": 1}, "fee_bps": 30, "risk_bps": 10},
    ]


def balances_for_plan(plan, extra=0):
    """Seed every party with exactly the outgoing amount it must fund."""
    initial = {}
    for leg in plan.legs:
        bucket = initial.setdefault(leg.asset, {})
        bucket[leg.from_party] = bucket.get(leg.from_party, 0) + leg.amount + extra
    return initial


def gap_plan(query_config=None):
    cfg = query_config or det_config()
    from settle.parity import OrderBook
    book = OrderBook()
    book.add_quotes(triangle_quotes())
    gaps = book.find_gaps()
    assert gaps, "expected a profitable triangle"
    planner = Planner(cfg)
    return planner.build_cycle_plan(gaps[0]), planner, book, gaps[0]
