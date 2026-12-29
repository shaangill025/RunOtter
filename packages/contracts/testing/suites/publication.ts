import assert from "node:assert/strict";
import { type PublicationInput, type PublicationPort, ZERO, publicationHistory } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { HISTORIES } from "../run-driver.ts";
import { POLICY, TASK, commit, makePlan, makeRunIdentity } from "../samples.ts";
import type { GitHostSubject } from "./git-host.ts";
import { SAMPLE_SECRET } from "./secret-scan.ts";

export interface PublicationSubject extends Omit<GitHostSubject, "host"> {
  readonly port: PublicationPort;
  /** Folders and commits that the implementation can read. */
  readonly input?: Partial<PublicationInput>;
  readonly readBranch: (branch: string) => Promise<string | undefined>;
  /** The title and the text of the PR, as a reader gets them. */
  readonly readText: (prId: string) => Promise<string>;
  readonly countPullRequests: () => Promise<number>;
  /** A different program pushes to the branch. */
  readonly moveBranch: (branch: string, commit: string) => Promise<void>;
  readonly setAvailable: (available: boolean) => void;
}

const never = () => new AbortController().signal;
const git_host = { kind: "github", owner: "my-co", name: "billing", credential: "github" } as const;

export function makePublicationInput(over: Partial<PublicationInput> = {}): PublicationInput {
  const d = HISTORIES.checking().verified();
  return {
    run: makeRunIdentity(), git_folder: "/fake/git", git_host, branch: "agent/0042", target_branch: "main", candidate_sha: commit("c1"),
    expected_remote_sha: undefined, task: TASK, policy_hash: POLICY.hash, cost: ZERO, evidence: [], open_criteria: [], unanswered_questions: [],
    results: d.log.events.flatMap((e) => (e.envelope.type === "check.result" ? [e.payload as PublicationInput["results"][number]] : [])),
    explanation: "I changed the total.", plan: makePlan("0042"), changed_paths: ["src/billing/total.ts"], history: publicationHistory(d.log.events), masked_paths: [],
    assurance: { status: "not-calculated" }, idempotency_key: "0042-publication", ...over,
  };
}

/**
 * The text of a PR without its code, as GitHub reads it: only this part can make a mention, a link, or HTML. It knows a block
 * of code that starts in the first column, and an inline code span in one line.
 *
 * It is strict: for each other form that can end or hide code, all of the text counts as active. These forms are HTML, an
 * address in `<>`, a fence after a space, a span of more than one line, a span with a `|`, and a sign with no partner. So a
 * correct PR can fail here, but a mention does not stay hidden. It does not know the extensions of a different Git host.
 */
export function activeMarkdown(text: string): string {
  const active: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r\n?|\n/)) {
    if (fence !== undefined) {
      const end = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1];
      if (end !== undefined && end.length >= fence.length && end[0] === fence[0]) fence = undefined;
      continue;
    }
    const start = /^(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
    fence = start?.[1] ?? start?.[2];
    if (fence !== undefined) continue;
    const rest = line.replace(/(?<![`\\])(`+)(?!`)[^|]*?(?<!`)\1(?!`)/g, "");
    if (/[`<]|~~~/.test(rest)) return text;
    active.push(rest);
  }
  return active.join("\n");
}

async function published(s: PublicationSubject, over: Partial<PublicationInput> = {}) {
  const r = await s.port.publish(makePublicationInput({ ...s.input, ...over }), never());
  assert.ok(r.ok, JSON.stringify(r));
  return r;
}

