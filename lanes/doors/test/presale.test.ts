import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  MemoryPresaleStorage,
  PresaleCap,
  createHumanDoor,
  createPresaleCap,
  type PresaleStorage,
  type ReserveStorageOutcome,
} from "../src/index.ts";
import { buildKeySet, deriveNullifier } from "../src/issuer.ts";
import { issueWith, makeKey, startHumanChatServer, TEST_NOW, TEST_SECRET } from "./helpers.ts";

function nullifierFor(index: number): Promise<string> {
  return deriveNullifier({ secret: TEST_SECRET, audience: "hashfun-presale", humanId: "human-" + index });
}

test("reserves one spot per nullifier, enforces the cap, and supports cancel and re-reserve", async () => {
  const n1 = await nullifierFor(1);
  const n2 = await nullifierFor(2);
  const n3 = await nullifierFor(3);
  assert.equal(n1.length, 43);

  const presale = createPresaleCap({ cap: 2 });
  assert.ok(presale instanceof PresaleCap);
  assert.deepEqual(await presale.snapshot(), { held: 0, cap: 2, remaining: 2 });

  const first = await presale.reserve(n1);
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.status, "held");
    assert.equal(first.alreadyHeld, false);
    assert.equal(first.held, 1);
    assert.equal(first.remaining, 1);
  }

  // Same human again: idempotent, never consumes a second spot.
  const repeat = await presale.reserve(n1);
  assert.equal(repeat.ok, true);
  if (repeat.ok) {
    assert.equal(repeat.alreadyHeld, true);
    assert.equal(repeat.held, 1);
    assert.equal(repeat.remaining, 1);
  }

  const second = await presale.reserve(n2);
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.equal(second.held, 2);
    assert.equal(second.remaining, 0);
  }

  const full = await presale.reserve(n3);
  assert.equal(full.ok, false);
  if (!full.ok) {
    assert.equal(full.reason, "cap_reached");
    assert.equal(full.held, 2);
    assert.equal(full.remaining, 0);
  }
  assert.deepEqual(await presale.status(n1), { status: "held", held: 2, cap: 2, remaining: 0 });
  assert.deepEqual(await presale.status(n3), { status: "none", held: 2, cap: 2, remaining: 0 });

  const cancelled = await presale.cancel(n1);
  assert.equal(cancelled.ok, true);
  if (cancelled.ok) {
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.held, 1);
    assert.equal(cancelled.remaining, 1);
  }
  const cancelAgain = await presale.cancel(n1);
  assert.equal(cancelAgain.ok, false);
  if (!cancelAgain.ok) assert.equal(cancelAgain.reason, "not_held");

  // The released spot goes to the next human, and the cancelled human may try again later.
  const third = await presale.reserve(n3);
  assert.equal(third.ok, true);
  const n1Again = await presale.reserve(n1);
  assert.equal(n1Again.ok, false);
  if (!n1Again.ok) assert.equal(n1Again.reason, "cap_reached");
  assert.equal((await presale.cancel(n3)).ok, true);
  const n1Retry = await presale.reserve(n1);
  assert.equal(n1Retry.ok, true);
  if (n1Retry.ok) assert.equal(n1Retry.alreadyHeld, false);
  assert.deepEqual(await presale.snapshot(), { held: 2, cap: 2, remaining: 0 });

  // Zero capacity is valid and always full.
  const zero = new PresaleCap({ cap: 0 });
  const zeroReserve = await zero.reserve(n1);
  assert.equal(zeroReserve.ok, false);
  if (!zeroReserve.ok) assert.equal(zeroReserve.reason, "cap_reached");
  assert.deepEqual(await zero.snapshot(), { held: 0, cap: 0, remaining: 0 });

  // Invalid nullifiers are refused without changing state.
  for (const bad of ["", "short", "a".repeat(42), "a".repeat(44), "a".repeat(42) + "=", "a".repeat(42) + "+", 42 as unknown as string]) {
    const reserved = await presale.reserve(bad);
    assert.equal(reserved.ok, false);
    if (!reserved.ok) assert.equal(reserved.reason, "invalid_nullifier");
    const cancelledBad = await presale.cancel(bad);
    assert.equal(cancelledBad.ok, false);
    if (!cancelledBad.ok) assert.equal(cancelledBad.reason, "invalid_nullifier");
    const statusBad = await presale.status(bad);
    assert.equal(statusBad.status, "none");
  }
  assert.deepEqual(await presale.snapshot(), { held: 2, cap: 2, remaining: 0 });

  // Construction validation.
  for (const badCap of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "2" as unknown as number]) {
    assert.throws(() => new PresaleCap({ cap: badCap }), RangeError);
  }
  assert.throws(() => new PresaleCap({ cap: 1, storage: {} as unknown as PresaleStorage }), TypeError);
  assert.throws(() => new PresaleCap(undefined as never), TypeError);
  assert.ok(new MemoryPresaleStorage() instanceof MemoryPresaleStorage);
});

