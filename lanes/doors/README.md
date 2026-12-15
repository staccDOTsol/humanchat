# humans-only

Tiny TypeScript package with **no runtime dependencies** for the humanchat
humans-only doors. Game servers (`zoo`, `lping`, `surebets`) and the hashfun
presale use it to accept only proven humans.

It verifies the 60 s Ed25519 ticket with WebCrypto against
`/.well-known/humanchat-keys.json` (cached, with rotation), checks issuer
`https://humanchat.fyi`, audience, expiry, and burns the single-use `jti`
through `POST /api/ticket/redeem`. Everything fails closed.

The exact ticket claims, key file format, rotation procedure and redeem
contract are in [TICKET.md](./TICKET.md).

## Exports

| import | contents |
| --- | --- |
| `humans-only` | `createHumanDoor`, `KeyStore`, `redeemTicket`, `PresaleCap`, `MemoryPresaleStorage`, constants and types |
| `humans-only/worker` | `withHumanOnly` (Cloudflare Workers module `fetch` handler) |
| `humans-only/node` | `nodeHumanOnly` (Node `http` guard) |
| `humans-only/express` | `expressHumanOnly` (Express-style middleware) |
| `humans-only/presale` | `PresaleCap`, `MemoryPresaleStorage`, `createPresaleCap` |
| `humans-only/browser` | `mountEnterButton` (one **Enter** button), `readTicketFromFragment` |
| `humans-only/issuer` | humanchat-side helpers: `issueTicket`, `deriveNullifier`, `buildKeySet`, `generateSigningKey`, `importPrivateKeyBase64`, ... |
| `humans-only/redeem-server` | humanchat-side `createRedeemHandler`, `MemoryRedeemStore` |

Runtime: WebCrypto, `fetch`, `Request`/`Response` (Cloudflare Workers, Node 20+,
modern browsers). Package code is ESM.

## Gate a game server

Protected requests send the ticket in exactly one header:

```
X-Human-Ticket: <compact JWT>
```

A door is created once per process/isolate so its key cache is shared. A
prebuilt door (`createHumanDoor(...)`) can be passed to any adapter.

### Cloudflare Workers

```ts
import { withHumanOnly } from "humans-only/worker";

export default {
  fetch: withHumanOnly(
    async (request, env, ctx, human) => {
      // Only proven humans reach here. human.sub is the per-audience nullifier.
      return Response.json({ player: human.sub });
    },
    { audience: "zoo" },
  ),
};
```

Denied requests get `401`/`503` JSON `{"ok":false,"error":"<code>"}` with
`Cache-Control: no-store`; the handler is never called.

### Node http

```ts
import { createServer } from "node:http";
import { nodeHumanOnly } from "humans-only/node";

const guard = nodeHumanOnly({ audience: "lping" });

createServer(async (req, res) => {
  if (req.url === "/play" && req.method === "POST") {
    const human = await guard(req, res);
    if (!human) return; // 401/503 denial already sent; handler stops here
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ player: human.sub }));
    return;
  }
  res.statusCode = 404;
  res.end();
}).listen(8080);
```

### Express-style middleware

```ts
import express from "express";
import { expressHumanOnly } from "humans-only/express";

const app = express();
app.post("/play", expressHumanOnly({ audience: "surebets" }), (req, res) => {
  res.json({ player: (req as any).human.sub });
});
```

On success the middleware sets `req.human` and calls `next()`. On failure it
sends the denial itself and does not call `next()` (if headers were already
sent it delegates an error to `next(err)` instead of allowing the handler).
No Express dependency is imported; the types are structural.

### Options (`HumanOnlyOptions`)

| option | default | meaning |
| --- | --- | --- |
| `audience` | required | one of `zoo`, `lping`, `surebets`, `hashfun-presale` |
| `keysUrl` | `https://humanchat.fyi/.well-known/humanchat-keys.json` | public key set (https required; http only for loopback tests) |
| `redeemUrl` | `https://humanchat.fyi/api/ticket/redeem` | single-use burn endpoint |
| `now` | `Date.now` | clock in ms; injectable for tests |
| `fetch` | `globalThis.fetch` | fetch implementation |
| `clockSkewSec` | `0` | allowed future `iat` skew in seconds (expiry is never extended) |
| `cacheTtlMs` | key set TTL | fixed key cache lifetime, clamped to 60 s |
| `minRefreshIntervalMs` | `1000` | minimum ms between unknown-`kid` refreshes |
| `fetchTimeoutMs` | `5000` | key set fetch deadline |
| `redeemTimeoutMs` | `3000` | redeem deadline (covers response body too) |

## Presale: one spot per proven human

`PresaleCap` is keyed on the ticket nullifier (`human.sub` for `hashfun-presale`)
and guarantees at most one held spot per human and never more than `cap`,
even under concurrent requests.

```ts
import { createPresaleCap } from "humans-only/presale";

const presale = createPresaleCap({ cap: 500 }); // in-memory by default

app.post("/api/presale/reserve", expressHumanOnly({ audience: "hashfun-presale" }), async (req, res) => {
  const human = (req as any).human;
  const result = await presale.reserve(human.sub); // { ok:true, status:"held", ... } or { ok:false, reason }
  res.json(result);
});
```

- `reserve(sub)` is idempotent per nullifier: a second reserve by the same
  human returns `ok:true, alreadyHeld:true` and never takes a second spot.
