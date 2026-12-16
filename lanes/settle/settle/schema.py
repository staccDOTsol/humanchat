"""Validation and canonicalisation of settlement outbox rows.

The row JSON schema is documented in ``SCHEMA.md``.  This module is the single
source of truth for what a valid row looks like; both the ledger and the
engine validate every row before applying it.
"""

from __future__ import annotations

import json
import re
from typing import Any, Dict, Mapping

TICKER_RE = re.compile(r"^[A-Z][A-Z0-9]{1,9}$")
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
FORK_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
MAX_AMOUNT = 2**63 - 1

ROW_KINDS = (
    "vouch_lock", "unlock", "slash", "prover_pay", "fork_delisted",
    # Internal intent-only kinds produced by settle/adapter.py from real
    # humanchat rows.  They never create swap plans or move funds.
    "presale_hold", "presale_cancel", "ignored_intent",
    "standing_vouch_lock", "standing_vouch_release", "standing_vouch_slash",
)

_COMMON = {"id", "kind", "ts", "source_fingerprint"}
_ALLOWED = {
    "vouch_lock": _COMMON | {"voucher", "newcomer", "fork", "ticker", "amount"},
    "unlock": _COMMON | {"voucher", "newcomer", "fork", "ticker", "amount"},
    "slash": _COMMON | {"voucher", "newcomer", "fork", "ticker", "amount"},
    "prover_pay": _COMMON | {"prover", "payer", "asset", "chain", "amount", "lock_seconds"},
    "fork_delisted": _COMMON | {"fork", "ticker"},
    "presale_hold": _COMMON | {"human_id", "source_status"},
    "presale_cancel": _COMMON | {"human_id", "source_status"},
    "ignored_intent": _COMMON | {"source", "source_kind", "human_id", "reason", "delta"},
    "standing_vouch_lock": _COMMON | {"human_id", "amount", "ref", "source_kind"},
    "standing_vouch_release": _COMMON | {"human_id", "amount", "ref", "source_kind"},
    "standing_vouch_slash": _COMMON | {"human_id", "amount", "ref", "source_kind"},
}
_REQUIRED = {
    "vouch_lock": {"id", "kind", "voucher", "newcomer", "fork", "ticker", "amount"},
    "unlock": {"id", "kind", "voucher", "newcomer", "fork", "ticker", "amount"},
    "slash": {"id", "kind", "voucher", "newcomer", "fork", "ticker", "amount"},
    "prover_pay": {"id", "kind", "prover", "asset", "amount"},
    "fork_delisted": {"id", "kind", "fork", "ticker"},
    "presale_hold": {"id", "kind", "human_id"},
    "presale_cancel": {"id", "kind", "human_id"},
    "ignored_intent": {"id", "kind", "source", "source_kind"},
    "standing_vouch_lock": {"id", "kind", "human_id", "amount", "source_kind"},
    "standing_vouch_release": {"id", "kind", "human_id", "amount", "source_kind"},
    "standing_vouch_slash": {"id", "kind", "human_id", "amount", "source_kind"},
}


class SchemaError(ValueError):
    """Raised when an outbox row or quote does not match the schema."""


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _check_str(row: Mapping[str, Any], key: str, pattern=None, min_len: int = 1, max_len: int = 128) -> str:
    v = row.get(key)
    if not isinstance(v, str) or not (min_len <= len(v) <= max_len):
        raise SchemaError(f"{key}: expected a string of {min_len}..{max_len} chars")
    if pattern is not None and not pattern.fullmatch(v):
        raise SchemaError(f"{key}: invalid format")
    return v


def _check_amount(row: Mapping[str, Any], key: str = "amount") -> int:
    v = row.get(key)
    if not _is_int(v) or not (1 <= v <= MAX_AMOUNT):
        raise SchemaError(f"{key}: expected a positive integer")
    return v


