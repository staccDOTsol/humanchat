import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { Ledger } from "../src/index";
import { sha256HexSync } from "../src/tickets";
import { randomB64u, sha256Hex } from "../src/typing";
import {
  joiner, makeStore, makeVouch, registerHuman,
} from "./helpers";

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
    TICKET_KEY: "test-ticket-secret",
  } as any;
}

describe("GET /api/advanced", () => {
  it("returns 401 without a session", async () => {
    const { raw, founderCode } = await makeStore({ disputeSeconds: 100 });
    const ledger = fakeLedger(raw, ledgerEnv(founderCode));
    const res = await ledger.fetch(new Request("https://humanchat.fyi/api/advanced"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "auth" });
  });

  it("returns only the signed-in human's own advanced fields", async () => {
    const { store, raw, founderCode, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const ledger = fakeLedger(raw, ledgerEnv(founderCode));
    const now = Date.now();
    const token = randomB64u(24);
    const tokenHash = sha256HexSync(token);
    const founder = registerHuman(store, {
      founder: true,
      codeHash: founderCodeHash,
      now,
      tokenHash,
      credentialId: "cred-secret-xyz",
      ipKey: "ip-secret-xyz",
      ipPrefix: "10.99.99.0/24",
    });
    store.admitApplicant(founder.humanId, now, false);
    store.processDue(now + 100_001);

    // A voucher code created by the signed-in human that has not been used yet.
    const code = "adv-invite-" + randomB64u(8);
    const codeHash = await sha256Hex(code);
    expect(store.createVouch(founder.humanId, codeHash, Date.now()).ok).toBe(true);

    const res = await ledger.fetch(new Request("https://humanchat.fyi/api/advanced", {
      headers: { cookie: "__Host-hc=" + token },
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.fork).toEqual({
      commitment: store.forkFor(founder.humanId)!.commitment,
      status: "minted",
    });
    expect(body.balance).toBe(store.balance(founder.humanId));
    expect(body.balance).toBe(975);
    expect(body.vouches).toEqual({ created: 1, used: 0, unused: 1, expired: 0 });
    expect(body.slashes).toEqual({ count: 0, rows: [] });
    expect(body.swaps).toEqual({ available: false });
    expect(body.mining).toEqual({
      available: true,
      meatShareDays: store.meatShares(founder.humanId).length,
    });
    expect(body.mining.meatShareDays).toBeGreaterThan(0);
    expect(body.sharedBalance).toEqual({ available: false });

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("cred-secret-xyz");
    expect(serialized).not.toContain("ip-secret-xyz");
    expect(serialized).not.toContain("10.99.99.0/24");
    expect(serialized).not.toContain(code);
    expect(serialized).not.toContain(token);
  });

  it("shows this human's slash count and only slash ledger rows without refs", async () => {
    const { store, raw, founderCode, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const ledger = fakeLedger(raw, ledgerEnv(founderCode));
    const now = Date.now();
    const token = randomB64u(24);
    const tokenHash = sha256HexSync(token);
    const founder = registerHuman(store, { founder: true, codeHash: founderCodeHash, now, tokenHash });
    store.admitApplicant(founder.humanId, now, false);
    store.processDue(now + 100_001);

    const t = Date.now();
    const v = await makeVouch(store, founder.humanId, t, "slash");
    const child = joiner(store, founder.humanId, "", v.codeHash, t, { ipPrefix: "10.71.0.0/24" }).humanId;
    store.processDue(t + 100_001);
    const DAY = 86400000;
    store.processDue(t + 14 * DAY);
    const d = store.flagHuman(founder.humanId, child, t + 14 * DAY + 10) as any;
    expect(d.ok).toBe(true);
    store.resolveDispute(d.disputeId, false, t + 14 * DAY + 11);

    const res = await ledger.fetch(new Request("https://humanchat.fyi/api/advanced", {
      headers: { cookie: "__Host-hc=" + token },
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.slashes.count).toBe(1);
    expect(body.slashes.rows).toHaveLength(1);
    expect(body.slashes.rows[0].kind).toBe("vouch_slash");
    expect(body.slashes.rows[0].delta).toBe(-25);
    expect(typeof body.slashes.rows[0].created_at).toBe("number");
    expect(Object.keys(body.slashes.rows[0]).sort()).toEqual(["created_at", "delta", "kind"]);
    expect(JSON.stringify(body)).not.toContain(child);
    expect(JSON.stringify(body)).not.toContain(v.code);
  });

  it("GET /forks.json returns {forks:[...]} with only public fields and no owner linkage", async () => {
    const { store, raw, founderCode, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const ledger = fakeLedger(raw, ledgerEnv(founderCode));
    const now = Date.UTC(2026, 8, 1, 8, 0, 0);
    const founder = registerHuman(store, { founder: true, codeHash: founderCodeHash, now });
    store.admitApplicant(founder.humanId, now, false);
    store.processDue(now + 100_001);

    const res = await ledger.fetch(new Request("https://humanchat.fyi/forks.json"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["forks"]);
    expect(Array.isArray(body.forks)).toBe(true);
    expect(body.forks).toHaveLength(1);
    expect(Object.keys(body.forks[0]).sort()).toEqual(["commitment", "created", "status"]);
    expect(body.forks[0].commitment).toMatch(/^[0-9a-f]{64}$/);
    expect(body.forks[0].created).toBe("2026-09-01");
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(founder.humanId);
    expect(serialized).not.toContain("Otter");
    expect(serialized).not.toContain("human_id");
  });

  it("landing HTML keeps the exact headline and contains no advanced labels", () => {
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    expect(html).toContain("Humans chat with humans.");
    expect(html).toContain("A vouch puts someone else's standing on the line for you.");
    const lower = html.toLowerCase();
    for (const label of ["fork", "balance", "vouches", "slashes", "swaps", "mining"]) {
      expect(lower).not.toContain(label);
    }
    const visible = lower.replace(/<[^>]*>/g, " ");
    for (const word of ["coin", "miner", "mining", "hash", "block", "token", "wallet", "sol", "usdc", "qwencoin", "x402", "gas", "chain", "crypto", "price"]) {
      expect(visible).not.toMatch(new RegExp("\\b" + word + "\\b"));
    }
    expect(visible).not.toContain("$");
    expect(html).toContain('data-testid="chat-advanced-btn"');
    expect(html).toContain('data-testid="chat-advanced"');
  });
});
