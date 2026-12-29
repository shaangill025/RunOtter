import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, onTestFinished } from "vitest";
import { type AuthorKind, type PublicationInput, microUsd } from "@harness/contracts";
import { makePublicationInput, makeRunIdentity } from "@harness/contracts/testing";
import { tempFolder } from "@harness/verification/testing";
import { type Clock, type GitHostAddress, Publication, type PublicationOptions } from "../../src/publication/index.ts";
import { RunWorktree } from "../../src/worktree/index.ts";

/** Not a real token. It has no known form, so only the code that knows it can hide it. */
export const TOKEN = ["synthetic", "token", "4f9a1c"].join("-");
export const OWNER = "my-co", NAME = "billing", BRANCH = "agent/0042";
const REPO = `/repos/${OWNER}/${NAME}`, GIT = `/${OWNER}/${NAME}.git`;

/** A certificate for 127.0.0.1 that signs itself. */
export function certificate(dir: string, name: string): { ca: string; key: string } {
  const ca = join(dir, `${name}.pem`), key = join(dir, `${name}.key`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", `/CN=${name}`,
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", ca], { stdio: "ignore" });
  return { ca, key };
}

export interface Shared {
  readonly files: { ca: string; key: string };
  readonly repo: string;
  readonly git_folder: string;
  /** `start`, then `first`, then `second`. `other` is a different child of `start`, and is not in the private folder. */
  readonly start: string;
  readonly first: string;
  readonly second: string;
  readonly other: string;
}
let shared: Shared | undefined;
export const data = (): Shared => {
  if (shared === undefined) throw new Error("call shareData first");
  return shared;
};
/** Each test file calls it one time. Test files can share this module. */
export function shareData(): void {
  let dir = "";
  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-shared-")));
    const repo = join(dir, "repo");
    execFileSync("mkdir", [repo]);
    const env = { PATH: process.env["PATH"], HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env }).trim();
    const commit = (text: string) => {
      writeFileSync(join(repo, "a.txt"), text);
      git("add", "-A");
      git("commit", "-qm", text);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "--template=", "-b", "main");
    const start = commit("start"), first = commit("first"), second = commit("second");
    git("checkout", "-qb", "other", start);
    const other = commit("other");
    const run = await RunWorktree.prepare({ repository: repo, folder: join(dir, "run"), run_id: "0042", target_sha: start, start_sha: second });
    shared = { files: certificate(dir, "server"), repo, git_folder: run.git.dir, start, first, second, other };
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    shared = undefined;
  });
}

interface User { login: string; id: number; type: string }
export const user = (login: string, kind: AuthorKind = "person"): User => ({ login, id: Number.parseInt(createHash("sha256").update(login).digest("hex").slice(0, 8), 16) + 1, type: kind === "person" ? "User" : "Bot" });
interface Pr { number: number; title: string; body: string; head: string; base: string; repo: string | null; ended?: { merged: boolean; by: User | null; sha: string } }
type Json = Record<string, unknown>;
export interface Seen { readonly method: string; readonly path: string; readonly authorization: string | undefined; readonly status?: number }
/** `drop`: the server does nothing. `lose`: it does its work, and the answer does not arrive. */
export type Fault = "drop" | "lose" | { status: number; headers?: Record<string, string>; body?: unknown } | undefined;

/** A local server with the parts of GitHub that the harness uses: the REST API and git, on one address with HTTPS. */
export class GitHubServer {
  readonly requests: Seen[] = [];
  readonly prs: Pr[] = [];
  readonly comments: { pr: number; kind: "issues" | "pulls" | "reviews"; data: Json }[] = [];
  readonly dir: string;
  origin = "";
  isVisible = true;
  /** GitHub ignores a filter that it does not know. */
  ignoresFilter = false;
  protection: Json | undefined;
  rules: Json[] = [];
  /** A commit that no repository has. The contract suites use such names. */
  readonly fakeBranches = new Map<string, string>();
  fault: (request: Seen, n: number) => Fault | Promise<Fault> = () => undefined;
  #clock = Date.parse("2027-01-04T09:00:00Z");

  private constructor(dir: string) {
    this.dir = dir;
  }

