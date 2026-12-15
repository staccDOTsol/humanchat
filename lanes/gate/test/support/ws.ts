import WebSocket from "ws";

export interface WsOptions {
  origin?: string | "none";
  cookie?: string;
  secFetchSite?: string | "none";
}

export interface WsClient {
  socket: WebSocket;
  messages: any[];
  sendJson(value: unknown): void;
  waitFor(predicate: (msg: any) => boolean, timeoutMs?: number): Promise<any>;
  close(): Promise<void>;
  closeInfo: Promise<{ code: number; reason: string }>;
}

export function openWs(url: string, opts: WsOptions = {}): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.cookie = opts.cookie;
    const secFetch = opts.secFetchSite === undefined ? "same-origin" : opts.secFetchSite;
    if (secFetch !== "none") headers["sec-fetch-site"] = secFetch;
    const wsOpts: WebSocket.ClientOptions = { headers };
    if (opts.origin !== "none") {
      wsOpts.origin = opts.origin === undefined ? undefined : opts.origin;
    }
    const socket = new WebSocket(url, wsOpts);
    const messages: any[] = [];
    let opened = false;
    socket.on("message", (data) => {
      try {
        messages.push(JSON.parse(data.toString()));
      } catch {
        messages.push({ raw: data.toString() });
      }
    });
    let resolveClose!: (v: { code: number; reason: string }) => void;
    const closeInfo = new Promise<{ code: number; reason: string }>((res) => { resolveClose = res; });
    socket.on("close", (code, reason) => resolveClose({ code, reason: reason.toString() }));
    socket.once("open", () => {
      opened = true;
      resolve({
        socket,
        messages,
        sendJson(value: unknown) {
          socket.send(JSON.stringify(value));
        },
        waitFor(predicate, timeoutMs = 8000) {
          return new Promise((res, rej) => {
            const check = () => {
              const found = messages.find(predicate);
              if (found) {
                cleanup();
                res(found);
                return true;
              }
              return false;
            };
            const timer = setTimeout(() => {
              cleanup();
              rej(new Error("timed out waiting for ws message; got " + JSON.stringify(messages.slice(-12))));
            }, timeoutMs);
            const onMessage = () => { check(); };
            const cleanup = () => {
              clearTimeout(timer);
              socket.off("message", onMessage);
            };
            if (check()) return;
            socket.on("message", onMessage);
          });
        },
        close() {
          return new Promise<void>((res) => {
            if (socket.readyState === WebSocket.CLOSED) return res();
            socket.once("close", () => res());
            socket.close();
            setTimeout(() => {
              try { socket.terminate(); } catch { /* ignore */ }
              res();
            }, 500);
          });
        },
        closeInfo,
      });
    });
    socket.once("error", (err) => {
      if (!opened) reject(err);
    });
  });
}

export interface WsRejection {
  status: number;
  body: string;
}

export function expectWsRejected(url: string, opts: WsOptions = {}): Promise<WsRejection> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.cookie = opts.cookie;
    const secFetch = opts.secFetchSite === undefined ? "same-origin" : opts.secFetchSite;
    if (secFetch !== "none") headers["sec-fetch-site"] = secFetch;
    const wsOpts: WebSocket.ClientOptions = { headers };
    if (opts.origin !== "none") {
      wsOpts.origin = opts.origin === undefined ? undefined : opts.origin;
    }
    const socket = new WebSocket(url, wsOpts);
    let done = false;
    socket.once("unexpected-response", (req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        done = true;
        req.destroy();
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    socket.once("open", () => {
      if (!done) {
        socket.close();
        reject(new Error("WebSocket unexpectedly opened"));
      }
    });
    socket.once("error", (err) => {
      if (!done) reject(err);
    });
  });
}

export function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
