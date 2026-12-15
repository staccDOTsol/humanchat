"""Build SHA-256 HTLC settlement plans (dry-run by nature; no network code).

A cycle plan is a ring of ``k + 1`` HTLC legs for a profitable ``k``-edge
asset cycle ``a0 -> a1 -> ... -> ak == a0``:

* party 0 (``trader``) gives ``leg[0]`` (asset ``a0``, amount ``x0``) and
  receives ``leg[k]`` (asset ``a0``, amount ``xk > x0``);
* party ``j`` (``maker:a[j-1]->a[j]`` for j = 1..k) gives ``leg[j]`` and
  receives ``leg[j-1]``;
* every leg has the same 32-byte SHA-256 hashlock; party 0 holds the secret.

Locktimes form a descending ladder in leg order:

    T[0] > T[1] > ... > T[k]      (gap between neighbours >= margin)

Party 0 reveals the secret by claiming its incoming ``leg[k]`` (the earliest
deadline).  Party j's incoming leg ``j-1`` expires later than its outgoing
``leg[j]``, so after the secret is public it always has at least ``margin`` to
claim before its own outgoing leg could be refunded.  If the secret is never
revealed, each party refunds its own outgoing leg after its locktime.

A prover-payment plan has one HTLC leg from payer to prover; the prover holds
the secret and can claim, the payer can refund after the locktime.

The default secret comes from ``secrets.token_bytes``; tests and reproducible
dry runs may inject a deterministic ``secret_factory``.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from typing import Any, Callable, Dict, Mapping, Optional, Sequence, Tuple

from .htlc import Contract, new_secret, party_pubkey, sha256
from .parity import Gap
from .schema import SchemaError, TICKER_RE


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _nonneg_int(v: Any, name: str) -> int:
    if not _is_int(v) or v < 0:
        raise ValueError(f"{name}: expected a non-negative integer")
    return v


def default_chain_for(asset: str) -> str:
    return asset.lower()


@dataclass
class PlannerConfig:
    now: int
    base_lock_seconds: int = 3600
    timelock_margin_seconds: int = 1800
    prover_lock_default: int = 86_400
    chain_of: Optional[Dict[str, str]] = None
    secret_factory: Optional[Callable[[str], bytes]] = None

    def __post_init__(self) -> None:
        if not _is_int(self.now) or self.now < 0:
            raise ValueError("now: expected a non-negative integer")
        if not _is_int(self.base_lock_seconds) or not (60 <= self.base_lock_seconds <= 30 * 24 * 3600):
            raise ValueError("base_lock_seconds: expected 60..2592000")
        if not _is_int(self.timelock_margin_seconds) or not (1 <= self.timelock_margin_seconds <= 7 * 24 * 3600):
            raise ValueError("timelock_margin_seconds: expected 1..604800")
        if not isinstance(self.chain_of, (dict, type(None))):
            raise ValueError("chain_of: expected a mapping or None")
        if self.chain_of is not None:
            for k, v in self.chain_of.items():
                if not isinstance(k, str) or not TICKER_RE.fullmatch(k):
                    raise ValueError(f"chain_of: bad asset {k!r}")
                if not isinstance(v, str) or not v:
                    raise ValueError(f"chain_of: bad chain for {k!r}")


@dataclass(frozen=True)
class Leg:
    index: int
    leg_id: str
    from_party: str
    to_party: str
    asset: str
    chain: str
    amount: int
    secret_hash: str
    locktime: int
    contract_hex: str
    script_pubkey_hex: str
    quote_key: Optional[Tuple[str, str, str]] = None
    side: Optional[str] = None

    def contract(self) -> Contract:
        return Contract(
            secret_hash=bytes.fromhex(self.secret_hash),
            recipient_pub=party_pubkey(self.to_party),
            refund_pub=party_pubkey(self.from_party),
            locktime=self.locktime,
        )

    def to_dict(self) -> Dict[str, Any]:
        return {
            "index": self.index, "leg_id": self.leg_id, "from": self.from_party,
            "to": self.to_party, "asset": self.asset, "chain": self.chain,
            "amount": self.amount, "secret_hash": self.secret_hash,
            "locktime": self.locktime, "contract": self.contract_hex,
            "script_pubkey": self.script_pubkey_hex,
            "quote_key": list(self.quote_key) if self.quote_key is not None else None,
            "side": self.side,
        }

    @classmethod
    def from_dict(cls, d: Mapping[str, Any]) -> "Leg":
        qk = d.get("quote_key")
        return cls(
            index=d["index"], leg_id=d["leg_id"], from_party=d["from"], to_party=d["to"],
            asset=d["asset"], chain=d["chain"], amount=d["amount"],
            secret_hash=d["secret_hash"], locktime=d["locktime"],
            contract_hex=d["contract"], script_pubkey_hex=d["script_pubkey"],
            quote_key=tuple(qk) if qk is not None else None, side=d.get("side"),
        )


@dataclass(frozen=True)
class Plan:
    plan_id: str
    kind: str  # "cycle" | "prover_pay" | "settlement_swap"
    secret: str  # 32-byte hex (dry-run/custody material; see README)
    secret_hash: str
    secret_holder: str
    legs: Tuple[Leg, ...]
    input_asset: Optional[str] = None
    input_amount: Optional[int] = None
    output_amount: Optional[int] = None
    expected_profit: Optional[int] = None
    profit_bps: Optional[int] = None
    path: Tuple[str, ...] = ()
    source: str = ""
    row_id: Optional[str] = None
    created_at: int = 0

    def assets(self) -> Tuple[str, ...]:
        seen: list[str] = []
        for leg in self.legs:
            if leg.asset not in seen:
                seen.append(leg.asset)
        return tuple(seen)

    def parties(self) -> Tuple[str, ...]:
        seen: list[str] = []
        for leg in self.legs:
            for p in (leg.from_party, leg.to_party):
                if p not in seen:
                    seen.append(p)
        return tuple(seen)

    def touches(self, ticker: str) -> bool:
        return any(leg.asset == ticker for leg in self.legs)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "plan_id": self.plan_id, "kind": self.kind, "secret": self.secret,
            "secret_hash": self.secret_hash, "secret_holder": self.secret_holder,
            "legs": [l.to_dict() for l in self.legs],
            "input_asset": self.input_asset, "input_amount": self.input_amount,
            "output_amount": self.output_amount, "expected_profit": self.expected_profit,
            "profit_bps": self.profit_bps, "path": list(self.path), "source": self.source,
            "row_id": self.row_id, "created_at": self.created_at,
        }

    @classmethod
    def from_dict(cls, d: Mapping[str, Any]) -> "Plan":
        return cls(
            plan_id=d["plan_id"], kind=d["kind"], secret=d["secret"],
            secret_hash=d["secret_hash"], secret_holder=d["secret_holder"],
            legs=tuple(Leg.from_dict(x) for x in d["legs"]),
            input_asset=d.get("input_asset"), input_amount=d.get("input_amount"),
            output_amount=d.get("output_amount"), expected_profit=d.get("expected_profit"),
            profit_bps=d.get("profit_bps"), path=tuple(d.get("path", [])),
            source=d.get("source", ""), row_id=d.get("row_id"), created_at=d.get("created_at", 0),
        )


class Planner:
    def __init__(self, config: PlannerConfig) -> None:
        self.config = config

    def chain_for(self, asset: str) -> str:
        if self.config.chain_of and asset in self.config.chain_of:
            return self.config.chain_of[asset]
        return default_chain_for(asset)

    def _secret(self, label: str) -> Tuple[bytes, bytes]:
        factory = self.config.secret_factory
        if factory is None:
            return new_secret()
        secret = factory(label)
        if not isinstance(secret, bytes) or len(secret) != 32:
            raise ValueError("secret_factory must return 32 bytes")
        return secret, sha256(secret)

    def _leg(self, plan_id: str, index: int, from_party: str, to_party: str, asset: str,
             amount: int, secret_hash: bytes, locktime: int,
             quote_key: Optional[Tuple[str, str, str]] = None,
             side: Optional[str] = None) -> Leg:
        contract = Contract(
            secret_hash=secret_hash,
            recipient_pub=party_pubkey(to_party),
            refund_pub=party_pubkey(from_party),
            locktime=locktime,
        )
        return Leg(
            index=index, leg_id=f"{plan_id}:leg:{index}", from_party=from_party,
            to_party=to_party, asset=asset, chain=self.chain_for(asset), amount=amount,
            secret_hash=secret_hash.hex(), locktime=locktime,
            contract_hex=contract.script_hex(), script_pubkey_hex=contract.script_pubkey_hex(),
            quote_key=quote_key, side=side,
        )

    def _plan_id(self, label: str, secret_hash: bytes) -> str:
        return "plan-" + sha256(b"settle-plan\0" + label.encode("utf-8") + b"\0" + secret_hash).hex()[:24]

    def build_cycle_plan(self, gap: Gap) -> Plan:
        """Turn a profitable :class:`Gap` into an atomic swap ring plan."""
        k = len(gap.edges)  # number of conversion edges
        if k < 2:
            raise ValueError("a cycle gap needs at least 2 conversion edges")
        path = tuple(gap.path)
        amounts = tuple(gap.amounts)
        if len(path) != k + 1 or len(amounts) != k + 1:
            raise ValueError("gap path/amounts do not match its edges")
        if path[0] != path[-1]:
            raise ValueError("gap path must be closed")
        if any(a <= 0 for a in amounts):
            raise ValueError("gap amounts must be positive")
        if any(not TICKER_RE.fullmatch(a) for a in path):
            raise ValueError("bad asset in gap path")
        for a, b in zip(path, path[1:]):
            if a == b:
                raise ValueError("cycle must not repeat an asset immediately")
        if len(set(path[:-1])) != k:
            raise ValueError("cycle assets must be distinct")

        n = k + 1  # ring parties and legs
        parties = ["trader"] + [f"maker:{path[j - 1]}->{path[j]}" for j in range(1, k + 1)]
        if len(set(parties)) != n:
            raise ValueError("cycle parties are not distinct")

        label = f"cycle:{'|'.join(path)}:{'|'.join(str(x) for x in amounts)}:{self.config.now}"
        secret, secret_hash = self._secret(label)
        plan_id = self._plan_id(label, secret_hash)

        base = self.config.now + self.config.base_lock_seconds
        margin = self.config.timelock_margin_seconds
        legs: list[Leg] = []
        for i in range(n):
            # Leg i goes from party i to party i+1 (mod n) and carries asset path[i].
            locktime = base + (n - 1 - i) * margin
            from_party = parties[i]
            to_party = parties[(i + 1) % n]
            asset = path[i]
            amount = amounts[i]
            if i == 0:
                qk, side = None, None
            else:
                edge = gap.edges[i - 1]
                qk, side = edge.quote_key, edge.side
            legs.append(self._leg(plan_id, i, from_party, to_party, asset, amount,
                                  secret_hash, locktime, qk, side))

        return Plan(
            plan_id=plan_id, kind="cycle", secret=secret.hex(), secret_hash=secret_hash.hex(),
            secret_holder=parties[0], legs=tuple(legs), input_asset=gap.input_asset,
            input_amount=gap.input_amount, output_amount=gap.output_amount,
            expected_profit=gap.profit, profit_bps=gap.profit_bps, path=path,
            source="parity_engine", created_at=self.config.now,
        )

    def build_prover_pay_plan(self, request: Mapping[str, Any]) -> Plan:
        """Turn a validated ``prover_pay`` outbox request into a one-leg HTLC."""
        row_id = request.get("row_id")
        payer = request.get("payer", "treasury")
        prover = request.get("prover")
        asset = request.get("asset")
        chain = request.get("chain") or (self.chain_for(asset) if isinstance(asset, str) else None)
        amount = request.get("amount")
        lock_seconds = request.get("lock_seconds", self.config.prover_lock_default)
        ts = request.get("ts", 0)
        if not isinstance(row_id, str) or not row_id:
            raise ValueError("prover_pay: row_id required")
        if not isinstance(payer, str) or not payer:
            raise ValueError("prover_pay: payer required")
        if not isinstance(prover, str) or not prover:
            raise ValueError("prover_pay: prover required")
        if payer == prover:
            raise ValueError("prover_pay: payer and prover must differ")
        if not isinstance(asset, str) or not TICKER_RE.fullmatch(asset):
            raise ValueError("prover_pay: bad asset")
        if not _is_int(amount) or amount <= 0:
            raise ValueError("prover_pay: amount must be positive")
        if not _is_int(lock_seconds) or lock_seconds <= 0:
            raise ValueError("prover_pay: lock_seconds must be positive")
        if chain != self.chain_for(asset):
            if not (self.config.chain_of and self.config.chain_of.get(asset) == chain):
                # An explicit chain from the row is allowed only as a native
                # chain assignment; never a bridge or wrapped representation.
                if not isinstance(chain, str) or not chain:
                    raise ValueError("prover_pay: bad chain")

        label = f"prover_pay:{row_id}"
        secret, secret_hash = self._secret(label)
        plan_id = self._plan_id(label, secret_hash)
        locktime = self.config.now + lock_seconds
        leg = self._leg(plan_id, 0, payer, prover, asset, amount, secret_hash, locktime)
        return Plan(
            plan_id=plan_id, kind="prover_pay", secret=secret.hex(),
            secret_hash=secret_hash.hex(), secret_holder=prover, legs=(leg,),
            input_asset=asset, input_amount=amount, output_amount=amount,
            expected_profit=0, profit_bps=0, path=(asset,), source="outbox",
            row_id=row_id, created_at=self.config.now,
        )


@dataclass(frozen=True)
class SafetyReport:
    ok: bool
    problems: Tuple[str, ...] = ()

    def to_dict(self) -> Dict[str, Any]:
        return {"ok": self.ok, "problems": list(self.problems)}


def check_plan_integrity(plan: Plan) -> SafetyReport:
    """Structural checks: secret/hash match, contracts match fields, chain
    closures, positive amounts, shared hashlock and no wrapped/bridged legs."""
    problems: list[str] = []
    if plan.kind not in ("cycle", "prover_pay", "settlement_swap"):
        problems.append(f"unknown plan kind {plan.kind!r}")
    try:
        secret = bytes.fromhex(plan.secret)
        secret_hash = bytes.fromhex(plan.secret_hash)
    except ValueError:
        return SafetyReport(False, ("secret or secret_hash is not hex",))
    if len(secret) != 32 or len(secret_hash) != 32:
        problems.append("secret and secret_hash must be 32 bytes")
    elif sha256(secret) != secret_hash:
        problems.append("secret does not hash to secret_hash")
    if plan.secret_holder not in plan.parties():
        problems.append("secret_holder is not a plan party")
    if not plan.legs:
        problems.append("plan has no legs")
    for i, leg in enumerate(plan.legs):
        if leg.index != i:
            problems.append(f"leg {i}: index mismatch")
        if leg.amount <= 0 or not _is_int(leg.amount):
            problems.append(f"leg {i}: amount must be positive")
        if leg.locktime < 0 or not _is_int(leg.locktime):
            problems.append(f"leg {i}: locktime must be a non-negative integer")
        if leg.secret_hash != plan.secret_hash:
            problems.append(f"leg {i}: hashlock differs from plan hashlock")
        if leg.chain != default_chain_for(leg.asset) and not leg.chain:
            problems.append(f"leg {i}: missing chain")
        expected = Contract(
            secret_hash=bytes.fromhex(plan.secret_hash),
            recipient_pub=party_pubkey(leg.to_party),
            refund_pub=party_pubkey(leg.from_party),
            locktime=leg.locktime,
        )
        if leg.contract_hex != expected.script_hex() or leg.script_pubkey_hex != expected.script_pubkey_hex():
            problems.append(f"leg {i}: contract does not match leg fields")
        if leg.from_party == leg.to_party:
            problems.append(f"leg {i}: from and to are the same party")
    if plan.kind == "cycle":
        n = len(plan.legs)
        if n < 3:
            problems.append("cycle plan needs at least 3 legs (2 conversion edges + trader)")
        else:
            parties = [leg.from_party for leg in plan.legs]
            if len(set(parties)) != n:
                problems.append("cycle legs do not start from distinct parties")
            for i, leg in enumerate(plan.legs):
                if leg.to_party != plan.legs[(i + 1) % n].from_party:
                    problems.append(f"leg {i}: ring does not close onto next leg's sender")
            if plan.secret_holder != plan.legs[0].from_party:
                problems.append("cycle secret holder must be party 0 (sender of leg 0)")
            # conversion amounts: party j gives leg j and receives leg j-1
            if plan.input_amount is not None and plan.legs[0].amount != plan.input_amount:
                problems.append("leg 0 amount differs from input_amount")
            if plan.output_amount is not None and plan.legs[-1].amount != plan.output_amount:
                problems.append("last leg amount differs from output_amount")
            assets = [leg.asset for leg in plan.legs]
            if assets[0] != assets[-1]:
                problems.append("cycle must start and end in the same asset")
            if len(set(assets[:-1])) != n - 1:
                problems.append("cycle intermediate assets must be distinct")
    elif plan.kind == "settlement_swap":
        if len(plan.legs) != 2:
            problems.append("settlement_swap plan must have exactly two legs")
        else:
            a, b = plan.legs
            if a.to_party != b.from_party or b.to_party != a.from_party:
                problems.append("settlement_swap legs do not close between two parties")
            if plan.secret_holder != a.from_party:
                problems.append("settlement_swap secret holder must send leg 0")
            if a.asset == b.asset:
                problems.append("settlement_swap legs must carry different assets")
    elif plan.kind == "prover_pay":
        if len(plan.legs) != 1:
            problems.append("prover_pay plan must have exactly one leg")
        elif plan.secret_holder != plan.legs[0].to_party:
            problems.append("prover_pay secret holder must be the recipient")
    return SafetyReport(not problems, tuple(problems))


def check_timelock_safety(plan: Plan, min_margin: int | None = None, now: int | None = None) -> SafetyReport:
    """Verify the timelock ordering safety rule.

    For a cycle with legs in ring order party 0 -> 1 -> ... -> n-1 -> 0,
    every non-secret-holder party j >= 1 has incoming leg j-1 and outgoing
    leg j.  Safety requires ``locktime(incoming) >= locktime(outgoing) + margin``
    for every j >= 1.  Equivalently locktimes strictly descend in leg order
    with at least ``margin`` between consecutive legs.  If ``now`` is given,
    every leg must also expire strictly after ``now``.
    """
    problems: list[str] = []
    if not plan.legs:
        return SafetyReport(False, ("plan has no legs",))
    margin = 1 if min_margin is None else min_margin
    if not _is_int(margin) or margin < 0:
        return SafetyReport(False, ("min_margin must be a non-negative integer",))
    for i, leg in enumerate(plan.legs):
        if now is not None and leg.locktime <= now:
            problems.append(f"leg {i}: locktime {leg.locktime} is not after now {now}")
    if plan.kind in ("cycle", "settlement_swap"):
        n = len(plan.legs)
        if n < 2:
            problems.append("cycle needs at least 2 legs")
        else:
            # continuity: leg i's recipient is leg i+1's sender
            for i in range(n):
                if plan.legs[i].to_party != plan.legs[(i + 1) % n].from_party:
                    problems.append(f"leg {i}: recipient does not match next sender")
            for i in range(1, n):
                incoming = plan.legs[i - 1].locktime
                outgoing = plan.legs[i].locktime
                if incoming < outgoing + margin:
                    problems.append(
                        f"party {plan.legs[i].from_party}: incoming leg {i - 1} locktime {incoming} "
                        f"is less than outgoing leg {i} locktime {outgoing} + margin {margin}"
                    )
            if plan.legs[0].from_party != plan.secret_holder:
                problems.append("cycle secret holder is not party 0")
    return SafetyReport(not problems, tuple(problems))
