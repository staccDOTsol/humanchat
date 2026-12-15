import { base64urlDecodeStrict, base64urlEncode, toBufferSource } from "./base64url.ts";
import {
  DEFAULT_KEYS_URL,
  HUMANCHAT_ISSUER,
  KEY_ID_PATTERN,
  MAX_KEY_COUNT,
  MAX_KEYSET_BYTES,
  isPlainObject,
} from "./constants.ts";
import { defaultFetch, fetchWithDeadline, validateBaseUrl, type FetchLike } from "./http.ts";

export type PublicKeyStatus = "active" | "retiring" | "revoked";

/** Entry in /.well-known/humanchat-keys.json. x is the raw 32-byte Ed25519 public key, base64url. */
export interface PublicKeyEntry {
  kid: string;
  alg: "EdDSA";
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  use?: "sig";
  status?: PublicKeyStatus;
}

export interface HumanKeySet {
  issuer: typeof HUMANCHAT_ISSUER;
  keys: PublicKeyEntry[];
  cache_seconds?: number;
}

export interface ImportedKeySet {
  keys: Map<string, CryptoKey>;
  cacheSeconds: number | undefined;
}

export const ED25519_SPKI_PREFIX = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);

export function spkiFromRawEd25519(raw: Uint8Array): Uint8Array {
  if (raw.length !== 32) throw new RangeError("Ed25519 public key must be 32 bytes");
  const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + 32);
  spki.set(ED25519_SPKI_PREFIX, 0);
  spki.set(raw, ED25519_SPKI_PREFIX.length);
  return spki;
}

export function rawEd25519FromSpki(spki: Uint8Array): Uint8Array {
  if (spki.length !== ED25519_SPKI_PREFIX.length + 32) throw new RangeError("unexpected Ed25519 SPKI length");
  for (let i = 0; i < ED25519_SPKI_PREFIX.length; i++) {
    if (spki[i] !== ED25519_SPKI_PREFIX[i]) throw new RangeError("unexpected Ed25519 SPKI prefix");
  }
  return spki.slice(ED25519_SPKI_PREFIX.length);
}

const subtle = globalThis.crypto.subtle;

export async function importEd25519PublicKey(raw: Uint8Array): Promise<CryptoKey> {
  return subtle.importKey("spki", toBufferSource(spkiFromRawEd25519(raw)), { name: "Ed25519" }, false, ["verify"]);
}

/**
 * Validates a well-known key set and imports every usable (non-revoked) key.
 * Any malformed entry rejects the whole set: a bad rotation file fails closed.
 */
export async function importKeySet(value: unknown): Promise<ImportedKeySet> {
  if (!isPlainObject(value)) throw new Error("key set must be a JSON object");
  if (value.issuer !== HUMANCHAT_ISSUER) throw new Error("key set issuer mismatch");
  const entries = value.keys;
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_KEY_COUNT) {
    throw new Error("key set must contain 1.." + MAX_KEY_COUNT + " keys");
  }
  let cacheSeconds: number | undefined;
  if (value.cache_seconds !== undefined) {
    if (typeof value.cache_seconds !== "number" || !Number.isFinite(value.cache_seconds) || value.cache_seconds < 0) {
      throw new Error("key set cache_seconds is invalid");
    }
    cacheSeconds = value.cache_seconds;
  }
  const keys = new Map<string, CryptoKey>();
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isPlainObject(entry)) throw new Error("key entry must be an object");
    const { kid, alg, kty, crv, x, use, status } = entry;
    if (typeof kid !== "string" || !KEY_ID_PATTERN.test(kid)) throw new Error("key entry has an invalid kid");
    if (seen.has(kid)) throw new Error("duplicate kid in key set");
    seen.add(kid);
    if (alg !== "EdDSA" || kty !== "OKP" || crv !== "Ed25519") throw new Error("key entry must be an Ed25519 EdDSA OKP key");
    if (use !== undefined && use !== "sig") throw new Error("key entry use must be sig");
    if (status !== undefined && status !== "active" && status !== "retiring" && status !== "revoked") {
      throw new Error("key entry has an invalid status");
    }
    if (typeof x !== "string") throw new Error("key entry x must be base64url");
    const raw = base64urlDecodeStrict(x);
    if (!raw || raw.length !== 32) throw new Error("key entry x must be a 32-byte base64url Ed25519 public key");
    if (status === "revoked") continue;
    keys.set(kid, await importEd25519PublicKey(raw));
  }
  if (keys.size === 0) throw new Error("key set has no usable keys");
  return { keys, cacheSeconds };
}

export class KeysUnavailableError extends Error {
  readonly code = "keys_unavailable" as const;
  constructor(message = "humanchat public keys are unavailable") {
    super(message);
    this.name = "KeysUnavailableError";
  }
}

export interface KeyStoreOptions {
  keysUrl?: string;
  fetch?: FetchLike;
  now?: () => number;
  /** Fixed cache lifetime in ms. Overrides cache_seconds / Cache-Control. Clamped to [0, 60000]. */
  cacheTtlMs?: number;
  /** Interval in ms during which an unknown kid will not trigger another fetch. Default 1000. */
  minRefreshIntervalMs?: number;
  fetchTimeoutMs?: number;
  defaultCacheTtlMs?: number;
}

