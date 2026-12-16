# settle JSON schemas

This file is the contract for the objects `settle` reads and writes. The
authoritative validator for outbox rows is `settle/schema.py`; quotes are
validated by `settle/parity.py`.

## 1. Outbox row (input)

An outbox row is a JSON object with a unique `id` and a `kind`. Unknown fields
are rejected. `ts` is optional and defaults to `0`; when present it is a
non-negative integer Unix timestamp.

Common rules:

| field | type | rule |
|---|---|---|
| `id` | string | 1..128 chars, matches `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`, unique across the outbox |
| `kind` | string | one of `vouch_lock`, `unlock`, `slash`, `prover_pay`, `fork_delisted` (plus the adapter-only intent kinds in section 1.7) |
| `ts` | integer | optional, `0 <= ts <= 2^63-1`; default `0` |
| `source_fingerprint` | string | optional 64 lowercase hex chars, added by the adapter to detect conflicting source-row replay |

Identifier fields (`voucher`, `newcomer`, `prover`, `payer`) use the same
pattern as `id`. `fork` is a fork identifier/commitment string (same pattern,
1..128 chars). `ticker` and `asset` match `^[A-Z][A-Z0-9]{1,9}$` (2..10
uppercase alphanumerics, e.g. `QWEN`, `HF1`, `BTC`). `amount` is an integer in
`1..2^63-1` (never a float or bool).

### 1.1 `vouch_lock`

A human vouches for a newcomer, locking `amount` standing (normally 25) and
receiving a holding of the same amount in the newcomer's fork.

```json
{
  "id": "row-0001",
  "kind": "vouch_lock",
  "voucher": "human-alice",
  "newcomer": "human-bob",
  "fork": "f0a1...commitment...",
  "ticker": "HF1",
  "amount": 25,
  "ts": 1700000000
}
```

Required: `id`, `kind`, `voucher`, `newcomer`, `fork`, `ticker`, `amount`.
Optional: `ts`.

Effects: `locked[voucher] += amount`, `holdings[(voucher, ticker)] += amount`,
creates an active vouch. Rejected if the same vouch already exists, if
`voucher == newcomer`, or if the fork/ticker is already delisted.

### 1.2 `unlock`

Releases a vouch's locked standing to free standing. The holding stays until
the fork is delisted or the vouch is slashed.

```json
{
  "id": "row-0002",
  "kind": "unlock",
  "voucher": "human-alice",
  "newcomer": "human-bob",
  "fork": "f0a1...commitment...",
  "ticker": "HF1",
  "amount": 25,
  "ts": 1701209600
}
```

Required: same fields as `vouch_lock`. `amount` must be `<=` the vouch's
remaining locked amount. Effects: `locked[voucher] -= amount`,
`free[voucher] += amount`; status becomes `unlocked` when nothing remains
locked. Rejected if no matching locked vouch exists.

### 1.3 `slash`

The voucher loses its holding in the fork and `amount` standing, taken from
the still-locked stake first and then from free standing. Balances never go
negative.

```json
{
  "id": "row-0003",
  "kind": "slash",
  "voucher": "human-alice",
  "newcomer": "human-bob",
  "fork": "f0a1...commitment...",
  "ticker": "HF1",
  "amount": 25,
  "ts": 1701300000
}
```

Required: same fields as `vouch_lock`. Effects: the vouch's holding is
removed; if the vouch has not already been forfeited (by an earlier slash or
`fork_delisted`), `amount` is debited from locked stake then free standing.
Rejected if locked + free standing cannot cover `amount`. A given vouch is
forfeited at most once, so a `slash` and a `fork_delisted` for the same vouch
do not double-charge the stake.

### 1.4 `prover_pay`

Settlement intent paying a prover. The engine turns this into a one-leg
SHA-256 HTLC plan from `payer` to `prover` on the asset's native chain.

```json
{
  "id": "row-0004",
  "kind": "prover_pay",
  "prover": "prover-2",
  "payer": "treasury",
  "asset": "QWEN",
  "chain": "qwen",
  "amount": 50000,
  "lock_seconds": 86400,
  "ts": 1701400000
}
```

Required: `id`, `kind`, `prover`, `asset`, `amount`.
Optional: `payer` (default `"treasury"`), `chain` (default `asset.lower()`),
`lock_seconds` (integer `60..2592000`, default `86400`), `ts`.
`payer` must differ from `prover`; a delisted `asset` is rejected. Effects:
records the request and creates a plan (the ledger holds no balance movement;
the plan is dry-run only until a simulated or enabled executor claims it).

