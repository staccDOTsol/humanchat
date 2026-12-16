#!/usr/bin/env node
// Local mock of the humanchat Worker (docs/API.md) for simulator UI tests and manual QA.
// It never talks to the real Worker and holds no real secrets. Start with:
//   node Tools/mock-server.mjs            (listens on http://127.0.0.1:8791)
// Point the app at it with HUMANCHAT_BASE_URL=http://127.0.0.1:8791 and, in Debug builds,
// HUMANCHAT_DEV_TOKEN=<scenario token> (proven, probation, stale, applicant, interview-busy, disputed).
import http from "node:http";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";

const require = createRequire(import.meta.url);
let WebSocketServer;
try {
  ({ WebSocketServer } = require("ws"));
} catch {
  ({ WebSocketServer } = require("/Users/stacc/Documents/Skydive/humanchat/node_modules/ws"));
}

const PORT = Number(process.env.PORT || 8791);
const HOST = "127.0.0.1";
const EXPECTED_ORIGIN = process.env.ORIGIN || `http://${HOST}:${PORT}`;
const NOW = Date.now();

const VOUCH_STAKE = 25;
const users = {
  proven: { id: "u-proven", name: "Calm Otter 123", nameEdited: false, status: "proven", standing: 25, fresh: true, presaleHeld: false, frozen: false, activeInterviewId: null, rank: 3, players: 128, vouchesCreated: 1, vouchesUsed: 0, vouchesUnused: 1, vouchesExpired: 0, slashesCount: 0 },
  probation: { id: "u-probation", name: "Amber Fox 042", nameEdited: false, status: "probation", standing: 0, fresh: true, presaleHeld: false, frozen: false, activeInterviewId: null, vouchesCreated: 0, vouchesUsed: 0, vouchesUnused: 0, vouchesExpired: 0, slashesCount: 0 },
  stale: { id: "u-stale", name: "Calm Otter 123", nameEdited: false, status: "proven", standing: 25, fresh: false, presaleHeld: false, frozen: false, activeInterviewId: null, rank: 3, players: 128, vouchesCreated: 1, vouchesUsed: 0, vouchesUnused: 1, vouchesExpired: 0, slashesCount: 0 },
  applicant: { id: "u-applicant", name: "Quiet Heron 210", nameEdited: false, status: "applicant", standing: 0, fresh: true, presaleHeld: false, frozen: false, activeInterviewId: "iv-1", vouchesCreated: 0, vouchesUsed: 0, vouchesUnused: 0, vouchesExpired: 0, slashesCount: 0 },
  "interview-busy": { id: "u-busy", name: "Quiet Heron 210", nameEdited: false, status: "applicant", standing: 0, fresh: true, presaleHeld: false, frozen: false, activeInterviewId: "iv-b1", busy: true, busyAttempts: 0, vouchesCreated: 0, vouchesUsed: 0, vouchesUnused: 0, vouchesExpired: 0, slashesCount: 0 },
  disputed: { id: "u-disputed", name: "Steady Finch 305", nameEdited: false, status: "disputed", standing: 12, fresh: true, presaleHeld: false, frozen: false, activeInterviewId: "iv-d1", disputeDeadlineAt: NOW + 86400000, rank: 4, players: 128, vouchesCreated: 0, vouchesUsed: 0, vouchesUnused: 0, vouchesExpired: 0, slashesCount: 0 },
};

const initialUsers = JSON.parse(JSON.stringify(users));
const seedHistory = [
  { id: 1, room: "lounge", author: "u-other", name: "Brave Fox 321", text: "hello from the lounge", at: NOW - 60000 },
  { id: 2, room: "lounge", author: "u-third", name: "Bright Lark 808", text: "every human here was vouched for", at: NOW - 30000 },
];
const history = seedHistory.map((m) => ({ ...m }));
let messageSeq = 2;
const chatSockets = new Set();
const flags = new Set();
const log = { wsUpgrades: [], api: [], violations: [] };
const QUESTIONS = ["What did you eat today?", "What did you do this morning?", "What would you cook for a friend?"];

