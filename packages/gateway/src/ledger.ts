// @req GW-2, GW-3, GW-9, GW-10
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { type BudgetEvent, type MicroUsd, type ModelAlias, microUsd } from "@harness/contracts";
import { GatewayFileError } from "./errors.ts";
import { assertPrivate } from "./models.ts";

const VERSION = 1n;
const WAIT_MS = 10_000;

const TABLES = `
  CREATE TABLE runs (run_id TEXT PRIMARY KEY, key_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL) STRICT;
  CREATE TABLE reservations (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, opening TEXT NOT NULL, person_id TEXT NOT NULL, day TEXT NOT NULL, call_id TEXT NOT NULL,
    model_alias TEXT NOT NULL, alias TEXT NOT NULL, price_list_version TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount >= 0),
    held INTEGER NOT NULL CHECK (held >= 0),
    state TEXT NOT NULL CHECK (state IN ('reserved', 'sending', 'closed')),
    end_event TEXT, correction TEXT,
    CHECK ((state = 'closed') = (end_event IS NOT NULL)), CHECK (state = 'closed' OR held = amount)
  ) STRICT;
  CREATE INDEX by_run ON reservations (run_id);
  CREATE INDEX by_day ON reservations (person_id, day);
  CREATE TABLE blocked (model_alias TEXT NOT NULL, alias TEXT NOT NULL, cause TEXT NOT NULL, run_id TEXT NOT NULL, PRIMARY KEY (model_alias, alias)) STRICT;
`;

export type EndEvent = Extract<BudgetEvent, { type: "budget.settled" | "budget.released" }>;
export type Correction = Extract<BudgetEvent, { type: "budget.reconciled" }>;
export type BlockCause = "different-model" | "cost-above-reservation";

export interface NewReservation {
  readonly id: string;
  readonly run_id: string;
  /** The hash of the run key: a new opening of the run has a different one. */
  readonly opening: string;
  readonly person_id: string;
  readonly call_id: string;
  readonly model_alias: string;
  /** The configuration of the alias. The cost of this call always uses these prices, also after a change of the file. */
  readonly alias: ModelAlias;
  readonly price_list_version: string;
  readonly amount: MicroUsd;
}

export interface Reservation extends NewReservation {
  readonly day: string;
  readonly state: "reserved" | "sending" | "closed";
  readonly end?: EndEvent;
  readonly correction?: Correction;
}

export interface Limits { readonly run_limit: MicroUsd; readonly daily_limit: MicroUsd }
export type ReserveRefusal = "unknown-run" | "model-blocked" | "recovery-necessary" | "run-limit" | "daily-limit";

/** What a change writes. `cost` is the amount that stays used. */
export interface Change<E> { readonly event: E; readonly cost: MicroUsd; readonly block?: BlockCause }

type Row = Record<string, SQLInputValue>;

function read(row: Row): Reservation {
  const json = (name: string): unknown => (typeof row[name] === "string" ? JSON.parse(row[name]) : undefined);
  const { held: _, end_event, correction, ...rest } = row;
  return {
    ...rest, amount: microUsd(row["amount"] as bigint), alias: json("alias"),
    ...(end_event === null ? {} : { end: json("end_event") }), ...(correction === null ? {} : { correction: json("correction") }),
  } as unknown as Reservation;
}

/**
 * The folder must exist. A new file has no permission for other users. A file that exists is never opened here: to close
 * it would release the locks that a different connection of this process has on it, and SQLite could then damage the file.
 */
