import {
  type AppendResult, type HarnessEvent, type RunEvent, type StoragePort, canonicalJson, eventFormat, isPermittedAfterFinalized,
  isRunEvent,
} from "../../src/index.ts";

const refuse = (reason: Extract<AppendResult, { ok: false }>["reason"]): AppendResult => ({ ok: false, reason });
const STORED: AppendResult = { ok: true, repeated: false };
const REPEATED: AppendResult = { ok: true, repeated: true };

/** Fake 1: one list of events for all organizations. Each question reads the full list. */
export class EventListStorage implements StoragePort {
  #events: readonly HarnessEvent[] = [];

  append(events: readonly HarnessEvent[]): Promise<AppendResult> {
    return Promise.resolve(this.#append(events));
  }

  #append(input: readonly HarnessEvent[]): AppendResult {
    let events: HarnessEvent[];
    try {
      events = input.map((e) => eventFormat.write(structuredClone(e)));
    } catch {
      return refuse("invalid");
    }
    const group = (e: HarnessEvent) => JSON.stringify([e.envelope.org_id, isRunEvent(e) ? e.envelope.run_id : null]);
    if (new Set(events.map(group)).size > 1) return refuse("invalid");

    let next = this.#events;
    let repeated = 0;
    for (const e of events) {
      const same = next.filter((x) => group(x) === group(e));
      const key = e.envelope.idempotency_key;
      const earlier = key === undefined ? undefined : same.find((x) => x.envelope.idempotency_key === key);
      if (earlier !== undefined) {
        if (canonicalJson(earlier) !== canonicalJson(e)) return refuse("idempotency-conflict");
        repeated++;
        continue;
      }
      if (next.some((x) => x.envelope.org_id === e.envelope.org_id && x.envelope.id === e.envelope.id)) return refuse("duplicate-id");
      if (isRunEvent(e)) {
        if (same.some((x) => x.envelope.type === "run.finalized") && !isPermittedAfterFinalized(e.envelope.type)) return refuse("finalized");
        if (e.envelope.seq !== same.length + 1) return refuse("sequence");
      }
      next = [...next, e];
    }
    this.#events = next;
    return repeated > 0 && repeated === events.length ? REPEATED : STORED;
  }

  readRun(orgId: string, runId: string): Promise<readonly unknown[]> {
    return Promise.resolve(structuredClone(this.#events.filter((e) => e.envelope.org_id === orgId && isRunEvent(e) && e.envelope.run_id === runId)));
  }

  listRuns(orgId: string): Promise<readonly string[]> {
    const runs = this.#events.filter((e): e is RunEvent => e.envelope.org_id === orgId && isRunEvent(e));
    return Promise.resolve([...new Set(runs.map((e) => e.envelope.run_id))]);
  }

  readShared(orgId: string, teamId?: string): Promise<readonly unknown[]> {
    return Promise.resolve(structuredClone(this.#events.filter(({ envelope: v }) =>
      v.org_id === orgId && (v.scope === "organization" || (v.scope === "team" && v.team_id === teamId)))));
  }
}

interface RunIndex {
  rows: string[];
  finalized: boolean;
  keys: Map<string, string>;
}
interface OrgIndex {
  runs: Map<string, RunIndex>;
  shared: { team: string | undefined; row: string }[];
  sharedKeys: Map<string, string>;
  ids: Set<string>;
}

/**
 * Fake 2: maps and stored text, as a database has rows and unique indexes.
 * It examines a full append first and then writes. It shares no logic with fake 1.
 */
export class IndexedStorage implements StoragePort {
  readonly #orgs = new Map<string, OrgIndex>();

  async append(events: readonly HarnessEvent[]): Promise<AppendResult> {
    await Promise.resolve(); // A different time of execution than fake 1.
    const first = events[0];
    if (first === undefined) return STORED;
    const rows: { event: HarnessEvent; text: string }[] = [];
    for (const e of events) {
      let text: string;
      try {
        text = canonicalJson(e);
        eventFormat.write(JSON.parse(text));
      } catch {
        return refuse("invalid");
      }
      const event = JSON.parse(text) as HarnessEvent;
      const runOf = (x: HarnessEvent) => (x.envelope.scope === "run" ? x.envelope.run_id : undefined);
      if (event.envelope.org_id !== first.envelope.org_id || runOf(event) !== runOf(first)) return refuse("invalid");
      rows.push({ event, text });
    }

    const org = this.#orgs.get(first.envelope.org_id) ?? { runs: new Map<string, RunIndex>(), shared: [], sharedKeys: new Map<string, string>(), ids: new Set<string>() };
    const runId = first.envelope.scope === "run" ? first.envelope.run_id : undefined;
    const run = runId === undefined ? undefined : (org.runs.get(runId) ?? { rows: [], finalized: false, keys: new Map<string, string>() });
    const storedKeys = run?.keys ?? org.sharedKeys;

    // Phase 1: examine.
    const newKeys = new Map<string, string>();
    const newIds = new Set<string>();
    const accepted: typeof rows = [];
    let finalized = run?.finalized ?? false;
    for (const r of rows) {
      const { envelope } = r.event;
      if (envelope.idempotency_key !== undefined) {
        const before = storedKeys.get(envelope.idempotency_key) ?? newKeys.get(envelope.idempotency_key);
        if (before === r.text) continue;
        if (before !== undefined) return refuse("idempotency-conflict");
        newKeys.set(envelope.idempotency_key, r.text);
      }
      if (org.ids.has(envelope.id) || newIds.has(envelope.id)) return refuse("duplicate-id");
      if (envelope.scope === "run" && run !== undefined) {
        if (finalized && envelope.type !== "outcome" && envelope.type !== "budget.reconciled") return refuse("finalized");
        if (envelope.seq !== run.rows.length + accepted.length + 1) return refuse("sequence");
        finalized ||= envelope.type === "run.finalized";
      }
      newIds.add(envelope.id);
      accepted.push(r);
    }
    if (accepted.length === 0) return REPEATED;

    // Phase 2: write. There is no `await` between the phases, so no other append can come between them.
    for (const [k, v] of newKeys) storedKeys.set(k, v);
    for (const id of newIds) org.ids.add(id);
    if (run !== undefined && runId !== undefined) {
      run.rows.push(...accepted.map((r) => r.text));
      run.finalized = finalized;
      org.runs.set(runId, run);
    } else {
      org.shared.push(...accepted.map((r) => ({ team: r.event.envelope.scope === "team" ? r.event.envelope.team_id : undefined, row: r.text })));
    }
    this.#orgs.set(first.envelope.org_id, org);
    return STORED;
  }

  async readRun(orgId: string, runId: string): Promise<readonly unknown[]> {
    await Promise.resolve();
    return (this.#orgs.get(orgId)?.runs.get(runId)?.rows ?? []).map((r) => JSON.parse(r) as unknown);
  }

  async listRuns(orgId: string): Promise<readonly string[]> {
    await Promise.resolve();
    return [...(this.#orgs.get(orgId)?.runs.keys() ?? [])];
  }

  async readShared(orgId: string, teamId?: string): Promise<readonly unknown[]> {
    await Promise.resolve();
    return (this.#orgs.get(orgId)?.shared ?? []).filter((s) => s.team === undefined || s.team === teamId).map((s) => JSON.parse(s.row) as unknown);
  }
}
