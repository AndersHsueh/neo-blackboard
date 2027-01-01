import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { reconcileActionsForBoard } from "../schedule-host";
import {
  ActionAdapterRegistry,
  ActionJournal,
  createBuiltinSimulatedRegistry,
  createReadOnlyVerifier,
  SIMULATED_EFFECT_COMMITTED_FILENAME,
  SIMULATED_EXTERNAL_FILENAME,
  SIMULATED_HOLD_AFTER_EFFECT_FILENAME,
  type ActionAdapter,
  type ActionReceipt,
  type AdapterLookupRequest,
  type AdapterLookupResponse,
  type AdapterSendRequest,
  type AdapterSendResponse,
} from "../src/action-journal";
import { Board } from "../src/board";
import { ContractError, type ContractErrorCode } from "../src/contracts-v2";
import { ExecHost } from "../src/exec-host";
import { OwnerControl } from "../src/owner-control";
import { BOARD_DEFAULT_SCHEMA_VERSION } from "../src/storage";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) {
    rmSync(cleanup.pop()!, { recursive: true, force: true });
  }
});

function mkDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

function makeMigratedDb(dir: string, to = 10, project = "shop"): string {
  const dbPath = join(dir, project + ".sqlite");
  const init = new Board(dbPath, project);
  init.close();
  Board.migrate(dbPath, { to });
  return dbPath;
}

function setupOrg(board: Board) {
  board.contracts.createOrganization({
    v: 2,
    project: board.project,
    org: "store",
    by: "boss",
    roles: {
      manager: ["dispatch", "submit"],
      buyer: ["submit"],
    },
  });
  board.register({ agent: "boss", read: ["room", "alerts"], publish: ["room", "alerts"] });
  board.register({ agent: "mgr1", read: ["room"], publish: ["room"] });
  board.contracts.appoint({ v: 2, project: board.project, org: "store", role: "manager", agent: "mgr1", by: "boss" });
}

async function expectContractErrorAsync(fn: () => Promise<unknown>, code: ContractErrorCode, msgPart?: string) {
  let caught: ContractError | undefined;
  try {
    await fn();
  } catch (e) {
    caught = e as ContractError;
  }
  expect(caught).toBeInstanceOf(ContractError);
  expect(caught!.code).toBe(code);
  if (msgPart) expect(caught!.message).toContain(msgPart);
  return caught!;
}

function expectContractError(fn: () => unknown, code: ContractErrorCode, msgPart?: string) {
  let caught: ContractError | undefined;
  try {
    fn();
  } catch (e) {
    caught = e as ContractError;
  }
  expect(caught).toBeInstanceOf(ContractError);
  expect(caught!.code).toBe(code);
  if (msgPart) expect(caught!.message).toContain(msgPart);
  return caught!;
}

function makeReceipt(req: AdapterSendRequest | AdapterLookupRequest, externalId: string, leaseGen?: number): ActionReceipt {
  return {
    externalId,
    idempotencyKey: req.idempotencyKey,
    paramsDigest: req.paramsDigest,
    amountMinor: req.amountMinor,
    currency: req.currency,
    leaseGen,
    occurredAt: 1_700_000_000_000,
  };
}

