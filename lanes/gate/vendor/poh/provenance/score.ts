// Changed for humanchat: relative import of the vendored constant (no @web4/core alias).
import { HUMAN_SCORE_THRESHOLD } from '../core/constants';
import type { ProcessFeatures } from './features.ts';

export interface HumanScore {
  score: number; // 0..1
  verdict: 'human' | 'uncertain' | 'synthetic';
  reasons: string[];
}

/**
 * Transparent, rule-based HumanScore. Each signal contributes a bounded
 * amount and an explanation, so authors can see *why* a draft was flagged.
 * The model is deliberately simple and auditable; RFC-0002 describes the
 * calibration procedure against the public Human Writing Corpus.
 */
export function scoreProcess(f: ProcessFeatures): HumanScore {
  const reasons: string[] = [];
  let s = 0;

  const paste = 1 - Math.min(1, f.pasteRatio / 0.3);
  s += 0.3 * paste;
  if (f.pasteRatio > 0.3) reasons.push(`${Math.round(f.pasteRatio * 100)}% of the text was pasted`);

  const rev = Math.min(1, f.revisionRatio / 0.08);
  s += 0.2 * rev;
  if (f.revisionRatio < 0.02) reasons.push('almost no revisions (transcription-like)');

  const rhythm = f.rhythmCv >= 0.35 && f.rhythmCv <= 2.5 ? 1 : f.rhythmCv / 0.35;
  s += 0.2 * Math.min(1, rhythm);
  if (f.rhythmCv < 0.2) reasons.push('keystroke rhythm is machine-regular');

  const pauses = Math.min(1, f.thinkingPauseRatio / 0.02);
  s += 0.15 * pauses;
  if (f.thinkingPauseRatio === 0 && f.typedChars > 400) reasons.push('no thinking pauses in a long text');

  const speed = f.cpm > 0 && f.cpm < 450 ? 1 : 0;
  s += 0.15 * speed;
  if (f.cpm >= 450) reasons.push(`typing speed ${Math.round(f.cpm)} cpm exceeds human range`);

  const score = Math.round(s * 1000) / 1000;
  const verdict = score >= HUMAN_SCORE_THRESHOLD ? 'human' : score >= 0.45 ? 'uncertain' : 'synthetic';
  return { score, verdict, reasons };
}
