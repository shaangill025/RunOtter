// @req GW-1, GW-2, GW-3, GW-7, GW-8, GW-9, GW-10, GW-11, RUN-13
import { type MicroUsd, callCost, fromStored } from "../formats/money.ts";
import type { Payload, TokenUse } from "../schemas/events.ts";
import type { ModelAlias, ModelFormat, ModelsFile } from "../schemas/models.ts";
import type { Revocation, ServerTool } from "../schemas/policy.ts";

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

/** `limit`: the run stops with `limit_reached`. `model-blocked`: no run can use the alias until a person examines it. */
export type GatewayNotice =
  | { readonly type: "limit"; readonly run_id: string; readonly limit: "cost" | "daily_cost" }
  | { readonly type: "model-blocked"; readonly run_id: string; readonly model_alias: string; readonly cause: "different-model" | "cost-above-reservation" };

/** The HTTP paths of the gateway, one for each format. The server of a provider has the same ones. */
export const MODEL_PATHS = { "anthropic-messages": "/v1/messages", "openai-responses": "/v1/responses" } as const satisfies Record<ModelFormat, string>;
/** The run key is at the place where a client of the format puts its provider key: `x-api-key: <key>` or `authorization: Bearer <key>`. */
export const RUN_KEY_HEADERS = { "anthropic-messages": "x-api-key", "openai-responses": "authorization" } as const satisfies Record<ModelFormat, string>;
/** A decimal number for `supplied_context_tokens` of `model.call` (CTX-5). The gateway removes it before the call goes to the provider. */
export const CONTEXT_TOKENS_HEADER = "x-harness-context-tokens";

export interface GatewayConfig {
  /** Each alias has exactly one model snapshot (GW-8) and a data label (GW-6). */
  readonly models: ModelsFile;
  readonly redact: RedactionHook;
  readonly journal: BudgetJournal;
  /** For the run control. A refused call has only an HTTP answer, and the run control does not see it. */
  readonly notify: (notice: GatewayNotice) => void;
  /** Milliseconds. The gateway sets the day of the daily budget, and not the caller. */
  readonly now: () => number;
}

export type BudgetEvent = {
  [T in "budget.reserved" | "budget.settled" | "budget.released" | "budget.reconciled" | "model.call"]: { readonly type: T; readonly payload: Payload<T> };
}["budget.reserved" | "budget.settled" | "budget.released" | "budget.reconciled" | "model.call"];

/** The event log, as the gateway sees it. The gateway does not know the log itself. */
export interface BudgetJournal {
  /** The budget events of one run, in their order. */
  read(runId: string): Promise<readonly BudgetEvent[]>;
  /**
   * Durable when it returns. The same key and event have one effect. `refused`: the run is in an end state (then only
   * the end of a reservation is possible), or the event is not possible.
   */
  append(runId: string, event: BudgetEvent, idempotencyKey: string): Promise<"stored" | "refused">;
}

export interface RunAccess {
  readonly run_id: string;
  readonly person_id: string;
  readonly run_limit: MicroUsd;
  /** The same for all runs of the person. */
  readonly daily_limit: MicroUsd;
  /** From the policy snapshot. No other alias and no other tool is possible (GW-5, GW-6). */
  readonly models: readonly string[];
  readonly server_tools: readonly ServerTool[];
  readonly revocations: readonly Revocation[];
}

export interface ReserveRequest {
  readonly run_id: string;
  readonly call_id: string;
  readonly model_alias: string;
  readonly max_input_tokens: number;
  /** Necessary: a call without a maximum has no maximum cost. The server adds the maximum of the alias (GW-11). */
  readonly max_output_tokens: number;
}

export type GatewayRefusal =
  | "unknown-run" | "unknown-model" | "unknown-reservation" | "run-limit" | "daily-limit"
  | "model-not-permitted" // the snapshot does not name the alias, or a revocation removed it or its key
  | "out-of-range" // the amount cannot be represented, or the token numbers are not valid
  | "model-blocked" // an earlier call had a different model or a cost above its reservation
  | "log-refused" // the log did not store the reservation, so nothing is sent
  | "recovery-necessary"; // open reservations of before a crash

type Result<T> = { ok: true; event: T } | { ok: false; reason: GatewayRefusal };

/**
 * What the gateway knows about a call. `unknown`: for example, an interrupted stream. If `reported_model` is not the
 * snapshot of the alias, the highest price applies.
 */
export type CallEnd = { type: "used"; use: TokenUse; reported_model?: string } | { type: "no-work" } | { type: "unknown" };

/**
 * The ledger of the gateway. Only its HTTP server uses these operations. Each one changes the ledger, and then appends
 * its event to the journal. Exception: `beginSend` has no event.
 */
export interface BudgetLedger {
  /**
   * Atomic: parallel calls together do not go above a limit. If a different process closes the reservation before its
   * event is in the log, this operation appends the end also, and refuses.
   */
  reserve(request: ReserveRequest): Promise<Result<Payload<"budget.reserved">>>;
  /** Immediately before the call goes to the provider. `false`: the reservation is closed, so nothing can be sent. */
  beginSend(reservationId: string): Promise<boolean>;
  /** Settles or releases one reservation, one time. A cost above the reservation is settled in full and blocks the alias. */
  close(reservationId: string, end: CallEnd): Promise<Result<Payload<"budget.settled"> | Payload<"budget.released">>>;
  /** Corrects a settlement that was not certain. A cost above the reservation blocks the alias, as in `close`. */
  reconcile(reservationId: string, settledEventId: string, use: TokenUse): Promise<Result<Payload<"budget.reconciled">>>;
  openReservations(runId: string): Promise<readonly { reservation_id: string; call_id: string; amount: MicroUsd }[]>;
}

export interface GatewayPort extends BudgetLedger {
  /** Starts the local server. */
  start(): Promise<{ readonly base_url: string }>;
  stop(): Promise<void>;
  /**
   * Each run gets its own key. Provider keys stay in the gateway. First it ends each reservation of before a crash (GW-10).
   * The caller has the lock of the run, so none of them can operate now.
   */
  openRun(access: RunAccess): Promise<{ run_key: string }>;
  /** For the next call of an open run. A call that operates now ends normally. */
  revoke(runId: string, revocation: Revocation): Promise<void>;
  /**
   * Ends each open reservation of the run and makes its key not valid. It can be repeated. A process that did not open
   * the run can use it, with no server. It never appends an absent `budget.reserved`: then nothing was sent.
   */
  closeRun(runId: string): Promise<void>;
}
