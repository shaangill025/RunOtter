import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BudgetJournal, RunAccess } from "@harness/contracts";
import { onTestFinished } from "vitest";
import { refused } from "./guard.ts";
import type { Order, WorkerSettings } from "./worker.ts";

const at = (name: string) => new URL(name, import.meta.url).href;

export class Worker {
  readonly #process: ChildProcess;
  readonly #answers = new Map<number, (result: unknown) => void>();
  readonly exited: Promise<unknown>;
  #next = 0;

  constructor(process_: ChildProcess, journal: BudgetJournal) {
    this.#process = process_;
    this.exited = once(process_, "exit");
    process_.on("message", (m: { refused?: string; journal?: "read" | "append"; args: never[]; n: number; answer?: number; result: unknown }) => {
      if (m.refused !== undefined) refused.push(m.refused);
      else if (m.answer !== undefined) this.#answers.get(m.answer)?.(m.result);
      else if (m.journal !== undefined) {
        void (journal[m.journal] as (...args: never[]) => Promise<unknown>)(...m.args).then((result) => {
          if (process_.connected) process_.send({ n: m.n, result }, () => undefined);
        });
      }
    });
  }

  order(order: Order): Promise<unknown> {
    const n = ++this.#next;
    return new Promise((done) => {
      this.#answers.set(n, done);
      this.#process.send({ n, order });
    });
  }

  open(access: RunAccess): Promise<{ run_key: string; base_url: string }> {
    const money = { run_limit: access.run_limit.toString(), daily_limit: access.daily_limit.toString() };
    return this.order({ do: "open", access: { ...access, ...money } }) as Promise<{ run_key: string; base_url: string }>;
  }
}

/** The process gets only this environment, so it cannot have a key of the person. */
export async function startWorker(settings: WorkerSettings, journal: BudgetJournal): Promise<Worker> {
  const child = fork(new URL(at("./worker.ts")), [JSON.stringify(settings)], { execArgv: ["--import", at("./source-hooks.mjs")], env: { NODE_COMPILE_CACHE: join(tmpdir(), "gateway-test-compile-cache") }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  onTestFinished(() => { child.kill("SIGKILL"); });
  const worker = new Worker(child, journal);
  await Promise.race([once(child, "message"), worker.exited.then(() => { throw new Error("the second process did not start"); })]);
  return worker;
}
