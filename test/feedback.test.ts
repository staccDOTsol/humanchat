import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { Ledger } from "../src/index";
import { Store, MAX_PART_BYTES } from "../src/store";
import { rankTournament } from "../src/feed";
import { forkCommitment, sha256HexSync } from "../src/tickets";
import { randomB64u, sha256Hex } from "../src/typing";
import {
  joiner, makeProvenFounder, makeStore, makeVouch, registerHuman,
} from "./helpers";

const DAY = 86400000;
const MIN = 60000;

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

function apiRequest(ledger: Ledger, path: string, opts: { cookie?: string; body?: unknown } = {}) {
  const method = opts.body === undefined ? "GET" : "POST";
  const headers: Record<string, string> = {};
  if (opts.cookie) headers.cookie = "__Host-hc=" + opts.cookie;
  if (method === "POST") {
    headers.origin = "https://humanchat.fyi";
    headers["sec-fetch-site"] = "same-origin";
    headers["content-type"] = "application/json";
  }
  return ledger.fetch(new Request("https://humanchat.fyi" + path, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  }));
}

async function provenWorld() {
  const ctx = await makeStore({ disputeSeconds: 100 });
  const { store, founderCodeHash } = ctx;
  const now = Date.UTC(2026, 9, 1, 12, 0, 0);
  const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
  let t = now + 100_001;
  const children: string[] = [];
  for (let i = 0; i < 3; i++) {
    const v = await makeVouch(store, founder, t, "fw" + i);
    const r = joiner(store, founder, "", v.codeHash, t, { ipPrefix: "10." + (210 + i) + ".0.0/24" });
    children.push(r.humanId);
    store.processDue(t + 100_001);
    t += 11 * MIN;
  }
  return { ...ctx, now, t, founder, children };
}

describe("multi-use invite codes and power", () => {
  it("locks 25 standing per use, rejects unaffordable codes, and computes floor(standing/25)", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 9, 2, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    expect(store.balance(founder)).toBe(1000);
    expect(store.vouchPower(founder)).toBe(40);

    const tooManyHash = await sha256Hex("too-many");
    expect(store.createVouch(founder, tooManyHash, now + 200_000, 41)).toEqual({ ok: false, error: "standing" });

    const codeHash = await sha256Hex("multi-3");
    const created = store.createVouch(founder, codeHash, now + 200_000, 3);
    expect(created.ok).toBe(true);
    expect(store.balance(founder)).toBe(925);
    expect(store.vouchPower(founder)).toBe(37);
    expect(store.ledgerRows(founder).at(-1)).toMatchObject({ delta: -75, kind: "vouch_lock" });

    const badUses = store.createVouch(founder, await sha256Hex("bad-uses"), now + 200_001, 0);
    expect(badUses.ok).toBe(false);
  });

  it("accepts every use as a vouch, stops at max_uses, and returns unused stake on expiry", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 9, 3, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const code = "multi-partial-" + randomB64u(4);
    const codeHash = await sha256Hex(code);
    expect(store.createVouch(founder, codeHash, t, 3).ok).toBe(true);
    expect(store.balance(founder)).toBe(925);
    expect(store.validateCodeHash(codeHash, t + 1)).toEqual({ kind: "vouch", voucherId: founder });

    const first = joiner(store, founder, "", codeHash, t + 1000, { ipPrefix: "10.220.0.0/24" });
    expect(store.validateCodeHash(codeHash, t + 2000)).toEqual({ kind: "vouch", voucherId: founder });
    const second = joiner(store, founder, "", codeHash, t + 12 * MIN, { ipPrefix: "10.221.0.0/24" });
    const third = joiner(store, founder, "", codeHash, t + 24 * MIN, { ipPrefix: "10.222.0.0/24" });
    expect(store.validateCodeHash(codeHash, t + 25 * MIN)).toBeNull();
    expect(store.db.all("SELECT uses_count, max_uses FROM vouch_codes WHERE code_hash = ?", codeHash)[0]).toEqual({
      uses_count: 3, max_uses: 3,
    });
    store.processDue(t + 30 * MIN);
    expect(store.human(first.humanId)!.status).toBe("proven");
    expect(store.human(second.humanId)!.status).toBe("proven");
    expect(store.human(third.humanId)!.status).toBe("proven");
    expect(store.forkFor(first.humanId)).not.toBeNull();
    expect(store.forkFor(second.humanId)).not.toBeNull();
    expect(store.forkFor(third.humanId)).not.toBeNull();

    // Partial expiry: one of three uses consumed, two unused returned.
    const store2 = await makeStore({ disputeSeconds: 100 });
    const f2 = await makeProvenFounder(store2.store, store2.founderCodeHash, now, 100_000);
    const code2 = await sha256Hex("partial-expire");
    expect(store2.store.createVouch(f2, code2, t, 3).ok).toBe(true);
    joiner(store2.store, f2, "", code2, t + 1000, { ipPrefix: "10.230.0.0/24" });
    expect(store2.store.balance(f2)).toBe(925);
    store2.store.processDue(t + DAY + 1);
    expect(store2.store.validateCodeHash(code2, t + DAY + 2)).toBeNull();
    expect(store2.store.balance(f2)).toBe(975); // 50 unused returned, 25 still locked
    expect(store2.store.ledgerRows(f2).at(-1)).toMatchObject({ delta: 50, kind: "vouch_expire" });
    store2.store.processDue(t + 1000 + 14 * DAY);
    expect(store2.store.balance(f2)).toBe(1000);
    expect(store2.store.ledgerRows(f2).at(-1)).toMatchObject({ delta: 25, kind: "vouch_unlock" });
  });

  it("returns unused stake proportionally when a partially used code is cancelled", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 9, 4, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const codeHash = await sha256Hex("partial-cancel");
    expect(store.createVouch(founder, codeHash, t, 4).ok).toBe(true);
    joiner(store, founder, "", codeHash, t + 1000, { ipPrefix: "10.231.0.0/24" });
    expect(store.balance(founder)).toBe(900);
    // Removing the voucher cancels unused uses of their codes (3 * 25 returned).
    store.removeHuman(founder, t + 2000);
    expect(store.balance(founder)).toBe(975);
    expect(store.ledgerRows(founder).at(-1)).toMatchObject({ delta: 75, kind: "vouch_cancel" });
  });
});

