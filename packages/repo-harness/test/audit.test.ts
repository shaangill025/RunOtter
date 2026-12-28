import { describe, expect, it } from "vitest";
import { type Files, SampleRepo } from "@harness/verification/testing";
import { auditRepository, initRepository } from "../src/index.ts";
import { CHECKS, check, checksYaml } from "./sample.ts";

const SKILL = "# Migration\n\n## When to use\n\nA new column.\n\n## Steps\n\n1. Write it.\n";
const AGENTS = "# Rules\n\n## Domain rules\n\n- An invoice does not change.\n\n## Commands\n\n`pnpm test`, and `pnpm test billing` for billing\n\nProcedure: migration\n";
const GOOD: Files = {
  "AGENTS.md": AGENTS,
  "CLAUDE.md": "@AGENTS.md\n",
  [CHECKS]: checksYaml({
    setup: [{ id: "install", run: ["pnpm", "install"], seconds: 9 }], checks: [check("root", "", { run: ["pnpm", "test"] })],
    modules: [{ name: "billing", paths: ["packages/billing/**"], checks: [check("b", "", { run: ["pnpm", "test", "billing"] })] }],
  }),
  "package.json": "{}", "packages/billing/package.json": "{}", "packages/billing/a.test.ts": "x", ".harness/skills/migration.md": SKILL,
};
/** The rules that are not satisfied, for example `1.2` for the second rule of the first item. */
async function missing(change: Files = {}) {
  const repo = new SampleRepo();
  repo.commit({ ...GOOD, ...change });
  const { items } = await auditRepository({ repository: repo.dir });
  for (const i of items) expect(i.score + i.missing.length).toBe(3);
  return items.flatMap((i, n) => i.missing.map((m) => `${n + 1}.${m.rule}`));
}
const agents = (from: string, to: string): Files => ({ "AGENTS.md": AGENTS.replace(from, to) });

