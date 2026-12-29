import { type ArchiveEntry, type SandboxPort, type SandboxSpec, SANDBOX_VERIFY, SANDBOX_WORKSPACE } from "@harness/contracts";
import { FakeSandbox, archiveOf, text } from "@harness/contracts/testing";

/** What a program of a test sees and can change. */
export interface Box {
  readonly number: number;
  readonly spec: SandboxSpec;
  readonly files: Map<string, ArchiveEntry>;
  readonly verify: Map<string, ArchiveEntry>;
  hosts: readonly string[];
  /** Work that operates before the next command, if `endProcesses` did not remove it. */
  background: (() => void)[];
}
export interface Outcome {
  readonly code?: number;
  readonly stdout?: string | Uint8Array;
  readonly stderr?: string;
  readonly end?: "timed-out" | "container-lost" | "memory-limit";
}
export type Program = (box: Box, args: readonly string[], env: Readonly<Record<string, string>>) => Outcome | undefined;

/** The path in the worktree of a full or relative path. */
export const inWorkspace = (path: string) => (path.startsWith(`${SANDBOX_WORKSPACE}/`) ? path.slice(SANDBOX_WORKSPACE.length + 1) : path);
export const contentOf = (box: Box, path: string): string | undefined => {
  const e = path.startsWith(`${SANDBOX_VERIFY}/`) ? box.verify.get(path.slice(SANDBOX_VERIFY.length + 1)) : box.files.get(inWorkspace(path));
  return e?.type === "file" ? Buffer.from(e.content).toString("utf8") : undefined;
};
export const put = (box: Box, path: string, content: string | Uint8Array): void => {
  const p = inWorkspace(path);
  box.files.set(p, { type: "file", path: p, executable: false, content: typeof content === "string" ? text(content) : content });
};

/** The rules of `FakeSandbox`, with programs that a test writes as functions. It gives no isolation. */
export class ScriptedSandbox extends FakeSandbox {
  readonly programs: Record<string, Program>;
  /** Each operation, in its order. A command is `exec <number of the container> <words>`. */
  readonly calls: string[] = [];
  readonly boxes: Box[] = [];
  /** Called before a command. A throw or a changed box shows a race. */
  before: (command: readonly string[], box: Box) => void = () => undefined;
  /** Replaces the archive of `copyOut`. */
  output: ((box: Box) => Iterable<ArchiveEntry>) | undefined;
  readonly #byId = new Map<string, Box>();

  constructor(programs: Record<string, Program>) {
    super();
    this.programs = {
      cat: (box, [path = ""]) => {
        const e = box.files.get(inWorkspace(path));
        return e?.type === "file" ? { stdout: e.content } : { code: 1, stderr: "no such file\n" };
      },
      ...programs,
    };
  }
  /** Only the commands of the containers. */
  get commands(): string[] {
    return this.calls.filter((c) => c.startsWith("exec "));
  }
  #box(id: string): Box {
    const box = this.#byId.get(id);
    if (box === undefined) throw new Error(`no container ${id}`);
    return box;
  }

  override async create(spec: SandboxSpec, signal: AbortSignal): ReturnType<SandboxPort["create"]> {
    const r = await super.create(spec, signal);
    if (!r.ok) return r;
    const box: Box = { number: this.boxes.length, spec, files: new Map(), verify: new Map(), hosts: spec.hosts, background: [] };
    this.boxes.push(box);
    this.#byId.set(r.container_id, box);
    this.calls.push(`create ${box.number}`);
    return r;
  }
  override async copyIn(id: string, files: AsyncIterable<ArchiveEntry>, signal: AbortSignal, place: "worktree" | "verify" = "worktree"): ReturnType<SandboxPort["copyIn"]> {
    const all: ArchiveEntry[] = [];
    for await (const e of files) all.push(e);
    const r = await super.copyIn(id, archiveOf(all), signal, place);
    if (r.ok) for (const e of all) this.#box(id)[place === "verify" ? "verify" : "files"].set(e.path, e);
    this.calls.push(`copyIn ${this.#box(id).number} ${place}`);
    return r;
  }
  override async exec(id: string, request: Parameters<SandboxPort["exec"]>[1], signal: AbortSignal): ReturnType<SandboxPort["exec"]> {
    const box = this.#byId.get(id);
    let command: readonly string[] = request.command;
    const env: Record<string, string> = {};
    if (command[0] === "env") {
      const [name = "", value = ""] = (command[1] ?? "").split("=");
      env[name] = value;
      command = command.slice(6);
    }
    if (box !== undefined) {
      this.before(command, box);
      for (const f of box.background) f();
      this.calls.push(`exec ${box.number} ${command.join(" ")}`);
    }
    // The fake gives the rules: the state of the container, the signal, and the limit of the output.
    const allowed = await super.exec(id, { command: ["cat"], stdin: text(""), timeout_ms: 1, max_output_bytes: 1 }, signal);
    if (!allowed.ok || box === undefined) return allowed;
    const [program = "", ...args] = command;
    const made = this.programs[program]?.(box, args, env) ?? (program in this.programs ? {} : { code: 127, stderr: `${program}: not found\n` });
    if (signal.aborted) return { ok: false, reason: "aborted" };
    const out = typeof made.stdout === "string" ? text(made.stdout) : made.stdout ?? text("");
    const r = await super.exec(id, { ...request, command: ["cat"], stdin: out }, new AbortController().signal);
    if (!r.ok) return r;
    if (made.end === "container-lost") await super.stop(id);
    const { exit_code: _, ...rest } = r.result;
    return { ok: true, result: { ...rest, stderr: text(made.stderr ?? ""), ...(made.end === undefined ? { end: "exited", exit_code: made.code ?? 0 } : { end: made.end }) } };
  }
  override async setNetwork(id: string, hosts: readonly string[]): ReturnType<SandboxPort["setNetwork"]> {
    const r = await super.setNetwork(id, hosts);
    if (r.ok) this.#box(id).hosts = hosts;
    this.calls.push(`network ${this.#box(id).number} ${hosts.join(",")}`);
    return r;
  }
  override async endProcesses(id: string): ReturnType<SandboxPort["endProcesses"]> {
    this.#box(id).background = [];
    return super.endProcesses(id);
  }
  override stop(id: string): ReturnType<SandboxPort["stop"]> {
    this.calls.push(`stop ${this.#box(id).number}`);
    return super.stop(id);
  }
  override async copyOut(id: string, signal: AbortSignal): ReturnType<SandboxPort["copyOut"]> {
    const r = await super.copyOut(id, signal), box = this.#box(id);
    return r.ok ? { ...r, archive: archiveOf(this.output?.(box) ?? [...box.files.values()]) } : r;
  }
  override remove(id: string): Promise<void> {
    this.calls.push(`remove ${this.#byId.get(id)?.number ?? "unknown"}`);
    return super.remove(id);
  }
}
