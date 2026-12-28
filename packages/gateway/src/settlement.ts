// @req GW-3, GW-8, GW-9
import { type CallEnd, type MicroUsd, type ModelsFile, MoneyError, type TokenUse, ZERO, actualCost, modelPrice, subtractMoney, toStored, zTokenUse } from "@harness/contracts";
import type { Change, Correction, EndEvent, Reservation } from "./ledger.ts";

function release(r: Reservation): Change<EndEvent> {
  return { cost: ZERO, event: { type: "budget.released", payload: { reservation_id: r.id, amount_microusd: toStored(r.amount) } } };
}

function settle(r: Reservation, cost: MicroUsd, certain: boolean): EndEvent {
  return {
    type: "budget.settled",
    payload: {
      reservation_id: r.id, amount_microusd: toStored(cost), certain,
      released_microusd: toStored(cost < r.amount ? subtractMoney(r.amount, cost) : ZERO), price_list_version: r.price_list_version,
    },
  };
}

const settleInFull = (r: Reservation): Change<EndEvent> => ({ cost: r.amount, event: settle(r, r.amount, false) });

/** The rule for a reservation that nobody waits for: `sending` means that the call was perhaps sent. */
export const endOfLostCall = (r: Reservation): Change<EndEvent> => (r.state === "sending" ? settleInFull(r) : release(r));

/** Undefined: the numbers are not a possible use, so the use is not known. */
function costOf(use: TokenUse, prices: readonly Parameters<typeof modelPrice>[0][]): MicroUsd | undefined {
  if (!zTokenUse.safeParse(use).success) return undefined;
  try {
    return prices.map((p) => actualCost(modelPrice(p), use)).reduce((a, b) => (a > b ? a : b), ZERO);
  } catch (e) {
    if (e instanceof MoneyError) return undefined;
    throw e;
  }
}

/** The table of outcomes in docs/m2/plan-isolation.md. */
export function endOfCall(r: Reservation, end: CallEnd, models: ModelsFile): Change<EndEvent> {
  if (end.type === "no-work") return release(r);
  if (end.type === "unknown") return settleInFull(r);
  const different = end.reported_model !== undefined && end.reported_model !== r.alias.snapshot;
  const cost = costOf(end.use, different ? [r.alias, ...Object.values(models.aliases)] : [r.alias]);
  const block = different ? "different-model" as const : cost !== undefined && cost > r.amount ? "cost-above-reservation" as const : undefined;
  return { ...(cost === undefined ? settleInFull(r) : { cost, event: settle(r, cost, true) }), ...(block === undefined ? {} : { block }) };
}

export function correctionOf(r: Reservation, settled_event_id: string, use: TokenUse): Change<Correction> | undefined {
  const cost = costOf(use, [r.alias]);
  if (cost === undefined) return undefined;
  return {
    cost, ...(cost > r.amount ? { block: "cost-above-reservation" as const } : {}),
    event: { type: "budget.reconciled", payload: { settled_event_id, difference_microusd: (cost - r.amount).toString(), price_list_version: r.price_list_version } },
  };
}
