import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createHumanDoor, redeemTicket, type FetchLike } from "../src/index.ts";
import { buildKeySet, issueTicket } from "../src/issuer.ts";
import { createRedeemHandler, MemoryRedeemStore, type RedeemStore } from "../src/redeem-server.ts";
import type { HumanKeySet } from "../src/keys.ts";
import { issueWith, jsonResponse, makeKey, signArbitrary, startHumanChatServer, TEST_NOW } from "./helpers.ts";

test("rejects replay on the same door, across doors and at the endpoint, while allowing a fresh jti", async (t) => {
  const key = await makeKey("hc-replay-a");
  const now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([key.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());
  const makeDoor = () =>
    createHumanDoor({
      audience: "zoo",
      keysUrl: server.keysUrl,
      redeemUrl: server.redeemUrl,
      now: () => now,
    });
  const door1 = makeDoor();
  const door2 = makeDoor();

  const issued = await issueWith(key);
  const first = await door1.verify(issued.ticket);
  assert.equal(first.ok, true);
  assert.equal(server.store.size, 1);
  assert.equal(server.state.redeemHits, 1);

  // Same door: local burned cache rejects without calling redeem again.
  const localReplay = await door1.verify(issued.ticket);
  assert.equal(localReplay.ok, false);
  if (!localReplay.ok) assert.equal(localReplay.code, "ticket_replayed");
  assert.equal(server.state.redeemHits, 1);

  // Different door with empty local cache: endpoint returns 409.
  const remoteReplay = await door2.verify(issued.ticket);
  assert.equal(remoteReplay.ok, false);
  if (!remoteReplay.ok) assert.equal(remoteReplay.code, "ticket_replayed");
  assert.equal(server.state.redeemHits, 2);
  assert.equal(server.store.size, 1);

  const direct = await redeemTicket(issued.ticket, { redeemUrl: server.redeemUrl });
  assert.equal(direct.ok, false);
  if (!direct.ok) assert.equal(direct.code, "ticket_replayed");

  // A fresh ticket for the same human (new jti) is accepted.
  const fresh = await issueWith(key);
  assert.notEqual(fresh.claims.jti, issued.claims.jti);
  assert.equal(fresh.claims.sub, issued.claims.sub);
  const second = await door2.verify(fresh.ticket);
  assert.equal(second.ok, true);
  assert.equal(server.store.size, 2);
});

test("fails closed when redeem is down, errors, rejects, hangs or sends garbage", async () => {
  const key = await makeKey("hc-down-a");
  const keyset = buildKeySet([key.publicKeyEntry], 30);
  const keysUrl = "http://127.0.0.1:1/.well-known/humanchat-keys.json";
  const redeemUrl = "http://127.0.0.1:1/api/ticket/redeem";
  const now = TEST_NOW;

  type Mode =
    | "down"
    | "ok"
    | "throw"
    | "500"
    | "503"
    | "429"
    | "408"
    | "302"
    | "409"
    | "404-ok-body"
    | "200-false"
    | "200-empty"
    | "200-string-ok"
    | "200-html"
    | "200-huge"
    | "hang"
    | "hang-body";

  let mode: Mode = "down";
  let redeemCalls = 0;
  const fetchFn: FetchLike = async (url) => {
    if (url === keysUrl) return jsonResponse(keyset, 200, { "cache-control": "max-age=30" });
    if (url !== redeemUrl) return new Response("not found", { status: 404 });
    redeemCalls++;
    switch (mode) {
      case "down":
        throw new TypeError("connect ECONNREFUSED");
      case "throw":
        throw new Error("socket hang up");
      case "ok":
        return jsonResponse({ ok: true });
      case "500":
        return new Response("server error", { status: 500 });
      case "503":
        return new Response("", { status: 503 });
      case "429":
        return new Response("", { status: 429 });
      case "408":
        return new Response("", { status: 408 });
      case "302":
        return new Response("", { status: 302, headers: { location: "https://evil.example/" } });
      case "409":
        return jsonResponse({ ok: false, error: "ticket_replayed" }, 409);
      case "404-ok-body":
        return jsonResponse({ ok: true }, 404);
      case "200-false":
        return jsonResponse({ ok: false });
      case "200-empty":
        return jsonResponse({});
      case "200-string-ok":
        return jsonResponse({ ok: "true" });
      case "200-html":
        return new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } });
      case "200-huge":
        return jsonResponse({ ok: true, pad: "x".repeat(9000) });
      case "hang":
        return new Promise<Response>(() => {});
      case "hang-body":
        return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "application/json" } });
    }
  };

  const door = createHumanDoor({
    audience: "zoo",
    keysUrl,
    redeemUrl,
    fetch: fetchFn,
    now: () => now,
    redeemTimeoutMs: 40,
  });

  const ticket = await issueWith(key);
  mode = "down";
  const down = await door.verify(ticket.ticket);
  assert.equal(down.ok, false);
  if (!down.ok) assert.equal(down.code, "redeem_unavailable");
  // Repeated failure still fails and did not consume the ticket locally.
  const downAgain = await door.verify(ticket.ticket);
  assert.equal(downAgain.ok, false);
  if (!downAgain.ok) assert.equal(downAgain.code, "redeem_unavailable");

  // Once redeem recovers, the same ticket works exactly once.
  mode = "ok";
  const recovered = await door.verify(ticket.ticket);
  assert.equal(recovered.ok, true);
  const afterRecovery = await door.verify(ticket.ticket);
  assert.equal(afterRecovery.ok, false);
  if (!afterRecovery.ok) assert.equal(afterRecovery.code, "ticket_replayed");

  const cases: Array<[Mode, string]> = [
    ["throw", "redeem_unavailable"],
    ["500", "redeem_unavailable"],
    ["503", "redeem_unavailable"],
    ["429", "redeem_unavailable"],
    ["408", "redeem_unavailable"],
    ["302", "redeem_unavailable"],
    ["409", "ticket_replayed"],
    ["404-ok-body", "redeem_rejected"],
    ["200-false", "redeem_rejected"],
    ["200-empty", "redeem_rejected"],
    ["200-string-ok", "redeem_rejected"],
    ["200-html", "redeem_rejected"],
    ["200-huge", "redeem_rejected"],
    ["hang", "redeem_unavailable"],
    ["hang-body", "redeem_unavailable"],
  ];
  for (const [caseMode, expectedCode] of cases) {
    mode = caseMode;
    const fresh = await issueWith(key);
    const started = Date.now();
    const result = await door.verify(fresh.ticket);
    const elapsed = Date.now() - started;
    assert.equal(result.ok, false, "mode " + caseMode + " must fail closed");
    if (!result.ok) assert.equal(result.code, expectedCode, "mode " + caseMode);
    if (caseMode === "hang" || caseMode === "hang-body") {
      assert.ok(elapsed < 1_000, "mode " + caseMode + " should time out quickly, took " + elapsed + "ms");
    }
  }

  // A timed-out ticket was not consumed and can still be used when redeem is healthy.
  mode = "hang";
  const timedOutTicket = await issueWith(key);
  const timedOut = await door.verify(timedOutTicket.ticket);
  assert.equal(timedOut.ok, false);
  mode = "ok";
  const later = await door.verify(timedOutTicket.ticket);
  assert.equal(later.ok, true);

  assert.ok(redeemCalls >= cases.length + 4);
});

