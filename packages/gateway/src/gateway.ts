// @req GW-1, GW-2, GW-3, GW-6, GW-8, GW-9, GW-10, GW-11, RUN-13, POL-17
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type BudgetEvent, type CallEnd, type GatewayConfig, type GatewayNotice, type GatewayPort, type MicroUsd, MoneyError, type ReserveRequest, type Revocation, type RunAccess,
  type TokenUse, maximumCost, modelPrice, toStored,
} from "@harness/contracts";
import { type BlockCause, Ledger, type Reservation } from "./ledger.ts";
import { InputLimit } from "./request/input-limit.ts";
import { type CallServices, type OpenRun, handleCall } from "./server.ts";
import { correctionOf, endOfCall, endOfLostCall } from "./settlement.ts";

export interface GatewayOptions {
  /** The file `budget.db`, the same for all processes of the person. */
  readonly ledger_file: string;
  /** Gives the provider key for the name in the alias. The gateway asks for it at each call and does not keep it. */
  readonly credential: (name: string) => string;
  /** The default is 12 hours. After this, the run control must open the run again. */
  readonly key_life_ms?: number;
  /** The longest time with no byte from the provider. The default is 10 minutes. */
  readonly idle_ms?: number;
  /** The log of the process. The default is the standard error output. */
  readonly note?: (text: string) => void;
}

/** The log refused an end that it must have. The run cannot be complete, so this is not silent. */
export class JournalError extends Error {
  override readonly name = "JournalError";
}

interface LiveRun extends OpenRun { readonly access: RunAccess; readonly revocations: Revocation[]; readonly opening: string; /** The blocks that the run control knows. */ readonly told: Set<string> }
/** `openRun` operates now. A revocation of this time is for the run that it makes. */
interface Opening { readonly run_id: string; readonly revocations: Revocation[] }
interface LiveCall { readonly stop: AbortController; readonly done: Promise<void> }

const no = <R extends string>(reason: R) => ({ ok: false as const, reason });
const yes = <T>(event: T) => ({ ok: true as const, event });
const keyHash = (key: string) => createHash("sha256").update(key).digest("hex");
const keyOf = (id: string, part: "reserved" | "end" | "reconciled" | "call") => `${id}-${part}`;
const HOUR = 3_600_000;

/** The gateway of the local profile: an HTTP server in the process of `harness run`, with one ledger file for all processes. */
export class LocalGateway implements GatewayPort {
  readonly #config: GatewayConfig;
  readonly #options: GatewayOptions;
  readonly #ledger: Ledger;
  readonly #runs = new Map<string, LiveRun>();
  readonly #openings = new Set<Opening>();
  readonly #calls = new Set<LiveCall>();
  readonly #note: (text: string) => void;
  #server: Server | undefined;

  constructor(config: GatewayConfig, options: GatewayOptions) {
    this.#config = config;
    this.#options = options;
    this.#note = options.note ?? ((text) => { console.error(`gateway: ${text}`); });
    this.#ledger = new Ledger(options.ledger_file);
  }