export const MAX_CACHE_TTL_MS = 60_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_REFRESH_INTERVAL_MS = 1_000;
const DEFAULT_FETCH_TIMEOUT_MS = 5_000;

function checkNonNegative(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`);
  }
  return value;
}

/**
 * Fetches and caches the humanchat key set.
 *
 * Rotation: an unknown kid forces a refresh (rate-limited by
 * minRefreshIntervalMs, single-flight). Expired cache never falls back to stale
 * keys when the origin is down.
 */
export class KeyStore {
  private readonly keysUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly cacheTtlOverride: number | undefined;
  private readonly minRefreshIntervalMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly defaultCacheTtlMs: number;

  private keys: Map<string, CryptoKey> | null = null;
  private expiresAt = 0;
  private lastAttemptAt = -Infinity;
  private inflight: Promise<void> | null = null;

  constructor(options: KeyStoreOptions = {}) {
    this.keysUrl = validateBaseUrl(options.keysUrl ?? DEFAULT_KEYS_URL, "keysUrl");
    this.fetchFn = options.fetch ?? defaultFetch;
    if (typeof this.fetchFn !== "function") throw new TypeError("fetch must be a function");
    this.now = options.now ?? Date.now;
    if (typeof this.now !== "function") throw new TypeError("now must be a function");
    this.cacheTtlOverride =
      options.cacheTtlMs === undefined ? undefined : Math.min(checkNonNegative(options.cacheTtlMs, "cacheTtlMs"), MAX_CACHE_TTL_MS);
    this.minRefreshIntervalMs = checkNonNegative(options.minRefreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS, "minRefreshIntervalMs");
    this.fetchTimeoutMs = Math.max(1, checkNonNegative(options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS, "fetchTimeoutMs"));
    this.defaultCacheTtlMs = Math.min(
      checkNonNegative(options.defaultCacheTtlMs ?? DEFAULT_CACHE_TTL_MS, "defaultCacheTtlMs"),
      MAX_CACHE_TTL_MS,
    );
  }

  /** Returns the key for kid, refreshing on an unknown kid or stale cache. Throws KeysUnavailableError. */
  async resolve(kid: string): Promise<CryptoKey | null> {
    const now = this.now();
    const fresh = this.keys !== null && now < this.expiresAt;
    if (fresh) {
      const cached = this.keys!.get(kid);
      if (cached) return cached;
      if (this.inflight) {
        await this.inflight;
        return this.keys?.get(kid) ?? null;
      }
      if (now - this.lastAttemptAt < this.minRefreshIntervalMs) return null;
      await this.refresh();
      return this.keys?.get(kid) ?? null;
    }
    if (this.inflight) {
      await this.inflight;
      return this.keys?.get(kid) ?? null;
    }
    if (now - this.lastAttemptAt < this.minRefreshIntervalMs) {
      throw new KeysUnavailableError();
    }
    await this.refresh();
    return this.keys?.get(kid) ?? null;
  }

  private refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.lastAttemptAt = this.now();
    const p = (async () => {
      try {
        await this.fetchAndApply();
      } catch {
        throw new KeysUnavailableError();
      }
    })();
    this.inflight = p;
    void p.then(
      () => {
        if (this.inflight === p) this.inflight = null;
      },
      () => {
        if (this.inflight === p) this.inflight = null;
      },
    );
    return p;
  }

  private async fetchAndApply(): Promise<void> {
    const fetched = await fetchWithDeadline(
      this.fetchFn,
      this.keysUrl,
      {
        method: "GET",
        headers: { accept: "application/json" },
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
      },
      this.fetchTimeoutMs,
      async (response) => {
        if (response.status !== 200) throw new Error("keys endpoint returned " + response.status);
        const lengthHeader = response.headers.get("content-length");
        if (lengthHeader && Number(lengthHeader) > MAX_KEYSET_BYTES) throw new Error("key set response is too large");
        const text = await response.text();
        if (text.length > MAX_KEYSET_BYTES) throw new Error("key set response is too large");
        return { text, cacheControl: response.headers.get("cache-control") };
      },
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(fetched.text);
    } catch {
      throw new Error("key set response is not JSON");
    }
    const imported = await importKeySet(parsed);
    const now = this.now();
    const ttl = this.cacheTtl(imported.cacheSeconds, fetched.cacheControl);
    this.keys = imported.keys;
    this.expiresAt = now + ttl;
  }

  private cacheTtl(cacheSeconds: number | undefined, cacheControl: string | null): number {
    if (this.cacheTtlOverride !== undefined) return this.cacheTtlOverride;
    if (cacheSeconds !== undefined) return Math.min(cacheSeconds * 1000, MAX_CACHE_TTL_MS);
    if (cacheControl) {
      const match = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(cacheControl);
      if (match) return Math.min(Number(match[1]) * 1000, MAX_CACHE_TTL_MS);
    }
    return this.defaultCacheTtlMs;
  }
}

export function exportRawPublicKeyBase64url(publicKey: CryptoKey): Promise<string> {
  return subtle.exportKey("spki", publicKey).then((spki) => base64urlEncode(rawEd25519FromSpki(new Uint8Array(spki))));
}
