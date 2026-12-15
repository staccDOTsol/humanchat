import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { authorRankStats, rankByDegree, rankFeed, vouchDegrees, weightedLevel, type AuthorRankStats } from "../src/feed";
import { Ledger } from "../src/index";
import { sha256HexSync } from "../src/tickets";
import { randomB64u } from "../src/typing";
import { makeProvenFounder, makeStore, makeVouch, registerHuman } from "./helpers";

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

const TREE = [
  { id: "founder", voucher_id: null },
  { id: "you", voucher_id: "founder" },
  { id: "vouchee", voucher_id: "you" },
  { id: "sibling", voucher_id: "founder" },
  { id: "grandchild", voucher_id: "vouchee" },
  { id: "unrelated", voucher_id: null },
  { id: "unrelated-kid", voucher_id: "unrelated" },
];

describe("vouch degree calculation", () => {
  it("gives 0 to self, 1 to direct voucher and direct vouchee, 2 to sibling and grandchild, and omits disconnected", () => {
    const deg = vouchDegrees("you", TREE);
    expect(deg.get("you")).toBe(0);
    expect(deg.get("founder")).toBe(1);
    expect(deg.get("vouchee")).toBe(1);
    expect(deg.get("sibling")).toBe(2);
    expect(deg.get("grandchild")).toBe(2);
    expect(deg.has("unrelated")).toBe(false);
    expect(deg.has("unrelated-kid")).toBe(false);
  });

  it("counts farther ancestors through undirected voucher links", () => {
    const deg = vouchDegrees("grandchild", TREE);
    expect(deg.get("grandchild")).toBe(0);
    expect(deg.get("vouchee")).toBe(1);
    expect(deg.get("you")).toBe(2);
    expect(deg.get("founder")).toBe(3);
    expect(deg.get("sibling")).toBe(4);
    expect(deg.has("unrelated")).toBe(false);
  });

  it("treats a voucher edge as undirected even when only the child stores voucher_id", () => {
    const deg = vouchDegrees("founder", TREE);
    expect(deg.get("you")).toBe(1);
    expect(deg.get("sibling")).toBe(1);
    expect(deg.get("vouchee")).toBe(2);
    expect(deg.get("grandchild")).toBe(3);
  });
});

describe("feed ordering", () => {
  it("orders closer people first, newer first within a degree, and disconnected last", () => {
    const degrees = vouchDegrees("you", TREE);
    const posts = [
      { id: 1, author: "you", created_at: 100 },
      { id: 2, author: "you", created_at: 300 },
      { id: 3, author: "founder", created_at: 500 },
      { id: 4, author: "vouchee", created_at: 400 },
      { id: 5, author: "sibling", created_at: 900 },
      { id: 6, author: "unrelated", created_at: 1000 },
      { id: 7, author: "unrelated-kid", created_at: 1100 },
      { id: 8, author: "grandchild", created_at: 200 },
    ];
    const ranked = rankByDegree(posts, degrees);
    expect(ranked.map((p) => p.id)).toEqual([2, 1, 3, 4, 5, 8, 7, 6]);
    expect(ranked.map((p) => p.degree)).toEqual([0, 0, 1, 1, 2, 2, null, null]);
  });
});

