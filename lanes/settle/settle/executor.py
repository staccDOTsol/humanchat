"""Execution interfaces: dry run, simulated chains, and the real-network wall.

Nothing in this module opens a socket.  ``SimulatedExecutor`` runs plans on
in-memory :class:`SimulatedChain` objects that enforce HTLC rules, timelocks,
claims, refunds, and reorgs, and can simulate counterparties who disappear.
``RealNetworkExecutor`` raises :class:`RealNetworkDisabled` on every operation:
a real broadcast is never the default and always requires a person to enable
it explicitly.
"""

from __future__ import annotations

import copy
import hashlib
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Sequence, Set, Tuple

from .htlc import Contract, party_pubkey, sha256
from .planner import Leg, Plan, check_plan_integrity, check_timelock_safety


class ChainError(RuntimeError):
    """A simulated-chain rule rejected a transaction."""


class RealNetworkDisabled(RuntimeError):
    """Raised by anything that would broadcast to a real network."""


REAL_NETWORK_MESSAGE = (
    "This would broadcast to a real network. Dry run is the default; "
    "a person has to enable it explicitly."
)


def require_human_enable(action: str = "broadcast") -> None:
    """Always refuse a real-network action with the human-enable message."""
    raise RealNetworkDisabled(f"{action}: {REAL_NETWORK_MESSAGE}")


@dataclass(frozen=True)
class Receipt:
    ok: bool
    action: str
    leg_id: str
    txid: Optional[str] = None
    error: Optional[str] = None
    height: Optional[int] = None
    time: Optional[int] = None
    party: Optional[str] = None
    chain: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "ok": self.ok, "action": self.action, "leg_id": self.leg_id,
            "txid": self.txid, "error": self.error, "height": self.height,
            "time": self.time, "party": self.party, "chain": self.chain,
        }


@dataclass
class ExecutionReport:
    plan_id: str
    policy: str = "honest"
    ok: bool = True
    actions: List[Receipt] = field(default_factory=list)
    notes: List[str] = field(default_factory=list)
    balances: Dict[str, Dict[str, int]] = field(default_factory=dict)
    supply_before: Dict[str, int] = field(default_factory=dict)
    supply_after: Dict[str, int] = field(default_factory=dict)
    locked_after: Dict[str, Dict[str, int]] = field(default_factory=dict)

    @property
    def claims(self) -> int:
        return sum(1 for a in self.actions if a.action == "claim" and a.ok)

    @property
    def refunds(self) -> int:
        return sum(1 for a in self.actions if a.action == "refund" and a.ok)

    def conserved(self) -> bool:
        return self.supply_before == self.supply_after and all(
            self.supply_before[k] == self.supply_after.get(k) for k in self.supply_before
        )

    def to_dict(self) -> Dict[str, Any]:
        return {
            "plan_id": self.plan_id, "policy": self.policy, "ok": self.ok,
            "actions": [a.to_dict() for a in self.actions], "notes": list(self.notes),
            "balances": self.balances, "supply_before": self.supply_before,
            "supply_after": self.supply_after, "locked_after": self.locked_after,
            "claims": self.claims, "refunds": self.refunds, "conserved": self.conserved(),
        }


@dataclass
class HTLCState:
    leg_id: str
    contract: Contract
    asset: str
    amount: int
    from_party: str
    to_party: str
    status: str = "funded"  # funded | claimed | refunded
    funded_height: int = 0
    spent_by: Optional[str] = None
    spent_height: Optional[int] = None
    spent_txid: Optional[str] = None
    claim_secret: Optional[str] = None


