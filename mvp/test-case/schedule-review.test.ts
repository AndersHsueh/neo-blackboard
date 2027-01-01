import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Board } from "../src/board";
import { Goals } from "../src/goals";
import { ProactiveReview } from "../src/proactive-review";
import { runScheduledReviews } from "../src/scheduled-review";

const dirs: string[] = [];
const children = new Set<ReturnType<typeof Bun.spawn>>();
afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  children.clear();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const day = 86_400_000;
const start = Date.UTC(2027, 0, 1, 1, 0, 0); // 09:00 Asia/Shanghai
const due = Date.UTC(2027, 0, 1, 2, 5, 0); // 10:05 Asia/Shanghai

function query<T>(path: string, sql: string, ...args: (string | number)[]): T[] {
  const db = new Database(path, { readonly: true, strict: true });
  try {
    return db.query(sql).all(...args) as T[];
  } finally {
    db.close();
  }
}

async function until(check: () => boolean, message: () => string = () => "condition") {
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > deadline) throw Error("timed out waiting for " + message());
    await Bun.sleep(15);
  }
}

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "nb-i9-schedule-host-")));
  dirs.push(dir);
  const dbPath = join(dir, "board.sqlite");
  const reviewsPath = join(dir, "reviews.sqlite");
  const goalsPath = join(dir, "goals.sqlite");
  const snapshotPath = join(dir, "snapshot.json");
  const clockPath = join(dir, "clock");
  const ticksPath = join(dir, "ticks");
  const fetchPath = join(dir, "fetches");
  const preload = join(dir, "preload.ts");

  const init = new Board(dbPath, "shop");
  init.close();
  Board.migrate(dbPath, { to: 10 });
  const board = new Board(dbPath, "shop");
  let now = start;
  const goals = new Goals(goalsPath, {
    contracts: { ledger: board.contracts, project: "shop", org: "store" },
    now: () => now,
  });
  board.contracts.createOrganization({
    v: 2,
    project: "shop",
    org: "store",
    by: "host",
    roles: { ops: ["dispatch", "submit"], reviewer: ["accept", "settle"] },
  });
  board.register({ agent: "host", read: ["room", "alerts", "schedule"], publish: ["room", "alerts", "schedule"] });
  board.register({ agent: "ops1", read: ["room", "schedule"], publish: ["room"] });
  board.contracts.appoint({ v: 2, project: "shop", org: "store", role: "ops", agent: "ops1", by: "host" });

  let modelCalls = 0;
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      modelCalls++;
      return Response.json({ choices: [{ message: { content: "stub" } }] });
    },
  });

  writeFileSync(clockPath, String(start));
  writeFileSync(ticksPath, "");
  writeFileSync(fetchPath, "");
  const boardModule = resolve(import.meta.dir, "../src/board.ts");
  writeFileSync(
    preload,
    [
      'import { appendFileSync, readFileSync } from "node:fs";',
      'import { Board } from ' + JSON.stringify(boardModule) + ';',
      'const OriginalDate = Date;',
      'const clock = () => Number(readFileSync(' + JSON.stringify(clockPath) + ', "utf8"));',
      'class MockDate extends OriginalDate {',
      '  constructor(...args: any[]) {',
      '    if (args.length === 0) super(clock()); else super(...(args as [any]));',
      '  }',
      '  static now() { return clock(); }',
      '}',
      'globalThis.Date = MockDate as DateConstructor;',
      'const original = Board.prototype.tickSchedules;',
      'Board.prototype.tickSchedules = function (...args: Parameters<typeof original>) {',
      '  try { return original.apply(this, args); }',
      '  finally {',
      '    const id = this.project;',
      '    const at = clock();',
      // The synchronous tick, including inspection in its finally block, finishes before this timer.
      '    setTimeout(() => appendFileSync(' + JSON.stringify(ticksPath) + ', JSON.stringify({ id, at }) + "\\n"), 0);',
      '  }',
      '};',
      'const baseUrl = ' + JSON.stringify("http://127.0.0.1:" + provider.port) + ';',
      'globalThis.fetch = (async () => {',
      '  appendFileSync(' + JSON.stringify(fetchPath) + ', "fetch\\n");',
      '  throw Error("unexpected network access: " + baseUrl);',
      '}) as unknown as typeof fetch;',
    ].join("\n"),
  );

  function setClock(value: number) {
    now = value;
    writeFileSync(clockPath + ".tmp", String(value));
    renameSync(clockPath + ".tmp", clockPath);
  }
  function snapshot(at: number) {
    writeFileSync(snapshotPath + ".tmp", JSON.stringify({
      source: "shop-feed",
      at,
      data: { items: [{ id: "sku-tea", name: "陈皮茶", unsoldDays: 21, inventory: 18 }] },
    }));
    renameSync(snapshotPath + ".tmp", snapshotPath);
  }
  function ticks(at?: number) {
    return readFileSync(ticksPath, "utf8").trim().split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { id: string; at: number })
      .filter((t) => at === undefined || t.at === at).length;
  }

  let current: ReturnType<typeof Bun.spawn> | undefined;
  let output = { stdout: "", stderr: "" };
  function startHost() {
    const proc = Bun.spawn(
      [process.execPath, "--preload", preload, resolve(import.meta.dir, "../schedule-host.ts"),
        "--db", dbPath, "--project", "shop", "--tick-ms", "25"],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          OPENAI_BASE_URL: "http://127.0.0.1:" + provider.port,
          ANTHROPIC_BASE_URL: "http://127.0.0.1:" + provider.port,
        },
      },
    );
    children.add(proc);
    current = proc;
    output = { stdout: "", stderr: "" };
    const state = output;
    for (const kind of ["stdout", "stderr"] as const) {
      const stream = proc[kind] as ReadableStream<Uint8Array>;
      void (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) state[kind] += decoder.decode(chunk, { stream: true });
      })();
    }
    return proc;
  }
  async function stopHost() {
    if (!current) return;
    const proc = current;
    if (proc.exitCode === null) proc.kill("SIGTERM");
    const code = await proc.exited;
    children.delete(proc);
    current = undefined;
    expect(code).toBe(0);
  }
  async function waitTicks(count = 3) {
    const at = now;
    const before = ticks(at);
    await until(() => {
      if (current && current.exitCode !== null) throw Error("schedule-host exited: " + output.stderr);
      return ticks(at) >= before + count;
    }, () => "ticks at " + at + "; stderr=" + output.stderr);
  }

  function createGoal(pr: ProactiveReview, id: string) {
    return pr.createLongTermGoal("host", {
      id,
      org: "store",
      title: "保持库存动销",
      ownerRole: "ops",
      metrics: [{ id: "unsold", label: "连续未售天数", kind: "max_unsold_days", threshold: 14 }],
      constraints: [],
      snapshotSource: "shop-feed",
      reviewPeriodMs: day,
      schedule: {
        agent: "host",
        timezone: "Asia/Shanghai",
        at: "10:00",
        result: { topic: "schedule", type: "review.tick", summary: "daily inventory review" },
      },
    });
  }

  function dumpReviews() {
    const db = new Database(reviewsPath, { readonly: true, strict: true });
    try {
      const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
      return tables.map(({ name }) => ({
        name,
        rows: db.query('SELECT * FROM "' + name + '"').all(),
      }));
    } finally {
      db.close();
    }
  }

  async function close() {
    try {
      await stopHost();
    } finally {
      goals.close();
      board.close();
      provider.stop(true);
    }
  }

  return {
    dir, dbPath, reviewsPath, goalsPath, board, goals, provider,
    setClock, snapshot, startHost, stopHost, waitTicks, createGoal, dumpReviews, close,
    addCrashHook(code: string) {
      writeFileSync(preload, readFileSync(preload, "utf8") + "\n" + code);
    },
    async reapCrashed() {
      if (!current) throw Error("no schedule-host");
      const proc = current;
      const timer = setTimeout(() => proc.kill("SIGKILL"), 8000);
      try {
        const code = await proc.exited;
        children.delete(proc);
        current = undefined;
        expect(code).not.toBe(0);
        expect(proc.signalCode).toBe("SIGKILL");
      } finally {
        clearTimeout(timer);
      }
    },
    output: () => output,
    inspections: () => query<{ long_goal_id: string; status: string; slot: string }>(
      reviewsPath, "SELECT long_goal_id,status,slot FROM inspections ORDER BY rowid",
    ),
    modelCalls: () => modelCalls + readFileSync(fetchPath, "utf8").split("\n").filter(Boolean).length,
    setTimeOnly: (value: number) => { now = value; },
  };
}

