import { isNullifier } from "./constants.ts";

export type ReserveStorageOutcome = "held" | "already_held" | "cap_reached";

/**
 * Storage backing a presale cap.
 *
 * PresaleCap serializes calls inside one process, so a simple synchronous or
 * async store works there. If several server processes share one store, the
 * store itself must make reserve() atomic (for example a unique constraint on
 * nullifier plus a capacity check inside one transaction).
 */
export interface PresaleStorage {
  reserve(sub: string, cap: number): ReserveStorageOutcome | Promise<ReserveStorageOutcome>;
  /** Returns true if sub was held and is now released. */
  cancel(sub: string): boolean | Promise<boolean>;
  has(sub: string): boolean | Promise<boolean>;
  /** Number of currently held spots. */
  count(): number | Promise<number>;
}

/** Default in-memory storage. Holds at most one spot per nullifier and never more than cap. */
export class MemoryPresaleStorage implements PresaleStorage {
  private readonly held = new Set<string>();

  reserve(sub: string, cap: number): ReserveStorageOutcome {
    if (this.held.has(sub)) return "already_held";
    if (this.held.size >= cap) return "cap_reached";
    this.held.add(sub);
    return "held";
  }

  cancel(sub: string): boolean {
    return this.held.delete(sub);
  }

  has(sub: string): boolean {
    return this.held.has(sub);
  }

  count(): number {
    return this.held.size;
  }
}

export interface PresaleCapOptions {
  /** Maximum number of held spots. Non-negative integer. */
  cap: number;
  storage?: PresaleStorage;
}

export interface PresaleSnapshot {
  held: number;
  cap: number;
  remaining: number;
}

export type ReserveResult =
  | { ok: true; status: "held"; alreadyHeld: boolean; held: number; cap: number; remaining: number }
  | { ok: false; reason: "cap_reached" | "invalid_nullifier"; held: number; cap: number; remaining: number };

export type CancelResult =
  | { ok: true; status: "cancelled"; held: number; cap: number; remaining: number }
  | { ok: false; reason: "not_held" | "invalid_nullifier"; held: number; cap: number; remaining: number };

export interface PresaleStatus extends PresaleSnapshot {
  status: "held" | "none";
}

/**
 * One fixed allocation per proven human, keyed on the per-audience ticket
 * subject (the nullifier). reserve() and cancel() are serialized so concurrent
 * callers can never push held spots past cap.
 */
export class PresaleCap {
  readonly cap: number;
  private readonly storage: PresaleStorage;
  private chain: Promise<void> = Promise.resolve();

  constructor(options: PresaleCapOptions) {
    if (typeof options !== "object" || options === null) throw new TypeError("options are required");
    const cap = options.cap;
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0) {
      throw new RangeError("cap must be a non-negative integer");
    }
    this.cap = cap;
    const storage = options.storage ?? new MemoryPresaleStorage();
    if (
      typeof storage !== "object" ||
      storage === null ||
      typeof storage.reserve !== "function" ||
      typeof storage.cancel !== "function" ||
      typeof storage.has !== "function" ||
      typeof storage.count !== "function"
    ) {
      throw new TypeError("storage must implement reserve, cancel, has and count");
    }
    this.storage = storage;
  }

  private run<T>(task: () => Promise<T> | T): Promise<T> {
    const result = this.chain.then(task);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private snapshotFrom(held: number): PresaleSnapshot {
    return { held, cap: this.cap, remaining: Math.max(0, this.cap - held) };
  }

  reserve(sub: string): Promise<ReserveResult> {
    return this.run(async () => {
      const before = await this.storage.count();
      if (!isNullifier(sub)) {
        return { ok: false, reason: "invalid_nullifier" as const, ...this.snapshotFrom(before) };
      }
      if (await this.storage.has(sub)) {
        return { ok: true, status: "held" as const, alreadyHeld: true, ...this.snapshotFrom(before) };
      }
      if (before >= this.cap) {
        return { ok: false, reason: "cap_reached" as const, ...this.snapshotFrom(before) };
      }
      const outcome = await this.storage.reserve(sub, this.cap);
      if (outcome === "cap_reached") {
        const current = await this.storage.count();
        return { ok: false, reason: "cap_reached" as const, ...this.snapshotFrom(current) };
      }
      const held = await this.storage.count();
      if (outcome === "held" && held > this.cap) {
        // A misbehaving shared store must not leave the presale over capacity.
        await this.storage.cancel(sub);
        const current = await this.storage.count();
        return { ok: false, reason: "cap_reached" as const, ...this.snapshotFrom(current) };
      }
      return {
        ok: true,
        status: "held" as const,
        alreadyHeld: outcome === "already_held",
        ...this.snapshotFrom(held),
      };
    });
  }

  cancel(sub: string): Promise<CancelResult> {
    return this.run(async () => {
      if (!isNullifier(sub)) {
        const held = await this.storage.count();
        return { ok: false, reason: "invalid_nullifier" as const, ...this.snapshotFrom(held) };
      }
      const existed = await this.storage.cancel(sub);
      const held = await this.storage.count();
      if (!existed) {
        return { ok: false, reason: "not_held" as const, ...this.snapshotFrom(held) };
      }
      return { ok: true, status: "cancelled" as const, ...this.snapshotFrom(held) };
    });
  }

  status(sub: string): Promise<PresaleStatus> {
    return this.run(async () => {
      const held = await this.storage.count();
      const isHeld = isNullifier(sub) ? await this.storage.has(sub) : false;
      return { status: isHeld ? ("held" as const) : ("none" as const), ...this.snapshotFrom(held) };
    });
  }

  snapshot(): Promise<PresaleSnapshot> {
    return this.run(async () => this.snapshotFrom(await this.storage.count()));
  }
}

export function createPresaleCap(options: PresaleCapOptions): PresaleCap {
  return new PresaleCap(options);
}
