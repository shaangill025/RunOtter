// @req EVT-4, EVT-8, EVT-9, EVT-12, ORG-1, RUN-12, RUN-22
import { randomUUID } from "node:crypto";
import {
  type EventType, type HarnessEvent, MoneyError, type Payload, ReplayError, type RunEvent, type RunInit, type RunSnapshot, type Sha256, type StoragePort,
  describeInvalid, eventFormat, isRunEvent, rebuildRun, recordDigest,
} from "@harness/contracts";
import { type Draft, withNewHashes } from "./hashes.ts";
import { incompletePair } from "./pairs.ts";
import type { Redactor } from "./redaction.ts";

/** Who caused the event, if it is not the person who started the run (ORG-1). */
interface Origin { readonly actor_id?: string; readonly caused_by?: string }
/**
 * An event before it is in the log. The writer adds the ID, the number, the time, and the scope. It also calculates the
 * payload of `run.finalized`, because its digest contains the events of the same append.
 */
export type NewEvent =
  | { [T in Exclude<EventType, "run.finalized">]: Origin & { readonly type: T; readonly payload: Payload<T> } }[Exclude<EventType, "run.finalized">]
  | (Origin & { readonly type: "run.finalized" });

export interface StoredRun {
  readonly events: readonly RunEvent[];
  readonly snapshot: RunSnapshot;
}

export type WriteResult<R = never> =
  /** `first`: the first event of this operation. `repeated`: the log had it already, and nothing changed. */
  | { ok: true; repeated: boolean; first: RunEvent; run: StoredRun }
  /** The caller did not want to write, because of the state of the run. */
  | { ok: false; reason: "refused"; refusal: R }
  | { ok: false; reason: "unknown-run" | "run-exists" | "contention" }
  /** `invalid`: not an event. `incomplete-pair`: a crash after it would stop the run. `not-possible`: the replay refuses it. */
  | { ok: false; reason: "invalid" | "incomplete-pair" | "not-possible"; detail: string };

/** From the newest state of the run. It is called again if a different process wrote first, so it must have no effect of its own. */
export type Decide<R> = (run: StoredRun) => readonly NewEvent[] | { readonly refuse: R };

export interface WriterOptions {
  readonly storage: StoragePort;
  readonly redactor: Redactor;
  readonly org_id: string;
  /** Milliseconds. */
  readonly now?: () => number;
  readonly newId?: () => string;
}
type Common = Required<WriterOptions>;

const ATTEMPTS = 5;

/** `raw` is the events as they were stored. Only they give the correct digest (DAT-4). */
interface Loaded { readonly raw: readonly unknown[]; readonly run: StoredRun }

class NotAnEvent extends Error {}

/** The replay does not examine the link between two manifests. A link to a hash that the log does not have is of no use. */
function unknownManifest(before: readonly RunEvent[], added: readonly RunEvent[]): string | undefined {
  const known = new Set<Sha256>();
  for (const { envelope, payload } of [...before, ...added]) {
    if (!("manifest" in payload)) continue;
    const previous = payload.manifest.previous_manifest_hash;
    if (previous !== undefined && !known.has(previous) && envelope.seq > before.length)
      return `event ${envelope.seq}: previous_manifest_hash is not the hash of a manifest in the log`;
    known.add(payload.manifest_hash);
  }
  return undefined;
}

/** The only writer of the events of one run. Get it from `EventLog`, so that a process has one for each run. */
export class RunWriter {
  readonly #c: Common;
  readonly run_id: string;
  #last: Promise<unknown> = Promise.resolve();

  constructor(options: Common, runId: string) {
    this.#c = options;
    this.run_id = runId;
  }

  /** Undefined if there is no such run. An error if the log contains a history that is not possible, or a newer event. */
  async read(): Promise<StoredRun | undefined> {
    return (await this.#load())?.run;
  }

  async #load(): Promise<Loaded | undefined> {
    const raw = await this.#c.storage.readRun(this.#c.org_id, this.run_id);
    if (raw.length === 0) return undefined;
    return { raw, run: { snapshot: rebuildRun(raw), events: raw.map((e) => eventFormat.read(e) as RunEvent) } };
  }

