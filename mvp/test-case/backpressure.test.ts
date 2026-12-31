import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { BOARD_SCHEMA_VERSION } from "../src/storage";
import { CostLedger, costLedgerPath } from "../src/cost";
import {
  NOTIFY_SCHEMA_VERSION,
  defaultTier,
  notifyStorePath,
  type NotifyPolicy,
} from "../src/notify";
import { normalizeModelPolicy } from "../src/policy";

// Declared delivery bound for critical notifications (approvals and final acceptance).
const LATENCY_BOUND_TICKS = 2;
const LATENCY_BOUND_MS = 2000;

function virtual(start = Date.now()) {
  let value = start;
  return { now: () => value, advance: (ms: number) => (value += ms) };
}

test("72 discussions with approvals and final acceptance deliver critical items inside the declared bound", () => {
  const clock = virtual();
  const policy: NotifyPolicy = {
    now: clock.now,
    projectQueue: 20,
    memberQueue: 3,
    digestBatch: 8,
    digestDelayMs: 240,
    dedupWindowMs: 600_000,
    backoffMs: 40,
    maxBackoffMs: 160,
  };
  const board = new Board(":memory:", "replay", { notify: policy });
  try {
    board.register({ agent: "host", read: ["room"], publish: ["room"] });
    const members = ["dev", "qa", "reviewer", "scribe"];
    for (const agent of members) {
      board.register({ agent, read: ["room"], publish: ["room"] });
      for (const type of ["chat", "task", "result", "approval", "acceptance", "goal.delivery"])
        board.subscribe({ agent, name: type, all: [{ topic: "room", type }] });
    }
    const publishTick = new Map<string, number>();
    const delivered = new Map<string, number>();
    const critical: string[] = [];
    let tick = 0;
    let seq = 0;
    const publish = (agent: string, type: string, summary: string) => {
      const fact = board.publish(agent, { topic: "room", type, summary }, "k" + ++seq);
      publishTick.set(fact.id, tick);
      if (defaultTier(fact) === "critical") critical.push(fact.id);
      return fact;
    };
    const serve = (agent: string, atTick: number) => {
      const job = board.claim(agent);
      if (!job) return null;
      for (const input of job.inputs) {
        const key = input.id + "|" + agent;
        if (!delivered.has(key)) delivered.set(key, atTick);
      }
      board.complete(job);
      return job;
    };
    let discussionPublished = 0;
    for (tick = 1; tick <= 40; tick++) {
      clock.advance(10);
      if (tick <= 36)
        for (let k = 0; k < 2; k++) {
          publish("host", "chat", "讨论 " + tick + "-" + k + "：接口细节待确认");
          discussionPublished++;
        }
      if (tick === 10) publish("host", "approval", "approval: deploy step 10");
      if (tick === 26) publish("host", "approval", "approval: release notes gate");
      if (tick === 28) publish("host", "task", "task: implement widget");
      if (tick === 32) publish("host", "result", "result: widget ready");
      if (tick === 35) publish("host", "acceptance", "final acceptance: v2 verified");
      if (tick === 36)
        publish("host", "goal.delivery", "Goal delivery SUCCEEDED STATUS delivery");
      while (board.dispatch(64) === 64) {}
      for (const agent of members) serve(agent, tick);
    }
    for (let i = 0; i < 300; i++) {
      tick++;
      clock.advance(10);
      while (board.dispatch(64) === 64) {}
      let any = false;
      for (const agent of members) if (serve(agent, tick)) any = true;
      const live = board.liveStatus();
      if (!any && !live.jobs.length && !live.pending && !board.bufferedNotifications().length)
        break;
    }
    expect(discussionPublished).toBeGreaterThanOrEqual(64);
    expect(critical).toHaveLength(4);
    for (const id of critical)
      for (const agent of members) {
        const at = delivered.get(id + "|" + agent);
        expect(at).toBeDefined();
        expect(at! - publishTick.get(id)!).toBeLessThanOrEqual(LATENCY_BOUND_TICKS);
      }
    const readable = board.facts("dev").map((f) => f.summary);
    expect(readable.filter((s) => s.startsWith("讨论 ")).length).toBe(discussionPublished);
    const report = board.notifyReport();
    expect(report.modelCalls).toBe(report.deliveries.length);
    const discussionDeliveries = report.deliveries.filter((d) => d.tier === "discussion").length;
    const naive = discussionPublished * members.length;
    expect(discussionDeliveries * 4).toBeLessThanOrEqual(naive);
    expect(report.suppressed["discussion_merged"]).toBe(naive);
    expect(report.critical).toMatchObject({
      total: critical.length * members.length,
      delivered: critical.length * members.length,
      undelivered: 0,
    });
    expect(report.critical.maxLatencyMs!).toBeLessThanOrEqual(LATENCY_BOUND_MS);
    expect(report.queue.peakReady).toBeLessThanOrEqual(policy.projectQueue! + members.length);
    expect(report.queue.peakBacklog).toBeGreaterThan(0);
    console.log(
      "replay report",
      JSON.stringify({
        discussions: discussionPublished,
        naiveWakes: naive,
        discussionDeliveries,
        modelCalls: report.modelCalls,
        suppressed: report.suppressed,
        critical: report.critical,
        queue: report.queue,
      }),
    );
  } finally {
    board.close();
  }
});

