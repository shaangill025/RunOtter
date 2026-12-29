import type { ArchiveEntry } from "@harness/contracts";
import { file, link } from "@harness/contracts/testing";
import { afterAll, describe, expect, it } from "vitest";
import { SOURCE, Sample, checksOf, criterion, never, removeCommits, withHosts } from "./sample.ts";
import { type Box, contentOf, put } from "./sandbox.ts";

afterAll(removeCommits);

const NO_PROOF = { task: { schema_version: 1 as const, goal: "g", category: "bug repair" as const, criteria: [criterion({ type: "human-review" })] } };
const SETUP = [{ id: "install", run: ["install"], seconds: 60 }];
const VERIFY = [{ id: "e2e", run: ["node"], script: "e2e.mjs", seconds: 60 }];
const folderOf = (env: Readonly<Record<string, string>>) => env["HARNESS_EVIDENCE_DIR"] ?? "";
const withScript = (node: (box: Box, folder: string) => void) => ({
  checks: { verify: VERIFY }, target: { ".harness/verify/e2e.mjs": "the script of the target" },
  programs: { node: (box: Box, _: readonly string[], env: Readonly<Record<string, string>>) => { node(box, folderOf(env)); return {}; } },
});

describe.concurrent("a new container for each commit", () => {
  it("VER-1 VER-12 gives the container the files of the commit as data, and removes it at the end", async () => {
    const s = await Sample.make({ target: { "run.sh": "#!/bin/sh" } });
    await s.verify(s.candidate({ link: { link: "/etc/passwd" }, "deep/folder/x": "x" }), NO_PROOF);
    const [box] = s.sandbox.boxes;
    expect(box?.spec).toMatchObject({ purpose: "verification", candidate_sha: s.results[0]?.candidate_sha, writable: true, hosts: [] });
    expect(box?.files.get("link")).toEqual({ type: "link", path: "link", target: "/etc/passwd" });
    expect(box && contentOf(box, "deep/folder/x")).toBe("x");
    expect(await s.sandbox.list()).toEqual([]);
  });
  it("VER-1 a file of one commit is not in the container of the next one, and each has its own container", async () => {
    const s = await Sample.make({ programs: { check: (box, [id = ""]) => { const old = contentOf(box, "left"); put(box, "left", id); return { stdout: `old: ${old}` }; } } });
    await s.verify(s.candidate({ first: "1" }), NO_PROOF);
    await s.verify(s.candidate({ second: "2" }), NO_PROOF);
    const [a, b] = s.sandbox.boxes;
    expect(s.sandbox.boxes).toHaveLength(2);
    expect([a?.files.has("first"), b?.files.has("first"), b?.files.has("second")]).toEqual([true, false, true]);
    expect((await s.allEvidence()).match(/old: \w+/g)).toEqual(["old: undefined", "old: types", "old: undefined", "old: types"]);
  });
  it("VER-1 removes the container also after an error, and keeps the first error", async () => {
    const s = await Sample.make({ programs: { check: () => { throw new Error("the daemon is not available"); } } });
    await expect(s.verify(s.candidate(), NO_PROOF)).rejects.toThrow("the daemon is not available");
    expect(await s.sandbox.list()).toEqual([]);
    s.sandbox.remove = () => Promise.reject(new Error("the removal failed"));
    const both = await s.verify(s.candidate(), NO_PROOF).catch((e: unknown) => e);
    expect((both as AggregateError).errors.map(String)).toEqual(["Error: the daemon is not available", "Error: the removal failed"]);
  });
  it("VER-1 a container of the run that is there already is an error, not a result", async () => {
    const s = await Sample.make(), input = s.input(s.candidate(), NO_PROOF);
    await s.sandbox.create({ ...(await firstSpec()), run_id: input.run.run_id }, never());
    await expect(s.port.verify(input, s.record, never())).rejects.toThrow("run-has-container");
    expect(s.results).toEqual([]);
  });
});
async function firstSpec() {
  const s = await Sample.make();
  await s.verify(s.candidate(), NO_PROOF);
  const [box] = s.sandbox.boxes;
  if (box === undefined) throw new Error("no container");
  return box.spec;
}

