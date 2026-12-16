import { describe, expect, it } from "vitest";
import { makeProvenFounder, makeStore, makeVouch, joiner } from "./helpers";

describe("legacy vouch replay", () => {
  it("does not reopen a spent single-use code whose uses_count stayed 0", async () => {
    const { store, raw, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 8, 10, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const v = await makeVouch(store, founder, t, "legacy");
    joiner(store, founder, "", v.codeHash, t, { ipPrefix: "10.210.0.0/24" });
    raw.prepare("UPDATE vouch_codes SET uses_count = 0 WHERE code_hash = ?").run(v.codeHash);
    const row = raw.prepare("SELECT used_at, uses_count, max_uses FROM vouch_codes WHERE code_hash = ?").get(v.codeHash) as { used_at: number | null; uses_count: number; max_uses: number };
    expect(row.used_at).not.toBeNull();
    expect(store.validateCodeHash(v.codeHash, t + 10)).toBeNull();
  });

  it("still allows another redemption while a multi-use code has uses left", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 8, 10, 12, 0, 0);
    const founder = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const codeHash = "multi-use-hash";
    const created = store.createVouch(founder, codeHash, t, 3);
    expect(created.ok).toBe(true);
    joiner(store, founder, "", codeHash, t + 1, { ipPrefix: "10.211.0.0/24" });
    expect(store.validateCodeHash(codeHash, t + 2)).not.toBeNull();
    joiner(store, founder, "", codeHash, t + 3, { ipPrefix: "10.212.0.0/24" });
    joiner(store, founder, "", codeHash, t + 4, { ipPrefix: "10.213.0.0/24" });
    expect(store.validateCodeHash(codeHash, t + 5)).toBeNull();
  });
});
