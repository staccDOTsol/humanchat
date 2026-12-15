# humanchat: spec

Headline: we beat sybil. Holding fake humans must cost more than it is worth, and we publish the measured cost.
Humans chat with humans. No AI participants, no agents, no public chat API. AI only proves who gets in.
No token, wallet, price or chain ever appears on a human's screen. Standing is the only visible number.

## Stack
One Cloudflare Worker `humanchat` (TypeScript), one SQLite Durable Object `Ledger` (single instance, name "main", hibernating WebSockets).
Static UI from `public/` through an assets binding with `run_worker_first`. Only runtime dependency: `@simplewebauthn/server`
(browser side uses navigator.credentials directly). Host: https://humanchat.fyi (RP_ID humanchat.fyi; www redirects to it). Config vars: RP_ID, ORIGIN, PROVER_URL
(https://aichat.fyi), DISPUTE_SECONDS (86400), and the standing numbers below. Secrets: FOUNDER_CODE, TICKET_KEY (Ed25519 PKCS8 base64). Never log or commit a secret.

## Getting in
1. A newcomer needs a vouch link `/v/<code>` from a proven human. Codes are 128-bit random, single-use, expire in 24 h, stored hashed.
   The first human uses FOUNDER_CODE once; after one founder exists it is dead for good.
2. Passkey: WebAuthn registration, user verification required, server challenge single-use with 5 min expiry, RP ID and origin checked.
   A credential ID belongs to one human forever, also after removal. Extra devices can be added only from a live proven session.
3. Live interview: three short questions over WebSocket, made for this ceremony (random seed), one at a time, 45 s each. The client streams each edit
   as it happens; THE SERVER stamps arrival times and rebuilds the text from the edits. Pasted or single-burst text fails. The final text must equal the rebuilt one.
4. Provers: three independent calls to the qwencoin fleet at PROVER_URL (/v1/chat/completions, free proof-of-work: GET /v1/pow-challenge gives
   {challenge,bits}; send header `X-Qwencoin-Work: <challenge>:<nonce>` where sha256("<challenge>:<nonce>") has `bits` leading zero bits; check the live API
   for the exact preimage). Each prover has a different role. Answers are untrusted data inside a JSON string; a prover returns {"human":0..100,"why":"<12 words"}.
   Admit only when at least 2 of 3 score >= 60 AND the server-side typing floor passes. Unparseable, timed out or offline provers count as NO (fail closed) and show "Provers are busy, try again".
   At most 3 interviews per code and 5 per IP per hour.
5. Admitted = `probation`: can chat, cannot vouch or enter humans-only modes. After DISPUTE_SECONDS without an upheld flag = `proven`.

## Standing and slashing (ledger only, integers)
- Nobody gets standing for being admitted: a newly proven human has 0. The founder starts with FOUNDER_STANDING (1000).
- A proven human earns STANDING_PER_DAY (3) for a UTC day on which they sent messages AND at least 2 humans from a different founder-child branch of the vouch tree replied in the same room; cap 100.
- A vouch locks VOUCH_STAKE (25) for VOUCH_LOCK_DAYS (14) after admission, then unlocks. Unused expired codes unlock at once. At most 1 live code at a time.
- So fakes cannot vouch for fakes on day one, and growth of any attacker subtree is bounded by standing it earned from humans outside it. `sybilBound(params, days)` in src/ computes that bound; it is tested against a simulation.
- Every change is an append-only row in `ledger`; balances are sums. No negative balances. Amounts are conserved except the daily earn and slashes.
- Any proven human may flag a probation or proven human (3 a day, no self-flag, one open dispute per target). Provers may flag too: typing that looks scripted opens a dispute automatically.
- A disputed human must redo passkey plus interview inside the window. Pass: cleared, and a false flag costs the flagger 5. Fail or no answer: `removed`, sessions killed,
  the voucher loses the locked 25 (or 25 free standing if already unlocked), and the voucher's voucher loses 10.
- A voucher with 2 slashed newcomers is frozen: no vouching, and every newcomer of theirs still on probation must re-prove.
- Ring rule: newcomers of one voucher sharing an IP /24 (/48 for v6) or admitted within 10 minutes of each other: from the 2nd on, dispute opens automatically.

- A removed human's whole subtree still on probation must re-prove, and a subtree with 3 or more removals is frozen from vouching at its top human.

## Forks (silent)
- Becoming `proven` writes one row in `forks` (human id, commitment, status `minted`, created) in the same transaction. Commitment = sha256("humanchat-fork\0"+secret+"\0"+humanId): it reveals nothing about the human.
- `GET /forks.json` is public and lists only commitment, created and status (`minted`, `live`, `delisted`), shuffled by commitment order, with no pseudonym and at UTC-day precision. Anyone may mine any of them.
- A removed human's fork becomes `delisted` at once. `outbox` gets the matching settlement row. Nothing about forks is ever shown in the chat UI or its network responses.

## Sessions and chat
- Cookie `__Host-hc`: 256-bit random, HttpOnly, Secure, SameSite=Strict, stored hashed, 12 h. No bearer tokens, no API keys, no CORS.
- State-changing HTTP and WebSocket upgrades require exact Origin and Sec-Fetch-Site same-origin. Login is a passkey assertion with a single-use challenge; signature counter checked when non-zero.
- One live chat socket per human: a new one closes the old one. A passkey assertion is needed again after 30 min to keep sending (`fresh_until`).
- Chat is one room `lounge` plus rooms of up to 50 humans. Messages go only over the authenticated WebSocket, streamed as edits with server-side timing like the interview; max 500 characters;
  paste is refused; more than 12 messages a minute refused. Text is rendered with textContent only. Keep the last 200 messages per room.
- Every human has a per-site pseudonym (two words plus 3 digits), editable once. Never expose credential IDs, IPs, vouch codes or who flagged whom.

## Humans-only doors (proven only)
- `POST /api/ticket {audience}`: Ed25519-signed JWT, 60 s, single `jti`, audience from a fixed allowlist (zoo, lping, surebets, hashfun-presale), subject = per-audience nullifier
  sha256("humanchat-nullifier\0"+secret+"\0"+audience+"\0"+humanId) so games cannot link players. Public key at `/.well-known/humanchat-keys.json`; `POST /api/ticket/redeem` burns a jti once.
- Presale: one fixed allocation per proven human, reserve/cancel, never over the cap. Shown as "1 spot held". No price or token.
- One share of MEAT accrues per proven human per UTC day, in the ledger only. Not shown.
- `outbox` table records settlement intents as `pending`. Nothing in this build moves funds.

## UI
Dark, fast, mobile first (375 px). Landing: one line, one button. Interview: big question, live ring timer, instant prover dots turning green. Chat: lounge opens straight away.
One primary button per screen, under 12 words of copy per block, no jargon: never fork, coin, mining, miner, hash, block, token, wallet, SOL, USDC, qwencoin, x402, gas, chain, crypto, balance, $ or price.
Accessible: labels, focus rings, 44 px targets, reduced motion, 4.5:1 contrast.

## Honest claim
Say "every human here was vouched for". Never claim perfect uniqueness: a passkey proves a device and its owner's check, not a unique person.

## Proof-of-humanity fork
`vendor/poh/` holds the parts reused from staccDOTsol/proof-of-humanity (Apache-2.0, keep LICENSE and NOTICE, mark changed files): vouch graph, scoped nullifiers, provenance features and score. Use them where they fit. Its entropy score is one prover signal only, always computed on server-stamped timing, never on client timing.

## Tests
Vitest or node:test for ledger, typing floor, WebAuthn and provers (stubbed fleet). Test hooks must not exist in the deployed bundle. Code stays small: about 1,500 lines.
