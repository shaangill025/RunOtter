import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileEvidenceStore, IncorrectInputError } from "@harness/verification";
import { type Files, markerProgram, tempFolder } from "@harness/verification/testing";
import { type VerifyArguments, checkArguments, verifyCommit } from "../src/index.ts";
import { CHECKS, type Yaml, accept, args, check, checksYaml, onHost, sample, sh, statusOf, verify } from "./sample.ts";

describe("the static inspection", () => {
  it("VER-14 is the default, executes nothing of the commit, and gives code 3", async () => {
    const tmp = tempFolder(), { program, marker } = markerProgram(tmp);
    const s = sample({ setup: [{ id: "s", run: [program], seconds: 5 }], checks: [check("root", program)] }, { "src/a.ts": "2", ".gitattributes": "* filter=x\n" });
    s.repo.git("config", "filter.x.smudge", program);
    const r = await verify(args(s));
    expect([r.result, r.exit_code, r.execution, r.commands]).toEqual(["not-executed", 3, undefined, []]);
    expect(existsSync(marker)).toBe(false);
    expect((await verify(onHost(s))).commands.length).toBe(2);
    expect(existsSync(marker)).toBe(true);
  });

  it("VER-14 no variable, git setting, or file of the commit can give the permission", async () => {
    const s = sample({}, { "src/a.ts": "2", "harness.json": "{\"execute-on-host\":true}" });
    s.repo.git("config", "harness.executeOnHost", s.commit);
    const env = { HARNESS_EXECUTE_ON_HOST: s.commit, HARNESS_BASIS: "fixture", HARNESS_ACCEPT: s.commit };
    expect((await verify(args(s), env)).exit_code).toBe(3);
  });

  it("VER-13 its evidence has the environment none, and the evidence of commands has the origin candidate", async () => {
    const s = sample({});
    const r = await verify(onHost(s));
    expect(r.evidence.map((e) => [e.origin, e.environment])).toEqual([["harness", "none"], ["candidate", "host"]]);
    const items = await new FileEvidenceStore(s.evidence).list("local", r.run_id);
    expect(items.map((i) => [i.id, i.origin, i.environment, i.candidate_sha])).toEqual(r.evidence.map((e) => [e.id, e.origin, e.environment, s.commit]));
  });
});

describe("the decision of a person", () => {
  it.each<[string, Files, string]>([
    ["a protected path", { [CHECKS]: checksYaml({ checks: [check("weak")] }) }, "protected-path"],
    ["a lock file", { "pnpm-lock.yaml": "2" }, "lock-file"],
    ["a deleted test", { "src/a.test.ts": null }, "deleted-test"],
  ])("VER-15 %s gives code 2, and no code operates, also with --execute-on-host", async (_, change, kind) => {
    const marker = join(tempFolder(), "marker");
    const s = sample({ checks: [check("root", `touch '${marker}'`)] }, change, { "src/a.test.ts": "it('x', f)" });
    const r = await verify(onHost(s));
    expect([r.result, r.exit_code, r.conditions.map((c) => c.kind)]).toEqual(["decision-required", 2, [kind]]);
    expect(existsSync(marker)).toBe(false);
    const accepted = await verify(onHost(s, accept(s)));
    expect(accepted).toMatchObject({ result: "passed", exit_code: 0, accepted: { decision_ref: "review 7", necessary: true } });
    expect(accepted.conditions).toEqual(r.conditions);
    expect(accepted.limits.join()).toContain("did not examine who made the decision");
    expect(existsSync(marker)).toBe(true);
  });

  it("VER-15 after --accept, the checks of the rules commit still apply", async () => {
    const s = sample({ checks: [check("strict", "exit 1")] }, { [CHECKS]: checksYaml({ checks: [check("weak")] }) });
    const r = await verify(onHost(s, accept(s)));
    expect([r.exit_code, statusOf(r), r.checks_source]).toEqual([1, [["strict", "failed"]], "rules-commit"]);
  });

  it("VER-15 without --execute-on-host, --accept gives code 3 and not a success", async () => {
    const s = sample({}, { "pnpm-lock.yaml": "2" });
    expect((await verify(args(s, accept(s)))).exit_code).toBe(3);
  });

  it("VER-23 --accept that is not necessary is permitted, and the report states it", async () => {
    const s = sample({});
    expect(await verify(onHost(s, accept(s)))).toMatchObject({ exit_code: 0, accepted: { necessary: false } });
  });
});

