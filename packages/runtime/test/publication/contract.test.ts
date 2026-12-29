import { describe, expect, it } from "vitest";
import type { GitHostPort } from "@harness/contracts";
import { type GitHostSubject, type PublicationSubject, commit, gitHostSuite, publicationSuite } from "@harness/contracts/testing";
import { ApiClient, GitHubHost } from "../../src/publication/index.ts";
import { type GitHubServer, NAME, OWNER, GitHubServer as Server, TOKEN, TestClock, data, publication, realInput, shareData, user } from "./server.ts";
import { readFileSync } from "node:fs";

shareData();

const persons = (s: GitHubServer): Omit<GitHostSubject, "host"> => ({
  endPullRequest: (id, state, by, kind) => { s.end(id, state === "merged", user(by, kind)); },
  comment: (id, by, kind, text) => { s.comment(id, user(by, kind), text); },
  editComment: (_pr, id, _by, text) => {
    const c = s.comments.find((x) => `issue-${String(x.data["id"])}` === id);
    if (c !== undefined) Object.assign(c.data, { body: text, updated_at: s.time() });
  },
});

export function realHost(s: GitHubServer): GitHubHost {
  return new GitHubHost({
    client: new ApiClient(s.origin, readFileSync(data().files.ca, "utf8"), new TestClock()), owner: OWNER, name: NAME, address: `${s.origin}/${OWNER}/${NAME}.git`,
    ca_file: data().files.ca, git_folder: data().git_folder, request: { token: TOKEN, longest_wait_ms: 60_000, conditional: true },
  });
}

/** The suite uses names of commits that do not exist. Each gets a real commit, and the host itself operates with real ones. */
async function hostSubject(): Promise<GitHostSubject> {
  const s = await Server.start(), real = realHost(s);
  s.protection = { required_status_checks: { contexts: ["harness"], checks: [{ context: "harness" }] }, required_pull_request_reviews: { dismiss_stale_reviews: true } };
  const names = [[commit("c1"), data().first], [commit("c2"), data().second]] as const;
  const toReal = (c: string) => names.find(([n]) => n === c)?.[1] ?? c, toName = (c: string) => names.find(([, r]) => r === c)?.[0] ?? c;
  const view = <T extends { head_commit: string }>(p: T): T => ({ ...p, head_commit: toName(p.head_commit) });
  const host: GitHostPort = Object.assign(Object.create(real) as GitHubHost, {
    readBranch: async (b: string) => { const c = await real.readBranch(b); return c === undefined ? undefined : toName(c); },
    pushBranch: (i: Parameters<GitHostPort["pushBranch"]>[0]) => real.pushBranch({ ...i, commit: toReal(i.commit), expected: i.expected === undefined ? undefined : toReal(i.expected) }),
    openPullRequest: async (i: Parameters<GitHostPort["openPullRequest"]>[0]) => { const r = await real.openPullRequest(i); return r.ok ? { ok: true, pr: view(r.pr) } : r; },
    readPullRequest: async (id: string) => { const p = await real.readPullRequest(id); return p === undefined ? undefined : view(p); },
    readComments: (id: string) => real.readComments(id), readProtection: (b: string) => real.readProtection(b),
  });
  return { host, ...persons(s) };
}
describe("the contract suite of the Git host, with GitHub", () => {
  it.each(gitHostSuite.cases)("$name", async (c) => { await c.run(await hostSubject()); });
});

async function publicationSubject(): Promise<PublicationSubject> {
  const s = await Server.start();
  return {
    port: publication(s).port, ...persons(s), input: realInput(),
    readBranch: (b) => Promise.resolve(s.branch(b)),
    readText: (id) => { const p = s.prs[Number(id) - 1]; return Promise.resolve(`${p?.title ?? ""}\n${p?.body ?? ""}`); },
    countPullRequests: () => Promise.resolve(s.prs.length),
    moveBranch: (b, c) => { s.move(b, c); return Promise.resolve(); },
    setAvailable: (available) => { s.fault = () => (available ? undefined : "drop"); },
  };
}
describe("the contract suite of the publication", () => {
  it.each(publicationSuite.cases)("$name", async (c) => { await c.run(await publicationSubject()); });
  it("RUN-10 the subject uses real commits", () => { expect(realInput().candidate_sha).toBe(data().second); });
});
