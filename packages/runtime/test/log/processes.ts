import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";

export interface Ended {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly lines: readonly string[];
  readonly errors: string;
}
export interface Child {
  readonly process: ChildProcess;
  readonly ended: Promise<Ended>;
  /** Waits for a line that starts with this text. */
  readonly line: (start: string) => Promise<string>;
}

/** Starts a job of child.ts in a real process of its own. It never operates for more than 25 seconds. */
export function startChild(job: string, ...args: string[]): Child {
  const here = import.meta.dirname;
  const child = spawn(process.execPath, ["--import", join(here, "source-hooks.ts"), join(here, "child.ts"), job, ...args],
    { stdio: ["ignore", "pipe", "pipe"], timeout: 25_000, killSignal: "SIGKILL" });
  let text = "";
  let errors = "";
  const waiting = new Set<() => void>();
  const lines = () => text.split("\n").slice(0, -1);
  child.stdout.setEncoding("utf8").on("data", (t: string) => { text += t; waiting.forEach((f) => { f(); }); });
  child.stderr.setEncoding("utf8").on("data", (t: string) => { errors += t; });
  const ended = new Promise<Ended>((done) => { child.on("close", (code, signal) => { done({ code, signal, lines: lines(), errors }); }); });
  const line = (start: string) => new Promise<string>((done, fail) => {
    const look = () => {
      const found = lines().find((l) => l.startsWith(start));
      if (found !== undefined) { waiting.delete(look); done(found); }
    };
    waiting.add(look);
    look();
    void ended.then((e) => { fail(new Error(`the process ended before "${start}": ${e.errors}`)); });
  });
  return { process: child, ended, line };
}
