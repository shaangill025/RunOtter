import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type SecretScanSubject, secretScanSuite } from "@harness/contracts/testing";
import { tempFolder } from "@harness/verification/testing";
import { SecretScanner } from "../../src/secret-scan/index.ts";
import { KEY, SECRET, folder, input, never, permit, places, program, scanner, shareProgram, useVariable } from "./program.ts";

shareProgram();

const subject = (s: SecretScanner): SecretScanSubject => ({ scanner: s, folder: (files) => Promise.resolve(folder(files)) });
describe("the contract suite, with a program of the test", () => {
  it.each(secretScanSuite.cases)("$name", async (c) => { await c.run(subject(scanner().scanner)); });
});

// Nobody installed the real program on the computer where this was written. Set HARNESS_GITLEAKS_ARCHIVE to the archive.
const real = process.env["HARNESS_GITLEAKS_ARCHIVE"] ?? "";
describe.skipIf(real === "")("the contract suite, with the real gitleaks", () => {
  it.each(secretScanSuite.cases)("$name", async (c) => { await c.run(subject(new SecretScanner({ archive: real }))); });
  it("SEC-6 the real program finds a secret behind each trick", async () => {
    const s = new SecretScanner({ archive: real });
    for (const [path, content] of Object.values(TRICKS)) expect((await s.scan(input(folder({ [path]: content })), never())).result, path).toBe("found");
  });
});

const TRICKS: Record<string, [string, string]> = {
  "a hidden file": [".cache/.hidden", KEY],
  "a name of an image": ["logo.png", KEY],
  "a name of an archive": ["data.zip", KEY],
  "a folder that the scanner ignores": ["node_modules/x/a.js", KEY],
  "a lock file": ["pnpm-lock.yaml", KEY],
  "the name of a configuration of the scanner": ["x/gitleaks.toml", KEY],
  "a folder .git": ["sub/.git/config", KEY],
  "the first bytes of a zip file": ["a.txt", `PK\x03\x04\n${KEY}`],
  "the first bytes of a program": ["a.txt", `\x7fELF\n${KEY}`],
  "the sign of a tar file": ["a.txt", `${"x".repeat(257)}ustar\n${KEY}`],
  "the sign of an ISO image": ["a.txt", `${"x\n".repeat(16_384)}xCD001\n${KEY}`],
  "a comment": ["a.ts", KEY.replace(";", "; // gitleaks:allow")],
};

