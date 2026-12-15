import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { base64urlEncode, toBufferSource, utf8Encode } from "../src/base64url.ts";
import type { Audience } from "../src/constants.ts";
import {
  generateSigningKey,
  issueTicket,
  type GeneratedSigningKey,
  type IssuedTicket,
  type TicketClaims,
  type TicketHeader,
} from "../src/issuer.ts";
import type { HumanKeySet, PublicKeyStatus } from "../src/keys.ts";
import { createRedeemHandler, MemoryRedeemStore } from "../src/redeem-server.ts";

export const TEST_SECRET = "unit-test-secret-not-for-production";
export const TEST_NOW = 1_800_000_000_000;
export const TEST_HUMAN = "human-1";

export function makeKey(kid: string, status: PublicKeyStatus = "active"): Promise<GeneratedSigningKey> {
  return generateSigningKey(kid, status);
}

export function issueWith(
  key: GeneratedSigningKey,
  options: { audience?: Audience; humanId?: string; secret?: string; nowMs?: number; jti?: string } = {},
): Promise<IssuedTicket> {
  return issueTicket({
    audience: options.audience ?? "zoo",
    humanId: options.humanId ?? TEST_HUMAN,
    secret: options.secret ?? TEST_SECRET,
    privateKey: key.privateKey,
    kid: key.kid,
    nowMs: options.nowMs ?? TEST_NOW,
    ...(options.jti !== undefined ? { jti: options.jti } : {}),
  });
}

/** Signs arbitrary header/payload objects with key. Used to craft malformed or adversarial tickets. */
export async function signArbitrary(
  key: GeneratedSigningKey,
  header: object,
  payload: object,
  privateKey: CryptoKey = key.privateKey,
): Promise<string> {
  const headerPart = base64urlEncode(utf8Encode(JSON.stringify(header)));
  const payloadPart = base64urlEncode(utf8Encode(JSON.stringify(payload)));
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      privateKey,
      toBufferSource(utf8Encode(headerPart + "." + payloadPart)),
    ),
  );
  return headerPart + "." + payloadPart + "." + base64urlEncode(signature);
}

export function claimsFor(key: GeneratedSigningKey, issued: IssuedTicket): { header: TicketHeader; claims: TicketClaims } {
  return { header: { ...issued.header, kid: key.kid }, claims: { ...issued.claims } };
}

export interface HumanChatServerState {
  keys: HumanKeySet;
  failKeys: boolean;
  rawKeys: string | null;
  keysDelayMs: number;
  keysHits: number;
  redeemHits: number;
}

export interface HumanChatServer {
  origin: string;
  keysUrl: string;
  redeemUrl: string;
  store: MemoryRedeemStore;
  state: HumanChatServerState;
  setKeys(keys: HumanKeySet): void;
  close(): Promise<void>;
}

export interface HumanChatServerOptions {
  keys: HumanKeySet;
  now: () => number;
  failKeys?: boolean;
  keysDelayMs?: number;
  rawKeys?: string | null;
}

/** Real loopback HTTP server implementing the well-known key file and redeem endpoint. */
export async function startHumanChatServer(options: HumanChatServerOptions): Promise<HumanChatServer> {
  const store = new MemoryRedeemStore();
  const state: HumanChatServerState = {
    keys: options.keys,
    failKeys: options.failKeys ?? false,
    rawKeys: options.rawKeys ?? null,
    keysDelayMs: options.keysDelayMs ?? 0,
    keysHits: 0,
    redeemHits: 0,
  };
  const redeemHandler = createRedeemHandler({
    keys: () => state.keys,
    store,
    now: options.now,
  });

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/.well-known/humanchat-keys.json") {
          state.keysHits++;
          if (state.keysDelayMs > 0) await delay(state.keysDelayMs);
          if (state.failKeys) {
            res.statusCode = 503;
            res.setHeader("content-type", "text/plain");
            res.end("keys unavailable");
            return;
          }
          const body = state.rawKeys !== null ? state.rawKeys : JSON.stringify(state.keys);
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.setHeader("cache-control", "no-store");
          res.end(body);
          return;
        }
        if (url.pathname === "/api/ticket/redeem") {
          const method = (req.method ?? "GET").toUpperCase();
          if (method === "POST") state.redeemHits++;
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          const text = Buffer.concat(chunks).toString("utf8");
          const headers = new Headers();
          for (const [name, value] of Object.entries(req.headers)) {
            if (typeof value === "string") headers.set(name, value);
          }
          const hasBody = method !== "GET" && method !== "HEAD";
          const request = new Request("http://127.0.0.1" + url.pathname, {
            method,
            headers,
            ...(hasBody ? { body: text } : {}),
          });
          const response = await redeemHandler(request);
          res.statusCode = response.status;
          response.headers.forEach((value, name) => res.setHeader(name, value));
          res.end(await response.text());
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      } catch {
        if (!res.headersSent) res.statusCode = 500;
        res.end("server error");
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    keysUrl: origin + "/.well-known/humanchat-keys.json",
    redeemUrl: origin + "/api/ticket/redeem",
    store,
    state,
    setKeys(keys: HumanKeySet): void {
      state.keys = keys;
    },
    close(): Promise<void> {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

export async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await delay(2);
  }
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
