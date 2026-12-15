import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPairSync } from "node:crypto";
import { Ledger, type Env } from "../src/index";
import { Store, StoreError, type InterviewProgress } from "../src/store";
import { cfDb } from "../src/db";
import { sha256HexSync, signTicket, audienceNullifier } from "../src/tickets";
import { callProver } from "../src/provers";
import { looksScripted, type EditEvent } from "../src/typing";
import { makeStore, registerHuman } from "./helpers";

const ORIGIN = "https://humanchat.fyi";

function makeTicketKey(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
}

/** Minimal SqlStorage facade backed by node:sqlite. rowsWritten deliberately
 * over-counts index writes like Cloudflare's cursor does, so tests exercise
 * the `SELECT changes()` based run() count. */
function fakeSqlStorage(raw: DatabaseSync) {
  return {
    exec(query: string, ...args: any[]) {
      if (args.length === 0 && /;\s*\S/.test(query)) {
        raw.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const stmt = raw.prepare(query);
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
        const rows = stmt.all(...args);
        return { toArray: () => rows, rowsWritten: 0 };
      }
      const info = stmt.run(...args);
      const changes = Number(info.changes);
      return { toArray: () => [], rowsWritten: changes * 2 };
    },
  };
}

class FakeSocket {
  sent: any[] = [];
  closed: { code: number; reason: string } | null = null;
  private att: any = null;
  constructor(private sockets?: Set<FakeSocket>) {}
  send(data: string): void {
    if (this.closed) throw new Error("closed");
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000, reason = ""): void {
    if (!this.closed) {
      this.closed = { code, reason };
      this.sockets?.delete(this);
    }
  }
  serializeAttachment(value: any): void {
    this.att = JSON.parse(JSON.stringify(value));
  }
  deserializeAttachment(): any {
    return this.att ? JSON.parse(JSON.stringify(this.att)) : null;
  }
}

let lastPair: { client: FakeSocket; server: FakeSocket } | null = null;
let activeSockets: Set<FakeSocket> | null = null;

async function withUpgradeGlobals<T>(sockets: Set<FakeSocket>, fn: () => Promise<T>): Promise<T> {
  const originalPair = (globalThis as any).WebSocketPair;
  const OriginalResponse = globalThis.Response;
  activeSockets = sockets;
  lastPair = null;
  (globalThis as any).WebSocketPair = function () {
    const server = new FakeSocket(activeSockets ?? undefined);
    const client = new FakeSocket();
    lastPair = { client, server };
    return [client, server];
  };
  (globalThis as any).Response = function (body: any, init: any = {}) {
    if (init && init.status === 101) {
      return { status: 101, webSocket: init.webSocket, headers: new Headers() };
    }
    return new OriginalResponse(body, init);
  };
  try {
    return await fn();
  } finally {
    (globalThis as any).WebSocketPair = originalPair;
    globalThis.Response = OriginalResponse;
  }
}

async function makeLedger() {
  const raw = new DatabaseSync(":memory:");
  const sql = fakeSqlStorage(raw);
  const sockets = new Set<FakeSocket>();
  const ctx: any = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        raw.exec("BEGIN");
        try {
          const out = fn();
          raw.exec("COMMIT");
          return out;
        } catch (e) {
          raw.exec("ROLLBACK");
          throw e;
        }
      },
      setAlarm: async () => {},
    },
    acceptWebSocket(ws: FakeSocket) {
      sockets.add(ws);
    },
    getWebSockets() {
      return Array.from(sockets);
    },
  };
  const env: Env = {
    ASSETS: { fetch: async () => new Response("asset") } as any,
    LEDGER: {} as any,
    RP_ID: "humanchat.fyi",
    ORIGIN,
    PROVER_URL: "https://prover.test",
    DISPUTE_SECONDS: "86400",
    FOUNDER_STANDING: "1000",
    STANDING_PER_DAY: "3",
    STANDING_CAP: "100",
    VOUCH_STAKE: "25",
    VOUCH_LOCK_DAYS: "14",
    PRESALE_CAP: "100",
    FOUNDER_CODE: "FOUNDER-TEST-CODE",
    TICKET_KEY: makeTicketKey(),
  };
  const ledger = new Ledger(ctx, env);
  const store = await ledger.store();
  return { ledger, store, ctx, env, raw, sockets };
}