const FEED_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGPwutfwnxLMMGrAqAGjBgwXAwCsTqcf4foJkAAAAABJRU5ErkJggg==";
const FEED_UNKNOWN_BASE64 = Buffer.from("unknown mime payload", "utf8").toString("base64");
const seedFeed = [
  {
    id: 1,
    author: "u-feed-text",
    name: "Brave Fox 321",
    text: "hello from the feed",
    at: NOW - 30000,
    parentId: null,
    parts: [{ mime: "text/plain", content: "hello from the feed" }],
  },
  {
    id: 2,
    author: "u-feed-json",
    name: "Bright Lark 808",
    text: "",
    at: NOW - 90000,
    parentId: null,
    parts: [{ mime: "application/json", content: '{"ok":true,"source":"feed","count":3}' }],
  },
  {
    id: 3,
    author: "u-feed-image",
    name: "Calm Heron 512",
    text: "",
    at: NOW - 150000,
    parentId: null,
    parts: [{ mime: "image/png", content: FEED_PNG_BASE64 }],
  },
  {
    id: 4,
    author: "u-feed-unknown",
    name: "Steady Finch 305",
    text: "",
    at: NOW - 210000,
    parentId: null,
    parts: [{ mime: "application/vnd.humanchat+sample", content: FEED_UNKNOWN_BASE64 }],
  },
];
let feedPosts = [];
let feedSeq = 4;

function feedEmbed(post) {
  return {
    id: post.id,
    author: post.author,
    name: post.name,
    text: post.text || "",
    at: post.at,
    parts: post.parts || [],
  };
}

function originalPostId(id, all = feedPosts) {
  if (id == null) return id;
  const seen = new Set();
  let current = all.find((p) => p.id === id);
  while (current && current.repostOf != null && !seen.has(current.id)) {
    seen.add(current.id);
    const next = all.find((p) => p.id === current.repostOf);
    if (!next) return current.repostOf;
    current = next;
  }
  return current ? current.id : id;
}

function serializeFeedPost(post, all = feedPosts) {
  const out = {
    id: post.id,
    author: post.author,
    name: post.name,
    text: post.text || "",
    at: post.at,
    parts: post.parts || [],
  };
  if (post.parentId != null) out.parentId = originalPostId(post.parentId, all);
  const replies = all
    .filter((p) => originalPostId(p.parentId, all) === post.id)
    .sort((a, b) => a.at - b.at || a.id - b.id)
    .map((reply) => serializeFeedPost(reply, all));
  if (replies.length) out.replies = replies;
  if (post.repostOf != null) {
    const repostOf = originalPostId(post.repostOf, all);
    out.repostOf = repostOf;
    const original = all.find((p) => p.id === repostOf);
    if (original) out.repost = feedEmbed(original);
  }
  if (post.quoteOf != null) {
    const quoteOf = originalPostId(post.quoteOf, all);
    out.quoteOf = quoteOf;
    const original = all.find((p) => p.id === quoteOf);
    if (original) out.quote = feedEmbed(original);
  }
  out.repostCount = all.filter((p) => originalPostId(p.repostOf, all) === post.id).length;
  return out;
}

function listFeed() {
  return feedPosts
    .filter((p) => p.parentId == null)
    .slice()
    .sort((a, b) => b.at - a.at || b.id - a.id)
    .map((post) => serializeFeedPost(post));
}

function resetFeed() {
  feedPosts = seedFeed.map((post) => ({
    ...post,
    parts: post.parts.map((part) => ({ ...part })),
  }));
  feedSeq = 4;
}

resetFeed();

