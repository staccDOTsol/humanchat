import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import worker from "../src/index";
import { Ledger } from "../src/index";
import { sha256HexSync, verifyTicket } from "../src/tickets";
import { randomB64u } from "../src/typing";
import { makeStore, makeVouch, registerHuman } from "./helpers";

function fakeLedger(raw: DatabaseSync, env: any) {
  const ctx: any = {
    storage: {
      sql: {
        exec(query: string, ...args: any[]) {
          const q = query.trim().toLowerCase();
          if (/^(select|pragma|with)\b/.test(q)) {
            const rows = raw.prepare(query).all(...args);
            return { toArray: () => rows, rowsWritten: 0 };
          }
          const info = raw.prepare(query).run(...args);
          return { toArray: () => [], rowsWritten: Number(info.changes) };
        },
      },
      transactionSync: <T>(fn: () => T): T => fn(),
      setAlarm: async () => {},
    },
    getWebSockets: () => [],
  };
  return new Ledger(ctx, env);
}

function ledgerEnv(founderCode: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const ticketKey = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  return {
    RP_ID: "humanchat.fyi",
    ORIGIN: "https://humanchat.fyi",
    PROVER_URL: "https://aichat.fyi",
    DISPUTE_SECONDS: "100",
    FOUNDER_STANDING: "1000",
    STANDING_PER_DAY: "3",
    STANDING_CAP: "100",
    VOUCH_STAKE: "25",
    VOUCH_LOCK_DAYS: "14",
    PRESALE_CAP: "100",
    FOUNDER_CODE: founderCode,
    TICKET_KEY: ticketKey,
  } as any;
}

