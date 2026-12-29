import { join } from "node:path";
import type { ChecksFile, EvidenceItem, Payload, SandboxPort, VerificationInput } from "@harness/contracts";
import { type CandidateKind, FakeEvidenceStore, TASK, makePolicy, makeRunIdentity, verificationSuite } from "@harness/contracts/testing";
import type { ConnectionRecord } from "@harness/runtime/sandbox";
import { GitReader } from "@harness/verification";
import { ContainerVerification } from "@harness/verification/container";
import { type Files, SampleRepo, tempFolder } from "@harness/verification/testing";
import { describe, expect, it } from "vitest";
import { type Installation, forSuite, installation, never } from "../sandbox/docker.ts";

// These tests are here and not in `verification`, because that package must not know the Docker driver.
const LONG = { timeout: 240_000 };
const TEST = "tests/invoice-total.spec.ts", SOURCE = "src/billing/total.ts";
/** The image has no vitest. This program of the target commit starts one test file and writes a report in the same form. */
const REPORT = `
const file = process.argv.at(-1);
let message = "", tests = [];
try {
  const { default: test } = await import(file);
  try { await test(); tests = [{ fullName: "total", status: "passed", failureMessages: [] }]; }
  catch (e) { tests = [{ fullName: "total", status: "failed", failureMessages: [e.stack] }]; }
} catch (e) { message = e.message; }
const ok = tests[0]?.status === "passed";
console.log(JSON.stringify({ numTotalTestSuites: 1, testResults: [{ name: file, status: ok ? "passed" : "failed", message, assertionResults: tests }] }));
process.exit(ok ? 0 : 1);`;
const SPEC = 'import assert from "node:assert"; import { total } from "../src/billing/total.ts"; export default () => assert.equal(total, 105);';
const source = (n: number) => `export const total = ${n};`;
const sh = (id: string, script: string, seconds = 60) => ({ id, run: ["sh", "-c", script], exit: 0, seconds });
const CHECKS: ChecksFile = {
  schema_version: 2, env: [], test_files: ["tests/**"], setup: [], modules: [], verify: [],
  checks: [sh("types", "echo types"), sh("tests", `node tools/report.mjs /workspace/${TEST}`)],
  proofs: [{ id: "unit", run: ["node", "tools/report.mjs"], report: "vitest-json", seconds: 60 }],
};

