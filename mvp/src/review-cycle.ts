import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Board } from "./board";

export const MAX_REVIEW_ATTEMPTS = 3;

export interface ReviewCycle {
  project: string;
  longGoalId: string;
  scheduleId: string;
  slot: string;
  key: string;
  findingIndex?: number;
}

interface StateRow {
  cycle_schedule_id: string | null;
  cycle_slot: string | null;
  attempts: number;
}

export function makeReviewCycle(project: string, longGoalId: string, scheduleId: string, slot: string): ReviewCycle {
  const key = createHash("sha256").update(JSON.stringify([project, longGoalId, scheduleId, slot])).digest("hex");
  return { project, longGoalId, scheduleId, slot, key };
}

const STATE_TABLE = `CREATE TABLE IF NOT EXISTS review_inspection_state (
  project TEXT NOT NULL,
  long_goal_id TEXT NOT NULL,
  last_run INTEGER,
  schedule_id TEXT,
  last_slot TEXT,
  cycle_schedule_id TEXT,
  cycle_slot TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project, long_goal_id)
)`;

export const REVIEW_CYCLE_SCHEMA = STATE_TABLE + `;
CREATE TABLE IF NOT EXISTS review_cycle_journal (
  cycle_key TEXT NOT NULL,
  step TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (cycle_key, step)
);
`;

/** Upgrade only the separate reviews database created by an earlier local revision. */
export function ensureReviewRetrySchema(db: Database): void {
  const columns = db.query<{ name: string; notnull: number }, []>("PRAGMA table_info(review_inspection_state)").all();
  if (columns.length && !columns.some((c) => c.name === "attempts")) {
    db.transaction(() => {
      const current = db.query<{ name: string }, []>("PRAGMA table_info(review_inspection_state)").all();
      if (current.some((c) => c.name === "attempts")) return;
      db.exec("ALTER TABLE review_inspection_state RENAME TO review_inspection_state_previous");
      db.exec(STATE_TABLE);
      db.exec(
        "INSERT INTO review_inspection_state(project,long_goal_id,last_run,schedule_id,last_slot) " +
        "SELECT project,long_goal_id,last_run,schedule_id,last_slot FROM review_inspection_state_previous",
      );
      db.exec("DROP TABLE review_inspection_state_previous");
    }).immediate();
  }
  db.exec(REVIEW_CYCLE_SCHEMA);
  const snapCols = db.query<{ name: string }, []>("PRAGMA table_info(review_snapshot_files)").all();
  if (snapCols.length && !snapCols.some((c) => c.name === "parent_realpath")) {
    db.transaction(() => {
      const current = db.query<{ name: string }, []>("PRAGMA table_info(review_snapshot_files)").all();
      if (!current.some((c) => c.name === "parent_realpath")) {
        db.exec("ALTER TABLE review_snapshot_files ADD COLUMN parent_realpath TEXT");
        db.exec("ALTER TABLE review_snapshot_files ADD COLUMN parent_dev INTEGER");
        db.exec("ALTER TABLE review_snapshot_files ADD COLUMN parent_ino INTEGER");
      }
    }).immediate();
  }
}

export function journalGet<T>(db: Database, c: ReviewCycle, step: string): T | null {
  const row = db.query<{ data: string }, [string, string]>(
    "SELECT data FROM review_cycle_journal WHERE cycle_key=? AND step=?",
  ).get(c.key, step);
  return row ? (JSON.parse(row.data) as T) : null;
}

export function journalPut(db: Database, c: ReviewCycle, step: string, data: unknown): void {
  db.query("INSERT OR IGNORE INTO review_cycle_journal(cycle_key,step,data) VALUES (?,?,?)")
    .run(c.key, step, JSON.stringify(data));
}

export function cycleFinished(db: Database, c: ReviewCycle): boolean {
  const row = db.query<{ inspection_id: string }, [string, string, string, string]>(
    "SELECT inspection_id FROM processed_fires WHERE project=? AND long_goal_id=? AND schedule_id=? AND slot=?",
  ).get(c.project, c.longGoalId, c.scheduleId, c.slot);
  return !!row && row.inspection_id !== "pending";
}

/** Record audit (no alert) for an earlier attempt interrupted by SIGKILL/crash. */
export function recordInterruptedAttemptAudit(board: Board, c: ReviewCycle, previousAttempts: number): void {
  if (previousAttempts < 1) return;
  cycleAudit(
    board,
    c,
    "review.inspection_failed",
    "attempt:" + previousAttempts,
    Error("inspection interrupted before completion"),
    previousAttempts,
  );
}

/** Returns 0 if all attempts are exhausted; null if the cycle is already finished. */
export function beginReviewAttempt(db: Database, c: ReviewCycle, board?: Board): number | null {
  const result = db.transaction(() => {
    if (cycleFinished(db, c)) return { next: null as number | null, previous: 0 };
    const state = db.query<StateRow, [string, string]>(
      "SELECT cycle_schedule_id,cycle_slot,attempts FROM review_inspection_state WHERE project=? AND long_goal_id=?",
    ).get(c.project, c.longGoalId);
    const previous =
      state && state.cycle_schedule_id === c.scheduleId && state.cycle_slot === c.slot ? state.attempts : 0;
    if (previous >= MAX_REVIEW_ATTEMPTS) return { next: 0, previous };
    const attempts = previous + 1;
    db.query(
      `INSERT INTO review_inspection_state(project,long_goal_id,cycle_schedule_id,cycle_slot,attempts)
       VALUES (?,?,?,?,?)
       ON CONFLICT(project,long_goal_id) DO UPDATE SET
         cycle_schedule_id=excluded.cycle_schedule_id,cycle_slot=excluded.cycle_slot,attempts=excluded.attempts`,
    ).run(c.project, c.longGoalId, c.scheduleId, c.slot, attempts);
    return { next: attempts, previous };
  }).immediate();
  if (board && result.previous > 0) {
    recordInterruptedAttemptAudit(board, c, result.previous);
  }
  return result.next;
}

