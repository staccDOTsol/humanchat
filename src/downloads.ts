// Server-side GitHub release lookup for /api/downloads.
// Kept in its own module so src/index.ts stays readable and the test suite can
// exercise the response shape without duplicating validation logic.

const REPO = "staccDOTsol/humanchat";
const LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const LIST = `https://api.github.com/repos/${REPO}/releases?per_page=5`;
const USER_AGENT = "humanchat.fyi downloads (+https://humanchat.fyi/downloads)";

// Retry tuning for the live GitHub lookup.
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 150;

// Edge cache (Cache API) key for the last known-good live payload.
const EDGE_CACHE_KEY = "https://humanchat.fyi/__downloads-cache/latest";
// Long-lived edge cache lifetime for successful live payloads (~6h).
const EDGE_CACHE_TTL_SECONDS = 6 * 60 * 60;
const TOKEN_URL = "https://uvwx.example.com/";

// Fallback used only when GitHub is unreachable. Matches the v1.0.0 assets.
const FALLBACK_TAG = "v1.0.0";
const FALLBACK_ASSETS: Array<{ name: string; browser_download_url: string; size: number }> = [
  ["humanchat-1.0.0-mac-arm64.dmg", 118929797],
  ["humanchat-1.0.0-mac-arm64.zip", 114391957],
  ["humanchat-1.0.0-mac-x64.dmg", 126216623],
  ["humanchat-1.0.0-mac-x64.zip", 121674753],
  ["humanchat-1.0.0-win-x64-setup.exe", 113245593],
  ["humanchat-1.0.0-win-x64.zip", 141741156],
  ["humanchat-1.0.0-win-arm64-setup.exe", 107291255],
  ["humanchat-1.0.0-win-arm64.zip", 139325979],
  ["humanchat-1.0.0-linux-x86_64.AppImage", 124166375],
  ["humanchat-1.0.0-linux-arm64.AppImage", 125233678],
  ["humanchat-1.0.0-linux-amd64.deb", 100465324],
  ["humanchat-1.0.0-linux-arm64.deb", 95197608],
  ["humanchat.apk", 33857],
].map(([name, size]) => ({
  name: String(name),
  size: Number(size),
  browser_download_url: `https://github.com/${REPO}/releases/download/${FALLBACK_TAG}/${name}`,
}));

interface AssetOut {
  name: string;
  browser_download_url: string;
  size: number;
}

interface Payload {
  tag_name: string;
  published_at: string | null;
  assets: AssetOut[];
  fallback: boolean;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
let cache: { at: number; body: Payload } | null = null;

function jsonResponse(body: unknown, status: number, cacheSeconds: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheSeconds > 0
        ? `public, max-age=${cacheSeconds}, stale-while-revalidate=60`
        : "no-store",
    },
  });
}

/** Only allow download URLs that point at github.com for this repo. */
export function allowedAssetUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.hostname !== "github.com") return false;
  // /<owner>/<repo>/releases/download/...
  const parts = url.pathname.split("/").filter(Boolean);
  return parts.length >= 4 && parts[0] === "staccDOTsol" && parts[1] === "humanchat";
}

function normalize(raw: any): Payload | null {
  if (!raw || typeof raw !== "object") return null;
  const tag = typeof raw.tag_name === "string" ? raw.tag_name : "";
  if (!tag) return null;
  const list = Array.isArray(raw.assets) ? raw.assets : [];
  const assets: AssetOut[] = [];
  for (const a of list) {
    if (!a || typeof a.name !== "string") continue;
    if (!allowedAssetUrl(a.browser_download_url)) continue;
    const size = Number(a.size);
    assets.push({
      name: a.name,
      browser_download_url: a.browser_download_url,
      size: Number.isFinite(size) && size > 0 ? Math.round(size) : 0,
    });
  }
  if (!assets.length) return null;
  return {
    tag_name: tag,
    published_at: typeof raw.published_at === "string" ? raw.published_at : null,
    assets,
    fallback: false,
  };
}