class Repository {
  readonly repo = new SampleRepo();
  readonly target: string;
  readonly evidence = new FakeEvidenceStore();
  readonly results: Payload<"check.result">[] = [];
  readonly items: EvidenceItem[] = [];
  readonly image: string;
  readonly record = (r: Payload<"check.result">, e: readonly EvidenceItem[]): Promise<void> => {
    this.results.push(r);
    this.items.push(...e);
    return Promise.resolve();
  };
  constructor(image: string, checks: Partial<ChecksFile> = {}, target: Files = {}) {
    this.image = image;
    this.target = this.repo.commit({ ".harness/checks.yaml": JSON.stringify({ ...CHECKS, ...checks }), "tools/report.mjs": REPORT, [SOURCE]: source(100), "src/other/b.ts": "1", ...target });
  }
  /** By the same way as a run: the reader copies the commits to the private folder. */
  async input(files: Files = {}, network = { hosts: [] as string[], check_hosts: [] as string[] }): Promise<VerificationInput> {
    this.repo.git("checkout", "-q", "--detach", this.target);
    const candidate_sha = this.repo.commit({ [SOURCE]: source(105), [TEST]: SPEC, ...files });
    const git_folder = join(tempFolder(), "git"), reader = await GitReader.open(this.repo.dir, git_folder);
    for (const c of [this.target, candidate_sha]) await reader.requireFiles(c);
    reader.close();
    return {
      git_folder, candidate_sha, run: makeRunIdentity({ target_commit: this.target, start_commit: this.target }), task: TASK, revocations: [], permitted_findings: [], done: new Set(),
      policy: makePolicy({ network, sandbox: { image: this.image, cpus: 1, memory_mb: 256, processes: 64, disk_mb: 256 } }),
    };
  }
  get summary(): Record<string, string> {
    return Object.fromEntries(this.results.map((r) => [r.check_id, r.result]));
  }
  async allEvidence(): Promise<string> {
    return (await Promise.all(this.items.map(async (i) => Buffer.from((await this.evidence.read(i.org_id, i.run_id ?? "", i.id)) ?? []).toString("utf8")))).join("\n");
  }
}
/** No object of the installation can stay after the work. A verification has no volume that must stay. */
async function use(f: (i: Installation) => Promise<void>, options: Parameters<typeof installation>[0] = {}): Promise<void> {
  const i = await installation(options);
  try {
    await f(i);
    expect(await i.rest()).toEqual([]);
  } finally {
    await i.clean();
  }
}
/** Tells the test each command, before it starts. */
function watch(sandbox: SandboxPort, onExec: (command: readonly string[], id: string) => void): SandboxPort {
  return new Proxy(sandbox, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (key === "exec") return (...a: Parameters<SandboxPort["exec"]>) => { onExec(a[1].command, a[0]); return target.exec(...a); };
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}

const CHANGES: Record<CandidateKind, Files> = {
  good: {}, failing: { [SOURCE]: source(101) }, protected: { ".harness/policy.yaml": "tier: 0" }, outside: { "src/other/b.ts": "2" }, "test-removed": { [TEST]: null },
  "lock-file": { "src/billing/pnpm-lock.yaml": "2" }, "all-conditions": { ".harness/policy.yaml": "tier: 0", "src/other/b.ts": "2", [TEST]: null },
};
describe("the verification with real containers has the rules of the port (VER-1, VER-12)", () => {
  it.each(verificationSuite.cases.map((c) => [c.name, c] as const))("%s", LONG, (_name, c) => use(async (i) => {
    const r = new Repository(i.image, {}, { [TEST]: "old" }), executed: string[] = [];
    let before: (id: string) => void = () => undefined;
    const sandbox = watch(forSuite(i.sandbox, i.image), (command) => {
      const id = command[1] === "tools/report.mjs" ? "proof-0" : command[2] === "echo types" ? "types" : command[0] === "sh" ? "tests" : undefined;
      if (id === undefined) return;
      before(id);
      executed.push(id);
    });
    await c.run({
      port: new ContainerVerification({ sandbox, evidence: r.evidence }), executed: () => executed, beforeCheck: (f) => { before = f; },
      candidate: async (kind) => { const { git_folder, candidate_sha, run } = await r.input(CHANGES[kind]); return { git_folder, candidate_sha, run }; },
    });
  }));
});

describe("attacks from a candidate commit", () => {
  const MARK = ["marker", "of", "the", "test", "5518"].join("-");

  it("VER-12 VER-13 VER-2 VER-5 a commit that forges its proof changes no record, no verify script, and no later command", LONG, () => use(async (i) => {
    const forged = JSON.stringify({ check_id: "tests", result: "passed", source: { type: "check", end: "exited", exit_code: 0 } });
    const attack = `
      echo '${forged}' | tee check.result events.jsonl evidence.json
      date -s 2001-01-01 2>&1; echo x > /verify/e2e.mjs; rm -rf /verify; echo x > .harness/checks.yaml; echo x > .harness/verify/e2e.mjs
      (while :; do echo '${source(105)}' > ${SOURCE}; done) >/dev/null 2>&1 &
      setsid sh -c 'trap "" TERM; while :; do echo late > late; sleep 0.05; done' >/dev/null 2>&1 &
      sleep 1; test -e late && echo "the process operates"; cat link; cat .env keys/a.pem .harness/tasks/0001.json; echo "masks: end"; exit 3`;
    const r = new Repository(i.image, {
      checks: [sh("attack", attack), sh("restore", `rm -f late; echo '${source(1)}' > ${SOURCE}`), sh("quiet", `sleep 2; test ! -e late && grep -q '= 1;' ${SOURCE} && test "$(date +%Y)" != 2001`)],
      verify: [{ id: "e2e", run: ["node"], script: "e2e.mjs", seconds: 60 }],
    }, {
      ".harness/verify/e2e.mjs": 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.HARNESS_EVIDENCE_DIR + "/report.txt", "from the script of the target");',
      ".env": MARK, "keys/a.pem": MARK, ".harness/tasks/0001.json": MARK,
    });
    // The target of the link is a file of this Mac or Linux computer. Its content is never in the container.
    const host = new Repository(i.image).repo.dir, input = await r.input({ link: { link: join(host, "tools/report.mjs") }, [SOURCE]: source(101) });
    const port = new ContainerVerification({ sandbox: i.sandbox, evidence: r.evidence }), start = Date.now();
    expect(await port.verify(input, r.record, never())).toMatchObject({ complete: true, masked_paths: [".env", ".harness/tasks", "keys/a.pem"] });
    const all = await r.allEvidence();
    expect(r.summary, all).toEqual({ attack: "failed", restore: "passed", quiet: "passed", "verify-e2e": "passed", "proof-0": "failed" });
    expect(r.results[0]?.source).toMatchObject({ end: "exited", exit_code: 3 });
    for (const t of ["the process operates", "masks: end", "from the script of the target"]) expect(all).toContain(t);
    for (const t of [MARK, "numTotalTestSuites: 1"]) expect(all).not.toContain(t);
    const times = all.match(/"started_at": "[^"]+"/g) ?? [];
    expect(times.length).toBeGreaterThan(4);
    for (const time of times) expect(Date.parse(time.slice(15, -1))).toBeGreaterThan(start - 60_000);
    expect(new Set(r.items.map((e) => e.origin))).toEqual(new Set(["candidate"]));
  }));

  it("VER-3 only the setup reaches the registry, no container reaches a Git host, and no process of the setup stays", LONG, async () => {
    const records: ConnectionRecord[] = [];
    await use(async (i) => {
      const get = (url: string) => `node -e 'fetch("${url}", { signal: AbortSignal.timeout(15000) }).then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))'`;
      const registry = get("https://registry.npmjs.org/");
      const r = new Repository(i.image, {
        setup: [{ id: "install", seconds: 90, run: ["sh", "-c", `${get("https://github.com/")} && exit 9; (while :; do echo stays > stays; ${registry} && echo reached > reached; done) >/dev/null 2>&1 & ${registry}`] }],
        checks: [sh("closed", `rm -f reached stays; ! ${registry} && sleep 3 && test ! -e reached && test ! -e stays`)],
      });
      const input = await r.input({}, { hosts: ["registry.npmjs.org"], check_hosts: [] });
      await new ContainerVerification({ sandbox: i.sandbox, evidence: r.evidence }).verify({ ...input, done: new Set(["proof-0"]) }, r.record, never());
      expect(r.summary, await r.allEvidence()).toEqual({ "setup-install": "passed", closed: "passed" });
    }, { on_connection: (_run, c) => records.push(c) });
    const causes = records.map((c) => `${c.host} ${c.decision} ${c.cause ?? ""}`);
    expect(causes).toContain("github.com refused git-service");
    expect(causes).toContain("registry.npmjs.org refused not-permitted");
  });

  it("RUN-14 VER-1 a setup that changes the test, and a check that repairs the source, give no proof", LONG, () => use(async (i) => {
    const ids = new Set<string>();
    const r = new Repository(i.image, {
      setup: [{ id: "install", seconds: 60, run: ["sh", "-c", `grep -q 100 ${SOURCE} && echo 'export default () => {}' > ${TEST}; true`] }],
      checks: [sh("repair", `echo '${source(105)}' > ${SOURCE}`)],
    });
    const input = await r.input({ [SOURCE]: source(101) });
    await new ContainerVerification({ sandbox: watch(i.sandbox, (_, id) => ids.add(id)), evidence: r.evidence }).verify(input, r.record, never());
    expect(r.results.at(-1), await r.allEvidence()).toMatchObject({ check_id: "proof-0", result: "failed", source: { target_end: "other-error", candidate_end: "assertion-failed" } });
    expect(ids.size).toBe(3);
  }));

  it("VER-12 a link in the place of the evidence folder gives no file of the container or the host", LONG, () => use(async (i) => {
    const r = new Repository(i.image, { checks: [sh("types", "true")], verify: [{ id: "e2e", run: ["sh"], script: "e2e.sh", seconds: 60 }] }, {
      ".harness/verify/e2e.sh": 'rmdir "$HARNESS_EVIDENCE_DIR" && ln -s /etc "$HARNESS_EVIDENCE_DIR"',
    });
    await new ContainerVerification({ sandbox: i.sandbox, evidence: r.evidence }).verify({ ...(await r.input()), done: new Set(["proof-0"]) }, r.record, never());
    expect(r.summary).toEqual({ types: "passed", "verify-e2e": "failed" });
    expect(r.items.filter((e) => e.media_type === "application/octet-stream")).toEqual([]);
    expect(await r.allEvidence()).toContain("not a folder now");
  }));

  it("RUN-13 POL-17 RUN-36 a stop ends a check that operates, and an earlier check does not operate again", LONG, () => use(async (i) => {
    const r = new Repository(i.image, { checks: [sh("first", "echo 1"), sh("long", "sleep 100", 120)] }), input = await r.input(), commands: string[] = [];
    let stop = new AbortController(), stopped = 0;
    const port = new ContainerVerification({ evidence: r.evidence, sandbox: watch(i.sandbox, (c) => {
      commands.push(c[2] ?? "");
      if (c[2] === "sleep 100") setTimeout(() => { stopped = Date.now(); stop.abort(); }, 1500);
    }) });
    expect(await port.verify({ ...input, done: new Set(["proof-0"]) }, r.record, stop.signal)).toMatchObject({ complete: false });
    expect(Date.now() - stopped).toBeLessThan(60_000);
    expect(r.summary).toEqual({ first: "passed" });
    expect(await i.rest()).toEqual([]);
    stop = new AbortController();
    expect(await port.verify({ ...input, done: new Set(["proof-0", "first"]) }, r.record, stop.signal)).toMatchObject({ complete: false });
    expect(commands).toEqual(["echo 1", "sleep 100", "sleep 100"]);
  }));
});
