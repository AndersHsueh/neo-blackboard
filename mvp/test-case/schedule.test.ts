import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Board } from "../src/board";
import { BOARD_SCHEMA_VERSION, BOARD_SCHEDULE_SCHEMA_VERSION } from "../src/storage";
import { localToUtc, zonedParts } from "../src/schedule";
import { resolveSecretRef, signExternalEvent } from "../src/external";
import { ScheduleHost } from "../src/schedule-host";
import * as V6 from "./fixtures/storage-v6";

const here = dirname(fileURLToPath(import.meta.url));
const migrateScript = resolve(here, "../migrate.ts");
const repoRoot = resolve(here, "../..");

const BJ = "Asia/Shanghai";

function bj(year: number, month: number, day: number, hour: number, minute = 0, second = 0) {
  return localToUtc(year, month, day, hour, minute, second, BJ);
}

function cli(...args: string[]) {
  const proc = Bun.spawnSync(["bun", migrateScript, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
  };
}

function version(path: string) {
  const db = openReadOnlyDatabase(path, { strict: true });
  try {
    return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

function tables(path: string) {
  const db = openReadOnlyDatabase(path, { strict: true });
  try {
    return (
      db
        .query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all() as { name: string }[]
    ).map((r) => r.name);
  } finally {
    db.close();
  }
}

function schemaDump(path: string) {
  const db = openReadOnlyDatabase(path, { strict: true });
  try {
    return db
      .query(
        "SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
      )
      .all();
  } finally {
    db.close();
  }
}

function makeTempBoard(project = "secondhand-shop", migrateTo = BOARD_SCHEDULE_SCHEMA_VERSION) {
  const dir = mkdtempSync(join(tmpdir(), "neo-schedule-"));
  const path = join(dir, "board.sqlite");
  const init = new Board(path, project);
  init.close();
  if (migrateTo > 4) Board.migrate(path, { to: migrateTo });
  const board = new Board(path, project);
  return { dir, path, board };
}

function setupShop(board: Board) {
  board.register({
    agent: "scheduler",
    read: ["schedule"],
    publish: ["schedule"],
  });
  board.register({
    agent: "gateway",
    read: ["external"],
    publish: ["external"],
  });
  board.register({
    agent: "operator",
    read: ["schedule", "external", "reports", "orders"],
    publish: ["reports", "orders"],
  });
  board.subscribe({
    agent: "operator",
    name: "nightly-report",
    all: [{ topic: "schedule", type: "daily_report_due" }],
  });
  board.subscribe({
    agent: "operator",
    name: "buyer-inquiry",
    all: [{ topic: "external", type: "inquiry" }],
  });
}

test("v6 fixture matches 72b3f25 storage.ts; v6 -> v7 alone, v4 -> v7 stepwise, and rollbacks work", () => {
  const fixture = resolve(here, "fixtures/storage-v6.ts");
  const ref = Bun.spawnSync(["git", "-C", repoRoot, "show", "72b3f25:mvp/src/storage.ts"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (ref.exitCode === 0) expect(readFileSync(fixture, "utf8")).toBe(ref.stdout.toString());

  expect(BOARD_SCHEDULE_SCHEMA_VERSION).toBe(7);
  expect(BOARD_SCHEMA_VERSION).toBeGreaterThanOrEqual(7);

  const dir = mkdtempSync(join(tmpdir(), "neo-schedule-schema-"));
  try {
    // 1. Default open stays v4; schedule & external APIs require v7 with SCHEMA_UPGRADE_REQUIRED.
    const v4Path = join(dir, "v4.sqlite");
    const b4 = new Board(v4Path, "shop");
    try {
      expect(b4.schemaVersion).toBe(4);
      setupShop(b4);
      b4.publish("operator", { topic: "reports", type: "seed", summary: "seed-v4" }, "seed-1");
      expect(() => b4.schedules()).toThrow("SCHEMA_UPGRADE_REQUIRED");
      expect(() => b4.schedules()).toThrow("v7");
      expect(() => b4.externalSources()).toThrow("SCHEMA_UPGRADE_REQUIRED");
      expect(() => b4.externalSources()).toThrow("v7");
      expect(() => b4.tickSchedules(bj(2026, 12, 31, 21, 0))).toThrow("SCHEMA_UPGRADE_REQUIRED");
    } finally {
      b4.close();
    }

    // 2. Migrate v4 -> v6 using the verbatim 72b3f25 v6 Store, then upgrade v6 -> v7 alone.
    const v6Path = join(dir, "from-v6.sqlite");
    copyFileSync(v4Path, v6Path);
    expect(V6.Store.migrate(v6Path)).toMatchObject({ from: 4, to: 6, migrated: true });
    expect(version(v6Path)).toBe(6);
    const v6Schema = schemaDump(v6Path);

    // Opening v6 with new code keeps v6 (no implicit upgrade) and rejects schedule APIs with v7 hint.
    const opened6 = new Board(v6Path, "shop");
    try {
      expect(opened6.schemaVersion).toBe(6);
      expect(() => opened6.schedules()).toThrow("SCHEMA_UPGRADE_REQUIRED");
      expect(() => opened6.schedules()).toThrow("v7");
    } finally {
      opened6.close();
    }
    expect(schemaDump(v6Path)).toEqual(v6Schema);

    // CLI status reports schemaVersion 6 and latestSchemaVersion 7.
    const st6 = cli("status", v6Path);
    expect(st6.code).toBe(0);
    expect(JSON.parse(st6.out)).toMatchObject({ schemaVersion: 6, latestSchemaVersion: BOARD_SCHEMA_VERSION });

    // v6 -> v7 alone via CLI.
    const up7 = cli("upgrade", v6Path, "--to", "7");
    expect(up7.code).toBe(0);
    expect(JSON.parse(up7.out)).toMatchObject({
      from: 6,
      to: 7,
      migrated: true,
      backup: v6Path + ".v6.bak",
    });
    expect(version(v6Path)).toBe(7);
    expect(version(v6Path + ".v6.bak")).toBe(6);
    expect(tables(v6Path)).toEqual(
      expect.arrayContaining(["schedules", "schedule_fires", "external_sources", "external_events"]),
    );

    // Repeat upgrade is idempotent and does not overwrite .v6.bak.
    const v6BakBytes = readFileSync(v6Path + ".v6.bak");
    expect(Board.migrate(v6Path, { to: 7 })).toEqual({ from: 7, to: 7, migrated: false, backup: null });
    expect(readFileSync(v6Path + ".v6.bak").equals(v6BakBytes)).toBe(true);

    // Old v6 Store refuses to open v7 (fail-closed).
    expect(() => new V6.Store(v6Path, "shop", {})).toThrow("unsupported schema version");

    // 3. Stepwise v4 -> v5 -> v6 -> v7 creates per-step snapshots and rolls back cleanly.
    const stepUp = cli("upgrade", v4Path, "--to", "7");
    expect(stepUp.code).toBe(0);
    expect(JSON.parse(stepUp.out)).toMatchObject({
      from: 4,
      to: 7,
      migrated: true,
      backup: v4Path + ".v4.bak",
    });
    expect(version(v4Path)).toBe(7);
    expect(version(v4Path + ".v4.bak")).toBe(4);
    expect(version(v4Path + ".v5.bak")).toBe(5);
    expect(version(v4Path + ".v6.bak")).toBe(6);

    // Rollback v7 -> v6
    const rb6 = cli("rollback", v4Path, "--to", "6");
    expect(rb6.code).toBe(0);
    expect(JSON.parse(rb6.out)).toMatchObject({ rolledBack: true, from: 7, to: 6 });
    expect(version(v4Path)).toBe(6);
    expect(tables(v4Path)).not.toContain("schedules");
    const old6 = new V6.Store(v4Path, "shop", {});
    old6.close();

    // Upgrade v6 -> v7 again, then rollback directly v7 -> v4.
    expect(cli("upgrade", v4Path, "--to", "7").code).toBe(0);
    expect(version(v4Path)).toBe(7);
    const rb4 = cli("rollback", v4Path, "--to", "4");
    expect(rb4.code).toBe(0);
    expect(JSON.parse(rb4.out)).toMatchObject({ rolledBack: true, from: 7, to: 4 });
    expect(version(v4Path)).toBe(4);
    const b4After = new Board(v4Path, "shop");
    try {
      expect(b4After.history().map((f) => f.summary)).toContain("seed-v4");
    } finally {
      b4After.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("timezone conversion handles Beijing and DST zones; default days covers all 7 days", () => {
  expect(bj(2026, 4, 20, 21, 0)).toBe(Date.UTC(2026, 3, 20, 13, 0, 0));
  const winterNy = localToUtc(2026, 1, 15, 9, 30, 0, "America/New_York");
  expect(winterNy).toBe(Date.UTC(2026, 0, 15, 14, 30, 0));
  const summerNy = localToUtc(2026, 7, 15, 9, 30, 0, "America/New_York");
  expect(summerNy).toBe(Date.UTC(2026, 6, 15, 13, 30, 0));
  expect(zonedParts(summerNy, "America/New_York")).toMatchObject({
    year: 2026,
    month: 7,
    day: 15,
    hour: 9,
    minute: 30,
  });

  // Default days = all 7 days (fires on Saturday and Sunday without explicit days).
  const { dir, board } = makeTempBoard();
  try {
    setupShop(board);
    // 2026-04-25 is Saturday.
    const row = board.defineSchedule(
      {
        id: "daily-7d",
        agent: "scheduler",
        timezone: BJ,
        at: "21:00",
        result: { topic: "schedule", type: "daily_report_due", summary: "report {{date}}" },
      },
      bj(2026, 4, 25, 10, 0),
    );
    expect(row.days).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(row.nextAt).toBe(bj(2026, 4, 25, 21, 0));

    const sat = board.tickSchedules(bj(2026, 4, 25, 21, 0));
    expect(sat).toHaveLength(1);
    expect(sat[0].slot).toBe("2026-04-25");

    const sun = board.tickSchedules(bj(2026, 4, 26, 21, 0));
    expect(sun).toHaveLength(1);
    expect(sun[0].slot).toBe("2026-04-26");
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persistent nightly report catches up once after 21:00 Beijing and survives clock rollback", async () => {
  const { dir, path, board } = makeTempBoard();
  try {
    setupShop(board);
    const createdAt = bj(2026, 4, 20, 18, 0);
    const row = board.defineSchedule(
      {
        id: "daily-report",
        agent: "scheduler",
        timezone: BJ,
        at: "21:00",
        result: {
          topic: "schedule",
          type: "daily_report_due",
          summary: "business-day={{date}} scheduled={{scheduled_at}}",
        },
      },
      createdAt,
    );
    expect(row.nextAt).toBe(bj(2026, 4, 20, 21, 0));
    expect(board.tickSchedules(bj(2026, 4, 20, 20, 59, 59))).toEqual([]);
    board.close();

    // Restart after missing 21:00 Beijing -> catches up once and preserves original scheduledAt.
    const restarted = new Board(path, "secondhand-shop");
    const reports: string[] = [];
    const host = new ScheduleHost(restarted, {
      operator: async (input) => {
        reports.push(input.inputs[0].summary);
        return { topic: "reports", type: "daily_report", summary: "done:" + input.inputs[0].summary };
      },
    });
    const caught = await host.drain(bj(2026, 4, 20, 22, 15));
    expect(caught).toHaveLength(1);
    expect(caught[0]).toMatchObject({
      schedule: "daily-report",
      slot: "2026-04-20",
      scheduledAt: bj(2026, 4, 20, 21, 0),
      mode: "catch_up",
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("business-day=2026-04-20");

    // Repeated clock rollbacks and ticks before the next day never re-fire.
    expect(await host.drain(bj(2026, 4, 20, 20, 50))).toEqual([]);
    expect(await host.drain(bj(2026, 4, 20, 21, 5))).toEqual([]);
    expect(await host.drain(bj(2026, 4, 21, 0, 10))).toEqual([]);
    expect(await host.drain(bj(2026, 4, 21, 20, 59))).toEqual([]);
    expect(restarted.scheduleFires("daily-report")).toHaveLength(1);
    expect(reports).toHaveLength(1);
    restarted.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-day downtime catches up ONLY the latest missed slot and records earlier missed slots as skipped", () => {
  const { dir, path, board } = makeTempBoard();
  try {
    setupShop(board);
    // Monday 2026-04-20 18:00 -> misses Mon 21:00, Tue 21:00, Wed 21:00.
    board.defineSchedule(
      {
        id: "daily-report",
        agent: "scheduler",
        timezone: BJ,
        at: "21:00",
        result: { topic: "schedule", type: "daily_report_due", summary: "report {{date}}" },
      },
      bj(2026, 4, 20, 18, 0),
    );
    board.close();

    // Host comes back Thursday 2026-04-23 09:30 Beijing (crossed 3 triggers + midnight).
    const restarted = new Board(path, "secondhand-shop");
    const fired = restarted.tickSchedules(bj(2026, 4, 23, 9, 30));
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({
      schedule: "daily-report",
      slot: "2026-04-22",
      scheduledAt: bj(2026, 4, 22, 21, 0),
      mode: "catch_up",
    });
    expect(fired[0].factId).toBeTruthy();

    // schedule_fires contains Mon & Tue as mode='skipped' (factId: null) and Wed as mode='catch_up'.
    const allFires = restarted.scheduleFires("daily-report");
    expect(allFires).toHaveLength(3);
    expect(allFires[0]).toMatchObject({
      slot: "2026-04-20",
      scheduledAt: bj(2026, 4, 20, 21, 0),
      factId: null,
      mode: "skipped",
    });
    expect(allFires[1]).toMatchObject({
      slot: "2026-04-21",
      scheduledAt: bj(2026, 4, 21, 21, 0),
      factId: null,
      mode: "skipped",
    });
    expect(allFires[2]).toMatchObject({
      slot: "2026-04-22",
      scheduledAt: bj(2026, 4, 22, 21, 0),
      mode: "catch_up",
    });

    // Only ONE schedule event was published to the board.
    const events = restarted.history().filter((f) => f.topic === "schedule");
    expect(events).toHaveLength(1);
    expect(events[0].summary).toBe("report 2026-04-22");

    // Clock rollback after catch-up never fires skipped or fired slots again.
    expect(restarted.tickSchedules(bj(2026, 4, 20, 21, 5))).toEqual([]);
    expect(restarted.tickSchedules(bj(2026, 4, 22, 21, 5))).toEqual([]);
    expect(restarted.tickSchedules(bj(2026, 4, 23, 20, 59))).toEqual([]);
    expect(restarted.history().filter((f) => f.topic === "schedule")).toHaveLength(1);
    restarted.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("custom weekday-only days skips weekends while catching up the last configured day once", () => {
  const { dir, board } = makeTempBoard();
  try {
    setupShop(board);
    // Friday 2026-04-24 12:00, configured Mon-Fri only.
    board.defineSchedule(
      {
        id: "weekday-report",
        agent: "scheduler",
        timezone: BJ,
        at: "21:00",
        days: [1, 2, 3, 4, 5],
        result: { topic: "schedule", type: "daily_report_due", summary: "report {{date}}" },
      },
      bj(2026, 4, 24, 12, 0),
    );
    // Missed Friday; ticks Sunday 2026-04-26 10:00 -> catches up Friday, next is Monday.
    const fired = board.tickSchedules(bj(2026, 4, 26, 10, 0));
    expect(fired).toHaveLength(1);
    expect(fired[0].slot).toBe("2026-04-24");
    expect(board.schedules()[0].nextAt).toBe(bj(2026, 4, 27, 21, 0));
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disabling a schedule stops triggers and re-enabling does not backfill the disabled window", () => {
  const { dir, board } = makeTempBoard();
  try {
    setupShop(board);
    board.defineSchedule(
      {
        id: "daily-report",
        agent: "scheduler",
        timezone: BJ,
        at: "21:00",
        result: { topic: "schedule", type: "daily_report_due", summary: "report {{date}}" },
      },
      bj(2026, 4, 20, 12, 0),
    );
    const disabled = board.setScheduleEnabled("daily-report", false, bj(2026, 4, 20, 15, 0));
    expect(disabled.enabled).toBe(false);
    expect(disabled.nextAt).toBeNull();

    expect(board.tickSchedules(bj(2026, 4, 20, 21, 0))).toEqual([]);
    expect(board.tickSchedules(bj(2026, 4, 21, 21, 30))).toEqual([]);
    expect(board.scheduleFires("daily-report")).toEqual([]);

    const reenabled = board.setScheduleEnabled("daily-report", true, bj(2026, 4, 22, 10, 0));
    expect(reenabled.enabled).toBe(true);
    expect(reenabled.nextAt).toBe(bj(2026, 4, 22, 21, 0));
    expect(board.tickSchedules(bj(2026, 4, 22, 20, 59))).toEqual([]);

    const onTime = board.tickSchedules(bj(2026, 4, 22, 21, 0));
    expect(onTime).toHaveLength(1);
    expect(onTime[0]).toMatchObject({ slot: "2026-04-22", mode: "scheduled" });
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("authenticated external inquiry uses secretRef (env & file), never stores secret in DB, and rejects forged/unresolved events", async () => {
  const envVar = "NEO_TEST_EXT_SECRET_" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const envSecret = "shop-webhook-env-secret-0123456789abcdef";
  const fileSecret = "shop-webhook-file-secret-fedcba9876543210";
  process.env[envVar] = envSecret;

  const { dir, path, board } = makeTempBoard();
  const secretFile = join(dir, "webhook.secret");
  writeFileSync(secretFile, fileSecret + "\n", { mode: 0o600 });

  try {
    setupShop(board);

    // Passing plaintext "secret" field is rejected.
    expect(() =>
      board.registerExternalSource({
        source: "bad-src",
        project: "secondhand-shop",
        secret: envSecret,
        agent: "gateway",
        topic: "external",
        types: ["inquiry"],
      } as never),
    ).toThrow("invalid fields");

    board.registerExternalSource({
      source: "market-api",
      project: "secondhand-shop",
      secretRef: "env:" + envVar,
      agent: "gateway",
      topic: "external",
      types: ["inquiry"],
    });
    board.registerExternalSource({
      source: "partner-file",
      project: "secondhand-shop",
      secretRef: "file:" + secretFile,
      agent: "gateway",
      topic: "external",
      types: ["inquiry"],
    });

    const baseEvent = {
      source: "market-api",
      project: "secondhand-shop",
      id: "inq-001",
      type: "inquiry",
      payload: { item: "thinkpad-x1", offerCny: 2800, buyer: "buyer-7" },
      sentAt: bj(2026, 4, 20, 14, 0),
    };
    const signed = signExternalEvent(envSecret, baseEvent);

    // Forged signature, wrong project, unknown source, denied type are all rejected.
    expect(() =>
      board.ingestExternalEvent({ ...signed, signature: "0".repeat(64) }, baseEvent.sentAt),
    ).toThrow("invalid signature");
    expect(() =>
      board.ingestExternalEvent(
        signExternalEvent(envSecret, { ...baseEvent, project: "other-shop" }),
        baseEvent.sentAt,
      ),
    ).toThrow("project mismatch");
    expect(() =>
      board.ingestExternalEvent(
        signExternalEvent(envSecret, { ...baseEvent, source: "ghost-api" }),
        baseEvent.sentAt,
      ),
    ).toThrow("unknown source");
    expect(() =>
      board.ingestExternalEvent(
        signExternalEvent(envSecret, { ...baseEvent, type: "refund" }),
        baseEvent.sentAt,
      ),
    ).toThrow("event type denied");

    // Valid event accepted; exact replay is idempotent (only one order created).
    const first = board.ingestExternalEvent(signed, baseEvent.sentAt);
    const replay = board.ingestExternalEvent(signed, baseEvent.sentAt + 5_000);
    expect(replay.id).toBe(first.id);

    // Same event ID with altered payload is rejected as conflict.
    expect(() =>
      board.ingestExternalEvent(
        signExternalEvent(envSecret, {
          ...baseEvent,
          payload: { item: "thinkpad-x1", offerCny: 9999, buyer: "buyer-7" },
        }),
        baseEvent.sentAt + 6_000,
      ),
    ).toThrow("external event conflict");

    // File-backed secretRef also resolves and verifies.
    const fileSigned = signExternalEvent(fileSecret, {
      source: "partner-file",
      project: "secondhand-shop",
      id: "inq-file-1",
      type: "inquiry",
      payload: { item: "mac-mini", offerCny: 3100 },
      sentAt: bj(2026, 4, 20, 14, 10),
    });
    expect(board.ingestExternalEvent(fileSigned, fileSigned.sentAt).topic).toBe("external");

    // Unresolved secretRef (env var removed or secret file deleted) rejects events.
    delete process.env[envVar];
    expect(() =>
      board.ingestExternalEvent(
        signExternalEvent(envSecret, { ...baseEvent, id: "inq-002" }),
        baseEvent.sentAt + 10_000,
      ),
    ).toThrow("unresolved secretRef");
    rmSync(secretFile, { force: true });
    expect(() => resolveSecretRef("file:" + secretFile)).toThrow("unresolved secretRef");

    // Disabled source rejects events.
    process.env[envVar] = envSecret;
    board.setExternalSourceEnabled("market-api", false);
    expect(() =>
      board.ingestExternalEvent(
        signExternalEvent(envSecret, { ...baseEvent, id: "inq-003" }),
        baseEvent.sentAt + 11_000,
      ),
    ).toThrow("source disabled");

    // Run Runtime to confirm only one order per unique inquiry.
    const orders: string[] = [];
    const host = new ScheduleHost(board, {
      operator: async (input) => {
        orders.push(input.inputs[0].summary);
        return { topic: "orders", type: "quote_created", summary: "quoted:" + input.inputs[0].summary };
      },
    });
    await host.drain(bj(2026, 4, 20, 14, 15));
    expect(orders).toHaveLength(2); // inq-001 (not replayed) + inq-file-1

    // status, history, audit NEVER expose config, secretRef, or secrets.
    const exposed = JSON.stringify({
      status: board.status(),
      history: board.history(),
      audit: board.audit(),
    });
    expect(exposed).not.toContain(envSecret);
    expect(exposed).not.toContain(fileSecret);
    expect(exposed).not.toContain("env:" + envVar);
    expect(exposed).not.toContain("file:" + secretFile);

    board.close();

    // CRITICAL: Neither secret value appears anywhere in the raw SQLite database files!
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = path + suffix;
      if (existsSync(f)) {
        const raw = readFileSync(f).toString("latin1");
        expect(raw).not.toContain(envSecret);
        expect(raw).not.toContain(fileSecret);
      }
    }
  } finally {
    delete process.env[envVar];
    try {
      board.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("optional #2 contract binding dispatches tasks idempotently and rejects revoked dispatchers", () => {
  const envVar = "NEO_TEST_CONTRACT_SECRET_" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const secret = "contract-webhook-secret-0123456789abcdef";
  process.env[envVar] = secret;

  const { dir, board } = makeTempBoard();
  try {
    setupShop(board);
    board.contracts.createOrganization({
      v: 2,
      project: "secondhand-shop",
      org: "shop-org",
      by: "boss",
      roles: {
        dispatcher: ["dispatch"],
        worker: ["submit"],
        reviewer: ["accept"],
      },
    });
    const schedAppt = board.contracts.appoint({
      v: 2,
      project: "secondhand-shop",
      org: "shop-org",
      by: "boss",
      role: "dispatcher",
      agent: "scheduler",
    });
    board.contracts.appoint({
      v: 2,
      project: "secondhand-shop",
      org: "shop-org",
      by: "boss",
      role: "worker",
      agent: "operator",
    });

    // 1. Contract-bound schedule dispatches a deterministic task/action on fire.
    board.defineSchedule(
      {
        id: "contract-daily",
        agent: "scheduler",
        timezone: BJ,
        at: "21:00",
        result: { topic: "schedule", type: "daily_report_due", summary: "daily {{date}}" },
        contract: { org: "shop-org", role: "worker", title: "Daily report {{date}}" },
      },
      bj(2026, 4, 20, 18, 0),
    );

    const fired = board.tickSchedules(bj(2026, 4, 20, 21, 0));
    expect(fired).toHaveLength(1);
    const rep1 = board.contracts.report("secondhand-shop", "shop-org", "schedule:contract-daily:2026-04-20");
    expect(rep1.task).toBe("schedule:contract-daily:2026-04-20");
    expect(rep1.action).toBe("schedule:contract-daily:2026-04-20");

    // 2. Revoking scheduler's dispatch appointment rejects the next scheduled fire (no fact, no task).
    board.contracts.revoke({
      v: 2,
      project: "secondhand-shop",
      org: "shop-org",
      by: "boss",
      role: "dispatcher",
      generation: schedAppt.generation,
    });
    expect(board.tickSchedules(bj(2026, 4, 21, 21, 0))).toEqual([]);
    expect(board.scheduleFires("contract-daily")).toHaveLength(2);
    expect(board.scheduleFires("contract-daily")[1]).toMatchObject({
      slot: "2026-04-21",
      mode: "skipped",
      factId: null,
    });
    expect(
      board.contracts.actionForTask("secondhand-shop", "shop-org", "schedule:contract-daily:2026-04-21"),
    ).toBeNull();

    // 3. Appoint gateway as dispatcher and test contract-bound external source + idempotent replay + revocation.
    const gwAppt = board.contracts.appoint({
      v: 2,
      project: "secondhand-shop",
      org: "shop-org",
      by: "boss",
      role: "dispatcher",
      agent: "gateway",
    });
    board.registerExternalSource({
      source: "contract-market",
      project: "secondhand-shop",
      secretRef: "env:" + envVar,
      agent: "gateway",
      topic: "external",
      types: ["inquiry"],
      contract: { org: "shop-org", role: "worker" },
    });

    const ev1 = signExternalEvent(secret, {
      source: "contract-market",
      project: "secondhand-shop",
      id: "ord-100",
      type: "inquiry",
      payload: { item: "camera", offerCny: 1500 },
      sentAt: bj(2026, 4, 21, 10, 0),
    });
    const f1 = board.ingestExternalEvent(ev1, ev1.sentAt);
    const f1Replay = board.ingestExternalEvent(ev1, ev1.sentAt + 1000);
    expect(f1Replay.id).toBe(f1.id);

    const rep2 = board.contracts.report("secondhand-shop", "shop-org", "external:contract-market:ord-100");
    expect(rep2.task).toBe("external:contract-market:ord-100");
    expect(rep2.attemptsCount).toBe(1);

    // Revoke gateway -> new external event is rejected atomically (no fact, no receipt, no task).
    board.contracts.revoke({
      v: 2,
      project: "secondhand-shop",
      org: "shop-org",
      by: "boss",
      role: "dispatcher",
      generation: gwAppt.generation,
    });
    const ev2 = signExternalEvent(secret, {
      source: "contract-market",
      project: "secondhand-shop",
      id: "ord-101",
      type: "inquiry",
      payload: { item: "lens", offerCny: 900 },
      sentAt: bj(2026, 4, 21, 11, 0),
    });
    expect(() => board.ingestExternalEvent(ev2, ev2.sentAt)).toThrow("STALE_GENERATION");
    expect(
      board.contracts.actionForTask("secondhand-shop", "shop-org", "external:contract-market:ord-101"),
    ).toBeNull();
  } finally {
    delete process.env[envVar];
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Find live Linux processes running a resident test host or schedule-host CLI for these files.
function remainingResidentHosts(matches: (arg: string) => boolean): number[] {
  if (process.platform !== "linux") return [];
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    try {
      const args = readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0");
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] === "Z") continue;
      const resident = args
        .slice(1)
        .some((arg) => /\/neo-schedule-[^/]+\/resident-host\.ts$/.test(arg) && matches(arg));
      const cli = args.includes(resolve(here, "../schedule-host.ts")) && args.some(matches);
      if (resident || cli) found.push(pid);
    } catch {
      // The process exited while scanning.
    }
  }
  return found;
}

async function stopResidentHosts(
  proc: { pid: number; exited: Promise<number>; kill: (signal?: NodeJS.Signals) => void },
  find: () => number[],
  graceMs = 2000,
): Promise<void> {
  const signal = (name: NodeJS.Signals) => {
    // Send each process one signal; repeated SIGTERM would start shutdown twice.
    const pids = new Set(find());
    if (!done) {
      pids.delete(proc.pid);
      try {
        proc.kill(name);
      } catch {
        // Already exited.
      }
    }
    for (const pid of pids) {
      try {
        process.kill(pid, name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  };
  let done = false;
  void proc.exited.then(() => {
    done = true;
  });
  const wait = async (ms: number) => {
    const deadline = Date.now() + ms;
    while ((!done || find().length > 0) && Date.now() < deadline) await Bun.sleep(20);
    return done && find().length === 0;
  };
  if (done && find().length === 0) return;
  signal("SIGTERM");
  if (await wait(graceMs)) return;
  signal("SIGKILL");
  if (!(await wait(2000))) throw Error("resident host did not exit after SIGKILL");
}

test("resident host keeps processing inquiries and the 21:00 daily report after all clients closed", async () => {
  const envVar = "NEO_TEST_HOST_SECRET_" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const secret = "resident-host-secret-0123456789abcdef";
  process.env[envVar] = secret;

  const { dir, path, board } = makeTempBoard();
  try {
    setupShop(board);
    board.defineSchedule(
      {
        id: "daily-report",
        agent: "scheduler",
        timezone: BJ,
        at: "21:00",
        result: { topic: "schedule", type: "daily_report_due", summary: "report {{date}}" },
      },
      bj(2026, 4, 20, 18, 0),
    );
    board.registerExternalSource({
      source: "market-api",
      project: "secondhand-shop",
      secretRef: "env:" + envVar,
      agent: "gateway",
      topic: "external",
      types: ["inquiry"],
    });
    // All foreground clients close here.
    board.close();

    const hostScript = join(dir, "resident-host.ts");
    const readyFile = join(dir, "ready");
    const inquiry = signExternalEvent(secret, {
      source: "market-api",
      project: "secondhand-shop",
      id: "inq-offline-1",
      type: "inquiry",
      payload: { item: "ipad-air", offerCny: 2200 },
      sentAt: bj(2026, 4, 20, 20, 30),
    });

    writeFileSync(
      hostScript,
      [
        `import { writeFileSync } from "node:fs";`,
        `import { Board } from ${JSON.stringify(resolve(here, "../src/board.ts"))};`,
        `import { ScheduleHost } from ${JSON.stringify(resolve(here, "../src/schedule-host.ts"))};`,
        `const dbPath = ${JSON.stringify(path)};`,
        `const readyPath = ${JSON.stringify(readyFile)};`,
        `const inquiry = ${JSON.stringify(inquiry)};`,
        `let clock = ${bj(2026, 4, 20, 20, 30)};`,
        `const board = new Board(dbPath, "secondhand-shop");`,
        `const host = new ScheduleHost(board, {`,
        `  operator: (input) => {`,
        `    const fact = input.inputs[0];`,
        `    if (fact.topic === "external")`,
        `      return { topic: "orders", type: "quote_created", summary: "quoted:" + fact.summary };`,
        `    return { topic: "reports", type: "daily_report", summary: "delivered:" + fact.summary };`,
        `  },`,
        `}, { scheduleScanMs: 25, now: () => clock, runtime: { scanMs: 25 } });`,
        `host.start();`,
        `board.ingestExternalEvent(inquiry, clock);`,
        `setTimeout(() => { clock = ${bj(2026, 4, 20, 21, 0, 5)}; }, 60);`,
        `writeFileSync(readyPath, "ok");`,
        `const shutdown = async () => { await host.stop(); board.close(); process.exit(0); };`,
        `process.on("SIGTERM", shutdown);`,
        `process.on("SIGINT", shutdown);`,
      ].join("\n"),
    );

    // Use the actual runtime: "bun" on PATH may be a wrapper that does not forward signals.
    const proc = Bun.spawn([process.execPath, hostScript], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, [envVar]: secret },
    });
    const remaining = () => remainingResidentHosts((arg) => arg === hostScript);
    try {
      const deadline = Date.now() + 8_000;
      let quotes = 0;
      let reports = 0;
      while (Date.now() < deadline) {
        if (existsSync(readyFile)) {
          const reader = new Board(path, "secondhand-shop");
          const facts = reader.history();
          reader.close();
          quotes = facts.filter((f) => f.topic === "orders" && f.type === "quote_created").length;
          reports = facts.filter((f) => f.topic === "reports" && f.type === "daily_report").length;
          if (quotes === 1 && reports === 1) break;
        }
        await Bun.sleep(40);
      }
      expect(quotes).toBe(1);
      expect(reports).toBe(1);
    } finally {
      await stopResidentHosts(proc, remaining);
    }
    // Normal completion must stop the actual host cleanly on SIGTERM.
    expect(proc.exitCode).toBe(0);
    expect(remaining()).toEqual([]);
  } finally {
    delete process.env[envVar];
    rmSync(dir, { recursive: true, force: true });
  }
});


test("rollback with only a numbered snapshot names --backup <file> and accepts that snapshot", () => {
  const { dir, path, board } = makeTempBoard("shop", 4);
  try {
    setupShop(board);
    board.close();
    Board.migrate(path, { to: 6 });
    const first = path + ".v6.bak";
    Board.migrate(path);
    // Create a second, different v6 snapshot: .v6.bak.1.
    Board.rollbackTo(path, 6);
    const b = new Board(path, "shop");
    b.publish("operator", { topic: "reports", type: "seed", summary: "second v6 state" }, "second");
    b.close();
    const second = Board.migrate(path);
    expect(second.backup).toBe(first + ".1");
    rmSync(first);

    const failed = cli("rollback", path, "--to", "6");
    expect(failed.code).not.toBe(0);
    expect(failed.err).toContain(first);
    expect(failed.err).toContain("--backup <file>");
    expect(failed.err).toContain(first + ".1");
    expect(version(path)).toBe(BOARD_SCHEMA_VERSION);

    const ok = cli("rollback", path, "--to", "6", "--backup", first + ".1");
    expect(ok.code).toBe(0);
    expect(version(path)).toBe(6);
    const restored = new Board(path, "shop");
    try {
      expect(restored.history().map((f) => f.summary)).toContain("second v6 state");
    } finally {
      restored.close();
    }
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const hostScript = resolve(repoRoot, "mvp/schedule-host.ts");

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function collect(stream: ReadableStream<Uint8Array>) {
  const state = { text: "" };
  const done = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) state.text += decoder.decode(chunk, { stream: true });
    state.text += decoder.decode();
  })();
  return { state, done };
}

async function until(check: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw Error("timed out waiting for schedule host");
    await Bun.sleep(20);
  }
}

function runningHostProcesses(db: string, group: number): number[] {
  // Linux process table: members of the spawned process group or commands using this test DB.
  const found = new Set<number>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    try {
      const cmd = readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0");
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(fields[2]) === group || (cmd.includes(hostScript) && cmd.includes(db)))
        found.add(pid);
    } catch {
      // The process exited while scanning.
    }
  }
  return [...found];
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test("schedule-host CLI fires real ticks and exits cleanly on " + signal, async () => {
    const { dir, path, board } = makeTempBoard();
    let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined;
    try {
      setupShop(board);
      const started = Date.now() - 2 * 86_400_000;
      // Do not pin the daily time to 21:00 Beijing: the host ticks on the real clock.
      // Within 60s after a slot, schedule.ts records the fire as "scheduled", not
      // "catch_up", and if the host is still running when the next 21:00 arrives it
      // fires that slot too, so the delivered count and the job count change.
      // Use the Beijing wall-clock minute two hours before the start instead. The
      // latest slot is then between 2h and 2h59s before the host starts: always a
      // catch-up, and the following slot is about 22 hours later, so it cannot
      // fire while this test runs.
      const early = zonedParts(started - 2 * 3_600_000, BJ);
      const at = String(early.hour).padStart(2, "0") + ":" + String(early.minute).padStart(2, "0");
      board.defineSchedule(
        {
          id: "cli-daily",
          agent: "scheduler",
          timezone: BJ,
          at,
          result: { topic: "schedule", type: "daily_report_due", summary: "cli report {{date}}" },
        },
        started,
      );
      board.close();

      // A short interval means several ticks run; SIGINT uses the default interval and --project.
      const args = [process.execPath, hostScript, "--db", path];
      if (signal === "SIGTERM") args.push("--tick-ms", "25");
      else args.push("--project", "secondhand-shop");
      proc = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
      const child = proc;
      const out = collect(child.stdout);
      const err = collect(child.stderr);

      await until(() => {
        if (child.exitCode !== null) throw Error("schedule host exited early: " + err.state.text);
        return out.state.text.includes('"status":"tick"');
      });
      expect(alive(child.pid)).toBe(true);

      // While running, a later external fact is also routed by a subsequent tick.
      const writer = new Board(path, "secondhand-shop");
      try {
        writer.publish(
          "gateway",
          { topic: "external", type: "inquiry", summary: "cli inquiry" },
          "cli-inquiry",
        );
      } finally {
        writer.close();
      }
      await until(() => {
        const db = new Database(path, { readonly: true, strict: true });
        try {
          return (db.query("SELECT count(*) n FROM jobs").get() as { n: number }).n === 2;
        } finally {
          db.close();
        }
      });

      child.kill(signal);
      const code = await Promise.race([
        child.exited,
        Bun.sleep(5000).then(() => {
          throw Error("schedule host did not exit after " + signal);
        }),
      ]);
      await Promise.all([out.done, err.done]);
      expect(code).toBe(0);
      expect(err.state.text).toBe("");
      expect(out.state.text).toContain('"status":"stopped"');
      expect(out.state.text).toContain('"signal":"' + signal + '"');
      expect(alive(child.pid)).toBe(false);
      if (process.platform === "linux") expect(runningHostProcesses(path, child.pid)).toEqual([]);

      expect(existsSync(path + "-journal")).toBe(false);
      // The readonly polling connections in this test can leave an empty WAL behind.
      // A closed host must not leave any uncheckpointed data.
      if (existsSync(path + "-wal")) expect(readFileSync(path + "-wal").length).toBe(0);
      const db = new Database(path, { strict: true });
      try {
        expect(db.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
        expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        // No connection left holding a lock; the last connection was closed, so WAL is gone.
        db.exec("BEGIN IMMEDIATE; ROLLBACK");
        const fires = db
          .query("SELECT slot,fact,mode FROM schedule_fires ORDER BY scheduled_at")
          .all() as { slot: string; fact: string | null; mode: string }[];
        const delivered = fires.filter((f) => f.mode !== "skipped");
        expect(delivered).toHaveLength(1);
        expect(delivered[0].mode).toBe("catch_up");
        expect(fires.length).toBeGreaterThanOrEqual(2);
        for (const f of fires.filter((x) => x.mode === "skipped")) expect(f.fact).toBeNull();
        const scheduleFacts = db
          .query("SELECT id FROM events WHERE json_extract(fact,'$.topic')='schedule'")
          .all() as { id: string }[];
        expect(scheduleFacts.map((f) => f.id)).toEqual([delivered[0].fact!]);
        expect((db.query("SELECT count(*) n FROM events WHERE routed=0").get() as { n: number }).n).toBe(0);
        expect((db.query("SELECT count(*) n FROM jobs").get() as { n: number }).n).toBe(2);
        const next = db.query("SELECT next_at FROM schedules WHERE id='cli-daily'").get() as {
          next_at: number;
        };
        expect(next.next_at).toBeGreaterThan(Date.now() - 10_000);
      } finally {
        db.close();
      }
    } finally {
      if (proc && proc.exitCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
      try {
        board.close();
      } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
}

test("schedule-host CLI refuses older databases without upgrading them and does not create missing ones", async () => {
  for (const v of [4, 5, 6]) {
    const { dir, path, board } = makeTempBoard("shop", v);
    try {
      board.close();
      const before = readFileSync(path);
      const persistentFiles = () =>
        readdirSync(dir)
          .filter((f) => f !== "board.sqlite-wal" && f !== "board.sqlite-shm")
          .sort();
      // SQLite may create or remove these sidecars independently of the test;
      // ignore only this database's -wal and -shm on both sides of the comparison.
      const filesBefore = persistentFiles();
      const proc = Bun.spawn([process.execPath, hostScript, "--db", path, "--tick-ms", "25"], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill("SIGKILL"), 5000);
      try {
        const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
        expect(code).not.toBe(0);
        expect(code).not.toBeNull();
        expect(proc.signalCode).toBeNull();
        expect(stderr).toContain("SCHEMA_UPGRADE_REQUIRED");
        expect(stderr).toContain("v7");
        expect(stderr).toContain(migrateScript);
        expect(stderr).toContain("upgrade");
        expect(alive(proc.pid)).toBe(false);
      } finally {
        clearTimeout(timer);
      }
      expect(readFileSync(path).equals(before)).toBe(true);
      // SQLite may leave an empty WAL and shared-memory index after a read-only open.
      const wal = path + "-wal";
      if (existsSync(wal)) expect(readFileSync(wal).length).toBe(0);
      expect(persistentFiles()).toEqual(filesBefore);
      expect(version(path)).toBe(v);
      expect(tables(path)).not.toContain("schedules");

      const missing = join(dir, "missing.sqlite");
      const absent = Bun.spawnSync([process.execPath, hostScript, "--db", missing], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(absent.exitCode).not.toBe(0);
      expect(existsSync(missing)).toBe(false);
    } finally {
      try {
        board.close();
      } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 15000);

test("schedule-host CLI shuts down after a tick that is waiting for the database write lock", async () => {
  const { dir, path, board } = makeTempBoard();
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined;
  let locker: Database | undefined;
  try {
    setupShop(board);
    board.close();
    locker = new Database(path, { strict: true });
    locker.exec("BEGIN IMMEDIATE");
    // The initial tick is blocked by this write lock. Signal it before it can finish.
    proc = Bun.spawn([process.execPath, hostScript, "--db", path, "--tick-ms", "25"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    const child = proc;
    const out = collect(child.stdout);
    const err = collect(child.stderr);
    await until(() => out.state.text.includes('"status":"started"'));
    await Bun.sleep(150);
    child.kill("SIGTERM");
    await Bun.sleep(150);
    locker.exec("ROLLBACK");
    locker.close();
    locker = undefined;
    const code = await Promise.race([
      child.exited,
      Bun.sleep(5000).then(() => {
        throw Error("schedule host did not exit");
      }),
    ]);
    await Promise.all([out.done, err.done]);
    expect(code).toBe(0);
    expect(err.state.text).toBe("");
    expect(alive(child.pid)).toBe(false);
    const db = openReadOnlyDatabase(path, { strict: true });
    try {
      expect(db.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    } finally {
      db.close();
    }
  } finally {
    if (locker) {
      try {
        locker.exec("ROLLBACK");
      } catch {}
      locker.close();
    }
    if (proc && proc.exitCode === null) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
    try {
      board.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

function skipAudits(board: Board, scheduleId: string) {
  return board
    .audit()
    .filter((a) => a.action === "schedule_skip" && a.ref === scheduleId)
    .map((a) => JSON.parse(a.detail) as { slot: string; reason: string; mode: string });
}

test("revoked contract schedule is skipped once without blocking another schedule and resumes after reappointment", () => {
  const { dir, path, board } = makeTempBoard();
  try {
    setupShop(board);
    const c = board.contracts;
    c.createOrganization({
      v: 2,
      project: "secondhand-shop",
      org: "shop-org",
      by: "boss",
      roles: { dispatcher: ["dispatch"], worker: ["submit"] },
    });
    const appointed = c.appoint({
      v: 2,
      project: "secondhand-shop",
      org: "shop-org",
      by: "boss",
      role: "dispatcher",
      agent: "scheduler",
    });
    c.appoint({
      v: 2,
      project: "secondhand-shop",
      org: "shop-org",
      by: "boss",
      role: "worker",
      agent: "operator",
    });
    // "a-revoked" sorts before "b-healthy", so the failing schedule runs first.
    for (const id of ["a-revoked", "b-healthy"]) {
      board.defineSchedule(
        {
          id,
          agent: "scheduler",
          timezone: BJ,
          at: "21:00",
          result: { topic: "schedule", type: "daily_report_due", summary: id + " {{date}}" },
          ...(id === "a-revoked" ? { contract: { org: "shop-org", role: "worker" } } : {}),
        },
        bj(2026, 4, 20, 18, 0),
      );
    }
    c.revoke({
      v: 2,
      project: "secondhand-shop",
      org: "shop-org",
      by: "boss",
      role: "dispatcher",
      generation: appointed.generation,
    });

    const fired = board.tickSchedules(bj(2026, 4, 20, 21, 0));
    expect(fired.map((f) => [f.schedule, f.slot, f.mode])).toEqual([
      ["b-healthy", "2026-04-20", "scheduled"],
    ]);
    board.dispatch();
    expect(board.status().jobs.filter((j) => j.agent === "operator")).toHaveLength(1);
    expect(board.scheduleFires("a-revoked")).toEqual([
      {
        schedule: "a-revoked",
        slot: "2026-04-20",
        scheduledAt: bj(2026, 4, 20, 21, 0),
        firedAt: bj(2026, 4, 20, 21, 0),
        factId: null,
        mode: "skipped",
      },
    ]);
    const audits = skipAudits(board, "a-revoked");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ slot: "2026-04-20", mode: "skipped" });
    expect(audits[0].reason).toContain("dispatch appointment revoked");
    expect(board.schedules().find((s) => s.id === "a-revoked")).toMatchObject({
      enabled: true,
      nextAt: bj(2026, 4, 21, 21, 0),
    });

    for (const at of [
      bj(2026, 4, 20, 21, 0, 1),
      bj(2026, 4, 20, 22, 0),
      bj(2026, 4, 20, 20, 0),
      bj(2026, 4, 21, 20, 59),
    ])
      expect(board.tickSchedules(at)).toEqual([]);
    expect(board.scheduleFires("a-revoked")).toHaveLength(1);
    expect(skipAudits(board, "a-revoked")).toEqual(audits);

    // The skipped record survives a restart.
    const reopened = new Board(path, "secondhand-shop");
    try {
      expect(reopened.tickSchedules(bj(2026, 4, 21, 20, 59))).toEqual([]);
      reopened.contracts.appoint({
        v: 2,
        project: "secondhand-shop",
        org: "shop-org",
        by: "boss",
        role: "dispatcher",
        agent: "scheduler",
      });
      expect(reopened.tickSchedules(bj(2026, 4, 21, 20, 59, 59))).toEqual([]);
      const next = reopened.tickSchedules(bj(2026, 4, 21, 21, 0));
      expect(next.map((f) => [f.schedule, f.slot, f.mode])).toEqual([
        ["a-revoked", "2026-04-21", "scheduled"],
        ["b-healthy", "2026-04-21", "scheduled"],
      ]);
      expect(
        reopened.contracts.report("secondhand-shop", "shop-org", "schedule:a-revoked:2026-04-21")
          .attemptsCount,
      ).toBe(1);
      expect(
        reopened.contracts.actionForTask("secondhand-shop", "shop-org", "schedule:a-revoked:2026-04-20"),
      ).toBeNull();
      expect(reopened.scheduleFires("a-revoked").map((f) => f.mode)).toEqual(["skipped", "scheduled"]);
    } finally {
      reopened.close();
    }
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unexpected failure rolls back only its own schedule, records the reason and advances it", () => {
  const { dir, path, board } = makeTempBoard();
  const db = new Database(path, { strict: true });
  try {
    setupShop(board);
    for (const id of ["a-broken", "b-healthy", "c-corrupt"]) {
      board.defineSchedule(
        {
          id,
          agent: "scheduler",
          timezone: BJ,
          at: "21:00",
          result: { topic: "schedule", type: "daily_report_due", summary: id + " {{date}}" },
        },
        bj(2026, 4, 20, 18, 0),
      );
    }
    // Fail after the event and audit-related writes, when the fire receipt is inserted.
    db.exec(`
      CREATE TRIGGER inject_schedule_failure BEFORE INSERT ON schedule_fires
      WHEN NEW.schedule='a-broken' AND NEW.mode<>'skipped'
      BEGIN SELECT RAISE(ABORT, 'injected schedule failure'); END;
    `);
    db.query("UPDATE schedules SET spec='not-json' WHERE id='c-corrupt'").run();

    const fired = board.tickSchedules(bj(2026, 4, 20, 21, 0));
    expect(fired.map((f) => f.schedule)).toEqual(["b-healthy"]);
    expect(board.history().map((f) => f.summary)).toEqual(["b-healthy 2026-04-20"]);
    expect(board.scheduleFires("a-broken")).toMatchObject([
      { slot: "2026-04-20", mode: "skipped", factId: null, scheduledAt: bj(2026, 4, 20, 21, 0) },
    ]);
    expect(skipAudits(board, "a-broken")).toMatchObject([
      { slot: "2026-04-20", reason: "unexpected error: injected schedule failure" },
    ]);
    expect(board.scheduleFires("c-corrupt")).toMatchObject([{ mode: "skipped", factId: null }]);
    expect(skipAudits(board, "c-corrupt")[0].reason).toContain("unexpected error:");
    expect(board.audit().filter((a) => a.action === "schedule")).toHaveLength(1);
    expect(board.schedules.bind(board)).toThrow(); // corrupt row is still stored

    const before = { fires: board.scheduleFires(), audit: board.audit() };
    expect(board.tickSchedules(bj(2026, 4, 20, 21, 0, 1))).toEqual([]);
    expect(board.tickSchedules(bj(2026, 4, 20, 22, 0))).toEqual([]);
    expect({ fires: board.scheduleFires(), audit: board.audit() }).toEqual(before);
    expect(
      db.query("SELECT enabled,next_at FROM schedules WHERE id='a-broken'").get(),
    ).toEqual({ enabled: 1, next_at: bj(2026, 4, 21, 21, 0) });

    db.exec("DROP TRIGGER inject_schedule_failure");
    db.query("DELETE FROM schedules WHERE id='c-corrupt'").run();
    const next = board.tickSchedules(bj(2026, 4, 21, 21, 0));
    expect(next.map((f) => [f.schedule, f.mode])).toEqual([
      ["a-broken", "scheduled"],
      ["b-healthy", "scheduled"],
    ]);
  } finally {
    db.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("spring DST gaps shift nonexistent local times forward by the actual offset difference", () => {
  // New York: 02:00 EST -> 03:00 EDT. 02:30 becomes 03:30 EDT (UTC-4).
  const ny = localToUtc(2026, 3, 8, 2, 30, 0, "America/New_York");
  expect(ny).toBe(Date.UTC(2026, 2, 8, 7, 30));
  expect(zonedParts(ny, "America/New_York")).toMatchObject({ year: 2026, month: 3, day: 8, hour: 3, minute: 30 });

  // Berlin: 02:00 CET -> 03:00 CEST. 02:30 becomes 03:30 CEST (UTC+2).
  const berlin = localToUtc(2026, 3, 29, 2, 30, 0, "Europe/Berlin");
  expect(berlin).toBe(Date.UTC(2026, 2, 29, 1, 30));
  expect(zonedParts(berlin, "Europe/Berlin")).toMatchObject({ year: 2026, month: 3, day: 29, hour: 3, minute: 30 });

  // Lord Howe Island changes by 30 minutes: +10:30 -> +11:00. 02:15 becomes 02:45.
  const lordHowe = localToUtc(2026, 10, 4, 2, 15, 0, "Australia/Lord_Howe");
  expect(lordHowe).toBe(Date.UTC(2026, 9, 3, 15, 45));
  expect(zonedParts(lordHowe, "Australia/Lord_Howe")).toMatchObject({ year: 2026, month: 10, day: 4, hour: 2, minute: 45 });

  const { dir, board } = makeTempBoard();
  try {
    setupShop(board);
    for (const [id, timezone, before] of [
      ["ny", "America/New_York", Date.UTC(2026, 2, 8, 6, 0)],
      ["berlin", "Europe/Berlin", Date.UTC(2026, 2, 29, 0, 0)],
    ] as const) {
      const row = board.defineSchedule(
        {
          id,
          agent: "scheduler",
          timezone,
          at: "02:30",
          result: { topic: "schedule", type: "daily_report_due", summary: id + " {{date}}" },
        },
        before,
      );
      expect(row.nextAt).toBe(id === "ny" ? ny : berlin);
      expect(board.tickSchedules((id === "ny" ? ny : berlin) - 1).filter((f) => f.schedule === id)).toEqual([]);
      const fired = board.tickSchedules(id === "ny" ? ny : berlin);
      expect(fired.filter((f) => f.schedule === id)).toMatchObject([
        { schedule: id, scheduledAt: id === "ny" ? ny : berlin, mode: "scheduled" },
      ]);
      expect(board.tickSchedules((id === "ny" ? ny : berlin) + 1000)).toEqual([]);
    }
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("autumn repeated local time fires once at its first occurrence", () => {
  const { dir, board } = makeTempBoard();
  try {
    setupShop(board);
    // New York 2026-11-01: 01:30 occurs first at 05:30 UTC (EDT), then at 06:30 UTC (EST).
    const first = Date.UTC(2026, 10, 1, 5, 30);
    const second = Date.UTC(2026, 10, 1, 6, 30);
    expect(zonedParts(first, "America/New_York")).toMatchObject({ day: 1, hour: 1, minute: 30 });
    expect(zonedParts(second, "America/New_York")).toMatchObject({ day: 1, hour: 1, minute: 30 });
    expect(localToUtc(2026, 11, 1, 1, 30, 0, "America/New_York")).toBe(first);

    const row = board.defineSchedule(
      {
        id: "ny-fall",
        agent: "scheduler",
        timezone: "America/New_York",
        at: "01:30",
        result: { topic: "schedule", type: "daily_report_due", summary: "ny {{date}}" },
      },
      Date.UTC(2026, 10, 1, 4, 30),
    );
    expect(row.nextAt).toBe(first);
    expect(board.tickSchedules(first - 1)).toEqual([]);
    expect(board.tickSchedules(first)).toMatchObject([
      { schedule: "ny-fall", slot: "2026-11-01", scheduledAt: first, mode: "scheduled" },
    ]);
    expect(board.tickSchedules(second)).toEqual([]);
    expect(board.scheduleFires("ny-fall")).toHaveLength(1);
    expect(board.schedules()[0].nextAt).toBe(Date.UTC(2026, 10, 2, 6, 30));
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ticks across an autumn repeated local time do not dispatch twice, including after restart", () => {
  const { dir, path, board } = makeTempBoard();
  let reopened: Board | undefined;
  try {
    setupShop(board);
    // Berlin 2026-10-25 02:30: first 00:30 UTC (CEST), second 01:30 UTC (CET).
    const first = Date.UTC(2026, 9, 25, 0, 30);
    const second = Date.UTC(2026, 9, 25, 1, 30);
    expect(localToUtc(2026, 10, 25, 2, 30, 0, "Europe/Berlin")).toBe(first);

    for (const id of ["berlin-live", "berlin-downtime"]) {
      board.defineSchedule(
        {
          id,
          agent: "scheduler",
          timezone: "Europe/Berlin",
          at: "02:30",
          result: { topic: "schedule", type: "daily_report_due", summary: id + " {{date}}" },
        },
        Date.UTC(2026, 9, 24, 23, 30),
      );
    }

    // The first scan happens during the repeated period, after only the first occurrence.
    const fired = board.tickSchedules(Date.UTC(2026, 9, 25, 0, 45));
    expect(fired.map((f) => [f.schedule, f.slot, f.scheduledAt, f.mode])).toEqual([
      ["berlin-downtime", "2026-10-25", first, "catch_up"],
      ["berlin-live", "2026-10-25", first, "catch_up"],
    ]);
    board.close();

    reopened = new Board(path, "secondhand-shop");
    for (let t = Date.UTC(2026, 9, 25, 0, 50); t <= Date.UTC(2026, 9, 25, 2, 30); t += 5 * 60_000) {
      expect(reopened.tickSchedules(t)).toEqual([]);
    }
    expect(reopened.tickSchedules(first)).toEqual([]);
    expect(reopened.tickSchedules(second)).toEqual([]);
    for (const id of ["berlin-live", "berlin-downtime"])
      expect(reopened.scheduleFires(id)).toHaveLength(1);
    expect(reopened.history().filter((f) => f.topic === "schedule")).toHaveLength(2);

    const nextDay = reopened.tickSchedules(Date.UTC(2026, 9, 26, 1, 30));
    expect(nextDay.map((f) => f.slot)).toEqual(["2026-10-26", "2026-10-26"]);
  } finally {
    reopened?.close();
    try {
      board.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

// The nested run executes every other schedule test; only this recursive check is disabled.
if (process.platform === "linux" && process.env.NEO_SCHEDULE_LEAK_CHECK !== "1") {
  test("schedule suite leaves no resident-host processes after it finishes", async () => {
    const isolated = realpathSync(mkdtempSync(join(tmpdir(), "neo-schedule-leak-")));
    const remaining = () =>
      remainingResidentHosts(
        (arg) =>
          arg.startsWith(isolated + "/") &&
          (/\/neo-schedule-[^/]+\/resident-host\.ts$/.test(arg) || arg.endsWith("/board.sqlite")),
      );
    const proc = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
      cwd: here,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        TMPDIR: isolated,
        TMP: isolated,
        TEMP: isolated,
        NEO_SCHEDULE_LEAK_CHECK: "1",
      },
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, 120_000);
    try {
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const leftovers = remaining();
      if (code !== 0 || timedOut || leftovers.length > 0) {
        // Indent nested summaries so the full-test aggregator does not count them twice.
        const output = (stdout + "\n" + stderr)
          .split("\n")
          .map((line) => "    | " + line)
          .join("\n");
        throw Error(
          "nested schedule suite exit=" + code + ", timedOut=" + timedOut +
            ", leftover resident hosts=" + JSON.stringify(leftovers) + "\n" + output,
        );
      }
      expect(stderr + stdout).toMatch(/[1-9]\d* pass/);
      expect(leftovers).toEqual([]);
    } finally {
      clearTimeout(timer);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
      // Only processes belonging to this isolated run are cleaned up after recording failure.
      for (const pid of remaining()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      rmSync(isolated, { recursive: true, force: true });
    }
  }, 150_000);
}
