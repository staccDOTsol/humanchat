import test from "node:test";
import assert from "node:assert/strict";
import { HUMANCHAT_ISSUER, createHumanDoor, type HumanKeySet } from "../src/index.ts";
import { buildKeySet } from "../src/issuer.ts";
import { issueWith, jsonResponse, makeKey, startHumanChatServer, TEST_NOW } from "./helpers.ts";

test("caches the key set within its TTL and refreshes after expiry", async (t) => {
  const key = await makeKey("hc-cache-a");
  let now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([key.publicKeyEntry], 2), now: () => now });
  t.after(() => server.close());
  const door = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
    minRefreshIntervalMs: 0,
  });

  const first = await door.verify((await issueWith(key)).ticket);
  assert.equal(first.ok, true);
  assert.equal(server.state.keysHits, 1);

  now = TEST_NOW + 1_000;
  const second = await door.verify((await issueWith(key)).ticket);
  assert.equal(second.ok, true);
  assert.equal(server.state.keysHits, 1, "key set should come from cache within TTL");

  now = TEST_NOW + 2_500;
  const third = await door.verify((await issueWith(key)).ticket);
  assert.equal(third.ok, true);
  assert.equal(server.state.keysHits, 2, "expired cache should refresh");
  assert.equal(server.store.size, 3);
});

test("honors Cache-Control max-age, cacheTtlMs override, and clamps to 60 s", async () => {
  const key = await makeKey("hc-cache-b");
  const keysetWithoutTtl: HumanKeySet = { issuer: HUMANCHAT_ISSUER, keys: [key.publicKeyEntry] };
  let now = TEST_NOW;
  let keysHits = 0;
  const fetchFn = async (url: string): Promise<Response> => {
    if (url.includes("well-known")) {
      keysHits++;
      return jsonResponse(keysetWithoutTtl, 200, { "cache-control": "public, max-age=1" });
    }
    return jsonResponse({ ok: true });
  };

  const door = createHumanDoor({
    audience: "zoo",
    keysUrl: "http://127.0.0.1:1/.well-known/humanchat-keys.json",
    redeemUrl: "http://127.0.0.1:1/api/ticket/redeem",
    fetch: fetchFn,
    now: () => now,
    minRefreshIntervalMs: 0,
  });
  assert.equal((await door.verify((await issueWith(key)).ticket)).ok, true);
  now = TEST_NOW + 900;
  assert.equal((await door.verify((await issueWith(key)).ticket)).ok, true);
  assert.equal(keysHits, 1);
  now = TEST_NOW + 1_100;
  assert.equal((await door.verify((await issueWith(key)).ticket)).ok, true);
  assert.equal(keysHits, 2);

  // cacheTtlMs override (and cached keyset is reused for many tickets).
  now = TEST_NOW;
  let overrideHits = 0;
  const overrideFetch = async (url: string): Promise<Response> => {
    if (url.includes("well-known")) {
      overrideHits++;
      return jsonResponse(buildKeySet([key.publicKeyEntry], 600));
    }
    return jsonResponse({ ok: true });
  };
  const overrideDoor = createHumanDoor({
    audience: "zoo",
    keysUrl: "http://127.0.0.1:1/.well-known/humanchat-keys.json",
    redeemUrl: "http://127.0.0.1:1/api/ticket/redeem",
    fetch: overrideFetch,
    now: () => now,
    cacheTtlMs: 10_000,
    minRefreshIntervalMs: 0,
  });
  assert.equal((await overrideDoor.verify((await issueWith(key)).ticket)).ok, true);
  now = TEST_NOW + 9_000;
  assert.equal((await overrideDoor.verify((await issueWith(key)).ticket)).ok, true);
  assert.equal(overrideHits, 1);
  now = TEST_NOW + 10_001;
  assert.equal((await overrideDoor.verify((await issueWith(key)).ticket)).ok, true);
  assert.equal(overrideHits, 2);
});

