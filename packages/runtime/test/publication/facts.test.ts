import { describe, expect, it } from "vitest";
import { zEvent } from "@harness/contracts";
import { BRANCH, GitHubServer, NAME, OWNER, TOKEN, TestClock, data, never, publication, realInput, shareData, user } from "./server.ts";
import { ApiClient, GitHubHost } from "../../src/publication/index.ts";
import { readFileSync } from "node:fs";

shareData();
const git_host = realInput().git_host;
const read = (own_objects: readonly string[] = []) => ({ git_host, pr_id: "1", own_objects });

async function opened() {
  const s = await GitHubServer.start(), p = publication(s);
  await p.port.publish(realInput(), never());
  return { s, ...p };
}

describe("the facts of a PR", () => {
  it("GIT-3 with no change, a second reading gives the same data, and the server sends no content again", async () => {
    const { s, port } = await opened();
    s.comment(1, user("me"), "One");
    const first = await port.readPullRequest(read());
    expect(first).toMatchObject({ pr: { pr_id: "1", branch: BRANCH, state: "open", head_commit: data().second }, comments: [{ text: "One" }] });
    s.requests.length = 0;
    expect(await port.readPullRequest(read())).toEqual(first);
    expect(s.requests.map((r) => r.status)).toEqual([304, 304, 304, 304]);
    s.comment(1, user("me"), "Two");
    expect((await port.readPullRequest(read()))?.comments.map((c) => c.text)).toEqual(["One", "Two"]);
  });

  it("GIT-3 GIT-4 gives the state and the account that ended the PR", async () => {
    for (const [merged, by, expected] of [
      [true, user("me"), { state: "merged", ended_by: "me", ended_by_kind: "person" }], [false, user("me"), { state: "closed", ended_by: "me", ended_by_kind: "person" }],
      [true, user("queue[bot]", "agent"), { state: "merged", ended_by: "queue[bot]", ended_by_kind: "agent" }], [false, null, { state: "closed", ended_by: "unknown", ended_by_kind: "person" }],
    ] as const) {
      const { s, port } = await opened();
      s.end(1, merged, by);
      expect((await port.readPullRequest(read()))?.pr).toMatchObject({ ...expected, head_commit: data().second });
    }
  });

  it("GIT-4 with a shared account, only the objects of the harness have the kind agent", async () => {
    const { s, port } = await opened(), id = s.comment(1, user("me"), "Evidence");
    s.comment(1, user("me"), "Please change this.");
    s.comment(1, user("helper[bot]", "agent"), "Coverage");
    expect((await port.readPullRequest(read([`issue-${id}`])))?.comments.map((c) => [c.text, c.author_kind, c.author_id])).toEqual([
      ["Evidence", "agent", String(user("me").id)], ["Please change this.", "person", String(user("me").id)], ["Coverage", "agent", String(user("helper[bot]").id)],
    ]);
  });

  it("GIT-4 gives the comments of the lines and the texts of the reviews, each as a valid event", async () => {
    const { s, port } = await opened();
    s.comment(1, user("a"), "Review text", "reviews", { commit_id: data().second, state: "CHANGES_REQUESTED" });
    s.comment(1, user("a"), "Line text", "pulls", { path: "a.txt", original_line: 3, line: null, original_commit_id: data().first, commit_id: data().second });
    s.comment(1, user("a"), "", "reviews");
    s.comment(1, user("a"), "Not sent yet", "reviews", { state: "PENDING", submitted_at: undefined });
    s.comment(1, null, "File text", "pulls", { path: "../a", original_line: null, original_commit_id: "x" });
    const comments = (await port.readPullRequest(read()))?.comments ?? [];
    expect(comments).toMatchObject([
      { comment_id: "review-1000", text: "Review text", commit_sha: data().second }, { comment_id: "line-1001", text: "Line text", path: "a.txt", line: 3, commit_sha: data().first }, { comment_id: "line-1004", author: "unknown", text: "File text" },
    ]);
    expect(Object.keys(comments[2] ?? {})).not.toContain("path");
    for (const c of comments) {
      const envelope = { id: "e", schema_version: 1, seq: 1, ts: "2027-01-04T09:00:00.000Z" };
      const issues = zEvent.safeParse({ envelope: { ...envelope, type: "review.comment" }, payload: { pr_id: "1", ...c } }).error?.issues ?? [];
      expect(issues.filter((i) => i.path[0] === "payload")).toEqual([]);
    }
  });

  it("GIT-3 reads each page, and does not use the address that the server gives for the next one", async () => {
    const { s, port } = await opened();
    for (let n = 0; n < 250; n++) s.comment(1, user("me"), `c${n}`);
    expect((await port.readPullRequest(read()))?.comments.map((c) => c.text)).toEqual(Array.from({ length: 250 }, (_, n) => `c${n}`));
    expect(s.requests.filter((r) => r.path.includes("/issues/1/comments")).map((r) => /[?&]page=(\d+)/.exec(r.path)?.[1])).toEqual(["1", "2", "3"]);
  });

  it("GIT-3 one part with no answer gives an error, not a part of the facts", async () => {
    for (const part of ["/pulls/1/comments", "/pulls/1/reviews", "/issues/1/comments"]) {
      const { s, port } = await opened();
      s.fault = (r) => (r.path.includes(part) ? { status: 404 } : undefined);
      await expect(port.readPullRequest(read())).rejects.toThrow(/comments/);
    }
  });

  it("GIT-3 an ID that is not a number cannot change the address", async () => {
    const { s, port } = await opened();
    s.requests.length = 0;
    for (const pr_id of ["1/../../x", "", "0", "-1", "1?x"]) await expect(port.readPullRequest({ ...read(), pr_id })).rejects.toThrow(/number/);
    expect(s.requests).toEqual([]);
  });
});

it("GIT-1 reads the protection from the rulesets too, and an unknown protection is not an absent one", async () => {
  const s = await GitHubServer.start();
  const host = new GitHubHost({
    client: new ApiClient(s.origin, readFileSync(data().files.ca, "utf8"), new TestClock()), owner: OWNER, name: NAME, address: `${s.origin}/x.git`, request: { token: TOKEN, longest_wait_ms: 0 },
  });
  expect(await host.readProtection("main")).toBeUndefined();
  s.rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "b" }] } }, { type: "pull_request", parameters: { dismiss_stale_reviews_on_push: true } }];
  expect(await host.readProtection("main")).toEqual({ required_checks: ["b"], dismisses_stale_approvals: true });
  s.protection = { required_status_checks: { checks: [{ context: "a" }] } };
  expect(await host.readProtection("main")).toEqual({ required_checks: ["a", "b"], dismisses_stale_approvals: true });
  for (const fault of [{ status: 403 }, { status: 404, body: { message: "Not Found" } }]) {
    s.fault = (r) => (r.path.endsWith("/protection") ? fault : undefined);
    await expect(host.readProtection("main")).rejects.toThrow();
  }
});
