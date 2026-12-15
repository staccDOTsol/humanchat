import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { hasLeadingZeroBits } from "../../src/provers";

export interface FakeProverOptions {
  delaysMs?: [number, number, number];
  scores?: [number, number, number];
}

export interface FakeProverCall {
  role: string;
  work: string;
  workValid: boolean;
}

export interface FakeProver {
  url: string;
  calls: FakeProverCall[];
  close(): Promise<void>;
}

function sha(data: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

export async function startFakeProver(opts: FakeProverOptions = {}): Promise<FakeProver> {
  const delays = opts.delaysMs ?? [0, 0, 0];
  const scores = opts.scores ?? [90, 90, 90];
  const challenges = new Map<string, number>();
  const calls: FakeProverCall[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "";
      if (req.method === "GET" && url === "/v1/pow-challenge") {
        const challenge = "fake-" + randomBytes(8).toString("hex");
        const bits = 2;
        challenges.set(challenge, bits);
        if (challenges.size > 500) {
          const first = challenges.keys().next().value;
          if (first) challenges.delete(first);
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ challenge, bits }));
        return;
      }
      if (req.method === "POST" && url === "/v1/chat/completions") {
        const work = String(req.headers["x-qwencoin-work"] ?? "");
        const sep = work.lastIndexOf(":");
        const challenge = sep > 0 ? work.slice(0, sep) : "";
        const nonce = sep > 0 ? work.slice(sep + 1) : "";
        const bits = challenges.get(challenge);
        const workValid = bits !== undefined && nonce.length > 0 && hasLeadingZeroBits(sha(challenge + ":" + nonce), bits);
        let roleIndex = 0;
        let role = "A";
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const sys = String(body?.messages?.[0]?.content ?? "");
          role = sys.includes("Prover A") ? "A" : sys.includes("Prover B") ? "B" : sys.includes("Prover C") ? "C" : "?";
          roleIndex = role === "A" ? 0 : role === "B" ? 1 : role === "C" ? 2 : 0;
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "bad_body" }));
          return;
        }
        calls.push({ role, work, workValid });
        const send = () => {
          if (!workValid) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "bad_work" }));
            return;
          }
          const score = scores[roleIndex] ?? 90;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ human: score, why: "typed with natural rhythm" }) } }],
          }));
        };
        const delay = delays[roleIndex] ?? 0;
        if (delay > 0) setTimeout(send, delay);
        else send();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      server.closeAllConnections?.();
      server.close(done);
      setTimeout(done, 500);
    }),
  };
}