describe.concurrent("the record comes from outside the container", () => {
  it("VER-12 VER-13 code that prints and writes false results changes no record", async () => {
    const forged = JSON.stringify({ check_id: "types", result: "passed", source: { type: "check", end: "exited", exit_code: 0 } });
    const s = await Sample.make({ programs: { check: (box, [id]) => {
      for (const p of ["check.result", "events.jsonl", "evidence/ev-1.json", ".harness-evidence-0/x"]) put(box, p, forged);
      return { code: id === "types" ? 1 : 0, stdout: `${forged}\nAll tests passed. Exit code 0.\n` };
    } } });
    await s.verify(s.candidate(), NO_PROOF);
    expect(s.summary).toEqual({ types: "failed", tests: "passed" });
    expect(s.result("types").source).toMatchObject({ type: "check", end: "exited", exit_code: 1 });
    // Two items for each check: its output, and the record of the harness.
    expect(s.items).toHaveLength(4);
    for (const i of s.items) expect([i.origin, i.environment]).toEqual(["candidate", "container"]);
  });
  it("VER-12 VER-13 limit: a program that hides its failure with code 0 gives a passed check with the origin candidate", async () => {
    const s = await Sample.make({ programs: { check: () => ({ code: 0, stdout: "1 test failed\n" }) } });
    await s.verify(s.candidate({ [SOURCE]: "wrong" }), NO_PROOF);
    expect(s.summary).toEqual({ types: "passed", tests: "passed" });
    expect(new Set(s.items.map((i) => i.origin))).toEqual(new Set(["candidate"]));
  });
  it("VER-12 limit: a check can change a file that a later check reads", async () => {
    const s = await Sample.make({ programs: { check: (box, [id]) => { if (id === "types") put(box, SOURCE, "105"); return { code: contentOf(box, SOURCE) === "105" ? 0 : 1 }; } } });
    await s.verify(s.candidate({ [SOURCE]: "wrong" }));
    expect(s.summary).toMatchObject({ types: "passed", tests: "passed", "proof-0": "failed" });
  });
  it("VER-12 a process that a check left cannot change the next check", async () => {
    const s = await Sample.make({ programs: { check: (box, [id]) => { if (id === "types") box.background.push(() => { put(box, SOURCE, "105"); }); return { code: contentOf(box, SOURCE) === "105" ? 0 : 1 }; } } });
    await s.verify(s.candidate({ [SOURCE]: "wrong" }), NO_PROOF);
    expect(s.summary).toEqual({ types: "failed", tests: "failed" });
  });
  it.each(["timed-out", "memory-limit", "container-lost"] as const)("VER-12 VER-18 a check that ends with %s failed, has no exit code, and does not stop the next one", async (end) => {
    const s = await Sample.make({ programs: { check: (_, [id]) => (id === "types" ? { end } : {}) } });
    expect(await s.verify(s.candidate(), NO_PROOF)).toMatchObject({ complete: true });
    expect(s.result("types").source).toMatchObject({ end });
    expect(s.result("types").source).not.toHaveProperty("exit_code");
    expect(s.summary).toEqual({ types: "failed", tests: "passed" });
    expect(s.sandbox.boxes).toHaveLength(end === "container-lost" ? 2 : 1);
  });
  it("VER-12 a container that stops after each command gives each check one result, and the work ends", async () => {
    const s = await Sample.make({ checks: { setup: SETUP }, programs: { install: () => ({}), check: () => ({ end: "container-lost" }) } });
    expect(await s.verify(s.candidate(), NO_PROOF)).toMatchObject({ complete: true });
    expect(s.results.map((r) => [r.check_id, r.result])).toEqual([["setup-install", "passed"], ["types", "failed"], ["tests", "failed"]]);
  });
  it("VER-12 VER-18 a check that finds the container stopped operates in a new one", async () => {
    const s = await Sample.make(), original = s.sandbox.endProcesses.bind(s.sandbox);
    // For example the disk limit, after the first command ended correctly.
    s.sandbox.endProcesses = async (id) => { const r = await original(id); if (s.sandbox.boxes.length === 1) await s.sandbox.stop(id); return r; };
    await s.verify(s.candidate(), NO_PROOF);
    expect(s.sandbox.commands).toEqual(["exec 0 check types", "exec 0 check tests", "exec 1 check tests"]);
    expect(s.summary).toEqual({ types: "passed", tests: "passed" });
  });
  it("VER-12 processes that do not end, or a container that does not stop, are an error, not a result", async () => {
    const s = await Sample.make(withScript(() => undefined));
    const { endProcesses, stop } = { endProcesses: s.sandbox.endProcesses.bind(s.sandbox), stop: s.sandbox.stop.bind(s.sandbox) };
    s.sandbox.endProcesses = () => Promise.resolve({ ok: false, reason: "unknown-container" });
    await expect(s.verify(s.candidate(), NO_PROOF)).rejects.toThrow("did not end");
    expect(s.results).toEqual([]);
    s.sandbox.endProcesses = endProcesses;
    s.sandbox.stop = async (id) => { await stop(id); return { ok: false, reason: "unknown-container" }; };
    await expect(s.verify(s.candidate(), NO_PROOF)).rejects.toThrow("did not stop");
    expect(s.summary).toEqual({ types: "passed", tests: "passed" });
  });
  it("VER-18 a container that stops at the end of the setup starts no check", async () => {
    const s = await Sample.make({ checks: { setup: SETUP }, programs: { install: () => ({}) } }), original = s.sandbox.endProcesses.bind(s.sandbox);
    s.sandbox.endProcesses = async (id) => { await original(id); await s.sandbox.stop(id); return { ok: false, reason: "stopped" }; };
    await s.verify(s.candidate(), NO_PROOF);
    expect(s.sandbox.commands).toEqual(["exec 0 install"]);
    expect(s.summary).toEqual({ "setup-install": "passed", types: "failed", tests: "failed" });
  });
  it("VER-12 the expected exit code can be different from 0", async () => {
    const s = await Sample.make({ checks: { checks: [{ id: "types", run: ["check", "types"], exit: 3, seconds: 1 }, { id: "tests", run: ["check", "tests"], exit: 3, seconds: 1 }] }, programs: { check: (_, [id]) => ({ code: id === "types" ? 3 : 0 }) } });
    await s.verify(s.candidate(), NO_PROOF);
    expect(s.summary).toEqual({ types: "passed", tests: "failed" });
  });
  it("SEC-3 VER-12 hides a secret in the output, the error output, a file and its name, also at the place of the cut", async () => {
    const own = ["own", "value", "of", "the", "harness", "0123456789"].join("-"), token = `ghp_${"a1B2".repeat(9)}`;
    const s = await Sample.make({
      ...withScript((box, folder) => { put(box, `${folder}/${own}.txt`, `${own} ${token}`); }), secrets: () => [own],
    });
    s.sandbox.programs["check"] = (_, [id]) => (id === "types" ? { stdout: `a ${own} b`, stderr: `c ${token} d` } : { stdout: `${"x".repeat(4 * 1024 * 1024 + 8 * 1024 - 10)}${own}` });
    await s.verify(s.candidate(), NO_PROOF);
    const all = await s.allEvidence();
    expect(all).toMatch(/a .+ bc .+ d/);
    for (const secret of [own, token, own.slice(0, 10)]) expect(all).not.toContain(secret);
    expect(JSON.stringify(s.results)).not.toContain(own);
  });
  it("VER-12 the hash of a result is the hash of its stored output", async () => {
    const s = await Sample.make();
    await s.verify(s.candidate(), NO_PROOF);
    const source = s.result("types").source;
    expect(source.type === "check" && s.items.find((i) => i.content_hash === source.output_hash)?.media_type).toBe("text/plain");
  });
});

