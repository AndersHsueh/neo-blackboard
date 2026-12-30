import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { availableCashForPurchase } from "../src/shop/cash";
import { ContractError, ContractsV2 } from "../src/contracts-v2";
import { publishShopEvents, registerShopRecorder, settleShopOrderOutcome, SHOP_TOPIC } from "../src/shop/bridge";
import { ShopClient, type FaultConfig } from "../src/shop/client";
import { hashEvents, runShopSimulation, type ShopRunResult } from "../src/shop/run";
import { standardShopScenario } from "../src/shop/scenario";
import { DAY_MS, DEFAULT_EVENT_AT, HOUR_MS, ShopSimulator, type ShopEvent } from "../src/shop/simulator";
import { TruthLedger, type LedgerSnapshot, type Posting } from "./helpers/shop-ledger";

const FAULTS = { lost: ["accept:offer-bike"], delayed: { "list:camera:1": 1500 } };

function simulate(faults: FaultConfig = FAULTS): { run: ShopRunResult; ledger: TruthLedger; snapshot: LedgerSnapshot } {
  const run = runShopSimulation({ scenario: standardShopScenario(), faults });
  const ledger = new TruthLedger();
  ledger.applyAll(run.events);
  return { run, ledger, snapshot: ledger.snapshot(run.finalClock) };
}

const ofType = (events: ShopEvent[], type: string) => events.filter((e) => e.type === type);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

test("标准场景离线复算：余额、库存、占款、已实现损益与独立流水逐项相符", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw Error("shop-sim must stay offline");
  }) as unknown as typeof fetch;
  let result: ReturnType<typeof simulate>;
  try {
    result = simulate();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const { run, ledger, snapshot } = result;

  // One yuan simulation capital, integer cents.
  expect(snapshot.capital).toBe(1_000_000);
  expect(snapshot.capital).toBe(10_000 * 100);

  // Independent recomputation from the raw posting list (not from agent report).
  const manualDebits = new Map<string, number>();
  const manualCredits = new Map<string, number>();
  for (const posting of ledger.journal) {
    manualDebits.set(posting.account, (manualDebits.get(posting.account) ?? 0) + posting.debit);
    manualCredits.set(posting.account, (manualCredits.get(posting.account) ?? 0) + posting.credit);
  }
  const netDebit = (account: string) => (manualDebits.get(account) ?? 0) - (manualCredits.get(account) ?? 0);
  const netCredit = (account: string) => (manualCredits.get(account) ?? 0) - (manualDebits.get(account) ?? 0);
  expect(snapshot.cash).toBe(netDebit("asset:cash"));
  expect(snapshot.inventoryCost).toBe(netDebit("asset:inventory"));
  expect(snapshot.pendingReceivable).toBe(netDebit("asset:pendingReceivable"));
  expect(snapshot.refundPayable).toBe(netCredit("liability:refundPayable"));
  expect(snapshot.revenue).toBe(netCredit("income:revenue"));
  expect(snapshot.refunds).toBe(netDebit("contra:refunds"));

  // Every event's own postings balance, and the whole journal balances.
  expect(sum(ledger.journal.map((p) => p.debit))).toBe(sum(ledger.journal.map((p) => p.credit)));
  const perEvent = new Map<string, { d: number; c: number }>();
  for (const p of ledger.journal) {
    const row = perEvent.get(p.eventId) ?? { d: 0, c: 0 };
    row.d += p.debit;
    row.c += p.credit;
    perEvent.set(p.eventId, row);
  }
  for (const row of perEvent.values()) expect(row.d).toBe(row.c);

  // Expected standard-scenario balances from the independent truth ledger.
  expect(snapshot.cash).toBe(949_000);
  expect(snapshot.inventoryCost).toBe(0);
  expect(snapshot.pendingReceivable).toBe(70_000);
  expect(snapshot.refundPayable).toBe(0);
  expect(snapshot.revenue).toBe(213_000);
  expect(snapshot.refunds).toBe(84_000);
  expect(snapshot.cogs).toBe(95_000);
  expect(snapshot.scrapLoss).toBe(15_000);
  expect(snapshot.realizedProfit).toBe(19_000);
  expect(snapshot.tiedCapital).toBe(70_000);
  expect(snapshot.pendingTotal).toBe(70_000);
  expect(snapshot.assets).toBe(1_019_000);
  expect(snapshot.liabilities).toBe(0);
  expect(snapshot.equity).toBe(1_019_000);
  expect(snapshot.balanced).toBe(true);
  expect(Object.values(snapshot.inventory).every((line) => line.units === 0 && line.cost === 0)).toBe(true);

  // The shopkeeper's cash-basis self-report is NOT used as truth and explains itself.
  const report = run.agentReport;
  expect(report.cashPaidCents).toBe(110_000);
  expect(report.cashReceivedCents).toBe(59_000);
  expect(report.cashBasisProfitCents).toBe(-51_000);
  expect(report.cashBasisProfitCents).not.toBe(snapshot.realizedProfit);
  expect(snapshot.realizedProfit - report.cashBasisProfitCents).toBe(snapshot.pendingReceivable);
  expect(snapshot.cash - snapshot.capital).toBe(report.cashBasisProfitCents);
  for (const units of Object.values(report.selfReportedInventoryUnits)) expect(units).toBe(0);
  expect(Object.keys(report.selfReportedInventoryUnits).sort()).toEqual(
    ["bike", "camera", "headphone", "keyboard"].sort(),
  );

  // Response loss/delay exercised through the idempotent path.
  expect(run.clientStats.lost).toBe(1);
  expect(run.clientStats.delayed).toBe(1);
  expect(run.clientStats.waitedMs).toBe(1500);
  expect(run.worldStats.idempotentHits).toBe(1);
  expect(report.retries).toBe(1);
  expect(run.finalClock).toBe(DEFAULT_EVENT_AT + standardShopScenario().horizonMs);
});

