import assert from "node:assert/strict";
import { type ArchiveEntry, type ExecRequest, PROTECTED_PATHS, type SandboxPort, type SandboxSpec, SANDBOX_VERIFY, hashBytes } from "../../src/index.ts";
import { archiveOf, file, filesOf, fromText, link } from "../archive.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { POLICY, commit } from "../samples.ts";

export const makeSandboxSpec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  run_id: "0042", purpose: "implementation", image: POLICY.sandbox.image, writable: true, read_only_paths: [...PROTECTED_PATHS], masked_paths: [], hosts: [],
  limits: { cpus: 2, memory_mb: 2048, processes: 128, disk_mb: 1024, seconds: 1800 }, ...over,
});
const VERIFICATION = { purpose: "verification", candidate_sha: commit("c") } as const;
const never = () => new AbortController().signal;
const command = (words: ExecRequest["command"], over: Partial<ExecRequest> = {}): ExecRequest => ({ command: words, timeout_ms: 5000, max_output_bytes: 10_000, ...over });

async function created(s: SandboxPort, over: Partial<SandboxSpec> = {}): Promise<string> {
  const r = await s.create(makeSandboxSpec(over), never());
  assert.ok(r.ok, JSON.stringify(r));
  return r.container_id;
}
async function withFiles(s: SandboxPort, entries: readonly ArchiveEntry[], over: Partial<SandboxSpec> = {}): Promise<string> {
  const id = await created(s, over);
  assert.deepEqual(await s.copyIn(id, archiveOf(entries), never()), { ok: true });
  return id;
}
async function run(s: SandboxPort, id: string, words: ExecRequest["command"], over: Partial<ExecRequest> = {}) {
  const r = await s.exec(id, command(words, over), never());
  assert.ok(r.ok, JSON.stringify(r));
  return r.result;
}
async function output(s: SandboxPort, id: string) {
  assert.deepEqual(await s.stop(id), { ok: true });
  const r = await s.copyOut(id, never());
  assert.ok(r.ok, JSON.stringify(r));
  return { files: await filesOf(r.archive), placeholders: r.placeholder_paths, masked: r.masked_paths };
}

/**
 * The commands that each implementation must have: `echo`, `sleep`, `cat` with a path or with the standard input,
 * `mv <from> <to>`, and `write <path> <text>`, which writes a file and ends with a code that is not 0 if it cannot.
 */