// T1: Timeout after remote succeeded -> query-first reconciliation closes as succeeded with zero duplicate send
test("#14 T1 (10.1A/10.2A/10.3A): timeout after remote execution reconciles via lookup first with zero duplicate send and syncs OwnerControl", async () => {
  const dir = mkDir("nb-i14-t1-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = 1_700_000_000_000;
  const board = new Board(dbPath, "shop");
  const oc = new OwnerControl(board, join(dir, "owner-control.sqlite"), { now: () => now });
  const journal = new ActionJournal(board, join(dir, "state", "actions.sqlite"), {
    now: () => now,
    ownerControl: oc,
    sleep: async () => {},
  });
  try {
    setupOrg(board);
    const boss = { kind: "host" as const, actor: "boss" };
    const mgr = { kind: "host" as const, actor: "mgr1" };
    const req = oc.requestPurchase(mgr, {
      org: "store",
      item: "sku-lens",
      amount: 1200,
      quantity: 1,
      conditions: {},
      expiresAt: now + 60_000,
    });
    const bind = { project: "shop", item: "sku-lens", amount: 1200, quantity: 1, conditions: {} };
    oc.approvePurchase(boss, req.id, bind);
    const consumed = oc.consumeForExecution(req.id, bind, "mgr1");

    let sendCount = 0;
    let lookupCount = 0;
    const remoteStore = new Map<string, ActionReceipt>();
    const registry = new ActionAdapterRegistry();
    const adapter: ActionAdapter = {
      id: "vendor-order",
      version: "1.0.0",
      idempotent: true,
      async send(r): Promise<AdapterSendResponse> {
        sendCount++;
        // Remote succeeded, but response timed out before returning!
        remoteStore.set(r.idempotencyKey, makeReceipt(r, "ext-ord-001", r.leaseGen));
        throw new Error("ETIMEDOUT");
      },
      async lookup(r): Promise<AdapterLookupResponse> {
        lookupCount++;
        const rec = remoteStore.get(r.idempotencyKey);
        return rec ? { outcome: "succeeded", receipt: rec } : { outcome: "not_found_confirmed" };
      },
    };
    registry.registerHostAdapter(adapter);

    const res = await journal.executeAction(registry, {
      actionId: "buy-lens-1",
      kind: "purchase",
      adapterId: "vendor-order",
      params: { item: "sku-lens", qty: 1 },
      amountMinor: 120000,
      currency: "CNY",
      authorizationId: req.id,
      executionToken: consumed.executionToken,
    });
    expect(res.reconciled).toBe(true);
    expect(res.action.status).toBe("succeeded");
    expect(res.action.receipt?.externalId).toBe("ext-ord-001");
    expect(sendCount).toBe(1);
    expect(lookupCount).toBe(1);

    // OwnerControl synced to executed
    expect(oc.getAuthorization(req.id)?.executionState).toBe("executed");

    // Re-calling executeAction with same actionId returns cached succeeded receipt without sending again
    const replay = await journal.executeAction(registry, {
      actionId: "buy-lens-1",
      kind: "purchase",
      adapterId: "vendor-order",
      params: { item: "sku-lens", qty: 1 },
      amountMinor: 120000,
      currency: "CNY",
      authorizationId: req.id,
    });
    expect(replay.sent).toBe(false);
    expect(replay.action.status).toBe("succeeded");
    expect(sendCount).toBe(1);
  } finally {
    journal.close();
    oc.close();
    board.close();
  }
});

// T2: Idempotent adapter timeout + not_found_confirmed -> resend with SAME idempotency_key; expired key -> frozen
test("#14 T2 (10.3A): idempotent adapter queries first, resends with SAME idempotency_key on not_found_confirmed, and freezes if key expired", async () => {
  const dir = mkDir("nb-i14-t2-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = 1_700_000_000_000;
  const board = new Board(dbPath, "shop");
  const journal = new ActionJournal(board, join(dir, "actions.sqlite"), {
    now: () => now,
    sleep: async () => {},
  });
  try {
    const sentKeys: string[] = [];
    let sendCount = 0;
    let lookupCount = 0;
    const registry = new ActionAdapterRegistry();
    registry.registerHostAdapter({
      id: "idem-order",
      version: "1.0.0",
      idempotent: true,
      async send(r): Promise<AdapterSendResponse> {
        sendCount++;
        sentKeys.push(r.idempotencyKey);
        if (sendCount === 1) return { outcome: "timeout", reason: "socket_timeout" };
        return { outcome: "succeeded", receipt: makeReceipt(r, "ext-ord-2", r.leaseGen) };
      },
      async lookup(): Promise<AdapterLookupResponse> {
        lookupCount++;
        return { outcome: "not_found_confirmed" };
      },
    });

    const res = await journal.executeAction(registry, {
      actionId: "ord-retry-1",
      kind: "order",
      adapterId: "idem-order",
      params: { orderNo: "O1" },
      amountMinor: 5000,
      currency: "CNY",
    });
    expect(res.action.status).toBe("succeeded");
    expect(lookupCount).toBe(1);
    expect(sendCount).toBe(2);
    expect(sentKeys[0]).toBe(sentKeys[1]);

    // Expired idempotency key -> must freeze instead of resending
    let expSendCount = 0;
    registry.registerHostAdapter({
      id: "idem-exp",
      version: "1.0.0",
      idempotent: true,
      async send(): Promise<AdapterSendResponse> {
        expSendCount++;
        now += 20 * 60 * 1000; // advance past 10-min TTL during send
        return { outcome: "timeout" };
      },
      async lookup(): Promise<AdapterLookupResponse> {
        return { outcome: "not_found_confirmed" };
      },
    });
    const expRes = await journal.executeAction(registry, {
      actionId: "ord-exp-1",
      kind: "order",
      adapterId: "idem-exp",
      params: { orderNo: "O2" },
      amountMinor: 5000,
      currency: "CNY",
      idempotencyTtlMs: 60_000,
    });
    expect(expRes.action.status).toBe("frozen");
    expect(expRes.action.failureReason).toBe("idempotency_key_expired");
    expect(expSendCount).toBe(1);
  } finally {
    journal.close();
    board.close();
  }
});

// T3: Non-idempotent adapter freezes on not_found_confirmed; host decides retry (same key) or terminate (failed_confirmed)
test("#14 T3 (10.11A): non-idempotent adapter freezes on not_found_confirmed; host approves retry with original key or terminates without restoring authorization", async () => {
  const dir = mkDir("nb-i14-t3-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = 1_700_000_000_000;
  const board = new Board(dbPath, "shop");
  const oc = new OwnerControl(board, join(dir, "owner-control.sqlite"), { now: () => now });
  const journal = new ActionJournal(board, join(dir, "actions.sqlite"), {
    now: () => now,
    ownerControl: oc,
    sleep: async () => {},
  });
  try {
    setupOrg(board);
    const boss = { kind: "host" as const, actor: "boss" };
    const mgr = { kind: "host" as const, actor: "mgr1" };

    const sentKeys: string[] = [];
    let sendCalls = 0;
    const registry = new ActionAdapterRegistry();
    registry.registerHostAdapter({
      id: "non-idem-msg",
      version: "1.0.0",
      idempotent: false,
      async send(r): Promise<AdapterSendResponse> {
        sendCalls++;
        sentKeys.push(r.idempotencyKey);
        if (sendCalls === 1) return { outcome: "timeout" };
        return { outcome: "succeeded", receipt: makeReceipt(r, "ext-msg-1", r.leaseGen) };
      },
      async lookup(): Promise<AdapterLookupResponse> {
        return { outcome: "not_found_confirmed" };
      },
    });

    // 1. Auto-freezes on not_found_confirmed
    const first = await journal.executeAction(registry, {
      actionId: "msg-1",
      kind: "message",
      adapterId: "non-idem-msg",
      params: { to: "cust-1", body: "shipped" },
    });
    expect(first.action.status).toBe("frozen");
    expect(first.action.failureReason).toBe("non_idempotent_not_found_awaiting_host");
    expect(sendCalls).toBe(1);

    // Non-host rejected
    await expectContractErrorAsync(
      () =>
        journal.hostResolveFrozenAction(
          { kind: "board_message", author: "boss", text: "retry" },
          registry,
          { actionId: "msg-1", decision: "approve_retry_same_key" },
        ),
      "FORBIDDEN",
    );
    await expectContractErrorAsync(
      () => journal.hostResolveFrozenAction(mgr, registry, { actionId: "msg-1", decision: "approve_retry_same_key" }),
      "FORBIDDEN",
    );

    // Host approves retry using ORIGINAL idempotency key (10.11A)
    const retried = await journal.hostResolveFrozenAction(boss, registry, {
      actionId: "msg-1",
      decision: "approve_retry_same_key",
      reason: "verified not sent",
    });
    expect(retried.status).toBe("succeeded");
    expect(sendCalls).toBe(2);
    expect(sentKeys[0]).toBe(sentKeys[1]);

    // 2. Host terminates frozen purchase -> failed_confirmed, OwnerControl execution_failed (never restored to approved)
    const req = oc.requestPurchase(mgr, {
      org: "store",
      item: "sku-tripod",
      amount: 300,
      quantity: 1,
      conditions: {},
      expiresAt: now + 60_000,
    });
    const bind = { project: "shop", item: "sku-tripod", amount: 300, quantity: 1, conditions: {} };
    oc.approvePurchase(boss, req.id, bind);
    const consumed = oc.consumeForExecution(req.id, bind, "mgr1");

    registry.registerHostAdapter({
      id: "non-idem-buy",
      version: "1.0.0",
      idempotent: false,
      async send(): Promise<AdapterSendResponse> {
        return { outcome: "timeout" };
      },
      async lookup(): Promise<AdapterLookupResponse> {
        return { outcome: "not_found_confirmed" };
      },
    });
    const buyFrozen = await journal.executeAction(registry, {
      actionId: "buy-tripod-1",
      kind: "purchase",
      adapterId: "non-idem-buy",
      params: { item: "sku-tripod" },
      amountMinor: 30000,
      currency: "CNY",
      authorizationId: req.id,
      executionToken: consumed.executionToken,
    });
    expect(buyFrozen.action.status).toBe("frozen");

    const terminated = await journal.hostResolveFrozenAction(boss, registry, {
      actionId: "buy-tripod-1",
      decision: "terminate_failed",
      reason: "do not retry",
      executionToken: consumed.executionToken,
    });
    expect(terminated.status).toBe("failed_confirmed");
    const authAfter = oc.getAuthorization(req.id)!;
    expect(authAfter.status).toBe("consumed");
    expect(authAfter.executionState).toBe("execution_failed");
  } finally {
    journal.close();
    oc.close();
    board.close();
  }
});

// T4: Lookup retries 3x on transient errors -> frozen; not_found_uncertain -> frozen; receipt mismatch -> frozen
test("#14 T4: lookup retries 3x before freezing, not_found_uncertain freezes, and receipt mismatch freezes", async () => {
  const dir = mkDir("nb-i14-t4-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = 1_700_000_000_000;
  const board = new Board(dbPath, "shop");
  const journal = new ActionJournal(board, join(dir, "actions.sqlite"), {
    now: () => now,
    sleep: async () => {},
  });
  try {
    const registry = new ActionAdapterRegistry();
    let flakyLookups = 0;
    registry.registerHostAdapter({
      id: "flaky-lookup",
      version: "1.0.0",
      idempotent: true,
      async send(): Promise<AdapterSendResponse> {
        return { outcome: "timeout" };
      },
      async lookup(): Promise<AdapterLookupResponse> {
        flakyLookups++;
        throw new Error("ECONNRESET");
      },
    });
    const r1 = await journal.executeAction(registry, {
      actionId: "flaky-1",
      kind: "order",
      adapterId: "flaky-lookup",
      params: { k: 1 },
      amountMinor: 100,
    });
    expect(r1.action.status).toBe("frozen");
    expect(r1.action.failureReason).toBe("lookup_exhausted");
    expect(flakyLookups).toBe(3);

    registry.registerHostAdapter({
      id: "uncertain-lookup",
      version: "1.0.0",
      idempotent: true,
      async send(): Promise<AdapterSendResponse> {
        return { outcome: "timeout" };
      },
      async lookup(): Promise<AdapterLookupResponse> {
        return { outcome: "not_found_uncertain" };
      },
    });
    const r2 = await journal.executeAction(registry, {
      actionId: "unc-1",
      kind: "order",
      adapterId: "uncertain-lookup",
      params: { k: 2 },
      amountMinor: 100,
    });
    expect(r2.action.status).toBe("frozen");
    expect(r2.action.failureReason).toBe("reconcile_not_found_uncertain");

    registry.registerHostAdapter({
      id: "tampered-receipt",
      version: "1.0.0",
      idempotent: true,
      async send(r): Promise<AdapterSendResponse> {
        return {
          outcome: "succeeded",
          receipt: { ...makeReceipt(r, "ext-bad", r.leaseGen), amountMinor: r.amountMinor + 999 },
        };
      },
      async lookup(): Promise<AdapterLookupResponse> {
        return { outcome: "not_found_confirmed" };
      },
    });
    const r3 = await journal.executeAction(registry, {
      actionId: "bad-rec-1",
      kind: "order",
      adapterId: "tampered-receipt",
      params: { k: 3 },
      amountMinor: 100,
    });
    expect(r3.action.status).toBe("frozen");
    expect(r3.action.failureReason).toContain("receipt_mismatch:amount_minor_mismatch");
  } finally {
    journal.close();
    board.close();
  }
});

// T5: ACTION_CONFLICT on params mismatch and duplicate purchase authorizationId
test("#14 T5: ACTION_CONFLICT on mismatched params or duplicate purchase authorizationId with zero extra send", async () => {
  const dir = mkDir("nb-i14-t5-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const board = new Board(dbPath, "shop");
  const journal = new ActionJournal(board, join(dir, "actions.sqlite"), { sleep: async () => {} });
  try {
    let sends = 0;
    const registry = new ActionAdapterRegistry();
    registry.registerHostAdapter({
      id: "ok-adapter",
      version: "1.0.0",
      idempotent: true,
      async send(r): Promise<AdapterSendResponse> {
        sends++;
        return { outcome: "succeeded", receipt: makeReceipt(r, "ext-" + sends, r.leaseGen) };
      },
      async lookup(): Promise<AdapterLookupResponse> {
        return { outcome: "not_found_confirmed" };
      },
    });

    await journal.executeAction(registry, {
      actionId: "act-dup",
      kind: "purchase",
      adapterId: "ok-adapter",
      params: { item: "A" },
      amountMinor: 1000,
      authorizationId: "auth-1",
    });
    expect(sends).toBe(1);

    // Same actionId with different params -> ACTION_CONFLICT
    await expectContractErrorAsync(
      () =>
        journal.executeAction(registry, {
          actionId: "act-dup",
          kind: "purchase",
          adapterId: "ok-adapter",
          params: { item: "B" },
          amountMinor: 1000,
          authorizationId: "auth-1",
        }),
      "ACTION_CONFLICT",
    );
    expect(sends).toBe(1);

    // Different actionId reusing same purchase authorizationId -> ACTION_CONFLICT
    await expectContractErrorAsync(
      () =>
        journal.executeAction(registry, {
          actionId: "act-dup-2",
          kind: "purchase",
          adapterId: "ok-adapter",
          params: { item: "A" },
          amountMinor: 1000,
          authorizationId: "auth-1",
        }),
      "ACTION_CONFLICT",
    );
    expect(sends).toBe(1);
  } finally {
    journal.close();
    board.close();
  }
});

// T6: Purchase pause blocks purchase resend while allowing lookup & after_sales, plus pendingSummary by currency
test("#14 T6: purchase pause blocks purchase resend while allowing lookup and after_sales, and pendingSummary aggregates by currency including message=0", async () => {
  const dir = mkDir("nb-i14-t6-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = 1_700_000_000_000;
  const board = new Board(dbPath, "shop");
  const oc = new OwnerControl(board, join(dir, "owner-control.sqlite"), { now: () => now });
  const journal = new ActionJournal(board, join(dir, "actions.sqlite"), {
    now: () => now,
    ownerControl: oc,
    sleep: async () => {},
  });
  try {
    setupOrg(board);
    const boss = { kind: "host" as const, actor: "boss" };
    const registry = new ActionAdapterRegistry();
    let purchaseSends = 0;
    registry.registerHostAdapter({
      id: "pause-test",
      version: "1.0.0",
      idempotent: true,
      async send(r): Promise<AdapterSendResponse> {
        if (r.kind === "purchase") {
          purchaseSends++;
          // Pause kicks in while purchase is in-flight!
          oc.pause(boss, { scope: "purchase", reason: "stop buys" });
          return { outcome: "timeout" };
        }
        return { outcome: "succeeded", receipt: makeReceipt(r, "ext-as-1", r.leaseGen) };
      },
      async lookup(): Promise<AdapterLookupResponse> {
        return { outcome: "not_found_confirmed" };
      },
    });

    const pRes = await journal.executeAction(registry, {
      actionId: "buy-paused-1",
      kind: "purchase",
      adapterId: "pause-test",
      params: { item: "X" },
      amountMinor: 25000,
      currency: "CNY",
    });
    expect(pRes.action.status).toBe("frozen");
    expect(pRes.action.failureReason).toBe("purchase_paused");
    expect(purchaseSends).toBe(1);

    // after_sales continues normally during purchase pause
    const asRes = await journal.executeAction(registry, {
      actionId: "after-sales-1",
      kind: "after_sales",
      adapterId: "pause-test",
      params: { ticket: "T1" },
      amountMinor: 0,
      currency: "CNY",
    });
    expect(asRes.action.status).toBe("succeeded");

    // Add a frozen USD order and a frozen message (amountMinor=0) for pendingSummary
    registry.registerHostAdapter({
      id: "always-freeze",
      version: "1.0.0",
      idempotent: false,
      async send(): Promise<AdapterSendResponse> {
        return { outcome: "timeout" };
      },
      async lookup(): Promise<AdapterLookupResponse> {
        return { outcome: "not_found_confirmed" };
      },
    });
    await journal.executeAction(registry, {
      actionId: "usd-ord-1",
      kind: "order",
      adapterId: "always-freeze",
      params: { o: 1 },
      amountMinor: 1500,
      currency: "USD",
    });
    await journal.executeAction(registry, {
      actionId: "msg-frozen-1",
      kind: "message",
      adapterId: "always-freeze",
      params: { text: "hi" },
      currency: "CNY",
    });

    const summary = journal.pendingSummary();
    expect(summary.totalCount).toBe(3);
    expect(summary.byStatus.frozen).toBe(3);
    expect(summary.byCurrency).toEqual([
      { currency: "CNY", count: 2, amountMinor: 25000 },
      { currency: "USD", count: 1, amountMinor: 1500 },
    ]);
  } finally {
    journal.close();
    oc.close();
    board.close();
  }
});

// T7: Board schema < v6 refused BEFORE creating actions.sqlite, 0700/0600 permissions, ReadOnlyVerifier isolation
test("#14 T7 (10.1A): refuses board schema < v6 before creating actions.sqlite, enforces 0700/0600 perms, and isolates read-only verifier", async () => {
  const dir = mkDir("nb-i14-t7-");
  const v4Path = join(dir, "v4.sqlite");
  const v4Board = new Board(v4Path, "legacy");
  const actionsPath = join(dir, "no-create-dir", "actions.sqlite");
  try {
    expect(v4Board.storeHandle().schemaVersion).toBe(BOARD_DEFAULT_SCHEMA_VERSION);
    expectContractError(() => new ActionJournal(v4Board, actionsPath), "SCHEMA_UPGRADE_REQUIRED");
    expect(existsSync(actionsPath)).toBe(false);
    expect(existsSync(join(dir, "no-create-dir"))).toBe(false);
    expect(v4Board.storeHandle().schemaVersion).toBe(BOARD_DEFAULT_SCHEMA_VERSION);
  } finally {
    v4Board.close();
  }

  // Permissions & ReadOnlyVerifier
  const v10Path = makeMigratedDb(dir, 10, "shop");
  const board = new Board(v10Path, "shop");
  const secDir = join(dir, "sec-actions");
  const secDb = join(secDir, "actions.sqlite");
  const journal = new ActionJournal(board, secDb, { sleep: async () => {} });
  try {
    expect(statSync(secDir).mode & 0o777).toBe(0o700);
    expect(statSync(secDb).mode & 0o777).toBe(0o600);

    const registry = new ActionAdapterRegistry();
    registry.registerHostAdapter({
      id: "ro-test",
      version: "1.0.0",
      idempotent: true,
      async send(): Promise<AdapterSendResponse> {
        return { outcome: "timeout" };
      },
      async lookup(): Promise<AdapterLookupResponse> {
        return { outcome: "not_found_uncertain" };
      },
    });
    await journal.executeAction(registry, {
      actionId: "ro-act-1",
      kind: "order",
      adapterId: "ro-test",
      params: { x: 1 },
      amountMinor: 500,
    });
    const verifier = createReadOnlyVerifier(journal, registry);
    expect(Object.keys(verifier).sort()).toEqual(["inspectAction", "listPending", "lookupReadOnly", "pendingSummary"]);
    expect("send" in verifier).toBe(false);
    const looked = await verifier.lookupReadOnly("ro-act-1");
    expect(looked.outcome).toBe("not_found_uncertain");
  } finally {
    journal.close();
    board.close();
  }
});

// T8: schedule-host tick reconciliation (N=5, 1000ms budget, 200ms busy_timeout skip) & exec-host startup recovery
test("#14 T8 (10.4B + §11): schedule-host tick reconciles <=5 actions read-only, skips when locked, and exec-host reconciles on startup", async () => {
  const dir = mkDir("nb-i14-t8-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const actionsDbPath = join(dir, "actions.sqlite");
  const board = new Board(dbPath, "shop");
  const journal = new ActionJournal(board, actionsDbPath, { sleep: async () => {} });
  try {
    let lookupCalls = 0;
    let sendCalls = 0;
    const remote = new Map<string, ActionReceipt>();
    const registry = new ActionAdapterRegistry();
    registry.registerHostAdapter({
      id: "tick-adapter",
      version: "1.0.0",
      idempotent: true,
      async send(r): Promise<AdapterSendResponse> {
        sendCalls++;
        remote.set(r.idempotencyKey, makeReceipt(r, "ext-tick-" + r.actionId, r.leaseGen));
        return { outcome: "timeout" };
      },
      async lookup(r): Promise<AdapterLookupResponse> {
        lookupCalls++;
        const rec = remote.get(r.idempotencyKey);
        return rec ? { outcome: "succeeded", receipt: rec } : { outcome: "not_found_confirmed" };
      },
    });

    // Seed 7 unknown actions directly via SQL so lookup hasn't resolved them yet
    const seedDb = new Database(actionsDbPath);
    const now = Date.now();
    try {
      for (let i = 1; i <= 7; i++) {
        const aid = "tick-act-" + i;
        const paramsJson = JSON.stringify({ i });
        const ik = "ik-tick-" + i;
        const digest = "d".repeat(64);
        remote.set(ik, {
          externalId: "ext-" + aid,
          idempotencyKey: ik,
          paramsDigest: digest,
          amountMinor: 100 * i,
          currency: "CNY",
        });
        seedDb
          .query(
            "INSERT INTO business_actions(" +
              "id,project,action_id,kind,authorization_id,params_digest,params_json,amount_minor,currency," +
              "adapter_id,adapter_version,idempotency_key,idempotency_expires_at,status,lease_gen,created_at,updated_at" +
              ") VALUES (?,?,?,'order',NULL,?,?,?,'CNY','tick-adapter','1.0.0',?,?,'unknown',1,?,?)",
          )
          .run("id-" + i, "shop", aid, digest, paramsJson, 100 * i, ik, now + 60_000, now + i, now + i);
      }
    } finally {
      seedDb.close();
    }

    // 1. schedule-host tick reconciles at most N=5 actions, never sends
    const tick1 = await reconcileActionsForBoard(board, actionsDbPath, registry);
    expect(tick1.skippedBusy).toBe(false);
    expect(tick1.reconciled).toBe(5);
    expect(sendCalls).toBe(0);
    expect(lookupCalls).toBe(5);
    expect(journal.pendingSummary().totalCount).toBe(2);

    // 2. When actions.sqlite is exclusively locked, reconcileActionsForBoard skips cleanly after ~200ms busy_timeout
    const locker = new Database(actionsDbPath);
    try {
      locker.exec("BEGIN EXCLUSIVE");
      const t0 = Date.now();
      const lockedTick = await reconcileActionsForBoard(board, actionsDbPath, registry);
      const elapsed = Date.now() - t0;
      expect(lockedTick.skippedBusy).toBe(true);
      expect(elapsed).toBeLessThan(2000);
    } finally {
      try { locker.exec("ROLLBACK"); } catch { /* ignore */ }
      locker.close();
    }

    // 3. ExecHost startup recovery reconciles the remaining 2 unknown actions read-only (no send)
    const execHost = new ExecHost({
      dbPath,
      project: "shop",
      host: "boss",
      actorRoot: join(dir, "actors"),
      actionsDbPath,
      actionRegistry: registry,
    });
    const startupRec = await execHost.reconcilePendingActionsOnStartup();
    expect(startupRec.reconciled).toBe(2);
    expect(sendCalls).toBe(0);
    expect(journal.pendingSummary().totalCount).toBe(0);
  } finally {
    journal.close();
    board.close();
  }
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(label: string, pred: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(50);
  }
  throw new Error("timed out waiting for " + label);
}

function readActionStatus(actionsDbPath: string, actionId: string): string | null {
  const db = new Database(actionsDbPath, { readonly: true });
  try {
    return db.query<{ status: string }, [string]>("SELECT status FROM business_actions WHERE action_id=?").get(actionId)?.status ?? null;
  } finally {
    db.close();
  }
}

function simulatedCounts(dir: string): { orders: number; charges: number; effects: number } {
  const p = join(dir, SIMULATED_EXTERNAL_FILENAME);
  if (!existsSync(p)) return { orders: 0, charges: 0, effects: 0 };
  const db = new Database(p, { readonly: true });
  try {
    const r = db
      .query<{ orders: number | null; charges: number | null; effects: number }, []>(
        "SELECT SUM(orders) AS orders, SUM(charges) AS charges, COUNT(*) AS effects FROM simulated_external_effects",
      )
      .get();
    return { orders: r?.orders ?? 0, charges: r?.charges ?? 0, effects: r?.effects ?? 0 };
  } finally {
    db.close();
  }
}

function auditCount(dbPath: string, project: string, action: string): number {
  const board = new Board(dbPath, project);
  try {
    return board.storeHandle().all<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action=?", action)[0]?.n ?? 0;
  } finally {
    board.close();
  }
}

// §11.2 #6: real CLI hosts, no registry passed by the test, SIGKILL between external charge and local writeback
for (const hostKind of ["schedule-host", "exec-host"] as const) {
  test(
    "#14 §11.2 CLI " + hostKind + " reconciles after SIGKILL between simulated charge and local writeback with one order and one charge",
    async () => {
      const dir = mkDir("nb-i14-112-cli-");
      const dbPath = makeMigratedDb(dir, 10, "shop");
      const actionsDbPath = join(dir, "actions.sqlite");
      const board = new Board(dbPath, "shop");
      const journal = new ActionJournal(board, actionsDbPath, { sleep: async () => {} });
      journal.close();
      board.close();
      writeFileSync(join(dir, SIMULATED_HOLD_AFTER_EFFECT_FILENAME), "hold\n");

      const executorScript = [
        'import { Board } from ' + JSON.stringify(resolve(import.meta.dir, "../src/board.ts")) + ';',
        'import { ActionJournal, createBuiltinSimulatedRegistry } from ' + JSON.stringify(resolve(import.meta.dir, "../src/action-journal.ts")) + ';',
        'const board = new Board(' + JSON.stringify(dbPath) + ', "shop");',
        'const journal = new ActionJournal(board, ' + JSON.stringify(actionsDbPath) + ');',
        'const registry = createBuiltinSimulatedRegistry(' + JSON.stringify(dir) + ');',
        'await journal.executeAction(registry, { actionId: "cli-buy-1", kind: "purchase", adapterId: "purchase", params: { simulated: true, item: "sku-cli" }, amountMinor: 4200, currency: "CNY" });',
      ].join("\n");
      const executor = Bun.spawn([process.execPath, "-e", executorScript], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const children: Array<{ kill: (s?: NodeJS.Signals | number) => void; exited: Promise<number> }> = [executor];
      try {
        await waitFor("simulated external effect committed", () => existsSync(join(dir, SIMULATED_EFFECT_COMMITTED_FILENAME)));
        expect(readActionStatus(actionsDbPath, "cli-buy-1")).toBe("sending");
        expect(simulatedCounts(dir)).toEqual({ orders: 1, charges: 1, effects: 1 });

        executor.kill("SIGKILL");
        await executor.exited;
        expect(readActionStatus(actionsDbPath, "cli-buy-1")).toBe("sending");

        const hostArgs =
          hostKind === "schedule-host"
            ? [process.execPath, resolve(import.meta.dir, "../schedule-host.ts"), "--db", dbPath, "--project", "shop", "--tick-ms", "100"]
            : [process.execPath, resolve(import.meta.dir, "../exec-host.ts"), "serve", "--db", dbPath, "--project", "shop", "--host", "boss", "--mode", "resident"];
        const host = Bun.spawn(hostArgs, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        children.push(host);
        await waitFor(hostKind + " reconciliation", () => readActionStatus(actionsDbPath, "cli-buy-1") === "succeeded");
        host.kill("SIGTERM");
        await host.exited;

        // Restart the host again: still exactly one order and one charge, action stays converged.
        const host2 = Bun.spawn(hostArgs, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        children.push(host2);
        await sleep(800);
        host2.kill("SIGTERM");
        await host2.exited;

        expect(readActionStatus(actionsDbPath, "cli-buy-1")).toBe("succeeded");
        expect(simulatedCounts(dir)).toEqual({ orders: 1, charges: 1, effects: 1 });
        const adb = new Database(actionsDbPath, { readonly: true });
        try {
          const sends = adb
            .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM action_attempts WHERE action_id='cli-buy-1' AND attempt_kind='send'")
            .get();
          expect(sends?.n).toBe(0);
        } finally {
          adb.close();
        }
      } finally {
        for (const c of children) {
          try { c.kill("SIGKILL"); } catch { /* already exited */ }
        }
      }
    },
    40_000,
  );
}

test("#14 §11.2 v4 board started through CLI hosts creates no actions.sqlite or simulated-external.sqlite", async () => {
  const dir = mkDir("nb-i14-112-v4-");
  const dbPath = join(dir, "legacy.sqlite");
  const init = new Board(dbPath, "legacy");
  try {
    expect(init.storeHandle().schemaVersion).toBe(BOARD_DEFAULT_SCHEMA_VERSION);
  } finally {
    init.close();
  }
  const before = readdirSync(dir).sort();
  for (const args of [
    [process.execPath, resolve(import.meta.dir, "../schedule-host.ts"), "--db", dbPath, "--tick-ms", "50"],
    [process.execPath, resolve(import.meta.dir, "../exec-host.ts"), "serve", "--db", dbPath, "--project", "legacy", "--host", "boss"],
    [process.execPath, resolve(import.meta.dir, "../exec-host.ts"), "recover", "--db", dbPath, "--project", "legacy", "--host", "boss"],
  ]) {
    const proc = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).not.toBe(0);
    expect(stderr).toContain("SCHEMA_UPGRADE_REQUIRED");
  }
  const after = readdirSync(dir).sort();
  // SQLite may leave -wal/-shm sidecars of the existing v4 board itself; no other file may appear.
  expect(after.filter((f) => f !== "legacy.sqlite-wal" && f !== "legacy.sqlite-shm")).toEqual(before);
  expect(existsSync(join(dir, "actions.sqlite"))).toBe(false);
  expect(existsSync(join(dir, SIMULATED_EXTERNAL_FILENAME))).toBe(false);
}, 20_000);

test("#14 §11.2 migrated board without actions.sqlite started through CLI hosts creates no new database files", async () => {
  const dir = mkDir("nb-i14-112-noactions-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const before = readdirSync(dir).sort();
  const procs = [
    Bun.spawn([process.execPath, resolve(import.meta.dir, "../schedule-host.ts"), "--db", dbPath, "--project", "shop", "--tick-ms", "50"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" }),
    Bun.spawn([process.execPath, resolve(import.meta.dir, "../exec-host.ts"), "serve", "--db", dbPath, "--project", "shop", "--host", "boss", "--mode", "resident"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" }),
  ];
  try {
    await sleep(1500);
  } finally {
    for (const p of procs) p.kill("SIGTERM");
    await Promise.all(procs.map((p) => p.exited));
  }
  const after = readdirSync(dir).sort().filter((f) => !before.includes(f));
  expect(after.filter((f) => f.includes("actions.sqlite") || f.includes(SIMULATED_EXTERNAL_FILENAME))).toEqual([]);
  expect(existsSync(join(dir, "actions.sqlite"))).toBe(false);
  expect(existsSync(join(dir, SIMULATED_EXTERNAL_FILENAME))).toBe(false);
}, 20_000);

test("#14 §11.2 unknown adapter_id keeps its status, audits action.adapter_unavailable once, and stays pending", async () => {
  const dir = mkDir("nb-i14-112-unavail-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const actionsDbPath = join(dir, "actions.sqlite");
  const board = new Board(dbPath, "shop");
  const journal = new ActionJournal(board, actionsDbPath, { sleep: async () => {} });
  try {
    const now = Date.now();
    const seed = new Database(actionsDbPath);
    try {
      seed
        .query(
          "INSERT INTO business_actions(" +
            "id,project,action_id,kind,authorization_id,params_digest,params_json,amount_minor,currency," +
            "adapter_id,adapter_version,idempotency_key,idempotency_expires_at,status,lease_gen,created_at,updated_at" +
            ") VALUES ('id-u','shop','unknown-adapter-1','order',NULL,?,'{\"simulated\":true}',700,'CNY','third-party-x','1.0.0','ik-u',?,'unknown',1,?,?)",
        )
        .run("e".repeat(64), now + 600_000, now, now);
    } finally {
      seed.close();
    }
    const registry = createBuiltinSimulatedRegistry(dir);
    expect(registry.has("third-party-x")).toBe(false);
    for (let i = 0; i < 2; i++) {
      const tick = await journal.reconcilePendingTick(registry);
      expect(tick.reconciled).toBe(0);
    }
    expect(journal.getAction("unknown-adapter-1")?.status).toBe("unknown");
    expect(journal.pendingSummary().totalCount).toBe(1);
    expect(auditCount(dbPath, "shop", "action.adapter_unavailable")).toBe(1);
    expect(existsSync(join(dir, SIMULATED_EXTERNAL_FILENAME))).toBe(false);
    registry.closeSimulatedExternal();
  } finally {
    journal.close();
    board.close();
  }
});

test("#14 §11.2 builtin simulated registry is lazy and rejects non-simulated actions", async () => {
  const dir = mkDir("nb-i14-112-lazy-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const board = new Board(dbPath, "shop");
  const journal = new ActionJournal(board, join(dir, "actions.sqlite"), { sleep: async () => {} });
  try {
    const registry = createBuiltinSimulatedRegistry(dir);
    expect(registry.listIds().sort()).toEqual(["message", "order", "purchase"]);
    expect(existsSync(join(dir, SIMULATED_EXTERNAL_FILENAME))).toBe(false);
    const denied = await journal.executeAction(registry, {
      actionId: "real-1",
      kind: "purchase",
      adapterId: "purchase",
      params: { simulated: false },
      amountMinor: 100,
    });
    expect(denied.action.status).toBe("failed_confirmed");
    expect(registry.simulatedExternalCounts()).toEqual({ orders: 0, charges: 0, messages: 0, effects: 0 });
    const ok = await journal.executeAction(registry, {
      actionId: "sim-msg-1",
      kind: "message",
      adapterId: "message",
      params: { simulated: true, text: "hi" },
    });
    expect(ok.action.status).toBe("succeeded");
    expect(statSync(join(dir, SIMULATED_EXTERNAL_FILENAME)).mode & 0o777).toBe(0o600);
    expect(registry.simulatedExternalCounts().messages).toBe(1);
    registry.closeSimulatedExternal();
  } finally {
    journal.close();
    board.close();
  }
});

// #14 §9.3 stale lease writeback. lease_gen is raised through the product resend path:
// a second executeAction sees the in-flight action, looks up not_found_confirmed, and resends with lease_gen+1.
async function staleLeaseCase(late: "succeeded" | "failed_confirmed" | "timeout") {
  const dir = mkDir("nb-i14-stale-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const board = new Board(dbPath, "shop");
  const journal = new ActionJournal(board, join(dir, "actions.sqlite"), { sleep: async () => {} });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let entered!: () => void;
  const started = new Promise<void>((r) => { entered = r; });
  let sends = 0;
  const registry = new ActionAdapterRegistry();
  registry.registerHostAdapter({
    id: "stale-adapter",
    version: "1.0.0",
    idempotent: true,
    async send(r): Promise<AdapterSendResponse> {
      sends++;
      if (sends === 1) {
        entered();
        await held;
        if (late === "timeout") throw new Error("ETIMEDOUT");
        if (late === "failed_confirmed") return { outcome: "failed_confirmed", reason: "late_failure" };
        return { outcome: "succeeded", receipt: makeReceipt(r, "ext-late", r.leaseGen) };
      }
      return { outcome: "succeeded", receipt: makeReceipt(r, "ext-new-lease", r.leaseGen) };
    },
    async lookup(): Promise<AdapterLookupResponse> {
      return { outcome: "not_found_confirmed" };
    },
  });
  try {
    const first = journal.executeAction(registry, {
      actionId: "stale-1",
      kind: "order",
      adapterId: "stale-adapter",
      params: { simulated: true, item: "x" },
      amountMinor: 100,
      currency: "CNY",
    });
    await started;
    expect(journal.getAction("stale-1")?.leaseGen).toBe(1);

    const second = await journal.executeAction(registry, {
      actionId: "stale-1",
      kind: "order",
      adapterId: "stale-adapter",
      params: { simulated: true, item: "x" },
      amountMinor: 100,
      currency: "CNY",
    });
    const newer = journal.getAction("stale-1")!;
    expect(newer.leaseGen).toBe(2);
    expect(second.action.status).toBe("succeeded");
    expect(newer.status).toBe("succeeded");
    expect(newer.receipt?.externalId).toBe("ext-new-lease");

    release();
    const lateResult = await first;
    const after = journal.getAction("stale-1")!;
    expect(after.status).toBe("succeeded");
    expect(after.leaseGen).toBe(2);
    expect(after.receipt?.externalId).toBe("ext-new-lease");
    expect(lateResult.action.status).toBe("succeeded");
    expect(lateResult.action.receipt?.externalId).toBe("ext-new-lease");
    const stale = journal.listAttempts("stale-1").filter((a) => a.outcomeClass === "stale_lease");
    expect(stale.length).toBeGreaterThanOrEqual(1);
    expect(stale.every((a) => a.leaseGen === 1)).toBe(true);
    expect(sends).toBe(2);
  } finally {
    journal.close();
    board.close();
  }
}

test("#14 §9.3 stale lease success writeback is rejected and records stale_lease", async () => {
  await staleLeaseCase("succeeded");
});

test("#14 §9.3 stale lease failed_confirmed writeback is rejected and records stale_lease", async () => {
  await staleLeaseCase("failed_confirmed");
});

test("#14 §9.3 stale lease timeout writeback is rejected and records stale_lease", async () => {
  await staleLeaseCase("timeout");
});

async function concurrentReplay(idempotent: boolean) {
  const dir = mkDir(idempotent ? "nb-i14-replay-idem-" : "nb-i14-replay-nonidem-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const actionsDbPath = join(dir, "actions.sqlite");
  const board = new Board(dbPath, "shop");
  const journal = new ActionJournal(board, actionsDbPath, { sleep: async () => {} });
  journal.close();
  board.close();
  const effectsPath = join(dir, "effects.sqlite");
  const worker = join(dir, "worker.ts");
  writeFileSync(
    worker,
    [
      'import { Database } from "bun:sqlite";',
      'import { Board } from ' + JSON.stringify(resolve(import.meta.dir, "../src/board.ts")) + ';',
      'import { ActionAdapterRegistry, ActionJournal } from ' + JSON.stringify(resolve(import.meta.dir, "../src/action-journal.ts")) + ';',
      'const effects = new Database(' + JSON.stringify(effectsPath) + ');',
      'effects.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS effects (id INTEGER PRIMARY KEY, idempotency_key TEXT NOT NULL, lease_gen INTEGER NOT NULL)");',
      'const board = new Board(' + JSON.stringify(dbPath) + ', "shop");',
      'const journal = new ActionJournal(board, ' + JSON.stringify(actionsDbPath) + ');',
      'const registry = new ActionAdapterRegistry();',
      'const idempotent = ' + JSON.stringify(idempotent) + ';',
      'registry.registerHostAdapter({',
      '  id: "replay-adapter", version: "1", idempotent,',
      '  async send(r) {',
      '    if (idempotent) {',
      '      const seen = effects.query("SELECT id FROM effects WHERE idempotency_key=?").get(r.idempotencyKey);',
      '      if (!seen) effects.query("INSERT INTO effects(idempotency_key, lease_gen) VALUES (?,?)").run(r.idempotencyKey, r.leaseGen);',
      '    } else {',
      '      effects.query("INSERT INTO effects(idempotency_key, lease_gen) VALUES (?,?)").run(r.idempotencyKey, r.leaseGen);',
      '    }',
      '    await Bun.sleep(30);',
      '    return { outcome: "succeeded", receipt: { externalId: "ext-" + r.leaseGen, idempotencyKey: r.idempotencyKey, paramsDigest: r.paramsDigest, amountMinor: r.amountMinor, currency: r.currency, leaseGen: r.leaseGen } };',
      '  },',
      '  async lookup(r) {',
      '    const seen = effects.query("SELECT id FROM effects WHERE idempotency_key=? LIMIT 1").get(r.idempotencyKey);',
      '    if (!seen) return { outcome: "not_found_confirmed" };',
      '    return { outcome: "succeeded", receipt: { externalId: "ext-lookup", idempotencyKey: r.idempotencyKey, paramsDigest: r.paramsDigest, amountMinor: r.amountMinor, currency: r.currency } };',
      '  },',
      '});',
      'try {',
      '  const res = await journal.executeAction(registry, { actionId: "replay-1", kind: "order", adapterId: "replay-adapter", params: { simulated: true }, amountMinor: 100, currency: "CNY" });',
      '  console.log(res.action.status);',
      '} finally { journal.close(); board.close(); effects.close(); }',
    ].join("\n"),
  );
  const results = await Promise.all(
    Array.from({ length: 8 }, () => {
      const child = Bun.spawn([process.execPath, worker], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      return Promise.all([child.exited, new Response(child.stderr).text()]).then(([code, err]) => ({ code, err }));
    }),
  );
  const failed = results.filter((r) => r.code !== 0);
  expect(failed.map((f) => f.err.slice(0, 300))).toEqual([]);
  const edb = new Database(effectsPath, { readonly: true });
  const effects = edb.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM effects").get()?.n ?? -1;
  edb.close();
  const adb = new Database(actionsDbPath, { readonly: true });
  const actions = adb.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM business_actions").get()?.n ?? -1;
  const status = adb.query<{ status: string }, []>("SELECT status FROM business_actions WHERE action_id='replay-1'").get()?.status;
  adb.close();
  expect(effects).toBe(1);
  expect(actions).toBe(1);
  expect(["succeeded", "frozen", "unknown", "sending"]).toContain(status!);
  // Final state must converge or freeze; a later reconcile is allowed to finish it, but must not add effects.
  const board2 = new Board(dbPath, "shop");
  const journal2 = new ActionJournal(board2, actionsDbPath, { sleep: async () => {} });
  try {
    const registry = new ActionAdapterRegistry();
    // no resend here; just read
    const current = journal2.getAction("replay-1")!;
    expect(["succeeded", "frozen"]).toContain(current.status);
    void registry;
  } finally {
    journal2.close();
    board2.close();
  }
}

test("#14 §9.3 eight processes replaying one action through an idempotent adapter produce one external effect", async () => {
  await concurrentReplay(true);
}, 30_000);

test("#14 §9.3 eight processes replaying one action through a non-idempotent adapter produce one external effect", async () => {
  await concurrentReplay(false);
}, 30_000);

const CRASH_POINTS = [
  "after_register",
  "after_consume_auth",
  "before_send",
  "after_send",
  "after_receipt",
  "before_owner_sync",
] as const;

for (const point of CRASH_POINTS) {
  test("#14 §9.2 SIGKILL at " + point + " recovers with at most one external effect and a converged or frozen state", async () => {
    const dir = mkDir("nb-i14-crash-" + point + "-");
    const dbPath = makeMigratedDb(dir, 10, "shop");
    const actionsDbPath = join(dir, "actions.sqlite");
    const ocPath = join(dir, "owner-control.sqlite");
    const board = new Board(dbPath, "shop");
    setupOrg(board);
    const oc = new OwnerControl(board, ocPath);
    const boss = { kind: "host" as const, actor: "boss" };
    const mgr = { kind: "host" as const, actor: "mgr1" };
    const req = oc.requestPurchase(mgr, {
      org: "store",
      item: "sku-crash",
      amount: 42,
      quantity: 1,
      conditions: {},
      expiresAt: Date.now() + 600_000,
    });
    const bind = { project: "shop", item: "sku-crash", amount: 42, quantity: 1, conditions: {} };
    oc.approvePurchase(boss, req.id, bind);
    const journal = new ActionJournal(board, actionsDbPath, { ownerControl: oc, sleep: async () => {} });
    journal.close();
    oc.close();
    board.close();

    const childPath = join(dir, "crash-child.ts");
    writeFileSync(
      childPath,
      [
        'import { Board } from ' + JSON.stringify(resolve(import.meta.dir, "../src/board.ts")) + ';',
        'import { ActionJournal, createBuiltinSimulatedRegistry } from ' + JSON.stringify(resolve(import.meta.dir, "../src/action-journal.ts")) + ';',
        'import { OwnerControl } from ' + JSON.stringify(resolve(import.meta.dir, "../src/owner-control.ts")) + ';',
        'const point = process.env.NEO_ACTION_CRASH_AT;',
        'const board = new Board(' + JSON.stringify(dbPath) + ', "shop");',
        'const oc = new OwnerControl(board, ' + JSON.stringify(ocPath) + ');',
        'const bind = { project: "shop", item: "sku-crash", amount: 42, quantity: 1, conditions: {} };',
        'const consumed = oc.consumeForExecution(' + JSON.stringify(req.id) + ', bind, "mgr1");',
        'if (point === "after_consume_auth") process.kill(process.pid, "SIGKILL");',
        'const journal = new ActionJournal(board, ' + JSON.stringify(actionsDbPath) + ', { ownerControl: oc });',
        'const registry = createBuiltinSimulatedRegistry(' + JSON.stringify(dir) + ');',
        'await journal.executeAction(registry, {',
        '  actionId: "crash-buy-1", kind: "purchase", adapterId: "purchase",',
        '  params: { simulated: true, item: "sku-crash" }, amountMinor: 4200, currency: "CNY",',
        '  authorizationId: ' + JSON.stringify(req.id) + ', executionToken: consumed.executionToken,',
        '});',
      ].join("\n"),
    );
    const child = Bun.spawn([process.execPath, childPath], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NEO_ACTION_CRASH_AT: point },
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ point, signal: child.signalCode, stderr: stderr.slice(0, 400) }).toEqual({
      point,
      signal: "SIGKILL",
      stderr: "",
    });
    void code;

    // Recovery: read-only reconcile through the journal, then host startup-style tick.
    const board2 = new Board(dbPath, "shop");
    const oc2 = new OwnerControl(board2, ocPath);
    const journal2 = new ActionJournal(board2, actionsDbPath, { ownerControl: oc2, sleep: async () => {} });
    const registry = createBuiltinSimulatedRegistry(dir);
    try {
      const existing = journal2.getAction("crash-buy-1");
      if (existing && (existing.status === "sending" || existing.status === "unknown")) {
        // Executor replay: query first, then resend with the same idempotency key only if safe.
        await journal2.executeAction(registry, {
          actionId: "crash-buy-1",
          kind: "purchase",
          adapterId: "purchase",
          params: { simulated: true, item: "sku-crash" },
          amountMinor: 4200,
          currency: "CNY",
          authorizationId: req.id,
        });
      } else if (!existing) {
        // Crashed after consuming authorization but before registering the action: executor retries registration.
        const tokenRow = oc2.getAuthorization(req.id);
        expect(tokenRow?.executionState).toBe("consumed_pending_execution");
        await journal2.executeAction(registry, {
          actionId: "crash-buy-1",
          kind: "purchase",
          adapterId: "purchase",
          params: { simulated: true, item: "sku-crash" },
          amountMinor: 4200,
          currency: "CNY",
          authorizationId: req.id,
        });
      }
      const final = journal2.getAction("crash-buy-1")!;
      expect(["succeeded", "frozen", "failed_confirmed"]).toContain(final.status);
      const counts = registry.simulatedExternalCounts();
      expect(counts.effects).toBeLessThanOrEqual(1);
      expect(counts.orders).toBeLessThanOrEqual(1);
      expect(counts.charges).toBeLessThanOrEqual(1);
      if (point === "after_send" || point === "after_receipt" || point === "before_owner_sync") {
        expect(counts.charges).toBe(1);
        expect(final.status).toBe("succeeded");
      }
      if (point === "after_register" || point === "before_send" || point === "after_consume_auth") {
        expect(counts.charges).toBe(1);
        expect(final.status).toBe("succeeded");
      }
    } finally {
      registry.closeSimulatedExternal();
      journal2.close();
      oc2.close();
      board2.close();
    }
  }, 20_000);
}
