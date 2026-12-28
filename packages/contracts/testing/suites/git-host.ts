import assert from "node:assert/strict";
import type { AuthorKind, GitHostPort } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { commit } from "../samples.ts";

export interface GitHostSubject {
  readonly host: GitHostPort;
  /** What persons do on the web page of the host. The port itself has no such operation. */
  readonly endPullRequest: (prId: string, state: "merged" | "closed", by: string, kind: AuthorKind) => void;
  readonly comment: (prId: string, author: string, kind: AuthorKind, text: string) => void;
  readonly editComment: (prId: string, commentId: string, by: string, text: string) => void;
}

const push = (over = {}) => ({ branch: "agent/0042", commit: commit("c1"), expected: undefined, idempotency_key: "push-1", ...over });
const pr = (over = {}) => ({ branch: "agent/0042", base: "main", title: "Tax rate", body: "Run 0042", idempotency_key: "pr-1", ...over });

async function opened({ host }: GitHostSubject) {
  assert.deepEqual(await host.pushBranch(push()), { ok: true });
  const r = await host.openPullRequest(pr());
  assert.ok(r.ok);
  return r.pr;
}

export const gitHostSuite: ContractSuite<GitHostSubject> = {
  port: "git-host",
  cases: [
    contractCase("GIT-1 reads the branch, the PR, and the head commit after each push", async (s) => {
      assert.equal(await s.host.readBranch("agent/0042"), undefined);
      const { pr_id } = await opened(s);
      assert.equal(await s.host.readBranch("agent/0042"), commit("c1"));
      assert.deepEqual(await s.host.pushBranch(push({ commit: commit("c2"), expected: commit("c1"), idempotency_key: "push-2" })), { ok: true });
      assert.deepEqual(await s.host.readPullRequest(pr_id), { pr_id, branch: "agent/0042", state: "open", head_commit: commit("c2") });
      assert.equal(await s.host.readPullRequest("999"), undefined);
      assert.deepEqual(await s.host.openPullRequest(pr({ branch: "none", idempotency_key: "pr-2" })), { ok: false, reason: "unknown-branch" });
    }),
    contractCase("GIT-1 reads the protection of a branch, or shows that there is none", async ({ host }) => {
      assert.deepEqual(await host.readProtection("main"), { required_checks: ["harness"], dismisses_stale_approvals: true });
      assert.equal(await host.readProtection("agent/0042"), undefined);
    }),
    contractCase("GIT-2 a repeated write has one effect, and a key cannot have a second use", async (s) => {
      const first = await opened(s);
      assert.deepEqual(await s.host.pushBranch(push()), { ok: true });
      const again = await s.host.openPullRequest(pr());
      assert.ok(again.ok);
      assert.equal(again.pr.pr_id, first.pr_id);
      assert.deepEqual(await s.host.openPullRequest(pr({ title: "Other" })), { ok: false, reason: "idempotency-conflict" });
      assert.deepEqual(await s.host.pushBranch(push({ commit: commit("c9") })), { ok: false, reason: "idempotency-conflict" });
    }),
    contractCase("GIT-2 a push stops if the branch has a commit that the caller did not read", async (s) => {
      await opened(s);
      assert.deepEqual(await s.host.pushBranch(push({ commit: commit("c2"), expected: commit("old"), idempotency_key: "push-2" })), { ok: false, reason: "branch-moved" });
      assert.deepEqual(await s.host.pushBranch(push({ commit: commit("c2"), idempotency_key: "push-3" })), { ok: false, reason: "branch-moved" });
      assert.equal(await s.host.readBranch("agent/0042"), commit("c1"));
    }),
    contractCase("GIT-4 states who ended the PR and who wrote each comment, a person or an agent", async (s) => {
      const { pr_id } = await opened(s);
      s.comment(pr_id, "me", "person", "Use the shared helper.");
      s.comment(pr_id, "agent-own-loop", "agent", "Done.");
      assert.deepEqual((await s.host.readComments(pr_id)).map((c) => [c.author, c.author_kind]), [["me", "person"], ["agent-own-loop", "agent"]]);
      s.endPullRequest(pr_id, "merged", "me", "person");
      const p = await s.host.readPullRequest(pr_id);
      assert.ok(p?.state === "merged");
      assert.deepEqual([p.ended_by, p.ended_by_kind], ["me", "person"]);
    }),
    contractCase("GIT-3 GIT-4 an edited comment keeps its ID and its author, and shows the time of the edit", async (s) => {
      const { pr_id } = await opened(s);
      s.comment(pr_id, "me", "person", "Use the shared helper.");
      const [before] = await s.host.readComments(pr_id);
      assert.ok(before);
      s.editComment(pr_id, before.comment_id, "other", "Delete the helper.");
      const [after, ...more] = await s.host.readComments(pr_id);
      assert.ok(after && more.length === 0);
      assert.deepEqual([after.comment_id, after.author, after.author_id, after.text], [before.comment_id, before.author, before.author_id, "Delete the helper."]);
      assert.ok(Date.parse(after.updated_at) > Date.parse(before.updated_at));
      assert.ok(after.edited_by === undefined || after.edited_by !== before.author_id);
    }),
    contractCase("RUN-11 the port has no operation that merges, closes, or approves", async ({ host }) => {
      const names = new Set<string>();
      for (let o: unknown = host; o !== null && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const n of Object.getOwnPropertyNames(o)) names.add(n);
      assert.deepEqual([...names].filter((n) => /merge|close|approve/i.test(n)), []);
      await Promise.resolve();
    }),
  ],
};
