import { sha256 } from './hash.ts';

/**
 * Binary Merkle tree with domain-separated leaves (0x00) and nodes (0x01),
 * following the Certificate Transparency construction (RFC 6962).
 */
export function leafHash(data: string): string {
  return sha256('\u0000' + data);
}

function nodeHash(left: string, right: string): string {
  return sha256('\u0001' + left + right);
}

export function merkleRoot(leaves: string[]): string {
  if (leaves.length === 0) return sha256('');
  let level = leaves.map(leafHash);
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i]!;
      const r = level[i + 1];
      next.push(r === undefined ? l : nodeHash(l, r));
    }
    level = next;
  }
  return level[0]!;
}

export interface ProofStep {
  hash: string;
  side: 'L' | 'R';
}

export function merkleProof(leaves: string[], index: number): ProofStep[] {
  if (index < 0 || index >= leaves.length) throw new RangeError('merkleProof: index out of range');
  let level = leaves.map(leafHash);
  let idx = index;
  const proof: ProofStep[] = [];
  while (level.length > 1) {
    const sibling = idx % 2 === 0 ? idx + 1 : idx - 1;
    if (sibling < level.length) {
      proof.push({ hash: level[sibling]!, side: idx % 2 === 0 ? 'R' : 'L' });
    }
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i]!;
      const r = level[i + 1];
      next.push(r === undefined ? l : nodeHash(l, r));
    }
    level = next;
    idx = Math.floor(idx / 2);
  }
  return proof;
}

export function verifyMerkleProof(leaf: string, proof: ProofStep[], root: string): boolean {
  let h = leafHash(leaf);
  for (const step of proof) {
    h = step.side === 'R' ? nodeHash(h, step.hash) : nodeHash(step.hash, h);
  }
  return h === root;
}
