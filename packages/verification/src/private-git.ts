// @req VER-22, SBX-5, SBX-9
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { foldPath } from "@harness/contracts";
import { IncorrectInputError } from "./errors.ts";
import { type RepositoryLocation, findGit, textOf } from "./location.ts";
import { hideSecrets } from "./secrets.ts";

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const isSha = (text: string): boolean => SHA.test(text);
/** The rules of git for a reference name, but more strict. It cannot leave the folder of the references. */
const REF = /^refs\/(?!.*(?:\.\.|\/\/|\/\.|@\{|\.lock(?:\/|$)))[^\0-\x20\x7f~^:?*[\\]*[^\0-\x20\x7f~^:?*[\\./]$/;
export const isRefName = (name: string): boolean => REF.test(name);

export type ChangeKind = "added" | "changed" | "deleted";
export interface Change {
  readonly path: string;
  readonly change: ChangeKind;
  readonly before?: TreeEntry;
  readonly after?: TreeEntry;
}
export interface TreeEntry {
  readonly mode: string;
  readonly sha: string;
}
/** A normal file. A link, a folder, and a submodule are not. */
export const isFile = (e: TreeEntry | undefined): e is TreeEntry => e?.mode.startsWith("100") === true;
export const isSubmodule = (e: TreeEntry): boolean => e.mode === "160000";

/** The full configuration. The harness writes each line, and no line comes from a different repository (SBX-9). */
const configOf = (format: ObjectFormat) => `[core]
\trepositoryformatversion = ${format === "sha1" ? 0 : 1}
\tbare = true
\tfilemode = true
\tignorecase = false
\tprecomposeunicode = false
\thooksPath = /dev/null
\tattributesFile = /dev/null
\texcludesFile = /dev/null
\tfsmonitor = false
\tsymlinks = true
\tprotectHFS = true
\tprotectNTFS = true
\tcommitGraph = false
\tmultiPackIndex = false
\tfsync = committed
[pack]
\tuseBitmaps = false
[gc]
\tauto = 0
[maintenance]
\tauto = false
[protocol]
\tallow = never
[protocol "https"]
\tallow = always
[push]
\tnegotiate = true
[http]
\tfollowRedirects = false
\tsslVerify = true
${format === "sha1" ? "" : `[extensions]\n\tobjectFormat = ${format}\n`}`;
/**
 * It has priority over each `.gitattributes` of a commit. Without it, a commit can change line ends, `$Id$`, and the
 * encoding at the checkout, so the files are not the bytes of the commit. git refuses the form `-working-tree-encoding`.
 */
const ATTRIBUTES = "* -text -ident -filter !eol !working-tree-encoding\n";
const ATTRIBUTES_FILE = "info/attributes";
type ObjectFormat = "sha1" | "sha256";
const TIME_LIMIT_MS = 600_000;
/** The folders in which no program `git` is used. They are not a part of the configuration of git. */
const REPOSITORY_FILE = "harness-repository.json";
const MESSAGE_LENGTH = 500;

export interface PushInput {
  /** Only `https`, with no name, password, query, or fragment. */
  readonly address: string;
  readonly branch: string;
  readonly sha: string;
  /** The commit that the caller read from the remote branch. `undefined`: the branch must not exist. */
  readonly expected: string | undefined;
  readonly credential: string;
  /** The certificate authority for this one push. Only calling code sets it. The examination of the certificate stays on. */
  readonly ca_file?: string;
  readonly signal?: AbortSignal;
}
/**
 * `not-ancestor`: the push would remove a commit of the remote branch. `branch-moved`: the branch is not at `expected`.
 * `rejected`: the server refused, also for a change at the last moment. `unavailable` and `aborted`: the result is not
 * known, so the caller must read the remote branch. `message` can contain text of the server: it is only data.
 */
export type PushResult = { readonly ok: true } | { readonly ok: false; readonly reason: "not-ancestor" | "branch-moved" | "rejected" | "unavailable" | "aborted"; readonly message: string };

interface Options {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly input?: string | Uint8Array;
  readonly secrets?: readonly string[];
  readonly signal?: AbortSignal | undefined;
}
interface Result {
  readonly code: number;
  readonly out: Buffer;
  readonly err: string;
}

/**
 * A git folder that only the harness writes. The configuration, hooks, filters, and file monitor of a repository, the
 * user, and the computer have no effect. No method accepts the path of a worktree, except the checkout to a new folder.
 *
 * It does not protect against a different program of the same user, which can change this folder.
 */
export class PrivateGit {
  readonly dir: string;
  readonly #program: string;
  readonly #env: NodeJS.ProcessEnv;

  private constructor(dir: string, program: string) {
    this.dir = dir;
    this.#program = program;
    this.#env = {
      PATH: "/usr/bin:/bin", HOME: dir, LC_ALL: "C", TMPDIR: dir,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_DIR: dir,
      // The search for a repository must not go above the private folder.
      GIT_CEILING_DIRECTORIES: dirname(dir),
    };
  }

  /** Makes a new folder with the object format of the repository, and copies nothing from it. */
  static async create(dir: string, at: RepositoryLocation): Promise<PrivateGit> {
    const git = new PrivateGit(dir, findGit(at, process.env["PATH"] ?? ""));
    mkdirSync(dir, { mode: 0o700 });
    const text = textOf(join(at.commonDir, "config"));
    const format = (text === undefined ? undefined : await git.configValue(text, "extensions.objectFormat")) ?? "sha1";
    if (format !== "sha1" && format !== "sha256") throw new IncorrectInputError(`the object format ${format} is not supported`);
    await git.#run(["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, dir]);
    writeFileSync(join(dir, "config"), configOf(format));
    mkdirSync(join(dir, "info"), { recursive: true });
    writeFileSync(join(dir, ATTRIBUTES_FILE), ATTRIBUTES);
    writeFileSync(join(dir, REPOSITORY_FILE), JSON.stringify(at));
    return git;
  }

  /** Opens a folder that `create` made, for example after a crash or in a different part of the harness. */
  static open(dir: string): PrivateGit {
    const text = textOf(join(dir, REPOSITORY_FILE)), config = textOf(join(dir, "config"));
    if (text === undefined || config === undefined) throw new IncorrectInputError(`${dir} is not a git folder of the harness`);
    // The search path can contain a folder of the repository, so its location must be known here too.
    const git = new PrivateGit(dir, findGit(JSON.parse(text) as RepositoryLocation, process.env["PATH"] ?? ""));
    const correct = configOf(/^\tobjectFormat = sha256$/m.test(config) ? "sha256" : "sha1");
    mkdirSync(join(dir, "info"), { recursive: true });
    for (const [file, content] of [["config", correct], [ATTRIBUTES_FILE, ATTRIBUTES]] as const) {
      if (textOf(join(dir, file)) === content) continue;
      // An older version of the harness can have written it. A new name for the full file: a different process can read it now.
      const part = git.#temporary("part");
      writeFileSync(part, content);
      renameSync(part, join(dir, file));
    }
    return git;
  }

  /** A new folder with the same configuration that can read the objects of a repository. Only `copyFrom` uses it. */
  makeSource(dir: string, objects: string): void {
    if (/[\n"]/.test(objects)) throw new IncorrectInputError("the path of the repository contains a character that git cannot use");
    for (const d of ["", "refs", "objects", "objects/info"]) mkdirSync(join(dir, d), { mode: 0o700 });
    for (const f of ["config", "HEAD", "shallow"]) {
      const text = textOf(join(this.dir, f));
      if (text !== undefined) writeFileSync(join(dir, f), text);
    }
    writeFileSync(join(dir, "objects/info/alternates"), `${objects}\n`);
  }

  /** One value of the text of a configuration file, as data. Included files are not read. */
  async configValue(text: string, key: string): Promise<string | undefined> {
    const file = this.#temporary("config");
    writeFileSync(file, text);
    try {
      const r = await this.#start(["config", "--file", file, "--no-includes", "--get", key]);
      if (r.code === 0) return r.out.toString("utf8").replace(/\n$/, "");
      if (r.code === 1) return undefined;
      throw new IncorrectInputError(`the git configuration of the repository is not correct: ${r.err}`);
    } finally {
      rmSync(file, { force: true });
    }
  }

  async setConfigValue(file: string, key: string, value: string): Promise<void> {
    await this.#run(["config", "--file", file, "--replace-all", key, value]);
  }

  async isCommit(sha: string): Promise<boolean> {
    if (!SHA.test(sha)) return false;
    const r = await this.#start(["cat-file", "-t", sha]);
    return r.code === 0 && r.out.toString().trim() === "commit";
  }

  async treeOf(commit: string): Promise<string> {
    const tree = /^tree ([0-9a-f]+)\n/.exec((await this.#run(["cat-file", "commit", commit])).toString("latin1"))?.[1];
    if (tree === undefined) throw new IncorrectInputError(`the commit ${commit} is damaged`);
    return tree;
  }

  /** Makes sure that all folders and files of a folder object are here. */
  async requireComplete(tree: string): Promise<void> {
    await this.#run(["rev-list", "--objects", "--quiet", tree]);
  }

  /**
   * Copies objects from a folder of `makeSource`. `index-pack` calculates each name from the content, so an object that
   * was changed gets a different name.
   */
  copyFrom(source: string, object: string, select: readonly string[], examine: readonly string[]): Promise<void> {
    return new Promise((done, fail) => {
      const start = (gitDir: string, args: string[]) => spawn(this.#program, args, { cwd: this.dir, env: { ...this.#env, GIT_DIR: gitDir }, timeout: TIME_LIMIT_MS, stdio: ["pipe", "pipe", "pipe"] });
      const from = start(source, ["pack-objects", "--revs", "--stdout", "-q", ...select]);
      const to = start(this.dir, ["index-pack", "--stdin", ...examine]);
      let message = "", open = 2, failed = false;
      const end = (code: number | null) => {
        if (code !== 0) failed = true;
        if (--open > 0) return;
        if (failed) fail(new IncorrectInputError(`git cannot copy the object ${object}: ${message.trim().slice(0, 500)}`));
        else done();
      };
      for (const p of [from, to]) {
        p.stderr.on("data", (c: Buffer) => { if (message.length < 2000) message += c.toString("utf8"); });
        p.stdin.on("error", () => { /* The other process stopped. Its exit code shows the reason. */ });
        p.on("error", fail);
        p.on("close", end);
      }
      to.stdout.resume();
      from.stdout.pipe(to.stdin);
      from.stdin.end(`${object}\n`);
    });
  }

  async mergeBases(a: string, b: string): Promise<string[]> {
    const r = await this.#start(["merge-base", "--all", a, b]);
    if (r.code > 1) throw new IncorrectInputError(`git cannot calculate the merge base: ${r.err}`);
    return r.out.toString().split("\n").filter((l) => l !== "");
  }

  /** Renames are a deletion and an addition, so no user setting can hide a deleted path. */
  async changes(base: string, commit: string): Promise<Change[]> {
    const out = await this.#run(["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", base, commit]);
    const parts = out.toString("utf8").split("\0");
    const changes: Change[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [, before, after, from, to] = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]$/.exec(parts[i] ?? "") ?? [];
      const path = parts[i + 1];
      if (before === undefined || after === undefined || from === undefined || to === undefined || path === undefined)
        throw new Error("git gave a list of changes that the harness cannot read");
      changes.push({
        path,
        change: before === "000000" ? "added" : after === "000000" ? "deleted" : "changed",
        ...(before === "000000" ? {} : { before: { mode: before, sha: from } }),
        ...(after === "000000" ? {} : { after: { mode: after, sha: to } }),
      });
    }
    return changes;
  }

  /**
   * The changed paths that a file system can join with a different path of the commit, for example `SRC/a` and `src/b`.
   * The checkout can then be different from the list of changes.
   */
  async collisions(commit: string, changes: readonly Change[]): Promise<{ path: string; with: string }[]> {
    const all = (await this.#run(["ls-tree", "-r", "-t", "-z", "--name-only", "--full-tree", commit])).toString("utf8").split("\0");
    const byFold = new Map<string, string[]>();
    for (const p of all) byFold.set(foldPath(p), [...(byFold.get(foldPath(p)) ?? []), p]);
    return changes.flatMap((c) => {
      if (c.after === undefined) return [];
      const parts = c.path.split("/");
      const other = parts.flatMap((_, i) => {
        const part = parts.slice(0, i + 1).join("/");
        return (byFold.get(foldPath(part)) ?? []).filter((p) => p !== part);
      });
      return other[0] === undefined ? [] : [{ path: c.path, with: other[0] }];
    });
  }

  /** All files, links, and submodules of a commit, with no folders. */
  async entries(commit: string): Promise<Map<string, TreeEntry>> {
    const out = (await this.#run(["ls-tree", "-r", "-z", "--full-tree", commit])).toString("utf8");
    // One record at a time: the name of a submodule can look like a record.
    return new Map(out.split("\0").flatMap((record) => {
      const [, mode, sha, path] = /^(\d{6}) (?:blob|commit) ([0-9a-f]+)\t([\s\S]+)$/.exec(record) ?? [];
      return mode === undefined || sha === undefined || path === undefined ? [] : [[path, { mode, sha }] as const];
    }));
  }

  /** The entry of one path in a commit, or undefined. */
  async entry(commit: string, path: string): Promise<TreeEntry | undefined> {
    const out = (await this.#run(["--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", path])).toString("utf8");
    const [, mode, sha] = /^(\d{6}) \w+ ([0-9a-f]+)\t/.exec(out) ?? [];
    return mode === undefined || sha === undefined ? undefined : { mode, sha };
  }

  blob(sha: string): Promise<Buffer> {
    return this.#run(["cat-file", "blob", sha]);
  }

  /**
   * Writes the files of a commit, or of one folder of it, to a new folder. The folder contains no git data.
   * Each file has exactly the bytes of the commit: no filter and no attribute has an effect, so a file of Git LFS stays a
   * pointer.
   */
  async checkout(commit: string, target: string, folder?: string): Promise<void> {
    const tree = folder === undefined ? commit : `${commit}:${folder}`;
    mkdirSync(target, { mode: 0o700 });
    if (!lstatSync(target).isDirectory()) throw new Error("the target of the checkout is not a folder");
    const index = this.#temporary("index");
    const over = { GIT_INDEX_FILE: index, GIT_WORK_TREE: target };
    try {
      await this.#run(["read-tree", tree], { env: over, cwd: target });
      await this.#run(["checkout-index", "--all", "--quiet"], { env: over, cwd: target });
    } finally {
      rmSync(index, { force: true });
    }
  }

  readRef(name: string): Promise<string | undefined> {
    return this.#readRef(refName(name));
  }

  async #readRef(name: string): Promise<string | undefined> {
    const r = await this.#start(["rev-parse", "--verify", "--quiet", "--end-of-options", name]);
    const sha = r.out.toString().trim();
    if (r.code === 0 && SHA.test(sha)) return sha;
    if (r.code === 1 && r.err === "") return undefined;
    throw new Error(`git cannot read the reference ${name}: ${r.err}`);
  }

  /** Moves a reference only if it has the value `from` now. `undefined`: it must not exist. */
  async moveRef(name: string, to: string, from: string | undefined): Promise<void> {
    if (!(await this.isCommit(to))) throw new IncorrectInputError(`${to} is not a commit in the private folder`);
    await this.#run(["update-ref", "--no-deref", refName(name), to, from ?? "0".repeat(to.length)]);
  }

  /**
   * Removes the lock file of a git process that was stopped. git would refuse each later change of the reference.
   * The caller must know that no other process uses this folder.
   */
  removeOldLock(name: string): void {
    rmSync(join(this.dir, `${refName(name)}.lock`), { force: true });
  }

  /** Stores bytes with no filter. `hash-object` gets them through standard input, never from a path. */
  async writeBlob(content: Uint8Array): Promise<string> {
    return (await this.#run(["hash-object", "-w", "--stdin", "--no-filters"], { input: content })).toString().trim();
  }

  /**
   * Makes a folder object from a full list. git ignores a path that it refuses and still ends with code 0,
   * so the index is compared with the list.
   */
  async writeTree(entries: ReadonlyMap<string, TreeEntry>): Promise<string> {
    const index = this.#temporary("index"), env = { GIT_INDEX_FILE: index };
    const lines = [...entries].map(([path, e]) => `${e.mode} ${e.sha} 0\t${path}`);
    try {
      await this.#run(["update-index", "-z", "--index-info"], { env, input: lines.map((l) => `${l}\0`).join("") });
      const have = new Set((await this.#run(["ls-files", "--stage", "-z"], { env })).toString("utf8").split("\0").filter((l) => l !== ""));
      const wrong = lines.filter((l) => !have.has(l));
      if (wrong.length > 0 || have.size !== lines.length)
        throw new Error(`the index of git does not agree with the list of files: ${[...wrong, ...[...have].filter((l) => !lines.includes(l))].slice(0, 5).map((l) => JSON.stringify(l.slice(l.indexOf("\t") + 1))).join(", ")}`);
      return (await this.#run(["write-tree"], { env })).toString().trim();
    } finally {
      rmSync(index, { force: true });
    }
  }

  /** The same input gives the same SHA. */
  async writeCommit(input: { tree: string; parent: string; author: { name: string; email: string }; time: Date; message: string }): Promise<string> {
    const { name, email } = input.author, date = `@${Math.floor(input.time.getTime() / 1000)} +0000`;
    const env = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date };
    return (await this.#run(["commit-tree", input.tree, "-p", input.parent], { env, input: input.message })).toString().trim();
  }

  /**
   * The paths that the `.gitignore` files in `folder` name. The folder contains only copies of these files, so git never
   * sees the worktree. The path of a folder ends with `/`.
   */
  async ignored(folder: string, paths: readonly string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    // `./`: a name such as `:(exclude)x` has no special meaning.
    const r = await this.#start(["check-ignore", "--no-index", "--stdin", "-z"], { cwd: folder, env: { GIT_WORK_TREE: folder }, input: paths.map((p) => `./${p}\0`).join("") });
    if (r.code > 1) throw new Error(`git cannot apply the ignore rules: ${r.err}`);
    return new Set(r.out.toString("utf8").split("\0").filter((p) => p !== "").map((p) => p.slice(2)));
  }

  /**
   * Sends one commit to one branch through HTTPS. It never replaces a commit that is not an ancestor. The server also gets
   * the expected commit, so a change at the last moment stops the push.
   *
   * The private folder does not have the files of old commits. If the target branch moved, git must ask the server which
   * commits it has (`push.negotiate`). A server that cannot answer this gets no push in that case.
   *
   * The credential is only in the environment of the git process. A program of the same user can read it there.
   */
  async push(input: PushInput): Promise<PushResult> {
    const { sha, expected, credential } = input;
    const ref = refName(`refs/heads/${input.branch}`), address = httpsAddress(input.address);
    if (!(await this.isCommit(sha))) throw new IncorrectInputError(`${sha} is not a commit in the private folder`);
    // A control character could add a header. A very short value cannot be hidden in a message.
    if (!/^[\x21-\x7e]{8,}$/.test(credential)) throw new IncorrectInputError("the credential of the Git host has a form that is not correct");
    if (input.ca_file !== undefined && !(isAbsolute(input.ca_file) && existsSync(input.ca_file) && statSync(input.ca_file).isFile()))
      throw new IncorrectInputError("the file of the certificate authority is not a normal file with a full path");
    if (expected !== undefined && !(SHA.test(expected) && (await this.isCommit(expected)) && (await this.mergeBases(expected, sha)).includes(expected)))
      return { ok: false, reason: "not-ancestor", message: "the expected commit is not an ancestor of the new commit" };
    if (isAborted(input.signal)) return { ok: false, reason: "aborted", message: "the push did not start" };

    const basic = Buffer.from(`x-access-token:${credential}`).toString("base64");
    const env = {
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${address}.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      ...(input.ca_file === undefined ? {} : { GIT_SSL_CAINFO: input.ca_file }),
    };
    const args = ["push", "--porcelain", "--no-verify", "--no-signed", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${ref}:${expected ?? ""}`, address, `${sha}:${ref}`];
    let r: Result;
    try {
      r = await this.#start(args, { env, secrets: [credential, basic], signal: input.signal });
    } catch (e) {
      const message = clean(e instanceof Error ? e.message : String(e), [credential, basic]);
      return { ok: false, reason: isAborted(input.signal) ? "aborted" : "unavailable", message };
    }
    // One line for each branch: a sign, the two names, and a text.
    const line = r.out.toString("utf8").split("\n").find((l) => l.split("\t")[1] === `${sha}:${ref}`);
    if (r.code === 0 && line !== undefined && !line.startsWith("!")) return { ok: true };
    const message = clean([line?.split("\t")[2], r.err].filter(Boolean).join(": "), [credential, basic]);
    if (line === undefined) return { ok: false, reason: "unavailable", message };
    return { ok: false, reason: line.includes("(stale info)") ? "branch-moved" : "rejected", message };
  }

  #temporary(kind: string): string {
    return join(this.dir, `harness-${kind}-${randomUUID()}`);
  }

  async #run(args: string[], options: Options = {}): Promise<Buffer> {
    const r = await this.#start(args, options);
    if (r.code !== 0) throw new IncorrectInputError(`git ${args.find((a) => !a.startsWith("-")) ?? ""} failed: ${r.err || `code ${r.code}`}`);
    return r.out;
  }

  #start(args: string[], options: Options = {}): Promise<Result> {
    const { env, cwd = this.dir, input, secrets = [], signal } = options;
    return new Promise((done, fail) => {
      const p = execFile(this.#program, args, { cwd, env: { ...this.#env, ...env }, encoding: "buffer", timeout: TIME_LIMIT_MS, maxBuffer: 256 * 1024 * 1024, signal }, (e, out, err) => {
        if (e !== null && typeof e.code !== "number") fail(new Error(`git did not operate: ${clean(e.message, secrets)}`));
        else done({ code: e === null ? 0 : Number(e.code), out, err: clean(err.toString("utf8"), secrets) });
      });
      p.stdin?.on("error", () => { /* The process stopped. Its exit code shows the reason. */ });
      p.stdin?.end(input);
    });
  }
}

/** Hides first and cuts then, so no part of a secret stays at the end. */
const clean = (text: string, secrets: readonly string[]) => hideSecrets(Buffer.from(text), secrets).toString("utf8").trim().slice(0, MESSAGE_LENGTH);

/** A function, because the value can change while the push operates. */
const isAborted = (signal: AbortSignal | undefined) => signal?.aborted === true;

function refName(name: string): string {
  if (!REF.test(name)) throw new IncorrectInputError(`${name} is not a correct reference name`);
  return name;
}

function httpsAddress(text: string): string {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (url?.protocol !== "https:" || !text.startsWith("https://") || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || /[\s\\]/.test(text))
    throw new IncorrectInputError("the address for a push must start with https:// and contain no name, password, query, or fragment");
  return url.href;
}
