import { type PublicationInput, type PublicationPort, canonicalJson } from "../../src/index.ts";
import type { PublicationSubject } from "../suites/publication.ts";
import { SAMPLE_SECRET } from "../suites/secret-scan.ts";
import { FakeGitHost, makeFakeGitHost } from "./git-host.ts";

/** The text of an agent, with no secret, no active mention, and no HTML. */
const harmless = (s: string) => s.replaceAll(SAMPLE_SECRET, "[secret]").replaceAll("@", "(at)").replaceAll("<", "&lt;");

/** Uses the fake Git host. The text of the PR is only the data of the input. */
export class FakePublication implements PublicationPort {
  readonly host: FakeGitHost;
  available = true;

  constructor(host = new FakeGitHost()) {
    this.host = host;
  }

  /** What the PR shows. It has no time and no random value, so a repeated publication gives the same text. */
  text(i: PublicationInput): string {
    const recorded = {
      goal: i.task.goal, plan: i.plan.id, non_goals: i.plan.non_goals.map(harmless), history: i.history, changed_paths: i.changed_paths, cost: i.cost.toString(), policy: i.policy_hash,
      "open criteria": i.open_criteria, "unanswered questions": i.unanswered_questions.map(harmless), "masked files": i.masked_paths, "assurance level": "not calculated",
    };
    const explanation = (i.explanation === undefined ? "The agent gave no explanation." : harmless(i.explanation)).slice(0, 10_000);
    return [
      "## Recorded by the harness", canonicalJson(recorded), "## Verification", canonicalJson(i.results.map((r) => [r.check_id, r.result])),
      "## Stated by the agent, not verified", canonicalJson({ assumptions: i.plan.assumptions.map(harmless) }), explanation,
    ].join("\n\n");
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
    readText: (id) => { const p = port.host.prs.get(id); return Promise.resolve(`${p?.title ?? ""}\n${p?.body ?? ""}`); },
    countPullRequests: () => Promise.resolve(port.host.prs.size),
    moveBranch: (b, c) => { port.host.branches.set(b, c); return Promise.resolve(); },
    setAvailable: (v) => { port.available = v; },
  };
}
