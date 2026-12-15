import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createHumanDoor,
  type FetchLike,
  type HumanOnlyOptions,
  type VerifiedHuman,
} from "../src/index.ts";
import { withHumanOnly, humanOnlyWorker } from "../src/worker.ts";
import { nodeHumanOnly } from "../src/node.ts";
import {
  expressHumanOnly,
  type ExpressHumanMiddleware,
  type ExpressHumanRequest,
  type ExpressLikeResponse,
  type ExpressNext,
} from "../src/express.ts";
import { buildKeySet } from "../src/issuer.ts";
import {
  issueWith,
  jsonResponse,
  makeKey,
  startHumanChatServer,
  TEST_NOW,
} from "./helpers.ts";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

test("Cloudflare Workers adapter gates the handler and passes the verified human", async (t) => {
  const key = await makeKey("hc-worker-a");
  const now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([key.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());

  const calls: VerifiedHuman[] = [];
  const handler = async (_request: Request, env: { name: string }, _ctx: { waitUntil: () => void }, human: VerifiedHuman) => {
    calls.push(human);
    return jsonResponse({ sub: human.sub, aud: human.aud, env: env.name });
  };
  const wrapped = withHumanOnly(handler, {
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });

  assert.equal(humanOnlyWorker, withHumanOnly);
  const env = { name: "prod" };
  const ctx = { waitUntil: () => {} };

  const issued = await issueWith(key);
  const okResponse = await wrapped(
    new Request("https://zoo.example/play", { method: "POST", headers: { "X-Human-Ticket": issued.ticket } }),
    env,
    ctx,
  );
  assert.equal(okResponse.status, 200);
  const okBody = (await okResponse.json()) as { sub: string; aud: string; env: string };
  assert.equal(okBody.sub, issued.claims.sub);
  assert.equal(okBody.aud, "zoo");
  assert.equal(okBody.env, "prod");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.sub, issued.claims.sub);

  const replay = await wrapped(
    new Request("https://zoo.example/play", { method: "POST", headers: { "X-Human-Ticket": issued.ticket } }),
    env,
    ctx,
  );
  assert.equal(replay.status, 401);
  assert.equal(replay.headers.get("cache-control"), "no-store");
  assert.match(replay.headers.get("content-type") ?? "", /^application\/json/);
  assert.deepEqual(await replay.json(), { ok: false, error: "ticket_replayed" });
  assert.equal(calls.length, 1);

  const missing = await wrapped(new Request("https://zoo.example/play"), env, ctx);
  assert.equal(missing.status, 401);
  assert.deepEqual(await missing.json(), { ok: false, error: "missing_ticket" });

  const expiredTicket = await issueWith(key, { nowMs: TEST_NOW - 120_000 });
  const expired = await wrapped(
    new Request("https://zoo.example/play", { headers: { "X-Human-Ticket": expiredTicket.ticket } }),
    env,
    ctx,
  );
  assert.equal(expired.status, 401);
  assert.deepEqual(await expired.json(), { ok: false, error: "expired" });

  const wrongAudience = await wrapped(
    new Request("https://zoo.example/play", {
      headers: { "X-Human-Ticket": (await issueWith(key, { audience: "lping" })).ticket },
    }),
    env,
    ctx,
  );
  assert.equal(wrongAudience.status, 401);
  assert.deepEqual(await wrongAudience.json(), { ok: false, error: "wrong_audience" });
  assert.equal(calls.length, 1);

  // Key endpoint down on a cold door: 503 and handler is never called.
  server.state.failKeys = true;
  const keyDownWrapped = withHumanOnly(handler, {
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });
  const keyDown = await keyDownWrapped(
    new Request("https://zoo.example/play", { headers: { "X-Human-Ticket": (await issueWith(key)).ticket } }),
    env,
    ctx,
  );
  assert.equal(keyDown.status, 503);
  assert.deepEqual(await keyDown.json(), { ok: false, error: "keys_unavailable" });
  server.state.failKeys = false;

  // Redeem endpoint down: 503 and handler is never called.
  const redeemDownFetch: FetchLike = async (url, init) => {
    if (url === server.keysUrl) return fetch(url, init);
    throw new TypeError("redeem down");
  };
  const redeemDownWrapped = withHumanOnly(handler, {
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
    fetch: redeemDownFetch,
  });
  const redeemDown = await redeemDownWrapped(
    new Request("https://zoo.example/play", { headers: { "X-Human-Ticket": (await issueWith(key)).ticket } }),
    env,
    ctx,
  );
  assert.equal(redeemDown.status, 503);
  assert.deepEqual(await redeemDown.json(), { ok: false, error: "redeem_unavailable" });
  assert.equal(calls.length, 1);
});

