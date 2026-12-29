import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Action, DecisionValue } from "@harness/contracts";
import { RunLog, POLICY, makeAction, makeInit } from "@harness/contracts/testing";
import { readSigningKey } from "@harness/control-plane";
import { Redactor, openStorage } from "@harness/runtime/log";
import { SampleRepo, tempFolder } from "@harness/verification/testing";

const BIN = join(import.meta.dirname, "../dist/src/bin.js");
/** The home folder is always a temporary folder: these commands must never touch the real `~/.harness`. */
const environment = (home: string) => ({ PATH: process.env["PATH"], HOME: home });

function harness(home: string, cwd: string, ...args: string[]) {
  if (!existsSync(BIN)) throw new Error("build the packages first: pnpm typecheck");
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: environment(home) });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("harness init", () => {
  it("ORG-7 makes the files in the home folder, and a second command changes nothing", () => {
    const home = tempFolder(), key = join(home, ".harness/keys/signing.pem");
    const first = harness(home, home, "init", "--org", "acme", "--person=ann");
    expect([first.code, first.out.match(/^created: /gm)?.length]).toEqual([0, 3]);
    const text = readFileSync(key, "utf8");
    const second = harness(home, home, "init", "--org", "other");
    expect([second.code, second.out.match(/^not changed: /gm)?.length, second.out.includes("created")]).toEqual([0, 3, false]);
    expect(readFileSync(key, "utf8")).toBe(text);
    expect(readFileSync(join(home, ".harness/org.yaml"), "utf8")).toContain("org: acme");
    for (const line of text.split("\n").filter((l) => l !== "")) expect(first.out + first.err + second.out + second.err).not.toContain(line);
  });

  it("ORG-7 commands at the same time make one key and one organization, and each one is successful", async () => {
    const home = tempFolder();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => new Promise<{ code: number | null; out: string }>((done) => {
      const p = spawn(process.execPath, [BIN, "init", "--org", `org-${i}`], { cwd: home, env: environment(home), stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      p.stdout.on("data", (d: Buffer) => { out += d.toString(); });
      p.on("close", (code) => { done({ code, out }); });
    })));
    expect(results.map((r) => r.code)).toEqual(Array(6).fill(0));
    for (const f of ["signing.pem", "organization.yaml", "org.yaml"]) expect(results.filter((r) => new RegExp(`^created: .*/${f}$`, "m").test(r.out)).length, f).toBe(1);
    const winner = results.findIndex((r) => /^created: .*org\.yaml$/m.test(r.out));
    expect(readFileSync(join(home, ".harness/org.yaml"), "utf8")).toContain(`org: org-${winner}\n`);
    expect(readSigningKey(join(home, ".harness")).id).toMatch(/^[0-9a-f]{64}$/);
    expect(readdirSync(join(home, ".harness/keys"))).toEqual(["signing.pem"]);
  });

  it.each([["x"], ["--force"], ["--org", "../x"], ["--image", "sandbox:latest"], ["--org"]])("ORG-7 init %s gives code 64 and makes nothing", (...args) => {
    const home = tempFolder();
    expect(harness(home, home, "init", ...args).code).toBe(64);
    expect(readdirSync(home)).toEqual([]);
  });

  it("ORG-7 a key that other users can read gives code 64, and the message does not contain it", () => {
    const home = tempFolder();
    harness(home, home, "init");
    const key = join(home, ".harness/keys/signing.pem"), text = readFileSync(key, "utf8");
    rmSync(key);
    writeFileSync(key, text, { mode: 0o644 });
    const r = harness(home, home, "init");
    expect([r.code, r.err]).toEqual([64, expect.stringContaining("other users have a permission")]);
    expect(r.err + r.out).not.toContain(text.split("\n")[1]);
    expect(readFileSync(key, "utf8")).toBe(text);
  });
});

const TABLE = (expect: string) => `schema_version: 1\ncases:\n  - { name: "a push\\u001b[2J", action: git.push, target: main, expect: ${expect} }\n`;
const POLICY_TEXT = "schema_version: 2\nactions: { git.push: { allow: ['agent/*'], deny: [main] } }\n";
function repository(files: Record<string, string>) {
  const repo = new SampleRepo();
  repo.write(files);
  return repo;
}

