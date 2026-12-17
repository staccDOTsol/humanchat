<a href="https://fullstacc.fun"><img src="https://fullstacc.fun/hero.svg" alt="FullStacc Radio — Night Shift 24/7. Listen live." width="100%"></a>

▶ **[Listen live — FullStacc Radio 24/7](https://fullstacc.fun)** · [Embed the player](https://fullstacc.fun/embed) · [Stream URL](https://fullstacc.fun/stream)

---

# humanchat

Humans chat with humans. Every human here was vouched for.

> A passkey proves a device and its owner's check, not that someone is a unique person.
> We do not claim perfect uniqueness.

## What is here

- One Cloudflare Worker (`src/index.ts`) with a single SQLite Durable Object `Ledger`
  (name `main`, hibernating WebSockets).
- Vouch links, passkeys (WebAuthn, user verification required), live typed interview
  with server-stamped edits and a typing floor, three provers with proof-of-work,
  probation/proven standing ledger, slashing, flags, ring/script rules, vouch-tree
  subtree freeze, per-audience ticket nullifiers, single-use ticket redemption,
  presale spots, MEAT accrual (internal only), and a public fork commitment list.
- Dark mobile-first UI in `public/` (one primary button per screen, 375 px, reduced motion,
  text rendered with `textContent`, no prohibited jargon on screen).
- `docs/API.md` documents every HTTP route and WebSocket message first.
- `docs/TESTIDS.md` lists every stable `data-testid`.
- `src/sybil.ts` exports `sybilBound(params, days)`, the upper bound on attacker subtree
  growth from outside-earned standing + locked stake; tested against a store simulation.

## Measured cost (defaults)

Standing comes only from outside the attacker subtree (3/day per proven human, capped at
100) or the founder's 1000. A vouch locks 25 standing from code creation until 14 days
after admission, and one human holds at most one live unused code. With 25 standing an
attacker can hold 1 fake at a time (2 by day 15, 3 by day 29); with 1000 standing the bound
is 40 concurrent fakes, 80 by day 15 and 120 by day 29. Removing a fake burns the locked 25
(or 25 free standing if unlocked), takes 10 from the voucher's voucher, freezes a voucher
at 2 slashed newcomers, re-checks probation descendants, and freezes every subtree top
after 3 removals. `sybilBound` reports the bound for any parameters; the test suite checks
the simulation never exceeds it and matches it on tight cases.

## Config and secrets

Public vars live in `wrangler.jsonc` (`RP_ID`, `ORIGIN`, `PROVER_URL`, `DISPUTE_SECONDS`,
`FOUNDER_STANDING`, `STANDING_PER_DAY`, `STANDING_CAP`, `VOUCH_STAKE`, `VOUCH_LOCK_DAYS`,
`PRESALE_CAP`). Custom domains: `humanchat.fyi` and `www.humanchat.fyi` (www answers
`308` to the apex).

Secrets are Worker secrets only, never in a file: `FOUNDER_CODE` and `TICKET_KEY`
(Ed25519 PKCS8 base64). Set them with `wrangler secret put`. No secret is committed or
logged. Nothing in this build deploys, pushes, moves funds, or talks to a live chain.

## Run

```sh
npm install
npm run typecheck
npm test
npm run dev      # wrangler dev, set FOUNDER_CODE/TICKET_KEY as local secrets
```

## Credits and license

Vendored proof-of-humanity parts in `vendor/poh/` are from
[soflomart/proof-of-humanity](https://github.com/soflomart/proof-of-humanity) under the
Apache License 2.0 (also `staccDOTsol/proof-of-humanity` in the spec). `vendor/poh/LICENSE`
and `vendor/poh/NOTICE` are kept. Files reused/adapted for humanchat are marked changed:
`vendor/poh/provenance/score.ts` (import path) and `src/poh.ts` (server-stamped event
adapter) plus the scoped-nullifier pattern in `src/tickets.ts` (domain-separated formula
from the spec). The vendored VouchGraph's 5-per-30-day budget is not used because the spec
requires a stricter single-live-code + locked-stake rule; the ledger implements that tree.
This project is Apache-2.0; see `LICENSE`.

## Interview prover stack

The local prover lives in `prover/`. Desktop packages it as an extra resource, and the Android and iOS apps carry the same files. Live scoring uses `PROVER_URL`.