test("real schedule-host tick inspects with a mock clock and no new messages, persists across restart, and isolates inspection errors", async () => {
  const f = fixture();
  let pr: ProactiveReview | undefined;
  try {
    // No reviews database: the host must not create one.
    f.startHost();
    await f.waitTicks();
    expect(existsSync(f.reviewsPath)).toBe(false);

    let now = start;
    pr = new ProactiveReview(f.board, f.goals, f.reviewsPath, { now: () => now });
    const emptyBefore = f.dumpReviews();
    const auditBefore = query(f.dbPath, "SELECT * FROM audit_log").length;
    await f.waitTicks();
    expect(f.dumpReviews()).toEqual(emptyBefore);
    expect(query(f.dbPath, "SELECT * FROM audit_log").length).toBe(auditBefore);

    pr.registerSnapshotFileSource("host", "shop-feed", join(f.dir, "snapshot.json"));
    f.createGoal(pr, "inventory");
    await f.waitTicks();
    expect(f.inspections()).toHaveLength(0);

    const eventsBefore = query(f.dbPath, "SELECT * FROM events").length;
    expect(eventsBefore).toBe(0);
    f.snapshot(due);
    f.setClock(due);
    await f.waitTicks();
    expect(f.inspections()).toEqual([
      expect.objectContaining({ long_goal_id: "inventory", status: "gap_found" }),
    ]);
    expect(query(f.goalsPath, "SELECT id FROM goals")).toHaveLength(1);
    expect(query(f.reviewsPath, "SELECT long_goal_id,last_run FROM review_inspection_state")).toEqual([
      { long_goal_id: "inventory", last_run: due },
    ]);
    expect(f.modelCalls()).toBe(0);

    f.setClock(due + 60_000);
    await f.waitTicks();
    expect(f.inspections()).toHaveLength(1);

    await f.stopHost();
    pr.close();
    pr = undefined;
    f.startHost();
    await f.waitTicks();
    expect(f.inspections()).toHaveLength(1);
    expect(query(f.goalsPath, "SELECT id FROM goals")).toHaveLength(1);

    // Next day: one goal throws; another goal in the same project is still inspected.
    now = due + 120_000;
    f.setClock(now);
    pr = new ProactiveReview(f.board, f.goals, f.reviewsPath, { now: () => now });
    f.createGoal(pr, "a-failing");
    const db = new Database(f.reviewsPath, { strict: true });
    try {
      db.exec(
        "CREATE TRIGGER fail_inspection BEFORE INSERT ON inspections WHEN NEW.long_goal_id='a-failing' " +
        "BEGIN SELECT RAISE(ABORT, 'injected inspection failure'); END;",
      );
    } finally {
      db.close();
    }

    const next = due + day;
    f.snapshot(next);
    f.setClock(next);
    await f.waitTicks();
    expect(f.inspections().map((i) => i.long_goal_id)).toEqual(["inventory", "inventory"]);
    const audits = f.board.audit();
    expect(audits.filter((a) => a.action === "review.inspection_failed")).toHaveLength(3);
    expect(audits.filter((a) => a.action === "review.alert")).toHaveLength(1);
    expect(audits.find((a) => a.action === "review.alert")!.detail).toContain("injected inspection failure");
    await until(() => f.output().stderr.includes("injected inspection failure"));

    // After three attempts, a later tick in the same cycle does not retry the failed inspection.
    f.setClock(next + 60_000);
    await f.waitTicks();
    expect(f.board.audit().filter((a) => a.action === "review.inspection_failed")).toHaveLength(3);

    await f.stopHost();
    f.startHost();
    await f.waitTicks();
    expect(f.inspections()).toHaveLength(2);
    expect(f.board.audit().filter((a) => a.action === "review.inspection_failed")).toHaveLength(3);

    // Corrupt the whole review store: scheduling must still fire on the following day.
    pr.close();
    pr = undefined;
    await f.stopHost();
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(f.reviewsPath + suffix)) renameSync(f.reviewsPath + suffix, f.reviewsPath + suffix + ".saved");
    }
    writeFileSync(f.reviewsPath, "not a sqlite database");
    f.startHost();
    await f.waitTicks();
    f.setClock(next + day);
    await f.waitTicks();
    const fires = f.board.scheduleFires("review:inventory").filter((fire) => fire.mode !== "skipped");
    expect(fires).toHaveLength(3);
    expect(f.board.audit().some((a) => a.action === "review.inspection_failed" && a.ref === "shop")).toBe(true);

    // Subsequent different schedule definitions are also processed by the same live host.
    f.board.defineSchedule({
      id: "after-error",
      agent: "host",
      timezone: "Asia/Shanghai",
      at: "11:00",
      result: { topic: "schedule", type: "daily", summary: "ordinary schedule" },
    }, next + day);
    f.setClock(next + day + 60 * 60_000);
    await f.waitTicks();
    expect(f.board.scheduleFires("after-error").filter((fire) => fire.mode !== "skipped")).toHaveLength(1);
    expect(f.modelCalls()).toBe(0);
    await f.stopHost();
  } finally {
    pr?.close();
    await f.close();
  }
}, 30000);

