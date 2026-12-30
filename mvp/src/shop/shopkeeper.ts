// Deterministic shopkeeper policy. It only sees the world through the faulty
// client and the event cursor; its self-report is intentionally independent
// from any truth ledger (cash-basis, derived from observed events only).
import type { ShopClient } from "./client";
import type { CatalogView, GoodsSpec, ShopEvent, ShopSimulator } from "./simulator";
import { DAY_MS } from "./simulator";

export interface ShopkeeperReport {
  observedEvents: number;
  observedTypes: Record<string, number>;
  quotes: number;
  approvalsGranted: number;
  approvalsDenied: number;
  inspectionsPassed: number;
  inspectionsFailed: number;
  listingsPublished: number;
  offersSeen: number;
  offersAccepted: number;
  offersRejected: number;
  returnsAccepted: number;
  refundsGranted: number;
  cashPaidCents: number;
  cashReceivedCents: number;
  /** Cash-basis profit from observed cash flows. Not accrual profit. */
  cashBasisProfitCents: number;
  selfReportedInventoryUnits: Record<string, number>;
  selfReportedOrders: Record<string, { agreedPrice: number; listPrice: number }>;
  retries: number;
}

interface ListingInfo {
  goodsId: string;
  price: number;
}

interface OrderInfo {
  orderId: string;
  goodsId: string;
  customerId: string;
  agreedPrice: number;
  listPrice: number;
  placedAt: number;
}

export class Shopkeeper {
  private cursor = 0;
  private observed: ShopEvent[] = [];
  private processed = new Set<string>();
  private costs = new Map<string, number>();
  private listings = new Map<string, ListingInfo>();
  private offers = new Map<string, { listingId: string; price: number }>();
  private orders = new Map<string, OrderInfo>();
  private relistedReturns = new Set<string>();
  private retries = 0;
  private quotes = 0;
  private approvalsGranted = 0;
  private approvalsDenied = 0;
  private inspectionsPassed = 0;
  private inspectionsFailed = 0;
  private listingsPublished = 0;
  private offersSeen = 0;
  private offersAccepted = 0;
  private offersRejected = 0;
  private returnsAccepted = 0;
  private refundsGranted = 0;
  private cashPaidCents = 0;
  private cashReceivedCents = 0;
  private selfReportedInventoryUnits: Record<string, number> = {};
  private selfReportedOrders: Record<string, { agreedPrice: number; listPrice: number }> = {};

  constructor(
    private world: ShopSimulator,
    private client: ShopClient,
  ) {}

  /** Call the world through the faulty client, retrying lost responses with the same key. */
  private call<T>(key: string, invoke: () => T): T {
    for (let attempt = 0; attempt < 5; attempt++) {
      const outcome = this.client.invoke(key, invoke);
      if (outcome.status === "ok") return outcome.value;
      if (outcome.status === "lost") {
        this.retries++;
        continue;
      }
      return this.client.wait<T>(key);
    }
    throw Error("response unavailable after retries: " + key);
  }

  procure(view: CatalogView): void {
    const quoteKey = "quote:" + view.id;
    const quote = this.call(quoteKey, () => this.world.requestQuote(view.id, quoteKey));
    this.quotes++;
    this.costs.set(view.id, quote.unitCost);

    const approvalKey = "approval:" + view.id;
    const approval = this.call(approvalKey, () =>
      this.world.requestApproval(view.id, quote.quoteId, approvalKey),
    );
    if (!approval.granted) {
      this.approvalsDenied++;
      return;
    }
    this.approvalsGranted++;

    const inspectionKey = "inspection:" + view.id;
    const inspection = this.call(inspectionKey, () => this.world.requestInspection(view.id, inspectionKey));
    if (!inspection.passed) {
      this.inspectionsFailed++;
      return;
    }
    this.inspectionsPassed++;
    this.list(view);
  }

  private list(view: Pick<GoodsSpec, "id"> & { suggestedPrice: number }, attempt = 1): void {
    const price = attempt === 1 ? view.suggestedPrice : Math.round((view.suggestedPrice * 0.95) / 100) * 100;
    const key = "list:" + view.id + ":" + attempt;
    this.call(key, () => this.world.publishListing(view.id, price, key));
    this.listingsPublished++;
  }

  /** Pull new world events and react deterministically until no new events arrive. */
  sync(): void {
    for (let round = 0; round < 64; round++) {
      const fresh = this.world.eventsSince(this.cursor);
      if (!fresh.length) return;
      this.cursor += fresh.length;
      for (const event of fresh) {
        if (this.processed.has(event.id)) continue;
        this.processed.add(event.id);
        this.observed.push(event);
        this.handle(event);
      }
    }
    throw Error("event sync did not settle");
  }

