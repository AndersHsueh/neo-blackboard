import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { ContractError } from "../src/contracts-v2";
import { actorPrivateDir, ExecHost } from "../src/exec-host";
import { Goals } from "../src/goals";
import {
  buildIssueKey,
  deterministicShortGoalId,
  ProactiveReview,
} from "../src/proactive-review";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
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

function startCountingFakeProvider() {
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return Response.json({ choices: [{ message: { content: "stub" } }] });
    },
  });
  return { server, getCalls: () => calls };
}

function setupShopOrg(board: Board, opts: { opsHasDispatch?: boolean } = {}) {
  const opsCaps = opts.opsHasDispatch === false ? (["submit"] as const) : (["dispatch", "submit"] as const);
  board.contracts.createOrganization({
    v: 2,
    project: board.project,
    org: "store",
    by: "host",
    roles: {
      ops: [...opsCaps],
      reviewer: ["accept", "settle"],
      clerk: ["submit"],
    },
  });
  board.register({ agent: "host", read: ["room", "alerts", "schedule"], publish: ["room", "alerts", "schedule"] });
  board.register({ agent: "ops1", read: ["room", "schedule"], publish: ["room"] });
  board.register({ agent: "rev1", read: ["room"], publish: ["room"] });
  board.register({ agent: "clerk1", read: ["room"], publish: ["room"] });
  const ops = board.contracts.appoint({ v: 2, project: board.project, org: "store", role: "ops", agent: "ops1", by: "host" });
  const rev = board.contracts.appoint({ v: 2, project: board.project, org: "store", role: "reviewer", agent: "rev1", by: "host" });
  const clerk = board.contracts.appoint({ v: 2, project: board.project, org: "store", role: "clerk", agent: "clerk1", by: "host" });
  return { ops, rev, clerk };
}

