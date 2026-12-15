import { createHash, randomBytes } from 'node:crypto';
import { canonicalize } from './canonical.ts';

/** SHA-256 digest, hex encoded. */
export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Hash of the canonical form of any JSON value. */
export function digest(value: unknown): string {
  return sha256(canonicalize(value));
}

/** Content identifier: multibase-ish "h1" prefix + sha256 hex. */
export function cid(data: string | Uint8Array): string {
  return 'h1' + sha256(data);
}

export function nonce(bytes = 16): string {
  return randomBytes(bytes).toString('hex');
}
