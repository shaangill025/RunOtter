// @req GW-2, GW-3, GW-7, GW-8, GW-9, GW-10, GW-11
import { type MicroUsd, callCost, fromStored } from "../formats/money.ts";
import type { Payload, TokenUse } from "../schemas/events.ts";
import type { ModelAlias } from "../schemas/models.ts";

/** Prices for one million tokens. The three kinds of input do not overlap. */
export interface TokenPrices {
  readonly fresh: MicroUsd;
  readonly "cache-write": MicroUsd;
  readonly "cache-read": MicroUsd;
  readonly output: MicroUsd;
}
export interface ModelPrice extends TokenPrices {
  /** The prices of the full call, if its input has this number of tokens or more. */
  readonly long_input?: { readonly from_tokens: number; readonly prices: TokenPrices };
}

export interface PriceList {
  readonly version: string;
  readonly models: Readonly<Record<string, ModelPrice>>;
}

/** The prices of the file have the stored form of an amount. */
export function modelPrice(alias: Pick<ModelAlias, "prices" | "long_input">): ModelPrice {
  const read = (p: ModelAlias["prices"]): TokenPrices => ({
    fresh: fromStored(p.fresh), "cache-write": fromStored(p["cache-write"]), "cache-read": fromStored(p["cache-read"]), output: fromStored(p.output),
  });
  const { long_input: long } = alias;
  return { ...read(alias.prices), ...(long === undefined ? {} : { long_input: { from_tokens: long.from_tokens, prices: read(long.prices) } }) };
}

const highest = (all: readonly [MicroUsd, ...MicroUsd[]]): MicroUsd => all.reduce((a, b) => (b > a ? b : a));

/**
 * The maximum cost of a call: all input at the highest input price, and all output at the output price.
 * `maxInputTokens` must be exact or an upper limit. The real input can be shorter, so the usual prices count too.
 */
export function maximumCost(price: ModelPrice, maxInputTokens: number, maxOutputTokens: number): MicroUsd {
  const { long_input: long } = price;
  const lists = long !== undefined && maxInputTokens >= long.from_tokens ? ([price, long.prices] as const) : ([price] as const);
  const costs = lists.map((p) => callCost([
    { units: maxInputTokens, pricePerMillion: highest([p.fresh, p["cache-write"], p["cache-read"]]) },
    { units: maxOutputTokens, pricePerMillion: p.output },
  ]));
  return highest(costs as [MicroUsd, ...MicroUsd[]]);
}

/** `reasoning` is a part of `output` and has no price of its own. */
export function actualCost(price: ModelPrice, use: TokenUse): MicroUsd {
  const input = use.fresh + use["cache-write"] + use["cache-read"];
  const p = price.long_input !== undefined && input >= price.long_input.from_tokens ? price.long_input.prices : price;
  return callCost([
    { units: use.fresh, pricePerMillion: p.fresh },
    { units: use["cache-write"], pricePerMillion: p["cache-write"] },
    { units: use["cache-read"], pricePerMillion: p["cache-read"] },
    { units: use.output, pricePerMillion: p.output },
  ]);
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
