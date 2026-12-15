import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startTestWorker, freePort, type TestWorker } from "../test/support/worker";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
import { startFakeProver, type FakeProver } from "../test/support/prover";
import { startHeaderProxy, type HeaderProxy } from "../test/support/proxy";

const JARGON = /\b(fork|coin|coins|mining|miner|miners|hash|hashes|block|blocks|token|tokens|wallet|wallets|sol|usdc|qwencoin|x402|gas|chain|chains|crypto|balance|balances|price|prices)\b|\$/i;

let worker: TestWorker;
let prover: FakeProver;
let proxy: HeaderProxy;
let browser: Browser;
let context1: BrowserContext;
let context2: BrowserContext;

async function findChromium(): Promise<string> {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (envPath) return envPath;
  const systemChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  try {
    await fs.access(systemChrome);
    return systemChrome;
  } catch {
    /* fall through */
  }
  const cache = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  let dirs: string[];
  try {
    dirs = (await fs.readdir(cache)).filter((d) => d.startsWith("chromium-")).sort().reverse();
  } catch {
    dirs = [];
  }
  for (const dir of dirs) {
    const root = path.join(cache, dir);
    const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/^(Google Chrome for Testing|Chromium|chrome|headless_shell)$/.test(entry.name)) continue;
      const full = path.join((entry as any).parentPath ?? (entry as any).path ?? root, entry.name);
      if (/Contents\/MacOS\//.test(full) || full.includes("headless_shell")) return full;
    }
  }
  throw new Error("No Chromium found (set PLAYWRIGHT_CHROMIUM_EXECUTABLE or install Playwright browser)");
}

async function typeVaried(page: Page, text: string): Promise<void> {
  const delays = [42, 96, 61, 123, 74, 52, 108, 66, 88, 49, 117, 70];
  for (let i = 0; i < text.length; i++) {
    await page.keyboard.type(text[i]!);
    await page.waitForTimeout(delays[i % delays.length]!);
  }
}

async function setupKnownBugShims(page: Page): Promise<void> {
  // Known product bug: index.html omits id="interview-step" while app.js calls
  // el("interview-step"), which throws on the first question frame. The real browser
  // bug is recorded in the report; this test-only HTML shim lets the remaining screen
  // UAT continue without editing product files.
  await page.route("**/*", async (route) => {
    if (route.request().resourceType() !== "document") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const body = await response.text();
    const patched = body.replace(
      'data-testid="interview-step"',
      'id="interview-step" data-testid="interview-step"',
    );
    await route.fulfill({ response, body: patched });
  });
}

