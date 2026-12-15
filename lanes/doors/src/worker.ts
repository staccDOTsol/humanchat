import { failureHttpStatus } from "./ticket.ts";
import { toHumanDoor, type HumanDoor, type HumanOnlyOptions, type VerifiedHuman } from "./verifier.ts";

export type HumanWorkerHandler<Env = unknown, Ctx = unknown> = (
  request: Request,
  env: Env,
  ctx: Ctx,
  human: VerifiedHuman,
) => Response | Promise<Response>;

/**
 * Cloudflare Workers adapter (module worker `fetch` handler).
 *
 *   export default {
 *     fetch: withHumanOnly(async (request, env, ctx, human) => {
 *       return new Response("hello " + human.sub);
 *     }, { audience: "zoo" }),
 *   };
 *
 * The door (and its key cache) is created once and shared across requests.
 * Denied requests never reach handler.
 */
export function withHumanOnly<Env = unknown, Ctx = unknown>(
  handler: HumanWorkerHandler<Env, Ctx>,
  input: HumanDoor | HumanOnlyOptions,
): (request: Request, env: Env, ctx: Ctx) => Promise<Response> {
  if (typeof handler !== "function") throw new TypeError("handler must be a function");
  const door = toHumanDoor(input);
  return async (request: Request, env: Env, ctx: Ctx): Promise<Response> => {
    const result = await door.verifyRequest(request);
    if (!result.ok) {
      return new Response(JSON.stringify({ ok: false, error: result.code }), {
        status: failureHttpStatus(result.code),
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    return handler(request, env, ctx, result);
  };
}

export const humanOnlyWorker = withHumanOnly;
