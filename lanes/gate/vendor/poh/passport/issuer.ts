import {
  type KeyPair,
  signObject,
  verifyObject,
  merkleRoot,
  digest,
  PASSPORT_TTL_MS,
  PROTOCOL_VERSION,
  MIN_VOUCHES,
  Web4Error,
} from '@web4/core';
import type { LivenessResult, Passport, Tier } from './types.ts';
import { VouchGraph } from './vouch-graph.ts';

export interface IssueRequest {
  subject: string;
  liveness: LivenessResult;
  inPersonAttestation?: boolean;
}

/**
 * A Passport Issuer (run by the Web4 Stewards federation). It never sees
 * biometrics, only the liveness commitment and the public vouch graph.
 */
export class PassportIssuer {
  readonly keys: KeyPair;
  readonly graph: VouchGraph;
  private revoked = new Set<string>();

  constructor(keys: KeyPair, graph = new VouchGraph()) {
    this.keys = keys;
    this.graph = graph;
  }

  tierFor(subject: string, inPerson: boolean): Tier {
    const eff = this.graph.effectiveVouches(subject);
    if (eff >= MIN_VOUCHES && inPerson) return 'anchored';
    if (eff >= MIN_VOUCHES) return 'verified';
    return 'seedling';
  }

  issue(req: IssueRequest, now = Date.now()): Passport {
    if (!req.liveness.passed) {
      throw new Web4Error('E_NOT_HUMAN', 'liveness ceremony not passed', 403);
    }
    this.graph.addMember(req.subject, now);
    const vouches = this.graph.vouchesFor(req.subject);
    const passport = signObject(this.keys, {
      type: 'Web4HumanPassport' as const,
      version: PROTOCOL_VERSION,
      subject: req.subject,
      tier: this.tierFor(req.subject, !!req.inPersonAttestation),
      vouchCount: vouches.length,
      liveness: req.liveness.transcriptCommitment,
      issuedAt: now,
      expiresAt: now + PASSPORT_TTL_MS,
      vouchRoot: merkleRoot(vouches.map((v) => digest(v))),
    });
    return passport;
  }

  revoke(passport: Passport): void {
    this.revoked.add(digest(passport.payload));
    this.graph.revoke(passport.payload.subject);
  }

  verify(passport: Passport, now = Date.now()): { ok: true } | { ok: false; reason: string } {
    if (passport.signer !== this.keys.did) return { ok: false, reason: 'unknown issuer' };
    if (!verifyObject(passport)) return { ok: false, reason: 'bad signature' };
    if (passport.payload.expiresAt < now) return { ok: false, reason: 'expired' };
    if (this.revoked.has(digest(passport.payload))) return { ok: false, reason: 'revoked' };
    return { ok: true };
  }
}
