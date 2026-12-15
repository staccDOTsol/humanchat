"""settle: dry-run-first SHA-256 HTLC settlement for humanchat's outbox.

Public API is re-exported here; see ``SCHEMA.md`` and ``README.md``.
"""

from .adapter import (
    AdapterError, HumanchatAdapter, adapt_ledger_row, adapt_outbox_row,
    adapt_row, adapt_rows, fork_ticker, load_source_file, load_sqlite,
    parse_source_text, safe_id,
)
from .behind import (
    FORBIDDEN_CHAIN_TERMS, FORBIDDEN_HUMAN_TERMS, HUMAN_MESSAGE,
    HumanVisibilityError, assert_human_safe, check_human_payload,
    human_projection, project_for_human,
)
from .engine import IngestResult, SettlementEngine
from .executor import (
    ChainError, DryRunExecutor, ExecutionReport, Executor, REAL_NETWORK_MESSAGE,
    RealNetworkDisabled, RealNetworkExecutor, Receipt, SimulatedChain,
    SimulatedExecutor, dry_run_plan, require_human_enable,
)
from .htlc import Contract, new_secret, party_pubkey, p2wsh_script, secret_for, sha256
from .ledger import ApplyResult, ConflictingReplayError, Ledger, LedgerError, Vouch
from .parity import (
    CrossPairGap, Edge, Gap, OrderBook, Price, Quote,
)
from .planner import (
    Leg, Plan, Planner, PlannerConfig, SafetyReport, check_plan_integrity,
    check_timelock_safety,
)
from .rings import Ring, detect_rings
from .schema import SchemaError, canonical_row, parse_jsonl, validate_row
from .transport import (
    ClearnetDestinationRejected, ClearnetRejected, NetworkDeliveryDisabled,
    OnionDestination, SettlementTransport, TorUnavailable, TransportError,
    build_delivery_envelope, get_qwen_blob_transport,
    load_qwen_blob_transport, open_onion_socket, post_blob, tor_http_request,
    validate_onion_destination, validate_onion_host,
)

__all__ = [
    "AdapterError", "ApplyResult", "ChainError", "ClearnetDestinationRejected",
    "ClearnetRejected", "ConflictingReplayError", "Contract",
    "CrossPairGap", "DryRunExecutor", "Edge", "ExecutionReport", "Executor",
    "FORBIDDEN_CHAIN_TERMS", "FORBIDDEN_HUMAN_TERMS", "Gap", "HUMAN_MESSAGE",
    "HumanVisibilityError",
    "HumanchatAdapter", "IngestResult", "Ledger", "LedgerError", "Leg",
    "NetworkDeliveryDisabled", "OnionDestination", "OrderBook",
    "Plan", "Planner", "PlannerConfig", "Price", "Quote", "REAL_NETWORK_MESSAGE",
    "RealNetworkDisabled", "RealNetworkExecutor", "Receipt", "Ring", "SafetyReport",
    "SchemaError", "SettlementEngine", "SettlementTransport", "SimulatedChain",
    "SimulatedExecutor", "TorUnavailable", "TransportError", "Vouch",
    "adapt_ledger_row", "adapt_outbox_row", "adapt_row", "adapt_rows",
    "assert_human_safe", "build_delivery_envelope", "canonical_row",
    "check_human_payload", "check_plan_integrity", "check_timelock_safety",
    "detect_rings", "dry_run_plan", "fork_ticker", "get_qwen_blob_transport",
    "human_projection", "load_qwen_blob_transport", "load_source_file",
    "load_sqlite", "new_secret", "open_onion_socket",
    "parse_jsonl", "parse_source_text", "party_pubkey", "p2wsh_script",
    "post_blob", "project_for_human", "require_human_enable", "safe_id",
    "secret_for", "sha256", "tor_http_request", "validate_onion_destination",
    "validate_onion_host", "validate_row",
]

__version__ = "0.1.0"
