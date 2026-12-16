"""Deterministic projection of settlement outbox rows.

The ledger keeps the standing/vouch side of settlement:

* ``locked[human]`` / ``free[human]`` vouch stake amounts;
* ``standing[human]``: sum of signed deltas from every real humanchat ledger
  row applied for that human (including founder/daily/false-flag/vouch rows),
  with ``rank`` (competition ranking, highest standing first) and ``power``
  (``max(0, standing // 25)``) recomputed after every standing change;
* one :class:`Vouch` per vouch lock (voucher -> newcomer's fork);
* ``holdings[(voucher, ticker)]``: a voucher's holding in the fork it vouched
  for.  Unlocking releases the locked standing but the holding stays until the
  fork is delisted or the vouch is slashed;
* ``delisted_tickers`` / ``delisted_forks``: once delisted, a fork never comes
  back, all its quotes/plans are removed by the engine, its price is zero and
  every voucher loses the holding.

Rows are idempotent by ``id``: replaying a byte-for-byte (or canonical JSON)
equal row is a no-op; reusing an ``id`` with different content raises
:class:`ConflictingReplayError`.  A failing row leaves the ledger unchanged.
"""

from __future__ import annotations

import copy
from dataclasses import dataclass, field, asdict
from typing import Any, Dict, Iterable, List, Mapping, Optional, Set, Tuple

from .schema import SchemaError, canonical_row, validate_row


class LedgerError(ValueError):
    """A valid-schema row violates ledger state (e.g. unlock without lock)."""


class ConflictingReplayError(LedgerError):
    """The same outbox row id was replayed with different content."""


@dataclass
class Vouch:
    voucher: str
    newcomer: str
    fork: str
    ticker: str
    amount: int
    locked_remaining: int
    holding: int
    status: str = "locked"  # locked | unlocked | slashed | delisted
    forfeited: bool = False
    lock_row: str = ""
    last_row: str = ""


@dataclass(frozen=True)
class ApplyResult:
    row_id: str
    kind: str
    applied: bool
    duplicate: bool
    plan_request: Optional[Dict[str, Any]] = None
    delisted_ticker: Optional[str] = None
    effects: Tuple[str, ...] = ()


