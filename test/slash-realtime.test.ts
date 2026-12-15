import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { Ledger } from "../src/index";
import { sha256HexSync } from "../src/tickets";
import {
  joiner, makeProvenFounder, makeStore, makeVouch,
} from "./helpers";

const DAY = 86400000;
const MIN = 60000;

function probationChild(store: any, voucherId: string, now: number, ip: string, seed: string) {
  return makeVouch(store, voucherId, now, seed).then((v) => {
    const r = joiner(store, voucherId, "", v.codeHash, now, { ipPrefix: ip });
    return r.humanId;
  });
}

function fakeLedger(raw: DatabaseSync, env: any, sockets: any[] = []) {
  const ctx: any = {
    storage: {
      sql: {
        exec(query: string, ...args: any[]) {
          const q = query.trim().toLowerCase();
          if (/^(select|pragma|with)\b/.test(q)) {
            const rows = raw.prepare(query).all(...args);
            return { toArray: () => rows, rowsWritten: 0 };
          }
          if (query.includes(";")) {
            raw.exec(query);
            return { toArray: () => [], rowsWritten: 0 };
          }
          const info = raw.prepare(query).run(...args);
          return { toArray: () => [], rowsWritten: Number(info.changes) };
        },
      },
      transactionSync: <T>(fn: () => T): T => fn(),
      setAlarm: async () => {},
    },
    getWebSockets: () => sockets,
  };
  const envFull = {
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
    FOUNDER_CODE: "test-founder-code",
    TICKET_KEY: "test-ticket-secret",
    ...env,
  };
  return { ledger: new Ledger(ctx, envFull), env: envFull };
}

function fakeWs(humanId: string) {
  const sent: any[] = [];
  const closed: [number, string][] = [];
  return {
    humanId, sent, closed,
    deserializeAttachment: () => ({
      wsId: "ws-" + humanId,
      humanId,
      tokenHash: "tok",
      mode: "chat",
      room: "lounge",
    }),
    send: (raw: string) => sent.push(JSON.parse(raw)),
    close: (code: number, reason: string) => closed.push([code, reason]),
  };
}