async function upgradeInterview(
  ledger: Ledger,
  store: Store,
  sockets: Set<FakeSocket>,
  token: string,
  interviewId: string,
): Promise<any> {
  const request = new Request(ORIGIN + "/ws?mode=interview&id=" + interviewId, {
    headers: {
      upgrade: "websocket",
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      cookie: "__Host-hc=" + token,
    },
  });
  let socket: FakeSocket | null = null;
  await withUpgradeGlobals(sockets, async () => {
    await (ledger as any).handleUpgrade(request, store, new URL(request.url));
    socket = lastPair?.server ?? null;
  });
  if (!socket) throw new Error("no socket");
  return socket;
}

function typedEdits(text: string, start: number): EditEvent[] {
  const third = Math.min(5, text.length);
  const defs: [number, number, string][] = [
    [start, 0, text.slice(0, 1)],
    [start + 400, 1, text.slice(1, third)],
    [start + 800, third, text.slice(third)],
  ];
  const out: EditEvent[] = [];
  for (const [t, at, ins] of defs) {
    if (!ins) continue;
    out.push({ t, at, del: 0, ins });
  }
  return out;
}

function typedAnswer(text: string, start: number) {
  const edits = typedEdits(text, start);
  return { text, startedAt: start, finishedAt: start + 900, edits };
}

function setQ2Progress(
  store: Store,
  interviewId: string,
  opts: { answers: InterviewProgress["answers"]; nonce?: string; base?: number },
) {
  const iv = store.getInterview(interviewId)!;
  const p = store.interviewProgress(iv);
  const base = opts.base ?? Date.now();
  p.qIndex = 2;
  p.stage = "asking";
  p.answers = opts.answers;
  p.questionStartedAt = base - 1000;
  p.draft = "I had toast";
  p.edits = [
    { t: base - 950, at: 0, del: 0, ins: "I" },
    { t: base - 550, at: 1, del: 0, ins: " had" },
    { t: base - 150, at: 5, del: 0, ins: " toast" },
  ];
  p.questionNonce = opts.nonce ?? "q2-nonce";
  p.lastSeq = 0;
  store.saveProgress(interviewId, p);
  return p;
}

async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 2));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  activeSockets = null;
  lastPair = null;
});

