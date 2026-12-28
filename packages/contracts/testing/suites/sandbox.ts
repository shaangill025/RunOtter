import assert from "node:assert/strict";
import { PROTECTED_PATHS, type SandboxPort, type SandboxSpec } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { hash } from "../samples.ts";

export const makeSandboxSpec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  run_id: "0042", image_digest: hash("image"), workspace: "/work/0042", read_only_paths: [...PROTECTED_PATHS], network_allowlist: [],
  limits: { cpus: 2, memory_mb: 2048, processes: 128, seconds: 1800 }, ...over,
});

async function created(s: SandboxPort, over: Partial<SandboxSpec> = {}): Promise<string> {
  const r = await s.create(makeSandboxSpec(over));
  assert.ok(r.ok, JSON.stringify(r));
  return r.container_id;
}

/** `echo` and a command that does not end are the only commands that each implementation must have. */
export const sandboxSuite: ContractSuite<SandboxPort> = {
  port: "sandbox",
  cases: [
    contractCase("SBX-1 a run has one container, and a removed container is gone", async (s) => {
      const id = await created(s);
      assert.deepEqual(await s.create(makeSandboxSpec()), { ok: false, reason: "run-has-container" });
      const other = await created(s, { run_id: "0043" });
      assert.notEqual(id, other);
      await s.remove(id);
      await s.remove(id);
      assert.deepEqual(await s.exec(id, ["echo", "a"], 1000), { ok: false, reason: "unknown-container" });
      assert.deepEqual((await s.list()).map((c) => c.run_id), ["0043"]);
      await created(s);
    }),
    contractCase("SBX-2 refuses a specification that leaves a protected path writable", async (s) => {
      for (const path of PROTECTED_PATHS)
        assert.deepEqual(await s.create(makeSandboxSpec({ read_only_paths: PROTECTED_PATHS.filter((p) => p !== path) })), { ok: false, reason: "invalid" });
      assert.deepEqual(await s.list(), []);
    }),
    contractCase("SBX-4 refuses a specification without a full set of limits", async (s) => {
      for (const key of ["cpus", "memory_mb", "processes", "seconds"] as const)
        assert.deepEqual(await s.create(makeSandboxSpec({ limits: { ...makeSandboxSpec().limits, [key]: 0 } })), { ok: false, reason: "invalid" });
    }),
    contractCase("SBX-4 stops a command at its time limit", async (s) => {
      const r = await s.exec(await created(s), ["sleep", "60"], 50);
      assert.ok(r.ok);
      assert.deepEqual([r.result.timed_out, r.result.exit_code], [true, null]);
    }),
    contractCase("SBX-7 needs a full image digest and shows it", async (s) => {
      assert.deepEqual(await s.create(makeSandboxSpec({ image_digest: "sha256:latest" })), { ok: false, reason: "invalid" });
      await created(s);
      assert.equal((await s.list())[0]?.image_digest, hash("image"));
    }),
    contractCase("SBX-1 gives the output and the exit code of a command", async (s) => {
      const r = await s.exec(await created(s), ["echo", "ready"], 1000);
      assert.deepEqual(r, { ok: true, result: { exit_code: 0, stdout: "ready\n", stderr: "", timed_out: false } });
    }),
  ],
};
