import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import {
  HUMANCHAT_ISSUER,
  verifyLocalTicket,
  type Audience,
} from "../src/index.ts";
import {
  buildKeySet,
  deriveNullifier,
  exportPrivateKeyBase64,
  generateEd25519KeyPair,
  generateSigningKey,
  importKeySet,
  importPrivateKeyBase64,
  issueTicket,
  publicKeyEntry,
} from "../src/issuer.ts";
import { base64urlDecodeStrict, base64urlEncode, utf8Encode } from "../src/base64url.ts";
import { TEST_HUMAN, TEST_NOW, TEST_SECRET } from "./helpers.ts";

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

test("deriveNullifier matches the exact documented sha256 preimage and separates audiences", async () => {
  const secret = "s3cret-value";
  const humanId = "human-42";
  for (const audience of ["zoo", "lping", "surebets", "hashfun-presale"] as const) {
    const expected = createHash("sha256")
      .update(Buffer.from("humanchat-nullifier\0" + secret + "\0" + audience + "\0" + humanId, "utf8"))
      .digest("base64url");
    const actual = await deriveNullifier({ secret, audience, humanId });
    assert.equal(actual, expected);
    assert.equal(actual.length, 43);
    assert.match(actual, /^[A-Za-z0-9_-]{43}$/);
  }
  const a = await deriveNullifier({ secret, audience: "zoo", humanId });
  const b = await deriveNullifier({ secret, audience: "lping", humanId });
  const c = await deriveNullifier({ secret: "other", audience: "zoo", humanId });
  const d = await deriveNullifier({ secret, audience: "zoo", humanId: "human-43" });
  assert.equal(new Set([a, b, c, d]).size, 4);

  await assert.rejects(() => deriveNullifier({ secret: "", audience: "zoo", humanId }), TypeError);
  await assert.rejects(() => deriveNullifier({ secret, audience: "zoo", humanId: "" }), TypeError);
  await assert.rejects(() => deriveNullifier({ secret, audience: "evil" as Audience, humanId }), TypeError);
  await assert.rejects(() => deriveNullifier(undefined as never), TypeError);
});