function resetState() {
  for (const [token, snapshot] of Object.entries(initialUsers)) {
    for (const key of Object.keys(users[token])) delete users[token][key];
    Object.assign(users[token], JSON.parse(JSON.stringify(snapshot)));
  }
  history.splice(0, history.length, ...seedHistory.map((m) => ({ ...m })));
  messageSeq = 2;
  flags.clear();
  resetFeed();
  log.wsUpgrades.length = 0;
  log.api.length = 0;
  log.violations.length = 0;
}

function cookieToken(req) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("__Host-hc=")) return trimmed.slice("__Host-hc=".length);
  }
  return "";
}

function userFor(req) {
  const token = cookieToken(req);
  if (!token) return null;
  if (users[token]) return users[token];
  return users.proven;
}

function powerOf(user) {
  const stake = user.vouchStake || VOUCH_STAKE;
  return Math.max(0, Math.floor((user.standing || 0) / stake));
}

function publicHuman(user) {
  const out = {
    id: user.id, name: user.name, nameEdited: user.nameEdited, status: user.status,
    standing: user.standing, freshUntil: user.fresh ? NOW + 1800000 : NOW - 1000,
    fresh: !!user.fresh, presaleHeld: !!user.presaleHeld, frozen: !!user.frozen,
    power: powerOf(user), vouchStake: user.vouchStake || VOUCH_STAKE,
  };
  if (typeof user.rank === "number") out.rank = user.rank;
  if (typeof user.players === "number") out.players = user.players;
  if (user.activeInterviewId && (user.status === "applicant" || user.status === "disputed")) out.activeInterviewId = user.activeInterviewId;
  if (user.status === "disputed") out.disputeDeadlineAt = user.disputeDeadlineAt || NOW + 86400000;
  return out;
}

function advancedFor(user) {
  const proven = user.status === "proven";
  return {
    ok: true,
    fork: proven
      ? { commitment: "9f2c4e7a1b3d5f60a8c2e4b6d8f0a2c4e6b8d0f2a4c6e8b0d2f4a6c8e0b2d4f6", status: "active" }
      : null,
    balance: Math.max(0, user.standing || 0),
    vouches: {
      created: user.vouchesCreated || 0,
      used: user.vouchesUsed || 0,
      unused: user.vouchesUnused || 0,
      expired: user.vouchesExpired || 0,
    },
    slashes: { count: user.slashesCount || 0, rows: [] },
    humanStatus: user.status,
  };
}

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extraHeaders });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { resolve({}); }
    });
  });
}

