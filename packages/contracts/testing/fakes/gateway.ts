import {
  type BudgetEvent, type CallEnd, type GatewayConfig, type GatewayNotice, type GatewayPort, type MicroUsd, MoneyError, type ModelPrice, type Payload,
  type ReserveRequest, type Revocation, type RunAccess, type TokenUse, ZERO, actualCost, addMoney, maximumCost, microUsd, modelPrice,
  subtractMoney, toStored,
} from "../../src/index.ts";
import type { GatewaySubject } from "../suites/gateway.ts";
import { makeGatewayConfig } from "../samples-gateway.ts";
import { START } from "../samples.ts";
import { FakeBudgetJournal } from "./budget-journal.ts";

type EndEvent = Extract<BudgetEvent, { type: "budget.settled" | "budget.released" }>;
interface Reservation extends ReserveRequest {
  readonly id: string;
  readonly amount: MicroUsd;
  readonly day: string;
  readonly person: string;
  state: "reserved" | "sending" | "closed";
  beforeCrash: boolean;
  /** The end that the ledger decided. The journal can still be without it. */
  end?: EndEvent;
}

/** What stays after a stop of the process: the content of `budget.db`. */
export class FakeLedgerData {
  readonly reservations = new Map<string, Reservation>();
  readonly spent = new Map<string, MicroUsd>();
  readonly uncertain = new Set<string>();
  /** The aliases that a person must examine. */
  readonly blocked = new Set<string>();
  next = 1;
}

const no = <R extends string>(reason: R) => ({ ok: false as const, reason });
const yes = <T>(event: T) => ({ ok: true as const, event });
const keyOf = (id: string, part: "reserved" | "end") => `${id}-${part}`;

/** A gateway with no provider and no network. Each change of the ledger is one step, so it is atomic. */
export class FakeGateway implements GatewayPort {
  readonly #config: GatewayConfig;
  readonly #data: FakeLedgerData;
  readonly #runs = new Map<string, RunAccess & { revocations: Revocation[] }>();
  #started = false;

  constructor(config: GatewayConfig, data = new FakeLedgerData()) {
    this.#config = config;
    this.#data = data;
  }

  start(): Promise<{ base_url: string }> {
    this.#started = true;
    return Promise.resolve({ base_url: "http://127.0.0.1:0" });
  }

  stop(): Promise<void> {
    this.#started = false;
    return Promise.resolve();
  }

  get started(): boolean {
    return this.#started;
  }

  async openRun(access: RunAccess): Promise<{ run_key: string }> {
    await this.#endAll(access.run_id);
    this.#runs.set(access.run_id, { ...access, revocations: [...access.revocations] });
    return { run_key: `fake-key-${access.run_id}-${this.#data.next++}` };
  }

  revoke(runId: string, revocation: Revocation): Promise<void> {
    this.#runs.get(runId)?.revocations.push(revocation);
    return Promise.resolve();
  }

  async closeRun(runId: string): Promise<void> {
    this.#runs.delete(runId);
    await this.#endAll(runId);
  }

  #ofRun(runId: string): Reservation[] {
    return [...this.#data.reservations.values()].filter((r) => r.run_id === runId);
  }

  /** The table of `closeRun`: the ledger first, and then the journal. */
  async #endAll(runId: string): Promise<void> {
    for (const r of this.#ofRun(runId)) {
      if (r.state !== "closed") this.#end(r, { type: r.state === "sending" ? "unknown" : "no-work" });
      const inLog = (await this.#config.journal.read(runId)).some((e) => e.type === "budget.reserved" && e.payload.reservation_id === r.id);
      if (inLog && r.end !== undefined) await this.#config.journal.append(runId, r.end, keyOf(r.id, "end"));
    }
  }

