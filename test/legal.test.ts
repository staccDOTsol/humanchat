import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";

const termsPath = new URL("../public/terms.html", import.meta.url);
const privacyPath = new URL("../public/privacy.html", import.meta.url);

describe("legal pages", () => {
  it("serves /terms and /privacy as static files in public/", () => {
    expect(existsSync(termsPath)).toBe(true);
    expect(existsSync(privacyPath)).toBe(true);
  });

  it("terms say the person who posts owns the post and humanchat does not own or sell posts", () => {
    const terms = readFileSync(termsPath, "utf8").replace(/\s+/g, " ");
    expect(terms).toMatch(/person who posts owns the post/i);
    expect(terms).toMatch(/humanchat never owns user posts and cannot sell them/i);
    expect(terms).toMatch(/does not claim ownership/i);
    expect(terms).toMatch(/does not take a license to sell, resell, or sublicense/i);
  });
});
