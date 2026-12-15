const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const LOOKUP: Record<string, number> = Object.create(null);
for (let i = 0; i < ALPHABET.length; i++) LOOKUP[ALPHABET[i]!] = i;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function utf8Encode(value: string): Uint8Array {
  return encoder.encode(value);
}

/** Narrow Uint8Array to BufferSource across TypeScript lib versions. */
export function toBufferSource(bytes: Uint8Array): BufferSource {
  return bytes as unknown as BufferSource;
}

/** Throws on invalid UTF-8. */
export function utf8DecodeStrict(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function base64urlEncode(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += ALPHABET[(n >>> 18) & 63]! + ALPHABET[(n >>> 12) & 63]! + ALPHABET[(n >>> 6) & 63]! + ALPHABET[n & 63]!;
  }
  const left = bytes.length - i;
  if (left === 1) {
    const n = bytes[i]! << 16;
    out += ALPHABET[(n >>> 18) & 63]! + ALPHABET[(n >>> 12) & 63]!;
  } else if (left === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += ALPHABET[(n >>> 18) & 63]! + ALPHABET[(n >>> 12) & 63]! + ALPHABET[(n >>> 6) & 63]!;
  }
  return out;
}

/**
 * Strict base64url decoder: no padding, only the URL-safe alphabet, canonical
 * trailing bits, and a valid length. Returns null on any malformed input.
 */
export function base64urlDecodeStrict(input: string): Uint8Array | null {
  if (typeof input !== "string" || input.length === 0 || input.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((input.length * 3) / 4));
  let outPos = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input[i]!;
    const value = LOOKUP[code];
    if (value === undefined) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outPos++] = (buffer >>> bits) & 0xff;
    }
  }
  // Any left-over bits must be zero for the encoding to be canonical.
  if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) return null;
  if (base64urlEncode(out) !== input) return null;
  return out;
}

export function randomBase64url(byteLength: number): string {
  if (!Number.isSafeInteger(byteLength) || byteLength < 1) throw new RangeError("byteLength must be a positive integer");
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return base64urlEncode(bytes);
}
