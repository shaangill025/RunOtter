import { describe, expect, it } from "vitest";
import { makePlan } from "@harness/contracts/testing";
import { BRANCH, type Fault, GitHubServer, NAME, OWNER, data, never, publication, realInput, shareData, user } from "./server.ts";

shareData();

const isPush = (p: string) => p.includes("/git-receive-pack");
const refused = (reason: string) => ({ ok: false, reason });

describe("a stop and a lost answer", () => {
  it("RUN-12 RUN-36 a stop before and after each request, and then a second publication, give one branch and one PR", async () => {
    const whole = await GitHubServer.start();
    expect(await publication(whole).port.publish(realInput(), never())).toEqual({ ok: true, pr_id: "1", branch: BRANCH });
    const steps = whole.requests.length;
    expect(whole.requests.filter((r) => r.method === "POST").length).toBeGreaterThanOrEqual(2);
    for (const last of ["drop", "lose"] as const) {
      // One server for each stop. They do not wait for each other, and four of them operate at the same time.
      const one = async (step: number) => {
        const s = await GitHubServer.start();
        s.fault = (_r, n): Fault => (n < step ? undefined : n === step ? last : "drop");
        const first = await publication(s).port.publish(realInput(), never());
        expect(first, `${last} ${step}`).toEqual(refused("unavailable"));
        s.fault = () => undefined;
        expect(await publication(s).port.publish(realInput(), never()), `${last} ${step}`).toEqual({ ok: true, pr_id: "1", branch: BRANCH });
        expect([s.prs.length, s.prs[0]?.body, s.branch(BRANCH)]).toEqual([1, whole.prs[0]?.body, data().second]);
      };
      for (let from = 1; from <= steps; from += 4) await Promise.all([0, 1, 2, 3].filter((k) => from + k <= steps).map((k) => one(from + k)));
    }
  });

  it("GIT-2 one lost answer to the push or to the new PR has no effect on the result", async () => {
    for (const isLost of [(r: { method: string; path: string }) => r.method === "POST" && isPush(r.path), (r: { method: string; path: string }) => r.method === "POST" && r.path.endsWith("/pulls")]) {
      const s = await GitHubServer.start();
      let count = 0;
      s.fault = (r) => (isLost(r) && count++ === 0 ? "lose" : undefined);
      expect(await publication(s).port.publish(realInput(), never())).toEqual({ ok: true, pr_id: "1", branch: BRANCH });
      expect([count, s.prs.length]).toEqual([1, 1]);
    }
  });

  it("RUN-13 an abort during a request stops the publication, and the next one completes it", async () => {
    for (const at of ["/git/ref/", "/git-receive-pack", "/pulls"]) {
      const s = await GitHubServer.start(), stop = new AbortController();
      s.fault = (r) => {
        if (r.path.includes(at) && (at !== "/pulls" || r.method === "POST")) stop.abort();
        return undefined;
      };
      expect(await publication(s).port.publish(realInput(), stop.signal), at).toEqual(refused("aborted"));
      s.fault = () => undefined;
      expect(await publication(s).port.publish(realInput(), never())).toMatchObject({ ok: true });
      expect(s.prs).toHaveLength(1);
    }
  });
});

describe("two publications at the same time", () => {
  it("GIT-2 give one branch and one PR", async () => {
    const s = await GitHubServer.start();
    // Each waits before the push and before the PR until the other one is there too.
    const results = await Promise.all([publication(s), publication(s), publication(s)].map(({ port }) => port.publish(realInput(), never())));
    expect(results).toEqual(Array.from({ length: 3 }, () => ({ ok: true, pr_id: "1", branch: BRANCH })));
    expect([s.prs.length, s.branch(BRANCH)]).toEqual([1, data().second]);
  });

  it("GIT-2 a different process that makes the same PR at the last moment is not an error, but one with a different text is a conflict", async () => {
    for (const [explanation, expected] of [[realInput().explanation, { ok: true, pr_id: "1", branch: BRANCH }], ["Different.", refused("idempotency-conflict")]] as const) {
      const s = await GitHubServer.start(), other = await GitHubServer.start();
      await publication(other).port.publish(realInput({ explanation }), never());
      const made = other.prs[0];
      if (made === undefined) throw new Error("no PR");
      s.fault = (r) => {
        if (r.method === "POST" && r.path.endsWith("/pulls") && s.prs.length === 0) s.addPr({ title: made.title, body: made.body });
        return undefined;
      };
      expect(await publication(s).port.publish(realInput(), never())).toEqual(expected);
      expect(s.prs).toHaveLength(1);
    }
  });
});