function originOk(req) {
  return req.headers.origin === EXPECTED_ORIGIN && req.headers["sec-fetch-site"] === "same-origin";
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
  const path = url.pathname;

  if (path === "/__log") {
    return sendJson(res, 200, log);
  }

  if (req.method === "POST" && path === "/__reset") {
    resetState();
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "GET" && path === "/api/me") {
    const user = userFor(req);
    if (!user) return sendJson(res, 401, { ok: false, error: "auth" });
    return sendJson(res, 200, { ok: true, human: publicHuman(user) });
  }

  if (req.method === "GET" && path === "/api/advanced") {
    const user = userFor(req);
    if (!user) return sendJson(res, 401, { ok: false, error: "auth" });
    return sendJson(res, 200, advancedFor(user));
  }

  if (req.method === "GET" && path === "/api/feed") {
    const user = userFor(req);
    if (!user) return sendJson(res, 401, { ok: false, error: "auth" });
    return sendJson(res, 200, { ok: true, posts: listFeed() });
  }

  if (req.method === "POST" && path.startsWith("/api/")) {
    const body = await readBody(req);
    log.api.push({ path, origin: req.headers.origin || null, secFetchSite: req.headers["sec-fetch-site"] || null, at: Date.now() });
    if (!originOk(req)) {
      log.violations.push({ where: "http", path, origin: req.headers.origin || null, secFetchSite: req.headers["sec-fetch-site"] || null });
      return sendJson(res, 403, { ok: false, error: "origin" });
    }
    const user = userFor(req);
    if (path === "/api/login/options" || path === "/api/join/options") {
      return sendJson(res, 200, { ok: true, options: { challenge: "bW9jaw", rpId: "humanchat.fyi", timeout: 300000, allowCredentials: [], userVerification: "required" } });
    }
    if (!user) return sendJson(res, 401, { ok: false, error: "auth" });

    switch (path) {
      case "/api/logout":
        return sendJson(res, 200, { ok: true }, { "set-cookie": "__Host-hc=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict" });
      case "/api/presale/reserve":
        if (user.status !== "proven") return sendJson(res, 403, { ok: false, error: "proven_only" });
        user.presaleHeld = true;
        return sendJson(res, 200, { ok: true, held: true });
      case "/api/presale/cancel":
        if (user.status !== "proven") return sendJson(res, 403, { ok: false, error: "proven_only" });
        user.presaleHeld = false;
        return sendJson(res, 200, { ok: true, held: false });
      case "/api/ticket": {
        if (user.status !== "proven") return sendJson(res, 403, { ok: false, error: "proven_only" });
        const tickets = {
          zoo: "mock-pass-one",
          lping: "mock-pass-two",
          surebets: "mock-pass-three",
          "hashfun-presale": "mock-pass-four",
        };
        const ticket = tickets[body.audience];
        if (!ticket) return sendJson(res, 400, { ok: false, error: "bad_audience" });
        return sendJson(res, 200, {
          ok: true,
          ticket,
          audience: body.audience,
          expiresAt: NOW + 60000,
        });
      }
      case "/api/vouch": {
        if (user.status !== "proven") return sendJson(res, 403, { ok: false, error: "proven_only" });
        if (user.frozen) return sendJson(res, 403, { ok: false, error: "frozen" });
        if (user.standing < VOUCH_STAKE) return sendJson(res, 403, { ok: false, error: "standing" });
        let uses = typeof body.uses === "number" && Number.isFinite(body.uses) ? Math.trunc(body.uses) : 1;
        uses = Math.min(1000000, Math.max(1, uses));
        const stake = user.vouchStake || VOUCH_STAKE;
        user.standing = Math.max(0, user.standing - stake * uses);
        user.vouchesCreated = (user.vouchesCreated || 0) + 1;
        user.vouchesUnused = (user.vouchesUnused || 0) + 1;
        return sendJson(res, 200, {
          ok: true,
          code: "demo-code",
          path: "/v/demo-code",
          expiresAt: NOW + 86400000,
          uses,
          power: powerOf(user),
        });
      }
      case "/api/feed": {
        if (user.status !== "proven" && user.status !== "probation") {
          return sendJson(res, 403, { ok: false, error: "not_allowed" });
        }
        const parts = [];
        if (Array.isArray(body.parts)) {
          for (const part of body.parts) {
            if (!part || typeof part !== "object") continue;
            const mime = typeof part.mime === "string" ? part.mime.trim() : "";
            if (!mime) continue;
            const content = typeof part.content === "string" ? part.content : "";
            parts.push({ mime, content });
          }
        }
        if (typeof body.text === "string" && body.text.length > 0) {
          if (!parts.some((part) => part.mime === "text/plain")) {
            parts.unshift({ mime: "text/plain", content: body.text });
          }
        }
        const parentId = Number.isInteger(body.parentId) ? originalPostId(body.parentId) : null;
        const repostOf = Number.isInteger(body.repostOf) ? originalPostId(body.repostOf) : null;
        const quoteOf = Number.isInteger(body.quoteOf) ? originalPostId(body.quoteOf) : null;
        if (parentId != null && !feedPosts.some((post) => post.id === parentId)) {
          return sendJson(res, 400, { ok: false, error: "not_found" });
        }
        if (repostOf != null && !feedPosts.some((post) => post.id === repostOf)) {
          return sendJson(res, 400, { ok: false, error: "not_found" });
        }
        if (quoteOf != null && !feedPosts.some((post) => post.id === quoteOf)) {
          return sendJson(res, 400, { ok: false, error: "not_found" });
        }
        if (parts.length === 0 && repostOf == null && quoteOf == null) {
          return sendJson(res, 400, { ok: false, error: "empty" });
        }
        const post = {
          id: ++feedSeq,
          author: user.id,
          name: user.name,
          text: typeof body.text === "string" ? body.text : "",
          at: Date.now(),
          parentId,
          repostOf,
          quoteOf,
          parts,
        };
        feedPosts.push(post);
        return sendJson(res, 200, { ok: true, post: serializeFeedPost(post) });
      }
      case "/api/name": {
        if (user.status !== "probation" && user.status !== "proven") return sendJson(res, 403, { ok: false, error: "not_allowed" });
        if (user.nameEdited) return sendJson(res, 409, { ok: false, error: "once" });
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!/^[A-Za-z]{2,12} [A-Za-z]{2,12} \d{3}$/.test(name)) return sendJson(res, 400, { ok: false, error: "invalid_name" });
        user.name = name;
        user.nameEdited = true;
        return sendJson(res, 200, { ok: true, name });
      }
      case "/api/flag": {
        if (user.status !== "proven") return sendJson(res, 403, { ok: false, error: "proven_only" });
        const target = String(body.targetId || "");
        if (!target || target === user.id) return sendJson(res, 403, { ok: false, error: "self" });
        if (flags.has(target)) return sendJson(res, 409, { ok: false, error: "open_dispute" });
        flags.add(target);
        return sendJson(res, 200, { ok: true, disputeId: "d1" });
      }
      case "/api/interview/retry": {
        if (user.status !== "applicant") return sendJson(res, 403, { ok: false, error: "applicant_only" });
        if (!user.activeInterviewId) user.activeInterviewId = "iv-" + randomBytes(4).toString("hex");
        return sendJson(res, 200, { ok: true, interviewId: user.activeInterviewId });
      }
      case "/api/dispute/start": {
        if (user.status !== "disputed") return sendJson(res, 403, { ok: false, error: "not_disputed" });
        if (!user.activeInterviewId) user.activeInterviewId = "iv-" + randomBytes(4).toString("hex");
        return sendJson(res, 200, { ok: true, interviewId: user.activeInterviewId });
      }
      case "/api/reauth/options":
        return sendJson(res, 200, { ok: true, options: { challenge: "cmVhdXRo", rpId: "humanchat.fyi", timeout: 300000, allowCredentials: [], userVerification: "required" } });
      default:
        return sendJson(res, 404, { ok: false, error: "not_found" });
    }
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: false, error: "not_found" }));
});