test("concurrent redemption has exactly one winner across doors and at the endpoint", async (t) => {
  const key = await makeKey("hc-race-a");
  const keyset = buildKeySet([key.publicKeyEntry], 30);
  const now = TEST_NOW;
  const server = await startHumanChatServer({ keys: keyset, now: () => now });
  t.after(() => server.close());

  const makeDoor = () =>
    createHumanDoor({
      audience: "zoo",
      keysUrl: server.keysUrl,
      redeemUrl: server.redeemUrl,
      now: () => now,
      minRefreshIntervalMs: 0,
    });
  const doors = Array.from({ length: 4 }, makeDoor);

  const ticket = await issueWith(key);
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => doors[i % doors.length]!.verify(ticket.ticket)));
  const wins = results.filter((result) => result.ok);
  const losses = results.filter((result) => !result.ok);
  assert.equal(wins.length, 1, "exactly one concurrent caller may win");
  assert.equal(losses.length, 19);
  for (const loss of losses) {
    assert.equal(loss.ok, false);
    if (!loss.ok) assert.equal(loss.code, "ticket_replayed");
  }
  assert.equal(server.store.size, 1);
  assert.equal(server.state.redeemHits, 20);

  // Same door, many concurrent callers, fresh ticket.
  const sameDoor = makeDoor();
  const ticket2 = await issueWith(key);
  const results2 = await Promise.all(Array.from({ length: 12 }, () => sameDoor.verify(ticket2.ticket)));
  assert.equal(results2.filter((result) => result.ok).length, 1);
  for (const loss of results2.filter((result) => !result.ok)) {
    if (!loss.ok) assert.equal(loss.code, "ticket_replayed");
  }
  assert.equal(server.store.size, 2);

  // Reference endpoint with a deliberately async store: still only one 200.
  class SlowAtomicStore implements RedeemStore {
    private readonly burned = new Set<string>();
    async burn(jti: string, _exp: number, _nowSec: number): Promise<boolean> {
      await delay(5);
      if (this.burned.has(jti)) return false;
      this.burned.add(jti);
      return true;
    }
  }
  const slowStore = new SlowAtomicStore();
  const handler = createRedeemHandler({ keys: keyset, store: slowStore, now: () => now });
  const ticket3 = await issueWith(key);
  const responses = await Promise.all(
    Array.from({ length: 10 }, () =>
      handler(
        new Request("https://humanchat.fyi/api/ticket/redeem", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticket: ticket3.ticket }),
        }),
      ),
    ),
  );
  const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409, 409, 409, 409, 409, 409, 409, 409, 409]);
  const bodies = await Promise.all(responses.map((response) => response.json() as Promise<Record<string, unknown>>));
  assert.equal(bodies.filter((body) => body.ok === true).length, 1);
  assert.equal(bodies.filter((body) => body.error === "ticket_replayed").length, 9);
});