class SimulatedChain:
    """In-memory chain with HTLC outputs, block timestamps, mempool, and reorgs.

    Transactions are broadcast to a mempool and applied when a block is mined.
    A claim needs the 32-byte SHA-256 secret and the recipient key; a refund
    needs the refund key and chain time >= locktime.  Invalid transactions are
    reported as failed receipts and dropped.  ``reorg(depth)`` rolls back the
    last ``depth`` blocks, restores balances/HTLC states/chain time, and puts
    the orphaned transactions back in the mempool.
    """

    def __init__(self, ticker: str, start_time: int = 0, balances: Optional[Mapping[str, int]] = None,
                 chain_id: Optional[str] = None) -> None:
        self.ticker = ticker
        self.chain_id = chain_id or ticker.lower()
        self.time = int(start_time)
        self.height = 0
        self.balances: Dict[str, int] = {k: int(v) for k, v in (balances or {}).items()}
        if any(v < 0 for v in self.balances.values()):
            raise ValueError("balances cannot be negative")
        self.htlcs: Dict[str, HTLCState] = {}
        self.mempool: List[Dict[str, Any]] = []
        self.secret_log: Dict[str, str] = {}  # secret_hash hex -> secret hex revealed on chain
        self.blocks: List[Dict[str, Any]] = []
        self._counter = 0

    # ------------------------------------------------------------ helpers
    def balance(self, party: str) -> int:
        return self.balances.get(party, 0)

    def locked_total(self) -> int:
        return sum(h.amount for h in self.htlcs.values() if h.status == "funded")

    def locked_of(self, party: str) -> int:
        return sum(h.amount for h in self.htlcs.values()
                   if h.status == "funded" and h.from_party == party)

    def total_supply(self) -> int:
        return sum(self.balances.values()) + self.locked_total()

    def _txid(self, kind: str, leg_id: str, extra: str = "") -> str:
        self._counter += 1
        material = f"{self.chain_id}:{self._counter}:{kind}:{leg_id}:{extra}".encode("utf-8")
        return "tx-" + hashlib.sha256(material).hexdigest()[:20]

    def _core_snapshot(self) -> Dict[str, Any]:
        return {
            "time": self.time, "height": self.height,
            "balances": copy.deepcopy(self.balances),
            "htlcs": copy.deepcopy(self.htlcs),
            "secret_log": dict(self.secret_log),
        }

    def _restore_core(self, snap: Mapping[str, Any]) -> None:
        self.time = snap["time"]
        self.height = snap["height"]
        self.balances = copy.deepcopy(snap["balances"])
        self.htlcs = copy.deepcopy(snap["htlcs"])
        self.secret_log = dict(snap["secret_log"])

    # ------------------------------------------------------------ broadcast
    def broadcast_fund(self, leg: Leg) -> str:
        tx = {
            "txid": self._txid("fund", leg.leg_id, leg.contract_hex[:16]),
            "kind": "fund", "leg_id": leg.leg_id, "from": leg.from_party, "to": leg.to_party,
            "asset": leg.asset, "amount": leg.amount, "secret_hash": leg.secret_hash,
            "locktime": leg.locktime, "contract": leg.contract_hex,
        }
        self.mempool.append(tx)
        return tx["txid"]

    def broadcast_claim(self, leg_id: str, secret: bytes, by: str) -> str:
        tx = {
            "txid": self._txid("claim", leg_id, by),
            "kind": "claim", "leg_id": leg_id, "by": by, "secret": secret.hex(),
        }
        self.mempool.append(tx)
        return tx["txid"]

    def broadcast_refund(self, leg_id: str, by: str) -> str:
        tx = {
            "txid": self._txid("refund", leg_id, by),
            "kind": "refund", "leg_id": leg_id, "by": by,
        }
        self.mempool.append(tx)
        return tx["txid"]

    # ------------------------------------------------------------ apply
    def _apply_tx(self, tx: Mapping[str, Any]) -> None:
        kind = tx.get("kind")
        if kind == "fund":
            leg_id = tx["leg_id"]
            if leg_id in self.htlcs:
                raise ChainError(f"leg {leg_id} already funded on {self.chain_id}")
            asset = tx["asset"]
            if asset != self.ticker:
                raise ChainError(f"asset {asset} is not native to chain {self.chain_id} ({self.ticker})")
            amount = tx["amount"]
            if not isinstance(amount, int) or amount <= 0:
                raise ChainError("amount must be a positive integer")
            frm, to = tx["from"], tx["to"]
            if frm == to:
                raise ChainError("from and to must differ")
            if self.balance(frm) < amount:
                raise ChainError(f"insufficient balance for {frm}: {self.balance(frm)} < {amount}")
            try:
                contract = Contract.parse(bytes.fromhex(tx["contract"]))
            except ValueError as exc:
                raise ChainError(f"bad HTLC contract: {exc}")
            if contract.secret_hash.hex() != tx["secret_hash"]:
                raise ChainError("contract hashlock does not match funding fields")
            if contract.recipient_pub != party_pubkey(to) or contract.refund_pub != party_pubkey(frm):
                raise ChainError("contract keys do not match parties")
            if contract.locktime != tx["locktime"]:
                raise ChainError("contract locktime does not match funding fields")
            self.balances[frm] = self.balance(frm) - amount
            self.htlcs[leg_id] = HTLCState(
                leg_id=leg_id, contract=contract, asset=asset, amount=amount,
                from_party=frm, to_party=to, status="funded", funded_height=self.height,
            )
            return
        if kind == "claim":
            leg_id = tx["leg_id"]
            h = self.htlcs.get(leg_id)
            if h is None:
                raise ChainError(f"unknown HTLC leg {leg_id}")
            if h.status != "funded":
                raise ChainError(f"HTLC leg {leg_id} is already {h.status}")
            by = tx["by"]
            if by != h.to_party:
                raise ChainError(f"{by} is not the recipient key for {leg_id}")
            try:
                secret = bytes.fromhex(tx["secret"])
            except ValueError:
                raise ChainError("secret is not hex")
            if not h.contract.redeem(secret):
                raise ChainError("secret does not open the SHA-256 hashlock")
            h.status = "claimed"
            h.spent_by = by
            h.spent_height = self.height
            h.spent_txid = tx["txid"]
            h.claim_secret = secret.hex()
            self.balances[by] = self.balance(by) + h.amount
            self.secret_log[h.contract.secret_hash.hex()] = secret.hex()
            return
        if kind == "refund":
            leg_id = tx["leg_id"]
            h = self.htlcs.get(leg_id)
            if h is None:
                raise ChainError(f"unknown HTLC leg {leg_id}")
            if h.status != "funded":
                raise ChainError(f"HTLC leg {leg_id} is already {h.status}")
            by = tx["by"]
            if by != h.from_party:
                raise ChainError(f"{by} is not the refund key for {leg_id}")
            if self.time < h.contract.locktime:
                raise ChainError(
                    f"locktime not reached for {leg_id}: chain time {self.time} < {h.contract.locktime}"
                )
            h.status = "refunded"
            h.spent_by = by
            h.spent_height = self.height
            h.spent_txid = tx["txid"]
            self.balances[by] = self.balance(by) + h.amount
            return
        raise ChainError(f"unknown transaction kind {kind!r}")

    def mine_block(self, advance_seconds: int = 1) -> List[Receipt]:
        """Mine one block containing all current mempool transactions."""
        if isinstance(advance_seconds, bool) or not isinstance(advance_seconds, int) or advance_seconds < 0:
            raise ChainError("advance_seconds must be a non-negative integer")
        snapshot = self._core_snapshot()
        pending = list(self.mempool)
        self.mempool = []
        self.time += advance_seconds
        self.height += 1
        receipts: List[Receipt] = []
        applied_txs: List[Dict[str, Any]] = []
        applied_ids: List[str] = []
        for tx in pending:
            try:
                self._apply_tx(tx)
            except ChainError as exc:
                receipts.append(Receipt(
                    ok=False, action=tx.get("kind", "unknown"), leg_id=tx.get("leg_id", ""),
                    txid=tx.get("txid"), error=str(exc), height=self.height,
                    time=self.time, party=tx.get("by") or tx.get("from"), chain=self.chain_id,
                ))
            else:
                applied_txs.append(copy.deepcopy(tx))
                applied_ids.append(tx["txid"])
                receipts.append(Receipt(
                    ok=True, action=tx.get("kind", "unknown"), leg_id=tx.get("leg_id", ""),
                    txid=tx.get("txid"), height=self.height, time=self.time,
                    party=tx.get("by") or tx.get("from"), chain=self.chain_id,
                ))
        self.blocks.append({
            "height": self.height, "time": self.time, "txids": applied_ids,
            "txs": applied_txs, "receipts": receipts, "snapshot": snapshot,
        })
        return receipts

    def reorg(self, depth: int) -> List[str]:
        """Roll back the last ``depth`` blocks and resurface their transactions."""
        if isinstance(depth, bool) or not isinstance(depth, int) or depth < 1:
            raise ChainError("reorg depth must be an integer >= 1")
        if depth > len(self.blocks):
            raise ChainError(f"cannot reorg {depth} blocks; only {len(self.blocks)} mined")
        cut = len(self.blocks) - depth
        orphaned = self.blocks[cut:]
        self._restore_core(orphaned[0]["snapshot"])
        self.blocks = self.blocks[:cut]
        resurfaced: List[Dict[str, Any]] = []
        seen_ids: Set[str] = set()
        for block in orphaned:
            for tx in block["txs"]:
                if tx["txid"] not in seen_ids:
                    seen_ids.add(tx["txid"])
                    resurfaced.append(copy.deepcopy(tx))
        # Preserve any pending mempool transactions ahead of resurfaced ones.
        existing = [tx for tx in self.mempool if tx.get("txid") not in seen_ids]
        self.mempool = existing + resurfaced
        return [tx["txid"] for tx in resurfaced]


