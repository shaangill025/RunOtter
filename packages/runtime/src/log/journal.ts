// @req RUN-12, RUN-13, GW-9, GW-10
import { type BudgetEvent, type BudgetJournal, type RunEvent, canonicalJson } from "@harness/contracts";
import type { EventLog } from "./writer.ts";

const TYPES: ReadonlySet<string> = new Set<BudgetEvent["type"]>(["budget.reserved", "budget.settled", "budget.released", "budget.reconciled", "model.call"]);
const budgetEvent = (e: RunEvent): BudgetEvent => ({ type: e.envelope.type, payload: e.payload }) as BudgetEvent;

/**
 * The event log, as the gateway sees it. The replay rules decide what is possible, so this file has no second copy of
 * them. An error means that the result is not known: the gateway must not send, and must read the journal again.
 */
export class LogBudgetJournal implements BudgetJournal {
  readonly #log: EventLog;

  constructor(log: EventLog) {
    this.#log = log;
  }

  async read(runId: string): Promise<readonly BudgetEvent[]> {
    const run = await this.#log.run(runId).read();
    return (run?.events ?? []).filter((e) => TYPES.has(e.envelope.type)).map(budgetEvent);
  }

  async append(runId: string, event: BudgetEvent, idempotencyKey: string): Promise<"stored" | "refused"> {
    // Its own names, so that a key of the gateway is never a key of the run control.
    const r = await this.#log.run(runId).append(`budget:${idempotencyKey}`, () => [event]);
    if (r.ok) return canonicalJson(budgetEvent(r.first)) === canonicalJson(this.#log.redactor.data(event)) ? "stored" : "refused";
    if (r.reason === "contention") throw new Error(`other processes wrote to the run ${runId} at the same time. Nothing was stored`);
    return "refused";
  }
}
