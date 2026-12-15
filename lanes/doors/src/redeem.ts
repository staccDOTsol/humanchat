import { DEFAULT_REDEEM_URL, MAX_REDEEM_RESPONSE_BYTES, isPlainObject } from "./constants.ts";
import { defaultFetch, fetchWithDeadline, validateBaseUrl, type FetchLike } from "./http.ts";

export const DEFAULT_REDEEM_TIMEOUT_MS = 3_000;

export type RedeemOutcome =
  | { ok: true }
  | { ok: false; code: "ticket_replayed" | "redeem_unavailable" | "redeem_rejected"; message: string };

export interface RedeemTicketOptions {
  redeemUrl?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

/**
 * Asks humanchat to burn the ticket's jti. Only HTTP 200 with JSON {"ok":true}
 * is accepted. Network errors, timeouts, redirects, non-200 responses and
 * malformed bodies all fail closed.
 */
export async function redeemTicket(ticket: string, options: RedeemTicketOptions = {}): Promise<RedeemOutcome> {
  const redeemUrl = validateBaseUrl(options.redeemUrl ?? DEFAULT_REDEEM_URL, "redeemUrl");
  const fetchFn = options.fetch ?? defaultFetch;
  if (typeof fetchFn !== "function") throw new TypeError("fetch must be a function");
  const timeoutMs = options.timeoutMs ?? DEFAULT_REDEEM_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs must be a positive finite number");
  }

  try {
    const result = await fetchWithDeadline(
      fetchFn,
      redeemUrl,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ ticket }),
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        referrerPolicy: "no-referrer",
      },
      timeoutMs,
      async (response) => {
        if (response.status === 200) {
          const lengthHeader = response.headers.get("content-length");
          if (lengthHeader && Number(lengthHeader) > MAX_REDEEM_RESPONSE_BYTES) {
            return { kind: "rejected" as const };
          }
          const text = await response.text();
          if (text.length > MAX_REDEEM_RESPONSE_BYTES) return { kind: "rejected" as const };
          let body: unknown;
          try {
            body = JSON.parse(text);
          } catch {
            return { kind: "rejected" as const };
          }
          if (isPlainObject(body) && body.ok === true) return { kind: "ok" as const };
          return { kind: "rejected" as const };
        }
        if (response.status === 409) return { kind: "replayed" as const };
        if (
          response.status === 408 ||
          response.status === 429 ||
          response.status >= 500 ||
          (response.status >= 300 && response.status < 400)
        ) {
          return { kind: "unavailable" as const };
        }
        return { kind: "rejected" as const };
      },
    );
    if (result.kind === "ok") return { ok: true };
    if (result.kind === "replayed") return { ok: false, code: "ticket_replayed", message: "ticket has already been redeemed" };
    if (result.kind === "unavailable") {
      return { ok: false, code: "redeem_unavailable", message: "ticket redeem endpoint is unavailable" };
    }
    return { ok: false, code: "redeem_rejected", message: "ticket redeem was rejected" };
  } catch {
    return { ok: false, code: "redeem_unavailable", message: "ticket redeem endpoint is unavailable" };
  }
}