def validate_row(row: Any) -> Dict[str, Any]:
    """Validate one outbox row and return a normalised shallow copy.

    Unknown fields are rejected so that one row cannot mean two things to two
    readers.  ``ts`` is optional, but when present must be a non-negative
    integer (Unix seconds).  Not every row needs ``ts``: the ledger is
    deterministic from the row order and idempotent by ``id``.
    """
    if isinstance(row, (bytes, bytearray)):
        try:
            row = json.loads(bytes(row).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise SchemaError(f"row is not valid JSON: {exc}")
    if not isinstance(row, Mapping):
        raise SchemaError("row must be a JSON object")

    kind = row.get("kind")
    if kind not in ROW_KINDS:
        raise SchemaError(f"kind: expected one of {', '.join(ROW_KINDS)}")
    allowed = _ALLOWED[kind]
    extra = set(row.keys()) - allowed
    if extra:
        raise SchemaError(f"unexpected field(s): {', '.join(sorted(extra))}")
    missing = _REQUIRED[kind] - set(row.keys())
    if missing:
        raise SchemaError(f"missing field(s): {', '.join(sorted(missing))}")

    out: Dict[str, Any] = {"id": _check_str(row, "id", ID_RE, 1, 128), "kind": kind}
    if "ts" in row and row["ts"] is not None:
        ts = row["ts"]
        if not _is_int(ts) or ts < 0 or ts > MAX_AMOUNT:
            raise SchemaError("ts: expected a non-negative integer")
        out["ts"] = ts
    else:
        out["ts"] = 0
    if "source_fingerprint" in row and row["source_fingerprint"] is not None:
        fp = row["source_fingerprint"]
        if not isinstance(fp, str) or not re.fullmatch(r"[0-9a-f]{64}", fp):
            raise SchemaError("source_fingerprint: expected 64 lowercase hex chars")
        out["source_fingerprint"] = fp

    if kind in ("vouch_lock", "unlock", "slash"):
        out["voucher"] = _check_str(row, "voucher", ID_RE)
        out["newcomer"] = _check_str(row, "newcomer", ID_RE)
        out["fork"] = _check_str(row, "fork", FORK_RE)
        out["ticker"] = _check_str(row, "ticker", TICKER_RE, 2, 10)
        out["amount"] = _check_amount(row)
    elif kind == "prover_pay":
        out["prover"] = _check_str(row, "prover", ID_RE)
        payer = row.get("payer", "treasury")
        if not isinstance(payer, str) or not ID_RE.fullmatch(payer):
            raise SchemaError("payer: invalid format")
        out["payer"] = payer
        out["asset"] = _check_str(row, "asset", TICKER_RE, 2, 10)
        chain = row.get("chain")
        if chain is None:
            out["chain"] = out["asset"].lower()
        elif not isinstance(chain, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", chain):
            raise SchemaError("chain: invalid format")
        else:
            out["chain"] = chain
        out["amount"] = _check_amount(row)
        if "lock_seconds" in row and row["lock_seconds"] is not None:
            ls = row["lock_seconds"]
            if not _is_int(ls) or not (60 <= ls <= 30 * 24 * 3600):
                raise SchemaError("lock_seconds: expected an integer in 60..2592000")
            out["lock_seconds"] = ls
        else:
            out["lock_seconds"] = 24 * 3600
    elif kind == "fork_delisted":
        out["fork"] = _check_str(row, "fork", FORK_RE)
        out["ticker"] = _check_str(row, "ticker", TICKER_RE, 2, 10)
    elif kind in ("presale_hold", "presale_cancel"):
        out["human_id"] = _check_str(row, "human_id", ID_RE)
        status = row.get("source_status", "pending" if kind == "presale_hold" else "cancelled")
        if not isinstance(status, str) or not (1 <= len(status) <= 32):
            raise SchemaError("source_status: expected a string of 1..32 chars")
        out["source_status"] = status
    elif kind == "ignored_intent":
        source = row.get("source")
        if source not in ("outbox", "ledger"):
            raise SchemaError("source: expected 'outbox' or 'ledger'")
        out["source"] = source
        out["source_kind"] = _check_str(row, "source_kind", None, 1, 128)
        human = row.get("human_id", "")
        if not isinstance(human, str) or len(human) > 128 or (human and not ID_RE.fullmatch(human)):
            raise SchemaError("human_id: invalid format")
        out["human_id"] = human
        reason = row.get("reason", "")
        if not isinstance(reason, str) or len(reason) > 256:
            raise SchemaError("reason: expected a string of at most 256 chars")
        out["reason"] = reason
        if "delta" in row and row["delta"] is not None:
            delta = row["delta"]
            if not _is_int(delta):
                raise SchemaError("delta: expected an integer")
            out["delta"] = delta
    elif kind in ("standing_vouch_lock", "standing_vouch_release", "standing_vouch_slash"):
        out["human_id"] = _check_str(row, "human_id", ID_RE)
        out["amount"] = _check_amount(row)
        ref = row.get("ref", "")
        if ref is None:
            ref = ""
        if not isinstance(ref, str) or len(ref) > 256:
            raise SchemaError("ref: expected a string of at most 256 chars")
        out["ref"] = ref
        source_kind = row.get("source_kind")
        expected = {
            "standing_vouch_lock": ("vouch_lock",),
            "standing_vouch_release": ("vouch_unlock", "vouch_expire", "vouch_cancel"),
            "standing_vouch_slash": ("vouch_slash", "chain_slash"),
        }[kind]
        if source_kind not in expected:
            raise SchemaError(f"source_kind: expected one of {', '.join(expected)}")
        out["source_kind"] = source_kind
    return out


def canonical_row(row: Mapping[str, Any]) -> str:
    """Stable JSON fingerprint of a validated row, used to detect conflicting
    replay of the same row id."""
    return json.dumps(row, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def parse_jsonl(text: str):
    """Parse JSONL outbox text into raw dict rows (blank lines skipped)."""
    rows = []
    for lineno, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError as exc:
            raise SchemaError(f"line {lineno}: invalid JSON: {exc}")
    return rows
