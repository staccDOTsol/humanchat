/**
 * Canonical JSON (RFC 8785-inspired).
 *
 * Every signed object in Web4 is serialised with sorted keys and no
 * insignificant whitespace, so that two honest implementations always
 * produce byte-identical payloads for the same logical value.
 */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError('canonicalize: non-finite numbers are not allowed');
    }
    if (value === undefined) throw new TypeError('canonicalize: undefined is not JSON');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalize(v)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(obj[k])).join(',') + '}';
}
