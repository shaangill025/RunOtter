import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { type CommandSpec, hideSecrets, runCommand } from "../src/index.ts";
import { tempFolder } from "../testing/index.ts";

const run = (words: string[], over: Partial<CommandSpec> = {}) =>
  runCommand({ run: words, cwd: "/", env: { PATH: "/usr/bin:/bin" }, seconds: 20, ...over });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("the check runner", () => {
  it("REPO-2 gives the exit code and the output, and no shell reads the words", async () => {
    const r = await run(["/bin/sh", "-c", "echo out; echo err >&2; exit 7"]);
    expect(r).toMatchObject({ ended: "exit", exit: 7, truncated: false });
    expect(r.output.toString()).toContain("out\n");
    expect(r.output.toString()).toContain("err\n");
    expect((await run(["echo", "$HOME; exit 3", "*"])).output.toString()).toBe("$HOME; exit 3 *\n");
  });

  it("REPO-12 a command gets only the given variables, and no input", async () => {
    const r = await run(["/usr/bin/env"], { env: { PATH: "/usr/bin:/bin", CI: "1" } });
    expect(r.output.toString().trim().split("\n").sort()).toEqual(["CI=1", "PATH=/usr/bin:/bin"]);
    expect(await run(["cat"])).toMatchObject({ ended: "exit", exit: 0 });
  });

  it("VER-18 a program that does not exist, or is not in the given PATH, is not a success", async () => {
    expect(await run(["no-such-program"])).toMatchObject({ ended: "not-started" });
    expect(await run(["node", "-e", "0"], { env: { PATH: "/nowhere" } })).toMatchObject({ ended: "not-started" });
    expect(await run(["/bin/sh", "-c", "kill -9 $$"])).toMatchObject({ ended: "signal" });
  });

  it("VER-18 the time limit stops the command and its child processes", async () => {
    const pid = join(tempFolder(), "pid");
    const r = await run(["/bin/sh", "-c", `sleep 60 & echo $! > '${pid}'; wait`], { seconds: 1 });
    expect(r.ended).toBe("timed-out");
    expect(r.durationMs).toBeLessThan(5000);
    await sleep(100);
    expect(alive(Number(readFileSync(pid, "utf8")))).toBe(false);
  });

  it("VER-18 a process that stays after a good exit is stopped, and does not delay the result", async () => {
    const pid = join(tempFolder(), "pid");
    const r = await run(["/bin/sh", "-c", `sleep 60 & echo $! > '${pid}'`]);
    expect(r).toMatchObject({ ended: "exit", exit: 0 });
    expect(r.durationMs).toBeLessThan(5000);
    expect(existsSync(pid)).toBe(true);
    await sleep(100);
    expect(alive(Number(readFileSync(pid, "utf8")))).toBe(false);
  });

  it("VER-18 a stop by the caller is not a success", async () => {
    const stop = new AbortController();
    setTimeout(() => { stop.abort(); }, 200);
    expect(await run(["sleep", "30"], { signal: stop.signal })).toMatchObject({ ended: "signal" });
    expect((await run(["sleep", "30"], { signal: stop.signal })).ended).not.toBe("exit");
  });

  it("REPO-2 a very large output is cut, and the command continues", async () => {
    const r = await run(["/bin/sh", "-c", "head -c 3000000 /dev/zero; exit 5"], { maxOutputBytes: 1000 });
    expect(r).toMatchObject({ ended: "exit", exit: 5, truncated: true });
    expect(r.output).toHaveLength(1000);
  });
});

describe("the secret patterns", () => {
  // The parts are separate, so that a secret scan of this repository does not find them.
  const join2 = (...p: string[]) => p.join("");
  it.each([
    join2("AKIA", "ABCDEFGHIJKLMNOP"), join2("ghp", "_", "a1".repeat(18)), join2("github", "_pat_", "a1".repeat(20)),
    join2("sk", "-ant-", "a1".repeat(20)), join2("xoxb", "-1234567890-abc"), join2("npm", "_", "a1".repeat(18)),
    join2("eyJ", "hbGciOiJI", ".", "eyJzdWIiOiIx", ".", "c2lnbmF0dXJl"),
    join2("-----BEGIN RSA PRIVATE", " KEY-----\nabc\n-----END RSA PRIVATE", " KEY-----"), join2("-----BEGIN PRIVATE", " KEY-----\ncut"),
  ])("VER-11 hides a known form (%#)", (secret) => {
    const text = hideSecrets(Buffer.from(`before ${secret}`)).toString();
    expect(text).toBe("before [secret hidden]");
  });

  it("VER-11 hides a password in an address also if it is not ASCII text", () => {
    // In UTF-8, the last byte of these characters is 0xA0 or 0x85. They are not white space.
    for (const password of ["p\u00e0ss", "\u00e0", "p\u00a0ss", "p\u0145ss", "\u4e20\u3000x"])
      for (const user of ["me", "\u00e0"])
        expect(hideSecrets(Buffer.from(["https://", user, ":", password, "@example.com/x"].join(""))).toString()).toBe(`https://${user}:[secret hidden]@example.com/x`);
    // Usual white space still ends an address.
    for (const space of [" ", "\t", "\n"]) expect(hideSecrets(Buffer.from(`https://me:a${space}b@c`)).toString()).toBe(`https://me:a${space}b@c`);
  });

  it("VER-11 hides each form of an sk- key, also in a path, and keeps a usual file name", () => {
    const tail = "aB3-xY_9".repeat(6);
    for (const form of ["ant-api03-", "proj-", "svcacct-", "admin-", "or-v1-", ""]) {
      const key = join2("sk", "-", form, tail);
      expect(hideSecrets(Buffer.from(`docs/${key}.md`)).toString()).toBe("docs/[secret hidden].md");
    }
    for (const key of [join2("sk", "-", "a1b2c3d4e5".repeat(4)), join2("sk", "-", "abcdefghij".repeat(3), "7"), join2("sk", "-ant-", "abcdefghij".repeat(3)), join2("sk", "-proj-", "abcdefghij".repeat(3))])
      expect(hideSecrets(Buffer.from(key)).toString()).toBe("[secret hidden]");
    for (const path of ["docs/sk-translation-guide-for-users.md", "src/sk-locale_messages_for_the_invoice.ts"]) expect(hideSecrets(Buffer.from(path)).toString()).toBe(path);
  });

  it("VER-11 the time for a long text with many starts of a key stays small", () => {
    const text = "sk-".repeat(300_000);
    const start = performance.now();
    expect(hideSecrets(Buffer.from(text)).toString()).toBe(text);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("VER-11 hides a password in an address, an authorization header, and a given value, and keeps other bytes", () => {
    expect(hideSecrets(Buffer.from("https://me:pass-word@example.com/x")).toString()).toBe("https://me:[secret hidden]@example.com/x");
    expect(hideSecrets(Buffer.from("Authorization: Bearer abcdefghij")).toString()).toBe("Authorization: Bearer [secret hidden]");
    expect(hideSecrets(Buffer.from("x=väl.ue$1 y"), ["väl.ue$1"]).toString()).toBe("x=[secret hidden] y");
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    expect(hideSecrets(bytes).equals(bytes)).toBe(true);
    expect(hideSecrets(Buffer.from("sha256:abc https://example.com:8080/a@b"), ["1"]).toString()).toBe("sha256:abc https://example.com:8080/a@b");
  });
});
