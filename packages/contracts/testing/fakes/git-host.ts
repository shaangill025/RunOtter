import {
  type AuthorKind, type BranchProtection, type GitHostPort, type PullRequest, type ReviewComment, canonicalJson,
} from "../../src/index.ts";
import type { GitHostSubject } from "../suites/git-host.ts";
import { at } from "../samples.ts";

export const accountId = (name: string) => `id-${name}`;

export class FakeGitHost implements GitHostPort {
  readonly branches = new Map<string, string>();
  readonly prs = new Map<string, { branch: string; title: string; body: string; ended?: { state: "merged" | "closed"; by: string; kind: AuthorKind; head: string } }>();
  readonly comments = new Map<string, ReviewComment[]>();
  readonly #keys = new Map<string, { input: string; result: string }>();
  readonly #protection: ReadonlyMap<string, BranchProtection> = new Map([["main", { required_checks: ["harness"], dismisses_stale_approvals: true }]]);

  /** The earlier result of the same request, or a refusal for a different request with the same key. */
  #earlier(key: string, input: object): { conflict: true } | { conflict: false; result: string } | undefined {
    const before = this.#keys.get(key);
    if (before === undefined) return undefined;
    return before.input === canonicalJson(JSON.parse(JSON.stringify(input))) ? { conflict: false, result: before.result } : { conflict: true };
  }

  #remember(key: string, input: object, result: string): void {
    this.#keys.set(key, { input: canonicalJson(JSON.parse(JSON.stringify(input))), result });
  }

  readBranch(branch: string) {
    return Promise.resolve(this.branches.get(branch));
  }

  pushBranch(input: Parameters<GitHostPort["pushBranch"]>[0]): ReturnType<GitHostPort["pushBranch"]> {
    const earlier = this.#earlier(input.idempotency_key, input);
    if (earlier !== undefined) return Promise.resolve(earlier.conflict ? { ok: false, reason: "idempotency-conflict" } : { ok: true });
    if (this.branches.get(input.branch) !== input.expected) return Promise.resolve({ ok: false, reason: "branch-moved" });
    this.branches.set(input.branch, input.commit);
    this.#remember(input.idempotency_key, input, "");
    return Promise.resolve({ ok: true });
  }

  #view(prId: string): PullRequest | undefined {
    const p = this.prs.get(prId);
    if (p === undefined) return undefined;
    const base = { pr_id: prId, branch: p.branch };
    return p.ended === undefined
      ? { ...base, state: "open", head_commit: this.branches.get(p.branch) ?? "" }
      : { ...base, state: p.ended.state, head_commit: p.ended.head, ended_by: p.ended.by, ended_by_kind: p.ended.kind };
  }

  openPullRequest(input: Parameters<GitHostPort["openPullRequest"]>[0]): ReturnType<GitHostPort["openPullRequest"]> {
    const earlier = this.#earlier(input.idempotency_key, input);
    if (earlier?.conflict === true) return Promise.resolve({ ok: false, reason: "idempotency-conflict" });
    if (!this.branches.has(input.branch)) return Promise.resolve({ ok: false, reason: "unknown-branch" });
    const id = earlier?.result ?? String(this.prs.size + 1);
    if (earlier === undefined) {
      this.prs.set(id, { branch: input.branch, title: input.title, body: input.body });
      this.#remember(input.idempotency_key, input, id);
    }
    const pr = this.#view(id);
    if (pr === undefined) throw new Error("the PR does not exist");
    return Promise.resolve({ ok: true, pr });
  }

  readPullRequest(prId: string) {
    return Promise.resolve(this.#view(prId));
  }

  readComments(prId: string) {
    return Promise.resolve([...(this.comments.get(prId) ?? [])]);
  }

  readProtection(branch: string) {
    return Promise.resolve(this.#protection.get(branch));
  }
}

/** The actions of persons are functions outside the port. */
export function makeFakeGitHost(host = new FakeGitHost()): GitHostSubject {
  return {
    host,
    endPullRequest: (prId, state, by, kind) => {
      const pr = host.prs.get(prId);
      if (pr === undefined) throw new Error("the PR does not exist");
      pr.ended = { state, by, kind, head: host.branches.get(pr.branch) ?? "" };
    },
    comment: (prId, author, author_kind, text) => {
      const all = host.comments.get(prId) ?? [];
      host.comments.set(prId, [...all, { comment_id: `c-${all.length + 1}`, author, author_id: accountId(author), author_kind, updated_at: at(all.length), text }]);
    },
    editComment: (prId, commentId, by, text) => {
      const all = host.comments.get(prId) ?? [];
      host.comments.set(prId, all.map((c) => (c.comment_id === commentId ? { ...c, text, updated_at: at(1000), edited_by: accountId(by) } : c)));
    },
  };
}
