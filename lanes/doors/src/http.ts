export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const defaultFetch: FetchLike = (url, init) => globalThis.fetch(url, init);

/**
 * Runs fetch and an optional body consumer under one hard deadline. The timer
 * rejects even if a custom fetch ignores AbortSignal, so callers fail closed.
 */
export async function fetchWithDeadline<T>(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  consume?: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error("request timed out"));
    }, timeoutMs);
  });
  try {
    const work: Promise<T> = Promise.resolve().then(async () => {
      const response = await fetchFn(url, { ...init, signal: controller.signal });
      return consume ? await consume(response) : (response as unknown as T);
    });
    const result = await Promise.race([work, timeout]);
    if (timedOut) throw new Error("request timed out");
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function fetchWithTimeout(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  return fetchWithDeadline<Response>(fetchFn, url, init, timeoutMs);
}

export function validateBaseUrl(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${label} must be a URL string`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${label} must be a valid URL`);
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new TypeError(`${label} must use https (http is allowed only for loopback tests)`);
  }
  if (url.username || url.password) throw new TypeError(`${label} must not contain credentials`);
  return value;
}
