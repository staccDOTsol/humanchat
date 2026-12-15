// TypeScript's rewriteRelativeImportExtensions rewrites emitted .js imports but
// leaves .ts specifiers in .d.ts files. Published declarations must point at
// .js so consumers resolve them under NodeNext / Bundler.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const distDir = fileURLToPath(new URL("../dist/", import.meta.url));
let changed = 0;

for (const name of readdirSync(distDir)) {
  if (!name.endsWith(".d.ts")) continue;
  const file = join(distDir, name);
  const before = readFileSync(file, "utf8");
  const after = before.replace(/(["'])(\.{1,2}\/[^"']+)\.ts\1/g, (_match, quote, specifier) => `${quote}${specifier}.js${quote}`);
  if (after !== before) {
    writeFileSync(file, after);
    changed++;
  }
}

console.log(`fix-dts: rewrote relative .ts specifiers in ${changed} declaration file(s)`);
