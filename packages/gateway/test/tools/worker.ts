// A second process with a real gateway. `worker-client.ts` starts it. The event log stays in the process of the test.
import { existsSync, writeFileSync } from "node:fs";
import type { BudgetEvent, BudgetJournal, MicroUsd, ModelsFile, RunAccess } from "@harness/contracts";
import { emptyRedactionHook } from "@harness/contracts";
import { LocalGateway } from "../../src/index.ts";
import { Ledger, type NewReservation } from "../../src/ledger.ts";
import { UsageReader } from "../../src/usage.ts";
import { refuseOtherAddresses } from "./connect.ts";

export interface WorkerSettings {
  readonly ledger_file: string;
  readonly models: ModelsFile;
  readonly now: number;
  readonly credential: string;
  /** Stops this process, or waits for the file `<signal>.go`, at the first time that it comes to this point. */
  readonly point?: { readonly at: string; readonly effect: "kill" | "pause"; readonly signal: string };
}
export type Money = Omit<RunAccess, "run_limit" | "daily_limit"> & { readonly run_limit: string; readonly daily_limit: string };
export type Order =
  | { readonly do: "open"; readonly access: Money }
  | { readonly do: "reserve"; readonly count: number; readonly amount: string; readonly limit: string; readonly template: Omit<NewReservation, "id" | "amount"> };

refuseOtherAddresses((refused) => { process.send?.({ refused }); });

const settings = JSON.parse(process.argv[2] ?? "") as WorkerSettings;
const money = (s: string) => BigInt(s) as MicroUsd;

let reached = false;
function point(at: string): void {
  const p = settings.point;
  if (reached || p?.at !== at) return;
  reached = true;
  if (p.effect === "kill") process.kill(process.pid, "SIGKILL");
  writeFileSync(`${p.signal}.here`, "");
  while (!existsSync(`${p.signal}.go`)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
}

/** Two points for each method: before it and after it. */
function watch(target: object, methods: readonly string[], prefix: string): void {
  for (const name of methods) {
    const original = Reflect.get(target, name) as (...args: unknown[]) => unknown;
    Reflect.set(target, name, function (this: unknown, ...args: unknown[]) {
      point(`before ${prefix}.${name}`);
      const result = Reflect.apply(original, this, args);
      point(`after ${prefix}.${name}`);
      return result;
    });
  }
}
watch(Ledger.prototype, ["reserve", "beginSend", "end"], "ledger");
watch(UsageReader.prototype, ["push"], "stream");

const waiting = new Map<number, (result: unknown) => void>();
let next = 0;
const ask = (method: string, args: unknown[]) => new Promise((done) => { waiting.set(++next, done); process.send?.({ journal: method, args, n: next }); });
const journal: BudgetJournal = {
  read: (runId) => ask("read", [runId]) as Promise<readonly BudgetEvent[]>,
  append: async (runId, event, key) => {
    point(`before append ${event.type}`);
    const result = (await ask("append", [runId, event, key])) as "stored" | "refused";
    point(`after append ${event.type}`);
    return result;
  },
};
const gateway = new LocalGateway(
  { models: settings.models, redact: emptyRedactionHook, journal, now: () => settings.now, notify: () => undefined },
  { ledger_file: settings.ledger_file, credential: () => settings.credential, note: () => undefined },
);

async function obey(order: Order): Promise<unknown> {
  if (order.do === "open") {
    const { access } = order;
    const { run_key } = await gateway.openRun({ ...access, run_limit: money(access.run_limit), daily_limit: money(access.daily_limit) });
    return { run_key, ...(await gateway.start()) };
  }
  const ledger = new Ledger(settings.ledger_file);
  const results = Array.from({ length: order.count }, (_, i) =>
    ledger.reserve({ ...order.template, id: `res-${process.pid}-${i}`, amount: money(order.amount) }, { run_limit: money(order.limit), daily_limit: money(order.limit) }, () => settings.now));
  ledger.close();
  return results.filter((r) => r === undefined).length;
}

process.on("message", (m: { n: number; result?: unknown; order?: Order }) => {
  if (m.order === undefined) {
    waiting.get(m.n)?.(m.result);
    waiting.delete(m.n);
  } else void obey(m.order).then((result) => process.send?.({ answer: m.n, result }));
});
process.send?.({ ready: true });
