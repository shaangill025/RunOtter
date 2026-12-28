// @req VER-12, SBX-4, RUN-13
import type { Socket } from "node:net";
import { type CommandEnd, type ExecResult, hashBytes } from "@harness/contracts";
import { Demultiplexer, type DockerEngine, hasStatus } from "./engine.ts";
import { agentExec } from "./settings.ts";

/** Why the harness stopped a command before its own end. */
export type Interruption = "aborted" | "stopped";

export interface CommandInput {
  readonly container: string;
  readonly command: readonly string[];
  readonly folder: string;
  readonly stdin?: Uint8Array;
  readonly timeout_ms: number;
  readonly max_output_bytes: number;
  readonly interrupted: Promise<Interruption>;
  /** Executes the start of the command at a time in which nothing freezes the container. */
  readonly start: <T>(work: () => Promise<T>) => Promise<T>;
  /** The time does not count while this is true. */
  readonly isPaused: () => boolean;
}
/** `lost`: the container did not answer. `timed-out` and `aborted`: the processes can still operate. The caller examines each. */
export interface CommandOutcome {
  readonly end: Extract<CommandEnd, "exited" | "timed-out" | "not-started"> | "lost" | Interruption; 
  readonly exit_code?: number;
  readonly output: Omit<ExecResult, "end" | "exit_code">;
}

const sleep = (ms: number) => new Promise<"tick">((done) => { setTimeout(() => { done("tick"); }, ms); });
/** After the end of the command, its last output can still be on the way. A process in the background can keep the stream open. */
const LAST_OUTPUT_MS = 300, START_MS = 60_000;

/** One command, observed from outside the container: the daemon gives the exit code, and the clock of the harness gives the time. */
export async function runInContainer(docker: DockerEngine, c: CommandInput): Promise<CommandOutcome> {
  const parts: [Buffer[], Buffer[]] = [[], []], sizes = [0, 0];
  let truncated = false;
  const streams = new Demultiplexer((stream, part) => {
    const i = stream === 2 ? 1 : 0, room = c.max_output_bytes - (sizes[i] ?? 0);
    if (part.length > room) truncated = true;
    if (room <= 0) return;
    const kept = Buffer.from(part.subarray(0, room));
    parts[i].push(kept);
    sizes[i] = (sizes[i] ?? 0) + kept.length;
  });
  const started_at = new Date().toISOString(), start = performance.now();
  const outcome = (end: CommandOutcome["end"], exit_code?: number): CommandOutcome => {
    const stdout = Buffer.concat(parts[0]), stderr = Buffer.concat(parts[1]);
    return {
      end, ...(exit_code !== undefined && { exit_code }),
      output: { started_at, duration_ms: Math.round(performance.now() - start), stdout, stderr, truncated, output_hash: hashBytes(Buffer.concat([stdout, stderr])) },
    };
  };

  let id: string, socket: Socket;
  try {
    [id, socket] = await c.start(async () => {
      const { Id } = await docker.json<{ Id: string }>("POST", `/containers/${c.container}/exec`, { body: agentExec(c.command, c.stdin !== undefined, c.folder) });
      const s = await docker.hijack(`/exec/${Id}/start`, { body: { Detach: false, Tty: false } });
      // Docker answers before the process exists.
      for (const end = performance.now() + START_MS; ; await sleep(5)) {
        const { Pid, ExitCode } = await docker.json<{ Pid: number; ExitCode: number | null }>("GET", `/exec/${Id}/json`);
        if (Pid > 0 || ExitCode !== null) return [Id, s];
        if (performance.now() > end) throw new Error("the command did not start");
      }
    });
  } catch (e) {
    if (hasStatus(e, 404, 409)) return outcome("lost");
    if (hasStatus(e, 400, 500)) return outcome("not-started");
    throw e;
  }
  const output = { ended: false };
  const ended = new Promise<"ended">((done) => {
    const end = () => { output.ended = true; done("ended"); };
    socket.on("data", (b) => { streams.add(b); }).on("end", end).on("close", end).on("error", end);
  });
  // A program that does not read its input closes it. That is not an error of the command.
  if (c.stdin !== undefined) socket.end(c.stdin);

  try {
    let used = 0, last = performance.now(), delay = 20, exit: number | undefined;
    const interrupted = c.interrupted.then((by) => ({ by }));
    for (;;) {
      const wait = sleep(Math.min(delay, Math.max(1, c.timeout_ms - used)));
      const event = await Promise.race([interrupted, wait, ...(output.ended ? [] : [ended])]);
      if (typeof event === "object") return outcome(event.by);
      delay = event === "ended" ? 5 : Math.min(delay * 1.5, 500);
      const now = performance.now();
      if (!c.isPaused()) used += now - last;
      last = now;
      let state: { Running: boolean; ExitCode: number | null };
      try {
        state = await docker.json("GET", `/exec/${id}/json`);
      } catch (e) {
        if (hasStatus(e, 404, 409, 500)) return outcome("lost");
        throw e;
      }
      if (!state.Running) {
        exit = state.ExitCode ?? undefined;
        break;
      }
      if (used >= c.timeout_ms) return outcome("timed-out");
    }
    if (!output.ended) await Promise.race([ended, sleep(LAST_OUTPUT_MS)]);
    return exit === undefined ? outcome("lost") : outcome("exited", exit);
  } finally {
    socket.destroy();
  }
}
