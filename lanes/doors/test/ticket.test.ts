import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { base64urlDecodeStrict, base64urlEncode, randomBase64url, toBufferSource, utf8Encode } from "../src/base64url.ts";
import {
  ALLOWED_AUDIENCES,
  HUMANCHAT_ISSUER,
  createHumanDoor,
  type Audience,
} from "../src/index.ts";
import { buildKeySet, deriveNullifier, issueTicket } from "../src/issuer.ts";
import { issueWith, makeKey, signArbitrary, startHumanChatServer, TEST_HUMAN, TEST_NOW, TEST_SECRET } from "./helpers.ts";

test("accepts a valid 60 s ticket once and binds sub to the per-audience nullifier", async (t) => {
  const key = await makeKey("hc-2026-a");
  let now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([key.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());
  const door = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });

  const issued = await issueWith(key, { nowMs: TEST_NOW });
  const expectedSub = createHash("sha256")
    .update("humanchat-nullifier\0" + TEST_SECRET + "\0zoo\0" + TEST_HUMAN)
    .digest("base64url");
  assert.equal(issued.claims.sub, expectedSub);
  assert.equal(issued.claims.iat, TEST_NOW / 1000);
  assert.equal(issued.claims.exp, TEST_NOW / 1000 + 60);
  assert.equal(issued.claims.iss, HUMANCHAT_ISSUER);
  assert.equal(issued.claims.aud, "zoo");

  const parts = issued.ticket.split(".");
  assert.equal(parts.length, 3);
  assert.deepEqual(JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")), {
    alg: "EdDSA",
    typ: "JWT",
    kid: key.kid,
  });
  const rawPayload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
  assert.deepEqual(rawPayload, issued.claims);
  assert.deepEqual(Object.keys(rawPayload), ["iss", "aud", "sub", "jti", "iat", "exp"]);
  assert.equal(base64urlDecodeStrict(parts[2]!)?.length, 64);

  const res = await door.verify(issued.ticket);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.iss, HUMANCHAT_ISSUER);
  assert.equal(res.aud, "zoo");
  assert.equal(res.sub, expectedSub);
  assert.equal(res.jti, issued.claims.jti);
  assert.equal(res.kid, key.kid);
  assert.equal(res.iat, issued.claims.iat);
  assert.equal(res.exp, issued.claims.exp);
  assert.equal(res.exp - res.iat, 60);

  const replay = await door.verify(issued.ticket);
  assert.equal(replay.ok, false);
  if (!replay.ok) assert.equal(replay.code, "ticket_replayed");

  const viaHeaders = await door.verifyHeaders({ "X-Human-Ticket": (await issueWith(key)).ticket });
  assert.equal(viaHeaders.ok, true);

  const fresh = await issueWith(key);
  const viaRequest = await door.verifyRequest(
    new Request("https://zoo.example/play", { headers: { "X-Human-Ticket": fresh.ticket } }),
  );
  assert.equal(viaRequest.ok, true);

  const missing = await door.verifyHeaders({});
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "missing_ticket");
  const missingRequest = await door.verifyRequest(new Request("https://zoo.example/play"));
  assert.equal(missingRequest.ok, false);
  if (!missingRequest.ok) assert.equal(missingRequest.code, "missing_ticket");

  const subs: string[] = [];
  for (const audience of ALLOWED_AUDIENCES) {
    subs.push(await deriveNullifier({ secret: TEST_SECRET, audience, humanId: TEST_HUMAN }));
  }
  assert.equal(new Set(subs).size, ALLOWED_AUDIENCES.length);
  assert.equal(subs[0], expectedSub);
  assert.throws(() => createHumanDoor({ audience: "evil" as Audience }));
});

test("enforces the 60 s expiry window to the millisecond and checks iat", async (t) => {
  const key = await makeKey("hc-2026-a");
  let now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([key.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());
  const door = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });

  const issued = await issueWith(key);
  const iat = issued.claims.iat;
  const exp = issued.claims.exp;

  now = exp * 1000 - 1;
  const justInTime = await door.verify(issued.ticket);
  assert.equal(justInTime.ok, true);
  assert.equal(server.store.size, 1);

  now = exp * 1000;
  const atExpiry = await door.verify((await issueWith(key)).ticket);
  assert.equal(atExpiry.ok, false);
  if (!atExpiry.ok) assert.equal(atExpiry.code, "expired");

  now = exp * 1000 + 1;
  const afterExpiry = await door.verify((await issueWith(key)).ticket);
  assert.equal(afterExpiry.ok, false);
  if (!afterExpiry.ok) assert.equal(afterExpiry.code, "expired");

  now = iat * 1000 - 1;
  const beforeIat = await door.verify((await issueWith(key)).ticket);
  assert.equal(beforeIat.ok, false);
  if (!beforeIat.ok) assert.equal(beforeIat.code, "not_yet_valid");

  // Expired/rejected tickets never reach the redeem store.
  assert.equal(server.store.size, 1);
  assert.equal(server.state.redeemHits, 1);

  // Small configured skew allows iat slightly in the future, never expiry.
  // The humanchat server clock is back at the real issue time so redeem agrees.
  now = TEST_NOW;
  const skewNow = iat * 1000 - 1500;
  const strictDoor = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => skewNow,
  });
  const strictResult = await strictDoor.verify((await issueWith(key)).ticket);
  assert.equal(strictResult.ok, false);
  if (!strictResult.ok) assert.equal(strictResult.code, "not_yet_valid");
  const skewDoor = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => skewNow,
    clockSkewSec: 2,
  });
  const skewed = await skewDoor.verify((await issueWith(key)).ticket);
  assert.equal(skewed.ok, true);
});

