# humanchat ticket format (`humans-only`)

Normative definition of the humans-only door ticket, the public key file and
the redeem call implemented by this package.

## 1. Compact ticket

A ticket is a compact JWS:

```
BASE64URL(UTF-8(header)) "." BASE64URL(UTF-8(payload)) "." BASE64URL(signature)
```

- `BASE64URL` is RFC 4648 section 5 (`A-Z a-z 0-9 - _`) without `=`, canonical
  (zero trailing bits), over UTF-8 JSON with no BOM and no extra whitespace
  requirement.
- A ticket has exactly three non-empty segments, is at most 4096 characters,
  and is signed with **Ed25519** (JWS `alg` value `EdDSA`). The signature is
  exactly 64 bytes over the ASCII bytes of `header "." payload` (the two
  base64url segments as received).
- The canonical ticket is self-contained; no server lookup is needed to read it.

## 2. Header

Exactly these three members, no others:

| member | type | value / rule |
| --- | --- | --- |
| `alg` | string | `"EdDSA"` (case-sensitive). Any other value, including `"none"`, `"HS256"`, `"RS256"`, `"ES256"`, `"Ed25519"`, lowercase variants or a missing `alg`, is rejected with `unsupported_alg`. |
| `typ` | string | `"JWT"` exactly. |
| `kid` | string | Matches `^[A-Za-z0-9._-]{1,64}$` and names a key in the well-known key set. |

No `jwk`, `jku`, `x5c`, `x5u`, `crit` or other header parameters are allowed
(`invalid_header`). Keys are never taken from the ticket; only `kid` is used to
look up a key fetched from the well-known key set. Algorithm checks happen
before any key fetch, signature verification or redeem call.

Example header:

```json
{"alg":"EdDSA","typ":"JWT","kid":"test-vector-1"}
```

## 3. Payload claims

Exactly these six members, no others; a missing or extra claim is rejected with
`invalid_claims`. `nbf` is not used.

| claim | type | exact rule |
| --- | --- | --- |
| `iss` | string | Exactly `https://humanchat.fyi`. Any other value is `wrong_issuer`. |
| `aud` | string | One of the fixed allowlist: `zoo`, `lping`, `surebets`, `hashfun-presale`. A verifier configured for an audience requires `aud` to equal it (`wrong_audience` otherwise). Arrays are rejected. |
| `sub` | string | Per-audience nullifier: 43-character base64url of a 32-byte SHA-256 digest (rule below). |
| `jti` | string | 22-character base64url of 16 random bytes (128 bits), unique per ticket, burned once at redeem. |
| `iat` | integer | Issued-at time in Unix seconds (`floor(nowMs / 1000)`), a non-negative safe integer. Must not be in the future beyond the verifier's `clockSkewSec` (default 0); otherwise `not_yet_valid`. |
| `exp` | integer | Expiry in Unix seconds, a non-negative safe integer, and **exactly `iat + 60`**. Any other lifetime is `invalid_lifetime`. |

### Nullifier (`sub`)

```
sub = BASE64URL( SHA-256( UTF-8( "humanchat-nullifier" + NUL + secret + NUL + audience + NUL + humanId ) ) )
```

- `NUL` is the single byte `0x00`; `secret` is the humanchat server secret
  string; `audience` is the same string as the ticket's `aud`; `humanId` is the
  humanchat human identifier.
- SHA-256 output is 32 bytes, base64url encoded without padding (43 characters,
  `^[A-Za-z0-9_-]{43}$`).
- Game servers treat `sub` as an opaque, stable, per-audience pseudonym. Values
  for different audiences are unlinkable without the server secret. The
  hashfun presale keys its one-spot-per-human allocation on `sub` for audience
  `hashfun-presale`.

Reference implementation: `deriveNullifier()` in `humans-only/issuer`.

## 4. Validity and verification (normative)

A verifier (`createHumanDoor({ audience, ... })`) checks, in order:

1. Ticket is a string of at most 4096 characters with exactly three non-empty
   segments; the header decodes as strict canonical base64url UTF-8 JSON object;
   signature decodes to 64 bytes. Failures: `malformed`.
2. Header: `alg === "EdDSA"`, only `alg`/`typ`/`kid`, `typ === "JWT"`, valid
   `kid`. Failures: `unsupported_alg`, `invalid_header`.
3. Resolve `kid` against the cached well-known key set. An unknown `kid`
   triggers at most one rate-limited, single-flight refresh. Failures:
   `unknown_key`, `keys_unavailable`.
4. Verify the Ed25519 signature with WebCrypto over `header "." payload`.
   Failure: `invalid_signature`.
5. Decode the payload as strict canonical base64url UTF-8 JSON object
   (`malformed`), then check exactly the six claims; `iss`, `aud`, `sub`, `jti`,
   `iat`, `exp` per section 3. Failures: `invalid_claims`, `wrong_issuer`,
   `wrong_audience`, `invalid_lifetime`.