class Executor(ABC):
    """Execution interface.  Dry run is the default everywhere."""

    @abstractmethod
    def fund(self, leg: Leg, plan: Plan) -> Receipt:
        ...

    @abstractmethod
    def claim(self, leg: Leg, secret: bytes, by: Optional[str] = None) -> Receipt:
        ...

    @abstractmethod
    def refund(self, leg: Leg, by: Optional[str] = None) -> Receipt:
        ...

    @abstractmethod
    def execute(self, plan: Plan, *args: Any, **kwargs: Any) -> Any:
        ...


class SimulatedExecutor(Executor):
    """Executor backed by in-memory :class:`SimulatedChain` objects."""

    ABSENT_MODES = ("never_funds", "funds_then_silent", "claims_then_silent")

    def __init__(self, start_time: int = 0,
                 initial_balances: Optional[Mapping[str, Mapping[str, int]]] = None,
                 chains: Optional[Mapping[str, SimulatedChain]] = None) -> None:
        self.start_time = int(start_time)
        self.initial_balances = {k: dict(v) for k, v in (initial_balances or {}).items()}
        self.chains: Dict[str, SimulatedChain] = dict(chains or {})
        for chain in self.chains.values():
            if chain.time > self.start_time:
                self.start_time = chain.time

    def ensure_chain(self, leg: Leg) -> SimulatedChain:
        chain = self.chains.get(leg.chain)
        if chain is None:
            chain = SimulatedChain(
                leg.asset, start_time=self.start_time,
                balances=self.initial_balances.get(leg.asset, {}), chain_id=leg.chain,
            )
            self.chains[leg.chain] = chain
        elif chain.ticker != leg.asset:
            raise ValueError(
                f"chain {leg.chain} is {chain.ticker}, cannot carry native asset {leg.asset} "
                "(no wrapped or bridged coins)"
            )
        return chain

    def _mine_for(self, chain: SimulatedChain, txid: str, advance_seconds: int = 1) -> Receipt:
        receipts = chain.mine_block(advance_seconds=advance_seconds)
        for r in receipts:
            if r.txid == txid:
                return r
        return Receipt(ok=False, action="unknown", leg_id="", txid=txid,
                       error="transaction was not found in the mined block",
                       height=chain.height, time=chain.time, chain=chain.chain_id)

    def fund(self, leg: Leg, plan: Plan) -> Receipt:
        try:
            chain = self.ensure_chain(leg)
            if leg.asset in self.chains and self.chains[leg.asset] is not chain:
                pass
            txid = chain.broadcast_fund(leg)
        except Exception as exc:  # return a failed receipt, never crash the run
            return Receipt(ok=False, action="fund", leg_id=leg.leg_id, error=str(exc),
                           party=leg.from_party, chain=leg.chain)
        return self._mine_for(chain, txid)

    def claim(self, leg: Leg, secret: bytes, by: Optional[str] = None) -> Receipt:
        party = by or leg.to_party
        try:
            chain = self.ensure_chain(leg)
            txid = chain.broadcast_claim(leg.leg_id, secret, party)
        except Exception as exc:
            return Receipt(ok=False, action="claim", leg_id=leg.leg_id, error=str(exc),
                           party=party, chain=leg.chain)
        return self._mine_for(chain, txid)

    def refund(self, leg: Leg, by: Optional[str] = None) -> Receipt:
        party = by or leg.from_party
        try:
            chain = self.ensure_chain(leg)
            txid = chain.broadcast_refund(leg.leg_id, party)
        except Exception as exc:
            return Receipt(ok=False, action="refund", leg_id=leg.leg_id, error=str(exc),
                           party=party, chain=leg.chain)
        return self._mine_for(chain, txid)

    def advance_to(self, target_time: int) -> None:
        """Advance every simulated chain to at least ``target_time`` (empty blocks)."""
        for chain in self.chains.values():
            if target_time > chain.time:
                chain.mine_block(advance_seconds=target_time - chain.time)

    def reorg(self, chain_id: str, depth: int) -> List[str]:
        if chain_id not in self.chains:
            raise ChainError(f"unknown chain {chain_id}")
        return self.chains[chain_id].reorg(depth)

    def balances(self) -> Dict[str, Dict[str, int]]:
        return {cid: dict(sorted(c.balances.items())) for cid, c in sorted(self.chains.items())}

    def locked(self) -> Dict[str, Dict[str, int]]:
        out: Dict[str, Dict[str, int]] = {}
        for cid, c in sorted(self.chains.items()):
            by_party: Dict[str, int] = {}
            for h in c.htlcs.values():
                if h.status == "funded":
                    by_party[h.from_party] = by_party.get(h.from_party, 0) + h.amount
            out[cid] = dict(sorted(by_party.items()))
        return out

    def execute(self, plan: Plan, absent: Optional[Mapping[str, str]] = None,
                policy: str = "honest", timeout: bool = False) -> ExecutionReport:
        """Run ``plan`` on the simulated chains.

        ``absent`` maps party -> one of:

        * ``"never_funds"``: disappears before funding (no fund/claim/refund);
        * ``"funds_then_silent"``: funds its leg(s), then disappears (no claim
          or refund);
        * ``"claims_then_silent"``: funds, claims what it can, then disappears
          (no refund).

        Honest parties fund, claim when the secret is public, and after their
        locktime refund any outgoing leg still unclaimed.  With
        ``timeout=True`` no party claims (the secret is never revealed); every
        funded leg is refunded by its funder once its locktime is reached.
        """
        if not isinstance(timeout, bool):
            raise ValueError("timeout must be a boolean")
        policy_name = "timeout" if timeout else (policy if absent else "honest")
        absent_map = dict(absent or {})
        parties = set(plan.parties())
        for p, mode in absent_map.items():
            if p not in parties:
                raise ValueError(f"absent party {p!r} is not in the plan")
            if mode not in self.ABSENT_MODES:
                raise ValueError(f"unknown absence mode {mode!r}; expected one of {self.ABSENT_MODES}")

        report = ExecutionReport(plan_id=plan.plan_id, policy=policy_name)
        for leg in plan.legs:
            try:
                self.ensure_chain(leg)
            except ValueError as exc:
                report.ok = False
                report.notes.append(str(exc))
                report.balances = self.balances()
                return report

        # Capture conservation baselines before any action.
        active_chains = sorted({leg.chain for leg in plan.legs})
        for cid in active_chains:
            report.supply_before[cid] = self.chains[cid].total_supply()

        secret = bytes.fromhex(plan.secret)

        # ---------------------------------------------------------- funding
        for leg in plan.legs:
            if absent_map.get(leg.from_party) == "never_funds":
                report.notes.append(f"{leg.from_party} disappeared before funding {leg.leg_id}")
                continue
            r = self.fund(leg, plan)
            report.actions.append(r)
            if not r.ok:
                report.ok = False
                report.notes.append(f"funding failed for {leg.leg_id}: {r.error}")

        funded_legs = [leg for leg in plan.legs
                       if (h := self.chains[leg.chain].htlcs.get(leg.leg_id)) is not None
                       and h.status == "funded"]
        all_funded = len(funded_legs) == len(plan.legs)

        # ---------------------------------------------------------- claims
        if timeout:
            report.notes.append(
                "timeout scenario: no claim was attempted; funded legs refund after locktime"
            )
        elif all_funded:
            known: Set[str] = {plan.secret_holder}
            pending: List[Leg] = list(plan.legs)
            progress = True
            while progress and pending:
                progress = False
                # Earliest deadline first: the secret holder's incoming leg has
                # the smallest locktime, then the previous maker's incoming, ...
                for leg in sorted(pending, key=lambda l: (l.locktime, l.index)):
                    recipient = leg.to_party
                    if recipient not in known:
                        continue
                    mode = absent_map.get(recipient)
                    if mode in ("never_funds", "funds_then_silent"):
                        continue
                    r = self.claim(leg, secret, by=recipient)
                    report.actions.append(r)
                    pending.remove(leg)
                    if r.ok:
                        # The secret is now public on chain; every party can use it.
                        known.update(parties)
                        progress = True
                    else:
                        report.ok = False
                        report.notes.append(f"claim failed for {leg.leg_id}: {r.error}")
                    break
            if pending:
                report.notes.append(
                    "unclaimed legs left to refund: " + ", ".join(l.leg_id for l in pending)
                )
        else:
            report.notes.append("not every leg was funded; no secret was revealed")

        # ---------------------------------------------------------- refunds
        for leg in sorted(plan.legs, key=lambda l: (l.locktime, l.index)):
            chain = self.chains[leg.chain]
            h = chain.htlcs.get(leg.leg_id)
            if h is None or h.status != "funded":
                continue
            if leg.from_party in absent_map:
                report.notes.append(
                    f"{leg.from_party} is absent; {leg.leg_id} stays locked until they return"
                )
                continue
            self.advance_to(max(chain.time, leg.locktime))
            r = self.refund(leg)
            report.actions.append(r)
            if not r.ok:
                report.ok = False
                report.notes.append(f"refund failed for {leg.leg_id}: {r.error}")

        report.balances = self.balances()
        report.locked_after = self.locked()
        for cid in active_chains:
            report.supply_after[cid] = self.chains[cid].total_supply()
        return report