test("signed tickets with wrong claims, issuer, lifetime or extra fields are rejected", async (t) => {
  const key = await makeKey("hc-2026-a");
  const now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([key.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());
  const door = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });

  const issued = await issueWith(key);
  const base = { ...issued.claims };
  const header = { ...issued.header };

  async function expectCode(payload: object, code: string, headerOverride: Record<string, unknown> = {}): Promise<void> {
    const token = await signArbitrary(key, { ...header, ...headerOverride }, payload);
    const result = await door.verify(token);
    assert.equal(result.ok, false, "expected rejection");
    if (!result.ok) assert.equal(result.code, code);
  }

  const fresh = () => ({ jti: randomBase64url(16) });
  await expectCode({ ...base, ...fresh(), exp: base.iat + 61 }, "invalid_lifetime");
  await expectCode({ ...base, ...fresh(), exp: base.iat + 59 }, "invalid_lifetime");
  await expectCode({ ...base, ...fresh(), iat: base.iat + 0.5, exp: base.iat + 60 }, "invalid_claims");
  await expectCode({ ...base, ...fresh(), iat: String(base.iat) }, "invalid_claims");
  await expectCode({ ...base, ...fresh(), admin: true }, "invalid_claims");
  await expectCode({ ...base, ...fresh(), iss: "https://evil.example" }, "wrong_issuer");
  await expectCode({ ...base, ...fresh(), aud: "lping" }, "wrong_audience");
  await expectCode({ ...base, ...fresh(), aud: "evil" }, "wrong_audience");
  await expectCode({ ...base, ...fresh(), sub: "short" }, "invalid_claims");
  await expectCode({ ...base, ...fresh(), jti: "short" }, "invalid_claims");
  await expectCode({ ...base, ...fresh(), jti: [randomBase64url(16)] }, "invalid_claims");

  const { exp: _omitted, ...missingExp } = base;
  await expectCode({ ...missingExp, ...fresh() }, "invalid_claims");

  assert.equal(server.store.size, 0);
  assert.equal(server.state.redeemHits, 0);
});

test("wrong audience is rejected before redemption, and a valid audience still works", async (t) => {
  const key = await makeKey("hc-2026-a");
  let now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([key.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());
  const lpingDoor = createHumanDoor({
    audience: "lping",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });
  const zooDoor = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });

  const zooTicket = await issueWith(key, { audience: "zoo" });
  const wrong = await lpingDoor.verify(zooTicket.ticket);
  assert.equal(wrong.ok, false);
  if (!wrong.ok) assert.equal(wrong.code, "wrong_audience");
  assert.equal(server.store.size, 0);
  assert.equal(server.state.redeemHits, 0);

  const lpingTicket = await issueWith(key, { audience: "lping" });
  const wrong2 = await zooDoor.verify(lpingTicket.ticket);
  assert.equal(wrong2.ok, false);
  if (!wrong2.ok) assert.equal(wrong2.code, "wrong_audience");
  assert.equal(server.store.size, 0);

  // The zoo ticket was not burned by the wrong-audience attempt.
  now = TEST_NOW + 1_000;
  const ok = await zooDoor.verify(zooTicket.ticket);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.aud, "zoo");
  assert.equal(server.store.size, 1);
});

test("rejects tickets signed by the wrong key and any tampering", async (t) => {
  const keyA = await makeKey("hc-key-a");
  const keyB = await makeKey("hc-key-b");
  const now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([keyA.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());
  const door = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
    minRefreshIntervalMs: 0,
  });

  const unknown = await door.verify((await issueWith(keyB)).ticket);
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.code, "unknown_key");

  // Same trusted kid, signature made by a different key.
  const forgedHeader = await issueTicket({
    audience: "zoo",
    humanId: TEST_HUMAN,
    secret: TEST_SECRET,
    privateKey: keyB.privateKey,
    kid: keyA.kid,
    nowMs: TEST_NOW,
  });
  const forged = await door.verify(forgedHeader.ticket);
  assert.equal(forged.ok, false);
  if (!forged.ok) assert.equal(forged.code, "invalid_signature");

  // Valid signature, then payload changed.
  const valid = await issueWith(keyA);
  const [h, p, s] = valid.ticket.split(".");
  const payload = JSON.parse(Buffer.from(p!, "base64url").toString("utf8"));
  payload.aud = "lping";
  const tamperedPayload = base64urlEncode(utf8Encode(JSON.stringify(payload)));
  const tampered = await door.verify(h + "." + tamperedPayload + "." + s);
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.equal(tampered.code, "invalid_signature");

  // Valid payload, signature byte flipped.
  const sig = base64urlDecodeStrict(s!)!;
  sig[0] = sig[0]! ^ 0xff;
  const badSig = await door.verify(h + "." + p + "." + base64urlEncode(sig));
  assert.equal(badSig.ok, false);
  if (!badSig.ok) assert.equal(badSig.code, "invalid_signature");

  // Signature with wrong length.
  const shortSig = await door.verify(h + "." + p + "." + base64urlEncode(sig.slice(1)));
  assert.equal(shortSig.ok, false);
  if (!shortSig.ok) assert.equal(shortSig.code, "malformed");

  assert.equal(server.store.size, 0);
  assert.equal(server.state.redeemHits, 0);
});

