import {
  type ArchiveEntry, type ExecResult, PROTECTED_PATHS, type SandboxPort, type SandboxRefusal, type SandboxSpec, SANDBOX_VERIFY, hashBytes, matchesPath, zSandboxSpec,
} from "../../src/index.ts";
import { archiveOf, file, text } from "../archive.ts";
import { START, at } from "../samples.ts";

interface Volume {
  files: Map<string, ArchiveEntry>;
  placeholders: string[];
  verify: Map<string, ArchiveEntry> | undefined;
  filled: boolean;
}
interface Container {
  readonly spec: SandboxSpec;
  readonly volume: Volume;
  hosts: readonly string[];
  started: boolean;
  stopped: boolean;
}
type No = { ok: false; reason: SandboxRefusal };
const no = (reason: SandboxRefusal): No => ({ ok: false, reason });
const OK = { ok: true as const };

/** The first folder above `path` that is a link, or the path itself. */
export function linkInPath(files: ReadonlyMap<string, ArchiveEntry>, path: string): string | undefined {
  const parts = path.split("/");
  return parts.map((_, i) => parts.slice(0, i + 1).join("/")).find((p) => files.get(p)?.type === "link");
}

/** The part of a pattern before its first folder with a special character: a real place in the worktree. */
const placeOf = (pattern: string) => pattern.split("/").filter((_, i, all) => !all.slice(0, i + 1).some((x) => x.includes("*"))).join("/");

/**
 * Starts no process and no container. It gives no isolation: only the rules of the contract. Its commands are `echo`,
 * `sleep`, `cat` (files, or the standard input), `mv`, and `write <path> <text>`.
 */
export class FakeSandbox implements SandboxPort {
  readonly #containers = new Map<string, Container>();
  readonly #volumes = new Map<string, Volume>();
  #next = 1;