describe("harness policy test", () => {
  it("POL-11 code 0 only if each case agrees, with no organization and no token", () => {
    const home = tempFolder(), repo = repository({ ".harness/policy.yaml": POLICY_TEXT, ".harness/policy-tests.yaml": TABLE("deny"), "sub/x": "" });
    const good = harness(home, join(repo.dir, "sub"), "policy", "test");
    expect([good.code, good.out]).toEqual([0, expect.stringContaining("1 cases of the table and 15 cases of the baseline: 0 failed")]);
    expect(good.out).toContain("(repository.git.push.deny.main)");
    expect(good.out).not.toContain("\u001b");
    repo.write({ ".harness/policy-tests.yaml": TABLE("allow") });
    const bad = harness(home, repo.dir, "policy", "test");
    expect([bad.code, bad.out]).toEqual([1, expect.stringMatching(/^FAILED: case: a push/m)]);
    expect(readdirSync(home)).toEqual([]);
  });

  it("POL-11 an absent, incorrect, or linked file gives code 64, never 0", () => {
    const home = tempFolder(), table = ".harness/policy-tests.yaml", start = { ".harness/policy.yaml": POLICY_TEXT, [table]: TABLE("deny") };
    const code = (change: (repo: SampleRepo) => void, ...args: string[]) => { const repo = repository(start); change(repo); return harness(home, repo.dir, "policy", "test", ...args).code; };
    const target = join(tempFolder(), "t");
    writeFileSync(target, TABLE("deny"));
    expect(code((r) => { r.write({ [table]: null }); })).toBe(64);
    expect(code((r) => { r.write({ ".harness/policy.yaml": null }); })).toBe(64);
    expect(code((r) => { r.write({ ".harness/policy.yaml": "schema_version: 2\nactons: {}" }); })).toBe(64);
    expect(code((r) => { r.write({ [table]: { link: target } }); })).toBe(64);
    expect(code((r) => { rmSync(join(r.dir, ".harness"), { recursive: true }); const d = tempFolder(); mkdirSync(join(d, "h")); writeFileSync(join(d, "h/policy.yaml"), POLICY_TEXT); writeFileSync(join(d, "h/policy-tests.yaml"), TABLE("deny")); symlinkSync(join(d, "h"), join(r.dir, ".harness")); })).toBe(64);
    expect(code(() => undefined, "x")).toBe(64);
    expect(code(() => undefined)).toBe(0);
  });
});

describe("harness policy replay", () => {
  async function recorded(home: string, decisions: [Action, DecisionValue, string][]) {
    harness(home, home, "init");
    const log = new RunLog();
    log.add("run.state", { to: "created", init: makeInit() });
    log.add("run.state", { from: "created", to: "preparing", cause: "started" });
    log.add("policy.recorded", { policy: POLICY });
    for (const [action, decision, rule_id] of decisions) {
      log.add("action.requested", { action });
      log.add("action.decision", { action, decision, rule_id, policy_hash: POLICY.hash });
    }
    const storage = openStorage(join(home, ".local/state/runotter/log.db"), new Redactor());
    expect(await storage.append(log.events)).toEqual({ ok: true, repeated: false });
    storage.close();
  }

  it("POL-12 shows each different decision of the recorded actions, and changes nothing", async () => {
    const home = tempFolder(), file = join(home, "proposal.yaml");
    await recorded(home, [[makeAction("git.push", "agent/1"), "allow", "repository.git.push.allow.agent/*"], [makeAction("git.push", "main"), "deny", "default.git.push"], [makeAction("fs.read", ".env"), "deny", "baseline.fs.read.credential"]]);
    writeFileSync(file, "schema_version: 2\nactions: { git.push: { ask: ['agent/*'] } }");
    const r = harness(home, home, "policy", "replay", file);
    expect(r.err).toBe("");
    expect(r.out).toContain("git.push agent/1: allow (repository.git.push.allow.agent/*) -> ask (repository.git.push.ask.agent/*)");
    expect(r.out).toContain("1 runs, 2 decisions compared, 1 different, 0 runs not read");
    expect(r.code).toBe(0);
    expect(harness(home, home, "policy", "replay", file).out).toBe(r.out);
  });

  it("POL-12 an absent log, organization, or file, and an incorrect policy give code 64, and no log is made", () => {
    const home = tempFolder(), file = join(home, "proposal.yaml");
    writeFileSync(file, "schema_version: 2");
    expect(harness(home, home, "policy", "replay", file).err).toContain("harness init");
    harness(home, home, "init");
    expect(harness(home, home, "policy", "replay", file)).toMatchObject({ code: 64, err: expect.stringContaining("no recorded actions") as string });
    expect(existsSync(join(home, ".local"))).toBe(false);
    for (const args of [[], [file, file], [join(home, "absent")], [home]]) expect(harness(home, home, "policy", "replay", ...args).code).toBe(64);
    writeFileSync(file, "schema_version: 2\ntier: 7");
    expect(harness(home, home, "policy", "replay", file).code).toBe(64);
  });
});
