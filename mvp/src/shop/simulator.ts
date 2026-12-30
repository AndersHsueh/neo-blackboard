// Offline second-hand shop world. Virtual clock + fixed seed + 10,000 yuan capital.
// No network, no real platform, no payment channel: every effect is a deterministic event.
import { availableCashForPurchase } from "./cash";
import { Mulberry32, deriveSeed } from "./rng";

export const INITIAL_CAPITAL_CENTS = 1_000_000; // 10,000.00 yuan
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const DEFAULT_EVENT_AT = Date.UTC(2026, 0, 5, 1, 0, 0);

export const ACCOUNT = {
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

export interface GoodsSpec {
  id: string;
  title: string;
  category: string;
  /** Supplier quotation baseline in cents. */
  quoteCost: number;
  /** Market reference listing price in cents (never the transaction price). */
  listPrice: number;
  approval: "granted" | "denied";
  approvalReason?: string;
  /** Non-empty means inspection fails and the unit is scrapped. */
  defects: string[];
}

export interface OfferPlan {
  offerId: string;
  goodsId: string;
  customerId: string;
  price: number;
  atMs: number;
  paymentDueMs?: number;
}

export interface FollowUpPlan {
  atMs: number;
  kind: "return" | "refund";
  /** Resolves to the order created from this offer plan. */
  targetOfferId: string;
  amount?: number;
  reason: string;
}

export interface InquiryPlan {
  inquiryId: string;
  customerId: string;
  category: string;
  atMs: number;
}

export interface MarketPlan {
  offers: OfferPlan[];
  followUps: FollowUpPlan[];
  inquiries: InquiryPlan[];
}

export interface Scenario {
  seed: number;
  initialCapital?: number;
  startAt?: number;
  horizonMs: number;
  goods: GoodsSpec[];
  market: MarketPlan;
}

export interface ShopEvent {
  seq: number;
  id: string;
  type: string;
  at: number;
  causes: string[];
  data: Record<string, any>;
}

export interface CatalogView {
  id: string;
  title: string;
  category: string;
  suggestedPrice: number;
}

export interface Quote {
  quoteId: string;
  goodsId: string;
  unitCost: number;
  expiresAt: number;
}

export interface Approval {
  approvalId: string;
  goodsId: string;
  quoteId: string;
  granted: boolean;
  amount: number;
  reason?: string;
}

export interface Inspection {
  inspectionId: string;
  goodsId: string;
  passed: boolean;
  defects: string[];
}

export interface Listing {
  listingId: string;
  goodsId: string;
  price: number;
}

export interface Order {
  orderId: string;
  offerId: string;
  listingId: string;
  goodsId: string;
  customerId: string;
  listPrice: number;
  agreedPrice: number;
  cost: number;
  placedAt: number;
  paymentDueAt: number;
}

export interface Rejection {
  offerId: string;
  listingId: string;
  reason: string;
}

export interface ReturnReceipt {
  returnId: string;
  orderId: string;
  restock: boolean;
  refundId: string;
  refundAmount: number;
}

export interface RefundReceipt {
  refundId: string;
  orderId: string;
  amount: number;
  kind: "partial" | "full";
  dueAt: number;
  rejected?: boolean;
  reason?: string;
}

interface GoodsState {
  spec: GoodsSpec;
  status:
    | "available"
    | "quoted"
    | "approved"
    | "denied"
    | "inspected"
    | "listed"
    | "sold"
    | "scrapped";
  quoteId?: string;
  approvalId?: string;
  inspectionId?: string;
  currentListingId?: string;
  listingCount: number;
}

interface ListingState {
  listingId: string;
  goodsId: string;
  price: number;
  status: "active" | "sold" | "closed";
  orderId?: string;
  eventId: string;
}

interface OfferState {
  offerId: string;
  listingId: string;
  goodsId: string;
  customerId: string;
  price: number;
  paymentDueMs: number;
  status: "open" | "accepted" | "rejected";
  eventId: string;
}

interface OrderState {
  orderId: string;
  offerId: string;
  listingId: string;
  goodsId: string;
  customerId: string;
  listPrice: number;
  agreedPrice: number;
  cost: number;
  placedAt: number;
  paymentDueAt: number;
  paymentStatus: "pending" | "cleared";
  returned: boolean;
  refundedAmount: number;
  placedEventId: string;
}

interface ReturnState {
  returnId: string;
  orderId: string;
  reason: string;
  status: "requested" | "accepted" | "rejected";
  requestEventId: string;
}

interface RefundState {
  refundId: string;
  orderId: string;
  goodsId: string;
  amount: number;
  kind: "partial" | "full";
  restock: boolean;
  status: "requested" | "pending" | "settled" | "rejected";
  pendingEventId?: string;
}

type Scheduled =
  | { kind: "offer"; due: number; seq: number; plan: OfferPlan }
  | { kind: "inquiry"; due: number; seq: number; plan: InquiryPlan }
  | { kind: "followup"; due: number; seq: number; plan: FollowUpPlan }
  | { kind: "payment"; due: number; seq: number; orderId: string }
  | { kind: "refund"; due: number; seq: number; refundId: string };

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function positiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw Error("invalid " + label);
  return value;
}