  create(spec: SandboxSpec, signal: AbortSignal): ReturnType<SandboxPort["create"]> {
    if (signal.aborted) return Promise.resolve(no("aborted"));
    const parsed = zSandboxSpec.safeParse(spec);
    if (!parsed.success) return Promise.resolve(no("invalid"));
    const s = parsed.data;
    if ([...this.#containers.values()].some((c) => c.spec.run_id === s.run_id && c.spec.purpose === s.purpose)) return Promise.resolve(no("run-has-container"));
    const before = s.purpose === "implementation" ? this.#volumes.get(s.run_id) : undefined;
    const volume = before ?? { files: new Map<string, ArchiveEntry>(), placeholders: [], verify: undefined, filled: false };
    if (before !== undefined && this.#linked(before.files, s)) return Promise.resolve(no("link-in-path"));
    if (s.purpose === "implementation") this.#volumes.set(s.run_id, volume);
    const container_id = `fake-${this.#next++}`;
    this.#containers.set(container_id, { spec: s, volume, hosts: s.hosts, started: false, stopped: false });
    return Promise.resolve({ ok: true, container_id, volume: volume.filled ? "existing" : "new" });
  }

  #linked(files: ReadonlyMap<string, ArchiveEntry>, spec: SandboxSpec): boolean {
    return [...PROTECTED_PATHS.map(placeOf), ...spec.masked_paths].some((p) => p !== "" && linkInPath(files, p) !== undefined);
  }

  #active(id: string): Container | No {
    const c = this.#containers.get(id);
    if (c === undefined) return no("unknown-container");
    return c.stopped ? no("stopped") : c;
  }

  async copyIn(containerId: string, files: AsyncIterable<ArchiveEntry>, signal: AbortSignal, place: "worktree" | "verify" = "worktree"): ReturnType<SandboxPort["copyIn"]> {
    const c = this.#active(containerId);
    if ("ok" in c) return c;
    if (c.started) return no("already-started");
    if (place === "verify" && c.spec.purpose !== "verification") return no("invalid");
    if (place === "verify" ? c.volume.verify !== undefined : c.volume.filled) return no("volume-has-content");
    const all = new Map<string, ArchiveEntry>();
    for await (const e of files) {
      if (signal.aborted) return no("aborted");
      all.set(e.path, e);
    }
    if (place === "verify") {
      c.volume.verify = all;
      return OK;
    }
    if (this.#linked(all, c.spec)) return no("link-in-path");
    // An empty place prevents that the agent makes a protected file that the commit does not have.
    const places = c.spec.purpose === "implementation"
      ? PROTECTED_PATHS.map(placeOf).filter((p) => p !== "" && ![...all.keys()].some((k) => k === p || k.startsWith(`${p}/`)))
      : [];
    for (const p of places) all.set(p, file(p));
    // The content of a masked file never comes into the volume, so a later container with no mask cannot show it.
    for (const p of all.keys()) if (c.spec.masked_paths.some((m) => p === m || p.startsWith(`${m}/`))) all.set(p, file(p));
    Object.assign(c.volume, { files: all, placeholders: places, filled: true });
    return OK;
  }

  exec(containerId: string, { command: [program, ...args], stdin, timeout_ms, max_output_bytes }: Parameters<SandboxPort["exec"]>[1], signal: AbortSignal): ReturnType<SandboxPort["exec"]> {
    const c = this.#active(containerId);
    if ("ok" in c) return Promise.resolve(c);
    if (signal.aborted) return Promise.resolve(no("aborted"));
    c.started = true;
    const result = (over: Partial<ExecResult> & Pick<ExecResult, "end">, stdout: Uint8Array = text(""), stderr = "") => {
      const err = text(stderr);
      const cut = [stdout.slice(0, max_output_bytes), err.slice(0, max_output_bytes)] as const;
      return Promise.resolve({
        ok: true as const,
        result: {
          started_at: new Date(START).toISOString(), duration_ms: Date.parse(at(0)) - START, stdout: cut[0], stderr: cut[1],
          truncated: stdout.length > max_output_bytes || err.length > max_output_bytes, output_hash: hashBytes(Buffer.concat(cut)), ...over,
        },
      });
    };
    const exit = (exit_code: number, stdout?: Uint8Array, stderr?: string) => result({ end: "exited", exit_code }, stdout, stderr);
    if (program === "echo") return exit(0, text(`${args.join(" ")}\n`));
    if (program === "sleep") {
      if (Number(args[0]) * 1000 <= timeout_ms) return exit(0);
      // An abort before the time limit ends the command, and it has no result.
      return new Promise((done) => {
        const timer = setTimeout(() => { done(result({ end: "timed-out" })); }, Math.min(timeout_ms, 50));
        signal.addEventListener("abort", () => { clearTimeout(timer); done(no("aborted")); }, { once: true });
      });
    }
    if (program === "cat") {
      const [path] = args;
      if (path === undefined) return exit(0, stdin ?? text(""));
      const found = path.startsWith(`${SANDBOX_VERIFY}/`) ? c.volume.verify?.get(path.slice(SANDBOX_VERIFY.length + 1)) : c.volume.files.get(path);
      // A mask is a property of the container and not of the volume. In a masked folder there is no file.
      if (c.spec.masked_paths.includes(path) && found !== undefined) return exit(0);
      if (c.spec.masked_paths.some((p) => path.startsWith(`${p}/`))) return exit(1, undefined, "no such file\n");
      return found?.type === "file" ? exit(0, found.content) : exit(1, undefined, "no such file\n");
    }
    if (program === "write") {
      const [path = "", content = ""] = args;
      if (!this.#canWrite(c, path)) return exit(1, undefined, "read-only\n");
      c.volume.files.set(path, file(path, content));
      return exit(0);
    }
    if (program === "mv") {
      const [from = "", to = ""] = args;
      const moved = [...c.volume.files].filter(([p]) => p === from || p.startsWith(`${from}/`));
      const fixed = [...c.spec.masked_paths, ...PROTECTED_PATHS.map(placeOf)];
      if (moved.length === 0 || !this.#canWrite(c, from) || !this.#canWrite(c, to) || fixed.some((p) => p.startsWith(`${from}/`))) return exit(1, undefined, "not possible\n");
      for (const [p, e] of moved) {
        c.volume.files.delete(p);
        const path = to + p.slice(from.length);
        c.volume.files.set(path, { ...e, path });
      }
      return exit(0);
    }
    return exit(127, undefined, `${program}: not found\n`);
  }

  #canWrite({ spec }: Container, path: string): boolean {
    return spec.writable && !path.startsWith("/") && !spec.masked_paths.some((p) => p === path || path.startsWith(`${p}/`)) && !spec.read_only_paths.some((p) => matchesPath(p, path) || placeOf(p) === path);
  }

  setNetwork(containerId: string, hosts: readonly string[]): ReturnType<SandboxPort["setNetwork"]> {
    const c = this.#active(containerId);
    if ("ok" in c) return Promise.resolve(c);
    if (hosts.some((h) => !c.hosts.includes(h))) return Promise.resolve(no("larger-network"));
    c.hosts = [...hosts];
    return Promise.resolve(OK);
  }

  endProcesses(containerId: string): ReturnType<SandboxPort["endProcesses"]> {
    const c = this.#active(containerId);
    return Promise.resolve("ok" in c ? c : OK);
  }

  stop(containerId: string): ReturnType<SandboxPort["stop"]> {
    const c = this.#containers.get(containerId);
    if (c === undefined) return Promise.resolve(no("unknown-container"));
    c.stopped = true;
    return Promise.resolve(OK);
  }

  copyOut(containerId: string, signal: AbortSignal): ReturnType<SandboxPort["copyOut"]> {
    const c = this.#containers.get(containerId);
    if (c === undefined) return Promise.resolve(no("unknown-container"));
    if (!c.stopped) return Promise.resolve(no("not-stopped"));
    if (signal.aborted) return Promise.resolve(no("aborted"));
    const { files, placeholders } = c.volume;
    return Promise.resolve({ ok: true, archive: archiveOf([...files.values()].map((e) => (c.spec.masked_paths.some((p) => e.path === p || e.path.startsWith(`${p}/`)) ? file(e.path) : e))), placeholder_paths: [...placeholders], masked_paths: c.spec.masked_paths.filter((p) => [...files.keys()].some((f) => f === p || f.startsWith(`${p}/`))) });
  }

  remove(containerId: string): Promise<void> {
    this.#containers.delete(containerId);
    return Promise.resolve();
  }

  list(): ReturnType<SandboxPort["list"]> {
    return Promise.resolve([...this.#containers].map(([container_id, { spec }]) => ({ container_id, run_id: spec.run_id, purpose: spec.purpose, image: spec.image })));
  }

  listVolumes(): Promise<readonly string[]> {
    return Promise.resolve([...this.#volumes.keys()]);
  }

  removeVolumes(runId: string): ReturnType<SandboxPort["removeVolumes"]> {
    if ([...this.#containers.values()].some((c) => c.spec.run_id === runId)) return Promise.resolve(no("volume-in-use"));
    this.#volumes.delete(runId);
    return Promise.resolve(OK);
  }
}