test("serializes concurrent reservations so held spots never exceed cap", async () => {
  class SlowStorage implements PresaleStorage {
    private readonly inner = new MemoryPresaleStorage();
    async reserve(sub: string, cap: number): Promise<ReserveStorageOutcome> {
      await delay(Math.floor(Math.random() * 4));
      return this.inner.reserve(sub, cap);
    }
    async cancel(sub: string): Promise<boolean> {
      await delay(1);
      return this.inner.cancel(sub);
    }
    async has(sub: string): Promise<boolean> {
      await delay(1);
      return this.inner.has(sub);
    }
    async count(): Promise<number> {
      await delay(1);
      return this.inner.count();
    }
    countNow(): number {
      return this.inner.count();
    }
  }

  const storage = new SlowStorage();
  const presale = new PresaleCap({ cap: 3, storage });
  const nullifiers = await Promise.all(Array.from({ length: 25 }, (_, i) => nullifierFor(100 + i)));
  const results = await Promise.all(nullifiers.map((sub) => presale.reserve(sub)));
  const held = results.filter((result) => result.ok);
  const rejected = results.filter((result) => !result.ok);
  assert.equal(held.length, 3);
  assert.equal(rejected.length, 22);
  for (const result of rejected) {
    if (!result.ok) assert.equal(result.reason, "cap_reached");
  }
  assert.equal(storage.countNow(), 3);
  assert.deepEqual(await presale.snapshot(), { held: 3, cap: 3, remaining: 0 });
  const winners = new Set(nullifiers.filter((_, i) => results[i]!.ok));
  assert.equal(winners.size, 3);

  // Many concurrent clicks by the same human: one spot, idempotent successes.
  const single = new PresaleCap({ cap: 1, storage: new SlowStorage() });
  const one = await nullifierFor(200);
  const sameResults = await Promise.all(Array.from({ length: 15 }, () => single.reserve(one)));
  assert.equal(sameResults.every((result) => result.ok), true);
  assert.equal(sameResults.filter((result) => result.ok && !result.alreadyHeld).length, 1);
  assert.equal(sameResults.filter((result) => result.ok && result.alreadyHeld).length, 14);
  assert.deepEqual(await single.snapshot(), { held: 1, cap: 1, remaining: 0 });

  // Cancel and reserve racing: cap is never exceeded at any point.
  const racing = new PresaleCap({ cap: 1, storage: new SlowStorage() });
  const base = await nullifierFor(300);
  const a = await nullifierFor(301);
  const b = await nullifierFor(302);
  const c = await nullifierFor(303);
  assert.equal((await racing.reserve(base)).ok, true);
  const race = await Promise.all([racing.cancel(base), racing.reserve(a), racing.reserve(b), racing.reserve(c)]);
  assert.equal(race[0]!.ok, true);
  const raceWins = [race[1]!, race[2]!, race[3]!].filter((result) => result.ok);
  assert.equal(raceWins.length, 1, "exactly one reservation should take the released spot");
  assert.deepEqual(await racing.snapshot(), { held: 1, cap: 1, remaining: 0 });
});

