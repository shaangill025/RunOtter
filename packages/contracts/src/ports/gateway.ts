// @req GW-2, GW-3, GW-7, GW-8, GW-9, GW-10, GW-11
import { type MicroUsd, callCost } from "../formats/money.ts";
import type { Payload } from "../schemas/events.ts";

/** Prices for one million units, by kind, for example `fresh`, `cache-read`, and `cache-write` for the input. */
export interface ModelPrice {
  readonly input: Readonly<Record<string, MicroUsd>>;
  readonly output: Readonly<Record<string, MicroUsd>>;
}

export interface TokenUse {
  readonly input: Readonly<Record<string, number>>;
  readonly output: Readonly<Record<string, number>>;
}

export interface PriceList {
  readonly version: string;
  readonly models: Readonly<Record<string, ModelPrice>>;
}

function highest(prices: Readonly<Record<string, MicroUsd>>): MicroUsd {
  const all = Object.values(prices);
  const first = all[0];
  if (first === undefined) throw new Error("a model needs at least one input price and one output price");
  return all.reduce((a, b) => (b > a ? b : a), first);
}

/**
 * The maximum cost of a call: all input at the highest input price, and all output at the highest output price.
 * `maxInputTokens` must be exact or an upper limit.
 */
export function maximumCost(price: ModelPrice, maxInputTokens: number, maxOutputTokens: number): MicroUsd {
  return callCost([
    { units: maxInputTokens, pricePerMillion: highest(price.input) },
    { units: maxOutputTokens, pricePerMillion: highest(price.output) },
  ]);
}

export function actualCost(price: ModelPrice, use: TokenUse): MicroUsd {
  const parts = (units: Readonly<Record<string, number>>, prices: Readonly<Record<string, MicroUsd>>) =>
    Object.entries(units).map(([kind, n]) => {
      const pricePerMillion = prices[kind];
      if (pricePerMillion === undefined) throw new Error(`there is no price for ${kind}`);
      return { units: n, pricePerMillion };
    });
  return callCost([...parts(use.input, price.input), ...parts(use.output, price.output)]);
}

export interface ModelRequest {
  readonly model_alias: string;
  readonly max_output_tokens: number;
  readonly body: unknown;
}

/** Can change a request before it goes to a provider. */
export type RedactionHook = (request: ModelRequest) => ModelRequest | Promise<ModelRequest>;
/** The hook of the local profile. It changes nothing. */
export const emptyRedactionHook: RedactionHook = (request) => request;

export interface GatewayConfig {
  readonly prices: PriceList;
  /** Each alias has exactly one model snapshot (GW-8) and a data label (GW-6). */
  readonly aliases: Readonly<Record<string, { snapshot: string; data_label: string }>>;
  readonly redact: RedactionHook;
}

export interface RunBudget {
  readonly run_id: string;
  readonly person_id: string;
  readonly run_limit: MicroUsd;
  /** The same for all runs of the person. */
  readonly daily_limit: MicroUsd;
}

export interface ReserveRequest {
  readonly run_id: string;
  readonly call_id: string;
  readonly model_alias: string;
  readonly max_input_tokens: number;
  /** Necessary: a call without a maximum has no maximum cost. */
  readonly max_output_tokens: number;
  /** The day of the daily budget, for example `2027-01-04`. The gateway of a fake reads no clock. */
  readonly day: string;
}

export type GatewayRefusal =
  | "unknown-run" | "unknown-model" | "unknown-reservation" | "run-limit" | "daily-limit"
  | "out-of-range" // the amount cannot be represented, or the token numbers are not valid
  | "recovery-necessary"; // open reservations of before a crash

type Result<T> = { ok: true; event: T } | { ok: false; reason: GatewayRefusal };

/** What the gateway knows about a call. `unknown`: for example, an interrupted stream. */
export type CallEnd = { type: "used"; use: TokenUse } | { type: "no-work" } | { type: "unknown" };

/** Each operation gives the payload of the event that the runtime must write. */
export interface GatewayPort {
  /** Each run gets its own key. Provider keys stay in the gateway. */
  openRun(budget: RunBudget): Promise<{ run_key: string }>;
  /** Atomic: parallel calls together do not go above a limit. */
  reserve(request: ReserveRequest): Promise<Result<Payload<"budget.reserved">>>;
  /** Settles or releases one reservation, one time. */
  close(reservationId: string, end: CallEnd): Promise<Result<Payload<"budget.settled"> | Payload<"budget.released">>>;
  /** Corrects a settlement that was not certain. */
  reconcile(reservationId: string, settledEventId: string, use: TokenUse): Promise<Result<Payload<"budget.reconciled">>>;
  openReservations(runId: string): Promise<readonly { reservation_id: string; call_id: string; amount: MicroUsd }[]>;
}
