export const enc = new TextEncoder();
export const dec = new TextDecoder();

export function b64u(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function unb64u(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const raw = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function unbase64(s: string): Uint8Array<ArrayBuffer> {
  if (s.includes("-") || s.includes("_")) return unb64u(s);
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export async function sha256(bytes: Uint8Array | string): Promise<Uint8Array<ArrayBuffer>> {
  const data = typeof bytes === "string" ? enc.encode(bytes) : new Uint8Array(bytes);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

export async function sha256Hex(s: string): Promise<string> {
  const d = await sha256(s);
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

export function randomB64u(n = 32): string {
  return b64u(randomBytes(n));
}

export function randomHex(n = 16): string {
  return [...randomBytes(n)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomId(): string {
  return randomB64u(16);
}

export function ctEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export type EditEvent = { t: number; at: number; del: number; ins: string };

export function applyEdit(text: string, at: number, del: number, ins: string): string | null {
  if (!Number.isInteger(at) || !Number.isInteger(del) || at < 0 || del < 0 || at + del > text.length) return null;
  if (typeof ins !== "string") return null;
  return text.slice(0, at) + ins + text.slice(at + del);
}

export function rebuild(events: EditEvent[]): string | null {
  let text = "";
  for (const e of events) {
    const next = applyEdit(text, e.at, e.del, e.ins);
    if (next === null) return null;
    text = next;
  }
  return text;
}

export type TypingMode = "interview" | "chat";

const FLOOR = {
  interview: { maxLen: 280, minEdits: 3, minSpan: 700, maxInsert: 20, maxCps: 40 },
  chat: { maxLen: 500, minEdits: 2, minSpan: 250, maxInsert: 40, maxCps: 80 },
} as const;

export function typingFloor(
  events: EditEvent[],
  finalText: string,
  startedAt: number,
  endedAt: number,
  mode: TypingMode,
): boolean {
  const c = FLOOR[mode];
  if (typeof finalText !== "string" || finalText.length < 1 || finalText.length > c.maxLen) return false;
  if (events.length < c.minEdits) return false;
  if (rebuild(events) !== finalText) return false;
  let inserted = 0;
  let first = Infinity;
  let last = -Infinity;
  for (const e of events) {
    if (!Number.isFinite(e.t) || e.t < startedAt || e.t > endedAt) return false;
    if (typeof e.ins !== "string" || !Number.isInteger(e.at) || !Number.isInteger(e.del)) return false;
    inserted += e.ins.length;
    if (e.ins.length > c.maxInsert) return false;
    if (e.t < first) first = e.t;
    if (e.t > last) last = e.t;
  }
  if (last - first < c.minSpan) return false;
  if (endedAt - startedAt < c.minSpan) return false;
  const seconds = Math.max((endedAt - startedAt) / 1000, 0.001);
  if (inserted / seconds > c.maxCps) return false;
  return true;
}

export function looksScripted(events: EditEvent[]): boolean {
  if (events.length < 14) return false;
  const gaps: number[] = [];
  for (let i = 1; i < events.length; i++) gaps.push(events[i].t - events[i - 1].t);
  const sorted = [...gaps].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  if (median < 15) return false;
  // Require essentially exact constant-cadence machine timing; ordinary
  // steady typing jitters by a millisecond or more and must not open an
  // automatic dispute.
  return gaps.every((g) => Math.abs(g - median) <= 0.5);
}

const QUESTIONS = [
  "What did you eat today?",
  "Name one thing you can see.",
  "What made you smile lately?",
  "Describe your morning in one line.",
  "What is a small win this week?",
  "What sounds can you hear now?",
  "Which drink do you like most?",
  "Name a place you want to visit.",
  "What did you do yesterday evening?",
  "What is one thing you are good at?",
  "What was the last thing you cooked?",
  "Which season do you prefer and why?",
];

export function makeQuestions(seedHex: string): string[] {
  let s = (parseInt(seedHex.slice(0, 8), 16) || 1) >>> 0;
  const next = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
  const chosen: string[] = [];
  while (chosen.length < 3) {
    const q = QUESTIONS[next() % QUESTIONS.length];
    if (!chosen.includes(q)) chosen.push(q);
  }
  return chosen;
}

const ADJ = [
  "Amber", "Bold", "Brave", "Bright", "Calm", "Clear", "Cool", "Deep", "Eager", "Fair",
  "Fresh", "Gentle", "Grand", "Green", "Happy", "Kind", "Lively", "Lucky", "Mellow", "Merry",
  "Neat", "Noble", "Open", "Plain", "Proud", "Quick", "Quiet", "Rapid", "Sharp", "Silver",
  "Soft", "Sunny", "Swift", "Tidy", "True", "Warm", "Wild", "Wise", "Young", "Brisk",
];
const NOUN = [
  "Badger", "Beaver", "Bison", "Crane", "Deer", "Dolphin", "Eagle", "Elk", "Finch", "Fox",
  "Gecko", "Heron", "Ibex", "Koala", "Lark", "Lynx", "Moose", "Newt", "Otter", "Owl",
  "Panda", "Quail", "Raven", "Robin", "Seal", "Sparrow", "Swan", "Tiger", "Toad", "Wren",
  "Yak", "Zebra",
];

export function makePseudonym(): string {
  const b = randomBytes(6);
  const a = ADJ[((b[0] << 8) | b[1]) % ADJ.length];
  const n = NOUN[((b[2] << 8) | b[3]) % NOUN.length];
  const num = ((b[4] << 8) | b[5]) % 1000;
  return a + " " + n + " " + String(num).padStart(3, "0");
}

export function validName(name: string): boolean {
  return /^[A-Za-z]{2,12} [A-Za-z]{2,12} \d{3}$/.test(name);
}

export function ipPrefix(ip: string): string {
  const clean = ip.trim().toLowerCase().replace(/^::ffff:/, "");
  if (clean.includes(".")) {
    const p = clean.split(".");
    if (p.length === 4 && p.every((x) => /^\d{1,3}$/.test(x))) return p[0] + "." + p[1] + "." + p[2] + ".0/24";
  }
  if (clean.includes(":")) {
    const full = expandV6(clean);
    if (full) return full.slice(0, 3).join(":") + "::/48";
  }
  return "unknown";
}

function expandV6(ip: string): string[] | null {
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const need = 8 - left.length - right.length;
  if (need < 0) return null;
  const parts = [...left, ...Array(need).fill("0"), ...right];
  if (parts.length !== 8 || !parts.every((x) => /^[0-9a-f]{1,4}$/.test(x))) return null;
  return parts.map((x) => x.padStart(4, "0"));
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function nextUtcMidnight(ms: number): number {
  return Math.floor(ms / 86400000) * 86400000 + 86400000;
}