class Ledger:
    def __init__(self) -> None:
        self.free: Dict[str, int] = {}
        self.locked: Dict[str, int] = {}
        # Standing is reconstructed only from real humanchat ledger deltas.
        # Synthetic internal outbox vouch rows never touch these totals, so a
        # real ledger vouch that also appears as an outbox row is not counted
        # twice.
        self.standing: Dict[str, int] = {}
        self.rank: Dict[str, int] = {}
        self.power: Dict[str, int] = {}
        self.standing_ledger: Dict[str, Dict[str, Any]] = {}
        self.vouches: Dict[Tuple[str, str, str, str], Vouch] = {}
        self.holdings: Dict[Tuple[str, str], int] = {}
        self.delisted_tickers: Set[str] = set()
        self.delisted_forks: Set[str] = set()
        self.seen: Dict[str, Tuple[str, str]] = {}  # row id -> (canonical row, kind)
        self.prover_pays: Dict[str, Dict[str, Any]] = {}
        self.total_slashed = 0
        # Real humanchat ledger rows mapped by settle/adapter.py.  The source
        # deltas are authoritative; these projections never invent balances.
        self.vouch_ledger: Dict[str, Dict[str, Any]] = {}
        self.source_stakes: Dict[Tuple[str, str], int] = {}
        self.presale_intents: Dict[str, Dict[str, Any]] = {}
        self.ignored_intents: Dict[str, Dict[str, Any]] = {}
        self.pending_intents: Dict[str, Dict[str, Any]] = {}

    # ------------------------------------------------------------ read views
    def locked_of(self, human: str) -> int:
        return self.locked.get(human, 0)

    def free_of(self, human: str) -> int:
        return self.free.get(human, 0)

    def standing_of(self, human: str) -> int:
        return self.standing.get(human, 0)

    def rank_of(self, human: str) -> Optional[int]:
        return self.rank.get(human)

    def power_of(self, human: str) -> int:
        return self.power.get(human, 0)

    def _record_standing(self, row_id: str, source_kind: str, human: str,
                         delta: int) -> None:
        """Apply one real ledger delta once and recompute ranks and power."""
        self.standing[human] = self.standing.get(human, 0) + delta
        self.standing_ledger[row_id] = {
            "id": row_id, "kind": source_kind, "human_id": human,
            "delta": delta, "status": "pending",
        }
        self._recompute_ranks()

    def _recompute_ranks(self) -> None:
        """Competition rank (1, 2, 2, 4) and vouch power for every human."""
        ordered = sorted(self.standing.items(), key=lambda kv: (-kv[1], kv[0]))
        ranks: Dict[str, int] = {}
        last_score: Optional[int] = None
        last_rank = 0
        for index, (human, score) in enumerate(ordered):
            if last_score is None or score != last_score:
                last_rank = index + 1
                last_score = score
            ranks[human] = last_rank
        self.rank = ranks
        # 25 is the vouch stake; power is how many vouches standing can afford.
        self.power = {
            human: max(0, score // 25) for human, score in self.standing.items()
        }

    def holding_of(self, voucher: str, ticker: str) -> int:
        return self.holdings.get((voucher, ticker), 0)

    def total_holding(self, ticker: str) -> int:
        return sum(v for (who, t), v in self.holdings.items() if t == ticker)

    def is_delisted(self, ticker: str) -> bool:
        return ticker in self.delisted_tickers

    def active_vouch_edges(self) -> List[Tuple[str, str, str]]:
        """(voucher, newcomer, ticker) for every non-delisted, non-slashed vouch
        with a positive remaining holding."""
        out = []
        for v in self.vouches.values():
            if v.status in ("locked", "unlocked") and v.holding > 0:
                out.append((v.voucher, v.newcomer, v.ticker))
        out.sort()
        return out

    def snapshot(self) -> Dict[str, Any]:
        return {
            "free": dict(sorted(self.free.items())),
            "locked": dict(sorted(self.locked.items())),
            "standing": dict(sorted(self.standing.items())),
            "rank": dict(sorted(self.rank.items())),
            "power": dict(sorted(self.power.items())),
            "standing_ledger": {
                k: dict(v) for k, v in sorted(self.standing_ledger.items())
            },
            "vouches": {
                "|".join(k): asdict(v) for k, v in sorted(self.vouches.items())
            },
            "holdings": {
                f"{who}:{ticker}": v for (who, ticker), v in sorted(self.holdings.items()) if v > 0
            },
            "delisted_tickers": sorted(self.delisted_tickers),
            "delisted_forks": sorted(self.delisted_forks),
            "seen": sorted(self.seen.keys()),
            "prover_pays": {k: dict(v) for k, v in sorted(self.prover_pays.items())},
            "total_slashed": self.total_slashed,
            "vouch_ledger": {k: dict(v) for k, v in sorted(self.vouch_ledger.items())},
            "source_stakes": {
                f"{human}:{ref}": amount
                for (human, ref), amount in sorted(self.source_stakes.items()) if amount > 0
            },
            "presale_intents": {k: dict(v) for k, v in sorted(self.presale_intents.items())},
            "ignored_intents": {k: dict(v) for k, v in sorted(self.ignored_intents.items())},
            "pending_intents": {k: dict(v) for k, v in sorted(self.pending_intents.items())},
        }

    # ------------------------------------------------------------ apply
    def apply(self, row: Any) -> ApplyResult:
        """Validate and apply one outbox row atomically and idempotently."""
        try:
            norm = validate_row(row)
        except SchemaError:
            raise
        fp = canonical_row(norm)
        row_id = norm["id"]
        prev = self.seen.get(row_id)
        if prev is not None:
            if prev[0] != fp:
                raise ConflictingReplayError(
                    f"outbox row id {row_id!r} was already applied with different content"
                )
            return ApplyResult(row_id=row_id, kind=norm["kind"], applied=False, duplicate=True)

        backup = copy.deepcopy(self.__dict__)
        try:
            result = self._apply_new(norm)
        except Exception:
            self.__dict__.clear()
            self.__dict__.update(backup)
            raise
        self.seen[row_id] = (fp, norm["kind"])
        # Every accepted row is a settlement intent recorded as pending.
        # Nothing in this package executes or broadcasts one.
        self.pending_intents[row_id] = {
            "id": row_id, "kind": norm["kind"], "status": "pending",
        }
        return result

    def _apply_new(self, row: Dict[str, Any]) -> ApplyResult:
        kind = row["kind"]
        row_id = row["id"]
        if kind == "vouch_lock":
            return self._apply_lock(row)
        if kind == "unlock":
            return self._apply_unlock(row)
        if kind == "slash":
            return self._apply_slash(row)
        if kind == "prover_pay":
            return self._apply_prover_pay(row)
        if kind == "fork_delisted":
            return self._apply_delisted(row)
        if kind in ("presale_hold", "presale_cancel"):
            return self._apply_presale(row)
        if kind == "ignored_intent":
            return self._apply_ignored(row)
        if kind == "standing_vouch_lock":
            return self._apply_standing_lock(row)
        if kind == "standing_vouch_release":
            return self._apply_standing_release(row)
        if kind == "standing_vouch_slash":
            return self._apply_standing_slash(row)
        raise AssertionError(f"unhandled kind {kind}")

    def _key(self, row: Mapping[str, Any]) -> Tuple[str, str, str, str]:
        return (row["voucher"], row["newcomer"], row["fork"], row["ticker"])

    def _apply_lock(self, row: Dict[str, Any]) -> ApplyResult:
        row_id = row["id"]
        ticker = row["ticker"]
        if ticker in self.delisted_tickers or row["fork"] in self.delisted_forks:
            raise LedgerError(f"cannot vouch for delisted fork {row['fork']} ({ticker})")
        key = self._key(row)
        if key in self.vouches:
            existing = self.vouches[key]
            if existing.status in ("locked", "unlocked"):
                raise LedgerError(f"vouch already exists for {key}")
        if row["voucher"] == row["newcomer"]:
            raise LedgerError("a human cannot vouch for itself")
        amount = row["amount"]
        v = Vouch(
            voucher=row["voucher"], newcomer=row["newcomer"], fork=row["fork"],
            ticker=ticker, amount=amount, locked_remaining=amount, holding=amount,
            status="locked", lock_row=row_id, last_row=row_id,
        )
        self.vouches[key] = v
        self.locked[row["voucher"]] = self.locked.get(row["voucher"], 0) + amount
        self.holdings[(row["voucher"], ticker)] = self.holdings.get((row["voucher"], ticker), 0) + amount
        return ApplyResult(row_id=row_id, kind="vouch_lock", applied=True, duplicate=False,
                           effects=("locked_stake", "holding_created"))

    def _find_vouch(self, row: Mapping[str, Any], allowed_status: Iterable[str]) -> Vouch:
        key = self._key(row)
        v = self.vouches.get(key)
        if v is None:
            raise LedgerError(f"no vouch matches {key}")
        if v.status not in tuple(allowed_status):
            raise LedgerError(f"vouch {key} is {v.status}, expected one of {tuple(allowed_status)}")
        return v

    def _apply_unlock(self, row: Dict[str, Any]) -> ApplyResult:
        v = self._find_vouch(row, ("locked",))
        amount = row["amount"]
        if amount > v.locked_remaining:
            raise LedgerError(
                f"unlock {amount} exceeds locked stake {v.locked_remaining} for vouch"
            )
        v.locked_remaining -= amount
        self.locked[v.voucher] = self.locked.get(v.voucher, 0) - amount
        self.free[v.voucher] = self.free.get(v.voucher, 0) + amount
        if v.locked_remaining == 0:
            v.status = "unlocked"
        v.last_row = row["id"]
        return ApplyResult(row_id=row["id"], kind="unlock", applied=True, duplicate=False,
                           effects=("stake_released",))

    def _apply_slash(self, row: Dict[str, Any]) -> ApplyResult:
        v = self._find_vouch(row, ("locked", "unlocked", "slashed", "delisted"))
        amount = row["amount"]
        effects = []
        # A vouch can lose its holding only once, and its stake is forfeited at
        # most once even if both a slash and a fork_delisted row arrive.
        if v.holding > 0:
            hk = (v.voucher, v.ticker)
            new_h = self.holdings.get(hk, 0) - v.holding
            if new_h > 0:
                self.holdings[hk] = new_h
            else:
                self.holdings.pop(hk, None)
            v.holding = 0
            effects.append("holding_lost")
        if not v.forfeited:
            from_locked = min(amount, v.locked_remaining)
            remaining = amount - from_locked
            if remaining > self.free.get(v.voucher, 0):
                raise LedgerError(
                    f"insufficient standing for {v.voucher}: need {amount}, "
                    f"locked for this vouch {v.locked_remaining}, free {self.free.get(v.voucher, 0)}"
                )
            v.locked_remaining -= from_locked
            self.locked[v.voucher] = self.locked.get(v.voucher, 0) - from_locked
            self.free[v.voucher] = self.free.get(v.voucher, 0) - remaining
            self.total_slashed += from_locked + remaining
            v.forfeited = True
            # A partial slash that leaves some of the stake locked keeps the
            # vouch unlockable so the remainder is not stranded forever.
            if v.status in ("locked", "unlocked") and v.locked_remaining == 0:
                v.status = "slashed"
            effects.append("stake_forfeited")
        v.last_row = row["id"]
        return ApplyResult(row_id=row["id"], kind="slash", applied=True, duplicate=False,
                           effects=tuple(effects))

    def _apply_prover_pay(self, row: Dict[str, Any]) -> ApplyResult:
        asset = row["asset"]
        if asset in self.delisted_tickers:
            raise LedgerError(f"cannot pay prover in delisted asset {asset}")
        self.prover_pays[row["id"]] = dict(row)
        return ApplyResult(
            row_id=row["id"], kind="prover_pay", applied=True, duplicate=False,
            plan_request={
                "kind": "prover_pay", "row_id": row["id"], "payer": row["payer"],
                "prover": row["prover"], "asset": asset, "chain": row["chain"],
                "amount": row["amount"], "lock_seconds": row["lock_seconds"], "ts": row["ts"],
            },
            effects=("prover_pay_requested",),
        )

    def _apply_delisted(self, row: Dict[str, Any]) -> ApplyResult:
        ticker, fork = row["ticker"], row["fork"]
        self.delisted_tickers.add(ticker)
        self.delisted_forks.add(fork)
        effects = ["fork_delisted"]
        # Every voucher holding this fork loses the holding; a still-locked
        # stake is forfeited, an already unlocked vouch loses up to its stake
        # from free standing (never below zero).
        for v in self.vouches.values():
            if v.fork != fork and v.ticker != ticker:
                continue
            if v.holding > 0:
                hk = (v.voucher, v.ticker)
                new_h = self.holdings.get(hk, 0) - v.holding
                if new_h > 0:
                    self.holdings[hk] = new_h
                else:
                    self.holdings.pop(hk, None)
                v.holding = 0
                effects.append("holding_lost")
            if not v.forfeited:
                if v.locked_remaining > 0:
                    lost = v.locked_remaining
                    v.locked_remaining = 0
                    self.locked[v.voucher] = self.locked.get(v.voucher, 0) - lost
                    self.total_slashed += lost
                    effects.append("locked_stake_forfeited")
                else:
                    # Already unlocked: lose the stake from free standing.
                    lost = min(v.amount, self.free.get(v.voucher, 0))
                    self.free[v.voucher] = self.free.get(v.voucher, 0) - lost
                    self.total_slashed += lost
                    effects.append("free_stake_lost")
                v.forfeited = True
            if v.status != "delisted":
                v.status = "delisted"
            v.last_row = row["id"]
        return ApplyResult(
            row_id=row["id"], kind="fork_delisted", applied=True, duplicate=False,
            delisted_ticker=ticker, effects=tuple(dict.fromkeys(effects)),
        )

    # ------------------------------------------------- real-row settlement intents
    def _apply_presale(self, row: Dict[str, Any]) -> ApplyResult:
        """Record a presale_hold / cancelled presale_hold intent only.

        Humans' presale reservations are not balances in this ledger and
        cannot be swapped; this records the intent as pending and touches no
        standing, holding, quote or plan.
        """
        kind = row["kind"]
        self.presale_intents[row["id"]] = {
            "id": row["id"], "kind": kind, "human_id": row["human_id"],
            "status": "pending", "source_status": row.get("source_status", ""),
            "ts": row["ts"],
        }
        effect = "presale_hold_recorded" if kind == "presale_hold" else "presale_cancel_recorded"
        return ApplyResult(row_id=row["id"], kind=kind, applied=True, duplicate=False,
                           effects=(effect,))

    def _apply_ignored(self, row: Dict[str, Any]) -> ApplyResult:
        """Record an unknown source kind as an ignored, pending intent.

        Ignored intents never become swaps, plans, holdings or balance moves.
        """
        entry = {
            "id": row["id"], "kind": "ignored_intent", "status": "pending",
            "source": row["source"], "source_kind": row["source_kind"],
            "human_id": row.get("human_id", ""), "reason": row.get("reason", ""),
            "ts": row["ts"],
        }
        if "delta" in row:
            entry["delta"] = row["delta"]
        self.ignored_intents[row["id"]] = entry
        effects = ["ignored_intent_recorded"]
        human = row.get("human_id", "")
        if "delta" in row and human:
            self._record_standing(
                row["id"], row["source_kind"], human, row["delta"],
            )
            effects.append("standing_updated")
        return ApplyResult(row_id=row["id"], kind="ignored_intent", applied=True,
                           duplicate=False, effects=tuple(effects))

    def _apply_standing_lock(self, row: Dict[str, Any]) -> ApplyResult:
        human = row["human_id"]
        amount = row["amount"]
        ref = row.get("ref", "")
        key = (human, ref if ref else f"row:{row['id']}")
        self.source_stakes[key] = self.source_stakes.get(key, 0) + amount
        self.locked[human] = self.locked.get(human, 0) + amount
        self.vouch_ledger[row["id"]] = {
            "id": row["id"], "kind": row["source_kind"], "bucket": "vouch_lock",
            "human_id": human, "delta": -amount, "amount": amount,
            "ref": ref, "ts": row["ts"], "status": "pending",
        }
        self._record_standing(row["id"], row["source_kind"], human, -amount)
        return ApplyResult(row_id=row["id"], kind="standing_vouch_lock", applied=True,
                           duplicate=False, effects=("vouch_ledger_recorded", "locked_stake",
                                                     "standing_updated"))

    def _apply_standing_release(self, row: Dict[str, Any]) -> ApplyResult:
        human = row["human_id"]
        amount = row["amount"]
        ref = row.get("ref", "")
        released = 0
        if ref:
            key = (human, ref)
            held = self.source_stakes.get(key, 0)
            if held > 0:
                released = min(amount, held)
                remaining = held - released
                if remaining > 0:
                    self.source_stakes[key] = remaining
                else:
                    self.source_stakes.pop(key, None)
        if released:
            self.locked[human] = max(0, self.locked.get(human, 0) - released)
        # The source row's positive delta is authoritative.  Any part matched
        # to a previously recorded lock is released from locked stake; an
        # unmatched remainder still credits free standing exactly as recorded.
        self.free[human] = self.free.get(human, 0) + amount
        self.vouch_ledger[row["id"]] = {
            "id": row["id"], "kind": row["source_kind"], "bucket": "unlock",
            "human_id": human, "delta": amount, "amount": amount,
            "released_from_locked": released, "ref": ref, "ts": row["ts"],
            "status": "pending",
        }
        self._record_standing(row["id"], row["source_kind"], human, amount)
        return ApplyResult(row_id=row["id"], kind="standing_vouch_release", applied=True,
                           duplicate=False, effects=("vouch_ledger_recorded", "stake_released",
                                                     "standing_updated"))

    def _apply_standing_slash(self, row: Dict[str, Any]) -> ApplyResult:
        human = row["human_id"]
        amount = row["amount"]
        remaining = amount
        debited_locked = 0
        for key in sorted(k for k in self.source_stakes if k[0] == human):
            if remaining <= 0:
                break
            take = min(remaining, self.source_stakes[key])
            if take <= 0:
                continue
            if take == self.source_stakes[key]:
                self.source_stakes.pop(key, None)
            else:
                self.source_stakes[key] -= take
            remaining -= take
            debited_locked += take
        if debited_locked:
            self.locked[human] = max(0, self.locked.get(human, 0) - debited_locked)
        debited_free = min(remaining, self.free.get(human, 0))
        if debited_free:
            self.free[human] = self.free.get(human, 0) - debited_free
            remaining -= debited_free
        # The source delta is the slash amount.  If the subset of source rows
        # supplied does not include enough prior credit, balances are clamped
        # at zero instead of inventing a balance the source rows do not have.
        self.total_slashed += amount
        self.vouch_ledger[row["id"]] = {
            "id": row["id"], "kind": row["source_kind"], "bucket": "slash",
            "human_id": human, "delta": -amount, "amount": amount,
            "debited_locked": debited_locked, "debited_free": debited_free,
            "uncovered": remaining, "ref": row.get("ref", ""), "ts": row["ts"],
            "status": "pending",
        }
        self._record_standing(row["id"], row["source_kind"], human, -amount)
        return ApplyResult(row_id=row["id"], kind="standing_vouch_slash", applied=True,
                           duplicate=False, effects=("vouch_ledger_recorded", "stake_forfeited",
                                                     "standing_updated"))