  static async start(files = data().files): Promise<GitHubServer> {
    const root = tempFolder(), dir = join(root, OWNER, `${NAME}.git`), s = new GitHubServer(dir);
    execFileSync("git", ["clone", "-q", "--bare", "--template=", "--single-branch", "-b", "main", data().repo, dir], { env: { PATH: process.env["PATH"], HOME: root, GIT_CONFIG_NOSYSTEM: "1" } });
    s.#git("update-ref", "refs/heads/main", data().start);
    const server = createServer({ cert: readFileSync(files.ca), key: readFileSync(files.key) }, (q, r) => { void s.#answer(q, r); });
    await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
    s.origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    onTestFinished(() => { server.closeAllConnections(); server.close(); });
    return s;
  }

  get address(): GitHostAddress {
    return { api: this.origin, git: this.origin, ca_file: data().files.ca };
  }

  #git(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, encoding: "utf8", env: { PATH: process.env["PATH"], HOME: this.dir, GIT_CONFIG_NOSYSTEM: "1" }, stdio: ["ignore", "pipe", "ignore"] }).trim();
  }
  branch(name: string): string | undefined {
    if (this.fakeBranches.has(name)) return this.fakeBranches.get(name);
    try {
      return this.#git("rev-parse", "--verify", "-q", `refs/heads/${name}`);
    } catch {
      return undefined;
    }
  }
  /** A different program pushes to the branch. */
  move(name: string, commit: string): void {
    const { start, first, second, other } = data();
    if (![start, first, second, other].includes(commit)) {
      this.fakeBranches.set(name, commit);
      return;
    }
    this.#git("fetch", "-q", data().repo, "+refs/heads/*:refs/copy/*");
    this.#git("update-ref", `refs/heads/${name}`, commit);
  }
  time(): string {
    this.#clock += 60_000;
    return new Date(this.#clock).toISOString().replace(".000", "");
  }
  addPr(over: Partial<Pr> = {}): Pr {
    const pr = { number: this.prs.length + 1, title: "x", body: "x", head: BRANCH, base: "main", repo: `${OWNER}/${NAME}`, ...over };
    this.prs.push(pr);
    return pr;
  }
  end(number: string | number, merged: boolean, by: User | null): void {
    const pr = this.prs[Number(number) - 1];
    if (pr !== undefined) pr.ended = { merged, by, sha: this.branch(pr.head) ?? "" };
  }
  comment(pr: string | number, by: User | null, body: string, kind: "issues" | "pulls" | "reviews" = "issues", more: Json = {}): number {
    const id = 1000 + this.comments.length, t = this.time();
    this.comments.push({ pr: Number(pr), kind, data: { id, user: by, body, ...(kind === "reviews" ? { submitted_at: t, state: "COMMENTED" } : { created_at: t, updated_at: t }), ...more } });
    return id;
  }

  #view(p: Pr): Json {
    return {
      number: p.number, title: p.title, body: p.body, state: p.ended === undefined ? "open" : "closed", merged: p.ended?.merged ?? false, merged_by: p.ended?.merged === true ? p.ended.by : null,
      head: { ref: p.head, sha: p.ended?.sha ?? this.branch(p.head) ?? "", repo: p.repo === null ? null : { full_name: p.repo } }, base: { ref: p.base },
    };
  }

  async #answer(q: IncomingMessage, r: ServerResponse): Promise<void> {
    const seen = { method: q.method ?? "", path: q.url ?? "", authorization: q.headers.authorization, status: undefined as number | undefined };
    this.requests.push(seen as Seen);
    const chunks: Buffer[] = [];
    for await (const c of q) chunks.push(c as Buffer);
    const fault = await this.fault(seen as Seen, this.requests.length);
    if (fault === "drop") {
      q.socket.destroy();
      return;
    }
    const send = (status: number, body: string | Buffer, headers: Record<string, string> = {}) => {
      seen.status = status;
      if (fault === "lose") q.socket.destroy();
      else r.writeHead(status, headers).end(body);
    };
    if (typeof fault === "object") {
      send(fault.status, JSON.stringify(fault.body ?? { message: "x" }), fault.headers);
      return;
    }
    if (seen.path.startsWith(`${GIT}/`)) {
      await this.#serveGit(q, Buffer.concat(chunks), send);
      return;
    }
    const url = new URL(seen.path, this.origin);
    const [status, body] = seen.authorization !== `Bearer ${TOKEN}` ? [401, { message: "Bad credentials" }]
      : !this.isVisible || !(url.pathname === REPO || url.pathname.startsWith(`${REPO}/`)) ? [404, { message: "Not Found" }]
      : this.#api(seen.method, decodeURIComponent(url.pathname.slice(REPO.length)), url.searchParams, Buffer.concat(chunks).toString("utf8"));
    let data = body;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (Array.isArray(body)) {
      const size = Number(url.searchParams.get("per_page") ?? 30), page = Number(url.searchParams.get("page") ?? 1);
      data = body.slice((page - 1) * size, page * size);
      if (body.length > page * size) headers["link"] = `<https://evil.invalid/next>; rel="next", <https://evil.invalid/last>; rel="last"`;
    }
    const text = JSON.stringify(data);
    headers["etag"] = `W/"${createHash("sha256").update(text + (headers["link"] ?? "")).digest("hex")}"`;
    if (status === 200 && q.headers["if-none-match"] === headers["etag"]) send(304, "", headers);
    else send(status, text, headers);
  }