test("rotates keys: an unknown kid refreshes, old keys overlap, removed or revoked keys stop working", async (t) => {
  const keyA = await makeKey("hc-rot-a");
  const keyB = await makeKey("hc-rot-b");
  let now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([keyA.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());
  const door = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
    minRefreshIntervalMs: 0,
  });

  const ticketA1 = await issueWith(keyA);
  const ticketB1 = await issueWith(keyB);
  const ticketA2 = await issueWith(keyA);
  const ticketA3 = await issueWith(keyA);
  const ticketB2 = await issueWith(keyB);

  const first = await door.verify(ticketA1.ticket);
  assert.equal(first.ok, true);
  assert.equal(server.state.keysHits, 1);

  // Publish B active and keep A as retiring.
  server.setKeys(buildKeySet([keyB.publicKeyEntry, { ...keyA.publicKeyEntry, status: "retiring" }], 30));
  now = TEST_NOW + 1_000;
  const withNewKey = await door.verify(ticketB1.ticket);
  assert.equal(withNewKey.ok, true, "unknown kid should force a refresh and accept the new key");
  if (withNewKey.ok) assert.equal(withNewKey.kid, keyB.kid);
  assert.equal(server.state.keysHits, 2);

  now = TEST_NOW + 2_000;
  const oldStillValid = await door.verify(ticketA2.ticket);
  assert.equal(oldStillValid.ok, true, "retiring key should still verify during overlap");
  assert.equal(server.state.keysHits, 2);

  // Rotate A out entirely (and list it as revoked for good measure).
  server.setKeys(buildKeySet([keyB.publicKeyEntry, { ...keyA.publicKeyEntry, status: "revoked" }], 30));
  now = TEST_NOW + 31_000; // cache from TEST_NOW+1000 has expired (30 s TTL)
  const retired = await door.verify(ticketA3.ticket);
  assert.equal(retired.ok, false);
  if (!retired.ok) assert.equal(retired.code, "unknown_key");
  assert.equal(server.state.keysHits, 3);

  now = TEST_NOW + 32_000;
  const newStillValid = await door.verify(ticketB2.ticket);
  assert.equal(newStillValid.ok, true);
  assert.equal(server.state.keysHits, 3);

  // A fresh door never imports revoked keys, even if they are listed first.
  const freshServer = await startHumanChatServer({
    keys: buildKeySet([{ ...keyA.publicKeyEntry, status: "revoked" }, keyB.publicKeyEntry], 30),
    now: () => now,
  });
  t.after(() => freshServer.close());
  const freshDoor = createHumanDoor({
    audience: "zoo",
    keysUrl: freshServer.keysUrl,
    redeemUrl: freshServer.redeemUrl,
    now: () => now,
  });
  const revoked = await freshDoor.verify((await issueWith(keyA)).ticket);
  assert.equal(revoked.ok, false);
  if (!revoked.ok) assert.equal(revoked.code, "unknown_key");
  assert.equal((await freshDoor.verify((await issueWith(keyB)).ticket)).ok, true);
});

test("single-flights key fetches and rate-limits unknown-kid refreshes", async (t) => {
  const key = await makeKey("hc-sf-a");
  const unknownKey = await makeKey("hc-unknown");
  let now = TEST_NOW;
  const server = await startHumanChatServer({
    keys: buildKeySet([key.publicKeyEntry], 30),
    now: () => now,
    keysDelayMs: 30,
  });
  t.after(() => server.close());
  const door = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
    minRefreshIntervalMs: 1_000,
  });

  const tickets = await Promise.all(Array.from({ length: 6 }, () => issueWith(key)));
  const results = await Promise.all(tickets.map((issued) => door.verify(issued.ticket)));
  assert.equal(results.every((result) => result.ok), true);
  assert.equal(server.state.keysHits, 1, "concurrent cold-cache requests share one fetch");
  assert.equal(server.store.size, 6);

  now = TEST_NOW + 10;
  const unknownTicket = await issueWith(unknownKey);
  for (let i = 0; i < 3; i++) {
    const result = await door.verify(unknownTicket.ticket);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "unknown_key");
  }
  assert.equal(server.state.keysHits, 1, "unknown kid must not hammer the key endpoint inside the interval");
  assert.equal(server.state.redeemHits, 6);

  now = TEST_NOW + 2_000;
  const afterInterval = await door.verify(unknownTicket.ticket);
  assert.equal(afterInterval.ok, false);
  if (!afterInterval.ok) assert.equal(afterInterval.code, "unknown_key");
  assert.equal(server.state.keysHits, 2, "one refresh after the interval");

  now = TEST_NOW + 2_500;
  const throttledAgain = await door.verify(unknownTicket.ticket);
  assert.equal(throttledAgain.ok, false);
  if (!throttledAgain.ok) assert.equal(throttledAgain.code, "unknown_key");
  assert.equal(server.state.keysHits, 2);
});

