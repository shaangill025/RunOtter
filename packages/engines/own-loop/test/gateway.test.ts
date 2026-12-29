import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { microUsd } from "@harness/contracts";
import { FakeBudgetJournal, FakeTools, SAMPLE_MODELS, START, file, makeAccess, makeDelivery, makeGatewayConfig, makePolicy, makeRunContext } from "@harness/contracts/testing";
import { OwnLoop } from "@harness/engine-own-loop";
import { LocalGateway } from "@harness/gateway";
import { expect, it, onTestFinished } from "vitest";
import { FORMATS, modelOf, provider, say, sentTo, step, tool, write } from "./setup.ts";

/** The loop, the real gateway, and a scripted provider. The real run control and the real sandbox are not here. */
it.each(FORMATS)("GW-1 GW-4 CTX-5 a full session operates through the real gateway: %s", async (format) => {
  const alias = format === "anthropic-messages" ? "default" : "other";
  const snapshot = SAMPLE_MODELS.aliases[alias]?.snapshot ?? "";
  const over = { model: snapshot };
  const { baseUrl: base_url, server } = await provider([
    step(format, [say("I read."), tool("read", { path: "a" }), write("b")], over), step(format, [write("c")], { ...over, cut: true }),
    step(format, [say(JSON.stringify({ question: { text: "Up?", blocking: false } }))], over), step(format, [tool("bash", [1])], over), step(format, [say("done")], over),
  ]);
  const folder = mkdtempSync(join(tmpdir(), "own-loop-"));
  const journal = new FakeBudgetJournal();
  const models = { ...SAMPLE_MODELS, aliases: Object.fromEntries(Object.entries(SAMPLE_MODELS.aliases).map(([n, a]) => [n, { ...a, base_url }])) };
  const gateway = new LocalGateway({ ...makeGatewayConfig(journal, () => START), models }, { ledger_file: join(folder, "budget.db"), credential: () => "sample-sample-sample-key" });
  onTestFinished(async () => { await gateway.dispose(); rmSync(folder, { recursive: true, force: true }); });
  const { base_url: baseUrl } = await gateway.start();
  const access = { ...makeAccess(1, 1), run_limit: microUsd(10n ** 12n), daily_limit: microUsd(10n ** 12n), models: ["default", "other"] };
  const { run_key: runKey } = await gateway.openRun(access);

  const tools = new FakeTools([file("a", "text")]);
  const loop = new OwnLoop({ model: modelOf(format, { alias }), wait: () => Promise.reject(new Error("a repetition of the call")) });
  const session = loop.start(await loop.prepare(makeRunContext({ tools, policy: makePolicy({ models: ["default", "other"] }), gateway: { baseUrl, runKey } })), makeDelivery());
  const events = [];
  for await (const e of session.events) events.push(e);
  expect(events.at(-1)).toEqual({ type: "result", result: "completed" });
  expect(tools.calls).toEqual(["read a", "write b"]);

  // The provider gets its own key and the snapshot, and not the run key, the alias, or the size.
  const sent = sentTo(server);
  expect(sent).toHaveLength(5);
  for (const s of sent) {
    expect(s.body["model"]).toBe(snapshot);
    expect(JSON.stringify(s.headers)).not.toContain(runKey);
    expect(s.headers["x-harness-context-tokens"]).toBeUndefined();
  }
  const calls = (await journal.read(access.run_id)).flatMap((e) => (e.type === "model.call" ? [e.payload] : []));
  expect(calls).toHaveLength(5);
  for (const c of calls) expect(c.supplied_context_tokens).toBeGreaterThan(0);

  // A limit of the gateway ends the session with one call. Nothing goes to the provider.
  await gateway.closeRun(access.run_id);
  const { run_key: poor } = await gateway.openRun({ ...access, run_id: "0043", run_limit: microUsd(1n) });
  const second = loop.start(await loop.prepare(makeRunContext({ policy: makePolicy({ models: ["default", "other"] }), gateway: { baseUrl, runKey: poor } })), makeDelivery());
  const end = [];
  for await (const e of second.events) end.push(e);
  expect(end.at(-1)).toMatchObject({ result: "error", detail: expect.stringContaining("run-limit") as string });
  expect(server.requests).toHaveLength(5);
});
