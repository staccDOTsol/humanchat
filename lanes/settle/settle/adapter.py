"""Adapter from real humanchat SQLite/JSON rows to settle settlement intents.

Real humanchat outbox rows have the shape::

    {id: INTEGER, kind: TEXT, human_id: TEXT, payload: TEXT(JSON),
     status: TEXT = 'pending', created_at: INTEGER}

Real humanchat ledger rows (append-only standing) have the shape::

    {id: INTEGER, human_id: TEXT, delta: INTEGER, kind: TEXT,
     ref: TEXT|null, created_at: INTEGER}

This module accepts either shape as a JSON array, JSONL, or rows read
read-only from a SQLite file, and maps them to validated internal settlement
intents.  It never creates swaps, signs, sends, or broadcasts anything, and it
never opens a SQLite file for writing.  Source rows without an explicit ticker
(a ``fork_settlement`` row) get a deterministic ticker derived from the fork
commitment so quotes and plans can be matched to that fork.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import sqlite3
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

from .schema import FORK_RE, ID_RE, MAX_AMOUNT, TICKER_RE


class AdapterError(ValueError):
    """Raised when a source row/file cannot be adapted."""


# Real ledger kinds that are recognised by humanchat.  The vouch/slash subset
# becomes vouch-ledger projection rows; every ledger row also carries a signed
# standing delta that updates the human's standing total.
REAL_LEDGER_KINDS = frozenset({
    "vouch_lock", "vouch_unlock", "vouch_expire", "vouch_cancel",
    "vouch_slash", "chain_slash", "false_flag", "daily_earn", "founder_standing",
})
REAL_OUTBOX_KINDS = frozenset({"fork_settlement", "presale_hold"})

_RELEASE_KINDS = frozenset({"vouch_unlock", "vouch_expire", "vouch_cancel"})
_SLASH_KINDS = frozenset({"vouch_slash", "chain_slash"})


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def _sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def fork_ticker(commitment: str) -> str:
    """Deterministic valid ticker for a fork commitment with no ticker.

    ``"HF" + sha256(commitment)[:8].upper()`` is 10 uppercase alphanumerics and
    matches the settle ticker schema.  It is stable across runs and replays.
    """
    if not isinstance(commitment, str) or not FORK_RE.fullmatch(commitment):
        raise AdapterError("commitment: invalid fork commitment")
    return "HF" + _sha256_hex(commitment)[:8].upper()


def safe_id(value: Any, name: str = "human_id") -> str:
    """Map a real humanchat identifier to the settle identifier grammar.

    humanchat uses base64url ids, which can start with ``-`` or ``_`` whereas
    settle ids must start with an alphanumeric character.  Already-valid ids
    are returned unchanged; others get a deterministic ``hc.`` prefix.
    """
    if not isinstance(value, str) or not value:
        raise AdapterError(f"{name}: expected a non-empty string")
    if ID_RE.fullmatch(value):
        return value
    if len(value) <= 90:
        enc = base64.urlsafe_b64encode(value.encode("utf-8")).decode("ascii").rstrip("=")
        candidate = "hc." + enc
        if ID_RE.fullmatch(candidate):
            return candidate
    return "hc." + _sha256_hex(value)


def _require_row_id(row: Mapping[str, Any]) -> int:
    rid = row.get("id")
    if not _is_int(rid) or rid < 0:
        raise AdapterError("id: expected a non-negative integer source row id")
    return rid


def _require_created_at(row: Mapping[str, Any]) -> int:
    created = row.get("created_at", 0)
    if not _is_int(created) or created < 0 or created > MAX_AMOUNT:
        raise AdapterError("created_at: expected a non-negative integer")
    return created


def _require_kind(row: Mapping[str, Any]) -> str:
    kind = row.get("kind")
    if not isinstance(kind, str) or not (1 <= len(kind) <= 128):
        raise AdapterError("kind: expected a string of 1..128 chars")
    return kind


def _require_human_id(row: Mapping[str, Any]) -> str:
    hid = row.get("human_id")
    if not isinstance(hid, str) or not (1 <= len(hid) <= 256):
        raise AdapterError("human_id: expected a non-empty string")
    return hid


def _source_fingerprint(row: Mapping[str, Any]) -> str:
    """Stable fingerprint of a source row's content.

    Payload JSON strings are parsed before canonicalising, so equivalent JSON
    key order does not count as a conflict while any real content change does.
    """
    canon: Dict[str, Any] = dict(row)
    if "payload" in canon and isinstance(canon["payload"], str):
        try:
            canon["payload"] = json.loads(canon["payload"])
        except json.JSONDecodeError:
            pass
    try:
        material = _canonical_json(canon)
    except (TypeError, ValueError) as exc:
        raise AdapterError(f"row is not JSON-serialisable: {exc}")
    return _sha256_hex(material)


def detect_source(row: Any) -> str:
    if not isinstance(row, Mapping):
        raise AdapterError("source row must be a JSON object")
    keys = set(row.keys())
    if "kind" in keys and "human_id" in keys and "payload" in keys:
        return "outbox"
    if "kind" in keys and "human_id" in keys and "delta" in keys:
        return "ledger"
    if "kind" in keys and "payload" in keys:
        return "outbox"
    if "kind" in keys and "delta" in keys:
        return "ledger"
    raise AdapterError(
        "source row must be a humanchat outbox row (id, kind, human_id, payload, "
        "status, created_at) or ledger row (id, human_id, delta, kind, ref, created_at)"
    )


def _parse_payload(payload: Any) -> Any:
    if isinstance(payload, (dict, list)):
        return payload
    if isinstance(payload, str):
        try:
            return json.loads(payload)
        except json.JSONDecodeError as exc:
            raise AdapterError(f"payload: invalid JSON: {exc}")
    raise AdapterError("payload: expected JSON text or object")


def _ignored(source: str, row_id: str, source_kind: str, human_id: str,
             reason: str, ts: int, fingerprint: str,
             delta: Optional[int] = None) -> Dict[str, Any]:
    out = {
        "id": row_id, "kind": "ignored_intent", "source": source,
        "source_kind": source_kind[:128], "human_id": human_id,
        "reason": reason[:256], "ts": ts, "source_fingerprint": fingerprint,
    }
    if delta is not None:
        out["delta"] = delta
    return out


def adapt_outbox_row(row: Mapping[str, Any]) -> Dict[str, Any]:
    """Map one real humanchat ``outbox`` row to a settle internal row."""
    rid = _require_row_id(row)
    kind = _require_kind(row)
    human_raw = _require_human_id(row)
    human = safe_id(human_raw, "human_id")
    created = _require_created_at(row)
    status = row.get("status", "pending")
    if status is None:
        status = "pending"
    if not isinstance(status, str) or not (1 <= len(status) <= 32):
        raise AdapterError("status: expected a string of 1..32 chars")
    fp = _source_fingerprint(row)
    internal_id = f"outbox:{rid}"

    if kind == "fork_settlement":
        payload = _parse_payload(row.get("payload"))
        if not isinstance(payload, dict):
            raise AdapterError("fork_settlement payload: expected a JSON object")
        action = payload.get("action")
        if action != "delisted":
            return _ignored(
                "outbox", internal_id, kind, human,
                f"unsupported fork_settlement action {action!r}", created, fp,
            )
        commitment = payload.get("commitment")
        if not isinstance(commitment, str) or not FORK_RE.fullmatch(commitment):
            raise AdapterError("fork_settlement: commitment is missing or invalid")
        ticker = payload.get("ticker")
        if ticker is None:
            ticker = fork_ticker(commitment)
        elif not isinstance(ticker, str) or not TICKER_RE.fullmatch(ticker):
            raise AdapterError("fork_settlement: ticker is invalid")
        return {
            "id": internal_id, "kind": "fork_delisted", "fork": commitment,
            "ticker": ticker, "ts": created, "source_fingerprint": fp,
        }

    if kind == "presale_hold":
        low = status.lower()
        if low in ("cancelled", "canceled"):
            return {
                "id": internal_id, "kind": "presale_cancel", "human_id": human,
                "source_status": "cancelled", "ts": created,
                "source_fingerprint": fp,
            }
        if low == "pending":
            return {
                "id": internal_id, "kind": "presale_hold", "human_id": human,
                "source_status": "pending", "ts": created,
                "source_fingerprint": fp,
            }
        return _ignored(
            "outbox", internal_id, kind, human,
            f"unsupported presale_hold status {status!r}", created, fp,
        )

    reason = ("unknown outbox kind" if kind not in REAL_OUTBOX_KINDS
              else "outbox kind is not a settlement swap kind")
    return _ignored("outbox", internal_id, kind, human, reason, created, fp)


def adapt_ledger_row(row: Mapping[str, Any]) -> Dict[str, Any]:
    """Map one real humanchat append-only ``ledger`` row to a settle row."""
    rid = _require_row_id(row)
    kind = _require_kind(row)
    human_raw = _require_human_id(row)
    human = safe_id(human_raw, "human_id")
    delta = row.get("delta")
    if not _is_int(delta):
        raise AdapterError("delta: expected an integer")
    ref = row.get("ref", "")
    if ref is None:
        ref = ""
    if not isinstance(ref, str) or len(ref) > 256:
        raise AdapterError("ref: expected a string of at most 256 chars")
    created = _require_created_at(row)
    fp = _source_fingerprint(row)
    internal_id = f"ledger:{rid}"

    if kind == "vouch_lock":
        if delta >= 0:
            raise AdapterError("vouch_lock: delta must be negative")
        return {
            "id": internal_id, "kind": "standing_vouch_lock", "human_id": human,
            "amount": -delta, "ref": ref, "source_kind": kind, "ts": created,
            "source_fingerprint": fp,
        }
    if kind in _RELEASE_KINDS:
        if delta <= 0:
            raise AdapterError(f"{kind}: delta must be positive")
        return {
            "id": internal_id, "kind": "standing_vouch_release", "human_id": human,
            "amount": delta, "ref": ref, "source_kind": kind, "ts": created,
            "source_fingerprint": fp,
        }
    if kind in _SLASH_KINDS:
        if delta >= 0:
            raise AdapterError(f"{kind}: delta must be negative")
        return {
            "id": internal_id, "kind": "standing_vouch_slash", "human_id": human,
            "amount": -delta, "ref": ref, "source_kind": kind, "ts": created,
            "source_fingerprint": fp,
        }

    # Non-vouch ledger rows still carry a signed standing delta for the human.
    # They stay intent-only (no swaps/quotes/plans/fund movement) but the
    # delta is passed through so the ledger can maintain standing/rank/power.
    reason = ("unknown ledger kind" if kind not in REAL_LEDGER_KINDS
              else "ledger standing delta (intent-only)")
    return _ignored("ledger", internal_id, kind, human, reason, created, fp,
                    delta=delta)


def adapt_row(row: Any, *, source: Optional[str] = None) -> Dict[str, Any]:
    """Adapt one real outbox or ledger row (auto-detected unless ``source``)."""
    if source is not None and source not in ("outbox", "ledger"):
        raise AdapterError("source: expected 'outbox', 'ledger' or None")
    src = source or detect_source(row)
    if src == "outbox":
        return adapt_outbox_row(row)
    return adapt_ledger_row(row)


def adapt_rows(rows: Iterable[Any], *, source: Optional[str] = None) -> List[Dict[str, Any]]:
    return [adapt_row(row, source=source) for row in rows]


def _expand_envelope(obj: Any, out: List[Any]) -> None:
    if isinstance(obj, list):
        for item in obj:
            _expand_envelope(item, out)
    elif isinstance(obj, dict) and obj and set(obj.keys()) <= {"outbox", "ledger"} \
            and all(isinstance(v, list) for v in obj.values()):
        for key in ("outbox", "ledger"):
            for item in obj.get(key, []):
                out.append(item)
    else:
        out.append(obj)


def parse_source_text(text: str) -> List[Any]:
    """Parse a JSON array, JSONL, or ``{outbox, ledger}`` document."""
    if not isinstance(text, str):
        raise AdapterError("source text must be a string")
    body = text.lstrip("\ufeff").strip()
    if not body:
        return []
    rows: List[Any] = []
    try:
        parsed = json.loads(body)
    except json.JSONDecodeError:
        for lineno, line in enumerate(body.splitlines(), 1):
            if not line.strip():
                continue
            try:
                item = json.loads(line)
            except json.JSONDecodeError as exc:
                raise AdapterError(f"line {lineno}: invalid JSON: {exc}")
            if not isinstance(item, dict):
                raise AdapterError(f"line {lineno}: source row must be a JSON object")
            rows.append(item)
        return rows
    _expand_envelope(parsed, rows)
    return rows


def load_source_file(path: str) -> List[Dict[str, Any]]:
    """Read a JSON/JSONL source file and adapt every row."""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            text = fh.read()
    except OSError as exc:
        raise AdapterError(f"cannot read source file: {exc}")
    return adapt_rows(parse_source_text(text))


def load_sqlite(path: str) -> List[Dict[str, Any]]:
    """Read humanchat ``outbox`` and ``ledger`` rows from SQLite read-only."""
    p = Path(path)
    if not p.is_file():
        raise AdapterError(f"sqlite file not found: {path}")
    uri = p.resolve().as_uri() + "?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True)
    except sqlite3.Error as exc:
        raise AdapterError(f"cannot open sqlite read-only: {exc}")
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA query_only = ON")
        tables = {r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )}
        out: List[Dict[str, Any]] = []
        if "outbox" in tables:
            for r in conn.execute(
                "SELECT id, kind, human_id, payload, status, created_at "
                "FROM outbox ORDER BY id"
            ):
                out.append(adapt_outbox_row(dict(r)))
        if "ledger" in tables:
            for r in conn.execute(
                "SELECT id, human_id, delta, kind, ref, created_at "
                "FROM ledger ORDER BY id"
            ):
                out.append(adapt_ledger_row(dict(r)))
        return out
    except sqlite3.Error as exc:
        raise AdapterError(f"sqlite read failed: {exc}")
    finally:
        conn.close()


class HumanchatAdapter:
    """Convenience facade over the module-level adapter functions."""

    @staticmethod
    def fork_ticker(commitment: str) -> str:
        return fork_ticker(commitment)

    @staticmethod
    def adapt_row(row: Any, *, source: Optional[str] = None) -> Dict[str, Any]:
        return adapt_row(row, source=source)

    @staticmethod
    def adapt_rows(rows: Iterable[Any], *, source: Optional[str] = None) -> List[Dict[str, Any]]:
        return adapt_rows(rows, source=source)

    @staticmethod
    def parse_text(text: str) -> List[Dict[str, Any]]:
        return adapt_rows(parse_source_text(text))

    @staticmethod
    def load_file(path: str) -> List[Dict[str, Any]]:
        return load_source_file(path)

    @staticmethod
    def load_sqlite(path: str) -> List[Dict[str, Any]]:
        return load_sqlite(path)
