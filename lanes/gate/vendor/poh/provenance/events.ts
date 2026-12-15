/**
 * Proof-of-Process event model.
 *
 * The Web4 editor (and the Human Lens browser extension) record *how* a text
 * came to exist — not just the final bytes. Keystroke content is never
 * transmitted: only event kinds, lengths and timings.
 */
export type EditKind = 'insert' | 'delete' | 'paste' | 'cursor' | 'pause';

export interface EditEvent {
  t: number; // ms since session start
  kind: EditKind;
  /** characters inserted / deleted / pasted */
  n: number;
}

export interface Session {
  id: string;
  startedAt: number;
  events: EditEvent[];
}

/** Replays a session into a coarse length-over-time curve (for visualisation). */
export function lengthCurve(events: EditEvent[]): Array<[number, number]> {
  let len = 0;
  const out: Array<[number, number]> = [];
  for (const e of events) {
    if (e.kind === 'insert' || e.kind === 'paste') len += e.n;
    if (e.kind === 'delete') len = Math.max(0, len - e.n);
    out.push([e.t, len]);
  }
  return out;
}
