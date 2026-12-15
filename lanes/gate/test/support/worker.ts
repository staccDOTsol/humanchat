import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "0.0.0.0", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export function makeTicketKey(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
}

export function makeFounderCode(): string {
  return randomBytes(18).toString("base64url");
}

function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

export interface TestWorkerOptions {
  proverUrl?: string;
  disputeSeconds?: number;
  rpId?: string;
  founderCode?: string;
  ticketKey?: string;
  vars?: Record<string, string>;
  origin?: string;
  /** Project root to run `wrangler dev` in. Defaults to the humanchat project. */
  root?: string;
}

export interface TestWorker {
  port: number;
  origin: string;
  wsOrigin: string;
  founderCode: string;
  ticketKey: string;
  stop(): Promise<void>;
}

export async function startTestWorker(opts: TestWorkerOptions = {}): Promise<TestWorker> {
  const root = opts.root ?? ROOT;
  const port = await freePort();
  const internalOrigin = `http://localhost:${port}`;
  const origin = opts.origin ?? internalOrigin;
  const wsOrigin = origin.replace(/^http/, "ws");
  const founderCode = opts.founderCode ?? makeFounderCode();
  const ticketKey = opts.ticketKey ?? makeTicketKey();
  const rpId = opts.rpId ?? "localhost";
  const disputeSeconds = opts.disputeSeconds ?? 1;
  const persistDir = await fs.mkdtemp(path.join(os.tmpdir(), "humanchat-state-"));
  const devVarsPath = path.join(root, ".dev.vars");
  let previousDevVars: string | null = null;
  try {
    previousDevVars = await fs.readFile(devVarsPath, "utf8");
  } catch {
    previousDevVars = null;
  }
  const devVars = `FOUNDER_CODE=${founderCode}\nTICKET_KEY=${ticketKey}\n`;
  await fs.writeFile(devVarsPath, devVars, { mode: 0o600 });
  await fs.chmod(devVarsPath, 0o600);

  const vars: Record<string, string> = {
    RP_ID: rpId,
    ORIGIN: origin,
    DISPUTE_SECONDS: String(disputeSeconds),
    ...(opts.vars ?? {}),
  };
  if (opts.proverUrl) vars.PROVER_URL = opts.proverUrl;

  const args = [
    "wrangler", "dev",
    "--ip", "0.0.0.0",
    "--port", String(port),
    "--show-interactive-dev-session=false",
    "--log-level", "error",
    "--infer-origin-from-routes=false",
    "--persist-to", persistDir,
  ];
  for (const [k, v] of Object.entries(vars)) args.push("--var", `${k}:${v}`);

  const child: ChildProcess = spawn("npx", args, {
    cwd: root,
    env: { ...process.env, NO_COLOR: "1", CI: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let output = "";
  child.stdout?.on("data", (d) => { output = (output + d.toString()).slice(-8000); });
  child.stderr?.on("data", (d) => { output = (output + d.toString()).slice(-8000); });

  const secrets = [founderCode, ticketKey];
  const stop = async () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
    } catch {
      // already gone
    }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      if (previousDevVars !== null) await fs.writeFile(devVarsPath, previousDevVars, { mode: 0o600 });
      else await fs.rm(devVarsPath, { force: true });
    } catch {
      // best effort
    }
    await fs.rm(persistDir, { recursive: true, force: true }).catch(() => {});
  };

  const deadline = Date.now() + 30000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await stop();
      throw new Error("wrangler dev exited early: " + redact(output, secrets));
    }
    try {
      const res = await fetch(internalOrigin + "/");
      if (res.status === 200) {
        ready = true;
        break;
      }
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!ready) {
    await stop();
    throw new Error("wrangler dev did not become ready: " + redact(output, secrets));
  }
  return { port, origin, wsOrigin, founderCode, ticketKey, stop };
}
