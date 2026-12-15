import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import worker from "../src/index";

function fakeEnv() {
  const seen: string[] = [];
  const env: any = {
    RP_ID: "humanchat.fyi",
    ORIGIN: "https://humanchat.fyi",
    PROVER_URL: "https://aichat.fyi",
    ASSETS: {
      fetch: async (req: Request) => new Response("asset:" + new URL(req.url).pathname + ":" + req.method),
    },
    LEDGER: {
      idFromName: (name: string) => {
        seen.push("id:" + name);
        return "id";
      },
      get: () => ({
        fetch: async (req: Request) => new Response("do:" + new URL(req.url).pathname + ":" + req.method),
      }),
    },
  };
  return { env, seen };
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

describe("Worker routing and www redirect", () => {
  it("redirects www to the apex preserving path and query", async () => {
    const { env } = fakeEnv();
    const res = await worker.fetch(new Request("https://www.humanchat.fyi/v/abc?x=1", { redirect: "manual" }), env, ctx);
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("https://humanchat.fyi/v/abc?x=1");
  });

  it("serves the SPA shell for UI routes and forwards API/WS/fork/key routes to the single main Ledger", async () => {
    const { env, seen } = fakeEnv();
    for (const path of ["/", "/v/code123", "/login", "/interview", "/dispute", "/chat"]) {
      const res = await worker.fetch(new Request("https://humanchat.fyi" + path), env, ctx);
      expect(await res.text()).toBe("asset:/index.html:GET");
    }
    for (const path of ["/api/me", "/forks.json", "/.well-known/humanchat-keys.json"]) {
      const res = await worker.fetch(new Request("https://humanchat.fyi" + path), env, ctx);
      expect(await res.text()).toBe("do:" + path + ":GET");
    }
    const ws = await worker.fetch(new Request("https://humanchat.fyi/ws?mode=chat"), env, ctx);
    expect(await ws.text()).toBe("do:/ws:GET");
    expect(seen.every((s) => s === "id:main")).toBe(true);
  });

  it("serves static assets directly and rejects non-GET on pages", async () => {
    const { env } = fakeEnv();
    const css = await worker.fetch(new Request("https://humanchat.fyi/style.css"), env, ctx);
    expect(await css.text()).toBe("asset:/style.css:GET");
    const post = await worker.fetch(new Request("https://humanchat.fyi/", { method: "POST" }), env, ctx);
    expect(post.status).toBe(405);
  });

  it("serves /.well-known/apple-app-site-association as application/json with no redirect", async () => {
    const { env } = fakeEnv();
    const res = await worker.fetch(
      new Request("https://humanchat.fyi/.well-known/apple-app-site-association", { redirect: "manual" }),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-type")).toBe("application/json");
    const body = await res.json();
    expect(body).toEqual({ webcredentials: { apps: ["38DS45YWYM.fyi.humanchat.app"] } });
    const file = readFileSync(new URL("../public/.well-known/apple-app-site-association", import.meta.url), "utf8");
    expect(JSON.parse(file)).toEqual(body);
  });

  it("wrangler.jsonc has apex and www custom domain routes, vars, no secrets", () => {
    const raw = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    expect(raw).toContain('"pattern": "humanchat.fyi"');
    expect(raw).toContain('"pattern": "www.humanchat.fyi"');
    expect(raw).toContain('"custom_domain": true');
    expect(raw).toContain('"run_worker_first": true');
    expect(raw).toContain('"new_sqlite_classes": ["Ledger"]');
    expect(raw).toContain('"FOUNDER_STANDING": "1000"');
    expect(raw).toContain('"VOUCH_STAKE": "25"');
    expect(raw).toContain('"VOUCH_LOCK_DAYS": "14"');
    expect(raw).not.toMatch(/FOUNDER_CODE\s*["']\s*:/);
    expect(raw).not.toMatch(/TICKET_KEY\s*["']\s*:/);
  });
});
