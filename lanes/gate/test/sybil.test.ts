import { describe, expect, it } from "vitest";
import { sybilBound, type SybilParams } from "../src/sybil";
import { sha256HexSync } from "../src/tickets";
import { makeProvenFounder, makeStore, registerHuman } from "./helpers";

const DAY = 86400000;
const HOUR = 3600000;

describe("sybilBound closed form", () => {
  it("bounds vouches with stake locking and 14-day unlock", () => {
    const p = { standing: 25, stake: 25, lockDays: 14 };
    expect(sybilBound(p, 0)).toBe(0);
    expect(sybilBound(p, 1)).toBe(1);
    expect(sybilBound(p, 14)).toBe(1);
    expect(sybilBound(p, 15)).toBe(2);
    expect(sybilBound(p, 28)).toBe(2);
    expect(sybilBound(p, 29)).toBe(3);
    expect(sybilBound({ standing: 50, stake: 25, lockDays: 14 }, 14)).toBe(2);
    expect(sybilBound({ standing: 50, stake: 25, lockDays: 14 }, 29)).toBe(6);
    expect(sybilBound({ standing: 1000, stake: 25, lockDays: 14 }, 14)).toBe(40);
    expect(sybilBound({ standing: 1000, stake: 25, lockDays: 14 }, 15)).toBe(80);
    expect(sybilBound({ standing: 1000, stake: 25, lockDays: 14 }, 28)).toBe(80);
    expect(sybilBound({ standing: 1000, stake: 25, lockDays: 14 }, 29)).toBe(120);
  });

  it("uses default SPEC parameters and accepts aliases", () => {
    expect(sybilBound({ standing: 25 }, 14)).toBe(1);
    expect(sybilBound({ standing: 25 }, 15)).toBe(2);
    expect(sybilBound({ initialStanding: 50, vouchStake: 25, vouchLockDays: 14 }, 14)).toBe(2);
    expect(sybilBound({ standing: 0, stake: 25, lockDays: 14 }, 30)).toBe(0);
  });

  it("counts only standing earned from outside (aggregate or per proven human)", () => {
    expect(sybilBound({ standing: 0, outsideStandingPerDay: 25 }, 5)).toBe(5);
    expect(sybilBound({ standing: 0, outsideStandingPerDay: 25, outsideStandingCap: 50 }, 10)).toBe(2);
    expect(sybilBound({ standing: 25, outsideStandingPerDay: 3 }, 10)).toBeGreaterThan(1);
    const perNode = sybilBound({
      standing: 25, stake: 25, lockDays: 14,
      earnPerProvenPerDay: 3, earnCapPerHuman: 100, proveDays: 1,
    }, 20);
    expect(perNode).toBeGreaterThan(1);
  });
});

async function simulate(params: Required<Pick<SybilParams, "standing" | "stake" | "lockDays">> & SybilParams, days: number): Promise<number> {
  const start = Date.UTC(2026, 0, 1, 0, 0, 0);
  return (async () => {
    const { store, founderCodeHash } = await makeStore({
      disputeSeconds: 100,
      founderStanding: params.standing ?? 0,
      vouchStake: params.stake ?? 25,
      vouchLockDays: params.lockDays ?? 14,
      standingPerDay: params.earnPerProvenPerDay ?? params.standingPerDay ?? 0,
      standingCap: params.earnCapPerHuman ?? 100,
    });
    const root = await makeProvenFounder(store, founderCodeHash, start, 100_000);
    const base = start + 100_001;
    const earnPerNode = params.earnPerProvenPerDay ?? params.standingPerDay ?? 0;
    const earnCapNode = params.earnCapPerHuman ?? 100;
    const outsidePerDay = params.outsideStandingPerDay ?? 0;
    const outsideCap = params.outsideStandingCap ?? Number.POSITIVE_INFINITY;
    let outsideAdded = 0;
    const nodeEarned = new Map<string, number>();
    let admissions = 0;
    let ipSeq = 0;

    for (let d = 0; d < days; d++) {
      for (let h = 0; h < 24; h++) {
        const now = base + d * DAY + h * HOUR;
        store.processDue(now);
        if (h === 0) {
          if (outsidePerDay > 0) {
            const add = Math.min(outsidePerDay, Math.max(0, outsideCap - outsideAdded));
            if (add > 0) { store.credit(root, Math.floor(add), "outside_earn", "sim", now); outsideAdded += add; }
          }
          if (earnPerNode > 0) {
            const proven = store.db.all<{ id: string }>("SELECT id FROM humans WHERE status = 'proven'");
            for (const p of proven) {
              const already = nodeEarned.get(p.id) ?? 0;
              const add = Math.min(earnPerNode, Math.max(0, earnCapNode - already));
              if (add > 0) {
                store.credit(p.id, add, "outside_earn", "sim-node", now);
                nodeEarned.set(p.id, already + add);
              }
            }
          }
        }
        const proven = store.db.all<{ id: string }>("SELECT id FROM humans WHERE status = 'proven'");
        for (const p of proven) {
          if (store.balance(p.id) < (params.stake ?? 25)) continue;
          const codeHash = sha256HexSync("sim-code-" + ipSeq);
          const v = store.createVouch(p.id, codeHash, now);
          if (!v.ok) continue;
          ipSeq++;
          const ipPrefix = "10." + Math.floor(ipSeq / 250) + "." + (ipSeq % 250) + ".0/24";
          const created = registerHuman(store, {
            codeHash, voucherId: p.id, now,
            ipPrefix, ipKey: "sim-ip-" + ipSeq,
          });
          admissions++;
          store.admitApplicant(created.humanId, now, false);
        }
      }
    }
    return admissions;
  })();
}

describe("sybilBound against the store simulation", () => {
  it("simulation never exceeds the bound and matches tight cases", async () => {
    const cases: { params: any; days: number; exact?: number }[] = [
      { params: { standing: 50, stake: 25, lockDays: 14 }, days: 14, exact: 2 },
      { params: { standing: 50, stake: 25, lockDays: 14 }, days: 29, exact: 6 },
      { params: { standing: 100, stake: 25, lockDays: 14 }, days: 15, exact: 8 },
      { params: { standing: 0, stake: 25, lockDays: 14, outsideStandingPerDay: 25 }, days: 5, exact: 5 },
      { params: { standing: 25, stake: 25, lockDays: 14, outsideStandingPerDay: 3, outsideStandingCap: 9 }, days: 20 },
      { params: { standing: 25, stake: 25, lockDays: 14, earnPerProvenPerDay: 3, earnCapPerHuman: 100, proveDays: 1 }, days: 20 },
    ];
    for (const c of cases) {
      const bound = sybilBound(c.params, c.days);
      const actual = await simulate(c.params, c.days);
      expect(actual, JSON.stringify(c.params) + " days=" + c.days).toBeLessThanOrEqual(bound);
      if (c.exact !== undefined) expect(actual).toBe(c.exact);
    }
  });
});
