import { DEFAULT_TICKET_URL, assertAudience, isPlainObject, type Audience } from "./constants.ts";
import { defaultFetch, type FetchLike } from "./http.ts";

export interface EnterMessages {
  busy: string;
  success: string;
  signIn: string;
  slow: string;
  fail: string;
}

const DEFAULT_MESSAGES: EnterMessages = {
  busy: "Checking…",
  success: "You're in",
  signIn: "Sign in first",
  slow: "One moment. Try again.",
  fail: "Try again",
};

export interface EnterOptions {
  audience: Audience;
  /** Ticket endpoint. Default "/api/ticket" (same origin). POSTs {audience} with credentials. */
  ticketUrl?: string;
  /** Called with the issued ticket. Return a short success label such as "1 spot held". */
  onTicket?: (ticket: string) => void | string | Promise<void | string>;
  /** If set (and onTicket is not), navigate here with the ticket in the URL fragment after issue. */
  returnTo?: string;
  /** Short status shown after success. Default "You're in". */
  successText?: string;
  /** Fetch implementation; defaults to globalThis.fetch. */
  fetch?: FetchLike;
  /** Navigation implementation for returnTo; defaults to location.assign. */
  navigate?: (url: string) => void;
  /** Override short status lines. */
  messages?: Partial<EnterMessages>;
}

export interface EnterHandle {
  readonly element: HTMLElement;
  readonly button: HTMLButtonElement;
  readonly status: HTMLElement;
  destroy(): void;
}

function defaultNavigate(url: string): void {
  globalThis.location.assign(url);
}

/**
 * Mounts the human-only browser helper: exactly one button labelled "Enter"
 * and a short live status line. No other controls, no jargon on screen.
 *
 * The ticket endpoint relies on the humanchat session cookie (__Host-hc,
 * SameSite=Strict), so call it from a humanchat.fyi page or a same-origin
 * proxy. When the protected app is on another origin, use returnTo: the ticket
 * is placed in the URL fragment (never sent in the HTTP request) and the app
 * page passes it to its API as X-Human-Ticket.
 */
