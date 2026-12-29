import assert from "node:assert/strict";
import { type ArchiveEntry, type OpenSession, type SessionEnvironment, type SessionInput, matchesPath } from "../../src/index.ts";
import { archiveOf, file, filesOf, link } from "../archive.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { makePolicy, makeRunIdentity } from "../samples.ts";

export interface SessionSubject {
  readonly environment: SessionEnvironment;
  /** What `harness ask` does in the container of the run `0042`. */
  readonly ask: (question: string, blocking: boolean) => Promise<string | undefined>;
}

const FILES: readonly ArchiveEntry[] = [
  file("src/a.ts", "one\ntwo\nthree"), file("double.txt", "x x"), file(".env", "KEY=1"), file("tests/keys.ts", "sample"), file(".harness/policy.yaml", "tier: 0"),
  link("to-env", ".env"), link("to-src", "src"), link("deep/to-src", "../src"), link("to-host", "/etc/passwd"), link("loop", "loop"),
];
export const makeSessionInput = (over: Partial<SessionInput> = {}, files = FILES): SessionInput => ({
  run: makeRunIdentity(), phase: "running", worktree: archiveOf(files), policy: makePolicy({ network: { hosts: ["a.com", "b.com"], check_hosts: [] } }),
  revocations: [], permitted_findings: [], ...over,
});
const never = () => new AbortController().signal;

async function opened(e: SessionEnvironment, over: Partial<SessionInput> = {}): Promise<OpenSession> {
  const r = await e.open(makeSessionInput(over), never());
  assert.ok(r.ok, JSON.stringify(r));
  return r.session;
}
const text = (r: { ok: boolean; text: string }) => { assert.ok(r.ok, r.text); return r.text; };
const reason = (r: { ok: true } | { ok: false; reason: string }) => (r.ok ? "ok" : r.reason);