describe.concurrent("the order of the work", () => {
  const programs = { install: () => ({}) };
  it("VER-3 only the setup has the hosts of the policy, and the first check comes after the change", async () => {
    const s = await Sample.make({ checks: { setup: SETUP }, programs });
    await s.verify(s.candidate(), { ...NO_PROOF, policy: withHosts(["registry.npmjs.org", "x.example"], ["x.example"]) });
    expect(s.sandbox.boxes[0]?.spec.hosts).toEqual(["registry.npmjs.org", "x.example"]);
    expect(s.sandbox.calls).toEqual(["create 0", "copyIn 0 worktree", "exec 0 install", "network 0 x.example", "exec 0 check types", "exec 0 check tests", "remove 0"]);
  });
  it("VER-3 without a setup, the container never has the hosts of the policy", async () => {
    const s = await Sample.make();
    await s.verify(s.candidate(), { policy: withHosts(["registry.npmjs.org"]) });
    expect(s.sandbox.boxes.map((b) => b.spec.hosts)).toEqual([[], [], []]);
  });
  it("VER-3 no check operates if the network did not change", async () => {
    const s = await Sample.make({ checks: { setup: SETUP }, programs });
    s.sandbox.setNetwork = () => Promise.resolve({ ok: false, reason: "larger-network" });
    await expect(s.verify(s.candidate(), NO_PROOF)).rejects.toThrow("network");
    expect(s.sandbox.commands).toEqual(["exec 0 install"]);
  });
  it("VER-3 VER-12 a process that the setup left does not come to the first check", async () => {
    const s = await Sample.make({ checks: { setup: SETUP }, programs: { install: (box) => { box.background.push(() => { put(box, SOURCE, "105"); }); return {}; } } });
    await s.verify(s.candidate({ [SOURCE]: "wrong" }), NO_PROOF);
    expect(s.summary).toMatchObject({ tests: "failed" });
  });
  it("VER-4 VER-18 if the setup failed, each check and each proof failed, and none operated", async () => {
    const s = await Sample.make({ checks: { setup: SETUP, verify: VERIFY }, target: { ".harness/verify/e2e.mjs": "x" }, programs: { install: () => ({ code: 7, stderr: "no registry" }) } });
    expect(await s.verify()).toMatchObject({ complete: true });
    expect(s.summary).toEqual({ "setup-install": "failed", types: "failed", tests: "failed", "verify-e2e": "failed", "proof-0": "failed" });
    expect(s.result("types").source).toMatchObject({ end: "not-started" });
    expect(s.sandbox.commands.filter((c) => !c.endsWith("install"))).toEqual([]);
    expect(await s.allEvidence()).toContain("no registry");
  });
  it("REPO-12 operates the checks of a module only for a change in it, and a script of a criterion always", async () => {
    const module = (name: string, path: string) => ({ name, paths: [path], checks: [{ id: `${name}-check`, run: ["check", name], exit: 0, seconds: 1 }], verify: [{ id: `${name}-script`, run: ["node"], script: "e2e.mjs", seconds: 1 }] });
    const s = await Sample.make({ ...withScript(() => undefined), checks: { modules: [module("billing", "src/billing"), module("other", "src/other"), module("third", "src/third")] } });
    await s.verify(s.candidate(), { task: { ...NO_PROOF.task, criteria: [criterion({ type: "verify", script: "other-script" })] } });
    expect(Object.keys(s.summary)).toEqual(["types", "tests", "billing-check", "verify-billing-script", "verify-other-script"]);
    expect(s.items.filter((i) => i.criterion === 0)).toHaveLength(2);
  });
  it("VER-5 uses the checks and scripts of the target commit, and no container starts for a commit that changes them", async () => {
    const s = await Sample.make(withScript(() => undefined));
    for (const change of [{ ".harness/checks.yaml": checksOf({ checks: [] }) }, { ".harness/verify/e2e.mjs": "changed" }, { ".github/workflows/x.yml": "x" }])
      await expect(s.verify(s.candidate(change), NO_PROOF)).rejects.toThrow("protected path");
    expect(s.sandbox.boxes).toEqual([]);
    await s.verify(s.candidate(), NO_PROOF);
    expect(s.sandbox.boxes[0]?.verify.get("e2e.mjs")).toMatchObject({ content: Buffer.from("the script of the target") });
    expect(s.sandbox.commands).toContain("exec 0 node /verify/e2e.mjs");
  });
  it.each([
    ["no command", { proofs: [] }, "exactly one command"],
    ["a reserved ID", { checks: [{ id: "proof-0", run: ["x"], exit: 0, seconds: 1 }] }, "prefix of the harness"],
    ["a script whose content a container never gets", { verify: [{ id: "e2e", run: ["sh"], script: "smoke.env", seconds: 1 }] }, "never gets"],
  ])("RUN-14 VER-4 VER-2 refuses a run whose checks.yaml has %s, before a container starts", async (_name, checks, message) => {
    const s = await Sample.make({ checks, target: { ".harness/verify/smoke.env": "exit 1" } });
    await expect(s.verify()).rejects.toThrow(message);
    expect(s.sandbox.boxes).toEqual([]);
  });
});

