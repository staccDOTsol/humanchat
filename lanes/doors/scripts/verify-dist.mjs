import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const distDir = fileURLToPath(new URL("../dist/", import.meta.url));
for (const name of readdirSync(distDir)) {
  if (!name.endsWith(".d.ts")) continue;
  const text = readFileSync(join(distDir, name), "utf8");
  if (/(["'])\.{1,2}\/[^"']+\.ts\1/.test(text)) {
    throw new Error(`${name} still contains a relative .ts specifier`);
  }
}

const modules = [
  "humans-only",
  "humans-only/worker",
  "humans-only/node",
  "humans-only/express",
  "humans-only/presale",
  "humans-only/browser",
  "humans-only/issuer",
  "humans-only/redeem-server",
];
for (const specifier of modules) {
  const loaded = await import(specifier);
  if (!loaded || typeof loaded !== "object" || Object.keys(loaded).length === 0) {
    throw new Error(`empty module: ${specifier}`);
  }
}

const core = await import("humans-only");
const issuer = await import("humans-only/issuer");
const presale = await import("humans-only/presale");
const key = await issuer.generateSigningKey("verify-dist-key");
const keyset = issuer.buildKeySet([key.publicKeyEntry], 30);
const issued = await issuer.issueTicket({
  audience: "zoo",
  humanId: "verify-dist-human",
  secret: "verify-dist-secret",
  privateKey: key.privateKey,
  kid: key.kid,
});
const local = await core.verifyLocalTicket(issued.ticket, async (kid) =>
  kid === key.kid ? (await core.importKeySet(keyset)).keys.get(kid) ?? null : null,
  { expectedAudience: "zoo", nowMs: issued.claims.iat * 1000 },
);
if (!local.ok) throw new Error("built package failed local verification: " + local.code);
const cap = presale.createPresaleCap({ cap: 1 });
const reserved = await cap.reserve(issued.claims.sub);
if (!reserved.ok || reserved.held !== 1) throw new Error("built package presale failed");
console.log(`verify-dist: ${modules.length} package entrypoints import, declarations clean, smoke verification ok`);