test("reference redeem endpoint validates the ticket, burns atomically and rejects bad requests", async (t) => {
  const keyA = await makeKey("hc-endpoint-a");
  const keyB = await makeKey("hc-endpoint-b");
  const now = TEST_NOW;
  const keyset: HumanKeySet = buildKeySet([keyA.publicKeyEntry], 30);
  const server = await startHumanChatServer({ keys: keyset, now: () => now });
  t.after(() => server.close());

  const post = (body: string, headers: Record<string, string> = { "content-type": "application/json" }) =>
    fetch(server.redeemUrl, { method: "POST", headers, body });

  const getResponse = await fetch(server.redeemUrl, { method: "GET" });
  assert.equal(getResponse.status, 405);
  assert.equal(getResponse.headers.get("allow"), "POST");
  assert.equal(getResponse.headers.get("cache-control"), "no-store");
  assert.deepEqual(await getResponse.json(), { ok: false, error: "method_not_allowed" });

  for (const badBody of ["{", "{}", '{"ticket":123}', '{"ticket":""}']) {
    const response = await post(badBody);
    assert.equal(response.status, 400, "body: " + badBody);
    assert.deepEqual(await response.json(), { ok: false, error: "bad_request" });
  }

  const huge = await post(JSON.stringify({ ticket: "x".repeat(9000) }));
  assert.equal(huge.status, 413);
  assert.deepEqual(await huge.json(), { ok: false, error: "body_too_large" });

  const valid = await issueWith(keyA);
  const first = await post(JSON.stringify({ ticket: valid.ticket }));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.equal(first.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await first.json(), { ok: true });

  const replay = await post(JSON.stringify({ ticket: valid.ticket }));
  assert.equal(replay.status, 409);
  assert.deepEqual(await replay.json(), { ok: false, error: "ticket_replayed" });
  assert.equal(server.store.size, 1);

  const sizeBefore = server.store.size;
  const rejected: Array<[string, string]> = [];
  rejected.push([(await issueWith(keyB)).ticket, "unknown_key"]);
  const claims = valid.claims;
  rejected.push([
    await signArbitrary(keyA, { ...valid.header, kid: keyA.kid }, { ...claims, jti: "AAAAAAAAAAAAAAAAAAAAAA", iss: "https://evil.example" }),
    "wrong_issuer",
  ]);
  rejected.push([
    await signArbitrary(keyA, { ...valid.header, kid: keyA.kid }, { ...claims, jti: "AAAAAAAAAAAAAAAAAAAAAB", aud: "evil" }),
    "invalid_claims",
  ]);
  rejected.push([
    await signArbitrary(keyA, { ...valid.header, kid: keyA.kid }, { ...claims, jti: "AAAAAAAAAAAAAAAAAAAAAC", exp: claims.iat + 61 }),
    "invalid_lifetime",
  ]);
  rejected.push([
    await signArbitrary(keyA, { ...valid.header, kid: keyA.kid }, { ...claims, jti: "AAAAAAAAAAAAAAAAAAAAAD", iat: claims.iat - 120, exp: claims.iat - 60 }),
    "expired",
  ]);
  const noneHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT", kid: keyA.kid })).toString("base64url");
  const nonePayload = Buffer.from(JSON.stringify({ ...claims, jti: "AAAAAAAAAAAAAAAAAAAAAE" })).toString("base64url");
  rejected.push([noneHeader + "." + nonePayload + ".", "unsupported_alg"]);
  rejected.push(["not.a.ticket", "malformed"]);

  for (const [ticket, error] of rejected) {
    const response = await post(JSON.stringify({ ticket }));
    assert.equal(response.status, 401, "expected 401 for " + error);
    assert.deepEqual(await response.json(), { ok: false, error });
  }
  assert.equal(server.store.size, sizeBefore, "invalid tickets must not burn jti values");

  // A valid ticket for another allowed audience is accepted by the shared endpoint.
  const lping = await issueWith(keyA, { audience: "lping" });
  const lpingResponse = await post(JSON.stringify({ ticket: lping.ticket }));
  assert.equal(lpingResponse.status, 200);
  assert.equal(server.store.size, sizeBefore + 1);

  assert.throws(() => createRedeemHandler({} as never));
  assert.throws(() => createRedeemHandler({ keys: keyset, store: {} as never }));
  assert.throws(() => createRedeemHandler({ keys: keyset, now: "nope" as never }));

  // The helper's direct issueTicket path keeps the same 60 s shape.
  const direct = await issueTicket({
    audience: "hashfun-presale",
    humanId: "human-x",
    secret: "secret",
    privateKey: keyA.privateKey,
    kid: keyA.kid,
    nowMs: now,
  });
  assert.equal(direct.claims.exp - direct.claims.iat, 60);
  assert.equal(new MemoryRedeemStore().burn(direct.claims.jti, direct.claims.exp, now / 1000), true);
});
