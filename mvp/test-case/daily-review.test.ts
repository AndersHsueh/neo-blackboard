import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { ContractError } from "../src/contracts-v2";
import {
  DailyReview,
  DAILY_REVIEW_MIN_SCHEMA_VERSION,
  TickBudget,
  createSupervisionTickState,
  runDailySupervision,
} from "../src/daily-review";
import { Goals } from "../src/goals";
import { ProactiveReview, deterministicShortGoalId } from "../src/proactive-review";
import { zonedParts } from "../src/schedule";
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

function makeMigratedDb(dir: string, to = 10, project = "shop") {
  const dbPath = join(dir, project + ".sqlite");
  const init = new Board(dbPath, project);
  init.close();
  Board.migrate(dbPath, { to });
  return dbPath;
}

function bj(y: number, m: number, d: number, hh = 0, mm = 0, ss = 0) {
  return Date.UTC(y, m - 1, d, hh - 8, mm, ss);
}

function setupOrgOn(board: Board) {
  board.contracts.createOrganization({
    v: 2,
    project: board.project,
    org: "store",
    by: "boss",
    roles: {
      manager: ["dispatch", "submit"],
      buyer: ["submit"],
      reviewer: ["accept", "settle"],
    },
  });
  board.register({
    agent: "boss",
    read: ["room", "alerts", "reports", "schedule", "x"],
    publish: ["room", "alerts", "reports", "schedule", "x"],
  });
  board.register({
    agent: "mgr1",
    read: ["room", "alerts", "reports", "schedule", "x"],
    publish: ["room", "alerts", "reports", "x"],
  });
  board.register({
    agent: "buyer1",
    read: ["room", "x"],
    publish: ["room", "x"],
  });
  board.register({
    agent: "peer",
    read: ["x"],
    publish: ["x"],
  });
  return board.contracts.appoint({
    v: 2,
    project: board.project,
    org: "store",
    role: "manager",
    agent: "mgr1",
    by: "boss",
  });
}

function openReview(board: Board, dir: string, now: () => number, extra: Record<string, unknown> = {}) {
  return new DailyReview(board, join(dir, "supervision.sqlite"), {
    now,
    ownerControlDbPath: join(dir, "owner-control.sqlite"),
    goalsDbPath: join(dir, "goals.sqlite"),
    reviewsDbPath: join(dir, "reviews.sqlite"),
    joinWaitMs: 0,
    ...extra,
  });
}

test("A1: absent manager escalates to boss; present manager escalates to manager; dedupe; ack != resolved", () => {
  const dir = mkDir("nb16-a1-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop", { contractLeaseMs: 1_000 });
  const review = openReview(board, dir, () => now);
  try {
    setupOrgOn(board);
    board.control("mgr1", "offline");
    // Seed an overdue open item via short-goal source (auto path covered elsewhere).
    const item = review.upsertOpenItem({
      kind: "short_goal",
      subject: "超期短目标 seed",
      sourceRef: "goal:seed-1",
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline: now - 1_000,
      nextCheckAt: now - 1_000,
    });
    const esc1 = review.escalateDueItems();
    expect(esc1).toHaveLength(1);
    expect(esc1[0].target).toBe("boss");
    expect(esc1[0].level).toBe(2);
    expect(review.escalateDueItems()).toHaveLength(0);

    const ack = review.acknowledgeItem("boss", item.id);
    expect(ack.state).toBe("acknowledged");
    expect(ack.state).not.toBe("resolved");

    board.control("mgr1", "active");
    now = Date.now();
    const item2 = review.upsertOpenItem({
      kind: "short_goal",
      subject: "已确认未完成",
      sourceRef: "goal:seed-2",
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline: now - 500,
      nextCheckAt: now - 500,
    });
    review.acknowledgeItem("boss", item2.id);
    const escInactive = review.escalateDueItems().filter((e) => e.itemId === item2.id);
    expect(escInactive).toHaveLength(1);
    expect(escInactive[0].target).toBe("boss");
    expect(escInactive[0].acknowledgedPending).toBe(true);

    const t0 = Date.now();
    now = t0;
    const item3 = review.upsertOpenItem({
      kind: "short_goal",
      subject: "经理在岗事项",
      sourceRef: "goal:seed-3",
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline: t0 + 60_000,
      nextCheckAt: t0 + 60_000,
    });
    board.publish("mgr1", { topic: "room", type: "chat", summary: "在岗处理" }, "mgr-act-1");
    const tPub = Date.now();
    // Overdue, but deadline still after the publish so the activity is inside the window.
    now = tPub + 2_000;
    review.upsertOpenItem({
      kind: "short_goal",
      subject: "经理在岗事项",
      sourceRef: "goal:seed-3",
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline: tPub + 500,
      nextCheckAt: tPub + 500,
    });
    const escPresent = review.escalateDueItems().filter((e) => e.itemId === item3.id);
    expect(escPresent).toHaveLength(1);
    expect(escPresent[0].target).toBe("mgr1");
    expect(escPresent[0].level).toBe(1);

    expect(review.resolveItem("boss", item.id).state).toBe("resolved");
  } finally {
    review.close();
    board.close();
  }
});

