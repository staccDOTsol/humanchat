import { sha256 } from '@web4/core';

/**
 * Scoped nullifiers give every human exactly one stable pseudonym per
 * service ("one human, one account") without letting services correlate
 * users with each other.
 *
 *   nullifier = H("web4-nullifier" ‖ holderSecret ‖ scope)
 *
 * In production this is computed inside a zero-knowledge circuit that also
 * proves membership of the passport in the issuer's Merkle registry; this
 * reference implementation exposes the same interface without the proof.
 */
export function nullifier(holderSecret: string, scope: string): string {
  return sha256('web4-nullifier\u0000' + holderSecret + '\u0000' + scope);
}

export class NullifierRegistry {
  private seen = new Map<string, Set<string>>();

  /** Returns false if this human already registered in this scope. */
  register(scope: string, n: string): boolean {
    let set = this.seen.get(scope);
    if (!set) {
      set = new Set();
      this.seen.set(scope, set);
    }
    if (set.has(n)) return false;
    set.add(n);
    return true;
  }
}
