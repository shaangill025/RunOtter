// @req RUN-10, RUN-12, RUN-36, GIT-2, GIT-3, GIT-4
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { GitHostEntry, PublicationInput, PublicationPort, PublicationRefusal, PullRequestFacts } from "@harness/contracts";
import { hideSecrets } from "@harness/verification";
import { GitHubHost } from "./github.ts";
import { ApiClient, CLOCK, type Clock, GitHostError, formsOf } from "./http.ts";
import { pullRequestText } from "./text.ts";

export { GitHubHost, type GitHubOptions } from "./github.ts";
export { ApiClient, type Clock, GitHostError } from "./http.ts";
export { pullRequestText } from "./text.ts";

/** Only the acceptance test and the tests give this. No option, variable, configuration file, or repository can give it. */
export interface GitHostAddress {
  readonly api: string;
  /** The address before `/<owner>/<name>.git`. */
  readonly git: string;
  /** A full path. It applies to the requests and to the push. */
  readonly ca_file: string;
}
const GITHUB = { api: "https://api.github.com", git: "https://github.com" };

export interface PublicationOptions {
  /** The value for the name in `org.yaml`. The caller reads the file and examines its permissions. */
  readonly credential: (name: string) => string | Promise<string>;
  readonly address?: GitHostAddress;
  readonly clock?: Clock;
  /** The longest wait of a publication for the end of a rate limit. A reading does not wait. */
  readonly longest_wait_ms?: number;
  /** The port gives no text for a refusal. This text has no secret, but it can have text of the Git host. */
  readonly on_problem?: (message: string) => void;
}

/**
 * Pushes the candidate commit and opens the PR. Before each write, it reads the state of the Git host, so it can be repeated
 * after a stop at each point, and two of them at the same time give one branch and one PR.
 *
 * It does not ask the gate and does not examine the results: the caller must do this before (RUN-36, POL-4). The token can do
 * more than this code does, so the protection of the target branch must be on.
 */
export class Publication implements PublicationPort {
  readonly #o: PublicationOptions;
  readonly #ca: string | undefined;
  /** One for each credential, because a rate limit is for the account. */
  readonly #clients = new Map<string, ApiClient>();

  constructor(options: PublicationOptions) {
    this.#o = options;
    if (options.address !== undefined && !isAbsolute(options.address.ca_file)) throw new Error("the file of the certificate authority needs a full path");
    this.#ca = options.address === undefined ? undefined : readFileSync(options.address.ca_file, "utf8");
  }

  async publish(i: PublicationInput, signal: AbortSignal): ReturnType<PublicationPort["publish"]> {
    if (!i.branch.startsWith("agent/") || i.branch === i.target_branch) throw new Error("the harness publishes only a branch below agent/");
    const refuse = (reason: PublicationRefusal) => ({ ok: false, reason }) as const;
    if (signal.aborted) return refuse("aborted");
    let token = "";
    try {
      token = await this.#o.credential(i.git_host.credential);
      const host = this.#host(i.git_host, token, { signal, git_folder: i.git_folder });
      const request = { branch: i.branch, base: i.target_branch, ...pullRequestText(i, formsOf(token)), idempotency_key: i.idempotency_key };

      // Before the push: nothing must change for a PR that a person ended or that has a different content.
      const found = await host.pullRequestsOf(i.branch);
      if (found.some((p) => !p.isOpen)) return refuse("pull-request-ended");
      const isConflict = host.match(request, found) === "conflict";
      const pushed = isConflict ? undefined : await host.pushBranch({ branch: i.branch, commit: i.candidate_sha, expected: i.expected_remote_sha, idempotency_key: `${i.idempotency_key}-push` });
      if (pushed === undefined) return refuse("idempotency-conflict");
      if (!pushed.ok) return refuse(refusalOf(pushed.reason));

      const opened = await host.openPullRequest(request);
      if (!opened.ok) return refuse(refusalOf(opened.reason));
      const { pr } = opened;
      if (pr.state !== "open") return refuse("pull-request-ended");
      // A commit that came after the push is not verified. The PR can also show the new commit a moment later.
      if (pr.head_commit !== i.candidate_sha && (await host.readBranch(i.branch)) !== i.candidate_sha) return refuse("branch-moved");
      return { ok: true, pr_id: pr.pr_id, branch: i.branch };
    } catch (e) {
      if (!(e instanceof GitHostError)) throw withoutToken(e, token);
      this.#o.on_problem?.(withoutToken(e, token).message);
      return refuse(e.kind);
    }
  }

  async readPullRequest({ git_host, pr_id, own_objects }: Parameters<PublicationPort["readPullRequest"]>[0]): Promise<PullRequestFacts | undefined> {
    const token = await this.#o.credential(git_host.credential);
    try {
      const host = this.#host(git_host, token);
      const pr = await host.readPullRequest(pr_id);
      if (pr === undefined) return undefined;
      const own = new Set(own_objects);
      return { pr, comments: (await host.readComments(pr_id)).map((c) => (own.has(c.comment_id) ? { ...c, author_kind: "agent" } : c)) };
    } catch (e) {
      throw withoutToken(e, token);
    }
  }

  /** A write waits a short time for a rate limit. A reading is conditional and does not wait. */
  #host({ owner, name, credential }: GitHostEntry, token: string, write?: { signal: AbortSignal; git_folder: string }): GitHubHost {
    const { address, clock = CLOCK, longest_wait_ms = 120_000 } = this.#o;
    const client = this.#clients.get(credential) ?? new ApiClient(address?.api ?? GITHUB.api, this.#ca, clock);
    this.#clients.set(credential, client);
    return new GitHubHost({
      client, owner, name, address: `${address?.git ?? GITHUB.git}/${owner}/${name}.git`,
      ...(address === undefined ? {} : { ca_file: address.ca_file }), ...(write === undefined ? {} : { git_folder: write.git_folder }),
      request: write === undefined ? { token, longest_wait_ms: 0, conditional: true } : { token, longest_wait_ms, signal: write.signal },
    });
  }
}

const refusalOf = (reason: "idempotency-conflict" | "branch-moved" | "unknown-branch"): PublicationRefusal => (reason === "idempotency-conflict" ? reason : "branch-moved");

/** A new error, because the text, the stack, and the cause of the old one can contain the token. */
function withoutToken(e: unknown, token: string): Error {
  const message = hideSecrets(Buffer.from(e instanceof Error ? e.message : "unknown error"), formsOf(token)).toString("utf8").slice(0, 1000);
  return e instanceof GitHostError ? new GitHostError(e.kind, message) : new Error(message);
}
