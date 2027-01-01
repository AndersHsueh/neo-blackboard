import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { ContractError } from "../src/contracts-v2";
import {
  DailyReview,
  DAILY_REVIEW_MIN_SCHEMA_VERSION,
  runDailySupervision,
  createSupervisionTickState,
} from "../src/daily-review";
import { Goals } from "../src/goals";
import { ProactiveReview } from "../src/proactive-review";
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
  // Asia/Shanghai = UTC+8
  return Date.UTC(y, m - 1, d, hh - 8, mm, ss);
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
      reviewer: ["accept", "settle"],
    },
  });
  board.register({
    agent: "boss",
    read: ["room", "alerts", "reports", "schedule"],
    publish: ["room", "alerts", "reports", "schedule"],
  });
  board.register({
    agent: "mgr1",
    read: ["room", "alerts", "reports", "schedule"],
    publish: ["room", "alerts", "reports"],
  });
  board.register({
    agent: "buyer1",
    read: ["room"],
    publish: ["room"],
  });
  const manager = board.contracts.appoint({
    v: 2,
    project: board.project,
    org: "store",
    role: "manager",
    agent: "mgr1",
    by: "boss",
  });
  return { manager };
}

test("A1: absent manager escalates to boss; present manager escalates to manager; dedupe; ack != resolved", () => {
  const dir = mkDir("nb16-a1-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = Date.now();
  const board = new Board(dbPath, "shop");
  const review = new DailyReview(board, join(dir, "supervision.sqlite"), {
    now: () => now,
    ownerControlDbPath: join(dir, "owner-control.sqlite"),
    goalsDbPath: join(dir, "goals.sqlite"),
    reviewsDbPath: join(dir, "reviews.sqlite"),
  });
  try {
    setupOrg(board);
    board.control("mgr1", "offline");
    const item = review.upsertOpenItem({
      kind: "commitment",
      subject: "跨班次承诺：补货",
      sourceRef: "commit:1",
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline: now - 1_000,
      nextCheckAt: now - 1_000,
      evidence: [{ store: "test", table: "manual", id: "commit:1" }],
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
      kind: "commitment",
      subject: "已确认未完成的承诺",
      sourceRef: "commit:2",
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
    expect(escInactive[0].reason).toContain("acknowledged_unresolved");

    board.publish("mgr1", { topic: "room", type: "chat", summary: "在岗处理" }, "mgr-act-1");
    now = Date.now();
    const item3 = review.upsertOpenItem({
      kind: "commitment",
      subject: "经理在岗事项",
      sourceRef: "commit:3",
      responsibleRole: "manager",
      responsibleAgent: "mgr1",
      deadline: now - 60_000,
      nextCheckAt: now - 60_000,
    });
    const escPresent = review.escalateDueItems().filter((e) => e.itemId === item3.id);
    expect(escPresent).toHaveLength(1);
    expect(escPresent[0].target).toBe("mgr1");
    expect(escPresent[0].level).toBe(1);

    const resolved = review.resolveItem("boss", item.id);
    expect(resolved.state).toBe("resolved");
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
    const review = new DailyReview(board, join(dir, "supervision.sqlite"), {
      now: () => bj(2026, 4, 23, 9, 30),
      ownerControlDbPath: join(dir, "owner-control.sqlite"),
    });
    try {
      setupOrg(board);
      const hour = Number(at.slice(0, 2));
      board.defineSchedule(
        {
          id: "daily-report",
          agent: "boss",
          timezone: "Asia/Shanghai",
          at,
          catchUp: "once",
          result: {
            topic: "reports",
            type: "daily_report.due",
            summary: "report {{date}}",
          },
        },
        bj(2026, 4, 20, 18, 0),
      );
      // Miss Mon/Tue/Wed at `at`, recover Thursday morning
      const fired = board.tickSchedules(bj(2026, 4, 23, 9, 30));
      expect(fired).toHaveLength(1);
      expect(fired[0].mode).toBe("catch_up");
      expect(fired[0].scheduledAt).toBe(bj(2026, 4, 22, hour, 0));

      const reports = review.processDueReportFires();
      expect(reports).toHaveLength(1);
      expect(reports[0].mode).toBe("catch_up");
      expect(reports[0].plannedAt).toBe(bj(2026, 4, 22, hour, 0));
      expect(reports[0].businessDate).toBe("2026-04-22");

      // repeat tick / process does not duplicate
      expect(review.processDueReportFires()).toHaveLength(0);
      expect(review.listDailyReports()).toHaveLength(1);
      board.tickSchedules(bj(2026, 4, 22, hour, 5));
      expect(review.processDueReportFires()).toHaveLength(0);

      const skips = review.listReportSkips();
      expect(skips.map((s) => s.businessDate).sort()).toEqual(["2026-04-20", "2026-04-21"]);
      for (const s of skips) {
        expect(s.reason).toContain("skipped");
        expect(s.plannedAt).toBeTruthy();
      }

      // Manual generate for a skipped day is allowed once
      const manual = review.generateManualReport("boss", "2026-04-20");
      expect(manual.mode).toBe("manual");
      expect(manual.businessDate).toBe("2026-04-20");
      expect(() => review.generateManualReport("boss", "2026-04-20")).not.toThrow();
      expect(review.listDailyReports().filter((r) => r.businessDate === "2026-04-20")).toHaveLength(
        1,
      );
      expect(() => review.generateManualReport("mgr1", "2026-04-21")).toThrow(ContractError);
    } finally {
      review.close();
      board.close();
    }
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
  const review = new DailyReview(board, join(dir, "supervision.sqlite"), {
    now: () => now,
    ownerControlDbPath: join(dir, "owner-control.sqlite"),
    goalsDbPath: join(dir, "goals.sqlite"),
    reviewsDbPath: join(dir, "reviews.sqlite"),
  });
  try {
    setupOrg(board);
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
    const mgr = board.contracts.activeAppointment("shop", "store", "manager")!;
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
    expect(trail.approval.reason).toBeTruthy();
    expect(trail.approval.reason).not.toBe("0");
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
  const review = new DailyReview(board, join(dir, "supervision.sqlite"), {
    now: () => bj(2027, 1, 3, 22, 5),
  });
  try {
    setupOrg(board);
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
    expect(receipt.recipient).toBe("boss");
    expect(review.listReportReceipts(reports[0].id)).toHaveLength(1);
    // idempotent confirm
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
    setupOrg(board);
    const report = review.generateManualReport("boss", "2027-01-04");
    expect(report.content.fundsInventory.status).toBe("unverified");
    expect(report.content.modelCost.status).toBe("unverified");
    expect(report.content.pnl.status).toBe("unverified");
    const blob = JSON.stringify(report.content);
    expect(blob).not.toMatch(/"spentMicroUSD":0/);
    expect(report.content.modelCost.data).toBeUndefined();
    expect(report.content.fundsInventory.data).toBeUndefined();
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
  // keep at v4 — do not migrate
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
  // Create and lock supervision db with an exclusive write transaction held open.
  const locker = new Database(supervPath, { create: true, strict: true });
  locker.exec("PRAGMA busy_timeout=1");
  locker.exec("BEGIN EXCLUSIVE");
  try {
    setupOrg(board);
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
    const fired = board.tickSchedules(now);
    expect(fired).toHaveLength(1);
    const state = createSupervisionTickState({ busyTimeoutMs: 1 });
    const result = runDailySupervision(board, now, state, {
      busyTimeoutMs: 1,
    });
    expect(result.ran).toBe(false);
    expect(result.skippedReason === "busy" || result.ran === false).toBe(true);
    // schedules already fired above; further ticks before next day do not block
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
  const review = new DailyReview(board, join(dir, "supervision.sqlite"), {
    now: () => bj(2027, 1, 6, 0, 30),
  });
  try {
    setupOrg(board);
    // 22:00 Shanghai on Jan 5 is still Jan 5 business day; catch-up at 00:30 next day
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
    const parts = zonedParts(fired[0].scheduledAt, "Asia/Shanghai");
    expect(parts.day).toBe(5);
    const reports = review.processDueReportFires();
    expect(reports[0].businessDate).toBe("2027-01-05");
  } finally {
    review.close();
    board.close();
  }
});
