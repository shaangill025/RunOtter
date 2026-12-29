import {
  type ArchiveEntry, type OpenSession, type PathResolution, type SessionEnvironment, type SessionInput, type SessionQuestion,
  type ToolPort, type ToolRefusal, ROOT_FOLDER, SANDBOX_WORKSPACE, effectiveNetwork, exclusionOf, isProtectedPath,
} from "../../src/index.ts";
import { archiveOf, file, fromText } from "../archive.ts";
import type { SessionSubject } from "../suites/session.ts";
import { linkInPath } from "./sandbox.ts";

const refuse = (reason: ToolRefusal, detail: string = reason) => ({ ok: false as const, reason, text: detail });

/** The four tools on files in memory. `bash` knows `echo`, `exit <n>`, and `sleep <s>`. */
export class FakeTools implements ToolPort {
  readonly files: Map<string, ArchiveEntry>;
  readonly calls: string[] = [];
  stopped = false;
  readonly #writable: (path: string) => boolean;

  constructor(files: Iterable<ArchiveEntry> = [], writable: (path: string) => boolean = () => true) {
    this.files = new Map([...files].map((e) => [e.path, e]));
    this.#writable = writable;
  }

  #refusal(call: string, path: string, write: boolean): ReturnType<typeof refuse> | undefined {
    this.calls.push(`${call} ${path}`);
    if (this.stopped) return refuse("stopped");
    if (linkInPath(this.files, path) !== undefined || (write && path === ROOT_FOLDER)) return refuse("changed-path");
    return write && !this.#writable(path) ? refuse("read-only") : undefined;
  }

  read({ path, first_line = 1, max_lines = 2000 }: Parameters<ToolPort["read"]>[0]): ReturnType<ToolPort["read"]> {
    const no = this.#refusal("read", path, false);
    if (no) return Promise.resolve(no);
    const f = this.files.get(path);
    const names = f === undefined ? this.#names(path) : [];
    if (names.length > 0) return Promise.resolve({ ok: true, text: names.slice(first_line - 1).slice(0, max_lines).join("\n"), truncated: names.length - first_line + 1 > max_lines });
    if (f?.type !== "file") return Promise.resolve(refuse("not-found"));
    if (f.content.includes(0)) return Promise.resolve(refuse("not-text"));
    const lines = fromText(f.content).split("\n").slice(first_line - 1);
    return Promise.resolve({ ok: true, text: lines.slice(0, max_lines).join("\n"), truncated: lines.length > max_lines });
  }

  /** The names in a folder. A folder has a `/` at the end. */
  #names(folder: string): string[] {
    const start = folder === ROOT_FOLDER ? "" : `${folder}/`;
    const below = [...this.files.keys()].filter((p) => p.startsWith(start)).map((p) => p.slice(start.length));
    return [...new Set(below.map((p) => (p.includes("/") ? `${p.slice(0, p.indexOf("/"))}/` : p)))].sort();
  }

  write({ path, content }: Parameters<ToolPort["write"]>[0]): ReturnType<ToolPort["write"]> {
    const no = this.#refusal("write", path, true);
    if (no) return Promise.resolve(no);
    this.files.set(path, file(path, content));
    return Promise.resolve({ ok: true, text: "written", truncated: false });
  }

  edit({ path, old_text, new_text }: Parameters<ToolPort["edit"]>[0]): ReturnType<ToolPort["edit"]> {
    const no = this.#refusal("edit", path, true);
    if (no) return Promise.resolve(no);
    const f = this.files.get(path);
    if (f?.type !== "file") return Promise.resolve(refuse("not-found"));
    const parts = fromText(f.content).split(old_text);
    if (old_text === "" || parts.length !== 2) return Promise.resolve(refuse(parts.length < 2 ? "no-match" : "more-than-one-match"));
    this.files.set(path, file(path, parts.join(new_text), f.executable));
    return Promise.resolve({ ok: true, text: "changed", truncated: false });
  }

  bash({ command, timeout_ms }: Parameters<ToolPort["bash"]>[0]): ReturnType<ToolPort["bash"]> {
    this.calls.push(`bash ${command}`);
    if (this.stopped) return Promise.resolve(refuse("stopped"));
    const [program, ...args] = command.split(" ");
    if (program === "sleep" && Number(args[0]) * 1000 > timeout_ms) return Promise.resolve({ ok: true, end: "timed-out", text: "", truncated: false });
    const exit_code = program === "echo" || program === "sleep" ? 0 : program === "exit" ? Number(args[0]) : 127;
    return Promise.resolve({ ok: true, end: "exited", exit_code, text: program === "echo" ? `${args.join(" ")}\n` : "", truncated: false });
  }
}