6. Time window, with server time `nowMs` (never client-supplied) and
   `skewMs = clockSkewSec * 1000` (default `clockSkewSec = 0`):
   - Valid while `iat * 1000 - skewMs <= nowMs < exp * 1000`.
   - `nowMs >= exp * 1000` is `expired` (a ticket is expired at the exact
     second `exp`, valid up to `exp * 1000 - 1` ms).
   - `iat * 1000 > nowMs + skewMs` is `not_yet_valid`.
7. Single use: if `jti` was already redeemed by this verifier instance, reject
   `ticket_replayed` without calling redeem. Otherwise `POST` the full compact
   ticket to the redeem endpoint and accept only HTTP 200 with JSON
   `{"ok":true}`. Results:
   - HTTP 409 -> `ticket_replayed`
   - HTTP 408, 429, 5xx, 3xx, network error, timeout, unreadable body ->
     `redeem_unavailable`
   - any other non-200 status or a 200 body that is not JSON with `ok === true`
     -> `redeem_rejected`
   - only an accepted redeem call records `jti` in the local burned cache
     (until `exp`). A failed redeem never accepts and never burns locally, so a
     retry can succeed once redeem recovers.
8. On success the verifier returns
   `{ ok: true, iss, aud, sub, jti, iat, exp, kid }`. Every other outcome is
   `{ ok: false, code, message }`. `verify()` never throws.

Failure codes: `missing_ticket`, `malformed`, `unsupported_alg`,
`invalid_header`, `unknown_key`, `invalid_signature`, `invalid_claims`,
`wrong_issuer`, `wrong_audience`, `invalid_lifetime`, `expired`,
`not_yet_valid`, `keys_unavailable`, `redeem_unavailable`, `redeem_rejected`,
`ticket_replayed`, `internal_error`.

HTTP denial mapping used by the adapters: `503` for `keys_unavailable`,
`redeem_unavailable`, `internal_error`; `401` for every other failure.
Denials are JSON `{"ok":false,"error":"<code>"}` with `Cache-Control: no-store`.
The protected handler is never called on any failure. Protected requests carry
the ticket in exactly one `X-Human-Ticket` header (duplicate or empty values
are `missing_ticket` / rejected).

## 5. Issuance: `POST https://humanchat.fyi/api/ticket`

- Caller must be a proven human with a live humanchat session cookie
  (`__Host-hc`, HttpOnly, Secure, SameSite=Strict). No CORS; browser calls are
  same-origin.
- Request: `Content-Type: application/json`, body `{"audience":"<audience>"}`.
  Audience must be in the allowlist; otherwise 400.
- Response 200: `Content-Type: application/json`,
  `Cache-Control: no-store`, body `{"ticket":"<compact JWT>"}`.
- The server picks the current active signing key's `kid`, computes `sub` with
  `deriveNullifier({ secret, audience, humanId })`, sets `iat = floor(now/1000)`,
  `exp = iat + 60`, generates a fresh 16-byte random `jti`, and signs the
  header and claims above.
- 401/403 if not signed in or not proven; never issue for probation or removed
  humans. Tickets are credentials for their 60 s lifetime: do not log them or
  put them in URLs other than the browser helper's URL fragment.

## 6. Public key file: `GET https://humanchat.fyi/.well-known/humanchat-keys.json`

Example:

```json
{
  "issuer": "https://humanchat.fyi",
  "keys": [
    {
      "kid": "hc-2026-12",
      "alg": "EdDSA",
      "kty": "OKP",
      "crv": "Ed25519",
      "x": "ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ",
      "use": "sig",
      "status": "active"
    }
  ],
  "cache_seconds": 30
}
```

Rules enforced by `humans-only`:

- Top level: object with `issuer === "https://humanchat.fyi"`; `keys` is an
  array of 1..32 entries; optional `cache_seconds` is a non-negative finite
  number.
- Each key: unique `kid` matching `^[A-Za-z0-9._-]{1,64}$`; `alg:"EdDSA"`,
  `kty:"OKP"`, `crv:"Ed25519"`; `x` is the raw 32-byte Ed25519 public key in
  canonical base64url (43 chars); optional `use` if present must be `"sig"`;
  optional `status` is `"active"`, `"retiring"` or `"revoked"`.
- Keys with `status:"revoked"` are never imported. `active` and `retiring` keys
  both verify. A duplicate `kid`, a malformed entry, an untrusted issuer or a
  set with no usable keys rejects the **entire** key set (`keys_unavailable`).
- `x` is imported as a WebCrypto Ed25519 verify key via the fixed SPKI prefix
  `302a300506032b6570032100`.

### Caching and rotation

- A verifier caches the imported key set. TTL (ms): `cacheTtlMs` option if set,
  else `cache_seconds * 1000`, else `Cache-Control: max-age`, else 30 000; all
  clamped to at most 60 000 ms. Cache hits do not touch the network.
- Unknown `kid` on a fresh cache forces a refresh, single-flighted and rate
  limited to one attempt per `minRefreshIntervalMs` (default 1000 ms) so
  attacker-chosen kids cannot hammer the origin. Within the interval the ticket
  fails closed with `unknown_key`.
