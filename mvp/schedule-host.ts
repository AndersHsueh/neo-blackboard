#!/usr/bin/env bun
import { openReadOnlyDatabase } from "./src/sqlite-readonly";
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { Board } from "./src/board";
import {
  acquireHostLock,
  removeHostHeartbeat,
  SCHEDULE_HEARTBEAT_FILENAME,
  SCHEDULE_LOCK_FILENAME,
  scheduleHostDir,
  writeHostHeartbeat,
} from "./src/host-liveness";
import { runScheduledReviews } from "./src/scheduled-review";
import { BOARD_SCHEMA_VERSION, BOARD_SCHEDULE_SCHEMA_VERSION, migrationCommand } from "./src/storage";

const usage = [
  "用法：bun mvp/schedule-host.ts --db <path> [--project <id>] [--tick-ms <ms>]",
  "常驻触发日程并把事件派发到白板任务队列；不执行 Agent 任务，也不调用模型。",
  "省略 --project 时处理该数据库中的所有项目；--tick-ms 默认 1000。",
  "收到 SIGTERM 或 SIGINT 时停止新 tick，等待当前 tick 结束并关闭数据库后退出。",
].join("\n");

function log(data: Record<string, unknown>) {
  console.log(JSON.stringify({ event: "schedule-host", pid: process.pid, ...data }));
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function main(args: string[]) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      db: { type: "string" },
      project: { type: "string" },
      "tick-ms": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!values.db || values.db === ":memory:" || values.project === "") throw Error(usage);
  const intervalText = values["tick-ms"] ?? "1000";
  const tickMs = Number(intervalText);
  if (!/^[0-9]+$/.test(intervalText) || !Number.isSafeInteger(tickMs) || tickMs < 1 || tickMs > 2_147_483_647)
    throw Error("--tick-ms must be an integer from 1 to 2147483647");

  const path = resolve(values.db);
  if (!existsSync(path) || !statSync(path).isFile())
    throw Error("board database does not exist: " + path);

  let stopping = false;
  let signalName: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const boards = new Map<string, Board>();
  let inFlight: Promise<void> | undefined;
  let hostLock: { release: () => void } | undefined;
  const lockDir = scheduleHostDir(path);

  const onSignal = (signal: NodeJS.Signals) => {
    stopping = true;
    signalName ??= signal;
    if (timer) clearTimeout(timer);
    timer = undefined;
    wake?.();
    wake = undefined;
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  let inspect: Database | undefined;
  try {
    // Inspect read-only first: never create a database or change an older schema.
    inspect = openReadOnlyDatabase(path, { strict: true });
    inspect.exec("PRAGMA busy_timeout=5000");
    const version = (inspect.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version < BOARD_SCHEDULE_SCHEMA_VERSION)
      throw Error(
        "SCHEMA_UPGRADE_REQUIRED: schedule host requires board schema v" +
          BOARD_SCHEDULE_SCHEMA_VERSION +
          " (current schema v" +
          version +
          "); stop writers and run: " +
          migrationCommand(path),
      );
    if (version > BOARD_SCHEMA_VERSION) throw Error("unsupported schema version");

    // A read-only connection closing last would leave WAL sidecar files behind.
    const db = new Database(path, { create: false, strict: true });
    inspect.close();
    inspect = db;
    db.exec("PRAGMA busy_timeout=5000");
    const projects = () =>
      (db.query("SELECT project FROM projects ORDER BY project").all() as { project: string }[]).map(
        (row) => row.project,
      );
    if (values.project !== undefined && !projects().includes(values.project))
      throw Error("project does not exist in board database: " + values.project);

    hostLock = acquireHostLock(lockDir, SCHEDULE_LOCK_FILENAME, "schedule-host");
    writeHostHeartbeat(lockDir, SCHEDULE_HEARTBEAT_FILENAME, {
      service: "schedule-host",
      pid: process.pid,
      dbPath: path,
      project: values.project ?? null,
      at: Date.now(),
      tick: 0,
    });
    log({ status: "started", path, tickMs, project: values.project ?? null });
    let count = 0;

    const tick = async () => {
      const now = Date.now();
      let fired = 0;
      let dispatched = 0;
      const selected = projects().filter(
        (project) => values.project === undefined || project === values.project,
      );
      for (const project of selected) {
        let board = boards.get(project);
        try {
          if (!board) {
            board = new Board(path, project);
            boards.set(project, board);
          }
          try {
            fired += board.tickSchedules(now).length;
          } catch (error) {
            console.error("schedule-host tick failed (" + project + "): " + message(error));
          }
          // Route time, external and board events into the same persistent job queue.
          let batch: number;
          do {
            batch = board.dispatch(64);
            dispatched += batch;
          } while (batch === 64);
        } catch (error) {
          console.error("schedule-host dispatch failed (" + project + "): " + message(error));
        } finally {
          if (board) runScheduledReviews(board, now);
        }
      }
      count++;
      writeHostHeartbeat(lockDir, SCHEDULE_HEARTBEAT_FILENAME, {
        service: "schedule-host",
        pid: process.pid,
        dbPath: path,
        project: values.project ?? null,
        at: now,
        tick: count,
      });
      if (count === 1 || fired > 0 || dispatched > 0)
        log({ status: "tick", tick: count, at: now, fired, dispatched });
    };

    while (!stopping) {
      inFlight = tick();
      await inFlight;
      inFlight = undefined;
      if (stopping) break;
      await new Promise<void>((done) => {
        wake = done;
        timer = setTimeout(() => {
          timer = undefined;
          wake = undefined;
          done();
        }, tickMs);
      });
    }
    await inFlight;
  } finally {
    if (timer) clearTimeout(timer);
    try {
      await inFlight;
    } finally {
      try {
        for (const board of boards.values()) board.close();
      } finally {
        if (hostLock) {
          removeHostHeartbeat(lockDir, SCHEDULE_HEARTBEAT_FILENAME);
          hostLock.release();
          hostLock = undefined;
        }
        inspect?.close();
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
      }
    }
  }
  log({ status: "stopped", signal: signalName ?? null });
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
    process.exitCode = 0;
  } catch (error) {
    console.error(message(error));
    process.exitCode = 1;
  }
}
