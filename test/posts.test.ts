import { describe, expect, it } from "vitest";
import { forkCommitment } from "../src/tickets";
import { joiner, makeProvenFounder, makeStore, makeVouch } from "./helpers";

describe("reposts and quotes", () => {
  it("persists repostOf, deduplicates, and embeds the repost in the feed", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 8, 10, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const v = await makeVouch(store, founder, t, "repost");
    const child = joiner(store, founder, "", v.codeHash, t, { ipPrefix: "10.201.0.0/24" }).humanId;

    const orig = store.addPost(founder, "original post", null, t + 1000);
    expect(orig.ok).toBe(true);
    if (!orig.ok) return;

    const rep = store.addPost(child, "", null, t + 2000, undefined, { repostOf: orig.post.id });
    expect(rep.ok).toBe(true);
    if (!rep.ok) return;
    expect(rep.post.repostOf).toBe(orig.post.id);
    expect(rep.post.quoteOf).toBeNull();
    expect(rep.post.text).toBe("");
    expect(rep.post.parts).toEqual([]);

    const dup = store.addPost(child, "ignored", null, t + 2500, undefined, { repostOf: orig.post.id });
    expect(dup.ok).toBe(true);
    if (dup.ok) expect(dup.post.id).toBe(rep.post.id);

    const repostOfRepost = store.addPost(founder, "", null, t + 3000, undefined, { repostOf: rep.post.id });
    expect(repostOfRepost.ok).toBe(true);
    if (repostOfRepost.ok) expect(repostOfRepost.post.repostOf).toBe(orig.post.id);

    const feed = store.feed(child, 200, t + 4000);
    const repPost = feed.find((p) => p.id === rep.post.id)!;
    expect(repPost.repostOf).toBe(orig.post.id);
    expect(repPost.quoteOf).toBeNull();
    expect(repPost.repost).toMatchObject({
      id: orig.post.id,
      author: founder,
      name: store.human(founder)!.name,
      text: "original post",
      at: t + 1000,
    });
    expect(repPost.repost!.parts[0]).toMatchObject({ mime: "text/plain", content: "original post" });
    expect(repPost.quote).toBeNull();

    const origPost = feed.find((p) => p.id === orig.post.id)!;
    expect(origPost.repostCount).toBe(2);
    expect(origPost.reposts).toBe(2);

    const bad = store.addPost(child, "", null, t + 5000, undefined, { repostOf: 999999 });
    expect(bad).toEqual({ ok: false, reason: "bad_repost" });
  });

  it("persists quoteOf with normal text and embeds the quoted post", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 8, 11, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const v = await makeVouch(store, founder, t, "quote");
    const child = joiner(store, founder, "", v.codeHash, t, { ipPrefix: "10.202.0.0/24" }).humanId;

    const orig = store.addPost(founder, "quoted post", null, t + 1000);
    expect(orig.ok).toBe(true);
    if (!orig.ok) return;

    const quoted = store.addPost(child, "my take", null, t + 2000, undefined, { quoteOf: orig.post.id });
    expect(quoted.ok).toBe(true);
    if (!quoted.ok) return;
    expect(quoted.post.quoteOf).toBe(orig.post.id);
    expect(quoted.post.repostOf).toBeNull();
    expect(quoted.post.text).toBe("my take");

    const feed = store.feed(child, 200, t + 3000);
    const quotePost = feed.find((p) => p.id === quoted.post.id)!;
    expect(quotePost.quoteOf).toBe(orig.post.id);
    expect(quotePost.repostOf).toBeNull();
    expect(quotePost.quote).toMatchObject({
      id: orig.post.id,
      author: founder,
      name: store.human(founder)!.name,
      text: "quoted post",
      at: t + 1000,
    });
    expect(quotePost.repost).toBeNull();

    const bad = store.addPost(child, "my take", null, t + 4000, undefined, { quoteOf: 999999 });
    expect(bad).toEqual({ ok: false, reason: "bad_quote" });
  });
});

describe("proven human fork backfill", () => {
  it("advancedFor mints a fork for a proven human without a fork row", async () => {
    const { store, raw, founderCodeHash, forkSecret } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 8, 12, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const provenAt = store.human(founder)!.proven_at;
    expect(provenAt).not.toBeNull();

    raw.prepare("DELETE FROM forks WHERE human_id = ?").run(founder);
    expect(raw.prepare("SELECT id FROM forks WHERE human_id = ?").all(founder)).toHaveLength(0);

    const adv = store.advancedFor(founder, now + 500_000);
    expect(adv.humanStatus).toBe("proven");
    expect(adv.fork).toEqual({ commitment: forkCommitment(forkSecret, founder), status: "minted" });

    const rows = raw.prepare("SELECT human_id, commitment, status, created FROM forks WHERE human_id = ?").all(founder) as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("minted");
    expect(rows[0].commitment).toBe(forkCommitment(forkSecret, founder));
    expect(rows[0].created).toBe(provenAt);
  });
});