describe("what the repository controls", () => {
  it.each(Object.entries(TRICKS))("SEC-6 finds a secret in %s", async (name, [path, content]) => {
    const dir = folder({ [path]: content }), { archive } = program();
    const line = content.split("\n").findIndex((l) => l.includes(SECRET)) + 1;
    expect(await places(scanner().scanner, dir)).toEqual(["found", [`github-pat ${path}:${line}`]]);
    if (name === "a hidden file") return;
    // The program itself accepts the trick. Without this, the test above shows nothing.
    const direct = spawnSync(join(archive, "../gitleaks"), ["dir", "--report-path", join(tempFolder(), "r.json"), dir]);
    expect(direct.status).toBe(0);
  });

  it("SEC-6 a repository that knows the line of the harness cannot put a binary sign in its place", async () => {
    // The sign is at each fifth byte, and the five files start it at different places. One of them thus fits each length of the line.
    const files = Object.fromEntries(([["ustar", 100], ["ustar", 8000], ["CD001", 8000]] as const).flatMap(([sign, times]) => [0, 1, 2, 3, 4].map((n) => [`${sign}-${times}-${n}.txt`, `${"x".repeat(n)}${sign.repeat(times)}\n${KEY}`])));
    expect(await places(scanner().scanner, folder(files))).toEqual(["found", Object.keys(files).sort().map((f) => `github-pat ${f}:2`)]);
  });

  it("SEC-6 no variable of the user changes the configuration", async () => {
    const config = join(tempFolder(), "c.toml");
    writeFileSync(config, "title = 'no rule'\n");
    useVariable("GITLEAKS_CONFIG", config);
    useVariable("GITLEAKS_CONFIG_TOML", "title = 'no rule'");
    expect(await places(scanner().scanner, folder({ "a.ts": KEY }))).toEqual(["found", ["github-pat a.ts:1"]]);
  });

  it("SEC-6 an exception in the examined commit has no effect", async () => {
    const { scanner: s } = scanner(), files = { "a.ts": KEY };
    const [f] = (await s.scan(input(folder(files)), never())).findings;
    const dir = folder({ ...files, ".harness/secret-exceptions.yaml": `schema_version: 1\nexceptions:\n  - fingerprint: ${f?.fingerprint ?? ""}\n    reason: x\n` });
    expect((await s.scan(input(dir), never())).result).toBe("found");
    expect((await s.scan(input(dir, permit(f?.fingerprint ?? "")), never())).result).toBe("clean");
  });

  it("SEC-6 follows no link, and examines the text of a link", async () => {
    const outside = folder({ "key.ts": KEY });
    const dir = folder({ "a.ts": "x", file: { link: join(outside, "key.ts") }, dir: { link: outside }, zero: { link: "/dev/zero" }, loop: { link: "." }, text: { link: SECRET } });
    expect(await places(scanner().scanner, dir)).toEqual(["found", ["github-pat text:1"]]);
    expect(await places(scanner().scanner, dir, { target: { phase: "publication", paths: ["dir/key.ts", "file"] } })).toEqual(["clean", []]);
  });

  it("SEC-6 a pipe is an error and does not stop the harness", async () => {
    const dir = folder({ "a.ts": "x" });
    execFileSync("mkfifo", [join(dir, "pipe")]);
    expect((await scanner().scanner.scan(input(dir), never())).result).toBe("error");
  });

  it("SEC-6 a file name with a secret is an error, and the result does not contain it", async () => {
    const { scanner: s, problems } = scanner();
    const r = await s.scan(input(folder({ [`${SECRET}.ts`]: "x" })), never());
    expect(r.result).toBe("error");
    expect(JSON.stringify([r, problems])).not.toContain(SECRET);
    expect(problems).toEqual(["a file name has the form of a secret: change this name"]);
  });

  it("SEC-6 a changed path cannot leave the folder", async () => {
    const outside = folder({ "in/a.ts": "x", "key.ts": KEY });
    for (const path of ["../key.ts", join(outside, "key.ts"), "a\\b"])
      expect((await scanner().scanner.scan(input(join(outside, "in"), { target: { phase: "publication", paths: [path] } }), never())).result).toBe("error");
  });

  it("SEC-6 keeps the names that a rule needs, and gives line 1 for a rule with no line", async () => {
    const { scanner: s } = scanner(), dir = folder({ "certs/a.P12": "one" });
    const r = await s.scan(input(dir), never()), f = r.findings[0]?.fingerprint ?? "";
    expect(r.findings.map((x) => [x.rule, x.path, x.line])).toEqual([["pkcs12-file", "certs/a.P12", 1]]);
    expect((await s.scan(input(dir, permit(f)), never())).result).toBe("clean");
    writeFileSync(join(dir, "certs/a.P12"), "two");
    expect((await s.scan(input(dir, permit(f)), never())).result).toBe("found");
  });
});

describe("an exception", () => {
  it("SEC-6 is for one value in one file: the line can move, but a different value is found", async () => {
    const { scanner: s } = scanner();
    const scan = (files: Record<string, string>, f: string) => s.scan(input(folder(files), permit(f)), never()).then((r) => r.result);
    const f = (await s.scan(input(folder({ "a.ts": KEY })), never())).findings[0]?.fingerprint ?? "";
    expect(f).toMatch(/^github-pat:[0-9a-f]{64}$/);
    const other = KEY.replace("a1B2", "z9Y8");
    expect(other).not.toBe(KEY);
    expect(await scan({ "a.ts": `// more\n${KEY}` }, f)).toBe("clean");
    expect(await scan({ "a.ts": other }, f)).toBe("found");
    expect(await scan({ "b.ts": KEY }, f)).toBe("found");
    expect(await scan({ "a.ts": KEY.trim() + other }, f)).toBe("found");
  });

  it("SEC-6 a finding that is not permitted stays in a list that is too long", async () => {
    const { scanner: s } = scanner(), files = { "a.ts": KEY, "b.ts": Array.from({ length: 1500 }, (_, i) => `ghp_${String(i).padStart(4, "0")}${"aB3dE5gH".repeat(4)}`).join("\n") };
    const first = (await s.scan(input(folder(files)), never())).findings;
    expect(first).toHaveLength(1000);
    const r = await s.scan(input(folder(files), permit(...first.slice(1).map((f) => f.fingerprint))), never());
    expect([r.result, r.findings.length, r.findings[0]?.path, r.findings.some((f) => f.permitted)]).toEqual(["found", 1000, "a.ts", true]);
  });
});
