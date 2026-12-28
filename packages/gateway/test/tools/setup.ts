import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BudgetEvent, CONTEXT_TOKENS_HEADER, type GatewayConfig, type GatewayNotice, MODEL_PATHS, type ModelFormat, type ModelsFile, type RunAccess, RUN_KEY_HEADERS, microUsd,
} from "@harness/contracts";
import { FakeBudgetJournal, type ModelReply, type ProviderStep, SAMPLE_MODELS, START, ScriptedProvider, makeAccess, makeGatewayConfig } from "@harness/contracts/testing";
import { onTestFinished } from "vitest";
import { type GatewayOptions, LocalGateway } from "../../src/index.ts";
import { Ledger } from "../../src/ledger.ts";
import { ALIAS, FORMATS, SNAPSHOT, bodyFor } from "./requests.ts";

export { ALIAS, FORMATS, SNAPSHOT, bodyFor };

/** Synthetic. It is not the key of a provider. */
export const PROVIDER_KEY = "sample-sample-sample-key";
export const USE = { fresh: 7, "cache-write": 3, "cache-read": 5, output: 4 } as const;
export const reply = (format: ModelFormat, over: Partial<ModelReply> = {}): ModelReply => ({ model: SNAPSHOT[format], parts: [{ type: "text", text: "yes" }], use: USE, ...over });
export const stream = (format: ModelFormat, over: Partial<ModelReply> = {}, more: object = {}): ProviderStep => ({ format, answer: { type: "stream", reply: reply(format, over), ...more } });

export const modelsAt = (base_url: string): ModelsFile =>
  ({ ...SAMPLE_MODELS, aliases: Object.fromEntries(Object.entries(SAMPLE_MODELS.aliases).map(([n, a]) => [n, { ...a, base_url }])) });

export interface Answer { readonly status: number; readonly headers: Headers; readonly text: string; /** The connection closed before the end. */ readonly broken: boolean }

export async function post(base_url: string, format: ModelFormat, run_key: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Answer> {
  const key = RUN_KEY_HEADERS[format] === "authorization" ? { authorization: `Bearer ${run_key}` } : { "x-api-key": run_key };
  const r = await fetch(`${base_url}${MODEL_PATHS[format]}`, { method: "POST", headers: { "content-type": "application/json", ...key, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body), ...(signal && { signal }) });
  const chunks: Uint8Array[] = [];
  let broken = false;
  try {
    for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) chunks.push(c);
  } catch {
    broken = true;
  }
  return { status: r.status, headers: r.headers, text: Buffer.concat(chunks).toString("utf8"), broken };
}

export function temporaryFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), "gateway-"));
  onTestFinished(() => { rmSync(folder, { recursive: true, force: true }); });
  return folder;
}

/** Enough money for each test that does not examine a limit. */
export const RICH: RunAccess = { ...makeAccess(1, 1), run_limit: microUsd(10n ** 12n), daily_limit: microUsd(10n ** 12n), models: ["default", "other"] };

export interface Env {
  readonly gateway: LocalGateway;
  readonly journal: FakeBudgetJournal;
  readonly provider: ScriptedProvider;
  readonly notices: GatewayNotice[];
  readonly notes: string[];
  readonly ledger_file: string;
  readonly models: ModelsFile;
  readonly base_url: string;
  readonly run_key: string;
  readonly clock: { now: number };
  readonly events: () => Promise<readonly BudgetEvent[]>;
  readonly call: (format: ModelFormat, body?: unknown, headers?: Record<string, string>) => Promise<Answer>;
}

export interface EnvInput { readonly access?: RunAccess; readonly config?: Partial<GatewayConfig>; readonly options?: Partial<GatewayOptions>; readonly models?: (at: string) => ModelsFile }

/** The real gateway with a scripted provider. At the end of the test, each step of the script must have occurred. */
export async function makeEnv(script: readonly ProviderStep[], { access = RICH, config = {}, options = {}, models = modelsAt }: EnvInput = {}): Promise<Env> {
  const ledger_file = join(temporaryFolder(), "budget.db");
  const provider = new ScriptedProvider(script);
  const { base_url: at } = await provider.start();
  const file = models(at);
  const journal = new FakeBudgetJournal();
  const notices: GatewayNotice[] = [];
  const notes: string[] = [];
  const clock = { now: START };
  const gateway = new LocalGateway(
    { ...makeGatewayConfig(journal, () => clock.now), models: file, notify: (n) => { notices.push(n); }, ...config },
    { ledger_file, credential: () => PROVIDER_KEY, note: (t) => { notes.push(t); }, ...options },
  );
  const { base_url } = await gateway.start();
  const { run_key } = await gateway.openRun(access);
  onTestFinished(async () => {
    await gateway.dispose();
    await provider.stop();
  });
  return {
    gateway, journal, provider, notices, notes, ledger_file, models: file, base_url, run_key, clock, events: () => journal.read(access.run_id),
    call: (format, body = bodyFor(format), headers = {}) => post(base_url, format, run_key, body, headers),
  };
}

export const contextHeader = (n: string) => ({ [CONTEXT_TOKENS_HEADER]: n });

/** The ledger and the log have the same money, and nothing is open. A reservation that is not in the log has no cost. */
export function disagreements(ledger_file: string, runId: string, log: readonly BudgetEvent[]): string[] {
  const ledger = new Ledger(ledger_file);
  const problems: string[] = [];
  try {
    const known = new Set<string>();
    for (const r of ledger.ofRun(runId)) {
      known.add(r.id);
      const has = (...types: BudgetEvent["type"][]) => log.filter((e) => types.includes(e.type) && "reservation_id" in e.payload && e.payload.reservation_id === r.id);
      const ends = has("budget.settled", "budget.released");
      if (r.state !== "closed") problems.push(`${r.id} is open`);
      if (has("budget.reserved").length === 0) {
        if (r.end?.type !== "budget.released" || ends.length > 0) problems.push(`${r.id} has a cost and is not in the log`);
      } else if (ends.length !== 1 || JSON.stringify(ends[0]) !== JSON.stringify(r.end)) problems.push(`${r.id} has a different end in the log`);
    }
    for (const e of log) if (e.type === "budget.reserved" && !known.has(e.payload.reservation_id)) problems.push(`${e.payload.reservation_id} is not in the ledger`);
  } finally {
    ledger.close();
  }
  return problems;
}