  #api(method: string, path: string, query: URLSearchParams, text: string): [number, unknown] {
    const none: [number, unknown] = [404, { message: "Not Found" }];
    if (method === "POST" && path === "/pulls") {
      const { title, body, head, base } = JSON.parse(text) as { title: string; body: string; head: string; base: string };
      if (this.branch(head) === undefined || body.length > 65_536 || title.length > 256) return [422, { message: "Validation Failed", errors: [{ field: "head", code: "invalid" }] }];
      if (this.prs.some((p) => p.ended === undefined && p.head === head && p.base === base && p.repo === `${OWNER}/${NAME}`)) return [422, { message: "Validation Failed", errors: [{ message: `A pull request already exists for ${OWNER}:${head}.` }] }];
      return [201, this.#view(this.addPr({ title, body, head, base }))];
    }
    if (method !== "GET") return none;
    if (path === "") return [200, { full_name: `${OWNER}/${NAME}` }];
    if (path.startsWith("/git/ref/heads/")) {
      const name = path.slice("/git/ref/heads/".length), sha = this.branch(name);
      return sha === undefined ? none : [200, { ref: `refs/heads/${name}`, object: { type: "commit", sha } }];
    }
    if (path === "/pulls") return [200, this.prs.filter((p) => this.ignoresFilter || `${OWNER}:${p.head}` === query.get("head") && (query.get("state") === "all" || p.ended === undefined)).map((p) => this.#view(p)).reverse()];
    const [, kind, number, part] = /^\/(pulls|issues)\/(\d+)(?:\/(comments|reviews))?$/.exec(path) ?? [];
    if (kind !== undefined) {
      const pr = this.prs.find((p) => p.number === Number(number));
      if (pr === undefined) return none;
      if (part !== undefined) return [200, this.comments.filter((c) => c.pr === pr.number && c.kind === (part === "reviews" ? "reviews" : kind)).map((c) => c.data)];
      return [200, kind === "pulls" ? this.#view(pr) : { number: pr.number, state: "closed", closed_by: pr.ended?.by ?? null }];
    }
    if (path === "/branches/main/protection" && this.protection !== undefined) return [200, this.protection];
    if (path.startsWith("/branches/")) return [404, { message: "Branch not protected" }];
    if (path.startsWith("/rules/branches/")) return [200, path.endsWith("/main") ? this.rules : []];
    return none;
  }

  async #serveGit(q: IncomingMessage, input: Buffer, send: (status: number, body: string | Buffer, headers?: Record<string, string>) => void): Promise<void> {
    if (q.headers.authorization !== `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`) {
      send(401, `refused ${q.headers.authorization ?? ""}`, { "www-authenticate": "Basic realm=x" });
      return;
    }
    const url = new URL(q.url ?? "", this.origin);
    const p = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env["PATH"], HOME: this.dir, GIT_CONFIG_NOSYSTEM: "1", GIT_PROJECT_ROOT: join(this.dir, "../.."), GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "x", PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1), REQUEST_METHOD: q.method, CONTENT_TYPE: q.headers["content-type"], CONTENT_LENGTH: String(input.length),
        HTTP_CONTENT_ENCODING: q.headers["content-encoding"], GIT_PROTOCOL: String(q.headers["git-protocol"] ?? ""),
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    p.stdin.on("error", () => { /* git ended first. */ });
    p.stdin.end(input);
    for await (const c of p.stdout) chunks.push(c as Buffer);
    const all = Buffer.concat(chunks), end = all.indexOf("\r\n\r\n");
    const headers = Object.fromEntries(all.toString("latin1", 0, end).split("\r\n").map((l) => l.split(": ") as [string, string]));
    send(Number.parseInt(headers["Status"] ?? "200", 10), all.subarray(end + 4), headers);
  }
}

/** A clock that does not wait. */
export class TestClock implements Clock {
  time = Date.parse("2027-01-04T09:00:00Z");
  readonly waits: number[] = [];
  now(): number {
    return this.time;
  }
  sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(new Error("stopped"));
    this.waits.push(ms);
    this.time += ms;
    return Promise.resolve();
  }
}

export function publication(s: GitHubServer, over: Partial<PublicationOptions> = {}) {
  const problems: string[] = [], clock = new TestClock();
  return { problems, clock, port: new Publication({ credential: () => TOKEN, address: s.address, clock, on_problem: (m) => problems.push(m), ...over }) };
}

export const GIT_HOST = { kind: "github", owner: OWNER, name: NAME, credential: "github" } as const;
export const realInput = (over: Partial<PublicationInput> = {}): PublicationInput => {
  const { git_folder, start, second } = data();
  return makePublicationInput({ git_folder, candidate_sha: second, run: makeRunIdentity({ start_commit: start, target_commit: start }), cost: microUsd(1_234_567n), ...over });
};
export const never = (): AbortSignal => new AbortController().signal;
