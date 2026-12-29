// @req RUN-10, RUN-9, SEC-6
import { type PublicationInput, foldPath, isStale, matchesPath, planHash, taskHash } from "@harness/contracts";
import { CodeText, bytesOf, titleOf, value } from "./markdown.ts";

/** GitHub accepts 65,536 characters. The harness counts bytes, and leaves space for the first line of the PR. */
const MAX_BYTES = 60_000, LONGEST_EXPLANATION = 20_000;

const ENDS: Readonly<Record<PublicationInput["history"]["plans"][number]["end"], string>> = {
  open: "has no decision", approved: "approved", "revision-requested": "a person asked for a different plan",
  "task-changed": "the task changed", "path-outside-modules": "a change was outside its modules",
};

/**
 * The title and the text of the PR, in the three parts of RUN-10. They depend only on the input, so a repeated publication
 * gives the same text. Each text of an agent, of a person, and of a file name is code, below a label that names its author.
 *
 * It does not show that a text of the agent is correct, and it hides only known forms of secrets.
 */
export function pullRequestText(i: PublicationInput, secrets: readonly string[]): { title: string; body: string } {
  const code = new CodeText(secrets);
  const parts = [recorded(i, code), verification(i, code)];
  const start = `## Stated by the agent, not verified\n\nThe agent wrote all text of this part. It shows nothing, also if it names a test or a result.\n\n### Assumptions\n\n${i.plan.assumptions.length === 0 ? "The plan has no assumption." : code.list(i.plan.assumptions, 2000)}\n\n### Explanation and remaining risks\n\n`;
  const used = bytesOf([...parts, start].join("\n\n"));
  // The space for the fence and for the sentence about a cut.
  const free = Math.min(LONGEST_EXPLANATION, MAX_BYTES - used - 200);
  parts.push(start + (i.explanation === undefined ? "The agent gave no explanation." : code.block(i.explanation, free)));
  const body = parts.join("\n\n");
  if (bytesOf(body) > MAX_BYTES) throw new Error("the text of the PR is too long");
  return { title: `Run ${i.run.run_id}: ${titleOf(i.task.goal, code)}`, body };
}

function recorded(i: PublicationInput, code: CodeText): string {
  const { plan, history, masked_paths, changed_paths, unanswered_questions } = i;
  const masks = new Set(masked_paths.map(foldPath));
  // A masked folder hides each file in it.
  const changedMasked = changed_paths.filter((path) => foldPath(path).split("/").some((_, n, parts) => masks.has(parts.slice(0, n + 1).join("/"))));
  const usd = i.cost.toString().padStart(7, "0"), earlier = history.plans.filter((p) => p.plan_id !== plan.id);
  const lines = [
    "## Recorded by the harness",
    "The goal of the task, written by a person:", code.block(i.task.goal, 2000),
    [
      `- Run: ${value(i.run.run_id)}`, `- Verified commit: ${value(i.candidate_sha)}`, `- Start commit: ${value(i.run.start_commit)}`, `- Task: ${value(taskHash(i.task))}`,
      `- Policy: ${value(i.policy_hash)}`, `- Cost of the model calls: ${usd.slice(0, -6)}.${usd.slice(-6)} USD`, `- Repair cycles: ${history.repair_cycles}`,
      `- Active time: ${Math.floor(history.active_ms / 60_000)} min ${Math.floor(history.active_ms / 1000) % 60} s`, "- Assurance level: not calculated",
    ].join("\n"),
    "### Approved plan",
    `Plan ${value(plan.id)}, version ${plan.version}, ${value(planHash(plan))}. **Written by the agent, approved by a person.** An approval does not show that a text is correct.`,
    "Summary:", code.block(plan.summary, 3000), "Steps:", code.list(plan.steps, 3000),
    ...(plan.non_goals.length === 0 ? ["The plan names no non-goal."] : ["Non-goals:", code.list(plan.non_goals, 2000)]),
    "### Affected modules and changed paths",
    "The agent wrote the names of the modules and of the files. The harness made the list of the changed files from the commit.", code.list(modulesOf(i, code), 7000),
    "### Plan versions",
    earlier.length === 0 ? "This run has no other version of the plan." : listed(earlier.map((p) => `- ${value(p.plan_id)}, version ${p.version}: ${ENDS[p.end]}`), 1500),
    "### Known limits",
    i.open_criteria.length === 0 ? "- No criterion is open." : `- **Open criteria:** ${listed(i.open_criteria.map((n) => value(String(n))), 500, ", ")}. Nothing shows them. A person must examine them.`,
    "- The assurance level is not calculated.",
    "- The evidence is only on the computer of the run. A reader of this PR cannot open it.",
  ];
  if (changedMasked.length > 0)
    lines.push(`**${changedMasked.length} masked files are different from the start commit.** The checks saw them as empty, so no check examined their content. A person must examine them:`, code.list(changedMasked, 5000));
  if (masked_paths.length > 0) lines.push(`Masked files, which the checks saw as empty: ${masked_paths.length}`, code.list(masked_paths, 2000));
  if (unanswered_questions.length > 0) lines.push("Unanswered questions, written by the agent:", code.list(unanswered_questions, 2000));
  return lines.join("\n\n");
}

