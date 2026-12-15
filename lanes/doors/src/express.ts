import { failureHttpStatus } from "./ticket.ts";
import { toHumanDoor, type HumanDoor, type HumanOnlyOptions, type VerifiedHuman } from "./verifier.ts";

export interface ExpressHumanRequest {
  headers: Record<string, string | string[] | undefined>;
  human?: VerifiedHuman;
  [key: string]: unknown;
}

export interface ExpressLikeResponse {
  headersSent?: boolean;
  status(code: number): unknown;
  json?(body: unknown): unknown;
  setHeader?(name: string, value: string): unknown;
  end?(body?: unknown): unknown;
}

export type ExpressNext = (err?: unknown) => void;
export type ExpressHumanMiddleware = (req: ExpressHumanRequest, res: ExpressLikeResponse, next: ExpressNext) => void;

/**
 * Express-style middleware. Sets req.human and calls next() on success.
 * On failure it responds with 401/503 JSON and never calls next() for the
 * protected handler (unless headers were already sent, in which case next(err)).
 */
export function expressHumanOnly(input: HumanDoor | HumanOnlyOptions): ExpressHumanMiddleware {
  const door = toHumanDoor(input);
  return function humanOnlyMiddleware(req: ExpressHumanRequest, res: ExpressLikeResponse, next: ExpressNext): void {
    void (async () => {
      const result = await door.verifyHeaders(req.headers);
      if (result.ok) {
        req.human = result;
        next();
        return;
      }
      if (res.headersSent) {
        next(new Error("human-only: response headers already sent"));
        return;
      }
      const status = failureHttpStatus(result.code);
      const body = { ok: false, error: result.code };
      if (typeof res.setHeader === "function") res.setHeader("cache-control", "no-store");
      if (typeof res.status === "function") res.status(status);
      if (typeof res.json === "function") {
        res.json(body);
        return;
      }
      if (typeof res.setHeader === "function") res.setHeader("content-type", "application/json; charset=utf-8");
      if (typeof res.end === "function") {
        res.end(JSON.stringify(body));
        return;
      }
      next(new Error("human-only: response object cannot send a denial"));
    })().catch((error) => {
      try {
        next(error);
      } catch {
        // Nothing else can be done if the framework next() itself throws.
      }
    });
  };
}