test("scheduled inspection skips old board versions once, and the schedule-host process still refuses them", async () => {
  const f = fixture();
  const originalError = console.error;
  const errors: string[] = [];
  try {
    const before = readdirSync(f.dir).sort();
    const old = Object.create(f.board) as Board;
    Object.defineProperty(old, "schemaVersion", { value: 6 });
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    runScheduledReviews(old, due);
    runScheduledReviews(old, due + 1000);
    console.error = originalError;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("inspection skipped");
    expect(readdirSync(f.dir).sort()).toEqual(before);

    const oldPath = join(f.dir, "old.sqlite");
    const init = new Board(oldPath, "old");
    init.close();
    Board.migrate(oldPath, { to: 6 });
    const proc = Bun.spawn(
      [process.execPath, resolve(import.meta.dir, "../schedule-host.ts"), "--db", oldPath, "--tick-ms", "25"],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    children.add(proc);
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    children.delete(proc);
    expect(code).not.toBe(0);
    expect(stderr).toContain("SCHEMA_UPGRADE_REQUIRED");
    expect(existsSync(f.reviewsPath)).toBe(false);
  } finally {
    console.error = originalError;
    await f.close();
  }
}, 15000);


test("killing schedule-host mid-inspection retries the same cycle after restart without duplicate short goals or notifications", async () => {
  const f = fixture();
  let pr: ProactiveReview | undefined;
  try {
    pr = new ProactiveReview(f.board, f.goals, f.reviewsPath, { now: () => start });
    pr.registerSnapshotFileSource("host", "shop-feed", join(f.dir, "snapshot.json"));
    f.createGoal(pr, "a-inventory");
    pr.createLongTermGoal("host", {
      id: "b-notify",
      org: "store",
      title: "无派发权限时通知宿主",
      ownerRole: "reviewer",
      metrics: [{ id: "unsold", label: "连续未售天数", kind: "max_unsold_days", threshold: 14 }],
      constraints: [],
      snapshotSource: "shop-feed",
      reviewPeriodMs: day,
      schedule: {
        agent: "host",
        timezone: "Asia/Shanghai",
        at: "10:00",
        result: { topic: "schedule", type: "review.tick", summary: "daily inventory review" },
      },
    });

    const firstMarker = join(f.dir, "crash-after-open");
    const secondMarker = join(f.dir, "crash-after-notify");
    await f.addCrashHook([
      'const { Goals: CrashGoals } = await import(' + JSON.stringify(resolve(import.meta.dir, "../src/goals.ts")) + ');',
      'const { ProactiveReview: CrashReview } = await import(' + JSON.stringify(resolve(import.meta.dir, "../src/proactive-review.ts")) + ');',
      'const { existsSync: crashExists, writeFileSync: crashWrite } = await import("node:fs");',
      'const crashOnce = (marker: string) => {',
      '  if (!crashExists(marker)) {',
      '    crashWrite(marker, "1");',
      '    process.kill(process.pid, "SIGSTOP");',
      '    throw Error("stop did not stop process");',
      '  }',
      '};',
      'const originalCommand = CrashGoals.prototype.command;',
      'CrashGoals.prototype.command = function (...args: Parameters<typeof originalCommand>) {',
      '  const result = originalCommand.apply(this, args);',
      '  if (args[1].startsWith("GOPEN ")) crashOnce(' + JSON.stringify(firstMarker) + ');',
      '  return result;',
      '};',
      'const reviewProto = CrashReview.prototype as any;',
      'const originalNotify = reviewProto.notifyHost;',
      'reviewProto.notifyHost = function (...args: any[]) {',
      '  const result = originalNotify.apply(this, args);',
      '  if (args[0] === "review.dispatch_missing") crashOnce(' + JSON.stringify(secondMarker) + ');',
      '  return result;',
      '};',
    ].join("\n"));

    const killStoppedAt = async (marker: string) => {
      await until(() => existsSync(marker));
      const proc = [...children].find((child) => child.exitCode === null && child.signalCode === null);
      if (!proc) throw Error("schedule-host missing");
      proc.kill("SIGKILL");
      await f.reapCrashed();
    };

    f.snapshot(due);
    f.setClock(due);
    f.startHost();
    await killStoppedAt(firstMarker);
    expect(query(f.goalsPath, "SELECT id FROM goals")).toHaveLength(1);
    expect(f.inspections()).toHaveLength(0);
    expect(query(f.reviewsPath, "SELECT last_run,attempts FROM review_inspection_state WHERE long_goal_id='a-inventory'"))
      .toEqual([{ last_run: null, attempts: 1 }]);

    const retry = due + 60_000;
    f.setClock(retry);
    f.startHost();
    await killStoppedAt(secondMarker);
    expect(f.inspections().map((i) => i.long_goal_id)).toEqual(["a-inventory"]);
    expect(f.board.audit().filter((a) => a.action === "review.dispatch_missing")).toHaveLength(1);
    expect(query(f.reviewsPath, "SELECT last_run,attempts FROM review_inspection_state WHERE long_goal_id='b-notify'"))
      .toEqual([{ last_run: null, attempts: 1 }]);

    const final = due + 120_000;
    f.setClock(final);
    f.startHost();
    await f.waitTicks();

    const inspections = query<{ long_goal_id: string; status: string; created_goal_ids: string }>(
      f.reviewsPath, "SELECT long_goal_id,status,created_goal_ids FROM inspections ORDER BY long_goal_id",
    );
    expect(inspections.map((i) => [i.long_goal_id, i.status])).toEqual([
      ["a-inventory", "gap_found"],
      ["b-notify", "host_notified"],
    ]);
    const shortGoals = query<{ id: string; data: string }>(f.goalsPath, "SELECT id,data FROM goals");
    expect(shortGoals).toHaveLength(1);
    expect(JSON.parse(inspections[0]!.created_goal_ids)).toEqual([shortGoals[0]!.id]);
    expect((JSON.parse(shortGoals[0]!.data) as { tasks: unknown[] }).tasks).toHaveLength(1);
    expect(query(f.goalsPath, "SELECT request FROM goal_commands WHERE command LIKE 'GOPEN %'")).toHaveLength(1);
    expect(query(f.goalsPath, "SELECT request FROM goal_commands WHERE command LIKE 'TASK %'")).toHaveLength(1);
    expect(query(f.goalsPath, "SELECT * FROM goal_notices")).toHaveLength(1);
    expect(query(f.reviewsPath, "SELECT long_goal_id,occurrence FROM issue_trackers")).toEqual([
      { long_goal_id: "a-inventory", occurrence: 1 },
    ]);
    expect(f.board.audit().filter((a) => a.action === "review.dispatch_missing")).toHaveLength(1);
    expect(query(f.reviewsPath, "SELECT long_goal_id,last_run,attempts FROM review_inspection_state ORDER BY long_goal_id"))
      .toEqual([
        { long_goal_id: "a-inventory", last_run: retry, attempts: 2 },
        { long_goal_id: "b-notify", last_run: final, attempts: 2 },
      ]);

    await f.stopHost();
    f.startHost();
    await f.waitTicks();
    expect(f.inspections()).toHaveLength(2);
    expect(f.board.audit().filter((a) => a.action === "review.dispatch_missing")).toHaveLength(1);
    expect(f.modelCalls()).toBe(0);
  } finally {
    pr?.close();
    await f.close();
  }
}, 30000);

test("three consecutive inspection failures alert the host and skip to the next cycle", async () => {
  const f = fixture();
  let pr: ProactiveReview | undefined;
  try {
    pr = new ProactiveReview(f.board, f.goals, f.reviewsPath, { now: () => start });
    pr.registerSnapshotFileSource("host", "shop-feed", join(f.dir, "snapshot.json"));
    f.createGoal(pr, "inventory");

    const db = new Database(f.reviewsPath, { strict: true });
    try {
      db.exec(
        "CREATE TRIGGER always_fail BEFORE INSERT ON inspections " +
        "BEGIN SELECT RAISE(ABORT, 'persistent inspection failure'); END;",
      );
    } finally {
      db.close();
    }

    // First attempt directly through the same scheduled entry point, before starting the resident process.
    f.snapshot(due);
    const quiet = console.error;
    try {
      console.error = () => {};
      f.board.tickSchedules(due);
      runScheduledReviews(f.board, due);
    } finally {
      console.error = quiet;
    }
    expect(query(f.reviewsPath, "SELECT last_run,attempts FROM review_inspection_state"))
      .toEqual([{ last_run: null, attempts: 1 }]);

    f.setClock(due + 1000);
    f.startHost();
    await until(() => f.board.audit().some((a) => a.action === "review.inspection_exhausted"));
    await f.waitTicks();

    expect(f.inspections()).toHaveLength(0);
    expect(query(f.reviewsPath, "SELECT last_run,attempts FROM review_inspection_state"))
      .toEqual([{ last_run: null, attempts: 3 }]);
    expect(f.board.audit().filter((a) => a.action === "review.inspection_failed")).toHaveLength(3);
    const exhausted = f.board.audit().filter((a) => a.action === "review.inspection_exhausted");
    expect(exhausted).toHaveLength(1);
    const alerts = f.board.audit().filter((a) =>
      a.action === "review.alert" && JSON.parse(a.detail).idempotencyKey?.endsWith(":exhausted:review.alert"));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.agent).toBe("host");
    expect(JSON.parse(alerts[0]!.detail)).toMatchObject({
      responsible: "host",
      responsibleRole: "project_host",
      attempts: 3,
      error: expect.stringContaining("persistent inspection failure"),
    });
    expect(query(f.reviewsPath, "SELECT inspection_id FROM processed_fires")).toEqual([{ inspection_id: "failed" }]);

    await f.stopHost();
    const fix = new Database(f.reviewsPath, { strict: true });
    try {
      fix.exec("DROP TRIGGER always_fail");
    } finally {
      fix.close();
    }
    f.startHost();
    await f.waitTicks();
    expect(f.inspections()).toHaveLength(0);
    expect(f.board.audit().filter((a) => a.action === "review.inspection_failed")).toHaveLength(3);

    const next = due + day;
    f.snapshot(next);
    f.setClock(next);
    await f.waitTicks();
    // The failed cycle had already created one short goal, which expired after a day.
    expect(f.inspections()).toEqual([expect.objectContaining({ long_goal_id: "inventory", status: "cooldown" })]);
    expect(query(f.goalsPath, "SELECT id FROM goals")).toHaveLength(1);
    expect(query(f.reviewsPath, "SELECT last_run,attempts FROM review_inspection_state"))
      .toEqual([{ last_run: next, attempts: 1 }]);
    expect(f.modelCalls()).toBe(0);
  } finally {
    pr?.close();
    await f.close();
  }
}, 30000);