describe("a change by a person", () => {
  it("GIT-2 a branch that moved before, during, or after the push is not overwritten, and no commit is lost", async () => {
    const { other, first } = data();
    for (const [name, at] of [["before", /\/pulls\?/], ["between the reading and the push", /info\/refs\?service=git-receive-pack/], ["at the push", /\/git-receive-pack$/]] as const) {
      const s = await GitHubServer.start();
      let isDone = false;
      s.fault = (r) => {
        if (!isDone && at.test(r.path)) {
          isDone = true;
          s.move(BRANCH, other);
        }
        return undefined;
      };
      expect(await publication(s).port.publish(realInput(), never()), name).toEqual(refused("branch-moved"));
      expect([isDone, s.branch(BRANCH), s.prs.length], name).toEqual([true, other, 0]);
    }
    // An older commit of the same run is also not the expected one.
    const s = await GitHubServer.start();
    s.move(BRANCH, first);
    expect(await publication(s).port.publish(realInput(), never())).toEqual(refused("branch-moved"));
    expect(await publication(s).port.publish(realInput({ expected_remote_sha: first }), never())).toMatchObject({ ok: true });
    expect(s.branch(BRANCH)).toBe(data().second);
  });

  it("GIT-2 a commit that arrives before the PR opens is not published as verified", async () => {
    const s = await GitHubServer.start();
    s.fault = (r) => {
      if (r.method === "POST" && r.path.endsWith("/pulls")) s.move(BRANCH, data().other);
      return undefined;
    };
    expect(await publication(s).port.publish(realInput(), never())).toEqual(refused("branch-moved"));
  });

  it("RUN-11 a PR that a person closed or merged stays ended, and nothing is pushed", async () => {
    for (const merged of [true, false]) {
      const s = await GitHubServer.start();
      await publication(s).port.publish(realInput(), never());
      s.end(1, merged, user("me"));
      s.requests.length = 0;
      expect(await publication(s).port.publish(realInput({ explanation: "New.", idempotency_key: "k2" }), never())).toEqual(refused("pull-request-ended"));
      expect(s.requests.every((r) => r.method === "GET")).toBe(true);
    }
  });

  it("GIT-2 an open PR of a different person or with a different content stops the publication before the push", async () => {
    const s = await GitHubServer.start();
    s.move(BRANCH, data().first);
    s.addPr({ body: "I made this." });
    expect(await publication(s).port.publish(realInput({ expected_remote_sha: data().first }), never())).toEqual(refused("idempotency-conflict"));
    expect([s.branch(BRANCH), s.prs.length]).toEqual([data().first, 1]);
  });

  it("GIT-2 a PR of a fork, of a different branch, and a record in the text of an agent are not the PR of the run", async () => {
    const s = await GitHubServer.start(), other = await GitHubServer.start();
    await publication(other).port.publish(realInput(), never());
    const body = other.prs[0]?.body ?? "";
    // The server ignores the filter, as GitHub does for a value that it does not know.
    s.addPr({ body, head: BRANCH, repo: "someone/billing" });
    s.addPr({ body, head: "agent/9999" });
    s.addPr({ body, repo: null });
    expect(await publication(s).port.publish(realInput({ explanation: body }), never())).toEqual({ ok: true, pr_id: "4", branch: BRANCH });
    expect(await publication(s).port.publish(realInput(), never())).toEqual(refused("idempotency-conflict"));
  });

  it("GIT-2 an edit of the text by a person does not make a second PR", async () => {
    const s = await GitHubServer.start();
    await publication(s).port.publish(realInput(), never());
    const pr = s.prs[0];
    if (pr === undefined) throw new Error("no PR");
    pr.body = `${pr.body.replaceAll("\n", "\r\n")}\r\nI examined it.`;
    pr.title = "Better";
    pr.base = "release";
    expect(await publication(s).port.publish(realInput(), never())).toEqual({ ok: true, pr_id: "1", branch: BRANCH });
  });
});

it("RUN-10 pushes only a branch below agent/, and never the target branch", async () => {
  const s = await GitHubServer.start();
  for (const branch of ["main", "release", "agent/../main", "agent/x\ny"]) await expect(publication(s).port.publish(realInput({ branch }), never())).rejects.toThrow(/branch/);
  await expect(publication(s).port.publish(realInput({ branch: "agent/a", target_branch: "agent/a" }), never())).rejects.toThrow(/branch/);
  expect(s.requests.filter((r) => r.method === "POST")).toEqual([]);
  expect(s.branch("main")).toBe(data().start);
});

it("RUN-10 uses the owner and the name of the run record, not the configuration of a repository", async () => {
  const s = await GitHubServer.start();
  await publication(s).port.publish(realInput({ plan: makePlan("0042") }), never());
  expect(s.requests.every((r) => r.path.startsWith(`/repos/${OWNER}/${NAME}`) || r.path.startsWith(`/${OWNER}/${NAME}.git/`))).toBe(true);
});
