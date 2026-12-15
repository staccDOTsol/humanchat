import { DEFAULT_KEYS_URL, DEFAULT_REDEEM_URL, TICKET_HEADER, assertAudience, type Audience } from "./constants.ts";
import type { FetchLike } from "./http.ts";
import { validateBaseUrl } from "./http.ts";
import { KeyStore, KeysUnavailableError } from "./keys.ts";
import { redeemTicket, DEFAULT_REDEEM_TIMEOUT_MS } from "./redeem.ts";
import {
  extractTicketHeader,
  fail,
  verifyLocalTicket,
  type HeaderBag,
  type VerifiedHuman,
  type VerifyResult,
} from "./ticket.ts";

export interface HumanOnlyOptions {
  /** Expected ticket audience; must be one of the fixed allowlist. */
  audience: Audience;
  keysUrl?: string;
  redeemUrl?: string;
  fetch?: FetchLike;
  now?: () => number;
  /** Fixed public-key cache lifetime in ms (clamped to 60 s). Defaults to cache_seconds / Cache-Control / 30 s. */
  cacheTtlMs?: number;
  /** Minimum ms between key fetches triggered by unknown kids. Default 1000. */
  minRefreshIntervalMs?: number;
  fetchTimeoutMs?: number;
  redeemTimeoutMs?: number;
  /** Allowed iat clock skew in seconds. Default 0. */
  clockSkewSec?: number;
}

export interface HumanDoor {
  readonly audience: Audience;
  /** Verifies signature, issuer, audience, 60 s lifetime, expiry, then redeems the jti once. Never throws. */
  verify(ticket: unknown): Promise<VerifyResult>;
  verifyHeaders(headers: HeaderBag): Promise<VerifyResult>;
  verifyRequest(request: { headers: Headers }): Promise<VerifyResult>;
}

const MAX_LOCAL_BURNED = 4096;

export function isHumanDoor(value: unknown): value is HumanDoor {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as HumanDoor).verify === "function" &&
    typeof (value as HumanDoor).verifyHeaders === "function" &&
    typeof (value as HumanDoor).verifyRequest === "function"
  );
}

export function createHumanDoor(options: HumanOnlyOptions): HumanDoor {
  if (typeof options !== "object" || options === null) throw new TypeError("options are required");
  assertAudience(options.audience);
  const audience = options.audience;
  const keysUrl = validateBaseUrl(options.keysUrl ?? DEFAULT_KEYS_URL, "keysUrl");
  const redeemUrl = validateBaseUrl(options.redeemUrl ?? DEFAULT_REDEEM_URL, "redeemUrl");
  const now = options.now ?? Date.now;
  if (typeof now !== "function") throw new TypeError("now must be a function");
  const clockSkewSec = options.clockSkewSec ?? 0;
  if (typeof clockSkewSec !== "number" || !Number.isFinite(clockSkewSec) || clockSkewSec < 0) {
    throw new RangeError("clockSkewSec must be a non-negative finite number");
  }
  const redeemTimeoutMs = options.redeemTimeoutMs ?? DEFAULT_REDEEM_TIMEOUT_MS;
  if (typeof redeemTimeoutMs !== "number" || !Number.isFinite(redeemTimeoutMs) || redeemTimeoutMs <= 0) {
    throw new RangeError("redeemTimeoutMs must be a positive finite number");
  }
  const fetchFn = options.fetch;
  const keyStore = new KeyStore({
    keysUrl,
    fetch: fetchFn,
    now,
    cacheTtlMs: options.cacheTtlMs,
    minRefreshIntervalMs: options.minRefreshIntervalMs,
    fetchTimeoutMs: options.fetchTimeoutMs,
  });

  // Defence in depth for replays against this instance. The redeem endpoint
  // remains the authority across instances.
  const burned = new Map<string, number>();

  function rememberBurn(jti: string, exp: number, nowSec: number): void {
    if (burned.size >= 1024) {
      for (const [key, expires] of burned) {
        if (expires <= nowSec) burned.delete(key);
      }
    }
    while (burned.size >= MAX_LOCAL_BURNED) {
      const oldest = burned.keys().next().value;
      if (oldest === undefined) break;
      burned.delete(oldest);
    }
    burned.set(jti, exp);
  }

  async function verify(ticket: unknown): Promise<VerifyResult> {
    try {
      const local = await verifyLocalTicket(ticket, (kid) => keyStore.resolve(kid), {
        expectedAudience: audience,
        nowMs: now(),
        clockSkewSec,
      });
      if (!local.ok) return local;

      if (burned.has(local.jti)) return fail("ticket_replayed", "ticket has already been redeemed");

      const outcome = await redeemTicket(ticket as string, {
        redeemUrl,
        fetch: fetchFn,
        timeoutMs: redeemTimeoutMs,
      });
      if (!outcome.ok) return fail(outcome.code, outcome.message);

      rememberBurn(local.jti, local.exp, now() / 1000);
      return local;
    } catch (error) {
      if (error instanceof KeysUnavailableError) return fail("keys_unavailable", error.message);
      return fail("internal_error", "ticket verification failed");
    }
  }

  async function verifyHeaders(headers: HeaderBag): Promise<VerifyResult> {
    const ticket = extractTicketHeader(headers);
    if (ticket === null) return fail("missing_ticket", `missing ${TICKET_HEADER} header`);
    return verify(ticket);
  }

  return {
    audience,
    verify,
    verifyHeaders,
    verifyRequest(request: { headers: Headers }): Promise<VerifyResult> {
      if (typeof request !== "object" || request === null) return Promise.resolve(fail("missing_ticket", "missing request headers"));
      return verifyHeaders(request.headers);
    },
  };
}

export function toHumanDoor(input: HumanDoor | HumanOnlyOptions): HumanDoor {
  return isHumanDoor(input) ? input : createHumanDoor(input);
}

export type { VerifiedHuman };