/** Each comparison of a pattern and a path takes time, and the agent controls the number of both. */
const MAX_COMPARISONS = 200_000;

/** Each module with its changed paths, then the paths that are in no module. */
function modulesOf({ plan, changed_paths }: PublicationInput, code: CodeText): string[] {
  const line = (text: string) => code.line(text);
  const nameOf = ({ name, paths }: PublicationInput["plan"]["modules"][number]) => `module ${line(name)}, permitted: ${paths.map(line).join(", ")}`;
  const changed = (p: string) => `  changed: ${line(p)}`;
  if (plan.modules.reduce((n, m) => n + m.paths.length, 0) * changed_paths.length > MAX_COMPARISONS)
    return [`too many files to show them for each module: ${changed_paths.length} changed files, ${plan.modules.length} modules`, ...changed_paths.map(changed), ...plan.modules.map(nameOf)];
  const rest = new Set(changed_paths);
  const all = plan.modules.map((m) => {
    const own = changed_paths.filter((c) => m.paths.some((p) => matchesPath(p, c)));
    for (const p of own) rest.delete(p);
    return [nameOf(m), ...(own.length === 0 ? ["  no changed file"] : own.map(changed))];
  });
  return [...(rest.size === 0 ? [] : [`in no module of the plan: ${rest.size}`, ...[...rest].map(changed)]), ...all.flat()];
}

function verification(i: PublicationInput, code: CodeText): string {
  const { results, evidence, candidate_sha: sha, task } = i;
  const current = evidence.filter((e) => !isStale(e, sha)), used = new Set<string>();
  const rows = results.map((r) => {
    const { source: s } = r, criterion = s.type === "proof" ? String(s.criterion) : "-";
    if (s.type === "person") return `| ${value(r.check_id)} | - | ${verdict(r, sha)} | a person | - | - |`;
    const item = current.find((e) => e.content_hash === s.output_hash && (s.type !== "proof" || e.criterion === undefined || e.criterion === s.criterion));
    if (item !== undefined) used.add(item.id);
    return `| ${value(r.check_id)} | ${criterion} | ${verdict(r, sha)} | ${item?.origin ?? "not recorded"} | ${item?.environment ?? "not recorded"} | ${value(s.output_hash)} |`;
  });
  for (const e of current) if (!used.has(e.id)) rows.push(`| - | ${e.criterion ?? "-"} | evidence only | ${e.origin} | ${e.environment} | ${value(e.content_hash)} |`);
  const old = evidence.length - current.length;
  return [
    "## Verification",
    "The harness recorded these results outside the container. `candidate` as origin means that code of this commit operated in the process, so it can have changed its own result.",
    rows.length === 0 ? "**There is no result.**" : `| Check | Criterion | Result | Origin | Environment | Hash of the output |\n| --- | --- | --- | --- | --- | --- |\n${listed(rows, 13_000)}`,
    ...(old === 0 ? [] : [`${old} items of evidence are for a different commit and are not in the table.`]),
    "The criteria of the task, written by a person, with their proofs:",
    code.list(task.criteria.map(({ text, proof }, n) => {
      const id = proof.type === "verify" ? `verify-${proof.script}` : `proof-${n}`, r = results.find((x) => x.check_id === id);
      const state = proof.type === "human-review" || i.open_criteria.includes(n) ? "open, a person must examine it" : r === undefined ? `${id}: no result` : `${id}: ${verdict(r, sha)}`;
      return `criterion ${n}, ${proof.type}${"test" in proof ? ` ${code.line(proof.test)}` : ""}: ${state}\n${text}`;
    }), 5000),
  ].join("\n\n");
}

function verdict(r: PublicationInput["results"][number], sha: string): string {
  return r.candidate_sha === sha ? r.result : `${r.result}, but for a different commit: it does not count`;
}

/** Lines of the harness with a limit. The number of the lines that are not shown is never hidden. */
function listed(lines: readonly string[], limit: number, separator = "\n"): string {
  let size = 0, n = 0;
  for (; n < lines.length; n++) {
    size += bytesOf(lines[n] ?? "") + separator.length;
    if (size > limit) break;
  }
  const missing = lines.length - n;
  return lines.slice(0, n).join(separator) + (missing === 0 ? "" : `${separator === "\n" ? "\n\n" : separator}**${missing} more are not shown here, because the PR has a maximum length**`);
}
