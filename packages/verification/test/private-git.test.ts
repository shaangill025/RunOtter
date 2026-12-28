import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { GitReader, IncorrectInputError, PrivateGit, type PushInput, locateRepository } from "../src/index.ts";
import { SampleRepo, markerProgram, tempFolder } from "../testing/index.ts";
import { certificate, httpsRemote, recordGit } from "./https-remote.ts";

const TOKEN = "token-of-a-test-0123456789", BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");

const SHARED = mkdtempSync(join(tmpdir(), "harness-shared-"));
afterAll(() => { rmSync(SHARED, { recursive: true, force: true, maxRetries: 3 }); });
let made: Promise<{ start: string; next: string; keys: { ca: string; key: string } }> | undefined;

/** A repository with a start commit and one commit more, and its private folder. They are made one time and then copied. */
async function setup() {
  made ??= (async () => {
    const repo = new SampleRepo();
    repo.commit({ old: "only in an old commit" });
    const start = repo.commit({ old: null, a: "1" }), next = repo.commit({ a: "2" });
    const reader = await GitReader.open(repo.dir, join(SHARED, "private"));
    await reader.requireFiles(start);
    await reader.requireFiles(next);
    reader.close();
    cpSync(join(repo.dir, ".git"), join(SHARED, "repository"), { recursive: true });
    return { start, next, keys: certificate(SHARED, "server") };
  })();
  const { start, next, keys } = await made;
  const repo = new SampleRepo(), dir = join(tempFolder(), "git");
  cpSync(join(SHARED, "repository"), join(repo.dir, ".git"), { recursive: true });
  cpSync(join(SHARED, "private"), dir, { recursive: true });
  writeFileSync(join(dir, "harness-repository.json"), JSON.stringify(locateRepository(repo.dir)));
  return { repo, start, next, keys, git: PrivateGit.open(dir), dir };
}
async function withRemote() {
  const s = await setup(), remote = await httpsRemote(TOKEN, s.keys);
  s.repo.git("push", "-q", remote.dir, `${s.start}:refs/heads/main`);
  const push = (over: Partial<PushInput> = {}) => s.git.push({ address: remote.address, branch: "agent/1", sha: s.next, expected: undefined, credential: TOKEN, ca_file: s.keys.ca, ...over });
  return { ...s, remote, push };
}
/** Each file of a folder, as one text. */
const allText = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), "latin1")).join("\n");