function open(file: string): DatabaseSync {
  if (lstatSync(file, { throwIfNoEntry: false }) === undefined) {
    try {
      closeSync(openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600));
    } catch (e) {
      // A different process made the file at the same time.
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  const stat = lstatSync(file);
  if (!stat.isFile()) throw new GatewayFileError(`${file} is not a file`);
  assertPrivate(file, stat);
  return new DatabaseSync(file, { timeout: WAIT_MS });
}

/**
 * The file `budget.db`. All processes of the person use it, so each rule about a limit is one transaction with a write lock.
 * It knows no log and no network. A person with access to this computer can change the file: the ledger does not prevent it.
 */
export class Ledger {
  readonly #db: DatabaseSync;

  constructor(file: string) {
    this.#db = open(file);
    try {
      this.#prepare(file);
    } catch (e) {
      this.#db.close();
      throw e;
    }
  }

  #prepare(file: string): void {
    const version = () => this.#one("PRAGMA user_version")?.["user_version"] as bigint;
    const examine = () => {
      if (version() > VERSION) throw new GatewayFileError(`${file} is from a newer version of the harness`);
    };
    examine();
    // The change to WAL does not always wait for the lock of a different process that opens the file now.
    for (const end = Date.now() + WAIT_MS; ;) {
      try {
        this.#db.exec("PRAGMA journal_mode = WAL");
        break;
      } catch (e) {
        if (Date.now() > end || !(e instanceof Error) || !e.message.includes("locked")) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    // A lost `sending` would release the money of a call that was sent, so each change must be on the disk.
    this.#db.exec("PRAGMA synchronous = FULL; PRAGMA fullfsync = ON");
    if (version() === VERSION) return;
    this.#change(() => {
      examine();
      if (version() === 0n) this.#db.exec(`${TABLES} PRAGMA user_version = ${VERSION}`);
    });
  }

  close(): void {
    this.#db.close();
  }

  #all(sql: string, ...values: SQLInputValue[]): Row[] {
    const s = this.#db.prepare(sql);
    s.setReadBigInts(true);
    return s.all(...values);
  }

  #one(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.#all(sql, ...values)[0];
  }

  #run(sql: string, ...values: SQLInputValue[]): boolean {
    return this.#db.prepare(sql).run(...values).changes !== 0;
  }

  /** The write lock comes first, so nothing that `f` reads can change before its end. */
  #change<T>(f: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = f();
      this.#db.exec("COMMIT");
      return result;
    } catch (e) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw e;
    }
  }

  /** The keys of earlier openings of the run are not valid any more. */
  openRun(runId: string, keyHash: string, expiresAt: number): void {
    this.#change(() => this.#run("INSERT OR REPLACE INTO runs VALUES (?, ?, ?)", runId, keyHash, expiresAt));
  }

  runOfKey(keyHash: string, now: number): string | undefined {
    return this.#one("SELECT run_id FROM runs WHERE key_hash = ? AND expires_at > ?", keyHash, now)?.["run_id"] as string | undefined;
  }

  /** Two sums of 32 bits: the sum of SQLite stops with an error above 64 bits. */
  #held(where: string, ...values: string[]): bigint {
    const r = this.#one(`SELECT COALESCE(SUM(held >> 32), 0) AS high, COALESCE(SUM(held & 4294967295), 0) AS low FROM reservations WHERE ${where}`, ...values);
    return ((r?.["high"] as bigint) << 32n) + (r?.["low"] as bigint);
  }

  reserve(r: NewReservation, { run_limit, daily_limit }: Limits, now: () => number): ReserveRefusal | undefined {
    return this.#change(() => {
      if (this.#one("SELECT 1 FROM runs WHERE run_id = ? AND key_hash = ?", r.run_id, r.opening) === undefined) return "unknown-run";
      const alias = JSON.stringify(r.alias);
      if (this.#one("SELECT 1 FROM blocked WHERE model_alias = ? AND alias = ?", r.model_alias, alias) !== undefined) return "model-blocked";
      if (this.#one("SELECT 1 FROM reservations WHERE run_id = ? AND opening <> ? AND state <> 'closed'", r.run_id, r.opening) !== undefined) return "recovery-necessary";
      // The UTC day, after the wait for the lock.
      const day = new Date(now()).toISOString().slice(0, 10);
      if (this.#held("run_id = ?", r.run_id) + r.amount > run_limit) return "run-limit";
      if (this.#held("person_id = ? AND day = ?", r.person_id, day) + r.amount > daily_limit) return "daily-limit";
      this.#run(
        `INSERT INTO reservations (id, run_id, opening, person_id, day, call_id, model_alias, alias, price_list_version, amount, held, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved')`,
        r.id, r.run_id, r.opening, r.person_id, day, r.call_id, r.model_alias, alias, r.price_list_version, r.amount, r.amount,
      );
      return undefined;
    });
  }

  /** After this, the call was perhaps sent. */
  beginSend(id: string): boolean {
    return this.#change(() => this.#run("UPDATE reservations SET state = 'sending' WHERE id = ? AND state = 'reserved'", id));
  }

  get(id: string): Reservation | undefined {
    const row = this.#one("SELECT * FROM reservations WHERE id = ?", id);
    return row && read(row);
  }

  ofRun(runId: string): Reservation[] {
    return this.#all("SELECT * FROM reservations WHERE run_id = ? ORDER BY rowid", runId).map(read);
  }

  #block(r: Reservation, cause: BlockCause | undefined): void {
    if (cause !== undefined) this.#run("INSERT OR IGNORE INTO blocked VALUES (?, ?, ?, ?)", r.model_alias, JSON.stringify(r.alias), cause, r.run_id);
  }

  /** Separate from the money: also for a reservation that has its end. Gives the reservation. */
  block(id: string, cause: BlockCause): Reservation | undefined {
    return this.#change(() => {
      const r = this.get(id);
      if (r !== undefined) this.#block(r, cause);
      return r;
    });
  }

  causeOfBlock(modelAlias: string, alias: ModelAlias): BlockCause | undefined {
    return this.#one("SELECT cause FROM blocked WHERE model_alias = ? AND alias = ?", modelAlias, JSON.stringify(alias))?.["cause"] as BlockCause | undefined;
  }

  /** One end for each reservation: the first one stays. `undefined`: there is no open reservation with this ID. */
  end(id: string, decide: (r: Reservation) => Change<EndEvent>): { reservation: Reservation; change: Change<EndEvent> } | undefined {
    return this.#change(() => {
      const r = this.get(id);
      if (r === undefined || r.state === "closed") return undefined;
      const change = decide(r);
      this.#run("UPDATE reservations SET state = 'closed', held = ?, end_event = ? WHERE id = ?", change.cost, JSON.stringify(change.event), id);
      this.#block(r, change.block);
      return { reservation: r, change };
    });
  }

  /** Only a settlement that is not certain, and only one time. */
  correct(id: string, decide: (r: Reservation) => Change<Correction>): { reservation: Reservation; change: Change<Correction> } | undefined {
    return this.#change(() => {
      const r = this.get(id);
      if (r?.end?.type !== "budget.settled" || r.end.payload.certain || r.correction !== undefined) return undefined;
      const change = decide(r);
      this.#run("UPDATE reservations SET held = ?, correction = ? WHERE id = ?", change.cost, JSON.stringify(change.event), id);
      this.#block(r, change.block);
      return { reservation: r, change };
    });
  }

  /** The log refused the correction, so the full reservation stays used. */
  removeCorrection(id: string): void {
    this.#change(() => this.#run("UPDATE reservations SET held = amount, correction = NULL WHERE id = ?", id));
  }

  /** Makes the key not valid and ends each open reservation, in one step. */
  closeRun(runId: string, decide: (r: Reservation) => Change<EndEvent>): void {
    this.#change(() => {
      this.#run("DELETE FROM runs WHERE run_id = ?", runId);
      for (const r of this.ofRun(runId)) {
        if (r.state === "closed") continue;
        const { event, cost } = decide(r);
        this.#run("UPDATE reservations SET state = 'closed', held = ?, end_event = ? WHERE id = ?", cost, JSON.stringify(event), r.id);
      }
    });
  }
}