### 1.5 `fork_delisted`

Delists a human fork. Once delisted, it never returns.

```json
{
  "id": "row-0005",
  "kind": "fork_delisted",
  "fork": "f0a1...commitment...",
  "ticker": "HF1",
  "ts": 1701500000
}
```

Required: `id`, `kind`, `fork`, `ticker`. Optional: `ts`.

Effects (atomic for the row, idempotent by `id`):

* the ticker and fork id are marked delisted;
* every quote whose base or quote is `ticker` is removed; later quotes for it
  are rejected; its price is `(0, 1)` (zero);
* every plan with a leg in `ticker` is cancelled and removed (cycle and prover
  pay plans alike);
* every vouch whose fork/ticker matches loses its holding (holdings become
  zero) and its stake is forfeited: locked stake first, otherwise up to the
  vouch's `amount` from free standing, never below zero.

### 1.6 Idempotent replay

Rows apply exactly once by `id`:

* replaying a row with identical content (canonical JSON) returns
  `applied=false, duplicate=true` and changes no ledger, quote, price or plan
  state — no second holding, unlock, slash, debit, delist or plan is created;
* replaying the same `id` with different content raises
  `ConflictingReplayError` and changes nothing;
* a row that fails validation or ledger rules changes nothing and is not
  remembered as applied.

### 1.7 Real humanchat rows and the adapter (`settle/adapter.py`)

The real humanchat SQLite schema uses two different shapes. The adapter
accepts either shape as a JSON array (or `{"outbox": [...], "ledger": [...]}`),
as JSONL (one object per line), or directly from a SQLite file opened
read-only (`mode=ro`, `PRAGMA query_only=ON`). It maps them into the internal
settlement intents above. Every accepted intent is recorded with
`status: "pending"`; nothing in this build sends, signs or broadcasts, and no
adapted row ever creates a swap unless it is a valid `fork_delisted` or an
explicit `prover_pay` row already in the internal schema.

#### Real outbox row

```json
{"id": 7, "kind": "fork_settlement", "human_id": "h-removed",
 "payload": "{\"commitment\":\"<fork commitment>\",\"action\":\"delisted\"}",
 "status": "pending", "created_at": 1700000000}
```

| real `kind` / `status` | internal intent | mapping |
|---|---|---|
| `fork_settlement`, payload `action = "delisted"` | `fork_delisted` | `fork` = `payload.commitment` (the fork identity). If `payload.ticker` is absent, `ticker` = `"HF" + sha256(commitment)[:8].upper()` (stable, 10 uppercase alphanumerics). If present, `payload.ticker` must match the ticker pattern. `ts` = `created_at`. |
| `fork_settlement` with any other action | `ignored_intent` | recorded, never a swap |
| `presale_hold`, `status = "pending"` (or omitted) | `presale_hold` | recorded as a pending settlement intent only; no standing balance, holding, quote or plan change |
| `presale_hold`, `status = "cancelled"` (or `"canceled"`) | `presale_cancel` | recorded as a pending settlement intent only; no balance movement |
| any other outbox kind | `ignored_intent` | recorded with `source="outbox"`, `source_kind`, `human_id`, `reason`; never crashes and never becomes a swap |

Internal ids are namespaced by source table (`outbox:<source id>`), so outbox
row 7 and ledger row 7 do not collide. Human ids that start with `-`/`_` (valid
base64url but outside the settle identifier grammar) are mapped with a stable
`hc.` prefix.

#### Real ledger row

```json
{"id": 3, "human_id": "voucher-human", "delta": -25,
 "kind": "vouch_lock", "ref": "<code_hash>", "created_at": 1700000000}
```

Real ledger rows are append-only standing deltas. The adapter never invents a
balance or substitutes a default stake: it uses the row's own `delta` (and
`ref`). Internal ids are `ledger:<source id>`.

