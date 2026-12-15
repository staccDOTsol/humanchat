import { base64urlDecodeStrict, base64urlEncode, randomBase64url, toBufferSource, utf8Encode } from "./base64url.ts";
import {
  HUMANCHAT_ISSUER,
  JTI_PATTERN,
  KEY_ID_PATTERN,
  MAX_KEY_COUNT,
  TICKET_TTL_SECONDS,
  assertAudience,
  isAudience,
  isPlainObject,
  type Audience,
} from "./constants.ts";
import {
  exportRawPublicKeyBase64url,
  importKeySet,
  type HumanKeySet,
  type PublicKeyEntry,
  type PublicKeyStatus,
} from "./keys.ts";

const subtle = globalThis.crypto.subtle;

export interface SigningKeyPair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

/** Generates an extractable Ed25519 key pair (WebCrypto). */
export async function generateEd25519KeyPair(): Promise<SigningKeyPair> {
  const pair = (await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { publicKey: pair.publicKey, privateKey: pair.privateKey };
}

function base64ToBase64url(value: string, label: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new TypeError(`${label} must be standard base64`);
  }
  return value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64urlToBase64(value: string): string {
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  return padded.replace(/-/g, "+").replace(/_/g, "/");
}

/**
 * Imports a PKCS8 Ed25519 private key from standard base64 (the TICKET_KEY
 * format). Non-extractable by default; pass extractable=true only for key
 * backup or round-trip tooling.
 */
export async function importPrivateKeyBase64(pkcs8Base64: string, extractable = false): Promise<CryptoKey> {
  const url = base64ToBase64url(pkcs8Base64, "private key");
  const bytes = base64urlDecodeStrict(url);
  if (!bytes || bytes.length === 0) throw new TypeError("private key is not valid base64");
  return subtle.importKey("pkcs8", toBufferSource(bytes), { name: "Ed25519" }, extractable, ["sign"]);
}

/** Exports a private key as standard base64 PKCS8. Keep this value secret. */
export async function exportPrivateKeyBase64(privateKey: CryptoKey): Promise<string> {
  const pkcs8 = new Uint8Array(await subtle.exportKey("pkcs8", privateKey));
  return base64urlToBase64(base64urlEncode(pkcs8));
}

export async function publicKeyEntry(kid: string, publicKey: CryptoKey, status: PublicKeyStatus = "active"): Promise<PublicKeyEntry> {
  if (typeof kid !== "string" || !KEY_ID_PATTERN.test(kid)) throw new TypeError("kid must match " + KEY_ID_PATTERN.source);
  if (status !== "active" && status !== "retiring" && status !== "revoked") throw new TypeError("invalid key status");
  return {
    kid,
    alg: "EdDSA",
    kty: "OKP",
    crv: "Ed25519",
    x: await exportRawPublicKeyBase64url(publicKey),
    use: "sig",
    status,
  };
}

export interface GeneratedSigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicKeyEntry: PublicKeyEntry;
  privateKeyPkcs8Base64: string;
}

/** Generates a signing key plus its publishable key entry and PKCS8 base64 secret. */
export async function generateSigningKey(kid: string, status: PublicKeyStatus = "active"): Promise<GeneratedSigningKey> {
  const pair = await generateEd25519KeyPair();
  return {
    kid,
    privateKey: pair.privateKey,
    publicKeyEntry: await publicKeyEntry(kid, pair.publicKey, status),
    privateKeyPkcs8Base64: await exportPrivateKeyBase64(pair.privateKey),
  };
}

/** Builds and validates the JSON served at /.well-known/humanchat-keys.json. */
export function buildKeySet(keys: PublicKeyEntry[], cacheSeconds = 30): HumanKeySet {
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_KEY_COUNT) {
    throw new TypeError("keys must contain 1.." + MAX_KEY_COUNT + " entries");
  }
  const seen = new Set<string>();
  for (const entry of keys) {
    if (!isPlainObject(entry)) throw new TypeError("key entry must be an object");
    if (typeof entry.kid !== "string" || !KEY_ID_PATTERN.test(entry.kid)) throw new TypeError("invalid kid");
    if (seen.has(entry.kid)) throw new TypeError("duplicate kid: " + entry.kid);
    seen.add(entry.kid);
    if (entry.alg !== "EdDSA" || entry.kty !== "OKP" || entry.crv !== "Ed25519" || entry.use !== "sig") {
      throw new TypeError("key entry must be an EdDSA Ed25519 sig key");
    }
    if (entry.status !== "active" && entry.status !== "retiring" && entry.status !== "revoked") {
      throw new TypeError("key entry must have status active, retiring or revoked");
    }
    const raw = typeof entry.x === "string" ? base64urlDecodeStrict(entry.x) : null;
    if (!raw || raw.length !== 32) throw new TypeError("key entry x must be a 32-byte base64url public key");
  }
  if (typeof cacheSeconds !== "number" || !Number.isFinite(cacheSeconds) || cacheSeconds < 0) {
    throw new RangeError("cacheSeconds must be a non-negative finite number");
  }
  return { issuer: HUMANCHAT_ISSUER, keys: keys.map((entry) => ({ ...entry })), cache_seconds: cacheSeconds };
}