test("guards against over-cap or failing storage without poisoning the queue", async () => {
  // Storage that ignores cap: PresaleCap's own count check still enforces it.
  class OverCapStorage implements PresaleStorage {
    readonly set = new Set<string>();
    reserve(sub: string, _cap: number): ReserveStorageOutcome {
      if (this.set.has(sub)) return "already_held";
      this.set.add(sub);
      return "held";
    }
    cancel(sub: string): boolean {
      return this.set.delete(sub);
    }
    has(sub: string): boolean {
      return this.set.has(sub);
    }
    count(): number {
      return this.set.size;
    }
  }
  const sloppy = new OverCapStorage();
  const guarded = new PresaleCap({ cap: 2, storage: sloppy });
  const n1 = await nullifierFor(400);
  const n2 = await nullifierFor(401);
  const n3 = await nullifierFor(402);
  assert.equal((await guarded.reserve(n1)).ok, true);
  assert.equal((await guarded.reserve(n2)).ok, true);
  const blocked = await guarded.reserve(n3);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.reason, "cap_reached");
  assert.equal(sloppy.set.size, 2);

  // A store failure rejects that call but later calls still work.
  const inner = new MemoryPresaleStorage();
  let failOnce = true;
  const flaky: PresaleStorage = {
    reserve(sub, cap) {
      if (failOnce) {
        failOnce = false;
        throw new Error("db unavailable");
      }
      return inner.reserve(sub, cap);
    },
    cancel: (sub) => inner.cancel(sub),
    has: (sub) => inner.has(sub),
    count: () => inner.count(),
  };
  const flakyCap = new PresaleCap({ cap: 1, storage: flaky });
  const n4 = await nullifierFor(403);
  await assert.rejects(flakyCap.reserve(n4), /db unavailable/);
  const retry = await flakyCap.reserve(n4);
  assert.equal(retry.ok, true);
  assert.equal((await flakyCap.snapshot()).held, 1);
  assert.equal((await flakyCap.cancel(n4)).ok, true);
  assert.equal((await flakyCap.snapshot()).held, 0);
});

test("keys presale spots on ticket sub so one proven human gets one spot across tickets", async (t) => {
  const key = await makeKey("hc-presale-a");
  let now = TEST_NOW;
  const server = await startHumanChatServer({ keys: buildKeySet([key.publicKeyEntry], 30), now: () => now });
  t.after(() => server.close());
  const door = createHumanDoor({
    audience: "hashfun-presale",
    keysUrl: server.keysUrl,
    redeemUrl: server.redeemUrl,
    now: () => now,
  });
  const presale = new PresaleCap({ cap: 2 });

  const ticketA1 = await door.verify((await issueWith(key, { audience: "hashfun-presale", humanId: "human-a" })).ticket);
  const ticketA2 = await door.verify((await issueWith(key, { audience: "hashfun-presale", humanId: "human-a" })).ticket);
  const ticketB = await door.verify((await issueWith(key, { audience: "hashfun-presale", humanId: "human-b" })).ticket);
  const ticketC = await door.verify((await issueWith(key, { audience: "hashfun-presale", humanId: "human-c" })).ticket);
  assert.equal(ticketA1.ok && ticketA2.ok && ticketB.ok && ticketC.ok, true);
  if (!ticketA1.ok || !ticketA2.ok || !ticketB.ok || !ticketC.ok) return;
  assert.equal(ticketA1.sub, ticketA2.sub);
  assert.notEqual(ticketA1.sub, ticketB.sub);

  const a1 = await presale.reserve(ticketA1.sub);
  assert.equal(a1.ok, true);
  assert.equal(a1.ok && a1.alreadyHeld, false);
  const a2 = await presale.reserve(ticketA2.sub);
  assert.equal(a2.ok, true);
  assert.equal(a2.ok && a2.alreadyHeld, true);
  assert.equal(a2.ok && a2.held, 1);

  const b = await presale.reserve(ticketB.sub);
  assert.equal(b.ok, true);
  assert.equal(b.ok && b.held, 2);
  const c = await presale.reserve(ticketC.sub);
  assert.equal(c.ok, false);
  if (!c.ok) assert.equal(c.reason, "cap_reached");

  assert.equal((await presale.cancel(ticketA1.sub)).ok, true);
  const cAfterCancel = await presale.reserve(ticketC.sub);
  assert.equal(cAfterCancel.ok, true);
  assert.equal(cAfterCancel.ok && cAfterCancel.held, 2);
  assert.deepEqual(await presale.status(ticketA1.sub), { status: "none", held: 2, cap: 2, remaining: 0 });

  now += 1_000;
  // A ticket for a different audience is refused by the presale door.
  const zooTicket = await issueWith(key, { audience: "zoo", humanId: "human-a" });
  const wrong = await door.verify(zooTicket.ticket);
  assert.equal(wrong.ok, false);
  if (!wrong.ok) assert.equal(wrong.code, "wrong_audience");
  assert.equal(server.store.size, 4);
});