describe("gate: interview admission and replay protection", () => {
  it("refuses admission when stored answers fail the server typing floor or are missing/malformed", async () => {
    for (const storedAnswers of [
      // malformed: wrong rebuilt text / single burst for an earlier answer
      [typedAnswer("I ate toast", 10_000), { text: "I ate toast", startedAt: 20_000, finishedAt: 20_900, edits: [{ t: 20_000, at: 0, del: 0, ins: "I ate toast" }] }],
      // missing: only one stored answer before the current final (total becomes 2)
      [typedAnswer("I ate toast", 10_000)],
    ]) {
      const { ledger, store, sockets } = await makeLedger();
      const token = "applicant-token-" + Math.random();
      const tokenHash = sha256HexSync(token);
      const now = Date.now();
      const r = registerHuman(store, {
        founder: true,
        codeHash: store.cfg.founderCodeHash,
        now,
        tokenHash,
        ipPrefix: "10.1.0.0/24",
        ipKey: "ip-typing-" + Math.random(),
      });
      setQ2Progress(store, r.interviewId, { answers: storedAnswers, base: Date.now() });
      let proverCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async () => {
        proverCalls++;
        return new Response(JSON.stringify({ challenge: "c", bits: 0 }), { status: 200 });
      }));

      const socket = await upgradeInterview(ledger, store, sockets, token, r.interviewId);
      const question = socket.sent.find((m: any) => m.type === "question");
      expect(question.index).toBe(2);
      await ledger.webSocketMessage(socket, JSON.stringify({
        type: "final",
        index: 2,
        nonce: "q2-nonce",
        seq: 1,
        text: "I had toast",
      }));
      const done = socket.sent.find((m: any) => m.type === "done");
      expect(done).toBeTruthy();
      expect(done.admitted).toBe(false);
      expect(done.reason).toBe("typing");
      expect(proverCalls).toBe(0);
      expect(store.human(r.humanId)!.status).toBe("applicant");
      expect(store.getInterview(r.interviewId)!.status).toBe("rejected");
    }
  });

  it("claims scoring once: reconnect while scoring is told it is under way and no second prover run starts", async () => {
    const { ledger, store, sockets } = await makeLedger();
    const token = "scoring-token-" + Math.random();
    const tokenHash = sha256HexSync(token);
    const now = Date.now();
    const r = registerHuman(store, {
      founder: true,
      codeHash: store.cfg.founderCodeHash,
      now,
      tokenHash,
      ipPrefix: "10.2.0.0/24",
      ipKey: "ip-scoring-" + Math.random(),
    });
    setQ2Progress(store, r.interviewId, {
      answers: [typedAnswer("I ate toast", now - 5000), typedAnswer("I had soup", now - 3000)],
      base: now,
    });

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let proverCalls = 0;
    const RealResponse = Response;
    vi.stubGlobal("fetch", vi.fn(async (input: any) => {
      const url = String(input);
      if (url.endsWith("/v1/pow-challenge")) {
        return new RealResponse(JSON.stringify({ challenge: "ch" + Math.random(), bits: 0 }), { status: 200 });
      }
      if (url.endsWith("/v1/chat/completions")) {
        proverCalls++;
        await gate;
        return new RealResponse(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ human: 90, why: "natural typing and detail" }) } }],
        }), { status: 200 });
      }
      return new RealResponse("no", { status: 404 });
    }));

    const initial = await upgradeInterview(ledger, store, sockets, token, r.interviewId);
    const finalPromise = ledger.webSocketMessage(initial, JSON.stringify({
      type: "final",
      index: 2,
      nonce: "q2-nonce",
      seq: 1,
      text: "I had toast",
    }));
    await waitFor(() => proverCalls === 3);
    expect(store.interviewProgress(store.getInterview(r.interviewId)!).stage).toBe("scoring");

    const reconnected = await upgradeInterview(ledger, store, sockets, token, r.interviewId);
    expect(reconnected.sent.some((m: any) => m.type === "scoring")).toBe(true);
    expect(reconnected.sent.filter((m: any) => m.type === "prover" && m.state === "pending")).toHaveLength(3);
    await new Promise((r) => setTimeout(r, 10));
    expect(proverCalls).toBe(3);

    // A duplicate final during scoring is rejected without starting another run.
    await ledger.webSocketMessage(reconnected, JSON.stringify({
      type: "final",
      index: 2,
      nonce: "q2-nonce",
      seq: 1,
      text: "I had toast",
    }));
    expect(proverCalls).toBe(3);
    expect(reconnected.sent.some((m: any) => m.type === "error")).toBe(true);

    releaseGate();
    await finalPromise;
    await waitFor(() => reconnected.sent.some((m: any) => m.type === "done"));
    const doneFrames = reconnected.sent.filter((m: any) => m.type === "done");
    expect(doneFrames).toHaveLength(1);
    expect(doneFrames[0]).toMatchObject({ admitted: true, status: "probation", cleared: false });
    expect(proverCalls).toBe(3);
    expect(store.human(r.humanId)!.status).toBe("probation");
  });

  it("rejects replayed, duplicate, out-of-order and wrong-question interview frames without changing the draft", async () => {
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const { ledger, store, sockets } = await makeLedger();
    const token = "replay-token-" + Math.random();
    const tokenHash = sha256HexSync(token);
    const r = registerHuman(store, {
      founder: true,
      codeHash: store.cfg.founderCodeHash,
      now: clock,
      tokenHash,
      ipPrefix: "10.3.0.0/24",
      ipKey: "ip-replay-" + Math.random(),
    });
    const socket = await upgradeInterview(ledger, store, sockets, token, r.interviewId);
    const q0 = socket.sent.find((m: any) => m.type === "question");
    expect(q0.index).toBe(0);
    expect(q0.seq).toBe(0);
    expect(typeof q0.nonce).toBe("string");
    const nonce0 = q0.nonce as string;

    clock += 100;
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 0, nonce: nonce0, seq: 1, at: 0, del: 0, ins: "I",
    }));
    let p = store.interviewProgress(store.getInterview(r.interviewId)!);
    expect(p.draft).toBe("I");
    expect(p.lastSeq).toBe(1);

    // duplicate sequence number with different content: rejected, draft unchanged
    clock += 100;
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 0, nonce: nonce0, seq: 1, at: 0, del: 0, ins: "X",
    }));
    expect(socket.sent.at(-1)).toEqual({ type: "error", code: "replay" });
    p = store.interviewProgress(store.getInterview(r.interviewId)!);
    expect(p.draft).toBe("I");
    expect(p.edits).toHaveLength(1);

    // stale sequence 0
    clock += 50;
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 0, nonce: nonce0, seq: 0, at: 0, del: 0, ins: "Y",
    }));
    expect(socket.sent.at(-1)).toEqual({ type: "error", code: "replay" });
    expect(store.interviewProgress(store.getInterview(r.interviewId)!).draft).toBe("I");

    // out-of-order: advance to 3 then replay lower sequence 2
    clock += 150;
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 0, nonce: nonce0, seq: 3, at: 1, del: 0, ins: " had",
    }));
    expect(store.interviewProgress(store.getInterview(r.interviewId)!).draft).toBe("I had");
    clock += 50;
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 0, nonce: nonce0, seq: 2, at: 2, del: 0, ins: "XXX",
    }));
    expect(socket.sent.at(-1)).toEqual({ type: "error", code: "replay" });
    expect(store.interviewProgress(store.getInterview(r.interviewId)!).draft).toBe("I had");

    // wrong question index / nonce
    clock += 50;
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 1, nonce: nonce0, seq: 4, at: 0, del: 0, ins: "Z",
    }));
    expect(socket.sent.at(-1)).toEqual({ type: "error", code: "replay" });
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 0, nonce: "wrong-nonce", seq: 4, at: 0, del: 0, ins: "Z",
    }));
    expect(socket.sent.at(-1)).toEqual({ type: "error", code: "replay" });
    expect(store.interviewProgress(store.getInterview(r.interviewId)!).draft).toBe("I had");

    // complete the first answer validly: 3 edits over >=700ms
    clock += 400;
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 0, nonce: nonce0, seq: 4, at: 5, del: 0, ins: " toast",
    }));
    clock += 100;
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "final", index: 0, nonce: nonce0, seq: 5, text: "I had toast",
    }));
    p = store.interviewProgress(store.getInterview(r.interviewId)!);
    expect(p.qIndex).toBe(1);
    expect(p.answers).toHaveLength(1);
    const q1 = socket.sent.filter((m: any) => m.type === "question").at(-1);
    expect(q1.index).toBe(1);
    expect(q1.seq).toBe(0);
    expect(q1.nonce).not.toBe(nonce0);

    // replay old question's final and edit: rejected, no new answer
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "final", index: 0, nonce: nonce0, seq: 5, text: "I had toast",
    }));
    expect(socket.sent.at(-1)).toEqual({ type: "error", code: "replay" });
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 0, nonce: nonce0, seq: 6, at: 0, del: 0, ins: "Q",
    }));
    expect(socket.sent.at(-1)).toEqual({ type: "error", code: "replay" });
    p = store.interviewProgress(store.getInterview(r.interviewId)!);
    expect(p.answers).toHaveLength(1);
    expect(p.qIndex).toBe(1);
    expect(p.draft).toBe("");

    // new question accepts only its own nonce and monotonic sequence
    clock += 100;
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 1, nonce: q1.nonce, seq: 1, at: 0, del: 0, ins: "A",
    }));
    expect(store.interviewProgress(store.getInterview(r.interviewId)!).draft).toBe("A");
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 1, nonce: q1.nonce, seq: 1, at: 0, del: 0, ins: "B",
    }));
    expect(socket.sent.at(-1)).toEqual({ type: "error", code: "replay" });
    expect(store.interviewProgress(store.getInterview(r.interviewId)!).draft).toBe("A");
  });

  it("ignores a late prover result after the interview was already decided", async () => {
    const { ledger, store, sockets } = await makeLedger();
    const token = "late-token-" + Math.random();
    const tokenHash = sha256HexSync(token);
    const now = Date.now();
    const r = registerHuman(store, {
      founder: true,
      codeHash: store.cfg.founderCodeHash,
      now,
      tokenHash,
      ipPrefix: "10.4.0.0/24",
      ipKey: "ip-late-" + Math.random(),
    });
    setQ2Progress(store, r.interviewId, {
      answers: [typedAnswer("I ate toast", now - 5000), typedAnswer("I had soup", now - 3000)],
      base: now,
    });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let proverCalls = 0;
    const RealResponse = Response;
    vi.stubGlobal("fetch", vi.fn(async (input: any) => {
      if (String(input).endsWith("/v1/pow-challenge")) {
        return new RealResponse(JSON.stringify({ challenge: "late" + Math.random(), bits: 0 }), { status: 200 });
      }
      proverCalls++;
      await gate;
      return new RealResponse(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ human: 95, why: "very human answer" }) } }],
      }), { status: 200 });
    }));
    const socket = await upgradeInterview(ledger, store, sockets, token, r.interviewId);
    const scoringPromise = ledger.webSocketMessage(socket, JSON.stringify({
      type: "final", index: 2, nonce: "q2-nonce", seq: 1, text: "I had toast",
    }));
    await waitFor(() => proverCalls === 3);
    // The interview is closed/decided while provers are still in flight.
    const iv = store.getInterview(r.interviewId)!;
    store.failInterview(iv, "closed", Date.now());
    releaseGate();
    await scoringPromise;
    expect(store.human(r.humanId)!.status).toBe("applicant");
    expect(store.getInterview(r.interviewId)!.status).toBe("rejected");
    expect(socket.sent.some((m: any) => m.type === "done" && m.admitted)).toBe(false);
  });
});

