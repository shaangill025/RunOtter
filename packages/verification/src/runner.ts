// @req VER-18, REPO-2, REPO-12
import { spawn } from "node:child_process";

export interface CommandSpec {
  readonly run: readonly string[];
  readonly cwd: string;
  /** The full environment. The command inherits no other variable. */
  readonly env: Readonly<Record<string, string>>;
  readonly seconds: number;
  readonly maxOutputBytes?: number;
  /** Stops the command and its group. */
  readonly signal?: AbortSignal;
}

export interface CommandOutcome {
  readonly ended: "exit" | "signal" | "timed-out" | "not-started";
  readonly exit?: number;
  readonly detail?: string;
  readonly durationMs: number;
  /** Standard output and standard error, in the order in which they came. */
  readonly output: Buffer;
  readonly truncated: boolean;
}

export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * Starts one command with no shell and waits for its end. It then stops all other processes of its group, also after a
 * good exit. A process that leaves the group continues: only a container can stop it (M2).
 */
export function runCommand(spec: CommandSpec): Promise<CommandOutcome> {
  const [program = "", ...args] = spec.run;
  const max = spec.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const start = performance.now();
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    let size = 0, truncated = false, timedOut = false, finished = false;
    const finish = (r: Pick<CommandOutcome, "ended" | "exit" | "detail">) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      spec.signal?.removeEventListener("abort", stopGroup);
      done({ ...r, durationMs: Math.round(performance.now() - start), output: Buffer.concat(chunks), truncated });
    };
    const child = spawn(program, args, { cwd: spec.cwd, env: { ...spec.env }, detached: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const stopGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group has no process.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stopGroup();
    }, spec.seconds * 1000);
    if (spec.signal?.aborted === true) stopGroup();
    spec.signal?.addEventListener("abort", stopGroup, { once: true });
    const keep = (c: Buffer) => {
      const part = c.subarray(0, Math.max(0, max - size));
      if (part.length < c.length) truncated = true;
      if (part.length > 0) chunks.push(part);
      size += part.length;
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", (e) => { finish({ ended: "not-started", detail: e.message }); });
    child.on("exit", (code, signal) => {
      stopGroup();
      const end = () => {
        child.stdout.destroy();
        child.stderr.destroy();
        if (timedOut) finish({ ended: "timed-out", detail: `the time limit is ${spec.seconds} s` });
        else if (code === null) finish({ ended: "signal", detail: `stopped by ${signal ?? "a signal"}` });
        else finish({ ended: "exit", exit: code });
      };
      // A process that left the group can keep the output open, so the harness does not wait for it.
      const wait = setTimeout(end, 2000);
      child.on("close", () => {
        clearTimeout(wait);
        end();
      });
    });
  });
}