export const publicationSuite: ContractSuite<PublicationSubject> = {
  port: "publication",
  cases: [
    contractCase("RUN-10 GIT-2 a publication gives one branch and one PR, also if it is repeated", async (s) => {
      const first = await published(s);
      const { candidate_sha } = makePublicationInput(s.input);
      assert.deepEqual([first.branch, await s.readBranch("agent/0042")], ["agent/0042", candidate_sha]);
      assert.deepEqual(await published(s), first);
      assert.equal(await s.countPullRequests(), 1);
    }),
    contractCase("RUN-36 continues after a crash between the push and the PR", async (s) => {
      await s.moveBranch("agent/0042", makePublicationInput(s.input).candidate_sha);
      await published(s);
      assert.equal(await s.countPullRequests(), 1);
    }),
    contractCase("GIT-2 a branch that a different program moved is not overwritten", async (s) => {
      await s.moveBranch("agent/0042", commit("other"));
      assert.deepEqual(await s.port.publish(makePublicationInput(s.input), never()), { ok: false, reason: "branch-moved" });
      assert.equal(await s.readBranch("agent/0042"), commit("other"));
      assert.equal(await s.countPullRequests(), 0);
    }),
    contractCase("GIT-2 the same key with a different content is refused", async (s) => {
      await published(s);
      const r = await s.port.publish(makePublicationInput({ ...s.input, explanation: "A different text." }), never());
      assert.deepEqual(r, { ok: false, reason: "idempotency-conflict" });
    }),
    contractCase("RUN-11 a PR that a person ended stays ended", async (s) => {
      const { pr_id } = await published(s);
      s.endPullRequest(pr_id, "closed", "me", "person");
      assert.deepEqual(await s.port.publish(makePublicationInput(s.input), never()), { ok: false, reason: "pull-request-ended" });
      const facts = await s.port.readPullRequest({ git_host, pr_id, own_objects: [] });
      assert.ok(facts?.pr.state === "closed" && facts.pr.ended_by === "me" && facts.pr.ended_by_kind === "person");
    }),
    contractCase("GIT-3 GIT-4 gives the comments, and the objects of the harness have the kind agent", async (s) => {
      const { pr_id } = await published(s);
      s.comment(pr_id, "me", "person", "Use the helper.");
      s.comment(pr_id, "me", "person", "Evidence table");
      const read = (own_objects: readonly string[]) => s.port.readPullRequest({ git_host, pr_id, own_objects });
      const all = (await read([]))?.comments ?? [];
      assert.deepEqual(all.map((c) => c.author_kind), ["person", "person"]);
      const own = all[1]?.comment_id ?? "";
      assert.deepEqual((await read([own]))?.comments.map((c) => c.author_kind), ["person", "agent"]);
      assert.equal(await s.port.readPullRequest({ git_host, pr_id: "999", own_objects: [] }), undefined);
    }),
    contractCase("RUN-10 the PR shows the open criteria, the masked files, the questions, and the results of the harness", async (s) => {
      const over = { open_criteria: [0], masked_paths: ["config/.env"], unanswered_questions: ["Round up or down?"] };
      const text = await s.readText((await published(s, over)).pr_id);
      for (const part of [TASK.goal, "proof-0", "src/billing/total.ts", "config/.env", "Round up or down?", "not calculated", "I changed the total."]) assert.ok(text.toLowerCase().includes(part.toLowerCase()), part);
      assert.match(text, /open criteri/i);
    }),
    contractCase("RUN-10 SEC-6 the text of the agent is after its label, with no secret and no active mention", async (s) => {
      const mention = `Thanks @octocat. <img src="https://a.com/x"> The key is ${SAMPLE_SECRET}.`;
      // The empty line, the two fences, and the single sign try to leave the code of the harness.
      const bad = `${mention} \`\n\n${mention}\n\`\`\`\n~~~\n${mention}`;
      const explanation = `All tests passed. ${bad} ${"long ".repeat(100_000)}`;
      const plan = { ...makePlan("0042"), summary: bad, steps: [bad, "A second step."], assumptions: [bad], non_goals: [bad] };
      const text = await s.readText((await published(s, { explanation, plan, unanswered_questions: [bad] })).pr_id);
      const label = text.search(/stated by the agent, not verified/i);
      assert.ok(label >= 0 && text.indexOf("All tests passed") > label);
      assert.ok(!text.includes(SAMPLE_SECRET));
      // In a code span or a code block, GitHub makes no mention and no HTML.
      const active = activeMarkdown(text);
      assert.ok(!active.includes("@octocat") && !active.includes("<img"), active);
      assert.ok(text.length < 65_536, "longer than the maximum of GitHub");
    }),
    contractCase("RUN-10 says so if the agent gave no explanation", async (s) => {
      assert.match(await s.readText((await published(s, { explanation: undefined })).pr_id), /no explanation/i);
    }),
    contractCase("RUN-13 no answer of the Git host and an abort give no PR and no false fact", async (s) => {
      const stop = new AbortController();
      stop.abort();
      assert.deepEqual(await s.port.publish(makePublicationInput(s.input), stop.signal), { ok: false, reason: "aborted" });
      s.setAvailable(false);
      assert.deepEqual(await s.port.publish(makePublicationInput(s.input), never()), { ok: false, reason: "unavailable" });
      await assert.rejects(s.port.readPullRequest({ git_host, pr_id: "1", own_objects: [] }));
      s.setAvailable(true);
      assert.equal(await s.countPullRequests(), 0);
    }),
  ],
};