test("mutual thanks terminate and suppressed chatter stays queryable", () => {
  const clock = virtual();
  const board = new Board(":memory:", "thanks", {
    notify: {
      now: clock.now,
      projectQueue: 32,
      memberQueue: 8,
      digestBatch: 1,
      digestDelayMs: 0,
      dedupWindowMs: 600_000,
      backoffMs: 20,
      maxBackoffMs: 80,
    },
  });
  try {
    for (const agent of ["a", "b"]) {
      board.register({ agent, read: ["room"], publish: ["room"] });
      board.subscribe({ agent, name: "thanks", all: [{ topic: "room", type: "thanks" }] });
    }
    const phrases = ["感谢", "不客气", "thanks", "谢谢大家", "谢谢"];
    let replies = 0;
    const calls: string[] = [];
    const autoReply = (agent: string) => {
      const job = board.claim(agent);
      if (!job) return false;
      calls.push(agent);
      const parent = job.inputs.find((f) => f.author !== agent);
      if (parent) {
        clock.advance(10);
        board.reply(
          agent,
          parent.id,
          { topic: "room", type: "thanks", summary: phrases[replies % phrases.length] },
          "reply-" + replies,
        );
        replies++;
      }
      board.complete(job);
      return true;
    };
    board.publish("a", { topic: "room", type: "thanks", summary: "谢谢" }, "root");
    for (let round = 0; round < 50; round++) {
      clock.advance(10);
      while (board.dispatch(64) === 64) {}
      let any = false;
      for (const agent of ["a", "b"]) if (autoReply(agent)) any = true;
      const live = board.liveStatus();
      if (!any && !live.jobs.length && !live.pending) break;
    }
    const report = board.notifyReport();
    expect(replies).toBeLessThanOrEqual(2);
    expect(calls.length).toBeLessThanOrEqual(4);
    expect(board.history().length).toBeLessThanOrEqual(3);
    expect(report.suppressed["duplicate"]).toBeGreaterThanOrEqual(1);
    const readable = board.facts("a").map((f) => f.summary);
    expect(readable).toContain("谢谢");
    expect(readable.some((s) => s.startsWith("感谢") || s === "不客气" || s === "thanks")).toBe(
      true,
    );
    console.log(
      "thanks report",
      JSON.stringify({
        replies,
        calls: calls.length,
        events: board.history().length,
        suppressed: report.suppressed,
      }),
    );
  } finally {
    board.close();
  }
});

test("a slow consumer and a saturated project never stall another project", () => {
  const clock = virtual();
  const shared: NotifyPolicy = {
    now: clock.now,
    projectQueue: 3,
    memberQueue: 2,
    digestBatch: 2,
    digestDelayMs: 50,
    dedupWindowMs: 0,
    backoffMs: 20,
    maxBackoffMs: 80,
    pendingLimit: 6,
  };
  const blocked = new Board(":memory:", "blocked", { notify: shared });
  const healthy = new Board(":memory:", "healthy", { notify: shared });
  try {
    const setup = (board: Board, agents: string[], types: string[]) => {
      board.register({ agent: "host", read: ["room"], publish: ["room"] });
      for (const agent of agents) {
        board.register({ agent, read: ["room"], publish: ["room"] });
        for (const type of types)
          board.subscribe({ agent, name: type, all: [{ topic: "room", type }] });
      }
    };
    setup(blocked, ["slow", "fast1", "fast2"], ["chat", "task"]);
    setup(healthy, ["lead", "worker"], ["chat", "approval"]);
    const publishTick = new Map<string, number>();
    const delivered = new Map<string, number>();
    const calls = new Map<string, number>();
    let tick = 0;
    let seq = 0;
    const publish = (board: Board, type: string, summary: string) => {
      const fact = board.publish("host", { topic: "room", type, summary }, "k" + ++seq);
      publishTick.set(fact.id, tick);
      return fact;
    };
    const serve = (board: Board, agent: string, atTick: number) => {
      const job = board.claim(agent);
      if (!job) return null;
      calls.set(board.project + ":" + agent, (calls.get(board.project + ":" + agent) ?? 0) + 1);
      for (const input of job.inputs) {
        const key = input.id + "|" + agent;
        if (!delivered.has(key)) delivered.set(key, atTick);
      }
      board.complete(job);
      return job;
    };
    const approvals: string[] = [];
    for (tick = 1; tick <= 30; tick++) {
      clock.advance(10);
      if (tick <= 20)
        for (let k = 0; k < 2; k++) publish(blocked, "chat", "阻塞项目讨论 " + tick + "-" + k);
      if (tick <= 12 && tick % 3 === 0) publish(blocked, "task", "阻塞项目任务 " + tick);
      if (tick <= 15) publish(healthy, "chat", "正常项目讨论 " + tick);
      if (tick === 8 || tick === 16)
        approvals.push(publish(healthy, "approval", "approval: gate " + tick).id);
      blocked.dispatch(64);
      healthy.dispatch(64);
      serve(blocked, "fast1", tick);
      serve(blocked, "fast2", tick);
      serve(healthy, "lead", tick);
      serve(healthy, "worker", tick);
    }
    for (const id of approvals)
      for (const agent of ["lead", "worker"]) {
        const at = delivered.get(id + "|" + agent);
        expect(at).toBeDefined();
        expect(at! - publishTick.get(id)!).toBeLessThanOrEqual(LATENCY_BOUND_TICKS);
      }
    const blockedReport = blocked.notifyReport();
    const healthyReport = healthy.notifyReport();
    expect(blockedReport.queue.ready).toBeLessThanOrEqual(shared.projectQueue!);
    expect(blockedReport.queue.peakReady).toBeLessThanOrEqual(shared.projectQueue!);
    expect(blockedReport.queue.pending).toBeLessThanOrEqual(3 * shared.pendingLimit!);
    expect(
      (blockedReport.suppressed["member_queue"] ?? 0) +
        (blockedReport.suppressed["project_queue"] ?? 0),
    ).toBeGreaterThan(0);
    expect(blocked.audit().some((a) => a.action === "backoff")).toBe(true);
    for (const agent of ["slow", "fast1", "fast2"])
      expect(blocked.bufferedNotifications(agent).length).toBeLessThanOrEqual(
        shared.pendingLimit!,
      );
    expect(blockedReport.deliveries.length).toBeGreaterThan(0);
    expect(calls.get("blocked:slow") ?? 0).toBe(0);
    expect(calls.get("blocked:fast1") ?? 0).toBeGreaterThan(0);
    expect(calls.get("blocked:fast2") ?? 0).toBeGreaterThan(0);
    expect(
      Math.abs((calls.get("blocked:fast1") ?? 0) - (calls.get("blocked:fast2") ?? 0)),
    ).toBeLessThanOrEqual(4);
    expect(blocked.facts("fast1").length).toBeGreaterThan(0);
    expect(healthyReport.critical).toMatchObject({ total: 4, delivered: 4, undelivered: 0 });
    expect(healthyReport.critical.maxLatencyMs!).toBeLessThanOrEqual(LATENCY_BOUND_MS);
    console.log(
      "isolation report",
      JSON.stringify({
        blocked: {
          queue: blockedReport.queue,
          suppressed: blockedReport.suppressed,
          calls: blockedReport.modelCalls,
          fast1: calls.get("blocked:fast1") ?? 0,
          fast2: calls.get("blocked:fast2") ?? 0,
          slow: calls.get("blocked:slow") ?? 0,
        },
        healthy: {
          queue: healthyReport.queue,
          suppressed: healthyReport.suppressed,
          calls: healthyReport.modelCalls,
          critical: healthyReport.critical,
        },
      }),
    );
  } finally {
    blocked.close();
    healthy.close();
  }
});

