// @req GIT-1, GIT-2, GIT-4, RUN-11
import {
  type AuthorKind, type BranchProtection, type GitHostPort, type PullRequest, type ReviewComment, canonicalJson, hashData, zCommit, zRepoPath, zTimestamp,
} from "@harness/contracts";
import { PrivateGit, isRefName } from "@harness/verification";
import { type Answer, type ApiClient, GitHostError, type RequestOptions, messageOf } from "./http.ts";

const PER_PAGE = 100, MAX_PAGES = 100;
/** Reads the first line of the PR. The harness writes this line, so a text of the agent cannot be there. */
const RECORD = /^Record of the harness: `([0-9a-f]{64})` `([0-9a-f]{64})`\r?(?:\n|$)/;
const hexOf = (data: unknown) => hashData(data).slice("sha256:".length);

export interface GitHubOptions {
  readonly client: ApiClient;
  readonly owner: string;
  readonly name: string;
  /** The address of the repository for git. */
  readonly address: string;
  readonly ca_file?: string;
  readonly request: RequestOptions;
  /** The private git folder of the run. Only `pushBranch` needs it. */
  readonly git_folder?: string;
}

/** A PR of a branch. `key` and `content` are absent if the harness did not make it. */
export interface FoundPullRequest {
  readonly pr_id: string;
  readonly isOpen: boolean;
  readonly base: string;
  readonly key?: string;
  readonly content?: string;
}
type PullRequestInput = Parameters<GitHostPort["openPullRequest"]>[0];

/**
 * GitHub through its REST API and `git push`. GitHub has no idempotency key. The PR thus has a line with the hash of the key
 * and of the content, so a repeated request finds its PR also after a crash. For a push, the state of the branch is the
 * record: the same commit is a success, and a different one stops the push. Only this object remembers the key of a push.
 *
 * A person who can write to the repository can also change this line or make a PR that has it.
 */
export class GitHubHost implements GitHostPort {
  readonly #o: GitHubOptions;
  readonly #pushes = new Map<string, string>();

  constructor(options: GitHubOptions) {
    this.#o = options;
  }

  async readBranch(branch: string): Promise<string | undefined> {
    const ref = refOf(branch), answer = await this.#get(`/git/ref/heads/${encode(branch)}`);
    if (answer.status === 404) {
      await this.#requireRepository();
      return undefined;
    }
    const data = record(answer), object = record({ status: answer.status, data: data["object"] });
    if (data["ref"] !== ref || object["type"] !== "commit") throw notValid("the branch");
    return commitOf(object["sha"]);
  }