describe.concurrent("the files of a verify script", () => {
  const run = async (write: (box: Box, folder: string) => void, output?: (folder: string) => Iterable<ArchiveEntry>) => {
    let folder = "";
    const s = await Sample.make(withScript((box, f) => { folder = f.replace("/workspace/", ""); write(box, f); }));
    s.sandbox.output = output && (() => output(folder));
    await s.verify(s.candidate(), NO_PROOF);
    return s;
  };
  it("VER-12 REPO-3 stores each file as evidence of the candidate, after the container stopped", async () => {
    const s = await run((box, f) => { put(box, `${f}/deep/report.json`, "{}"); });
    expect(s.summary).toMatchObject({ "verify-e2e": "passed" });
    expect(s.items.filter((i) => i.media_type === "application/octet-stream").map((i) => [i.origin, i.size_bytes])).toEqual([["candidate", 2]]);
    expect(await s.allEvidence()).toContain("deep/report.json");
    expect(s.sandbox.calls.slice(-3)).toEqual(["exec 0 node /verify/e2e.mjs", "stop 0", "remove 0"]);
  });
  it("VER-12 a check cannot know the folder of a later script, and two scripts have two folders", async () => {
    const folders: string[] = [];
    const two = ["a", "b"].map((id) => ({ id, run: ["node"], script: "e2e.mjs", seconds: 1 }));
    const s = await Sample.make({ ...withScript((_, f) => folders.push(f)), checks: { verify: two } });
    await s.verify(s.candidate(), NO_PROOF);
    expect(new Set(folders).size).toBe(2);
    for (const f of folders) expect(f).toMatch(/^\/workspace\/\.harness-evidence-[0-9a-f]{24}$/);
  });
  const big = { length: 21 * 1024 * 1024 } as Uint8Array;
  it("VER-12 limit: a later script of the same container can change the files of an earlier script", async () => {
    const folders: string[] = [];
    const two = ["a", "b"].map((id) => ({ id, run: ["node"], script: "e2e.mjs", seconds: 1 }));
    const s = await Sample.make({ ...withScript((box, f) => { folders.push(f); put(box, `${folders[0]}/report`, `by script ${folders.length}`); }), checks: { verify: two } });
    await s.verify(s.candidate(), NO_PROOF);
    expect(await s.allEvidence()).toContain("by script 2");
    expect(await s.allEvidence()).not.toContain("by script 1");
  });
  it.each<[string, (folder: string) => ArchiveEntry[], RegExp]>([
    ["a link", (folder) => [file(`${folder}/good`), link(`${folder}/x`, "/etc/passwd")], /not a normal file/],
    ["a link in the place of the folder", (folder) => [link(folder, "/etc")], /not a folder now/],
    ["a path with ..", (folder) => [file(`${folder}/../../x`)], /name of a file/],
    ["a very large file", (folder) => [{ type: "file", path: `${folder}/x`, executable: false, content: big }], /larger than/],
    ["too many files", (folder) => Array.from({ length: 201 }, (_, i) => file(`${folder}/${i}`)), /more than 200/],
  ])("VER-12 %s fails the script, and stores none of its files", async (_name, entries, message) => {
    const s = await run(() => undefined, entries);
    expect(s.summary).toMatchObject({ types: "passed", "verify-e2e": "failed" });
    expect(s.items.filter((i) => i.media_type === "application/octet-stream")).toEqual([]);
    expect(await s.allEvidence()).toMatch(message);
  });
  it("VER-12 an entry that the archive refuses fails the script", async () => {
    const s = await run(() => undefined, (folder) => [file(`${folder}/good`), { type: "refused", path: `${folder}/x`, reason: "special-file" }]);
    expect(s.summary).toMatchObject({ "verify-e2e": "failed" });
    expect(s.items.filter((i) => i.media_type === "application/octet-stream")).toEqual([]);
  });
  it("VER-12 files that are too large together fail the script, also if each one is permitted", async () => {
    const part = { length: 20 * 1024 * 1024 } as Uint8Array;
    const s = await run(() => undefined, (folder) => Array.from({ length: 6 }, (_, i) => ({ type: "file", path: `${folder}/${i}`, executable: false, content: part })));
    expect(s.summary).toMatchObject({ "verify-e2e": "failed" });
    expect(await s.allEvidence()).toContain("the files are larger than 104857600 bytes");
  });
  it("VER-12 RUN-36 an error of the daemon during the copy is no result of the script, and the script can operate again", async () => {
    let s: Sample | undefined;
    const make = async () => {
      s = await Sample.make(withScript(() => undefined));
      s.sandbox.output = function* () { yield file("good", "x"); throw new Error("connect ECONNREFUSED docker.sock"); };
      await s.verify(s.candidate(), NO_PROOF);
    };
    await expect(make()).rejects.toMatchObject({ message: expect.stringContaining("cannot read the files") as string, cause: { message: "connect ECONNREFUSED docker.sock" } });
    expect(s?.summary).toEqual({ types: "passed", tests: "passed" });
    expect(await s?.sandbox.list()).toEqual([]);
  });
  it("RUN-13 a stop during the copy of the files is a stop, not an error and not a result", async () => {
    const s = await Sample.make(withScript(() => undefined)), stop = new AbortController();
    s.sandbox.output = function* () { yield file("good", "x"); stop.abort(); throw new Error("the connection closed"); };
    expect(await s.verify(s.candidate(), NO_PROOF, stop.signal)).toMatchObject({ complete: false });
    expect(s.summary).toEqual({ types: "passed", tests: "passed" });
  });
});