const wss = new WebSocketServer({ noServer: true });

function safeSend(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function applyEdit(draft, at, del, ins) {
  if (!Number.isInteger(at) || !Number.isInteger(del) || typeof ins !== "string") return null;
  if (at < 0 || del < 0 || at + del > draft.length) return null;
  return draft.slice(0, at) + ins + draft.slice(at + del);
}

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
  const upgrade = {
    path: url.pathname + url.search,
    origin: req.headers.origin || null,
    secFetchSite: req.headers["sec-fetch-site"] || null,
    hasCookie: !!cookieToken(req),
    at: Date.now(),
  };
  log.wsUpgrades.push(upgrade);
  if (url.pathname !== "/ws" || !originOk(req)) {
    log.violations.push({ where: "ws", ...upgrade });
    socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    socket.destroy();
    return;
  }
  const user = userFor(req);
  if (!user) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const mode = url.searchParams.get("mode");
    if (mode === "chat") handleChat(ws, user);
    else if (mode === "interview") handleInterview(ws, user);
    else ws.close(4002, "mode");
  });
});

function handleChat(ws, user) {
  const fresh = !!user.fresh;
  chatSockets.add(ws);
  const you = {
    id: user.id, name: user.name, status: user.status, standing: user.standing,
    freshUntil: fresh ? NOW + 1800000 : NOW - 1000, fresh,
    power: powerOf(user), vouchStake: user.vouchStake || VOUCH_STAKE,
  };
  if (typeof user.rank === "number") you.rank = user.rank;
  if (typeof user.players === "number") you.players = user.players;
  safeSend(ws, {
    type: "ready", mode: "chat", room: "lounge",
    you,
    messages: history.slice(-200),
  });
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg.type === "ping") return safeSend(ws, { type: "pong" });
    if (msg.type === "edit" || msg.type === "send") {
      if (!fresh) return safeSend(ws, { type: "error", code: "fresh_required" });
    }
    if (msg.type === "join") {
      return safeSend(ws, { type: "joined", room: "lounge", messages: history.slice(-200) });
    }
    if (msg.type === "send") {
      const text = String(msg.text || "");
      if (!text.trim()) return safeSend(ws, { type: "error", code: "length" });
      const message = { id: ++messageSeq, room: "lounge", author: user.id, name: user.name, text, at: Date.now() };
      history.push(message);
      while (history.length > 200) history.shift();
      for (const other of chatSockets) safeSend(other, { type: "message", message });
    }
  });
  ws.on("close", () => chatSockets.delete(ws));
  ws.on("error", () => chatSockets.delete(ws));
}

