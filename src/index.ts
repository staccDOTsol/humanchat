import { cfDb } from "./db";
import { normalizeFeedPreset } from "./feed";
import { Store, StoreError, type Human, type InterviewProgress } from "./store";
import {
  makePseudonym, ipPrefix, randomB64u, randomId, rebuild, typingFloor, looksScripted,
  validName, type EditEvent,
} from "./typing";
import {
  authenticationOptions, registrationOptions, challengeFromResponse,
  verifyAuthentication, verifyRegistration,
} from "./webauthn";
import {
  sha256HexSync, audienceNullifier, signTicket, verifyTicket,
  publicJwks, isTicketAudience,
} from "./tickets";
import { runProvers } from "./provers";
import { serverProcessSignal } from "./poh";
import { applyEdit } from "./typing";
import { downloadsResponse } from "./downloads";

export interface Env {
  ASSETS: Fetcher;
  LEDGER: DurableObjectNamespace;
  RP_ID: string;
  ORIGIN: string;
  PROVER_URL: string;
  DISPUTE_SECONDS?: string;
  FOUNDER_STANDING?: string;
  STANDING_PER_DAY?: string;
  STANDING_CAP?: string;
  VOUCH_STAKE?: string;
  VOUCH_LOCK_DAYS?: string;
  PRESALE_CAP?: string;
  FOUNDER_CODE?: string;
  TICKET_KEY?: string;
}

function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

const COOKIE = "__Host-hc";

// Keep in sync with public/.well-known/apple-app-site-association.
const APPLE_APP_SITE_ASSOCIATION = JSON.stringify({
  webcredentials: {
    apps: ["38DS45YWYM.fyi.humanchat.app"],
  },
}, null, 2) + "\n";

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function fail(error: string, status = 400): Response {
  return json({ ok: false, error }, status);
}

function cookieToken(request: Request): string | null {
  const raw = request.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === COOKIE) return rest.join("=") || null;
  }
  return null;
}