describe("any MIME posts and engagement", () => {
  it("accepts several arbitrary MIME parts and keeps size caps", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 9, 5, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const res = store.addPost(founder, "", null, t, [
      { mime: "text/plain", content: "hello" },
      { mime: "application/json", content: '{"a":1}' },
      { mime: "application/pdf", content: "JVBERi0=" },
      { mime: "application/x-custom-thing", content: "aGVsbG8=" },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.post.parts.map((p) => p.mime)).toEqual([
      "text/plain", "application/json", "application/pdf", "application/x-custom-thing",
    ]);
    expect(res.post.text).toBe("hello");

    const oversized = store.addPost(founder, "", null, t + 1, [
      { mime: "application/octet-stream", content: "x".repeat(MAX_PART_BYTES + 1) },
    ]);
    expect(oversized).toEqual({ ok: false, reason: "part_size" });

    const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    expect(app).not.toContain("FEED_ALLOWED_MIMES");
    expect(app).not.toContain("isAllowedFeedMime");
    expect(app).toContain("feed-part-video");
    expect(app).toContain("feed-part-pdf");
    expect(app).toContain("feed-part-mime");
    expect(app).toContain("feed-part-download");
    const fileInput = html.slice(html.indexOf('id="feed-files"'), html.indexOf(">", html.indexOf('id="feed-files"')));
    expect(fileInput).not.toContain("accept=");
  });

  it("supports reply, repost, quote, like count and toggle while signed-out can only read", async () => {
    const { store, raw, founderCode, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const ledger = fakeLedger(raw, ledgerEnv(founderCode));
    const now = Date.now() - 500_000;
    const founder = registerHuman(store, { founder: true, codeHash: founderCodeHash, now });
    store.admitApplicant(founder.humanId, now, false);
    store.processDue(now + 100_001);
    const t = now + 100_001;
    const tokenA = randomB64u(24);
    const tokenB = randomB64u(24);
    const v = await makeVouch(store, founder.humanId, t, "eng");
    const a = registerHuman(store, {
      codeHash: v.codeHash, voucherId: founder.humanId, now: t, tokenHash: sha256HexSync(tokenA),
      ipPrefix: "10.240.0.0/24", ipKey: "ip-eng-a",
    });
    store.admitApplicant(a.humanId, t, false);
    store.processDue(t + 100_001);
    const t2 = t + 11 * MIN;
    const v2 = await makeVouch(store, founder.humanId, t2, "eng2");
    const b = registerHuman(store, {
      codeHash: v2.codeHash, voucherId: founder.humanId, now: t2, tokenHash: sha256HexSync(tokenB),
      ipPrefix: "10.241.0.0/24", ipKey: "ip-eng-b",
    });
    store.admitApplicant(b.humanId, t2, false);
    store.processDue(t2 + 100_001);

    const postRes = await apiRequest(ledger, "/api/posts", { cookie: tokenA, body: { text: "original" } });
    expect(postRes.status).toBe(200);
    const postId = (await postRes.json()).post.id;

    const reply = await apiRequest(ledger, "/api/posts", { cookie: tokenB, body: { text: "reply", parentId: postId } });
    expect(reply.status).toBe(200);
    const repost = await apiRequest(ledger, "/api/posts", { cookie: tokenB, body: { repostOf: postId } });
    expect(repost.status).toBe(200);
    expect((await repost.json()).post.repostOf).toBe(postId);
    const quote = await apiRequest(ledger, "/api/posts", {
      cookie: tokenB,
      body: { text: "my quote", quoteOf: postId, parts: [{ mime: "text/plain", content: "my quote" }, { mime: "image/png", content: "iVBORw0KGgo=" }] },
    });
    expect(quote.status).toBe(200);
    const quoteBody = await quote.json();
    expect(quoteBody.post.quoteOf).toBe(postId);

    const like1 = await apiRequest(ledger, "/api/like", { cookie: tokenB, body: { postId } });
    expect(await like1.json()).toEqual({ ok: true, liked: true, likes: 1 });
    const like2 = await apiRequest(ledger, "/api/like", { cookie: tokenA, body: { postId } });
    expect(await like2.json()).toEqual({ ok: true, liked: true, likes: 2 });

    const guestFeed = await apiRequest(ledger, "/api/feed");
    expect(guestFeed.status).toBe(200);
    const guestBody = await guestFeed.json();
    const guestPost = guestBody.posts.find((p: any) => p.id === postId);
    expect(guestPost.likes).toBe(2);
    expect(guestPost.liked).toBe(false);
    expect(guestPost.replies.map((r: any) => r.text)).toContain("reply");
    expect(guestPost.repostCount).toBe(1);
    expect(guestPost.quotes).toBe(1);
    const guestRepost = guestBody.posts.find((p: any) => p.repostOf === postId);
    expect(guestRepost).toBeTruthy();
    expect(guestRepost.repost.text).toBe("original");
    const guestQuote = guestBody.posts.find((p: any) => p.quoteOf === postId);
    expect(guestQuote).toBeTruthy();
    expect(guestQuote.parts.map((p: any) => p.mime)).toEqual(["text/plain", "image/png"]);

    const guestLike = await apiRequest(ledger, "/api/like", { body: { postId } });
    expect(guestLike.status).toBe(401);
    const guestPostAttempt = await apiRequest(ledger, "/api/posts", { body: { text: "guest" } });
    expect(guestPostAttempt.status).toBe(401);

    const unlike = await apiRequest(ledger, "/api/like", { cookie: tokenB, body: { postId } });
    expect(await unlike.json()).toEqual({ ok: true, liked: false, likes: 1 });

    const signedFeed = await apiRequest(ledger, "/api/feed", { cookie: tokenA });
    const signedPost = (await signedFeed.json()).posts.find((p: any) => p.id === postId);
    expect(signedPost.liked).toBe(true);
    expect(signedPost.likes).toBe(1);
  });
});

describe("tournament ranking with chess tie-breaks", () => {
  it("orders by standing, vouches received from proven humans, earlier proven time, then stable id", () => {
    const ranked = rankTournament([
      { id: "nob", name: "No voucher", standing: 100, vouchesReceived: 0, provenAt: 50 },
      { id: "late", name: "Late", standing: 100, vouchesReceived: 1, provenAt: 200 },
      { id: "early", name: "Early", standing: 100, vouchesReceived: 1, provenAt: 100 },
      { id: "b", name: "Bee", standing: 100, vouchesReceived: 1, provenAt: 100 },
      { id: "a", name: "Ay", standing: 100, vouchesReceived: 1, provenAt: 100 },
      { id: "high", name: "High", standing: 200, vouchesReceived: 0, provenAt: 300 },
    ]);
    expect(ranked.map((p) => p.id)).toEqual(["high", "a", "b", "early", "late", "nob"]);
    expect(ranked.map((p) => p.rank)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(ranked[0].tieBreaks).toEqual({
      standing: 200, vouchesReceived: 0, provenAt: 300, id: "high",
    });
    expect(ranked[0].power).toBe(8);
  });

  it("builds the proven-human table and recomputes as standing and vouches change", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 9, 7, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const v = await makeVouch(store, founder, t, "tr");
    const childA = joiner(store, founder, "", v.codeHash, t, { ipPrefix: "10.250.0.0/24" }).humanId;
    store.processDue(t + 100_001);
    const t2 = t + 11 * MIN;
    const v2 = await makeVouch(store, founder, t2, "tr2");
    const childB = joiner(store, founder, "", v2.codeHash, t2, { ipPrefix: "10.251.0.0/24" }).humanId;
    store.processDue(t2 + 100_001);

    // Give A and B the same standing. Both received a vouch from the proven founder.
    store.credit(childA, 100, "test_standing", null, t2 + 200_000);
    store.credit(childB, 100, "test_standing", null, t2 + 200_000);
    const table = store.tournament();
    expect(table.map((p) => p.id)).toEqual([founder, childA, childB]);
    expect(table.map((p) => p.rank)).toEqual([1, 2, 3]);
    expect(table[0].power).toBe(store.vouchPower(founder));
    expect(table[1].tieBreaks.vouchesReceived).toBe(1);
    expect(table[1].tieBreaks.provenAt).toBeLessThan(table[2].tieBreaks.provenAt!);

    // Feed posts carry the author's rank, standing, and tie-break values.
    const postA = store.addPost(childA, "from A", null, t2 + 300_000);
    const postB = store.addPost(childB, "from B", null, t2 + 300_001);
    expect(postA.ok && postB.ok).toBe(true);
    const feedBefore = store.feed(founder, 200, t2 + 301_000);
    const feedA = feedBefore.find((p) => p.author === childA)!;
    const feedB = feedBefore.find((p) => p.author === childB)!;
    expect(feedA.rank).toBe(2);
    expect(feedA.standing).toBe(100);
    expect(feedA.tieBreaks.vouchesReceived).toBe(1);
    expect(feedB.rank).toBe(3);

    // Changing standing recomputes rank automatically on the next read.
    store.credit(childB, 500, "test_standing", null, t2 + 302_000);
    const tableAfter = store.tournament();
    const bRow = tableAfter.find((p) => p.id === childB)!;
    expect(bRow.rank).toBe(2);
    expect(store.tournament().find((p) => p.id === childB)!.rank).toBe(2);
    const feedAfter = store.feed(founder, 200, t2 + 303_000);
    expect(feedAfter.find((p) => p.author === childB)!.rank).toBe(2);
    expect(feedAfter.find((p) => p.author === childB)!.standing).toBe(600);
    expect(store.tournamentRank(childB).rank).toBe(2);
    expect(store.tournamentRank(childB).tieBreaks.standing).toBe(600);
  });

  it("includes admitted probation humans and excludes removed humans and radio", async () => {
    const { store, raw, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 9, 8, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const v = await makeVouch(store, founder, t, "prob");
    const prob = joiner(store, founder, "", v.codeHash, t, { ipPrefix: "10.252.0.0/24" }).humanId;
    expect(store.human(prob)!.status).toBe("probation");
    raw.prepare("INSERT INTO humans(id, name, status, join_code_hash, ip_prefix, created_at) VALUES (?, ?, 'removed', 'x', '', ?)")
      .run("removed-player", "Removed Player", t);
    const ids = store.tournament().map((p) => p.id);
    expect(ids).toContain(founder);
    expect(ids).toContain(prob);
    expect(ids).not.toContain("removed-player");
    expect(ids).not.toContain("radio");
    expect(store.tournamentRank(prob).rank).not.toBeNull();
  });
});

describe("fork backfill for proven humans", () => {
  it("mints fork rows on startup and when advanced or forks.json is read", async () => {
    const ctx = await makeStore({ disputeSeconds: 100 });
    const { store, raw, founderCodeHash, forkSecret } = ctx;
    const now = Date.UTC(2026, 9, 9, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    raw.prepare("DELETE FROM forks WHERE human_id = ?").run(founder);

    // A proven human created before fork minting, with no fork row.
    raw.prepare(
      `INSERT INTO humans(id, name, status, voucher_id, join_code_hash, ip_prefix, created_at, admitted_at, proven_at)
       VALUES (?, ?, 'proven', NULL, 'old', '10.253.0.0/24', ?, ?, ?)`,
    ).run("old-proven", "Old Proven 001", now - 10 * DAY, now - 9 * DAY, now - 8 * DAY);
    expect(raw.prepare("SELECT id FROM forks WHERE human_id = ?").all("old-proven")).toHaveLength(0);

    // Reading advanced / forks.json backfills both, including the founder.
    const advanced = store.advancedFor(founder, now + 200_000);
    expect(advanced.fork).toEqual({ commitment: forkCommitment(forkSecret, founder), status: "minted" });
    const list = store.forksList();
    expect(list.some((f) => f.commitment === forkCommitment(forkSecret, founder))).toBe(true);
    expect(list.some((f) => f.commitment === forkCommitment(forkSecret, "old-proven"))).toBe(true);
    expect(raw.prepare("SELECT created FROM forks WHERE human_id = ?").get(founder)).toEqual({ created: store.human(founder)!.proven_at });
    expect(raw.prepare("SELECT created FROM forks WHERE human_id = ?").get("old-proven")).toEqual({ created: now - 8 * DAY });
    expect(JSON.stringify(advanced)).not.toContain(forkSecret);
    expect(JSON.stringify(list)).not.toContain(forkSecret);

    // Startup migration backfills proven humans lacking a fork in an existing database.
    raw.prepare(
      `INSERT INTO humans(id, name, status, voucher_id, join_code_hash, ip_prefix, created_at, admitted_at, proven_at)
       VALUES (?, ?, 'proven', NULL, 'old2', '10.254.0.0/24', ?, ?, ?)`,
    ).run("pre-startup", "Pre Startup 002", now - 5 * DAY, now - 4 * DAY, now - 3 * DAY);
    const reopened = new Store(ctx.db, {
      disputeSeconds: 100,
      founderCodeHash,
      founderStanding: 1000,
      vouchStake: 25,
      vouchLockDays: 14,
      forkSecret,
    });
    expect(reopened.forkFor("pre-startup")!.commitment).toBe(forkCommitment(forkSecret, "pre-startup"));
    expect(reopened.forkFor("pre-startup")!.created).toBe(now - 3 * DAY);
  });

  it("forks.json lists the commitment for a founder without a pre-existing row", async () => {
    const { store, raw, founderCode, founderCodeHash, forkSecret } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 9, 10, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    raw.prepare("DELETE FROM forks WHERE human_id = ?").run(founder);
    const ledger = fakeLedger(raw, ledgerEnv(founderCode));
    const res = await ledger.fetch(new Request("https://humanchat.fyi/forks.json"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.forks.some((f: any) => f.commitment === forkCommitment(forkSecret, founder))).toBe(true);
    expect(JSON.stringify(body)).not.toContain(forkSecret);
  });
});