export interface NullifierInput {
  /** humanchat server secret string. */
  secret: string;
  audience: Audience;
  humanId: string;
}

/**
 * sub = base64url(sha256(UTF-8("humanchat-nullifier\0" + secret + "\0" + audience + "\0" + humanId)))
 * Per-audience values are unlinkable without the server secret.
 */
export async function deriveNullifier(input: NullifierInput): Promise<string> {
  if (typeof input !== "object" || input === null) throw new TypeError("nullifier input is required");
  const { secret, audience, humanId } = input;
  assertAudience(audience);
  if (typeof secret !== "string" || secret.length === 0) throw new TypeError("secret must be a non-empty string");
  if (typeof humanId !== "string" || humanId.length === 0) throw new TypeError("humanId must be a non-empty string");
  const data = utf8Encode("humanchat-nullifier\0" + secret + "\0" + audience + "\0" + humanId);
  const digest = new Uint8Array(await subtle.digest("SHA-256", toBufferSource(data)));
  return base64urlEncode(digest);
}

export interface TicketClaims {
  iss: typeof HUMANCHAT_ISSUER;
  aud: Audience;
  sub: string;
  jti: string;
  iat: number;
  exp: number;
}

export interface TicketHeader {
  alg: "EdDSA";
  typ: "JWT";
  kid: string;
}

export interface IssueTicketInput {
  audience: Audience;
  humanId: string;
  secret: string;
  privateKey: CryptoKey;
  kid: string;
  nowMs?: number;
  /** Test override. Production tickets use 16 random bytes (22 base64url chars). */
  jti?: string;
}

export interface IssuedTicket {
  ticket: string;
  header: TicketHeader;
  claims: TicketClaims;
}

/** Issues the exact 60 s Ed25519 ticket described in TICKET.md. */
export async function issueTicket(input: IssueTicketInput): Promise<IssuedTicket> {
  if (typeof input !== "object" || input === null) throw new TypeError("issueTicket input is required");
  assertAudience(input.audience);
  if (typeof input.secret !== "string" || input.secret.length === 0) throw new TypeError("secret must be a non-empty string");
  if (typeof input.humanId !== "string" || input.humanId.length === 0) throw new TypeError("humanId must be a non-empty string");
  if (typeof input.kid !== "string" || !KEY_ID_PATTERN.test(input.kid)) throw new TypeError("kid must match " + KEY_ID_PATTERN.source);
  const nowMs = input.nowMs ?? Date.now();
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) throw new RangeError("nowMs must be a non-negative finite number");
  const jti = input.jti ?? randomBase64url(16);
  if (typeof jti !== "string" || !JTI_PATTERN.test(jti)) throw new TypeError("jti must be 16 random bytes in base64url");
  if (!isAudience(input.audience)) throw new TypeError("audience is not allowlisted");

  const iat = Math.floor(nowMs / 1000);
  const exp = iat + TICKET_TTL_SECONDS;
  const sub = await deriveNullifier({ secret: input.secret, audience: input.audience, humanId: input.humanId });
  const header: TicketHeader = { alg: "EdDSA", typ: "JWT", kid: input.kid };
  const claims: TicketClaims = { iss: HUMANCHAT_ISSUER, aud: input.audience, sub, jti, iat, exp };
  const headerPart = base64urlEncode(utf8Encode(JSON.stringify(header)));
  const payloadPart = base64urlEncode(utf8Encode(JSON.stringify(claims)));
  const signingInput = utf8Encode(headerPart + "." + payloadPart);
  const signature = new Uint8Array(await subtle.sign({ name: "Ed25519" }, input.privateKey, toBufferSource(signingInput)));
  return {
    ticket: headerPart + "." + payloadPart + "." + base64urlEncode(signature),
    header,
    claims,
  };
}

/** Re-exported for server code that validates a keyset before publishing it. */
export { importKeySet };