test("resists alg confusion and unsigned or header-injected tokens", async (t) => {
  const key = await makeKey("hc-2026-a");
  const other = await makeKey("hc-attacker");
  const now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([key.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());
  const door = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });

  const issued = await issueWith(key);
  const claims = issued.claims;
  const payloadPart = base64urlEncode(utf8Encode(JSON.stringify(claims)));
  const zeros = base64urlEncode(new Uint8Array(64));

  async function expectCode(token: string, code: string): Promise<void> {
    const result = await door.verify(token);
    assert.equal(result.ok, false, "expected rejection");
    if (!result.ok) assert.equal(result.code, code, "wrong failure code for " + code);
  }

  // alg:none, with and without a signature placeholder.
  const noneHeader = base64urlEncode(utf8Encode(JSON.stringify({ alg: "none", typ: "JWT", kid: key.kid })));
  await expectCode(noneHeader + "." + payloadPart + ".", "unsupported_alg");
  await expectCode(noneHeader + "." + payloadPart + "." + zeros, "unsupported_alg");
  await expectCode(noneHeader + "." + payloadPart + "." + "x", "unsupported_alg");

  // HS256 signed with the raw Ed25519 public key bytes as the HMAC secret.
  const hsHeader = base64urlEncode(utf8Encode(JSON.stringify({ alg: "HS256", typ: "JWT", kid: key.kid })));
  const rawPublic = base64urlDecodeStrict(key.publicKeyEntry.x)!;
  const hmacKey = await crypto.subtle.importKey("raw", toBufferSource(rawPublic), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", hmacKey, toBufferSource(utf8Encode(hsHeader + "." + payloadPart))),
  );
  await expectCode(hsHeader + "." + payloadPart + "." + base64urlEncode(mac), "unsupported_alg");

  for (const alg of ["RS256", "ES256", "Ed25519", "eddsa", "EDDSA", "", 123, null]) {
    const header = base64urlEncode(utf8Encode(JSON.stringify({ alg, typ: "JWT", kid: key.kid })));
    await expectCode(header + "." + payloadPart + "." + zeros, "unsupported_alg");
  }
  const missingAlg = base64urlEncode(utf8Encode(JSON.stringify({ typ: "JWT", kid: key.kid })));
  await expectCode(missingAlg + "." + payloadPart + "." + zeros, "unsupported_alg");

  // EdDSA header carrying attacker-controlled key material or forbidden params.
  for (const extra of [
    { jwk: { kty: "OKP", crv: "Ed25519", x: other.publicKeyEntry.x } },
    { jku: "https://evil.example/keys.json" },
    { x5c: ["AAAA"] },
    { crit: ["exp"] },
    { kid2: "x" },
  ]) {
    const token = await signArbitrary(key, { alg: "EdDSA", typ: "JWT", kid: key.kid, ...extra }, claims);
    await expectCode(token, "invalid_header");
  }
  await expectCode(await signArbitrary(key, { alg: "EdDSA", typ: "at+jwt", kid: key.kid }, claims), "invalid_header");
  await expectCode(await signArbitrary(key, { alg: "EdDSA", kid: key.kid }, claims), "invalid_header");
  await expectCode(await signArbitrary(key, { alg: "EdDSA", typ: "JWT" }, claims), "invalid_header");
  await expectCode(await signArbitrary(key, { alg: "EdDSA", typ: "JWT", kid: "../key" }, claims), "invalid_header");
  // Signed by attacker with embedded jwk: still refused at the header.
  await expectCode(
    await signArbitrary(other, { alg: "EdDSA", typ: "JWT", kid: "attacker", jwk: { x: other.publicKeyEntry.x } }, claims),
    "invalid_header",
  );

  // None of those requests even fetched the key set or touched redeem.
  assert.equal(server.state.keysHits, 0);
  assert.equal(server.state.redeemHits, 0);
  assert.equal(server.store.size, 0);

  // Structural garbage.
  for (const garbage of ["", "abc", "a.b", "a.b.c.d", "!!!.e30.AAAA", "e30.!!!.AAAA", "bnVsbA.bnVsbA.AAAA"]) {
    const result = await door.verify(garbage);
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(["malformed", "invalid_header", "unsupported_alg"].includes(result.code));
  }
  assert.equal(server.state.redeemHits, 0);
});