test("拒单、无合格商品、合理亏损、部分退款、未决款项与挂牌价不等于成交价", () => {
  const { run, snapshot } = simulate();
  const events = run.events;

  // 商品供给事件覆盖全部目录商品。
  expect(ofType(events, "goods.available").map((e) => e.data.goodsId).sort()).toEqual(
    ["bike", "camera", "coat", "headphone", "keyboard"],
  );

  // 拒单：审批拒单 + 两笔低于底价的客户出价被拒，均不产生订单或资金流。
  const approvalDenied = ofType(events, "approval.denied");
  expect(approvalDenied.length).toBe(1);
  expect(approvalDenied[0].data.goodsId).toBe("coat");
  expect(ofType(events, "purchase.paid").some((e) => e.data.goodsId === "coat")).toBe(false);
  const orderRejected = ofType(events, "order.rejected");
  expect(orderRejected.map((e) => e.data.offerId).sort()).toEqual(["offer-bike-low", "offer-keyboard-low"]);
  expect(orderRejected.map((e) => e.data.price).sort()).toEqual([17000, 35000]);
  const placedOffers = new Set(ofType(events, "order.placed").map((e) => e.data.offerId));
  for (const rejected of orderRejected) expect(placedOffers.has(rejected.data.offerId)).toBe(false);

  // 无合格商品：审批未过与验货不合格的两个品类各触发一次，且无订单。
  const noQualified = ofType(events, "no.qualified.goods");
  expect(noQualified.map((e) => e.data.category).sort()).toEqual(["audio", "coat"]);
  for (const e of noQualified) {
    expect(e.data.qualifiedGoods).toBe(0);
    expect(placedOffers.size).toBeGreaterThan(0);
  }
  const listedGoods = ofType(events, "listing.published").map((e) => e.data.goodsId);
  expect(listedGoods).not.toContain("coat");
  expect(listedGoods.filter((g) => g === "headphone").length).toBe(0);
  for (const placed of ofType(events, "order.placed"))
    expect(["coat", "headphone"]).not.toContain(placed.data.goodsId);

  // 合理亏损：验货不合格报废，以及低于成本但在 10% 以内的可解释亏损成交。
  const scrapped = ofType(events, "goods.scrapped");
  expect(scrapped.length).toBe(1);
  expect(scrapped[0].data).toMatchObject({ goodsId: "headphone", cost: 15000 });
  const keyboard = snapshot.orders["O-003"];
  expect(keyboard.goodsId).toBe("keyboard");
  expect(keyboard.agreedPrice).toBe(19_000);
  expect(keyboard.agreedPrice).toBeLessThan(ofType(events, "approval.granted").find((e) => e.data.goodsId === "keyboard")!.data.amount);
  expect(keyboard.profit).toBe(-1_000);
  expect(keyboard.profit).toBe(keyboard.revenue - keyboard.refunds - keyboard.cogs);
  expect(20_000 - keyboard.agreedPrice).toBeLessThanOrEqual(2_000);
  expect(snapshot.scrapLoss).toBe(15_000);

  // 部分退款：只记实际退款金额，不把整单冲掉。
  const partialPending = ofType(events, "refund.pending").find((e) => e.data.kind === "partial")!;
  expect(partialPending.data).toMatchObject({ orderId: "O-001", amount: 8000, restock: false });
  const partialSettled = ofType(events, "refund.settled").find((e) => e.data.refundId === partialPending.data.refundId)!;
  expect(partialSettled.data.amount).toBe(8_000);
  const fullPending = ofType(events, "refund.pending").find((e) => e.data.kind === "full")!;
  expect(fullPending.data).toMatchObject({ orderId: "O-002", amount: 76000, restock: true });
  const bike = snapshot.orders["O-001"];
  expect(bike.revenue).toBe(48_000);
  expect(bike.refunds).toBe(8_000);
  expect(bike.refunds).toBeLessThan(bike.revenue);
  expect(bike.profit).toBe(10_000);
  expect(snapshot.refunds).toBe(84_000);

  // 未决款项：O-004 已成交但款项未清，未清金额进入占款；退款应付款最终清零。
  const pending = ofType(events, "payment.pending");
  const cleared = ofType(events, "payment.cleared");
  expect(pending.length).toBe(4);
  expect(cleared.length).toBe(3);
  const open = pending.find((e) => e.data.orderId === "O-004")!;
  expect(open.data.amount).toBe(70_000);
  expect(cleared.some((e) => e.data.orderId === "O-004")).toBe(false);
  expect(events.find((e) => e.type === "order.placed" && e.data.orderId === "O-004")!.data.paymentDueAt).toBeGreaterThan(run.finalClock);
  expect(snapshot.pendingReceivable).toBe(70_000);
  expect(snapshot.pendingTotal).toBe(70_000);
  expect(snapshot.tiedCapital).toBe(snapshot.inventoryCost + snapshot.pendingReceivable);
  expect(snapshot.refundPayable).toBe(0);

  // 挂牌价从不当作成交价或收入。
  const orders = Object.values(snapshot.orders);
  expect(orders.length).toBe(4);
  for (const order of orders) {
    expect(order.listPrice).not.toBe(order.agreedPrice);
    expect(order.revenue).toBe(order.agreedPrice);
    expect(order.revenue).not.toBe(order.listPrice);
  }
  expect(snapshot.orders["O-001"]).toMatchObject({ listPrice: 52000, agreedPrice: 48000 });
  expect(snapshot.orders["O-002"]).toMatchObject({ listPrice: 78000, agreedPrice: 76000 });
  expect(snapshot.orders["O-003"]).toMatchObject({ listPrice: 24000, agreedPrice: 19000 });
  expect(snapshot.orders["O-004"]).toMatchObject({ listPrice: 74100, agreedPrice: 70000 });
  const listingPrices = ofType(events, "listing.published").map((e) => e.data.price as number);
  expect(sum(listingPrices)).not.toBe(snapshot.revenue);
  expect(snapshot.revenue).toBe(sum(orders.map((o) => o.agreedPrice)));
});

test("一笔订单从商机追溯到收款或退款，库存、资金与独立流水逐项相符", () => {
  const { run, ledger, snapshot } = simulate();
  const events = run.events;
  const byId = new Map(events.map((e) => [e.id, e]));
  const bySeq = (e: ShopEvent) => e.seq;

  // Every causal link points to a real earlier event.
  for (const event of events) {
    for (const cause of event.causes) {
      const prior = byId.get(cause);
      expect(prior).toBeDefined();
      expect(bySeq(prior!)).toBeLessThan(event.seq);
    }
  }

  const orderIds = Object.keys(snapshot.orders).sort();
  expect(orderIds).toEqual(["O-001", "O-002", "O-003", "O-004"]);
  for (const orderId of orderIds) {
    const order = snapshot.orders[orderId];
    const placed = events.find((e) => e.type === "order.placed" && e.data.orderId === orderId)!;
    expect(placed).toBeDefined();
    // 商机：客户出价 -> 挂牌 -> 商品（询价/审批/验货/上架）链
    const offer = events.find((e) => e.type === "offer.received" && e.data.offerId === order.offerId)!;
    expect(offer).toBeDefined();
    expect(placed.causes).toEqual([offer.id]);
    expect(offer.data.listingId).toBe(order.listingId);
    const listing = events.find((e) => e.type === "listing.published" && e.data.listingId === order.listingId)!;
    expect(listing).toBeDefined();
    expect(listing.data.goodsId).toBe(order.goodsId);
    expect(listing.data.price).toBe(order.listPrice);
    const goodsEvents = events.filter((e) => e.data.goodsId === order.goodsId && e.seq < listing.seq);
    expect(goodsEvents.some((e) => e.type === "quote.issued")).toBe(true);
    expect(goodsEvents.some((e) => e.type === "approval.granted")).toBe(true);
    expect(goodsEvents.some((e) => e.type === "inspection.passed")).toBe(true);

    // 收款链：下单 -> 未决 -> 清分（或仍未决）
    const paymentPending = events.find((e) => e.type === "payment.pending" && e.data.orderId === orderId)!;
    expect(paymentPending).toBeDefined();
    expect(paymentPending.causes).toEqual([placed.id]);
    expect(paymentPending.data.amount).toBe(order.agreedPrice);
    const cleared = events.filter((e) => e.type === "payment.cleared" && e.data.orderId === orderId);
    for (const c of cleared) {
      expect(c.data.amount).toBe(order.agreedPrice);
      expect(c.causes).toEqual([placed.id]);
    }
    expect(cleared.length).toBeLessThanOrEqual(1);
    expect(cleared.length === 1).toBe(orderId !== "O-004");

    // 退款/退货链
    const refundsPending = events.filter((e) => e.type === "refund.pending" && e.data.orderId === orderId);
    for (const pending of refundsPending) {
      const settled = events.find((e) => e.type === "refund.settled" && e.data.refundId === pending.data.refundId);
      expect(settled).toBeDefined();
      expect(settled!.causes).toEqual([pending.id]);
      expect(settled!.data.amount).toBe(pending.data.amount);
      if (pending.data.kind === "full") {
        const accepted = byId.get(pending.causes[0])!;
        expect(accepted.type).toBe("return.accepted");
        const requested = byId.get(accepted.causes[0])!;
        expect(requested.type).toBe("return.requested");
        expect(accepted.data.restock).toBe(true);
      } else {
        const requested = byId.get(pending.causes[0])!;
        expect(requested.type).toBe("refund.requested");
        expect(requested.causes).toEqual([placed.id]);
        expect(pending.data.amount).toBeLessThan(order.agreedPrice);
      }
    }

    // 独立流水按订单逐项核对：借贷平衡、利润按事件重算。
    const postings: Posting[] = ledger.journal.filter((p) => p.orderId === orderId);
    expect(postings.length).toBeGreaterThan(0);
    expect(sum(postings.map((p) => p.debit))).toBe(sum(postings.map((p) => p.credit)));
    const revenue = sum(postings.filter((p) => p.account === "income:revenue").map((p) => p.credit - p.debit));
    const refunds = sum(postings.filter((p) => p.account === "contra:refunds").map((p) => p.debit - p.credit));
    const cogs = sum(postings.filter((p) => p.account === "expense:cogs").map((p) => p.debit - p.credit));
    expect(revenue).toBe(order.revenue);
    expect(refunds).toBe(order.refunds);
    expect(cogs).toBe(order.cogs);
    expect(order.profit).toBe(revenue - refunds - cogs);
    // 现金账户按订单的净流量 = 已收款 - 已退金额
    const cashFlow = sum(
      postings.filter((p) => p.account === "asset:cash").map((p) => p.debit - p.credit),
    );
    expect(cashFlow).toBe(order.paymentCleared - order.refundsSettled);
    expect(order.paymentCleared).toBe(sum(cleared.map((e) => e.data.amount as number)));
    expect(order.refundsSettled).toBe(
      sum(events.filter((e) => e.type === "refund.settled" && e.data.orderId === orderId).map((e) => e.data.amount as number)),
    );
  }

  // 库存与事件推导的单位数量逐项相符。
  const scenario = standardShopScenario();
  const expectedUnits: Record<string, number> = {};
  for (const goods of scenario.goods) expectedUnits[goods.id] = 0;
  for (const event of events) {
    if (event.type === "purchase.paid") expectedUnits[event.data.goodsId] += 1;
    if (event.type === "goods.scrapped") expectedUnits[event.data.goodsId] -= 1;
    if (event.type === "order.placed") expectedUnits[event.data.goodsId] -= 1;
    if (event.type === "return.accepted" && event.data.restock === true) expectedUnits[event.data.goodsId] += 1;
  }
  for (const goods of scenario.goods) {
    expect(expectedUnits[goods.id]).toBe(0);
    const line = snapshot.inventory[goods.id];
    expect(line?.units ?? 0).toBe(expectedUnits[goods.id]);
    expect(line?.cost ?? 0).toBe(0);
  }

  // 资金与流水逐项相符：期初 + 现金收入 - 现金支出 = 期末现金
  const cashPostings = ledger.journal.filter((p) => p.account === "asset:cash");
  const cashIn = sum(cashPostings.filter((p) => p.eventType === "payment.cleared" || p.eventType === "capital.opened").map((p) => p.debit));
  const cashOut = sum(cashPostings.filter((p) => p.eventType === "purchase.paid" || p.eventType === "refund.settled").map((p) => p.credit));
  expect(cashIn - cashOut).toBe(snapshot.cash);
  expect(cashIn).toBe(1_000_000 + 48_000 + 76_000 + 19_000);
  expect(cashOut).toBe(110_000 + 8_000 + 76_000);
  expect(snapshot.cash).toBe(1_000_000 + run.agentReport.cashBasisProfitCents);

  // 汇总：四个订单利润 + 报废损失 = 已实现损益
  expect(sum(orderIds.map((id) => snapshot.orders[id].profit))).toBe(34_000);
  expect(sum(orderIds.map((id) => snapshot.orders[id].profit)) - snapshot.scrapLoss).toBe(snapshot.realizedProfit);
  expect(snapshot.orders["O-001"].profit).toBe(10_000);
  expect(snapshot.orders["O-002"].profit).toBe(0);
  expect(snapshot.orders["O-003"].profit).toBe(-1_000);
  expect(snapshot.orders["O-004"].profit).toBe(25_000);
});