test("schedule-host rejects symlink, FIFO and directory snapshot files without blocking and writes audit", async () => {
  const f = fixture();
  let pr: ProactiveReview | undefined;
  try {
    f.snapshot(due);
    const link = join(f.dir, "link.json");
    const fifo = join(f.dir, "fifo.json");
    const directory = join(f.dir, "directory.json");
    symlinkSync(join(f.dir, "snapshot.json"), link);
    const made = Bun.spawnSync(["mkfifo", fifo]);
    expect(made.exitCode).toBe(0);
    mkdirSync(directory);

    pr = new ProactiveReview(f.board, f.goals, f.reviewsPath, { now: () => start });
    for (const [id, path] of [["link", link], ["fifo", fifo], ["directory", directory]] as const) {
      pr.registerSnapshotFileSource("host", "source-" + id, path);
      pr.createLongTermGoal("host", {
        id,
        org: "store",
        title: "文件安全检查",
        ownerRole: "ops",
        metrics: [{ id: "unsold", label: "连续未售天数", kind: "max_unsold_days", threshold: 14 }],
        constraints: [],
        snapshotSource: "source-" + id,
        reviewPeriodMs: day,
        schedule: {
          agent: "host",
          timezone: "Asia/Shanghai",
          at: "10:00",
          result: { topic: "schedule", type: "review.tick", summary: "daily inventory review" },
        },
      });
    }

    f.setClock(due);
    f.startHost();
    await f.waitTicks();
    expect(f.inspections().map((i) => [i.long_goal_id, i.status]).sort()).toEqual([
      ["directory", "undetermined"],
      ["fifo", "undetermined"],
      ["link", "undetermined"],
    ]);
    const audits = f.board.audit().filter((a) => a.action === "review.undetermined");
    expect(audits).toHaveLength(3);
    for (const id of ["link", "fifo", "directory"]) {
      const entry = audits.find((a) => a.ref === id);
      expect(JSON.parse(entry!.detail)).toMatchObject({
        reason: "snapshot_read_error",
        detail: "not_regular_file",
      });
    }
    expect(query(f.goalsPath, "SELECT id FROM goals")).toHaveLength(0);
    await f.waitTicks();
    expect(f.board.audit().filter((a) => a.action === "review.undetermined")).toHaveLength(3);
    expect(f.modelCalls()).toBe(0);
  } finally {
    pr?.close();
    await f.close();
  }
}, 15000);


