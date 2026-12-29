import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { tempFolder } from "@harness/verification/testing";
import { ApiClient, Publication } from "../../src/publication/index.ts";
import { BRANCH, GIT_HOST, GitHubServer, TOKEN, TestClock, certificate, data, never, publication, realInput, shareData } from "./server.ts";

shareData();

const facts = { git_host: GIT_HOST, pr_id: "1", own_objects: [] };

function useVariable(name: string, value: string): void {
  const old = process.env[name];
  process.env[name] = value;
  onTestFinished(() => {
    if (old === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = old;
  });
}

describe("the token", () => {
  it("RUN-10 is in no argument, address, file, refusal, or error", async () => {
    const dir = tempFolder(), log = join(dir, "log"), real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(dir, "git"), `#!/bin/sh\necho "$@" >> '${log}'\nGIT_TRACE='${log}' exec '${real}' "$@"\n`, { mode: 0o755 });
    useVariable("PATH", `${dir}:${process.env["PATH"] ?? ""}`);
    const s = await GitHubServer.start(), basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64"), seen: unknown[] = [];
    const run = async (fault: GitHubServer["fault"]) => {
      s.fault = fault;
      const { port, problems } = publication(s);
      seen.push(await port.publish(realInput(), never()), problems, await port.readPullRequest(facts).catch((e: unknown) => (e instanceof Error ? [e.message, e.stack, e.cause] : e)));
      return problems.length;
    };
    // The server repeats what it received, in each part of an answer.
    const echo = { message: `bad ${TOKEN} ${basic}`, errors: [{ message: TOKEN }] };
    for (const status of [400, 403, 422, 500]) expect(await run(() => ({ status, body: echo }))).toBe(1);
    expect(await run((r) => (r.path.includes("git-receive-pack") ? { status: 403, body: echo } : undefined))).toBe(1);
    expect(await run((r) => (r.method === "POST" && r.path.endsWith("/pulls") ? { status: 422, body: echo } : undefined))).toBe(1);
    await run(() => undefined);
    expect(s.prs).toHaveLength(1);
    const files = readdirSync(data().git_folder, { recursive: true, encoding: "utf8" }).map((f) => join(data().git_folder, f)).filter((f) => /config|log|HEAD|harness/i.test(f) && !f.includes("objects"));
    const parts = [JSON.stringify(seen), readFileSync(log, "utf8"), s.requests.map((r) => r.path).join("\n"), s.prs[0]?.body ?? "", ...files.map((f) => (existsSync(f) ? execFileSync("sh", ["-c", 'cat "$0" 2>/dev/null || true', f], { encoding: "utf8" }) : ""))];
    expect(parts[1]).toContain("push --porcelain");
    for (const secret of [TOKEN, basic]) expect(parts.map((p) => p.split("\n").find((l) => l.includes(secret))).filter((l) => l !== undefined)).toEqual([]);
  });

  it("RUN-10 no part of the token is in an error, also if a limit of the length cuts the text of the server", async () => {
    const s = await GitHubServer.start(), basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    for (const secret of [TOKEN, basic]) for (const limit of [300, 500, 1000]) for (const shown of [8, 12]) {
      // The status and the words of the harness before the text have fewer than 60 characters.
      for (const length of [limit - shown, limit - shown - 40]) for (const status of [403, 422]) {
        s.fault = (r) => (status === 403 || r.method === "POST" && r.path.endsWith("/pulls") ? { status, body: { message: "x".repeat(length) + secret, errors: [{ message: "y".repeat(length) + secret }] } } : undefined);
        const { port, problems } = publication(s);
        expect(await port.publish(realInput(), never())).toEqual({ ok: false, reason: "unavailable" });
        const error = await port.readPullRequest(facts).then(() => "", (e: unknown) => (e instanceof Error ? e.message : ""));
        expect(problems).toHaveLength(1);
        for (const text of [...problems, error]) expect(text).not.toContain(secret.slice(0, 6));
      }
    }
  });

  it("RUN-10 a token with a form that is not correct sends nothing, and the error does not show it", async () => {
    const s = await GitHubServer.start();
    for (const token of ["short", `${TOKEN}\r\nx-other: 1`, ""]) {
      const { port, problems } = publication(s, { credential: () => token });
      expect(await port.publish(realInput(), never())).toEqual({ ok: false, reason: "unavailable" });
      expect(problems.join()).not.toContain(TOKEN);
    }
    expect(s.requests).toEqual([]);
  });

  it("RUN-10 hides the token in a text of the agent", async () => {
    const s = await GitHubServer.start();
    await publication(s).port.publish(realInput({ explanation: `It is ${TOKEN}.` }), never());
    expect(s.prs[0]?.body).toContain("It is [secret hidden].");
  });
});

