// Test-side independent truth ledger for the second-hand shop simulator.
// It is fed ONLY from world truth events (never from the shopkeeper report),
// stores every posting, and recomputes balances, inventory, tied capital and
// realized profit from the journal on every snapshot.
import type { ShopEvent } from "../../src/shop/simulator";

export const A = {
  cash: "asset:cash",
  inventory: "asset:inventory",
  pendingReceivable: "asset:pendingReceivable",
  refundPayable: "liability:refundPayable",
  capital: "equity:capital",
  revenue: "income:revenue",
  refunds: "contra:refunds",
  cogs: "expense:cogs",
  scrapLoss: "expense:scrapLoss",
} as const;

export interface Posting {
  seq: number;
  eventId: string;
  eventType: string;
  at: number;
  account: string;
  debit: number;
  credit: number;
  orderId?: string;
  goodsId?: string;
  memo: string;
}

export interface OrderTotals {
  orderId: string;
  goodsId: string;
  offerId: string;
  listingId: string;
  listPrice: number;
  agreedPrice: number;
  revenue: number;
  refunds: number;
  cogs: number;
  profit: number;
  paymentCleared: number;
  refundsSettled: number;
  placedAt: number;
}

export interface InventoryLine {
  units: number;
  cost: number;
}

export interface AccountTotals {
  debit: number;
  credit: number;
}

export interface LedgerSnapshot {
  cash: number;
  inventoryCost: number;
  pendingReceivable: number;
  refundPayable: number;
  capital: number;
  revenue: number;
  refunds: number;
  cogs: number;
  scrapLoss: number;
  realizedProfit: number;
  tiedCapital: number;
  pendingTotal: number;
  assets: number;
  liabilities: number;
  equity: number;
  balanced: boolean;
  inventory: Record<string, InventoryLine>;
  orders: Record<string, OrderTotals>;
  accounts: Record<string, AccountTotals>;
}

function requireCents(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw Error("ledger: invalid " + label);
  return value;
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw Error("ledger: invalid " + label);
  return value;
}

export class TruthLedger {
  readonly journal: Posting[] = [];
  private readonly events: ShopEvent[] = [];

  applyAll(events: ShopEvent[]): void {
    for (const event of events) this.apply(event);
  }

  apply(event: ShopEvent): void {
    if (this.events.some((e) => e.id === event.id)) throw Error("ledger: duplicate event " + event.id);
    if (event.seq !== this.events.length + 1) throw Error("ledger: event sequence gap at " + event.id);
    this.events.push(event);
    const d = event.data;
    switch (event.type) {
      case "capital.opened":
        this.post(event, [
          { account: A.cash, debit: requireCents(d.amount, "capital"), memo: "opening capital" },
          { account: A.capital, credit: requireCents(d.amount, "capital"), memo: "opening capital" },
        ]);
        return;
      case "purchase.paid": {
        const amount = requireCents(d.amount, "purchase amount");
        const goodsId = requireText(d.goodsId, "goodsId");
        this.post(event, [
          { account: A.inventory, debit: amount, goodsId, memo: "acquire " + goodsId },
          { account: A.cash, credit: amount, goodsId, memo: "supplier payment " + goodsId },
        ]);
        this.adjustInventory(goodsId, 1, amount);
        return;
      }
      case "goods.scrapped": {
        const cost = requireCents(d.cost, "scrap cost");
        const goodsId = requireText(d.goodsId, "goodsId");
        this.post(event, [
          { account: A.scrapLoss, debit: cost, goodsId, memo: "scrap loss " + goodsId },
          { account: A.inventory, credit: cost, goodsId, memo: "scrap " + goodsId },
        ]);
        this.adjustInventory(goodsId, -1, -cost);
        return;
      }
      case "order.placed": {
        const orderId = requireText(d.orderId, "orderId");
        const goodsId = requireText(d.goodsId, "goodsId");
        const price = requireCents(d.agreedPrice, "agreedPrice");
        const cost = requireCents(d.cost, "order cost");
        const listPrice = requireCents(d.listPrice, "listPrice");
        this.post(event, [
          { account: A.pendingReceivable, debit: price, orderId, goodsId, memo: "sale on credit " + orderId },
          { account: A.revenue, credit: price, orderId, goodsId, memo: "revenue at agreed price " + orderId },
          { account: A.cogs, debit: cost, orderId, goodsId, memo: "cost of sold goods " + orderId },
          { account: A.inventory, credit: cost, orderId, goodsId, memo: "release inventory " + goodsId },
        ]);
        this.adjustInventory(goodsId, -1, -cost);
        this.ensureOrder(event, orderId, goodsId, listPrice, price);
        this.order(orderId).revenue += price;
        this.order(orderId).cogs += cost;
        return;
      }
      case "payment.cleared": {
        const orderId = requireText(d.orderId, "orderId");
        const amount = requireCents(d.amount, "payment amount");
        this.post(event, [
          { account: A.cash, debit: amount, orderId, memo: "payment cleared " + orderId },
          { account: A.pendingReceivable, credit: amount, orderId, memo: "clear receivable " + orderId },
        ]);
        this.order(orderId).paymentCleared += amount;
        return;
      }
      case "return.accepted": {
        const orderId = requireText(d.orderId, "orderId");
        const goodsId = requireText(d.goodsId, "goodsId");
        if (d.restock !== true) return;
        const cost = requireCents(d.cost, "restock cost");
        this.post(event, [
          { account: A.inventory, debit: cost, orderId, goodsId, memo: "restock " + goodsId },
          { account: A.cogs, credit: cost, orderId, goodsId, memo: "reverse cogs " + orderId },
        ]);
        this.adjustInventory(goodsId, 1, cost);
        this.order(orderId).cogs -= cost;
        return;
      }
      case "refund.pending": {
        const orderId = requireText(d.orderId, "orderId");
        const amount = requireCents(d.amount, "refund amount");
        this.post(event, [
          { account: A.refunds, debit: amount, orderId, goodsId: d.goodsId, memo: "refund " + orderId },
          { account: A.refundPayable, credit: amount, orderId, goodsId: d.goodsId, memo: "refund payable " + orderId },
        ]);
        this.order(orderId).refunds += amount;
        return;
      }
      case "refund.settled": {
        const orderId = requireText(d.orderId, "orderId");
        const amount = requireCents(d.amount, "settled refund amount");
        this.post(event, [
          { account: A.refundPayable, debit: amount, orderId, goodsId: d.goodsId, memo: "settle refund " + orderId },
          { account: A.cash, credit: amount, orderId, goodsId: d.goodsId, memo: "refund paid " + orderId },
        ]);
        this.order(orderId).refundsSettled += amount;
        return;
      }
      default:
        return;
    }
  }

