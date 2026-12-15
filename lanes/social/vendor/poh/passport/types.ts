import type { Signed } from '@web4/core';

/**
 * Trust tiers of a Human Passport.
 *  - seedling : passed a liveness ceremony, < MIN_VOUCHES vouches
 *  - verified : liveness + >= MIN_VOUCHES independent vouches
 *  - anchored : verified + an in-person attestation by a registered Steward
 */
export type Tier = 'seedling' | 'verified' | 'anchored';

export interface Vouch {
  voucher: string; // did of an existing human
  vouchee: string; // did being vouched for
  context: 'met-in-person' | 'long-term-online' | 'colleague' | 'family';
  issuedAt: number;
}

export interface LivenessResult {
  challengeId: string;
  passed: boolean;
  /** Commitment to the ceremony transcript — raw biometrics are never stored. */
  transcriptCommitment: string;
  completedAt: number;
}

export interface PassportClaims {
  type: 'Web4HumanPassport';
  version: string;
  subject: string; // did
  tier: Tier;
  vouchCount: number;
  liveness: string; // transcript commitment
  issuedAt: number;
  expiresAt: number;
  /** Merkle root of the vouch set at issuance, for auditability. */
  vouchRoot: string;
}

export type Passport = Signed<PassportClaims>;
