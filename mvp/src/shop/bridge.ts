// Bridge offline shop simulator events into Neo Blackboard facts and
// contract-v2 business outcomes (isolated offline regression only; never
// mixed with real trading ledgers or external channels).
import type { Board } from "../board";
import type { Actor, ContractsV2 } from "../contracts-v2";
import type { Fact } from "../types";
import type { ShopEvent } from "./simulator";

export const SHOP_TOPIC = "shop";

export interface TruthOrderOutcome {
  orderId: string;
  revenue: number;
  refunds: number;
  cogs: number;
  profit: number;
  paymentCleared: number;
  refundsSettled: number;
}

export interface SettleShopOrderInput {
  project: string;
  org: string;
  actor: Actor;
  action: string;
  currency?: string;
  evidence?: string;
}

export function registerShopRecorder(board: Board, author = "shopworld"): void {
  board.register({ agent: author, read: [SHOP_TOPIC], publish: [SHOP_TOPIC] });
}

export function publishShopEvents(board: Board, author: string, events: ShopEvent[]): Fact[] {
  return events.map((event) =>
    board.publish(
      author,
      {
        topic: SHOP_TOPIC,
        type: event.type,
        summary: JSON.stringify({ eventId: event.id, seq: event.seq, at: event.at, data: event.data }),
      },
      event.id,
    ),
  );
}

/**
 * Settle an accepted contract-v2 business action using independent truth-ledger
 * order totals (net revenue = revenue - refunds, cost = cogs).
 */
export function settleShopOrderOutcome(
  contracts: ContractsV2,
  input: SettleShopOrderInput,
  order: TruthOrderOutcome,
) {
  const netRevenue = order.revenue - order.refunds;
  if (netRevenue - order.cogs !== order.profit) {
    throw Error("truth order profit mismatch for " + order.orderId);
  }
  const evidence =
    input.evidence ??
    JSON.stringify({
      source: "truth-ledger",
      orderId: order.orderId,
      revenue: order.revenue,
      refunds: order.refunds,
      netRevenue,
      cogs: order.cogs,
      profit: order.profit,
      paymentCleared: order.paymentCleared,
      refundsSettled: order.refundsSettled,
    });
  return contracts.settle({
    v: 2,
    project: input.project,
    org: input.org,
    actor: input.actor,
    action: input.action,
    revenue: netRevenue,
    cost: order.cogs,
    currency: input.currency ?? "CNY",
    evidence,
  });
}