test("goals database write-lock causes scheduled review to time out within budget, count as one attempt, and leave schedules unaffected", async () => {
  const f = fixture();
  let pr: ProactiveReview | undefined;
  let locker: Database | undefined;
  try {
    pr = new ProactiveReview(f.board, f.goals, f.reviewsPath, { now: () => start });
    pr.registerSnapshotFileSource("host", "shop-feed", join(f.dir, "snapshot.json"));
    f.createGoal(pr, "inventory");
    f.snapshot(due);

    // Hold an exclusive write transaction on goals.sqlite externally.
    locker = new Database(f.goalsPath, { strict: true });
    locker.exec("BEGIN IMMEDIATE");

    f.board.tickSchedules(due);
    const t0 = performance.now();
    const quiet = console.error;
    try {
      console.error = () => {};
      runScheduledReviews(f.board, due);
    } finally {
      console.error = quiet;
    }
    const elapsed = performance.now() - t0;

    // Must fail fast under REVIEW_BUSY_TIMEOUT_MS (200ms) & REVIEW_TICK_BUDGET_MS (1000ms), never blocking 5000ms!
    expect(elapsed).toBeLessThan(1500);
    expect(query(f.reviewsPath, "SELECT last_run,attempts FROM review_inspection_state")).toEqual([
      { last_run: null, attempts: 1 },
    ]);
    expect(f.board.audit().filter((a) => a.action === "review.inspection_failed")).toHaveLength(1);
    // Intermediate failure writes audit only, NO alert!
    expect(f.board.audit().filter((a) => a.action === "review.alert")).toHaveLength(0);
    // Schedule firing in the same tick was unaffected.
    expect(f.board.scheduleFires("review:inventory").filter((x) => x.mode !== "skipped")).toHaveLength(1);

    // Also verify tick budget check: when wallNow exceeds tickBudgetMs before starting a due goal, it records a failed attempt.
    locker.exec("ROLLBACK");
    locker.close();
    locker = undefined;
    let fakeWall = 0;
    const quiet2 = console.error;
    try {
      console.error = () => {};
      runScheduledReviews(f.board, due + 1000, {
        tickBudgetMs: 1000,
        wallNow: () => {
          fakeWall += 1500;
          return fakeWall;
        },
      });
    } finally {
      console.error = quiet2;
    }
    expect(query(f.reviewsPath, "SELECT last_run,attempts FROM review_inspection_state")).toEqual([
      { last_run: null, attempts: 2 },
    ]);
    expect(f.board.audit().filter((a) => a.action === "review.inspection_failed")).toHaveLength(2);
    expect(f.board.audit().filter((a) => a.action === "review.alert")).toHaveLength(0);
  } finally {
    try { locker?.exec("ROLLBACK"); } catch {}
    locker?.close();
    pr?.close();
    await f.close();
  }
}, 15000);

