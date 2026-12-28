// @req GIT-1, GIT-2, GIT-4, RUN-11
export type AuthorKind = "person" | "agent";

export type PullRequest = { readonly pr_id: string; readonly branch: string; readonly head_commit: string } & (
  | { readonly state: "open" }
  | { readonly state: "merged" | "closed"; readonly ended_by: string; readonly ended_by_kind: AuthorKind }
);

export interface ReviewComment {
  readonly comment_id: string;
  readonly author: string;
  /** The account ID. The name can change, and a different account can get the old name (GIT-4). */
  readonly author_id: string;
  readonly author_kind: AuthorKind;
  /** Changes with each edit. `comment_id` stays the same. */
  readonly updated_at: string;
  /** The account ID of the last editor, if the Git host gives it. */
  readonly edited_by?: string;
  readonly commit_sha?: string;
  readonly path?: string;
  readonly line?: number;
  readonly text: string;
}

export interface BranchProtection {
  readonly required_checks: readonly string[];
  /** A new commit removes an earlier approval (VER-9). */
  readonly dismisses_stale_approvals: boolean;
}

export type GitHostRefusal = "idempotency-conflict" | "branch-moved" | "unknown-branch";

/** The only connection to the Git host. It has no operation that merges or closes a PR: only a person can do this. */
export interface GitHostPort {
  readBranch(branch: string): Promise<string | undefined>;
  /** `expected` is the commit that the caller read before. A different commit on the host stops the push. */
  pushBranch(input: { branch: string; commit: string; expected: string | undefined; idempotency_key: string }): Promise<{ ok: true } | { ok: false; reason: GitHostRefusal }>;
  openPullRequest(input: { branch: string; base: string; title: string; body: string; idempotency_key: string }): Promise<{ ok: true; pr: PullRequest } | { ok: false; reason: GitHostRefusal }>;
  readPullRequest(prId: string): Promise<PullRequest | undefined>;
  readComments(prId: string): Promise<readonly ReviewComment[]>;
  readProtection(branch: string): Promise<BranchProtection | undefined>;
}