describe("the arguments", () => {
  const sha = "a".repeat(40), other = "b".repeat(40);
  it.each<[string, Partial<VerifyArguments>]>([
    ["a short commit", { commit: "aaaaaaa" }], ["a name", { commit: "HEAD" }], ["capital letters", { commit: "A".repeat(40) }],
    ["a short base", { base: "bbbb" }], ["a different SHA to accept", { accept: other, decisionRef: "x" }], ["an empty SHA to accept", { accept: "", decisionRef: "x" }],
    ["accept with no reference", { accept: sha }], ["a reference with no accept", { decisionRef: "x" }], ["an empty reference", { accept: sha, decisionRef: " " }],
    ["a different SHA to execute", { executeOnHost: other, basis: "fixture" }], ["execute with no basis", { executeOnHost: sha }],
    ["a basis with no execute", { basis: "fixture" }], ["an unknown basis", { executeOnHost: sha, basis: "I trust it" }],
    ["two bases", { base: other, target: "main" }],
  ])("VER-23 %s stops before all other work", async (_, over) => {
    // The repository does not exist, so a different error shows that work started.
    const a = { repository: "/does/not/exist", commit: sha, ...over };
    expect(() => checkArguments(a)).toThrow(IncorrectInputError);
    await expect(verifyCommit(a, {})).rejects.not.toThrow("does not exist");
  });
});

describe("mandatory checks", () => {
  it.each<[string, Yaml, string]>([
    ["a different exit code", check("bad", "exit 3"), "failed"], ["code 0 where 1 is expected", check("bad", "exit 0", { exit: 1 }), "failed"],
    ["a signal", check("bad", "kill -9 $$"), "failed"], ["the time limit", check("bad", "sleep 20", { seconds: 1 }), "timed-out"],
    ["a program that does not exist", { id: "bad", run: ["no-such-program"], exit: 0, seconds: 5 }, "not-started"],
  ])("VER-18 %s gives code 1, and the other checks still operate", async (_, bad, status) => {
    const s = sample({ checks: [bad, check("good")] });
    const r = await verify(onHost(s));
    expect([r.exit_code, statusOf(r)]).toEqual([1, [["bad", status], ["good", "passed"]]]);
  });

  it("VER-18 the expected exit code can be different from 0", async () => {
    expect((await verify(onHost(sample({ checks: [check("x", "exit 4", { exit: 4 })] })))).exit_code).toBe(0);
  });

  it("REPO-12 the setup commands operate first and in order, and after a failure no check operates", async () => {
    const setup = (id: string, script: string) => ({ id, run: sh(script), seconds: 10 });
    const good = sample({ setup: [setup("one", "echo 1 > f"), setup("two", "test -f f && echo 2 >> f")], checks: [check("root", "test \"$(cat f | tr -d '\\n')\" = 12")] });
    expect((await verify(onHost(good))).exit_code).toBe(0);
    const bad = await verify(onHost(sample({ setup: [setup("one", "exit 1"), setup("two", "exit 0")] })));
    expect([bad.exit_code, statusOf(bad)]).toEqual([1, [["one", "failed"], ["two", "not-run"], ["root", "not-run"]]]);
  });

  it("REPO-7 the checks of a module operate only if the commit changes its paths, but the root checks always operate", async () => {
    const modules = [{ name: "billing", paths: ["src/billing/**"], checks: [check("billing-tests", "exit 1")] }, { name: "web", paths: ["web/**"], checks: [check("web-tests")] }];
    expect(statusOf(await verify(onHost(sample({ modules }))))).toEqual([["root", "passed"]]);
    const r = await verify(onHost(sample({ modules }, { "src/billing/x.ts": "1" })));
    expect([r.exit_code, r.commands.map((c) => [c.id, c.module])]).toEqual([1, [["root", undefined], ["billing-tests", "billing"]]]);
  });
});