  /** The first event of a run. */
  create(key: string, input: { team_id: string; actor_id: string; agent_id?: string; init: RunInit }): Promise<WriteResult> {
    return this.#inOrder(async () => {
      const { init, ...who } = input;
      for (let i = 0; i < ATTEMPTS; i++) {
        const run = await this.read();
        const before = run?.events[0];
        if (run !== undefined && before !== undefined)
          return before.envelope.idempotency_key === key ? { ok: true, repeated: true, first: before, run } : { ok: false, reason: "run-exists" };
        const result = await this.#store(undefined, key, who, [{ type: "run.state", payload: { to: "created", init } }]);
        if (result !== undefined) return result;
      }
      return { ok: false, reason: "contention" };
    });
  }

  /**
   * One operation: all its events or none. `key` names the operation in this run. If the log has the key already, the
   * stored event is the answer and `decide` is not called. The key must thus contain all that makes two operations different.
   *
   * The writer hides secrets, so the stored data and its hash can be different from what the caller supplied. In one append,
   * the writer corrects the references. For a later append it cannot: the caller must take the task, the policy, the plan,
   * the manifest, and their hashes from `run`, and not from data that it still has. An old hash gives `not-possible`.
   */
  append<R = never>(key: string, decide: Decide<R>): Promise<WriteResult<R>> {
    return this.#inOrder(async () => {
      for (let i = 0; i < ATTEMPTS; i++) {
        const loaded = await this.#load();
        const start = loaded?.run.events[0]?.envelope;
        if (loaded === undefined || start === undefined) return { ok: false, reason: "unknown-run" };
        const { run } = loaded;
        const before = run.events.find((e) => e.envelope.idempotency_key === key);
        if (before !== undefined) return { ok: true, repeated: true, first: before, run };
        const next = decide(run);
        if ("refuse" in next) return { ok: false, reason: "refused", refusal: next.refuse };
        const who = { team_id: start.team_id, actor_id: start.actor_id, ...(start.agent_id === undefined ? {} : { agent_id: start.agent_id }) };
        const result = await this.#store(loaded, key, who, next);
        if (result !== undefined) return result;
      }
      return { ok: false, reason: "contention" };
    });
  }

  /** Two calls of one process do not disturb each other. Only a different process can write between the read and the append. */
  #inOrder<T>(next: () => Promise<T>): Promise<T> {
    const result = this.#last.then(next);
    this.#last = result.catch(() => undefined);
    return result;
  }

  /** Undefined: a different process wrote first, so the caller must read and decide again. */
  async #store(
    before: Loaded | undefined, key: string, who: { team_id: string; actor_id: string; agent_id?: string }, input: readonly NewEvent[],
  ): Promise<Exclude<WriteResult, { reason: "refused" }> | undefined> {
    if (input.length === 0) throw new Error("an operation needs at least one event");
    const { redactor, storage } = this.#c;
    let added: RunEvent[];
    try {
      added = this.#build(before, key, who, input);
    } catch (e) {
      if (e instanceof NotAnEvent) return { ok: false, reason: "invalid", detail: redactor.text(e.message) };
      throw e;
    }
    const incomplete = incompletePair(added);
    if (incomplete !== undefined) return { ok: false, reason: "incomplete-pair", detail: incomplete };
    let snapshot: RunSnapshot;
    try {
      snapshot = rebuildRun([...(before?.raw ?? []), ...added]);
    } catch (e) {
      if (e instanceof ReplayError || e instanceof MoneyError) return { ok: false, reason: "not-possible", detail: redactor.text(e.message) };
      throw e;
    }
    const link = unknownManifest(before?.run.events ?? [], added);
    if (link !== undefined) return { ok: false, reason: "not-possible", detail: link };
    const stored = await storage.append(added);
    const [first] = added;
    if (stored.ok && first !== undefined) return { ok: true, repeated: false, first, run: { events: [...(before?.run.events ?? []), ...added], snapshot } };
    // The replay accepted the events, so with these answers the log is longer than what we read.
    if (!stored.ok && (stored.reason === "sequence" || stored.reason === "idempotency-conflict" || stored.reason === "finalized")) return undefined;
    throw new Error(`the storage refused an event of the run ${this.run_id}: ${stored.ok ? "no event" : stored.reason}`);
  }

  #build(before: Loaded | undefined, key: string, who: { team_id: string; actor_id: string; agent_id?: string }, input: readonly NewEvent[]): RunEvent[] {
    const raw: unknown[] = [...(before?.raw ?? [])];
    const envelopes = input.map(({ type, actor_id, caused_by }, i) => ({
      id: this.#c.newId(), schema_version: 1, seq: raw.length + i + 1, ts: new Date(this.#c.now()).toISOString(), type,
      org_id: this.#c.org_id, scope: "run", run_id: this.run_id, ...who,
      ...(actor_id === undefined ? {} : { actor_id }), ...(caused_by === undefined ? {} : { caused_by }), ...(i === 0 ? { idempotency_key: key } : {}),
    }));
    // The hashes of the caller must agree with its data. Only then a new hash, for the data with no secrets, is correct.
    const drafts = withNewHashes(input.map((e, i): Draft => ({
      type: e.type, payload: "payload" in e ? this.#c.redactor.data(this.#parse({ envelope: envelopes[i], payload: e.payload }).payload) : undefined,
    })));
    const added: RunEvent[] = [];
    let state = before?.run.snapshot.state;
    let config: Sha256 | undefined = before?.run.snapshot.config?.hash;
    for (const [i, { type, payload }] of drafts.entries()) {
      if (type === "config.recorded") config = (payload as Payload<"config.recorded">).config_hash;
      const event = this.#parse({
        envelope: { ...envelopes[i], ...(config === undefined ? {} : { config_hash: config }) },
        payload: type === "run.finalized" ? { end_state: state, digest: recordDigest(raw), event_count: raw.length } : payload,
      });
      if ("to" in event.payload) state = event.payload.to;
      raw.push(event);
      added.push(event);
    }
    return added;
  }

  #parse(value: unknown): RunEvent {
    let event: HarnessEvent;
    try {
      event = eventFormat.write(value);
    } catch (e) {
      const detail = describeInvalid(e);
      if (detail === undefined) throw e;
      throw new NotAnEvent(detail);
    }
    if (!isRunEvent(event)) throw new NotAnEvent("it is not an event of a run");
    return event;
  }
}

/** The runs of one organization. It gives the same writer for the same run. */
export class EventLog {
  readonly #options: Common;
  readonly redactor: Redactor;
  readonly #writers = new Map<string, RunWriter>();

  constructor(options: WriterOptions) {
    this.#options = { now: Date.now, newId: () => `evt-${randomUUID()}`, ...options };
    this.redactor = options.redactor;
  }

  run(runId: string): RunWriter {
    const writer = this.#writers.get(runId) ?? new RunWriter(this.#options, runId);
    this.#writers.set(runId, writer);
    return writer;
  }
}
