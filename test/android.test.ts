import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const androidRoot = new URL("../apps/android/", import.meta.url);

function readAndroid(rel: string): string {
  return readFileSync(new URL(rel, androidRoot), "utf8");
}

const bundledIndex = readAndroid("app/src/main/assets/public/index.html");
const mainActivity = readAndroid("app/src/main/java/fyi/humanchat/app/MainActivity.java");
const torPolicy = readAndroid("app/src/main/java/fyi/humanchat/app/TorPolicy.java");
const torProxy = readAndroid("app/src/main/java/fyi/humanchat/app/TorWebViewProxy.java");

describe("Android bundled UI and Tor-only shell", () => {
  it("bundles the current landing copy and keeps the prohibited phrase out", () => {
    const visible = bundledIndex
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .replace(/\s+([.,])/g, "$1")
      .trim();
    expect(visible).toContain(
      "This website is a proxy, not ideal, convenience only. If you care, download the app.",
    );
    expect(bundledIndex).toContain(
      "A vouch puts someone else's standing on the line for you.",
    );
    expect(bundledIndex).toContain(
      "A passkey proves a device and its owner's check, not a unique person.",
    );
    expect(bundledIndex).not.toContain("Every human here was vouched for");
    expect(visible).not.toMatch(/Every human here was vouched for/i);
  });

  it("matches the current public web files and keeps the Android routes", () => {
    for (const name of [
      "index.html",
      "app.js",
      "style.css",
      "favicon.svg",
      "downloads.html",
      "downloads.js",
    ]) {
      const publicFile = readFileSync(new URL("../public/" + name, import.meta.url), "utf8");
      expect(readAndroid("app/src/main/assets/public/" + name)).toBe(publicFile);
    }
    expect(mainActivity).toContain('path.equals("/doors")');
    expect(mainActivity).toContain('path.equals("/doors/")');
    expect(mainActivity).toContain('path.equals("/downloads")');
    expect(mainActivity).toContain('asset("downloads.html", "text/html")');
    expect(mainActivity).toContain('asset("downloads.js", "application/javascript")');
  });

  it("only loads remote app pages after Tor is ready and proxies WebView through Tor SOCKS5", () => {
    expect(mainActivity).toContain("Tor is required");
    expect(mainActivity).toContain('TorPolicy.mayLoadTor(ORIGIN + "/", torReady, torSocksPort)');
    expect(mainActivity).toContain("TorWebViewProxy.applySocksProxy");
    expect(mainActivity).not.toContain("clearProxyOverride");
    expect(torPolicy).toContain("if (!torReady) return false;");
    expect(torPolicy).toContain("if (torSocksPort <= 0 || torSocksPort > 65535) return false;");
    expect(torProxy).toContain('"socks5://127.0.0.1:" + torSocksPort');
    expect(torProxy).not.toContain("addDirect");
    expect(torProxy).not.toContain("direct://");
  });

  it("refuses clearnet routes when Tor is unavailable (TorPolicy behavior)", () => {
    const javacCandidates = [
      process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "javac") : "",
      "/opt/homebrew/opt/openjdk/bin/javac",
      "/usr/bin/javac",
    ].filter(Boolean);
    const javac = javacCandidates.find((p) => existsSync(p));
    if (!javac) return; // static source assertions above still cover this environment.

    const dir = mkdtempSync(join(tmpdir(), "humanchat-tor-policy-"));
    try {
      const source = `package fyi.humanchat.app;
public final class TorPolicyCheck {
  public static void main(String[] args) {
    check(!TorPolicy.mayLoadTor("https://humanchat.fyi/", false, 9050));
    check(!TorPolicy.mayLoadTor("https://humanchat.fyi/", true, 0));
    check(!TorPolicy.mayLoadTor("http://humanchat.fyi/", true, 9050));
    check(!TorPolicy.mayLoadTor("https://evil.example/", true, 9050));
    check(TorPolicy.mayLoadTor("https://humanchat.fyi/", true, 9050));
  }
  private static void check(boolean ok) {
    if (!ok) throw new AssertionError("TorPolicy check failed");
  }
}
`;
      writeFileSync(
        join(dir, "TorPolicy.java"),
        readFileSync(new URL("app/src/main/java/fyi/humanchat/app/TorPolicy.java", androidRoot)),
      );
      writeFileSync(join(dir, "TorPolicyCheck.java"), source);
      const compile = spawnSync(javac, ["-d", dir, join(dir, "TorPolicy.java"), join(dir, "TorPolicyCheck.java")], {
        encoding: "utf8",
      });
      expect(compile.status, compile.stderr).toBe(0);
      const java = join(javac, "..", "java");
      const run = spawnSync(java, ["-cp", dir, "fyi.humanchat.app.TorPolicyCheck"], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
