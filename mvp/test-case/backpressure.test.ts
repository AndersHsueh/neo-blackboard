import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import {
  NOTIFY_SCHEMA_VERSION,
  defaultTier,
  notifyStorePath,
  type NotifyPolicy,
} from "../src/notify";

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
      expect(mig.to).toBe(7);
      // Buffer a deferred discussion so notify_pending has a row before rollback.
    } finally {
      b1.close();
    }

    // Verify board.sqlite itself has NO notify_* tables and NO jobs.priority column.
    const mainDb = new Database(dbPath, { readonly: true });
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