class RealNetworkExecutor(Executor):
    """Wall for any real-network broadcast.

    Every method raises :class:`RealNetworkDisabled` with the message that a
    person has to enable it explicitly.  There is deliberately no network code
    here to enable.
    """

    is_real_network = True

    def _deny(self, action: str) -> None:
        require_human_enable(action)

    def fund(self, leg: Leg, plan: Plan) -> Receipt:
        self._deny("fund")

    def claim(self, leg: Leg, secret: bytes, by: Optional[str] = None) -> Receipt:
        self._deny("claim")

    def refund(self, leg: Leg, by: Optional[str] = None) -> Receipt:
        self._deny("refund")

    def execute(self, plan: Plan, *args: Any, **kwargs: Any) -> Any:
        self._deny("execute")


class DryRunExecutor(Executor):
    """Default no-op executor: validates a plan and returns a dry-run report
    without touching any chain or network."""

    def fund(self, leg: Leg, plan: Plan) -> Receipt:
        return Receipt(ok=True, action="fund", leg_id=leg.leg_id, party=leg.from_party,
                       chain=leg.chain, error=None)

    def claim(self, leg: Leg, secret: bytes, by: Optional[str] = None) -> Receipt:
        return Receipt(ok=True, action="claim", leg_id=leg.leg_id, party=by or leg.to_party,
                       chain=leg.chain)

    def refund(self, leg: Leg, by: Optional[str] = None) -> Receipt:
        return Receipt(ok=True, action="refund", leg_id=leg.leg_id, party=by or leg.from_party,
                       chain=leg.chain)

    def execute(self, plan: Plan, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        integrity = check_plan_integrity(plan)
        safety = check_timelock_safety(plan)
        return {
            "dry_run": True, "plan_id": plan.plan_id, "kind": plan.kind,
            "ok": integrity.ok and safety.ok,
            "integrity": integrity.to_dict(), "timelock_safety": safety.to_dict(),
            "legs": [l.to_dict() for l in plan.legs],
            "note": "dry run only: no chain or network was touched",
        }


def dry_run_plan(plan: Plan, now: Optional[int] = None,
                 min_margin: Optional[int] = None) -> Dict[str, Any]:
    """Pure dry-run report for a plan (default; never broadcasts anything)."""
    integrity = check_plan_integrity(plan)
    safety = check_timelock_safety(plan, min_margin=min_margin, now=now)
    return {
        "dry_run": True, "plan_id": plan.plan_id, "kind": plan.kind,
        "ok": integrity.ok and safety.ok,
        "integrity": integrity.to_dict(), "timelock_safety": safety.to_dict(),
        "plan": plan.to_dict(),
        "note": "dry run only: no chain or network was touched",
    }
