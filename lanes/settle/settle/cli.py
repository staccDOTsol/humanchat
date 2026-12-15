"""Command-line entry point: dry run by default, never touches a network.

Examples:
    python -m settle --outbox rows.jsonl --quotes quotes.json --now 1700000000
    python -m settle --outbox rows.jsonl --quotes quotes.json --simulate
    python -m settle --live        # refuses: a person has to enable it
"""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any, Dict, List, Optional

from .engine import SettlementEngine
from .executor import REAL_NETWORK_MESSAGE, RealNetworkDisabled, SimulatedExecutor, require_human_enable
from .planner import PlannerConfig
from .transport import SettlementTransport
from .background import plan_behind_the_scenes


def _load_quotes(path: str) -> List[Dict[str, Any]]:
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if isinstance(data, dict) and "quotes" in data:
        data = data["quotes"]
    if not isinstance(data, list):
        raise ValueError("quotes file must be a JSON array or {\"quotes\": [...]}")
    return data


def _run_plan_simulated(engine: SettlementEngine, plan) -> Dict[str, Any]:
    """Seed each party generously with every asset it must give, then simulate."""
    initial: Dict[str, Dict[str, int]] = {}
    for leg in plan.legs:
        asset_bals = initial.setdefault(leg.asset, {})
        for party in plan.parties():
            asset_bals[party] = asset_bals.get(party, 0) + leg.amount
    executor = SimulatedExecutor(start_time=engine.config.now, initial_balances=initial)
    return executor.execute(plan).to_dict()


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="settle", description="SHA-256 HTLC settlement planner (dry run by default)")
    ap.add_argument("--outbox", help="JSONL file of settle outbox rows")
    ap.add_argument("--source", help="real humanchat outbox/ledger rows (JSON array or JSONL)")
    ap.add_argument("--sqlite", help="real humanchat SQLite file (opened read-only)")
    ap.add_argument("--quotes", help="JSON file of quotes")
    ap.add_argument("--now", type=int, default=0, help="planner clock (Unix seconds); default 0")
    ap.add_argument("--numeraire", default="QWEN", help="price numeraire ticker (default QWEN)")
    ap.add_argument("--min-profit-bps", type=int, default=0)
    ap.add_argument("--max-cycle-len", type=int, default=4)
    ap.add_argument("--margin", type=int, default=1800, help="timelock margin seconds")
    ap.add_argument("--base-lock", type=int, default=3600, help="shortest lock seconds")
    ap.add_argument("--simulate", action="store_true",
                    help="explicitly run plans on the in-memory simulated chains (default: dry run only)")
    ap.add_argument("--delivery-onion",
                    help="record pending settlement intents for Tor-only delivery to this v3 .onion URL "
                         "(no socket is opened by default)")
    ap.add_argument("--behind", action="store_true",
                    help="plan pending fork settlement intents as SHA-256 HTLC swaps and run them on the "
                         "simulated executor only (never signs, broadcasts or moves funds)")
    ap.add_argument("--live", action="store_true",
                    help="refused: a real-network broadcast needs a person to enable it")
    return ap


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.live:
            require_human_enable("--live")
        config = PlannerConfig(
            now=args.now, base_lock_seconds=args.base_lock,
            timelock_margin_seconds=args.margin,
        )
        engine = SettlementEngine(
            config, numeraire=args.numeraire, min_profit_bps=args.min_profit_bps,
            max_cycle_len=args.max_cycle_len,
        )
        out: Dict[str, Any] = {"dry_run": not args.simulate, "results": []}
        if args.quotes:
            engine.add_quotes(_load_quotes(args.quotes))
        if args.outbox:
            with open(args.outbox, "r", encoding="utf-8") as fh:
                for res in engine.ingest_jsonl(fh.read()):
                    out["results"].append(res.to_dict())
        if args.source:
            with open(args.source, "r", encoding="utf-8") as fh:
                for res in engine.ingest_source_text(fh.read()):
                    out["results"].append(res.to_dict())
        if args.sqlite:
            for res in engine.ingest_sqlite(args.sqlite):
                out["results"].append(res.to_dict())
        cycle_plans = engine.propose_cycles()
        gaps = engine.find_gaps()
        out["gaps"] = [g.to_dict() for g in gaps]
        out["rings"] = [r.to_dict() for r in engine.detect_rings()]
        out["prices"] = {k: v.to_dict() for k, v in engine.prices().items()}
        out["plans"] = [p.to_dict() for p in engine.plans.values()]
        if args.simulate:
            out["simulations"] = [_run_plan_simulated(engine, p) for p in engine.plans.values()]
        else:
            out["dry_runs"] = [engine.execute(p) for p in engine.plans.values()]
        if args.behind:
            run = plan_behind_the_scenes(engine)
            out["behind_the_scenes"] = run.operator_view()
            out["human"] = run.human_view()
        out["ledger"] = engine.ledger.snapshot()
        out["intents"] = engine.intents()
        if args.delivery_onion:
            transport = SettlementTransport()  # default: record pending only, no sockets
            out["deliveries"] = engine.queue_transport(transport, args.delivery_onion)
        print(json.dumps(out, indent=2, sort_keys=True))
        return 0
    except RealNetworkDisabled as exc:
        print(str(exc), file=sys.stderr)
        return 3
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
