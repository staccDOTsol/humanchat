import http from "node:http";

export interface ApiResponse {
  status: number;
  headers: Headers;
  setCookies: string[];
  text: string;
  json: any;
}

export function cookieHeaderFrom(response: ApiResponse): string {
  for (const raw of response.setCookies) {
    const first = raw.split(";")[0] ?? "";
    if (first.startsWith("__Host-hc=")) return first;
  }
  return "";
}

export function sessionTokenFrom(response: ApiResponse): string {
  const first = cookieHeaderFrom(response);
  return first.startsWith("__Host-hc=") ? first.slice("__Host-hc=".length) : "";
}

export interface HeaderOptions {
  origin?: string | "none";
  secFetchSite?: string | "none";
  cookie?: string;
  headers?: Record<string, string>;
}

export function requestHeaders(origin: string, opts: HeaderOptions = {}): Record<string, string> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  const originValue = opts.origin === undefined ? origin : opts.origin;
  if (originValue !== "none") headers.origin = originValue;
  const siteValue = opts.secFetchSite === undefined ? "same-origin" : opts.secFetchSite;
  if (siteValue !== "none") headers["sec-fetch-site"] = siteValue;
  if (opts.cookie) headers.cookie = opts.cookie;
  return headers;
}

export async function apiRequest(
  baseUrl: string,
  origin: string,
  method: string,
  path: string,
  opts: HeaderOptions & { body?: unknown } = {},
): Promise<ApiResponse> {
  const headers = requestHeaders(origin, opts);
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(baseUrl + path, { method, headers, body, redirect: "manual" });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  const setCookies = typeof (res.headers as any).getSetCookie === "function"
    ? (res.headers as any).getSetCookie() as string[]
    : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie") as string] : []);
  return { status: res.status, headers: res.headers, setCookies, text, json };
}

export interface RawHttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export function rawHttpRequest(
  port: number,
  opts: { method?: string; path?: string; host: string; headers?: Record<string, string> },
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: opts.method ?? "GET",
      path: opts.path ?? "/",
      headers: { host: opts.host, ...(opts.headers ?? {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

export class ApiClient {
  constructor(public baseUrl: string, public origin: string, public cookie = "") {}

  async get(path: string, opts: HeaderOptions = {}): Promise<ApiResponse> {
    return apiRequest(this.baseUrl, this.origin, "GET", path, { ...opts, cookie: opts.cookie ?? this.cookie });
  }

  async post(path: string, body: unknown = {}, opts: HeaderOptions = {}): Promise<ApiResponse> {
    return apiRequest(this.baseUrl, this.origin, "POST", path, { ...opts, cookie: opts.cookie ?? this.cookie, body });
  }
}