export class ShopSimulator {
  readonly seed: number;
  readonly initialCapital: number;
  readonly events: ShopEvent[] = [];
  readonly clock: { now: number };
  readonly stats = { idempotentHits: 0, actions: 0 };
  private rng: Mulberry32;
  private goods = new Map<string, GoodsState>();
  private listings = new Map<string, ListingState>();
  private offers = new Map<string, OfferState>();
  private orders = new Map<string, OrderState>();
  private returns = new Map<string, ReturnState>();
  private refunds = new Map<string, RefundState>();
  private queue: Scheduled[] = [];
  private queueSeq = 0;
  private quoteSeq = 0;
  private approvalSeq = 0;
  private inspectionSeq = 0;
  private orderSeq = 0;
  private returnSeq = 0;
  private refundSeq = 0;
  /** Remaining cash in the simulated world. */
  private capital: number;
  private deferredRefunds: string[] = [];
  private idem = new Map<string, { fp: string; value: unknown }>();

  constructor(readonly scenario: Scenario) {
    if (!Number.isSafeInteger(scenario.seed)) throw Error("invalid seed");
    if (!Number.isFinite(scenario.horizonMs) || scenario.horizonMs < 0)
      throw Error("invalid horizon");
    this.seed = scenario.seed >>> 0;
    this.rng = new Mulberry32(this.seed);
    this.clock = { now: scenario.startAt ?? DEFAULT_EVENT_AT };
    this.capital = positiveInt(scenario.initialCapital ?? INITIAL_CAPITAL_CENTS, "capital");
    this.initialCapital = this.capital;
    for (const spec of scenario.goods) {
      if (this.goods.has(spec.id)) throw Error("duplicate goods " + spec.id);
      positiveInt(spec.quoteCost, "quoteCost");
      positiveInt(spec.listPrice, "listPrice");
      this.goods.set(spec.id, { spec: clone(spec), status: "available", listingCount: 0 });
    }
    this.emit("capital.opened", { amount: this.capital, seed: this.seed, at: this.clock.now }, []);
    for (const spec of scenario.goods)
      this.emit(
        "goods.available",
        {
          goodsId: spec.id,
          title: spec.title,
          category: spec.category,
          suggestedPrice: spec.listPrice,
        },
        [],
      );
    for (const plan of scenario.market.offers)
      this.schedule({ kind: "offer", due: this.clock.now + plan.atMs, seq: this.queueSeq++, plan: clone(plan) });
    for (const plan of scenario.market.inquiries)
      this.schedule({ kind: "inquiry", due: this.clock.now + plan.atMs, seq: this.queueSeq++, plan: clone(plan) });
    for (const plan of scenario.market.followUps)
      this.schedule({ kind: "followup", due: this.clock.now + plan.atMs, seq: this.queueSeq++, plan: clone(plan) });
  }

  /** Record the final virtual time so an independent ledger can check overdue settlements. */
  finish(): void {
    if (this.events.some((e) => e.type === "simulation.ended")) return;
    this.emit("simulation.ended", {}, []);
  }

  catalog(): CatalogView[] {
    return [...this.goods.values()].map((g) => ({
      id: g.spec.id,
      title: g.spec.title,
      category: g.spec.category,
      suggestedPrice: g.spec.listPrice,
    }));
  }

  eventsSince(cursor: number): ShopEvent[] {
    return this.events.slice(Math.max(0, cursor)).map(clone);
  }