export function mountEnterButton(target: HTMLElement | string, options: EnterOptions): EnterHandle {
  if (typeof options !== "object" || options === null) throw new TypeError("options are required");
  assertAudience(options.audience);
  if (!options.onTicket && !options.returnTo) {
    throw new TypeError("onTicket or returnTo is required");
  }
  let container: HTMLElement;
  let doc: Document;
  if (typeof target === "string") {
    if (typeof globalThis.document === "undefined") throw new Error("document is unavailable; pass an element instead");
    doc = globalThis.document;
    const found = doc.querySelector(target);
    if (!found) throw new Error("mount target not found: " + target);
    container = found as HTMLElement;
  } else {
    container = target;
    doc = container.ownerDocument ?? globalThis.document;
  }

  const messages: EnterMessages = { ...DEFAULT_MESSAGES, ...(options.messages ?? {}) };
  const fetchFn = options.fetch ?? defaultFetch;
  const ticketUrl = options.ticketUrl ?? DEFAULT_TICKET_URL;

  const wrapper = doc.createElement("div");
  wrapper.setAttribute("data-human-only", "enter");
  Object.assign(wrapper.style, { display: "grid", gap: "10px", justifyItems: "start" });

  const button = doc.createElement("button");
  button.setAttribute("type", "button");
  button.setAttribute("data-human-only", "enter-button");
  button.textContent = "Enter";
  Object.assign(button.style, {
    minHeight: "44px",
    minWidth: "132px",
    padding: "0 24px",
    borderRadius: "12px",
    border: "1px solid #ffffff",
    background: "#ffffff",
    color: "#0b0d12",
    font: "600 16px/1 system-ui, -apple-system, Segoe UI, sans-serif",
    cursor: "pointer",
    touchAction: "manipulation",
  });

  const status = doc.createElement("p");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.setAttribute("data-human-only", "enter-status");
  status.textContent = "";
  Object.assign(status.style, {
    margin: "0",
    minHeight: "1.25em",
    color: "inherit",
    font: "400 14px/1.25 system-ui, -apple-system, Segoe UI, sans-serif",
  });

  wrapper.appendChild(button);
  wrapper.appendChild(status);
  container.appendChild(wrapper);

  let busy = false;
  let finished = false;
  let destroyed = false;

  function setStatus(text: string, state: "busy" | "ok" | "error"): void {
    status.textContent = text;
    status.setAttribute("data-state", state);
  }

  function onFocus(): void {
    button.style.outline = "3px solid #7cc4ff";
    button.style.outlineOffset = "3px";
  }

  function onBlur(): void {
    button.style.outline = "none";
    button.style.outlineOffset = "0";
  }

  async function onClick(): Promise<void> {
    if (busy || finished || destroyed) return;
    busy = true;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    setStatus(messages.busy, "busy");
    try {
      let response: Response;
      try {
        response = await fetchFn(ticketUrl, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ audience: options.audience }),
          cache: "no-store",
        });
      } catch {
        if (!destroyed) setStatus(messages.fail, "error");
        return;
      }
      if (destroyed) return;
      if (response.status === 401 || response.status === 403) {
        setStatus(messages.signIn, "error");
        return;
      }
      if (response.status === 429) {
        setStatus(messages.slow, "error");
        return;
      }
      if (!response.ok) {
        setStatus(messages.fail, "error");
        return;
      }
      let data: unknown;
      try {
        data = await response.json();
      } catch {
        if (!destroyed) setStatus(messages.fail, "error");
        return;
      }
      if (destroyed) return;
      const ticket = isPlainObject(data) && typeof data.ticket === "string" && data.ticket.length > 0 ? data.ticket : null;
      if (!ticket) {
        setStatus(messages.fail, "error");
        return;
      }

      if (options.onTicket) {
        let outcome: void | string;
        try {
          outcome = await options.onTicket(ticket);
        } catch {
          if (!destroyed) setStatus(messages.fail, "error");
          return;
        }
        if (destroyed) return;
        finished = true;
        const successText = typeof outcome === "string" && outcome.length > 0 ? outcome : (options.successText ?? messages.success);
        setStatus(successText, "ok");
        button.disabled = true;
        return;
      }

      const base = typeof doc.baseURI === "string" && doc.baseURI.length > 0 ? doc.baseURI : undefined;
      const url = new URL(options.returnTo!, base);
      url.hash = "ticket=" + encodeURIComponent(ticket);
      const navigate = options.navigate ?? defaultNavigate;
      navigate(url.toString());
      finished = true;
      setStatus(options.successText ?? messages.success, "ok");
    } finally {
      busy = false;
      button.removeAttribute("aria-busy");
      if (!finished && !destroyed) button.disabled = false;
    }
  }

  function onClickListener(): void {
    void onClick();
  }

  button.addEventListener("click", onClickListener);
  button.addEventListener("focus", onFocus);
  button.addEventListener("blur", onBlur);

  return {
    element: wrapper,
    button,
    status,
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      button.removeEventListener("click", onClickListener);
      button.removeEventListener("focus", onFocus);
      button.removeEventListener("blur", onBlur);
      if (typeof wrapper.remove === "function") {
        wrapper.remove();
      } else if (wrapper.parentNode) {
        wrapper.parentNode.removeChild(wrapper);
      }
    },
  };
}

const TICKET_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Reads #ticket=... from a location hash without exposing it in any HTTP request. */
export function readTicketFromFragment(hash: string = globalThis.location?.hash ?? ""): string | null {
  if (typeof hash !== "string") return null;
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  for (const part of raw.split("&")) {
    if (!part.startsWith("ticket=")) continue;
    let value: string;
    try {
      value = decodeURIComponent(part.slice("ticket=".length));
    } catch {
      return null;
    }
    return TICKET_SHAPE.test(value) ? value : null;
  }
  return null;
}
