import type { EditEvent } from './events.ts';

export interface ProcessFeatures {
  /** Total characters that ended up typed vs. pasted. */
  typedChars: number;
  pastedChars: number;
  deletedChars: number;
  /** share of final text that came from paste events */
  pasteRatio: number;
  /** deleted / typed — humans revise, transcription doesn't */
  revisionRatio: number;
  /** coefficient of variation of inter-keystroke intervals */
  rhythmCv: number;
  /** fraction of intervals > 2s (thinking pauses) */
  thinkingPauseRatio: number;
  /** characters per minute over active time */
  cpm: number;
  /** wall-clock minutes */
  durationMin: number;
}

function cv(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  if (m === 0) return 0;
  const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length;
  return Math.sqrt(v) / m;
}

export function extractFeatures(events: EditEvent[]): ProcessFeatures {
  let typed = 0;
  let pasted = 0;
  let deleted = 0;
  const intervals: number[] = [];
  let prevT: number | undefined;
  for (const e of events) {
    if (e.kind === 'insert') typed += e.n;
    else if (e.kind === 'paste') pasted += e.n;
    else if (e.kind === 'delete') deleted += e.n;
    if (e.kind === 'insert' || e.kind === 'delete') {
      if (prevT !== undefined) intervals.push(e.t - prevT);
      prevT = e.t;
    }
  }
  const first = events[0]?.t ?? 0;
  const last = events[events.length - 1]?.t ?? 0;
  const durationMin = Math.max(0.001, (last - first) / 60000);
  const active = intervals.filter((i) => i < 2000).reduce((a, b) => a + b, 0) / 60000;
  const finalLen = Math.max(1, typed + pasted - deleted);
  return {
    typedChars: typed,
    pastedChars: pasted,
    deletedChars: deleted,
    pasteRatio: Math.min(1, pasted / finalLen),
    revisionRatio: typed === 0 ? 0 : deleted / typed,
    rhythmCv: cv(intervals.filter((i) => i < 2000)),
    thinkingPauseRatio: intervals.length ? intervals.filter((i) => i >= 2000).length / intervals.length : 0,
    cpm: active > 0 ? typed / active : 0,
    durationMin,
  };
}
