import http from "node:http";
import net from "node:net";

export interface HeaderProxy {
  port: number;
  origin: string;
  close(): Promise<void>;
}

/**
 * Local UAT proxy. Chromium does not send Sec-Fetch-Site on WebSocket upgrades, while the
 * Worker's origin gate requires it (recorded product bug). This proxy forwards HTTP and adds
 * Sec-Fetch-Site: same-origin to WebSocket upgrade handshakes so the browser UAT can walk the
 * real Worker UI without changing product behavior.
 */
export async function startHeaderProxy(targetPort: number, listenPort: number): Promise<HeaderProxy> {
  const sockets = new Set<any>();
  const track = (s: any) => {
    sockets.add(s);
    s.on?.("close", () => sockets.delete(s));
  };
  const server = http.createServer((req, res) => {
    track(req.socket);
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: `localhost:${targetPort}` };
    const upstream = http.request({
      host: "127.0.0.1",
      port: targetPort,
      method: req.method,
      path: req.url,
      headers,
    }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end("bad gateway");
    });
    req.pipe(upstream);
  });
  server.on("connection", (socket) => track(socket));
  server.on("upgrade", (req, clientSocket, head) => {
    track(clientSocket);
    const headers: Record<string, any> = {
      ...req.headers,
      host: `localhost:${targetPort}`,
      "sec-fetch-site": "same-origin",
    };
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const v of value) lines.push(`${key}: ${v}`);
      } else {
        lines.push(`${key}: ${value}`);
      }
    }
    const raw = lines.join("\r\n") + "\r\n\r\n";
    const upstream = net.connect(targetPort, "127.0.0.1", () => {
      upstream.write(raw);
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    track(upstream);
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", () => resolve());
  });
  return {
    port: listenPort,
    origin: `http://localhost:${listenPort}`,
    close: () => new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      for (const s of sockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
      server.closeAllConnections?.();
      server.close(done);
      setTimeout(done, 500);
    }),
  };
}