test("A1: activity after the deadline does not count; manager still absent", () => {
  const dir = mkDir("nb16-a1-after-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const deadline = Date.now() - 5_000;
  let now = deadline + 1_000; // after deadline
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  try {
    setupOrgOn(board);
    board.control("mgr1", "active");
    const item = review.upsertOpenItem({
      kind: "short_goal",
      subject: "期限后活动",
      sourceRef: "goal:after-1",
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline,
      nextCheckAt: deadline,
    });
    // Activity AFTER the deadline
    now = deadline + 2_000;
    board.publish("mgr1", { topic: "room", type: "chat", summary: "期限后才回复" }, "late-act");
    now = deadline + 3_000;
    const esc = review.escalateDueItems().filter((e) => e.itemId === item.id);
    expect(esc).toHaveLength(1);
    expect(esc[0].target).toBe("boss");
    expect(esc[0].level).toBe(2);
    expect(esc[0].reason).toContain("manager_inactive_in_window");
  } finally {
    review.close();
    board.close();
  }
});

function openGoal(dir: string, id: string, objective: string, createdAt: number, durationMs: number) {
  const goals = new Goals(join(dir, "goals.sqlite"), { now: () => createdAt });
  try {
    goals.command("boss", "GOPEN " + id + " " + objective, "gopen:" + id, { durationMs });
  } finally {
    goals.close();
  }
}

test("auto-register join_wait and cross-day commitment from sources without manual upsert", () => {
  const dir = mkDir("nb16-auto-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop", { contractLeaseMs: 50, now: () => now });
  const review = openReview(board, dir, () => now, { joinWaitMs: 0, reportTimezone: "Asia/Shanghai" });
  try {
    const mgr = setupOrgOn(board);
    board.subscribe({
      agent: "buyer1",
      name: "both",
      all: [
        { topic: "x", type: "msg", from: "mgr1" },
        { topic: "x", type: "msg", from: "peer" },
      ],
    });
    board.publish("mgr1", { topic: "x", type: "msg", summary: "only one leg" }, "j1");
    board.dispatch();
    now = Date.now();
    review.syncOpenItemsFromSources();
    const joins = review.listOpenItems().filter((i) => i.kind === "join_wait");
    expect(joins.length).toBeGreaterThanOrEqual(1);
    expect(joins[0].sourceRef.startsWith("join:")).toBe(true);

    // Cross-day commitment: created 2027-01-05 10:00 BJ, deadline 2027-01-06 10:00 BJ.
    const created = bj(2027, 1, 5, 10, 0);
    openGoal(dir, "commit-cross", "跨天补货承诺", created, 24 * 3_600_000);
    now = bj(2027, 1, 6, 11, 0);
    review.syncOpenItemsFromSources();
    const commits = review.listOpenItems().filter((i) => i.kind === "commitment");
    expect(commits.some((c) => c.sourceRef === "goal:commit-cross")).toBe(true);
    expect(commits.find((c) => c.sourceRef === "goal:commit-cross")!.subject).toContain("跨天补货承诺");
    expect(
      review.listOpenItems().some((i) => i.kind === "short_goal" && i.sourceRef === "goal:commit-cross"),
    ).toBe(false);

    // Lease expiry of a dispatched action is not a commitment, and a goal before its deadline is not registered.
    board.contracts.dispatch({
      v: 2,
      project: "shop",
      org: "store",
      actor: { agent: "mgr1", role: "manager", generation: mgr.generation },
      action: "act-lease-1",
      task: "task-lease-1",
      title: "租约到期不是承诺",
      role: "manager",
    });
    openGoal(dir, "future-goal", "尚未到期目标", bj(2027, 1, 6, 10, 30), 6 * 3_600_000);
    now = bj(2027, 1, 6, 11, 0) + 200;
    review.syncOpenItemsFromSources();
    const afterLease = review.listOpenItems();
    expect(afterLease.some((i) => i.sourceRef.includes("act-lease-1"))).toBe(false);
    expect(afterLease.some((i) => i.sourceRef === "goal:future-goal")).toBe(false);
    expect(afterLease.filter((i) => i.kind === "commitment").map((i) => i.sourceRef)).toEqual([
      "goal:commit-cross",
    ]);
  } finally {
    review.close();
    board.close();
  }
});

test("same-day overdue goal is a short goal and is not also registered as a commitment", () => {
  const dir = mkDir("nb16-short-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const created = bj(2027, 1, 5, 10, 0);
  const now = bj(2027, 1, 5, 12, 0);
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now, { reportTimezone: "Asia/Shanghai" });
  try {
    setupOrgOn(board);
    openGoal(dir, "short-1", "当天短目标", created, 3_600_000);
    review.syncOpenItemsFromSources();
    review.syncOpenItemsFromSources();
    const items = review.listOpenItems().filter((i) => i.sourceRef === "goal:short-1");
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("short_goal");
  } finally {
    review.close();
    board.close();
  }
});

test("A2: catch_up after downtime keeps planned_at; no duplicate; multi-day skips earlier days; 21:00 and 22:00", () => {
  for (const at of ["21:00", "22:00"] as const) {
    const dir = mkDir("nb16-a2-" + at.replace(":", "") + "-");
    const dbPath = makeMigratedDb(dir, 10, "shop");
    const board = new Board(dbPath, "shop");
    const review = openReview(board, dir, () => bj(2026, 4, 23, 9, 30));
    try {
      setupOrgOn(board);
      const hour = Number(at.slice(0, 2));
      board.defineSchedule(
        {
          id: "daily-report",
          agent: "boss",
          timezone: "Asia/Shanghai",
          at,
          catchUp: "once",
          result: { topic: "reports", type: "daily_report.due", summary: "report {{date}}" },
        },
        bj(2026, 4, 20, 18, 0),
      );
      const fired = board.tickSchedules(bj(2026, 4, 23, 9, 30));
      expect(fired).toHaveLength(1);
      expect(fired[0].mode).toBe("catch_up");
      expect(fired[0].scheduledAt).toBe(bj(2026, 4, 22, hour, 0));
      const reports = review.processDueReportFires();
      expect(reports).toHaveLength(1);
      expect(reports[0].mode).toBe("catch_up");
      expect(reports[0].plannedAt).toBe(bj(2026, 4, 22, hour, 0));
      expect(review.processDueReportFires()).toHaveLength(0);
      expect(review.listReportSkips().map((s) => s.businessDate).sort()).toEqual([
        "2026-04-20",
        "2026-04-21",
      ]);
      review.generateManualReport("boss", "2026-04-20");
      expect(review.listDailyReports().filter((r) => r.businessDate === "2026-04-20")).toHaveLength(1);
      expect(() => review.generateManualReport("mgr1", "2026-04-21")).toThrow(ContractError);
    } finally {
      review.close();
      board.close();
    }
  }
});

test("funds and pnl show real outcome numbers when contract outcomes exist", () => {
  const dir = mkDir("nb16-funds-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = Date.now();
  const board = new Board(dbPath, "shop", { now: () => now });
  const review = openReview(board, dir, () => now);
  try {
    const mgr = setupOrgOn(board);
    board.register({ agent: "rev1", read: ["room"], publish: ["room"] });
    const rev = board.contracts.appoint({
      v: 2,
      project: "shop",
      org: "store",
      role: "reviewer",
      agent: "rev1",
      by: "boss",
    });
    const disp = board.contracts.dispatch({
      v: 2,
      project: "shop",
      org: "store",
      actor: { agent: "mgr1", role: "manager", generation: mgr.generation },
      action: "act-fund-1",
      task: "task-fund-1",
      title: "一笔成交",
      role: "manager",
    });
    const sub = board.contracts.submit({
      v: 2,
      project: "shop",
      org: "store",
      action: "act-fund-1",
      attemptId: disp.attemptId,
      token: disp.token,
      artifact: "order-1",
      summary: "sold",
    });
    board.contracts.accept({
      v: 2,
      project: "shop",
      org: "store",
      action: "act-fund-1",
      version: sub.version,
      verdict: "accepted",
      actor: { agent: "rev1", role: "reviewer", generation: rev.generation },
      evidence: "ok",
    });
    board.contracts.settle({
      v: 2,
      project: "shop",
      org: "store",
      action: "act-fund-1",
      actor: { agent: "rev1", role: "reviewer", generation: rev.generation },
      revenue: 1500,
      cost: 900,
      currency: "CNY",
      evidence: "settlement",
    });
    const report = review.generateManualReport("boss", "2027-01-01");
    expect(report.content.fundsInventory.status).toBe("ok");
    const funds = report.content.fundsInventory.data as {
      totalRevenue: number;
      totalCost: number;
      totalProfit: number;
    };
    expect(funds.totalRevenue).toBe(1500);
    expect(funds.totalCost).toBe(900);
    expect(funds.totalProfit).toBe(600);
    expect(report.content.fundsInventory.evidence.some((e) => e.table === "contract_outcomes")).toBe(
      true,
    );
    expect(report.content.pnl.status).toBe("ok");
    const pnl = report.content.pnl.data as { totalProfit: number };
    expect(pnl.totalProfit).toBe(600);
  } finally {
    review.close();
    board.close();
  }
});

test("A3: loss trail returns four sections; missing approval is unverified", () => {
  const dir = mkDir("nb16-a3-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = bj(2027, 1, 2, 10, 0);
  const board = new Board(dbPath, "shop");
  const goals = new Goals(join(dir, "goals.sqlite"), {
    contracts: { ledger: board.contracts, project: "shop", org: "store" },
    now: () => now,
  });
  const pr = new ProactiveReview(board, goals, join(dir, "reviews.sqlite"), { now: () => now });
  const review = openReview(board, dir, () => now);
  try {
    const mgr = setupOrgOn(board);
    board.register({ agent: "rev1", read: ["room"], publish: ["room"] });
    const rev = board.contracts.appoint({
      v: 2,
      project: "shop",
      org: "store",
      role: "reviewer",
      agent: "rev1",
      by: "boss",
    });
    pr.createLongTermGoal("boss", {
      id: "margin-guard",
      org: "store",
      title: "守住毛利",
      ownerRole: "manager",
      metrics: [{ id: "cash", label: "闲置资金", kind: "max_idle_cash", threshold: 100_000 }],
      constraints: [{ id: "no-below-cost", description: "不得低于成本线成交" }],
      snapshotSource: "feed",
      reviewPeriodMs: 60_000,
    });
    const disp2 = board.contracts.dispatch({
      v: 2,
      project: "shop",
      org: "store",
      actor: { agent: "mgr1", role: "manager", generation: mgr.generation },
      action: "act-loss-2",
      task: "task-loss-2",
      title: "清仓促销2",
      role: "manager",
    });
    const sub = board.contracts.submit({
      v: 2,
      project: "shop",
      org: "store",
      action: "act-loss-2",
      attemptId: disp2.attemptId,
      token: disp2.token,
      artifact: "sold-below-cost",
      summary: "sold below cost for clearance",
    });
    board.contracts.accept({
      v: 2,
      project: "shop",
      org: "store",
      action: "act-loss-2",
      version: sub.version,
      verdict: "accepted",
      actor: { agent: "rev1", role: "reviewer", generation: rev.generation },
      evidence: "ok",
    });
    board.contracts.settle({
      v: 2,
      project: "shop",
      org: "store",
      action: "act-loss-2",
      actor: { agent: "rev1", role: "reviewer", generation: rev.generation },
      revenue: 100,
      cost: 300,
      currency: "CNY",
      evidence: "loss settlement",
    });
    pr.recordReview("boss", {
      longGoalId: "margin-guard",
      kind: "loss_review",
      duty: {
        role: "manager",
        agent: "mgr1",
        checkedOnSchedule: true,
        basisRecorded: true,
        shortGoalAccepted: null,
        summary: "亏损复盘",
      },
      decisionBasis: {
        snapshotSource: "feed",
        snapshotAt: now - 1000,
        snapshotHash: "abc",
        constraintsApplied: ["no-below-cost"],
        decision: "accept_loss",
        rationale: "清仓止损",
      },
      pnlAction: "act-loss-2",
    });
    const trail = review.queryLossTrail("store", "act-loss-2");
    expect(trail.execution.status).toBe("ok");
    expect(trail.review.status).toBe("ok");
    expect(trail.valuation.status).toBe("ok");
    expect(trail.approval.status).toBe("unverified");
  } finally {
    review.close();
    pr.close();
    goals.close();
    board.close();
  }
});

test("S3: receipt only after boss confirm; non-boss rejected; generate does not receive", () => {
  const dir = mkDir("nb16-s3-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => bj(2027, 1, 3, 22, 5));
  try {
    setupOrgOn(board);
    board.defineSchedule(
      {
        id: "bootstrap:report:store",
        agent: "boss",
        timezone: "Asia/Shanghai",
        at: "22:00",
        catchUp: "once",
        result: { topic: "reports", type: "daily_report.due", summary: "due {{date}}" },
      },
      bj(2027, 1, 3, 10, 0),
    );
    board.tickSchedules(bj(2027, 1, 3, 22, 5));
    const reports = review.processDueReportFires();
    expect(reports).toHaveLength(1);
    expect(review.listReportReceipts(reports[0].id)).toHaveLength(0);
    expect(() => review.confirmReportReceipt("mgr1", reports[0].id)).toThrow(ContractError);
    const receipt = review.confirmReportReceipt("boss", reports[0].id);
    expect(review.listReportReceipts(reports[0].id)).toHaveLength(1);
    expect(review.confirmReportReceipt("boss", reports[0].id).id).toBe(receipt.id);
  } finally {
    review.close();
    board.close();
  }
});

test("missing data sources are unverified without zeros or defaults", () => {
  const dir = mkDir("nb16-unver-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const board = new Board(dbPath, "shop");
  const review = new DailyReview(board, join(dir, "supervision.sqlite"), {
    now: () => bj(2027, 1, 4, 22, 5),
    ownerControlDbPath: join(dir, "missing-owner-control.sqlite"),
    costDbPath: join(dir, "missing-cost.sqlite"),
    reviewsDbPath: join(dir, "missing-reviews.sqlite"),
  });
  try {
    setupOrgOn(board);
    const report = review.generateManualReport("boss", "2027-01-04");
    expect(report.content.fundsInventory.status).toBe("unverified");
    expect(report.content.modelCost.status).toBe("unverified");
    expect(report.content.pnl.status).toBe("unverified");
    expect(report.content.fundsInventory.data).toBeUndefined();
    expect(report.content.modelCost.data).toBeUndefined();
  } finally {
    review.close();
    board.close();
  }
});

test("v4 board refuses daily review and does not create supervision.sqlite", () => {
  const dir = mkDir("nb16-v4-");
  const dbPath = join(dir, "legacy.sqlite");
  const init = new Board(dbPath, "legacy");
  expect(init.schemaVersion).toBe(BOARD_DEFAULT_SCHEMA_VERSION);
  init.close();
  const board = new Board(dbPath, "legacy");
  try {
    expect(board.schemaVersion).toBe(4);
    expect(DAILY_REVIEW_MIN_SCHEMA_VERSION).toBe(8);
    expect(() => new DailyReview(board, join(dir, "supervision.sqlite"))).toThrow(ContractError);
    expect(existsSync(join(dir, "supervision.sqlite"))).toBe(false);
    const result = runDailySupervision(board, Date.now());
    expect(result.ran).toBe(false);
    expect(result.skippedReason).toBe("schema");
    expect(existsSync(join(dir, "supervision.sqlite"))).toBe(false);
  } finally {
    board.close();
  }
});

test("locked supervision.sqlite skips this tick without blocking schedules", () => {
  const dir = mkDir("nb16-lock-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const board = new Board(dbPath, "shop");
  const supervPath = join(dir, "supervision.sqlite");
  const locker = new Database(supervPath, { create: true, strict: true });
  locker.exec("PRAGMA busy_timeout=1");
  locker.exec("BEGIN EXCLUSIVE");
  try {
    setupOrgOn(board);
    board.defineSchedule(
      {
        id: "daily-report",
        agent: "boss",
        timezone: "Asia/Shanghai",
        at: "22:00",
        catchUp: "once",
        result: { topic: "reports", type: "daily_report.due", summary: "due {{date}}" },
      },
      bj(2027, 1, 5, 10, 0),
    );
    const now = bj(2027, 1, 5, 22, 5);
    expect(board.tickSchedules(now)).toHaveLength(1);
    const state = createSupervisionTickState({ busyTimeoutMs: 1 });
    const result = runDailySupervision(board, now, state, { busyTimeoutMs: 1 });
    expect(result.ran).toBe(false);
    expect(board.tickSchedules(bj(2027, 1, 5, 22, 10))).toEqual([]);
  } finally {
    try {
      locker.exec("ROLLBACK");
    } catch {}
    locker.close();
    board.close();
  }
});

test("business day uses project timezone natural day of planned_at", () => {
  const dir = mkDir("nb16-tz-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => bj(2027, 1, 6, 0, 30));
  try {
    setupOrgOn(board);
    board.defineSchedule(
      {
        id: "daily-report",
        agent: "boss",
        timezone: "Asia/Shanghai",
        at: "22:00",
        catchUp: "once",
        result: { topic: "reports", type: "daily_report.due", summary: "due {{date}}" },
      },
      bj(2027, 1, 5, 10, 0),
    );
    const fired = board.tickSchedules(bj(2027, 1, 6, 0, 30));
    expect(fired[0].slot).toBe("2027-01-05");
    expect(zonedParts(fired[0].scheduledAt, "Asia/Shanghai").day).toBe(5);
    expect(review.processDueReportFires()[0].businessDate).toBe("2027-01-05");
  } finally {
    review.close();
    board.close();
  }
});

test("tick budget stops mid-way and does not reprocess completed units next tick", () => {
  const dir = mkDir("nb16-budget-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const created = bj(2027, 1, 5, 10, 0);
  const now = bj(2027, 1, 6, 12, 0);
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now, { joinWaitMs: 0 });
  try {
    setupOrgOn(board);
    for (let i = 0; i < 5; i++) {
      openGoal(dir, "b-" + i, "跨天承诺" + i, created, 24 * 3_600_000);
    }
    let wall = 0;
    const budget = new TickBudget(0, 1, () => wall);
    wall = 10;
    const first = review.runTick(budget);
    expect(first.budgetExhausted).toBe(true);
    const afterFirst = review.listOpenItems().filter((i) => i.kind === "commitment").length;
    const full = new TickBudget(0, 10_000, () => 0);
    review.runTick(full);
    const commits = review.listOpenItems().filter((i) => i.kind === "commitment");
    expect(commits.length).toBe(5);
    expect(new Set(commits.map((c) => c.sourceRef)).size).toBe(5);
    expect(afterFirst).toBeLessThanOrEqual(5);
  } finally {
    review.close();
    board.close();
  }
});

test("tick budget exhausted after some items leaves the rest for the next tick without duplicates", () => {
  const dir = mkDir("nb16-budget-mid-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const created = bj(2027, 1, 5, 10, 0);
  const now = bj(2027, 1, 6, 12, 0);
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now, { joinWaitMs: 0 });
  try {
    setupOrgOn(board);
    for (let i = 0; i < 5; i++) {
      openGoal(dir, "m-" + i, "跨天承诺" + i, created, 24 * 3_600_000);
    }
    let calls = 0;
    const wallNow = () => {
      calls += 1;
      return calls;
    };
    const budget = new TickBudget(0, 6, wallNow);
    const first = review.runTick(budget);
    expect(first.budgetExhausted).toBe(true);
    const afterFirst = review.listOpenItems().filter((i) => i.kind === "commitment");
    expect(afterFirst.length).toBeGreaterThan(0);
    expect(afterFirst.length).toBeLessThan(5);
    const firstRefs = new Set(afterFirst.map((c) => c.sourceRef));
    const firstIds = new Map(afterFirst.map((c) => [c.sourceRef, c.id]));

    const full = new TickBudget(0, 10_000, () => 0);
    review.runTick(full);
    const commits = review.listOpenItems().filter((i) => i.kind === "commitment");
    expect(commits.length).toBe(5);
    expect(new Set(commits.map((c) => c.sourceRef)).size).toBe(5);
    for (const ref of firstRefs) {
      const again = commits.find((c) => c.sourceRef === ref)!;
      expect(again.id).toBe(firstIds.get(ref)!);
    }
    expect(commits.filter((c) => !firstRefs.has(c.sourceRef)).length).toBe(5 - afterFirst.length);
  } finally {
    review.close();
    board.close();
  }
});

test("sync after escalation keeps the postponed next_check_at", () => {
  const dir = mkDir("nb16-nextcheck-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const created = bj(2027, 1, 5, 10, 0);
  const now = bj(2027, 1, 5, 12, 0);
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  try {
    setupOrgOn(board);
    board.control("mgr1", "offline");
    openGoal(dir, "short-esc", "当天短目标", created, 3_600_000);
    review.syncOpenItemsFromSources();
    const item = review.listOpenItems().find((i) => i.sourceRef === "goal:short-esc")!;
    expect(item.kind).toBe("short_goal");
    const esc = review.escalateDueItems().filter((e) => e.itemId === item.id);
    expect(esc).toHaveLength(1);
    const postponed = review.getOpenItem(item.id)!.nextCheckAt;
    expect(postponed).toBe(now + 3_600_000);
    review.syncOpenItemsFromSources();
    expect(review.getOpenItem(item.id)!.nextCheckAt).toBe(postponed);
  } finally {
    review.close();
    board.close();
  }
});

test("next-day actions only include next business day checks and overdue unresolved", () => {
  const dir = mkDir("nb16-nextday-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  // now = 2027-01-05 15:00 Shanghai
  const now = bj(2027, 1, 5, 15, 0);
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now, { reportTimezone: "Asia/Shanghai" });
  try {
    setupOrgOn(board);
    const overdue = review.upsertOpenItem({
      kind: "short_goal",
      subject: "已超期",
      sourceRef: "goal:od",
      responsibleRole: "manager",
      deadline: now - 1000,
      nextCheckAt: now - 1000,
    });
    const tomorrowMorning = bj(2027, 1, 6, 9, 0);
    const nextDay = review.upsertOpenItem({
      kind: "short_goal",
      subject: "次日检查",
      sourceRef: "goal:nd",
      responsibleRole: "manager",
      deadline: tomorrowMorning + 3_600_000,
      nextCheckAt: tomorrowMorning,
    });
    const later = review.upsertOpenItem({
      kind: "short_goal",
      subject: "后天",
      sourceRef: "goal:later",
      responsibleRole: "manager",
      deadline: bj(2027, 1, 8, 9, 0),
      nextCheckAt: bj(2027, 1, 7, 9, 0),
    });
    const report = review.generateManualReport("boss", "2027-01-05");
    const ids = ((report.content.nextDayActions.data as { id: string }[]) ?? []).map((x) => x.id);
    expect(ids).toContain(overdue.id);
    expect(ids).toContain(nextDay.id);
    expect(ids).not.toContain(later.id);
  } finally {
    review.close();
    board.close();
  }
});
test("auto-registered overdue goal with in-window manager activity escalates to manager", () => {
  const dir = mkDir("nb16-present-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  // Board publish stamps fact.createdAt with wall clock; align the goal window to Date.now().
  const created = Date.now();
  let now = created;
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  try {
    setupOrgOn(board);
    board.control("mgr1", "active");
    openGoal(dir, "present-1", "经理期限内处理", created, 600_000);
    board.publish("mgr1", { topic: "room", type: "chat", summary: "处理中" }, "mgr-in-window");
    const publishedAt = Date.now();
    expect(publishedAt).toBeLessThan(created + 600_000);
    now = created + 601_000;
    review.syncOpenItemsFromSources();
    const item = review.listOpenItems().find((i) => i.sourceRef === "goal:present-1");
    expect(item).toBeTruthy();
    expect(item!.sourceStartedAt).toBe(created);
    expect(item!.deadline).toBe(created + 600_000);
    const esc = review.escalateDueItems().filter((e) => e.itemId === item!.id);
    expect(esc).toHaveLength(1);
    expect(esc[0].target).toBe("mgr1");
    expect(esc[0].level).toBe(1);
  } finally {
    review.close();
    board.close();
  }
});
test("BUDGET_EXHAUSTED goals from pendingNotices still register as open items", () => {
  const dir = mkDir("nb16-exhausted-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const createdCross = bj(2027, 1, 5, 10, 0);
  let now = createdCross;
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now, { reportTimezone: "Asia/Shanghai" });
  const goals = new Goals(join(dir, "goals.sqlite"), { now: () => now });
  try {
    setupOrgOn(board);
    goals.command("boss", "GOPEN cross-ex 跨天耗尽", "gopen:cross-ex", { durationMs: 24 * 3_600_000 });
    goals.command("boss", "GOPEN short-ex 当天耗尽", "gopen:short-ex", { durationMs: 3_600_000 });
    now = bj(2027, 1, 6, 12, 0);
    const notices = goals.pendingNotices();
    expect(notices.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(goals.status("cross-ex")).state).toBe("BUDGET_EXHAUSTED");
    expect(JSON.parse(goals.status("short-ex")).state).toBe("BUDGET_EXHAUSTED");
    review.syncOpenItemsFromSources();
    const cross = review.listOpenItems().find((i) => i.sourceRef === "goal:cross-ex");
    const short = review.listOpenItems().find((i) => i.sourceRef === "goal:short-ex");
    expect(cross?.kind).toBe("commitment");
    expect(short?.kind).toBe("short_goal");
  } finally {
    goals.close();
    review.close();
    board.close();
  }
});

test("corrupt owner-control still generates daily report with unverified pending approvals", () => {
  const dir = mkDir("nb16-oc-bad-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = bj(2027, 1, 5, 23, 0);
  const board = new Board(dbPath, "shop");
  writeFileSync(join(dir, "owner-control.sqlite"), "this is not a sqlite database");
  const review = openReview(board, dir, () => now);
  try {
    setupOrgOn(board);
    const report = review.generateManualReport("boss", "2027-01-05");
    expect(report.businessDate).toBe("2027-01-05");
    expect(report.content.pendingApprovals.status).toBe("unverified");
    expect(String(report.content.pendingApprovals.reason ?? "")).toContain("owner_control");
  } finally {
    review.close();
    board.close();
  }
});

test("project rotation across ticks reaches all projects beyond maxProjects", () => {
  const dir = mkDir("nb16-rot-");
  const names = ["p0", "p1", "p2", "p3", "p4", "p5", "p6"];
  const dbPath = makeMigratedDb(dir, 10, names[0]!);
  for (const name of names.slice(1)) {
    const b = new Board(dbPath, name);
    b.close();
  }
  const now = bj(2027, 1, 5, 12, 0);
  const seen = new Set<string>();
  for (let round = 0; round < 3; round++) {
    const tick = createSupervisionTickState({ maxProjects: 5, budgetMs: 60_000 });
    // Host keeps baseline project order; rotation is decided inside runDailySupervision.
    for (const project of names) {
      const board = new Board(dbPath, project);
      try {
        const result = runDailySupervision(board, now, tick, {
          ownerControlDbPath: join(dir, "owner-control.sqlite"),
          goalsDbPath: join(dir, "goals.sqlite"),
          reviewsDbPath: join(dir, "reviews.sqlite"),
        });
        if (result.ran) seen.add(project);
      } finally {
        board.close();
      }
    }
  }
  expect([...seen].sort()).toEqual(names.slice().sort());
});

test("schedule fire order stays in baseline project order while supervision rotates", () => {
  const dir = mkDir("nb16-sched-order-");
  const names = ["alpha", "beta", "gamma"];
  const dbPath = makeMigratedDb(dir, 10, names[0]!);
  for (const name of names.slice(1)) {
    const b = new Board(dbPath, name);
    b.close();
  }
  const definedAt = bj(2027, 1, 5, 10, 0);
  const fireAt = bj(2027, 1, 5, 22, 30);
  for (const project of names) {
    const board = new Board(dbPath, project);
    try {
      board.register({
        agent: "boss",
        read: ["schedule", "reports"],
        publish: ["schedule", "reports"],
      });
      board.defineSchedule(
        {
          id: "daily-report",
          agent: "boss",
          timezone: "Asia/Shanghai",
          at: "22:00",
          catchUp: "once",
          result: { topic: "reports", type: "daily_report.due", summary: "due {{date}}" },
        },
        definedAt,
      );
    } finally {
      board.close();
    }
  }
  const fireOrder: string[] = [];
  const supervisionOrder: string[] = [];
  const tick = createSupervisionTickState({ maxProjects: 1, budgetMs: 60_000 });
  for (const project of names) {
    const board = new Board(dbPath, project);
    try {
      const fired = board.tickSchedules(fireAt);
      if (fired.length) fireOrder.push(project);
      const result = runDailySupervision(board, fireAt, tick, {
        ownerControlDbPath: join(dir, "owner-control.sqlite"),
        goalsDbPath: join(dir, "goals.sqlite"),
        reviewsDbPath: join(dir, "reviews.sqlite"),
      });
      if (result.ran) supervisionOrder.push(project);
    } finally {
      board.close();
    }
  }
  expect(fireOrder).toEqual(names);
  expect(supervisionOrder).toEqual(["alpha"]);
});

test("A3 loss trail does not leak another org valuation or review", () => {
  const dir = mkDir("nb16-a3-org-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = bj(2027, 1, 2, 10, 0);
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  const reviewsPath = join(dir, "reviews.sqlite");
  try {
    setupOrgOn(board);
    board.contracts.createOrganization({
      v: 2,
      project: "shop",
      org: "other",
      by: "boss",
      roles: { manager: ["dispatch", "submit"] },
    });
    const db = new Database(reviewsPath, { create: true, strict: true });
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS review_records (" +
          "id TEXT PRIMARY KEY, project TEXT NOT NULL, org TEXT NOT NULL, long_goal_id TEXT NOT NULL," +
          "kind TEXT NOT NULL, duty TEXT NOT NULL, decision_basis TEXT NOT NULL, pnl_ref TEXT," +
          "created_by TEXT NOT NULL, at INTEGER NOT NULL)"
      );
      db.query(
        "INSERT INTO review_records(id,project,org,long_goal_id,kind,duty,decision_basis,pnl_ref,created_by,at) VALUES (?,?,?,?,?,?,?,?,?,?)"
      ).run(
        "rev-store-1",
        "shop",
        "store",
        "margin-guard-org",
        "loss_review",
        JSON.stringify({ role: "manager", agent: "mgr1", summary: "亏损复盘" }),
        JSON.stringify({
          snapshotSource: "feed",
          snapshotAt: now - 1000,
          snapshotHash: "org-leak",
          constraintsApplied: ["no-below-cost"],
          decision: "accept_loss",
          rationale: "清仓止损",
        }),
        JSON.stringify({ action: "act-org-1", org: "store" }),
        "boss",
        now,
      );
    } finally {
      db.close();
    }
    const leaked = review.queryLossTrail("other", "act-org-1");
    expect(leaked.valuation.status).toBe("unverified");
    expect(leaked.review.status).toBe("unverified");
    expect(leaked.valuation.data).toBeNull();
    expect(leaked.review.data).toBeNull();
    const ok = review.queryLossTrail("store", "act-org-1");
    expect(ok.valuation.status).toBe("ok");
    expect(ok.review.status).toBe("ok");
  } finally {
    review.close();
    board.close();
  }
});
test("queryLossTrail does not create goals.sqlite when missing", () => {
  const dir = mkDir("nb16-nogoals-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = bj(2027, 1, 2, 10, 0);
  const board = new Board(dbPath, "shop");
  const goalsPath = join(dir, "goals.sqlite");
  expect(existsSync(goalsPath)).toBe(false);
  const review = openReview(board, dir, () => now);
  try {
    setupOrgOn(board);
    const trail = review.queryLossTrail("store", "missing-action");
    expect(existsSync(goalsPath)).toBe(false);
    expect(trail.review.status).toBe("unverified");
    expect(trail.valuation.status).toBe("unverified");
  } finally {
    review.close();
    board.close();
  }
});


test("FAILED goal resolves previously registered open item with FAILED note", () => {
  const dir = mkDir("nb16-failed-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const created = Date.now() - 120_000;
  let now = created;
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  const goals = new Goals(join(dir, "goals.sqlite"), { now: () => now });
  try {
    setupOrgOn(board);
    goals.command("boss", "GOPEN fail-1 将失败的目标", "gopen:fail-1", { durationMs: 60_000 });
    now = created + 90_000;
    review.syncOpenItemsFromSources();
    const before = review.listOpenItems().find((i) => i.sourceRef === "goal:fail-1");
    expect(before?.state).toBe("open");
    now = created + 30_000; // still within original deadline for FAIL command path
    // Goals refuse commands after deadline; FAIL while still active using a fresh clock on Goals.
    const g2 = new Goals(join(dir, "goals.sqlite"), { now: () => created + 10_000 });
    try {
      g2.command("boss", "FAIL fail-1 主动失败", "fail:fail-1");
      expect(JSON.parse(g2.status("fail-1")).state).toBe("FAILED");
    } finally {
      g2.close();
    }
    now = created + 90_000;
    review.syncOpenItemsFromSources();
    const after = review.getOpenItem(before!.id)!;
    expect(after.state).toBe("resolved");
    expect(after.subject).toContain("[FAILED]");
  } finally {
    goals.close();
    review.close();
    board.close();
  }
});

test("join_wait activity window starts at first arrival and stays in-window for manager", () => {
  const dir = mkDir("nb16-join-win-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop", { now: () => now });
  const review = openReview(board, dir, () => now, { joinWaitMs: 5_000 });
  try {
    setupOrgOn(board);
    board.control("mgr1", "active");
    board.subscribe({
      agent: "buyer1",
      name: "both",
      all: [
        { topic: "x", type: "msg", from: "mgr1" },
        { topic: "x", type: "msg", from: "peer" },
      ],
    });
    board.publish("mgr1", { topic: "x", type: "msg", summary: "leg1" }, "jw1");
    board.dispatch();
    const waitStarted = Date.now();
    board.publish("mgr1", { topic: "room", type: "chat", summary: "经理在等待窗口内" }, "jw-act");
    now = waitStarted + 6_000;
    review.syncOpenItemsFromSources();
    const item = review.listOpenItems().find((i) => i.kind === "join_wait");
    expect(item).toBeTruthy();
    expect(item!.sourceStartedAt).toBeLessThan(item!.deadline);
    // second sync must not move the window start
    const started = item!.sourceStartedAt;
    now = waitStarted + 7_000;
    review.syncOpenItemsFromSources();
    expect(review.getOpenItem(item!.id)!.sourceStartedAt).toBe(started);
    const esc = review.escalateDueItems().filter((e) => e.itemId === item!.id);
    expect(esc).toHaveLength(1);
    expect(esc[0].target).toBe("mgr1");
  } finally {
    review.close();
    board.close();
  }
});

test("dead_job window uses first registration time and detects in-window manager activity", () => {
  const dir = mkDir("nb16-dead-win-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop", { now: () => now });
  const review = openReview(board, dir, () => now);
  try {
    setupOrgOn(board);
    board.control("mgr1", "active");
    board.subscribe({
      agent: "buyer1",
      name: "once",
      all: [{ topic: "x", type: "msg", from: "peer" }],
    });
    board.publish("peer", { topic: "x", type: "msg", summary: "wake" }, "dead-wake");
    board.dispatch();
    const store = board.storeHandle();
    const job = store.all<{ id: string }>(
      "SELECT id FROM jobs WHERE project=? AND state!='dead' LIMIT 1",
      "shop",
    )[0];
    expect(job).toBeTruthy();
    store.write(() => {
      store.run("UPDATE jobs SET state='dead', reason=? WHERE id=?", "boom", job!.id);
    });
    review.syncOpenItemsFromSources();
    const item = review.listOpenItems().find((i) => i.kind === "dead_job");
    expect(item).toBeTruthy();
    const started = item!.sourceStartedAt;
    review.syncOpenItemsFromSources();
    expect(review.getOpenItem(item!.id)!.sourceStartedAt).toBe(started);
    review.upsertOpenItem({
      kind: "dead_job",
      subject: item!.subject,
      sourceRef: item!.sourceRef,
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline: started + 20_000,
      nextCheckAt: started,
      keepLaterNextCheck: false,
    });
    board.publish("mgr1", { topic: "room", type: "chat", summary: "处理死信" }, "dead-act");
    now = started + 25_000;
    const esc = review.escalateDueItems().filter((e) => e.itemId === item!.id);
    expect(esc).toHaveLength(1);
    expect(esc[0].target).toBe("mgr1");
  } finally {
    review.close();
    board.close();
  }
});
test("inspection_risk window uses first open_items registration not last_seen_at", () => {
  const dir = mkDir("nb16-insp-win-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now0 = Date.now();
  let now = now0;
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  const reviewsPath = join(dir, "reviews.sqlite");
  try {
    setupOrgOn(board);
    board.control("mgr1", "active");
    const db = new Database(reviewsPath, { create: true, strict: true });
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS issue_trackers (" +
          "project TEXT NOT NULL, long_goal_id TEXT NOT NULL, issue_key TEXT NOT NULL," +
          "metric TEXT NOT NULL, subject TEXT NOT NULL, occurrence INTEGER NOT NULL DEFAULT 0," +
          "active_goal_id TEXT, active_creator TEXT, state TEXT NOT NULL," +
          "cooldown_until INTEGER, last_seen_at INTEGER NOT NULL, last_resolution_reason TEXT," +
          "PRIMARY KEY(project, long_goal_id, issue_key))",
      );
      db.query(
        "INSERT INTO issue_trackers(project,long_goal_id,issue_key,metric,subject,occurrence,state,last_seen_at) VALUES (?,?,?,?,?,?,?,?)",
      ).run("shop", "lg1", "iss-1", "cash", "风险主体", 1, "open", now0 - 50_000);
    } finally {
      db.close();
    }
    review.syncOpenItemsFromSources();
    const item = review.listOpenItems().find((i) => i.kind === "inspection_risk");
    expect(item).toBeTruthy();
    const started = item!.sourceStartedAt;
    expect(started).not.toBe(now0 - 50_000);
    const db2 = new Database(reviewsPath, { create: false, strict: true });
    try {
      db2.query("UPDATE issue_trackers SET last_seen_at=? WHERE issue_key=?").run(now0 + 10_000, "iss-1");
    } finally {
      db2.close();
    }
    review.syncOpenItemsFromSources();
    expect(review.getOpenItem(item!.id)!.sourceStartedAt).toBe(started);
    review.upsertOpenItem({
      kind: "inspection_risk",
      subject: item!.subject,
      sourceRef: item!.sourceRef,
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline: started + 20_000,
      nextCheckAt: started,
      keepLaterNextCheck: false,
    });
    board.publish("mgr1", { topic: "room", type: "chat", summary: "巡检处理" }, "insp-act");
    now = started + 25_000;
    const esc = review.escalateDueItems().filter((e) => e.itemId === item!.id);
    expect(esc).toHaveLength(1);
    expect(esc[0].target).toBe("mgr1");
  } finally {
    review.close();
    board.close();
  }
});

function seedInspectionTracker(
  reviewsPath: string,
  row: { issueKey: string; occurrence: number; activeGoalId: string | null; state?: string; lastSeenAt: number },
) {
  const db = new Database(reviewsPath, { create: true, strict: true });
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS issue_trackers (" +
        "project TEXT NOT NULL, long_goal_id TEXT NOT NULL, issue_key TEXT NOT NULL," +
        "metric TEXT NOT NULL, subject TEXT NOT NULL, occurrence INTEGER NOT NULL DEFAULT 0," +
        "active_goal_id TEXT, active_creator TEXT, state TEXT NOT NULL," +
        "cooldown_until INTEGER, last_seen_at INTEGER NOT NULL, last_resolution_reason TEXT," +
        "PRIMARY KEY(project, long_goal_id, issue_key))",
    );
    db.query(
      "INSERT INTO issue_trackers(project,long_goal_id,issue_key,metric,subject,occurrence,active_goal_id,state,last_seen_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(project,long_goal_id,issue_key) DO UPDATE SET " +
        "occurrence=excluded.occurrence, active_goal_id=excluded.active_goal_id, state=excluded.state, last_seen_at=excluded.last_seen_at",
    ).run("shop", "lg1", row.issueKey, "cash", "风险主体", row.occurrence, row.activeGoalId, row.state ?? "open", row.lastSeenAt);
  } finally {
    db.close();
  }
}

function goalGopenAt(dir: string, id: string): number {
  const db = new Database(join(dir, "goals.sqlite"), { readonly: true });
  try {
    const row = db
      .query<{ at: number }, [string]>("SELECT min(at) AS at FROM goal_commands WHERE command LIKE ?")
      .get("GOPEN " + id + " %");
    return row!.at;
  } finally {
    db.close();
  }
}

test("inspection_risk discovered before first supervision registration: manager activity in between counts as present", async () => {
  const dir = mkDir("nb16-insp-disc-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  try {
    setupOrgOn(board);
    board.control("mgr1", "active");
    const shortId = "ltg-disc-1";
    openGoal(dir, shortId, "处理巡检风险", Date.now() - 60_000, 3_600_000);
    const discovered = goalGopenAt(dir, shortId);
    seedInspectionTracker(join(dir, "reviews.sqlite"), {
      issueKey: "lg1:cash:风险主体",
      occurrence: 1,
      activeGoalId: shortId,
      lastSeenAt: Date.now(),
    });
    await Bun.sleep(5);
    // Manager acts after discovery, before supervision registers the item.
    board.publish("mgr1", { topic: "room", type: "chat", summary: "登记前已处理" }, "insp-pre-act");
    await Bun.sleep(5);
    now = Date.now();
    review.syncOpenItemsFromSources();
    const item = review.listOpenItems().find((i) => i.kind === "inspection_risk");
    expect(item).toBeTruthy();
    expect(item!.sourceRef).toBe("issue:lg1:cash:风险主体:occ:1");
    expect(item!.sourceStartedAt).toBe(discovered);
    expect(item!.createdAt).toBeGreaterThan(discovered);
    const esc = review.escalateDueItems().filter((e) => e.itemId === item!.id);
    expect(esc).toHaveLength(1);
    expect(esc[0].target).toBe("mgr1");
    expect(esc[0].level).toBe(1);
  } finally {
    review.close();
    board.close();
  }
});

test("inspection_risk start stays at this round's short goal creation when last_seen_at changes", () => {
  const dir = mkDir("nb16-insp-stable-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  const reviewsPath = join(dir, "reviews.sqlite");
  try {
    setupOrgOn(board);
    const key = "lg1:cash:风险主体";
    // active_goal_id empty: fall back to deterministicShortGoalId(long_goal_id, issue_key, occurrence).
    const shortId = deterministicShortGoalId("lg1", key, 2);
    openGoal(dir, shortId, "第二轮", now - 90_000, 3_600_000);
    const discovered = goalGopenAt(dir, shortId);
    seedInspectionTracker(reviewsPath, { issueKey: key, occurrence: 2, activeGoalId: null, lastSeenAt: now - 50_000 });
    review.syncOpenItemsFromSources();
    const item = review.listOpenItems().find((i) => i.kind === "inspection_risk")!;
    expect(item.sourceStartedAt).toBe(discovered);
    seedInspectionTracker(reviewsPath, { issueKey: key, occurrence: 2, activeGoalId: null, lastSeenAt: now + 30_000 });
    now += 40_000;
    review.syncOpenItemsFromSources();
    expect(review.getOpenItem(item.id)!.sourceStartedAt).toBe(discovered);
  } finally {
    review.close();
    board.close();
  }
});

test("inspection_risk resolved and recurring registers a new item for the new occurrence", () => {
  const dir = mkDir("nb16-insp-recur-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  const reviewsPath = join(dir, "reviews.sqlite");
  try {
    setupOrgOn(board);
    const key = "lg1:cash:风险主体";
    openGoal(dir, "ltg-r1", "第一轮", now - 100_000, 3_600_000);
    seedInspectionTracker(reviewsPath, { issueKey: key, occurrence: 1, activeGoalId: "ltg-r1", lastSeenAt: now });
    review.syncOpenItemsFromSources();
    const first = review.listOpenItems().find((i) => i.kind === "inspection_risk")!;
    expect(first.sourceRef).toBe("issue:" + key + ":occ:1");
    review.resolveItem("mgr1", first.id);
    // Same round still open in tracker: resolved item is not re-registered.
    review.syncOpenItemsFromSources();
    expect(review.listOpenItems().filter((i) => i.kind === "inspection_risk")).toHaveLength(1);
    // Issue cleared, then recurs as occurrence 2.
    seedInspectionTracker(reviewsPath, { issueKey: key, occurrence: 1, activeGoalId: null, state: "resolved", lastSeenAt: now });
    review.syncOpenItemsFromSources();
    now += 1_000;
    openGoal(dir, "ltg-r2", "第二轮", now, 3_600_000);
    const discovered2 = goalGopenAt(dir, "ltg-r2");
    seedInspectionTracker(reviewsPath, { issueKey: key, occurrence: 2, activeGoalId: "ltg-r2", lastSeenAt: now });
    now += 1_000;
    review.syncOpenItemsFromSources();
    const all = review.listOpenItems().filter((i) => i.kind === "inspection_risk");
    expect(all).toHaveLength(2);
    const second = all.find((i) => i.id !== first.id)!;
    expect(second.sourceRef).toBe("issue:" + key + ":occ:2");
    expect(second.state).toBe("open");
    expect(second.sourceStartedAt).toBe(discovered2);
    expect(review.getOpenItem(first.id)!.state).toBe("resolved");
  } finally {
    review.close();
    board.close();
  }
});

test("legacy issue:<key> inspection items are adopted, not dropped", () => {
  const dir = mkDir("nb16-insp-legacy-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  const reviewsPath = join(dir, "reviews.sqlite");
  try {
    setupOrgOn(board);
    const key = "lg1:cash:风险主体";
    const legacy = review.upsertOpenItem({
      kind: "inspection_risk",
      subject: "巡检风险 cash 风险主体",
      sourceRef: "issue:" + key,
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline: now,
    });
    review.acknowledgeItem("mgr1", legacy.id);
    openGoal(dir, "ltg-l1", "第一轮", now - 10_000, 3_600_000);
    seedInspectionTracker(reviewsPath, { issueKey: key, occurrence: 1, activeGoalId: "ltg-l1", lastSeenAt: now });
    review.syncOpenItemsFromSources();
    const items = review.listOpenItems().filter((i) => i.kind === "inspection_risk");
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe(legacy.id);
    expect(items[0].sourceRef).toBe("issue:" + key + ":occ:1");
    expect(items[0].state).toBe("acknowledged");
    expect(items[0].sourceStartedAt).toBe(goalGopenAt(dir, "ltg-l1"));
  } finally {
    review.close();
    board.close();
  }
});

test("reading the rotation cursor never creates or modifies supervision.sqlite", async () => {
  const { readProjectRotationCursor } = await import("../src/daily-review");
  const { createHash } = await import("node:crypto");
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const dir = mkDir("nb16-rot-ro-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const sup = join(dir, "supervision.sqlite");
  const snap = () =>
    readdirSync(dir)
      .sort()
      .map((f) => f + ":" + createHash("sha256").update(readFileSync(join(dir, f))).digest("hex"));
  // Missing file: read does not create it.
  expect(readProjectRotationCursor(dbPath)).toBe("");
  expect(existsSync(sup)).toBe(false);
  // Existing supervision.sqlite without tick_rotation (e.g. written before rotation existed).
  const db = new Database(sup, { create: true });
  db.exec("PRAGMA journal_mode=DELETE; CREATE TABLE open_items (id TEXT PRIMARY KEY);");
  db.close();
  const before = snap();
  const mtime = statSync(sup).mtimeMs;
  expect(readProjectRotationCursor(dbPath)).toBe("");
  expect(snap()).toEqual(before);
  expect(statSync(sup).mtimeMs).toBe(mtime);
  const check = new Database(sup, { readonly: true });
  try {
    expect(check.query("SELECT 1 FROM sqlite_master WHERE name='tick_rotation'").get()).toBeNull();
  } finally {
    check.close();
  }
  // Board schema below v8: supervision skipped and nothing created.
  const dir7 = mkDir("nb16-rot-v7-");
  const db7 = makeMigratedDb(dir7, 7, "shop");
  const b7 = new Board(db7, "shop");
  try {
    const res = runDailySupervision(b7, Date.now());
    expect(res.ran).toBe(false);
    expect(res.skippedReason).toBe("schema");
    expect(existsSync(join(dir7, "supervision.sqlite"))).toBe(false);
  } finally {
    b7.close();
  }
});

test("resolved legacy inspection item with unknown round start registers current round and audits reason", () => {
  const dir = mkDir("nb16-insp-legacy-unknown-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  const reviewsPath = join(dir, "reviews.sqlite");
  try {
    setupOrgOn(board);
    const key = "lg1:cash:风险主体";
    const legacy = review.upsertOpenItem({
      kind: "inspection_risk",
      subject: "巡检风险 cash 风险主体",
      sourceRef: "issue:" + key,
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline: now,
    });
    review.resolveItem("mgr1", legacy.id);
    now += 10_000;
    // No short goal exists, so this round's discovery time cannot be read.
    seedInspectionTracker(reviewsPath, {
      issueKey: key,
      occurrence: 2,
      activeGoalId: "ltg-missing",
      lastSeenAt: now - 1_000,
    });
    review.syncOpenItemsFromSources();
    const items = review.listOpenItems().filter((i) => i.kind === "inspection_risk");
    expect(items).toHaveLength(2);
    const current = items.find((i) => i.sourceRef === "issue:" + key + ":occ:2");
    expect(current).toBeTruthy();
    expect(current!.id).not.toBe(legacy.id);
    expect(current!.state).toBe("open");
    expect(current!.sourceStartedAt).toBe(now);
    expect(review.getOpenItem(legacy.id)!.state).toBe("resolved");

    const audit = () =>
      board
        .storeHandle()
        .all<{ ref: string; detail: string }>(
          "SELECT ref,detail FROM audit_log WHERE project=? AND detail LIKE ?",
          "shop",
          "%round_start_unknown%",
        );
    expect(audit()).toHaveLength(1);
    expect(audit()[0].ref).toBe(current!.id);
    expect(JSON.parse(audit()[0].detail).reason).toBe("round_start_unknown");

    review.syncOpenItemsFromSources();
    expect(review.listOpenItems().filter((i) => i.kind === "inspection_risk")).toHaveLength(2);
    expect(audit()).toHaveLength(1);
  } finally {
    review.close();
    board.close();
  }
});

test("resolved legacy inspection item stays resolved when resolved at or after current round discovery", () => {
  const dir = mkDir("nb16-insp-legacy-resolved-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = Date.now();
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  try {
    setupOrgOn(board);
    const key = "lg1:cash:风险主体";
    openGoal(dir, "ltg-same-round", "本轮", now, 3_600_000);
    const legacy = review.upsertOpenItem({
      kind: "inspection_risk",
      subject: "巡检风险 cash 风险主体",
      sourceRef: "issue:" + key,
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline: now,
    });
    review.resolveItem("mgr1", legacy.id);
    seedInspectionTracker(join(dir, "reviews.sqlite"), {
      issueKey: key,
      occurrence: 1,
      activeGoalId: "ltg-same-round",
      lastSeenAt: now,
    });
    review.syncOpenItemsFromSources();
    const items = review.listOpenItems().filter((i) => i.kind === "inspection_risk");
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe(legacy.id);
    expect(items[0].state).toBe("resolved");
  } finally {
    review.close();
    board.close();
  }
});

test("inspection_risk start correction only moves earlier and writes an audit", () => {
  const dir = mkDir("nb16-insp-correct-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const registeredAt = now;
  const board = new Board(dbPath, "shop");
  const review = openReview(board, dir, () => now);
  const reviewsPath = join(dir, "reviews.sqlite");
  try {
    setupOrgOn(board);
    const earlyKey = "lg1:cash:early";
    const lateKey = "lg1:cash:late";
    seedInspectionTracker(reviewsPath, { issueKey: earlyKey, occurrence: 1, activeGoalId: "ltg-early", lastSeenAt: now });
    seedInspectionTracker(reviewsPath, { issueKey: lateKey, occurrence: 1, activeGoalId: "ltg-late", lastSeenAt: now });
    review.syncOpenItemsFromSources();
    const find = (key: string) =>
      review.listOpenItems().find((i) => i.kind === "inspection_risk" && i.sourceRef === "issue:" + key + ":occ:1")!;
    const early = find(earlyKey);
    const late = find(lateKey);
    expect(early.sourceStartedAt).toBe(registeredAt);
    expect(late.sourceStartedAt).toBe(registeredAt);

    now = registeredAt + 20_000;
    openGoal(dir, "ltg-early", "更早发现", registeredAt - 30_000, 3_600_000);
    openGoal(dir, "ltg-late", "更晚发现", registeredAt + 10_000, 3_600_000);
    const earlyAt = goalGopenAt(dir, "ltg-early");
    expect(earlyAt).toBeLessThan(registeredAt);
    expect(goalGopenAt(dir, "ltg-late")).toBeGreaterThan(registeredAt);

    review.syncOpenItemsFromSources();
    expect(review.getOpenItem(early.id)!.sourceStartedAt).toBe(earlyAt);
    expect(review.getOpenItem(late.id)!.sourceStartedAt).toBe(registeredAt);

    const audit = () =>
      board
        .storeHandle()
        .all<{ ref: string; detail: string }>(
          "SELECT ref,detail FROM audit_log WHERE project=? AND action=?",
          "shop",
          "supervision.inspection_start_corrected",
        );
    expect(audit()).toHaveLength(1);
    expect(audit()[0].ref).toBe(early.id);
    expect(JSON.parse(audit()[0].detail)).toMatchObject({ from: registeredAt, to: earlyAt });

    review.syncOpenItemsFromSources();
    expect(review.getOpenItem(early.id)!.sourceStartedAt).toBe(earlyAt);
    expect(review.getOpenItem(late.id)!.sourceStartedAt).toBe(registeredAt);
    expect(audit()).toHaveLength(1);
  } finally {
    review.close();
    board.close();
  }
});

test("cleared join_wait and dead_job sources close open and acknowledged items and remove them from report risks", () => {
  const dir = mkDir("nb16-source-cleared-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop", { now: () => now });
  const review = openReview(board, dir, () => now, { joinWaitMs: 1_000 });
  try {
    setupOrgOn(board);
    for (const ruleName of ["complete", "cancel", "pending"]) {
      board.subscribe({
        agent: "buyer1",
        name: ruleName,
        all: [
          { topic: "x", type: "msg", from: "mgr1" },
          { topic: "x", type: "msg", from: "peer" },
        ],
      });
    }
    board.subscribe({
      agent: "buyer1",
      name: "dead-source",
      all: [{ topic: "room", type: "chat", from: "mgr1" }],
    });
    board.publish("mgr1", { topic: "x", type: "msg", summary: "first leg" }, "clear-leg1");
    board.publish("mgr1", { topic: "room", type: "chat", summary: "dead candidate" }, "clear-dead");
    board.dispatch();
    const store = board.storeHandle();
    const jobs = store.all<{ id: string }>("SELECT id FROM jobs WHERE project=?", "shop");
    expect(jobs.length).toBeGreaterThan(0);
    const deadId = jobs[0].id;
    store.write(() => {
      store.run("UPDATE jobs SET state='dead', reason='boom' WHERE id=?", deadId);
    });
    now = Date.now() + 10_000;
    review.syncOpenItemsFromSources();

    const ruleId = (n: string) =>
      store.one<{ id: number }>("SELECT id FROM rules WHERE project=? AND name=?", "shop", n)!.id;
    const joinItem = (n: string) =>
      review.listOpenItems().find((i) => i.kind === "join_wait" && i.sourceRef.startsWith("join:" + ruleId(n) + ":"))!;
    const completed = joinItem("complete");
    const cancelled = joinItem("cancel");
    const pending = joinItem("pending");
    const dead = review.listOpenItems().find((i) => i.kind === "dead_job" && i.sourceRef === "dead:" + deadId)!;
    expect(completed).toBeTruthy();
    expect(cancelled).toBeTruthy();
    expect(pending).toBeTruthy();
    expect(dead).toBeTruthy();

    review.syncOpenItemsFromSources();
    for (const i of [completed, cancelled, pending, dead]) {
      expect(review.getOpenItem(i.id)!.state).toBe("open");
    }
    const before = review.generateManualReport("boss", "2027-01-02");
    expect((before.content.risks.data as { id: string }[]).map((i) => i.id)).toContain(dead.id);

    review.acknowledgeItem("boss", completed.id);
    review.acknowledgeItem("boss", dead.id);
    expect(review.getOpenItem(completed.id)!.state).toBe("acknowledged");
    expect(review.getOpenItem(dead.id)!.state).toBe("acknowledged");

    store.write(() => {
      store.run("UPDATE rules SET through_seq=0 WHERE id=?", ruleId("cancel"));
      store.run("INSERT INTO arrivals(rule,workflow,slot,event) SELECT ?,?,1,event FROM arrivals WHERE rule=? LIMIT 1",
        ruleId("complete"),
        completed.sourceRef.slice(("join:" + ruleId("complete") + ":").length),
        ruleId("complete"));
      store.run("UPDATE jobs SET state='done' WHERE id=?", deadId);
    });

    review.syncOpenItemsFromSources();
    for (const i of [completed, cancelled, dead]) {
      const after = review.getOpenItem(i.id)!;
      expect(after.state).toBe("resolved");
      expect(after.resolvedBy).toBe("daily-review");
      const audit = store.all<{ detail: string }>(
        "SELECT detail FROM audit_log WHERE project=? AND action='supervision.resolved' AND ref=?",
        "shop",
        i.id,
      );
      expect(audit).toHaveLength(1);
      expect(JSON.parse(audit[0].detail).reason).toBe("source_cleared");
    }
    expect(review.getOpenItem(completed.id)!.acknowledgedBy).toBe("boss");
    expect(review.getOpenItem(pending.id)!.state).toBe("open");

    review.syncOpenItemsFromSources();
    const afterReport = review.generateManualReport("boss", "2027-01-03");
    for (const i of [completed, cancelled, dead]) {
      expect(review.getOpenItem(i.id)!.state).toBe("resolved");
      expect(JSON.stringify(afterReport.content.risks)).not.toContain(i.id);
    }
  } finally {
    review.close();
    board.close();
  }
});

test("supervision database rejects dangling and existing-target symlinks without creating targets", async () => {
  const { symlinkSync, lstatSync } = await import("node:fs");
  const { readProjectRotationCursor, writeProjectRotationCursor } = await import("../src/daily-review");
  const dir = mkDir("nb16-symlink-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const board = new Board(dbPath, "shop");
  const link = join(dir, "supervision.sqlite");
  try {
    const missing = join(dir, "missing-target.sqlite");
    symlinkSync(missing, link);
    expect(() => new DailyReview(board, link)).toThrow(/symbolic link/);
    expect(existsSync(missing)).toBe(false);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readProjectRotationCursor(dbPath)).toBe("");
    writeProjectRotationCursor(dbPath, "shop");
    expect(existsSync(missing)).toBe(false);
    const { unlinkSync } = await import("node:fs");
    unlinkSync(link);

    const target = join(dir, "other-target");
    writeFileSync(target, "unchanged", { mode: 0o644 });
    const { chmodSync, readFileSync } = await import("node:fs");
    chmodSync(target, 0o644);
    symlinkSync(target, link);
    expect(() => new DailyReview(board, link)).toThrow(/symbolic link/);
    expect(readFileSync(target, "utf8")).toBe("unchanged");
    expect(lstatSync(target).mode & 0o777).toBe(0o644);
    expect(readProjectRotationCursor(dbPath)).toBe("");
    writeProjectRotationCursor(dbPath, "shop");
    expect(readFileSync(target, "utf8")).toBe("unchanged");
    expect(existsSync(target + "-wal")).toBe(false);
    expect(existsSync(target + "-shm")).toBe(false);

    expect(() => runDailySupervision(board, Date.now())).toThrow(/symbolic link/);
  } finally {
    board.close();
  }
});

test("supervision database uses private permissions and preserves existing directory permissions", async () => {
  const { chmodSync, statSync } = await import("node:fs");
  const dir = mkDir("nb16-perms-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const board = new Board(dbPath, "shop");
  const mode = (p: string) => statSync(p).mode & 0o777;
  const previous = process.umask(0o022);
  try {
    const nested = join(dir, "new-parent", "new-child");
    const fresh = join(nested, "supervision.sqlite");
    const r1 = new DailyReview(board, fresh);
    try {
      expect(mode(fresh)).toBe(0o600);
      expect(mode(nested)).toBe(0o700);
      expect(mode(join(dir, "new-parent"))).toBe(0o700);
    } finally {
      r1.close();
    }

    chmodSync(dir, 0o755);
    const existingDirFile = join(dir, "supervision.sqlite");
    const r2 = new DailyReview(board, existingDirFile);
    r2.close();
    expect(mode(dir)).toBe(0o755);
    expect(mode(existingDirFile)).toBe(0o600);

    chmodSync(existingDirFile, 0o644);
    const r3 = new DailyReview(board, existingDirFile);
    try {
      expect(mode(existingDirFile)).toBe(0o600);
      expect(mode(dir)).toBe(0o755);
    } finally {
      r3.close();
    }
    expect(mode(existingDirFile)).toBe(0o600);
  } finally {
    process.umask(previous);
    board.close();
  }
});

test("acknowledgeItem allows responsible agent, current escalation target, and host only", () => {
  const dir = mkDir("nb16-ack-auth-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop", { now: () => now });
  const review = openReview(board, dir, () => now);
  try {
    setupOrgOn(board);
    board.control("mgr1", "active");
    const make = (ref: string, responsibleAgent: string) =>
      review.upsertOpenItem({
        kind: "short_goal",
        subject: "确认权限 " + ref,
        sourceRef: "goal:" + ref,
        responsibleRole: "buyer",
        responsibleAgent,
        deadline: now + 5_000,
        escalateTo: "boss",
        sourceStartedAt: now - 1_000,
      });

    const own = make("ack-own", "buyer1");
    expect(review.acknowledgeItem("buyer1", own.id).acknowledgedBy).toBe("buyer1");

    const host = make("ack-host", "buyer1");
    expect(review.acknowledgeItem("boss", host.id).acknowledgedBy).toBe("boss");

    const denied = (actor: string, id: string) => {
      const before = review.getOpenItem(id)!;
      const count = () =>
        board.storeHandle().all<{ detail: string }>(
          "SELECT detail FROM audit_log WHERE project=? AND action='supervision.acknowledge_denied' AND agent=? AND ref=?",
          "shop",
          actor,
          id,
        );
      const n = count().length;
      let code = "";
      try {
        review.acknowledgeItem(actor, id);
      } catch (error) {
        if (error instanceof ContractError) code = error.code;
        else throw error;
      }
      expect(code).toBe("FORBIDDEN");
      expect(review.getOpenItem(id)!).toEqual(before);
      const after = count();
      expect(after).toHaveLength(n + 1);
      expect(JSON.parse(after[after.length - 1].detail).reason).toBe("FORBIDDEN");
    };

    const escalated = make("ack-escalated", "buyer1");
    const other = make("ack-previous", "buyer1");
    denied("mgr1", escalated.id);
    denied("peer", escalated.id);
    board.publish("mgr1", { topic: "room", type: "chat", summary: "经理在岗" }, "ack-mgr-active");
    now += 6_000;
    const esc = review.escalateDueItems().find((e) => e.itemId === escalated.id)!;
    expect(esc.target).toBe("mgr1");
    const acked = review.acknowledgeItem("mgr1", escalated.id);
    expect(acked.state).toBe("acknowledged");
    expect(acked.acknowledgedBy).toBe("mgr1");
    denied("peer", escalated.id);

    // After escalation moves to the boss, the previous manager is no longer the current target.
    review.escalateDueItems();
    expect(review.listEscalations(other.id).map((e) => e.target)).toEqual(["mgr1"]);
    board.control("mgr1", "offline");
    now += 3_600_001;
    review.escalateDueItems();
    expect(review.listEscalations(other.id).at(-1)!.target).toBe("boss");
    denied("mgr1", other.id);
  } finally {
    review.close();
    board.close();
  }
});
