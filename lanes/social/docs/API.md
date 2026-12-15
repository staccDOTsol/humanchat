# humanchat HTTP and WebSocket API

This document is the contract for the `humanchat` Worker (`https://humanchat.fyi`).
All timestamps are Unix milliseconds unless a field name ends in `At` and is documented
as seconds, or is a UTC day string `YYYY-MM-DD`.

## Conventions

- **Origin gate.** Every state-changing HTTP request (all `POST`) and every WebSocket
  upgrade must send `Origin: https://humanchat.fyi` (exactly matching `ORIGIN`) and
  `Sec-Fetch-Site: same-origin`. Requests without both are rejected with
  `403 {"ok":false,"error":"origin"}`. There are no CORS headers and no preflight support.
- **No bearer tokens or API keys.** Browser sessions use only the host cookie
  `__Host-hc` (256-bit random value, `HttpOnly; Secure; SameSite=Strict; Path=/`,
  12 h lifetime, stored server-side as SHA-256 hex). Send cookies with `credentials: "same-origin"`.
- **JSON.** Request and response bodies are JSON (`Content-Type: application/json`).
  API responses are `Cache-Control: no-store`.
- **Errors.** Failures have the shape `{"ok":false,"error":"<code>"}` with an HTTP status:
  `400` invalid input, `401` no/expired session, `403` origin/role/standing rule,
  `404` not found, `409` already used/limit/conflict, `429` rate limit.
- **Privacy.** No response ever includes credential IDs, IP addresses, vouch codes
  (except once to the issuer at creation), who flagged whom, or internal fork data
  (other than the public, pseudonym-free `/forks.json`).
- **Secrets.** `FOUNDER_CODE` and `TICKET_KEY` (Ed25519 PKCS8 base64) are Worker secrets.
  They never appear in a response, log, or file.
- **Config vars.** `RP_ID`, `ORIGIN`, `PROVER_URL`, `DISPUTE_SECONDS`, `FOUNDER_STANDING`,
  `STANDING_PER_DAY`, `STANDING_CAP`, `VOUCH_STAKE`, `VOUCH_LOCK_DAYS`, `PRESALE_CAP`.
- **Hosts.** `https://www.humanchat.fyi/*` answers `308` with `Location: https://humanchat.fyi/*`.

## Public pages and files

| Method | Path | Response |
| --- | --- | --- |
| GET | `/` | Static landing UI (`public/index.html`). |
| GET | `/v/<code>` | Static join UI; `<code>` is the 128-bit vouch/founder code. |
| GET | `/login` | Static sign-in UI. |
| GET | `/interview` | Static interview UI. |
| GET | `/dispute` | Static re-check UI. |
| GET | `/chat` | Static chat UI. |
| GET | `/feed` | Static public feed UI (signed-in humans only; data comes from `/api/feed`). |
| GET | `/doors` | Static humans-only doors UI (client route; proven-only controls are rendered in the browser). |
| GET | `/style.css`, `/app.js` | Static assets from `public/`. |
| GET | `/forks.json` | Public fork commitments (below). |
| GET | `/.well-known/humanchat-keys.json` | Ed25519 public key(s) for ticket verification (below). |
| GET | `/.well-known/apple-app-site-association` | Apple associated-domains file (`application/json`, WebAuthn webcredentials for `38DS45YWYM.fyi.humanchat.app`). |

### `GET /forks.json`

Public, no authentication. Returns `{"forks":[...]}` where each entry has only the fields
`commitment`, `created`, `status`. `created` is the UTC day (`YYYY-MM-DD`) of the row's
creation. Rows are ordered by `commitment` ascending (commitments are random, so the order
is shuffled). No pseudonym, human id, or room data is included. `status` is one of
`minted`, `live`, `delisted`.

```json
{
  "forks": [
    {"commitment":"<64 hex>","created":"2026-12-15","status":"minted"}
  ]
}
```

### `GET /.well-known/humanchat-keys.json`

```json
{
  "keys": [
    {
      "kty": "OKP",
      "crv": "Ed25519",
      "alg": "EdDSA",
      "use": "sig",
      "kid": "humanchat-1",
      "x": "<base64url raw 32-byte public key>"
    }
  ]
}
```

## Human profile

Authenticated endpoints that return a human return this shape (never credential/IP/code data):