function handleInterview(ws, user) {
  const state = { qIndex: 0, draft: "", edits: 0, closed: false };
  function ask() {
    const startedAt = Date.now();
    safeSend(ws, { type: "question", index: state.qIndex, total: 3, question: QUESTIONS[state.qIndex], startedAt, deadlineAt: startedAt + 45000 });
  }
  ask();
  ws.on("message", (raw) => {
    if (state.closed) return;
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg.type === "edit") {
      const next = applyEdit(state.draft, msg.at, msg.del, msg.ins);
      if (next === null) return safeSend(ws, { type: "error", code: "edit" });
      if (typeof msg.ins === "string" && msg.ins.length > 20) return safeSend(ws, { type: "error", code: "paste" });
      state.draft = next;
      state.edits += 1;
      return;
    }
    if (msg.type !== "final") return;
    const text = typeof msg.text === "string" ? msg.text : "";
    if (text !== state.draft || state.edits < 1 || !text.trim()) {
      state.closed = true;
      safeSend(ws, { type: "done", admitted: false, reason: "typing", busy: false });
      return ws.close(4001, "typing");
    }
    if (state.qIndex < 2) {
      state.qIndex += 1;
      state.draft = "";
      state.edits = 0;
      return ask();
    }
    state.closed = true;
    safeSend(ws, { type: "scoring" });
    for (let i = 0; i < 3; i++) safeSend(ws, { type: "prover", index: i, state: "pending" });
    const firstBusy = user.busy === true && (user.busyAttempts || 0) === 0;
    const finish = (states, done) => {
      states.forEach((s, i) => safeSend(ws, { type: "prover", index: i, state: s }));
      safeSend(ws, done);
      ws.close(done.admitted ? 1000 : 4001, done.admitted ? "done" : done.reason);
      if (!done.admitted) user.activeInterviewId = null;
      else {
        user.status = "probation";
        user.activeInterviewId = null;
        user.standing = 0;
      }
    };
    if (firstBusy) {
      user.busyAttempts = 1;
      setTimeout(() => finish(["red", "red", "red"], { type: "done", admitted: false, reason: "busy", busy: true }), 120);
    } else {
      setTimeout(() => finish(["green", "green", "red"], { type: "done", admitted: true, status: "probation", cleared: false }), 120);
    }
  });
  ws.on("close", () => { state.closed = true; });
  ws.on("error", () => { state.closed = true; });
}

server.listen(PORT, HOST, () => {
  console.log(`mock humanchat worker on http://${HOST}:${PORT} (origin ${EXPECTED_ORIGIN})`);
});