  async pushBranch(input: Parameters<GitHostPort["pushBranch"]>[0]): ReturnType<GitHostPort["pushBranch"]> {
    const { branch, commit, expected, idempotency_key: key } = input, { git_folder, address, ca_file, request } = this.#o;
    const content = canonicalJson([branch, commit, expected ?? ""]), before = this.#pushes.get(key);
    if (before !== undefined) return before === content ? { ok: true } : { ok: false, reason: "idempotency-conflict" };
    const done = () => {
      this.#pushes.set(key, content);
      return { ok: true } as const;
    };
    const now = await this.readBranch(branch);
    if (now === commit) return done();
    if (now !== expected) return { ok: false, reason: "branch-moved" };
    if (git_folder === undefined) throw new Error("a push needs the private git folder");
    const r = await PrivateGit.open(git_folder).push({
      address, branch, sha: commit, expected, credential: request.token,
      ...(ca_file === undefined ? {} : { ca_file }), ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    if (r.ok) return done();
    if (r.reason === "not-ancestor") return { ok: false, reason: "branch-moved" };
    // The result is not known: the push can have had its effect, or a different process did the same push.
    const after = await this.readBranch(branch);
    if (after === commit) return done();
    if (after !== expected) return { ok: false, reason: "branch-moved" };
    throw new GitHostError(r.reason === "aborted" ? "aborted" : "unavailable", `the push did not succeed: ${r.message}`);
  }

  /** All PRs of the branch in this repository, also the ones that ended. */
  async pullRequestsOf(branch: string): Promise<FoundPullRequest[]> {
    refOf(branch);
    const { owner, name } = this.#o, list = await this.#list(`/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}`);
    if (list === undefined) throw new GitHostError("unavailable", "the repository does not exist, or the credential cannot read it");
    return list.flatMap((p) => {
      const head = objectOf(p["head"]), repo = p["head"] === undefined ? undefined : head["repo"];
      // GitHub ignores a filter that it does not know. A repository that does not exist any more is a fork.
      if (head["ref"] !== branch || repo === null || !isSame(objectOf(repo)["full_name"], `${owner}/${name}`)) return [];
      const [, key, content] = RECORD.exec(typeof p["body"] === "string" ? p["body"] : "") ?? [];
      return [{ pr_id: idOf(p["number"]), isOpen: p["state"] === "open", base: baseOf(p), ...(key === undefined || content === undefined ? {} : { key, content }) }];
    });
  }

  /** The PR of this request, `conflict` for an open PR with a different key, content, or target branch, or nothing. */
  match(input: PullRequestInput, found: readonly FoundPullRequest[]): FoundPullRequest | "conflict" | undefined {
    const { key, content } = recordOf(input), own = found.find((p) => p.key === key);
    if (own !== undefined) return own.content === content && own.base === input.base ? own : "conflict";
    return found.some((p) => p.isOpen) ? "conflict" : undefined;
  }

  async openPullRequest(input: PullRequestInput): ReturnType<GitHostPort["openPullRequest"]> {
    const { branch, base, title } = input, { key, content } = recordOf(input);
    refOf(base);
    const body = `Record of the harness: \`${key}\` \`${content}\`\n\n${input.body}`;
    let problem = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      const own = this.match(input, await this.pullRequestsOf(branch));
      if (own === "conflict") return { ok: false, reason: "idempotency-conflict" };
      if (own !== undefined) return await this.#opened(own.pr_id, base);
      if (attempt === 1 && (await this.readBranch(branch)) === undefined) return { ok: false, reason: "unknown-branch" };
      try {
        // GitHub accepts only one open PR for the same two branches, so two processes cannot make two.
        const { client, request } = this.#o, answer = await client.post(this.#path("/pulls"), { title, body, head: branch, base, maintainer_can_modify: false }, request);
        if (answer.status === 201) return await this.#opened(idOf(record(answer)["number"]), base);
        problem = `the status ${answer.status} ${messageOf(answer.data)}`;
        if (answer.status !== 422) break;
        // A different process can have made the PR, and the list can show it a moment later.
        await client.pause(attempt * 1000, request);
      } catch (e) {
        // The answer can be lost after the server made the PR. The next look at the list shows it.
        if (!(e instanceof GitHostError) || e.kind === "aborted") throw e;
        problem = e.message;
      }
    }
    // The last request can have made it.
    const own = this.match(input, await this.pullRequestsOf(branch));
    if (own === "conflict") return { ok: false, reason: "idempotency-conflict" };
    if (own !== undefined) return await this.#opened(own.pr_id, base);
    throw new GitHostError("unavailable", `the Git host did not open the PR: ${problem}`);
  }

  async readPullRequest(prId: string): Promise<PullRequest | undefined> {
    return (await this.#read(prId))?.pr;
  }

  async #read(prId: string): Promise<{ pr: PullRequest; base: string } | undefined> {
    const answer = await this.#get(`/pulls/${numberOf(prId)}`);
    if (answer.status === 404) {
      await this.#requireRepository();
      return undefined;
    }
    const p = record(answer), head = objectOf(p["head"]);
    if (typeof head["ref"] !== "string") throw notValid("the PR");
    const base = baseOf(p), pr = { pr_id: idOf(p["number"]), branch: head["ref"], head_commit: commitOf(head["sha"]) };
    if (p["state"] === "open") return { base, pr: { ...pr, state: "open" } };
    if (p["state"] !== "closed" || typeof p["merged"] !== "boolean") throw notValid("the PR");
    // Only the issue with the same number names the account that closed a PR.
    const by = accountOf(p["merged"] ? p["merged_by"] : record(await this.#get(`/issues/${numberOf(prId)}`))["closed_by"]);
    return { base, pr: { ...pr, state: p["merged"] ? "merged" : "closed", ended_by: by.name, ended_by_kind: by.kind } };
  }

  /**
   * The comments of the PR, of its lines, and the texts of its reviews, in the order of their time. GitHub gives no last
   * editor, and no time for the edit of a review text: only the text shows this change.
   */
  async readComments(prId: string): Promise<readonly ReviewComment[]> {
    const n = numberOf(prId), lists = [];
    for (const path of [`/issues/${n}/comments`, `/pulls/${n}/comments`, `/pulls/${n}/reviews`]) lists.push(await this.#list(path));
    const [general, lines, reviews] = lists;
    if (general === undefined || lines === undefined || reviews === undefined) throw new GitHostError("unavailable", "the Git host does not give the comments of the PR");
    const all = [
      ...general.map((c) => commentOf("issue", c, c["created_at"], c["updated_at"])),
      ...lines.map((c) => commentOf("line", c, c["created_at"], c["updated_at"], {
        ...ifValid("commit_sha", zCommit.safeParse(c["original_commit_id"])), ...ifValid("path", zRepoPath.safeParse(c["path"])),
        ...(typeof c["original_line"] === "number" && Number.isSafeInteger(c["original_line"]) && c["original_line"] > 0 ? { line: c["original_line"] } : {}),
      })),
      // With a personal token, GitHub also gives the review that this person did not send yet.
      ...reviews.filter((c) => c["state"] !== "PENDING").map((c) => commentOf("review", c, c["submitted_at"], c["submitted_at"], ifValid("commit_sha", zCommit.safeParse(c["commit_id"])))),
    ];
    // A review of lines has no text of its own.
    return all.filter((c) => c.comment.text !== "").sort((a, b) => a.time - b.time || a.number - b.number).map((c) => c.comment);
  }

  /** The old branch protection and the rulesets. The first needs a credential that can read the administration. */
  async readProtection(branch: string): Promise<BranchProtection | undefined> {
    refOf(branch);
    const old = await this.#get(`/branches/${encodeURIComponent(branch)}/protection`), rules = await this.#list(`/rules/branches/${encodeURIComponent(branch)}`);
    if (rules === undefined || (old.status === 404 && !/^Branch not (?:protected|found)$/.test(messageOf(old.data))))
      throw new GitHostError("unavailable", "the credential cannot read the protection of the branch");
    const checks = new Set<string>();
    let dismisses = false;
    const addAll = (list: unknown) => {
      for (const c of Array.isArray(list) ? list : []) if (typeof objectOf(c)["context"] === "string") checks.add(String(objectOf(c)["context"]));
    };
    if (old.status !== 404) {
      const p = record(old);
      if (p["required_status_checks"] !== undefined && p["required_status_checks"] !== null) {
        const required = objectOf(p["required_status_checks"]);
        addAll(required["checks"]);
        for (const c of Array.isArray(required["contexts"]) ? required["contexts"] : []) if (typeof c === "string") checks.add(c);
      }
      if (p["required_pull_request_reviews"] !== undefined && p["required_pull_request_reviews"] !== null)
        dismisses = objectOf(p["required_pull_request_reviews"])["dismiss_stale_reviews"] === true;
    }
    for (const rule of rules) {
      const settings = rule["parameters"] === undefined ? {} : objectOf(rule["parameters"]);
      if (rule["type"] === "required_status_checks") addAll(settings["required_status_checks"]);
      if (rule["type"] === "pull_request" && settings["dismiss_stale_reviews_on_push"] === true) dismisses = true;
    }
    if (old.status === 404 && rules.length === 0) return undefined;
    return { required_checks: [...checks].sort(), dismisses_stale_approvals: dismisses };
  }

  #path(path: string): string {
    return `/repos/${encodeURIComponent(this.#o.owner)}/${encodeURIComponent(this.#o.name)}${path}`;
  }

  async #get(path: string): Promise<Answer> {
    const answer = await this.#o.client.get(this.#path(path), this.#o.request);
    if (answer.status !== 200 && answer.status !== 404) throw new GitHostError("unavailable", `the Git host gave the status ${answer.status} ${messageOf(answer.data)}`);
    return answer;
  }

  /** The harness counts the pages and never uses an address of the server. `undefined`: the list does not exist. */
  async #list(path: string): Promise<Record<string, unknown>[] | undefined> {
    const all: Record<string, unknown>[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const answer = await this.#get(`${path}${path.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`);
      if (answer.status === 404) return undefined;
      if (!Array.isArray(answer.data)) throw notValid("a list");
      all.push(...answer.data.map(objectOf));
      if (!answer.hasNext) return all;
    }
    throw new GitHostError("unavailable", "a list of the Git host is too long");
  }

  /** Reads the PR again, because a person can change its target branch at each moment. */
  async #opened(prId: string, base: string): ReturnType<GitHostPort["openPullRequest"]> {
    const r = await this.#read(prId);
    if (r === undefined) throw new GitHostError("unavailable", "the Git host does not show the PR");
    return r.pr.state === "open" && r.base !== base ? { ok: false, reason: "idempotency-conflict" } : { ok: true, pr: r.pr };
  }