function apiRequest(
  ledger: Ledger,
  path: string,
  opts: { method?: string; cookie?: string; body?: unknown } = {},
): Promise<Response> {
  const method = opts.method ?? (opts.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = {};
  if (opts.cookie) headers.cookie = "__Host-hc=" + opts.cookie;
  if (method === "POST") {
    headers.origin = "https://humanchat.fyi";
    headers["sec-fetch-site"] = "same-origin";
    headers["content-type"] = "application/json";
  }
  return ledger.fetch(
    new Request("https://humanchat.fyi" + path, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
  );
}

async function seedHumans() {
  const { store, raw, founderCode, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
  const now = Date.now();
  const tokenProven = randomB64u(24);
  const founder = registerHuman(store, {
    founder: true,
    codeHash: founderCodeHash,
    now,
    tokenHash: sha256HexSync(tokenProven),
    credentialId: "cred-door-founder",
    ipKey: "ip-door-founder",
    ipPrefix: "10.90.0.0/24",
  });
  store.admitApplicant(founder.humanId, now, false);
  store.processDue(now + 100_001);

  const v = await makeVouch(store, founder.humanId, now, "door");
  const tokenProbation = randomB64u(24);
  const child = registerHuman(store, {
    founder: false,
    codeHash: v.codeHash,
    voucherId: founder.humanId,
    now,
    tokenHash: sha256HexSync(tokenProbation),
    credentialId: "cred-door-child",
    ipKey: "ip-door-child",
    ipPrefix: "10.91.0.0/24",
  });
  store.admitApplicant(child.humanId, now, false);

  return { store, raw, founderCode, now, tokenProven, tokenProbation, founderId: founder.humanId };
}

describe("doors page markup and routes", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

  it("keeps the exact landing headline and adds no doors controls there", () => {
    expect(html).toContain("Humans chat with humans.");
    expect(html).toContain("A vouch puts someone else's standing on the line for you.");
    const landing = html.slice(html.indexOf('id="view-landing"'), html.indexOf('id="view-join"'));
    expect(landing).not.toContain("/doors");
    expect(landing).not.toContain("nav-doors");
    expect(landing).not.toContain("ticket-");
  });

  it("provides the required doors and denied templates", () => {
    for (const id of [
      "doors",
      "ticket-zoo",
      "ticket-lping",
      "ticket-surebets",
      "ticket-hashfun-presale",
      "ticket-output",
      "presale-reserve",
      "presale-cancel",
      "presale-status",
      "doors-error",
      "doors-denied",
    ]) {
      expect(html, `data-testid ${id}`).toContain('data-testid="' + id + '"');
    }
    expect(html).toContain('data-audience="hashfun-presale"');
    expect(html).toContain("These doors open once you are proven.");
    expect(app).toContain('data-testid", "nav-doors"');
    expect(app).toContain('path === "/doors"');
    expect(app).toContain('"/api/ticket"');
    expect(app).toContain('"/api/presale/reserve"');
    expect(app).toContain('"/api/presale/cancel"');
  });

  it("keeps banned words out of the visible doors copy", () => {
    const strip = html.replace(/<[^>]*>/g, " ");
    for (const word of [
      "fork", "coin", "mining", "miner", "hash", "block", "token", "wallet",
      "sol", "usdc", "qwencoin", "x402", "gas", "chain", "crypto", "balance", "price",
    ]) {
      expect(strip, word).not.toMatch(new RegExp("\\b" + word + "\\b", "i"));
    }
    expect(strip).not.toMatch(/hashfun/i);
  });

  it("serves /doors as the SPA shell and rejects non-GET", async () => {
    const env: any = {
      RP_ID: "humanchat.fyi",
      ORIGIN: "https://humanchat.fyi",
      PROVER_URL: "https://aichat.fyi",
      ASSETS: {
        fetch: async (req: Request) => new Response("asset:" + new URL(req.url).pathname + ":" + req.method),
      },
      LEDGER: {
        idFromName: () => "id",
        get: () => ({ fetch: async () => new Response("ledger") }),
      },
    };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
    const res = await worker.fetch(new Request("https://humanchat.fyi/doors"), env, ctx);
    expect(await res.text()).toBe("asset:/index.html:GET");
    const post = await worker.fetch(new Request("https://humanchat.fyi/doors", { method: "POST" }), env, ctx);
    expect(post.status).toBe(405);
  });
});

describe("proven-only ticket and presale API", () => {
  it("refuses tickets and presale actions without a session or for probation", async () => {
    const { raw, founderCode, tokenProbation } = await seedHumans();
    const env = ledgerEnv(founderCode);
    const ledger = fakeLedger(raw, env);

    for (const path of ["/api/ticket", "/api/presale/reserve", "/api/presale/cancel"]) {
      const anon = await apiRequest(ledger, path, { body: path === "/api/ticket" ? { audience: "zoo" } : {} });
      expect(anon.status, path + " without session").toBe(401);
      expect(await anon.json()).toEqual({ ok: false, error: "auth" });

      const probation = await apiRequest(ledger, path, {
        cookie: tokenProbation,
        body: path === "/api/ticket" ? { audience: "zoo" } : {},
      });
      expect(probation.status, path + " as probation").toBe(403);
      expect(await probation.json()).toEqual({ ok: false, error: "proven_only" });
    }
  });

  it("issues signed 60 s passes with per-door subjects and burns a jti once", async () => {
    const { raw, founderCode, tokenProven } = await seedHumans();
    const env = ledgerEnv(founderCode);
    const ledger = fakeLedger(raw, env);

    const zooRes = await apiRequest(ledger, "/api/ticket", { cookie: tokenProven, body: { audience: "zoo" } });
    expect(zooRes.status).toBe(200);
    const zooBody = await zooRes.json();
    expect(zooBody.ok).toBe(true);
    expect(zooBody.audience).toBe("zoo");
    expect(typeof zooBody.ticket).toBe("string");
    const [h, p] = zooBody.ticket.split(".");
    const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    expect(header).toMatchObject({ alg: "EdDSA", typ: "JWT", kid: "humanchat-1" });
    expect(payload).toMatchObject({ iss: "https://humanchat.fyi", aud: "zoo" });
    expect(payload.sub).toMatch(/^[0-9a-f]{64}$/);
    expect(payload.exp - payload.iat).toBe(60);
    expect(typeof payload.jti).toBe("string");
    const verified = verifyTicket(env.TICKET_KEY, zooBody.ticket, {
      issuer: env.ORIGIN,
      now: Date.now(),
    });
    expect(verified.ok).toBe(true);

    const lpingRes = await apiRequest(ledger, "/api/ticket", { cookie: tokenProven, body: { audience: "lping" } });
    expect(lpingRes.status).toBe(200);
    const lpingBody = await lpingRes.json();
    const lpingPayload = JSON.parse(Buffer.from(lpingBody.ticket.split(".")[1], "base64url").toString("utf8"));
    expect(lpingPayload.aud).toBe("lping");
    expect(lpingPayload.sub).not.toBe(payload.sub);
    expect(lpingPayload.jti).not.toBe(payload.jti);

    const bad = await apiRequest(ledger, "/api/ticket", { cookie: tokenProven, body: { audience: "other" } });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ ok: false, error: "bad_audience" });

    const redeem1 = await apiRequest(ledger, "/api/ticket/redeem", { body: { ticket: zooBody.ticket } });
    expect(redeem1.status).toBe(200);
    const redeemBody = await redeem1.json();
    expect(redeemBody).toMatchObject({ ok: true, audience: "zoo", subject: payload.sub });
    const redeem2 = await apiRequest(ledger, "/api/ticket/redeem", { body: { ticket: zooBody.ticket } });
    expect(redeem2.status).toBe(409);
    expect(await redeem2.json()).toEqual({ ok: false, error: "used" });
  });

  it("holds one presale spot per proven human, remembers it in /api/me, and releases it", async () => {
    const { store, raw, founderCode, tokenProven, founderId } = await seedHumans();
    const env = ledgerEnv(founderCode);
    const ledger = fakeLedger(raw, env);

    const reserve = await apiRequest(ledger, "/api/presale/reserve", { cookie: tokenProven, body: {} });
    expect(reserve.status).toBe(200);
    expect(await reserve.json()).toEqual({ ok: true, held: true });
    expect(store.outboxRows().filter((r) => r.kind === "presale_hold" && r.status === "pending")).toHaveLength(1);

    const meHeld = await apiRequest(ledger, "/api/me", { cookie: tokenProven });
    expect(meHeld.status).toBe(200);
    const meHeldBody = await meHeld.json();
    expect(meHeldBody.human.presaleHeld).toBe(true);
    if (founderId) expect(meHeldBody.human.id).toBe(founderId);

    // Reserving again keeps one spot, never a second one.
    const reserveAgain = await apiRequest(ledger, "/api/presale/reserve", { cookie: tokenProven, body: {} });
    expect(reserveAgain.status).toBe(200);
    expect(await reserveAgain.json()).toEqual({ ok: true, held: true });
    expect(store.outboxRows().filter((r) => r.kind === "presale_hold" && r.status === "pending")).toHaveLength(1);

    const cancel = await apiRequest(ledger, "/api/presale/cancel", { cookie: tokenProven, body: {} });
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toEqual({ ok: true, held: false });
    const meFree = await apiRequest(ledger, "/api/me", { cookie: tokenProven });
    expect((await meFree.json()).human.presaleHeld).toBe(false);
  });
});
