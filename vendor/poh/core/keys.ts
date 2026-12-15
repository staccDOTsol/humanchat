import {
  generateKeyPairSync,
  sign as edSign,
  verify as edVerify,
  createPublicKey,
  createPrivateKey,
  type KeyObject,
} from 'node:crypto';
import { canonicalize } from './canonical.ts';
import { sha256 } from './hash.ts';

/**
 * Ed25519 key handling. Public keys travel as base64url-encoded raw 32-byte
 * keys; identities are derived as `did:web4:<first 32 hex of sha256(pub)>`.
 */
export interface KeyPair {
  publicKey: string; // base64url raw
  privateKey: KeyObject;
  did: string;
}

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function generateKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length);
  const pub = Buffer.from(raw).toString('base64url');
  return { publicKey: pub, privateKey, did: didFromPublicKey(pub) };
}

export function didFromPublicKey(pub: string): string {
  return 'did:web4:' + sha256(Buffer.from(pub, 'base64url')).slice(0, 32);
}

function publicKeyObject(pub: string): KeyObject {
  const der = Buffer.concat([SPKI_PREFIX, Buffer.from(pub, 'base64url')]);
  return createPublicKey({ key: der, format: 'der', type: 'spki' });
}

export function exportPrivateKey(kp: KeyPair): string {
  return kp.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
}

export function importKeyPair(pem: string): KeyPair {
  const privateKey = createPrivateKey(pem);
  const raw = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length);
  const pub = Buffer.from(raw).toString('base64url');
  return { publicKey: pub, privateKey, did: didFromPublicKey(pub) };
}

export function signBytes(kp: KeyPair, data: Uint8Array | string): string {
  return edSign(null, Buffer.from(data), kp.privateKey).toString('base64url');
}

export function verifyBytes(pub: string, data: Uint8Array | string, sig: string): boolean {
  try {
    return edVerify(null, Buffer.from(data), publicKeyObject(pub), Buffer.from(sig, 'base64url'));
  } catch {
    return false;
  }
}

/** A detached signature over the canonical form of `payload`. */
export interface Signed<T> {
  payload: T;
  signer: string; // did
  publicKey: string;
  signature: string;
}

export function signObject<T>(kp: KeyPair, payload: T): Signed<T> {
  return {
    payload,
    signer: kp.did,
    publicKey: kp.publicKey,
    signature: signBytes(kp, canonicalize(payload)),
  };
}

export function verifyObject<T>(s: Signed<T>): boolean {
  if (didFromPublicKey(s.publicKey) !== s.signer) return false;
  return verifyBytes(s.publicKey, canonicalize(s.payload), s.signature);
}
