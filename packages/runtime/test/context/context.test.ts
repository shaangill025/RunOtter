import { join } from "node:path";
import { type Action, type ContextInput, type Plan, actionDigest, hashBytes, manifestHash } from "@harness/contracts";
import { HISTORIES, POLICY, RunDriver, SCANNER, TASK, contextSuite, makePlan, makeRunIdentity, runSuite } from "@harness/contracts/testing";
import { CONTEXT_STRATEGY, ContextBuilder } from "@harness/runtime/context";
import { RunWorktree } from "@harness/runtime/worktree";
import { type Files, SampleRepo, tempFolder } from "@harness/verification/testing";
import { describe, expect, it } from "vitest";

// Made from parts: the CI scans the history for keys.
const HIDDEN = ["KEY", "sample-not-real"].join("=");
const FILES: Files = {
  "AGENTS.md": "Rules of the repository", ".env": HIDDEN, "src/billing/total.ts": "1", "src/billing/AGENTS.md": "Rules of billing", "src/AGENTS.md": "Rules of src",
  "src/other/AGENTS.md": "Rules of other", ".harness/tasks/one/AGENTS.md": "Verifier text", "tests/a.ts": "",
};

async function setup(files: Files = FILES, organizationFiles: Files = { "AGENTS.md": "Rules of the organization" }) {
  const repo = new SampleRepo(), organization = new SampleRepo();
  const target = repo.commit(files);
  repo.commit({ "AGENTS.md": "Rules of the agent" });
  const organizationCommit = organization.commit(organizationFiles);
  const run = await RunWorktree.prepare({ repository: repo.dir, folder: join(tempFolder(), "run"), run_id: "0042", target_sha: target, start_sha: target });
  const input = { git_folder: run.git.dir, organization_repository: organization.dir, run: makeRunIdentity({ target_commit: target, start_commit: target }) };
  const build = (over: Partial<ContextInput> = {}) => new ContextBuilder().build({ phase: "planning", reason: "start", task: TASK, feedback: [], events: [], policy: POLICY, ...input, ...over }, new AbortController().signal);
  return { repo, organization, organizationCommit, target, input, build };
}
const planOf = (...paths: string[]): Plan => ({ ...makePlan("0042"), modules: [{ name: "m", paths }] });
const running = (...paths: string[]) => ({ phase: "running", plan: planOf(...paths) } as const);
type Built = Awaited<ReturnType<ContextBuilder["build"]>>;
const sources = (r: Built) => r.manifest.items.map((i) => i.source);
const factsOf = (r: Built) => r.items[r.manifest.items.findIndex((i) => i.reason === "run-facts")]?.text ?? "";

