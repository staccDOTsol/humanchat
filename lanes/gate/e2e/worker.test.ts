import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  audienceNullifier, forkCommitment, publicJwks, signTicket,
} from "../src/tickets";
import { utcDay } from "../src/typing";
import { makeAuthenticator, type VirtualAuthenticator } from "../test/helpers";
import { startTestWorker, type TestWorker } from "../test/support/worker";
import { startFakeProver, type FakeProver } from "../test/support/prover";
import {
  ApiClient, cookieHeaderFrom, rawHttpRequest, sessionTokenFrom,
} from "../test/support/http";
import { delay, expectWsRejected, openWs } from "../test/support/ws";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const execFileAsync = promisify(execFile);
const JARGON = /\b(fork|coin|coins|mining|miner|miners|hash|hashes|block|blocks|token|tokens|wallet|wallets|sol|usdc|qwencoin|x402|gas|chain|chains|crypto|balance|balances|price|prices)\b|\$/i;

let worker: TestWorker;
let prover: FakeProver;
let auth: VirtualAuthenticator;
let client: ApiClient;
let founderId = "";
let founderName = "";
let founderToken = "";
let vouchCode = "";
let secondAuth: VirtualAuthenticator;

async function answerInterview(ws: Awaited<ReturnType<typeof openWs>>, questionIndex: number) {
  const q = await ws.waitFor((m) => m.type === "question" && m.index === questionIndex);
  expect(q.total).toBe(3);
  expect(typeof q.question).toBe("string");
  expect(q.deadlineAt - q.startedAt).toBe(45000);
  const answer = "I had toast and tea.";
  const chunks = ["I had", " toas", "t and", " tea."];
  let offset = 0;
  let seq = Number.isInteger(q.seq) ? q.seq : 0;
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) await delay(320);
    seq += 1;
    ws.sendJson({ type: "edit", index: questionIndex, nonce: q.nonce, seq, at: offset, del: 0, ins: chunks[i] });
    offset += chunks[i]!.length;
  }
  await delay(40);
  seq += 1;
  ws.sendJson({ type: "final", index: questionIndex, nonce: q.nonce, seq, text: chunks.join("") });
}

async function waitForProven(c: ApiClient, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const res = await c.get("/api/me");
    if (res.status === 200 && res.json?.human) {
      last = res.json.human;
      if (last.status === "proven") return last;
    }
    await delay(200);
  }
  throw new Error("human never became proven; last=" + JSON.stringify(last));
}

