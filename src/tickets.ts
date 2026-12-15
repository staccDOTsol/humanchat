import { createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from "node:crypto";
import { randomB64u } from "./typing";

/**
 * Scoped nullifier and fork commitment follow the domain-separated formulas
 * in SPEC.md. The scoped-nullifier pattern is adapted from
 * vendor/poh/passport/nullifier.ts (Apache-2.0); the prefix/input layout is
 * deliberately different. Changed for humanchat.
 */
export const TICKET_AUDIENCES = ["zoo", "lping", "surebets", "hashfun-presale"] as const;
export type TicketAudience = (typeof TICKET_AUDIENCES)[number];

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function sha256HexSync(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function forkCommitment(secret: string, humanId: string): string {
  return sha256HexSync("humanchat-fork\0" + secret + "\0" + humanId);
}

export function audienceNullifier(secret: string, audience: string, humanId: string): string {
  return sha256HexSync("humanchat-nullifier\0" + secret + "\0" + audience + "\0" + humanId);
}

function privateKeyFromB64(secretB64: string) {
  const der = Buffer.from(secretB64, "base64");
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

function publicKeyFromSecret(secretB64: string) {
  const priv = privateKeyFromB64(secretB64);
  return createPublicKey(priv);
}

function rawPublicB64u(secretB64: string): string {
  const spki = publicKeyFromSecret(secretB64).export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32)).toString("base64url");
}

function b64uJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function publicJwks(secretB64: string): { keys: Record<string, string>[] } {
  return {
    keys: [{
      kty: "OKP",
      crv: "Ed25519",
      alg: "EdDSA",
      use: "sig",
      kid: "humanchat-1",
      x: rawPublicB64u(secretB64),
    }],
  };
}

export interface SignedTicket {
  ticket: string;
  jti: string;
  issuer: string;
  audience: string;
  expiresAt: number;
}

export function signTicket(
  secretB64: string,
  opts: { audience: TicketAudience; subject: string; issuer: string; now: number },
): SignedTicket {
  const iat = Math.floor(opts.now / 1000);
  const exp = iat + 60;
  const jti = randomB64u(16);
  const header = b64uJson({ alg: "EdDSA", typ: "JWT", kid: "humanchat-1" });
  const payload = b64uJson({ iss: opts.issuer, aud: opts.audience, sub: opts.subject, iat, exp, jti });
  const input = header + "." + payload;
  const sig = edSign(null, Buffer.from(input), privateKeyFromB64(secretB64)).toString("base64url");
  return { ticket: input + "." + sig, jti, issuer: opts.issuer, audience: opts.audience, expiresAt: exp * 1000 };
}

export type VerifiedTicket =
  | { ok: true; audience: string; subject: string; jti: string; exp: number }
  | { ok: false; error: string };

export function verifyTicket(
  secretB64: string,
  ticket: string,
  opts: { issuer: string; now: number; audiences?: readonly string[] },
): VerifiedTicket {
  try {
    if (typeof ticket !== "string") return { ok: false, error: "invalid" };
    const parts = ticket.split(".");
    if (parts.length !== 3) return { ok: false, error: "invalid" };
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    if (!header || header.alg !== "EdDSA" || header.kid !== "humanchat-1") return { ok: false, error: "invalid" };
    const pub = publicKeyFromSecret(secretB64);
    const ok = edVerify(
      null,
      Buffer.from(parts[0]! + "." + parts[1]!),
      pub,
      Buffer.from(parts[2]!, "base64url"),
    );
    if (!ok) return { ok: false, error: "invalid" };
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    const allowed = opts.audiences ?? TICKET_AUDIENCES;
    if (!payload || typeof payload !== "object") return { ok: false, error: "invalid" };
    if (payload.iss !== opts.issuer) return { ok: false, error: "invalid" };
    if (typeof payload.aud !== "string" || !allowed.includes(payload.aud)) return { ok: false, error: "invalid" };
    if (typeof payload.sub !== "string" || payload.sub.length < 16) return { ok: false, error: "invalid" };
    if (typeof payload.jti !== "string" || payload.jti.length < 8) return { ok: false, error: "invalid" };
    if (typeof payload.exp !== "number" || payload.exp * 1000 <= opts.now) return { ok: false, error: "expired" };
    if (typeof payload.iat !== "number" || payload.iat * 1000 > opts.now + 5000) return { ok: false, error: "invalid" };
    return { ok: true, audience: payload.aud, subject: payload.sub, jti: payload.jti, exp: payload.exp };
  } catch {
    return { ok: false, error: "invalid" };
  }
}

export function isTicketAudience(value: unknown): value is TicketAudience {
  return typeof value === "string" && (TICKET_AUDIENCES as readonly string[]).includes(value);
}
