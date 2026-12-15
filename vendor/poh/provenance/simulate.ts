import type { EditEvent } from './events.ts';

/** Deterministic PRNG (mulberry32) so simulations are reproducible in tests and demos. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A person drafting ~`chars` characters: bursts, typos, pauses, revisions. */
export function simulateHuman(chars: number, seed = 7): EditEvent[] {
  const r = rng(seed);
  const ev: EditEvent[] = [];
  let t = 0;
  let written = 0;
  while (written < chars) {
    const burst = 5 + Math.floor(r() * 40);
    for (let i = 0; i < burst && written < chars; i++) {
      t += 60 + Math.floor(r() * r() * 400);
      ev.push({ t, kind: 'insert', n: 1 });
      written++;
      if (r() < 0.06) {
        const d = 1 + Math.floor(r() * 4);
        t += 120 + Math.floor(r() * 300);
        ev.push({ t, kind: 'delete', n: d });
        written -= d;
      }
    }
    if (r() < 0.35) t += 2000 + Math.floor(r() * 9000); // thinking
  }
  return ev;
}

/** An LLM answer pasted into the editor with a few cosmetic keystrokes. */
export function simulatePaste(chars: number): EditEvent[] {
  return [
    { t: 0, kind: 'paste', n: chars },
    { t: 900, kind: 'insert', n: 1 },
    { t: 1000, kind: 'insert', n: 1 },
  ];
}

/** A bot "typing" generated text at constant speed to fool keystroke checks. */
export function simulateTypingBot(chars: number): EditEvent[] {
  return Array.from({ length: chars }, (_, i) => ({ t: i * 40, kind: 'insert' as const, n: 1 }));
}
