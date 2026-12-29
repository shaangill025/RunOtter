// @req RUN-8, RUN-18, RUN-28, VER-5, VER-6
import { type CandidateInput, type Inspection, type Plan, matchesPath } from "@harness/contracts";
import { inspect } from "../guard.ts";
import { asReader, openCommits, readRunChecks } from "./commit.ts";

/**
 * The plan of a person names these files. Capital letters are different here: a second folder `SRC` is not the approved
 * `src`. The result of a mistake is only a new plan. A name without a pattern includes all files below it.
 */
const isPlanned = (plan: Plan, path: string) => plan.modules.some((m) => m.paths.some((p) => matchesPath(p, path) || matchesPath(`${p}/**`, path)));
const unique = (paths: readonly string[]) => [...new Set(paths)].sort();

/**
 * The host controls of a candidate commit. They read objects of git and execute nothing.
 *
 * A protected path and a changed test are compared with the target commit, so no run of a chain can hide one. The plan is
 * compared with the start commit: an earlier run of the chain had its own plan.
 */
export async function inspectCandidate({ run, candidate_sha: candidate, git_folder, plan }: CandidateInput & { readonly plan: Plan }): Promise<Inspection> {
  const git = await openCommits(git_folder, [run.target_commit, run.start_commit, candidate]);
  const checks = await readRunChecks(git, run.target_commit);
  const conditions = await inspect(asReader(git), candidate, await git.changes(run.target_commit, candidate), checks.test_files);
  const of = (...kinds: (typeof conditions)[number]["kind"][]) => unique(conditions.filter((c) => kinds.includes(c.kind)).map((c) => c.path));

  const failed = of("protected-path", "name-collision");
  if (failed.length > 0) return { result: "failed", paths: failed };
  const changed = await git.changes(run.start_commit, candidate);
  const outside = unique(changed.map((c) => c.path).filter((p) => !isPlanned(plan, p)));
  if (outside.length > 0) return { result: "outside-plan", paths: outside };
  const tests = of("deleted-test", "empty-test");
  const all = unique(conditions.map((c) => c.path));
  if (all.length === 0) return { result: "satisfactory" };
  // One decision has one cause. The list still has each path: the person must not permit a lock file without seeing it.
  if (tests.length > 0) return { result: "decision", cause: "test-removed", paths: [...tests, ...all.filter((p) => !tests.includes(p))] };
  return { result: "decision", cause: "dependency-or-test-config-changed", paths: all };
}