test("queue caps defer work with backoff and fair round-robin without dropping it", () => {
  const clock = virtual();
  const board = new Board(":memory:", "fair", {
    notify: {
      now: clock.now,
      projectQueue: 2,
      memberQueue: 2,
      digestBatch: 1,
      digestDelayMs: 0,
      dedupWindowMs: 0,
      backoffMs: 10,
      maxBackoffMs: 40,
      pendingLimit: 16,
    },
  });
  try {
    board.register({ agent: "host", read: ["room"], publish: ["room"] });
    const members = ["x", "y", "z"];
    for (const agent of members) {
      board.register({ agent, read: ["room"], publish: ["room"] });
      board.subscribe({ agent, name: "task", all: [{ topic: "room", type: "task" }] });
    }
    for (let i = 0; i < 4; i++)
      board.publish("host", { topic: "room", type: "task", summary: "task " + i }, "t" + i);
    const counts = new Map<string, number>();
    let tick = 0;
    for (; tick < 80; tick++) {
      clock.advance(10);
      while (board.dispatch(64) === 64) {}
      let any = false;
      for (const agent of members) {
        const job = board.claim(agent);
        if (!job) continue;
        any = true;
        counts.set(agent, (counts.get(agent) ?? 0) + 1);
        board.complete(job);
      }
      const live = board.liveStatus();
      if (!any && !live.jobs.length && !live.pending && !board.bufferedNotifications().length)
        break;
    }
    for (const agent of members) expect(counts.get(agent)).toBe(4);
    const report = board.notifyReport();
    expect(report.queue.peakReady).toBeLessThanOrEqual(2);
    expect(
      (report.suppressed["project_queue"] ?? 0) + (report.suppressed["member_queue"] ?? 0),
    ).toBeGreaterThan(0);
    console.log(
      "fairness report",
      JSON.stringify({
        ticks: tick,
        perMember: Object.fromEntries(counts),
        queue: report.queue,
        suppressed: report.suppressed,
      }),
    );
  } finally {
    board.close();
  }
});

