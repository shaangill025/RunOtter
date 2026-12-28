import assert from "node:assert/strict";
import type { BudgetEvent, BudgetJournal } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";

export interface JournalSubject {
  /** The runs `0042` and `0043` exist and are in `running`. */
  readonly journal: BudgetJournal;
  readonly endRun: (runId: string) => Promise<void>;
}

const reserved = (id: string, amount = "1000"): BudgetEvent =>
  ({ type: "budget.reserved", payload: { reservation_id: id, call_id: `call-${id}`, amount_microusd: amount, price_list_version: "1" } });
const released = (id: string, amount = "1000"): BudgetEvent => ({ type: "budget.released", payload: { reservation_id: id, amount_microusd: amount } });

export const budgetJournalSuite: ContractSuite<JournalSubject> = {
  port: "budget-journal",
  cases: [
    contractCase("GW-10 gives the budget events of one run in their order", async ({ journal: j }) => {
      assert.deepEqual(await j.read("0042"), []);
      assert.equal(await j.append("0042", reserved("a"), "a-1"), "stored");
      assert.equal(await j.append("0043", reserved("b"), "b-1"), "stored");
      assert.equal(await j.append("0042", released("a"), "a-2"), "stored");
      assert.deepEqual(await j.read("0042"), [reserved("a"), released("a")]);
      assert.deepEqual(await j.read("0043"), [reserved("b")]);
    }),
    contractCase("GW-10 the same key and event have one effect, and a key has no second use", async ({ journal: j }) => {
      await j.append("0042", reserved("a"), "a-1");
      assert.equal(await j.append("0042", reserved("a"), "a-1"), "stored");
      assert.equal(await j.append("0042", reserved("z"), "a-1"), "refused");
      assert.equal((await j.read("0042")).length, 1);
    }),
    contractCase("GW-9 refuses an end with no reservation, and a second end", async ({ journal: j }) => {
      assert.equal(await j.append("0042", released("a"), "a-2"), "refused");
      await j.append("0042", reserved("a"), "a-1");
      await j.append("0042", released("a"), "a-2");
      assert.equal(await j.append("0042", released("a"), "a-3"), "refused");
    }),
    contractCase("RUN-13 after the end of the run, refuses a new reservation and accepts the end of an open one", async ({ journal: j, endRun }) => {
      await j.append("0042", reserved("a"), "a-1");
      await endRun("0042");
      assert.equal(await j.append("0042", reserved("b"), "b-1"), "refused");
      assert.equal(await j.append("0042", released("a"), "a-2"), "stored");
      assert.equal(await j.append("0043", reserved("c"), "c-1"), "stored");
    }),
  ],
};