```json
{
  "id": "<opaque random id>",
  "name": "Amber Otter 042",
  "nameEdited": false,
  "status": "applicant|probation|proven|disputed|removed",
  "standing": 0,
  "freshUntil": 1767225600000,
  "fresh": true,
  "presaleHeld": false,
  "frozen": false,
  "activeInterviewId": "<id, only when an active interview exists>",
  "disputeDeadlineAt": 1767312000000
}
```

`standing` is the sum of the append-only standing ledger. `fresh` is true while
`freshUntil > now`; sending chat messages requires a fresh session (passkey assertion
within the last 30 minutes). `disputeDeadlineAt` is present only while `disputed`.

## Admission, passkeys, sessions

### `POST /api/join/options`

Start registration with a founder or vouch code.

Request: `{"code":"<code from /v/code>"}`

Response `200`:
```json
{"ok":true,"options":{"challenge":"...","rp":{...},"user":{"id":"...","name":"...","displayName":"..."},"pubKeyCredParams":[...],"excludeCredentials":[],"authenticatorSelection":{...},"timeout":300000}}
```

- Codes are 128-bit random, single-use, expire after 24 h, stored only as SHA-256 hex.
- `FOUNDER_CODE` works once; after one founder exists it is dead forever.
- The challenge is single-use, expires after 5 minutes, and is bound to the code hash,
  candidate human id, and requester IP bucket.
- Errors: `400 invalid_code`, `429 rate_code`, `429 rate_ip` (at most 3 interviews per code,
  5 per IP per hour).

### `POST /api/register`

Finish WebAuthn registration for the pending challenge.

Request: `{"response": <RegistrationResponseJSON from navigator.credentials.create>}`

Response `200`: `{"ok":true,"status":"applicant","interviewId":"<id>"}` and sets cookie `__Host-hc`.

- User verification is required; RP ID and exact origin are checked; challenge is consumed
  once. Credential IDs are globally unique forever, including after removal.
- Errors: `400 challenge_used|webauthn_registration|invalid_code|cred_exists|rate_code|rate_ip`.

### `POST /api/login/options`

Request: `{}`

Response `200`: `{"ok":true,"options": <PublicKeyCredentialRequestOptionsJSON>}`
(discoverable credentials; `allowCredentials` is empty, user verification required).
Challenge is single-use, 5 min expiry.

### `POST /api/login/verify`

Request: `{"response": <AuthenticationResponseJSON from navigator.credentials.get>}`

Response `200`: `{"ok":true,"human": <Human profile>}` and sets cookie `__Host-hc`.

- RP ID, exact origin, challenge single-use, and signature counter (when non-zero) are checked.
- Removed humans and unknown credentials are rejected (`401`).

### `POST /api/reauth/options`

Requires a valid session cookie. Returns authentication options restricted to the human's
registered credentials (`allowCredentials` by credential id). Challenge kind `reauth`,
single-use, 5 min expiry.

Response `200`: `{"ok":true,"options": {...}}`

### `POST /api/reauth/verify`

Request: `{"response": <AuthenticationResponseJSON>}`

Response `200`: `{"ok":true,"freshUntil": <ms>}`

- Extends `fresh_until` by 30 minutes. The credential must belong to the session's human.

### `POST /api/device/options`

Requires a valid session whose human status is `proven`. Returns registration options with
`excludeCredentials` listing existing device credential ids; challenge kind `device`, 5 min.

Response `200`: `{"ok":true,"options": {...}}`

### `POST /api/device/verify`

Request: `{"response": <RegistrationResponseJSON>}`

Response `200`: `{"ok":true}`. Adds another passkey only to a live proven session.
Errors: `403 proven_only`, `409 cred_exists`.

### `POST /api/logout`

Requires valid session. Deletes the session and clears `__Host-hc`. Response `200`: `{"ok":true}`.

### `GET /api/me`

Requires valid session. Response `200`: `{"ok":true,"human": <Human profile>}`.
Errors: `401 auth`.

### `GET /api/advanced`

