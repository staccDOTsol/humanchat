import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { mountEnterButton, readTicketFromFragment, type EnterOptions } from "../src/browser.ts";
import type { FetchLike } from "../src/http.ts";
import { jsonResponse, waitFor } from "./helpers.ts";
import { FakeDocument, FakeElement } from "./fake-dom.ts";

const BANNED = /\b(fork|coin|mining|miner|hash|block|token|wallet|sol|usdc|qwencoin|x402|gas|chain|crypto|balance|price)\b|\$/i;

function asElement(value: unknown): HTMLElement {
  return value as unknown as HTMLElement;
}

function setup(overrides: Partial<EnterOptions> & { fetch?: FetchLike } = {}) {
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const tickets: string[] = [];
  const fetchFn: FetchLike =
    overrides.fetch ??
    (async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ ticket: "aaa.bbb.ccc" });
    });
  const handle = mountEnterButton(asElement(container), {
    audience: "zoo",
    fetch: fetchFn,
    onTicket: (ticket) => {
      tickets.push(ticket);
    },
    ...overrides,
  });
  const wrapper = handle.element as unknown as FakeElement;
  const button = handle.button as unknown as FakeElement;
  const status = handle.status as unknown as FakeElement;
  return { doc, container, wrapper, button, status, calls, tickets, handle };
}

test("mounts exactly one button labelled Enter with a live status and accessible target", options_test => {
  void options_test;
  const { wrapper, button, status, handle } = setup({ onTicket: () => "1 spot held" });
  assert.equal(wrapper.children.length, 2);
  assert.equal(wrapper.findByTag("button").length, 1);
  assert.equal(button.tagName, "button");
  assert.equal(button.textContent, "Enter");
  assert.equal(button.getAttribute("type"), "button");
  assert.equal(button.getAttribute("data-human-only"), "enter-button");
  assert.equal(button.style.minHeight, "44px");
  assert.equal(status.tagName, "p");
  assert.equal(status.getAttribute("role"), "status");
  assert.equal(status.getAttribute("aria-live"), "polite");
  assert.equal(status.textContent, "");
  for (const interactive of ["a", "input", "select", "textarea", "form"]) {
    assert.equal(wrapper.findByTag(interactive).length, 0, "unexpected " + interactive);
  }
  button.focus();
  assert.match(String(button.style.outline), /3px/);
  button.blur();
  assert.equal(button.style.outline, "none");
  handle.destroy();
  assert.equal(wrapper.parentNode, null);
});

test("Enter fetches a ticket, shows a short success label and blocks further activation", async () => {
  let release!: (response: Response) => void;
  const gate = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let fetchCount = 0;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const received: string[] = [];
  const { button, status, handle } = setup({
    fetch: async (url, init) => {
      fetchCount++;
      calls.push({ url, init });
      return gate;
    },
    onTicket: (ticket) => {
      received.push(ticket);
      return "1 spot held";
    },
  });

  button.click();
  // Direct dispatch bypasses the disabled attribute to prove the busy guard works.
  button.dispatch("click");
  assert.equal(fetchCount, 1);
  assert.equal(button.disabled, true);
  assert.equal(button.getAttribute("aria-busy"), "true");
  assert.equal(status.textContent, "Checking…");
  assert.equal(calls[0]!.url, "/api/ticket");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.equal(calls[0]!.init?.credentials, "include");
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { audience: "zoo" });
  assert.deepEqual(calls[0]!.init?.headers, { "content-type": "application/json", accept: "application/json" });

  release(jsonResponse({ ticket: "aaa.bbb.ccc" }));
  await waitFor(() => status.textContent === "1 spot held");
  assert.deepEqual(received, ["aaa.bbb.ccc"]);
  assert.equal(button.disabled, true);
  assert.equal(button.getAttribute("aria-busy"), null);
  assert.equal(status.getAttribute("data-state"), "ok");

  // Even a forced click after success does nothing.
  button.dispatch("click");
  await delay(10);
  assert.equal(fetchCount, 1);

  for (const text of ["Checking…", "1 spot held", status.textContent]) {
    assert.ok(text.split(/\s+/).length < 12);
    assert.equal(BANNED.test(text), false, "banned copy: " + text);
  }
  handle.destroy();
});

test("uses successful callback label or default 'You're in' and custom successText", async () => {
  const first = setup({ onTicket: () => undefined });
  first.button.click();
  await waitFor(() => first.status.textContent === "You're in");
  assert.equal(first.status.getAttribute("data-state"), "ok");

  const second = setup({ successText: "1 spot held", onTicket: () => "1 spot held" });
  second.button.click();
  await waitFor(() => second.status.textContent === "1 spot held");

  const third = setup({ onTicket: async () => "You're in" });
  third.button.click();
  await waitFor(() => third.status.textContent === "You're in");
  for (const text of [first.status.textContent, second.status.textContent, third.status.textContent]) {
    assert.ok(text.split(/\s+/).length < 12);
    assert.equal(BANNED.test(text), false, "banned copy: " + text);
  }
  first.handle.destroy();
  second.handle.destroy();
  third.handle.destroy();
});

