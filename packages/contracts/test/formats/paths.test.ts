import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { foldPath, isProtectedPath, matchesPath, sensitiveFileKind } from "../../src/index.ts";
import { seeded } from "../seed.ts";

/** A second, simple definition: the pattern as a regular expression. */
function reference(pattern: string, path: string): boolean {
  const part = (p: string) => p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*").replaceAll("?", "[^/]");
  // Each part of the path starts with "/" here, so "**" is zero or more full parts.
  const source = pattern.split("/").map((p) => (p === "**" ? "(?:/[^/]+)*" : `/${part(p)}`)).join("");
  return new RegExp(`^${source}$`, "su").test(`/${path}`);
}

describe("path patterns", () => {
  it.each([
    [".harness/**", ".harness", true], [".harness/**", ".harness/a/.b/c", true], [".harness/**", ".harness2/a", false],
    ["**/*.test.ts", "a.test.ts", true], ["**/*.test.ts", "x/.y/a.test.ts", true], ["*.ts", "x/a.ts", false],
    ["src/**/a", "src/a", true], ["src/**/a", "src/x/y/a", true], ["a?c", "a/c", false], ["app/[id].ts", "app/[id].ts", true],
    ["a.b", "axb", false],
  ])("REPO-7 %s with %s gives %s", (pattern, path, result) => {
    expect(matchesPath(pattern, path)).toBe(result);
  });

  it("REPO-7 agrees with a second implementation for generated patterns", async () => {
    const part = fc.string({ unit: fc.constantFrom("a", "b", ".", "[", "+"), minLength: 1, maxLength: 4 });
    const wild = fc.oneof(fc.constant("**"), fc.string({ unit: fc.constantFrom("a", "b", ".", "*", "?"), minLength: 1, maxLength: 5 }), part);
    const join = (a: fc.Arbitrary<string>) => fc.array(a, { minLength: 1, maxLength: 5 }).map((xs) => xs.join("/"));
    let matches = 0;
    await fc.assert(fc.property(join(wild), join(part), (pattern, path) => {
      const r = matchesPath(pattern, path);
      if (r) matches++;
      expect(r).toBe(reference(pattern, path));
    }), seeded(5000));
    expect(matches).toBeGreaterThan(200);
  });

  it("REPO-7 a pattern with many stars does not need exponential time", () => {
    const start = performance.now();
    expect(matchesPath(`${"**/".repeat(40)}${"*a".repeat(40)}b`, `${"a/".repeat(200)}${"a".repeat(5000)}`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("one form for a name", () => {
  it("POL-5 the capital and small sharp s have the form ss, as in APFS", () => {
    for (const name of ["\u1e9e", "\u00df", "SS", "ss", "\u017fS"]) expect(foldPath(`a/${name}/b`), name).toBe("a/ss/b");
  });

  it("POL-5 only U+1E9E has a different form than before, and the form of a form is the same", () => {
    const before = (p: string) => p.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu, "").normalize("NFKC").toUpperCase().toLowerCase().normalize("NFKC");
    const different: string[] = [], unstable: string[] = [];
    for (let c = 0; c < 0x110000; c++) {
      if (c >= 0xd800 && c < 0xe000) continue;
      const s = String.fromCodePoint(c), form = foldPath(s);
      if (form !== before(s)) different.push(c.toString(16));
      if (foldPath(form) !== form) unstable.push(c.toString(16));
    }
    expect(different).toEqual(["1e9e"]);
    expect(unstable).toEqual([]);
  });
});

describe("protected paths", () => {
  it.each([
    ".harness", ".harness/policy.yaml", ".harness/verify/.hidden", ".Harness/policy.yaml", ".HARNESS/checks.yaml",
    ".github", ".github/workflows", ".github/workflows/ci.yml", ".GitHub/Workflows/ci.yml", ".github/actions/x/action.yml",
    ".gitlab-ci.yml", "jenkinsfile",
    ".har\u200cness/checks.yaml", // HFS+ ignores this character
    ".harne\u017fs/checks.yaml", // APFS and other systems compare the long s with s
    ".harness\ufeff/checks.yaml",
  ])("POL-5 %j is protected", (p) => {
    expect(isProtectedPath(p)).toBe(true);
  });

  it.each([".harness2/x", "src/.harness/x", ".github/ISSUE_TEMPLATE/a.md", "docs/.gitlab-ci.yml", ".git", "h"])("POL-5 %j is not protected", (p) => {
    expect(isProtectedPath(p)).toBe(false);
  });

  it("POL-5 each combination of capital and small letters is protected", async () => {
    await fc.assert(fc.property(fc.mixedCase(fc.constantFrom(".harness/a", ".github/workflows/x.yml", ".github", ".harness")), (p) => isProtectedPath(p)), seeded());
  });
});

describe("files that need a decision", () => {
  it.each([
    ["pnpm-lock.yaml", "lock-file"], ["packages/a/Cargo.lock", "lock-file"], [".npmrc", "package-manager-config"],
    ["a/.pnpmfile.cjs", "package-manager-config"], [".yarn/releases/yarn.cjs", "package-manager-config"], [".NPMRC", "package-manager-config"],
    ["vitest.config.ts", "test-config"], ["a/b/conftest.py", "test-config"],
    ["src/vitest.ts", undefined], ["package.json", undefined], ["npmrc", undefined],
  ])("VER-6 %s is %s", (path, kind) => {
    expect(sensitiveFileKind(path)).toBe(kind);
  });
});