test("Node http adapter sends denials and only exposes the handler on success", async (t) => {
  const key = await makeKey("hc-node-a");
  const now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([key.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());

  const guard = nodeHumanOnly({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });
  let protectedHits = 0;
  const app = createServer((req, res) => {
    void (async () => {
      if (req.url === "/play" && req.method === "POST") {
        const human = await guard(req, res);
        if (!human) return;
        protectedHits++;
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ sub: human.sub, aud: human.aud }));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    })();
  });
  const origin = await listen(app);
  t.after(() => closeServer(app));

  const issued = await issueWith(key);
  const ok = await fetch(origin + "/play", { method: "POST", headers: { "X-Human-Ticket": issued.ticket } });
  assert.equal(ok.status, 200);
  const okBody = (await ok.json()) as { sub: string; aud: string };
  assert.equal(okBody.sub, issued.claims.sub);
  assert.equal(okBody.aud, "zoo");
  assert.equal(protectedHits, 1);

  const replay = await fetch(origin + "/play", { method: "POST", headers: { "X-Human-Ticket": issued.ticket } });
  assert.equal(replay.status, 401);
  assert.equal(replay.headers.get("cache-control"), "no-store");
  assert.equal(replay.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await replay.json(), { ok: false, error: "ticket_replayed" });
  assert.equal(protectedHits, 1);

  const missing = await fetch(origin + "/play", { method: "POST" });
  assert.equal(missing.status, 401);
  assert.deepEqual(await missing.json(), { ok: false, error: "missing_ticket" });

  const wrong = await fetch(origin + "/play", {
    method: "POST",
    headers: { "X-Human-Ticket": (await issueWith(key, { audience: "lping" })).ticket },
  });
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { ok: false, error: "wrong_audience" });
  assert.equal(protectedHits, 1);

  async function callGuard(options: HumanOnlyOptions, headers: Record<string, string>) {
    const localGuard = nodeHumanOnly(options);
    let reached = false;
    const localApp = createServer((req, res) => {
      void (async () => {
        const human = await localGuard(req, res);
        if (!human) return;
        reached = true;
        res.end(JSON.stringify({ sub: human.sub }));
      })();
    });
    const localOrigin = await listen(localApp);
    try {
      const response = await fetch(localOrigin + "/", { method: "POST", headers });
      return { status: response.status, body: await response.json(), reached };
    } finally {
      await closeServer(localApp);
    }
  }

  const redeemDownFetch: FetchLike = async (url, init) => {
    if (url === server.keysUrl) return fetch(url, init);
    throw new TypeError("redeem down");
  };
  const redeemDown = await callGuard(
    { audience: "zoo", keysUrl: server.keysUrl, redeemUrl: server.redeemUrl, now: () => now, fetch: redeemDownFetch },
    { "X-Human-Ticket": (await issueWith(key)).ticket },
  );
  assert.equal(redeemDown.status, 503);
  assert.deepEqual(redeemDown.body, { ok: false, error: "redeem_unavailable" });
  assert.equal(redeemDown.reached, false);

  const keysDownFetch: FetchLike = async () => {
    throw new TypeError("keys down");
  };
  const keysDown = await callGuard(
    { audience: "zoo", keysUrl: server.keysUrl, redeemUrl: server.redeemUrl, now: () => now, fetch: keysDownFetch },
    { "X-Human-Ticket": (await issueWith(key)).ticket },
  );
  assert.equal(keysDown.status, 503);
  assert.deepEqual(keysDown.body, { ok: false, error: "keys_unavailable" });
  assert.equal(keysDown.reached, false);
});

interface MockRes extends Omit<ExpressLikeResponse, "status" | "json" | "setHeader" | "end"> {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
  ended: boolean;
  status(code: number): MockRes;
  setHeader(name: string, value: string): MockRes;
  json?: (body: unknown) => MockRes;
  end(body?: unknown): MockRes;
}

function createMockRes(onFinish: () => void, options: { headersSent?: boolean; noJson?: boolean } = {}): MockRes {
  const res: MockRes = {
    statusCode: 200,
    headers: {},
    body: undefined,
    ended: false,
    headersSent: options.headersSent ?? false,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = String(value);
      return this;
    },
    json(body: unknown) {
      this.body = body;
      this.headersSent = true;
      this.ended = true;
      onFinish();
      return this;
    },
    end(body?: unknown) {
      if (body !== undefined) this.body = body;
      this.headersSent = true;
      this.ended = true;
      onFinish();
      return this;
    },
  };
  if (options.noJson) res.json = undefined;
  return res;
}

