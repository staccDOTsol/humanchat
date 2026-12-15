import { describe, it, expect, vi, beforeEach } from "vitest";
import { downloadsResponse, allowedAssetUrl, _resetDownloadsCache } from "../src/downloads";
import worker from "../src/index";

function envWithAssets(html = "<!doctype html><title>downloads</title>"): any {
  return {
    ASSETS: {
      fetch: async (req: Request) => new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
    },
    LEDGER: { idFromName: () => ({}), get: () => ({ fetch: async () => new Response("ledger") }) },
    RP_ID: "humanchat.fyi",
    ORIGIN: "https://humanchat.fyi",
    PROVER_URL: "https://aichat.fyi",
  };
}

describe("allowedAssetUrl", () => {
  it("accepts release assets on github.com for the repo", () => {
    expect(allowedAssetUrl("https://github.com/staccDOTsol/humanchat/releases/download/v1.0.0/humanchat.apk")).toBe(true);
  });
  it("rejects other hosts and repos", () => {
    expect(allowedAssetUrl("https://evil.com/staccDOTsol/humanchat/releases/download/x/y")).toBe(false);
    expect(allowedAssetUrl("https://api.github.com/repos/staccDOTsol/humanchat")).toBe(false);
    expect(allowedAssetUrl("http://github.com/staccDOTsol/humanchat/releases/download/v1/x")).toBe(false);
    expect(allowedAssetUrl("https://github.com/other/repo/releases/download/v1/x")).toBe(false);
    expect(allowedAssetUrl(null)).toBe(false);
  });
});

describe("downloadsResponse", () => {
  beforeEach(() => {
    _resetDownloadsCache();
    vi.restoreAllMocks();
  });

  it("normalizes the latest GitHub release and drops foreign assets", async () => {
    const gh = {
      tag_name: "v1.2.3",
      published_at: "2025-01-01T00:00:00Z",
      assets: [
        { name: "humanchat-1.2.3-mac-arm64.dmg", size: 12345678, browser_download_url: "https://github.com/staccDOTsol/humanchat/releases/download/v1.2.3/humanchat-1.2.3-mac-arm64.dmg" },
        { name: "bad.exe", size: 10, browser_download_url: "https://evil.example/bad.exe" },
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(gh), { status: 200 })));
    const res = await downloadsResponse("GET");
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.tag_name).toBe("v1.2.3");
    expect(data.fallback).toBe(false);
    expect(data.assets).toHaveLength(1);
    expect(data.assets[0].name).toBe("humanchat-1.2.3-mac-arm64.dmg");
    expect(data.assets[0].size).toBe(12345678);
  });

  it("falls back to v1.0.0 assets when GitHub fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const res = await downloadsResponse("GET");
    const data = await res.json();
    expect(data.fallback).toBe(true);
    expect(data.tag_name).toBe("v1.0.0");
    expect(data.assets.length).toBe(13);
    expect(data.assets.some((a: any) => a.name === "humanchat.apk")).toBe(true);
  });

  it("sends a User-Agent header to GitHub", async () => {
    const spy = vi.fn(async (_url: any, init: any) => {
      expect(init.headers["user-agent"]).toBeTruthy();
      return new Response(JSON.stringify({ tag_name: "v9.9.9", assets: [] }), { status: 200 });
    });
    vi.stubGlobal("fetch", spy);
    await downloadsResponse("GET");
    expect(spy).toHaveBeenCalled();
  });
});

describe("worker routing", () => {
  beforeEach(() => _resetDownloadsCache());

  it("serves /api/downloads before the Durable Object branch", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ tag_name: "v1.0.0", assets: [] }), { status: 200 })));
    const req = new Request("https://humanchat.fyi/api/downloads");
    const res = await worker.fetch(req, envWithAssets(), { waitUntil() {}, passThroughOnException() {} } as any);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.tag_name).toBe("v1.0.0");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
  });

  it("serves /downloads and /downloads/ from assets", async () => {
    for (const path of ["/downloads", "/downloads/"]) {
      const req = new Request("https://humanchat.fyi" + path);
      const res = await worker.fetch(req, envWithAssets(), { waitUntil() {}, passThroughOnException() {} } as any);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("downloads");
    }
  });

  it("rejects non-GET on /api/downloads", async () => {
    const req = new Request("https://humanchat.fyi/api/downloads", { method: "POST" });
    const res = await worker.fetch(req, envWithAssets(), { waitUntil() {}, passThroughOnException() {} } as any);
    expect(res.status).toBe(405);
  });
});