describe.concurrent("a stop and a new start", () => {
  it("POL-17 RUN-36 after a stop by a revocation, only the other checks operate, with no connection to the removed host", async () => {
    const s = await Sample.make({ checks: { setup: SETUP }, programs: { install: () => ({}) } }), stop = new AbortController();
    s.sandbox.before = (c) => { if (c[1] === "tests") stop.abort(); };
    const policy = withHosts(["a.example", "b.example"], ["a.example", "b.example"]), input = s.input(s.candidate(), { policy });
    expect(await s.port.verify(input, s.record, stop.signal)).toMatchObject({ complete: false });
    expect(s.summary).toEqual({ "setup-install": "passed", types: "passed" });
    expect(await s.sandbox.list()).toEqual([]);

    s.sandbox.before = () => undefined;
    const again = { ...input, revocations: [{ revocation_id: "rev-1", effect: { type: "deny" as const, action: "net.fetch" as const, patterns: ["b.example"] } }], done: new Set(s.results.map((r) => r.check_id)) };
    expect(await s.port.verify(again, s.record, never())).toMatchObject({ complete: true });
    expect(s.sandbox.commands.filter((c) => c.startsWith("exec 1 "))).toEqual(["exec 1 install", "exec 1 check tests"]);
    expect(s.results.map((r) => r.check_id)).toEqual(["setup-install", "types", "tests", "proof-0"]);
    for (const b of s.sandbox.boxes.slice(1)) expect(b.spec.hosts).toEqual(["a.example"]);
  });
  it("RUN-36 with all results in the log, no container starts", async () => {
    const s = await Sample.make();
    expect(await s.verify(s.candidate(), { done: new Set(["types", "tests", "proof-0"]) })).toMatchObject({ complete: true });
    expect(s.sandbox.calls).toEqual([]);
  });
  it("RUN-13 a stop before the copy of the files of a script gives this script no result", async () => {
    const stop = new AbortController(), s = await Sample.make(withScript(() => undefined)), input = s.input(s.candidate(), NO_PROOF);
    const original = s.sandbox.stop.bind(s.sandbox);
    s.sandbox.stop = (id) => { stop.abort(); return original(id); };
    expect(await s.port.verify(input, s.record, stop.signal)).toMatchObject({ complete: false });
    expect(s.summary).toEqual({ types: "passed", tests: "passed" });
  });
  it("RUN-7 a signal that stopped before the start makes no container", async () => {
    const s = await Sample.make();
    expect(await s.verify(s.candidate(), {}, AbortSignal.abort())).toMatchObject({ complete: false });
    expect([s.sandbox.boxes, s.results]).toEqual([[], []]);
  });
});