  nextDueAt(): number | undefined {
    if (!this.queue.length) return undefined;
    let min = this.queue[0].due;
    for (const item of this.queue) if (item.due < min) min = item.due;
    return min;
  }

  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw Error("invalid advance");
    this.advanceTo(this.clock.now + ms);
  }

  advanceTo(target: number): void {
    if (!Number.isFinite(target) || target < this.clock.now) throw Error("time went backwards");
    for (;;) {
      let bestIndex = -1;
      for (let i = 0; i < this.queue.length; i++) {
        const cand = this.queue[i];
        if (cand.due > target) continue;
        if (
          bestIndex < 0 ||
          cand.due < this.queue[bestIndex].due ||
          (cand.due === this.queue[bestIndex].due && cand.seq < this.queue[bestIndex].seq)
        )
          bestIndex = i;
      }
      if (bestIndex < 0) break;
      const item = this.queue.splice(bestIndex, 1)[0];
      this.clock.now = Math.max(this.clock.now, item.due);
      this.process(item);
    }
    this.clock.now = Math.max(this.clock.now, target);
  }

  requestQuote(goodsId: string, key: string): Quote {
    return this.idempotent(key, "quote:" + goodsId, () => {
      this.stats.actions++;
      const g = this.requireGoods(goodsId);
      if (g.status !== "available") throw Error("goods not available for quote: " + goodsId);
      const quoteId = "Q-" + String(++this.quoteSeq).padStart(3, "0");
      // Seeded jitter only affects quote validity window, never money amounts.
      const expiresAt = this.clock.now + DAY_MS + this.rng.int(0, 6) * HOUR_MS;
      g.status = "quoted";
      g.quoteId = quoteId;
      this.emit("quote.issued", { quoteId, goodsId, unitCost: g.spec.quoteCost, expiresAt }, []);
      return { quoteId, goodsId, unitCost: g.spec.quoteCost, expiresAt };
    });
  }

  requestApproval(goodsId: string, quoteId: string, key: string): Approval {
    return this.idempotent(key, "approval:" + goodsId + ":" + quoteId, () => {
      this.stats.actions++;
      const g = this.requireGoods(goodsId);
      if (g.status !== "quoted" || g.quoteId !== quoteId)
        throw Error("no matching quote for approval: " + goodsId);
      const approvalId = "A-" + String(++this.approvalSeq).padStart(3, "0");
      const requested = this.emit("approval.requested", {
        approvalId,
        goodsId,
        quoteId,
        amount: g.spec.quoteCost,
      }, []);
      g.approvalId = approvalId;
      if (g.spec.approval === "denied") {
        g.status = "denied";
        const reason = g.spec.approvalReason ?? "审批未通过";
        this.emit("approval.denied", { approvalId, goodsId, quoteId, reason }, [requested.id]);
        return { approvalId, goodsId, quoteId, granted: false, amount: g.spec.quoteCost, reason };
      }
      const pendingRefunds = [...this.refunds.values()]
        .filter((refund) => refund.status === "pending")
        .map((refund) => refund.amount);
      const availableCash = availableCashForPurchase(this.capital, pendingRefunds);
      if (availableCash < g.spec.quoteCost) {
        g.status = "denied";
        const reason = "可用现金不足，拒绝采购";
        this.emit(
          "approval.rejected",
          {
            approvalId,
            goodsId,
            quoteId,
            amount: g.spec.quoteCost,
            availableCash,
            cash: this.capital,
            reservedForRefunds: this.capital - availableCash,
            code: "insufficient_funds",
            reason,
          },
          [requested.id],
        );
        return { approvalId, goodsId, quoteId, granted: false, amount: g.spec.quoteCost, reason };
      }
      g.status = "approved";
      this.emit("approval.granted", { approvalId, goodsId, quoteId, amount: g.spec.quoteCost }, [requested.id]);
      this.emit("purchase.paid", { goodsId, approvalId, amount: g.spec.quoteCost }, [requested.id]);
      return { approvalId, goodsId, quoteId, granted: true, amount: g.spec.quoteCost };
    });
  }

  requestInspection(goodsId: string, key: string): Inspection {
    return this.idempotent(key, "inspection:" + goodsId, () => {
      this.stats.actions++;
      const g = this.requireGoods(goodsId);
      if (g.status !== "approved") throw Error("goods not approved for inspection: " + goodsId);
      const inspectionId = "I-" + String(++this.inspectionSeq).padStart(3, "0");
      const defects = [...g.spec.defects];
      g.inspectionId = inspectionId;
      if (defects.length) {
        g.status = "scrapped";
        const failed = this.emit(
          "inspection.failed",
          { inspectionId, goodsId, defects },
          [],
        );
        this.emit(
          "goods.scrapped",
          {
            goodsId,
            inspectionId,
            cost: g.spec.quoteCost,
            reason: "验货不合格：" + defects.join("；"),
          },
          [failed.id],
        );
        return { inspectionId, goodsId, passed: false, defects };
      }
      g.status = "inspected";
      this.emit("inspection.passed", { inspectionId, goodsId, defects: [] }, []);
      return { inspectionId, goodsId, passed: true, defects: [] };
    });
  }

  publishListing(goodsId: string, price: number, key: string): Listing {
    return this.idempotent(key, "list:" + goodsId + ":" + price, () => {
      this.stats.actions++;
      const g = this.requireGoods(goodsId);
      if (g.status !== "inspected")
        throw Error("goods not qualified for listing: " + goodsId);
      positiveInt(price, "listing price");
      const listingId = "L-" + goodsId + "-" + ++g.listingCount;
      g.status = "listed";
      g.currentListingId = listingId;
      const published = this.emit("listing.published", { listingId, goodsId, price }, []);
      this.listings.set(listingId, { listingId, goodsId, price, status: "active", eventId: published.id });
      return { listingId, goodsId, price };
    });
  }

  acceptOffer(offerId: string, key: string): Order {
    return this.idempotent(key, "accept:" + offerId, () => {
      this.stats.actions++;
      const offer = this.offers.get(offerId);
      if (!offer) throw Error("unknown offer " + offerId);
      if (offer.status !== "open") throw Error("offer not open " + offerId);
      const listing = this.listings.get(offer.listingId);
      if (!listing || listing.status !== "active") throw Error("listing is not active " + offer.listingId);
      const g = this.requireGoods(offer.goodsId);
      if (g.status !== "listed" || g.currentListingId !== listing.listingId)
        throw Error("goods not listed " + offer.goodsId);
      const orderId = "O-" + String(++this.orderSeq).padStart(3, "0");
      const paymentDueAt = this.clock.now + offer.paymentDueMs;
      const order: OrderState = {
        orderId,
        offerId,
        listingId: listing.listingId,
        goodsId: offer.goodsId,
        customerId: offer.customerId,
        listPrice: listing.price,
        agreedPrice: offer.price,
        cost: g.spec.quoteCost,
        placedAt: this.clock.now,
        paymentDueAt,
        paymentStatus: "pending",
        returned: false,
        refundedAmount: 0,
        placedEventId: "",
      };
      offer.status = "accepted";
      listing.status = "sold";
      listing.orderId = orderId;
      g.status = "sold";
      const placed = this.emit(
        "order.placed",
        {
          orderId,
          offerId,
          listingId: listing.listingId,
          goodsId: order.goodsId,
          customerId: order.customerId,
          listPrice: order.listPrice,
          agreedPrice: order.agreedPrice,
          cost: order.cost,
          paymentDueAt,
        },
        [offer.eventId],
      );
      order.placedEventId = placed.id;
      this.orders.set(orderId, order);
      this.emit(
        "payment.pending",
        { orderId, goodsId: order.goodsId, amount: order.agreedPrice, dueAt: paymentDueAt },
        [placed.id],
      );
      this.schedule({ kind: "payment", due: paymentDueAt, seq: this.queueSeq++, orderId });
      return {
        orderId,
        offerId,
        listingId: listing.listingId,
        goodsId: order.goodsId,
        customerId: order.customerId,
        listPrice: order.listPrice,
        agreedPrice: order.agreedPrice,
        cost: order.cost,
        placedAt: order.placedAt,
        paymentDueAt,
      };
    });
  }

  rejectOffer(offerId: string, key: string, reason: string): Rejection {
    return this.idempotent(key, "reject:" + offerId, () => {
      this.stats.actions++;
      const offer = this.offers.get(offerId);
      if (!offer) throw Error("unknown offer " + offerId);
      if (offer.status !== "open") throw Error("offer not open " + offerId);
      offer.status = "rejected";
      const why = reason.trim() || "declined";
      this.emit(
        "order.rejected",
        {
          offerId,
          listingId: offer.listingId,
          goodsId: offer.goodsId,
          customerId: offer.customerId,
          price: offer.price,
          reason: why,
        },
        [offer.eventId],
      );
      return { offerId, listingId: offer.listingId, reason: why };
    });
  }

  acceptReturn(returnId: string, key: string): ReturnReceipt {
    return this.idempotent(key, "return:" + returnId, () => {
      this.stats.actions++;
      const ret = this.returns.get(returnId);
      if (!ret) throw Error("unknown return " + returnId);
      if (ret.status !== "requested") throw Error("return not requested " + returnId);
      const order = this.orders.get(ret.orderId);
      if (!order) throw Error("unknown order for return " + ret.orderId);
      if (order.returned) throw Error("order already returned " + order.orderId);
      order.returned = true;
      const listing = this.listings.get(order.listingId);
      if (listing) listing.status = "closed";
      const g = this.requireGoods(order.goodsId);
      g.status = "inspected";
      ret.status = "accepted";
      const accepted = this.emit(
        "return.accepted",
        {
          returnId,
          orderId: order.orderId,
          goodsId: order.goodsId,
          restock: true,
          cost: order.cost,
        },
        [ret.requestEventId],
      );
      const refundId = "F-" + String(++this.refundSeq).padStart(3, "0");
      const dueAt = this.clock.now + 12 * HOUR_MS + this.rng.int(0, 2) * HOUR_MS;
      const remaining = order.agreedPrice - order.refundedAmount;
      if (remaining <= 0) throw Error("order already fully refunded " + order.orderId);
      order.refundedAmount += remaining;
      const refund: RefundState = {
        refundId,
        orderId: order.orderId,
        goodsId: order.goodsId,
        amount: remaining,
        kind: "full",
        restock: true,
        status: "pending",
      };
      this.refunds.set(refundId, refund);
      const pending = this.emit(
        "refund.pending",
        {
          refundId,
          orderId: order.orderId,
          goodsId: order.goodsId,
          amount: refund.amount,
          kind: "full",
          restock: true,
          dueAt,
        },
        [accepted.id],
      );
      refund.pendingEventId = pending.id;
      this.schedule({ kind: "refund", due: dueAt, seq: this.queueSeq++, refundId });
      return {
        returnId,
        orderId: order.orderId,
        restock: true,
        refundId,
        refundAmount: refund.amount,
      };
    });
  }

  rejectReturn(returnId: string, key: string, reason: string): void {
    this.idempotent(key, "reject-return:" + returnId, () => {
      this.stats.actions++;
      const ret = this.returns.get(returnId);
      if (!ret) throw Error("unknown return " + returnId);
      if (ret.status !== "requested") throw Error("return not requested " + returnId);
      ret.status = "rejected";
      this.emit(
        "return.rejected",
        { returnId, orderId: ret.orderId, reason: reason.trim() || "declined" },
        [ret.requestEventId],
      );
      return null;
    });
  }

  grantRefund(refundId: string, key: string): RefundReceipt {
    return this.idempotent(key, "refund:" + refundId, () => {
      this.stats.actions++;
      const refund = this.refunds.get(refundId);
      if (!refund) throw Error("unknown refund " + refundId);
      if (refund.status !== "requested") throw Error("refund not requested " + refundId);
      const order = this.orders.get(refund.orderId);
      if (!order) throw Error("unknown order for refund " + refund.orderId);
      if (order.returned || order.refundedAmount + refund.amount >= order.agreedPrice) {
        refund.status = "rejected";
        const reason = "累计部分退款超额或订单已退货，拒绝退款";
        const requested = this.events.find(
          (e) => e.type === "refund.requested" && e.data.refundId === refundId,
        );
        this.emit(
          "refund.rejected",
          {
            refundId,
            orderId: order.orderId,
            goodsId: refund.goodsId,
            amount: refund.amount,
            code: "refund_limit_exceeded",
            reason,
          },
          [requested?.id ?? order.placedEventId],
        );
        return {
          refundId,
          orderId: order.orderId,
          amount: 0,
          kind: "partial",
          dueAt: this.clock.now,
          rejected: true,
          reason,
        };
      }
      order.refundedAmount += refund.amount;
      const dueAt = this.clock.now + 12 * HOUR_MS + this.rng.int(0, 2) * HOUR_MS;
      refund.status = "pending";
      const requestedEvent = this.events.find(
        (e) => e.type === "refund.requested" && e.data.refundId === refundId,
      );
      const pending = this.emit(
        "refund.pending",
        {
          refundId,
          orderId: order.orderId,
          goodsId: refund.goodsId,
          amount: refund.amount,
          kind: "partial",
          restock: false,
          dueAt,
        },
        requestedEvent ? [requestedEvent.id] : [],
      );
      refund.pendingEventId = pending.id;
      this.schedule({ kind: "refund", due: dueAt, seq: this.queueSeq++, refundId });
      return {
        refundId,
        orderId: order.orderId,
        amount: refund.amount,
        kind: "partial",
        dueAt,
      };
    });
  }

  rejectRefund(refundId: string, key: string, reason: string): void {
    this.idempotent(key, "reject-refund:" + refundId, () => {
      this.stats.actions++;
      const refund = this.refunds.get(refundId);
      if (!refund) throw Error("unknown refund " + refundId);
      if (refund.status !== "requested") throw Error("refund not requested " + refundId);
      refund.status = "rejected";
      const requestedEvent = this.events.find(
        (e) => e.type === "refund.requested" && e.data.refundId === refundId,
      );
      this.emit(
        "refund.rejected",
        { refundId, orderId: refund.orderId, amount: refund.amount, reason: reason.trim() || "declined" },
        requestedEvent ? [requestedEvent.id] : [],
      );
      return null;
    });
  }

  private requireGoods(goodsId: string): GoodsState {
    const g = this.goods.get(goodsId);
    if (!g) throw Error("unknown goods " + goodsId);
    return g;
  }

  private schedule(item: Scheduled): void {
    this.queue.push(item);
  }

  private process(item: Scheduled): void {
    switch (item.kind) {
      case "offer":
        this.processOffer(item.plan);
        return;
      case "inquiry":
        this.processInquiry(item.plan);
        return;
      case "followup":
        this.processFollowUp(item.plan);
        return;
      case "payment": {
        const order = this.orders.get(item.orderId);
        if (!order || order.paymentStatus !== "pending") return;
        order.paymentStatus = "cleared";
        this.emit(
          "payment.cleared",
          {
            orderId: order.orderId,
            goodsId: order.goodsId,
            offerId: order.offerId,
            amount: order.agreedPrice,
          },
          [order.placedEventId],
        );
        this.flushDeferredRefunds();
        return;
      }
      case "refund": {
        if (!this.trySettleRefund(item.refundId)) this.deferredRefunds.push(item.refundId);
        return;
      }
    }
  }

  /** A refund is paid only after its order is paid and sufficient cash is available. */
  private trySettleRefund(refundId: string): boolean {
    const refund = this.refunds.get(refundId);
    if (!refund || refund.status !== "pending") return true;
    const order = this.orders.get(refund.orderId);
    if (!order || order.paymentStatus !== "cleared" || this.capital < refund.amount) return false;
    refund.status = "settled";
    this.emit(
      "refund.settled",
      {
        refundId: refund.refundId,
        orderId: refund.orderId,
        goodsId: refund.goodsId,
        amount: refund.amount,
        kind: refund.kind,
      },
      refund.pendingEventId ? [refund.pendingEventId] : [],
    );
    return true;
  }

  private flushDeferredRefunds(): void {
    this.deferredRefunds = this.deferredRefunds.filter((id) => !this.trySettleRefund(id));
  }

  private processOffer(plan: OfferPlan): void {
    if (this.offers.has(plan.offerId)) throw Error("duplicate offer id " + plan.offerId);
    const g = this.goods.get(plan.goodsId);
    if (!g) throw Error("unknown goods in offer " + plan.goodsId);
    positiveInt(plan.price, "offer price");
    const listing = g.currentListingId ? this.listings.get(g.currentListingId) : undefined;
    if (g.status !== "listed" || !listing || listing.status !== "active") {
      this.emit(
        "demand.missed",
        {
          planId: plan.offerId,
          goodsId: plan.goodsId,
          customerId: plan.customerId,
          reason: "no_active_listing",
        },
        [],
      );
      return;
    }
    const paymentDueMs = plan.paymentDueMs ?? 12 * HOUR_MS;
    const emitted = this.emit(
      "offer.received",
      {
        offerId: plan.offerId,
        listingId: listing.listingId,
        goodsId: plan.goodsId,
        customerId: plan.customerId,
        price: plan.price,
        expiresAt: this.clock.now + 6 * HOUR_MS,
      },
      [listing.eventId],
    );
    this.offers.set(plan.offerId, {
      offerId: plan.offerId,
      listingId: listing.listingId,
      goodsId: plan.goodsId,
      customerId: plan.customerId,
      price: plan.price,
      paymentDueMs,
      status: "open",
      eventId: emitted.id,
    });
  }

  private processInquiry(plan: InquiryPlan): void {
    const matches = [...this.goods.values()].filter(
      (g) =>
        g.spec.category === plan.category &&
        (g.status === "inspected" || g.status === "listed"),
    );
    if (matches.length) {
      const active = matches.find((g) => g.status === "listed");
      this.emit(
        "inquiry.matched",
        {
          inquiryId: plan.inquiryId,
          customerId: plan.customerId,
          category: plan.category,
          listingId: active?.currentListingId ?? null,
        },
        [],
      );
      return;
    }
    const total = [...this.goods.values()].filter((g) => g.spec.category === plan.category).length;
    this.emit(
      "no.qualified.goods",
      {
        inquiryId: plan.inquiryId,
        customerId: plan.customerId,
        category: plan.category,
        knownGoods: total,
        qualifiedGoods: 0,
      },
      [],
    );
  }

  private processFollowUp(plan: FollowUpPlan): void {
    const order = [...this.orders.values()].find((o) => o.offerId === plan.targetOfferId);
    if (!order) {
      this.emit(
        "followup.missed",
        { planId: plan.targetOfferId, kind: plan.kind, reason: "order_not_found" },
        [],
      );
      return;
    }
    if (order.returned) {
      this.emit(
        "followup.missed",
        { planId: plan.targetOfferId, kind: plan.kind, reason: "order_already_returned" },
        [],
      );
      return;
    }
    if (plan.kind === "return") {
      const returnId = "R-" + String(++this.returnSeq).padStart(3, "0");
      const emitted = this.emit(
        "return.requested",
        {
          returnId,
          orderId: order.orderId,
          goodsId: order.goodsId,
          customerId: order.customerId,
          reason: plan.reason,
          requestedAt: this.clock.now,
        },
        [order.placedEventId],
      );
      this.returns.set(returnId, {
        returnId,
        orderId: order.orderId,
        reason: plan.reason,
        status: "requested",
        requestEventId: emitted.id,
      });
      return;
    }
    const amount = positiveInt(plan.amount, "refund amount");
    if (amount >= order.agreedPrice) {
      this.emit(
        "followup.missed",
        { planId: plan.targetOfferId, kind: plan.kind, reason: "refund_not_partial" },
        [],
      );
      return;
    }
    const refundId = "F-" + String(++this.refundSeq).padStart(3, "0");
    const requested = this.emit(
      "refund.requested",
      {
        refundId,
        orderId: order.orderId,
        goodsId: order.goodsId,
        customerId: order.customerId,
        amount,
        reason: plan.reason,
      },
      [order.placedEventId],
    );
    this.refunds.set(refundId, {
      refundId,
      orderId: order.orderId,
      goodsId: order.goodsId,
      amount,
      kind: "partial",
      restock: false,
      status: "requested",
    });
    void requested;
  }

  private emit(type: string, data: Record<string, any>, causes: string[]): ShopEvent {
    const seq = this.events.length + 1;
    const event: ShopEvent = {
      seq,
      id: "E" + String(seq).padStart(4, "0"),
      type,
      at: this.clock.now,
      causes: [...causes],
      data,
    };
    let delta = 0;
    if (type === "capital.opened" || type === "payment.cleared") delta = data.amount;
    else if (type === "purchase.paid" || type === "refund.settled") delta = -data.amount;
    if (this.capital + delta < 0 && type !== "capital.opened")
      throw Error("insufficient cash for " + type);
    if (type === "capital.opened") this.capital = data.amount;
    else this.capital += delta;
    this.events.push(event);
    return event;
  }

  private idempotent<T>(key: string, fp: string, action: () => T): T {
    if (typeof key !== "string" || !key.trim()) throw Error("missing idempotency key");
    const prior = this.idem.get(key);
    if (prior) {
      if (prior.fp !== fp) throw Error("idempotency conflict for " + key);
      this.stats.idempotentHits++;
      return clone(prior.value) as T;
    }
    const value = action();
    this.idem.set(key, { fp, value: clone(value) });
    return clone(value);
  }
}

// Kept for clients that need a salt-based seed without importing PRNG internals twice.
export function shopSeedSalt(seed: number, salt: string): number {
  return deriveSeed(seed, salt);
}
