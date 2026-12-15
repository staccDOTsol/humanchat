"""Integer-only parity engine.

Quotes are two-sided prices for a pair ``(base, quote)`` expressed in units of
``quote`` per 1 unit of ``base``:

* ``bid``: what the market pays (in quote) when you sell 1 base;
* ``ask``: what the market charges (in quote) when you buy 1 base;
* ``fee_bps`` and ``risk_bps``: haircuts applied on every conversion for the
  trading fee and for timelock/reorg risk.

Every conversion uses floor integer division on the *output* amount:

    amount_out = amount_in * rate_num * net
                 // (rate_den * 100_000_000)

where ``net = (10000 - fee_bps) * (10000 - risk_bps)``.  No float is used
anywhere in this module.

A :class:`Gap` is a profitable simple cycle over distinct assets:

* length 3 (``a0 -> a1 -> a2 -> a0``) is a **triangular** gap;
* length 2 (two venues quoting the same pair crossed) or length >= 4 is a
  **cross-pair** gap;
* :meth:`OrderBook.cross_pair_discrepancies` additionally reports every
  directly quoted pair where a two-hop synthetic path beats the direct quote.

:class:`OrderBook` owns the delisting rule: ``delist(ticker)`` removes every
quote that touches the ticker, marks it delisted so no future quote can be
added, and makes its price exactly zero.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

from .schema import SchemaError, TICKER_RE

BPS = 10_000
BPS_SQ = BPS * BPS
_TICKER_RE = TICKER_RE


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _pos_int(v: Any, name: str) -> int:
    if not _is_int(v) or v <= 0:
        raise SchemaError(f"{name}: expected a positive integer")
    if v > 2**63 - 1:
        raise SchemaError(f"{name}: out of range")
    return v


def _bps(v: Any, name: str) -> int:
    if not _is_int(v) or not (0 <= v <= BPS):
        raise SchemaError(f"{name}: expected an integer in 0..10000")
    return v


@dataclass(frozen=True)
class Quote:
    base: str
    quote: str
    bid_num: int
    bid_den: int
    ask_num: int
    ask_den: int
    fee_bps: int = 0
    risk_bps: int = 0
    venue: str = "book"

    def __post_init__(self) -> None:
        if not isinstance(self.base, str) or not _TICKER_RE.fullmatch(self.base):
            raise SchemaError("base: invalid ticker")
        if not isinstance(self.quote, str) or not _TICKER_RE.fullmatch(self.quote):
            raise SchemaError("quote: invalid ticker")
        if self.base == self.quote:
            raise SchemaError("base and quote must differ")
        for name in ("bid_num", "bid_den", "ask_num", "ask_den"):
            _pos_int(getattr(self, name), name)
        _bps(self.fee_bps, "fee_bps")
        _bps(self.risk_bps, "risk_bps")
        if not isinstance(self.venue, str) or not (1 <= len(self.venue) <= 32):
            raise SchemaError("venue: expected a string of 1..32 chars")
        # A book must not be crossed: ask >= bid.
        if self.ask_num * self.bid_den < self.bid_num * self.ask_den:
            raise SchemaError("crossed quote: ask must be >= bid")
        if (self.base, self.venue) == (self.quote, self.venue):
            raise SchemaError("invalid quote")

    @property
    def pair(self) -> Tuple[str, str]:
        return (self.base, self.quote)

    def key(self) -> Tuple[str, str, str]:
        return (self.base, self.quote, self.venue)

    def net_factor(self) -> int:
        return (BPS - self.fee_bps) * (BPS - self.risk_bps)

    def mid(self) -> Tuple[int, int]:
        """Mid price (quote per base) as an exact positive rational."""
        num = self.bid_num * self.ask_den + self.ask_num * self.bid_den
        den = 2 * self.bid_den * self.ask_den
        g = math.gcd(num, den)
        return num // g, den // g

    @classmethod
    def from_dict(cls, d: Mapping[str, Any]) -> "Quote":
        if not isinstance(d, Mapping):
            raise SchemaError("quote must be an object")
        try:
            base, quote = d["base"], d["quote"]
        except KeyError:
            pair = d.get("pair")
            if not isinstance(pair, (list, tuple)) or len(pair) != 2:
                raise SchemaError("quote needs base/quote or pair [base, quote]")
            base, quote = pair
        def numden(key: str) -> Tuple[int, int]:
            v = d.get(key)
            if isinstance(v, Mapping):
                return v.get("num"), v.get("den")
            if isinstance(v, (list, tuple)) and len(v) == 2:
                return v[0], v[1]
            raise SchemaError(f"{key}: expected {{num, den}} or [num, den]")
        bn, bd = numden("bid")
        an, ad = numden("ask")
        return cls(
            base=base, quote=quote, bid_num=bn, bid_den=bd, ask_num=an, ask_den=ad,
            fee_bps=d.get("fee_bps", 0), risk_bps=d.get("risk_bps", 0),
            venue=d.get("venue", "book"),
        )

    def to_dict(self) -> Dict[str, Any]:
        return {
            "base": self.base, "quote": self.quote,
            "bid": {"num": self.bid_num, "den": self.bid_den},
            "ask": {"num": self.ask_num, "den": self.ask_den},
            "fee_bps": self.fee_bps, "risk_bps": self.risk_bps, "venue": self.venue,
        }


@dataclass(frozen=True)
class Edge:
    """One directional conversion derived from one side of a quote."""
    src: str
    dst: str
    quote_key: Tuple[str, str, str]
    side: str  # "bid": sell base for quote; "ask": sell quote for base
    rate_num: int
    rate_den: int
    fee_bps: int
    risk_bps: int

    @property
    def net(self) -> int:
        return (BPS - self.fee_bps) * (BPS - self.risk_bps)

    def convert(self, amount: int) -> int:
        if amount <= 0:
            return 0
        return (amount * self.rate_num * self.net) // (self.rate_den * BPS_SQ)

    def effective(self) -> Tuple[int, int]:
        """Effective rate after fee/risk as an unreduced positive rational."""
        return self.rate_num * self.net, self.rate_den * BPS_SQ

    def to_dict(self) -> Dict[str, Any]:
        return {
            "src": self.src, "dst": self.dst, "quote_key": list(self.quote_key),
            "side": self.side, "rate": {"num": self.rate_num, "den": self.rate_den},
            "fee_bps": self.fee_bps, "risk_bps": self.risk_bps,
        }


def _better(a: Edge, b: Edge) -> bool:
    """True iff edge a has a strictly better effective rate than b."""
    an, ad = a.effective()
    bn, bd = b.effective()
    return an * bd > bn * ad


@dataclass(frozen=True)
class Gap:
    kind: str  # "triangular" | "cross_pair"
    path: Tuple[str, ...]  # closed: a0, a1, ..., a0
    input_asset: str
    input_amount: int
    amounts: Tuple[int, ...]  # amounts[0] == input_amount, amounts[-1] == output_amount
    output_amount: int
    profit: int
    profit_bps: int
    edges: Tuple[Edge, ...]

    @property
    def assets(self) -> Tuple[str, ...]:
        return self.path[:-1]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "kind": self.kind, "path": list(self.path), "input_asset": self.input_asset,
            "input_amount": self.input_amount, "amounts": list(self.amounts),
            "output_amount": self.output_amount, "profit": self.profit,
            "profit_bps": self.profit_bps, "edges": [e.to_dict() for e in self.edges],
        }


@dataclass(frozen=True)
class CrossPairGap:
    direct: Tuple[str, str]
    via: str
    path: Tuple[str, str, str]
    input_amount: int
    direct_output: int
    synthetic_output: int
    advantage: int
    advantage_bps: int

    def to_dict(self) -> Dict[str, Any]:
        return {
            "direct": list(self.direct), "via": self.via, "path": list(self.path),
            "input_amount": self.input_amount, "direct_output": self.direct_output,
            "synthetic_output": self.synthetic_output, "advantage": self.advantage,
            "advantage_bps": self.advantage_bps,
        }


@dataclass(frozen=True)
class Price:
    num: int
    den: int

    def scaled(self, scale: int = 100_000_000) -> int:
        if self.num <= 0:
            return 0
        return (self.num * scale) // self.den

    def is_zero(self) -> bool:
        return self.num == 0

    def to_dict(self, scale: int = 100_000_000) -> Dict[str, Any]:
        return {"num": self.num, "den": self.den, "scaled": self.scaled(scale), "scale": scale}


class OrderBook:
    def __init__(self, numeraire: str = "QWEN") -> None:
        if not isinstance(numeraire, str) or not _TICKER_RE.fullmatch(numeraire):
            raise SchemaError("numeraire: invalid ticker")
        self.numeraire = numeraire
        self.quotes: Dict[Tuple[str, str, str], Quote] = {}
        self.delisted: set[str] = set()

    # ------------------------------------------------------------ quotes
    def add_quote(self, quote: Quote | Mapping[str, Any]) -> Quote:
        q = quote if isinstance(quote, Quote) else Quote.from_dict(quote)
        if q.base in self.delisted or q.quote in self.delisted:
            bad = q.base if q.base in self.delisted else q.quote
            raise SchemaError(f"cannot quote delisted asset {bad}")
        self.quotes[q.key()] = q
        return q

    def add_quotes(self, quotes: Iterable[Quote | Mapping[str, Any]]) -> None:
        for q in quotes:
            self.add_quote(q)

    def remove_quote(self, base: str, quote: str, venue: str = "book") -> bool:
        return self.quotes.pop((base, quote, venue), None) is not None

    def delist(self, ticker: str) -> List[Tuple[str, str, str]]:
        """Permanently delist ``ticker`` and remove every quote touching it."""
        if not isinstance(ticker, str) or not _TICKER_RE.fullmatch(ticker):
            raise SchemaError("ticker: invalid ticker")
        self.delisted.add(ticker)
        removed = sorted(k for k, q in self.quotes.items() if q.base == ticker or q.quote == ticker)
        for k in removed:
            del self.quotes[k]
        return removed

    def is_delisted(self, ticker: str) -> bool:
        return ticker in self.delisted

    def assets(self) -> List[str]:
        s = set()
        for q in self.quotes.values():
            s.add(q.base)
            s.add(q.quote)
        return sorted(s)

    # ------------------------------------------------------------ conversion graph
    def best_edges(self) -> Dict[Tuple[str, str], Edge]:
        """One best effective edge per ordered asset pair."""
        best: Dict[Tuple[str, str], Edge] = {}
        candidates: List[Edge] = []
        for q in self.quotes.values():
            if q.base in self.delisted or q.quote in self.delisted:
                continue
            candidates.append(Edge(q.base, q.quote, q.key(), "bid", q.bid_num, q.bid_den, q.fee_bps, q.risk_bps))
            candidates.append(Edge(q.quote, q.base, q.key(), "ask", q.ask_den, q.ask_num, q.fee_bps, q.risk_bps))
        candidates.sort(key=lambda e: (e.src, e.dst, e.quote_key, e.side))
        for e in candidates:
            k = (e.src, e.dst)
            if k not in best or _better(e, best[k]):
                best[k] = e
        return best

    def convert(self, src: str, dst: str, amount: int) -> int:
        if src in self.delisted or dst in self.delisted:
            return 0
        e = self.best_edges().get((src, dst))
        return e.convert(amount) if e else 0

    def _cycles(self, max_len: int) -> List[Tuple[str, ...]]:
        edges = self.best_edges()
        adj: Dict[str, List[str]] = {}
        for (src, dst) in edges:
            adj.setdefault(src, []).append(dst)
        for v in adj.values():
            v.sort()
        nodes = sorted(adj)
        cycles: List[Tuple[str, ...]] = []

        for s in nodes:
            stack: List[Tuple[str, List[str]]] = [(s, [s])]
            while stack:
                node, path = stack.pop()
                for nxt in adj.get(node, ()):
                    if nxt == s:
                        if 2 <= len(path) <= max_len:
                            cycles.append(tuple(path + [s]))
                        continue
                    if len(path) >= max_len:
                        continue
                    if nxt <= s:  # keep s the lexicographically smallest node
                        continue
                    if nxt in path:
                        continue
                    stack.append((nxt, path + [nxt]))
        cycles.sort()
        return cycles

    def _notional_for(self, asset: str, notional: int | Mapping[str, int]) -> int:
        if isinstance(notional, Mapping):
            v = notional.get(asset)
            if v is None:
                v = 1_000_000
        else:
            v = notional
        if not _is_int(v) or v <= 0:
            raise SchemaError("notional must be a positive integer or mapping of positive integers")
        return v

    def find_gaps(
        self,
        *,
        notional: int | Mapping[str, int] = 1_000_000,
        min_profit_bps: int = 0,
        max_cycle_len: int = 4,
    ) -> List[Gap]:
        """Return profitable cycles after fees and timelock risk.

        ``notional`` is the input amount in the cycle's starting asset (an int
        for all assets, or a per-asset mapping).  A cycle is returned when
        ``output > input`` and ``profit_bps >= min_profit_bps``.  Cycles whose
        path touches a delisted asset cannot exist because their edges were
        removed.  Results are sorted deterministically by path then profit.
        """
        if not _is_int(min_profit_bps) or min_profit_bps < 0:
            raise SchemaError("min_profit_bps: expected a non-negative integer")
        if not _is_int(max_cycle_len) or not (2 <= max_cycle_len <= 8):
            raise SchemaError("max_cycle_len: expected an integer in 2..8")
        edges = self.best_edges()
        gaps: List[Gap] = []
        for cycle in self._cycles(max_cycle_len):
            x0 = self._notional_for(cycle[0], notional)
            amounts = [x0]
            used: List[Edge] = []
            ok = True
            for a, b in zip(cycle, cycle[1:]):
                e = edges.get((a, b))
                if e is None:
                    ok = False
                    break
                nxt = e.convert(amounts[-1])
                if nxt <= 0:
                    ok = False
                    break
                used.append(e)
                amounts.append(nxt)
            if not ok:
                continue
            out = amounts[-1]
            profit = out - x0
            if profit <= 0:
                continue
            profit_bps = (profit * BPS) // x0
            if profit_bps < min_profit_bps:
                continue
            kind = "triangular" if len(cycle) - 1 == 3 else "cross_pair"
            gaps.append(Gap(
                kind=kind, path=cycle, input_asset=cycle[0], input_amount=x0,
                amounts=tuple(amounts), output_amount=out, profit=profit,
                profit_bps=profit_bps, edges=tuple(used),
            ))
        gaps.sort(key=lambda g: (g.path, -g.profit, g.input_asset))
        return gaps

    def cross_pair_discrepancies(self, *, notional: int = 1_000_000) -> List[CrossPairGap]:
        """Every pair where a 2-hop synthetic path beats its direct quote,
        after fees and timelock risk on every hop."""
        edges = self.best_edges()
        out: List[CrossPairGap] = []
        for (a, c), direct in sorted(edges.items()):
            for (b0, b1) in sorted(edges):
                if b0 != a or b1 == a or b1 == c:
                    continue  # need a -> b and b -> c with b distinct from a, c
                second = edges.get((b1, c))
                if second is None:
                    continue
                x = notional
                d_out = direct.convert(x)
                b_out = edges[(a, b1)].convert(x)
                s_out = second.convert(b_out)
                if s_out > d_out and d_out > 0:
                    adv = s_out - d_out
                    out.append(CrossPairGap(
                        direct=(a, c), via=b1, path=(a, b1, c),
                        input_amount=x, direct_output=d_out, synthetic_output=s_out,
                        advantage=adv, advantage_bps=(adv * BPS) // d_out,
                    ))
        out.sort(key=lambda g: (g.path, -g.advantage))
        return out

    # ------------------------------------------------------------ prices
    def price(self, asset: str, numeraire: Optional[str] = None) -> Price:
        """Price of ``asset`` in ``numeraire`` from quote midpoints.

        Returns ``Price(0, 1)`` for a delisted asset, an asset with no quote
        path to the numeraire, or an unknown asset.  The numeraire itself is
        ``Price(1, 1)`` unless delisted.
        """
        num = numeraire or self.numeraire
        if asset in self.delisted or num in self.delisted:
            return Price(0, 1)
        if asset == num:
            return Price(1, 1)
        # Undirected midpoint graph: base -> quote at mid, quote -> base at 1/mid.
        adj: Dict[str, List[Tuple[str, Tuple[int, int]]]] = {}
        for q in sorted(self.quotes.values(), key=lambda x: x.key()):
            if q.base in self.delisted or q.quote in self.delisted:
                continue
            mn, md = q.mid()
            adj.setdefault(q.base, []).append((q.quote, (mn, md)))
            adj.setdefault(q.quote, []).append((q.base, (md, mn)))
        if asset not in adj:
            return Price(0, 1)
        # BFS shortest path, deterministic neighbour order.
        from collections import deque
        seen = {asset}
        dq = deque([(asset, (1, 1))])
        while dq:
            node, rate = dq.popleft()
            if node == num:
                n, d = rate
                g = math.gcd(n, d)
                return Price(n // g, d // g)
            for nxt, (rn, rd) in sorted(adj.get(node, ()), key=lambda x: x[0]):
                if nxt in seen:
                    continue
                seen.add(nxt)
                nn, nd = rate[0] * rn, rate[1] * rd
                g = math.gcd(nn, nd)
                dq.append((nxt, (nn // g, nd // g)))
        return Price(0, 1)

    def prices(self) -> Dict[str, Price]:
        names = set(self.assets()) | set(self.delisted) | {self.numeraire}
        return {a: self.price(a) for a in sorted(names) if a not in (None,)}