describe("slash notices and realtime vouch-graph dissemination", () => {
  it("queues notices for the debited voucher and voucher's voucher, with no notice for the removed self", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 1000 });
    const now = 8_000_000_000;
    const f = await makeProvenFounder(store, founderCodeHash, now, 1_000_000);
    let t = now + 1_000_001;
    const aV = await makeVouch(store, f, t, "a");
    const a = joiner(store, f, "", aV.codeHash, t, { ipPrefix: "10.120.0.0/24" }).humanId;
    store.processDue(t + 1_000_001);
    store.credit(a, 100, "outside_earn", null, t);
    t += 11 * MIN;
    const bV = await makeVouch(store, a, t, "b");
    const b = joiner(store, a, "", bV.codeHash, t, { ipPrefix: "10.121.0.0/24" }).humanId;

    const d = store.flagHuman(f, b, t) as any;
    expect(d.ok).toBe(true);
    store.drainKicked();
    expect(store.resolveDispute(d.disputeId, false, t + 1)).toEqual({ targetId: b, passed: false });

    const notices = store.drainSlashNotices();
    expect(notices.map((n) => n.humanId).sort()).toEqual([a, f].sort());
    const aNotice = notices.find((n) => n.humanId === a)!;
    expect(aNotice).toMatchObject({
      removed: b, standing: 75, delta: 0, slashes: 1, frozen: false, status: "proven", reprove: false,
    });
    const fNotice = notices.find((n) => n.humanId === f)!;
    expect(fNotice).toMatchObject({
      removed: b, standing: 965, delta: -10, slashes: 0, frozen: false, status: "proven", reprove: false,
    });
    expect(notices.some((n) => n.humanId === b)).toBe(false);
    expect(store.drainSlashNotices()).toEqual([]);
    expect(store.human(b)!.status).toBe("removed");
    expect(store.human(a)!.slashes).toBe(1);
    expect(store.balance(a)).toBe(75);
    expect(store.balance(f)).toBe(965);

    const serialized = JSON.stringify(notices);
    expect(serialized).not.toContain(bV.code);
    expect(serialized).not.toContain(aV.code);
    expect(serialized).not.toContain("fork");
    expect(serialized).not.toContain("commitment");
    expect(serialized).not.toContain("10.121.0.0/24");
  });

  it("notifies unlocked vouch slash delta, frozen voucher, and probation newcomers opened for re-prove", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 1000 });
    const now = 9_000_000_000;
    const f = await makeProvenFounder(store, founderCodeHash, now, 1_000_000);
    let t = now + 1_000_001;
    const aV = await makeVouch(store, f, t, "a2");
    const a = joiner(store, f, "", aV.codeHash, t, { ipPrefix: "10.122.0.0/24" }).humanId;
    store.processDue(t + 1_000_001);
    store.credit(a, 500, "outside_earn", null, t);
    t += 11 * MIN;
    const b1 = await probationChild(store, a, t, "10.123.0.0/24", "b1");
    t += 11 * MIN;
    const b2 = await probationChild(store, a, t, "10.124.0.0/24", "b2");
    t += 11 * MIN;
    const c = await probationChild(store, a, t, "10.125.0.0/24", "c");
    expect(store.human(c)!.status).toBe("probation");

    const d1 = store.flagHuman(f, b1, t) as any;
    expect(d1.ok).toBe(true);
    store.resolveDispute(d1.disputeId, false, t + 1);
    store.drainSlashNotices();
    store.drainKicked();

    const d2 = store.flagHuman(f, b2, t + 2) as any;
    expect(d2.ok).toBe(true);
    store.resolveDispute(d2.disputeId, false, t + 3);
    const notices = store.drainSlashNotices();
    expect(notices.map((n) => n.humanId).sort()).toEqual([a, c, f].sort());
    const aNotice = notices.find((n) => n.humanId === a)!;
    expect(aNotice).toMatchObject({
      removed: b2, slashes: 2, frozen: true, status: "proven", reprove: false,
    });
    expect(aNotice.standing).toBe(store.balance(a));
    const cNotice = notices.find((n) => n.humanId === c)!;
    expect(cNotice).toMatchObject({
      removed: b2, standing: 0, delta: 0, slashes: 0, frozen: false, status: "disputed", reprove: true,
    });
    const fNotice = notices.find((n) => n.humanId === f)!;
    expect(fNotice.delta).toBe(-10);
    expect(store.human(c)!.status).toBe("disputed");
    expect(store.openDisputeFor(c)!.id).toBeTruthy();
    expect(store.kicked.has(c)).toBe(true);

    // Unlocked vouch now slash-debits free standing and reports the -25 delta.
    const { store: s2, founderCodeHash: fh2 } = await makeStore({ disputeSeconds: 100 });
    const n2 = 9_500_000_000;
    const f2 = await makeProvenFounder(s2, fh2, n2, 100_000);
    const t2 = n2 + 100_001;
    const code = await makeVouch(s2, f2, t2, "free");
    const child = joiner(s2, f2, "", code.codeHash, t2, { ipPrefix: "10.126.0.0/24" }).humanId;
    s2.processDue(t2 + 100_001);
    s2.processDue(t2 + 14 * DAY);
    const d = s2.flagHuman(f2, child, t2 + 14 * DAY + 10) as any;
    expect(d.ok).toBe(true);
    s2.drainSlashNotices();
    s2.resolveDispute(d.disputeId, false, t2 + 14 * DAY + 11);
    const freeNotice = s2.drainSlashNotices().find((n) => n.humanId === f2)!;
    expect(freeNotice).toMatchObject({ removed: child, delta: -25, slashes: 1, frozen: false });
    expect(freeNotice.standing).toBe(s2.balance(f2));
  });

  it("notifies probation descendants moved to dispute", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 1000 });
    const now = 10_000_000_000;
    const f = await makeProvenFounder(store, founderCodeHash, now, 1_000_000);
    let t = now + 1_000_001;
    const aV = await makeVouch(store, f, t, "a3");
    const a = joiner(store, f, "", aV.codeHash, t, { ipPrefix: "10.127.0.0/24" }).humanId;
    store.processDue(t + 1_000_001);
    store.credit(a, 500, "outside_earn", null, t);
    t += 11 * MIN;
    const bV = await makeVouch(store, a, t, "b3");
    const b = joiner(store, a, "", bV.codeHash, t, { ipPrefix: "10.128.0.0/24" }).humanId;
    store.processDue(t + 1_000_001);
    store.credit(b, 300, "outside_earn", null, t);
    t += 11 * MIN;
    const p = await probationChild(store, b, t, "10.129.0.0/24", "p3");
    t += 11 * MIN;
    const q = await probationChild(store, b, t, "10.130.0.0/24", "q3");
    expect(store.human(p)!.status).toBe("probation");
    expect(store.human(q)!.status).toBe("probation");

    const dB = store.flagHuman(a, b, t) as any;
    expect(dB.ok).toBe(true);
    store.drainSlashNotices();
    store.resolveDispute(dB.disputeId, false, t + 1);
    const notices = store.drainSlashNotices();
    const byId = new Map(notices.map((n) => [n.humanId, n]));
    expect(byId.get(a)).toMatchObject({ removed: b, slashes: 1, frozen: false });
    expect(byId.get(f)).toMatchObject({ removed: b, delta: -10 });
    expect(byId.get(p)).toMatchObject({ removed: b, status: "disputed", reprove: true, standing: 0, delta: 0 });
    expect(byId.get(q)).toMatchObject({ removed: b, status: "disputed", reprove: true, standing: 0, delta: 0 });
    expect(store.human(p)!.status).toBe("disputed");
    expect(store.human(q)!.status).toBe("disputed");
  });

  it("notifies a subtree top frozen after 3 removals", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 1000 });
    const now = 11_000_000_000;
    const f = await makeProvenFounder(store, founderCodeHash, now, 1_000_000);
    let t = now + 1_000_001;
    const aV = await makeVouch(store, f, t, "top");
    const a = joiner(store, f, "", aV.codeHash, t, { ipPrefix: "10.131.0.0/24" }).humanId;
    store.processDue(t + 1_000_001);
    store.credit(a, 500, "outside_earn", null, t);
    t += 11 * MIN;
    const bV = await makeVouch(store, a, t, "tb");
    const b = joiner(store, a, "", bV.codeHash, t, { ipPrefix: "10.132.0.0/24" }).humanId;
    store.processDue(t + 1_000_001);
    store.credit(b, 300, "outside_earn", null, t);
    t += 11 * MIN;
    const cV = await makeVouch(store, a, t, "tc");
    const c = joiner(store, a, "", cV.codeHash, t, { ipPrefix: "10.133.0.0/24" }).humanId;
    store.processDue(t + 1_000_001);
    store.credit(c, 300, "outside_earn", null, t);
    t += 11 * MIN;
    const x1 = await probationChild(store, b, t, "10.134.0.0/24", "x1");
    t += 11 * MIN;
    const x2 = await probationChild(store, b, t, "10.135.0.0/24", "x2");
    t += 11 * MIN;
    const x3 = await probationChild(store, c, t, "10.136.0.0/24", "x3");
    expect(store.human(a)!.frozen).toBe(0);
    for (const target of [x1, x2, x3]) {
      const d = store.flagHuman(f, target, t) as any;
      expect(d.ok).toBe(true);
      store.resolveDispute(d.disputeId, false, t + 1);
      store.drainKicked();
      if (target !== x3) store.drainSlashNotices();
    }
    const notices = store.drainSlashNotices();
    const aNotice = notices.find((n) => n.humanId === a)!;
    expect(aNotice).toMatchObject({
      removed: x3, frozen: true, status: "proven", reprove: false, delta: -10,
    });
    expect(aNotice.standing).toBe(store.balance(a));
    expect(store.human(a)!.frozen).toBe(1);
  });

  it("alarm flushes slash frames to affected live sockets without closing merely notified ones", async () => {
    const { ledger } = fakeLedger(new DatabaseSync(":memory:"), {});
    const store = await ledger.store();
    const founderCodeHash = sha256HexSync("test-founder-code");
    const now = Date.now() - 10 * DAY;
    const f = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    let t = now + 100_001;
    const aV = await makeVouch(store, f, t, "ra");
    const a = joiner(store, f, "", aV.codeHash, t, { ipPrefix: "10.140.0.0/24" }).humanId;
    store.processDue(t + 100_001);
    store.credit(a, 100, "outside_earn", null, t);
    t += 11 * MIN;
    const bV = await makeVouch(store, a, t, "rb");
    const b = joiner(store, a, "", bV.codeHash, t, { ipPrefix: "10.141.0.0/24" }).humanId;
    store.processDue(t + 100_001);
    store.credit(b, 100, "outside_earn", null, t);
    t += 11 * MIN;
    const pV = await makeVouch(store, b, t, "rp");
    const p = joiner(store, b, "", pV.codeHash, t, { ipPrefix: "10.142.0.0/24" }).humanId;

    const wsA = fakeWs(a);
    const wsF = fakeWs(f);
    const wsP = fakeWs(p);
    const wsB = fakeWs(b);
    const wsStranger = fakeWs("stranger");
    (ledger as any).ctx.getWebSockets = () => [wsA, wsF, wsP, wsB, wsStranger];

    const flag = store.flagHuman(f, b, Date.now()) as any;
    expect(flag.ok).toBe(true);
    store.db.run(
      "UPDATE disputes SET deadline_at = ? WHERE id = ? AND status = 'open'",
      Date.now() - 1, flag.disputeId,
    );
    await ledger.alarm();

    const aSlash = wsA.sent.find((m) => m.type === "slash");
    const fSlash = wsF.sent.find((m) => m.type === "slash");
    const pSlash = wsP.sent.find((m) => m.type === "slash");
    expect(aSlash).toEqual({
      type: "slash",
      removed: b,
      you: {
        standing: 75, delta: 0, slashes: 1, frozen: false, status: "proven", reprove: false,
      },
    });
    expect(fSlash).toEqual({
      type: "slash",
      removed: b,
      you: {
        standing: 965, delta: -10, slashes: 0, frozen: false, status: "proven", reprove: false,
      },
    });
    expect(pSlash).toEqual({
      type: "slash",
      removed: b,
      you: {
        standing: 0, delta: 0, slashes: 0, frozen: false, status: "disputed", reprove: true,
      },
    });
    expect(wsA.closed).toEqual([]);
    expect(wsF.closed).toEqual([]);
    expect(wsP.closed).toEqual([[4001, "closed"]]);
    expect(wsP.sent.map((m) => m.type)).toEqual(["slash", "error"]);
    expect(wsP.sent[1]).toEqual({ type: "error", code: "closed" });
    expect(wsB.sent).toEqual([{ type: "error", code: "closed" }]);
    expect(wsB.closed).toEqual([[4001, "closed"]]);
    expect(wsStranger.sent).toEqual([]);
    expect(wsStranger.closed).toEqual([]);

    const allFrames = JSON.stringify([
      ...wsA.sent, ...wsF.sent, ...wsP.sent, ...wsB.sent, ...wsStranger.sent,
    ]);
    for (const forbidden of [bV.code, pV.code, "fork", "commitment", "flagger", "reason", "credential", "vouch", "10.141.0.0/24"]) {
      expect(allFrames).not.toContain(forbidden);
    }
    expect(store.balance(a)).toBe(75);
    expect(store.balance(f)).toBe(965);
    expect(store.human(b)!.status).toBe("removed");
    expect(store.human(p)!.status).toBe("disputed");

    (ledger as any).ctx.getWebSockets = () => [];
    // No duplicate delivery after the queues drained.
    await ledger.flushKicks(store);
    expect(wsA.sent).toHaveLength(1);
    expect(wsF.sent).toHaveLength(1);
  });
});
