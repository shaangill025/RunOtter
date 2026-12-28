// @req EVT-1, EVT-8, EVT-10, ORG-1, RUN-12
import type { HarnessEvent } from "../schemas/events.ts";

export type AppendRefusal =
  | "invalid" // the event is not valid, or the events are not for one run or one scope
  | "sequence" // the sequence number exists, or there is a gap
  | "finalized" // only `outcome` and `budget.reconciled` are possible after `run.finalized`
  | "duplicate-id"
  | "secret" // the event contains a known secret: the caller did not hide it before the hash (EVT-4)
  | "idempotency-conflict"; // the key exists with different content

export type AppendResult =
  /** `repeated`: the same events were stored before. Nothing changed. */
  | { ok: true; repeated: boolean }
  | { ok: false; reason: AppendRefusal };

/**
 * The append-only event log. There is no operation to change or delete an event.
 * Each read names the organization: records of a different organization are never visible.
 * An implementation must hide secrets before it stores an event (EVT-4, from M2).
 */
export interface StoragePort {
  /** All events or none. All must be for one run, or all outside runs. */
  append(events: readonly HarnessEvent[]): Promise<AppendResult>;
  /** The events as they were stored, in the order of their sequence numbers. The reader selects the schema version. */
  readRun(orgId: string, runId: string): Promise<readonly unknown[]>;
  /** The run IDs of the organization, in the order of their first event. */
  listRuns(orgId: string): Promise<readonly string[]>;
  /** Events with organization scope, and with the scope of the team if there is a team. In the order of storage. */
  readShared(orgId: string, teamId?: string): Promise<readonly unknown[]>;
}
