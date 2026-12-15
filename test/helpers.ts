import { DatabaseSync } from "node:sqlite";
import { createHash, generateKeyPairSync, sign as nodeSign, type KeyObject } from "node:crypto";
import { Store, type StoreConfig } from "../src/store";
import type { SqlDb } from "../src/db";
import { randomB64u, sha256Hex } from "../src/typing";

export function nodeDb(): { db: SqlDb; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  let depth = 0;
  const db: SqlDb = {
    all<T>(query: string, ...args: any[]): T[] {
      return raw.prepare(query).all(...args) as unknown as T[];
    },
    run(query: string, ...args: any[]): number {
      return Number(raw.prepare(query).run(...args).changes);
    },
    execScript(sql: string): void {
      raw.exec(sql);
    },
    tx<T>(fn: () => T): T {
      if (depth > 0) {
        depth++;
        try { return fn(); } finally { depth--; }
      }
      depth++;
      raw.exec("BEGIN");
      try {
        const out = fn();
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
  };
  return { db, raw };
}

export async function makeStore(opts: Partial<StoreConfig> & { founderCode?: string; now?: number } = {}) {
  const founderCode = opts.founderCode ?? "FOUNDER-TEST-CODE";
  const founderCodeHash = await sha256Hex(founderCode);
  const { db, raw } = nodeDb();
  const forkSecret = opts.forkSecret ?? "test-ticket-secret";
  const store = new Store(db, {
    disputeSeconds: opts.disputeSeconds ?? 100,
    founderCodeHash,
    founderStanding: opts.founderStanding ?? 1000,
    standingPerDay: opts.standingPerDay ?? 3,
    standingCap: opts.standingCap ?? 100,
    vouchStake: opts.vouchStake ?? 25,
    vouchLockDays: opts.vouchLockDays ?? 14,
    presaleCap: opts.presaleCap ?? 100,
    forkSecret,
  });
  return { store, db, raw, founderCode, founderCodeHash, forkSecret };
}

let seq = 1000;

export function registerHuman(
  store: Store,
  opts: {
    founder?: boolean;
    codeHash: string;
    voucherId?: string | null;
    ipPrefix?: string;
    ipKey?: string;
    now: number;
    name?: string;
    credentialId?: string;
    tokenHash?: string;
  },
): { humanId: string; interviewId: string } {
  const n = ++seq;
  const humanId = "h" + n + "-" + randomB64u(4);
  const challenge = "ch" + n + "-" + randomB64u(4);
  store.saveChallenge(challenge, "register", opts.now, {});
  const out = store.completeRegistration({
    challenge,
    humanId,
    name: opts.name ?? "Calm Otter " + String(n % 1000).padStart(3, "0"),
    credentialId: opts.credentialId ?? "cred" + n + "-" + randomB64u(4),
    publicKey: "pub" + n,
    codeHash: opts.codeHash,
    founder: !!opts.founder,
    voucherId: opts.voucherId ?? null,
    ipKey: opts.ipKey ?? "ip-" + n,
    ipPrefix: opts.ipPrefix ?? "10." + (n % 200) + ".0.0/24",
    tokenHash: opts.tokenHash ?? "tok" + n + "-" + randomB64u(4),
    seed: randomB64u(16),
    now: opts.now,
  });
  return { humanId: out.human.id, interviewId: out.interview.id };
}

export async function makeProvenFounder(store: Store, founderCodeHash: string, now: number, disputeMs: number): Promise<string> {
  const r = registerHuman(store, { founder: true, codeHash: founderCodeHash, now });
  store.admitApplicant(r.humanId, now, false);
  store.processDue(now + disputeMs + 1);
  return r.humanId;
}

export async function makeVouch(store: Store, voucherId: string, now: number, seed = "invite") {
  const code = seed + "-" + randomB64u(8);
  const codeHash = await sha256Hex(code);
  const res = store.createVouch(voucherId, codeHash, now);
  if (!res.ok) throw new Error("vouch_failed:" + res.error);
  return { code, codeHash };
}

export function joiner(
  store: Store,
  voucherId: string,
  founderCodeHash: string,
  voucherCodeHash: string,
  now: number,
  opts: { ipPrefix?: string; ipKey?: string } = {},
) {
  const r = registerHuman(store, {
    founder: voucherId === "",
    codeHash: voucherId === "" ? founderCodeHash : voucherCodeHash,
    voucherId: voucherId === "" ? null : voucherId,
    now,
    ipPrefix: opts.ipPrefix ?? "10." + ((seq * 7) % 250) + ".0.0/24",
    ipKey: opts.ipKey ?? "ip-" + seq,
  });
  store.admitApplicant(r.humanId, now, false);
  return r;
}

function sha(data: Uint8Array | string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

function b64u(bytes: Uint8Array | Buffer): string {
  return Buffer.from(bytes).toString("base64url");
}

function cborHead(major: number, len: number): Uint8Array {
  if (len < 24) return Uint8Array.of((major << 5) | len);
  if (len < 256) return Uint8Array.of((major << 5) | 24, len);
  if (len < 65536) return Uint8Array.of((major << 5) | 25, (len >> 8) & 255, len & 255);
  return Uint8Array.of((major << 5) | 26, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function cbor(value: any): Uint8Array {
  if (typeof value === "number") {
    if (value >= 0) return cborHead(0, value);
    return cborHead(1, -1 - value);
  }
  if (typeof value === "string") {
    const b = new TextEncoder().encode(value);
    return concat([cborHead(3, b.length), b]);
  }
  if (value instanceof Uint8Array) {
    return concat([cborHead(2, value.length), value]);
  }
  if (Array.isArray(value)) {
    return concat([cborHead(4, value.length), ...value.map(cbor)]);
  }
  if (value instanceof Map) {
    const parts: Uint8Array[] = [cborHead(5, value.size)];
    for (const [k, v] of value.entries()) parts.push(cbor(k), cbor(v));
    return concat(parts);
  }
  const entries = Object.entries(value);
  const parts: Uint8Array[] = [cborHead(5, entries.length)];
  for (const [k, v] of entries) parts.push(cbor(k), cbor(v));
  return concat(parts);
}

export interface VirtualAuthenticator {
  credentialId: string;
  privateKey: KeyObject;
  rpId: string;
  origin: string;
  counters: { registration: number; login: number };
  registration(opts: { challenge: string; uv?: boolean; origin?: string; rpId?: string; counter?: number }): any;
  assertion(opts: { challenge: string; uv?: boolean; origin?: string; rpId?: string; counter?: number }): any;
}

export function makeAuthenticator(credentialSeed: string, rpId = "humanchat.fyi", origin = "https://humanchat.fyi"): VirtualAuthenticator {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  const credentialId = sha(credentialSeed).subarray(0, 16);
  const cose = new Map<number, any>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, new Uint8Array(x)],
    [-3, new Uint8Array(y)],
  ]);
  const auth: VirtualAuthenticator = {
    credentialId: b64u(credentialId),
    privateKey,
    rpId,
    origin,
    counters: { registration: 0, login: 0 },
    registration(o) {
      const rp = o.rpId ?? rpId;
      const org = o.origin ?? origin;
      const flags = o.uv === false ? 0x41 : 0x45;
      const counter = o.counter ?? 0;
      const counterBytes = Uint8Array.of((counter >>> 24) & 255, (counter >>> 16) & 255, (counter >>> 8) & 255, counter & 255);
      const credIdLen = Uint8Array.of((credentialId.length >> 8) & 255, credentialId.length & 255);
      const authData = concat([
        sha(rp),
        Uint8Array.of(flags),
        counterBytes,
        new Uint8Array(16),
        credIdLen,
        credentialId,
        cbor(cose),
      ]);
      const attObj = cbor({ fmt: "none", attStmt: {}, authData });
      const clientData = JSON.stringify({ type: "webauthn.create", challenge: o.challenge, origin: org, crossOrigin: false });
      return {
        id: auth.credentialId,
        rawId: auth.credentialId,
        type: "public-key",
        response: {
          clientDataJSON: b64u(new TextEncoder().encode(clientData)),
          attestationObject: b64u(attObj),
        },
        clientExtensionResults: {},
      };
    },
    assertion(o) {
      const rp = o.rpId ?? rpId;
      const org = o.origin ?? origin;
      const flags = o.uv === false ? 0x01 : 0x05;
      const counter = o.counter ?? 0;
      const authData = concat([
        sha(rp),
        Uint8Array.of(flags),
        Uint8Array.of((counter >>> 24) & 255, (counter >>> 16) & 255, (counter >>> 8) & 255, counter & 255),
      ]);
      const clientData = JSON.stringify({ type: "webauthn.get", challenge: o.challenge, origin: org, crossOrigin: false });
      const clientDataBytes = new TextEncoder().encode(clientData);
      const dataToSign = concat([authData, sha(clientDataBytes)]);
      const sig = nodeSign("sha256", Buffer.from(dataToSign), privateKey);
      return {
        id: auth.credentialId,
        rawId: auth.credentialId,
        type: "public-key",
        response: {
          clientDataJSON: b64u(clientDataBytes),
          authenticatorData: b64u(authData),
          signature: b64u(sig),
        },
        clientExtensionResults: {},
      };
    },
  };
  return auth;
}
