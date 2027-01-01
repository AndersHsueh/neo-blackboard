import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Board } from "./board";
import { Goals, type GoalOptions } from "./goals";
import {
  PROACTIVE_REVIEW_MIN_SCHEMA_VERSION,
  ProactiveReview,
  reportScheduledReviewError,
} from "./proactive-review";
import { openReadOnlyDatabase } from "./sqlite-readonly";
import {
  beginReviewAttempt,
  ensureReviewRetrySchema,
  exhaustReviewCycle,
  failReviewAttempt,
  finishReviewCycle,
  makeReviewCycle,
  savedCycleInspection,
} from "./review-cycle";

export const REVIEW_BUSY_TIMEOUT_MS = 200;
export const REVIEW_TICK_BUDGET_MS = 1000;

export interface ScheduledReviewOptions {
  busyTimeoutMs?: number;
  tickBudgetMs?: number;
  wallNow?: () => number;
}

const warnedVersions = new Set<string>();
const repeatedErrors = new Map<string, string>();

interface DueGoal {
  id: string;
  org: string;
  scheduleId: string;
  slots: string[];
  goalsPath: string;
  contractProject: string;
  contractOrg: string | null;
  error?: unknown;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run after the existing schedule-host tick, synchronously in its single tick loop. */
export function runScheduledReviews(
  board: Board,
  now: number,
  options: ScheduledReviewOptions = {},
): void {
  const busyTimeoutMs = options.busyTimeoutMs ?? REVIEW_BUSY_TIMEOUT_MS;
  const tickBudgetMs = options.tickBudgetMs ?? REVIEW_TICK_BUDGET_MS;
  const wallNow = options.wallNow ?? (() => performance.now());
  const startedAt = wallNow();
  let key = board.project;
  try {
    const store = board.storeHandle();
    const boardPath = store.path;
    if (boardPath === ":memory:" || boardPath === "") return;
    key = JSON.stringify([boardPath, board.project]);

    if (board.schemaVersion < PROACTIVE_REVIEW_MIN_SCHEMA_VERSION) {
      if (!warnedVersions.has(key)) {
        warnedVersions.add(key);
        console.error(
          "schedule-host inspection skipped (" + board.project + "): proactive review requires board schema v" +
            PROACTIVE_REVIEW_MIN_SCHEMA_VERSION + " (current v" + board.schemaVersion + ")",
        );
      }
      return;
    }

    const reviewsPath = join(dirname(boardPath), "reviews.sqlite");
    if (!existsSync(reviewsPath)) {
      repeatedErrors.delete(key);
      return;
    }

    const due: DueGoal[] = [];
    const read = openReadOnlyDatabase(reviewsPath, { strict: true });
    try {
      read.exec("PRAGMA busy_timeout=" + busyTimeoutMs);
      const goals = read
        .query<{ id: string; org: string; schedule_id: string }, [string]>(
          "SELECT id,org,schedule_id FROM long_term_goals WHERE project=? AND status='active' ORDER BY created_at ASC,id ASC",
        )
        .all(board.project);
      if (goals.length === 0) {
        repeatedErrors.delete(key);
        return;
      }
      const hasBindings = !!read
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_goal_bindings'")
        .get();
      for (const goal of goals) {
        try {
          const processed = new Set(
            read
              .query<{ slot: string }, [string, string, string]>(
                "SELECT slot FROM processed_fires WHERE project=? AND long_goal_id=? AND schedule_id=? AND inspection_id<>'pending'",
              )
              .all(board.project, goal.id, goal.schedule_id)
              .map((row) => row.slot),
          );
          const slots = board
            .scheduleFires(goal.schedule_id)
            .filter((fire) => fire.mode !== "skipped" && !processed.has(fire.slot))
            .map((fire) => fire.slot);
          if (slots.length === 0) continue;
          const item: DueGoal = {
            id: goal.id,
            org: goal.org,
            scheduleId: goal.schedule_id,
            slots,
            goalsPath: join(dirname(boardPath), "goals.sqlite"),
            contractProject: board.project,
            contractOrg: goal.org,
          };
          if (hasBindings) {
            const binding = read
              .query<
                { goals_path: string; contract_project: string | null; contract_org: string | null },
                [string, string]
              >(
                "SELECT goals_path,contract_project,contract_org FROM review_goal_bindings WHERE project=? AND long_goal_id=?",
              )
              .get(board.project, goal.id);
            if (binding) {
              item.goalsPath = binding.goals_path;
              // Always enforce the contract permissions of the goal's organization.
              item.contractProject = binding.contract_project ?? board.project;
              item.contractOrg = binding.contract_org ?? goal.org;
            }
          }
          due.push(item);
        } catch (error) {
          noteError(board, key + ":" + goal.id, goal.id, error);
        }
      }
    } finally {
      read.close();
    }

    // Nothing due: do not open writable databases or write any data.
    if (due.length === 0) {
      repeatedErrors.delete(key);
      return;
    }

    const fail = (item: DueGoal, error: unknown) => {
      try {
        const db = new Database(reviewsPath, { create: false, strict: true });
        try {
          db.exec("PRAGMA busy_timeout=" + busyTimeoutMs);
          ensureReviewRetrySchema(db);
          const cycle = makeReviewCycle(board.project, item.id, item.scheduleId, item.slots[0]!);
          if (savedCycleInspection(db, cycle)) {
            finishReviewCycle(db, cycle, "inspection-" + cycle.key, now, true);
            return;
          }
          const attempts = beginReviewAttempt(db, cycle, board);
          if (attempts === null) return;
          if (attempts === 0) exhaustReviewCycle(db, board, cycle, error, now);
          else failReviewAttempt(db, board, cycle, attempts, error, now);
        } finally {
          db.close();
        }
      } catch (recordingError) {
        noteError(board, key + ":record:" + item.id, item.id, recordingError);
        noteError(board, key + ":" + item.id, item.id, error);
      }
    };

    for (const item of due) {
      if (wallNow() - startedAt >= tickBudgetMs) {
        fail(item, Error("scheduled review tick budget exceeded (" + tickBudgetMs + "ms)"));
        break;
      }
      let goals: Goals | undefined;
      let review: ProactiveReview | undefined;
      try {
        if (!existsSync(item.goalsPath)) throw Error("goals database does not exist: " + item.goalsPath);
        if (item.contractProject !== board.project) throw Error("goals database contract project mismatch");
        const gOptions = goalOptions(item.goalsPath, busyTimeoutMs);
        gOptions.now = () => now;
        gOptions.busyTimeoutMs = busyTimeoutMs;
        gOptions.contracts = {
          ledger: board.contracts,
          project: board.project,
          org: item.contractOrg ?? item.org,
        };
        goals = new Goals(item.goalsPath, gOptions);
        review = new ProactiveReview(board, goals, reviewsPath, {
          now: () => now,
          busyTimeoutMs,
        });

        // Malformed persisted goals are consumed once per cycle instead of alerting on every tick.
        const check = openReadOnlyDatabase(reviewsPath, { strict: true });
        let malformed: unknown;
        let invalid = false;
        try {
          const row = check
            .query<{ metrics: string; constraints: string }, [string, string]>(
              "SELECT metrics,constraints FROM long_term_goals WHERE project=? AND id=?",
            )
            .get(board.project, item.id);
          try {
            if (row) {
              JSON.parse(row.metrics);
              JSON.parse(row.constraints);
            }
          } catch (error) {
            invalid = true;
            malformed = error;
          }
        } finally {
          check.close();
        }
        if (invalid) {
          fail(item, malformed);
          continue;
        }
        review.runDueInspections(now, { scheduledHost: true, longGoalIds: new Set([item.id]) });
      } catch (error) {
        fail(item, error);
      } finally {
        try {
          review?.close();
        } catch (error) {
          reportScheduledReviewError(board, item.id, error);
        }
        try {
          goals?.close();
        } catch (error) {
          reportScheduledReviewError(board, item.id, error);
        }
      }
    }
    repeatedErrors.delete(key);
  } catch (error) {
    noteError(board, key, board.project, error);
  }
}

function noteError(board: Board, key: string, ref: string, error: unknown): void {
  try {
    const text = errorText(error);
    if (repeatedErrors.get(key) === text) return;
    repeatedErrors.set(key, text);
    reportScheduledReviewError(board, ref, error);
  } catch {
    // Inspection and alerting must never stop scheduling.
  }
}

/** Restore the persisted goal policy without changing the existing goals database policy. */
function goalOptions(path: string, busyTimeoutMs: number): GoalOptions {
  const db = openReadOnlyDatabase(path, { strict: true });
  try {
    db.exec("PRAGMA busy_timeout=" + busyTimeoutMs);
    const row = db.query<{ value: string }, []>("SELECT value FROM goal_policy WHERE id=1").get();
    if (!row) throw Error("goals database has no policy: " + path);
    const policy = JSON.parse(row.value) as GoalOptions & { verify?: boolean };
    if (policy.verify)
      throw Error("goals database requires a verification callback unavailable to schedule-host: " + path);
    const options: GoalOptions = {};
    for (const field of ["leaseMs", "maxDurationMs", "maxCommands", "idleMs"] as const) {
      if (policy[field] !== undefined) options[field] = policy[field];
    }
    if (policy.creators !== undefined) options.creators = policy.creators;
    if (policy.reviewers !== undefined) options.reviewers = policy.reviewers;
    if (policy.fingerprint !== undefined) options.fingerprint = policy.fingerprint;
    return options;
  } finally {
    db.close();
  }
}