describe("harness repo audit", () => {
  it("REPO-6 gives four items, and a complete repository satisfies each rule", async () => {
    expect(await missing()).toEqual([]);
    const repo = new SampleRepo();
    repo.commit({ a: "1" });
    const { items } = await auditRepository({ repository: repo.dir });
    expect(items.map((i) => [i.name, i.score])).toEqual([["domain rules", 0], ["build and test commands", 0], ["the same conventions in each module", 1], ["procedures", 0]]);
  });

  it.each<[string, string[], Files]>([
    ["no AGENTS.md", ["1.1", "1.2", "1.3", "2.3", "4.3"], { "AGENTS.md": null }],
    ["AGENTS.md is only a pointer", ["1.1", "1.2", "1.3", "2.3", "4.3"], { "AGENTS.md": "See CONTRIBUTING.md\n" }],
    ["the domain rules are only a comment", ["1.2"], agents("- An invoice does not change.", "<!-- - A rule. -->")],
    ["the domain rules are only the definition of a link", ["1.2"], agents("- An invoice does not change.", "[//]: # (A rule.)")],
    ["the heading is in a code block", ["1.2"], agents("## Domain rules", "```\n## Domain rules\n```")],
    ["the root file does not name a module", ["1.3", "2.3"], agents(", and `pnpm test billing` for billing", "")],
    ["checks.yaml is not valid", ["2.1", "2.2", "2.3", "3.1", "3.2"], { [CHECKS]: "schema_version: 1\n" }],
    ["no setup command", ["2.2"], { [CHECKS]: checksYaml({ checks: [check("root", "", { run: ["pnpm", "test"] })] }) }],
    ["a check command that no document contains", ["2.3"], { "AGENTS.md": AGENTS.replaceAll("pnpm test", "pnpm check") }],
    ["a package that is not in a module", ["3.1"], { "tools/x/Cargo.toml": "" }],
    ["a module with no tests", ["3.2"], { "packages/billing/a.test.ts": null }],
    ["a procedure with no steps", ["4.2"], { ".harness/skills/migration.md": SKILL.replace("1. Write it.", "") }],
    ["a procedure that AGENTS.md does not name", ["4.3"], { ".harness/skills/new-endpoint/SKILL.md": SKILL }],
    ["only a README in the folder of the procedures", ["4.1", "4.2", "4.3"], { ".harness/skills/migration.md": null, ".harness/skills/README.md": SKILL }],
  ])("REPO-13 %s", async (_, rules, change) => {
    expect(await missing(change)).toEqual(rules);
  });

  it("REPO-13 a name or a command in a comment does not count", async () => {
    const text = AGENTS.replace("`pnpm test`, and `pnpm test billing` for billing", "<!-- `pnpm test`, and `pnpm test billing` for billing -->").replace("Procedure: migration", "<!-- migration -->");
    expect(await missing({ "AGENTS.md": text })).toEqual(["1.3", "2.3", "4.3"]);
  });

  it("REPO-13 a module can have its own AGENTS.md", async () => {
    const text = AGENTS.replace(" for billing", "").replace("`pnpm test billing`", "nothing");
    expect(await missing({ "AGENTS.md": text })).toEqual(["1.3", "2.3"]);
    expect(await missing({ "AGENTS.md": text, "packages/billing/AGENTS.md": "- rule" })).toEqual(["2.3"]);
  });

  it("REPO-11 reports a second file with its own rules, but not a pointer or a link to AGENTS.md", async () => {
    for (const change of [
      { "CLAUDE.md": "@AGENTS.md\n- Use tabs.\n" }, { "CLAUDE.md": "Never use tabs, and see AGENTS.md\n" }, { "claude.md": "Use tabs.", "CLAUDE.md": null },
      { ".cursor/rules/a.mdc": "Use tabs." }, { ".claude/rules/a.md": "Use tabs." }, { "packages/billing/GEMINI.md": "Use tabs." }, { ".github/copilot-instructions.md": "Use tabs." }, { "CLAUDE.md": { link: "RULES.md" } },
    ] satisfies Files[]) expect(await missing(change), JSON.stringify(change)).toEqual(["3.3"]);
    for (const change of [{ "CLAUDE.md": { link: "AGENTS.md" } }, { "CLAUDE.md": "See [the rules](./AGENTS.md).\n" }, { "CLAUDE.md": "Read AGENTS.md first." }, { "CLAUDE.md": "See AGENTS.md for the rules." }, { "CLAUDE.md": "" }] satisfies Files[])
      expect(await missing(change), JSON.stringify(change)).toEqual([]);
  });

  it("REPO-6 the name of a submodule cannot look like a file", async () => {
    const repo = new SampleRepo();
    const base = repo.commit({ a: AGENTS });
    const blob = repo.git("rev-parse", `${base}:a`);
    repo.gitInput(`160000 ${base}\t100644 blob ${blob}\tAGENTS.md\0`, "update-index", "-z", "--index-info");
    repo.git("commit", "-q", "-m", "x");
    expect((await auditRepository({ repository: repo.dir })).items[0]?.score).toBe(0);
  });

  it("REPO-6 long lines do not stop the audit", async () => {
    const start = performance.now();
    const spaces = " ".repeat(100_000);
    await missing({ "AGENTS.md": `# a${spaces}b\n# c${"#".repeat(100_000)}d\n${spaces}\n`, "CLAUDE.md": "a-".repeat(200_000), "GEMINI.md": `see${spaces}x` });
    await missing({ "AGENTS.md": "a".repeat(400_000), "CLAUDE.md": `[${"[".repeat(300_000)}`, "GEMINI.md": "<!--".repeat(100_000) });
    await missing({ "README.md": "a ".repeat(240_000), [CHECKS]: checksYaml({ checks: Array.from({ length: 3000 }, (_, i) => check(`c${i}`)) }) });
    expect(performance.now() - start).toBeLessThan(10_000);
  });

  it("REPO-6 examines a commit, not the working files", async () => {
    const repo = new SampleRepo();
    const first = repo.commit({ a: "1" });
    await initRepository({ repository: repo.dir });
    const score = async (commit?: string) => (await auditRepository({ repository: repo.dir, ...(commit === undefined ? {} : { commit }) })).items.map((i) => i.score);
    expect(await score()).toEqual([0, 0, 1, 0]);
    repo.commit({});
    const made = await score();
    expect(made[1]).toBe(1);
    expect(await score(first)).toEqual([0, 0, 1, 0]);
    repo.git("checkout", "-q", "--detach");
    expect(await score()).toEqual(made);
    await expect(score("HEAD")).rejects.toThrow("full SHA");
    await expect(auditRepository({ repository: new SampleRepo().dir })).rejects.toThrow("no commit");
  });
});