describe("the address", () => {
  it("RUN-10 follows no redirect of the API or of git, so a different host gets nothing", async () => {
    const s = await GitHubServer.start(), thief = await GitHubServer.start();
    for (const status of [301, 302, 307, 308]) for (const isGit of [false, true]) {
      s.fault = (r) => (r.path.includes(".git/") === isGit ? { status, headers: { location: `${thief.origin}${r.path}` } } : undefined);
      expect(await publication(s).port.publish(realInput(), never())).toEqual({ ok: false, reason: "unavailable" });
    }
    s.fault = () => ({ status: 302, headers: { location: `${thief.origin}/x` } });
    await expect(publication(s).port.readPullRequest(facts)).rejects.toThrow(/redirect/);
    expect(thief.requests).toEqual([]);
  });

  it("RUN-10 examines the certificate, also if a variable turns this off", async () => {
    useVariable("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    useVariable("GIT_SSL_NO_VERIFY", "1");
    const other = certificate(tempFolder(), "other"), s = await GitHubServer.start(other);
    const { port, problems } = publication(s);
    expect(await port.publish(realInput(), never())).toEqual({ ok: false, reason: "unavailable" });
    expect(problems.join()).toMatch(/certificate/);
    expect(s.requests).toEqual([]);
    // With no address of a test, only the list of node applies: a variable cannot add an authority.
    useVariable("NODE_EXTRA_CA_CERTS", data().files.ca);
    const trusted = await GitHubServer.start();
    await expect(new ApiClient(trusted.origin, undefined, new TestClock()).get("/", { token: TOKEN, longest_wait_ms: 0 })).rejects.toThrow(/certificate/);
    expect(trusted.requests).toEqual([]);
  });

  it("RUN-10 only HTTPS is possible, and the normal address is the one of GitHub", async () => {
    const ca_file = data().files.ca, credential = () => TOKEN;
    for (const api of ["http://127.0.0.1:1", `https://x:${TOKEN}@127.0.0.1`, "https://127.0.0.1/?a=1"])
      await expect(new Publication({ credential, address: { api, git: "https://127.0.0.1:1", ca_file } }).publish(realInput(), never())).rejects.toThrow(/https/);
    expect(() => new Publication({ credential, address: { api: "https://127.0.0.1", git: "https://127.0.0.1", ca_file: "ca.pem" } })).toThrow(/full path/);
    const s = await GitHubServer.start();
    const { port } = publication(s, { address: { ...s.address, git: s.origin.replace("https", "http") } });
    await expect(port.publish(realInput(), never())).rejects.toThrow(/https/);
    expect(s.branch(BRANCH)).toBeUndefined();
    const source = readFileSync(join(import.meta.dirname, "../../src/publication/index.ts"), "utf8");
    expect(source).toContain('{ api: "https://api.github.com", git: "https://github.com" }');
    expect(source).not.toContain("process.env");
  });
});

describe("a limit of the API", () => {
  it("GIT-3 a publication waits for the end of a short limit, and then continues", async () => {
    for (const [headers, wait] of [[{ "retry-after": "7" }, 7000], [{ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse("2027-01-04T09:00:30Z") / 1000) }, 31_000], [{}, 60_000]] as const) {
      const s = await GitHubServer.start(), { port, clock } = publication(s);
      let isDone = false;
      s.fault = (r) => {
        if (isDone || r.method !== "POST" || !r.path.endsWith("/pulls")) return undefined;
        isDone = true;
        return { status: 403, headers, body: { message: "You have exceeded a secondary rate limit." } };
      };
      expect(await port.publish(realInput(), never())).toMatchObject({ ok: true });
      expect(clock.waits).toEqual([wait]);
      expect(s.prs).toHaveLength(1);
    }
  });

  it("GIT-3 a limit that is too long stops the publication, and nothing is sent before its end", async () => {
    const s = await GitHubServer.start(), { port, clock } = publication(s);
    s.fault = () => ({ status: 429, headers: { "retry-after": "3000" } });
    expect(await port.publish(realInput(), never())).toEqual({ ok: false, reason: "unavailable" });
    s.fault = () => undefined;
    expect(await port.publish(realInput(), never())).toEqual({ ok: false, reason: "unavailable" });
    await expect(port.readPullRequest(facts)).rejects.toThrow(/rate limit/);
    expect([s.requests.length, clock.waits]).toEqual([1, []]);
    clock.time += 3_000_000;
    expect(await port.publish(realInput(), never())).toMatchObject({ ok: true });
  });

  it("GIT-3 a reading does not wait, and each new limit makes the wait longer", async () => {
    const s = await GitHubServer.start(), { port, clock } = publication(s);
    s.fault = () => ({ status: 429 });
    const read = () => expect(port.readPullRequest(facts)).rejects.toThrow(/rate limit/);
    await read();
    for (const [n, minutes] of [1, 2, 4, 8, 16, 32, 60, 60].entries()) {
      clock.time += minutes * 60_000 - 3000;
      await read();
      expect(s.requests).toHaveLength(n + 1);
      clock.time += 3000;
      await read();
      expect(s.requests).toHaveLength(n + 2);
    }
    expect(clock.waits).toEqual([]);
  });
});

describe("an answer that is not valid", () => {
  it("GIT-1 a repository that the token cannot read is not an absent branch or PR", async () => {
    const s = await GitHubServer.start();
    s.isVisible = false;
    expect(await publication(s).port.publish(realInput(), never())).toEqual({ ok: false, reason: "unavailable" });
    await expect(publication(s).port.readPullRequest(facts)).rejects.toThrow(/cannot read/);
  });

  it("GIT-1 a cut, large, or wrong answer is no fact", async () => {
    const s = await GitHubServer.start();
    for (const body of ["text", [], {}, { number: 1, state: "closed", head: { ref: BRANCH, sha: data().first } }, { number: 1, state: "open", head: { ref: BRANCH, sha: "abc" } }, { x: "x".repeat(21 * 1024 * 1024) }]) {
      s.fault = () => ({ status: 200, body });
      await expect(publication(s).port.readPullRequest(facts), JSON.stringify(body).slice(0, 80)).rejects.toThrow();
      expect((await publication(s).port.publish(realInput(), never())).ok).toBe(false);
    }
    expect(s.branch(BRANCH)).toBeUndefined();
  });
});