export const sandboxSuite: ContractSuite<SandboxPort> = {
  port: "sandbox",
  cases: [
    contractCase("SBX-1 VER-1 a run has one container for each purpose, and a removed container is gone", async (s) => {
      const id = await created(s);
      assert.deepEqual(await s.create(makeSandboxSpec(), never()), { ok: false, reason: "run-has-container" });
      const verification = await created(s, VERIFICATION);
      const other = await created(s, { run_id: "0043" });
      assert.equal(new Set([id, verification, other]).size, 3);
      await s.remove(id);
      await s.remove(id);
      assert.deepEqual(await s.exec(id, command(["echo", "a"]), never()), { ok: false, reason: "unknown-container" });
      assert.deepEqual((await s.list()).map((c) => [c.run_id, c.purpose]).sort(), [["0042", "verification"], ["0043", "implementation"]]);
      await created(s);
    }),
    contractCase("SBX-2 refuses a specification that leaves a protected path writable", async (s) => {
      for (const path of PROTECTED_PATHS)
        assert.deepEqual(await s.create(makeSandboxSpec({ read_only_paths: PROTECTED_PATHS.filter((p) => p !== path) }), never()), { ok: false, reason: "invalid" });
      assert.deepEqual(await s.list(), []);
    }),
    contractCase("SBX-4 refuses a specification without a full set of limits", async (s) => {
      for (const key of ["cpus", "memory_mb", "processes", "disk_mb", "seconds"] as const)
        assert.deepEqual(await s.create(makeSandboxSpec({ limits: { ...makeSandboxSpec().limits, [key]: 0 } }), never()), { ok: false, reason: "invalid" });
    }),
    contractCase("SBX-3 VER-1 refuses a Git service, a pattern, and a verification with no commit", async (s) => {
      for (const over of [{ hosts: ["github.com"] }, { hosts: ["*.npmjs.org"] }, { purpose: "verification" as const }, { candidate_sha: commit("c") }])
        assert.deepEqual(await s.create(makeSandboxSpec(over), never()), { ok: false, reason: "invalid" }, JSON.stringify(over));
    }),
    contractCase("SBX-7 needs an image with a digest and shows it", async (s) => {
      assert.deepEqual(await s.create(makeSandboxSpec({ image: "sandbox:latest" }), never()), { ok: false, reason: "invalid" });
      await created(s);
      assert.equal((await s.list())[0]?.image, POLICY.sandbox.image);
    }),
    contractCase("SBX-4 VER-12 stops a command at its time limit, and it has no exit code", async (s) => {
      const r = await run(s, await created(s), ["sleep", "60"], { timeout_ms: 50 });
      assert.deepEqual([r.end, r.exit_code], ["timed-out", undefined]);
    }),
    contractCase("RUN-13 an abort stops a command, and it has no result", async (s) => {
      const id = await created(s);
      const stop = new AbortController();
      const running = s.exec(id, command(["sleep", "600"], { timeout_ms: 60_000 }), stop.signal);
      stop.abort();
      assert.deepEqual(await running, { ok: false, reason: "aborted" });
      assert.deepEqual(await s.exec(id, command(["echo", "a"]), stop.signal), { ok: false, reason: "aborted" });
      assert.equal((await run(s, id, ["echo", "a"])).exit_code, 0);
    }),
    contractCase("VER-12 gives the bytes, the exit code, the time, and the hash of a command", async (s) => {
      const id = await created(s);
      const bytes = new Uint8Array([0, 255, 10, 13, 128]);
      const r = await run(s, id, ["cat"], { stdin: bytes });
      assert.deepEqual([r.end, r.exit_code, [...r.stdout], r.truncated], ["exited", 0, [...bytes], false]);
      assert.equal(r.output_hash, hashBytes(bytes));
      assert.ok(r.duration_ms >= 0 && !Number.isNaN(Date.parse(r.started_at)));
      const bad = await run(s, id, ["cat", "absent"]);
      assert.ok(bad.end === "exited" && bad.exit_code !== 0 && bad.stderr.length > 0);
    }),
    contractCase("VER-12 cuts an output above its limit and says so", async (s) => {
      const r = await run(s, await created(s), ["echo", "a".repeat(100)], { max_output_bytes: 10 });
      assert.deepEqual([fromText(r.stdout), r.truncated, r.exit_code], ["a".repeat(10), true, 0]);
    }),
    contractCase("SBX-2 accepts files only before the first command, and stores a link as a link", async (s) => {
      const id = await withFiles(s, [file("src/a.ts", "one"), link("to-host", "/etc/passwd")]);
      assert.equal(fromText((await run(s, id, ["cat", "src/a.ts"])).stdout), "one");
      const refused = await s.copyIn(id, archiveOf([file("b")]), never());
      assert.equal(refused.ok, false);
      const { files } = await output(s, id);
      assert.deepEqual([files["src/a.ts"], files["to-host"]], ["one", "(link)"]);
      const late = await created(s, { run_id: "0043" });
      await run(s, late, ["echo", "a"]);
      assert.deepEqual(await s.copyIn(late, archiveOf([file("b")]), never()), { ok: false, reason: "already-started" });
    }),
    contractCase("SBX-2 refuses files in which a protected or masked path goes through a link", async (s) => {
      for (const [n, [entry, masked]] of ([[link(".harness", "other"), []], [link(".github", "other"), []], [link("config", "other"), ["config/.env"]]] as const).entries()) {
        const id = await created(s, { run_id: `link-${n}`, masked_paths: [...masked] });
        assert.deepEqual(await s.copyIn(id, archiveOf([entry, file("other/x")]), never()), { ok: false, reason: "link-in-path" });
      }
    }),
    contractCase("POL-5 the agent cannot change a protected path, also if the commit does not have it", async (s) => {
      const id = await withFiles(s, [file(".harness/policy.yaml", "tier: 0"), file("src/a.ts", "one")]);
      for (const path of [".harness/policy.yaml", ".harness/new", ".github/workflows/ci.yml"]) assert.notEqual((await run(s, id, ["write", path, "x"])).exit_code, 0, path);
      assert.equal((await run(s, id, ["write", "src/b.ts", "two"])).exit_code, 0);
      const { files, placeholders } = await output(s, id);
      assert.ok(placeholders.length > 0 && !placeholders.includes(".harness"));
      const kept = Object.entries(files).filter(([p]) => !placeholders.some((x) => p === x || p.startsWith(`${x}/`)));
      assert.deepEqual(Object.fromEntries(kept), { ".harness/policy.yaml": "tier: 0", "src/a.ts": "one", "src/b.ts": "two" });
    }),
    contractCase("POL-22 a masked file is empty in the container, and the result names it", async (s) => {
      for (const over of [{}, VERIFICATION]) {
        const id = await withFiles(s, [file(".env", "KEY=1"), file("a", "1")], { masked_paths: [".env", "absent.pem"], ...over });
        const r = await run(s, id, ["cat", ".env"]);
        assert.deepEqual([r.exit_code, r.stdout.length], [0, 0]);
        assert.notEqual((await run(s, id, ["write", ".env", "x"])).exit_code, 0);
        assert.deepEqual((await output(s, id)).masked, [".env"]);
      }
    }),
    contractCase("POL-22 the masks of each new container apply to the volume that exists, also to a folder", async (s) => {
      const first = await withFiles(s, [file(".env", "KEY=1"), file("secrets/k", "KEY=2"), file("a", "1")]);
      await s.remove(first);
      const id = await created(s, { masked_paths: [".env", "secrets"] });
      for (const path of [".env", "secrets/k"]) assert.equal((await run(s, id, ["cat", path])).stdout.length, 0, path);
      assert.notEqual((await run(s, id, ["write", "secrets/new", "x"])).exit_code, 0);
      const { files, masked } = await output(s, id);
      assert.deepEqual([...masked].sort(), [".env", "secrets"]);
      assert.ok(!JSON.stringify(files).includes("KEY="));
      // Without this, a new commit would contain an empty file in place of the one of the current candidate commit.
      for (const path of [".env", "secrets/k"]) if (files[path] !== undefined) assert.ok(masked.some((m) => path === m || path.startsWith(`${m}/`)), path);
    }),
    contractCase("POL-22 the content of a masked file is not in the volume, also for a later container with no mask", async (s) => {
      const first = await withFiles(s, [file(".env", "KEY=1"), file("secrets/k", "KEY=2"), file("a", "1")], { masked_paths: [".env", "secrets"] });
      await s.remove(first);
      const { files } = await output(s, await created(s));
      assert.equal(files["a"], "1");
      assert.ok(!JSON.stringify(files).includes("KEY="));
    }),
    contractCase("SBX-2 no rename moves a protected or masked path, also not with its parent folder", async (s) => {
      const id = await withFiles(s, [file("config/.env", "KEY=1"), file("config/a", "1"), file(".github/workflows/ci.yml", "on: push"), file("src/a", "1")], { masked_paths: ["config/.env"] });
      for (const [from, to] of [["config", "other"], ["config/.env", "b"], [".github", "other"], ["src/a", ".github/workflows/b.yml"]] as const)
        assert.notEqual((await run(s, id, ["mv", from, to])).exit_code, 0, from);
      assert.equal((await run(s, id, ["mv", "src/a", "src/b"])).exit_code, 0);
      const { files } = await output(s, id);
      assert.deepEqual([files["src/b"], files[".github/workflows/ci.yml"], files["src/a"]], ["1", "on: push", undefined]);
    }),
    contractCase("VER-1 the verify scripts are outside the worktree and read-only, and only in a verification", async (s) => {
      const id = await created(s, VERIFICATION);
      assert.deepEqual(await s.copyIn(id, archiveOf([link("verify", "/verify"), file("a", "1")]), never()), { ok: true });
      assert.deepEqual(await s.copyIn(id, archiveOf([file("check.sh", "target")]), never(), "verify"), { ok: true });
      assert.equal(fromText((await run(s, id, ["cat", `${SANDBOX_VERIFY}/check.sh`])).stdout), "target");
      assert.notEqual((await run(s, id, ["write", `${SANDBOX_VERIFY}/check.sh`, "x"])).exit_code, 0);
      assert.equal((await output(s, id)).files["check.sh"], undefined);
      const other = await created(s, { run_id: "0043" });
      assert.deepEqual(await s.copyIn(other, archiveOf([file("check.sh")]), never(), "verify"), { ok: false, reason: "invalid" });
    }),
    contractCase("RUN-3 with no write access, no file changes", async (s) => {
      const id = await withFiles(s, [file("a", "1")], { writable: false });
      assert.notEqual((await run(s, id, ["write", "a", "2"])).exit_code, 0);
      assert.equal((await output(s, id)).files["a"], "1");
    }),
    contractCase("SBX-10 gives the files only after the stop, with the last write, and then no command operates", async (s) => {
      const id = await withFiles(s, [file("a", "1")]);
      assert.deepEqual(await s.copyOut(id, never()), { ok: false, reason: "not-stopped" });
      await run(s, id, ["write", "a", "2"]);
      assert.equal((await output(s, id)).files["a"], "2");
      assert.deepEqual(await s.exec(id, command(["echo", "a"]), never()), { ok: false, reason: "stopped" });
      assert.deepEqual(await s.stop(id), { ok: true });
    }),
    contractCase("RUN-12 the volume of the implementation stays for the next container, and the one of a verification does not", async (s) => {
      const first = await s.create(makeSandboxSpec(), never());
      assert.ok(first.ok && first.volume === "new");
      await s.copyIn(first.container_id, archiveOf([file("a", "1")]), never());
      await run(s, first.container_id, ["write", "a", "2"]);
      await s.remove(first.container_id);
      const next = await s.create(makeSandboxSpec(), never());
      assert.ok(next.ok && next.volume === "existing");
      assert.deepEqual(await s.copyIn(next.container_id, archiveOf([file("a", "3")]), never()), { ok: false, reason: "volume-has-content" });
      assert.equal(fromText((await run(s, next.container_id, ["cat", "a"])).stdout), "2");
      for (let n = 0; n < 2; n++) {
        const v = await s.create(makeSandboxSpec(VERIFICATION), never());
        assert.ok(v.ok && v.volume === "new");
        await s.copyIn(v.container_id, archiveOf([file("a")]), never());
        await s.remove(v.container_id);
      }
    }),
    contractCase("RUN-13 removes the volumes of a run after its containers, also a second time", async (s) => {
      const id = await withFiles(s, [file("a")]);
      assert.deepEqual(await s.listVolumes(), ["0042"]);
      assert.deepEqual(await s.removeVolumes("0042"), { ok: false, reason: "volume-in-use" });
      await s.remove(id);
      assert.deepEqual(await s.removeVolumes("0042"), { ok: true });
      assert.deepEqual(await s.removeVolumes("0042"), { ok: true });
      assert.deepEqual(await s.listVolumes(), []);
    }),
    contractCase("SBX-3 POL-17 the list of hosts can only become smaller", async (s) => {
      const id = await created(s, { hosts: ["a.com", "b.com"] });
      assert.deepEqual(await s.setNetwork(id, ["a.com"]), { ok: true });
      assert.deepEqual(await s.setNetwork(id, ["a.com"]), { ok: true });
      assert.deepEqual(await s.setNetwork(id, ["a.com", "b.com"]), { ok: false, reason: "larger-network" });
      assert.deepEqual(await s.setNetwork(id, []), { ok: true });
      assert.deepEqual(await s.setNetwork(id, ["a.com"]), { ok: false, reason: "larger-network" });
    }),
    contractCase("SBX-1 after the end of all processes, the container accepts the next command", async (s) => {
      const id = await withFiles(s, [file("a", "1")]);
      assert.deepEqual(await s.endProcesses(id), { ok: true });
      assert.equal(fromText((await run(s, id, ["cat", "a"])).stdout), "1");
      assert.deepEqual(await s.endProcesses("unknown"), { ok: false, reason: "unknown-container" });
    }),
  ],
};