test("replacing snapshot parent directory with a symlink or reading legacy record without parent identity marks undetermined, audits, and emits prompt event", async () => {
  const f = fixture();
  let pr: ProactiveReview | undefined;
  try {
    const snapDir = join(f.dir, "snaps");
    const altDir = join(f.dir, "alt-snaps");
    mkdirSync(snapDir);
    mkdirSync(altDir);
    const snapFile = join(snapDir, "feed.json");
    const altFile = join(altDir, "feed.json");
    const payload = JSON.stringify({
      source: "parent-check",
      at: due,
      data: { items: [{ id: "sku-1", unsoldDays: 20 }] },
    });
    writeFileSync(snapFile, payload);
    writeFileSync(altFile, payload);

    pr = new ProactiveReview(f.board, f.goals, f.reviewsPath, { now: () => start });
    pr.registerSnapshotFileSource("host", "parent-check", snapFile);
    pr.createLongTermGoal("host", {
      id: "parent-goal",
      org: "store",
      title: "父目录安全检查",
      ownerRole: "ops",
      metrics: [{ id: "unsold", label: "滞销天数", kind: "max_unsold_days", threshold: 14 }],
      constraints: [],
      snapshotSource: "parent-check",
      reviewPeriodMs: day,
      schedule: {
        agent: "host",
        timezone: "Asia/Shanghai",
        at: "10:00",
        result: { topic: "schedule", type: "review.tick", summary: "parent check" },
      },
    });

    // Also create a legacy snapshot source row without parent_realpath/dev/ino (simulating pre-#13 record).
    pr.registerSnapshotFileSource("host", "legacy-src", altFile);
    pr.createLongTermGoal("host", {
      id: "legacy-goal",
      org: "store",
      title: "旧快照记录检查",
      ownerRole: "ops",
      metrics: [{ id: "unsold", label: "滞销天数", kind: "max_unsold_days", threshold: 14 }],
      constraints: [],
      snapshotSource: "legacy-src",
      reviewPeriodMs: day,
      schedule: {
        agent: "host",
        timezone: "Asia/Shanghai",
        at: "10:00",
        result: { topic: "schedule", type: "review.tick", summary: "legacy check" },
      },
    });
    pr.close();
    pr = undefined;

    // Clear parent identity on legacy-src to simulate legacy record.
    const db = new Database(f.reviewsPath, { strict: true });
    try {
      db.query(
        "UPDATE review_snapshot_files SET parent_realpath=NULL, parent_dev=NULL, parent_ino=NULL WHERE source_id='legacy-src'",
      ).run();
    } finally {
      db.close();
    }

    // Swap snapDir with a symlink pointing to altDir!
    rmSync(snapDir, { recursive: true, force: true });
    symlinkSync(altDir, snapDir);

    f.setClock(due);
    f.startHost();
    await f.waitTicks();

    expect(f.inspections().map((i) => [i.long_goal_id, i.status]).sort()).toEqual([
      ["legacy-goal", "undetermined"],
      ["parent-goal", "undetermined"],
    ]);
    const audits = f.board.audit().filter((a) => a.action === "review.undetermined");
    expect(audits).toHaveLength(2);
    const parentAudit = audits.find((a) => a.ref === "parent-goal")!;
    expect(JSON.parse(parentAudit.detail)).toMatchObject({
      reason: "snapshot_read_error",
      detail: "parent_dir_symlink",
    });
    const legacyAudit = audits.find((a) => a.ref === "legacy-goal")!;
    expect(JSON.parse(legacyAudit.detail)).toMatchObject({
      reason: "snapshot_read_error",
      detail: "parent_identity_missing_reregister_required",
    });
    // Prompt event emitted on board for legacy record requiring re-registration.
    const promptEvents = query<{ fact: string }>(
      f.dbPath,
      "SELECT fact FROM events WHERE json_extract(fact,'$.type')='review.snapshot_reregister_required'",
    );
    expect(promptEvents).toHaveLength(1);
    expect(query(f.goalsPath, "SELECT id FROM goals")).toHaveLength(0);
  } finally {
    pr?.close();
    await f.close();
  }
}, 15000);