- An expired cache is always refreshed. If refresh fails (network error,
  timeout, non-200, oversized/malformed body, bad key set), verification fails
  closed with `keys_unavailable` and never falls back to stale keys.
- Rotation procedure for humanchat:
  1. Generate a new Ed25519 key pair with a new `kid`.
  2. Publish it as `"active"` alongside the previous key marked
     `"retiring"`. Keep the retiring key for at least 60 s plus the longest
     verifier cache TTL (recommended: 5 minutes) so tickets issued with the old
     key remain verifiable until they expire.
  3. Publish the set without the old key (or with it marked `"revoked"`). A
     verifier drops it no later than its cache TTL (at most 60 s) after the
     change; tickets signed with it expire within 60 s anyway.
  4. The redeem endpoint must always verify with the same current key set.

## 7. Redeem endpoint: `POST https://humanchat.fyi/api/ticket/redeem`

Request (server-to-server; loopback HTTP is allowed only for tests):

```
POST /api/ticket/redeem
Content-Type: application/json

{"ticket":"<compact JWT>"}
```

Body limit 8192 bytes. The endpoint re-verifies the full ticket itself:
signature against the current key set, issuer, `aud` in the allowlist, exact
claims, 60 s lifetime, `iat` not in the future (server clock, zero skew) and
`nowMs < exp * 1000`. Only then does it burn the `jti`.

The burn must be atomic across concurrent callers, for example:

```sql
INSERT INTO redeemed_jti (jti, exp) VALUES (?, ?)
-- unique index on jti; newly inserted row -> burned, conflict -> already burned
```

Responses (all with `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff`):

| status | body | when |
| --- | --- | --- |
| 200 | `{"ok":true}` | `jti` burned by this request (exactly one concurrent caller wins). |
| 409 | `{"ok":false,"error":"ticket_replayed"}` | `jti` was already burned. |
| 401 | `{"ok":false,"error":"<failure_code>"}` | Ticket invalid/expired/wrong issuer/alg/etc. Nothing is burned. |
| 400 | `{"ok":false,"error":"bad_request"}` | Body is not JSON with a string `ticket`. |
| 405 | `{"ok":false,"error":"method_not_allowed"}` | Method is not POST; includes `Allow: POST`. |
| 413 | `{"ok":false,"error":"body_too_large"}` | Body exceeds 8192 bytes. |
| 503 | `{"ok":false,"error":"keys_unavailable"}` or `"redeem_unavailable"` | Key set or jti store unavailable. Fail closed. |

Calling redeem is unauthenticated by design: the ticket itself is the bearer
capability, valid for 60 s and single-use. Do not log request bodies.

Reference implementation: `createRedeemHandler()` and `MemoryRedeemStore` in
`humans-only/redeem-server` (Web `Request`/`Response`, usable in Cloudflare
Workers; a shared SQL store should implement `RedeemStore.burn` atomically).

## 8. Test vector (throwaway key, never trusted)

Generated from a public deterministic test seed (bytes `01 02 ... 20` as an
Ed25519 PKCS8 key), `secret = "unit-test-secret-not-for-production"`,
`humanId = "human-1"`, `audience = "zoo"`, `nowMs = 1800000000000`,
`jti = "AAECAwQFBgcICQoLDA0ODw"`. Not for production.

Test vector key set:

```json
{
  "issuer": "https://humanchat.fyi",
  "keys": [
    {
      "kid": "test-vector-1",
      "alg": "EdDSA",
      "kty": "OKP",
      "crv": "Ed25519",
      "x": "ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ",
      "use": "sig",
      "status": "active"
    }
  ],
  "cache_seconds": 30
}
```

Decoded claims:

```json
{
  "iss": "https://humanchat.fyi",
  "aud": "zoo",
  "sub": "7MjPuut_w7yJtj5B2hN5-BZOXj5DIrbM-d6k94OtC6A",
  "jti": "AAECAwQFBgcICQoLDA0ODw",
  "iat": 1800000000,
  "exp": 1800000060
}
```

Test vector token (single line):

```text
eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCIsImtpZCI6InRlc3QtdmVjdG9yLTEifQ.eyJpc3MiOiJodHRwczovL2h1bWFuY2hhdC5meWkiLCJhdWQiOiJ6b28iLCJzdWIiOiI3TWpQdXV0X3c3eUp0ajVCMmhONS1CWk9YajVESXJiTS1kNms5NE90QzZBIiwianRpIjoiQUFFQ0F3UUZCZ2NJQ1FvTERBME9EdyIsImlhdCI6MTgwMDAwMDAwMCwiZXhwIjoxODAwMDAwMDYwfQ.edCRwFyikyVFCJJX06BcE-dirKtVY8tTows6_IihgZE81RKlBdTOTbLshOFFC9mfjm7TX2PDmSf4CDifFEAJAQ
```

Valid at `1800000000000 <= nowMs < 1800000060000` (and verifies against the
key set above for audience `zoo`).