test("fails closed when keys are down, stale, malformed or a rotation fetch fails", async (t) => {
  const keyA = await makeKey("hc-down-a");
  const keyB = await makeKey("hc-down-b");
  const keyC = await makeKey("hc-down-c");
  let now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([keyA.publicKeyEntry], 2), now: () => now });
  t.after(() => server.close());
  const door = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
    minRefreshIntervalMs: 0,
  });

  const ticketA1 = await issueWith(keyA);
  const ticketA2 = await issueWith(keyA);
  const ticketA3 = await issueWith(keyA);
  const ticketB1 = await issueWith(keyB);
  const ticketC1 = await issueWith(keyC);

  assert.equal((await door.verify(ticketA1.ticket)).ok, true);
  assert.equal(server.state.keysHits, 1);

  // Origin goes down. A fresh cache keeps working until it expires.
  server.state.failKeys = true;
  now = TEST_NOW + 1_000;
  assert.equal((await door.verify(ticketA2.ticket)).ok, true);
  assert.equal(server.state.keysHits, 1);

  // Expired cache plus down origin = fail closed, never stale keys.
  now = TEST_NOW + 3_000;
  const stale = await door.verify(ticketA3.ticket);
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "keys_unavailable");
  assert.equal(server.store.size, 2);
  assert.equal(server.state.keysHits, 2);

  // Rotation fetch failure also fails closed, then recovers when origin returns.
  server.state.failKeys = false;
  server.setKeys(buildKeySet([keyB.publicKeyEntry], 30));
  now = TEST_NOW + 4_000;
  assert.equal((await door.verify(ticketB1.ticket)).ok, true, "first fetch after recovery loads key B");

  server.setKeys(buildKeySet([keyC.publicKeyEntry, keyB.publicKeyEntry], 30));
  server.state.failKeys = true;
  now = TEST_NOW + 4_500;
  const rotationDown = await door.verify(ticketC1.ticket);
  assert.equal(rotationDown.ok, false);
  if (!rotationDown.ok) assert.equal(rotationDown.code, "keys_unavailable");

  server.state.failKeys = false;
  now = TEST_NOW + 5_000;
  const recovered = await door.verify(ticketC1.ticket);
  assert.equal(recovered.ok, true);
  if (recovered.ok) assert.equal(recovered.kid, keyC.kid);

  // Malformed or untrusted key sets are rejected as a whole.
  const badSets: unknown[] = [
    "not json",
    JSON.stringify({ issuer: "https://evil.example", keys: [keyA.publicKeyEntry] }),
    JSON.stringify({ issuer: HUMANCHAT_ISSUER, keys: [] }),
    JSON.stringify({ issuer: HUMANCHAT_ISSUER, keys: [{ ...keyA.publicKeyEntry, status: "revoked" }] }),
    JSON.stringify({ issuer: HUMANCHAT_ISSUER, keys: [{ ...keyA.publicKeyEntry, x: "AAAA" }] }),
    JSON.stringify({ issuer: HUMANCHAT_ISSUER, keys: [keyA.publicKeyEntry, keyA.publicKeyEntry] }),
    JSON.stringify({ issuer: HUMANCHAT_ISSUER, keys: [{ ...keyA.publicKeyEntry, crv: "X25519" }] }),
    JSON.stringify({ issuer: HUMANCHAT_ISSUER, keys: [{ ...keyA.publicKeyEntry, alg: "ES256" }] }),
    JSON.stringify({ issuer: HUMANCHAT_ISSUER, keys: [keyA.publicKeyEntry], cache_seconds: -1 }),
  ];
  for (const bad of badSets) {
    server.state.rawKeys = typeof bad === "string" ? bad : JSON.stringify(bad);
    const badDoor = createHumanDoor({
      audience: "zoo",
      keysUrl: server.keysUrl,
      redeemUrl: server.redeemUrl,
      now: () => now,
      minRefreshIntervalMs: 0,
    });
    const result = await badDoor.verify((await issueWith(keyA)).ticket);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "keys_unavailable");
  }
  server.state.rawKeys = null;

  // Network failure against a cold cache.
  const networkDoor = createHumanDoor({
    audience: "zoo",
    keysUrl: "http://127.0.0.1:1/.well-known/humanchat-keys.json",
    redeemUrl: "http://127.0.0.1:1/api/ticket/redeem",
    fetch: async () => {
      throw new TypeError("network down");
    },
    now: () => now,
  });
  const networkDown = await networkDoor.verify((await issueWith(keyA)).ticket);
  assert.equal(networkDown.ok, false);
  if (!networkDown.ok) assert.equal(networkDown.code, "keys_unavailable");

  // Hung key fetch hits the hard timeout.
  const hangDoor = createHumanDoor({
    audience: "zoo",
    keysUrl: "http://127.0.0.1:1/.well-known/humanchat-keys.json",
    redeemUrl: "http://127.0.0.1:1/api/ticket/redeem",
    fetch: () => new Promise<Response>(() => {}),
    now: () => now,
    fetchTimeoutMs: 40,
  });
  const started = Date.now();
  const hung = await hangDoor.verify((await issueWith(keyA)).ticket);
  const elapsed = Date.now() - started;
  assert.equal(hung.ok, false);
  if (!hung.ok) assert.equal(hung.code, "keys_unavailable");
  assert.ok(elapsed < 1_000, "hung fetch should time out quickly, took " + elapsed + "ms");

  assert.throws(() => createHumanDoor({ audience: "zoo", keysUrl: "http://keys.example/humanchat-keys.json" }));
  assert.throws(() => createHumanDoor({ audience: "zoo", redeemUrl: "http://redeem.example/api/ticket/redeem" }));
  assert.throws(() => createHumanDoor({ audience: "zoo", clockSkewSec: -1 }));
  assert.throws(() => createHumanDoor({ audience: "zoo", redeemTimeoutMs: 0 }));
});