  private orders = new Map<string, OrderTotals>();
  private inventory = new Map<string, InventoryLine>();

  private order(orderId: string): OrderTotals {
    const found = this.orders.get(orderId);
    if (!found) throw Error("ledger: posting for unknown order " + orderId);
    return found;
  }

  private ensureOrder(
    event: ShopEvent,
    orderId: string,
    goodsId: string,
    listPrice: number,
    agreedPrice: number,
  ): void {
    if (this.orders.has(orderId)) throw Error("ledger: duplicate order " + orderId);
    const d = event.data;
    this.orders.set(orderId, {
      orderId,
      goodsId,
      offerId: requireText(d.offerId, "offerId"),
      listingId: requireText(d.listingId, "listingId"),
      listPrice,
      agreedPrice,
      revenue: 0,
      refunds: 0,
      cogs: 0,
      profit: 0,
      paymentCleared: 0,
      refundsSettled: 0,
      placedAt: event.at,
    });
  }

  private adjustInventory(goodsId: string, units: number, cost: number): void {
    const line = this.inventory.get(goodsId) ?? { units: 0, cost: 0 };
    line.units += units;
    line.cost += cost;
    if (line.units < 0) throw Error("ledger: negative inventory for " + goodsId);
    if (line.cost < 0) throw Error("ledger: negative inventory cost for " + goodsId);
    this.inventory.set(goodsId, line);
  }

  private post(
    event: ShopEvent,
    lines: Array<{
      account: string;
      debit?: number;
      credit?: number;
      orderId?: string;
      goodsId?: string;
      memo: string;
    }>,
  ): void {
    let debitSum = 0;
    let creditSum = 0;
    for (const line of lines) {
      const debit = line.debit ?? 0;
      const credit = line.credit ?? 0;
      if (debit < 0 || credit < 0 || (debit === 0 && credit === 0))
        throw Error("ledger: invalid posting amounts");
      debitSum += debit;
      creditSum += credit;
    }
    if (debitSum !== creditSum) throw Error("ledger: unbalanced entry on " + event.id);
    for (const line of lines) {
      this.journal.push({
        seq: this.journal.length + 1,
        eventId: event.id,
        eventType: event.type,
        at: event.at,
        account: line.account,
        debit: line.debit ?? 0,
        credit: line.credit ?? 0,
        ...(line.orderId ? { orderId: line.orderId } : {}),
        ...(line.goodsId ? { goodsId: line.goodsId } : {}),
        memo: line.memo,
      });
    }
  }

  /** Recompute account balances directly from a posting list. */
  static recompute(journal: Posting[]): Record<string, AccountTotals> {
    const accounts: Record<string, AccountTotals> = {};
    for (const p of journal) {
      const row = (accounts[p.account] ??= { debit: 0, credit: 0 });
      row.debit += p.debit;
      row.credit += p.credit;
    }
    return accounts;
  }

  snapshot(): LedgerSnapshot {
    const accounts = TruthLedger.recompute(this.journal);
    const bal = (account: string) => accounts[account] ?? { debit: 0, credit: 0 };
    const debitBal = (account: string) => {
      const row = bal(account);
      return row.debit - row.credit;
    };
    const creditBal = (account: string) => {
      const row = bal(account);
      return row.credit - row.debit;
    };
    const cash = debitBal(A.cash);
    const inventoryCost = debitBal(A.inventory);
    const pendingReceivable = debitBal(A.pendingReceivable);
    const refundPayable = creditBal(A.refundPayable);
    const capital = creditBal(A.capital);
    const revenue = creditBal(A.revenue);
    const refunds = debitBal(A.refunds);
    const cogs = debitBal(A.cogs);
    const scrapLoss = debitBal(A.scrapLoss);
    const realizedProfit = revenue - refunds - cogs - scrapLoss;
    const assets = cash + inventoryCost + pendingReceivable;
    const liabilities = refundPayable;
    const equity = capital + realizedProfit;
    const orders: Record<string, OrderTotals> = {};
    for (const [id, o] of this.orders)
      orders[id] = { ...o, profit: o.revenue - o.refunds - o.cogs };
    const inventory: Record<string, InventoryLine> = {};
    for (const [id, line] of this.inventory) inventory[id] = { ...line };
    return {
      cash,
      inventoryCost,
      pendingReceivable,
      refundPayable,
      capital,
      revenue,
      refunds,
      cogs,
      scrapLoss,
      realizedProfit,
      tiedCapital: inventoryCost + pendingReceivable,
      pendingTotal: pendingReceivable + refundPayable,
      assets,
      liabilities,
      equity,
      balanced: assets - liabilities === equity,
      inventory,
      orders,
      accounts,
    };
  }
}
