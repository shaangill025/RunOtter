import { type BudgetEvent, type BudgetJournal, canonicalJson } from "../../src/index.ts";
import type { JournalSubject } from "../suites/budget-journal.ts";

/** Keeps the events in memory. It examines only the end of the run and the pairs of a reservation. */
export class FakeBudgetJournal implements BudgetJournal {
  readonly #events = new Map<string, { key: string; event: BudgetEvent }[]>();
  readonly #ended = new Set<string>();

  /** What `harness stop` does first: the run gets an end state. */
  endRun(runId: string): void {
    this.#ended.add(runId);
  }

  read(runId: string): Promise<readonly BudgetEvent[]> {
    return Promise.resolve(structuredClone((this.#events.get(runId) ?? []).map((e) => e.event)));
  }

  append(runId: string, event: BudgetEvent, idempotencyKey: string): Promise<"stored" | "refused"> {
    const all = this.#events.get(runId) ?? [];
    const before = all.find((e) => e.key === idempotencyKey);
    if (before !== undefined) return Promise.resolve(canonicalJson(before.event) === canonicalJson(event) ? "stored" : "refused");
    if (!this.#possible(runId, event, all.map((e) => e.event))) return Promise.resolve("refused");
    this.#events.set(runId, [...all, { key: idempotencyKey, event: structuredClone(event) }]);
    return Promise.resolve("stored");
  }

  #possible(runId: string, event: BudgetEvent, all: readonly BudgetEvent[]): boolean {
    if (event.type === "budget.reserved") return !this.#ended.has(runId) && !all.some((e) => e.type === "budget.reserved" && e.payload.reservation_id === event.payload.reservation_id);
    if (event.type !== "budget.settled" && event.type !== "budget.released") return true;
    const id = event.payload.reservation_id;
    const has = (...types: BudgetEvent["type"][]) => all.some((e) => types.includes(e.type) && "reservation_id" in e.payload && e.payload.reservation_id === id);
    return has("budget.reserved") && !has("budget.settled", "budget.released");
  }
}

export function makeFakeJournal(): JournalSubject {
  const journal = new FakeBudgetJournal();
  return { journal, endRun: (runId) => { journal.endRun(runId); return Promise.resolve(); } };
}
