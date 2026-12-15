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

  it("rejects paste-sized inserts and accepts only the floor boundaries", () => {
    const start = 3_000_000;
    const chatOk: EditEvent[] = [
      { t: start, at: 0, del: 0, ins: "hello" },
      { t: start + 300, at: 5, del: 0, ins: " there" },
    ];
    expect(typingFloor(chatOk, "hello there", start, start + 350, "chat")).toBe(true);
    const chatPaste: EditEvent[] = [
      { t: start, at: 0, del: 0, ins: "a".repeat(41) },
      { t: start + 500, at: 41, del: 0, ins: "b" },
    ];
    expect(typingFloor(chatPaste, "a".repeat(41) + "b", start, start + 600, "chat")).toBe(false);
    expect(typingFloor(chatPaste, "different", start, start + 600, "chat")).toBe(false);

    const interviewOk: EditEvent[] = [
      { t: start, at: 0, del: 0, ins: "I" },
      { t: start + 300, at: 1, del: 0, ins: " ate" },
      { t: start + 700, at: 5, del: 0, ins: " toast" },
    ];
    const answer = "I ate toast";
    expect(typingFloor(interviewOk, answer, start, start + 750, "interview")).toBe(true);
    const interviewPaste: EditEvent[] = [
      { t: start, at: 0, del: 0, ins: "a".repeat(21) },
      { t: start + 400, at: 21, del: 0, ins: "b" },
      { t: start + 800, at: 22, del: 0, ins: "c" },
    ];
    expect(typingFloor(interviewPaste, "a".repeat(21) + "bc", start, start + 900, "interview")).toBe(false);
    expect(typingFloor(interviewOk, "I ate toast!", start, start + 750, "interview")).toBe(false);
    const tightInterview: EditEvent[] = [
      { t: start, at: 0, del: 0, ins: "I" },
      { t: start + 300, at: 1, del: 0, ins: " ate" },
      { t: start + 699, at: 5, del: 0, ins: " toast" },
    ];
    expect(typingFloor(tightInterview, answer, start, start + 750, "interview")).toBe(false);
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