  /** GitHub gives 404 also for a repository that the credential cannot read. This is not an absent branch or PR. */
  async #requireRepository(): Promise<void> {
    const answer = await this.#get("");
    if (answer.status !== 200 || !isSame(record(answer)["full_name"], `${this.#o.owner}/${this.#o.name}`))
      throw new GitHostError("unavailable", "the repository does not exist, or the credential cannot read it");
  }
}

function recordOf({ branch, base, title, body, idempotency_key }: PullRequestInput): { key: string; content: string } {
  return { key: hexOf({ idempotency_key }), content: hexOf({ branch, base, title, body }) };
}

function refOf(branch: string): string {
  const ref = `refs/heads/${branch}`;
  if (!isRefName(ref)) throw new Error("the name of the branch is not correct");
  return ref;
}
const encode = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");
const isSame = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

const notValid = (what: string) => new GitHostError("unavailable", `the Git host gave data for ${what} that is not valid`);
function objectOf(data: unknown): Record<string, unknown> {
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw notValid("an object");
  return data as Record<string, unknown>;
}
const record = (answer: Pick<Answer, "status" | "data">): Record<string, unknown> => {
  if (answer.status === 404) throw new GitHostError("unavailable", "the Git host does not have an object that must exist");
  return objectOf(answer.data);
};
function baseOf(pr: Record<string, unknown>): string {
  const { ref } = objectOf(pr["base"]);
  if (typeof ref !== "string") throw notValid("the PR");
  return ref;
}
function commitOf(sha: unknown): string {
  const r = zCommit.safeParse(sha);
  if (!r.success) throw notValid("a commit");
  return r.data;
}
function idOf(n: unknown): string {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw notValid("an ID");
  return String(n);
}
/** The ID goes into an address. */
function numberOf(prId: string): string {
  if (!/^[1-9]\d{0,14}$/.test(prId)) throw new Error("the ID of a PR of GitHub is a number");
  return prId;
}

