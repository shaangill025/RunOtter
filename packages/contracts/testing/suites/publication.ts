import assert from "node:assert/strict";
import { type PublicationInput, type PublicationPort, ZERO, publicationHistory } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { HISTORIES } from "../run-driver.ts";
import { POLICY, TASK, commit, makePlan, makeRunIdentity } from "../samples.ts";
import type { GitHostSubject } from "./git-host.ts";

export interface PublicationSubject extends Omit<GitHostSubject, "host"> {
  readonly port: PublicationPort;
  /** Folders and commits that the implementation can read. */
  readonly input?: Partial<PublicationInput>;
  readonly readBranch: (branch: string) => Promise<string | undefined>;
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
