import { describe, expect, it } from "vitest";
import {
  applyEdit, b64u, ipPrefix, looksScripted, makePseudonym, makeQuestions, rebuild,
  sha256Hex, typingFloor, unb64u, utcDay, validName, type EditEvent,
} from "../src/typing";

function typedEvents(text: string, start: number, step = 120): EditEvent[] {
  const ev: EditEvent[] = [];
  let cur = "";
  let t = start;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (i > 0 && i % 7 === 0) {
      t += step + 20;
      ev.push({ t, at: cur.length, del: 0, ins: ch + (i + 1 < text.length ? text[i + 1]! : "") });
      cur += ch + (i + 1 < text.length ? text[i + 1]! : "");
      i++;
    } else {
      ev.push({ t, at: cur.length, del: 0, ins: ch });
      cur += ch;
    }
    t += step;
  }
  return ev;
}

describe("typing primitives", () => {
  it("encodes and decodes base64url and sha256", async () => {
    const bytes = Uint8Array.of(0, 1, 2, 250, 255);
    expect(unb64u(b64u(bytes))).toEqual(bytes);
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("applies and rebuilds edits, rejecting invalid ranges", () => {
    expect(applyEdit("hello", 1, 3, "a")).toBe("hao");
    expect(applyEdit("hello", 6, 0, "x")).toBeNull();
    expect(applyEdit("hello", -1, 0, "x")).toBeNull();
    const events: EditEvent[] = [
      { t: 0, at: 0, del: 0, ins: "hi" },
      { t: 10, at: 1, del: 1, ins: "!" },
    ];
    expect(rebuild(events)).toBe("h!");
    expect(rebuild([{ t: 0, at: 5, del: 0, ins: "x" }])).toBeNull();
  });

  it("enforces the interview typing floor on server-stamped events", () => {
    const start = 1_000_000;
    const events = typedEvents("I ate toast and eggs today", start);
    const end = events[events.length - 1]!.t + 50;
    expect(typingFloor(events, "I ate toast and eggs today", start, end, "interview")).toBe(true);
    // single burst / paste fails
    expect(typingFloor([{ t: start + 10, at: 0, del: 0, ins: "I ate toast and eggs today" }], "I ate toast and eggs today", start, start + 900, "interview")).toBe(false);
    // final text must equal rebuilt text
    expect(typingFloor(events, "something else", start, end, "interview")).toBe(false);
    // too fast (chars per second)
    const fast = events.map((e, i) => ({ ...e, t: start + i * 5 }));
    expect(typingFloor(fast, "I ate toast and eggs today", start, start + 5 * fast.length, "interview")).toBe(false);
    // too short span
    const tight = events.map((e, i) => ({ ...e, t: start + i * 5 }));
    expect(typingFloor(tight, "I ate toast and eggs today", start, start + 5 * tight.length, "interview")).toBe(false);
    // out of bounds event time
    const bad = [...events, { t: end + 500, at: 0, del: 0, ins: "" }];
    expect(typingFloor(bad, "I ate toast and eggs today", start, end, "interview")).toBe(false);
  });

  it("enforces the chat typing floor and max 500 chars", () => {
    const start = 2_000_000;
    const events = typedEvents("hello there", start, 160);
    const end = events[events.length - 1]!.t + 10;
    expect(typingFloor(events, "hello there", start, end, "chat")).toBe(true);
    expect(typingFloor(events.slice(0, 1), "hello there", start, end, "chat")).toBe(false);
    const long = "a".repeat(501);
    expect(typingFloor(events, long, start, end, "chat")).toBe(false);
  });

  it("detects machine-regular event timing", () => {
    const regular: EditEvent[] = Array.from({ length: 20 }, (_, i) => ({ t: i * 50, at: i, del: 0, ins: "a" }));
    expect(looksScripted(regular)).toBe(true);
    const irregular: EditEvent[] = Array.from({ length: 20 }, (_, i) => ({ t: i * 50 + (i % 3) * 40 + (i % 5) * 17, at: i, del: 0, ins: "a" }));
    expect(looksScripted(irregular)).toBe(false);
  });

  it("builds distinct seeded questions and valid pseudonyms", () => {
    const q = makeQuestions("deafbeef12345678");
    expect(q).toHaveLength(3);
    expect(new Set(q).size).toBe(3);
    expect(makeQuestions("deafbeef12345678")).toEqual(q);
    for (let i = 0; i < 20; i++) {
      const name = makePseudonym();
      expect(validName(name)).toBe(true);
    }
    expect(validName("bad name")).toBe(false);
  });

  it("normalizes IPv4 /24 and IPv6 /48 prefixes and UTC day", () => {
    expect(ipPrefix("203.0.113.55")).toBe("203.0.113.0/24");
    expect(ipPrefix("::ffff:203.0.113.55")).toBe("203.0.113.0/24");
    expect(ipPrefix("2001:db8:abcd:1234::1")).toBe("2001:0db8:abcd::/48");
    expect(ipPrefix("garbage")).toBe("unknown");
    expect(utcDay(Date.UTC(2026, 11, 15, 23, 59))).toBe("2026-12-15");
  });
});