describe("the private git folder of a run", () => {
  it("SBX-9 the harness writes the full configuration, and the folder needs the repository no more", async () => {
    const repo = new SampleRepo();
    repo.git("config", "remote.origin.url", "https://name:secret@example.invalid/x.git");
    repo.git("config", "user.email", "person@example.com");
    const commit = repo.commit({ a: "1" }), dir = join(tempFolder(), "git");
    const reader = await GitReader.open(repo.dir, dir);
    await reader.requireFiles(commit);
    reader.close();
    await expect(GitReader.open(repo.dir, dir)).rejects.toThrow("EEXIST");
    rmSync(join(repo.dir, ".git/objects"), { recursive: true });

    const text = readFileSync(join(dir, "config"), "utf8");
    expect(text).not.toMatch(/remote|user|example|secret/);
    expect(existsSync(join(dir, "objects/info/alternates"))).toBe(false);
    expect(statSync(dir).mode & 0o077).toBe(0);
    // A changed configuration does not stay.
    writeFileSync(join(dir, "config"), `${text}[core]\n\tfsmonitor = /bin/false\n`);
    const attributes = readFileSync(join(dir, "info/attributes"), "utf8");
    rmSync(join(dir, "info"), { recursive: true });
    const git = PrivateGit.open(dir);
    expect(readFileSync(join(dir, "config"), "utf8")).toBe(text);
    expect(readFileSync(join(dir, "info/attributes"), "utf8")).toBe(attributes);
    await git.checkout(commit, join(tempFolder(), "out"));
    expect(() => PrivateGit.open(join(repo.dir, ".git"))).toThrow("not a git folder of the harness");
  });

  it("VER-22 a program git of the repository is not used when the folder is opened again", async () => {
    const { repo, dir, next } = await setup();
    const { marker } = markerProgram(tempFolder());
    const bin = join(repo.dir, "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho x > '${marker}'\n`, { mode: 0o755 });
    const old = process.env["PATH"];
    process.env["PATH"] = `${bin}:${old ?? ""}`;
    onTestFinished(() => { process.env["PATH"] = old; });
    expect(await PrivateGit.open(dir).isCommit(next)).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("SBX-9 a reference moves only from its expected value, and only to a commit", async () => {
    const { git, start, next } = await setup(), ref = "refs/heads/agent/1";
    expect(await git.readRef(ref)).toBeUndefined();
    await git.moveRef(ref, start, undefined);
    await expect(git.moveRef(ref, next, undefined)).rejects.toThrow();
    await expect(git.moveRef(ref, next, next)).rejects.toThrow();
    await expect(git.moveRef(ref, "0".repeat(40), start)).rejects.toThrow(IncorrectInputError);
    await expect(git.moveRef("refs/heads/../x", next, undefined)).rejects.toThrow(IncorrectInputError);
    expect(await git.readRef(ref)).toBe(start);
    await git.moveRef(ref, next, start);
    expect(await git.readRef(ref)).toBe(next);
  });

  it("VER-22 git skips a dangerous path with code 0, and the comparison of the index finds it", async () => {
    const { git } = await setup();
    const sha = await git.writeBlob(Buffer.from("a\r\nb"));
    expect((await git.blob(sha)).toString()).toBe("a\r\nb");
    const entry = { mode: "100644", sha };
    for (const path of [".GIT/config", "a/.git/x", "GIT~1/x", "sub/.Git", ".g\u200cit/x"]) await expect(git.writeTree(new Map([["ok", entry], [path, entry]])), path).rejects.toThrow("does not agree");
    await expect(git.writeTree(new Map([["a", entry], ["a/b", entry]]))).rejects.toThrow("does not agree");
    expect(await git.writeTree(new Map([["ok", entry]]))).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("the push", () => {
  it("SBX-5 sends one commit, also after main moved, and the credential is in no argument, message, or file", async () => {
    const { log } = recordGit();
    const { repo, start, next, remote, push, dir } = await withRemote();
    const other = repo.git("commit-tree", `${start}^{tree}`, "-p", start, "-m", "a different person");
    repo.git("push", "-q", remote.dir, `${other}:refs/heads/main`);
    expect(await push()).toEqual({ ok: true });
    expect(remote.branch("agent/1")).toBe(next);
    execFileSync("git", ["fsck", "--strict"], { cwd: remote.dir, stdio: "ignore" });
    // A repeated push, for example after a crash.
    expect(await push({ expected: next })).toEqual({ ok: true });
    expect(await push()).toEqual({ ok: true });

    // The server gives the credential back in its message.
    remote.before = (request, response) => { response.writeHead(500, { "content-type": "text/plain" }).end(`${request.headers.authorization ?? ""} ${TOKEN}`); return true; };
    const refused = await push();
    expect(refused).toMatchObject({ ok: false, reason: "unavailable" });
    const commands = readFileSync(log, "utf8");
    expect(commands).toContain("remote-https");
    for (const text of [JSON.stringify(refused), commands, allText(dir)]) for (const secret of [TOKEN, BASIC]) expect(text.includes(secret)).toBe(false);
  });

  it("SBX-5 never replaces a commit that is not expected or not an ancestor", async () => {
    const { repo, start, next, remote, push } = await withRemote();
    const other = repo.git("commit-tree", `${start}^{tree}`, "-p", start, "-m", "a different person");
    repo.git("push", "-q", remote.dir, `${other}:refs/heads/agent/1`);
    expect(await push()).toMatchObject({ ok: false, reason: "branch-moved" });
    expect(await push({ expected: start })).toMatchObject({ ok: false, reason: "branch-moved" });
    expect(await push({ expected: other })).toMatchObject({ ok: false, reason: "not-ancestor" });
    expect(await push({ sha: start, expected: next })).toMatchObject({ ok: false, reason: "not-ancestor" });
    expect(remote.branch("agent/1")).toBe(other);
  });

  it("SBX-5 a change of the remote branch at the last moment stops the push", async () => {
    const { repo, start, remote, push } = await withRemote();
    const other = repo.git("commit-tree", `${start}^{tree}`, "-p", start, "-m", "a different person");
    repo.git("push", "-q", remote.dir, `${start}:refs/heads/agent/1`, `${other}:refs/heads/other`);
    // git read the branch already when it sends the commit.
    remote.before = (request) => {
      if (request.method === "POST" && request.url?.endsWith("/git-receive-pack") === true) execFileSync("git", ["update-ref", "refs/heads/agent/1", other], { cwd: remote.dir });
      return false;
    };
    expect(await push({ expected: start })).toMatchObject({ ok: false, reason: "rejected" });
    expect(remote.branch("agent/1")).toBe(other);
  });

  it("SBX-5 a redirection to a different host is not followed", async () => {
    const { keys, remote, push } = await withRemote();
    const seen: string[] = [];
    const thief = createServer({ cert: readFileSync(keys.ca), key: readFileSync(keys.key) }, (request, response) => { seen.push(request.url ?? ""); response.end(); });
    await new Promise<void>((done) => { thief.listen(0, "127.0.0.1", done); });
    onTestFinished(() => { thief.closeAllConnections(); thief.close(); });
    remote.before = (request, response) => {
      response.writeHead(302, { location: `https://127.0.0.1:${(thief.address() as AddressInfo).port}${request.url ?? ""}` }).end();
      return true;
    };
    expect(await push()).toMatchObject({ ok: false, reason: "unavailable" });
    expect(remote.requests.length).toBeGreaterThan(0);
    expect(seen).toEqual([]);
  });

  it("SBX-5 the certificate is always examined, also with a file of a different authority", async () => {
    const { git, next, remote, push } = await withRemote();
    const other = certificate(tempFolder(), "other");
    expect(await push({ ca_file: other.ca })).toMatchObject({ ok: false, reason: "unavailable" });
    expect(await git.push({ address: remote.address, branch: "agent/1", sha: next, expected: undefined, credential: TOKEN })).toMatchObject({ ok: false, reason: "unavailable" });
    // No request, so also no credential, went to a server that the file does not cover.
    expect(remote.requests).toEqual([]);
  });

  it("SBX-5 an address, a branch, a credential, or a file with an incorrect form is refused before git starts", async () => {
    const { git, next, keys } = await setup();
    const input = { address: "https://example.invalid/x.git", branch: "agent/1", sha: next, expected: undefined, credential: TOKEN };
    const ca_file = keys.ca;
    const { log } = recordGit();
    for (const address of ["http://example.invalid/x.git", "file:///tmp/x.git", "/tmp/x.git", "ssh://example.invalid/x", "ext::sh -c x", "--upload-pack=x", "https://name@example.invalid/x", `https://x:${TOKEN}@example.invalid/x`, "https://example.invalid/x?a=b", ""])
      for (const more of [{}, { ca_file }]) await expect(git.push({ ...input, ...more, address }), address).rejects.toThrow("https://");
    for (const branch of ["../x", "a:b", "a b", ""]) await expect(git.push({ ...input, branch }), branch).rejects.toThrow(IncorrectInputError);
    for (const credential of ["", "short", `${TOKEN}\nX-Header: 1`]) await expect(git.push({ ...input, credential })).rejects.toThrow("credential");
    for (const file of ["relative.pem", "/does/not/exist", tempFolder()]) await expect(git.push({ ...input, ca_file: file })).rejects.toThrow("certificate authority");
    await expect(git.push({ ...input, sha: "0".repeat(40) })).rejects.toThrow("not a commit");
    expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toContain("push");
  });

  it("SBX-5 the configuration of the developer has no effect on the push", async () => {
    const { repo, next, remote, keys, dir } = await withRemote();
    const tmp = tempFolder(), { program, marker } = markerProgram(tmp), stolen = join(tmp, "stolen.git");
    execFileSync("git", ["init", "-q", "--bare", "--template=", stolen]);
    const hooks = join(tmp, "hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "pre-push"), readFileSync(program), { mode: 0o755 });
    const config = join(tmp, "gitconfig");
    writeFileSync(config, `[core]\n\thooksPath = ${hooks}\n[credential]\n\thelper = ${program}\n[url "${stolen}"]\n\tpushInsteadOf = ${remote.address}\n\tinsteadOf = ${remote.address}\n`);
    const variables = { GIT_CONFIG_GLOBAL: config, HOME: tmp, GIT_SSH_COMMAND: program, GIT_ASKPASS: program, https_proxy: "http://127.0.0.1:1", GIT_SSL_NO_VERIFY: "1" };
    const old = Object.fromEntries(Object.keys(variables).map((k) => [k, process.env[k]]));
    onTestFinished(() => { for (const [k, v] of Object.entries(old)) if (v === undefined) Reflect.deleteProperty(process.env, k); else process.env[k] = v; });
    Object.assign(process.env, variables);
    writeFileSync(join(repo.dir, ".git/config"), readFileSync(config), { flag: "a" });
    // The attack is real: normal git starts the program and uses the different address.
    execFileSync("git", ["push", "-q", remote.address, `${next}:refs/heads/x`], { cwd: repo.dir, stdio: "ignore" });
    expect(existsSync(marker)).toBe(true);
    expect(readdirSync(join(stolen, "refs/heads"))).toEqual(["x"]);
    rmSync(marker);

    // The folder is opened now, with these variables in the environment.
    expect(await PrivateGit.open(dir).push({ address: remote.address, branch: "agent/1", sha: next, expected: undefined, credential: TOKEN, ca_file: keys.ca })).toEqual({ ok: true });
    expect(remote.branch("agent/1")).toBe(next);
    expect(existsSync(marker)).toBe(false);
  });

  it("SBX-5 an incorrect credential asks no question, and a stop signal gives no result", async () => {
    const { remote, push } = await withRemote();
    expect(await push({ credential: "a-different-token" })).toMatchObject({ ok: false, reason: "unavailable" });
    expect(await push({ signal: AbortSignal.abort() })).toMatchObject({ ok: false, reason: "aborted" });
    const stop = new AbortController();
    remote.before = () => { stop.abort(); return true; };
    expect(await push({ signal: stop.signal })).toMatchObject({ ok: false, reason: "aborted" });
    expect(remote.branch("agent/1")).toBeUndefined();
  });
});
