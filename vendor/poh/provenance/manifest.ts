import {
  type KeyPair,
  type Signed,
  signObject,
  verifyObject,
  sha256,
  digest,
  merkleRoot,
  PROTOCOL_VERSION,
} from '@web4/core';
import type { EditEvent } from './events.ts';
import { extractFeatures } from './features.ts';
import { scoreProcess, type HumanScore } from './score.ts';

/**
 * A Process Manifest binds:
 *   final content hash  ⟷  Merkle root of the edit log  ⟷  author passport
 * and carries the HumanScore computed at seal time. Anyone can re-derive the
 * score from the (optionally disclosed) event log.
 */
export interface ProcessManifest {
  type: 'Web4ProcessManifest';
  version: string;
  contentHash: string;
  mediaType: 'text/markdown' | 'text/plain' | 'image/*' | 'video/*' | 'audio/*';
  author: string; // did
  passportDigest: string;
  eventRoot: string;
  eventCount: number;
  humanScore: HumanScore;
  sealedAt: number;
}

export type SealedManifest = Signed<ProcessManifest>;

export function seal(
  author: KeyPair,
  passportDigest: string,
  content: string,
  events: EditEvent[],
  now = Date.now(),
): SealedManifest {
  const humanScore = scoreProcess(extractFeatures(events));
  return signObject(author, {
    type: 'Web4ProcessManifest' as const,
    version: PROTOCOL_VERSION,
    contentHash: sha256(content),
    mediaType: 'text/markdown' as const,
    author: author.did,
    passportDigest,
    eventRoot: merkleRoot(events.map((e) => digest(e))),
    eventCount: events.length,
    humanScore,
    sealedAt: now,
  });
}

export interface ManifestCheck {
  ok: boolean;
  problems: string[];
}

export function verifyManifest(m: SealedManifest, content: string, events?: EditEvent[]): ManifestCheck {
  const problems: string[] = [];
  if (!verifyObject(m)) problems.push('signature invalid');
  if (m.payload.author !== m.signer) problems.push('author/signer mismatch');
  if (sha256(content) !== m.payload.contentHash) problems.push('content was modified after sealing');
  if (events) {
    if (merkleRoot(events.map((e) => digest(e))) !== m.payload.eventRoot) problems.push('event log does not match');
    const rescored = scoreProcess(extractFeatures(events));
    if (Math.abs(rescored.score - m.payload.humanScore.score) > 1e-9) problems.push('human score was tampered with');
  }
  if (m.payload.humanScore.verdict === 'synthetic') problems.push('process looks synthetic');
  return { ok: problems.length === 0, problems };
}