describe("humanchat e2e against the real local Worker", () => {
  beforeAll(async () => {
    prover = await startFakeProver({ delaysMs: [0, 0, 0], scores: [90, 90, 90] });
    worker = await startTestWorker({ proverUrl: prover.url, disputeSeconds: 1 });
    auth = makeAuthenticator("founder-e2e", "localhost", worker.origin);
    secondAuth = makeAuthenticator("second-e2e", "localhost", worker.origin);
    client = new ApiClient(worker.origin, worker.origin);
  });

  afterAll(async () => {
    await prover?.close();
    await worker?.stop();
  });

  it("serves static routes, www redirect, keys, no jargon and enforces the origin gate", async () => {
    for (const route of ["/", "/v/abc123", "/login", "/interview", "/dispute", "/chat"]) {
      const res = await client.get(route);
      expect(res.status, route).toBe(200);
      expect(res.headers.get("content-type"), route).toContain("text/html");
      expect(res.text, route).toContain('data-testid="screen-');
      expect(res.text, route).not.toMatch(JARGON);
    }
    const landing = await client.get("/");
    expect(landing.text).toContain("Every human here was vouched for");
    expect(landing.text).toContain('data-testid="screen-gone"');

    for (const asset of ["/style.css", "/app.js", "/favicon.svg"]) {
      const res = await client.get(asset);
      expect(res.status, asset).toBe(200);
      expect(res.text.length, asset).toBeGreaterThan(10);
    }
    const appJs = await client.get("/app.js");
    expect(appJs.text).not.toContain("innerHTML");
    expect(appJs.text).toContain("textContent");

    const keys = await client.get("/.well-known/humanchat-keys.json");
    expect(keys.status).toBe(200);
    expect(keys.headers.get("cache-control")).toBe("no-store");
    expect(keys.json).toEqual(publicJwks(worker.ticketKey));

    const forks = await client.get("/forks.json");
    expect(forks.status).toBe(200);
    expect(forks.json).toEqual([]);

    const www = await rawHttpRequest(worker.port, {
      host: "www.humanchat.fyi",
      path: "/v/abc?x=1",
    });
    expect(www.status).toBe(308);
    expect(www.headers.location).toBe(worker.origin + "/v/abc?x=1");

    for (const variant of [
      { origin: "none", secFetchSite: "same-origin" },
      { origin: worker.origin, secFetchSite: "none" },
      { origin: "https://evil.example", secFetchSite: "same-origin" },
      { origin: worker.origin, secFetchSite: "cross-site" },
    ] as const) {
      const res = await client.post("/api/login/options", {}, variant);
      expect(res.status, JSON.stringify(variant)).toBe(403);
      expect(res.json).toEqual({ ok: false, error: "origin" });
    }
    const loginOptions = await client.post("/api/login/options", {});
    expect(loginOptions.status).toBe(200);
    expect(loginOptions.json.ok).toBe(true);
    expect(typeof loginOptions.json.options.challenge).toBe("string");
    expect(loginOptions.headers.get("access-control-allow-origin")).toBeNull();

    const preflight = await fetch(worker.origin + "/api/login/options", {
      method: "OPTIONS",
      headers: { origin: worker.origin, "access-control-request-method": "POST" },
    });
    expect(preflight.status).toBe(405);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();

    const meNoCookie = await client.get("/api/me");
    expect(meNoCookie.status).toBe(401);
    expect(meNoCookie.json).toEqual({ ok: false, error: "auth" });

    const redeemNoOrigin = await client.post("/api/ticket/redeem", { ticket: "x" }, {
      origin: "none", secFetchSite: "none",
    });
    expect(redeemNoOrigin.status).toBe(403);
    expect(redeemNoOrigin.json).toEqual({ ok: false, error: "origin" });

    const wsNoOrigin = await expectWsRejected(worker.wsOrigin + "/ws?mode=chat", {
      origin: "none", secFetchSite: "same-origin",
    });
    expect(wsNoOrigin.status).toBe(403);
    expect(JSON.parse(wsNoOrigin.body)).toEqual({ ok: false, error: "origin" });
    const wsNoCookie = await expectWsRejected(worker.wsOrigin + "/ws?mode=chat", {
      origin: worker.origin, secFetchSite: "same-origin",
    });
    expect(wsNoCookie.status).toBe(401);
    const wsWrongSite = await expectWsRejected(worker.wsOrigin + "/ws?mode=chat", {
      origin: worker.origin, secFetchSite: "cross-site",
    });
    expect(wsWrongSite.status).toBe(403);
  });

  it("runs founder join, passkey login, typed interview, promotion, vouch and second join", async () => {
    const badCode = await client.post("/api/join/options", { code: "not-a-real-code" });
    expect(badCode.status).toBe(400);
    expect(badCode.json).toEqual({ ok: false, error: "invalid_code" });

    const opts = await client.post("/api/join/options", { code: worker.founderCode });
    expect(opts.status).toBe(200);
    expect(opts.json.ok).toBe(true);
    expect(opts.json.options.rp.id).toBe("localhost");
    expect(opts.json.options.authenticatorSelection.userVerification).toBe("required");
    const challenge = opts.json.options.challenge as string;
    expect(challenge.length).toBeGreaterThan(16);

    const badUv = await client.post("/api/register", {
      response: auth.registration({ challenge, uv: false }),
    });
    expect(badUv.status).toBe(400);
    expect(badUv.json).toEqual({ ok: false, error: "webauthn_registration" });
    const badOrigin = await client.post("/api/register", {
      response: auth.registration({ challenge, origin: "https://evil.example" }),
    });
    expect(badOrigin.status).toBe(400);
    expect(badOrigin.json).toEqual({ ok: false, error: "webauthn_registration" });

    const goodResponse = auth.registration({ challenge });
    const registered = await client.post("/api/register", { response: goodResponse });
    expect(registered.status).toBe(200);
    expect(registered.json.ok).toBe(true);
    expect(registered.json.status).toBe("applicant");
    expect(typeof registered.json.interviewId).toBe("string");
    const setCookie = registered.setCookies.join("\n");
    expect(setCookie).toContain("__Host-hc=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=43200");
    expect(setCookie).not.toContain("Domain=");
    client.cookie = cookieHeaderFrom(registered);
    founderToken = sessionTokenFrom(registered);
    expect(founderToken.length).toBeGreaterThanOrEqual(40);

    const replayRegister = await client.post("/api/register", { response: goodResponse });
    expect(replayRegister.status).toBe(400);
    expect(replayRegister.json.error).toBe("challenge_used");

    const founderAgain = await client.post("/api/join/options", { code: worker.founderCode });
    expect(founderAgain.status).toBe(400);
    expect(founderAgain.json.error).toBe("invalid_code");

    const me = await client.get("/api/me");
    expect(me.status).toBe(200);
    const human = me.json.human;
    founderId = human.id;
    founderName = human.name;
    expect(human.status).toBe("applicant");
    expect(human.standing).toBe(1000);
    expect(human.name).toMatch(/^[A-Za-z]{2,12} [A-Za-z]{2,12} \d{3}$/);
    expect(human.fresh).toBe(true);
    expect(human.freshUntil).toBeGreaterThan(Date.now());
    expect(human.frozen).toBe(false);
    expect(human.presaleHeld).toBe(false);
    expect(typeof human.activeInterviewId).toBe("string");
    expect(Object.keys(human).sort()).toEqual([
      "activeInterviewId", "fresh", "freshUntil", "frozen", "id", "name",
      "nameEdited", "presaleHeld", "standing", "status",
    ]);
    for (const secret of [worker.founderCode, worker.ticketKey, auth.credentialId]) {
      expect(me.text).not.toContain(secret);
    }

    const deviceApplicant = await client.post("/api/device/options", {});
    expect(deviceApplicant.status).toBe(403);
    expect(deviceApplicant.json.error).toBe("proven_only");
    const ticketApplicant = await client.post("/api/ticket", { audience: "zoo" });
    expect(ticketApplicant.status).toBe(403);
    expect(ticketApplicant.json.error).toBe("proven_only");

    const ws = await openWs(
      worker.wsOrigin + "/ws?mode=interview&id=" + human.activeInterviewId,
      { origin: worker.origin, cookie: client.cookie },
    );
    const firstQuestion = await ws.waitFor((m) => m.type === "question" && m.index === 0);
    expect(firstQuestion.total).toBe(3);
    expect(firstQuestion.deadlineAt - firstQuestion.startedAt).toBe(45000);
    const baseSeq = Number.isInteger(firstQuestion.seq) ? firstQuestion.seq : 0;
    ws.sendJson({
      type: "edit", index: 0, nonce: firstQuestion.nonce, seq: baseSeq + 1,
      at: 0, del: 0, ins: "x".repeat(21),
    });
    const pasteError = await ws.waitFor((m) => m.type === "error" && m.code === "paste");
    expect(pasteError.code).toBe("paste");
    ws.sendJson({
      type: "edit", index: 0, nonce: firstQuestion.nonce, seq: baseSeq + 2,
      at: 99, del: 0, ins: "y",
    });
    const editError = await ws.waitFor((m) => m.type === "error" && m.code === "edit");
    expect(editError.code).toBe("edit");

    for (let i = 0; i < 3; i++) await answerInterview(ws, i);
    const scoring = await ws.waitFor((m) => m.type === "scoring");
    expect(scoring.type).toBe("scoring");
    const done = await ws.waitFor((m) => m.type === "done");
    expect(done.admitted).toBe(true);
    expect(done.status).toBe("probation");
    expect(done.cleared).toBe(false);
    expect(ws.messages.filter((m) => m.type === "prover" && m.state === "green").length).toBe(3);
    const closed = await Promise.race([ws.closeInfo, delay(1500).then(() => null)]);
    expect(closed).not.toBeNull();
    expect(closed!.code).toBe(1000);
    expect(prover.calls.length).toBe(3);
    expect(prover.calls.map((c) => c.role).sort()).toEqual(["A", "B", "C"]);
    expect(prover.calls.every((c) => c.workValid)).toBe(true);

    const proven = await waitForProven(client);
    expect(proven.status).toBe("proven");
    expect(proven.standing).toBe(1000);
    expect(proven.name).toBe(founderName);

    const deviceProven = await client.post("/api/device/options", {});
    expect(deviceProven.status).toBe(200);
    expect(deviceProven.json.options.excludeCredentials.map((c: any) => c.id)).toContain(auth.credentialId);

    const loginOpts = await client.post("/api/login/options", {});
    expect(loginOpts.status).toBe(200);
    expect(loginOpts.json.options.userVerification).toBe("required");
    expect(loginOpts.json.options.allowCredentials).toEqual([]);
    const loginChallenge = loginOpts.json.options.challenge as string;
    const wrongOriginAssertion = auth.assertion({ challenge: loginChallenge, origin: "https://evil.example" });
    const wrongLogin = await client.post("/api/login/verify", { response: wrongOriginAssertion });
    expect(wrongLogin.status).toBe(401);
    expect(wrongLogin.json.error).toBe("webauthn_authentication");
    const goodAssertion = auth.assertion({ challenge: loginChallenge });
    const loggedIn = await client.post("/api/login/verify", { response: goodAssertion });
    expect(loggedIn.status).toBe(200);
    expect(loggedIn.json.ok).toBe(true);
    expect(loggedIn.json.human.status).toBe("proven");
    expect(loggedIn.setCookies.join("\n")).toContain("__Host-hc=");
    const newCookie = cookieHeaderFrom(loggedIn);
    expect(newCookie).not.toBe(cookieHeaderFrom(registered));
    const replayLogin = await client.post("/api/login/verify", { response: goodAssertion });
    expect(replayLogin.status).toBe(401);
    expect(replayLogin.json.error).toBe("challenge_used");
    client.cookie = newCookie;

    const reauthOpts = await client.post("/api/reauth/options", {});
    expect(reauthOpts.status).toBe(200);
    expect(reauthOpts.json.options.allowCredentials.map((c: any) => c.id)).toContain(auth.credentialId);
    const reauth = await client.post("/api/reauth/verify", {
      response: auth.assertion({ challenge: reauthOpts.json.options.challenge }),
    });
    expect(reauth.status).toBe(200);
    expect(reauth.json.ok).toBe(true);
    expect(reauth.json.freshUntil).toBeGreaterThan(Date.now() + 29 * 60000);

    const vouch = await client.post("/api/vouch", {});
    expect(vouch.status).toBe(200);
    expect(vouch.json.ok).toBe(true);
    vouchCode = vouch.json.code;
    expect(vouchCode).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(vouch.json.path).toBe("/v/" + vouchCode);
    expect(vouch.json.expiresAt).toBeGreaterThan(Date.now() + 23 * 3600000);
    const meAfterVouch = await client.get("/api/me");
    expect(meAfterVouch.json.human.standing).toBe(975);
    const liveAgain = await client.post("/api/vouch", {});
    expect(liveAgain.status).toBe(409);
    expect(liveAgain.json.error).toBe("live_code");

    const secondOpts = await client.post("/api/join/options", { code: vouchCode });
    expect(secondOpts.status).toBe(200);
    const secondReg = await client.post("/api/register", {
      response: secondAuth.registration({ challenge: secondOpts.json.options.challenge }),
    });
    expect(secondReg.status).toBe(200);
    expect(secondReg.json.status).toBe("applicant");
    const usedVouch = await client.post("/api/join/options", { code: vouchCode });
    expect(usedVouch.status).toBe(400);
    expect(usedVouch.json.error).toBe("invalid_code");
    const vouchPage = await client.get("/v/" + vouchCode);
    expect(vouchPage.status).toBe(200);
    expect(vouchPage.text).toContain('data-testid="screen-join"');
  });

  it("issues and redeems audience tickets, burns jti once and exposes only public fork fields", async () => {
    const zoo = await client.post("/api/ticket", { audience: "zoo" });
    expect(zoo.status).toBe(200);
    expect(zoo.json.ok).toBe(true);
    expect(zoo.json.audience).toBe("zoo");
    expect(typeof zoo.json.ticket).toBe("string");
    const parts = (zoo.json.ticket as string).split(".");
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "EdDSA", typ: "JWT", kid: "humanchat-1" });
    expect(payload.iss).toBe(worker.origin);
    expect(payload.aud).toBe("zoo");
    expect(payload.sub).toBe(audienceNullifier(worker.ticketKey, "zoo", founderId));
    expect(payload.sub).toMatch(/^[0-9a-f]{64}$/);
    expect(payload.exp - payload.iat).toBe(60);
    expect(typeof payload.jti).toBe("string");
    expect(payload.jti.length).toBeGreaterThan(7);
    expect(zoo.json.expiresAt).toBe(payload.exp * 1000);

    const lping = await client.post("/api/ticket", { audience: "lping" });
    expect(lping.status).toBe(200);
    const lpingPayload = JSON.parse(Buffer.from((lping.json.ticket as string).split(".")[1]!, "base64url").toString("utf8"));
    expect(lpingPayload.sub).toBe(audienceNullifier(worker.ticketKey, "lping", founderId));
    expect(lpingPayload.sub).not.toBe(payload.sub);

    const badAud = await client.post("/api/ticket", { audience: "evil" });
    expect(badAud.status).toBe(400);
    expect(badAud.json.error).toBe("bad_audience");

    const junk = await client.post("/api/ticket/redeem", { ticket: "not-a-ticket" }, { cookie: "" });
    expect(junk.status).toBe(401);
    expect(junk.json.error).toBe("invalid");
    const expired = signTicket(worker.ticketKey, {
      audience: "zoo",
      subject: audienceNullifier(worker.ticketKey, "zoo", founderId),
      issuer: worker.origin,
      now: Date.now() - 120000,
    });
    const expiredRes = await client.post("/api/ticket/redeem", { ticket: expired.ticket }, { cookie: "" });
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.json.error).toBe("invalid");

    const forks = await client.get("/forks.json");
    expect(forks.status).toBe(200);
    expect(Array.isArray(forks.json)).toBe(true);
    expect(forks.json.length).toBeGreaterThanOrEqual(1);
    for (const item of forks.json) {
      expect(Object.keys(item).sort()).toEqual(["commitment", "created", "status"]);
      expect(item.commitment).toMatch(/^[0-9a-f]{64}$/);
      expect(item.created).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(["minted", "live", "delisted"]).toContain(item.status);
    }
    const founderFork = forks.json.find(
      (x: any) => x.commitment === forkCommitment(worker.ticketKey, founderId),
    );
    expect(founderFork).toBeTruthy();
    expect(founderFork.created).toBe(utcDay(Date.now()));
    expect(founderFork.status).toBe("minted");
    const sorted = [...forks.json].sort((a: any, b: any) => a.commitment.localeCompare(b.commitment));
    expect(forks.json).toEqual(sorted);
    for (const secret of [worker.ticketKey, worker.founderCode, founderId, founderName]) {
      expect(forks.text).not.toContain(secret);
    }
  });

  // This previously failed: cfDb.run returned SqlStorageCursor.rowsWritten, which counted
  // table + index rows (2 for INSERT OR IGNORE into jtis with a primary key) while burnJti
  // checked === 1. The product-side burnJti now checks existence in a transaction, so the
  // spec stays as a real passing test.
  it("redeems a valid ticket once and rejects the replay", async () => {
    const issued = await client.post("/api/ticket", { audience: "zoo" });
    expect(issued.status).toBe(200);
    const parts = (issued.json.ticket as string).split(".");
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    const redeem = await client.post("/api/ticket/redeem", { ticket: issued.json.ticket }, { cookie: "" });
    expect(redeem.status).toBe(200);
    expect(redeem.json).toEqual({
      ok: true, audience: "zoo", subject: payload.sub, exp: payload.exp,
    });
    const replay = await client.post("/api/ticket/redeem", { ticket: issued.json.ticket }, { cookie: "" });
    expect(replay.status).toBe(409);
    expect(replay.json.error).toBe("used");
  });

  it("has no test hooks or secrets in the worker bundle or public assets", async () => {
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "humanchat-bundle-"));
    try {
      await execFileAsync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", outDir], {
        cwd: ROOT,
        env: { ...process.env, NO_COLOR: "1", CI: "1" },
        timeout: 60000,
      });
      const bundle = await fs.readFile(path.join(outDir, "index.js"), "utf8");
      const markers = [
        "__HUMANCHAT_TEST", "HUMANCHAT_TEST", "TEST_HOOK", "testHook", "__testHook",
        "x-humanchat-test", "X-Test-Mode", "test_only", "test-only", "/__test",
        "bypassAuth", "skipAuth", "DEV_HOOK",
      ];
      for (const marker of markers) {
        expect(bundle, "bundle marker " + marker).not.toContain(marker);
      }
      expect(bundle).not.toContain(worker.founderCode);
      expect(bundle).not.toContain(worker.ticketKey);
      for (const file of ["index.html", "app.js", "style.css", "favicon.svg"]) {
        const text = await fs.readFile(path.join(ROOT, "public", file), "utf8");
        for (const marker of markers) {
          expect(text, file + " marker " + marker).not.toContain(marker);
        }
        expect(text, file + " secret").not.toContain(worker.ticketKey);
      }
    } finally {
      await fs.rm(outDir, { recursive: true, force: true });
    }
  });
});
