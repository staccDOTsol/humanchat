export const HUMANCHAT_ISSUER = "https://humanchat.fyi" as const;
export const HUMANCHAT_ORIGIN = "https://humanchat.fyi" as const;

export const ALLOWED_AUDIENCES = ["zoo", "lping", "surebets", "hashfun-presale"] as const;
export type Audience = (typeof ALLOWED_AUDIENCES)[number];

export const TICKET_TTL_SECONDS = 60;
export const TICKET_HEADER = "x-human-ticket";
export const TICKET_HEADER_NAME = "X-Human-Ticket";

export const DEFAULT_KEYS_URL = "https://humanchat.fyi/.well-known/humanchat-keys.json";
export const DEFAULT_REDEEM_URL = "https://humanchat.fyi/api/ticket/redeem";
export const DEFAULT_TICKET_URL = "/api/ticket";

export const MAX_TICKET_LENGTH = 4096;
export const MAX_KEYSET_BYTES = 65536;
export const MAX_KEY_COUNT = 32;
export const MAX_REDEEM_RESPONSE_BYTES = 8192;

export const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
/** 16 random bytes, base64url without padding. */
export const JTI_PATTERN = /^[A-Za-z0-9_-]{22}$/;
/** 32-byte SHA-256 digest, base64url without padding. */
export const NULLIFIER_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isAudience(value: unknown): value is Audience {
  return typeof value === "string" && (ALLOWED_AUDIENCES as readonly string[]).includes(value);
}

export function assertAudience(value: unknown, label = "audience"): asserts value is Audience {
  if (!isAudience(value)) {
    throw new TypeError(`${label} must be one of: ${ALLOWED_AUDIENCES.join(", ")}`);
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isNullifier(value: unknown): value is string {
  return typeof value === "string" && NULLIFIER_PATTERN.test(value);
}