function sessionCookie(token: string, maxAge = 43200): string {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function originOk(request: Request, env: Env): boolean {
  return request.headers.get("origin") === env.ORIGIN &&
    request.headers.get("sec-fetch-site") === "same-origin";
}

// Browsers send Origin on a WebSocket handshake, but Chrome does not send Sec-Fetch-Site.
// Origin is set by the browser and is the cross-site check. If Sec-Fetch-Site is present, it must be same-origin.
function wsOriginOk(request: Request, env: Env): boolean {
  if (request.headers.get("origin") !== env.ORIGIN) return false;
  const site = request.headers.get("sec-fetch-site");
  return site === null || site === "same-origin";
}

interface WsAttachment {
  wsId: string;
  humanId: string;
  tokenHash: string;
  mode: "chat" | "interview";
  room: string;
  interviewId?: string;
}

interface SessionInfo {
  human: Human;
  freshUntil: number;
  expiresAt: number;
  tokenHash: string;
}



/** QWEN-BTC index is sats per QWEN. Standing is priced as that many QWEN, arb'd to BTC. */
async function vouchPowerBtc(balance: number): Promise<number | null> {
  try {
    const res = await fetch("https://aichat.fyi/graph/exchange.json?view=catalog", {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const data = await res.json() as { markets?: { symbol?: string; index_price?: number }[] };
    const market = (data.markets ?? []).find((m) => m.symbol === "QWEN-BTC");
    const satsPer = Number(market?.index_price);
    if (!Number.isFinite(satsPer) || satsPer <= 0) return null;
    const amount = Number(balance);
    if (!Number.isFinite(amount)) return null;
    return (amount * satsPer) / 100000000;
  } catch {
    return null;
  }
}

function publicHuman(store: Store, h: Human, session?: SessionInfo | null, now = Date.now()): Record<string, unknown> {
  const active = store.latestActiveInterview(h.id);
  const dispute = h.status === "disputed" ? store.openDisputeFor(h.id) : null;
  const rankInfo = store.tournamentRank(h.id);
  const stake = store.cfg.vouchStake > 0 ? store.cfg.vouchStake : 25;
  const out: Record<string, unknown> = {
    id: h.id,
    name: h.name,
    nameEdited: h.name_edited === 1,
    status: h.status,
    standing: store.balance(h.id),
    balance: store.balance(h.id),
    power: store.vouchPower(h.id),
    vouchStake: stake,
    standingRank: rankInfo.rank,
    rank: rankInfo.rank,
    players: rankInfo.players,
    vouchesReceived: rankInfo.vouchesReceived,
    provenAt: rankInfo.provenAt,
    tieBreaks: rankInfo.tieBreaks,
    freshUntil: session?.freshUntil ?? 0,
    fresh: !!session && session.freshUntil > now,
    presaleHeld: store.presaleHeld(h.id),
    frozen: h.frozen === 1,
  };
  if (active) out.activeInterviewId = active.id;
  if (dispute) out.disputeDeadlineAt = dispute.deadline_at;
  return out;
}

function parseBody(request: Request): Promise<any> {
  return request.json().then((v) => (v && typeof v === "object" ? v : {})).catch(() => null);
}

function ipOf(request: Request): string {
  return request.headers.get("cf-connecting-ip") || "127.0.0.1";
}

function ipKeyOf(request: Request): string {
  return sha256HexSync("humanchat-ip\0" + ipOf(request));
}

function safeSend(ws: WebSocket, data: unknown): void {
  try {
    ws.send(JSON.stringify(data));
  } catch {
    // socket already closed
  }
}

function closeWs(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // already closed
  }
}

export class Ledger implements DurableObject {
  ctx: DurableObjectState;
  env: Env;
  private storePromise: Promise<Store> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  async store(): Promise<Store> {
    if (!this.storePromise) {
      this.storePromise = (async () => {
        const sql = this.ctx.storage.sql;
        const db = cfDb(sql, (fn) => this.ctx.storage.transactionSync(fn));
        const founderCodeHash = this.env.FOUNDER_CODE ? sha256HexSync(this.env.FOUNDER_CODE) : "";
        const store = new Store(db, {
          disputeSeconds: num(this.env.DISPUTE_SECONDS, 86400),
          founderCodeHash,
          founderStanding: num(this.env.FOUNDER_STANDING, 1000),
          standingPerDay: num(this.env.STANDING_PER_DAY, 3),
          standingCap: num(this.env.STANDING_CAP, 100),
          vouchStake: num(this.env.VOUCH_STAKE, 25),
          vouchLockDays: num(this.env.VOUCH_LOCK_DAYS, 14),
          presaleCap: num(this.env.PRESALE_CAP, 100),
          forkSecret: this.env.TICKET_KEY ?? "",
        });
        const now = Date.now();
        store.processDue(now);
        this.flushKicks(store);
        return store;
      })();
    }
    return this.storePromise;
  }

  async schedule(store: Store, now: number): Promise<void> {
    const next = store.nextDueAt(now);
    if (next === null) return;
    try {
      await this.ctx.storage.setAlarm(next > now ? next : now + 1000);
    } catch {
      // alarms unavailable in some local test contexts
    }
  }

  async alarm(): Promise<void> {
    const store = await this.store();
    const now = Date.now();
    store.processDue(now);
    this.flushKicks(store);
    await this.schedule(store, now);
  }

  flushKicks(store: Store): void {
    const notices = store.drainSlashNotices();
    const ids = store.drainKicked();
    if (!notices.length && !ids.length) return;
    const set = new Set(ids);
    const noticesByHuman = new Map<string, typeof notices>();
    for (const notice of notices) {
      const list = noticesByHuman.get(notice.humanId);
      if (list) list.push(notice);
      else noticesByHuman.set(notice.humanId, [notice]);
    }
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att) continue;
      const list = noticesByHuman.get(att.humanId);
      if (list) {
        for (const notice of list) {
          safeSend(ws, {
            type: "slash",
            removed: notice.removed,
            you: {
              standing: notice.standing,
              delta: notice.delta,
              slashes: notice.slashes,
              frozen: notice.frozen,
              status: notice.status,
              reprove: notice.reprove,
            },
          });
        }
      }
      if (!set.has(att.humanId)) continue;
      if (att.mode === "interview") safeSend(ws, { type: "done", admitted: false, reason: "closed", busy: false });
      else safeSend(ws, { type: "error", code: "closed" });
      closeWs(ws, 4001, "closed");
    }
  }

  async fetch(request: Request): Promise<Response> {
    const store = await this.store();
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/ws") return this.handleUpgrade(request, store, url);

    if (path === "/forks.json") {
      if (request.method !== "GET") return fail("method", 405);
      return json({ forks: store.forksList() });
    }
    if (path === "/.well-known/humanchat-keys.json") {
      if (request.method !== "GET") return fail("method", 405);
      if (!this.env.TICKET_KEY) return fail("server", 503);
      return json(publicJwks(this.env.TICKET_KEY));
    }
    if (path.startsWith("/api/")) return this.handleApi(request, store, path);
    return fail("not_found", 404);
  }

  private async sessionFrom(request: Request, store: Store, now: number): Promise<SessionInfo | null> {
    const token = cookieToken(request);
    if (!token) return null;
    const tokenHash = sha256HexSync(token);
    const s = store.getSession(tokenHash, now);
    if (!s) return null;
    return { human: s.human, freshUntil: s.freshUntil, expiresAt: s.expiresAt, tokenHash };
  }

  private async handleApi(request: Request, store: Store, path: string): Promise<Response> {
    const now = Date.now();
    const method = request.method;
    if (method !== "GET" && method !== "POST") return fail("method", 405);
    if (method === "POST" && !originOk(request, this.env)) return fail("origin", 403);

    let body: any = {};
    if (method === "POST") {
      body = await parseBody(request);
      if (body === null) return fail("bad_json", 400);
    }

    const route = method + " " + path;
    try {
      if (method === "POST" && path === "/api/messages") {
        const sess = await this.sessionFrom(request, store, now);
        if (!sess) return fail("auth", 401);
        if (sess.human.status !== "probation" && sess.human.status !== "proven") return fail("not_allowed", 403);
        const room = typeof body.room === "string" && body.room.trim() ? body.room.trim().toLowerCase() : "lounge";
        if (!/^[a-z0-9-]{1,32}$/.test(room)) return fail("room", 400);
        const parts = body.parts;
        if (!Array.isArray(parts) || parts.length < 1) return fail("parts", 400);
        const text = typeof body.text === "string" ? body.text : "";
        const res = store.addMessageWithParts(sess.human.id, room, text, parts, now);
        if (!res.ok) return fail(res.reason, res.reason === "auth" ? 401 : res.reason === "rate" ? 429 : 400);
        const frame = { type: "message", message: res.message };
        for (const otherWs of this.ctx.getWebSockets()) {
          const other = otherWs.deserializeAttachment() as WsAttachment | null;
          if (other && other.mode === "chat" && other.room === room) safeSend(otherWs, frame);
        }
        return json(res);
      }
      const messageAction = method === "POST" ? path.match(/^\/api\/messages\/(\d+)\/(like|reply|repost|quote)$/) : null;
      if (messageAction) {
        const sess = await this.sessionFrom(request, store, now);
        if (!sess) return fail("auth", 401);
        if (sess.human.status !== "probation" && sess.human.status !== "proven") return fail("not_allowed", 403);
        const messageId = Number(messageAction[1]);
        const kind = messageAction[2];
        const text = typeof body.text === "string" ? body.text : "";
        const res = store.engageMessage(sess.human.id, messageId, kind, now, text);
        if (!res.ok) return fail(res.reason, res.reason === "auth" ? 401 : 400);
        const room = store.messageRoom(messageId);
        if (room) {
          const frame = { type: "history", room, messages: store.history(room) };
          for (const otherWs of this.ctx.getWebSockets()) {
            const other = otherWs.deserializeAttachment() as WsAttachment | null;
            if (other && other.mode === "chat" && other.room === room) safeSend(otherWs, frame);
          }
        }
        return json(res);
      }
      const idAction = method === "POST" ? path.match(/^\/api\/(?:posts|feed)\/(\d+)\/(like|repost|quote)$/) : null;
      if (idAction) {
        const sess = await this.sessionFrom(request, store, now);
        if (!sess) return fail("auth", 401);
        if (sess.human.status !== "probation" && sess.human.status !== "proven") return fail("not_allowed", 403);
        const postId = Number(idAction[1]);
        const action = idAction[2];
        if (action === "like") {
          const res = store.toggleLike(sess.human.id, postId, now);
          if (!res.ok) return fail(res.reason, res.reason === "auth" ? 401 : 400);
          return json({ ok: true, liked: res.liked, likes: res.likes });
        }
        let rawParts = body.parts;
        if (rawParts === undefined && (body.mime !== undefined || body.mimeType !== undefined || body.type !== undefined)) {
          rawParts = [{ mime: body.mime ?? body.mimeType ?? body.type, content: body.content ?? body.data }];
        }
        const res = store.addPost(
          sess.human.id,
          body.text,
          null,
          now,
          rawParts,
          action === "repost" ? { repostOf: postId } : { quoteOf: postId },
        );
        if (!res.ok) {
          const status = res.reason === "rate" ? 429 : res.reason === "auth" ? 401 : 400;
          return fail(res.reason, status);
        }
        return json({ ok: true, post: res.post });
      }
      switch (route) {
        case "GET /api/me": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          return json({ ok: true, human: publicHuman(store, sess.human, sess, now) });
        }
        case "GET /api/advanced": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          const advanced = store.advancedFor(sess.human.id, now);
          const powerBtc = await vouchPowerBtc(advanced.balance);
          return json({ ok: true, ...advanced, powerBtc });
        }
        case "GET /api/feed":
        case "GET /api/posts": {
          const sess = await this.sessionFrom(request, store, now);
          const preset = normalizeFeedPreset(new URL(request.url).searchParams.get("preset"));
          const viewer = sess ? sess.human.id : "";
          return json({ ok: true, posts: store.feed(viewer, 200, now, preset) });
        }
        case "GET /api/tournament":
        case "GET /api/rankings":
        case "GET /api/ranking": {
          const table = store.tournament();
          return json({ ok: true, tournament: table, humans: table });
        }
        case "POST /api/like":
        case "POST /api/likes": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "probation" && sess.human.status !== "proven") return fail("not_allowed", 403);
          const postId = body.postId ?? body.post_id ?? body.id;
          if (!Number.isInteger(postId)) return fail("bad_post", 400);
          const res = store.toggleLike(sess.human.id, postId, now);
          if (!res.ok) return fail(res.reason, res.reason === "auth" ? 401 : 400);
          return json({ ok: true, liked: res.liked, likes: res.likes });
        }
        case "GET /api/chat": {
          const roomRaw = new URL(request.url).searchParams.get("room") || "lounge";
          const room = roomRaw.trim().toLowerCase();
          if (!/^[a-z0-9-]{1,32}$/.test(room)) return fail("room", 400);
          const sess = await this.sessionFrom(request, store, now);
          return json({ ok: true, room, messages: store.history(room, sess ? sess.human.id : undefined) });
        }
        case "POST /api/join/options": {
          const code = typeof body.code === "string" ? body.code.trim() : "";
          if (!code || code.length > 256) return fail("invalid_code", 400);
          store.unlockExpired(now);
          const codeHash = sha256HexSync(code);
          const valid = store.validateCodeHash(codeHash, now);
          if (!valid) return fail("invalid_code", 400);
          const ipKey = ipKeyOf(request);
          const limited = store.canStartInterview(codeHash, ipKey, now);
          if (!limited.ok) return fail(limited.error, 429);
          const humanId = randomId();
          const name = makePseudonym();
          const options = await registrationOptions(this.env, humanId, name);
          const challenge = options.challenge as string;
          store.saveChallenge(challenge, "register", now, {
            codeHash,
            founder: valid.kind === "founder",
            voucherId: valid.kind === "vouch" ? valid.voucherId : null,
            humanId,
            name,
            ipKey,
            ipPrefix: ipPrefix(ipOf(request)),
          });
          return json({ ok: true, options });
        }
        case "POST /api/register": {
          const response = body.response;
          const challenge = challengeFromResponse(response);
          if (!challenge) return fail("webauthn_registration", 400);
          const meta = store.peekChallenge(challenge, "register", now);
          if (!meta) return fail("challenge_used", 400);
          let reg;
          try {
            reg = await verifyRegistration(this.env, response, challenge);
          } catch {
            return fail("webauthn_registration", 400);
          }
          const token = randomB64u(32);
          const tokenHash = sha256HexSync(token);
          try {
            const { human, interview } = store.completeRegistration({
              challenge,
              humanId: meta.humanId,
              name: meta.name,
              credentialId: reg.credentialId,
              publicKey: reg.publicKey,
              codeHash: meta.codeHash,
              founder: !!meta.founder,
              voucherId: meta.voucherId ?? null,
              ipKey: meta.ipKey,
              ipPrefix: meta.ipPrefix,
              tokenHash,
              seed: randomB64u(16),
              now,
            });
            await this.schedule(store, now);
            return json(
              { ok: true, status: human.status, interviewId: interview.id },
              200,
              { "set-cookie": sessionCookie(token) },
            );
          } catch (e) {
            if (e instanceof StoreError) {
              const status = e.code.startsWith("rate_") ? 429 : e.code === "cred_exists" ? 409 : 400;
              return fail(e.code, status);
            }
            throw e;
          }
        }
        case "POST /api/login/options": {
          const options = await authenticationOptions(this.env);
          store.saveChallenge(options.challenge as string, "login", now, {});
          return json({ ok: true, options });
        }
        case "POST /api/login/verify": {
          const response = body.response;
          const challenge = challengeFromResponse(response);
          if (!challenge) return fail("invalid", 401);
          const meta = store.peekChallenge(challenge, "login", now);
          if (!meta) return fail("challenge_used", 401);
          const credId = typeof response?.id === "string" ? response.id : "";
          const cred = store.getCredential(credId);
          if (!cred) return fail("invalid", 401);
          const h = store.human(cred.human_id);
          if (!h || h.status === "removed") return fail("invalid", 401);
          let newCounter = 0;
          try {
            const verified = await verifyAuthentication(this.env, response, challenge, {
              id: cred.id, publicKey: cred.public_key, counter: cred.counter,
            });
            newCounter = verified.newCounter;
          } catch {
            return fail("webauthn_authentication", 401);
          }
          const token = randomB64u(32);
          const tokenHash = sha256HexSync(token);
          try {
            const logged = store.completeLogin(challenge, tokenHash, h.id, cred.id, newCounter, now);
            await this.schedule(store, now);
            const sess: SessionInfo = { human: logged, freshUntil: now + 30 * 60000, expiresAt: now + 12 * 3600000, tokenHash };
            return json(
              { ok: true, human: publicHuman(store, logged, sess, now) },
              200,
              { "set-cookie": sessionCookie(token) },
            );
          } catch (e) {
            if (e instanceof StoreError) return fail(e.code, 401);
            throw e;
          }
        }
        case "POST /api/reauth/options": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          const options = await authenticationOptions(this.env, store.humanCredentialIds(sess.human.id));
          store.saveChallenge(options.challenge as string, "reauth", now, { humanId: sess.human.id });
          return json({ ok: true, options });
        }
        case "POST /api/reauth/verify": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          const response = body.response;
          const challenge = challengeFromResponse(response);
          if (!challenge) return fail("invalid", 401);
          const meta = store.peekChallenge(challenge, "reauth", now);
          if (!meta || meta.humanId !== sess.human.id) return fail("challenge_used", 401);
          const credId = typeof response?.id === "string" ? response.id : "";
          const cred = store.getCredential(credId);
          if (!cred || cred.human_id !== sess.human.id) return fail("invalid", 401);
          let newCounter = 0;
          try {
            const verified = await verifyAuthentication(this.env, response, challenge, {
              id: cred.id, publicKey: cred.public_key, counter: cred.counter,
            });
            newCounter = verified.newCounter;
          } catch {
            return fail("webauthn_authentication", 401);
          }
          try {
            store.completeReauth(challenge, sess.tokenHash, sess.human.id, cred.id, newCounter, now);
            return json({ ok: true, freshUntil: now + 30 * 60000 });
          } catch (e) {
            if (e instanceof StoreError) return fail(e.code, 401);
            throw e;
          }
        }
        case "POST /api/device/options": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "proven") return fail("proven_only", 403);
          const ids = store.humanCredentialIds(sess.human.id);
          const options = await registrationOptions(this.env, sess.human.id, sess.human.name, ids);
          store.saveChallenge(options.challenge as string, "device", now, { humanId: sess.human.id });
          return json({ ok: true, options });
        }
        case "POST /api/device/verify": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "proven") return fail("proven_only", 403);
          const response = body.response;
          const challenge = challengeFromResponse(response);
          if (!challenge) return fail("webauthn_registration", 400);
          const meta = store.peekChallenge(challenge, "device", now);
          if (!meta || meta.humanId !== sess.human.id) return fail("challenge_used", 400);
          let reg;
          try {
            reg = await verifyRegistration(this.env, response, challenge);
          } catch {
            return fail("webauthn_registration", 400);
          }
          try {
            store.completeDevice(challenge, sess.human.id, reg.credentialId, reg.publicKey, now);
            return json({ ok: true });
          } catch (e) {
            if (e instanceof StoreError) return fail(e.code, e.code === "cred_exists" ? 409 : 403);
            throw e;
          }
        }
        case "POST /api/logout": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          store.deleteSession(sess.tokenHash);
          return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
        }
        case "POST /api/name": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "probation" && sess.human.status !== "proven") return fail("not_allowed", 403);
          const name = typeof body.name === "string" ? body.name.trim() : "";
          if (!validName(name)) return fail("invalid_name", 400);
          const res = store.rename(sess.human.id, name, now);
          if (!res.ok) return fail(res.error, res.error === "once" ? 409 : 400);
          return json({ ok: true, name });
        }
        case "POST /api/posts":
        case "POST /api/feed": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "probation" && sess.human.status !== "proven") return fail("not_allowed", 403);
          const repostOf = body.repostOf ?? body.repost_of ?? null;
          const quoteOf = body.quoteOf ?? body.quote_of ?? null;
          const parent = body.parentId ?? body.parent_id ?? body.replyTo ?? null;
          let rawParts = body.parts;
          if (rawParts === undefined && (body.mime !== undefined || body.mimeType !== undefined || body.type !== undefined)) {
            rawParts = [{ mime: body.mime ?? body.mimeType ?? body.type, content: body.content ?? body.data }];
          }
          const res = store.addPost(sess.human.id, body.text, parent, now, rawParts, { repostOf, quoteOf });
          if (!res.ok) {
            const status = res.reason === "rate" ? 429 : res.reason === "auth" ? 401 : 400;
            return fail(res.reason, status);
          }
          return json({ ok: true, post: res.post });
        }
        case "POST /api/vouch": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "proven" && sess.human.status !== "probation") return fail("proven_only", 403);
          const rawUses = body.uses;
          let uses = 1;
          if (rawUses !== undefined && rawUses !== null && rawUses !== "") {
            if (typeof rawUses === "number") uses = rawUses;
            else if (typeof rawUses === "string" && rawUses.trim() !== "") uses = Number(rawUses);
            else return fail("uses", 400);
          }
          if (!Number.isInteger(uses) || uses < 1 || uses > 1000000) return fail("uses", 400);
          const code = randomB64u(16);
          const res = store.createVouch(sess.human.id, sha256HexSync(code), now, uses);
          if (!res.ok) {
            const status = res.error === "uses" ? 400 : res.error === "live_code" ? 409 : 403;
            return fail(res.error, status);
          }
          await this.schedule(store, now);
          return json({
            ok: true, code, path: "/v/" + code, expiresAt: res.expiresAt, uses: res.uses,
            power: store.vouchPower(sess.human.id),
            vouchStake: store.cfg.vouchStake > 0 ? store.cfg.vouchStake : 25,
          });
        }
        case "POST /api/flag": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "proven") return fail("proven_only", 403);
          let targetId: string | null = null;
          if (typeof body.targetId === "string") targetId = body.targetId;
          else if (Number.isInteger(body.messageId)) targetId = store.messageAuthor(body.messageId);
          if (!targetId) return fail("not_found", 404);
          const res = store.flagHuman(sess.human.id, targetId, now);
          if (!res.ok) {
            const status = res.error === "not_found" ? 404 : res.error === "open_dispute" || res.error === "not_allowed" ? 409 : 403;
            return fail(res.error, status);
          }
          await this.schedule(store, now);
          this.flushKicks(store);
          return json({ ok: true, disputeId: res.disputeId });
        }
        case "POST /api/presale/reserve": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "proven") return fail("proven_only", 403);
          const res = store.reservePresale(sess.human.id, now);
          if (!res.ok) return fail(res.error, 409);
          return json({ ok: true, held: true });
        }
        case "POST /api/presale/cancel": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "proven") return fail("proven_only", 403);
          store.cancelPresale(sess.human.id, now);
          return json({ ok: true, held: false });
        }
        case "POST /api/ticket": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "proven") return fail("proven_only", 403);
          if (!isTicketAudience(body.audience)) return fail("bad_audience", 400);
          if (!this.env.TICKET_KEY) return fail("server", 503);
          const subject = audienceNullifier(this.env.TICKET_KEY, body.audience, sess.human.id);
          const signed = signTicket(this.env.TICKET_KEY, {
            audience: body.audience, subject, issuer: this.env.ORIGIN, now,
          });
          return json({ ok: true, ticket: signed.ticket, audience: body.audience, expiresAt: signed.expiresAt });
        }
        case "POST /api/ticket/redeem": {
          if (!this.env.TICKET_KEY) return fail("server", 503);
          const verified = verifyTicket(this.env.TICKET_KEY, body.ticket, {
            issuer: this.env.ORIGIN, now,
          });
          if (!verified.ok) return fail("invalid", 401);
          const burned = store.burnJti(verified.jti, verified.exp * 1000, now);
          if (!burned) return fail("used", 409);
          return json({ ok: true, audience: verified.audience, subject: verified.subject, exp: verified.exp });
        }
        case "POST /api/interview/retry": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "applicant") return fail("applicant_only", 403);
          if (store.latestActiveInterview(sess.human.id)) return fail("active_interview", 409);
          const latest = store.latestInterview(sess.human.id);
          const ipKey = latest?.ip_key ?? ipKeyOf(request);
          const prefix = latest?.ip_prefix ?? ipPrefix(ipOf(request));
          const created = store.createInterview(
            sess.human.id, sess.human.join_code_hash, ipKey, prefix, randomB64u(16), now,
          );
          if (!created.ok) return fail(created.error, 429);
          await this.schedule(store, now);
          return json({ ok: true, interviewId: created.interview.id });
        }
        case "POST /api/dispute/start": {
          const sess = await this.sessionFrom(request, store, now);
          if (!sess) return fail("auth", 401);
          if (sess.human.status !== "disputed") return fail("not_disputed", 403);
          if (sess.freshUntil <= now) return fail("fresh_required", 403);
          const dispute = store.openDisputeFor(sess.human.id);
          if (!dispute) return fail("no_dispute", 409);
          const active = store.latestActiveInterview(sess.human.id);
          if (active && active.code_hash === "dispute:" + dispute.id) {
            return json({ ok: true, interviewId: active.id });
          }
          const latest = store.latestInterview(sess.human.id);
          const ipKey = latest?.ip_key ?? ipKeyOf(request);
          const prefix = latest?.ip_prefix ?? ipPrefix(ipOf(request));
          const created = store.createInterview(
            sess.human.id, "dispute:" + dispute.id, ipKey, prefix, randomB64u(16), now,
          );
          if (!created.ok) return fail(created.error, 429);
          await this.schedule(store, now);
          return json({ ok: true, interviewId: created.interview.id });
        }
        default:
          return fail("not_found", 404);
      }
    } catch (e) {
      if (e instanceof StoreError) return fail(e.code, 400);
      return fail("server", 500);
    }
  }

  // ---- WebSocket upgrade and events ----
  private async handleUpgrade(request: Request, store: Store, url: URL): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return fail("upgrade", 426);
    if (!wsOriginOk(request, this.env)) return fail("origin", 403);
    const now = Date.now();
    const sess = await this.sessionFrom(request, store, now);
    if (!sess) return fail("auth", 401);
    const mode = url.searchParams.get("mode");
    if (mode !== "chat" && mode !== "interview") return fail("mode", 400);

    let interviewId: string | undefined;
    if (mode === "chat") {
      if (sess.human.status !== "probation" && sess.human.status !== "proven") return fail("status", 403);
    } else {
      if (sess.human.status === "disputed") {
        if (sess.freshUntil <= now) return fail("fresh_required", 403);
      } else if (sess.human.status !== "applicant") {
        return fail("status", 403);
      }
      const requested = url.searchParams.get("id");
      let iv = requested ? store.getInterview(requested) : store.latestActiveInterview(sess.human.id);
      if (!iv) iv = store.latestActiveInterview(sess.human.id);
      if (!iv || iv.human_id !== sess.human.id || iv.status !== "active") return fail("interview", 404);
      interviewId = iv.id;
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    const att: WsAttachment = {
      wsId: randomId(),
      humanId: sess.human.id,
      tokenHash: sess.tokenHash,
      mode,
      room: "lounge",
      interviewId,
    };
    server.serializeAttachment(att);

    const prior = this.ctx.getWebSockets();
    for (const ws of prior) {
      if (ws === server) continue;
      const other = ws.deserializeAttachment() as WsAttachment | null;
      if (other && other.humanId === att.humanId && other.mode === mode) {
        // A second interview socket must not kick the one the person is typing on.
        // Closing it left Send answer doing nothing, because the page ignored that close.
        if (mode === "chat") {
          safeSend(ws, { type: "error", code: "replaced" });
          closeWs(ws, 4000, "replaced");
        }
      }
    }

    if (mode === "chat") {
      const rankInfo = store.tournamentRank(sess.human.id);
      safeSend(server, {
        type: "ready",
        mode: "chat",
        room: "lounge",
        you: {
          id: sess.human.id,
          name: sess.human.name,
          status: sess.human.status,
          standing: store.balance(sess.human.id),
          power: store.vouchPower(sess.human.id),
          standingRank: rankInfo.rank,
          rank: rankInfo.rank,
          vouchStake: store.cfg.vouchStake > 0 ? store.cfg.vouchStake : 25,
          freshUntil: sess.freshUntil,
          fresh: sess.freshUntil > now,
        },
        messages: store.history("lounge", sess.human.id),
      });
    } else {
      const iv = store.getInterview(interviewId!)!;
      let progress: InterviewProgress | null = null;
      try {
        progress = store.interviewProgress(iv);
      } catch {
        progress = null;
      }
      if (!progress) {
        safeSend(server, { type: "done", admitted: false, reason: "closed", busy: false });
        closeWs(server, 4001, "closed");
      } else if (progress.stage === "asking") {
        let changed = false;
        if (progress.questionStartedAt === 0) {
          progress.questionStartedAt = now;
          changed = true;
        }
        if (typeof progress.questionNonce !== "string" || !progress.questionNonce) {
          progress.questionNonce = randomId();
          progress.lastSeq = 0;
          changed = true;
        }
        if (!Number.isInteger(progress.lastSeq) || (progress.lastSeq ?? 0) < 0) {
          progress.lastSeq = 0;
          changed = true;
        }
        if (changed) store.saveProgress(iv.id, progress);
        const questions = JSON.parse(iv.questions) as string[];
        safeSend(server, {
          type: "question",
          index: progress.qIndex,
          total: 3,
          question: questions[progress.qIndex],
          startedAt: progress.questionStartedAt,
          deadlineAt: progress.questionStartedAt + 45000,
          nonce: progress.questionNonce,
          seq: progress.lastSeq ?? 0,
        });
        await this.schedule(store, now);
      } else if (progress.stage === "scoring") {
        // Scoring is already claimed and running. Tell the reconnecting
        // socket it is under way without starting another prover run; the
        // single scoring run broadcasts its result to live sockets.
        safeSend(server, { type: "scoring" });
        for (let i = 0; i < 3; i++) safeSend(server, { type: "prover", index: i, state: "pending" });
      } else {
        safeSend(server, { type: "done", admitted: false, reason: "closed", busy: false });
        closeWs(server, 4001, "closed");
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    let msg: any;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att) return;
    const store = await this.store();
    const now = Date.now();
    if (msg.type === "ping") {
      safeSend(ws, { type: "pong" });
      return;
    }
    if (att.mode === "chat") await this.handleChatMessage(ws, att, msg, store, now);
    else await this.handleInterviewMessage(ws, att, msg, store, now);
    this.flushKicks(store);
    await this.schedule(store, Date.now());
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (att) {
      const store = await this.store();
      store.deleteChatDraft(att.wsId);
    }
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (att) {
      const store = await this.store();
      store.deleteChatDraft(att.wsId);
    }
    try {
      ws.close(1011, "error");
    } catch {
      // ignore
    }
  }

  private freshSession(store: Store, att: WsAttachment, now: number): { human: Human; freshUntil: number } | null {
    const s = store.getSession(att.tokenHash, now);
    if (!s) return null;
    return { human: s.human, freshUntil: s.freshUntil };
  }

  private async handleChatMessage(ws: WebSocket, att: WsAttachment, msg: any, store: Store, now: number): Promise<void> {
    const sess = this.freshSession(store, att, now);
    if (!sess || (sess.human.status !== "probation" && sess.human.status !== "proven")) {
      safeSend(ws, { type: "error", code: "auth" });
      closeWs(ws, 4001, "auth");
      return;
    }
    const requireFresh = (): boolean => {
      if (sess.freshUntil <= now) {
        safeSend(ws, { type: "error", code: "fresh_required" });
        return false;
      }
      return true;
    };

    if (msg.type === "join") {
      const room = typeof msg.room === "string" ? msg.room : "";
      if (!/^[a-z0-9-]{1,32}$/.test(room)) {
        safeSend(ws, { type: "error", code: "room" });
        return;
      }
      // No room size cap. Lounge and named rooms both accept everyone who joins.
      store.deleteChatDraft(att.wsId);
      att.room = room;
      ws.serializeAttachment(att);
      safeSend(ws, { type: "joined", room, messages: store.history(room, att.humanId) });
      return;
    }

    if (msg.type === "edit") {
      if (!requireFresh()) return;
      const at = msg.at;
      const del = msg.del;
      const ins = msg.ins;
      if (!Number.isInteger(at) || !Number.isInteger(del) || typeof ins !== "string" || at < 0 || del < 0 || ins.length > 40) {
        safeSend(ws, { type: "error", code: typeof ins === "string" && ins.length > 40 ? "paste" : "edit" });
        return;
      }
      const draft = store.getChatDraft(att.wsId);
      const base = draft.room === att.room ? draft.text : "";
      const edits = draft.room === att.room ? draft.edits : [];
      const next = store.applyDraftEdit(base, at, del, ins);
      if (next === null) {
        safeSend(ws, { type: "error", code: "edit" });
        return;
      }
      edits.push({ t: now, at, del, ins });
      store.saveChatDraft(att.wsId, att.humanId, att.room, next, edits, now);
      return;
    }

    if (msg.type === "send") {
      if (!requireFresh()) return;
      const text = msg.text;
      if (typeof text !== "string") {
        safeSend(ws, { type: "error", code: "length" });
        return;
      }
      const draft = store.getChatDraft(att.wsId);
      if (draft.room !== att.room) {
        safeSend(ws, { type: "error", code: "edit" });
        return;
      }
      const started = draft.edits[0]?.t ?? now;
      if (!typingFloor(draft.edits, text, started, now, "chat")) {
        safeSend(ws, { type: "error", code: "typing" });
        return;
      }
      const res = store.addMessage(att.humanId, att.room, text, now);
      if (!res.ok) {
        safeSend(ws, { type: "error", code: res.reason });
        return;
      }
      store.deleteChatDraft(att.wsId);
      const frame = { type: "message", message: res.message };
      for (const otherWs of this.ctx.getWebSockets()) {
        const other = otherWs.deserializeAttachment() as WsAttachment | null;
        if (other && other.mode === "chat" && other.room === res.message.room) safeSend(otherWs, frame);
      }
      return;
    }
    safeSend(ws, { type: "error", code: "unknown" });
  }

  private interviewSockets(att: WsAttachment, primary?: WebSocket): WebSocket[] {
    const out: WebSocket[] = [];
    const seen = new Set<WebSocket>();
    for (const other of this.ctx.getWebSockets()) {
      const a = other.deserializeAttachment() as WsAttachment | null;
      if (!a || a.mode !== "interview" || a.humanId !== att.humanId || a.interviewId !== att.interviewId) continue;
      if (!seen.has(other)) {
        seen.add(other);
        out.push(other);
      }
    }
    if (primary && !seen.has(primary)) out.push(primary);
    return out;
  }

  private sendInterview(att: WsAttachment, data: unknown, primary?: WebSocket): void {
    for (const target of this.interviewSockets(att, primary)) safeSend(target, data);
  }

  private storedAnswersPassTyping(answers: unknown): boolean {
    try {
      if (!Array.isArray(answers) || answers.length !== 3) return false;
      for (const raw of answers) {
        if (!raw || typeof raw !== "object") return false;
        const a = raw as { text?: unknown; startedAt?: unknown; finishedAt?: unknown; edits?: unknown };
        if (typeof a.text !== "string") return false;
        if (typeof a.startedAt !== "number" || !Number.isFinite(a.startedAt)) return false;
        if (typeof a.finishedAt !== "number" || !Number.isFinite(a.finishedAt)) return false;
        if (!Array.isArray(a.edits)) return false;
        const edits = a.edits as EditEvent[];
        if (rebuild(edits) !== a.text) return false;
        if (!typingFloor(edits, a.text, a.startedAt, a.finishedAt, "interview")) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private async failInterviewSocket(ws: WebSocket, store: Store, att: WsAttachment, iv: any, reason: string, busy: boolean, now: number): Promise<void> {
    store.failInterview(iv, reason, now);
    store.kicked.delete(att.humanId);
    this.sendInterview(att, { type: "done", admitted: false, reason, busy }, ws);
    for (const target of this.interviewSockets(att, ws)) closeWs(target, 4001, reason);
  }

  private async handleInterviewMessage(ws: WebSocket, att: WsAttachment, msg: any, store: Store, now: number): Promise<void> {
    const iv = store.getInterview(att.interviewId ?? "");
    if (!iv || iv.human_id !== att.humanId || iv.status !== "active") {
      safeSend(ws, { type: "error", code: "auth" });
      closeWs(ws, 4002, "auth");
      return;
    }
    const session = store.getSession(att.tokenHash, now);
    if (!session || session.human.id !== att.humanId ||
        (session.human.status !== "applicant" && session.human.status !== "disputed")) {
      safeSend(ws, { type: "error", code: "auth" });
      closeWs(ws, 4002, "auth");
      return;
    }
    let progress: InterviewProgress;
    try {
      progress = store.interviewProgress(iv);
    } catch {
      await this.failInterviewSocket(ws, store, att, iv, "closed", false, now);
      return;
    }
    if (progress.stage !== "asking") {
      safeSend(ws, { type: "error", code: "not_asking" });
      return;
    }
    if (progress.questionStartedAt <= 0) {
      safeSend(ws, { type: "error", code: "not_asking" });
      return;
    }
    if (now >= progress.questionStartedAt + 45000) {
      await this.failInterviewSocket(ws, store, att, iv, "timeout", false, now);
      return;
    }
    const replayOk = (): boolean => {
      const lastSeq = typeof progress.lastSeq === "number" && Number.isInteger(progress.lastSeq) ? progress.lastSeq : 0;
      return Number.isInteger(msg.index) && msg.index === progress.qIndex &&
        typeof msg.nonce === "string" && msg.nonce.length > 0 &&
        msg.nonce === progress.questionNonce &&
        Number.isInteger(msg.seq) && msg.seq > lastSeq;
    };
    if (msg.type === "edit") {
      if (!replayOk()) {
        safeSend(ws, { type: "error", code: "replay" });
        return;
      }
      const at = msg.at;
      const del = msg.del;
      const ins = msg.ins;
      if (!Number.isInteger(at) || !Number.isInteger(del) || typeof ins !== "string" || at < 0 || del < 0) {
        safeSend(ws, { type: "error", code: "edit" });
        return;
      }
      if (ins.length > 20) {
        safeSend(ws, { type: "error", code: "paste" });
        return;
      }
      const next = applyEdit(progress.draft, at, del, ins);
      if (next === null || next.length > 280) {
        safeSend(ws, { type: "error", code: next === null ? "edit" : "length" });
        return;
      }
      progress.draft = next;
      progress.edits.push({ t: now, at, del, ins });
      progress.lastSeq = msg.seq;
      store.saveProgress(iv.id, progress);
      return;
    }
    if (msg.type === "final") {
      if (!replayOk()) {
        safeSend(ws, { type: "error", code: "replay" });
        return;
      }
      const text = msg.text;
      if (typeof text !== "string") {
        safeSend(ws, { type: "error", code: "typing" });
        return;
      }
      const started = progress.questionStartedAt;
      const ok = rebuild(progress.edits) === text &&
        typingFloor(progress.edits, text, started, now, "interview");
      if (!ok) {
        await this.failInterviewSocket(ws, store, att, iv, "typing", false, now);
        return;
      }
      const answer = {
        text,
        startedAt: started,
        finishedAt: now,
        edits: progress.edits.slice(),
      };
      if (progress.qIndex < 2) {
        progress.answers.push(answer);
        progress.qIndex += 1;
        progress.questionStartedAt = now;
        progress.draft = "";
        progress.edits = [];
        progress.questionNonce = randomId();
        progress.lastSeq = 0;
        store.saveProgress(iv.id, progress);
        const questions = JSON.parse(iv.questions) as string[];
        safeSend(ws, {
          type: "question",
          index: progress.qIndex,
          total: 3,
          question: questions[progress.qIndex],
          startedAt: now,
          deadlineAt: now + 45000,
          nonce: progress.questionNonce,
          seq: 0,
        });
        await this.schedule(store, now);
        return;
      }
      const proposed: InterviewProgress = JSON.parse(JSON.stringify(progress));
      proposed.answers.push(answer);
      proposed.lastSeq = msg.seq;
      const claimed = store.claimScoring(iv.id, proposed);
      if (!claimed.ok) {
        safeSend(ws, { type: "error", code: "replay" });
        return;
      }
      safeSend(ws, { type: "scoring" });
      for (let i = 0; i < 3; i++) safeSend(ws, { type: "prover", index: i, state: "pending" });
      await this.scoreAndFinish(ws, att, iv, claimed.progress, claimed.claim, store, now);
      return;
    }
    safeSend(ws, { type: "error", code: "unknown" });
  }

  private finishScoring(
    store: Store,
    att: WsAttachment,
    iv: any,
    claim: string,
    captured: InterviewProgress,
    admitted: boolean,
    failureReason: string,
    busy: boolean,
    finishedAt: number,
  ): { admitted: boolean; cleared: boolean; status: string; reason: string; busy: boolean } | null {
    let result: { admitted: boolean; cleared: boolean; status: string; reason: string; busy: boolean } | null = null;
    store.db.tx(() => {
      const currentIv = store.getInterview(iv.id);
      if (!currentIv || currentIv.status !== "active") return;
      let current: InterviewProgress;
      try {
        current = store.interviewProgress(currentIv);
      } catch {
        return;
      }
      if (current.stage !== "scoring" || current.scoringClaim !== claim) return;
      current.stage = "done";
      store.saveProgress(iv.id, current);
      if (admitted) {
        if (currentIv.code_hash.startsWith("dispute:")) {
          const disputeId = currentIv.code_hash.slice("dispute:".length);
          const resolved = store.resolveDispute(disputeId, true, finishedAt);
          if (!resolved) {
            store.failInterview(currentIv, "score", finishedAt);
            result = { admitted: false, cleared: false, status: "", reason: "score", busy: false };
            return;
          }
          store.acceptInterview(iv.id, "admitted");
          const human = store.human(att.humanId);
          result = { admitted: true, cleared: true, status: human?.status ?? "proven", reason: "", busy: false };
        } else {
          store.acceptInterview(iv.id, "admitted");
          const scripted = captured.answers.some((a: any) => looksScripted(a.edits));
          const human = store.admitApplicant(att.humanId, finishedAt, scripted);
          result = { admitted: true, cleared: false, status: human.status, reason: "", busy: false };
        }
      } else {
        store.failInterview(currentIv, failureReason, finishedAt);
        result = { admitted: false, cleared: false, status: "", reason: failureReason, busy };
      }
    });
    return result;
  }

  private async scoreAndFinish(
    ws: WebSocket,
    att: WsAttachment,
    iv: any,
    captured: InterviewProgress,
    claim: string,
    store: Store,
    now: number,
  ): Promise<void> {
    const typingPassed = this.storedAnswersPassTyping(captured.answers);
    if (!typingPassed) {
      const finished = this.finishScoring(store, att, iv, claim, captured, false, "typing", false, Date.now());
      if (!finished) return;
      store.kicked.delete(att.humanId);
      this.sendInterview(att, { type: "done", admitted: false, reason: "typing", busy: false }, ws);
      for (const target of this.interviewSockets(att, ws)) closeWs(target, 4001, "typing");
      return;
    }
    let input: {
      questions: string[];
      answers: string[];
      timing: { edits: number; durationMs: number }[];
      process: { score: number; verdict: string; reasons: string[] };
    };
    try {
      const questions = JSON.parse(iv.questions) as string[];
      const signal = serverProcessSignal(captured.answers);
      input = {
        questions,
        answers: captured.answers.map((a: any) => a.text as string),
        timing: captured.answers.map((a: any) => ({
          edits: a.edits.length,
          durationMs: a.finishedAt - a.startedAt,
        })),
        process: {
          score: signal.score.score,
          verdict: signal.score.verdict,
          reasons: signal.score.reasons,
        },
      };
    } catch {
      const finished = this.finishScoring(store, att, iv, claim, captured, false, "score", false, Date.now());
      if (!finished) return;
      store.kicked.delete(att.humanId);
      this.sendInterview(att, { type: "done", admitted: false, reason: "score", busy: false }, ws);
      for (const target of this.interviewSockets(att, ws)) closeWs(target, 4001, "score");
      return;
    }
    let decided = false;
    let outcome: Awaited<ReturnType<typeof runProvers>>;
    try {
      outcome = await runProvers(this.env.PROVER_URL, input, {
        onResult: (index, r) => {
          if (decided) return;
          const cur = store.getInterview(iv.id);
          if (!cur || cur.status !== "active") return;
          try {
            const p = store.interviewProgress(cur);
            if (p.stage !== "scoring" || p.scoringClaim !== claim) return;
          } catch {
            return;
          }
          this.sendInterview(att, { type: "prover", index, state: r.ok && r.pass ? "green" : "red" }, ws);
        },
      });
    } catch {
      outcome = { results: [], passCount: 0, admitted: false, busy: true };
    }
    const finishedAt = Date.now();
    const admitted = outcome.admitted && typingPassed;
    const busy = outcome.busy;
    const reason = busy ? "busy" : "score";
    decided = true;
    const finished = this.finishScoring(
      store, att, iv, claim, captured, admitted, reason, busy && !admitted, finishedAt,
    );
    if (!finished) return; // decided elsewhere or interview closed: late result cannot change it
    if (finished.admitted) {
      this.sendInterview(att, {
        type: "done",
        admitted: true,
        status: finished.status,
        cleared: finished.cleared,
      }, ws);
      for (const target of this.interviewSockets(att, ws)) closeWs(target, 1000, "done");
      store.kicked.delete(att.humanId);
      await this.schedule(store, finishedAt);
      return;
    }
    store.kicked.delete(att.humanId);
    this.sendInterview(att, {
      type: "done",
      admitted: false,
      reason: finished.reason,
      busy: finished.busy,
    }, ws);
    for (const target of this.interviewSockets(att, ws)) closeWs(target, 4001, finished.reason);
  }
}

function harden(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
  headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  headers.set("content-security-policy", [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "media-src 'self' data: https://fullstacc.fun",
    "frame-src 'self' data:",
    "object-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self' ws: wss:",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function apexRedirect(url: URL, env: Env): Response {
  let target: URL;
  try {
    target = new URL(env.ORIGIN || "https://humanchat.fyi");
  } catch {
    target = new URL("https://humanchat.fyi");
  }
  target.pathname = url.pathname;
  target.search = url.search;
  return new Response(null, { status: 308, headers: { location: target.toString() } });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const apexHost = (() => {
      try { return new URL(env.ORIGIN || "https://humanchat.fyi").hostname; } catch { return "humanchat.fyi"; }
    })();
    if (url.hostname === "www." + apexHost || url.hostname === "www.humanchat.fyi") {
      return harden(apexRedirect(url, env));
    }
    const path = url.pathname;
    if (path === "/.well-known/apple-app-site-association") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      const headers = {
        "content-type": "application/json",
        "cache-control": "public, max-age=3600",
      };
      const body = request.method === "HEAD" ? null : APPLE_APP_SITE_ASSOCIATION;
      return harden(new Response(body, { status: 200, headers }));
    }
    // Same-origin downloads feed. MUST stay above the "/api/" branch below,
    // which forwards every /api/* path to the Ledger Durable Object.
    if (path === "/api/downloads" || path === "/downloads.json") {
      const method = request.method;
      if (method !== "GET" && method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
      const res = await downloadsResponse(method);
      return harden(res);
    }
    if (path.startsWith("/api/") || path === "/ws" || path === "/forks.json" || path === "/.well-known/humanchat-keys.json") {
      const id = env.LEDGER.idFromName("main");
      return env.LEDGER.get(id).fetch(request);
    }
    if (path === "/downloads" || path === "/downloads/") {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
      const dlUrl = new URL("/downloads.html", url);
      return harden(await env.ASSETS.fetch(new Request(dlUrl.toString(), {
        method: request.method,
        headers: request.headers,
      })));
    }
    if (path === "/" || path === "/login" || path === "/interview" || path === "/dispute" || path === "/chat" || path === "/feed" || path === "/doors" || path.startsWith("/v/") || path.startsWith("/chat/") || path.startsWith("/feed/")) {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
      const indexUrl = new URL("/index.html", url);
      return harden(await env.ASSETS.fetch(new Request(indexUrl.toString(), {
        method: request.method,
        headers: request.headers,
      })));
    }
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404) return harden(asset);
    if (request.method !== "GET" && request.method !== "HEAD") return harden(asset);
    const last = path.split("/").pop() || "";
    if (last.includes(".")) return harden(asset);
    const indexUrl = new URL("/index.html", url);
    return harden(await env.ASSETS.fetch(new Request(indexUrl.toString(), {
      method: request.method,
      headers: request.headers,
    })));
  },
};
