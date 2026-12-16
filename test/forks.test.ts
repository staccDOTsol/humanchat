import { describe, expect, it } from "vitest";
import { forkCommitment } from "../src/tickets";
import { utcDay } from "../src/typing";
import { joiner, makeProvenFounder, makeStore, makeVouch, registerHuman } from "./helpers";

describe("forks, outbox and public fork list", () => {
  it("writes one minted fork row in the same transaction as becoming proven", async () => {
    const { store, raw, founderCodeHash, forkSecret } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 4, 10, 12, 0, 0);
    const f = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const v = await makeVouch(store, f, t);
    const child = joiner(store, f, "", v.codeHash, t, { ipPrefix: "10.150.0.0/24" }).humanId;

    // Admission already mints the probation human's fork row.
    const admittedFork = store.forkFor(child)!;
    expect(admittedFork.status).toBe("minted");
    expect(admittedFork.created).toBe(t);
    expect(admittedFork.commitment).toBe(forkCommitment(forkSecret, child));

    // Make the fork insert fail during promotion: promotion must roll back completely (same transaction).
    raw.exec("CREATE TRIGGER fail_fork BEFORE INSERT ON forks BEGIN SELECT RAISE(ABORT, 'fork_fail'); END");
    expect(() => store.processDue(t + 100_001)).toThrow();
    expect(store.human(child)!.status).toBe("probation");
    expect(store.db.all("SELECT id FROM forks WHERE human_id = ?", child)).toHaveLength(1);
    expect(store.balance(child)).toBe(0);
    raw.exec("DROP TRIGGER fail_fork");

    store.processDue(t + 100_001);
    expect(store.human(child)!.status).toBe("proven");
    const forks = raw.prepare("SELECT human_id, commitment, status, created FROM forks WHERE human_id = ?").all(child) as any[];
    expect(forks).toHaveLength(1);
    expect(forks[0].status).toBe("minted");
    expect(forks[0].created).toBe(t);
    expect(forks[0].commitment).toBe(forkCommitment(forkSecret, child));
    expect(store.balance(child)).toBe(0);
  });

  it("public list exposes only commitment, created (UTC day) and status, ordered by commitment", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 5, 1, 8, 0, 0);
    const f = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    let t = now + 100_001;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const v = await makeVouch(store, f, t, "fk" + i);
      const r = joiner(store, f, "", v.codeHash, t, { ipPrefix: "10." + (160 + i) + ".0.0/24" });
      ids.push(r.humanId);
      store.processDue(t + 100_001);
      t += 11 * 60000;
    }
    const list = store.forksList();
    expect(list).toHaveLength(4);
    const keys = Object.keys(list[0]!).sort();
    expect(keys).toEqual(["commitment", "created", "status"]);
    for (const item of list) {
      expect(item.commitment).toMatch(/^[0-9a-f]{64}$/);
      expect(item.created).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(["minted", "live", "delisted"]).toContain(item.status);
      expect(JSON.stringify(item)).not.toContain("Otter");
    }
    const sorted = [...list].sort((a, b) => a.commitment.localeCompare(b.commitment));
    expect(list).toEqual(sorted);
    const first = rawFork(store, ids[0]!);
    expect(list.find((x) => x.commitment === first.commitment)!.created).toBe(utcDay(first.created));
  });

  it("delists a removed human's fork immediately and writes a matching pending outbox row", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 6, 1, 8, 0, 0);
    const f = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    const v = await makeVouch(store, f, t);
    const child = joiner(store, f, "", v.codeHash, t, { ipPrefix: "10.170.0.0/24" }).humanId;
    store.processDue(t + 100_001);
    const commitment = store.forkFor(child)!.commitment;
    expect(store.forksList().find((x) => x.commitment === commitment)!.status).toBe("minted");

    const d = store.flagHuman(f, child, t + 200_000) as any;
    expect(d.ok).toBe(true);
    store.resolveDispute(d.disputeId, false, t + 200_001);
    expect(store.human(child)!.status).toBe("removed");
    expect(store.forkFor(child)!.status).toBe("delisted");
    expect(store.forksList().find((x) => x.commitment === commitment)!.status).toBe("delisted");

    const outbox = store.outboxRows();
    const row = outbox.find((x) => x.kind === "fork_settlement" && x.human_id === child);
    expect(row).toBeTruthy();
    expect(row!.status).toBe("pending");
    expect(JSON.parse(row!.payload)).toEqual({ commitment, action: "delisted" });
  });

  it("keeps fork data out of chat history and other responses", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = Date.UTC(2026, 7, 1, 8, 0, 0);
    const f = await makeProvenFounder(store, founderCodeHash, now, 100_000);
    const t = now + 100_001;
    store.addMessage(f, "lounge", "hello", t);
    const history = store.history("lounge");
    expect(history).toHaveLength(1);
    const serialized = JSON.stringify(history);
    expect(serialized).not.toContain("commitment");
    expect(serialized).not.toContain("fork");
    const keys = Object.keys(history[0]!).sort();
    expect(keys).toEqual(["at", "author", "id", "name", "power", "rank", "room", "standing", "text"]);
  });
});

function rawFork(store: any, humanId: string) {
  return store.db.all("SELECT human_id, commitment, status, created FROM forks WHERE human_id = ?", humanId)[0];
}
