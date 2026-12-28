import { type PublicationInput, type PublicationPort, canonicalJson } from "../../src/index.ts";
import type { PublicationSubject } from "../suites/publication.ts";
import { FakeGitHost, makeFakeGitHost } from "./git-host.ts";

/** Uses the fake Git host. The text of the PR is only the data of the input. */
export class FakePublication implements PublicationPort {
  readonly host: FakeGitHost;
  available = true;

  constructor(host = new FakeGitHost()) {
    this.host = host;
  }

  /** What the PR shows. It has no time and no random value, so a repeated publication gives the same text. */
  text(i: PublicationInput): string {
    return canonicalJson({
      goal: i.task.goal, plan: i.plan.id, assumptions: i.plan.assumptions, non_goals: i.plan.non_goals, history: i.history, changed_paths: i.changed_paths,
      results: i.results.map((r) => [r.check_id, r.result]), open_criteria: i.open_criteria, questions: i.unanswered_questions, masked: i.masked_paths,
      explanation: i.explanation ?? "The agent gave no explanation.", assurance: i.assurance.status, cost: i.cost.toString(), policy: i.policy_hash,
    });
  }

  async publish(i: PublicationInput, signal: AbortSignal): ReturnType<PublicationPort["publish"]> {
    if (signal.aborted) return { ok: false, reason: "aborted" };
    if (!this.available) return { ok: false, reason: "unavailable" };
    const existing = [...this.host.prs].find(([, p]) => p.branch === i.branch);
    if (existing?.[1].ended !== undefined) return { ok: false, reason: "pull-request-ended" };
    const remote = await this.host.readBranch(i.branch);
    if (remote !== i.candidate_sha) {
      if (remote !== i.expected_remote_sha) return { ok: false, reason: "branch-moved" };
      const pushed = await this.host.pushBranch({ branch: i.branch, commit: i.candidate_sha, expected: remote, idempotency_key: `${i.idempotency_key}-push` });
      if (!pushed.ok) return { ok: false, reason: pushed.reason === "idempotency-conflict" ? pushed.reason : "branch-moved" };
    }
    const r = await this.host.openPullRequest({ branch: i.branch, base: i.target_branch, title: i.task.goal, body: this.text(i), idempotency_key: `${i.idempotency_key}-pr` });
    if (!r.ok) return { ok: false, reason: r.reason === "idempotency-conflict" ? r.reason : "branch-moved" };
    return { ok: true, pr_id: r.pr.pr_id, branch: i.branch };
  }

  async readPullRequest({ pr_id, own_objects }: Parameters<PublicationPort["readPullRequest"]>[0]): ReturnType<PublicationPort["readPullRequest"]> {
    if (!this.available) throw new Error("the Git host does not answer");
    const pr = await this.host.readPullRequest(pr_id);
    if (pr === undefined) return undefined;
    const comments = await this.host.readComments(pr_id);
    return { pr, comments: comments.map((c) => ({ ...c, author_kind: own_objects.includes(c.comment_id) ? "agent" : c.author_kind })) };
  }
}

export function makeFakePublication(): PublicationSubject {
  const port = new FakePublication();
  const { host, ...persons } = makeFakeGitHost(port.host);
  return {
    port, ...persons,
    readBranch: (b) => host.readBranch(b),
    countPullRequests: () => Promise.resolve(port.host.prs.size),
    moveBranch: (b, c) => { port.host.branches.set(b, c); return Promise.resolve(); },
    setAvailable: (v) => { port.available = v; },
  };
}
