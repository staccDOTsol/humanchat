import type { Vouch } from './types.ts';

/**
 * The Vouch Graph models "humans vouching for humans".
 *
 * Sybil resistance comes from three rules:
 *  1. A voucher has a limited budget of vouches per rolling 30 days.
 *  2. Vouches from members of a tightly-knit cluster that all joined at the
 *     same time are discounted (collusion ring heuristic).
 *  3. If a vouchee is revoked for fraud, every voucher loses reputation
 *     (skin in the game).
 */
export const VOUCH_BUDGET_PER_30D = 5;
const DAY = 24 * 60 * 60 * 1000;

export class VouchGraph {
  private vouches: Vouch[] = [];
  private joinedAt = new Map<string, number>();
  private reputation = new Map<string, number>();
  private revoked = new Set<string>();

  addMember(did: string, joinedAt = Date.now()): void {
    if (!this.joinedAt.has(did)) {
      this.joinedAt.set(did, joinedAt);
      this.reputation.set(did, 1);
    }
  }

  isMember(did: string): boolean {
    return this.joinedAt.has(did) && !this.revoked.has(did);
  }

  reputationOf(did: string): number {
    return this.reputation.get(did) ?? 0;
  }

  vouch(v: Vouch): void {
    if (v.voucher === v.vouchee) throw new Error('cannot vouch for yourself');
    if (!this.isMember(v.voucher)) throw new Error('voucher is not an active human');
    const recent = this.vouches.filter(
      (x) => x.voucher === v.voucher && v.issuedAt - x.issuedAt < 30 * DAY,
    ).length;
    if (recent >= VOUCH_BUDGET_PER_30D) throw new Error('vouch budget exhausted');
    if (this.vouches.some((x) => x.voucher === v.voucher && x.vouchee === v.vouchee)) {
      throw new Error('duplicate vouch');
    }
    this.vouches.push(v);
  }

  vouchesFor(did: string): Vouch[] {
    return this.vouches.filter((v) => v.vouchee === did && this.isMember(v.voucher));
  }

  /**
   * Effective vouch weight. Vouchers who joined within 7 days of each other
   * and of the vouchee are treated as one cluster and counted once.
   */
  effectiveVouches(did: string): number {
    const vs = this.vouchesFor(did);
    const clusters: number[] = [];
    for (const v of vs) {
      const t = this.joinedAt.get(v.voucher) ?? 0;
      if (!clusters.some((c) => Math.abs(c - t) < 7 * DAY)) clusters.push(t);
    }
    const rep = vs.reduce((acc, v) => acc + Math.min(1, this.reputationOf(v.voucher)), 0);
    return Math.min(clusters.length, rep);
  }

  /** Revoke a member and slash the reputation of everyone who vouched for them. */
  revoke(did: string, penalty = 0.5): string[] {
    this.revoked.add(did);
    const slashed: string[] = [];
    for (const v of this.vouches) {
      if (v.vouchee === did) {
        this.reputation.set(v.voucher, Math.max(0, this.reputationOf(v.voucher) - penalty));
        slashed.push(v.voucher);
      }
    }
    return slashed;
  }

  isRevoked(did: string): boolean {
    return this.revoked.has(did);
  }
}
