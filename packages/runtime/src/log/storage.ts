// @req EVT-1, EVT-4, EVT-5, EVT-8, ORG-1
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  type AppendRefusal, type AppendResult, type HarnessEvent, type StoragePort, canonicalJson, eventFormat, isPermittedAfterFinalized,
} from "@harness/contracts";
import { LogFileError, checkVersion, explain, openLogDatabase } from "./database.ts";
import type { Redactor } from "./redaction.ts";

/** Stops the transaction. Nothing of the append is stored. */
class Refused extends Error {
  readonly reason: AppendRefusal;
  constructor(reason: AppendRefusal) {
    super(reason);
    this.reason = reason;
  }
}

interface Row { readonly event: HarnessEvent; readonly text: string }

/**
 * The event log in one SQLite file. Each method blocks this process until the disk has the data, or for 5 seconds if a
 * different process has the lock. An error of `append` before COMMIT means that nothing was stored. After an error of
 * COMMIT itself, the caller must read the log: the idempotency key shows if the events are there.
 */
export class SqliteStorage implements StoragePort {
  readonly #db: DatabaseSync;
  readonly #file: string;
  readonly #redactor: Redactor;
  readonly #sql: Record<"key" | "id" | "last" | "finalized" | "insert" | "run" | "runs" | "shared", StatementSync>;

  /** `db` comes from `openLogDatabase`. Use `openStorage`. */
  constructor(db: DatabaseSync, file: string, redactor: Redactor) {
    this.#db = db;
    this.#file = file;
    this.#redactor = redactor;
    this.#sql = {
      key: db.prepare("SELECT body FROM events WHERE org_id = ? AND ifnull(run_id, '') = ? AND idempotency_key = ?"),
      id: db.prepare("SELECT 1 FROM events WHERE org_id = ? AND event_id = ?"),
      last: db.prepare("SELECT max(seq) AS seq FROM events WHERE org_id = ? AND run_id = ?"),
      finalized: db.prepare("SELECT 1 FROM events WHERE org_id = ? AND run_id = ? AND type = 'run.finalized'"),
      insert: db.prepare("INSERT INTO events (org_id, team_id, run_id, seq, event_id, idempotency_key, type, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
      run: db.prepare("SELECT body FROM events WHERE org_id = ? AND run_id = ? ORDER BY seq"),
      runs: db.prepare("SELECT run_id FROM events WHERE org_id = ? AND run_id IS NOT NULL AND seq = 1 ORDER BY position"),
      shared: db.prepare("SELECT body FROM events WHERE org_id = ? AND run_id IS NULL AND (team_id IS NULL OR team_id = ?) ORDER BY position"),
    };
  }

  /** The calls of `node:sqlite` have no promise. An error must be a rejection, as the port says. */
  #promise<T>(next: () => T): Promise<T> {
    return new Promise((done, fail) => {
      try {
        done(next());
      } catch (e) {
        fail(explain(e, this.#file));
      }
    });
  }

  append(events: readonly HarnessEvent[]): Promise<AppendResult> {
    return this.#promise(() => {
      try {
        return this.#append(this.#examine(events));
      } catch (e) {
        if (e instanceof Refused) return { ok: false, reason: e.reason };
        throw e;
      }
    });
  }

  /** All that needs no lock. The text is a copy, so a later change by the caller has no effect. */
  #examine(events: readonly HarnessEvent[]): Row[] {
    const rows = events.map((e): Row => {
      try {
        const text = canonicalJson(e);
        return { event: eventFormat.write(JSON.parse(text)), text };
      } catch {
        throw new Refused("invalid");
      }
    });
    const scopeOf = ({ event: { envelope: v } }: Row) => JSON.stringify([v.org_id, v.scope === "run" ? v.run_id : null]);
    if (new Set(rows.map(scopeOf)).size > 1) throw new Refused("invalid");
    // `RunWriter` hides the secrets. If one is here, a caller went around it, or the redaction failed.
    if (rows.some((r) => this.#redactor.finds(r.event))) throw new Refused("secret");
    return rows;
  }

  #append(rows: readonly Row[]): AppendResult {
    if (rows.length === 0) return { ok: true, repeated: false };
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      // A newer harness can change the file while this process has it open.
      checkVersion(this.#db, this.#file);
      const stored = rows.filter((r) => this.#insert(r)).length;
      this.#db.exec("COMMIT");
      return { ok: true, repeated: stored === 0 };
    } catch (e) {
      // SQLite itself ends the transaction after some errors, for example a full disk.
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw e;
    }
  }

  /** `false`: the same event is stored already. */
  #insert({ event: { envelope: v }, text }: Row): boolean {
    const run = v.scope === "run" ? v : undefined;
    if (v.idempotency_key !== undefined) {
      const before = this.#sql.key.get(v.org_id, run?.run_id ?? "", v.idempotency_key);
      if (before !== undefined) {
        if (before["body"] !== text) throw new Refused("idempotency-conflict");
        return false;
      }
    }
    if (this.#sql.id.get(v.org_id, v.id) !== undefined) throw new Refused("duplicate-id");
    if (run !== undefined) {
      if (!isPermittedAfterFinalized(v.type) && this.#sql.finalized.get(v.org_id, run.run_id) !== undefined) throw new Refused("finalized");
      if (run.seq !== Number(this.#sql.last.get(v.org_id, run.run_id)?.["seq"] ?? 0) + 1) throw new Refused("sequence");
    }
    this.#sql.insert.run(
      v.org_id, v.scope === "organization" ? null : v.team_id, run?.run_id ?? null, run?.seq ?? null, v.id, v.idempotency_key ?? null, v.type, text,
    );
    return true;
  }

  readRun(orgId: string, runId: string): Promise<readonly unknown[]> {
    return this.#promise(() => this.#bodies(this.#sql.run.all(orgId, runId)));
  }

  listRuns(orgId: string): Promise<readonly string[]> {
    return this.#promise(() => this.#sql.runs.all(orgId).map((r) => String(r["run_id"])));
  }

  readShared(orgId: string, teamId?: string): Promise<readonly unknown[]> {
    return this.#promise(() => this.#bodies(this.#sql.shared.all(orgId, teamId ?? null)));
  }

  #bodies(rows: readonly Record<string, unknown>[]): unknown[] {
    return rows.map((r): unknown => {
      try {
        return JSON.parse(String(r["body"]));
      } catch {
        // The error of the parser contains a part of the text.
        throw new LogFileError(`${this.#file} is damaged: an event is not JSON data`);
      }
    });
  }

  close(): void {
    this.#db.close();
  }
}

/** Opens `log.db`. The caller closes it. `redactor` is the one of `EventLog`, so both know the same values. */
export function openStorage(file: string, redactor: Redactor): SqliteStorage {
  const db = openLogDatabase(file);
  try {
    return new SqliteStorage(db, file, redactor);
  } catch (e) {
    db.close();
    throw e;
  }
}
