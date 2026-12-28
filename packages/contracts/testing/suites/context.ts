import assert from "node:assert/strict";
import { type ContextInput, type ContextPort, type Delivery, brokenLink, deliveryErrors, manifestFormat, manifestHash } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { HISTORIES, type RunDriver } from "../run-driver.ts";
import { POLICY, TASK, makePlan, makeRunIdentity } from "../samples.ts";

/**
 * The target commit contains `AGENTS.md` with `target_text`. A later commit, for example of the agent, has a different
 * text. The target commit also contains files of the exclusions of POL-22, and `never_texts` are their contents and the later text.
 */
export interface ContextSubject {
  readonly context: ContextPort;
  readonly target_text: string;
  readonly never_texts: readonly string[];
  /** Folders that the implementation can read. */
  readonly input: Pick<ContextInput, "git_folder"> & { readonly organization_repository: string } & Partial<Pick<ContextInput, "run">>;
}

const never = () => new AbortController().signal;
const inputOf = (s: ContextSubject, d: RunDriver, over: Partial<ContextInput> = {}): ContextInput => ({
  run: makeRunIdentity(), phase: "planning", reason: "start", task: TASK, feedback: [], events: d.log.events, policy: POLICY, ...s.input, ...over,
});
async function build(s: ContextSubject, input: ContextInput): Promise<Delivery> {
  const r = await s.context.build(input, never());
  return { phase: input.phase, reason: input.reason, task: input.task, feedback: input.feedback, ...(input.plan === undefined ? {} : { plan: input.plan }), ...r };
}

export const contextSuite: ContractSuite<ContextSubject> = {
  port: "context",
  cases: [
    contractCase("CTX-1 CTX-8 the texts agree with the manifest, and the rules of the organization come first", async (s) => {
      const d = await build(s, inputOf(s, HISTORIES.planning()));
      assert.deepEqual(deliveryErrors(d), []);
      assert.deepEqual(manifestFormat.write(d.manifest), d.manifest);
      assert.deepEqual(d.manifest.items.map((i) => i.reason).filter((r) => r.endsWith("-rules")), ["organization-rules", "repository-rules"]);
      assert.equal(d.manifest.previous_manifest_hash, undefined);
    }),
    contractCase("CTX-2 each manifest names the one before it, also after a crash", async (s) => {
      const d = HISTORIES.planning();
      const first = await build(s, inputOf(s, d));
      d.log.add("context.delivered", { reason: "start", manifest: first.manifest, manifest_hash: manifestHash(first.manifest) });
      const second = await build(s, inputOf(s, d, { reason: "recovery" }));
      assert.equal(brokenLink([first.manifest, second.manifest]), -1);
    }),
    contractCase("CTX-4 the same events give the same context, with no other state", async (s) => {
      const input = inputOf(s, HISTORIES.running(), { phase: "running", reason: "recovery", plan: makePlan("0042") });
      assert.deepEqual(await build(s, input), await build(s, input));
    }),
    contractCase("ENG-10 a repair has the candidate commit and its feedback", async (s) => {
      const d = HISTORIES.repairing();
      const feedback = [{ type: "failed-check", check_id: "tests", candidate_sha: d.candidate, output: "1 failed" }] as const;
      const r = await build(s, inputOf(s, d, { phase: "repairing", reason: "repair", plan: makePlan("0042"), feedback }));
      assert.deepEqual(deliveryErrors(r), []);
      assert.equal(r.manifest.candidate_sha, d.candidate);
    }),
    contractCase("CTX-8 an organization repository that cannot be read is an error, and so is an absent plan", async (s) => {
      await assert.rejects(s.context.build(inputOf(s, HISTORIES.planning(), { organization_repository: "/absent/organization" }), never()));
      await assert.rejects(s.context.build(inputOf(s, HISTORIES.running(), { phase: "running" }), never()));
    }),
    contractCase("CTX-1 POL-22 the rules come from the target commit, and no excluded file is in the context", async (s) => {
      for (const over of [{}, { phase: "running", reason: "recovery", plan: makePlan("0042") }] as const) {
        const { items, manifest } = await build(s, inputOf(s, over.phase === undefined ? HISTORIES.planning() : HISTORIES.checking(), over));
        const all = items.map((i) => i.text).join("\n") + JSON.stringify(manifest);
        assert.ok(all.includes(s.target_text));
        for (const t of s.never_texts) assert.ok(!all.includes(t), t);
      }
    }),
    contractCase("RUN-13 an abort stops the operation", async (s) => {
      const stop = new AbortController();
      stop.abort();
      await assert.rejects(s.context.build(inputOf(s, HISTORIES.planning()), stop.signal));
    }),
  ],
};