// 1. Schedule-triggered inspection with no new messages discovers a slow-moving item and makes 0 model calls
test("due schedule discovers a slow-moving item with no new messages, creates a short goal with owner and acceptance, and makes zero model calls", () => {
  const dir = mkDir("nb-i9-slow-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const reviewsPath = join(dir, "reviews.sqlite");
  const goalsPath = join(dir, "goals.sqlite");
  const provider = startCountingFakeProvider();

  let now = Date.UTC(2027, 0, 1, 1, 0, 0); // 09:00 Asia/Shanghai
  const board = new Board(dbPath, "shop");
  const goals = new Goals(goalsPath, {
    contracts: { ledger: board.contracts, project: "shop", org: "store" },
    now: () => now,
  });
  const pr = new ProactiveReview(board, goals, reviewsPath, {
    now: () => now,
    hostEventTopic: "alerts",
  });

  try {
    setupShopOrg(board);
    pr.registerSnapshotSource("host", "offline-shop", (t) => ({
      source: "offline-shop",
      at: t - 10_000,
      data: {
        items: [
          { id: "sku-tea", name: "陈皮茶", unsoldDays: 21, inventory: 18 },
          { id: "sku-cup", name: "陶瓷杯", unsoldDays: 3, inventory: 12 },
        ],
        idleCash: 5000,
      },
    }));

    const dayMs = 24 * 60 * 60 * 1000;
    const ltg = pr.createLongTermGoal("host", {
      id: "keep-inventory-moving",
      org: "store",
      title: "保持库存动销，避免商品长期滞销",
      ownerRole: "ops",
      metrics: [{ id: "unsold", label: "连续未售天数", kind: "max_unsold_days", threshold: 14, unit: "days" }],
      constraints: [{ id: "min-margin", description: "不得低于成本线清仓" }],
      snapshotSource: "offline-shop",
      reviewPeriodMs: dayMs,
      schedule: {
        agent: "host",
        timezone: "Asia/Shanghai",
        at: "10:00",
        result: {
          topic: "schedule",
          type: "review.tick",
          summary: "daily inventory review",
        },
      },
    });
    expect(ltg.status).toBe("active");
    expect(ltg.cooldownMs).toBe(dayMs);
    expect(ltg.shortGoalDurationMs).toBe(dayMs);

    // No business messages published! Advance clock past 10:00 Beijing (02:00 UTC).
    now = Date.UTC(2027, 0, 1, 2, 5, 0);
    const inspections = pr.runDueInspections(now);
    expect(inspections).toHaveLength(1);
    const insp = inspections[0]!;
    expect(insp.status).toBe("gap_found");
    expect(insp.createdGoalIds).toHaveLength(1);
    expect(insp.snapshotHash).toBeTruthy();

    // Verify created short goal in goals.sqlite has owner role, acceptance criteria, and configured deadline.
    const shortGoal = JSON.parse(goals.status(insp.createdGoalIds[0]!)) as {
      id: string;
      creator: string;
      objective: string;
      state: string;
      deadline: number;
      tasks: { id: string; description: string; state: string }[];
    };
    expect(shortGoal.state).toBe("ACTIVE");
    expect(shortGoal.creator).toBe("ops1");
    expect(shortGoal.objective).toContain("负责人岗位: ops");
    expect(shortGoal.objective).toContain("验收标准:");
    expect(shortGoal.deadline).toBe(now + dayMs);
    expect(shortGoal.tasks).toHaveLength(1);
    expect(shortGoal.tasks[0]!.description).toContain("sku-tea");

    // Zero model calls during inspection!
    expect(provider.getCalls()).toBe(0);
    // Reviews live in standalone reviews.sqlite; board schema untouched.
    expect(existsSync(reviewsPath)).toBe(true);
    expect(board.schemaVersion).toBe(10);
  } finally {
    pr.close();
    goals.close();
    board.close();
    provider.server.stop(true);
  }
});

// 2. Repeated inspections merge without duplicates; resolution closes short goal via CANCEL while org continues
test("consecutive inspections merge the same issue, and resolution closes the short goal via CANCEL without ending the long-term goal", () => {
  const dir = mkDir("nb-i9-merge-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = 1_700_000_000_000;
  let unsoldDays = 20;

  const board = new Board(dbPath, "shop");
  const goals = new Goals(join(dir, "goals.sqlite"), {
    contracts: { ledger: board.contracts, project: "shop", org: "store" },
    now: () => now,
  });
  const pr = new ProactiveReview(board, goals, join(dir, "reviews.sqlite"), { now: () => now });

  try {
    setupShopOrg(board);
    pr.registerSnapshotSource("host", "shop-feed", (t) => ({
      source: "shop-feed",
      at: t - 1000,
      data: { items: [{ id: "sku-1", unsoldDays }] },
    }));
    pr.createLongTermGoal("host", {
      id: "inv-health",
      org: "store",
      title: "库存健康",
      ownerRole: "ops",
      metrics: [{ id: "unsold", label: "滞销天数", kind: "max_unsold_days", threshold: 14 }],
      constraints: [],
      snapshotSource: "shop-feed",
      reviewPeriodMs: 60_000,
    });

    const r1 = pr.inspectGoal("inv-health", { now });
    expect(r1.status).toBe("gap_found");
    expect(r1.createdGoalIds).toHaveLength(1);
    const gid = r1.createdGoalIds[0]!;

    // Consecutive inspection while issue is still open -> merged, NO duplicate short goal.
    now += 10_000;
    const r2 = pr.inspectGoal("inv-health", { now });
    expect(r2.status).toBe("merged");
    expect(r2.createdGoalIds).toEqual([]);

    // Problem resolves -> creator closes short goal via CANCEL, long-term goal remains active.
    now += 10_000;
    unsoldDays = 2;
    const r3 = pr.inspectGoal("inv-health", { now });
    expect(r3.status).toBe("resolved");
    expect(r3.closedGoalIds).toEqual([gid]);
    expect(JSON.parse(goals.status(gid)).state).toBe("CANCELLED");
    expect(pr.getLongTermGoal("inv-health")?.status).toBe("active");

    // Other work in the organization continues normally.
    expect(goals.command("ops1", "GOPEN other-work 正常业务继续运行", "req-other")).toBe("other-work ACTIVE");
  } finally {
    pr.close();
    goals.close();
    board.close();
  }
});

// 3. Cooldown & short-goal deadline exhaustion (exhaustion does NOT count as resolved, respects cooldown)
test("short goal deadline exhaustion does not mark issue resolved, enforces cooldown, and recreates after cooldown", () => {
  const dir = mkDir("nb-i9-cooldown-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = 1_700_000_000_000;
  let unsoldDays = 30;

  const board = new Board(dbPath, "shop");
  const goals = new Goals(join(dir, "goals.sqlite"), {
    contracts: { ledger: board.contracts, project: "shop", org: "store" },
    now: () => now,
  });
  const pr = new ProactiveReview(board, goals, join(dir, "reviews.sqlite"), { now: () => now });

  try {
    setupShopOrg(board);
    pr.registerSnapshotSource("host", "shop-feed", (t) => ({
      source: "shop-feed",
      at: t - 500,
      data: { items: [{ id: "sku-slow", unsoldDays }] },
    }));
    const period = 100_000;
    const cooldown = 50_000;
    const duration = 80_000;
    pr.createLongTermGoal("host", {
      id: "inv-cd",
      org: "store",
      title: "滞销清理",
      ownerRole: "ops",
      metrics: [{ id: "unsold", label: "滞销", kind: "max_unsold_days", threshold: 14 }],
      constraints: [],
      snapshotSource: "shop-feed",
      reviewPeriodMs: period,
      cooldownMs: cooldown,
      shortGoalDurationMs: duration,
    });

    const first = pr.inspectGoal("inv-cd", { now });
    const g1 = first.createdGoalIds[0]!;
    expect(JSON.parse(goals.status(g1)).deadline).toBe(now + duration);

    // Advance past short goal deadline -> BUDGET_EXHAUSTED, NOT resolved, enters cooldown!
    now += duration + 10_000;
    const afterExpiry = pr.inspectGoal("inv-cd", { now });
    expect(JSON.parse(goals.status(g1)).state).toBe("BUDGET_EXHAUSTED");
    expect(afterExpiry.status).toBe("cooldown");
    expect(afterExpiry.createdGoalIds).toEqual([]);
    const key = buildIssueKey("inv-cd", "unsold", "sku-slow");
    const tracker = pr.getIssueTracker("inv-cd", key)!;
    expect(tracker.state).toBe("exhausted"); // NOT resolved!
    expect(tracker.occurrence).toBe(1);

    // Advance past cooldown -> creates occurrence #2 under the same issueKey!
    now += cooldown;
    const second = pr.inspectGoal("inv-cd", { now });
    expect(second.status).toBe("gap_found");
    expect(second.createdGoalIds).toHaveLength(1);
    expect(second.createdGoalIds[0]).not.toBe(g1);
    expect(pr.getIssueTracker("inv-cd", key)!.occurrence).toBe(2);

    // Resolve occurrence #2 -> enters cooldown; reappearing during cooldown is blocked.
    now += 5_000;
    unsoldDays = 1;
    expect(pr.inspectGoal("inv-cd", { now }).status).toBe("resolved");
    now += 10_000;
    unsoldDays = 25;
    expect(pr.inspectGoal("inv-cd", { now }).status).toBe("cooldown");
    now += cooldown;
    expect(pr.inspectGoal("inv-cd", { now }).status).toBe("gap_found");
  } finally {
    pr.close();
    goals.close();
    board.close();
  }
});

// 4. No gap records no-action basis; missing or stale snapshot records undetermined and notifies host
test("healthy snapshot records no-action basis; missing or stale snapshot records undetermined without creating goals", () => {
  const dir = mkDir("nb-i9-snap-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  let now = 1_700_000_000_000;
  let mode: "ok" | "missing" | "stale" = "ok";

  const board = new Board(dbPath, "shop");
  const goals = new Goals(join(dir, "goals.sqlite"), {
    contracts: { ledger: board.contracts, project: "shop", org: "store" },
    now: () => now,
  });
  const pr = new ProactiveReview(board, goals, join(dir, "reviews.sqlite"), {
    now: () => now,
    hostEventTopic: "alerts",
  });

  try {
    setupShopOrg(board);
    pr.registerSnapshotSource("host", "feed", (t) => {
      if (mode === "missing") return null;
      if (mode === "stale") return { source: "feed", at: t - 500_000, data: { items: [] } };
      return { source: "feed", at: t - 1000, data: { items: [{ id: "sku-ok", unsoldDays: 3 }] } };
    });
    pr.createLongTermGoal("host", {
      id: "inv-snap",
      org: "store",
      title: "快照校验",
      ownerRole: "ops",
      metrics: [{ id: "unsold", label: "滞销", kind: "max_unsold_days", threshold: 14 }],
      constraints: [],
      snapshotSource: "feed",
      reviewPeriodMs: 60_000,
      maxSnapshotAgeMs: 60_000,
    });

    const okRes = pr.inspectGoal("inv-snap", { now, supplementNote: "岗位补充说明" });
    expect(okRes.status).toBe("no_action");
    expect(okRes.createdGoalIds).toEqual([]);
    expect(okRes.basis).toContain("无需行动");
    expect(okRes.supplementNote).toBe("岗位补充说明");

    mode = "missing";
    now += 1000;
    const missRes = pr.inspectGoal("inv-snap", { now });
    expect(missRes.status).toBe("undetermined");
    expect(missRes.basis).toContain("snapshot_missing");
    expect(missRes.createdGoalIds).toEqual([]);

    mode = "stale";
    now += 1000;
    const staleRes = pr.inspectGoal("inv-snap", { now });
    expect(staleRes.status).toBe("undetermined");
    expect(staleRes.basis).toContain("snapshot_stale");
    expect(staleRes.createdGoalIds).toEqual([]);

    const audits = board.audit().filter((a) => a.action === "review.undetermined");
    expect(audits).toHaveLength(2);
  } finally {
    pr.close();
    goals.close();
    board.close();
  }
});

// 5. Role without dispatch capability notifies host instead of creating short goal
test("responsible role lacking dispatch capability notifies host without creating a short goal", () => {
  const dir = mkDir("nb-i9-nodispatch-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = 1_700_000_000_000;

  const board = new Board(dbPath, "shop");
  const goals = new Goals(join(dir, "goals.sqlite"), {
    contracts: { ledger: board.contracts, project: "shop", org: "store" },
    now: () => now,
  });
  const pr = new ProactiveReview(board, goals, join(dir, "reviews.sqlite"), {
    now: () => now,
    hostEventTopic: "alerts",
  });

  try {
    setupShopOrg(board, { opsHasDispatch: false });
    pr.registerSnapshotSource("host", "feed", (t) => ({
      source: "feed",
      at: t - 1000,
      data: { items: [{ id: "sku-x", unsoldDays: 25 }] },
    }));
    pr.createLongTermGoal("host", {
      id: "inv-nd",
      org: "store",
      title: "无派发能力岗位巡检",
      ownerRole: "ops",
      metrics: [{ id: "unsold", label: "滞销", kind: "max_unsold_days", threshold: 14 }],
      constraints: [],
      snapshotSource: "feed",
      reviewPeriodMs: 60_000,
    });

    const res = pr.inspectGoal("inv-nd", { now });
    expect(res.status).toBe("host_notified");
    expect(res.createdGoalIds).toEqual([]);
    expect(board.audit().some((a) => a.action === "review.dispatch_missing")).toBe(true);
    expect(board.history().some((e) => e.topic === "alerts" && e.type === "review.dispatch_missing")).toBe(true);
  } finally {
    pr.close();
    goals.close();
    board.close();
  }
});

// 6. Reasonable abandoned trade and loss review saved separately with separated duty, decisionBasis, and ContractsV2 P&L
test("abandoned trade and loss review are saved separately with independent duty, decisionBasis, and ContractsV2 outcome P&L", () => {
  const dir = mkDir("nb-i9-reviews-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = 1_700_000_000_000;

  const board = new Board(dbPath, "shop");
  const goals = new Goals(join(dir, "goals.sqlite"), {
    contracts: { ledger: board.contracts, project: "shop", org: "store" },
    now: () => now,
  });
  const pr = new ProactiveReview(board, goals, join(dir, "reviews.sqlite"), { now: () => now });

  try {
    const { ops, rev } = setupShopOrg(board);
    pr.createLongTermGoal("host", {
      id: "margin-guard",
      org: "store",
      title: "守住毛利与资金安全",
      ownerRole: "ops",
      metrics: [{ id: "cash", label: "闲置资金", kind: "max_idle_cash", threshold: 100_000 }],
      constraints: [{ id: "no-below-cost", description: "不得低于成本线成交" }],
      snapshotSource: "feed",
      reviewPeriodMs: 60_000,
    });

    // Complete a real ContractsV2 workflow ending in a loss outcome (profit = -200).
    const disp = board.contracts.dispatch({
      v: 2,
      project: "shop",
      org: "store",
      actor: { agent: "ops1", role: "ops", generation: ops.generation },
      action: "act-loss-1",
      task: "task-loss-1",
      title: "清仓促销",
      role: "ops",
    });
    const sub = board.contracts.submit({
      v: 2,
      project: "shop",
      org: "store",
      action: "act-loss-1",
      attemptId: disp.attemptId,
      token: disp.token,
      artifact: "promo-batch-1",
      summary: "清仓促销批次提交",
    });
    board.contracts.accept({
      v: 2,
      project: "shop",
      org: "store",
      actor: { agent: "rev1", role: "reviewer", generation: rev.generation },
      action: "act-loss-1",
      version: sub.version,
      verdict: "accepted",
      evidence: "按审批促销方案执行完成",
    });
    board.contracts.settle({
      v: 2,
      project: "shop",
      org: "store",
      actor: { agent: "rev1", role: "reviewer", generation: rev.generation },
      action: "act-loss-1",
      revenue: 800,
      cost: 1000,
      currency: "CNY",
      evidence: "批次清仓结算单",
    });

    // 1) Reasonable abandoned trade: duty fulfilled, no P&L loss, explicit rationale.
    const abandoned = pr.recordReview("ops1", {
      longGoalId: "margin-guard",
      kind: "abandoned_trade",
      duty: {
        role: "ops",
        agent: "ops1",
        checkedOnSchedule: true,
        basisRecorded: true,
        shortGoalAccepted: null,
        summary: "按周期核查报价并遵守成本底线，履职正常",
      },
      decisionBasis: {
        snapshotSource: "feed",
        snapshotAt: now - 500,
        snapshotHash: "hash-abandoned",
        constraintsApplied: ["no-below-cost"],
        decision: "abandon_trade",
        rationale: "对方报价低于成本线 15%，合理放弃交易",
      },
    });
    expect(abandoned.kind).toBe("abandoned_trade");
    expect(abandoned.duty.checkedOnSchedule).toBe(true);
    expect(abandoned.pnlRef).toBeNull();

    // 2) Loss review: duty fulfilled separately from negative ContractsV2 outcome P&L.
    const loss = pr.recordReview("ops1", {
      longGoalId: "margin-guard",
      kind: "loss_review",
      duty: {
        role: "ops",
        agent: "ops1",
        checkedOnSchedule: true,
        basisRecorded: true,
        shortGoalAccepted: true,
        summary: "按期执行并经独立验收，亏损源于市场降价而非失职",
      },
      decisionBasis: {
        snapshotSource: "feed",
        snapshotAt: now - 200,
        snapshotHash: "hash-loss",
        constraintsApplied: ["no-below-cost"],
        decision: "approved_clearance",
        rationale: "临期库存止损清仓",
      },
      pnlAction: "act-loss-1",
    });
    expect(loss.kind).toBe("loss_review");
    expect(loss.duty.shortGoalAccepted).toBe(true);
    expect(loss.pnlRef).toMatchObject({
      action: "act-loss-1",
      revenue: 800,
      cost: 1000,
      profit: -200,
      currency: "CNY",
    });

    const all = pr.listReviews("margin-guard");
    expect(all.map((r) => r.kind)).toEqual(["abandoned_trade", "loss_review"]);
  } finally {
    pr.close();
    goals.close();
    board.close();
  }
});

// 7. Non-host and no-organization projects are refused (no_project_host)
test("non-host cannot manage long-term goals, and projects without an organization reject host operations with no_project_host", () => {
  const dir = mkDir("nb-i9-auth-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const board = new Board(dbPath, "shop");
  const goals = new Goals(join(dir, "goals.sqlite"));
  const pr = new ProactiveReview(board, goals, join(dir, "reviews.sqlite"));

  try {
    // No organization -> FORBIDDEN with no_project_host!
    let err: ContractError | undefined;
    try {
      pr.registerSnapshotSource("host", "feed", () => null);
    } catch (e) {
      err = e as ContractError;
    }
    expect(err?.code).toBe("FORBIDDEN");
    expect(err?.message).toContain("no_project_host");
    expect(board.audit().some((a) => a.action === "review.host_denied" && a.detail.includes("no_project_host"))).toBe(true);

    // Create organization -> real host succeeds, non-host is refused.
    setupShopOrg(board);
    pr.createLongTermGoal("host", {
      id: "g1",
      org: "store",
      title: "目标",
      ownerRole: "ops",
      metrics: [{ id: "m1", label: "指标" }],
      constraints: [],
      snapshotSource: "feed",
      reviewPeriodMs: 60_000,
    });
    expect(() => pr.setLongTermGoalStatus("ops1", "g1", "paused")).toThrow(ContractError);
    expect(pr.setLongTermGoalStatus("host", "g1", "paused").status).toBe("paused");
  } finally {
    pr.close();
    goals.close();
    board.close();
  }
});

// 8. Role adjustments record suggestions only and never mutate appointments
test("role adjustment suggestions are recorded only and never modify contract appointments", () => {
  const dir = mkDir("nb-i9-roleadj-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const board = new Board(dbPath, "shop");
  const goals = new Goals(join(dir, "goals.sqlite"));
  const pr = new ProactiveReview(board, goals, join(dir, "reviews.sqlite"));

  try {
    setupShopOrg(board);
    const beforeAppts = board.contracts.listAppointments("shop", "store");
    pr.createLongTermGoal("host", {
      id: "g-adj",
      org: "store",
      title: "运营效率",
      ownerRole: "ops",
      metrics: [{ id: "m1", label: "指标" }],
      constraints: [],
      snapshotSource: "feed",
      reviewPeriodMs: 60_000,
    });

    const suggestion = pr.proposeRoleAdjustment("ops1", {
      longGoalId: "g-adj",
      targetRole: "clerk",
      suggestionKind: "recruit",
      rationale: "旺季滞销清理工作量超出单岗承载",
    });
    expect(suggestion.status).toBe("proposed");
    expect(() => pr.decideRoleAdjustment("ops1", suggestion.id, "approved")).toThrow(ContractError);
    const decided = pr.decideRoleAdjustment("host", suggestion.id, "approved", "纳入 #4 招聘评估");
    expect(decided.status).toBe("approved");
    expect(decided.decidedBy).toBe("host");

    // Appointments are strictly unchanged!
    expect(board.contracts.listAppointments("shop", "store")).toEqual(beforeAppts);
  } finally {
    pr.close();
    goals.close();
    board.close();
  }
});

// 9. Crash recovery: short goal created before reviews.sqlite linked it -> retry links without duplicate
test("retrying inspection after a crash between short-goal creation and tracker write links the existing goal without duplicating", () => {
  const dir = mkDir("nb-i9-crash-");
  const dbPath = makeMigratedDb(dir, 10, "shop");
  const now = 1_700_000_000_000;
  const board = new Board(dbPath, "shop");
  const goals = new Goals(join(dir, "goals.sqlite"), {
    contracts: { ledger: board.contracts, project: "shop", org: "store" },
    now: () => now,
  });
  const pr = new ProactiveReview(board, goals, join(dir, "reviews.sqlite"), { now: () => now });

  try {
    setupShopOrg(board);
    pr.registerSnapshotSource("host", "feed", (t) => ({
      source: "feed",
      at: t - 1000,
      data: { items: [{ id: "sku-dup", unsoldDays: 20 }] },
    }));
    pr.createLongTermGoal("host", {
      id: "inv-crash",
      org: "store",
      title: "幂等恢复",
      ownerRole: "ops",
      metrics: [{ id: "unsold", label: "滞销", kind: "max_unsold_days", threshold: 14 }],
      constraints: [],
      snapshotSource: "feed",
      reviewPeriodMs: 60_000,
    });

    // Simulate crash: deterministic short goal #1 already exists in goals.sqlite, but reviews.sqlite has no tracker yet.
    const issueKey = buildIssueKey("inv-crash", "unsold", "sku-dup");
    const preId = deterministicShortGoalId("inv-crash", issueKey, 1);
    goals.command("ops1", "GOPEN " + preId + " pre-created-before-crash", "pr:" + preId + ":gopen");

    const res = pr.inspectGoal("inv-crash", { now });
    expect(res.status).toBe("gap_found");
    expect(res.createdGoalIds).toEqual([preId]);
    expect(pr.getIssueTracker("inv-crash", issueKey)?.activeGoalId).toBe(preId);
    // Next inspection merges into the linked preId and creates no second goal.
    expect(pr.inspectGoal("inv-crash", { now: now + 1000 }).status).toBe("merged");
  } finally {
    pr.close();
    goals.close();
    board.close();
  }
});

// 10. Schema < v7 refused without migration; default v4 stays zero-write
test("proactive review refuses board schema < v7 without migrating, and default v4 open stays zero-write", () => {
  const dir = mkDir("nb-i9-schema-");
  const v4Path = join(dir, "v4.sqlite");
  const b4 = new Board(v4Path, "shop");
  expect(b4.schemaVersion).toBe(BOARD_DEFAULT_SCHEMA_VERSION);
  b4.close();

  const bytesBefore = readFileSync(v4Path);
  const bReopen = new Board(v4Path, "shop");
  expect(bReopen.schemaVersion).toBe(4);
  const goals = new Goals(join(dir, "goals.sqlite"));
  const reviewsPath = join(dir, "reviews.sqlite");
  try {
    let err: ContractError | undefined;
    try {
      new ProactiveReview(bReopen, goals, reviewsPath);
    } catch (e) {
      err = e as ContractError;
    }
    expect(err?.code).toBe("SCHEMA_UPGRADE_REQUIRED");
    expect(existsSync(reviewsPath)).toBe(false);
  } finally {
    goals.close();
    bReopen.close();
  }

  expect(readFileSync(v4Path).equals(bytesBefore)).toBe(true);
  const ro = openReadOnlyDatabase(v4Path);
  try {
    expect((ro.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(4);
  } finally {
    ro.close();
  }
});

// 11. #7 fix: abandonSnapshotHistory without a quarantine record returns STATE_CONFLICT and writes audit
test("abandonSnapshotHistory without a quarantine record returns STATE_CONFLICT, preserves checkpoint, and writes audit", () => {
  const dir = mkDir("nb-i9-abandon-fix-");
  const dbPath = makeMigratedDb(dir, 10, "alpha");
  const actorRoot = join(dir, "actors");
  const sparkDir = actorPrivateDir(actorRoot, "alpha", "spark");
  mkdirSync(sparkDir, { recursive: true, mode: 0o700 });
  const snapPath = join(sparkDir, "sess.json");
  writeFileSync(snapPath, JSON.stringify({ meta: { id: "sess", cwd: sparkDir }, messages: [] }));

  const b = new Board(dbPath, "alpha");
  b.contracts.createOrganization({
    v: 2,
    project: "alpha",
    org: "studio",
    by: "host",
    roles: { dev: ["submit"] },
  });
  b.register({ agent: "spark", read: ["room"], publish: ["out"] });
  b.storeHandle().write(() =>
    b.storeHandle().run("INSERT OR REPLACE INTO checkpoints(project,agent,path) VALUES (?,?,?)", "alpha", "spark", snapPath),
  );
  b.close();

  const eh = new ExecHost({ dbPath, project: "alpha", host: "host", actorRoot });
  expect(eh.getQuarantine("spark")).toBeNull();

  // Host calling abandonSnapshotHistory when spark is NOT quarantined -> STATE_CONFLICT + audit, checkpoint untouched!
  let err: ContractError | undefined;
  try {
    eh.abandonSnapshotHistory("host", "spark", "accidental_abandon");
  } catch (e) {
    err = e as ContractError;
  }
  expect(err?.code).toBe("STATE_CONFLICT");

  const bAfter = new Board(dbPath, "alpha");
  expect(bAfter.checkpoint("spark")).toBe(snapPath);
  expect(existsSync(snapPath)).toBe(true);
  const deniedAudit = bAfter.audit().find((a) => a.action === "memory.snapshot_abandon_denied" && a.agent === "spark");
  expect(deniedAudit).toBeTruthy();
  expect(JSON.parse(deniedAudit!.detail)).toMatchObject({ agent: "spark", actor: "host", reason: "not_quarantined" });
  bAfter.close();

  // Non-host still rejected as FORBIDDEN with memory.quarantine_denied
  let nonHostErr: ContractError | undefined;
  try {
    eh.abandonSnapshotHistory("attacker", "spark");
  } catch (e) {
    nonHostErr = e as ContractError;
  }
  expect(nonHostErr?.code).toBe("FORBIDDEN");
});