test("independent notify.sqlite keeps board schema at v4, enforces its own version, and reconciles after rollback", () => {
  const dir = mkdtempSync(join(tmpdir(), "notify-sidecar-"));
  const dbPath = join(dir, "board.sqlite");
  const sidecarPath = notifyStorePath(dbPath);
  try {
    // 1. Default unconfigured Board keeps board.sqlite strictly at v4 with no notify tables or priority column.
    const b1 = new Board(dbPath, "sidecar");
    try {
      expect(b1.schemaVersion).toBe(4);
      // Opening without dispatching must not create a sidecar file.
      expect(existsSync(sidecarPath)).toBe(false);
      b1.register({ agent: "host", read: ["room"], publish: ["room"] });
      b1.register({ agent: "dev", read: ["room"], publish: ["room"] });
      b1.subscribe({ agent: "dev", name: "chat", all: [{ topic: "room", type: "chat" }] });
      b1.subscribe({ agent: "dev", name: "approval", all: [{ topic: "room", type: "approval" }] });
      for (let i = 0; i < 6; i++)
        b1.publish("host", { topic: "room", type: "chat", summary: "msg-" + i }, "m" + i);
      b1.publish("host", { topic: "room", type: "approval", summary: "approve-1" }, "a1");
      b1.dispatch(64);
      expect(existsSync(sidecarPath)).toBe(true);
      // Critical notification must be claimed ahead of queued discussions under default config.
      const first = b1.claim("dev");
      expect(first?.inputs[0].type).toBe("approval");
      b1.complete(first!);
      // Because dev already had the critical approval active, all 6 discussions folded into 1 digest (default digestBatch=8).
      const second = b1.claim("dev");
      expect(second?.inputs.length).toBe(6);
      b1.complete(second!);
      expect(b1.claim("dev")).toBeNull();
      // Migrate board explicitly v4 -> v7 while sidecar is attached.
      const mig = b1.migrate();
      expect(mig.from).toBe(4);
      expect(mig.to).toBe(BOARD_SCHEMA_VERSION);
      // Buffer a deferred discussion so notify_pending has a row before rollback.
    } finally {
      b1.close();
    }

    // Verify board.sqlite itself has NO notify_* tables and NO jobs.priority column.
    const mainDb = openReadOnlyDatabase(dbPath);
    try {
      const mainTables = (
        mainDb.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
      ).map((r) => r.name);
      expect(mainTables.some((t) => t.startsWith("notify_"))).toBe(false);
      const jobCols = (
        mainDb.query("PRAGMA table_info(jobs)").all() as { name: string }[]
      ).map((c) => c.name);
      expect(jobCols).not.toContain("priority");
    } finally {
      mainDb.close();
    }

    // Verify notify.sqlite has its own user_version === NOTIFY_SCHEMA_VERSION.
    const nDb = new Database(sidecarPath, { readonly: true });
    try {
      const v = (nDb.query("PRAGMA user_version").get() as { user_version: number }).user_version;
      expect(v).toBe(NOTIFY_SCHEMA_VERSION);
    } finally {
      nDb.close();
    }

    // 2. Buffer a pending discussion on v7, then roll board.sqlite back to v4 and verify reconciliation.
    const b2 = new Board(dbPath, "sidecar", { notify: { digestDelayMs: 60_000, digestBatch: 8 } });
    try {
      b2.publish("host", { topic: "room", type: "chat", summary: "after-v7-only" }, "v7-only");
      b2.dispatch(64);
      expect(b2.bufferedNotifications("dev").length).toBe(1);
    } finally {
      b2.close();
    }
    Board.rollbackTo(dbPath, 4);
    const b3 = new Board(dbPath, "sidecar");
    try {
      expect(b3.schemaVersion).toBe(4);
      // Orphaned pending row whose event vanished on board rollback must be reconciled away.
      expect(b3.bufferedNotifications("dev")).toEqual([]);
    } finally {
      b3.close();
    }

    // 3. Mismatched notify.sqlite schema version must be refused (no implicit upgrade).
    const bumpDb = new Database(sidecarPath);
    try {
      bumpDb.exec("PRAGMA user_version = 99");
    } finally {
      bumpDb.close();
    }
    expect(() => new Board(dbPath, "sidecar")).toThrow(/unsupported notify store schema version/);

    // 4. A file with user_version=1 but missing required notify tables must also be rejected.
    const badDbPath = join(dir, "bad-board.sqlite");
    const badSidecarPath = notifyStorePath(badDbPath);
    const fakeSidecar = new Database(badSidecarPath, { create: true });
    try {
      fakeSidecar.exec("PRAGMA user_version = 1");
    } finally {
      fakeSidecar.close();
    }
    expect(() => new Board(badDbPath, "bad")).toThrow(/not a valid notify store database/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("busy-aware coalescing guarantees deterministic discussion backlog across batch sizes, counts, and tick splits", () => {
  const cases = [
    { name: "single-tick-6-batch-8", digestBatch: 8, splits: [6] },
    { name: "single-tick-2-batch-100", digestBatch: 100, splits: [2] },
    { name: "two-ticks-6-batch-8", digestBatch: 8, splits: [2, 4] },
    { name: "six-ticks-6-batch-8", digestBatch: 8, splits: [1, 1, 1, 1, 1, 1] },
    { name: "single-tick-64-batch-8", digestBatch: 8, splits: [64] },
  ];
  for (const tc of cases) {
    const board = new Board(":memory:", "det-" + tc.name, {
      notify: { digestBatch: tc.digestBatch, digestDelayMs: 0 },
    });
    try {
      board.register({ agent: "host", read: ["room"], publish: ["room"] });
      const members = ["author", "reviewer", "peer1", "peer2"];
      for (const agent of members) {
        board.register({ agent, read: ["room"], publish: ["room"] });
        board.subscribe({ agent, name: "team", all: [{ topic: "room", type: "team" }] });
      }
      let seq = 0;
      const inflight = new Set<string>();
      for (const batch of tc.splits) {
        for (let i = 0; i < batch; i++) {
          board.publish(
            "peer1",
            { topic: "room", type: "team", summary: "noise-" + seq },
            "k-" + seq++,
            undefined,
            "media",
          );
        }
        board.dispatch(128);
        // Simulate Room claiming at most 1 in-flight job per member without ACKing.
        for (const agent of members) {
          if (inflight.has(agent)) continue;
          const job = board.claim(agent);
          if (!job) continue;
          if (job.inputs.every((f) => f.author === agent)) board.complete(job);
          else inflight.add(agent);
        }
      }
      const allReady = board.status().jobs.filter((j) => j.state === "ready");
      const nonAuthorReady = allReady.filter((j) => j.agent !== "peer1");
      expect(nonAuthorReady.length).toBeGreaterThanOrEqual(3);
      if (tc.name === "single-tick-64-batch-8") {
        // 1 leading event in-flight + ceil(63/8)=8 digest jobs ready per non-author member (3 * 8 = 24).
        expect(nonAuthorReady.length).toBe(24);
      }
      expect(board.closeDiscussion("media", "host")).toBe(allReady.length);
      expect(board.status().jobs.filter((j) => j.state === "ready")).toEqual([]);
    } finally {
      board.close();
    }
  }
});

const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function removeSidecar(path: string) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(path + suffix, { force: true });
}

/** OR1 scenario: memberQueue=1, four tasks, the last three are deferred into the sidecar. */
function deferredTasks(dir: string, project: string) {
  const dbPath = join(dir, project + ".sqlite");
  const board = new Board(dbPath, project, { notify: { memberQueue: 1, backoffMs: 1, maxBackoffMs: 1 } });
  board.register({ agent: "host", read: ["room"], publish: ["room"] });
  board.register({ agent: "dev", read: ["room"], publish: ["room"] });
  board.subscribe({ agent: "dev", name: "task", all: [{ topic: "room", type: "task" }] });
  const ids: string[] = [];
  for (let i = 0; i < 4; i++)
    ids.push(board.publish("host", { topic: "room", type: "task", summary: "task " + i }, "t" + i).id);
  board.dispatch(64);
  return { board, dbPath, sidecar: notifyStorePath(dbPath), ids };
}

async function drainAll(board: Board, agent: string, expected: number) {
  const got: string[] = [];
  for (let i = 0; i < 60 && got.length < expected; i++) {
    got.push(...drainTasks(board, agent));
    if (got.length < expected) await Bun.sleep(50);
  }
  return got;
}

function drainTasks(board: Board, agent: string) {
  const got: string[] = [];
  for (let i = 0; i < 20; i++) {
    const job = board.claim(agent);
    if (!job) break;
    got.push(...job.inputs.map((f) => f.id));
    board.complete(job);
  }
  return got;
}

test("deferred work tasks are rebuilt from board after the notify sidecar is deleted", () => {
  const dir = mkdtempSync(join(tmpdir(), "notify-rebuild-"));
  try {
    // The backoff after a member_queue deferral is 1ms here, and on Linux the first
    // claim after reopening already takes longer than that. A wall clock would let the
    // backoff expire before the sidecar can be inspected, and the flush inside that
    // claim rewrites the pending reason from "backoff" to "member_queue". A manual
    // clock keeps the backoff pending until the test advances it.
    const clock = virtual();
    const policy = { memberQueue: 1, backoffMs: 1, maxBackoffMs: 1, now: clock.now };
    const dbPath = join(dir, "rebuild.sqlite");
    const board = new Board(dbPath, "rebuild", { notify: policy });
    board.register({ agent: "host", read: ["room"], publish: ["room"] });
    board.register({ agent: "dev", read: ["room"], publish: ["room"] });
    board.subscribe({ agent: "dev", name: "task", all: [{ topic: "room", type: "task" }] });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++)
      ids.push(board.publish("host", { topic: "room", type: "task", summary: "task " + i }, "t" + i).id);
    board.dispatch(64);
    const sidecar = notifyStorePath(dbPath);
    try {
      expect(board.bufferedNotifications("dev").map((r) => r.event).sort()).toEqual(ids.slice(1).sort());
    } finally {
      board.close();
    }
    removeSidecar(sidecar);
    const reopened = new Board(dbPath, "rebuild", { notify: policy });
    try {
      // Opening alone does not recreate a missing sidecar.
      expect(existsSync(sidecar)).toBe(false);
      // Rebuilding enqueues the first task and defers the other three, and deferring
      // because of member_queue starts the member backoff. While the backoff lasts,
      // flush will not release them, so a drain that finishes inside that window sees
      // only the first task. Claim once, check that the other three were rebuilt and
      // are waiting in the sidecar, then advance past the backoff and collect the rest.
      const first = reopened.claim("dev");
      expect(first).not.toBeNull();
      const got = first!.inputs.map((f) => f.id);
      reopened.complete(first!);
      const waiting = reopened.bufferedNotifications("dev");
      expect(waiting.map((r) => r.event).sort()).toEqual(ids.filter((id) => !got.includes(id)).sort());
      expect(waiting.map((r) => r.reason)).toEqual(["backoff", "backoff", "backoff"]);
      expect(reopened.claim("dev")).toBeNull();
      for (let i = 0; i < 60 && got.length < ids.length; i++) {
        clock.advance(1);
        got.push(...drainTasks(reopened, "dev"));
      }
      expect(got.sort()).toEqual([...ids].sort());
      expect(new Set(got).size).toBe(4);
      expect(existsSync(sidecar)).toBe(true);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rebuilding never re-wakes tasks that were already delivered, completed or cancelled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notify-norewake-"));
  try {
    const { board, dbPath, sidecar, ids } = deferredTasks(dir, "norewake");
    try {
      expect((await drainAll(board, "dev", 4)).sort()).toEqual([...ids].sort());
    } finally {
      board.close();
    }
    removeSidecar(sidecar);
    const again = new Board(dbPath, "norewake", { notify: { memberQueue: 1 } });
    try {
      again.dispatch(64);
      expect(drainTasks(again, "dev")).toEqual([]);
      const db = new Database(dbPath, { readonly: true });
      try {
        const n = (db.query("SELECT count(*) n FROM jobs WHERE agent='dev'").get() as { n: number }).n;
        expect(n).toBe(4);
      } finally {
        db.close();
      }
    } finally {
      again.close();
    }

    // Cancelled at goal end: a ready task published by a peer for goal g is cancelled and stays cancelled.
    const cPath = join(dir, "cancelled.sqlite");
    const c = new Board(cPath, "cancelled", { notify: { memberQueue: 1 } });
    let late = "";
    try {
      c.register({ agent: "host", read: ["room"], publish: ["room"] });
      c.register({ agent: "peer", read: ["room"], publish: ["room"] });
      c.register({ agent: "dev", read: ["room"], publish: ["room"] });
      c.subscribe({ agent: "dev", name: "task", all: [{ topic: "room", type: "task" }] });
      late = c.publish("peer", { topic: "room", type: "task", summary: "late goal task" }, "g2", undefined, "g").id;
      c.dispatch(64);
      expect(c.closeDiscussion("g", "host")).toBe(1);
    } finally {
      c.close();
    }
    removeSidecar(notifyStorePath(cPath));
    const c2 = new Board(cPath, "cancelled", { notify: { memberQueue: 1 } });
    try {
      c2.dispatch(64);
      expect(drainTasks(c2, "dev")).toEqual([]);
      const db = new Database(cPath, { readonly: true });
      try {
        expect(db.query("SELECT state FROM jobs WHERE agent='dev'").all()).toEqual([{ state: "cancelled" }]);
      } finally {
        db.close();
      }
      expect(late).not.toBe("");
    } finally {
      c2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approvals and final acceptance still arrive after the notify sidecar is deleted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notify-critical-"));
  const dbPath = join(dir, "board.sqlite");
  try {
    const board = new Board(dbPath, "crit", { notify: { memberQueue: 1 } });
    let approval = "";
    let acceptance = "";
    try {
      board.register({ agent: "host", read: ["room"], publish: ["room"] });
      board.register({ agent: "dev", read: ["room"], publish: ["room"] });
      for (const type of ["task", "approval", "acceptance"])
        board.subscribe({ agent: "dev", name: type, all: [{ topic: "room", type }] });
      for (let i = 0; i < 3; i++)
        board.publish("host", { topic: "room", type: "task", summary: "task " + i }, "t" + i);
      approval = board.publish("host", { topic: "room", type: "approval", summary: "approval: gate" }, "a").id;
      acceptance = board.publish(
        "host",
        { topic: "room", type: "acceptance", summary: "final acceptance" },
        "f",
      ).id;
      board.dispatch(64);
      // Deliver the approval only; acceptance stays queued, tasks partly deferred.
      const first = board.claim("dev")!;
      expect(first.inputs[0].id).toBe(approval);
      board.complete(first);
    } finally {
      board.close();
    }
    removeSidecar(notifyStorePath(dbPath));
    const again = new Board(dbPath, "crit", { notify: { memberQueue: 1 } });
    try {
      const next = again.claim("dev")!;
      expect(next.inputs[0].id).toBe(acceptance);
      again.complete(next);
      // Rebuilt tasks respect queue caps and backoff; drain them as backoff windows expire.
      const rest: string[] = [];
      for (let i = 0; i < 40 && rest.length < 3; i++) {
        rest.push(...drainTasks(again, "dev"));
        if (rest.length < 3) await Bun.sleep(50);
      }
      expect(rest).toHaveLength(3);
      expect(again.bufferedNotifications("dev")).toEqual([]);
      expect(rest).not.toContain(approval);
      expect(drainTasks(again, "dev")).toEqual([]);
    } finally {
      again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discussions are not redelivered after the notify sidecar is deleted", () => {
  const dir = mkdtempSync(join(tmpdir(), "notify-chat-"));
  const dbPath = join(dir, "board.sqlite");
  try {
    const board = new Board(dbPath, "chat", { notify: { digestDelayMs: 60_000 } });
    const seen: string[] = [];
    try {
      board.register({ agent: "host", read: ["room"], publish: ["room"] });
      board.register({ agent: "dev", read: ["room"], publish: ["room"] });
      board.subscribe({ agent: "dev", name: "chat", all: [{ topic: "room", type: "chat" }] });
      for (let i = 0; i < 3; i++)
        board.publish("host", { topic: "room", type: "chat", summary: "delivered chat " + i }, "d" + i);
      board.dispatch(64);
      // Force the buffered discussion out by letting the delay elapse is not possible with a
      // virtual clock here, so claim repeatedly after advancing real time is avoided:
      // delivered discussion jobs are created below through a zero-delay board instead.
    } finally {
      board.close();
    }
    const zero = new Board(dbPath, "chat", { notify: { digestDelayMs: 0 } });
    try {
      seen.push(...drainTasks(zero, "dev"));
      expect(seen.length).toBe(3);
      // Buffered (not yet delivered) discussion.
      zero.publish("host", { topic: "room", type: "chat", summary: "buffered chat" }, "b1");
    } finally {
      zero.close();
    }
    const hold = new Board(dbPath, "chat", { notify: { digestDelayMs: 60_000 } });
    try {
      hold.dispatch(64);
      expect(hold.bufferedNotifications("dev").length).toBe(1);
    } finally {
      hold.close();
    }
    removeSidecar(notifyStorePath(dbPath));
    const again = new Board(dbPath, "chat", { notify: { digestDelayMs: 0 } });
    try {
      again.dispatch(64);
      const got = drainTasks(again, "dev");
      for (const id of seen) expect(got).not.toContain(id);
      // Lost buffered discussion is not rebuilt, and nothing is delivered twice.
      expect(got).toEqual([]);
      expect(again.facts("dev").filter((f) => f.type === "chat")).toHaveLength(4);
    } finally {
      again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("empty notify files are treated as missing and corrupt ones are refused, neither modified on open", () => {
  // Empty (0 bytes): treated as missing, because a concurrent process may have created the
  // file but not yet committed its schema. Open leaves it untouched; dispatch initializes it.
  {
    const dir = mkdtempSync(join(tmpdir(), "notify-empty-"));
    const dbPath = join(dir, "board.sqlite");
    const sidecar = notifyStorePath(dbPath);
    try {
      const seed = new Board(dbPath, "empty");
      seed.close();
      writeFileSync(sidecar, "");
      const before = sha(sidecar);
      const opened = new Board(dbPath, "empty");
      expect(sha(sidecar)).toBe(before);
      opened.register({ agent: "host", read: ["room"], publish: ["room"] });
      opened.dispatch(64);
      opened.close();
      const db = new Database(sidecar, { readonly: true });
      try {
        expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(
          NOTIFY_SCHEMA_VERSION,
        );
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // Corrupt (non-SQLite content): refused on open and on dispatch, bytes unchanged.
  {
    const dir = mkdtempSync(join(tmpdir(), "notify-corrupt-"));
    const dbPath = join(dir, "board.sqlite");
    const sidecar = notifyStorePath(dbPath);
    try {
      const seed = new Board(dbPath, "corrupt");
      seed.close();
      writeFileSync(sidecar, "this is not a sqlite database at all");
      const before = sha(sidecar);
      expect(() => new Board(dbPath, "corrupt")).toThrow(/invalid notify store file/);
      expect(sha(sidecar)).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("notify schema validation rejects missing tables and missing columns", () => {
  const cases: [string, string][] = [
    ["missing table", "DROP TABLE notify_stats"],
    ["missing column", "ALTER TABLE notify_member DROP COLUMN last_grant"],
  ];
  for (const [name, sql] of cases) {
    const dir = mkdtempSync(join(tmpdir(), "notify-schema-"));
    const dbPath = join(dir, "board.sqlite");
    const sidecar = notifyStorePath(dbPath);
    try {
      const seed = new Board(dbPath, "schema");
      try {
        seed.register({ agent: "host", read: ["room"], publish: ["room"] });
        seed.dispatch(64);
      } finally {
        seed.close();
      }
      const db = new Database(sidecar);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      const before = sha(sidecar);
      expect(() => new Board(dbPath, "schema")).toThrow(
        name === "missing table" ? /missing table notify_stats/ : /missing column last_grant/,
      );
      expect(sha(sidecar)).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a task delivered by a join job is not woken again after the notify sidecar is deleted", () => {
  const dir = mkdtempSync(join(tmpdir(), "notify-join-"));
  const dbPath = join(dir, "join.sqlite");
  const clock = virtual();
  const notify = { now: clock.now, memberQueue: 1, backoffMs: 1000, maxBackoffMs: 1000 };
  try {
    const board = new Board(dbPath, "join", { notify });
    let t1 = "";
    let r1 = "";
    try {
      board.register({ agent: "host", read: ["room"], publish: ["room"] });
      board.register({ agent: "dev", read: ["room"], publish: [] });
      board.subscribe({ agent: "dev", name: "single", all: [{ topic: "room", type: "task" }] });
      board.subscribe({
        agent: "dev",
        name: "joined",
        all: [
          { topic: "room", type: "task", from: "host" },
          { topic: "room", type: "result", from: "host" },
        ],
      });
      const blocker = board.publish("host", { topic: "room", type: "task", summary: "blocker" }, "b").id;
      board.publish("host", { topic: "room", type: "task", summary: "filler" }, "f");
      t1 = board.publish("host", { topic: "room", type: "task", summary: "t1" }, "t1").id;
      board.dispatch(64);
      expect(board.bufferedNotifications("dev")).toEqual(
        expect.arrayContaining([expect.objectContaining({ event: t1, reason: "backoff" })]),
      );

      r1 = board.reply("host", t1, { topic: "room", type: "result", summary: "r1" }, "r1").id;
      board.dispatch(64);
      const first = board.claim("dev")!;
      expect(first.inputs.map((f) => f.id)).toEqual([blocker]);
      board.complete(first);
      const joined = board.claim("dev")!;
      expect(joined.inputs.map((f) => f.id)).toEqual([t1, r1]);
      board.complete(joined);
      expect(board.bufferedNotifications("dev").map((r) => r.event)).toContain(t1);
    } finally {
      board.close();
    }

    removeSidecar(notifyStorePath(dbPath));
    const again = new Board(dbPath, "join", { notify });
    try {
      const got: string[] = [];
      for (let i = 0; i < 10; i++) {
        clock.advance(1000);
        again.dispatch(64);
        got.push(...drainTasks(again, "dev"));
      }
      expect(got).not.toContain(t1);
      expect(again.bufferedNotifications("dev").map((r) => r.event)).not.toContain(t1);
      const db = new Database(dbPath, { readonly: true });
      try {
        const containing = db
          .query(
            "SELECT j.dedup dedup, j.state state FROM jobs j, json_each(j.inputs) x " +
              "WHERE j.agent='dev' AND x.value=?",
          )
          .all(t1) as { dedup: string; state: string }[];
        expect(containing).toHaveLength(1);
        expect(containing[0].dedup.startsWith("join:")).toBe(true);
        expect(containing[0].state).toBe("done");
      } finally {
        db.close();
      }
    } finally {
      again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a budget-paused ready job is not re-woken after the notify sidecar is deleted, and is not lost", () => {
  const dir = mkdtempSync(join(tmpdir(), "notify-budget-"));
  const dbPath = join(dir, "budget.sqlite");
  const project = "budget";
  const notify = { memberQueue: 8, backoffMs: 1, maxBackoffMs: 1 };
  try {
    const board = new Board(dbPath, project, { notify, retryMs: 0, maxAttempts: 3 });
    const ledger = CostLedger.create(costLedgerPath(dbPath), project);
    let firstId = "";
    let pausedId = "";
    try {
      ledger.configure(
        normalizeModelPolicy({
          provider: "minimax",
          model: "DeepSeek-Flash",
          reasoningEffort: "xhigh",
          autoModel: false,
          fallback: false,
          advisor: "explicit",
          advisorProvider: "minimax",
          advisorModel: "MiniMax-M4",
          advisorReasoningEffort: "max",
          maxCalls: 1,
          maxCallMicroUSD: 10_000,
          feeLimitMicroUSD: 10_000,
          principalCents: 1_000_000,
          pricing: [
            { provider: "minimax", model: "DeepSeek-Flash", input: 2, output: 8 },
            { provider: "minimax", model: "MiniMax-M4", input: 10, output: 30 },
          ],
        }),
      );
      board.attachCost(ledger);
      board.register({ agent: "operator", read: ["room"], publish: ["room"] });
      board.register({ agent: "host", read: ["room"], publish: ["room"] });
      board.register({ agent: "worker", read: ["room"], publish: [] });
      board.subscribe({ agent: "worker", name: "tasks", all: [{ topic: "room", type: "task" }] });

      firstId = board.publish("host", { topic: "room", type: "task", summary: "first" }, "t1").id;
      pausedId = board.publish("host", { topic: "room", type: "task", summary: "paused" }, "t2").id;
      board.dispatch(64);

      const first = board.claim("worker");
      expect(first).toBeTruthy();
      expect(first!.inputs.map((f) => f.id)).toEqual([firstId]);
      board.turn(first!).reportUsage?.({ promptTokens: 100, completionTokens: 100 });
      board.complete(first!);

      // Budget exhausted: claim returns null and leaves the second job ready (paused).
      expect(board.claim("worker")).toBeNull();
      expect(board.inferencePaused()).toBe(true);
      const paused = board.status().jobs.find((j) => j.agent === "worker" && j.state === "ready");
      expect(paused).toBeTruthy();
    } finally {
      board.close();
      ledger.close();
    }

    removeSidecar(notifyStorePath(dbPath));
    const again = new Board(dbPath, project, { notify, retryMs: 0, maxAttempts: 3 });
    try {
      // Cost sidecar is rediscovered; notify rebuild must see the ready job as delivered.
      expect(again.inferencePaused()).toBe(true);
      again.dispatch(64);
      expect(again.claim("worker")).toBeNull();

      const db = new Database(dbPath, { readonly: true });
      try {
        const containing = db
          .query(
            "SELECT j.dedup dedup, j.state state FROM jobs j, json_each(j.inputs) x " +
              "WHERE j.project=? AND j.agent='worker' AND x.value=?",
          )
          .all(project, pausedId) as { dedup: string; state: string }[];
        // Not lost, not duplicated: exactly one job still carries the paused event.
        expect(containing).toHaveLength(1);
        expect(containing[0].dedup).toBe("event:" + pausedId);
        expect(containing[0].state).toBe("ready");

        const rebuilds = db
          .query(
            "SELECT count(*) n FROM audit_log WHERE project=? AND action='notify_rebuild' AND ref=?",
          )
          .get(project, pausedId) as { n: number };
        expect(rebuilds.n).toBe(0);
      } finally {
        db.close();
      }

      // After top-up the same ready job is claimable once — delivery was preserved, not re-created.
      again.costDecision("operator", "topup", { addCalls: 1, addFeeMicroUSD: 10_000 });
      expect(again.inferencePaused()).toBe(false);
      const resumed = again.claim("worker");
      expect(resumed).toBeTruthy();
      expect(resumed!.inputs.map((f) => f.id)).toEqual([pausedId]);
      again.turn(resumed!).reportUsage?.({ promptTokens: 100, completionTokens: 100 });
      again.complete(resumed!);
      expect(again.claim("worker")).toBeNull();
    } finally {
      again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