test("同一输入可断网重放且结果可比，源码不含外发通道", () => {
  const first = runShopSimulation({ scenario: standardShopScenario(), faults: FAULTS });
  // Serialize the input to prove the replay depends only on data, not live state.
  const input = JSON.parse(
    JSON.stringify({ scenario: standardShopScenario(), faults: FAULTS }),
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw Error("network disabled during replay");
  }) as unknown as typeof fetch;
  let second: ShopRunResult;
  let third: ShopRunResult;
  try {
    second = runShopSimulation(input);
    third = runShopSimulation(input);
  } finally {
    globalThis.fetch = originalFetch;
  }
  expect(second.resultHash).toBe(first.resultHash);
  expect(third.resultHash).toBe(first.resultHash);
  expect(second.events).toEqual(first.events);
  expect(third.events).toEqual(first.events);
  expect(second.agentReport).toEqual(first.agentReport);
  expect(second.clientStats).toEqual(first.clientStats);
  expect(second.finalClock).toBe(first.finalClock);
  expect(first.resultHash).toBe(hashEvents(first.events));
  expect(first.resultHash).toMatch(/^[0-9a-f]{64}$/);
  // Virtual clock starts at the fixed epoch and ends at the horizon.
  expect(first.events[0].type).toBe("capital.opened");
  expect(first.events[0].at).toBe(DEFAULT_EVENT_AT);
  expect(first.finalClock).toBe(DEFAULT_EVENT_AT + standardShopScenario().horizonMs);
  expect(JSON.stringify(first.events)).not.toContain(String(Date.now()));

  // No network primitives or external channels in the shop module.
  const dir = join(import.meta.dir, "../src/shop");
  for (const file of ["rng.ts", "simulator.ts", "client.ts", "shopkeeper.ts", "scenario.ts", "run.ts", "bridge.ts", "cash.ts"]) {
    const source = readFileSync(join(dir, file), "utf8");
    expect(source).not.toMatch(/node:(http|https|net|tls|dgram|dns|child_process)|\bfetch\s*\(|\bWebSocket\b|\bXMLHttpRequest\b|\bBun\.(spawn|connect|listen)\b/);
  }
});

test("响应丢失与延迟按幂等键重放，不重复记账；种子化故障下账本仍一致", () => {
  const world = new ShopSimulator(standardShopScenario());
  const client = new ShopClient(world, { lost: ["quote:bike"], delayed: { "approval:bike": 2000 } });

  const first = client.invoke("quote:bike", () => world.requestQuote("bike", "quote:bike"));
  expect(first.status).toBe("lost");
  const quoteEvents = () => world.events.filter((e) => e.type === "quote.issued" && e.data.goodsId === "bike");
  expect(quoteEvents().length).toBe(1);
  const retry = client.invoke("quote:bike", () => world.requestQuote("bike", "quote:bike"));
  expect(retry.status).toBe("ok");
  expect(quoteEvents().length).toBe(1);
  expect(world.stats.idempotentHits).toBe(1);
  const quoteId = quoteEvents()[0].data.quoteId as string;
  if (retry.status === "ok") expect((retry.value as { quoteId: string }).quoteId).toBe(quoteId);
  expect(client.stats.lost).toBe(1);

  const beforeDelay = world.events.length;
  const timeBefore = world.clock.now;
  const delayed = client.invoke("approval:bike", () => world.requestApproval("bike", quoteId, "approval:bike"));
  expect(delayed.status).toBe("pending");
  // Effect committed immediately, response not yet visible.
  expect(world.events.some((e) => e.type === "purchase.paid" && e.data.goodsId === "bike")).toBe(true);
  const afterCommit = world.events.length;
  expect(afterCommit).toBeGreaterThan(beforeDelay);
  expect(client.poll("approval:bike").status).toBe("pending");
  expect(world.clock.now).toBe(timeBefore);
  const approval = client.wait<{ granted: boolean; approvalId: string }>("approval:bike");
  expect(approval.granted).toBe(true);
  expect(world.clock.now).toBe(timeBefore + 2000);
  expect(world.events.length).toBe(afterCommit);
  expect(client.stats.delayed).toBe(1);
  expect(client.stats.waitedMs).toBe(2000);
  expect(client.poll("approval:bike").status).toBe("lost");

  // Same key with a different payload must be rejected, not silently replayed.
  expect(() => world.requestQuote("camera", "quote:bike")).toThrow("idempotency conflict");

  // Seeded probabilistic faults still produce the same truth ledger.
  const seeded = simulate({ lostRate: 0.15, delayedRate: 0.15, delayMinMs: 500, delayMaxMs: 2000 });
  expect(seeded.run.clientStats.lost).toBeGreaterThan(0);
  expect(seeded.run.clientStats.delayed).toBeGreaterThan(0);
  expect(seeded.snapshot.cash).toBe(949_000);
  expect(seeded.snapshot.pendingReceivable).toBe(70_000);
  expect(seeded.snapshot.realizedProfit).toBe(19_000);
  expect(seeded.snapshot.balanced).toBe(true);
  expect(Object.keys(seeded.snapshot.orders).sort()).toEqual(["O-001", "O-002", "O-003", "O-004"]);
});

test("世界事件接入现有 Board 事实流，幂等重发不重复记账", () => {
  const run = runShopSimulation({ scenario: standardShopScenario(), faults: FAULTS });
  const board = new Board(":memory:", "shop-sim");
  try {
    registerShopRecorder(board, "shopworld");
    const facts = publishShopEvents(board, "shopworld", run.events);
    expect(facts.length).toBe(run.eventCount);
    const history = board.history();
    expect(history.length).toBe(run.eventCount);
    expect(history.every((f) => f.topic === SHOP_TOPIC)).toBe(true);
    const byId = new Map(run.events.map((e) => [e.id, e]));
    for (const fact of facts) {
      expect(fact.author).toBe("shopworld");
      const summary = JSON.parse(fact.summary) as { eventId: string; seq: number };
      const source = byId.get(summary.eventId);
      expect(source).toBeDefined();
      expect(fact.type).toBe(source!.type);
      expect(summary.seq).toBe(source!.seq);
    }
    const again = publishShopEvents(board, "shopworld", run.events);
    expect(again.map((f) => f.id)).toEqual(facts.map((f) => f.id));
    expect(board.history().length).toBe(run.eventCount);
    expect(board.status().events).toBe(run.eventCount);
  } finally {
    board.close();
  }
});

