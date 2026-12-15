import type { IncomingMessage, ServerResponse } from "node:http";
import { failureHttpStatus } from "./ticket.ts";
import { toHumanDoor, type HumanDoor, type HumanOnlyOptions, type VerifiedHuman } from "./verifier.ts";

export type NodeHumanGuard = (req: IncomingMessage, res: ServerResponse) => Promise<VerifiedHuman | null>;

/**
 * Node http adapter.
 *
 *   const guard = nodeHumanOnly({ audience: "zoo" });
 *   http.createServer(async (req, res) => {
 *     const human = await guard(req, res);
 *     if (!human) return; // denial already sent (401 or 503)
 *     res.end("hello " + human.sub);
 *   });
 *
 * Returns null and ends the response on any failure, so callers must stop.
 */
export function nodeHumanOnly(input: HumanDoor | HumanOnlyOptions): NodeHumanGuard {
  const door = toHumanDoor(input);
  return async (req: IncomingMessage, res: ServerResponse): Promise<VerifiedHuman | null> => {
    const result = await door.verifyHeaders(req.headers);
    if (result.ok) return result;
    if (!res.headersSent) {
      const body = JSON.stringify({ ok: false, error: result.code });
      const length = new TextEncoder().encode(body).length;
      res.statusCode = failureHttpStatus(result.code);
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("content-length", String(length));
      res.end(body);
    } else if (!res.writableEnded) {
      res.end();
    }
    return null;
  };
}

export const createNodeHumanOnly = nodeHumanOnly;
