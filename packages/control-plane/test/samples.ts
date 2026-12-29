import { createPrivateKey } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Organization, type PolicyLayer, type PolicyScope, policyFormat } from "@harness/contracts";
import { SUITE_ORGANIZATION, hash } from "@harness/contracts/testing";
import { onTestFinished } from "vitest";
import { stringify } from "yaml";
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

/** A key that everyone knows. It is made from parts, and it is always the same, so each token is repeatable. */
export function knownKey(seed = 7): string {
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]);
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" }).export({ type: "pkcs8", format: "pem" }).toString();
}

/** A complete `~/.harness` in a temporary folder. */
export function makeHome(org: Organization = SUITE_ORGANIZATION, policy: PolicyLayer = FULL, seed?: number): string {
  const home = join(tempFolder(), ".harness");
  for (const d of ["", "keys", "policy", "policy/teams"]) mkdirSync(join(home, d), { mode: 0o700 });
  writeFileSync(join(home, "keys/signing.pem"), knownKey(seed), { mode: 0o600 });
  writeFileSync(join(home, "org.yaml"), stringify(org), { mode: 0o600 });
  writeFileSync(join(home, "policy/organization.yaml"), stringify(policy), { mode: 0o600 });
  return home;
}
