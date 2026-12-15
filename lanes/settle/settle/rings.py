"""Cross-holding / vouch-ring detection.

A directed edge ``voucher -> newcomer`` exists while the voucher's vouch is
live (locked or unlocked, not slashed/delisted) and its holding in the
newcomer's fork is positive.  A strongly connected component of this graph
with 2..``max_members`` members is a small set in which every member's fork
is held by another member of the set and every member holds another member's
fork (directly or through the set).  We flag each such component once.

``mutual`` is true when every member holds every other member's fork (a
complete directed graph on the set); otherwise the ring is a plain cycle or
cycle cluster.  ``cycles`` lists the simple directed cycles inside the set.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Mapping, Set, Tuple

from .ledger import Ledger


@dataclass(frozen=True)
class Ring:
    members: Tuple[str, ...]
    size: int
    edges: Tuple[Tuple[str, str, str], ...]  # (voucher, newcomer, ticker)
    mutual: bool
    cycles: Tuple[Tuple[str, ...], ...]
    reason: str = "members hold each other's forks"

    def to_dict(self) -> Dict[str, Any]:
        return {
            "members": list(self.members), "size": self.size,
            "edges": [list(e) for e in self.edges], "mutual": self.mutual,
            "cycles": [list(c) for c in self.cycles], "reason": self.reason,
        }


def _sccs(nodes: List[str], adj: Dict[str, List[str]]) -> List[List[str]]:
    """Tarjan strongly connected components (deterministic order)."""
    index_counter = [0]
    stack: List[str] = []
    on_stack: Set[str] = set()
    indices: Dict[str, int] = {}
    low: Dict[str, int] = {}
    result: List[List[str]] = []

    def strongconnect(v: str) -> None:
        indices[v] = low[v] = index_counter[0]
        index_counter[0] += 1
        stack.append(v)
        on_stack.add(v)
        for w in adj.get(v, ()):
            if w not in indices:
                strongconnect(w)
                low[v] = min(low[v], low[w])
            elif w in on_stack:
                low[v] = min(low[v], indices[w])
        if low[v] == indices[v]:
            comp: List[str] = []
            while True:
                w = stack.pop()
                on_stack.remove(w)
                comp.append(w)
                if w == v:
                    break
            result.append(sorted(comp))

    for n in nodes:
        if n not in indices:
            strongconnect(n)
    return result


def _simple_cycles(members: Set[str], adj: Dict[str, List[str]], max_len: int) -> Set[Tuple[str, ...]]:
    found: Set[Tuple[str, ...]] = set()
    nodes = sorted(members)

    def dfs(start: str, node: str, path: List[str], visited: Set[str]) -> None:
        for nxt in adj.get(node, ()):
            if nxt not in members:
                continue
            if nxt == start:
                if 2 <= len(path) <= max_len:
                    found.add(tuple(path))
                continue
            if len(path) >= max_len:
                continue
            if nxt < start or nxt in visited:
                continue
            visited.add(nxt)
            path.append(nxt)
            dfs(start, nxt, path, visited)
            path.pop()
            visited.remove(nxt)

    for start in nodes:
        dfs(start, start, [start], {start})
    return found


def detect_rings(
    ledger: Ledger,
    *,
    max_members: int = 5,
    edges: Iterable[Tuple[str, str, str]] | None = None,
) -> List[Ring]:
    """Return flagged cross-holding rings sorted by size then member list.

    ``edges`` may be supplied directly as ``(voucher, newcomer, ticker)``
    tuples; by default they come from the ledger's live voucher holdings.
    Self-vouches are ignored.  Components larger than ``max_members`` are not
    flagged as "small set" rings.
    """
    if isinstance(max_members, bool) or not isinstance(max_members, int) or max_members < 2:
        raise ValueError("max_members must be an integer >= 2")
    if edges is None:
        edges = ledger.active_vouch_edges()
    edge_map: Dict[Tuple[str, str], Set[str]] = {}
    for voucher, newcomer, ticker in edges:
        if voucher == newcomer:
            continue
        edge_map.setdefault((voucher, newcomer), set()).add(ticker)

    nodes = sorted({x for pair in edge_map for x in pair})
    adj: Dict[str, List[str]] = {n: [] for n in nodes}
    for (u, v) in edge_map:
        adj[u].append(v)
    for u in adj:
        adj[u].sort()

    rings: List[Ring] = []
    for comp in _sccs(nodes, adj):
        if not (2 <= len(comp) <= max_members):
            continue
        members = tuple(sorted(comp))
        member_set = set(members)
        ring_edges = tuple(sorted(
            (u, v, ticker)
            for (u, v), tickers in edge_map.items()
            if u in member_set and v in member_set
            for ticker in tickers
        ))
        pairs = {(u, v) for (u, v) in edge_map if u in member_set and v in member_set}
        mutual = all((u, v) in pairs for u in members for v in members if u != v)
        cycles = tuple(sorted(_simple_cycles(member_set, adj, len(members))))
        reason = ("every member holds every other member's fork" if mutual
                  else "members sit on a cycle of cross-holdings")
        rings.append(Ring(
            members=members, size=len(members), edges=ring_edges, mutual=mutual,
            cycles=cycles, reason=reason,
        ))
    rings.sort(key=lambda r: (r.size, r.members))
    return rings
