import {
  type CallEnd, type GatewayConfig, type GatewayPort, type MicroUsd, MoneyError, type ReserveRequest, type RunBudget,
  type TokenUse, ZERO, actualCost, addMoney, maximumCost, microUsd, subtractMoney, toStored,
} from "../../src/index.ts";

interface Reservation extends ReserveRequest {
  id: string;
  amount: MicroUsd;
  beforeCrash: boolean;
}

const no = <R extends string>(reason: R) => Promise.resolve({ ok: false as const, reason });
const yes = <T>(event: T) => Promise.resolve({ ok: true as const, event });

/** A gateway with no provider and no network. Each operation is one step, so it is atomic. */
export class FakeGateway implements GatewayPort {
  readonly #config: GatewayConfig;
  readonly #runs = new Map<string, RunBudget>();
  readonly #open = new Map<string, Reservation>();
  readonly #uncertain = new Map<string, Reservation>();
  readonly #spent = new Map<string, MicroUsd>();
  #next = 1;

  constructor(config: GatewayConfig) {
    this.#config = config;
  }

  crash(): void {
    for (const r of this.#open.values()) r.beforeCrash = true;
  }

  openRun(budget: RunBudget): Promise<{ run_key: string }> {
    this.#runs.set(budget.run_id, budget);
    return Promise.resolve({ run_key: `fake-key-${budget.run_id}-${this.#next++}` });
  }

  #keys(r: ReserveRequest, budget: RunBudget): { run: string; day: string } {
    return { run: `run ${r.run_id}`, day: `day ${budget.person_id} ${r.day}` };
  }

  #budget(runId: string): RunBudget {
    const b = this.#runs.get(runId);
    if (b === undefined) throw new Error("a reservation has no run");
    return b;
  }

  #committed(key: "run" | "day", name: string): MicroUsd {
    let sum = this.#spent.get(name) ?? ZERO;
    for (const r of this.#open.values()) if (this.#keys(r, this.#budget(r.run_id))[key] === name) sum = addMoney(sum, r.amount);
    return sum;
  }

  reserve(request: ReserveRequest): ReturnType<GatewayPort["reserve"]> {
    const budget = this.#runs.get(request.run_id);
    if (budget === undefined) return no("unknown-run");
    const alias = this.#config.aliases[request.model_alias];
    const price = alias && this.#config.prices.models[alias.snapshot];
    if (price === undefined) return no("unknown-model");
    if ([...this.#open.values()].some((r) => r.run_id === request.run_id && r.beforeCrash)) return no("recovery-necessary");
    if (!(request.max_output_tokens > 0)) return no("out-of-range");
    let amount: MicroUsd;
    let run: MicroUsd;
    let day: MicroUsd;
    const keys = this.#keys(request, budget);
    try {
      amount = maximumCost(price, request.max_input_tokens, request.max_output_tokens);
      run = addMoney(this.#committed("run", keys.run), amount);
      day = addMoney(this.#committed("day", keys.day), amount);
    } catch (e) {
      if (e instanceof MoneyError) return no("out-of-range");
      throw e;
    }
    if (run > budget.run_limit) return no("run-limit");
    if (day > budget.daily_limit) return no("daily-limit");
    const id = `res-${this.#next++}`;
    this.#open.set(id, { ...request, id, amount, beforeCrash: false });
    return yes({ reservation_id: id, call_id: request.call_id, amount_microusd: toStored(amount), price_list_version: this.#config.prices.version });
  }

  #cost(r: Reservation, use: TokenUse): MicroUsd {
    const alias = this.#config.aliases[r.model_alias];
    const price = alias && this.#config.prices.models[alias.snapshot];
    if (price === undefined) throw new Error("the reservation has no price");
    return actualCost(price, use);
  }

  #spend(r: Reservation, change: bigint): void {
    const keys = this.#keys(r, this.#budget(r.run_id));
    for (const k of [keys.run, keys.day]) this.#spent.set(k, microUsd((this.#spent.get(k) ?? ZERO) + change));
  }

  close(reservationId: string, end: CallEnd): ReturnType<GatewayPort["close"]> {
    const r = this.#open.get(reservationId);
    if (r === undefined) return no("unknown-reservation");
    this.#open.delete(reservationId);
    if (end.type === "no-work") return yes({ reservation_id: r.id, amount_microusd: toStored(r.amount) });
    const amount = end.type === "used" ? this.#cost(r, end.use) : r.amount;
    this.#spend(r, amount);
    if (end.type === "unknown") this.#uncertain.set(r.id, r);
    return yes({
      reservation_id: r.id,
      amount_microusd: toStored(amount),
      released_microusd: toStored(amount < r.amount ? subtractMoney(r.amount, amount) : ZERO),
      certain: end.type === "used",
      price_list_version: this.#config.prices.version,
    });
  }

  reconcile(reservationId: string, settledEventId: string, use: TokenUse): ReturnType<GatewayPort["reconcile"]> {
    const r = this.#uncertain.get(reservationId);
    if (r === undefined) return no("unknown-reservation");
    this.#uncertain.delete(reservationId);
    const difference = this.#cost(r, use) - r.amount;
    this.#spend(r, difference);
    return yes({ settled_event_id: settledEventId, difference_microusd: difference.toString(), price_list_version: this.#config.prices.version });
  }

  openReservations(runId: string) {
    return Promise.resolve([...this.#open.values()].filter((r) => r.run_id === runId).map((r) => ({ reservation_id: r.id, call_id: r.call_id, amount: r.amount })));
  }
}