/** Shared headers for all GitHub API calls. */
function githubHeaders(): Record<string, string> {
  return {
    "accept": "application/vnd.github+json",
    "user-agent": USER_AGENT,
    "x-github-api-version": "2022-11-28",
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Fetch a single URL and normalize it. Returns null on any failure. */
async function fetchOnce(url: string): Promise<Payload | null> {
  try {
    const res = await fetch(url, { headers: githubHeaders() });
    if (!res.ok) return null;
    const data = await res.json();
    return normalize(data);
  } catch {
    return null;
  }
}

/** Retry the /releases/latest endpoint a few times before giving up. */
async function fetchLatestWithRetry(): Promise<Payload | null> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const payload = await fetchOnce(LATEST);
    if (payload) return payload;
    if (attempt < MAX_ATTEMPTS - 1) await sleep(RETRY_DELAY_MS);
  }
  return null;
}

/** Fallback path: look at the recent releases list and pick the newest non-draft. */
async function fetchFromReleasesList(): Promise<Payload | null> {
  try {
    const res = await fetch(LIST, { headers: githubHeaders() });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data)) return null;
    for (const release of data) {
      if (!release || typeof release !== "object") continue;
      if (release.draft === true) continue;
      const payload = normalize(release);
      if (payload) return payload;
    }
    return null;
  } catch {
    return null;
  }
}

/** Orchestrates live lookup: latest (retried), then releases list. */
async function fetchFromGitHub(): Promise<Payload | null> {
  const latest = await fetchLatestWithRetry();
  if (latest) return latest;
  return fetchFromReleasesList();
}

/**
 * The Workers runtime exposes `caches.default`, but the TypeScript
 * `CacheStorage` interface from the DOM/Worker libs does not declare it.
 * Narrow the type locally instead of using ts-ignore.
 */
type WorkersCaches = CacheStorage & { default: Cache };

interface CachedPayloadShape {
  fallback?: unknown;
  tag_name?: unknown;
  published_at?: unknown;
  assets?: unknown;
}

/**
 * Edge-side helper: read a payload previously stored in caches.default.
 * Returns null (never throws) if caches is unavailable or miss/parse fails.
 */
async function readEdgeCache(): Promise<Payload | null> {
  if (typeof caches === "undefined") return null;
  try {
    const edgeCaches = caches as unknown as WorkersCaches;
    const res = await edgeCaches.default.match(EDGE_CACHE_KEY);
    if (!res) return null;
    const data = (await res.json()) as CachedPayloadShape | null;
    if (!data || typeof data !== "object") return null;
    if (data.fallback === true) return null;
    if (typeof data.tag_name !== "string" || !Array.isArray(data.assets) || !data.assets.length) {
      return null;
    }
    return {
      tag_name: data.tag_name,
      published_at: typeof data.published_at === "string" ? data.published_at : null,
      assets: data.assets as AssetOut[],
      fallback: false,
    };
  } catch {
    return null;
  }
}

/**
 * Edge-side helper: store a successful live payload in caches.default.
 * Swallows all failures; safe when caches is undefined (tests).
 */
async function writeEdgeCache(payload: Payload): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    const body = JSON.stringify(payload);
    const res = new Response(body, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${EDGE_CACHE_TTL_SECONDS}, stale-while-revalidate=60`,
      },
    });
    const edgeCaches = caches as unknown as WorkersCaches;
    await edgeCaches.default.put(EDGE_CACHE_KEY, res);
  } catch {
    // Cache API write failures must never break the request path.
  }
}

export async function downloadsResponse(method: string): Promise<Response> {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) {
    // F4: any fallback payload must be short-cached, even on in-memory hit.
    const maxAge = cache.body.fallback ? 30 : 600;
    return jsonResponse(cache.body, 200, maxAge);
  }

  let payload: Payload | null = null;
  try {
    payload = await fetchFromGitHub();
  } catch {
    payload = null;
  }

  if (payload) {
    cache = { at: now, body: payload };
    await writeEdgeCache(payload);
    return jsonResponse(payload, 200, 600);
  }

  // Live lookup failed: try the last known-good payload from the edge cache
  // before falling back to the hard-coded v1.0.0 asset list.
  const stored = await readEdgeCache();
  if (stored) {
    cache = { at: now, body: stored };
    return jsonResponse(stored, 200, 600);
  }

  payload = {
    tag_name: FALLBACK_TAG,
    published_at: null,
    assets: FALLBACK_ASSETS,
    fallback: true,
  };
  // Short cache on failure so the next visitor retries soon.
  cache = { at: now - CACHE_TTL_MS + 30_000, body: payload };
  return jsonResponse(payload, 200, 30);
}

/** Test hook. */
export function _resetDownloadsCache(): void {
  cache = null;
}