describe("gate: challenge, session and ticket replay", () => {
  it("consumes challenges once, binds kind and expiry, and rejects concurrent/duplicate use", async () => {
    const { store, founderCodeHash } = await makeStore();
    const now = 1_000_000;
    const reg = registerHuman(store, {
      founder: true,
      codeHash: founderCodeHash,
      credentialId: "cred-challenge",
      tokenHash: "tok-init",
      now,
    });

    store.saveChallenge("ch-reg", "register", now, {});
    expect(store.peekChallenge("ch-reg", "login", now)).toBeNull();
    expect(store.consumeChallenge("ch-reg", "login", now)).toBe(false);
    expect(store.consumeChallenge("ch-reg", "register", now + 299_999)).toBe(true);
    expect(store.consumeChallenge("ch-reg", "register", now + 1)).toBe(false);
    expect(() => store.completeRegistration({
      challenge: "ch-reg",
      humanId: "h-other",
      name: "Calm Otter 999",
      credentialId: "cred-other",
      publicKey: "pub",
      codeHash: founderCodeHash,
      founder: true,
      voucherId: null,
      ipKey: "ip-other",
      ipPrefix: "10.9.0.0/24",
      tokenHash: "tok-other",
      seed: "seed",
      now: now + 1,
    })).toThrow(StoreError);

    store.saveChallenge("ch-exp", "register", now, {});
    expect(store.peekChallenge("ch-exp", "register", now + 300_000)).toBeNull();
    expect(store.consumeChallenge("ch-exp", "register", now + 300_000)).toBe(false);

    store.saveChallenge("ch-login", "login", now, {});
    const consumed = await Promise.all([
      Promise.resolve().then(() => store.consumeChallenge("ch-login", "login", now + 1)),
      Promise.resolve().then(() => store.consumeChallenge("ch-login", "login", now + 1)),
    ]);
    expect(consumed.filter(Boolean)).toHaveLength(1);

    // Login challenge is kind-bound and single-use even at the completion layer.
    store.saveChallenge("ch-register-kind", "register", now, {});
    expect(() => store.completeLogin("ch-register-kind", "tok-x", reg.humanId, "cred-challenge", 0, now + 2))
      .toThrow(StoreError);
    store.saveChallenge("ch-login-once", "login", now, {});
    store.completeLogin("ch-login-once", "tok-a", reg.humanId, "cred-challenge", 0, now + 3);
    expect(() => store.completeLogin("ch-login-once", "tok-b", reg.humanId, "cred-challenge", 0, now + 4))
      .toThrow(StoreError);
  });

  it("rejects replayed session cookies after logout, expiry or removal", async () => {
    const { store, founderCodeHash } = await makeStore();
    const now = 2_000_000;
    const reg = registerHuman(store, { founder: true, codeHash: founderCodeHash, tokenHash: "tok-1", now });
    const expiresAt = now + 12 * 3600000;
    expect(store.getSession("tok-1", now + 1)).not.toBeNull();
    expect(store.getSession("tok-1", expiresAt)).toBeNull();
    store.deleteSession("tok-1");
    expect(store.getSession("tok-1", now + 2)).toBeNull();

    store.createSession(reg.humanId, "tok-removed", now);
    expect(store.getSession("tok-removed", now + 3)).not.toBeNull();
    store.removeHuman(reg.humanId, now + 4);
    expect(store.getSession("tok-removed", now + 5)).toBeNull();
  });

  it("burns ticket jti once under concurrent redemption through the ledger", async () => {
    const { ledger, store } = await makeLedger();
    const ticketKey = ledger.env.TICKET_KEY!;
    const signed = signTicket(ticketKey, {
      audience: "zoo",
      subject: audienceNullifier(ticketKey, "zoo", "human-ticket-test"),
      issuer: ORIGIN,
      now: Date.now(),
    });
    const redeem = () => ledger.fetch(new Request(ORIGIN + "/api/ticket/redeem", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ticket: signed.ticket }),
    }));
    const [a, b] = await Promise.all([redeem(), redeem()]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409]);
    const payload = await (a.status === 200 ? a : b).json() as any;
    expect(payload).toMatchObject({ ok: true, audience: "zoo" });
    const rejected = await (a.status === 409 ? a : b).json() as any;
    expect(rejected).toEqual({ ok: false, error: "used" });

    const expired = signTicket(ticketKey, {
      audience: "zoo",
      subject: audienceNullifier(ticketKey, "zoo", "human-ticket-test"),
      issuer: ORIGIN,
      now: Date.now() - 120000,
    });
    const expiredRes = await ledger.fetch(new Request(ORIGIN + "/api/ticket/redeem", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ticket: expired.ticket }),
    }));
    expect(expiredRes.status).toBe(401);
    expect(await expiredRes.json()).toEqual({ ok: false, error: "invalid" });

    // Cookie replay after logout through HTTP is rejected.
    const token = "cookie-token-" + Math.random();
    registerHuman(store, {
      founder: true,
      codeHash: store.cfg.founderCodeHash,
      tokenHash: sha256HexSync(token),
      now: Date.now(),
      ipKey: "ip-cookie-" + Math.random(),
    });
    const meReq = () => ledger.fetch(new Request(ORIGIN + "/api/me", {
      headers: { cookie: "__Host-hc=" + token },
    }));
    expect((await meReq()).status).toBe(200);
    const logout = await ledger.fetch(new Request(ORIGIN + "/api/logout", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        cookie: "__Host-hc=" + token,
        "content-type": "application/json",
      },
      body: "{}",
    }));
    expect(logout.status).toBe(200);
    expect((await meReq()).status).toBe(401);
  });

  it("rejects an existing interview socket after logout", async () => {
    const { ledger, store, sockets } = await makeLedger();
    const token = "ws-logout-" + Math.random();
    const tokenHash = sha256HexSync(token);
    const r = registerHuman(store, {
      founder: true,
      codeHash: store.cfg.founderCodeHash,
      tokenHash,
      now: Date.now(),
      ipKey: "ip-ws-logout-" + Math.random(),
    });
    const socket = await upgradeInterview(ledger, store, sockets, token, r.interviewId);
    const q = socket.sent.find((m: any) => m.type === "question");
    const logout = await ledger.fetch(new Request(ORIGIN + "/api/logout", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        cookie: "__Host-hc=" + token,
        "content-type": "application/json",
      },
      body: "{}",
    }));
    expect(logout.status).toBe(200);
    await ledger.webSocketMessage(socket, JSON.stringify({
      type: "edit", index: 0, nonce: q.nonce, seq: 1, at: 0, del: 0, ins: "I",
    }));
    expect(socket.sent.at(-1)).toEqual({ type: "error", code: "auth" });
    expect(socket.closed?.code).toBe(4002);
    expect(store.interviewProgress(store.getInterview(r.interviewId)!).draft).toBe("");
  });

  it("cfDb.run reports true changed rows even when rowsWritten counts index writes", async () => {
    const raw = new DatabaseSync(":memory:");
    const db = cfDb(fakeSqlStorage(raw) as any, (fn) => {
      raw.exec("BEGIN");
      try {
        const out = fn();
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    });
    const s = new Store(db, {
      disputeSeconds: 100,
      founderCodeHash: "",
      forkSecret: "x",
    });
    expect(db.run("INSERT INTO jtis(jti, expires_at) VALUES (?, ?)", "run-once", 10)).toBe(1);
    expect(db.run("INSERT OR IGNORE INTO jtis(jti, expires_at) VALUES (?, ?)", "run-once", 10)).toBe(0);
    const now = 5_000_000;
    expect(s.burnJti("jti-real", now + 60_000, now)).toBe(true);
    expect(s.burnJti("jti-real", now + 60_000, now + 1)).toBe(false);
  });
});

