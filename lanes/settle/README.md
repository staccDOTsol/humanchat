# settle

Python 3.10+ standard-library settlement layer for humanchat's outbox and
hashfun-style SHA-256 HTLC atomic swaps. No third-party dependencies, no chain
broadcast code, no bridges, no wrapped coins. Settlement transport is Tor-only
and disabled by default (see below).

## What it does

1. **Outbox** (`settle/schema.py`, `settle/ledger.py`, `settle/engine.py`):
   reads JSONL outbox rows — `vouch_lock`, `unlock`, `slash`, `prover_pay`,
   `fork_delisted` — idempotently by row `id`, maintains locked/free standing
   and voucher fork holdings, and turns `prover_pay` into a native SHA-256
   HTLC payment plan. Schema: [SCHEMA.md](SCHEMA.md).
   **Real humanchat adapter** (`settle/adapter.py`): accepts real humanchat
   outbox rows (`id, kind, human_id, payload, status, created_at`) and
   append-only ledger rows (`id, human_id, delta, kind, ref, created_at`) as a
   JSON array, JSONL, or a SQLite file opened read-only. It maps
   `fork_settlement`/`delisted` onto `fork_delisted` using the commitment as
   the fork identity and a deterministic `HF<sha256[:8]>` ticker when no ticker
   is present; records pending/cancelled `presale_hold` and unknown kinds as
   pending intent-only rows; and projects real `vouch_lock`,
   `vouch_unlock`/`vouch_expire`/`vouch_cancel`, `vouch_slash` and
   `chain_slash` deltas into the vouch/slash ledger without inventing
   balances. Every real ledger row with an integer delta (including
   `founder_standing`, `daily_earn`, `false_flag` and unknown kinds) updates
   that human's standing total = sum of signed deltas. The operator ledger
   snapshot exposes `standing`, chess-tournament `rank` (competition ranking
   1, 2, 2, 4 by descending standing, recomputed on every change) and `power`
   (`max(0, floor(standing / 25))`, the number of 25-standing vouches
   affordable). Synthetic outbox vouch rows do not feed standing, so a real
   ledger vouch is never counted twice. Same-id identical replay is a no-op;
   same-id changed content is rejected with `ConflictingReplayError`. See
   SCHEMA.md section 1.7.
2. **Parity engine** (`settle/parity.py`): integer-only quote book and cycle
   finder. Detects triangular (3-edge) and cross-pair (2-edge crossed venue or
   4+-edge) gaps after `fee_bps` and `risk_bps`, plus 2-hop synthetic vs.
   direct pair discrepancies. `settle/planner.py` turns each profitable cycle
   into an atomic ring of HTLC legs (one shared SHA-256 secret, descending
   timelock ladder). Delisting a fork removes every quote and plan touching
   it, rejects future quotes, zeroes its price, and wipes the holdings of
   everyone who vouched for it (forfeiting locked stake or free standing as
   described in SCHEMA.md).
3. **Cross-holding rings** (`settle/rings.py`): flags small sets (default at
   most 5 members) that sit on a cycle of voucher -> newcomer holdings; marks
   complete sets as `mutual`.
4. **Execution** (`settle/executor.py`): dry run is the only default
   (`SettlementEngine.execute(plan)` and the CLI return a dry-run report and
   touch no chain). `SimulatedExecutor` + `SimulatedChain` implement
   in-memory chains with HTLC contracts, timelocks, claims, refunds, reorgs,
   and counterparties that disappear (`never_funds`, `funds_then_silent`,
   `claims_then_silent`). `RealNetworkExecutor` and `require_human_enable`
   raise `RealNetworkDisabled` with: *"This would broadcast to a real
   network. Dry run is the default; a person has to enable it explicitly."*
   There is no network code in this package to enable.
5. **Human-facing projection** (`settle/behind.py`): turns any settlement
   state into what a human screen may receive — either the single notice
   *"Settlement is handled out of sight."* or an empty payload. Nothing about
   tokens, wallets, prices, chains, swaps, tickers, secrets, plans, quotes,
   HTLCs, addresses, txids, bridges, amounts, or chain/asset names can appear.
   Chain/asset names include BTC/bitcoin, qwencoin/qwen, and common SHA-256
   chain tickers/names (BCH, BSV, LTC, DOGE, DASH, XEC/eCash, QTUM, NMC, PPC,
   DGB, SYS, FTC, VIA and their long forms), plus sats, SOL and USDC, matched
   as words (`FORBIDDEN_CHAIN_TERMS`). `human_projection()`
   is state-independent, so fork delists, slashes, presale holds and parity
   cycles never change what a human sees. `check_human_payload(payload)` /
   `assert_human_safe(payload)` recursively raise `HumanVisibilityError` if a
   forbidden field name, chain/asset word, or numeric amount is present.
   Operator/internal CLI output stays detailed.