async function seedFeedWorld() {
  const { store, raw, founderCode, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
  const base = Date.now() - 2_000_000;
  const founderId = await makeProvenFounder(store, founderCodeHash, base, 100_000);
  const tokenF = randomB64u(24);
  // Attach a session token to the founder by inserting a session directly.
  store.createSession(founderId, sha256HexSync(tokenF), base + 100_001);

  let t = base + 100_001;
  const addChild = async (voucherId: string, seed: string, token: string, name: string, ip: string) => {
    const v = await makeVouch(store, voucherId, t, seed);
    const r = registerHuman(store, {
      founder: false,
      codeHash: v.codeHash,
      voucherId,
      now: t,
      tokenHash: sha256HexSync(token),
      credentialId: "cred-" + seed,
      ipKey: "ip-" + seed,
      ipPrefix: ip,
      name,
    });
    store.admitApplicant(r.humanId, t, false);
    store.processDue(t + 100_001);
    return r.humanId;
  };

  const tokenA = randomB64u(24);
  const tokenB = randomB64u(24);
  const tokenC = randomB64u(24);
  const A = await addChild(founderId, "viewer", tokenA, "Amber Otter 101", "10.1.0.0/24");
  t += 11 * 60000;
  const B = await addChild(founderId, "sibling", tokenB, "Bold Otter 102", "10.2.0.0/24");
  t += 11 * 60000;
  store.credit(A, 100, "outside_earn", "test-seed", t);
  const C = await addChild(A, "child", tokenC, "Calm Otter 103", "10.3.0.0/24");
  const postT = t + 100_002;

  // A disconnected human with no founder/path link.
  const D = "disc-" + randomB64u(4);
  store.db.run(
    `INSERT INTO humans(id, name, status, voucher_id, join_code_hash, ip_prefix, created_at)
     VALUES (?, ?, 'proven', NULL, 'none', '10.9.0.0/24', ?)`,
    D, "Distant Otter 104", postT,
  );

  const selfPost = store.addPost(A, "from viewer", null, postT);
  const founderPost = store.addPost(founderId, "from founder", null, postT + 1000);
  const childPost = store.addPost(C, "from child", null, postT + 3000);
  store.addPost(B, "from sibling removed", null, postT + 4000);
  store.addPost(D, "from disconnected", null, postT + 5000);
  const removedReply = store.addPost(B, "removed reply", founderPost.ok ? founderPost.post.id : null, postT + 7000);
  store.addPost(A, "first reply", founderPost.ok ? founderPost.post.id : null, postT + 8000);
  store.addPost(C, "second reply", founderPost.ok ? founderPost.post.id : null, postT + 9000);

  store.removeHuman(B, postT + 10_000);

  return {
    store, raw, founderCode, founderId, A, B, C, D, tokenF, tokenA, tokenB, tokenC,
    postT, selfPost, founderPost, childPost, removedReply,
  };
}

describe("public feed API and store ranking", () => {
  it("requires a signed-in human for reading and posting", async () => {
    const { raw, founderCode } = await seedFeedWorld();
    const ledger = fakeLedger(raw, ledgerEnv(founderCode));
    const read = await apiRequest(ledger, "/api/feed");
    expect(read.status).toBe(401);
    expect(await read.json()).toEqual({ ok: false, error: "auth" });
    const write = await apiRequest(ledger, "/api/posts", { body: { text: "hi" } });
    expect(write.status).toBe(401);
    expect(await write.json()).toEqual({ ok: false, error: "auth" });
  });

  it("shows a public-by-default feed ranked by server-computed degrees and hides removed authors", async () => {
    const world = await seedFeedWorld();
    const ledger = fakeLedger(world.raw, ledgerEnv(world.founderCode));
    const res = await apiRequest(ledger, "/api/feed", { cookie: world.tokenA });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.posts.map((p: any) => p.text)).toEqual([
      "from viewer",
      "from founder",
      "from child",
      "from disconnected",
    ]);
    expect(body.posts.map((p: any) => p.degree)).toEqual([0, 1, 1, null]);
    const founderPost = body.posts.find((p: any) => p.text === "from founder");
    expect(founderPost.replies.map((r: any) => r.text)).toEqual(["first reply", "second reply"]);
    expect(founderPost.replies.map((r: any) => r.author)).not.toContain(world.B);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("from sibling removed");
    expect(serialized).not.toContain("removed reply");
    expect(serialized).not.toContain("removed");
  });

  it("makes posts visible to other signed-in humans and lets probation/proven authors post and reply", async () => {
    const world = await seedFeedWorld();
    const ledger = fakeLedger(world.raw, ledgerEnv(world.founderCode));

    const created = await apiRequest(ledger, "/api/posts", {
      cookie: world.tokenC,
      body: { text: "hello everyone" },
    });
    expect(created.status).toBe(200);
    const createdBody = await created.json();
    expect(createdBody.ok).toBe(true);
    expect(createdBody.post.text).toBe("hello everyone");

    const reply = await apiRequest(ledger, "/api/posts", {
      cookie: world.tokenA,
      body: { text: "a reply from A", parentId: createdBody.post.id },
    });
    expect(reply.status).toBe(200);

    // Another signed-in human sees A's and C's posts without following anyone.
    const otherFeed = await apiRequest(ledger, "/api/feed", { cookie: world.tokenA });
    const feedBody = await otherFeed.json();
    const post = feedBody.posts.find((p: any) => p.text === "hello everyone");
    expect(post).toBeTruthy();
    expect(post.replies.map((r: any) => r.text)).toContain("a reply from A");

    const tooLong = await apiRequest(ledger, "/api/posts", {
      cookie: world.tokenA,
      body: { text: "x".repeat(281) },
    });
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toEqual({ ok: false, error: "length" });

    const empty = await apiRequest(ledger, "/api/posts", {
      cookie: world.tokenA,
      body: { text: "   " },
    });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({ ok: false, error: "length" });
  });

  it("keeps feed route, copy and markup free of jargon and preserves the landing headline", () => {
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    expect(html).toContain("Humans chat with humans.");
    expect(html).toContain("Every human here was vouched for.");
    expect(html).toContain('data-testid="screen-feed"');
    expect(html).toContain('data-testid="nav-feed"');
    expect(html).toContain('data-testid="feed-input"');
    expect(app).toContain('"/feed"');
    expect(app).toContain('"/api/feed"');
    expect(app).toContain('"/api/posts"');
    const feedHtml = html.slice(html.indexOf('id="view-feed"'), html.indexOf('id="view-doors"'));
    const visible = feedHtml.replace(/<[^>]*>/g, " ").toLowerCase();
    for (const word of [
      "fork", "coin", "mining", "miner", "hash", "block", "token", "wallet",
      "sol", "usdc", "qwencoin", "x402", "gas", "chain", "crypto", "balance", "price",
    ]) {
      expect(visible, word).not.toMatch(new RegExp("\\b" + word + "\\b"));
    }
    expect(visible).not.toContain("$");
  });
});


