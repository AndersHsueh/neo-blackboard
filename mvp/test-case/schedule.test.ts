import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const db = new Database(path, { readonly: true, strict: true });
  try {
    return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

function tables(path: string) {
  const db = new Database(path, { readonly: true, strict: true });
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
  const db = new Database(path, { readonly: true, strict: true });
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
  expect(BOARD_SCHEMA_VERSION).toBe(7);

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
    expect(JSON.parse(st6.out)).toMatchObject({ schemaVersion: 6, latestSchemaVersion: 7 });

    // v6 -> v7 alone via CLI.
    const up7 = cli("upgrade", v6Path);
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
    expect(Board.migrate(v6Path)).toEqual({ from: 7, to: 7, migrated: false, backup: null });
    expect(readFileSync(v6Path + ".v6.bak").equals(v6BakBytes)).toBe(true);

    // Old v6 Store refuses to open v7 (fail-closed).
    expect(() => new V6.Store(v6Path, "shop", {})).toThrow("unsupported schema version");

    // 3. Stepwise v4 -> v5 -> v6 -> v7 creates per-step snapshots and rolls back cleanly.
    const stepUp = cli("upgrade", v4Path);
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
    expect(cli("upgrade", v4Path).code).toBe(0);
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
    expect(() => board.tickSchedules(bj(2026, 4, 21, 21, 0))).toThrow("STALE_GENERATION");
    expect(board.scheduleFires("contract-daily")).toHaveLength(1);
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

    const proc = Bun.spawn(["bun", hostScript], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, [envVar]: secret },
    });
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
      proc.kill("SIGTERM");
      await proc.exited;
    }
  } finally {
    delete process.env[envVar];
    rmSync(dir, { recursive: true, force: true });
  }
});