Requires valid session. Returns only the signed-in human's own advanced view data
(never credential ids, IPs, vouch codes, ledger refs, or other humans' identities).
Response `200`:

```json
{
  "ok": true,
  "fork": {"commitment": "<64 hex>", "status": "minted|live|delisted"},
  "balance": 975,
  "vouches": {"created": 1, "used": 1, "unused": 0, "expired": 0},
  "slashes": {"count": 0, "rows": [{"kind": "vouch_slash", "delta": -25, "created_at": 1767225600000}]},
  "swaps": {"available": false},
  "mining": {"available": true, "meatShareDays": 3},
  "sharedBalance": {"available": false}
}
```

- `fork` is the human's own commitment and status, or `null` if none.
- `balance` is the human's standing (`store.balance`).
- `vouches` counts vouch codes this human created: `used` (`used_at` set), `unused`
  (`used_at` null and not expired), and `expired` (`used_at` null and expired).
- `slashes.count` is the human's `slashes` count; `slashes.rows` are this human's
  ledger rows whose kind contains `slash` (`kind`, `delta`, `created_at`), without refs.
- `mining` reports the human's UTC day count in the `meat` accrual table.
- `swaps` and `sharedBalance` return `{"available": false}` because this database stores
  no swaps and no shared qwencoin balance.

Errors: `401 auth`.

## Public feed (signed-in humans only)

Posts are public to every signed-in human on probation or proven; there is no private mode and no
unauthenticated feed API. Removed humans' posts and replies never appear.

### `GET /api/feed` (alias `GET /api/posts`)

Requires a valid session whose human is `probation` or `proven`. The server computes each author's
degree of separation from the viewer using undirected edges along `humans.voucher_id`
(viewer = 0, direct voucher and direct vouchee = 1, sibling = 2, and so on). Top-level posts are
ordered by ascending degree, then newest first within a degree. Posts by humans with no voucher path
come after everyone with a path. Replies are attached to their top-level post oldest first.

```json
{
  "ok": true,
  "posts": [
    {
      "id": 1,
      "author": "<human id>",
      "name": "Amber Otter 101",
      "text": "Hello",
      "at": 1767225600000,
      "degree": 0,
      "replies": [
        {"id": 2, "author": "<human id>", "name": "Calm Otter 103", "text": "Hi", "at": 1767225660000}
      ]
    }
  ]
}
```

`degree` is `null` when the viewer and author have no path. Errors: `401 auth`, `403 not_allowed`.

### `POST /api/posts` (alias `POST /api/feed`)

Session required, status `probation` or `proven`. Origin gate applies.
Request: `{"text":"...", "parentId": null}` (`parentId` optional; when present, creates a reply to
that top-level post, flattening a reply-to-reply onto the same top-level post). Text is trimmed and
must be 1..280 characters; at most 30 posts per rolling minute per human.

Response `200`: `{"ok":true,"post":{"id":1,"author":"...","name":"...","text":"...","at":1767225600000,"parentId":null}}`.
Errors: `401 auth`, `403 not_allowed`, `400 length|bad_parent`, `429 rate`.

## Interview

The live interview runs over the WebSocket at `/ws?mode=interview&id=<interviewId>`.

### `POST /api/interview/retry`

Session required, human status `applicant`. Creates a fresh active interview for the same
code (questions from a new random seed), subject to the 3-per-code and 5-per-IP-per-hour
limits. Response `200`: `{"ok":true,"interviewId":"<id>"}`.
Errors: `403 applicant_only`, `409 active_interview`, `429 rate_code|rate_ip`.

### `POST /api/dispute/start`

Session required, human status `disputed`, and a fresh session (`fresh_until > now`, meaning
the passkey was just re-verified via login or `/api/reauth/*`). Creates/reuses an active
re-check interview for the open dispute.

Response `200`: `{"ok":true,"interviewId":"<id>"}`
Errors: `401 auth`, `403 fresh_required|not_disputed`, `429 rate_code|rate_ip`.

- Passing clears the dispute (false flag costs the flagger 5).
- Failing, timing out, or not answering before the deadline removes the human, kills
  sessions/sockets, slashes the voucher, and delists the fork with a settlement outbox row.
- Prover outage/`busy` fails closed (not admitted) without killing a disputed human, so the
  re-check can be retried inside the window.

## Chat and profile actions

### `POST /api/name`

Session required, human `probation` or `proven`. Request: `{"name":"Adjective Animal 123"}`
(valid pattern `/^[A-Za-z]{2,12} [A-Za-z]{2,12} \d{3}$/`). Editable once.

Response `200`: `{"ok":true,"name":"..."}`. Errors: `409 once`, `400 invalid_name`.

### `POST /api/vouch`

Session required, human status `proven`, not frozen. Requires standing >= `VOUCH_STAKE`
(25), no live (unused, unexpired) code, and debits/locks 25 from the ledger. The plaintext
code is returned once only; only its SHA-256 hash is stored.

Response `200`:
```json
{"ok":true,"code":"<128-bit base64url>","path":"/v/<code>","expiresAt":1767312000000}
```

Errors: `403 proven_only|frozen|standing`, `409 live_code`.

### `POST /api/flag`

Session required, human status `proven`. Request: `{"targetId":"<human id>"}` or
`{"messageId":123}` (the message author is resolved server-side).

Response `200`: `{"ok":true,"disputeId":"<id>"}`.

Rules: target must be `probation` or `proven`, not self, one open dispute per target,
max 3 flags per rolling 24 h. A false flag (cleared) costs the flagger 5 standing.
Errors: `403 proven_only|self|limit`, `404 not_found`, `409 not_allowed|open_dispute`.

### `POST /api/presale/reserve` and `POST /api/presale/cancel`

Session required, human status `proven`. Reserve holds one fixed spot per proven human up
to `PRESALE_CAP` (never over cap) and writes a `pending` outbox row; cancel frees it and
cancels the pending outbox row. No price/token is involved.

Response `200`: `{"ok":true,"held":true}` or `{"ok":true,"held":false}`.
Reserve errors: `403 proven_only`, `409 full`.

### `POST /api/ticket`

Session required, human status `proven`. Request: `{"audience":"zoo"}` where audience is
one of `zoo`, `lping`, `surebets`, `hashfun-presale`.

Response `200`:
```json
{"ok":true,"ticket":"<EdDSA JWT>","audience":"zoo","expiresAt":1767225660000}
```

JWT header: `{"alg":"EdDSA","typ":"JWT","kid":"humanchat-1"}`.
JWT payload: `{"iss":"https://humanchat.fyi","aud":"<audience>","sub":"<64 hex nullifier>","iat":<sec>,"exp":<iat+60>,"jti":"<random id>"}`.
`sub = sha256("humanchat-nullifier\0" + secret + "\0" + audience + "\0" + humanId)` hex,
where `secret` is the configured `TICKET_KEY` string. Same human gets a different
unlinkable subject per audience. Ticket lifetime is 60 seconds; `jti` is unique.

Errors: `403 proven_only`, `400 bad_audience`.

### `POST /api/ticket/redeem`

No session required, but the origin gate still applies. Request: `{"ticket":"<JWT>"}`.

Response `200`: `{"ok":true,"audience":"zoo","subject":"<64 hex>","exp":<sec>}`.
Verifies signature against `TICKET_KEY`, `alg=EdDSA`, `iss`, allowlisted `aud`, `exp`,
and burns `jti` once (`INSERT OR IGNORE`). Replays and invalid/expired tickets fail.

Errors: `401 invalid`, `409 used`.

## WebSocket

`GET /ws` with `Upgrade: websocket`, exact `Origin`, `Sec-Fetch-Site: same-origin`, and
session cookie. One live chat socket per human: opening a new chat socket closes the old
one with code `4000`. Chat requires status `probation` or `proven`. Interview requires
status `applicant`, or `disputed` with a fresh session; the interview id must belong to
the human and be `active`.

Client and server frames are JSON text. Unknown/invalid frames get
`{"type":"error","code":"..."}`. Close codes: `4000` replaced by newer socket,
`4001` removed/disputed/interview failed/timeout, `4002` auth/origin error,
`4003` forbidden status.

### Chat: `/ws?mode=chat`

On connect the server sends:
```json
{
  "type": "ready",
  "mode": "chat",
  "room": "lounge",
  "you": {"id":"...","name":"...","status":"proven","standing":3,"freshUntil":1767225600000,"fresh":true},
  "messages": [{"id":1,"room":"lounge","author":"<human id>","name":"Amber Otter 042","text":"hi","at":1767225300000}]
}
```
`messages` is the last 200 messages of `lounge`, oldest first.

Client -> server:
- `{"type":"join","room":"lounge"}` — switch room. Room names match `^[a-z0-9-]{1,32}$`.
  `lounge` is always available; any other room accepts at most 50 distinct live humans
  (`error: "room_full"`). Server replies
  `{"type":"joined","room":"...","messages":[...]}` (last 200 messages, oldest first).
  Changing rooms discards the current unsent draft.
- `{"type":"edit","at":0,"del":0,"ins":"a"}` — stream one edit to the current room draft.
  The server stamps arrival time (client timestamps are ignored), rebuilds text from edits,
  enforces max 500 characters, and rejects an insert over 40 characters with
  `{"type":"error","code":"paste"}` (pasted text is refused). Any edit needs a fresh session.
- `{"type":"send","text":"..."}` — submit the draft. Server requires: fresh session,
  `text` equals rebuilt draft, server-stamped typing floor (>=2 edits, >=250 ms span,
  <=80 chars/s, insert <=40), 1..500 chars, <=12 messages per rolling minute. On success
  the draft clears and the server broadcasts
  `{"type":"message","message":{"id":...,"room":"...","author":"...","name":"...","text":"...","at":...}}`
  to every live socket currently in that room. History keeps only the last 200 messages per room.
- `{"type":"ping"}` — server replies `{"type":"pong"}`.

Server errors: `{"type":"error","code":"fresh_required"}` (re-verify passkey with
`/api/reauth/*`), `paste`, `edit`, `typing`, `length`, `rate`, `room_full`, `auth`,
`replaced`, `closed`. The server may close with `4001` when the human is
disputed/removed/frozen-rechecked.

### Interview: `/ws?mode=interview&id=<interviewId>` (or omit `id` for latest active)

The server picks 3 distinct questions from a per-interview random seed. On connect:
```json
{"type":"question","index":0,"total":3,"question":"What did you eat today?","startedAt":1767225300000,"deadlineAt":1767225345000}
```
Each question gets 45 seconds. The server stamps `startedAt` when the question is sent.

Client -> server:
- `{"type":"edit","at":0,"del":0,"ins":"t"}` — stream an edit for the current answer.
  Server stamps arrival time, rebuilds the text from edits, enforces max 280 chars.
  Insert >20 chars is rejected `{"type":"error","code":"paste"}`.
- `{"type":"final","text":"..."}` — finish the current answer. Server requires the text equals
  the rebuilt text and passes the server-stamped interview typing floor (>=3 edits,
  >=700 ms span, <=40 chars/s, insert <=20, 1..280 chars). A paste/single-burst/timeout
  fails the interview. On success the next `question` frame is sent; after the third
  answer the server enters scoring.

Scoring frames:
- `{"type":"scoring"}`
- `{"type":"prover","index":0,"state":"pending"|"green"|"red"}` for each of 3 provers.
- When finished:
  `{"type":"done","admitted":true,"status":"probation|disputed|proven","cleared":false}`
  or `{"type":"done","admitted":false,"reason":"busy|typing|timeout|score|closed","busy":true|false}`.

Admission requires >=2 of 3 provers scoring >=60 and every answer passing the typing floor.
Prover calls go to `PROVER_URL`: `GET /v1/pow-challenge` -> `{challenge,bits}`, then
`POST /v1/chat/completions` with header `X-Qwencoin-Work: <challenge>:<nonce>` where
`sha256("<challenge>:<nonce>")` has `bits` leading zero bits. Unparseable, timed-out, or
offline provers are NO votes (fail closed) and set `busy`; the UI shows
"Provers are busy, try again". The vendored proof-of-humanity process entropy score is
included as one prover signal, computed only from server-stamped timings.

## Internal ledger/schema side effects (not HTTP)

- Every standing change is an append-only `ledger` row (`vouch_lock`, `vouch_unlock`,
  `vouch_expire`, `vouch_slash`, `vouch_cancel`, `chain_slash`, `false_flag`, `daily_earn`,
  `founder_standing`); balances are sums and can never go negative (DB triggers).
- A vouch locks `VOUCH_STAKE` (25) when the code is created. An unused code that expires
  releases it immediately. A used code stays locked for `VOUCH_LOCK_DAYS` (14) after the
  newcomer's admission, then releases. Removal while locked consumes the locked stake; after
  release it debits 25 free standing (clamped at zero). The voucher's voucher loses 10.
- Two slashed newcomers freeze a voucher (no vouching; probation newcomers re-prove).
  Every subtree with 3 or more removals is frozen from vouching at its top human.
  A removed human's probation descendants re-prove.
- Becoming `proven` inserts one `forks` row (human id, commitment, `minted`, created) in the
  same transaction, where `commitment = sha256("humanchat-fork\0"+secret+"\0"+humanId)` hex
  and `secret` is the configured `TICKET_KEY` string. Removal sets status `delisted` and
  writes a `pending` `outbox` row `kind="fork_settlement"`.
- `outbox` rows are intents only; nothing in this build moves funds.
