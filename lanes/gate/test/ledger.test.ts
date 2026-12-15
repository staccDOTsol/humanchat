import { describe, expect, it } from "vitest";
import { StoreError } from "../src/store";
import { utcDay } from "../src/typing";
import {
  joiner, makeProvenFounder, makeStore, makeVouch, registerHuman,
} from "./helpers";

const DAY = 86400000;
const MIN = 60000;

function probationChild(store: any, voucherId: string, now: number, ip = "10.50.0.0/24", seed = "inv") {
  return makeVouch(store, voucherId, now, seed).then((v) => {
    const r = joiner(store, voucherId, "", v.codeHash, now, { ipPrefix: ip });
    return r.humanId;
  });
}

describe("ledger, standing and vouch stake", () => {
  it("founder code works once and founder starts with FOUNDER_STANDING; newcomer starts at 0", async () => {
    const { store, founderCodeHash, raw, forkSecret } = await makeStore({ disputeSeconds: 100 });
    const now = 1_000_000_000;
    expect(store.validateCodeHash(founderCodeHash, now)).toEqual({ kind: "founder" });
    const r = registerHuman(store, { founder: true, codeHash: founderCodeHash, now });
    expect(store.human(r.humanId)!.status).toBe("applicant");
    expect(store.balance(r.humanId)).toBe(1000);
    store.admitApplicant(r.humanId, now, false);
    expect(store.human(r.humanId)!.status).toBe("probation");
    expect(store.balance(r.humanId)).toBe(1000);
    store.processDue(now + 100_001);
    expect(store.human(r.humanId)!.status).toBe("proven");
    expect(store.balance(r.humanId)).toBe(1000);
    expect(store.ledgerRows(r.humanId).map((x) => [x.delta, x.kind])).toEqual([[1000, "founder_standing"]]);
    expect(store.validateCodeHash(founderCodeHash, now + 200_000)).toBeNull();
    expect(() => registerHuman(store, { founder: true, codeHash: founderCodeHash, now: now + 300_000 })).toThrow(StoreError);

    const t = now + 300_001;
    const v = await makeVouch(store, r.humanId, t);
    expect(store.balance(r.humanId)).toBe(975);
    const child = joiner(store, r.humanId, "", v.codeHash, t + 1000, { ipPrefix: "10.9.0.0/24" });
    store.processDue(t + 1000 + 100_001);
    expect(store.human(child.humanId)!.status).toBe("proven");
    expect(store.balance(child.humanId)).toBe(0);
    expect(store.ledgerRows(child.humanId)).toEqual([]);
    const fork = store.forkFor(child.humanId)!;
    expect(fork.status).toBe("minted");
    expect(fork.created).toBe(t + 1000 + 100_001);
    expect(fork.commitment).toMatch(/^[0-9a-f]{64}$/);
    expect(forkSecret).toBe("test-ticket-secret");

    expect(() => raw.prepare("UPDATE ledger SET delta = 0").run()).toThrow();
    expect(() => raw.prepare("DELETE FROM ledger").run()).toThrow();
    expect(() => raw.prepare("INSERT INTO ledger(human_id, delta, kind, created_at) VALUES (?, -1, 'x', ?)").run(child.humanId, t)).toThrow();
    let threw = false;
    try { store.db.run("INSERT INTO ledger(human_id, delta, kind, created_at) VALUES (?, -1, 'x', ?)", child.humanId, t); } catch { threw = true; }
    expect(threw).toBe(true);
  });

  it("locks VOUCH_STAKE at code creation, releases unused expiry at once, and unlocks 14 days after admission", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = 2_000_000_000;
    const f = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    expect(store.balance(f)).toBe(1000);

    const v1 = await makeVouch(store, f, t, "a");
    expect(store.balance(f)).toBe(975);
    const second = store.createVouch(f, "another-hash", t + 1);
    expect(second).toEqual({ ok: false, error: "live_code" });
    store.processDue(t + DAY + 1);
    expect(store.balance(f)).toBe(1000);
    expect(store.validateCodeHash(v1.codeHash, t + DAY + 2)).toBeNull();
    expect(store.ledgerRows(f).at(-1)!.kind).toBe("vouch_expire");

    const t2 = t + DAY + 10;
    const v2 = await makeVouch(store, f, t2, "b");
    expect(store.balance(f)).toBe(975);
    const child = joiner(store, f, "", v2.codeHash, t2, { ipPrefix: "10.20.0.0/24" });
    store.processDue(t2 + 100_001);
    expect(store.human(child.humanId)!.status).toBe("proven");
    expect(store.balance(f)).toBe(975);

    store.processDue(t2 + 14 * DAY - 1);
    expect(store.balance(f)).toBe(975);
    store.processDue(t2 + 14 * DAY);
    expect(store.balance(f)).toBe(1000);
    expect(store.ledgerRows(f).at(-1)!.kind).toBe("vouch_unlock");
  });

  it("pays STANDING_PER_DAY once per UTC day only for proven humans with 2 other-branch repliers, capped at 100", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 0, 5, 10, 0, 0);
    const f = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    let t = now + 100_001;
    const branches: string[] = [];
    for (let i = 0; i < 3; i++) {
      const v = await makeVouch(store, f, t, "br" + i);
      const r = joiner(store, f, "", v.codeHash, t, { ipPrefix: "10." + (60 + i) + ".0.0/24" });
      branches.push(r.humanId);
      store.processDue(t + 100_001);
      t += 11 * MIN;
    }
    const [a, b, c] = branches as [string, string, string];
    expect(store.branchOf(a)).toBe(a);
    expect(store.branchOf(f)).toBe("founder");

    // only one other replier: no earn
    expect(store.addMessage(a, "lounge", "hello", t).ok).toBe(true);
    expect(store.addMessage(b, "lounge", "hey", t + 1000).ok).toBe(true);
    expect(store.balance(a)).toBe(0);
    // second human from a different branch replies: all three qualify
    expect(store.addMessage(c, "lounge", "yo", t + 2000).ok).toBe(true);
    expect(store.balance(a)).toBe(3);
    expect(store.ledgerRows(a).map((x) => [x.delta, x.kind, x.ref])).toEqual([[3, "daily_earn", utcDay(t)]]);
    expect(store.addMessage(b, "lounge", "again", t + 3000).ok).toBe(true);
    expect(store.balance(a)).toBe(3);

    // a human alone in another room does not earn
    const day2 = Date.UTC(2026, 0, 6, 12, 0, 0);
    expect(store.addMessage(a, "solo", "alone", day2).ok).toBe(true);
    expect(store.balance(a)).toBe(3);

    // cap at 100 cumulative
    for (let d = 1; d <= 40; d++) {
      const day = "2030-01-" + String((d % 28) + 1).padStart(2, "0");
      const uniqueDay = "2030-" + String(Math.floor((d - 1) / 28) + 1).padStart(2, "0") + "-" + String((d % 28) + 1).padStart(2, "0");
      for (const h of [a, b, c]) store.db.run("INSERT OR IGNORE INTO room_daily(day, room, human_id) VALUES (?, 'lounge', ?)", uniqueDay, h);
      store.earnForDay(uniqueDay, Date.UTC(2030, 0, 1) + d * DAY);
      void day;
    }
    const total = store.ledgerRows(a).filter((x) => x.kind === "daily_earn").reduce((s, x) => s + x.delta, 0);
    expect(total).toBe(100);
  });

  it("enforces flag limits, self/no-open rules, false flag cost 5, and 2 slashes freeze a voucher", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 1000 });
    const now = 3_000_000_000;
    const f = await makeProvenFounder(store, founderCodeHash, now, 1_000_000);
    let t = now + 1_000_001;

    // voucher V (vouched by F) with seeded standing from outside so V can vouch
    const vCode = await makeVouch(store, f, t, "v");
    const v = joiner(store, f, "", vCode.codeHash, t, { ipPrefix: "10.70.0.0/24" }).humanId;
    store.processDue(t + 1_000_001);
    store.credit(v, 100, "outside_earn", null, t);
    t += 11 * MIN;

    expect(store.flagHuman(f, f, t)).toEqual({ ok: false, error: "self" });
    expect(store.flagHuman(v, f, t).ok).toBe(true); // v just proven? yes at t+1_000_001 < t
    const falseDispute = store.openDisputeFor(f)!.id;
    const before = store.balance(v);
    expect(store.resolveDispute(falseDispute, true, t + 10)).toEqual({ targetId: f, passed: true });
    expect(store.human(f)!.status).toBe("proven");
    expect(store.balance(v)).toBe(before - 5);

    // create T1, T2, T3 probation newcomers under V
    const kids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const code = await makeVouch(store, v, t, "k" + i);
      const r = joiner(store, v, "", code.codeHash, t, { ipPrefix: "10." + (80 + i) + ".0.0/24" });
      kids.push(r.humanId);
      t += 11 * MIN;
    }
    const [t1, t2, t3] = kids as [string, string, string];
    expect(store.human(t1)!.status).toBe("probation");

    const d1 = store.flagHuman(f, t1, t)!;
    expect(d1.ok).toBe(true);
    expect(store.human(t1)!.status).toBe("disputed");
    expect(store.flagHuman(f, t1, t + 1)).toEqual({ ok: false, error: "not_allowed" });
    const balVBefore = store.balance(v);
    const balFBefore = store.balance(f);
    expect(store.resolveDispute((d1 as any).disputeId, false, t + 2)).toEqual({ targetId: t1, passed: false });
    expect(store.human(t1)!.status).toBe("removed");
    expect(store.human(v)!.slashes).toBe(1);
    expect(store.human(v)!.frozen).toBe(0);
    // locked 25 was not returned; F (voucher's voucher) lost 10
    expect(store.balance(v)).toBe(balVBefore);
    expect(store.balance(f)).toBe(balFBefore - 10);
    expect(store.ledgerRows(f).some((x) => x.kind === "chain_slash" && x.delta === -10)).toBe(true);

    const d2 = store.flagHuman(f, t2, t + 100)!;
    expect(d2.ok).toBe(true);
    expect(store.resolveDispute((d2 as any).disputeId, false, t + 101)).toEqual({ targetId: t2, passed: false });
    expect(store.human(v)!.slashes).toBe(2);
    expect(store.human(v)!.frozen).toBe(1);
    expect(store.createVouch(v, "hash-frozen", t + 200)).toEqual({ ok: false, error: "frozen" });
    // every newcomer of the frozen voucher still on probation must re-prove
    expect(store.human(t3)!.status).toBe("disputed");
    const t3d = store.openDisputeFor(t3)!;
    expect(store.db.all("SELECT reason FROM disputes WHERE id = ?", t3d.id)[0]).toEqual({ reason: "voucher_frozen" });

    // flag limit 3 per rolling day (F already opened disputes for t1, t2)
    const extra = await probationChild(store, f, t + 1000, "10.99.0.0/24", "extra");
    expect(store.flagHuman(f, extra, t + 2000).ok).toBe(true);
    const extra2 = await probationChild(store, f, t + 12 * MIN, "10.98.0.0/24", "extra2");
    expect(store.flagHuman(f, extra2, t + 12 * MIN + 1)).toEqual({ ok: false, error: "limit" });
  });

  it("slashes free standing when the vouch already unlocked after 14 days", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = 4_000_000_000;
    const f = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const v = await makeVouch(store, f, t);
    const child = joiner(store, f, "", v.codeHash, t, { ipPrefix: "10.30.0.0/24" }).humanId;
    store.processDue(t + 100_001);
    expect(store.balance(f)).toBe(975);
    store.processDue(t + 14 * DAY);
    expect(store.balance(f)).toBe(1000);
    const d = store.flagHuman(f, child, t + 14 * DAY + 10) as any;
    expect(d.ok).toBe(true);
    store.resolveDispute(d.disputeId, false, t + 14 * DAY + 11);
    expect(store.human(child)!.status).toBe("removed");
    expect(store.balance(f)).toBe(975);
    expect(store.ledgerRows(f).at(-1)!.kind).toBe("vouch_slash");
  });

  it("opens ring and scripted disputes automatically and resolves timed-out disputes as removals", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 1000 });
    const now = 5_000_000_000;
    const f = await makeProvenFounder(store, founderCodeHash, now, 1_000_000);
    let t = now + 1_000_001;
    const c1 = await probationChild(store, f, t, "10.40.0.0/24", "r1");
    expect(store.human(c1)!.status).toBe("probation");
    // same voucher + same /24 => ring dispute from the 2nd on
    const v2 = await makeVouch(store, f, t + 1000, "r2");
    const c2r = joiner(store, f, "", v2.codeHash, t + 1000, { ipPrefix: "10.40.0.0/24" });
    expect(store.human(c2r.humanId)!.status).toBe("disputed");
    expect(store.db.all("SELECT reason FROM disputes WHERE id = ?", store.openDisputeFor(c2r.humanId)!.id)[0]).toEqual({ reason: "ring" });

    t += 11 * MIN;
    const v3 = await makeVouch(store, f, t, "sc");
    const c3Reg = registerHuman(store, { codeHash: v3.codeHash, voucherId: f, now: t, ipPrefix: "10.41.0.0/24" });
    const c3 = c3Reg.humanId;
    store.admitApplicant(c3, t, true);
    expect(store.human(c3)!.status).toBe("disputed");
    expect(store.db.all("SELECT reason FROM disputes WHERE id = ?", store.openDisputeFor(c3)!.id)[0]).toEqual({ reason: "scripted" });

    // no answer before deadline: removed
    const c4dispute = store.openDisputeFor(c3)!.id;
    store.processDue(t + 1_000_001);
    expect(store.human(c3)!.status).toBe("removed");
    expect(store.db.all("SELECT status FROM disputes WHERE id = ?", c4dispute)[0]).toEqual({ status: "upheld" });
  });

  it("reserves one presale spot per proven human, respects the cap, and keeps outbox intents pending until cancelled", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100, presaleCap: 1 });
    const now = 6_500_000_000;
    const f = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    expect(store.reservePresale(f, t)).toEqual({ ok: true, held: true });
    expect(store.presaleHeld(f)).toBe(true);
    expect(store.outboxRows().filter((r) => r.kind === "presale_hold").map((r) => r.status)).toEqual(["pending"]);
    expect(store.reservePresale(f, t + 1)).toEqual({ ok: true, held: true });
    expect(store.outboxRows().filter((r) => r.kind === "presale_hold")).toHaveLength(1);

    const v = await makeVouch(store, f, t + 10);
    const other = joiner(store, f, "", v.codeHash, t + 10, { ipPrefix: "10.201.0.0/24" }).humanId;
    store.processDue(t + 10 + 100_001);
    expect(store.human(other)!.status).toBe("proven");
    expect(store.reservePresale(other, t + 200_000)).toEqual({ ok: false, error: "full" });
    expect(store.presaleHeld(other)).toBe(false);

    store.cancelPresale(f, t + 200_001);
    expect(store.presaleHeld(f)).toBe(false);
    expect(store.outboxRows().filter((r) => r.kind === "presale_hold").map((r) => r.status)).toEqual(["cancelled"]);
    expect(store.reservePresale(other, t + 200_002)).toEqual({ ok: true, held: true });
    expect(store.presaleHeld(other)).toBe(true);

    store.rename(f, "Calm Otter 123", t + 200_003);
    expect(store.human(f)!.name).toBe("Calm Otter 123");
    expect(store.rename(f, "Other Otter 123", t + 200_004)).toEqual({ ok: false, error: "once" });
  });

  it("removed human's probation subtree must re-prove and 3 removals in a subtree freeze its top human", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 1000 });
    const now = 6_000_000_000;
    const f = await makeProvenFounder(store, founderCodeHash, now, 1_000_000);
    let t = now + 1_000_001;

    // F -> A -> B -> (P, Q)
    const aV = await makeVouch(store, f, t, "a");
    const a = joiner(store, f, "", aV.codeHash, t, { ipPrefix: "10.100.0.0/24" }).humanId;
    store.processDue(t + 1_000_001);
    store.credit(a, 200, "outside_earn", null, t);
    t += 11 * MIN;
    const bV = await makeVouch(store, a, t, "b");
    const b = joiner(store, a, "", bV.codeHash, t, { ipPrefix: "10.101.0.0/24" }).humanId;
    store.processDue(t + 1_000_001);
    store.credit(b, 200, "outside_earn", null, t);
    t += 11 * MIN;
    const p = (await probationChild(store, b, t, "10.102.0.0/24", "p"));
    t += 11 * MIN;
    const q = (await probationChild(store, b, t, "10.103.0.0/24", "q"));
    expect(store.human(p)!.status).toBe("probation");
    expect(store.human(q)!.status).toBe("probation");

    const dB = store.flagHuman(a, b, t) as any;
    expect(dB.ok).toBe(true);
    store.resolveDispute(dB.disputeId, false, t + 1);
    expect(store.human(b)!.status).toBe("removed");
    expect(store.human(p)!.status).toBe("disputed");
    expect(store.human(q)!.status).toBe("disputed");
    expect(store.db.all("SELECT reason FROM disputes WHERE id = ?", store.openDisputeFor(p)!.id)[0]).toEqual({ reason: "subtree" });

    // Build a separate branch where removals come from two vouchers under A: subtree top A gets frozen at 3 removals.
    const { store: s2, founderCodeHash: fh2 } = await makeStore({ disputeSeconds: 1000 });
    const n2 = 7_000_000_000;
    const f2 = await makeProvenFounderTracker(s2, fh2, n2, 1_000_000);
    let u = n2 + 1_000_001;
    const a2V = await makeVouch(s2, f2, u, "a2");
    const a2 = joiner(s2, f2, "", a2V.codeHash, u, { ipPrefix: "10.110.0.0/24" }).humanId;
    s2.processDue(u + 1_000_001);
    s2.credit(a2, 300, "outside_earn", null, u);
    u += 11 * MIN;
    const b2V = await makeVouch(s2, a2, u, "b2");
    const b2 = joiner(s2, a2, "", b2V.codeHash, u, { ipPrefix: "10.111.0.0/24" }).humanId;
    s2.processDue(u + 1_000_001);
    s2.credit(b2, 200, "outside_earn", null, u);
    u += 11 * MIN;
    const c2V = await makeVouch(s2, a2, u, "c2");
    const c2 = joiner(s2, a2, "", c2V.codeHash, u, { ipPrefix: "10.112.0.0/24" }).humanId;
    s2.processDue(u + 1_000_001);
    s2.credit(c2, 200, "outside_earn", null, u);
    u += 11 * MIN;
    const x1 = await probationChild(s2, b2, u, "10.113.0.0/24", "x1");
    u += 11 * MIN;
    const x2 = await probationChild(s2, b2, u, "10.114.0.0/24", "x2");
    u += 11 * MIN;
    const x3 = await probationChild(s2, c2, u, "10.115.0.0/24", "x3");
    expect(s2.human(a2)!.frozen).toBe(0);
    for (const target of [x1, x2, x3]) {
      const d = s2.flagHuman(f2, target, u) as any;
      expect(d.ok).toBe(true);
      s2.resolveDispute(d.disputeId, false, u + 1);
    }
    expect(s2.human(a2)!.frozen).toBe(1);
    expect(s2.createVouch(a2, "hash-frozen-subtree", u + 2)).toEqual({ ok: false, error: "frozen" });
  });
});

async function makeProvenFounderTracker(store: any, founderCodeHash: string, now: number, disputeMs: number) {
  return makeProvenFounder(store, founderCodeHash, now, disputeMs);
}