test("shows short human errors and re-enables Enter for retry", async () => {
  type Behaviour = "401" | "403" | "429" | "500" | "bad-json" | "empty-json" | "throw";
  let behaviour: Behaviour = "401";
  const fetchFn: FetchLike = async () => {
    switch (behaviour) {
      case "401":
        return new Response("no", { status: 401 });
      case "403":
        return new Response("no", { status: 403 });
      case "429":
        return new Response("slow", { status: 429 });
      case "500":
        return new Response("err", { status: 500 });
      case "bad-json":
        return new Response("<html>", { status: 200 });
      case "empty-json":
        return jsonResponse({});
      case "throw":
        throw new TypeError("network down");
    }
  };
  const { button, status, handle } = setup({ fetch: fetchFn, onTicket: () => "1 spot held" });

  const expected: Array<[Behaviour, string]> = [
    ["401", "Sign in first"],
    ["403", "Sign in first"],
    ["429", "One moment. Try again."],
    ["500", "Try again"],
    ["bad-json", "Try again"],
    ["empty-json", "Try again"],
    ["throw", "Try again"],
  ];
  for (const [mode, text] of expected) {
    behaviour = mode;
    status.textContent = "";
    button.click();
    await waitFor(() => status.textContent === text);
    assert.equal(status.getAttribute("data-state"), "error");
    assert.equal(button.disabled, false, "button should be retryable after " + mode);
    assert.equal(button.textContent, "Enter");
    assert.ok(text.split(/\s+/).length < 12);
    assert.equal(BANNED.test(text), false, "banned copy: " + text);
  }

  // A failing onTicket callback also re-enables the button for another try.
  let failCallback = true;
  const retry = setup({
    fetch: async () => jsonResponse({ ticket: "aaa.bbb.ccc" }),
    onTicket: () => {
      if (failCallback) throw new Error("reservation failed");
      return "1 spot held";
    },
  });
  retry.button.click();
  await waitFor(() => retry.status.textContent === "Try again");
  assert.equal(retry.button.disabled, false);
  failCallback = false;
  retry.button.click();
  await waitFor(() => retry.status.textContent === "1 spot held");
  assert.equal(retry.button.disabled, true);

  handle.destroy();
  retry.handle.destroy();
});

test("returnTo puts the ticket only in the fragment and the fragment reader validates it", async () => {
  const navigated: string[] = [];
  const { button, status, handle } = setup({
    ticketUrl: "/custom/ticket",
    returnTo: "https://zoo.example/play",
    navigate: (url) => navigated.push(url),
    successText: "1 spot held",
    onTicket: undefined,
  });
  button.click();
  await waitFor(() => navigated.length === 1);
  await waitFor(() => status.textContent === "1 spot held");
  const target = new URL(navigated[0]!);
  assert.equal(target.origin + target.pathname, "https://zoo.example/play");
  assert.equal(target.search, "", "ticket must never be in the query string");
  assert.equal(readTicketFromFragment(target.hash), "aaa.bbb.ccc");
  assert.equal(target.hash, "#ticket=aaa.bbb.ccc");
  assert.equal(button.disabled, true);
  handle.destroy();

  assert.equal(readTicketFromFragment("#ticket=aaa.bbb.ccc"), "aaa.bbb.ccc");
  assert.equal(readTicketFromFragment("#other=1&ticket=aaa.bbb.ccc"), "aaa.bbb.ccc");
  assert.equal(readTicketFromFragment("#ticket=aaa.bbb.ccc&x=1"), "aaa.bbb.ccc");
  assert.equal(readTicketFromFragment("#ticket=bad"), null);
  assert.equal(readTicketFromFragment("#ticket=a.b"), null);
  assert.equal(readTicketFromFragment("#ticket=%E0%A4%A"), null);
  assert.equal(readTicketFromFragment("#other=1"), null);
  assert.equal(readTicketFromFragment(""), null);
});

test("destroy removes the wrapper and listeners; config is validated", async () => {
  const received: string[] = [];
  const { container, wrapper, button, handle } = setup({
    onTicket: (ticket) => {
      received.push(ticket);
      return "1 spot held";
    },
  });
  assert.equal(container.children.length, 1);
  handle.destroy();
  assert.equal(container.children.length, 0);
  assert.equal(wrapper.parentNode, null);
  assert.equal(button.listenerCount("click"), 0);
  button.dispatch("click");
  await delay(10);
  assert.equal(received.length, 0);
  handle.destroy();

  const doc = new FakeDocument();
  const container2 = doc.createElement("div");
  assert.throws(() => mountEnterButton(asElement(container2), { audience: "zoo" }), TypeError);
  assert.throws(
    () => mountEnterButton(asElement(container2), { audience: "evil" as never, onTicket: () => {} }),
    TypeError,
  );

  // String selector target resolves through document.
  const doc2 = new FakeDocument();
  const target = doc2.createElement("div");
  target.setAttribute("id", "door");
  doc2.body.appendChild(target);
  const globalBag = globalThis as { document?: Document };
  const previousDocument = globalBag.document;
  globalBag.document = doc2 as unknown as Document;
  try {
    const mounted = mountEnterButton("#door", {
      audience: "hashfun-presale",
      ticketUrl: "/api/ticket",
      fetch: async () => jsonResponse({ ticket: "aaa.bbb.ccc" }),
      onTicket: () => "1 spot held",
    });
    await waitFor(() => target.findByTag("button").length === 1);
    assert.equal(target.findByTag("button")[0]!.textContent, "Enter");
    mounted.destroy();
    assert.equal(target.children.length, 0);
  } finally {
    if (previousDocument === undefined) delete globalBag.document;
    else globalBag.document = previousDocument;
  }
});
