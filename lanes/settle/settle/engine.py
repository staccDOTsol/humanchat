"""Settlement engine: outbox -> ledger -> quotes -> parity -> HTLC plans.

Dry run is the only default.  ``SettlementEngine.execute(plan)`` with no
executor returns a dry-run report and never touches a chain.  Passing a
:class:`~settle.executor.SimulatedExecutor` runs the plan on simulated chains.
A :class:`~settle.executor.RealNetworkExecutor` always raises
``RealNetworkDisabled`` saying that a person has to enable it.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Mapping, Optional, Tuple

from .adapter import (
    AdapterError, adapt_row, adapt_rows, load_sqlite, parse_source_text,
)
from .executor import (
    DryRunExecutor, Executor, RealNetworkDisabled, RealNetworkExecutor,
    SimulatedExecutor, dry_run_plan, require_human_enable,
)
from .ledger import ApplyResult, ConflictingReplayError, Ledger, LedgerError
from .parity import Gap, OrderBook, Price, Quote
from .planner import Plan, Planner, PlannerConfig, check_plan_integrity, check_timelock_safety
from .rings import Ring, detect_rings
from .schema import SchemaError, canonical_row, parse_jsonl, validate_row


@dataclass(frozen=True)
class IngestResult:
    row_id: str
    kind: str
    applied: bool
    duplicate: bool
    plan: Optional[Plan] = None
    removed_plan_ids: Tuple[str, ...] = ()
    removed_quotes: Tuple[Tuple[str, str, str], ...] = ()
    effects: Tuple[str, ...] = ()
    status: str = "pending"

    def to_dict(self) -> Dict[str, Any]:
        return {
            "row_id": self.row_id, "kind": self.kind, "applied": self.applied,
            "duplicate": self.duplicate, "plan": self.plan.to_dict() if self.plan else None,
            "removed_plan_ids": list(self.removed_plan_ids),
            "removed_quotes": [list(q) for q in self.removed_quotes],
            "effects": list(self.effects), "status": self.status,
        }


class SettlementEngine:
    def __init__(self, config: Optional[PlannerConfig] = None, *,
                 numeraire: str = "QWEN",
                 min_profit_bps: int = 0,
                 max_cycle_len: int = 4,
                 notional: int | Mapping[str, int] = 1_000_000) -> None:
        self.config = config or PlannerConfig(now=0)
        self.ledger = Ledger()
        self.book = OrderBook(numeraire=numeraire)
        self.planner = Planner(self.config)
        self.plans: Dict[str, Plan] = {}
        self.row_plans: Dict[str, str] = {}
        self.cancelled_plans: List[str] = []
        self.min_profit_bps = min_profit_bps
        self.max_cycle_len = max_cycle_len
        self.notional = notional
        # Dry run is the only default; no live switch exists in this build.
        self.dry_run_default = True

    # ------------------------------------------------------------ quotes
    def add_quote(self, quote: Quote | Mapping[str, Any]) -> Quote:
        q = self.book.add_quote(quote)
        if self.ledger.is_delisted(q.base) or self.ledger.is_delisted(q.quote):
            self.book.quotes.pop(q.key(), None)
            bad = q.base if self.ledger.is_delisted(q.base) else q.quote
            raise SchemaError(f"cannot quote delisted asset {bad}")
        return q

    def add_quotes(self, quotes: Iterable[Quote | Mapping[str, Any]]) -> None:
        for q in quotes:
            self.add_quote(q)

    def remove_quote(self, base: str, quote: str, venue: str = "book") -> bool:
        return self.book.remove_quote(base, quote, venue)

    def prices(self) -> Dict[str, Price]:
        prices = self.book.prices()
        for t in self.ledger.delisted_tickers:
            prices[t] = Price(0, 1)
        return prices

    def price(self, ticker: str, numeraire: Optional[str] = None) -> Price:
        if self.ledger.is_delisted(ticker):
            return Price(0, 1)
        return self.book.price(ticker, numeraire)

    # ------------------------------------------------------------ outbox
    def ingest(self, row: Any) -> IngestResult:
        """Apply one outbox row idempotently and update quotes/plans on delist.

        Replaying the same row returns ``duplicate=True`` and changes nothing
        (no new plan, no quote/plan removal repeated).  Reusing an id with
        different content raises :class:`ConflictingReplayError`.
        """
        norm = validate_row(row)
        row_id = norm["id"]
        seen = self.ledger.seen.get(row_id)
        if seen is not None:
            if seen[0] != canonical_row(norm):
                raise ConflictingReplayError(
                    f"outbox row id {row_id!r} was already applied with different content"
                )
            existing_plan = None
            pid = self.row_plans.get(row_id)
            if pid and pid in self.plans:
                existing_plan = self.plans[pid]
            return IngestResult(row_id=row_id, kind=norm["kind"], applied=False, duplicate=True,
                                plan=existing_plan)

        # Pre-build a prover-pay plan before touching the ledger so a planner
        # validation error leaves both ledger and plans unchanged.
        planned: Optional[Plan] = None
        if norm["kind"] == "prover_pay":
            req = {
                "row_id": row_id, "payer": norm["payer"], "prover": norm["prover"],
                "asset": norm["asset"], "chain": norm["chain"], "amount": norm["amount"],
                "lock_seconds": norm["lock_seconds"], "ts": norm["ts"],
            }
            planned = self.planner.build_prover_pay_plan(req)

        result: ApplyResult = self.ledger.apply(norm)
        if result.duplicate:
            existing_plan = None
            pid = self.row_plans.get(row_id)
            if pid and pid in self.plans:
                existing_plan = self.plans[pid]
            return IngestResult(row_id=row_id, kind=norm["kind"], applied=False, duplicate=True,
                                plan=existing_plan)

        if result.kind == "prover_pay" and planned is not None:
            if self.ledger.is_delisted(planned.legs[0].asset):
                # Cannot happen because the ledger rejects delisted assets, but
                # keep the invariant explicit.
                raise LedgerError("prover_pay asset is delisted")
            self.plans[planned.plan_id] = planned
            self.row_plans[row_id] = planned.plan_id
            return IngestResult(row_id=row_id, kind=result.kind, applied=True, duplicate=False,
                                plan=planned, effects=result.effects)

        if result.kind == "fork_delisted":
            ticker = result.delisted_ticker
            assert ticker is not None
            removed_quotes = tuple(self.book.delist(ticker))
            removed_plans = tuple(sorted(
                pid for pid, plan in self.plans.items() if plan.touches(ticker)
            ))
            for pid in removed_plans:
                del self.plans[pid]
            self.cancelled_plans.extend(removed_plans)
            # Also drop row->plan mappings for removed plans.
            self.row_plans = {rid: pid for rid, pid in self.row_plans.items() if pid in self.plans}
            return IngestResult(
                row_id=row_id, kind=result.kind, applied=True, duplicate=False,
                removed_plan_ids=removed_plans, removed_quotes=removed_quotes,
                effects=result.effects,
            )
        return IngestResult(row_id=row_id, kind=result.kind, applied=True, duplicate=False,
                            effects=result.effects)

    def ingest_jsonl(self, text: str) -> List[IngestResult]:
        out = []
        for row in parse_jsonl(text):
            out.append(self.ingest(row))
        return out

    # ------------------------------------------------- real humanchat rows
    def ingest_source_row(self, row: Any, *, source: Optional[str] = None) -> IngestResult:
        """Adapt and ingest one real humanchat outbox or ledger row."""
        return self.ingest(adapt_row(row, source=source))

    def ingest_source_rows(self, rows: Iterable[Any], *,
                           source: Optional[str] = None) -> List[IngestResult]:
        return [self.ingest(row) for row in adapt_rows(rows, source=source)]

    def ingest_source_text(self, text: str) -> List[IngestResult]:
        """Ingest real humanchat rows from a JSON array or JSONL document."""
        return self.ingest_source_rows(parse_source_text(text))

    def ingest_sqlite(self, path: str) -> List[IngestResult]:
        """Ingest real humanchat rows from a SQLite file opened read-only."""
        return [self.ingest(row) for row in load_sqlite(path)]

    def intents(self) -> List[Dict[str, Any]]:
        """Every accepted row as a pending settlement intent (never executes)."""
        return [dict(v) for _, v in sorted(self.ledger.pending_intents.items())]

    def queue_transport(self, transport: Any, destination: str, *,
                        allow_network: Optional[bool] = None) -> List[Dict[str, Any]]:
        """Hand pending settlement intents to the Tor-only transport.

        By default this only records pending deliveries (no socket, no funds
        moved).  Network posting requires explicit enablement on the transport
        or call, and even then is Tor-only to a v3 .onion destination.
        """
        return transport.enqueue_intents(self.intents(), destination,
                                         allow_network=allow_network)

    def delist_fork(self, ticker: str, fork: Optional[str] = None, row_id: Optional[str] = None) -> IngestResult:
        rid = row_id or f"delist:{ticker}:{fork or ticker}"
        return self.ingest({"id": rid, "kind": "fork_delisted", "fork": fork or ticker, "ticker": ticker})

    # ------------------------------------------------------------ parity plans
    def find_gaps(self) -> List[Gap]:
        return self.book.find_gaps(
            notional=self.notional, min_profit_bps=self.min_profit_bps,
            max_cycle_len=self.max_cycle_len,
        )

    def propose_cycles(self) -> List[Plan]:
        """Replace all auto-generated cycle plans with plans for current gaps.

        Any gap touching a delisted ticker is skipped defensively (the order
        book already removed its quotes, so no such gap can be found).  Plans
        of kind ``prover_pay`` are left alone.
        """
        for pid in [pid for pid, p in self.plans.items() if p.kind == "cycle"]:
            del self.plans[pid]
            self.cancelled_plans.append(pid)
        created: List[Plan] = []
        for gap in self.find_gaps():
            assets = set(gap.path)
            if assets & self.book.delisted or assets & self.ledger.delisted_tickers:
                continue
            plan = self.planner.build_cycle_plan(gap)
            if any(self.ledger.is_delisted(a) or self.book.is_delisted(a) for a in plan.assets()):
                continue
            self.plans[plan.plan_id] = plan
            created.append(plan)
        return created

    def plan_by_id(self, plan_id: str) -> Plan:
        if plan_id not in self.plans:
            raise KeyError(f"unknown or cancelled plan {plan_id}")
        return self.plans[plan_id]

    # ------------------------------------------------------------ rings
    def detect_rings(self, max_members: int = 5) -> List[Ring]:
        return detect_rings(self.ledger, max_members=max_members)

    # ------------------------------------------------------------ execution
    def execute(self, plan: Plan | str, executor: Optional[Executor] = None,
                absent: Optional[Mapping[str, str]] = None,
                policy: str = "honest") -> Any:
        """Dry run by default.  Never broadcasts to a real network.

        * ``executor is None`` or ``DryRunExecutor``: dry-run report only.
        * ``SimulatedExecutor``: in-memory simulation with optional absent
          counterparties.
        * ``RealNetworkExecutor`` (or anything declaring ``is_real_network``):
          raises :class:`RealNetworkDisabled`.
        """
        p = self.plan_by_id(plan) if isinstance(plan, str) else plan
        if executor is None or isinstance(executor, DryRunExecutor):
            return dry_run_plan(p, now=self.config.now,
                                min_margin=self.config.timelock_margin_seconds)
        if isinstance(executor, RealNetworkExecutor) or getattr(executor, "is_real_network", False):
            require_human_enable("execute")
        if isinstance(executor, SimulatedExecutor):
            return executor.execute(p, absent=absent, policy=policy)
        if isinstance(executor, Executor):
            return executor.execute(p)
        raise TypeError("executor must be an Executor implementation or None for dry run")

    def snapshot(self) -> Dict[str, Any]:
        return {
            "ledger": self.ledger.snapshot(),
            "quotes": { "|".join(k): q.to_dict() for k, q in sorted(self.book.quotes.items()) },
            "book_delisted": sorted(self.book.delisted),
            "plans": {pid: p.to_dict() for pid, p in sorted(self.plans.items())},
            "cancelled_plans": list(self.cancelled_plans),
            "intents": self.intents(),
        }