export const sessionSuite: ContractSuite<SessionSubject> = {
  port: "session",
  cases: [
    contractCase("RUN-5 the tools change the files, and the close gives the last write", async ({ environment: e }) => {
      const s = await opened(e);
      assert.equal(s.volume, "new");
      assert.equal(text(await s.tools.read({ path: "src/a.ts", first_line: 2, max_lines: 1 }, never())), "two");
      text(await s.tools.edit({ path: "src/a.ts", old_text: "two", new_text: "2" }, never()));
      text(await s.tools.write({ path: "src/b.ts", content: "new" }, never()));
      const { archive } = await s.close();
      const files = await filesOf(archive);
      assert.deepEqual([files["src/a.ts"], files["src/b.ts"]], ["one\n2\nthree", "new"]);
    }),
    contractCase("RUN-5 an edit needs exactly one match, and a tool gives the reason of a refusal", async ({ environment: e }) => {
      const { tools } = await opened(e);
      const edit = (path: string, old_text: string) => tools.edit({ path, old_text, new_text: "y" }, never()).then(reason);
      assert.deepEqual([await edit("double.txt", "x"), await edit("double.txt", "z"), await edit("absent", "x")], ["more-than-one-match", "no-match", "not-found"]);
      assert.equal(reason(await tools.read({ path: "absent" }, never())), "not-found");
    }),
    contractCase("RUN-5 a command has its end and its exit code", async ({ environment: e }) => {
      const { tools } = await opened(e);
      const bash = async (command: string, timeout_ms = 5000) => { const r = await tools.bash({ command, timeout_ms }, never()); assert.ok(r.ok); return [r.end, r.exit_code, r.text]; };
      assert.deepEqual(await bash("echo ready"), ["exited", 0, "ready\n"]);
      assert.deepEqual((await bash("exit 3")).slice(0, 2), ["exited", 3]);
      assert.deepEqual((await bash("sleep 60", 50)).slice(0, 2), ["timed-out", undefined]);
    }),
    contractCase("RUN-3 in planning, no tool changes a file", async ({ environment: e }) => {
      const s = await opened(e, { phase: "planning" });
      assert.equal(reason(await s.tools.write({ path: "src/a.ts", content: "x" }, never())), "read-only");
      assert.equal(reason(await s.tools.edit({ path: "src/a.ts", old_text: "two", new_text: "2" }, never())), "read-only");
      assert.equal((await filesOf((await s.close()).archive))["src/a.ts"], "one\ntwo\nthree");
    }),
    contractCase("POL-5 POL-22 a protected path cannot change, and an excluded or permitted finding is empty", async ({ environment: e }) => {
      const s = await opened(e, { permitted_findings: ["tests/keys.ts"] });
      assert.equal(reason(await s.tools.write({ path: ".harness/policy.yaml", content: "x" }, never())), "read-only");
      for (const path of [".env", "tests/keys.ts"]) assert.equal(text(await s.tools.read({ path }, never())), "");
      const { archive, masked_paths } = await s.close();
      assert.deepEqual([...masked_paths].sort(), [".env", "tests/keys.ts"]);
      assert.equal((await filesOf(archive))[".harness/policy.yaml"], "tier: 0");
      assert.ok(masked_paths.every((p) => !matchesPath(".harness/**", p)));
    }),
    contractCase("POL-22 gives the real path behind each link", async ({ environment: e }) => {
      const { resolve, workspace } = await opened(e);
      const inTree = (path: string) => ({ status: "resolved", location: "worktree", path });
      assert.deepEqual(await resolve("src/a.ts"), inTree("src/a.ts"));
      assert.deepEqual(await resolve(`${workspace}/src/a.ts`), inTree("src/a.ts"));
      assert.deepEqual(await resolve("src/../to-src/a.ts"), inTree("src/a.ts"));
      // The parent of a link is the parent of its target.
      assert.deepEqual(await resolve("deep/to-src/../.env"), inTree(".env"));
      assert.deepEqual(await resolve("to-env"), inTree(".env"));
      assert.deepEqual(await resolve("src/new.ts"), inTree("src/new.ts"));
      for (const path of ["to-host", "/etc/passwd", "../x"]) assert.deepEqual(await resolve(path), { status: "resolved", location: "outside" }, path);
      assert.equal((await resolve("loop")).status, "unresolved");
    }),
    contractCase("RUN-5 POL-22 the top folder can be read, and no tool can change it", async ({ environment: e }) => {
      const { resolve, tools, workspace } = await opened(e, { phase: "planning" });
      for (const path of [".", "./", "src/..", workspace, `${workspace}/`]) assert.deepEqual(await resolve(path), { status: "resolved", location: "worktree", path: "." }, path);
      const names = text(await tools.read({ path: "." }, never())).split("\n");
      for (const name of ["src/", "double.txt", ".env", "to-host"]) assert.ok(names.includes(name), name);
      assert.ok(!names.some((n) => n.includes("a.ts")), "only the names in the folder itself");
      assert.deepEqual(await resolve(".."), { status: "resolved", location: "outside" });
      assert.deepEqual(await resolve(""), { status: "unresolved", reason: "error" });
      assert.equal(reason(await tools.write({ path: ".", content: "x" }, never())), "changed-path");
      assert.equal(reason(await tools.edit({ path: ".", old_text: "a", new_text: "b" }, never())), "changed-path");
    }),
    contractCase("POL-22 a tool refuses a path that goes through a link", async ({ environment: e }) => {
      const { tools } = await opened(e);
      assert.equal(reason(await tools.read({ path: "to-src/a.ts" }, never())), "changed-path");
      assert.equal(reason(await tools.write({ path: "to-src/new.ts", content: "x" }, never())), "changed-path");
    }),
    contractCase("SBX-1 a run has one session, and after the close no tool operates", async ({ environment: e }) => {
      const s = await opened(e);
      assert.deepEqual(await e.open(makeSessionInput(), never()), { ok: false, reason: "run-has-container" });
      await opened(e, { run: makeRunIdentity({ run_id: "0043" }) });
      const first = await s.close();
      assert.equal(reason(await s.tools.write({ path: "late", content: "x" }, never())), "stopped");
      const second = await s.close();
      assert.deepEqual(second.masked_paths, first.masked_paths);
      assert.deepEqual(await filesOf(second.archive), await filesOf(first.archive));
      assert.equal((await filesOf(second.archive))["late"], undefined);
    }),
    contractCase("RUN-12 the next session of the run has the files of the earlier one", async ({ environment: e }) => {
      const s = await opened(e);
      await s.tools.write({ path: "src/b.ts", content: "new" }, never());
      await s.close();
      const next = await opened(e, { phase: "repairing" });
      assert.equal(next.volume, "existing");
      assert.equal(text(await next.tools.read({ path: "src/b.ts" }, never())), "new");
    }),
    contractCase("SBX-2 RUN-13 after a refusal, no container stays", async ({ environment: e }) => {
      const linked = await e.open(makeSessionInput({}, [link(".harness", "src"), file("src/a")]), never());
      assert.deepEqual(linked, { ok: false, reason: "link-in-path" });
      const stop = new AbortController();
      stop.abort();
      assert.deepEqual(await e.open(makeSessionInput(), stop.signal), { ok: false, reason: "aborted" });
      await opened(e);
    }),
    contractCase("POL-17 a revocation removes a host at the start and during the session", async ({ environment: e }) => {
      const s = await opened(e, { revocations: [{ revocation_id: "r", effect: { type: "deny", action: "net.fetch", patterns: ["b.com"] } }] });
      assert.deepEqual(await s.setNetwork(["a.com", "b.com"]), { ok: false, reason: "larger-network" });
      assert.deepEqual(await s.setNetwork(["a.com"]), { ok: true });
      assert.deepEqual(await s.setNetwork([]), { ok: true });
      assert.deepEqual(await s.setNetwork(["a.com"]), { ok: false, reason: "larger-network" });
    }),
    contractCase("RUN-23 SBX-8 gives each question of the agent, and the agent gets the answer or no answer", async ({ environment: e, ask }) => {
      const s = await opened(e);
      const seen: string[] = [];
      const reader = (async () => {
        for await (const q of s.questions) {
          seen.push(`${q.text} ${q.blocking}`);
          q.answer(q.blocking ? undefined : "Up.");
          q.answer("Down.");
        }
      })();
      assert.equal(await ask("Round?", false), "Up.");
      assert.equal(await ask("Stop?", true), undefined);
      await s.close();
      await reader;
      assert.deepEqual(seen, ["Round? false", "Stop? true"]);
    }),
  ],
};
