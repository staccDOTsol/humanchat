import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Store, StoreError, MAX_PART_BYTES } from "../src/store";
import { Ledger } from "../src/index";
import { forkCommitment, sha256HexSync } from "../src/tickets";
import { randomB64u, sha256Hex } from "../src/typing";
import {
  joiner, makeProvenFounder, makeStore, makeVouch, nodeDb, registerHuman,
} from "./helpers";

const DAY = 86400000;
const MIN = 60000;

function fakeLedger(raw: DatabaseSync, founderCode: string) {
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
  const env: any = {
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
  };
  return new Ledger(ctx, env);
}

describe("multi-use invite codes, stake, replay and power", () => {
  it("redeems up to max_uses and rejects replay after the last use", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 10, 1, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const codeHash = await sha256Hex("multi-use-" + randomB64u(4));
    const made = store.createVouch(founder, codeHash, t, 3);
    expect(made.ok).toBe(true);
    expect(store.balance(founder)).toBe(925);
    expect(store.vouchPower(founder)).toBe(37); // floor(925 / 25)

    const v = { code: "", codeHash };
    const a = joiner(store, founder, "", v.codeHash, t + 1000, { ipPrefix: "10.1.0.0/24" });
    expect(store.validateCodeHash(codeHash, t + 2000)).toEqual({ kind: "vouch", voucherId: founder });
    const b = joiner(store, founder, "", v.codeHash, t + 12 * MIN, { ipPrefix: "10.2.0.0/24" });
    expect(store.validateCodeHash(codeHash, t + 13 * MIN)).toEqual({ kind: "vouch", voucherId: founder });
    const c = joiner(store, founder, "", v.codeHash, t + 24 * MIN, { ipPrefix: "10.3.0.0/24" });
    expect(store.validateCodeHash(codeHash, t + 25 * MIN)).toBeNull();
    const row = store.db.all<{ max_uses: number; uses_count: number; used_by: string; used_at: number | null }>(
      "SELECT max_uses, uses_count, used_by, used_at FROM vouch_codes WHERE code_hash = ?", codeHash,
    )[0];
    expect(row.max_uses).toBe(3);
    expect(row.uses_count).toBe(3);
    expect(row.used_by).toBe(c.humanId);
    expect(row.used_at).not.toBeNull();
    expect(() => joiner(store, founder, "", v.codeHash, t + 26 * MIN, { ipPrefix: "10.4.0.0/24" })).toThrow(StoreError);
    expect([a, b, c].every((x) => store.human(x.humanId)!.status === "probation")).toBe(true);

    // Partial use still counts as unused (redeemable), not fully used.
    const { store: s2, founderCodeHash: fh2 } = await makeStore({ disputeSeconds: 100 });
    const f2 = await makeProvenFounder(s2, fh2, now, 100_000);
    const partialHash = await sha256Hex("partial-" + randomB64u(4));
    expect(s2.createVouch(f2, partialHash, t, 3).ok).toBe(true);
    joiner(s2, f2, "", partialHash, t + 1000, { ipPrefix: "10.5.0.0/24" });
    const adv = s2.advancedFor(f2, t + 2000);
    expect(adv.vouches).toEqual({ created: 1, used: 0, unused: 1, expired: 0 });
  });

  it("locks N * 25 at creation and refunds only unused uses on expiry, unlocking per redemption", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 10, 2, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    expect(store.vouchPower(founder)).toBe(40); // floor(1000 / 25)
    const codeHash = await sha256Hex("stake-" + randomB64u(4));
    const made = store.createVouch(founder, codeHash, t, 3);
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(store.balance(founder)).toBe(925);
    expect(store.ledgerRows(founder).at(-1)).toMatchObject({ delta: -75, kind: "vouch_lock" });
    // Cannot afford a 40-use code while the 3-use code is locked.
    expect(store.createVouch(founder, await sha256Hex("expensive"), t + 1, 60)).toEqual({ ok: false, error: "standing" });

    const admittedAt = t + 1000;
    joiner(store, founder, "", codeHash, admittedAt, { ipPrefix: "10.6.0.0/24" });
    store.processDue(t + DAY + 1);
    expect(store.balance(founder)).toBe(975); // 50 returned for the 2 unused uses
    expect(store.ledgerRows(founder).at(-1)).toMatchObject({ delta: 50, kind: "vouch_expire" });
    expect(store.validateCodeHash(codeHash, t + DAY + 2)).toBeNull();
    store.processDue(admittedAt + 14 * DAY - 1);
    expect(store.balance(founder)).toBe(975);
    store.processDue(admittedAt + 14 * DAY);
    expect(store.balance(founder)).toBe(1000);
    expect(store.ledgerRows(founder).at(-1)).toMatchObject({ delta: 25, kind: "vouch_unlock" });
  });

  it("slashes only one use's stake when one redeemed human is removed", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 10, 3, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const codeHash = await sha256Hex("slash-one-" + randomB64u(4));
    expect(store.createVouch(founder, codeHash, t, 3).ok).toBe(true);
    const a = joiner(store, founder, "", codeHash, t + 1000, { ipPrefix: "10.7.0.0/24" }).humanId;
    const b = joiner(store, founder, "", codeHash, t + 12 * MIN, { ipPrefix: "10.8.0.0/24" }).humanId;
    // Remove only A while the code still has a use left.
    store.openDispute(a, null, "test", t + 13 * MIN);
    const d = store.openDisputeFor(a)!;
    store.resolveDispute(d.id, false, t + 13 * MIN + 1);
    expect(store.human(a)!.status).toBe("removed");
    expect(store.balance(founder)).toBe(925); // still 3 * 25 locked; A's 25 is lost, B and one use remain
    expect(store.validateCodeHash(codeHash, t + 14 * MIN)).toEqual({ kind: "vouch", voucherId: founder });
    expect(store.human(b)!.status).toBe("probation");
  });

  it("legacy used_at rows migrate to uses_count=1 and cannot be replayed", async () => {
    const { db, raw } = nodeDb();
    raw.exec(`CREATE TABLE vouch_codes (
      code_hash TEXT PRIMARY KEY,
      voucher_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      used_by TEXT,
      lock_state TEXT NOT NULL DEFAULT 'locked'
    )`);
    const now = Date.UTC(2026, 10, 4, 12, 0, 0);
    raw.prepare("INSERT INTO vouch_codes(code_hash, voucher_id, created_at, expires_at, used_at, used_by, lock_state) VALUES (?, ?, ?, ?, ?, ?, 'locked')")
      .run("legacy-used-hash", "old-voucher", now - 1000, now + DAY, now - 500, "old-human");
    const store = new Store(db, {
      disputeSeconds: 100,
      founderCodeHash: "",
      vouchStake: 25,
      vouchLockDays: 14,
      forkSecret: "test-ticket-secret",
    });
    const row = raw.prepare("SELECT max_uses, uses_count FROM vouch_codes WHERE code_hash = ?").get("legacy-used-hash") as any;
    expect(row).toEqual({ max_uses: 1, uses_count: 1 });
    expect(store.validateCodeHash("legacy-used-hash", now)).toBeNull();
    expect(() => registerHuman(store, {
      codeHash: "legacy-used-hash", voucherId: "old-voucher", now, ipPrefix: "10.9.0.0/24",
    })).toThrow(StoreError);
  });

  it("rejects invalid uses values at the API and store boundary", async () => {
    const { store, raw, founderCode, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.now() - 200_000;
    const founder = registerHuman(store, { founder: true, codeHash: founderCodeHash, now });
    store.admitApplicant(founder.humanId, now, false);
    store.processDue(now + 100_001);
    const ledger = fakeLedger(raw, founderCode);
    const token = randomB64u(24);
    store.createSession(founder.humanId, sha256HexSync(token), Date.now());
    const request = (body: any) => ledger.fetch(new Request("https://humanchat.fyi/api/vouch", {
      method: "POST",
      headers: {
        origin: "https://humanchat.fyi", "sec-fetch-site": "same-origin",
        cookie: "__Host-hc=" + token, "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }));
    for (const uses of [0, -1, 1.5, 1000001, "nope"]) {
      const res = await request({ uses });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "uses" });
    }
    expect(store.createVouch(founder.humanId, await sha256Hex("bad"), now + 100_002, 0).ok).toBe(false);
    expect(store.createVouch(founder.humanId, await sha256Hex("bad2"), now + 100_002, 1000001).ok).toBe(false);
  });
});

describe("arbitrary MIME posts and reply/repost/quote", () => {
  it("accepts arbitrary trimmed MIME strings, keeps limits, and rejects empty or non-string MIME", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 10, 5, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const res = store.addPost(founder, "", null, t, [
      { mime: "  text/plain; charset=utf-8  ", content: "hello" },
      { mime: "application/x-weird+thing", content: "d2VpcmQ=" },
      { mime: "image/a b c", content: "eA==" },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.post.parts.map((p) => p.mime)).toEqual([
      "text/plain; charset=utf-8", "application/x-weird+thing", "image/a b c",
    ]);
    expect(res.post.text).toBe("hello");
    expect(store.addPost(founder, "", null, t + 1, [{ mime: "   ", content: "x" }])).toEqual({ ok: false, reason: "bad_mime" });
    expect(store.addPost(founder, "", null, t + 1, [{ mime: 12, content: "x" }])).toEqual({ ok: false, reason: "bad_mime" });
    expect(store.addPost(founder, "", null, t + 1, [{ mime: "a".repeat(256), content: "x" }])).toEqual({ ok: false, reason: "bad_mime" });
    expect(store.addPost(founder, "", null, t + 1, [{ mime: "application/octet-stream", content: "x".repeat(MAX_PART_BYTES + 1) }]))
      .toEqual({ ok: false, reason: "part_size" });
    const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    expect(app).not.toContain("FEED_ALLOWED_MIMES");
    expect(app).not.toContain("isAllowedFeedMime");
    expect(app).toContain("application/octet-stream");
    expect(app).toContain("feed-part-download");
    const inputTag = html.slice(html.indexOf('id="feed-files"'), html.indexOf(">", html.indexOf('id="feed-files"')));
    expect(inputTag).not.toContain("accept=");
    expect(html.toLowerCase()).not.toContain("ordinal");
    expect(html.toLowerCase()).not.toContain("inscription");
  });

  it("repost and quote persist references, show the original, and fail for missing/removed posts", async () => {
    const { store, raw, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 10, 6, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const v = await makeVouch(store, founder, t, "social");
    const child = joiner(store, founder, "", v.codeHash, t, { ipPrefix: "10.10.0.0/24" }).humanId;
    const orig = store.addPost(founder, "original text", null, t + 1000);
    expect(orig.ok).toBe(true);
    if (!orig.ok) return;

    const rep = store.addPost(child, "", null, t + 2000, undefined, { repostOf: orig.post.id });
    expect(rep.ok).toBe(true);
    if (!rep.ok) return;
    expect(rep.post.repostOf).toBe(orig.post.id);
    expect(rep.post.quoteOf).toBeNull();
    expect(rep.post.parentId).toBeNull();

    const quoted = store.addPost(child, "my take", null, t + 3000, undefined, { quoteOf: orig.post.id });
    expect(quoted.ok).toBe(true);
    if (!quoted.ok) return;
    expect(quoted.post.quoteOf).toBe(orig.post.id);
    expect(quoted.post.repostOf).toBeNull();
    expect(quoted.post.text).toBe("my take");

    const feed = store.feed(child, 200, t + 4000);
    const repPost = feed.find((p) => p.id === rep.post.id)!;
    const quotePost = feed.find((p) => p.id === quoted.post.id)!;
    expect(repPost.repostOf).toBe(orig.post.id);
    expect(repPost.repost).toMatchObject({ id: orig.post.id, name: store.human(founder)!.name, text: "original text" });
    expect(repPost.repost!.parts[0]).toMatchObject({ mime: "text/plain", content: "original text" });
    expect(quotePost.quoteOf).toBe(orig.post.id);
    expect(quotePost.quote).toMatchObject({ id: orig.post.id, text: "original text" });
    expect(quotePost.source).toMatchObject({ id: orig.post.id, text: "original text" });

    expect(store.addPost(child, "", null, t + 5000, undefined, { repostOf: 999999 }).ok).toBe(false);
    expect(store.addPost(child, "x", null, t + 5000, undefined, { quoteOf: 999999 }).ok).toBe(false);
    expect(store.addPost(child, "x", null, t + 5000, undefined, { quoteOf: orig.post.id, repostOf: orig.post.id }).ok).toBe(false);
    expect(store.addPost(child, "", null, t + 5000, undefined, { quoteOf: orig.post.id }).ok).toBe(false);

    raw.prepare("UPDATE humans SET status = 'removed' WHERE id = ?").run(founder);
    expect(store.addPost(child, "", null, t + 6000, undefined, { repostOf: orig.post.id }).ok).toBe(false);
    expect(store.addPost(child, "late", null, t + 6000, undefined, { quoteOf: orig.post.id }).ok).toBe(false);
  });

  it("keeps a filename on unknown MIME parts and renders them as labeled downloads", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 10, 6, 13, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const made = store.addPost(founder, "", null, t, [
      { mime: "application/x-custom+bin", content: "aGVsbG8=", name: "report.bin" },
      { mime: "application/octet-stream", content: "eA==", filename: "raw.dat" },
    ]);
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.post.parts[0]).toMatchObject({ mime: "application/x-custom+bin", name: "report.bin" });
    expect(made.post.parts[1]).toMatchObject({ mime: "application/octet-stream", name: "raw.dat" });
    const feed = store.feed(founder, 200, t + 1);
    const posted = feed.find((p) => p.id === made.post.id)!;
    expect(posted.parts[0].name).toBe("report.bin");
    const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    expect(app).toContain("feed-part-filename");
    expect(app).toContain("part.name");
    expect(app).toContain("feed-part-video");
  });

  it("keeps the pinned FullStacc Radio post first in the feed", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 10, 7, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    store.addPost(founder, "hello feed", null, t);
    const feed = store.feed(founder, 200, t + 1);
    expect(feed[0].author).toBe("radio");
    expect(feed[0].text).toBe("https://fullstacc.fun/stream");
  });
});