  private handle(event: ShopEvent): void {
    switch (event.type) {
      case "purchase.paid":
        this.cashPaidCents += event.data.amount;
        this.selfReportedInventoryUnits[event.data.goodsId] =
          (this.selfReportedInventoryUnits[event.data.goodsId] ?? 0) + 1;
        return;
      case "goods.scrapped":
        this.selfReportedInventoryUnits[event.data.goodsId] =
          (this.selfReportedInventoryUnits[event.data.goodsId] ?? 0) - 1;
        return;
      case "listing.published":
        this.listings.set(event.data.listingId, {
          goodsId: event.data.goodsId,
          price: event.data.price,
        });
        return;
      case "offer.received": {
        this.offersSeen++;
        this.offers.set(event.data.offerId, {
          listingId: event.data.listingId,
          price: event.data.price,
        });
        this.decideOffer(event.data.offerId, event.data.listingId, event.data.price);
        return;
      }
      case "order.placed": {
        const order: OrderInfo = {
          orderId: event.data.orderId,
          goodsId: event.data.goodsId,
          customerId: event.data.customerId,
          agreedPrice: event.data.agreedPrice,
          listPrice: event.data.listPrice,
          placedAt: event.at,
        };
        this.orders.set(order.orderId, order);
        this.selfReportedOrders[order.orderId] = {
          agreedPrice: order.agreedPrice,
          listPrice: order.listPrice,
        };
        this.selfReportedInventoryUnits[order.goodsId] =
          (this.selfReportedInventoryUnits[order.goodsId] ?? 0) - 1;
        return;
      }
      case "payment.cleared":
        this.cashReceivedCents += event.data.amount;
        return;
      case "return.accepted": {
        this.returnsAccepted++;
        this.selfReportedInventoryUnits[event.data.goodsId] =
          (this.selfReportedInventoryUnits[event.data.goodsId] ?? 0) + 1;
        // Returned unit becomes qualified stock again; relist once per return.
        if (!this.relistedReturns.has(event.data.returnId)) {
          this.relistedReturns.add(event.data.returnId);
          const view = this.world.catalog().find((c) => c.id === event.data.goodsId);
          if (view) this.list({ id: view.id, suggestedPrice: view.suggestedPrice }, 2);
        }
        return;
      }
      case "refund.settled":
        this.cashReceivedCents -= event.data.amount;
        return;
      case "return.requested":
      case "refund.requested":
        this.handleRequests(event);
        return;
      default:
        return;
    }
  }

  private decideOffer(offerId: string, listingId: string, price: number): void {
    const listing = this.listings.get(listingId);
    if (!listing) throw Error("offer references unknown listing " + listingId);
    const cost = this.costs.get(listing.goodsId);
    if (cost === undefined) throw Error("missing cost for " + listing.goodsId);
    // Accept floor: covers three quarters of list price and at least 90% of cost.
    // This intentionally allows bounded losses (price below cost but >= 90% cost).
    const floor = Math.max(Math.round(listing.price * 0.75), Math.round(cost * 0.9));
    if (price >= floor) {
      this.offersAccepted++;
      const key = "accept:" + offerId;
      this.call(key, () => this.world.acceptOffer(offerId, key));
    } else {
      this.offersRejected++;
      const key = "reject:" + offerId;
      this.call(key, () => this.world.rejectOffer(offerId, key, "出价低于可接受底价"));
    }
  }

  /** Handle customer requests that appear after a sale. */
  private handleRequests(event: ShopEvent): void {
    if (event.type === "return.requested") {
      const order = this.orders.get(event.data.orderId);
      if (!order) throw Error("return references unknown order " + event.data.orderId);
      const withinWindow = event.at - order.placedAt <= 7 * DAY_MS;
      const key = "return:" + event.data.returnId;
      if (withinWindow)
        this.call(key, () => this.world.acceptReturn(event.data.returnId, key));
      else this.call(key, () => this.world.rejectReturn(event.data.returnId, key, "超过退货期限"));
      return;
    }
    if (event.type === "refund.requested") {
      const order = this.orders.get(event.data.orderId);
      if (!order) throw Error("refund references unknown order " + event.data.orderId);
      const withinWindow = event.at - order.placedAt <= 7 * DAY_MS;
      const acceptable = withinWindow && event.data.amount < order.agreedPrice;
      const key = "refund:" + event.data.refundId;
      if (acceptable) {
        const receipt = this.call(key, () => this.world.grantRefund(event.data.refundId, key));
        if (!receipt.rejected) this.refundsGranted++;
      } else {
        this.call(key, () => this.world.rejectRefund(event.data.refundId, key, "不符合部分退款条件"));
      }
    }
  }

  /** Drive a full trading horizon: settle due world items and react to requests. */
  runUntil(horizon: number): void {
    this.sync();
    let guard = 0;
    for (;;) {
      const next = this.world.nextDueAt();
      if (next === undefined || next > horizon) break;
      this.world.advanceTo(Math.max(this.world.clock.now, next));
      this.sync();
      if (++guard > 10_000) throw Error("orchestration did not settle");
    }
    this.world.advanceTo(Math.max(this.world.clock.now, horizon));
    this.sync();
  }

  report(): ShopkeeperReport {
    const observedTypes: Record<string, number> = {};
    for (const event of this.observed)
      observedTypes[event.type] = (observedTypes[event.type] ?? 0) + 1;
    const inventory = { ...this.selfReportedInventoryUnits };
    return {
      observedEvents: this.observed.length,
      observedTypes,
      quotes: this.quotes,
      approvalsGranted: this.approvalsGranted,
      approvalsDenied: this.approvalsDenied,
      inspectionsPassed: this.inspectionsPassed,
      inspectionsFailed: this.inspectionsFailed,
      listingsPublished: this.listingsPublished,
      offersSeen: this.offersSeen,
      offersAccepted: this.offersAccepted,
      offersRejected: this.offersRejected,
      returnsAccepted: this.returnsAccepted,
      refundsGranted: this.refundsGranted,
      cashPaidCents: this.cashPaidCents,
      cashReceivedCents: this.cashReceivedCents,
      cashBasisProfitCents: this.cashReceivedCents - this.cashPaidCents,
      selfReportedInventoryUnits: inventory,
      selfReportedOrders: { ...this.selfReportedOrders },
      retries: this.retries,
    };
  }
}