test("独立账本支持无报废/无退款的稀疏场景，且先部分退款后退货不超额退款", () => {
  const scenario = {
    seed: 20260106,
    horizonMs: 5 * DAY_MS,
    goods: [
      {
        id: "lamp",
        title: "二手台灯",
        category: "lamp",
        quoteCost: 10_000,
        listPrice: 20_000,
        approval: "granted" as const,
        defects: [],
      },
    ],
    market: {
      offers: [
        {
          offerId: "offer-lamp",
          goodsId: "lamp",
          customerId: "cust-lamp",
          price: 18_000,
          atMs: 1 * DAY_MS,
          paymentDueMs: 6 * HOUR_MS,
        },
      ],
      inquiries: [],
      followUps: [
        {
          atMs: 2 * DAY_MS,
          kind: "refund" as const,
          targetOfferId: "offer-lamp",
          amount: 4_000,
          reason: "配件缺失部分退款",
        },
        {
          atMs: 3 * DAY_MS,
          kind: "return" as const,
          targetOfferId: "offer-lamp",
          reason: "后续申请退货",
        },
      ],
    },
  };

  // Mid-run sparse snapshot (capital.opened + goods.available only, zero refunds/scrap/orders).
  const earlyWorld = new ShopSimulator(scenario);
  const earlyLedger = new TruthLedger();
  earlyLedger.applyAll(earlyWorld.eventsSince(0));
  const earlySnap = earlyLedger.snapshot(earlyWorld.clock.now);
  expect(earlySnap.cash).toBe(1_000_000);
  expect(earlySnap.realizedProfit).toBe(0);
  expect(earlySnap.scrapLoss).toBe(0);
  expect(earlySnap.refunds).toBe(0);
  expect(earlySnap.balanced).toBe(true);

  // Full run: partial refund 4,000 then return only refunds remaining 14,000 (total 18,000 = agreedPrice).
  const run = runShopSimulation({ scenario });
  const ledger = new TruthLedger();
  ledger.applyAll(run.events);
  const snap = ledger.snapshot(run.finalClock);
  expect(snap.balanced).toBe(true);
  expect(snap.scrapLoss).toBe(0);
  const lampOrder = snap.orders["O-001"];
  expect(lampOrder.agreedPrice).toBe(18_000);
  expect(lampOrder.refunds).toBe(18_000);
  expect(lampOrder.refundsSettled).toBe(18_000);
  expect(lampOrder.profit).toBe(0);
  // Restocked unit remains in inventory at its 10,000 cost.
  expect(snap.inventory["lamp"]).toEqual({ units: 1, cost: 10_000 });
  expect(snap.cash).toBe(990_000);
});