describe("standing-weighted vouch aggregate and time differences", () => {
  // Updated from the old unweighted sums to the weighted definition: each
  // directed vouch is weighted by the voucher's own standing at risk.
  const DAY = 24 * 60 * 60 * 1000;
  const humans = [
    { id: "a", voucher_id: null, status: "proven" },
    { id: "b", voucher_id: "a", status: "proven" },
    { id: "c", voucher_id: "b", status: "proven" },
    { id: "d", voucher_id: "c", status: "proven" },
    { id: "e", voucher_id: "d", status: "proven" },
    { id: "f", voucher_id: "e", status: "proven" },
    { id: "loner", voucher_id: null, status: "proven" },
    { id: "loner-kid", voucher_id: "loner", status: "proven" },
  ];

  it("vouchAgg sums voucher standing at risk across L1, L2, L3, and further (skipping disconnected vouches)", () => {
    const now = 1_000_000_000;
    const ledger = [
      { human_id: "a", delta: 999, created_at: now - 1000 }, // L1 voucher for a->b
      { human_id: "b", delta: 10, created_at: now - 1000 }, // L2 voucher for b->c
      { human_id: "c", delta: 20, created_at: now - 1000 }, // L3 voucher for c->d
      { human_id: "d", delta: 30, created_at: now - 1000 }, // further voucher for d->e
      { human_id: "e", delta: 40, created_at: now - 1000 }, // further voucher for e->f
      { human_id: "f", delta: 50, created_at: now - 1000 }, // no vouch made
      { human_id: "loner", delta: 5000, created_at: now - 1000 }, // disconnected
    ];
    const stats = authorRankStats("a", humans, ledger, now);
    // L1 = standing(a) = 999, L2 = standing(b) = 10, L3 = standing(c) = 20,
    // further = standing(d) + standing(e) = 70. The disconnected loner->loner-kid
    // vouch and f's standing are not counted.
    expect(stats.vouchAgg).toBe(1099);
    expect(weightedLevel("a", 1, humans, ledger, now)).toBe(999);
    expect(weightedLevel("a", 2, humans, ledger, now)).toBe(10);
    expect(weightedLevel("a", 3, humans, ledger, now)).toBe(20);
    expect(weightedLevel("a", 4, humans, ledger, now)).toBe(70);
  });

  it("computes the 24 hour aggregate diff and L2, L3, and further time diffs from weighted sums", () => {
    const now = 100 * DAY;
    const old = now - 2 * DAY;
    const recent = now - 60 * 60 * 1000;
    const ledger = [
      { human_id: "a", delta: 777, created_at: old }, // L1 voucher unchanged
      { human_id: "b", delta: 10, created_at: old }, // L2 voucher
      { human_id: "b", delta: 5, created_at: recent }, // L2 now 15, diff +5
      { human_id: "c", delta: 100, created_at: old }, // L3 voucher
      { human_id: "c", delta: -30, created_at: recent }, // L3 now 70, diff -30
      { human_id: "d", delta: 200, created_at: old }, // further voucher
      { human_id: "d", delta: 20, created_at: recent }, // further now 220, diff +20
      { human_id: "e", delta: 300, created_at: old }, // further voucher
      { human_id: "e", delta: 7, created_at: recent }, // further now 307, diff +7
      { human_id: "f", delta: 400, created_at: old }, // no vouch made, ignored
      { human_id: "f", delta: -11, created_at: recent },
    ];
    const stats = authorRankStats("a", humans, ledger, now);
    // now: 777 + 15 + 70 + (220 + 307) = 1389
    // past: 777 + 10 + 100 + (200 + 300) = 1387
    expect(stats.vouchAgg).toBe(1389);
    expect(stats.diff).toBe(2);
    expect(stats.l1Diff).toBe(0);
    expect(stats.l2Diff).toBe(5);
    expect(stats.l3Diff).toBe(-30);
    expect(stats.furtherDiff).toBe(27);
    expect(stats.diff).toBe(stats.l1Diff + stats.l2Diff + stats.l3Diff + stats.furtherDiff);
  });

  it("excludes removed voucher and removed vouchee from vouchAgg and time diffs", () => {
    const now = 100 * DAY;
    const old = now - 2 * DAY;
    const recent = now - 60 * 60 * 1000;
    const mixed = [
      { id: "a", voucher_id: null, status: "proven" },
      { id: "b", voucher_id: "a", status: "proven" },
      { id: "gone1", voucher_id: "a", status: "removed" },
      { id: "c", voucher_id: "b", status: "proven" },
      { id: "gone2", voucher_id: "c", status: "removed" },
    ];
    const ledger = [
      { human_id: "b", delta: 50, created_at: old },
      { human_id: "gone1", delta: 1000, created_at: old },
      { human_id: "gone1", delta: 500, created_at: recent },
      { human_id: "c", delta: 25, created_at: old },
      { human_id: "gone2", delta: 800, created_at: recent },
    ];
    const stats = authorRankStats("a", mixed, ledger, now);
    // Only b->c survives (L2, voucher b standing 50). Removed vouchee gone2
    // would otherwise weight c->gone2 by c's standing (25); removed voucher
    // gone1 would otherwise weight gone1->... if it had a vouch.
    expect(stats.vouchAgg).toBe(50);
    expect(stats.diff).toBe(0);
    expect(stats.l2Diff).toBe(0);
    expect(stats.l3Diff).toBe(0);
    expect(stats.furtherDiff).toBe(0);
  });

  it("skips a removed voucher even when its standing would be large, and skips removed vouchees", () => {
    const now = 100 * DAY;
    const old = now - 2 * DAY;
    const recent = now - 60 * 60 * 1000;
    const graph = [
      { id: "a", voucher_id: null, status: "proven" },
      { id: "voucherGood", voucher_id: "a", status: "proven" },
      { id: "author", voucher_id: "voucherGood", status: "proven" },
      { id: "removedVoucher", voucher_id: "a", status: "removed" },
      { id: "kidOfRemoved", voucher_id: "removedVoucher", status: "proven" },
      { id: "removedKid", voucher_id: "author", status: "removed" },
    ];
    const ledger = [
      { human_id: "voucherGood", delta: 100, created_at: old },
      { human_id: "author", delta: 40, created_at: old },
      { human_id: "removedVoucher", delta: 900, created_at: old },
      { human_id: "removedKid", delta: 700, created_at: recent },
      { human_id: "kidOfRemoved", delta: 300, created_at: recent },
    ];
    const stats = authorRankStats("author", graph, ledger, now);
    // voucherGood->author is the only counted vouch (L1, weight 100).
    // removedVoucher->kidOfRemoved is skipped (removed voucher), and
    // author->removedKid is skipped (removed vouchee).
    expect(stats.vouchAgg).toBe(100);
    expect(stats.diff).toBe(0);
    expect(stats.l1Diff).toBe(0);
    expect(stats.l2Diff).toBe(0);
    expect(stats.l3Diff).toBe(0);
    expect(stats.furtherDiff).toBe(0);
  });

  it("weights a vouch from a voucher with more standing to lose above one with less, within the same degree", () => {
    const now = 100 * DAY;
    // Author "a" has two L2 vouches (c1->g1 and c2->g2) at the same degree.
    const graph = [
      { id: "f", voucher_id: null, status: "proven" },
      { id: "a", voucher_id: "f", status: "proven" },
      { id: "c1", voucher_id: "a", status: "proven" },
      { id: "c2", voucher_id: "a", status: "proven" },
      { id: "g1", voucher_id: "c1", status: "proven" },
      { id: "g2", voucher_id: "c2", status: "proven" },
      { id: "h1", voucher_id: "g1", status: "proven" },
      { id: "h2", voucher_id: "g2", status: "proven" },
    ];
    const ledger = [
      { human_id: "f", delta: 100, created_at: now - 1000 },
      { human_id: "a", delta: 10, created_at: now - 1000 },
      { human_id: "c1", delta: 40, created_at: now - 1000 },
      { human_id: "c2", delta: 7, created_at: now - 1000 },
      { human_id: "g1", delta: 20, created_at: now - 1000 },
      { human_id: "g2", delta: 3, created_at: now - 1000 },
      { human_id: "h1", delta: 500, created_at: now - 1000 },
      { human_id: "h2", delta: 600, created_at: now - 1000 },
    ];
    // L2 weighted sums the vouchers c1 and c2: 40 + 7 = 47.
    // L3 weighted sums the vouchers g1 and g2: 20 + 3 = 23.
    // L1 = f->a (100) + a->c1 (10) + a->c2 (10) = 120.
    const stats = authorRankStats("a", graph, ledger, now);
    expect(weightedLevel("a", 2, graph, ledger, now)).toBe(47);
    expect(weightedLevel("a", 3, graph, ledger, now)).toBe(23);
    expect(stats.vouchAgg).toBe(120 + 47 + 23);

    // In the feed, two same-degree (no-path) authors are ordered by weighted
    // vouchAgg: the one admitted by the richer voucher ranks first.
    const viewer = { id: "viewer", voucher_id: null, status: "proven" };
    const richGraph = [
      viewer,
      { id: "richVoucher", voucher_id: null, status: "proven" },
      { id: "richAuthor", voucher_id: "richVoucher", status: "proven" },
    ];
    const poorGraph = [
      { id: "poorVoucher", voucher_id: null, status: "proven" },
      { id: "poorAuthor", voucher_id: "poorVoucher", status: "proven" },
    ];
    const allHumans = [...richGraph, ...poorGraph];
    const feedLedger = [
      { human_id: "richVoucher", delta: 500, created_at: now - 1000 },
      { human_id: "poorVoucher", delta: 5, created_at: now - 1000 },
    ];
    const degrees = vouchDegrees("viewer", allHumans);
    const statsMap = new Map<string, AuthorRankStats>([
      ["richAuthor", authorRankStats("richAuthor", allHumans, feedLedger, now)],
      ["poorAuthor", authorRankStats("poorAuthor", allHumans, feedLedger, now)],
    ]);
    expect(statsMap.get("richAuthor")!.vouchAgg).toBe(500);
    expect(statsMap.get("poorAuthor")!.vouchAgg).toBe(5);
    const ranked = rankFeed(
      [
        { id: 2, author: "poorAuthor", created_at: 100 },
        { id: 1, author: "richAuthor", created_at: 100 },
      ],
      degrees,
      statsMap,
    );
    expect(ranked.map((p) => p.author)).toEqual(["richAuthor", "poorAuthor"]);
  });

  it("uses weighted sums for the 24 hour aggregate diff and L2/L3/further time diffs", () => {
    const now = 100 * DAY;
    const old = now - 2 * DAY;
    const recent = now - 60 * 60 * 1000;
    const ledger = [
      { human_id: "a", delta: 100, created_at: old }, // L1 voucher
      { human_id: "a", delta: 10, created_at: recent }, // now 110, diff +10
      { human_id: "b", delta: 50, created_at: old }, // L2 voucher
      { human_id: "b", delta: 20, created_at: recent }, // now 70, diff +20
      { human_id: "c", delta: 30, created_at: old }, // L3 voucher
      { human_id: "c", delta: -12, created_at: recent }, // now 18, diff -12
      { human_id: "d", delta: 5, created_at: old }, // further voucher
      { human_id: "d", delta: 30, created_at: recent }, // now 35, diff +30
      { human_id: "e", delta: 15, created_at: old }, // further voucher
      { human_id: "e", delta: 1, created_at: recent }, // now 16, diff +1
    ];
    const past = now - DAY;
    const stats = authorRankStats("a", humans, ledger, now);
    expect(weightedLevel("a", 1, humans, ledger, now)).toBe(110);
    expect(weightedLevel("a", 2, humans, ledger, now)).toBe(70);
    expect(weightedLevel("a", 3, humans, ledger, now)).toBe(18);
    expect(weightedLevel("a", 4, humans, ledger, now)).toBe(51);
    expect(weightedLevel("a", 2, humans, ledger, past)).toBe(50);
    expect(weightedLevel("a", 3, humans, ledger, past)).toBe(30);
    expect(weightedLevel("a", 4, humans, ledger, past)).toBe(20);
    expect(stats.vouchAgg).toBe(249);
    expect(stats.diff).toBe(49);
    expect(stats.l1Diff).toBe(10);
    expect(stats.l2Diff).toBe(20);
    expect(stats.l3Diff).toBe(-12);
    expect(stats.furtherDiff).toBe(31);
  });
});