/**
 * The kind of the account. GitHub gives no account if it does not exist any more. The harness has no operation that ends a
 * PR and writes no comment, so an unknown account is not the harness.
 */
function accountOf(user: unknown): { name: string; id: string; kind: AuthorKind } {
  if (user === null || user === undefined) return { name: "unknown", id: "unknown", kind: "person" };
  const { login, id, type } = objectOf(user);
  if (typeof login !== "string" || login === "") throw notValid("an account");
  return { name: login, id: idOf(id), kind: type === "User" ? "person" : "agent" };
}

type Extra = Partial<Pick<ReviewComment, "commit_sha" | "path" | "line">>;
function commentOf(kind: "issue" | "line" | "review", c: Record<string, unknown>, made: unknown, changed: unknown, extra: Extra = {}): { comment: ReviewComment; time: number; number: number } {
  const by = accountOf(c["user"]), id = idOf(c["id"]), start = zTimestamp.safeParse(made), end = zTimestamp.safeParse(changed);
  if (!start.success || !end.success) throw notValid("a comment");
  // The three kinds have their own numbers.
  const comment = { comment_id: `${kind}-${id}`, author: by.name, author_id: by.id, author_kind: by.kind, updated_at: end.data, ...extra, text: typeof c["body"] === "string" ? c["body"] : "" };
  return { comment, time: Date.parse(start.data), number: Number(id) };
}
function ifValid<K extends string>(key: K, r: { success: boolean; data?: string }): Partial<Record<K, string>> {
  return r.success && r.data !== undefined ? ({ [key]: r.data } as Record<K, string>) : {};
}