test("three SIGKILL interruptions emit three inspection_failed audits and only one review.alert on exhaustion", async () => {
  const f = fixture();
  let pr: ProactiveReview | undefined;
  try {
    pr = new ProactiveReview(f.board, f.goals, f.reviewsPath, { now: () => start });
    pr.registerSnapshotFileSource("host", "shop-feed", join(f.dir, "snapshot.json"));
    f.createGoal(pr, "sigkill-goal");
    f.snapshot(due);

    const marker = join(f.dir, "sigkill-stop-marker");
    await f.addCrashHook([
      'const { ProactiveReview: KillReview } = await import(' + JSON.stringify(resolve(import.meta.dir, "../src/proactive-review.ts")) + ');',
      'const { writeFileSync: killWrite } = await import("node:fs");',
      'const origInspect = KillReview.prototype.inspectGoal;',
      'KillReview.prototype.inspectGoal = function (...args: any[]) {',
      '  killWrite(' + JSON.stringify(marker) + ', String(Date.now()));',
      '  process.kill(process.pid, "SIGSTOP");',
      '  return origInspect.apply(this, args);',
      '};',
    ].join("\n"));

    for (let attempt = 1; attempt <= 3; attempt++) {
      if (existsSync(marker)) rmSync(marker);
      f.setClock(due + (attempt - 1) * 1000);
      f.startHost();
      await until(() => existsSync(marker));
      const proc = [...children].find((child) => child.exitCode === null && child.signalCode === null);
      if (!proc) throw Error("schedule-host missing");
      proc.kill("SIGKILL");
      await f.reapCrashed();
      expect(f.board.audit().filter((a) => a.action === "review.alert")).toHaveLength(0);
    }

    // 4th start detects 3 exhausted attempts, records final audit + single review.alert to host, and skips cycle.
    f.setClock(due + 4000);
    f.startHost();
    await until(() => f.board.audit().some((a) => a.action === "review.inspection_exhausted"));
    await f.waitTicks();

    expect(f.board.audit().filter((a) => a.action === "review.inspection_failed")).toHaveLength(3);
    expect(f.board.audit().filter((a) => a.action === "review.inspection_exhausted")).toHaveLength(1);
    const alerts = f.board.audit().filter((a) => a.action === "review.alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.agent).toBe("host");
    await f.stopHost();
  } finally {
    pr?.close();
    await f.close();
  }
}, 25000);