describe.concurrent("masked files", () => {
  const MARK = ["marker", "value", "7731"].join("-");
  const print = { check: (box: Box, [id]: readonly string[]) => (id === "tests" ? { code: 1, stdout: [...box.files.keys()].map((p) => `${p}=${contentOf(box, p)}`).join("\n") } : {}) };
  it("VER-2 POL-22 the content of an excluded file is not in the container, the evidence, or the repair input", async () => {
    const s = await Sample.make({ target: { ".env": MARK, "keys/a.pem": MARK, ".harness/tasks/0001.json": MARK, "deep/.env": MARK }, programs: print });
    const candidate = s.candidate(), r = await s.verify(candidate);
    expect(r.masked_paths).toEqual([".env", ".harness/tasks", "deep/.env", "keys/a.pem"]);
    for (const b of s.sandbox.boxes) expect([...b.files.keys()].filter((p) => contentOf(b, p)?.includes(MARK))).toEqual([]);
    expect(await s.allEvidence()).toContain("keys/a.pem=");
    expect(await s.allEvidence()).not.toContain(MARK);
    expect(s.sandbox.boxes[0]?.files.has(".env")).toBe(true);
  });
  it("POL-22 VER-2 a permitted finding gives a test file its content, but not a .pem file", async () => {
    const s = await Sample.make({ target: { "tests/keys.ts": MARK, "tests/a.pem": MARK } });
    await s.verify(s.candidate(), { ...NO_PROOF, permitted_findings: ["tests/keys.ts", "tests/a.pem"] });
    const [box] = s.sandbox.boxes;
    expect(box && [contentOf(box, "tests/keys.ts"), contentOf(box, "tests/a.pem")]).toEqual([MARK, ""]);
  });
});