test("issueTicket produces the exact header, six claims and a real Ed25519 signature", async () => {
  const key = await generateSigningKey("hc-issue-a");
  const issued = await issueTicket({
    audience: "hashfun-presale",
    humanId: TEST_HUMAN,
    secret: TEST_SECRET,
    privateKey: key.privateKey,
    kid: key.kid,
    nowMs: TEST_NOW,
  });
  const parts = issued.ticket.split(".");
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
  assert.deepEqual(header, { alg: "EdDSA", typ: "JWT", kid: key.kid });
  assert.deepEqual(Object.keys(header), ["alg", "typ", "kid"]);

  const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
  assert.deepEqual(payload, {
    iss: HUMANCHAT_ISSUER,
    aud: "hashfun-presale",
    sub: createHash("sha256")
      .update(Buffer.from("humanchat-nullifier\0" + TEST_SECRET + "\0hashfun-presale\0" + TEST_HUMAN, "utf8"))
      .digest("base64url"),
    jti: payload.jti,
    iat: TEST_NOW / 1000,
    exp: TEST_NOW / 1000 + 60,
  });
  assert.deepEqual(Object.keys(payload), ["iss", "aud", "sub", "jti", "iat", "exp"]);
  assert.match(payload.jti, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(payload.exp - payload.iat, 60);
  assert.deepEqual(issued.claims, payload);
  assert.deepEqual(issued.header, header);

  // Independent verification with Node's crypto using the published SPKI.
  const rawPublic = base64urlDecodeStrict(key.publicKeyEntry.x)!;
  assert.equal(rawPublic.length, 32);
  const spki = Buffer.concat([SPKI_PREFIX, Buffer.from(rawPublic)]);
  const publicKey = createPublicKey({ key: spki, format: "der", type: "spki" });
  const valid = cryptoVerify(
    null,
    Buffer.from(parts[0]! + "." + parts[1]!, "utf8"),
    publicKey,
    Buffer.from(base64urlDecodeStrict(parts[2]!)!),
  );
  assert.equal(valid, true);
  assert.equal(base64urlDecodeStrict(parts[2]!)!.length, 64);

  // Deterministic for fixed inputs; fresh random jti otherwise.
  const same = await issueTicket({
    audience: "hashfun-presale",
    humanId: TEST_HUMAN,
    secret: TEST_SECRET,
    privateKey: key.privateKey,
    kid: key.kid,
    nowMs: TEST_NOW,
    jti: payload.jti,
  });
  assert.equal(same.ticket, issued.ticket);
  const otherJti = await issueTicket({
    audience: "hashfun-presale",
    humanId: TEST_HUMAN,
    secret: TEST_SECRET,
    privateKey: key.privateKey,
    kid: key.kid,
    nowMs: TEST_NOW,
  });
  assert.notEqual(otherJti.claims.jti, payload.jti);

  // The ticket passes local verification against the generated key set.
  const imported = await importKeySet(buildKeySet([key.publicKeyEntry]));
  const local = await verifyLocalTicket(issued.ticket, async (kid) => imported.keys.get(kid) ?? null, {
    expectedAudience: "hashfun-presale",
    nowMs: TEST_NOW,
  });
  assert.equal(local.ok, true);
  if (local.ok) assert.equal(local.sub, payload.sub);

  // Tampering with the payload breaks the signature.
  const tamperedPayload = base64urlEncode(
    utf8Encode(JSON.stringify({ ...payload, sub: payload.sub.slice(0, -1) + (payload.sub.endsWith("A") ? "B" : "A") })),
  );
  const tampered = await verifyLocalTicket(issued.ticket.replace(parts[1]!, tamperedPayload), async (kid) => imported.keys.get(kid) ?? null, {
    expectedAudience: "hashfun-presale",
    nowMs: TEST_NOW,
  });
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.equal(tampered.code, "invalid_signature");
});

test("PKCS8 base64 round-trips and generated key material is published correctly", async () => {
  const generated = await generateSigningKey("hc-pkcs8-a");
  assert.match(generated.privateKeyPkcs8Base64, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(Buffer.from(generated.privateKeyPkcs8Base64, "base64").length > 0, true);
  assert.deepEqual(generated.publicKeyEntry, {
    kid: "hc-pkcs8-a",
    alg: "EdDSA",
    kty: "OKP",
    crv: "Ed25519",
    x: generated.publicKeyEntry.x,
    use: "sig",
    status: "active",
  });
  assert.equal(base64urlDecodeStrict(generated.publicKeyEntry.x)?.length, 32);

  const imported = await importPrivateKeyBase64(generated.privateKeyPkcs8Base64, true);
  const nonExtractable = await importPrivateKeyBase64(generated.privateKeyPkcs8Base64);
  assert.equal(nonExtractable.extractable, false);
  assert.equal(imported.extractable, true);
  const derivedEntry = await publicKeyEntry("hc-pkcs8-a", (await generateEd25519KeyPair()).publicKey);
  assert.equal(base64urlDecodeStrict(derivedEntry.x)?.length, 32);
  const exportedAgain = await exportPrivateKeyBase64(imported);
  assert.equal(exportedAgain, generated.privateKeyPkcs8Base64);

  const issued = await issueTicket({
    audience: "zoo",
    humanId: TEST_HUMAN,
    secret: TEST_SECRET,
    privateKey: imported,
    kid: generated.kid,
    nowMs: TEST_NOW,
  });
  const importedSet = await importKeySet(buildKeySet([generated.publicKeyEntry]));
  const local = await verifyLocalTicket(issued.ticket, async (kid) => importedSet.keys.get(kid) ?? null, {
    expectedAudience: "zoo",
    nowMs: TEST_NOW,
  });
  assert.equal(local.ok, true);

  await assert.rejects(() => importPrivateKeyBase64("not base64!"));
  await assert.rejects(() => importPrivateKeyBase64(""));
  await assert.rejects(() => generateSigningKey("bad kid"));
  await assert.rejects(() => generateSigningKey("ok-kid", "paused" as never));
  await assert.rejects(() => publicKeyEntry("bad kid", ({} as CryptoKey)));
});

test("issuer validation rejects bad inputs and key sets", async () => {
  const key = await generateSigningKey("hc-valid-kid");
  const base = {
    audience: "zoo" as Audience,
    humanId: TEST_HUMAN,
    secret: TEST_SECRET,
    privateKey: key.privateKey,
    kid: key.kid,
    nowMs: TEST_NOW,
  };
  await assert.rejects(() => issueTicket({ ...base, audience: "evil" as Audience }), TypeError);
  await assert.rejects(() => issueTicket({ ...base, kid: "bad kid" }), TypeError);
  await assert.rejects(() => issueTicket({ ...base, jti: "short" }), TypeError);
  await assert.rejects(() => issueTicket({ ...base, secret: "" }), TypeError);
  await assert.rejects(() => issueTicket({ ...base, humanId: "" }), TypeError);
  await assert.rejects(() => issueTicket({ ...base, nowMs: -1 }), RangeError);
  await assert.rejects(() => issueTicket({ ...base, nowMs: Number.NaN }), RangeError);
  await assert.rejects(() => issueTicket(undefined as never), TypeError);

  const entry = key.publicKeyEntry;
  assert.throws(() => buildKeySet([]), TypeError);
  assert.throws(() => buildKeySet([entry, entry]), TypeError);
  assert.throws(() => buildKeySet([{ ...entry, status: "paused" as never }]), TypeError);
  assert.throws(() => buildKeySet([{ ...entry, x: "AAAA" }]), TypeError);
  assert.throws(() => buildKeySet([{ ...entry, alg: "ES256" as never }]), TypeError);
  assert.throws(() => buildKeySet([entry], -1), RangeError);
  assert.throws(() => buildKeySet([entry], Number.NaN), RangeError);
  const built = buildKeySet([entry], 30);
  assert.equal(built.issuer, HUMANCHAT_ISSUER);
  assert.equal(built.cache_seconds, 30);
  assert.equal(built.keys.length, 1);
});
