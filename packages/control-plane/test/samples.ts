import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyFormat, type PolicyLayer, type PolicyScope } from "@harness/contracts";
import { hash } from "@harness/contracts/testing";
import { onTestFinished } from "vitest";
import type { ScopedLayer } from "../src/index.ts";

/** Never the real home folder. */
export function tempFolder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "control-plane-test-")));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  return dir;
}

export const layer = (scope: PolicyScope, over: Partial<PolicyLayer> = {}): ScopedLayer => ({ scope, policy: policyFormat.write({ schema_version: 2, ...over }) });

/** A policy of the organization with each value. */
export const FULL: PolicyLayer = {
  schema_version: 2, tier: 1, assurance: { minimum: "A1" }, engines: ["own-loop", "other"], models: ["default", "small"],
  budgets: { steps: 60, usd: 5, minutes: 30, tool_seconds: 120, repair_cycles: 3, plan_revisions: 2, questions: 3, child_depth: 3 },
  waits: { decision_minutes: 60, question_minutes: 60 }, limits: { usd_per_person_per_day: 20, open_agent_prs: 5 }, evidence: { keep_days: 90 },
  sandbox: { image: `sandbox@${hash("image")}`, cpus: 2, memory_mb: 2048, processes: 128, disk_mb: 4096 },
  network: { hosts: ["registry.npmjs.org", "a.example.com", "b.example.com"], check_hosts: ["a.example.com"] },
  server_tools: [{ format: "anthropic-messages", name: "web_search" }, { format: "anthropic-messages", name: "code" }],
};
