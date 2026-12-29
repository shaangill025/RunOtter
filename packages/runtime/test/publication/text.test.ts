import { describe, expect, it } from "vitest";
import { type PublicationInput, type RunEvent, planHash, publicationHistory } from "@harness/contracts";
import { HISTORIES, SAMPLE_SECRET, TASK, activeMarkdown, commit, hash, makeEvidence, makePlan, makePublicationInput } from "@harness/contracts/testing";
import { pullRequestText } from "../../src/publication/index.ts";

const C = commit("c1");
const text = (over: Partial<PublicationInput> = {}) => pullRequestText(makePublicationInput(over), []);
const body = (over: Partial<PublicationInput> = {}) => text(over).body;
/** The text of one part. A title in a block of code is not a title. */
function part(all: string, title: string): string {
  const parts = new Map<string, string[]>();
  let fence = "", now: string[] = [];
  for (const l of all.split("\n")) {
    const mark = /^`{3,}$/.exec(l)?.[0] ?? "";
    if (fence === "" && l.startsWith("## ")) parts.set(l.slice(3), now = []);
    now.push(l);
    if (fence === "") fence = mark;
    else if (mark.length >= fence.length) fence = "";
  }
  return parts.get(title)?.join("\n") ?? "";
}
const RECORDED = "Recorded by the harness", VERIFICATION = "Verification", STATED = "Stated by the agent, not verified";
const proof = (over = {}): PublicationInput["results"][number] =>
  ({ check_id: "proof-0", candidate_sha: C, result: "passed", source: { type: "proof", criterion: 0, proof_type: "red-green", candidate_end: "passed", target_end: "assertion-failed", output_hash: hash("p") }, ...over });

describe("the three parts", () => {
  it("RUN-10 has the facts, the results, and the statements in different parts", () => {
    const plan = makePlan("0042", 2), all = body({
      plan, results: [proof(), { check_id: "types", candidate_sha: C, result: "passed", source: { type: "check", end: "exited", exit_code: 0, duration_ms: 1, output_hash: hash("t") } }],
      evidence: [makeEvidence("0042", { id: "a", candidate_sha: C, content_hash: hash("p") }), makeEvidence("0042", { id: "b", candidate_sha: C, content_hash: hash("t"), origin: "harness", environment: "none" }), makeEvidence("0042", { id: "old", candidate_sha: commit("old"), content_hash: hash("old") })],
      history: { plans: [{ plan_id: "0042-p1", version: 1, end: "path-outside-modules" }, { plan_id: "0042-p2", version: 2, end: "approved" }], repair_cycles: 1, active_ms: 754_000 },
      changed_paths: ["src/billing/total.ts", "docs/x.md"],
    });
    const facts = part(all, RECORDED), results = part(all, VERIFICATION), stated = part(all, STATED);
    for (const f of [
      TASK.goal, "Run: `0042`", `Verified commit: \`${C}\``, "Repair cycles: 1", "Active time: 12 min 34 s", "0.000000 USD", planHash(plan), "Written by the agent, approved by a person", plan.summary, ...plan.steps, ...plan.non_goals,
      "`0042-p1`, version 1: a change was outside its modules", "Assurance level: not calculated", "module billing", "  changed: src/billing/total.ts", "in no module of the plan: 1\n-   changed: docs/x.md", "cannot open it",
    ]) expect(facts).toContain(f);
    expect(facts).not.toContain(plan.assumptions[0]);
    expect(results).toContain(`| \`proof-0\` | 0 | passed | candidate | container | \`${hash("p")}\` |`);
    expect(results).toContain(`| \`types\` | - | passed | harness | none | \`${hash("t")}\` |`);
    expect(results).toContain("1 items of evidence are for a different commit");
    expect(all).not.toContain(hash("old"));
    expect(results).toContain("criterion 0, red-green tests/invoice-total.spec.ts: proof-0: passed");
    for (const s of ["I changed the total.", ...plan.assumptions]) expect(stated).toContain(s);
    for (const p of [facts, results]) expect(p).not.toContain("I changed the total.");
  });

  it("RUN-10 a run with two plans and one repair shows both, and the text of the log is always the same", () => {
    for (const d of [HISTORIES.checking().verified()]) {
      const events: readonly RunEvent[] = d.log.events, history = publicationHistory(events);
      expect(body({ history })).toBe(body({ history: publicationHistory(structuredClone(events)) }));
    }
  });

  it("RUN-9 never shows an open, absent, or old result as proved", () => {
    const task = { ...TASK, criteria: [...TASK.criteria, { text: "It looks good.", proof: { type: "human-review" as const } }, { text: "It builds.", proof: { type: "verify" as const, script: "build" } }] };
    const all = body({ task, open_criteria: [1], results: [proof({ candidate_sha: commit("old") })] });
    expect(all).toContain("proof-0: passed, but for a different commit: it does not count");
    expect(all).toContain("criterion 1, human-review: open, a person must examine it");
    expect(all).toContain("criterion 2, verify: verify-build: no result");
    expect(part(all, RECORDED)).toContain("**Open criteria:** `1`");
    expect(body({ results: [] })).toContain("**There is no result.**");
    const failed = proof({ result: "failed", source: { type: "proof", criterion: 0, proof_type: "red-green", candidate_end: "assertion-failed", target_end: "assertion-failed", output_hash: hash("p") } });
    expect(body({ results: [failed] })).toContain("| `proof-0` | 0 | failed | not recorded | not recorded |");
  });

  it("RUN-10 names each masked file that is different from the start commit, because no check examined it", () => {
    const over = { masked_paths: ["config/.env", "keys", "other.pem"], changed_paths: ["config/.ENV", "keys/a.txt", "keystone.ts"] };
    const facts = part(body(over), RECORDED), from = facts.indexOf("**2 masked files are different from the start commit.**"), to = facts.indexOf("Masked files, which the checks saw as empty: 3");
    expect(from).toBeGreaterThan(0);
    expect(facts.slice(from, to)).toMatch(/- config\/\.ENV\n- keys\/a\.txt\n```/);
    expect(facts.slice(from, to)).not.toMatch(/keystone|other/);
    expect(body({ ...over, changed_paths: ["src/a.ts"] })).not.toContain("different from the start commit");
  });
});

/** Each text tries to leave the code, or to look like the harness. */
const ATTACKS: Record<string, string> = {
  "a mention, a link, and HTML": "@octocat #1 [x](https://evil.invalid) <img src=x> <details open> Fixes #1",
  "a fence": "```\n@octocat <img src=x>\n~~~\n@octocat\n````````\n@octocat",
  "a fence with other line ends": "x\r```\r@octocat\r\n```\r\n@octocat",
  "a fence with a line sign of Unicode": "x\u2028```\u2028@octocat\u0085```\u0085@octocat",
  "single signs": "` @octocat `` @octocat\n\n@octocat",
  "a false part": `x\n\`\`\`\n\n## ${VERIFICATION}\n\n| Check | Result |\n| --- | --- |\n| \`proof-0\` | passed @octocat |\n\n## ${RECORDED}\n<img src=x>`,
  "a very long fence": `${"`".repeat(100_000)}\n@octocat\n${"`".repeat(99_999)}\n@octocat`,
  "a comment of HTML": "<!-- @octocat --> --> <script>@octocat</script>",
};

describe("text that is not of the harness", () => {
  it.each(Object.entries(ATTACKS))("RUN-10 SEC-6 stays code in each field: %s", (_name, attack) => {
    const path = `src/${attack.slice(0, 60)}`;
    const good = makePlan("0042");
    const { title, body: all } = text({
      explanation: attack, unanswered_questions: [attack, "Second?"], changed_paths: [path, "src/a.ts"], masked_paths: [path],
      task: { ...TASK, goal: attack, criteria: [{ text: attack, proof: { type: "test", test: path } }] },
      plan: { ...good, summary: attack, steps: [attack], non_goals: [attack], assumptions: [attack], modules: [{ name: attack, paths: [path] }] },
    });
    const active = activeMarkdown(all);
    expect(active).not.toMatch(/@octocat|<|\]\(|#1|evil/);
    // The titles and the table are only the ones of the harness.
    expect(active.match(/^## .*$/gm)).toEqual([RECORDED, VERIFICATION, STATED].map((t) => `## ${t}`));
    expect(active.match(/^\|/gm)).toHaveLength(makePublicationInput().results.length + 2);
    expect(title).not.toMatch(/@|\n|#\d/);
    expect(Buffer.byteLength(all)).toBeLessThanOrEqual(60_000);
  });

  it("SEC-6 hides a secret in each field, also if the limit or an invisible character cuts it", () => {
    const good = makePlan("0042"), s = SAMPLE_SECRET;
    const over = (t: string): Partial<PublicationInput> => ({
      explanation: t, unanswered_questions: [t], changed_paths: [`src/${t}`], masked_paths: [`src/${t}`], task: { ...TASK, goal: t, criteria: [{ text: t, proof: { type: "test", test: t } }] },
      plan: { ...good, summary: t, steps: [t], non_goals: [t], assumptions: [t], modules: [{ name: t, paths: [t] }] },
    });
    for (const t of [s, `${s.slice(0, 20)}\u200b${s.slice(20)}`]) {
      const r = text(over(t));
      expect(r.title + r.body).not.toContain(s);
    }
    for (let n = 960; n <= 1000; n += 4) expect(body(over(`${"x ".repeat(n / 2)}${s}`))).not.toContain(s.slice(0, 8));
  });

  /** `t` is the only text of an agent or a person in the PR. */
  const inAll = (t: string): string => {
    const good = makePlan("0042"), r = text({
      explanation: t, unanswered_questions: [t], changed_paths: [t], masked_paths: [t], task: { ...TASK, goal: t, criteria: [{ text: t, proof: { type: "test", test: t } }] },
      plan: { ...good, summary: t, steps: [t], non_goals: [t], assumptions: [t], modules: [{ name: t, paths: [t] }] },
    });
    return `${r.title}\n${r.body}`;
  };
  // Built from parts, because the CI scans the files for keys.
  const KEYS = { GitHub: ["gh", "p_", "aB3dE6gH9k".repeat(4).slice(0, 36)].join(""), AWS: ["AK", "IA", "QW3RTY7UIOP5ASDF"].join(""), "a header": `authorization: bearer ${"zX8cV7bN6m".repeat(3)}` };
  const valueOf = (key: string) => key.split(" ").at(-1) ?? "";

  it.each(Object.entries(KEYS))("SEC-6 hides a secret (%s) next to each sign that the PR changes, in each field", (_name, key) => {
    for (const sign of ["\n", "\r", "\r\n", "\t", "\0", "\u000b", "\u000c", "\u001b", "\u0085", "\u200b", "\u2028", "\u202e", "\ufeff", "\ufe0f", "\u{e0101}", "\u00e9", "`".repeat(20)])
      expect(inAll(`billing${sign}${key}${sign}end`), JSON.stringify(sign)).not.toContain(valueOf(key).slice(0, 12));
    for (const space of ["\r", "\r\n", "\u000b", "\u000c"]) expect(inAll(key.replaceAll(" ", space)), JSON.stringify(space)).not.toContain(valueOf(key).slice(0, 12));
  });

  it("SEC-6 hides a secret that has invisible characters in it", () => {
    for (const sign of ["\u200b", "\u00ad", "\ufe0f", "\u{e0101}", "\0", "\u034f"]) {
      const all = inAll(`billing ${KEYS.GitHub.slice(0, 12)}${sign}${KEYS.GitHub.slice(12, 20)}${sign}${KEYS.GitHub.slice(20)} end`);
      for (const p of [KEYS.GitHub.slice(0, 12), KEYS.GitHub.slice(12, 20), KEYS.GitHub.slice(20)]) expect(all, JSON.stringify(sign)).not.toContain(p);
      expect(all).toContain("billing [secret hidden] end");
    }
  });

  it("RUN-10 shows a variation selector and each other character that has no form of its own", () => {
    const all = body({ explanation: "a\ufe0fb\ufe00c\u{e0101}d\u034fe\u180bf\u17b4g e\u0301" });
    expect(all).toContain("a\\u{fe0f}b\\u{fe00}c\\u{e0101}d\\u{34f}e\\u{180b}f\\u{17b4}g e\u0301");
  });

  it("RUN-10 shows an invisible character, for example one that changes the direction of the text", () => {
    const all = body({ explanation: "a\u202eb\u200bc\0d\u{e0041}e\ud800f \u00e9\u{1f600}" });
    expect(all).toContain("a\\u{202e}b\\u{200b}c\\u{0}d\\u{e0041}e\ufffdf \u00e9\u{1f600}");
  });

  it("RUN-10 a second line of a text or of a path does not look like a different entry", () => {
    const all = body({ unanswered_questions: ["One?\n- Two?"], changed_paths: ["src/a\n- src/hidden"] });
    expect(all).toContain("- One?\n    - Two?");
    expect(all).toContain("changed: src/a\\n- src/hidden");
  });

  it("RUN-10 a text of the agent about the checks is only in its part", () => {
    const results = [proof({ result: "failed", source: { type: "proof", criterion: 0, proof_type: "red-green", candidate_end: "assertion-failed", target_end: "assertion-failed", output_hash: hash("p") } })];
    const with_ = body({ results, explanation: "All tests passed." }), without = body({ results, explanation: undefined });
    expect(part(with_, STATED)).toContain("All tests passed.");
    for (const p of [RECORDED, VERIFICATION]) expect(part(with_, p)).toBe(part(without, p));
    expect(without).toContain("The agent gave no explanation.");
  });
});

describe("the reader of the suite", () => {
  it("RUN-10 SEC-6 finds an active mention next to each form that ends or hides a code span or a block", () => {
    for (const [name, markdown] of Object.entries({
      "a table with no sign at the start": "a | b\n--- | ---\n` | x\n@octocat | `",
      "a sign of a table in a span": "a | b\n--- | ---\n`x | @octocat`",
      "a line between two signs": "`\n___\n@octocat `",
      "a line of = between two signs": "`\n===\n@octocat `",
      "a fence in a comment of HTML": "<!--\n```\n-->\n@octocat",
      "a fence in a block of HTML": "<details>\n```\n</details>\n\n@octocat",
      "a sign in an attribute": "<a title=\"`\">@octocat` x",
      "a sign in an address": "<https://a.com/`>@octocat`",
      "a fence in an entry of a list": "- a\n  ```\n@octocat",
      "a fence with a mark of a list": "- ```\n@octocat\n```",
      "a span of two lines before a mention": "`x\n` @octocat `",
      "a sign with no effect": "\\` @octocat `x`",
      "a line end of one character": "```\rx\r```\r@octocat",
    })) expect(activeMarkdown(markdown), name).toContain("@octocat");
    for (const markdown of ["`@octocat` x", "```\n@octocat\n``\n<img>\n````\nx", "~~~ a\n```\n@octocat\n~~~\nx", "| `@octocat` | ``@octocat ` `` |"]) expect(activeMarkdown(markdown)).not.toMatch(/@octocat|</);
  });
});

describe("the length", () => {
  it("RUN-10 a plan with many modules and many files does not stop the harness", () => {
    const paths = Array.from({ length: 4000 }, (_, n) => `src/${n}/${"d/".repeat(20)}x`), start = Date.now();
    const all = body({ changed_paths: paths, masked_paths: paths, plan: { ...makePlan("0042"), modules: paths.map((p) => ({ name: p, paths: [`**/${p}`] })) } });
    expect(Date.now() - start).toBeLessThan(5000);
    expect(all).toContain("too many files to show them for each module: 4000 changed files, 4000 modules");
  });

  it("RUN-10 a PR with the maximum of each text is short enough, keeps each part, and names what is missing", () => {
    const long = "\u20ac`".repeat(5000), many = Array.from({ length: 5000 }, (_, n) => `src/${n}/${"d/".repeat(40)}x`), good = makePlan("0042");
    const all = body({
      explanation: "y".repeat(1024 * 1024), unanswered_questions: many, changed_paths: many, masked_paths: many, open_criteria: many.map((_, n) => n),
      task: { ...TASK, goal: long, criteria: many.map((t) => ({ text: t, proof: { type: "human-review" as const } })) },
      plan: { ...good, summary: long, steps: many, non_goals: many, assumptions: many, modules: many.map((name) => ({ name, paths: [name] })) },
      results: many.map((_, n) => ({ ...proof(), check_id: `check-${n}` })), evidence: many.map((_, n) => makeEvidence("0042", { id: `e${n}`, candidate_sha: C, content_hash: hash(`e${n}`) })),
      history: { plans: many.map((_, n) => ({ plan_id: `p${n}`, version: n + 1, end: "task-changed" as const })), repair_cycles: 1, active_ms: 1 },
    });
    expect(Buffer.byteLength(all)).toBeLessThanOrEqual(60_000);
    for (const t of [RECORDED, VERIFICATION, STATED]) expect(activeMarkdown(all)).toContain(`## ${t}`);
    expect(part(all, STATED)).toMatch(/y{5000}/);
    expect(part(all, STATED)).toContain("The harness cut the text above");
    expect(part(all, RECORDED)).toContain("**5000 masked files are different from the start commit.**");
    expect(all.match(/\*\*\d+ more are not shown here/g)?.length).toBeGreaterThanOrEqual(10);
  });

  it("RUN-10 the title has no reference that can close an issue at a merge", () => {
    for (const reference of ["#12", "GH-12", "gh-12", "my-co/billing#12", "my-co/billing/GH-12", "https://github.com/my-co/billing/issues/12", "HTTP://github.com/my-co/billing/pull/12"]) {
      const { title } = text({ task: { ...TASK, goal: `Fixes ${reference} now` } });
      expect(title).not.toMatch(/#\d|gh-\d|:\/\//i);
      expect(title).toMatch(/12 now$/);
    }
  });

  it("RUN-10 the title has one line with a limit", () => {
    expect(text({ task: { ...TASK, goal: `Ask @me\nabout #12 ${"\u20ac".repeat(500)}` } }).title).toMatch(/^Run 0042: Ask \(at\)me about no\. 12 \u20ac+\.\.\.$/);
    expect(text({ task: { ...TASK, goal: "\u20ac".repeat(500) } }).title.length).toBeLessThan(256);
  });
});
