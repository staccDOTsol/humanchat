import { MAX_TICKET_LENGTH, isPlainObject } from "./constants.ts";
import { importKeySet, type HumanKeySet, type ImportedKeySet } from "./keys.ts";
import { verifyLocalTicket } from "./ticket.ts";

/**
 * Single-use jti store. burn() must be atomic: return true only for the first
 * caller that burns jti, false if it was already burned. A SQL implementation
 * is an INSERT into a table with a UNIQUE constraint on jti inside a
 * transaction; a unique-violation means false.
 */
export interface RedeemStore {
  burn(jti: string, exp: number, nowSec: number): boolean | Promise<boolean>;
}

/** Atomic in-memory store for a single process and for tests. */
export class MemoryRedeemStore implements RedeemStore {
  private readonly burned = new Map<string, number>();

  burn(jti: string, exp: number, nowSec: number): boolean {
    if (this.burned.size >= 256) {
      for (const [key, expires] of this.burned) {
        if (expires <= nowSec) this.burned.delete(key);
      }
    }
    if (this.burned.has(jti)) return false;
    this.burned.set(jti, exp);
    return true;
  }

  get size(): number {
    return this.burned.size;
  }
}

export interface RedeemHandlerOptions {
  /** Current published key set (same JSON as /.well-known/humanchat-keys.json), or a provider. */
  keys: HumanKeySet | string | (() => HumanKeySet | string | Promise<HumanKeySet | string>);
  store?: RedeemStore;
  now?: () => number;
  maxBodyBytes?: number;
}

const DEFAULT_MAX_BODY_BYTES = 8192;

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(extraHeaders ?? {}),
    },
  });
}

/**
 * Web-standard handler for POST /api/ticket/redeem (Cloudflare Workers, Node,
 * or any runtime with Request/Response). It re-verifies the full ticket, then
 * burns its jti atomically. Returns 200 {"ok":true} only once per jti.
 */
export function createRedeemHandler(options: RedeemHandlerOptions): (request: Request) => Promise<Response> {
  if (typeof options !== "object" || options === null) throw new TypeError("options are required");
  if (options.keys === undefined || options.keys === null) throw new TypeError("keys are required");
  const store = options.store ?? new MemoryRedeemStore();
  if (typeof store !== "object" || store === null || typeof store.burn !== "function") {
    throw new TypeError("store must implement burn()");
  }
  const now = options.now ?? Date.now;
  if (typeof now !== "function") throw new TypeError("now must be a function");
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (typeof maxBodyBytes !== "number" || !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new RangeError("maxBodyBytes must be a positive integer");
  }

  let cachedSource: unknown;
  let cachedImport: Promise<ImportedKeySet> | null = null;

  async function loadKeys(): Promise<ImportedKeySet> {
    if (typeof options.keys === "function") {
      // Dynamic providers are re-read each time so a rotation takes effect at once.
      const provided = await options.keys();
      const rawProvided: unknown = typeof provided === "string" ? JSON.parse(provided) : provided;
      return importKeySet(rawProvided);
    }
    const source = options.keys;
    if (cachedImport && cachedSource === source) return cachedImport;
    cachedSource = source;
    const promise = (async () => {
      const raw: unknown = typeof source === "string" ? JSON.parse(source) : source;
      return importKeySet(raw);
    })();
    cachedImport = promise;
    try {
      return await promise;
    } catch (error) {
      if (cachedImport === promise) {
        cachedImport = null;
        cachedSource = undefined;
      }
      throw error;
    }
  }

  return async function handleRedeem(request: Request): Promise<Response> {
    try {
      if (typeof request !== "object" || request === null || typeof request.method !== "string") {
        return jsonResponse(400, { ok: false, error: "bad_request" });
      }
      if (request.method.toUpperCase() !== "POST") {
        return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
      }
      const lengthHeader = request.headers.get("content-length");
      if (lengthHeader !== null && Number(lengthHeader) > maxBodyBytes) {
        return jsonResponse(413, { ok: false, error: "body_too_large" });
      }
      const text = await request.text();
      if (new TextEncoder().encode(text).length > maxBodyBytes) {
        return jsonResponse(413, { ok: false, error: "body_too_large" });
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return jsonResponse(400, { ok: false, error: "bad_request" });
      }
      if (!isPlainObject(body) || typeof body.ticket !== "string" || body.ticket.length === 0 || body.ticket.length > MAX_TICKET_LENGTH) {
        return jsonResponse(400, { ok: false, error: "bad_request" });
      }

      let imported: ImportedKeySet;
      try {
        imported = await loadKeys();
      } catch {
        return jsonResponse(503, { ok: false, error: "keys_unavailable" });
      }

      const nowMs = now();
      if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
        return jsonResponse(503, { ok: false, error: "redeem_unavailable" });
      }
      const result = await verifyLocalTicket(body.ticket, async (kid) => imported.keys.get(kid) ?? null, {
        expectedAudience: "any",
        nowMs,
      });
      if (!result.ok) {
        const status = result.code === "keys_unavailable" || result.code === "internal_error" ? 503 : 401;
        return jsonResponse(status, { ok: false, error: result.code });
      }

      let burnedNow: boolean;
      try {
        burnedNow = await store.burn(result.jti, result.exp, nowMs / 1000);
      } catch {
        return jsonResponse(503, { ok: false, error: "redeem_unavailable" });
      }
      if (!burnedNow) {
        return jsonResponse(409, { ok: false, error: "ticket_replayed" });
      }
      return jsonResponse(200, { ok: true });
    } catch {
      return jsonResponse(503, { ok: false, error: "redeem_unavailable" });
    }
  };
}