describe("standing rank, power and probation forks", () => {
  it("computes competition standing rank with ties and returns it from /api/me", async () => {
    const { store, raw, founderCode, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.now() - 3_600_000;
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;

    const codeHash = await sha256Hex("rank-code-" + randomB64u(4));
    expect(store.createVouch(founder, codeHash, t, 3).ok).toBe(true);
    const tokenA = randomB64u(24);
    const a = registerHuman(store, {
      codeHash, voucherId: founder, now: t + 1000, ipPrefix: "10.11.0.0/24",
      tokenHash: sha256HexSync(tokenA), ipKey: "ip-rank-a",
    });
    store.admitApplicant(a.humanId, t + 1000, false);
    const b = joiner(store, founder, "", codeHash, t + 12 * MIN, { ipPrefix: "10.12.0.0/24" }).humanId;
    const c = joiner(store, founder, "", codeHash, t + 24 * MIN, { ipPrefix: "10.13.0.0/24" }).humanId;
    expect(store.human(a.humanId)!.status).toBe("probation");
    expect(store.human(b)!.status).toBe("probation");
    expect(store.human(c)!.status).toBe("probation");
    store.credit(a.humanId, 50, "test_standing", null, t + 25 * MIN);
    store.credit(b, 50, "test_standing", null, t + 25 * MIN);
    store.credit(c, 10, "test_standing", null, t + 25 * MIN);

    expect(store.standingRank(founder)).toBe(1);
    expect(store.standingRank(a.humanId)).toBe(2);
    expect(store.standingRank(b)).toBe(2);
    expect(store.standingRank(c)).toBe(4);

    // Removed humans do not count toward the table.
    raw.prepare("INSERT INTO humans(id, name, status, join_code_hash, ip_prefix, created_at) VALUES (?, ?, 'removed', 'x', '', ?)")
      .run("removed-rich", "Removed Rich", t);
    store.credit("removed-rich", 5000, "test_standing", null, t);
    expect(store.standingRank(a.humanId)).toBe(2);

    const ledger = fakeLedger(raw, founderCode);
    const res = await ledger.fetch(new Request("https://humanchat.fyi/api/me", {
      headers: { cookie: "__Host-hc=" + tokenA },
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.human.standing).toBe(50);
    expect(body.human.standingRank).toBe(2);
    expect(body.human.power).toBe(2);
  });

  it("backfills a missing fork for a proven human without claiming one for probation", async () => {
    const { store, raw, founderCodeHash, forkSecret } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 10, 9, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const v = await makeVouch(store, founder, t, "probation-fork");
    const child = joiner(store, founder, "", v.codeHash, t, { ipPrefix: "10.14.0.0/24" }).humanId;
    expect(store.human(child)!.status).toBe("probation");
    expect(store.forkFor(child)).toBeNull();
    expect(store.advancedFor(child, t + 1000).fork).toBeNull();

    // Simulate a legacy proven row with no fork; advancedFor repairs it.
    store.processDue(t + 100_001);
    expect(store.human(child)!.status).toBe("proven");
    raw.prepare("DELETE FROM forks WHERE human_id = ?").run(child);
    const adv = store.advancedFor(child, t + 200_000);
    expect(adv.fork).toEqual({ commitment: forkCommitment(forkSecret, child), status: "minted" });
    expect(raw.prepare("SELECT status FROM forks WHERE human_id = ?").get(child)).toEqual({ status: "minted" });
    expect(raw.prepare("SELECT created FROM forks WHERE human_id = ?").get(child)).toEqual({ created: t + 100_001 });

    // Constructor backfill handles existing proven humans too.
    raw.prepare(
      `INSERT INTO humans(id, name, status, join_code_hash, ip_prefix, created_at, admitted_at, proven_at)
       VALUES (?, ?, 'proven', 'old', '', ?, ?, ?)`,
    ).run("legacy-proven", "Legacy Proven", t - 5000, t - 4000, t - 3000);
    expect(raw.prepare("SELECT id FROM forks WHERE human_id = ?").all("legacy-proven")).toHaveLength(0);
    const reopened = new Store(store.db, {
      disputeSeconds: 100,
      founderCodeHash,
      vouchStake: 25,
      vouchLockDays: 14,
      forkSecret,
    });
    expect(reopened.forkFor("legacy-proven")).toEqual({
      commitment: forkCommitment(forkSecret, "legacy-proven"),
      status: "minted",
      created: t - 3000,
    });

    // Removed humans stay delisted and are not given a new live fork.
    store.openDispute(child, null, "test", t + 300_000);
    const d = store.openDisputeFor(child)!;
    store.resolveDispute(d.id, false, t + 300_001);
    expect(store.forkFor(child)!.status).toBe("delisted");
    raw.prepare("DELETE FROM forks WHERE human_id = ?").run(child);
    const reopened2 = new Store(store.db, {
      disputeSeconds: 100,
      founderCodeHash,
      vouchStake: 25,
      vouchLockDays: 14,
      forkSecret,
    });
    expect(reopened2.forkFor(child)).toBeNull();
    expect(reopened2.advancedFor(child, t + 400_000).fork).toBeNull();
  });
});
