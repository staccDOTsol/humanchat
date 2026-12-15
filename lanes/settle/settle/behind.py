"""Human-facing projection for settlement state.

SPEC.md: no token, wallet, price or chain ever appears on a human's screen.
Settlement is handled behind the scenes.  A human screen may therefore receive
only a short notice that settlement is handled out of sight, or an empty
payload.  Operator and internal CLI output can remain detailed; anything meant
for a human screen must pass :func:`check_human_payload`.

:func:`human_projection` is deliberately state-independent: fork delists,
slashes, presale holds and parity cycles never leak into the human payload.
"""

from __future__ import annotations

import re
from decimal import Decimal
from typing import Any, Dict, Iterable, Set


class HumanVisibilityError(ValueError):
    """Raised when a payload meant for a human screen contains private settlement data."""


# Base terms that must never appear in a human-visible field or word.  Plural
# and simple inflected forms are matched by the token normaliser below.
FORBIDDEN_HUMAN_TERMS = (
    "token", "wallet", "price", "chain", "swap", "ticker", "secret",
    "plan", "quote", "htlc", "address", "txid", "bridge", "ordinal",
    "inscription", "amount",
)

# Chain and asset names must never reach a human screen either, even when the
# surrounding payload contains no other forbidden word.  These are matched as
# whole words/tokens (including plural and camelCase forms).
FORBIDDEN_CHAIN_TERMS = (
    # Qwencoin / hashfun chains.
    "qwen", "qwencoin",
    # Bitcoin and common SHA-256 chain tickers / names.
    "btc", "xbt", "bitcoin",
    "bch", "bitcoincash",
    "bsv", "bitcoinsv",
    "ltc", "litecoin",
    "doge", "dogecoin",
    "dash",
    "xec", "ecash",
    "qtum",
    "nmc", "namecoin",
    "ppc", "peercoin",
    "dgb", "digibyte",
    "sys", "syscoin",
    "ftc", "feathercoin",
    "via", "viacoin",
    # Other common crypto asset names that must not appear on a human screen.
    "sats", "satoshi", "satoshis",
    "sol", "usdc",
)

HUMAN_MESSAGE = "Settlement is handled out of sight."

_CAMEL_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")
_ALPHA_DIGIT_RE = re.compile(r"(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])")
_TOKEN_RE = re.compile(r"[A-Za-z0-9]+")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]")


def _tokens(text: str) -> Set[str]:
    spaced = _CAMEL_RE.sub(" ", text)
    spaced = _ALPHA_DIGIT_RE.sub(" ", spaced)
    out: Set[str] = set()
    # Include both camel/digit-split tokens and whole raw lower-case tokens so
    # mixed-case chain names such as "eCash" and "DigiByte" are caught too.
    for source in (spaced.lower(), text.lower()):
        for raw in _TOKEN_RE.findall(source):
            out.add(raw)
            if raw.endswith("ies") and len(raw) > 3:
                out.add(raw[:-3] + "y")
            if raw.endswith("es") and len(raw) > 2:
                out.add(raw[:-2])
            if raw.endswith("s") and len(raw) > 1:
                out.add(raw[:-1])
    return out


def _find_forbidden_terms(text: str) -> Set[str]:
    tokens = _tokens(text)
    # Compare against both the token set and the compacted key form so
    # snake_case / kebab-case field names such as "tx_id" are caught too.
    compact = _NON_ALNUM_RE.sub("", text.lower())
    found: Set[str] = set()
    for term in FORBIDDEN_HUMAN_TERMS:
        if term in tokens:
            found.add(term)
        elif term in compact and len(compact) <= 64:
            # Field names are short; for long prose values rely on token
            # matching to avoid false positives inside ordinary words.
            found.add(term)
    for term in FORBIDDEN_CHAIN_TERMS:
        if term in tokens:
            found.add(term)
    return found


def _check_value(value: Any, path: str, *, is_key: bool = False) -> None:
    if isinstance(value, str):
        found = _find_forbidden_terms(value)
        if is_key:
            compact = _NON_ALNUM_RE.sub("", value.lower())
            for term in FORBIDDEN_HUMAN_TERMS:
                if term in compact:
                    found.add(term)
        if found:
            raise HumanVisibilityError(
                f"human-visible field or word is forbidden at {path}: "
                + ", ".join(sorted(found))
            )
        if not is_key:
            # Digit-bearing tokens in human copy are amount-like; the safe
            # projection never contains them.
            spaced = _ALPHA_DIGIT_RE.sub(" ", _CAMEL_RE.sub(" ", value))
            for token in _TOKEN_RE.findall(spaced):
                if any(ch.isdigit() for ch in token):
                    raise HumanVisibilityError(
                        f"numeric amount-like token is forbidden in human-visible payload at {path}"
                    )
        return
    if isinstance(value, bool) or value is None:
        return
    if isinstance(value, (int, float, Decimal)):
        raise HumanVisibilityError(
            f"numeric value (amount-like) is forbidden in human-visible payload at {path}"
        )
    if isinstance(value, dict):
        for key, child in value.items():
            if not isinstance(key, str):
                raise HumanVisibilityError(
                    f"human-visible object keys must be strings at {path}"
                )
            _check_value(key, f"{path}.<key>", is_key=True)
            _check_value(child, f"{path}.{key}")
        return
    if isinstance(value, (list, tuple)):
        for index, child in enumerate(value):
            _check_value(child, f"{path}[{index}]")
        return
    raise HumanVisibilityError(
        f"unsupported value type for a human-visible payload at {path}: "
        f"{type(value).__name__}"
    )


def check_human_payload(payload: Any) -> Any:
    """Validate ``payload`` for a human screen and return it unchanged.

    Raises :class:`HumanVisibilityError` if any forbidden field name, word, or
    numeric amount is present.  Nested maps and lists are checked recursively.
    """
    _check_value(payload, "$")
    return payload


# Common alias used by callers/tests.
assert_human_safe = check_human_payload


def human_projection(state: Any = None) -> Dict[str, Any]:
    """Return the only payload a human screen may receive for settlement.

    ``state`` may be an engine, a snapshot, intents, a plan, or anything else;
    it is intentionally ignored so no private settlement detail can leak.
    The result is always the same safe notice and is validated before return.
    """
    payload: Dict[str, Any] = {"message": HUMAN_MESSAGE}
    check_human_payload(payload)
    return payload


# Friendly aliases.
project_for_human = human_projection