/** A queue that a test fills and a session reads. */
class Questions implements AsyncIterable<SessionQuestion> {
  readonly #waiting: SessionQuestion[] = [];
  #wake: (() => void) | undefined;
  #ended = false;

  add(q: SessionQuestion): void {
    this.#waiting.push(q);
    this.#wake?.();
  }

  end(): void {
    this.#ended = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SessionQuestion> {
    for (;;) {
      const q = this.#waiting.shift();
      if (q !== undefined) yield q;
      else if (this.#ended) return;
      else await new Promise<void>((r) => { this.#wake = r; });
    }
  }
}

interface Open {
  readonly questions: Questions;
}

/** A container that is only a map of files. It gives no isolation: only the rules of the contract. */
export class FakeSessionEnvironment implements SessionEnvironment {
  readonly #volumes = new Map<string, Map<string, ArchiveEntry>>();
  readonly #open = new Map<string, Open>();

  /** What `harness ask` in the container does. */
  ask(runId: string, question: string, blocking: boolean): Promise<string | undefined> {
    const open = this.#open.get(runId);
    if (open === undefined) return Promise.reject(new Error("the run has no container"));
    return new Promise((answer) => { open.questions.add({ text: question, blocking, answer }); });
  }

  async open(input: SessionInput, signal: AbortSignal): ReturnType<SessionEnvironment["open"]> {
    const runId = input.run.run_id;
    if (signal.aborted) return { ok: false, reason: "aborted" };
    if (this.#open.has(runId)) return { ok: false, reason: "run-has-container" };
    const before = this.#volumes.get(runId);
    const files = before ?? new Map<string, ArchiveEntry>();
    if (before === undefined) for await (const e of input.worktree) files.set(e.path, e);
    if ([".harness", ".github"].some((p) => linkInPath(files, p) !== undefined)) return { ok: false, reason: "link-in-path" };
    const isMasked = (path: string) => input.permitted_findings.includes(path) || exclusionOf({ status: "resolved", location: "worktree", path }, false) !== undefined;
    const masked = [...files.keys()].filter(isMasked);
    for (const p of masked) files.set(p, file(p));
    this.#volumes.set(runId, files);
    const open: Open = { questions: new Questions() };
    this.#open.set(runId, open);
    const tools = new FakeTools(files.values(), (p) => input.phase !== "planning" && !isMasked(p) && !isProtectedPath(p));
    let hosts = effectiveNetwork(input.policy.network, input.revocations).hosts;
    let closed: { files: ArchiveEntry[] } | undefined;
    const session: OpenSession = {
      volume: before === undefined ? "new" : "existing",
      workspace: SANDBOX_WORKSPACE,
      tools,
      resolve: (path) => Promise.resolve(resolveIn(tools.files, path)),
      questions: open.questions,
      setNetwork: (next) => {
        if (next.some((h) => !hosts.includes(h))) return Promise.resolve({ ok: false, reason: "larger-network" });
        hosts = [...next];
        return Promise.resolve({ ok: true });
      },
      close: () => {
        if (closed === undefined) {
          tools.stopped = true;
          open.questions.end();
          this.#open.delete(runId);
          this.#volumes.set(runId, new Map(tools.files));
          closed = { files: [...tools.files.values()] };
        }
        return Promise.resolve({ archive: archiveOf(closed.files), placeholder_paths: [], masked_paths: masked });
      },
    };
    return { ok: true, session };
  }
}

/** Follows links in memory, one part of the path after the other, as a file system does: `link/..` is the parent of the target. */
function resolveIn(files: ReadonlyMap<string, ArchiveEntry>, asked: string): PathResolution {
  const outside: PathResolution = { status: "resolved", location: "outside" };
  if (asked === "") return { status: "unresolved", reason: "error" };
  const rest = (`${asked}/`.startsWith(`${SANDBOX_WORKSPACE}/`) ? asked.slice(SANDBOX_WORKSPACE.length + 1) : asked).split("/");
  if (rest.length > 1 && rest[0] === "") return outside;
  const at: string[] = [];
  let links = 0;
  for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (at.pop() === undefined) return outside;
      continue;
    }
    const entry = files.get([...at, part].join("/"));
    if (entry?.type !== "link") at.push(part);
    else if (entry.target.startsWith("/")) return outside;
    else if (++links > 10) return { status: "unresolved", reason: "loop" };
    else rest.unshift(...entry.target.split("/"));
  }
  return { status: "resolved", location: "worktree", path: at.join("/") || ROOT_FOLDER };
}

export function makeFakeSession(): SessionSubject {
  const environment = new FakeSessionEnvironment();
  return { environment, ask: (q, blocking) => environment.ask("0042", q, blocking) };
}