describe("gate: prover timeout and untrusted-output hardening", () => {
  it("does not flag steady ordinary typing with a few ms of jitter as scripted", () => {
    const gaps = [73, 72, 72, 72, 72, 72, 70, 72, 73, 72, 72, 72, 72, 71, 72, 72, 72, 72, 72];
    let t = 1000;
    const human = gaps.map((g, i) => {
      t += g;
      return { t, at: i, del: 0, ins: "a" };
    });
    expect(looksScripted(human)).toBe(false);
    const robot = Array.from({ length: 20 }, (_, i) => ({ t: 1000 + i * 50, at: i, del: 0, ins: "a" }));
    expect(looksScripted(robot)).toBe(true);
  });

  it("times out when a prover stalls while reading the response body", async () => {
    const RealResponse = Response;
    const fetchImpl = (async (input: any) => {
      if (String(input).endsWith("/v1/pow-challenge")) {
        return new RealResponse(JSON.stringify({ challenge: "body-stall", bits: 0 }), { status: 200 });
      }
      return { ok: true, status: 200, json: () => new Promise(() => {}) } as any;
    }) as typeof fetch;
    const input = { questions: ["q"], answers: ["a"], timing: [{ edits: 3, durationMs: 1000 }] };
    const started = Date.now();
    const result = await callProver("https://prover.test", 0, input, { fetchImpl, timeoutMs: 40 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    expect(result.pass).toBe(false);
    expect(result.busy).toBe(true);
    if (!result.ok) expect(result.reason).toBe("timeout");
  });

  it("counts non-2xx prover and challenge responses as NO/busy", async () => {
    const input = { questions: ["q"], answers: ["a"], timing: [{ edits: 3, durationMs: 1000 }] };
    const powFail = (async () => new Response("down", { status: 503 })) as typeof fetch;
    const a = await callProver("https://prover.test", 0, input, { fetchImpl: powFail, timeoutMs: 200 });
    expect(a.ok).toBe(false);
    expect(a.busy).toBe(true);
    if (!a.ok) expect(a.reason).toBe("pow_http");
    const chatFail = (async (url: any) => {
      if (String(url).endsWith("/v1/pow-challenge")) {
        return new Response(JSON.stringify({ challenge: "c", bits: 0 }), { status: 200 });
      }
      return new Response("down", { status: 500 });
    }) as typeof fetch;
    const b = await callProver("https://prover.test", 0, input, { fetchImpl: chatFail, timeoutMs: 200 });
    expect(b.ok).toBe(false);
    expect(b.busy).toBe(true);
    if (!b.ok) expect(b.reason).toBe("prover_http");
  });
});