async function setupVirtualAuthenticator(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

async function tidText(page: Page, testid: string): Promise<string> {
  const loc = page.locator(`[data-testid="${testid}"]`);
  await loc.waitFor({ state: "visible", timeout: 10000 });
  return (await loc.textContent()) ?? "";
}

function parseRgb(color: string): [number, number, number] {
  const m = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!m) throw new Error("unexpected color " + color);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function luminance(rgb: [number, number, number]): number {
  const vals = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * vals[0]! + 0.7152 * vals[1]! + 0.0722 * vals[2]!;
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

async function assertScreen(page: Page, screen: string, primaryCount = 1): Promise<string> {
  await page.locator(`[data-testid="screen-${screen}"]`).waitFor({ state: "visible", timeout: 12000 });
  const info = await page.evaluate((scr) => {
    const d = (globalThis as any).document;
    const w = (globalThis as any);
    const roots = Array.from(d.querySelectorAll('[data-testid^="screen-"]')) as any[];
    const visible = roots.filter((el) => {
      if (el.hasAttribute("hidden")) return false;
      const cs = w.getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden";
    }).map((el) => el.getAttribute("data-testid"));
    const root = d.querySelector(`[data-testid="screen-${scr}"]`) as any;
    const primaries = root
      ? Array.from(root.querySelectorAll(".primary")) as any[]
      : [];
    const primaryVisible = primaries.filter((el) => el.getClientRects().length > 0 && w.getComputedStyle(el).visibility !== "hidden").length;
    const interactive = root
      ? Array.from(root.querySelectorAll("button, a, input, textarea")) as any[]
      : [];
    const tooSmall = interactive
      .filter((el) => el.getClientRects().length > 0 && w.getComputedStyle(el).visibility !== "hidden")
      .map((el) => ({ id: el.getAttribute("data-testid") || el.id || el.tagName, h: el.getBoundingClientRect().height }))
      .filter((x) => x.h < 43.5);
    const bodyStyle = w.getComputedStyle(d.body);
    const rootStyle = w.getComputedStyle(d.documentElement);
    return {
      visible,
      primaryVisible,
      tooSmall,
      scrollWidth: d.documentElement.scrollWidth,
      bodyScrollWidth: d.body.scrollWidth,
      innerWidth: w.innerWidth,
      bg: bodyStyle.backgroundColor,
      fg: bodyStyle.color,
      colorScheme: rootStyle.colorScheme,
      metaViewport: (d.querySelector('meta[name="viewport"]') as any)?.getAttribute("content") ?? "",
    };
  }, screen);
  expect(info.visible, `visible screens on ${screen}`).toEqual([`screen-${screen}`]);
  expect(info.primaryVisible, `visible primary controls on ${screen}`).toBe(primaryCount);
  expect(info.tooSmall, `44px targets on ${screen}`).toEqual([]);
  expect(info.innerWidth, `viewport width on ${screen}`).toBe(375);
  expect(info.scrollWidth, `horizontal overflow on ${screen}`).toBeLessThanOrEqual(375);
  expect(info.bodyScrollWidth, `body horizontal overflow on ${screen}`).toBeLessThanOrEqual(375);
  expect(info.metaViewport).toContain("width=device-width");
  const bg = parseRgb(info.bg);
  const fg = parseRgb(info.fg);
  expect(luminance(bg), "dark background").toBeLessThan(0.05);
  expect(contrast(bg, fg), "text contrast").toBeGreaterThanOrEqual(4.5);
  expect(info.colorScheme).toContain("dark");
  const text = await page.locator(`[data-testid="screen-${screen}"]`).innerText();
  expect(text, `jargon on ${screen}`).not.toMatch(JARGON);
  return text;
}

async function typeInterviewAnswers(page: Page) {
  for (let i = 1; i <= 3; i++) {
    await page.waitForFunction((idx) => {
      const d = (globalThis as any).document;
      const step = d.querySelector('[data-testid="interview-step"]');
      const q = d.querySelector('[data-testid="interview-question"]');
      const a = d.querySelector('[data-testid="interview-answer"]');
      const send = d.querySelector('[data-testid="interview-send-btn"]');
      return !!step && step.textContent.trim() === `${idx} / 3` &&
        !!q && q.textContent !== "Get ready." &&
        !!a && !a.disabled && a.value === "" &&
        !!send && !send.hidden && !send.disabled;
    }, i, { timeout: 12000 });
    const answer = page.locator('[data-testid="interview-answer"]');
    await answer.click();
    await typeVaried(page, "I had toast and tea.");
    await page.locator('[data-testid="interview-send-btn"]').click();
    if (i < 3) {
      await page.waitForFunction((next) => {
        const d = (globalThis as any).document;
        const step = d.querySelector('[data-testid="interview-step"]');
        const a = d.querySelector('[data-testid="interview-answer"]');
        return !!step && step.textContent.trim() === `${next} / 3` && !!a && !a.disabled && a.value === "";
      }, i + 1, { timeout: 12000 });
    }
  }
  await page.locator('[data-testid="prover-dot-0"].green').waitFor({ state: "visible", timeout: 10000 });
  try {
    await page.waitForURL(worker.origin + "/chat", { timeout: 12000 });
  } catch {
    const info = await page.evaluate(() => {
      const d = (globalThis as any).document;
      return {
        path: (globalThis as any).location.pathname,
        status: d.querySelector('[data-testid="interview-status"]')?.textContent ?? "",
        sendHidden: !!d.querySelector('[data-testid="interview-send-btn"]')?.hidden,
        retryHidden: !!d.querySelector('[data-testid="interview-retry-btn"]')?.hidden,
      };
    });
    throw new Error("interview did not reach /chat: " + JSON.stringify(info));
  }
}

async function waitForHumanStatus(page: Page, status: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    last = await page.evaluate(async () => {
      const res = await fetch("/api/me", { credentials: "same-origin" });
      const data: any = await res.json();
      return (data && data.human && data.human.status) || "";
    });
    if (last === status) return;
    await page.waitForTimeout(400);
  }
  throw new Error(`timed out waiting for status ${status}; last=${last}`);
}

async function waitChatReady(page: Page) {
  await page.locator('[data-testid="screen-chat"]').waitFor({ state: "visible", timeout: 12000 });
  await page.waitForFunction(() => {
    const d = (globalThis as any).document;
    const name = d.querySelector('[data-testid="chat-name"]');
    const input = d.querySelector('[data-testid="chat-input"]');
    return !!name && name.textContent !== "..." && !!input && !input.disabled;
  }, null, { timeout: 12000 });
}

async function sendChat(page: Page, text: string) {
  const input = page.locator('[data-testid="chat-input"]');
  await page.waitForFunction(() => {
    const d = (globalThis as any).document;
    const i = d.querySelector('[data-testid="chat-input"]');
    const s = d.querySelector('[data-testid="chat-send-btn"]');
    return !!i && !i.disabled && !!s && !s.disabled;
  }, null, { timeout: 10000 });
  await input.click();
  await input.pressSequentially(text, { delay: 70 });
  await page.locator('[data-testid="chat-send-btn"]').click();
}

async function waitForMessage(page: Page, text: string) {
  const item = page.locator('[data-testid="chat-message"]').filter({ hasText: text }).first();
  await item.waitFor({ state: "visible", timeout: 10000 });
  return item;
}

describe("humanchat UAT screens in a 375px dark browser", () => {
  beforeAll(async () => {
    const executablePath = await findChromium();
    prover = await startFakeProver({ delaysMs: [150, 500, 900], scores: [90, 90, 90] });
    const proxyPort = await freePort();
    const proxyOrigin = `http://localhost:${proxyPort}`;
    worker = await startTestWorker({
      root: PROJECT_ROOT,
      proverUrl: prover.url,
      disputeSeconds: 30,
      origin: proxyOrigin,
    });
    proxy = await startHeaderProxy(worker.port, proxyPort);
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ["--disable-features=LocalNetworkAccessChecks"],
    });
  });

  afterAll(async () => {
    await context1?.close().catch(() => {});
    await context2?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await proxy?.close();
    await prover?.close();
    await worker?.stop();
  });

  it("index.html exposes id=\"interview-step\" required by app.js", async () => {
    const res = await fetch(worker.origin + "/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/\sid="interview-step"/);
  });

  it("walks landing, join, login, interview, dispute, chat and gone by data-testid", async () => {
    context1 = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const page = await context1.newPage();
    await setupKnownBugShims(page);
    await setupVirtualAuthenticator(page);

    // Landing
    await page.goto(worker.origin + "/", { waitUntil: "domcontentloaded" });
    const landingText = await assertScreen(page, "landing");
    expect(landingText.toLowerCase()).toContain("humans chat with humans");
    expect(landingText.toLowerCase()).toContain("a vouch puts someone else's standing on the line");
    const landingLine = await tidText(page, "landing-line");
    expect(landingLine.toLowerCase()).toContain("humans chat with humans");
    expect(landingLine.toLowerCase()).toContain("a vouch puts someone else's standing on the line");
    await page.locator('[data-testid="landing-login-btn"]').click();
    await page.waitForURL(worker.origin + "/login");

    // Login screen
    await assertScreen(page, "login");
    await tidText(page, "login-btn");
    await tidText(page, "login-msg");

    // Join screen and real passkey registration
    await page.goto(worker.origin + "/v/" + worker.founderCode, { waitUntil: "domcontentloaded" });
    await assertScreen(page, "join");
    await tidText(page, "join-btn");
    await page.locator('[data-testid="join-btn"]').click();
    await page.waitForURL(worker.origin + "/interview", { timeout: 15000 });

    // Interview screen
    await assertScreen(page, "interview");
    const timerText = await tidText(page, "interview-timer");
    expect(Number(timerText)).toBeGreaterThan(0);
    expect(Number(timerText)).toBeLessThanOrEqual(45);
    const proverDots = page.locator('[data-testid^="prover-dot-"]');
    expect(await proverDots.count()).toBe(3);
    await typeInterviewAnswers(page);

    // Chat screen
    await waitChatReady(page);
    const chatText = await assertScreen(page, "chat");
    expect(chatText).not.toMatch(JARGON);
    const founderNameInitial = await tidText(page, "chat-name");
    expect(founderNameInitial).toMatch(/^[A-Za-z]{2,12} [A-Za-z]{2,12} \d{3}$/);
    expect(await tidText(page, "chat-room")).toBe("lounge");
    expect(await tidText(page, "chat-standing")).toBe("1000");
    expect(await tidText(page, "chat-presale-state")).toBe("No spot held");
    const logAttrs = await page.locator('[data-testid="chat-messages"]').evaluate((el) => ({
      role: el.getAttribute("role"),
      live: el.getAttribute("aria-live"),
    }));
    expect(logAttrs).toEqual({ role: "log", live: "polite" });
    expect(await page.locator('[data-testid="chat-reauth-btn"]').isHidden()).toBe(true);

    // Plain text is rendered via textContent, not parsed as HTML.
    await sendChat(page, "hello there");
    const firstMsg = await waitForMessage(page, "hello there");
    expect(await firstMsg.locator('[data-testid="chat-message-text"]').textContent()).toBe("hello there");
    expect(await firstMsg.locator('[data-testid="chat-message-name"]').textContent()).toBe(founderNameInitial);

    await sendChat(page, "<b>hi</b>");
    const markupMsg = await waitForMessage(page, "<b>hi</b>");
    expect(await markupMsg.locator('[data-testid="chat-message-text"]').textContent()).toBe("<b>hi</b>");
    expect(await page.locator('[data-testid="chat-message-text"] b').count()).toBe(0);

    // Wait for promotion (/api/me runs processDue), then re-enter chat so applyProfile enables proven controls.
    await waitForHumanStatus(page, "proven", 45000);
    await page.goto(worker.origin + "/chat", { waitUntil: "domcontentloaded" });
    await waitChatReady(page);
    await page.waitForFunction(() => {
      const b = (globalThis as any).document.querySelector('[data-testid="chat-presale-btn"]');
      return !!b && !b.disabled;
    }, null, { timeout: 10000 });
    await assertScreen(page, "chat");
    expect(await tidText(page, "chat-standing")).toBe("1000");

    // Presale toggle
    await page.locator('[data-testid="chat-presale-btn"]').click();
    await page.waitForFunction(() => {
      const d = (globalThis as any).document;
      const el = d.querySelector('[data-testid="chat-presale-state"]');
      return !!el && el.textContent === "1 spot held";
    }, null, { timeout: 10000 });
    await page.locator('[data-testid="chat-presale-btn"]').click();
    await page.waitForFunction(() => {
      const d = (globalThis as any).document;
      const el = d.querySelector('[data-testid="chat-presale-state"]');
      return !!el && el.textContent === "No spot held";
    }, null, { timeout: 10000 });

    // Pseudonym edit once
    await page.locator('[data-testid="chat-name-edit-btn"]').click();
    await page.locator('[data-testid="chat-new-name"]').waitFor({ state: "visible" });
    await page.locator('[data-testid="chat-new-name"]').fill("Calm Otter 123");
    await page.locator('[data-testid="chat-save-name-btn"]').click();
    await page.waitForFunction(() => {
      const d = (globalThis as any).document;
      const n = d.querySelector('[data-testid="chat-name"]');
      const b = d.querySelector('[data-testid="chat-name-edit-btn"]');
      return !!n && n.textContent === "Calm Otter 123" && !!b && b.disabled;
    }, null, { timeout: 10000 });
    const founderName = "Calm Otter 123";

    // Create the invite link, then log out and log back in with the passkey.
    await page.locator('[data-testid="chat-vouch-btn"]').click();
    await page.locator('[data-testid="chat-vouch-link"]').waitFor({ state: "visible", timeout: 10000 });
    const inviteLink = await page.locator('[data-testid="chat-vouch-link"]').inputValue();
    expect(inviteLink.startsWith(worker.origin + "/v/")).toBe(true);
    expect(inviteLink.slice(worker.origin.length + 3)).toMatch(/^[A-Za-z0-9_-]{20,}$/);

    await page.locator('[data-testid="chat-logout-btn"]').click();
    await page.waitForURL(worker.origin + "/", { timeout: 10000 });
    await assertScreen(page, "landing");
    await page.locator('[data-testid="landing-login-btn"]').click();
    await page.waitForURL(worker.origin + "/login");
    await assertScreen(page, "login");
    await page.locator('[data-testid="login-btn"]').click();
    await page.waitForURL(worker.origin + "/chat", { timeout: 15000 });
    await waitChatReady(page);
    await assertScreen(page, "chat");
    expect(await tidText(page, "chat-name")).toBe(founderName);

    // Second human joins from the invite link in a separate browser context.
    context2 = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const page2 = await context2.newPage();
    await setupKnownBugShims(page2);
    await setupVirtualAuthenticator(page2);
    await page2.goto(inviteLink, { waitUntil: "domcontentloaded" });
    await assertScreen(page2, "join");
    await page2.locator('[data-testid="join-btn"]').click();
    await page2.waitForURL(worker.origin + "/interview", { timeout: 15000 });
    await assertScreen(page2, "interview");
    await typeInterviewAnswers(page2);
    await waitChatReady(page2);
    await assertScreen(page2, "chat");
    expect(await tidText(page2, "chat-standing")).toBe("0");
    expect(await tidText(page2, "chat-presale-state")).toBe("No spot held");

    // Second human sends a message; founder sees it and flags it through the UI.
    await sendChat(page2, "hello from second");
    await waitForMessage(page2, "hello from second");
    const secondMsgOnFounder = await waitForMessage(page, "hello from second");
    const secondMsgId = await secondMsgOnFounder.getAttribute("data-message-id");
    expect(secondMsgId).toBeTruthy();
    const flagBtn = page.locator(`[data-testid="chat-flag-btn-${secondMsgId}"]`);
    await flagBtn.waitFor({ state: "visible", timeout: 10000 });
    await flagBtn.click();

    // Second human is moved to the dispute screen by the kicked chat socket.
    await page2.waitForURL(worker.origin + "/dispute", { timeout: 12000 });
    const disputeText = await assertScreen(page2, "dispute");
    expect(disputeText.toLowerCase()).toContain("quick check needed");
    await tidText(page2, "dispute-start-btn");
    await tidText(page2, "dispute-msg");

    // Re-check: passkey + full interview clears the false flag and returns to chat.
    await page2.locator('[data-testid="dispute-start-btn"]').click();
    await page2.waitForURL(worker.origin + "/interview", { timeout: 15000 });
    await assertScreen(page2, "interview");
    await typeInterviewAnswers(page2);
    await waitChatReady(page2);
    await assertScreen(page2, "chat");

    // Vouch stake (25) and a cleared false flag (−5) are both reflected after refresh.
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitChatReady(page);
    expect(await tidText(page, "chat-standing")).toBe("970");

    // Second human sends another message; founder flags again.
    await sendChat(page2, "back again");
    await waitForMessage(page2, "back again");
    const secondMsg2 = await waitForMessage(page, "back again");
    const secondMsg2Id = await secondMsg2.getAttribute("data-message-id");
    expect(secondMsg2Id).toBeTruthy();
    await page.locator(`[data-testid="chat-flag-btn-${secondMsg2Id}"]`).click();

    // Second dispute screen, then fail the re-check with a single-burst answer.
    await page2.waitForURL(worker.origin + "/dispute", { timeout: 12000 });
    await assertScreen(page2, "dispute");
    await page2.locator('[data-testid="dispute-start-btn"]').click();
    await page2.waitForURL(worker.origin + "/interview", { timeout: 15000 });
    await assertScreen(page2, "interview");
    await page2.waitForFunction(() => {
      const d = (globalThis as any).document;
      const q = d.querySelector('[data-testid="interview-question"]');
      const a = d.querySelector('[data-testid="interview-answer"]');
      return !!q && q.textContent !== "Get ready." && !!a && !a.disabled;
    }, null, { timeout: 12000 });
    const answer = page2.locator('[data-testid="interview-answer"]');
    await answer.click();
    await answer.pressSequentially("x", { delay: 5 });
    await page2.locator('[data-testid="interview-send-btn"]').click();
    await page2.locator('[data-testid="interview-retry-btn"]').waitFor({ state: "visible", timeout: 10000 });
    await assertScreen(page2, "interview");
    await page2.locator('[data-testid="interview-retry-btn"]').click();

    // Removed human reaches the gone screen and can return home.
    const goneText = await assertScreen(page2, "gone", 0);
    expect(goneText.toLowerCase()).toContain("access ended");
    const homeLink = page2.locator('[data-testid="gone-home-link"]');
    expect(await homeLink.getAttribute("href")).toBe("/");
    await homeLink.click();
    await page2.waitForURL(worker.origin + "/", { timeout: 10000 });
    await assertScreen(page2, "landing");
  });
});