interface ExpressRun {
  req: ExpressHumanRequest;
  res: MockRes;
  nextCalls: number;
  nextErr: unknown;
}

function runExpress(
  middleware: ExpressHumanMiddleware,
  headers: ExpressHumanRequest["headers"],
  options: { headersSent?: boolean; noJson?: boolean } = {},
): Promise<ExpressRun> {
  return new Promise<ExpressRun>((resolve) => {
    const req: ExpressHumanRequest = { headers };
    let nextCalls = 0;
    let nextErr: unknown;
    let settled = false;
    let res: MockRes;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve({ req, res, nextCalls, nextErr });
    };
    res = createMockRes(done, options);
    const next: ExpressNext = (err?: unknown) => {
      nextCalls++;
      nextErr = err;
      done();
    };
    middleware(req, res, next);
  });
}

test("Express-style middleware sets req.human or fails closed without calling next", async (t) => {
  const key = await makeKey("hc-express-a");
  const now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([key.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());

  const middleware = expressHumanOnly({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });

  const issued = await issueWith(key);
  const ok = await runExpress(middleware, { "x-human-ticket": issued.ticket });
  assert.equal(ok.nextCalls, 1);
  assert.equal(ok.nextErr, undefined);
  assert.equal(ok.req.human?.ok, true);
  assert.equal(ok.req.human?.sub, issued.claims.sub);
  assert.equal(ok.req.human?.aud, "zoo");
  assert.equal(ok.res.statusCode, 200);
  assert.equal(ok.res.ended, false);
  assert.equal(ok.res.body, undefined);

  const replay = await runExpress(middleware, { "x-human-ticket": issued.ticket });
  assert.equal(replay.nextCalls, 0);
  assert.equal(replay.req.human, undefined);
  assert.equal(replay.res.statusCode, 401);
  assert.equal(replay.res.ended, true);
  assert.equal(replay.res.headers["cache-control"], "no-store");
  assert.deepEqual(replay.res.body, { ok: false, error: "ticket_replayed" });

  const missing = await runExpress(middleware, {});
  assert.equal(missing.nextCalls, 0);
  assert.equal(missing.res.statusCode, 401);
  assert.deepEqual(missing.res.body, { ok: false, error: "missing_ticket" });

  const wrong = await runExpress(middleware, {
    "x-human-ticket": (await issueWith(key, { audience: "surebets" })).ticket,
  });
  assert.equal(wrong.nextCalls, 0);
  assert.equal(wrong.res.statusCode, 401);
  assert.deepEqual(wrong.res.body, { ok: false, error: "wrong_audience" });

  const duplicateHeader = await runExpress(middleware, { "x-human-ticket": ["a", "b"] });
  assert.equal(duplicateHeader.nextCalls, 0);
  assert.deepEqual(duplicateHeader.res.body, { ok: false, error: "missing_ticket" });

  // Response with only status/setHeader/end (no res.json).
  const noJson = await runExpress(middleware, {}, { noJson: true });
  assert.equal(noJson.nextCalls, 0);
  assert.equal(noJson.res.statusCode, 401);
  assert.equal(noJson.res.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(typeof noJson.res.body, "string");
  assert.deepEqual(JSON.parse(noJson.res.body as string), { ok: false, error: "missing_ticket" });

  // Already-sent headers delegate to the error path, never the protected handler.
  const sent = await runExpress(middleware, {}, { headersSent: true });
  assert.equal(sent.nextCalls, 1);
  assert.ok(sent.nextErr instanceof Error);

  // Prebuilt door can be shared with Express middleware.
  const sharedDoor = createHumanDoor({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });
  const sharedMiddleware = expressHumanOnly(sharedDoor);
  const sharedResult = await runExpress(sharedMiddleware, { "x-human-ticket": (await issueWith(key)).ticket });
  assert.equal(sharedResult.nextCalls, 1);
  assert.equal(sharedResult.req.human?.sub, issued.claims.sub);

  // Redeem down: 503, next not called.
  const redeemDownFetch: FetchLike = async (url, init) => {
    if (url === server.keysUrl) return fetch(url, init);
    throw new TypeError("redeem down");
  };
  const downMiddleware = expressHumanOnly({
    audience: "zoo",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
    fetch: redeemDownFetch,
  });
  const down = await runExpress(downMiddleware, { "x-human-ticket": (await issueWith(key)).ticket });
  assert.equal(down.nextCalls, 0);
  assert.equal(down.req.human, undefined);
  assert.equal(down.res.statusCode, 503);
  assert.deepEqual(down.res.body, { ok: false, error: "redeem_unavailable" });
});
