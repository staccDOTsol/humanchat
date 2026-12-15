/**
 * Adapter for the vendored proof-of-humanity provenance scorer
 * (vendor/poh, Apache-2.0, see vendor/poh/LICENSE and NOTICE).
 * Changed/adapted for humanchat: input is converted from server-stamped
 * edit events into the vendor's coarse insert/delete event stream. Client
 * timestamps are never used.
 */
import { extractFeatures, type ProcessFeatures } from "../vendor/poh/provenance/features";
import { scoreProcess, type HumanScore } from "../vendor/poh/provenance/score";
import type { EditKind } from "../vendor/poh/provenance/events";
import type { EditEvent } from "./typing";

export interface StampedAnswer {
  startedAt: number;
  finishedAt: number;
  edits: EditEvent[];
}

interface VendorEvent {
  t: number;
  kind: EditKind;
  n: number;
}

export function toVendorEvents(answers: StampedAnswer[]): VendorEvent[] {
  const first = answers.reduce((min, a) => Math.min(min, a.startedAt), Number.POSITIVE_INFINITY);
  const base = Number.isFinite(first) ? first : 0;
  const out: VendorEvent[] = [];
  for (const a of answers) {
    for (const e of a.edits) {
      const t = Math.max(0, Math.round(e.t - base));
      if (e.del > 0) out.push({ t, kind: "delete", n: e.del });
      if (e.ins.length > 0) out.push({ t, kind: "insert", n: e.ins.length });
    }
  }
  out.sort((x, y) => x.t - y.t);
  return out;
}

export interface ProcessSignal {
  features: ProcessFeatures;
  score: HumanScore;
}

export function serverProcessSignal(answers: StampedAnswer[]): ProcessSignal {
  const features = extractFeatures(toVendorEvents(answers) as any);
  const score = scoreProcess(features);
  return { features, score };
}
