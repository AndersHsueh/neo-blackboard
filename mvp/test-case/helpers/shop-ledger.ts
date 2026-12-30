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
  /** Violations of per-order reconciliation rules, naming the order and the rule. */
  reasons: string[];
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

  private readonly applyErrors: string[] = [];

  apply(input: ShopEvent): void {
    const event = structuredClone(input);
    if (this.events.some((e) => e.id === event.id)) throw Error("ledger: duplicate event " + event.id);
    if (event.seq !== this.events.length + 1) throw Error("ledger: event sequence gap at " + event.id);
    this.events.push(event);
    const journalLength = this.journal.length;
    const orders = structuredClone(this.orders);
    const inventory = structuredClone(this.inventory);
    try {
      if (event.type === "order.placed" && this.isDuplicateSale(event))
        throw Error("同一件商品不能重复成交，或同一订单 id 重复");
      this.record(event);
    } catch (error) {
      // Keep the evidence, discard partial postings, and report the violation in snapshot().
      this.journal.length = journalLength;
      this.orders = orders;
      this.inventory = inventory;
      const orderId = event.data?.orderId ?? "unknown";
      this.applyErrors.push(
        `order ${orderId}: ${event.type} (${event.id}) 记账失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private isDuplicateSale(event: ShopEvent): boolean {
    const d = event.data ?? {};
    if (this.orders.has(d.orderId)) return true;
    let sold = false;
    for (const e of this.events) {
      if (e === event) break;
      if (e.type === "order.placed" && e.data.goodsId === d.goodsId) sold = true;
      if (e.type === "return.accepted" && e.data.goodsId === d.goodsId && e.data.restock === true) {
        const order = this.orders.get(e.data.orderId);
        if (order && order.goodsId === d.goodsId) sold = false;
      }
    }
    return sold;
  }

  private record(event: ShopEvent): void {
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
    const reasons = [...this.applyErrors, ...auditOrders(this.events, this.journal)];
    if (assets - liabilities !== equity)
      reasons.push(`ledger: 资产 − 负债（${assets - liabilities}）≠ 权益（${equity}）`);
    if (cash < 0) reasons.push(`ledger: 现金不能为负（${cash}）`);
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
      balanced: reasons.length === 0,
      reasons: [...new Set(reasons)],
      inventory,
      orders,
      accounts,
    };
  }
}

interface AuditedOrder {
  id: string;
  goodsId: string;
  price: number;
  paid: number;
  paymentCount: number;
  approved: number;
  settled: number;
  returned: boolean;
}

/** Independent per-order audit. Does not read the shopkeeper's self-reported figures. */
function auditOrders(events: ShopEvent[], journal: Posting[]): string[] {
  const reasons: string[] = [];
  const fail = (orderId: unknown, rule: string) =>
    reasons.push(`order ${String(orderId ?? "unknown")}: ${rule}`);
  const prior = new Map<string, ShopEvent>();
  const orders = new Map<string, AuditedOrder>();
  const soldGoods = new Map<string, { orderId: string; sold: boolean; returnedAt: number }>();
  const usedListings = new Set<string>();
  const requests = new Map<string, ShopEvent>();
  const approvedRefunds = new Map<string, { orderId: string; amount: number; settled: number; id: string }>();

  let cash = 0;
  for (const event of events) {
    const d = event.data ?? {};
    const id: string = d.orderId;

    if (event.type === "capital.opened" || event.type === "payment.cleared") cash += d.amount;
    if (event.type === "purchase.paid" || event.type === "refund.settled") cash -= d.amount;
    if (cash < 0) fail(id ?? d.goodsId ?? "unknown", `现金不能为负（${event.id}, ${cash}）`);

    if (event.type === "order.placed") {
      const ancestors: ShopEvent[] = [];
      const seen = new Set<string>();
      const stack = Array.isArray(event.causes) ? [...event.causes] : [];
      while (stack.length) {
        const cause = stack.pop()!;
        if (seen.has(cause)) continue;
        seen.add(cause);
        const found = prior.get(cause);
        if (!found) {
          fail(id, `成交必须通过 causes 追溯到已存在的挂牌：原因事件 ${cause} 不存在或不在成交之前`);
          continue;
        }
        ancestors.push(found);
        if (Array.isArray(found.causes)) stack.push(...found.causes);
      }
      const listing = ancestors.find(
        (e) =>
          e.type === "listing.published" &&
          e.data.listingId === d.listingId &&
          e.data.goodsId === d.goodsId,
      );
      if (!listing)
        fail(id, `成交必须通过 causes 追溯到已存在的挂牌：未找到商品 ${d.goodsId} 的挂牌 ${d.listingId}`);
      else if (listing.data.price !== d.listPrice)
        fail(id, `成交记录的挂牌价 ${d.listPrice} 与挂牌 ${d.listingId} 的价格 ${listing.data.price} 不符`);

      const offers = ancestors.filter((e) => e.type === "offer.received");
      for (const offer of offers) {
        if (
          offer.data.offerId !== d.offerId ||
          offer.data.listingId !== d.listingId ||
          offer.data.goodsId !== d.goodsId ||
          offer.data.customerId !== d.customerId ||
          offer.data.price !== d.agreedPrice
        )
          fail(id, `成交内容必须与客户出价一致：出价 ${offer.data.offerId} 与成交价或商品不符`);
      }
      if (!offers.length) fail(id, "成交必须通过 causes 追溯到客户出价");

      const goods = soldGoods.get(d.goodsId);
      if (orders.has(id)) fail(id, "同一订单 id 不能重复成交");
      if (goods?.sold)
        fail(id, `同一件商品不能重复成交：商品 ${d.goodsId} 已由订单 ${goods.orderId} 售出且未退回`);
      if (usedListings.has(d.listingId))
        fail(id, `同一件商品不能重复成交：挂牌 ${d.listingId} 已成交过`);
      if (goods && !goods.sold && listing && listing.seq <= goods.returnedAt)
        fail(id, `同一件商品退回后必须重新挂牌才能再次成交：商品 ${d.goodsId}`);

      if (!orders.has(id)) {
        orders.set(id, {
          id,
          goodsId: d.goodsId,
          price: d.agreedPrice,
          paid: 0,
          paymentCount: 0,
          approved: 0,
          settled: 0,
          returned: false,
        });
        soldGoods.set(d.goodsId, { orderId: id, sold: true, returnedAt: 0 });
        usedListings.add(d.listingId);
      }
    } else if (
      [
        "payment.pending",
        "payment.cleared",
        "refund.requested",
        "refund.pending",
        "refund.settled",
        "return.accepted",
      ].includes(event.type)
    ) {
      const o = orders.get(id);
      if (!o) {
        fail(id, `${event.type} 必须对应已存在的订单（${event.id}）`);
      } else {
        if (d.goodsId !== undefined && d.goodsId !== o.goodsId)
          fail(id, `${event.type} 的商品 ${d.goodsId} 与订单商品 ${o.goodsId} 不符`);

        switch (event.type) {
          case "payment.pending":
            if (d.amount !== o.price)
              fail(id, `待收款金额 ${d.amount} 必须等于成交价 ${o.price}`);
            break;
          case "payment.cleared": {
            o.paid += d.amount;
            o.paymentCount++;
            // Check at the time of collection. A refund issued after full payment
            // does not make the earlier payment invalid.
            const limit = o.price - o.settled;
            if (o.paid > limit)
              fail(id, `累计收款 ${o.paid} ≤ 成交价 ${o.price} − 已结算退款 ${o.settled} 不成立`);
            if (d.amount !== o.price)
              fail(id, `收款金额 ${d.amount} 必须等于成交价 ${o.price}`);
            if (o.paymentCount > 1) fail(id, "同一订单不能重复收款");
            break;
          }
          case "refund.requested":
            if (requests.has(d.refundId)) fail(id, `退款申请 ${d.refundId} 重复`);
            else requests.set(d.refundId, event);
            break;
          case "return.accepted": {
            if (o.returned) fail(id, "同一订单不能重复退货");
            o.returned = true;
            if (d.restock === true) {
              const goods = soldGoods.get(o.goodsId);
              if (goods && goods.orderId === id)
                soldGoods.set(o.goodsId, { orderId: id, sold: false, returnedAt: event.seq });
              else fail(id, "退货必须对应商品当前的成交订单");
            }
            break;
          }
          case "refund.pending": {
            const causes = (Array.isArray(event.causes) ? event.causes : [])
              .map((c) => prior.get(c))
              .filter((e): e is ShopEvent => e !== undefined);
            if (d.kind === "full") {
              const returned = causes.find(
                (e) => e.type === "return.accepted" && e.data.orderId === id,
              );
              if (!returned) fail(id, `退货退款 ${d.refundId} 必须对应已接受的退货`);
              else if (d.amount !== o.price - o.approved)
                fail(
                  id,
                  `退货退款金额 ${d.amount} 必须等于成交价减去此前已批准退款 ${o.price - o.approved}`,
                );
            } else {
              const request = requests.get(d.refundId);
              if (!request || request.data.orderId !== id)
                fail(id, `待退款 ${d.refundId} 必须对应本订单已存在的退款申请`);
              else if (d.amount !== request.data.amount)
                fail(id, `待退款金额 ${d.amount} 必须等于申请退款金额 ${request.data.amount}`);
            }
            if (approvedRefunds.has(d.refundId)) fail(id, `退款 ${d.refundId} 不能重复批准`);
            else
              approvedRefunds.set(d.refundId, {
                orderId: id,
                amount: d.amount,
                settled: 0,
                id: event.id,
              });
            o.approved += d.amount;
            if (o.approved > o.price)
              fail(id, `refund.pending 累计 ${o.approved} ≤ 成交价 ${o.price} 不成立`);
            break;
          }
          case "refund.settled": {
            o.settled += d.amount;
            if (o.settled > o.approved)
              fail(id, `refund.settled 累计 ${o.settled} ≤ refund.pending 累计 ${o.approved} 不成立`);
            const refund = approvedRefunds.get(d.refundId);
            if (!refund || refund.orderId !== id) {
              fail(id, `已结算退款 ${d.refundId} 必须对应本订单已存在的 refund.pending`);
            } else {
              refund.settled += d.amount;
              if (refund.settled > refund.amount)
                fail(
                  id,
                  `退款 ${d.refundId} 的 refund.settled 累计 ${refund.settled} ≤ 该笔 refund.pending ${refund.amount} 不成立`,
                );
              if (d.amount !== refund.amount)
                fail(id, `退款结算金额 ${d.amount} 必须等于批准金额 ${refund.amount}`);
            }
            break;
          }
        }
      }
    }
    prior.set(event.id, event);
  }

  const posted = new Map<string, Record<string, number>>();
  for (const p of journal) {
    if (!p.orderId) continue;
    let row = posted.get(p.orderId);
    if (!row) {
      row = {};
      posted.set(p.orderId, row);
    }
    row[p.account] = (row[p.account] ?? 0) + p.debit - p.credit;
    if (p.eventType === "payment.cleared" && p.account === A.cash)
      row.paid = (row.paid ?? 0) + p.debit;
    if (p.eventType === "refund.settled" && p.account === A.cash)
      row.refunded = (row.refunded ?? 0) + p.credit;
  }

  for (const o of orders.values()) {
    const row = posted.get(o.id) ?? {};
    const receivable = row[A.pendingReceivable] ?? 0;
    const payable = -(row[A.refundPayable] ?? 0) || 0;
    const net = (row[A.cash] ?? 0);
    const expectedReceivable = o.paymentCount > 0 ? 0 : o.price;
    const expectedPayable = o.approved - o.settled;

    if ((row.paid ?? 0) !== o.paid || (row.refunded ?? 0) !== o.settled)
      fail(o.id, "期末资金流水与该订单的收款、退款事件不一致");
    if (receivable !== expectedReceivable)
      fail(o.id, `期末应收 ${receivable} 与收款状态不符，应为 ${expectedReceivable}`);
    if (payable !== expectedPayable || payable < 0)
      fail(o.id, `期末应付退款 ${payable} 与退款状态不符，应为 ${expectedPayable}`);
    // Net cash + outstanding receivable - outstanding refund payable = net revenue.
    const netRevenue = o.price - o.approved;
    if (net + receivable - payable !== netRevenue)
      fail(
        o.id,
        `期末收款 − 已结算退款（${net}）与应收 ${receivable}、应付退款 ${payable} 不一致，应为净收入 ${netRevenue} − 应收 + 应付退款`,
      );
  }

  const sumRows = (account: string) => {
    let total = 0;
    for (const row of posted.values()) total += row[account] ?? 0;
    return total;
  };
  for (const account of [A.pendingReceivable, A.refundPayable]) {
    const total = journal
      .filter((p) => p.account === account)
      .reduce((n, p) => n + p.debit - p.credit, 0);
    if (total !== sumRows(account))
      reasons.push(`ledger: ${account} 存在未关联订单的分录`);
  }
  return reasons;
}