6. **Tor-only settlement delivery** (`settle/transport.py`):
   `SettlementTransport` wires pending settlement intents to onion delivery by
   loading qwencoin's existing `tools/blob_transport.py` read-only (from
   `/Users/stacc/qwencoin-antigravity/aichat-release/tools/blob_transport.py`,
   or `SETTLE_BLOB_TRANSPORT_PATH` / `load_qwen_blob_transport(path)`). The
   qwencoin file is not modified or copied. Enabled delivery calls its
   `tor_socks_probe`, `tor_socks5_connect` and `tor_http_request`; `fetch_blob`
   is never called. Privacy by default:
   * only v3 `.onion` destinations (56-character base32 onion host) are
     accepted; clearnet URLs, hostnames and IPv4/IPv6 literals are rejected;
   * the transport uses qwencoin's Tor SOCKS5h helpers (`ATYP=0x03` domain
     names) through local Tor only, never DNS from the host;
   * if local Tor SOCKS5h (default `127.0.0.1:9050`, `QWEN_TOR_SOCKS_PORT`) is
     unavailable, it refuses with `TorUnavailable` and says so; it never falls
     back to clearnet, never dials SEEDS, and never enables any clearnet
     fallback;
   * submitting an intent records a pending delivery only by default — no
     socket is opened and nothing is sent;
   * opening a socket or posting a blob requires a person to explicitly enable
     it (`allow_network=True` on the transport or call), and even then it is
     Tor-only to a v3 `.onion` URL, posts only a minimal pending-intent
     envelope, never signs, never broadcasts a chain transaction and never
     moves funds. `--live` still refuses.
7. **Tests** (`tests/`): unit tests plus deterministic randomized property
   tests for: no honest party loses both legs; conservation of every asset on
   every simulated chain; idempotent replay of outbox rows (and conflicting
   replay rejection); delisted forks never appear in plans/quotes and price
   zero; timelock ordering is always safe; human projection/checker never leak
   forbidden settlement vocabulary after delist, slash, presale hold or parity
   cycles; clearnet destinations are rejected; missing Tor refuses without
   fallback; onion destinations are recorded as pending intents by default;
   no funds move.

## Package layout

| file | role |
|---|---|
| `settle/htlc.py` | canonical SHA-256 P2WSH HTLC script build/parse, secrets |
| `settle/schema.py` | outbox row validator/canonicaliser |
| `settle/adapter.py` | real humanchat outbox/ledger row adapter (JSON/JSONL/read-only SQLite) |
| `settle/ledger.py` | idempotent outbox projection, standing, vouch holdings, delist |
| `settle/parity.py` | integer quote book, gap/cycle finder, prices, delist |
| `settle/planner.py` | cycle ring plans + prover-pay plans, safety checks |
| `settle/rings.py` | cross-holding ring detection |
| `settle/executor.py` | executor interface, simulated chain/executor, real-network wall, dry run |
| `settle/engine.py` | `SettlementEngine` tying outbox, parity, plans, execution together |
| `settle/behind.py` | human-facing projection + forbidden-field/word payload checker |
| `settle/transport.py` | Tor-only onion delivery of pending intents via qwencoin `blob_transport.py` helpers (disabled by default) |
| `settle/cli.py`, `settle/__main__.py` | dry-run CLI (`python -m settle`) |
| `SCHEMA.md` | JSON schema for outbox rows, quotes, plans, reports, human view, deliveries |

## Usage sketch

```python
from settle import SettlementEngine, PlannerConfig, SimulatedExecutor

engine = SettlementEngine(PlannerConfig(now=1_700_000_000))
engine.add_quotes([
    {"base": "QWEN", "quote": "HF1", "bid": {"num": 2, "den": 1}, "ask": {"num": 2, "den": 1}, "fee_bps": 30, "risk_bps": 10},
    {"base": "HF1",  "quote": "HF2", "bid": {"num": 3, "den": 1}, "ask": {"num": 3, "den": 1}, "fee_bps": 30, "risk_bps": 10},
    {"base": "QWEN", "quote": "HF2", "bid": {"num": 5, "den": 1}, "ask": {"num": 5, "den": 1}, "fee_bps": 30, "risk_bps": 10},
])
plans = engine.propose_cycles()
report = engine.execute(plans[0])           # dry run: no chain touched
engine.ingest({"id": "r1", "kind": "fork_delisted", "fork": "f-hf2", "ticker": "HF2"})
# every quote and plan touching HF2 is gone; engine.price("HF2").scaled() == 0
```

Real humanchat rows:

```python
from settle import SettlementEngine, fork_ticker

engine = SettlementEngine(PlannerConfig(now=1_700_000_000))
c = "ab" * 32  # fork commitment from humanchat's forks table
# The internal fork ticker is fork_ticker(c) when payload has no ticker.
engine.add_quote({"base": "QWEN", "quote": fork_ticker(c), "bid": [2, 1], "ask": [2, 1]})
# Real outbox row: fork_settlement/delisted for commitment c removes that
# fork's quotes and plans and marks its price zero.
engine.ingest_source_row({
    "id": 7, "kind": "fork_settlement", "human_id": "h-removed",
    "payload": '{"commitment":"' + c + '","action":"delisted"}',
    "status": "pending", "created_at": 1_700_000_000,
})
# Presale/unknown rows are recorded as pending intents only, never swaps.
engine.ingest_source_row({
    "id": 8, "kind": "presale_hold", "human_id": "h-1",
    "payload": '{"kind":"presale_hold"}', "status": "cancelled",
    "created_at": 1_700_000_001,
})
# JSON array/JSONL real rows:
results = engine.ingest_source_text(open("humanchat-rows.jsonl").read())
# SQLite file is opened read-only (mode=ro):
results = engine.ingest_sqlite("/path/to/humanchat.sqlite")
assert all(i["status"] == "pending" for i in engine.intents())
```

Human-facing projection and Tor-only delivery:

```python
from settle import (
    SettlementTransport, check_human_payload, human_projection,
)

# Safe for a human screen: {"message": "Settlement is handled out of sight."}
view = human_projection(engine.snapshot())
check_human_payload(view)  # passes; any forbidden field/word/amount raises

# Default: record pending deliveries only; no socket is opened.
transport = SettlementTransport()
deliveries = engine.queue_transport(transport, "http://<56-char-base32>.onion/graph/onion-inbox")
assert all(d["status"] == "pending" for d in deliveries)
assert all(i["status"] == "pending" for i in engine.intents())

# Explicit person enablement is required to actually post, and only over Tor:
# SettlementTransport(allow_network=True).submit(intent, onion_url)  # refuses if Tor is down
```

CLI:

```sh
python3 -m settle --outbox rows.jsonl --quotes quotes.json --now 1700000000
python3 -m settle --outbox rows.jsonl --quotes quotes.json --now 1700000000 --simulate
python3 -m settle --source humanchat-rows.json --quotes quotes.json --now 1700000000
python3 -m settle --sqlite humanchat.sqlite --quotes quotes.json --now 1700000000
python3 -m settle --source rows.json --delivery-onion http://<onion>/graph/onion-inbox  # records pending deliveries only
python3 -m settle --live     # exits 3 with the "a person has to enable it" error
```

## Notes and limits

* Dry-run plans contain the generated `secret` hex so they can be replayed in
  tests/simulation. A production custodian must provision secrets from a
  CSPRNG and not print them in reports.
* The simulated chain uses opaque key commitments (derived from party labels)
  instead of secp256k1 signatures and has zero transaction fees; all value
  conservation checks are therefore exact. Fee/timelock risk on real markets
  is charged in the parity engine's integer haircuts.
* Price is a midpoint BFS in the chosen numeraire (default `QWEN`); a delisted
  or unreachable asset has price zero.
* This build plans and simulates only. It deliberately contains no code that
  could connect to a real chain node, sign a transaction, move funds or
  broadcast a chain transaction. The only socket-capable code is the opt-in
  Tor SOCKS5h onion transport in `settle/transport.py`, disabled by default,
  which delegates to qwencoin's `blob_transport.py` Tor helpers and can post a
  minimal pending-intent envelope over Tor to a v3 `.onion` URL and nothing
  else. It never calls `fetch_blob`, so clearnet webseeds and BitTorrent blob
  fetch are not reachable through settle.
* Human UI copy must never include settlement vocabulary; use
  `human_projection()` and run payloads through `check_human_payload()`.
  Internal operator/CLI output remains detailed and is not human-screen copy.

## Behind-the-scenes swaps (settle/background.py)

`python3 -m settle --source rows.jsonl --behind` plans every pending
`fork_settlement` outbox row as two-party SHA-256 HTLC swaps into BTC,
qwencoin (QWEN) and the other SHA-256 hashlock chains: BCH, BSV, NMC, PPC,
XEC, LTC, DOGE, DASH, QTUM, DGB, SYS, FTC, VIA. Escrow gives QWEN; for the
QWEN target it gives BTC. A requested target (or numeraire) that is delisted
is skipped and never appears in a plan, and delisted fork tickers never appear
in any plan.

Every plan runs only on the in-memory `SimulatedExecutor`: the honest path,
the timeout path (no secret revealed; both legs refund after their locktimes),
and disappearing-counterparty paths (`never_funds`, `funds_then_silent`), all
conserving supply and with no honest party losing both legs. Re-running
`plan_behind_the_scenes` on the same engine is idempotent: it reuses stored
plans with the same plan ids and stores no duplicates (even with default
random secrets). Nothing is signed, broadcast, socketed or moved; `--live`
still exits 3. Rows carry no amount, so legs use a nominal simulated notional.
The only human-facing output is
`{"message": "Settlement is handled out of sight."}`.