| real `kind` | internal intent | vouch-ledger bucket | delta rule |
|---|---|---|---|
| `vouch_lock` | `standing_vouch_lock` | `vouch_lock` | must be `< 0`; `amount = -delta`, added to locked stake and keyed by `(human_id, ref)` |
| `vouch_unlock`, `vouch_expire`, `vouch_cancel` | `standing_vouch_release` | `unlock` | must be `> 0`; matches `(human_id, ref)` locked stake and releases up to that stake; the full recorded delta is credited to free standing, never more |
| `vouch_slash`, `chain_slash` | `standing_vouch_slash` | `slash` | must be `< 0`; `amount = -delta`, debited from locked stake then free standing; balances clamp at zero and `uncovered` is recorded rather than inventing funds |
| `daily_earn`, `founder_standing`, `false_flag`, any unknown ledger kind | `ignored_intent` | — | recorded with `source="ledger"`, `source_kind`, `human_id`, `reason` and the row's signed `delta`; no swap/quote/plan/fund movement is created, but the delta updates standing |

The mapped ledger rows are visible in the ledger snapshot under
`vouch_ledger`, with `source_stakes` holding remaining reference-keyed locked
stakes. Every real ledger row delta is also recorded in `standing_ledger`.

#### Standing, tournament rank, and power

* `standing[human]` = sum of signed `delta` values from every real humanchat
  ledger row applied for that human (`founder_standing`, `daily_earn`,
  `false_flag`, `vouch_lock`, `vouch_unlock`, `vouch_expire`, `vouch_cancel`,
  `vouch_slash`, `chain_slash`, and any other real ledger kind with an integer
  delta). A vouch lock's negative delta therefore lowers available standing.
  Internal synthetic outbox vouch rows (`voucher`/`newcomer`/`fork`) never
  change `standing`, so a real ledger vouch present alongside a synthetic row
  is counted once.
* `rank[human]` = competition rank by standing, highest first: `1 + count of
  humans with strictly higher standing` (ties share a rank: 1, 2, 2, 4).
  Recomputed whenever any standing changes; includes every human who appeared
  in a standing-bearing real ledger row (even with delta 0).
* `power[human]` = `floor(standing / 25)` for positive standing, `0` for
  standing `<= 0`; 25 is the vouch stake.
* The operator ledger snapshot exposes all three maps (`standing`, `rank`,
  `power`); the human-facing projection is unchanged (`{"message":
  "Settlement is handled out of sight."}`) and never contains them.
* Same-id identical replay does not add the delta twice; same-id conflicting
  content raises `ConflictingReplayError` and leaves standing unchanged.

#### Idempotent replay and conflicting replay

Every source row gets a `source_fingerprint` = SHA-256 of its canonical JSON
(payload JSON text is parsed first, so equivalent key order is the same
content). The internal id is stable per source table + source id:

* applying the same source row again returns `applied=false, duplicate=true`
  and changes no state;
* the same source id with different content (changed payload, delta, status,
  ref, timestamp, etc.) raises `ConflictingReplayError` and changes nothing;
* a malformed row raises `SchemaError`/`AdapterError` and changes nothing, and
  the id is not remembered.

## 2. Quote (input to the parity engine)

A quote is a two-sided price for `base` in units of `quote` per 1 `base`.

```json
{
  "base": "QWEN",
  "quote": "HF1",
  "bid": {"num": 2, "den": 1},
  "ask": {"num": 2, "den": 1},
  "fee_bps": 30,
  "risk_bps": 10,
  "venue": "book"
}
```

* `base`, `quote`: tickers, distinct.
* `pair: [base, quote]` may be used instead of `base`/`quote`.
* `bid`, `ask`: `{"num": int > 0, "den": int > 0}` (or `[num, den]`), with
  `ask >= bid` (no crossed quote).
* `fee_bps`, `risk_bps`: integers `0..10000`; applied to every conversion.
* `venue`: optional string 1..32 chars, default `"book"`.

Conversions are integer-only and floor the output:

```
net = (10000 - fee_bps) * (10000 - risk_bps)
sell base -> quote:  amount * bid.num * net // (bid.den * 100000000)
sell quote -> base:  amount * ask.den * net // (ask.num * 100000000)
```

A quote touching a delisted ticker is rejected.

## 3. Plan (output)

