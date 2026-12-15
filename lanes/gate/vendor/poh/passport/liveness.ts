import { nonce, sha256, canonicalize } from '@web4/core';
import type { LivenessResult } from './types.ts';

/**
 * Liveness Ceremony.
 *
 * A short, randomised, multi-modal challenge (e.g. "trace this shape", "read
 * this phrase", "tap with the rhythm") is issued with a hard deadline.
 * The client returns timing traces. We score the *human-ness of the motor
 * signal* — jitter, reaction-time variance, micro-corrections — and keep
 * only a salted commitment to the transcript.
 */
export type ChallengeKind = 'trace-shape' | 'rhythm-tap' | 'read-phrase';

export interface Challenge {
  id: string;
  kind: ChallengeKind;
  seed: string;
  issuedAt: number;
  deadlineMs: number;
}

export interface Response {
  challengeId: string;
  /** Inter-event intervals in milliseconds, as measured on device. */
  intervals: number[];
  /** Per-sample positional error vs. the target path (pixels). */
  errors: number[];
  submittedAt: number;
}

const KINDS: ChallengeKind[] = ['trace-shape', 'rhythm-tap', 'read-phrase'];

export function issueChallenge(now = Date.now()): Challenge {
  const seed = nonce(8);
  const kind = KINDS[parseInt(seed.slice(0, 2), 16) % KINDS.length]!;
  return { id: 'ch_' + nonce(6), kind, seed, issuedAt: now, deadlineMs: 20_000 };
}

function stats(xs: number[]): { mean: number; cv: number } {
  if (xs.length === 0) return { mean: 0, cv: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const variance = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length;
  return { mean, cv: mean === 0 ? 0 : Math.sqrt(variance) / mean };
}

/**
 * Heuristic motor-signal score in [0,1]. Scripts tend to produce either
 * perfectly regular intervals (cv ≈ 0) or uniform random noise with
 * implausibly fast reactions; humans sit in a characteristic band.
 */
export function motorScore(r: Response): number {
  const t = stats(r.intervals);
  const e = stats(r.errors);
  let score = 0;
  if (t.mean >= 60 && t.mean <= 900) score += 0.35;
  if (t.cv >= 0.08 && t.cv <= 0.9) score += 0.35;
  if (e.mean > 0.4 && e.mean < 25) score += 0.15;
  if (e.cv > 0.15) score += 0.15;
  return Math.min(1, score);
}

export function evaluate(ch: Challenge, r: Response, salt = nonce(16)): LivenessResult {
  const inTime = r.submittedAt - ch.issuedAt <= ch.deadlineMs;
  const passed = inTime && r.challengeId === ch.id && motorScore(r) >= 0.7;
  return {
    challengeId: ch.id,
    passed,
    transcriptCommitment: sha256(salt + canonicalize(r)),
    completedAt: r.submittedAt,
  };
}