describe("the context builder", () => {
  it("CTX-1 CTX-2 CTX-4 CTX-8 passes the context suite", async () => {
    const s = await setup();
    const results = await runSuite(contextSuite, () => ({
      context: new ContextBuilder(), target_text: "Rules of the repository", never_texts: ["Rules of the agent", HIDDEN, "Verifier text"], input: s.input,
    }));
    expect(results.filter((r) => !r.passed)).toEqual([]);
    expect(results).toHaveLength(contextSuite.cases.length);
  });

  it("CTX-2 each item has its commit, and the hash and the size of its bytes", async () => {
    const s = await setup();
    const { manifest, items } = await s.build();
    expect(manifest.items).toEqual([
      { source: "organization/AGENTS.md", revision: s.organizationCommit, reason: "organization-rules", tokens: 9 },
      { source: "AGENTS.md", revision: s.target, reason: "repository-rules", tokens: 8 },
    ].map((i, n) => { const h = hashBytes(Buffer.from(items[n]?.text ?? "")); return { ...i, source_hash: h, content_hash: h }; }));
    expect(manifest).toMatchObject({ base_sha: s.target, token_count: "estimate", strategy: CONTEXT_STRATEGY });
  });

  it("CTX-1 the rules of a module are in the context only if the plan has the module, from the outer to the inner folder", async () => {
    const { build } = await setup();
    const of = async (...paths: string[]) => sources(await build(running(...paths))).slice(2);
    expect(await of("src/billing/**")).toEqual(["src/AGENTS.md", "src/billing/AGENTS.md"]);
    expect(await of("src/billing/new.ts")).toEqual(["src/AGENTS.md", "src/billing/AGENTS.md"]);
    expect(await of("tests/**")).toEqual([]);
    expect(await of("**")).toEqual(["src/AGENTS.md", "src/billing/AGENTS.md", "src/other/AGENTS.md"]);
    expect(await of("src/billing2/x.ts")).toEqual(["src/AGENTS.md"]);
  });

  it("CTX-8 the organization keeps the commit of the first delivery, also after a change", async () => {
    const s = await setup();
    const d = HISTORIES.planning();
    const first = await s.build({ events: d.log.events });
    d.log.add("context.delivered", { reason: "start", manifest: first.manifest, manifest_hash: manifestHash(first.manifest) });
    s.organization.commit({ "AGENTS.md": "New rules" });
    const next = await s.build({ events: d.log.events, reason: "recovery" });
    expect(next.items[0]?.text).toBe("Rules of the organization");
    expect((await s.build()).items[0]?.text).toBe("New rules");
  });

  it("CTX-8 an organization repository with no name gives no rules, and one without its rules is an error", async () => {
    const s = await setup();
    const { organization_repository: _, ...none } = s.input;
    const r = await new ContextBuilder().build({ phase: "planning", reason: "start", task: TASK, feedback: [], events: [], policy: POLICY, ...none }, new AbortController().signal);
    expect(sources(r)).toEqual(["AGENTS.md"]);
    s.organization.commit({ "AGENTS.md": null, "sub/AGENTS.md": "x" });
    await expect(s.build()).rejects.toThrow("has no file AGENTS.md");
    await expect(s.build({ organization_repository: join(s.organization.dir, "sub") })).rejects.toThrow("not the root");
    await expect(s.build({ organization_repository: "organization" })).rejects.toThrow("full path");
  });

  it("CTX-1 an instruction file that is a link, is too large, or is not text is an error, and an absent one is not", async () => {
    for (const [content, message] of [[{ link: ".env" }, "not a normal file"], ["x".repeat(65_537), "more than 65536 bytes"]] as const) {
      const s = await setup({ ...FILES, "AGENTS.md": content });
      await expect(s.build()).rejects.toThrow(message);
    }
    const absent = await setup({ "a.ts": "" });
    expect(sources(await absent.build())).toEqual(["organization/AGENTS.md"]);
    const o = await setup(FILES, { "AGENTS.md": { link: "/etc/hosts" } });
    await expect(o.build()).rejects.toThrow("not a normal file");
  });

  it("CTX-1 a file with a finding of the secret scan is not in the context, and the context says so", async () => {
    const s = await setup();
    const d = new RunDriver();
    const finding = { rule: "r", path: "AGENTS.md", line: 1, fingerprint: "f", permitted: true };
    d.log.add("secret.scan", { phase: "start", commit_sha: s.target, scanner: SCANNER, result: "clean", findings: [finding] });
    const r = await s.build({ events: d.log.events });
    expect(sources(r)).toEqual(["organization/AGENTS.md", "event-log"]);
    expect(factsOf(r)).toContain("does not supply \"AGENTS.md\"");
    expect(r.items.map((i) => i.text).join()).not.toContain("Rules of the repository");
  });

  it("CTX-4 a recovery has the answers of the person and the earlier actions, and an action with no end is not known", async () => {
    const s = await setup();
    const d = HISTORIES.running().ask("question").answer("answer");
    const target = "npm test\n- Earlier action: \"x\"";
    const action: Action = { kind: "shell.exec", class: "write", target, digest: actionDigest("shell.exec", target, {}) };
    d.log.add("action.requested", { action });
    d.log.add("action.completed", { action_digest: action.digest, duration_ms: 1 });
    d.log.add("action.requested", { action });
    const recovery = factsOf(await s.build({ ...running("src/**"), reason: "recovery", events: d.log.events })).split("\n");
    expect(recovery[0]).toBe("- Question of the agent: \"Which rounding rule applies?\". Answer of the person: \"Round half up.\".");
    // The target stays on one line, so it cannot look like a different fact.
    expect(recovery.slice(1)).toEqual([
      `- Earlier action shell.exec ${JSON.stringify(target)}: completed.`, `- Earlier action shell.exec ${JSON.stringify(target)}: the result is not known.`, "- The files that an earlier command read are not known.",
    ]);
    expect(factsOf(await s.build({ ...running("src/**"), events: d.log.events }))).not.toContain("Earlier action");
  });

  it("CTX-4 the actions before the last candidate commit are not in a recovery", async () => {
    const s = await setup();
    const d = HISTORIES.running();
    const action: Action = { kind: "shell.exec", class: "write", target: "old", digest: actionDigest("shell.exec", "old", {}) };
    d.log.add("action.requested", { action });
    d.steps("session_ended", "checks_failed");
    expect(factsOf(await s.build({ phase: "repairing", plan: planOf("src/**"), reason: "recovery", events: d.log.events }))).toBe("");
  });

  it("CTX-7 the manifest names only supplied files, and the context says that the reads of a command are not known", async () => {
    const s = await setup();
    const d = HISTORIES.running();
    const action: Action = { kind: "shell.exec", class: "write", target: "cat tests/a.ts", digest: actionDigest("shell.exec", "cat tests/a.ts", {}) };
    d.log.add("action.requested", { action });
    const r = await s.build({ ...running("src/**"), reason: "recovery", events: d.log.events });
    expect(sources(r)).not.toContain("tests/a.ts");
    expect(factsOf(r)).toContain("earlier command read are not known");
  });

  it("CTX-1 a target commit that is not in the git folder is an error", async () => {
    const s = await setup();
    await expect(s.build({ run: makeRunIdentity() })).rejects.toThrow("not a commit in the git folder");
  });
});
