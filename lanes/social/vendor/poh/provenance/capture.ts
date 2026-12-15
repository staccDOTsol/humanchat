import { nonce, type KeyPair, signObject, verifyObject, type Signed, sha256 } from '@web4/core';

/**
 * Media capture attestations (photos, video, audio).
 *
 * Modelled after C2PA: the capturing device signs a claim at the moment of
 * capture with a hardware-backed key whose certificate chains to a device
 * manufacturer root listed in the Web4 Trust List. Edits append new claims
 * that reference the previous one ("ingredients").
 */
export interface CaptureClaim {
  type: 'Web4CaptureClaim';
  assetHash: string;
  device: string; // device did
  deviceModel: string;
  capturedAt: number;
  action: 'captured' | 'cropped' | 'color-adjusted' | 'resized' | 'generated' | 'ai-edited';
  parent?: string; // hash of parent claim
  nonce: string;
}

export type SignedClaim = Signed<CaptureClaim>;

const ALLOWED_ACTIONS = new Set(['captured', 'cropped', 'color-adjusted', 'resized']);

export function captureClaim(device: KeyPair, asset: Uint8Array | string, model: string, now = Date.now()): SignedClaim {
  return signObject(device, {
    type: 'Web4CaptureClaim' as const,
    assetHash: sha256(asset),
    device: device.did,
    deviceModel: model,
    capturedAt: now,
    action: 'captured' as const,
    nonce: nonce(8),
  });
}

export function editClaim(
  editor: KeyPair,
  parent: SignedClaim,
  asset: Uint8Array | string,
  action: CaptureClaim['action'],
  now = Date.now(),
): SignedClaim {
  return signObject(editor, {
    type: 'Web4CaptureClaim' as const,
    assetHash: sha256(asset),
    device: editor.did,
    deviceModel: parent.payload.deviceModel,
    capturedAt: now,
    action,
    parent: sha256(JSON.stringify(parent)),
    nonce: nonce(8),
  });
}

/**
 * Validate a provenance chain (oldest first). Fails if any link is
 * unsigned, broken, uses a non-allowed action (e.g. generative fill), or the
 * root device is not on the trust list.
 */
export function verifyChain(chain: SignedClaim[], trustedDevices: Set<string>): { ok: boolean; reason?: string } {
  if (chain.length === 0) return { ok: false, reason: 'no provenance' };
  const root = chain[0]!;
  if (root.payload.action !== 'captured') return { ok: false, reason: 'chain does not start at capture' };
  if (!trustedDevices.has(root.payload.device)) return { ok: false, reason: 'capture device not on trust list' };
  for (let i = 0; i < chain.length; i++) {
    const c = chain[i]!;
    if (!verifyObject(c)) return { ok: false, reason: `claim ${i} has a bad signature` };
    if (!ALLOWED_ACTIONS.has(c.payload.action)) return { ok: false, reason: `claim ${i}: action "${c.payload.action}" is not allowed in Web4` };
    if (i > 0 && c.payload.parent !== sha256(JSON.stringify(chain[i - 1]))) {
      return { ok: false, reason: `claim ${i} is not linked to its parent` };
    }
  }
  return { ok: true };
}
