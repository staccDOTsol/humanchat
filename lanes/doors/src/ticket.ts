import { base64urlDecodeStrict, toBufferSource, utf8DecodeStrict, utf8Encode } from "./base64url.ts";
import {
  HUMANCHAT_ISSUER,
  JTI_PATTERN,
  KEY_ID_PATTERN,
  MAX_TICKET_LENGTH,
  NULLIFIER_PATTERN,
  TICKET_HEADER,
  TICKET_TTL_SECONDS,
  isAudience,
  isPlainObject,
  type Audience,
} from "./constants.ts";

export type FailureCode =
  | "missing_ticket"
  | "malformed"
  | "unsupported_alg"
  | "invalid_header"
  | "unknown_key"
  | "invalid_signature"
  | "invalid_claims"
  | "wrong_issuer"
  | "wrong_audience"
  | "invalid_lifetime"
  | "expired"
  | "not_yet_valid"
  | "keys_unavailable"
  | "redeem_unavailable"
  | "redeem_rejected"
  | "ticket_replayed"
  | "internal_error";

export interface VerifiedHuman {
  ok: true;
  iss: typeof HUMANCHAT_ISSUER;
  aud: Audience;
  sub: string;
  jti: string;
  iat: number;
  exp: number;
  kid: string;
}

export interface VerifyFailure {
  ok: false;
  code: FailureCode;
  message: string;
}

export type VerifyResult = VerifiedHuman | VerifyFailure;

export function fail(code: FailureCode, message: string): VerifyFailure {
  return { ok: false, code, message };
}

export function failureHttpStatus(code: FailureCode): 401 | 503 {
  return code === "keys_unavailable" || code === "redeem_unavailable" || code === "internal_error" ? 503 : 401;
}

const HEADER_KEYS = new Set(["alg", "typ", "kid"]);
const CLAIM_KEYS = new Set(["iss", "aud", "sub", "jti", "iat", "exp"]);
const subtle = globalThis.crypto.subtle;

export interface LocalVerifyOptions {
  expectedAudience: Audience | "any";
  nowMs: number;
  clockSkewSec?: number;
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  const bytes = base64urlDecodeStrict(segment);
  if (!bytes) return null;
  let text: string;
  try {
    text = utf8DecodeStrict(bytes);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isPlainObject(parsed) ? parsed : null;
}

/**
 * Verifies a compact ticket's header, Ed25519 signature and claims. This does
 * not call the redeem endpoint; createHumanDoor() adds single-use redemption.
 *
 * Key resolution errors (KeysUnavailableError) propagate to the caller.
 */
export async function verifyLocalTicket(
  ticket: unknown,
  resolveKey: (kid: string) => Promise<CryptoKey | null>,
  options: LocalVerifyOptions,
): Promise<VerifyResult> {
  if (typeof ticket !== "string" || ticket.length === 0 || ticket.length > MAX_TICKET_LENGTH) {
    return fail("malformed", "ticket must be a compact JWT string");
  }
  const parts = ticket.split(".");
  if (parts.length !== 3) return fail("malformed", "ticket must have three segments");
  const headerPart = parts[0]!;
  const payloadPart = parts[1]!;
  const signaturePart = parts[2]!;
  if (headerPart.length === 0) return fail("malformed", "ticket header segment must not be empty");

  const header = decodeJsonSegment(headerPart);
  if (!header) return fail("malformed", "ticket header is not valid base64url JSON");

  // Algorithm is checked before anything else; only EdDSA over Ed25519 is accepted.
  if (header.alg !== "EdDSA") return fail("unsupported_alg", "ticket alg must be EdDSA");
  for (const key of Object.keys(header)) {
    if (!HEADER_KEYS.has(key)) return fail("invalid_header", "ticket header contains a forbidden parameter");
  }
  if (header.typ !== "JWT") return fail("invalid_header", "ticket typ must be JWT");
  if (typeof header.kid !== "string" || !KEY_ID_PATTERN.test(header.kid)) {
    return fail("invalid_header", "ticket kid is missing or invalid");
  }
  if (payloadPart.length === 0 || signaturePart.length === 0) {
    return fail("malformed", "ticket payload and signature segments must not be empty");
  }
  const kid = header.kid;

  const signature = base64urlDecodeStrict(signaturePart);
  if (!signature || signature.length !== 64) return fail("malformed", "ticket signature must be 64 bytes");

  const key = await resolveKey(kid);
  if (!key) return fail("unknown_key", "no trusted humanchat key matches the ticket kid");

  let signatureValid = false;
  try {
    signatureValid = await subtle.verify(
      { name: "Ed25519" },
      key,
      toBufferSource(signature),
      toBufferSource(utf8Encode(headerPart + "." + payloadPart)),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) return fail("invalid_signature", "ticket signature is invalid");

  const payload = decodeJsonSegment(payloadPart);
  if (!payload) return fail("malformed", "ticket payload is not valid base64url JSON");

  const claimKeys = Object.keys(payload);
  if (claimKeys.length !== CLAIM_KEYS.size || claimKeys.some((key) => !CLAIM_KEYS.has(key))) {
    return fail("invalid_claims", "ticket payload must contain exactly iss, aud, sub, jti, iat, exp");
  }
  if (payload.iss !== HUMANCHAT_ISSUER) return fail("wrong_issuer", "ticket issuer is not https://humanchat.fyi");

  const aud = payload.aud;
  if (typeof aud !== "string") return fail("invalid_claims", "ticket aud must be a string");
  if (options.expectedAudience !== "any" && aud !== options.expectedAudience) {
    return fail("wrong_audience", "ticket is for a different audience");
  }
  if (!isAudience(aud)) return fail("invalid_claims", "ticket audience is not allowlisted");

  const sub = payload.sub;
  if (typeof sub !== "string" || !NULLIFIER_PATTERN.test(sub)) {
    return fail("invalid_claims", "ticket sub must be a 32-byte base64url nullifier");
  }
  const jti = payload.jti;
  if (typeof jti !== "string" || !JTI_PATTERN.test(jti)) {
    return fail("invalid_claims", "ticket jti must be 16 random bytes in base64url");
  }
  const iat = payload.iat;
  const exp = payload.exp;
  if (typeof iat !== "number" || typeof exp !== "number" || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || iat < 0 || exp < 0) {
    return fail("invalid_claims", "ticket iat and exp must be non-negative integer seconds");
  }
  if (exp - iat !== TICKET_TTL_SECONDS) {
    return fail("invalid_lifetime", "ticket lifetime must be exactly 60 seconds");
  }

  const nowMs = options.nowMs;
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return fail("internal_error", "invalid clock");
  const skewMs = Math.max(0, options.clockSkewSec ?? 0) * 1000;
  if (nowMs >= exp * 1000) return fail("expired", "ticket has expired");
  if (iat * 1000 > nowMs + skewMs) return fail("not_yet_valid", "ticket is not valid yet");

  return {
    ok: true,
    iss: HUMANCHAT_ISSUER,
    aud,
    sub,
    jti,
    iat,
    exp,
    kid,
  };
}

export type HeaderBag = Headers | Record<string, string | string[] | undefined>;

/** Reads exactly one X-Human-Ticket header. Duplicate or empty values yield null. */
export function extractTicketHeader(headers: HeaderBag): string | null {
  if (headers instanceof Headers) {
    const value = headers.get(TICKET_HEADER);
    if (value === null) return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof headers !== "object" || headers === null) return null;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== TICKET_HEADER) continue;
    const value = headers[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") {
      const trimmed = value[0].trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  }
  return null;
}