```json
{
  "plan_id": "plan-...",
  "kind": "cycle",
  "secret": "<64 hex chars: 32-byte secret, dry-run/custody field>",
  "secret_hash": "<64 hex chars: sha256(secret)>",
  "secret_holder": "trader",
  "legs": [
    {
      "index": 0,
      "leg_id": "plan-...:leg:0",
      "from": "trader",
      "to": "maker:HF1->HF2",
      "asset": "HF1",
      "chain": "hf1",
      "amount": 1000000,
      "secret_hash": "<64 hex>",
      "locktime": 2300,
      "contract": "<canonical SHA-256 HTLC witness script hex>",
      "script_pubkey": "<P2WSH output script hex>",
      "quote_key": null,
      "side": null
    }
  ],
  "input_asset": "HF1",
  "input_amount": 1000000,
  "output_amount": 1185667,
  "expected_profit": 185667,
  "profit_bps": 1856,
  "path": ["HF1", "HF2", "QWEN", "HF1"],
  "source": "parity_engine",
  "row_id": null,
  "created_at": 1000
}
```

* `kind = "cycle"`: ring of `k + 1` legs for `k` conversion edges
  `a0 -> a1 -> ... -> ak == a0`. Party 0 is `trader` (secret holder); party
  `j` is `maker:a[j-1]->a[j]`. Leg `i` goes from party `i` to party
  `(i+1) mod (k+1)`, carries asset `a[i]` and amount `amounts[i]`. Locktimes
  strictly descend: `locktime[0] > locktime[1] > ... > locktime[k]`, with
  adjacent difference at least `timelock_margin_seconds`.
* `kind = "prover_pay"`: one leg from `payer` to `prover`; the prover is the
  secret holder and recipient; the payer refunds after `locktime`.
* `kind = "settlement_swap"` (behind the scenes, `source =
  "behind_the_scenes"`): two legs between `escrow:<intent id>` and
  `maker:<give>-><get>`. Escrow gives `QWEN`; for the `QWEN` target escrow
  gives `BTC`. Leg 0 (escrow's outgoing) has the later locktime, leg 1 the
  earlier one; the escrow holds the secret and claims leg 1 first. Default
  targets (`SHA256_TARGETS`) are BTC, QWEN, BCH, BSV, NMC, PPC, XEC, LTC,
  DOGE, DASH, QTUM, DGB, SYS, FTC, VIA. A delisted requested target or asset
  is skipped and never planned; delisted fork tickers never appear in a plan.
  Re-running planning on the same engine reuses stored plans (same `plan_id`,
  no duplicates).
* Every leg is a native SHA-256 HTLC on the asset's chain: no bridge, no
  wrapped coin. All legs of a plan share one `secret_hash`.

## 4. Execution report (simulated executor)

```json
{
  "plan_id": "plan-...",
  "policy": "honest",
  "ok": true,
  "actions": [
    {"ok": true, "action": "fund", "leg_id": "...", "txid": "tx-...",
     "error": null, "height": 1, "time": 1001, "party": "trader", "chain": "hf1"}
  ],
  "notes": [],
  "balances": {"hf1": {"trader": 123}},
  "supply_before": {"hf1": 5000000},
  "supply_after": {"hf1": 5000000},
  "locked_after": {"hf1": {}},
  "claims": 4,
  "refunds": 0,
  "conserved": true
}
```

`policy` is `"honest"`, `"timeout"`, or the name of an explicit absence
scenario. `absent` in `SimulatedExecutor.execute(plan, absent=...)` maps a
party to `never_funds`, `funds_then_silent` or `claims_then_silent`.
`timeout=True` attempts no claims (the secret is never revealed) so every
funded leg is refunded by its funder only after its locktime; conservation
holds and no honest party loses both legs. Behind-the-scenes runs
(`settle/background.py`) simulate the honest, timeout and disappearing-
counterparty paths for every plan; `operator_view()` includes
`simulations`, `timeout_simulations`, `disappearing_simulations` and
`skipped` (all internal, never human-facing).

## 5. Human-facing projection (`settle/behind.py`)

Anything a human screen may receive from settlement is produced by
`human_projection(state)` (alias `project_for_human`). It is state-independent:
fork delists, slashes, presale holds, parity cycles, plans and intents never
change the result. The complete allowed payloads are:

```json
{}
```

or

```json
{"message": "Settlement is handled out of sight."}
```

No other shape is emitted. The projection must contain none of the forbidden
settlement fields or words: token, wallet, price, chain, swap, ticker, secret,
plan, quote, HTLC, address, txid, bridge, ordinal, inscription, or amount
(singular/plural and camelCase/snake_case field spellings included), and no
numeric values or digit-bearing tokens (amounts). Chain and asset names are
also forbidden as words (`FORBIDDEN_CHAIN_TERMS`): qwen/qwencoin,
BTC/bitcoin, and common SHA-256 chain tickers/names including BCH, BSV, LTC,
DOGE, DASH, XEC/eCash, QTUM, NMC, PPC, DGB, SYS, FTC, VIA (and their long
forms), plus sats/satoshi, SOL and USDC. Standing is the only number
humanchat shows elsewhere; settlement never adds one here.

`check_human_payload(payload)` (alias `assert_human_safe(payload)`) recursively
validates a payload intended for a human screen and returns it unchanged. It
raises `HumanVisibilityError` if:

* any object key contains a forbidden term (for example a field named `token`,
  `tx_id`, `wallet_address`, `price` or `btc`);
* any string contains a forbidden word/token, a chain/asset name, or a
  digit-bearing amount-like token;
* any numeric value (int/float/Decimal) appears;
* an unsupported value type (bytes, non-string object key, etc.) appears.

Empty objects/arrays, booleans, null, and the safe notice above pass. Internal
operator/CLI output (`snapshot()`, `intents()`, plans, reports) is not a human
payload and remains detailed.

## 6. Tor-only settlement delivery (`settle/transport.py`)

`SettlementTransport` wires pending settlement intents to onion delivery using
qwencoin's existing `tools/blob_transport.py` (loaded read-only from
`/Users/stacc/qwencoin-antigravity/aichat-release/tools/blob_transport.py`, or
an explicit path via `SETTLE_BLOB_TRANSPORT_PATH` /
`load_qwen_blob_transport(path)`; qwencoin is not modified or copied). Enabled
delivery calls that module's `tor_socks_probe`, `tor_socks5_connect` and
`tor_http_request`; `fetch_blob` is never called, so clearnet webseeds and
BitTorrent blob fetch are not reachable. The rule is SOCKS5 with `ATYP=0x03`
domain names through a local Tor proxy (default `127.0.0.1:9050`,
`QWEN_TOR_SOCKS_PORT` override).

