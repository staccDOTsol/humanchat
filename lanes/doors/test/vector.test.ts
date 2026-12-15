import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHumanDoor, verifyLocalTicket } from "../src/index.ts";
import { deriveNullifier, importKeySet, importPrivateKeyBase64, issueTicket } from "../src/issuer.ts";
import { jsonResponse } from "./helpers.ts";

const doc = readFileSync(new URL("../TICKET.md", import.meta.url), "utf8");

function extractBlock(pattern: RegExp): string {
  const match = pattern.exec(doc);
  assert.ok(match, "missing block in TICKET.md: " + pattern);
  return match[1]!.trim();
}

test("the TICKET.md test vector verifies and is reproducible from the documented inputs", async () => {
  const keysetText = extractBlock(/Test vector key set:\s*```json\n([\s\S]*?)\n```/);
  const token = extractBlock(/Test vector token \(single line\):\s*```text\n([^\n]+)\n```/);
  const keyset = JSON.parse(keysetText) as { issuer: string; keys: unknown[]; cache_seconds: number };
  assert.equal(keyset.issuer, "https://humanchat.fyi");
  assert.equal(keyset.keys.length, 1);

  const imported = await importKeySet(keyset);
  const resolve = async (kid: string) => imported.keys.get(kid) ?? null;

  const atStart = await verifyLocalTicket(token, resolve, { expectedAudience: "zoo", nowMs: 1_800_000_000_000 });
  assert.equal(atStart.ok, true);
  if (atStart.ok) {
    assert.equal(atStart.iat, 1_800_000_000);
    assert.equal(atStart.exp, 1_800_000_060);
    assert.equal(atStart.kid, "test-vector-1");
    assert.equal(atStart.sub, "7MjPuut_w7yJtj5B2hN5-BZOXj5DIrbM-d6k94OtC6A");
    assert.equal(atStart.jti, "AAECAwQFBgcICQoLDA0ODw");
  }

  const lastMs = await verifyLocalTicket(token, resolve, { expectedAudience: "zoo", nowMs: 1_800_000_060_000 - 1 });
  assert.equal(lastMs.ok, true);
  const expired = await verifyLocalTicket(token, resolve, { expectedAudience: "zoo", nowMs: 1_800_000_060_000 });
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.code, "expired");
  const wrongAudience = await verifyLocalTicket(token, resolve, { expectedAudience: "lping", nowMs: 1_800_000_000_000 });
  assert.equal(wrongAudience.ok, false);
  if (!wrongAudience.ok) assert.equal(wrongAudience.code, "wrong_audience");

  // Reproduce the exact token from the documented deterministic seed.
  const seed = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]).toString("base64");
  const privateKey = await importPrivateKeyBase64(pkcs8);
  const issued = await issueTicket({
    audience: "zoo",
    humanId: "human-1",
    secret: "unit-test-secret-not-for-production",
    privateKey,
    kid: "test-vector-1",
    nowMs: 1_800_000_000_000,
    jti: "AAECAwQFBgcICQoLDA0ODw",
  });
  assert.equal(issued.ticket, token);
  assert.equal(issued.claims.sub, await deriveNullifier({ secret: "unit-test-secret-not-for-production", audience: "zoo", humanId: "human-1" }));
  assert.ok(doc.includes(issued.claims.sub));

  // Full door verification of the documented token against the documented key set.
  const fetchFn = async (url: string): Promise<Response> => {
    if (url.includes("well-known")) return jsonResponse(keyset);
    return jsonResponse({ ok: true });
  };
  const door = createHumanDoor({
    audience: "zoo",
    keysUrl: "http://127.0.0.1:1/.well-known/humanchat-keys.json",
    redeemUrl: "http://127.0.0.1:1/api/ticket/redeem",
    fetch: fetchFn,
    now: () => 1_800_000_000_000,
  });
  const result = await door.verify(token);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.sub, issued.claims.sub);
});