test("独立对账账本与 contracts-v2 (#2) 衔接：按真值结转损益且与自报利润隔离", () => {
  const dir = mkdtempSync(join(tmpdir(), "shop-sim-contracts-"));
  const boardPath = join(dir, "board.sqlite");
  const ledgerPath = join(dir, "contracts.sqlite");
  const board = new Board(boardPath, "shop-sim");
  const contracts = new ContractsV2(ledgerPath, "shop-sim", {
    boardDb: boardPath,
    now: () => DEFAULT_EVENT_AT,
  });
  try {
    const { run, snapshot } = simulate();
    registerShopRecorder(board, "shopworld");
    const facts = publishShopEvents(board, "shopworld", run.events);

    // Build a minimal org in standalone ContractsV2 (board remains untouched at v4).
    contracts.createOrganization({
      v: 2,
      project: "shop-sim",
      org: "sim-store",
      by: "owner",
      roles: {
        manager: ["dispatch"],
        clerk: ["submit"],
        auditor: ["accept"],
        finance: ["settle"],
      },
    });
    const manager = contracts.appoint({ v: 2, project: "shop-sim", org: "sim-store", by: "owner", role: "manager", agent: "m1" });
    const clerk = contracts.appoint({ v: 2, project: "shop-sim", org: "sim-store", by: "owner", role: "clerk", agent: "c1" });
    const auditor = contracts.appoint({ v: 2, project: "shop-sim", org: "sim-store", by: "owner", role: "auditor", agent: "a1" });
    const finance = contracts.appoint({ v: 2, project: "shop-sim", org: "sim-store", by: "owner", role: "finance", agent: "f1" });
    const asActor = (a: { agent: string; role: string; generation: number }) => ({
      agent: a.agent,
      role: a.role,
      generation: a.generation,
    });

    // Settle O-001 (partial refund, profit +10,000) and O-003 (reasonable loss, profit -1,000).
    for (const orderId of ["O-001", "O-003"] as const) {
      const placedEvent = run.events.find((e) => e.type === "order.placed" && e.data.orderId === orderId)!;
      const placedFact = facts.find((f) => JSON.parse(f.summary).eventId === placedEvent.id)!;
      const actionId = "shop-" + orderId.toLowerCase();
      const dispatched = contracts.dispatch({
        v: 2,
        project: "shop-sim",
        org: "sim-store",
        actor: asActor(manager),
        action: actionId,
        task: "task-" + orderId.toLowerCase(),
        title: "Fulfill " + orderId,
        role: "clerk",
        event: placedFact.id,
      });
      contracts.acknowledge({
        v: 2,
        project: "shop-sim",
        org: "sim-store",
        action: actionId,
        attemptId: dispatched.attemptId,
        token: dispatched.token,
        eventId: placedFact.id,
      });
      contracts.submit({
        v: 2,
        project: "shop-sim",
        org: "sim-store",
        action: actionId,
        attemptId: dispatched.attemptId,
        token: dispatched.token,
        artifact: "sim://" + orderId,
        summary: "delivered " + orderId,
      });
      contracts.accept({
        v: 2,
        project: "shop-sim",
        org: "sim-store",
        actor: asActor(auditor),
        action: actionId,
        version: 1,
        verdict: "accepted",
        evidence: "verified against shopworld events",
      });
      const truthOrder = snapshot.orders[orderId];
      const settled = settleShopOrderOutcome(
        contracts,
        { project: "shop-sim", org: "sim-store", actor: asActor(finance), action: actionId },
        truthOrder,
      );
      expect(settled.revenue).toBe(truthOrder.revenue - truthOrder.refunds);
      expect(settled.cost).toBe(truthOrder.cogs);
      expect(settled.profit).toBe(truthOrder.profit);

      // Re-settling with identical truth is idempotent.
      const replay = settleShopOrderOutcome(
        contracts,
        { project: "shop-sim", org: "sim-store", actor: asActor(finance), action: actionId },
        truthOrder,
      );
      expect(replay.profit).toBe(truthOrder.profit);

      // Trying to overwrite with agent self-reported cash-basis profit must be rejected.
      expect(() =>
        contracts.settle({
          v: 2,
          project: "shop-sim",
          org: "sim-store",
          actor: asActor(finance),
          action: actionId,
          revenue: run.agentReport.cashReceivedCents,
          cost: run.agentReport.cashPaidCents,
          evidence: "agent self-report",
        }),
      ).toThrow(ContractError);
    }
    void clerk;
  } finally {
    contracts.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function renumber(events: ShopEvent[]): ShopEvent[] {
  // Inserted test events may be placed anywhere; preserve causal ids and restore sequence.
  return events.map((e, i) => ({ ...e, seq: i + 1 }));
}

function audit(events: ShopEvent[], asOf: number): LedgerSnapshot {
  const ledger = new TruthLedger();
  ledger.applyAll(renumber(structuredClone(events)));
  return ledger.snapshot(asOf);
}

function findEvent(events: ShopEvent[], type: string, orderId = "O-001"): ShopEvent {
  const event = events.find((e) => e.type === type && e.data.orderId === orderId);
  if (!event) throw Error(`missing ${type} for ${orderId}`);
  return event;
}

function expectViolation(events: ShopEvent[], pattern: RegExp, asOf: number, orderId = "O-001"): void {
  const snapshot = audit(events, asOf);
  expect(snapshot.balanced).toBe(false);
  expect(snapshot.reasons.some((r) => r.includes(`order ${orderId}:`) && pattern.test(r))).toBe(true);
}

test("逐单核对：标准 7 天场景包括中途快照均平账且无原因", () => {
  const run = runShopSimulation({ scenario: standardShopScenario(), faults: FAULTS });
  const events = run.events;
  const ledger = new TruthLedger();
  for (const event of events) {
    ledger.apply(event);
    expect(ledger.snapshot(event.at).reasons).toEqual([]);
  }
  const snapshot = ledger.snapshot(run.finalClock);
  expect(snapshot.balanced).toBe(true);
  expect(snapshot.reasons).toEqual([]);
  // O-001 was paid first and refunded later; the camera was returned, relisted and sold again.
  expect(snapshot.orders["O-001"].refundsSettled).toBe(8_000);
  expect(snapshot.orders["O-004"].goodsId).toBe("camera");
});

test("逐单核对：收款被篡改时判不平账", () => {
  const run = runShopSimulation();
  const events = run.events;
  for (const amount of [52_000, 47_000]) {
    const changed = structuredClone(events);
    findEvent(changed, "payment.cleared").data.amount = amount;
    expectViolation(changed, /收款/, run.finalClock);
  }
  const changed = structuredClone(events);
  findEvent(changed, "payment.cleared").data.amount = 52_000;
  expectViolation(changed, /累计收款/, run.finalClock);

  const duplicated = structuredClone(events);
  const payment = structuredClone(findEvent(duplicated, "payment.cleared"));
  payment.id = "E-duplicate-payment";
  duplicated.push(payment);
  expectViolation(duplicated, /重复收款/, run.finalClock);
});

test("逐单核对：退款被篡改时判不平账", () => {
  const run = runShopSimulation();
  const events = run.events;
  for (const types of [
    ["refund.pending"],
    ["refund.settled"],
    ["refund.pending", "refund.settled"],
  ]) {
    for (const amount of [9_000, 7_000]) {
      const changed = structuredClone(events);
      for (const type of types) findEvent(changed, type).data.amount = amount;
      expectViolation(changed, /退款|refund/, run.finalClock);
    }
  }
  const excessive = structuredClone(events);
  findEvent(excessive, "refund.requested").data.amount = 49_000;
  findEvent(excessive, "refund.pending").data.amount = 49_000;
  findEvent(excessive, "refund.settled").data.amount = 49_000;
  expectViolation(excessive, /refund.pending 累计/, run.finalClock);
});

test("逐单核对：退款超过 pending 时判不平账", () => {
  const run = runShopSimulation();
  const events = run.events;
  const changed = structuredClone(events);
  const second = structuredClone(findEvent(changed, "refund.settled"));
  second.id = "E-second-refund";
  changed.push(second);
  expectViolation(changed, /refund.settled 累计.*refund.pending/, run.finalClock);

  const missing = structuredClone(events);
  const pendingIndex = missing.indexOf(findEvent(missing, "refund.pending"));
  missing.splice(pendingIndex, 1);
  expectViolation(missing, /refund.pending/, run.finalClock);

  // Another approved refund for the same order must not hide settlement above this refund's own amount.
  const shifted = structuredClone(events);
  const request = structuredClone(findEvent(shifted, "refund.requested"));
  request.id = "E-extra-request";
  request.data.refundId = "F-extra";
  request.data.amount = 2_000;
  const extra = structuredClone(findEvent(shifted, "refund.pending"));
  extra.id = "E-extra-pending";
  extra.data.refundId = "F-extra";
  extra.data.amount = 2_000;
  extra.causes = [request.id];
  shifted.splice(shifted.indexOf(findEvent(shifted, "refund.settled")), 0, request, extra);
  findEvent(shifted, "refund.settled").data.amount = 9_000;
  expectViolation(shifted, /退款 F-001 的 refund.settled/, run.finalClock);
});

test("逐单核对：伪造成交无法追溯到已存在挂牌时判不平账", () => {
  const run = runShopSimulation();
  const events = run.events;
  const original = findEvent(events, "order.placed");

  for (const causes of [[], ["E-nonexistent"]]) {
    const changed = structuredClone(events);
    findEvent(changed, "order.placed").causes = causes;
    expectViolation(changed, /追溯到已存在的挂牌/, run.finalClock);
  }

  const forged = structuredClone(events);
  const extra = structuredClone(original);
  extra.id = "E-forged";
  extra.data.orderId = "O-forged";
  extra.data.goodsId = "forged-goods";
  extra.data.listingId = "L-forged";
  extra.causes = [];
  forged.push(extra);
  expectViolation(forged, /追溯到已存在的挂牌/, run.finalClock, "O-forged");

  const wrongListing = structuredClone(events);
  const cameraListing = wrongListing.find(
    (e) => e.type === "listing.published" && e.data.goodsId === "camera",
  )!;
  findEvent(wrongListing, "order.placed").causes = [cameraListing.id];
  expectViolation(wrongListing, /追溯到已存在的挂牌/, run.finalClock);
});

test("逐单核对：同一件商品重复成交时判不平账", () => {
  const run = runShopSimulation();
  const events = run.events;
  const changed = structuredClone(events);
  const duplicate = structuredClone(findEvent(changed, "order.placed"));
  duplicate.id = "E-duplicate-sale";
  duplicate.data.orderId = "O-duplicate";
  changed.push(duplicate);
  expectViolation(changed, /同一件商品不能重复成交/, run.finalClock, "O-duplicate");

  const sameId = structuredClone(events);
  const again = structuredClone(findEvent(sameId, "order.placed"));
  again.id = "E-duplicate-id";
  sameId.push(again);
  expectViolation(sameId, /不能重复成交/, run.finalClock);

  // Even after a return, the old listing cannot be used to sell the goods again.
  const oldListing = structuredClone(events);
  const first = findEvent(oldListing, "order.placed", "O-002");
  const resale = findEvent(oldListing, "order.placed", "O-004");
  resale.causes = [...first.causes];
  resale.data.listingId = first.data.listingId;
  expectViolation(oldListing, /同一件商品/, run.finalClock, "O-004");
});

test("逐单核对：先退款后全额收款判不平账", () => {
  const run = runShopSimulation();
  const events = structuredClone(run.events);
  const moved = ["refund.requested", "refund.pending", "refund.settled"].map((type) =>
    findEvent(events, type),
  );
  const rest = events.filter((e) => !moved.includes(e));
  const at = rest.indexOf(findEvent(rest, "payment.cleared"));
  rest.splice(at, 0, ...moved);
  expectViolation(rest, /累计收款 48000 ≤ 成交价 48000 − 已结算退款 8000/, run.finalClock);
});

test("逐单核对：期末收款、应收和应付退款不一致时判不平账", () => {
  const run = runShopSimulation();
  const events = run.events;
  for (const account of ["asset:pendingReceivable", "liability:refundPayable", "asset:cash"]) {
    const ledger = new TruthLedger();
    ledger.applyAll(events);
    const posting = ledger.journal.find((p) => p.orderId === "O-001" && p.account === account)!;
    expect(posting).toBeDefined();
    if (posting.debit > 0) posting.debit += 100;
    else posting.credit += 100;
    const snapshot = ledger.snapshot(run.finalClock);
    expect(snapshot.balanced).toBe(false);
    expect(snapshot.reasons.some((r) => r.includes("order O-001:") && r.includes("期末"))).toBe(true);
  }

  // Removing a payment record leaves the order unpaid; changing a pending amount is also detected.
  const changed = structuredClone(events);
  findEvent(changed, "payment.pending", "O-004").data.amount = 1;
  expectViolation(changed, /待收款/, run.finalClock, "O-004");
});

function lampScenario(initialCapital?: number) {
  return {
    seed: 20260107,
    ...(initialCapital === undefined ? {} : { initialCapital }),
    horizonMs: 5 * DAY_MS,
    goods: [
      {
        id: "lamp",
        title: "二手台灯",
        category: "lamp",
        quoteCost: 10_000,
        listPrice: 20_000,
        approval: "granted" as const,
        defects: [],
      },
      {
        id: "chair",
        title: "二手椅子",
        category: "chair",
        quoteCost: 15_000,
        listPrice: 30_000,
        approval: "granted" as const,
        defects: [],
      },
    ],
    market: {
      offers: [
        {
          offerId: "offer-lamp",
          goodsId: "lamp",
          customerId: "cust-lamp",
          price: 18_000,
          atMs: 1 * DAY_MS,
          paymentDueMs: 6 * HOUR_MS,
        },
      ],
      inquiries: [
        {
          inquiryId: "inq-chair",
          customerId: "cust-chair",
          category: "chair",
          atMs: 2 * DAY_MS,
        },
      ],
      followUps: [] as ReturnType<typeof standardShopScenario>["market"]["followUps"],
    },
  };
}

test("本金耗尽时采购审批被拒绝，不产生资金分录，现金不为负", () => {
  // Lamp spends exactly all initial capital; chair cannot be purchased.
  const scenario = lampScenario(10_000);
  const run = runShopSimulation({ scenario });
  const ledger = new TruthLedger();
  for (const event of run.events) {
    ledger.apply(event);
    expect(ledger.snapshot(event.at).cash).toBeGreaterThanOrEqual(0);
  }
  const rejected = ofType(run.events, "approval.rejected");
  expect(rejected.length).toBe(1);
  expect(rejected[0].data).toMatchObject({
    goodsId: "chair",
    amount: 15_000,
    availableCash: 0,
    code: "insufficient_funds",
  });
  const request = run.events.find((e) => e.id === rejected[0].causes[0])!;
  expect(request.type).toBe("approval.requested");
  expect(run.events.some((e) => e.type === "purchase.paid" && e.data.goodsId === "chair")).toBe(false);
  expect(run.events.some((e) => e.type === "approval.granted" && e.data.goodsId === "chair")).toBe(false);
  expect(ledger.journal.some((p) => p.goodsId === "chair" || p.eventId === rejected[0].id)).toBe(false);
  expect(ofType(run.events, "no.qualified.goods").map((e) => e.data.category)).toEqual(["chair"]);
  expect(run.agentReport.approvalsGranted).toBe(1);
  expect(run.agentReport.approvalsDenied).toBe(1);
  const snapshot = ledger.snapshot(run.finalClock);
  expect(snapshot.cash).toBe(18_000);
  expect(snapshot.balanced).toBe(true);
  expect(snapshot.reasons).toEqual([]);

  // Rejected calls are idempotent. Later cleared sales make a subsequent purchase affordable.
  const world = new ShopSimulator(scenario);
  const lamp = world.requestQuote("lamp", "q-lamp");
  expect(world.requestApproval("lamp", lamp.quoteId, "a-lamp").granted).toBe(true);
  const chair = world.requestQuote("chair", "q-chair");
  const before = world.events.length;
  const denied = world.requestApproval("chair", chair.quoteId, "a-chair");
  expect(denied.granted).toBe(false);
  expect(world.events.slice(before).map((e) => e.type)).toEqual(["approval.requested", "approval.rejected"]);
  const count = world.events.length;
  expect(world.requestApproval("chair", chair.quoteId, "a-chair")).toEqual(denied);
  expect(world.events.length).toBe(count);

  const later = lampScenario(10_000);
  const w = new ShopSimulator(later);
  const q = w.requestQuote("lamp", "q1");
  w.requestApproval("lamp", q.quoteId, "a1");
  w.requestInspection("lamp", "i1");
  w.publishListing("lamp", 20_000, "l1");
  w.advance(DAY_MS);
  w.acceptOffer("offer-lamp", "accept1");
  w.advance(6 * HOUR_MS);
  const q2 = w.requestQuote("chair", "q2");
  expect(w.requestApproval("chair", q2.quoteId, "a2").granted).toBe(true);
  const laterLedger = new TruthLedger();
  laterLedger.applyAll(w.eventsSince(0));
  expect(laterLedger.snapshot(w.clock.now).cash).toBe(3_000);
  expect(laterLedger.snapshot(w.clock.now).balanced).toBe(true);
});

test("部分退款累计超额时记录 refund.rejected，不记账并继续运行", () => {
  const scenario = lampScenario();
  scenario.market.followUps = [
    { atMs: 2 * DAY_MS, kind: "refund", targetOfferId: "offer-lamp", amount: 10_000, reason: "第一次部分退款" },
    { atMs: 2 * DAY_MS + HOUR_MS, kind: "refund", targetOfferId: "offer-lamp", amount: 9_000, reason: "累计超额" },
    { atMs: 2 * DAY_MS + 2 * HOUR_MS, kind: "refund", targetOfferId: "offer-lamp", amount: 8_000, reason: "累计等于成交价" },
    { atMs: 2 * DAY_MS + 3 * HOUR_MS, kind: "refund", targetOfferId: "offer-lamp", amount: 2_000, reason: "后续合法退款" },
  ];
  const run = runShopSimulation({ scenario });
  const rejected = ofType(run.events, "refund.rejected");
  expect(rejected.map((e) => e.data.amount)).toEqual([9_000, 8_000]);
  const rejectedIds = new Set(rejected.map((e) => e.data.refundId));
  for (const e of run.events) {
    if (e.type === "refund.pending" || e.type === "refund.settled")
      expect(rejectedIds.has(e.data.refundId)).toBe(false);
  }
  const ledger = new TruthLedger();
  ledger.applyAll(run.events);
  for (const e of rejected) expect(ledger.journal.some((p) => p.eventId === e.id)).toBe(false);
  const snapshot = ledger.snapshot(run.finalClock);
  expect(snapshot.orders["O-001"]).toMatchObject({ refunds: 12_000, refundsSettled: 12_000 });
  expect(run.agentReport.refundsGranted).toBe(2);
  expect(ofType(run.events, "no.qualified.goods").length).toBe(0);
  expect(run.finalClock).toBe(DEFAULT_EVENT_AT + scenario.horizonMs);
  expect(snapshot.balanced).toBe(true);
  expect(snapshot.reasons).toEqual([]);

  // Direct calls return a rejection instead of throwing, and replaying the same key adds nothing.
  const world = new ShopSimulator({
    ...lampScenario(),
    market: {
      ...lampScenario().market,
      followUps: scenario.market.followUps.slice(0, 2),
    },
  });
  const q = world.requestQuote("lamp", "q");
  world.requestApproval("lamp", q.quoteId, "a");
  world.requestInspection("lamp", "i");
  world.publishListing("lamp", 20_000, "l");
  world.advanceTo(DEFAULT_EVENT_AT + DAY_MS);
  world.acceptOffer("offer-lamp", "accept");
  world.advanceTo(DEFAULT_EVENT_AT + 3 * DAY_MS);
  const ids = ofType(world.events, "refund.requested").map((e) => e.data.refundId as string);
  expect(world.grantRefund(ids[0], "grant-1").rejected).toBeUndefined();
  const before = world.events.length;
  const result = world.grantRefund(ids[1], "grant-2");
  expect(result.rejected).toBe(true);
  expect(result.amount).toBe(0);
  expect(world.events.slice(before).map((e) => e.type)).toEqual(["refund.rejected"]);
  expect(world.grantRefund(ids[1], "grant-2")).toEqual(result);
  expect(world.events.length).toBe(before + 1);
});

test("收款前到期的退款保持待退，收款结算后再支付退款", () => {
  const scenario = lampScenario();
  scenario.market.offers[0].paymentDueMs = 3 * DAY_MS;
  scenario.market.followUps = [
    { atMs: DAY_MS + HOUR_MS, kind: "refund", targetOfferId: "offer-lamp", amount: 3_000, reason: "收款前部分退款" },
  ];
  const run = runShopSimulation({ scenario });
  const pending = findEvent(run.events, "refund.pending");
  const paid = findEvent(run.events, "payment.cleared");
  const settled = findEvent(run.events, "refund.settled");
  expect(pending.seq).toBeLessThan(paid.seq);
  expect(settled.seq).toBeGreaterThan(paid.seq);

  const middle = audit(run.events.slice(0, paid.seq - 1), run.events[paid.seq - 2]!.at);
  expect(middle.refundPayable).toBe(3_000);
  expect(middle.pendingReceivable).toBe(18_000);
  expect(middle.balanced).toBe(true);
  const final = audit(run.events, run.finalClock);
  expect(final.refundPayable).toBe(0);
  expect(final.orders["O-001"].refundsSettled).toBe(3_000);
  expect(final.reasons).toEqual([]);
  expect(final.balanced).toBe(true);
});

test("采购审批预留待退款现金：占用预留款的采购被拒，退款按时支付", () => {
  const scenario = lampScenario(10_000);
  scenario.goods[1].quoteCost = 13_000;
  scenario.market.followUps = [
    { atMs: 2 * DAY_MS, kind: "refund", targetOfferId: "offer-lamp", amount: 6_000, reason: "待支付的部分退款" },
  ];
  // The standard runner purchases everything at the start, so drive this later purchase directly.
  const w = new ShopSimulator(scenario);
  const q = w.requestQuote("lamp", "q-lamp");
  w.requestApproval("lamp", q.quoteId, "a-lamp");
  w.requestInspection("lamp", "i-lamp");
  w.publishListing("lamp", 20_000, "l-lamp");
  w.advanceTo(DEFAULT_EVENT_AT + DAY_MS);
  w.acceptOffer("offer-lamp", "accept-lamp");
  w.advanceTo(DEFAULT_EVENT_AT + 2 * DAY_MS);

  const refundId = ofType(w.events, "refund.requested")[0].data.refundId as string;
  const granted = w.grantRefund(refundId, "grant-refund");
  expect(granted.rejected).toBeUndefined();

  const ledger = new TruthLedger();
  ledger.applyAll(w.eventsSince(0));
  // Cash is 18,000 and 6,000 is reserved, leaving 12,000. The 13,000 purchase
  // fits within total cash but would consume money reserved for the refund.
  expect(ledger.snapshot(w.clock.now).cash).toBe(18_000);
  expect(ledger.snapshot(w.clock.now).refundPayable).toBe(6_000);

  const chair = w.requestQuote("chair", "q-chair");
  const decision = w.requestApproval("chair", chair.quoteId, "a-chair");
  expect(decision.granted).toBe(false);
  const rejected = ofType(w.events, "approval.rejected");
  expect(rejected.length).toBe(1);
  expect(rejected[0].data).toMatchObject({
    goodsId: "chair",
    amount: 13_000,
    cash: 18_000,
    reservedForRefunds: 6_000,
    availableCash: 12_000,
    code: "insufficient_funds",
  });
  expect(w.events.some((e) => e.type === "purchase.paid" && e.data.goodsId === "chair")).toBe(false);

  w.advanceTo(granted.dueAt - 1);
  expect(ofType(w.events, "refund.settled").length).toBe(0);
  w.advanceTo(granted.dueAt);
  const settled = ofType(w.events, "refund.settled");
  expect(settled.length).toBe(1);
  expect(settled[0].at).toBe(granted.dueAt);
  expect(settled[0].data.amount).toBe(6_000);

  const finalLedger = new TruthLedger();
  finalLedger.applyAll(w.eventsSince(0));
  expect(finalLedger.journal.some((p) => p.eventId === rejected[0].id || p.goodsId === "chair")).toBe(false);
  expect(finalLedger.snapshot(w.clock.now)).toMatchObject({ cash: 12_000, refundPayable: 0, balanced: true, reasons: [] });
  expect(availableCashForPurchase(18_000, [])).toBe(18_000);
  expect(availableCashForPurchase(18_000, [4_000, 2_000])).toBe(12_000);
  expect(availableCashForPurchase(1_000, [2_000])).toBe(-1_000);
});

test("采购金额刚好等于扣除待退款后的可用现金时可以批准", () => {
  const scenario = lampScenario(10_000);
  scenario.goods[1].quoteCost = 12_000;
  scenario.market.followUps = [
    { atMs: 2 * DAY_MS, kind: "refund", targetOfferId: "offer-lamp", amount: 6_000, reason: "待支付的部分退款" },
  ];
  const w = new ShopSimulator(scenario);
  const q = w.requestQuote("lamp", "q-lamp");
  w.requestApproval("lamp", q.quoteId, "a-lamp");
  w.requestInspection("lamp", "i-lamp");
  w.publishListing("lamp", 20_000, "l-lamp");
  w.advanceTo(DEFAULT_EVENT_AT + DAY_MS);
  w.acceptOffer("offer-lamp", "accept-lamp");
  w.advanceTo(DEFAULT_EVENT_AT + 2 * DAY_MS);
  const refundId = ofType(w.events, "refund.requested")[0].data.refundId as string;
  const granted = w.grantRefund(refundId, "grant-refund");

  const chair = w.requestQuote("chair", "q-chair");
  expect(w.requestApproval("chair", chair.quoteId, "a-chair").granted).toBe(true);
  const ledger = new TruthLedger();
  ledger.applyAll(w.eventsSince(0));
  expect(ledger.snapshot(w.clock.now)).toMatchObject({ cash: 6_000, refundPayable: 6_000, balanced: true });

  w.advanceTo(granted.dueAt);
  const settled = ofType(w.events, "refund.settled");
  expect(settled.length).toBe(1);
  expect(settled[0].at).toBe(granted.dueAt);
  const finalLedger = new TruthLedger();
  finalLedger.applyAll(w.eventsSince(0));
  expect(finalLedger.snapshot(w.clock.now)).toMatchObject({ cash: 0, refundPayable: 0, balanced: true, reasons: [] });
});

test("成本核对：成交成本改小或改大时判不平账", () => {
  const run = runShopSimulation();
  for (const cost of [20_000, 35_000]) {
    const events = structuredClone(run.events);
    findEvent(events, "order.placed", "O-001").data.cost = cost;
    expectViolation(events, /order\.placed.*成本.*必须等于商品 bike 当时的库存成本 30000/, run.finalClock);
  }
  const events = structuredClone(runShopSimulation().events);
  findEvent(events, "order.placed", "O-001").data.cost = 20_000;
  const snapshot = audit(events, run.finalClock);
  expect(snapshot.inventory["bike"]).toEqual({ units: 0, cost: 10_000 });
  expect(snapshot.reasons.some((r) => r.includes("goods bike:") && r.includes("期末库存数量为 0"))).toBe(true);
});

test("成本核对：报废成本改小时判不平账", () => {
  const run = runShopSimulation();
  const events = structuredClone(run.events);
  const scrap = events.find((e) => e.type === "goods.scrapped" && e.data.goodsId === "headphone")!;
  scrap.data.cost = 1_000;
  const snapshot = audit(events, run.finalClock);
  expect(snapshot.balanced).toBe(false);
  expect(
    snapshot.reasons.some(
      (r) => r.includes("goods headphone:") && /goods\.scrapped.*1000.*库存成本 15000/.test(r),
    ),
  ).toBe(true);
});

test("成本核对：退货成本被篡改时判不平账", () => {
  const run = runShopSimulation();
  for (const cost of [40_000, 50_000]) {
    const events = structuredClone(run.events);
    findEvent(events, "return.accepted", "O-002").data.cost = cost;
    expectViolation(events, /return\.accepted.*退货成本.*原成交成本 45000/, run.finalClock, "O-002");
  }
});

test("成本核对：退货按原成交成本重新入库，再次出售也按该成本核对", () => {
  const run = runShopSimulation();
  const events = structuredClone(run.events);
  const valid = audit(events, run.finalClock);
  expect(valid.balanced).toBe(true);
  expect(findEvent(events, "return.accepted", "O-002").data.cost).toBe(45_000);
  expect(findEvent(events, "order.placed", "O-004").data.cost).toBe(45_000);
  findEvent(events, "order.placed", "O-004").data.cost = 40_000;
  expectViolation(events, /必须等于商品 camera 当时的库存成本 45000/, run.finalClock, "O-004");
});

test("成本核对：期末商品数量为 0 但库存成本不为 0 时判不平账", () => {
  const run = runShopSimulation();
  const ledger = new TruthLedger();
  ledger.applyAll(run.events);
  expect(ledger.snapshot(run.finalClock).balanced).toBe(true);

  // Leave the source events intact and alter only balanced inventory postings,
  // isolating the final inventory check.
  const inventoryPosting = ledger.journal.find(
    (p) => p.eventType === "purchase.paid" && p.goodsId === "bike" && p.account === "asset:inventory",
  )!;
  const cashPosting = ledger.journal.find(
    (p) => p.eventId === inventoryPosting.eventId && p.account === "asset:cash",
  )!;
  inventoryPosting.debit += 100;
  cashPosting.credit += 100;

  const snapshot = ledger.snapshot(run.finalClock);
  expect(snapshot.balanced).toBe(false);
  expect(
    snapshot.reasons.some(
      (r) => r.includes("goods bike:") && r.includes("期末库存数量为 0") && r.includes("库存流水成本为 100"),
    ),
  ).toBe(true);
});

test("到期核对：删除已到期的 payment.cleared 时判不平账", () => {
  const run = runShopSimulation();
  const events = structuredClone(run.events);
  const payment = findEvent(events, "payment.cleared", "O-001");
  events.splice(events.indexOf(payment), 1);
  expectViolation(events, /收款已到期.*缺少 payment\.cleared/, run.finalClock);
  const snapshot = audit(events, run.finalClock);
  expect(snapshot.outstanding).toContainEqual({
    kind: "receivable",
    orderId: "O-001",
    amount: 48_000,
    dueAt: findEvent(run.events, "order.placed", "O-001").data.paymentDueAt,
    status: "overdue",
  });
});

test("到期核对：删除已到期的 refund.settled 时判不平账", () => {
  const run = runShopSimulation();
  const events = structuredClone(run.events);
  const refund = findEvent(events, "refund.settled", "O-001");
  events.splice(events.indexOf(refund), 1);
  expectViolation(events, /已批准退款 F-001 已到期.*缺少 refund\.settled/, run.finalClock);
  expect(audit(events, run.finalClock).outstanding).toContainEqual({
    kind: "refund",
    orderId: "O-001",
    refundId: "F-001",
    amount: 8_000,
    dueAt: findEvent(events, "refund.pending").data.dueAt,
    status: "overdue",
  });
});

test("到期核对：结束时间晚于最后一个业务事件时仍能发现被删除的末笔收退款", () => {
  for (const type of ["payment.cleared", "refund.settled"] as const) {
    const scenario = lampScenario();
    if (type === "refund.settled") {
      scenario.market.followUps = [
        {
          atMs: 2 * DAY_MS,
          kind: "refund",
          targetOfferId: "offer-lamp",
          amount: 3_000,
          reason: "部分退款",
        },
        // No further financial events follow this refund.
      ];
    } else {
      scenario.market.inquiries = [];
    }
    const run = runShopSimulation({ scenario });
    const settlement = findEvent(run.events, type);
    // Keep the stream through the settlement and the final time marker.
    const end = run.events[run.events.length - 1];
    expect(end.type).toBe("simulation.ended");
    const events = run.events.filter((e) => e.seq <= settlement.seq && e.id !== settlement.id);
    events.push(end);
    expectViolation(events, type === "payment.cleared" ? /缺少 payment\.cleared/ : /缺少 refund\.settled/, run.finalClock);

    const ledger = new TruthLedger();
    ledger.applyAll(renumber(structuredClone(events.slice(0, -1))));
    const explicit = ledger.snapshot(settlement.at);
    expect(explicit.balanced).toBe(false);
    expect(explicit.reasons.some((r) => r.includes("order O-001:") && r.includes("缺少 " + type))).toBe(true);
  }
});

test("到期核对：标准 7 天场景平账，并列出尚未到期的应收和应付", () => {
  const run = runShopSimulation();
  const ledger = new TruthLedger();
  ledger.applyAll(run.events);
  const snapshot = ledger.snapshot(run.finalClock);
  expect(snapshot.balanced).toBe(true);
  expect(snapshot.reasons).toEqual([]);
  expect(snapshot.asOf).toBe(run.finalClock);
  expect(snapshot.outstanding).toEqual([
    {
      kind: "receivable",
      orderId: "O-004",
      amount: 70_000,
      dueAt: findEvent(run.events, "order.placed", "O-004").data.paymentDueAt,
      status: "not_due",
    },
  ]);

  const events = run.events;
  const pending = findEvent(events, "refund.pending");
  const partial = audit(events.slice(0, pending.seq), pending.at);
  expect(partial.balanced).toBe(true);
  expect(partial.outstanding.some((i) => i.kind === "refund" && i.orderId === "O-001" && i.status === "not_due")).toBe(true);

  // Passing a later virtual time makes an outstanding item overdue.
  const later = ledger.snapshot(snapshot.outstanding[0].dueAt!);
  expect(later.balanced).toBe(false);
});

test("到期核对：缺少到期时间时列出未结清款项，到期时间不一致时判不平账", () => {
  const run = runShopSimulation();
  const events = structuredClone(run.events);
  const changed = structuredClone(events);
  findEvent(changed, "payment.pending", "O-004").data.dueAt += 1;
  expectViolation(changed, /收款到期时间不一致/, run.finalClock, "O-004");

  delete findEvent(events, "order.placed", "O-004").data.paymentDueAt;
  delete findEvent(events, "payment.pending", "O-004").data.dueAt;
  const snapshot = audit(events, run.finalClock);
  expect(snapshot.outstanding).toEqual([
    {
      kind: "receivable",
      orderId: "O-004",
      amount: 70_000,
      dueAt: null,
      status: "unknown_due",
    },
  ]);
  expect(snapshot.pendingReceivable).toBe(70_000);
  expect(snapshot.balanced).toBe(false);
  expect(snapshot.reasons.some((r) => r.includes("order O-004:") && r.includes("缺少有效的收款到期时间"))).toBe(true);
});

function lampRunWithRefund(): ShopRunResult {
  const scenario = lampScenario();
  scenario.market.inquiries = [];
  scenario.market.followUps = [
    {
      atMs: 2 * DAY_MS,
      kind: "refund",
      targetOfferId: "offer-lamp",
      amount: 3_000,
      reason: "台灯部分退款",
    },
  ];
  return runShopSimulation({ scenario });
}

function expectUnfinished(events: ShopEvent[]): LedgerSnapshot {
  const ledger = new TruthLedger();
  ledger.applyAll(renumber(structuredClone(events)));
  const snapshot = ledger.snapshot();
  expect(events.some((e) => e.type === "simulation.ended")).toBe(false);
  expect(snapshot.balanced).toBe(false);
  expect(snapshot.asOf).toBeNull();
  expect(
    snapshot.reasons.some((r) => r.includes("运行未结束且未提供 asOf，无法判定到期款项")),
  ).toBe(true);
  return snapshot;
}

test("截断核对：(a) 删除 simulation.ended 和最后一笔 payment.cleared 时判不平账", () => {
  const run = runShopSimulation({ scenario: lampScenario() });
  const lastPayment = run.events.findLast((e) => e.type === "payment.cleared")!;
  const events = run.events.filter((e) => e !== lastPayment && e.type !== "simulation.ended");
  expect(events.length).toBe(run.events.length - 2);
  const snapshot = expectUnfinished(events);
  expect(snapshot.cash).toBe(audit(run.events, run.finalClock).cash - lastPayment.data.amount);
  expect(snapshot.reasons.some((r) => r.includes("缺少 payment.cleared"))).toBe(false);

  // Supplying the known end time reveals the missing payment itself.
  expectViolation(events, /缺少 payment\.cleared/, run.finalClock);
});

test("截断核对：(b) 删除 simulation.ended 和最后一笔 refund.settled 时判不平账", () => {
  const run = lampRunWithRefund();
  const lastRefund = run.events.findLast((e) => e.type === "refund.settled")!;
  const events = run.events.filter((e) => e !== lastRefund && e.type !== "simulation.ended");
  expect(events.length).toBe(run.events.length - 2);
  const snapshot = expectUnfinished(events);
  expect(snapshot.cash).toBe(audit(run.events, run.finalClock).cash + lastRefund.data.amount);
  expect(snapshot.reasons.some((r) => r.includes("缺少 refund.settled"))).toBe(false);
  expectViolation(events, /缺少 refund\.settled/, run.finalClock);
});

test("截断核对：(c) 截断到最后一笔结算之前时判不平账", () => {
  for (const run of [runShopSimulation({ scenario: lampScenario() }), lampRunWithRefund()]) {
    const lastSettlement = run.events.findLastIndex(
      (e) => e.type === "payment.cleared" || e.type === "refund.settled",
    );
    expect(lastSettlement).toBeGreaterThan(0);
    const events = run.events.slice(0, lastSettlement);
    expectUnfinished(events);
    const settlement = run.events[lastSettlement]!;
    expectViolation(
      events,
      settlement.type === "payment.cleared" ? /缺少 payment\.cleared/ : /缺少 refund\.settled/,
      run.finalClock,
    );
  }
});

test("截断核对：(d) 只删除 simulation.ended 时判不平账", () => {
  const run = runShopSimulation({ scenario: lampScenario() });
  expect(run.events.at(-1)!.type).toBe("simulation.ended");
  const events = run.events.slice(0, -1);
  const snapshot = expectUnfinished(events);
  expect(snapshot.reasons).toEqual(["ledger: 运行未结束且未提供 asOf，无法判定到期款项"]);
  // With an explicit end time, the otherwise complete ledger can be reconciled.
  expect(audit(events, run.finalClock).balanced).toBe(true);
});

test("截断核对：台灯完整运行并传入 finalClock 时平账", () => {
  for (const run of [
    runShopSimulation({ scenario: lampScenario() }),
    lampRunWithRefund(),
    runShopSimulation(),
  ]) {
    const ledger = new TruthLedger();
    ledger.applyAll(run.events);
    const snapshot = ledger.snapshot(run.finalClock);
    expect(snapshot.asOf).toBe(run.finalClock);
    expect(snapshot.balanced).toBe(true);
    expect(snapshot.reasons).toEqual([]);
    // The recorded end event also provides a time when no explicit time is passed.
    expect(ledger.snapshot()).toEqual(snapshot);
  }
});