  #committed(key: "run_id" | "day", r: { run_id: string; day: string; person: string }): MicroUsd {
    const name = this.#spentKey(key, r);
    let sum = this.#data.spent.get(name) ?? ZERO;
    for (const o of this.#data.reservations.values()) if (o.state !== "closed" && this.#spentKey(key, o) === name) sum = addMoney(sum, o.amount);
    return sum;
  }

  #spentKey(key: "run_id" | "day", r: { run_id: string; day: string; person: string }): string {
    return key === "run_id" ? `run ${r.run_id}` : `day ${r.person} ${r.day}`;
  }

  #price(alias: string): ModelPrice | undefined {
    const a = this.#config.models.aliases[alias];
    return a && modelPrice(a);
  }

  async reserve(request: ReserveRequest): ReturnType<GatewayPort["reserve"]> {
    const run = this.#runs.get(request.run_id);
    if (run === undefined) return no("unknown-run");
    const alias = this.#config.models.aliases[request.model_alias];
    const price = this.#price(request.model_alias);
    if (alias === undefined || price === undefined) return no("unknown-model");
    const removed = run.revocations.some(({ effect: e }) =>
      (e.type === "remove-model" && e.model === request.model_alias) || (e.type === "remove-key" && e.key_id === alias.credential));
    if (removed || !run.models.includes(request.model_alias)) return no("model-not-permitted");
    if (this.#data.blocked.has(request.model_alias)) return no("model-blocked");
    if (this.#ofRun(request.run_id).some((r) => r.beforeCrash && r.state !== "closed")) return no("recovery-necessary");
    if (!(request.max_output_tokens > 0) || request.max_output_tokens > alias.max_output_tokens) return no("out-of-range");
    const version = this.#config.models.price_list_version;
    const at = { run_id: request.run_id, day: new Date(this.#config.now()).toISOString().slice(0, 10), person: run.person_id };
    let amount: MicroUsd;
    let refused: "run-limit" | "daily-limit" | undefined;
    try {
      amount = maximumCost(price, request.max_input_tokens, request.max_output_tokens);
      if (addMoney(this.#committed("run_id", at), amount) > run.run_limit) refused = "run-limit";
      else if (addMoney(this.#committed("day", at), amount) > run.daily_limit) refused = "daily-limit";
    } catch (e) {
      if (e instanceof MoneyError) return no("out-of-range");
      throw e;
    }
    if (refused !== undefined) {
      this.#config.notify({ type: "limit", run_id: request.run_id, limit: refused === "run-limit" ? "cost" : "daily_cost" });
      return no(refused);
    }
    const id = `res-${this.#data.next++}`;
    const r: Reservation = { ...request, ...at, id, amount, state: "reserved", beforeCrash: false };
    this.#data.reservations.set(id, r);
    const event: Payload<"budget.reserved"> = { reservation_id: id, call_id: request.call_id, amount_microusd: toStored(amount), price_list_version: version };
    if ((await this.#config.journal.append(request.run_id, { type: "budget.reserved", payload: event }, keyOf(id, "reserved"))) !== "stored") {
      if (r.end === undefined) this.#end(r, { type: "no-work" });
      return no("log-refused");
    }
    if (r.end === undefined) return yes(event);
    // A different process closed the reservation before its event was in the log, so it did not append the end.
    await this.#config.journal.append(request.run_id, r.end, keyOf(id, "end"));
    return no("unknown-reservation");
  }

  beginSend(reservationId: string): Promise<boolean> {
    const r = this.#data.reservations.get(reservationId);
    if (r?.state !== "reserved") return Promise.resolve(false);
    r.state = "sending";
    return Promise.resolve(true);
  }

  #cost(r: Reservation, use: TokenUse): MicroUsd {
    const price = this.#price(r.model_alias);
    if (price === undefined) throw new Error("the reservation has no price");
    return actualCost(price, use);
  }

  #block({ run_id, model_alias }: Reservation, cause: "different-model" | "cost-above-reservation"): void {
    this.#data.blocked.add(model_alias);
    this.#config.notify({ type: "model-blocked", run_id, model_alias, cause });
  }

  #highestCost(use: TokenUse): MicroUsd {
    return Object.values(this.#config.models.aliases).map((a) => actualCost(modelPrice(a), use)).reduce((a, b) => (a > b ? a : b), ZERO);
  }

  #spend(r: Reservation, change: bigint): void {
    for (const k of [this.#spentKey("run_id", r), this.#spentKey("day", r)]) this.#data.spent.set(k, microUsd((this.#data.spent.get(k) ?? ZERO) + change));
  }

  #end(r: Reservation, end: CallEnd): EndEvent {
    r.state = "closed";
    if (end.type === "no-work") return (r.end = { type: "budget.released", payload: { reservation_id: r.id, amount_microusd: toStored(r.amount) } });
    const different = end.type === "used" && end.reported_model !== undefined && end.reported_model !== this.#config.models.aliases[r.model_alias]?.snapshot;
    const amount = end.type !== "used" ? r.amount : different ? this.#highestCost(end.use) : this.#cost(r, end.use);
    if (different || amount > r.amount) this.#block(r, different ? "different-model" : "cost-above-reservation");
    this.#spend(r, amount);
    if (end.type === "unknown") this.#data.uncertain.add(r.id);
    return (r.end = {
      type: "budget.settled",
      payload: {
        reservation_id: r.id, amount_microusd: toStored(amount), certain: end.type === "used",
        released_microusd: toStored(amount < r.amount ? subtractMoney(r.amount, amount) : ZERO), price_list_version: this.#config.models.price_list_version,
      },
    });
  }

  async close(reservationId: string, end: CallEnd): ReturnType<GatewayPort["close"]> {
    const r = this.#data.reservations.get(reservationId);
    if (r === undefined || r.state === "closed") return no("unknown-reservation");
    const event = this.#end(r, end);
    await this.#config.journal.append(r.run_id, event, keyOf(r.id, "end"));
    return yes(event.payload);
  }

  async reconcile(reservationId: string, settledEventId: string, use: TokenUse): ReturnType<GatewayPort["reconcile"]> {
    const r = this.#data.reservations.get(reservationId);
    if (r === undefined || !this.#data.uncertain.delete(reservationId)) return no("unknown-reservation");
    const difference = this.#cost(r, use) - r.amount;
    this.#spend(r, difference);
    if (difference > 0n) this.#block(r, "cost-above-reservation");
    const event = { settled_event_id: settledEventId, difference_microusd: difference.toString(), price_list_version: this.#config.models.price_list_version };
    await this.#config.journal.append(r.run_id, { type: "budget.reconciled", payload: event }, `${r.id}-reconciled`);
    return yes(event);
  }

  openReservations(runId: string) {
    return Promise.resolve(this.#ofRun(runId).filter((r) => r.state !== "closed").map((r) => ({ reservation_id: r.id, call_id: r.call_id, amount: r.amount })));
  }
}

export function makeFakeGateway(): GatewaySubject {
  const journal = new FakeBudgetJournal();
  const data = new FakeLedgerData();
  let now = START;
  const notices: GatewayNotice[] = [];
  let before: (() => Promise<void>) | undefined;
  const append: FakeBudgetJournal["append"] = async (runId, event, key) => {
    const f = before;
    before = undefined;
    await f?.();
    return journal.append(runId, event, key);
  };
  const config = { ...makeGatewayConfig({ read: (id) => journal.read(id), append }, () => now), notify: (n: GatewayNotice) => { notices.push(n); } };
  return {
    gateway: new FakeGateway(config, data), journal, notices,
    beforeAppend: (f) => { before = f; },
    nextDay: () => { now += 86_400_000; },
    endRun: (runId) => { journal.endRun(runId); },
    crash: () => { for (const r of data.reservations.values()) r.beforeCrash = true; },
    otherProcess: () => new FakeGateway(config, data),
  };
}