- `cancel(sub)` releases the spot; `status(sub)` / `snapshot()` report state.
- `PresaleCap` serializes calls within one process. For multiple processes,
  pass a shared `storage` implementing `PresaleStorage` whose `reserve()` is
  itself atomic (unique constraint on nullifier + capacity check in one
  transaction). The helper also checks capacity before reserving and rolls
  back if a store reports more held spots than `cap`.

## Browser helper: one button, "Enter"

```ts
import { mountEnterButton } from "humans-only/browser";

mountEnterButton("#enter", {
  audience: "hashfun-presale",
  async onTicket(ticket) {
    const response = await fetch("/api/presale/reserve", {
      method: "POST",
      headers: { "X-Human-Ticket": ticket },
    });
    if (!response.ok) throw new Error("reserve failed");
    const data = await response.json();
    return data.ok ? "1 spot held" : "Try again";
  },
});
```

It renders exactly one `<button>` labelled **Enter** and a short live status
line (role `status`, `aria-live="polite"`), with a 44 px target, visible focus
ring and no animation. Copy stays short and free of banned jargon: `Checking…`,
`Sign in first`, `One moment. Try again.`, `Try again`, `You're in` or your
callback's label such as `1 spot held`.

The ticket endpoint relies on the `__Host-hc` session cookie
(`SameSite=Strict`), so call it from a page on `humanchat.fyi` or through a
same-origin proxy. For an app on another origin, use `returnTo`:

```ts
mountEnterButton("#enter", {
  audience: "zoo",
  returnTo: "https://zoo.example/play",
  successText: "You're in",
});
```

The helper sends the browser to `https://zoo.example/play#ticket=<ticket>`
(fragment only: never sent in an HTTP request or query string). The game page
reads it with `readTicketFromFragment()` and sends it to its API as
`X-Human-Ticket`. `onTicket` may also call a same-origin API directly.

## Humanchat server side

`humans-only/issuer` and `humans-only/redeem-server` provide the matching
server pieces; they use only WebCrypto and Web `Request`/`Response`.

```ts
import {
  buildKeySet,
  deriveNullifier,
  generateSigningKey,
  issueTicket,
} from "humans-only/issuer";
import { createRedeemHandler, MemoryRedeemStore } from "humans-only/redeem-server";

// Offline once: generate a signing key, publish its public entry, keep the
// PKCS8 base64 secret private (for example in the Worker secret TICKET_KEY).
const key = await generateSigningKey("hc-2026-12");
const keysJson = buildKeySet([key.publicKeyEntry], 30); // serve at /.well-known/humanchat-keys.json

// POST /api/ticket, after checking the __Host-hc session belongs to a proven human:
const { ticket } = await issueTicket({
  audience: "zoo", // validated against the allowlist
  humanId: "human-123",
  secret: env.TICKET_SECRET, // server secret string
  privateKey: env.TICKET_PRIVATE_KEY, // CryptoKey; import with importPrivateKeyBase64(env.TICKET_KEY)
  kid: "hc-2026-12",
  nowMs: Date.now(),
});

// POST /api/ticket/redeem
const redeem = createRedeemHandler({
  keys: keysJson, // or () => currentKeySet for rotation
  store: new MemoryRedeemStore(), // replace with a shared atomic store in production
});
```

For rotation, follow section 6 of [TICKET.md](./TICKET.md): publish the new key
as `active` beside the old key marked `retiring`, keep both for at least 60 s
plus the longest cache TTL (5 minutes recommended), then remove or mark the old
key `revoked`. A shared production redeem store must implement
`RedeemStore.burn()` atomically (for example a unique index on `jti`).

## Fail-closed behavior

- Only `alg:"EdDSA"` with WebCrypto Ed25519 verify keys is accepted; `none`,
  HMAC, RSA, EC and embedded `jwk`/`jku`/`x5c`/`crit` headers are refused before
  any key fetch or redeem call.
- Issuer must be exactly `https://humanchat.fyi`; audience must equal the
  configured allowlisted audience; lifetime must be exactly 60 s; expiry is
  checked with server time.
- Key cache is refreshed after TTL; an unknown `kid` triggers a single-flight,
  rate-limited refresh. If keys cannot be fetched or are malformed, or the
  cache is stale and the origin is down, verification returns
  `keys_unavailable` (never stale keys).
- Redeem must answer HTTP 200 with JSON `{"ok":true}`. Network errors, timeouts,
  redirects, 5xx/429/408, 3xx and malformed bodies return `redeem_unavailable`
  or `redeem_rejected`; `409` returns `ticket_replayed`. No failure accepts.
- Replays are rejected by an in-instance burned cache and authoritatively by
  the redeem endpoint (exactly one concurrent winner). A failed redeem does not
  burn locally, so a recovered endpoint can still accept that unused ticket.

## Tests

```bash
npm install
npm run typecheck   # tsc over src and tests
npm run build       # emits dist/ ESM + .d.ts
npm test            # node:test on src via Node's TypeScript support
```

Tests cover expiry, wrong audience, wrong key, alg confusion, replay, key
rotation, redeem endpoint down/timeouts, concurrent redemption, presale
concurrency/cap, all three adapters, the browser helper and the TICKET.md test
vector. They use only loopback HTTP servers and never contact production.