export function finishReviewCycle(
  db: Database,
  c: ReviewCycle,
  inspectionId: string,
  now: number,
  completed: boolean,
): void {
  db.transaction(() => {
    db.query(
      `INSERT INTO processed_fires(project,long_goal_id,schedule_id,slot,inspection_id,at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(project,long_goal_id,schedule_id,slot) DO UPDATE SET
         inspection_id=excluded.inspection_id,at=excluded.at
       WHERE processed_fires.inspection_id='pending'`,
    ).run(c.project, c.longGoalId, c.scheduleId, c.slot, inspectionId, now);
    if (completed) {
      db.query(
        `INSERT INTO review_inspection_state(project,long_goal_id,last_run,schedule_id,last_slot) VALUES (?,?,?,?,?)
         ON CONFLICT(project,long_goal_id) DO UPDATE SET
           last_run=excluded.last_run,schedule_id=excluded.schedule_id,last_slot=excluded.last_slot`,
      ).run(c.project, c.longGoalId, now, c.scheduleId, c.slot);
    }
    db.query("DELETE FROM review_cycle_journal WHERE cycle_key=?").run(c.key);
  }).immediate();
}

/** Atomically write one board audit entry per idempotency key. Returns whether a new row was written. */
export function recordReviewAuditOnce(
  board: Board,
  action: string,
  agent: string,
  ref: string,
  idempotencyKey: string,
  detail: Record<string, unknown>,
): { written: boolean; agent: string } {
  const store = board.storeHandle();
  const find = () =>
    store.one<{ agent: string | null }>(
      `SELECT agent FROM audit_log WHERE project=? AND action=? AND ref=?
       AND (CASE WHEN json_valid(detail) THEN json_extract(detail,'$.idempotencyKey') END)=? LIMIT 1`,
      board.project,
      action,
      ref,
      idempotencyKey,
    );
  return store.write(() => {
    const existing = find();
    if (existing) return { written: false, agent: existing.agent ?? agent };
    store.record(action, agent, ref, JSON.stringify({ ...detail, idempotencyKey }));
    return { written: true, agent };
  });
}

function responsibleHost(board: Board): { host: string; reason: string } {
  try {
    const hosts = new Set(board.contracts.projectHosts().map((o) => o.host));
    if (hosts.size === 1) return { host: [...hosts][0]!, reason: "" };
    return { host: "unresolved", reason: hosts.size === 0 ? "no_project_host" : "project_host_ambiguous" };
  } catch {
    return { host: "unresolved", reason: "project_host_unavailable" };
  }
}

function cycleAudit(
  board: Board,
  c: ReviewCycle,
  action: string,
  suffix: string,
  error: unknown,
  attempts: number,
): boolean {
  const message = error instanceof Error ? error.message : String(error);
  try {
    const { host, reason } = responsibleHost(board);
    recordReviewAuditOnce(board, action, host, c.longGoalId, c.key + ":" + suffix + ":" + action, {
      project: c.project,
      ref: c.longGoalId,
      longGoalId: c.longGoalId,
      scheduleId: c.scheduleId,
      slot: c.slot,
      attempts,
      maxAttempts: MAX_REVIEW_ATTEMPTS,
      responsible: host,
      responsibleRole: "project_host",
      ...(reason ? { responsibleReason: reason } : {}),
      error: message,
    });
    return true;
  } catch {
    return false;
  }
}

function alertLog(c: ReviewCycle, error: unknown, exhausted: boolean): void {
  try {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      "schedule-host inspection " + (exhausted ? "exhausted" : "failed") +
      " (" + c.project + "/" + c.longGoalId + "): " + message,
    );
  } catch {
    // Do not interrupt scheduling.
  }
}

export function exhaustReviewCycle(db: Database, board: Board, c: ReviewCycle, error: unknown, now: number): void {
  const audited = cycleAudit(board, c, "review.inspection_exhausted", "exhausted", error, MAX_REVIEW_ATTEMPTS);
  const alerted = cycleAudit(board, c, "review.alert", "exhausted", error, MAX_REVIEW_ATTEMPTS);
  alertLog(c, error, true);
  if (!audited || !alerted) throw Error("unable to persist exhausted inspection alert");
  finishReviewCycle(db, c, "failed", now, false);
}

export function failReviewAttempt(
  db: Database,
  board: Board,
  c: ReviewCycle,
  attempts: number,
  error: unknown,
  now: number,
): void {
  // If the inspection committed, finish marking the cycle instead of discarding its result.
  if (savedCycleInspection(db, c)) {
    finishReviewCycle(db, c, "inspection-" + c.key, now, true);
    return;
  }
  const suffix = "attempt:" + attempts;
  cycleAudit(board, c, "review.inspection_failed", suffix, error, attempts);
  alertLog(c, error, false);
  if (attempts >= MAX_REVIEW_ATTEMPTS) exhaustReviewCycle(db, board, c, error, now);
}

export function savedCycleInspection(db: Database, c: ReviewCycle): boolean {
  return !!db.query<{ id: string }, [string]>("SELECT id FROM inspections WHERE id=?").get("inspection-" + c.key);
}