### Destination rules

A destination must be an `http`, `https` or `tor` URL (or bare host) whose host
is a v3 `.onion` host: exactly 56 base32 characters `[a-z2-7]` followed by
`.onion` (case-insensitive, normalized lowercase). All of these raise
`ClearnetDestinationRejected` (also a `ValueError`) before any socket is
touched:

* clearnet hostnames/URLs (for example `http://example.com/...`);
* IPv4 or IPv6 literals (for example `http://127.0.0.1`, `http://[::1]`);
* v2 onions, wrong-length onions, non-base32 labels, subdomains of onions;
* userinfo (`user@host`), unsupported schemes, ports outside 1..65535.

### Pending delivery record

`SettlementTransport.submit(intent, destination)` / `record_pending(...)`
validate the onion destination and record a pending delivery. By default no
socket is opened, Tor is not probed and nothing is posted.

```json
{
  "delivery_id": "tor-delivery-1",
  "intent_id": "row-0004",
  "kind": "prover_pay",
  "status": "pending",
  "transport": "tor_socks5h",
  "destination": "http://<56-char-base32>.onion/graph/onion-inbox",
  "network_attempted": false,
  "tor_only": true,
  "funds_moved": false
}
```

Only intents with `status = "pending"` (or no status, defaulted to pending)
are accepted; `engine.queue_transport(transport, destination)` submits every
pending intent from a `SettlementEngine` and never mutates the engine.

### Minimal wire envelope

If and only if a person explicitly enables the network
(`allow_network=True` on the transport or call), the transport checks local
Tor SOCKS5h availability, refuses with `TorUnavailable` if absent (never
falling back to clearnet, never dialing SEEDS, never enabling any clearnet
fallback flag), and otherwise POSTs this minimal JSON envelope over Tor:

```json
{
  "schema": "humanchat-settle-delivery/1",
  "intent_id": "row-0004",
  "kind": "prover_pay",
  "status": "pending",
  "transport": "tor_socks5h",
  "tor_only": true,
  "funds_moved": false
}
```

No secret, plan, amount, chain transaction, signature or funds movement is ever
included or performed. A successful 2xx response moves the record from
`pending_deliveries` to `delivered` (`status: "delivered"`,
`network_attempted: true`, `http_status`); a non-2xx response raises
`TransportError` and leaves it pending. Opening a socket or posting a blob
without explicit enablement raises `NetworkDeliveryDisabled`. The CLI only
records pending deliveries via `--delivery-onion`, and `--live` still exits 3
with the human-enable refusal message.