  async start(): Promise<{ base_url: string }> {
    if (this.#server === undefined) {
      const services: CallServices = {
        config: this.#config, ledger: this, credential: this.#options.credential, note: this.#note, idle_ms: this.#options.idle_ms ?? HOUR / 6,
        runOfKey: (key) => this.#runOfKey(key),
        blockModel: (id) => {
          const r = this.#ledger.block(id, "different-model");
          if (r !== undefined) this.#notifyBlock(r, "different-model");
        },
        recordCall: async (runId, payload) => {
          const event: BudgetEvent = { type: "model.call", payload };
          if ((await this.#config.journal.append(runId, event, keyOf(payload.reservation_id, "call"))) !== "stored") this.#note(`the event log refused model.call for ${payload.call_id}`);
        },
      };
      const server = createServer((request, response) => {
        const stop = new AbortController();
        // Also after a normal end, and then it has no effect.
        response.once("close", () => { stop.abort(); });
        const call: LiveCall = { stop, done: handleCall(services, request, response, stop.signal).finally(() => { this.#calls.delete(call); }) };
        this.#calls.add(call);
      });
      this.#server = server;
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }
    return { base_url: `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}` };
  }

  /** A call that operates now stops, and its full reservation is settled. */
  async stop(): Promise<void> {
    const server = this.#server;
    if (server === undefined) return;
    this.#server = undefined;
    const closed = new Promise((done) => { server.close(done); });
    const calls = [...this.#calls];
    for (const c of calls) c.stop.abort();
    // A client that did not send its full request would keep its call open.
    server.closeAllConnections();
    await Promise.all(calls.map((c) => c.done));
    await closed;
  }

  /** Stops the server and closes the ledger file. After this, no operation is possible. */
  async dispose(): Promise<void> {
    await this.stop();
    this.#ledger.close();
  }

  #runOfKey(key: string): OpenRun | undefined {
    const hash = keyHash(key);
    const id = this.#ledger.runOfKey(hash, this.#config.now());
    const run = id === undefined ? undefined : this.#runs.get(id);
    return run?.opening === hash ? run : undefined;
  }

  async openRun(access: RunAccess): Promise<{ run_key: string }> {
    const { run_id } = access;
    const opening: Opening = { run_id, revocations: [] };
    this.#openings.add(opening);
    try {
      await this.closeRun(run_id);
      return this.#makeRun(access, opening.revocations);
    } finally {
      this.#openings.delete(opening);
    }
  }

  #makeRun(access: RunAccess, late: readonly Revocation[]): { run_key: string } {
    const run_key = `run-${randomBytes(32).toString("base64url")}`;
    const opening = keyHash(run_key);
    this.#ledger.openRun(access.run_id, opening, this.#config.now() + (this.#options.key_life_ms ?? 12 * HOUR));
    this.#runs.set(access.run_id, { run_id: access.run_id, server_tools: access.server_tools, input: new InputLimit(), access, revocations: [...access.revocations, ...late], opening, told: new Set() });
    return { run_key };
  }

  revoke(runId: string, revocation: Revocation): Promise<void> {
    this.#runs.get(runId)?.revocations.push(revocation);
    for (const o of this.#openings) if (o.run_id === runId) o.revocations.push(revocation);
    return Promise.resolve();
  }

  /**
   * The ledger changes first, and only then does this operation read the log. A process that stores its reservation after
   * this read finds the closed reservation in the ledger, and writes the end itself.
   */
  async closeRun(runId: string): Promise<void> {
    this.#runs.delete(runId);
    this.#ledger.closeRun(runId, endOfLostCall);
    await this.#completeLog(runId, this.#ledger.ofRun(runId));
  }

  /** Appends each end and correction that the ledger has and the log does not have. It never appends a reservation. */
  async #completeLog(runId: string, reservations: readonly Reservation[]): Promise<void> {
    const closed = reservations.filter((r) => r.end !== undefined);
    if (closed.length === 0) return;
    const reserved = new Set<string>();
    const ended = new Set<string>();
    const corrected = new Set<string>();
    for (const e of await this.#config.journal.read(runId)) {
      if (e.type === "budget.reserved") reserved.add(e.payload.reservation_id);
      else if (e.type === "budget.settled" || e.type === "budget.released") ended.add(e.payload.reservation_id);
      else if (e.type === "budget.reconciled") corrected.add(e.payload.settled_event_id);
    }
    for (const { id, end, correction } of closed) {
      if (end === undefined || !reserved.has(id)) continue;
      if (!ended.has(id)) await this.#append(runId, end, keyOf(id, "end"));
      if (correction !== undefined && !corrected.has(correction.payload.settled_event_id)) await this.#append(runId, correction, keyOf(id, "reconciled"));
    }
  }

  async #append(runId: string, event: BudgetEvent, key: string): Promise<void> {
    if ((await this.#config.journal.append(runId, event, key)) !== "stored") throw new JournalError(`the event log of the run ${runId} refused ${event.type}`);
  }

  #notify(notice: GatewayNotice): boolean {
    try {
      this.#config.notify(notice);
      return true;
    } catch {
      this.#note(`the run control did not accept the notice ${notice.type}`);
      return false;
    }
  }

  /** One notice for each run, alias, and cause. A run that this process does not have open gets each one. */
  #notifyBlock({ run_id, model_alias }: Pick<Reservation, "run_id" | "model_alias">, cause: BlockCause | undefined): void {
    if (cause === undefined) return;
    const told = this.#runs.get(run_id)?.told;
    const key = `${cause} ${model_alias}`;
    if (told?.has(key) !== true && this.#notify({ type: "model-blocked", run_id, model_alias, cause })) told?.add(key);
  }

  async reserve(request: ReserveRequest): ReturnType<GatewayPort["reserve"]> {
    const { run_id, call_id, model_alias } = request;
    const run = this.#runs.get(run_id);
    if (run === undefined) return no("unknown-run");
    const { aliases, price_list_version } = this.#config.models;
    const alias = Object.hasOwn(aliases, model_alias) ? aliases[model_alias] : undefined;
    if (alias === undefined) return no("unknown-model");
    const removed = run.revocations.some(({ effect: e }) => (e.type === "remove-model" && e.model === model_alias) || (e.type === "remove-key" && e.key_id === alias.credential));
    if (removed || !run.access.models.includes(model_alias)) return no("model-not-permitted");
    if (!(request.max_output_tokens > 0) || request.max_output_tokens > alias.max_output_tokens) return no("out-of-range");
    let amount: MicroUsd;
    try {
      amount = maximumCost(modelPrice(alias), request.max_input_tokens, request.max_output_tokens);
    } catch (e) {
      if (e instanceof MoneyError) return no("out-of-range");
      throw e;
    }
    const id = `res-${randomUUID()}`;
    const refused = this.#ledger.reserve({ id, run_id, opening: run.opening, person_id: run.access.person_id, call_id, model_alias, alias, price_list_version, amount }, run.access, this.#config.now);
    if (refused === "run-limit" || refused === "daily-limit") this.#notify({ type: "limit", run_id, limit: refused === "run-limit" ? "cost" : "daily_cost" });
    // An earlier run or a different process can have the cause, and this run must also record it.
    if (refused === "model-blocked") this.#notifyBlock(request, this.#ledger.causeOfBlock(model_alias, alias));
    if (refused !== undefined) return no(refused);

    const event = { reservation_id: id, call_id, amount_microusd: toStored(amount), price_list_version };
    let stored: "stored" | "refused" | "not-known";
    try {
      stored = await this.#config.journal.append(run_id, { type: "budget.reserved", payload: event }, keyOf(id, "reserved"));
    } catch {
      stored = "not-known";
    }
    // Nothing was sent, so this is a release.
    if (stored !== "stored") this.#ledger.end(id, endOfLostCall);
    const now = this.#ledger.get(id);
    if (now?.state === "reserved") return yes(event);
    // A different process ended the reservation before its event was in the log, or nobody knows if the event is there.
    if (stored !== "refused" && now !== undefined) await this.#completeLog(run_id, [now]);
    return no(stored === "stored" ? "unknown-reservation" : "log-refused");
  }

  async beginSend(reservationId: string): Promise<boolean> {
    if (this.#ledger.beginSend(reservationId)) return true;
    const r = this.#ledger.get(reservationId);
    if (r !== undefined) await this.#completeLog(r.run_id, [r]);
    return false;
  }

  async close(reservationId: string, end: CallEnd): ReturnType<GatewayPort["close"]> {
    const closed = this.#ledger.end(reservationId, (r) => endOfCall(r, end, this.#config.models));
    if (closed === undefined) return no("unknown-reservation");
    const { reservation: r, change } = closed;
    this.#notifyBlock(r, change.block);
    await this.#append(r.run_id, change.event, keyOf(r.id, "end"));
    return yes(change.event.payload);
  }

  async reconcile(reservationId: string, settledEventId: string, use: TokenUse): ReturnType<GatewayPort["reconcile"]> {
    const before = this.#ledger.get(reservationId);
    if (before === undefined) return no("unknown-reservation");
    // The cost depends only on fields that never change.
    const change = correctionOf(before, settledEventId, use);
    if (change === undefined) return no("out-of-range");
    const corrected = this.#ledger.correct(reservationId, () => change);
    if (corrected === undefined) return no("unknown-reservation");
    this.#notifyBlock(before, change.block);
    if ((await this.#config.journal.append(before.run_id, change.event, keyOf(before.id, "reconciled"))) !== "stored") {
      this.#ledger.removeCorrection(before.id);
      return no("unknown-reservation");
    }
    return yes(change.event.payload);
  }

  openReservations(runId: string) {
    return Promise.resolve(this.#ledger.ofRun(runId).filter((r) => r.state !== "closed").map((r) => ({ reservation_id: r.id, call_id: r.call_id, amount: r.amount })));
  }
}