describe("extended feed ranking order", () => {
  const stats = (o: Partial<AuthorRankStats>): AuthorRankStats => ({
    vouchAgg: 0, diff: 0, l1Diff: 0, l2Diff: 0, l3Diff: 0, furtherDiff: 0, ...o,
  });

  it("puts degree ahead of a larger vouchAgg and puts no-path authors last", () => {
    const degrees = new Map<string, number>([
      ["viewer", 0],
      ["near", 1],
      ["far", 2],
    ]);
    const statsMap = new Map<string, AuthorRankStats>([
      ["viewer", stats({ vouchAgg: 1 })],
      ["near", stats({ vouchAgg: 2 })],
      ["far", stats({ vouchAgg: 999_999, diff: 50_000, l2Diff: 100, l3Diff: 100 })],
      ["island", stats({ vouchAgg: 5_000_000, diff: 5_000_000 })],
    ]);
    const posts = [
      { id: 4, author: "island", created_at: 400 },
      { id: 3, author: "far", created_at: 300 },
      { id: 2, author: "near", created_at: 200 },
      { id: 1, author: "viewer", created_at: 100 },
    ];
    const ranked = rankFeed(posts, degrees, statsMap);
    expect(ranked.map((p) => p.author)).toEqual(["viewer", "near", "far", "island"]);
  });

  it("within a degree orders by vouchAgg, then aggregate diff, then L2 diff, then L3 diff", () => {
    const degrees = new Map<string, number>([
      ["a", 1], ["b", 1], ["c", 1], ["d", 1], ["e", 1], ["f", 1],
    ]);
    const statsMap = new Map<string, AuthorRankStats>([
      ["a", stats({ vouchAgg: 10, diff: 0, l2Diff: 0, l3Diff: 0, furtherDiff: 0 })],
      ["b", stats({ vouchAgg: 20, diff: 0, l2Diff: 0, l3Diff: 0, furtherDiff: 0 })],
      ["c", stats({ vouchAgg: 20, diff: 5, l2Diff: 0, l3Diff: 0, furtherDiff: 0 })],
      ["d", stats({ vouchAgg: 20, diff: 5, l2Diff: 7, l3Diff: 0, furtherDiff: 0 })],
      ["e", stats({ vouchAgg: 20, diff: 5, l2Diff: 7, l3Diff: 9, furtherDiff: 0 })],
      ["f", stats({ vouchAgg: 20, diff: 5, l2Diff: 7, l3Diff: 9, furtherDiff: 1 })],
    ]);
    const posts = ["a", "b", "c", "d", "e", "f"].map((author, i) => ({
      id: i + 1,
      author,
      created_at: 1000, // same time isolates the stat ordering
    }));
    const ranked = rankFeed(posts, degrees, statsMap);
    expect(ranked.map((p) => p.author)).toEqual(["f", "e", "d", "c", "b", "a"]);
  });

  it("keeps other signed-in humans able to read the public feed without exposing rank scores", async () => {
    const world = await seedFeedWorld();
    const ledger = fakeLedger(world.raw, ledgerEnv(world.founderCode));
    const res = await apiRequest(ledger, "/api/feed", { cookie: world.tokenC });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.posts.map((p: any) => p.text)).toEqual([
      "from child",
      "from viewer",
      "from founder",
      "from disconnected",
    ]);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("vouchAgg");
    expect(serialized).not.toContain("l2Diff");
    expect(serialized).not.toContain("l3Diff");
    expect(serialized).not.toContain("from sibling removed");
  });
});

describe("landing honest note", () => {
  it("renders the honest line visibly and keeps the required headlines", () => {
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
    expect(html).toContain('<p class="honest-note">A passkey proves a device and its owner\'s check, not a unique person.</p>');
    expect(html).toContain("Humans chat with humans.");
    expect(html).toContain("Every human here was vouched for.");
    expect(css).not.toMatch(/\.honest-note\s*\{[^}]*display\s*:\s*none/);
    const landing = html.slice(html.indexOf('id="view-landing"'), html.indexOf('id="view-join"'));
    const visible = landing.replace(/<[^>]*>/g, " ").toLowerCase();
    for (const word of ["token", "wallet", "coin", "mining", "chain"]) {
      expect(visible, word).not.toMatch(new RegExp("\\b" + word + "\\b"));
    }
  });
});
