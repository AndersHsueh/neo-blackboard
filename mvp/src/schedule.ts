import { createHash } from "node:crypto";
import { BOARD_SCHEDULE_SCHEMA_VERSION, migrationCommand, type Store } from "./storage";
import { append, name, normalizeResult, principal } from "./contracts";
import { ContractError, type ContractsV2 } from "./contracts-v2";
import type { Result } from "./types";

export type CatchUp = "once" | "skip";

export interface ScheduleContractBinding {
  org: string;
  /** Target role that will execute the dispatched contract task (must have "submit" capability). */
  role: string;
  /** Optional prefix for deterministic task/action keys. Defaults to "schedule". */
  prefix?: string;
  /** Optional task title template (supports {{date}} and {{scheduled_at}}). Defaults to rendered summary. */
  title?: string;
}

export interface ScheduleInput {
  id: string;
  agent: string;
  timezone: string;
  /** Local wall-clock time in the schedule timezone, HH:MM (24h). */
  at: string;
  /** ISO weekday numbers (1 = Monday ... 7 = Sunday). Defaults to all 7 days. */
  days?: number[];
  catchUp?: CatchUp;
  result: Result;
  /** Optional #2 contract binding for dispatch authorization and task creation. */
  contract?: ScheduleContractBinding;
}

export interface ScheduleSpec {
  id: string;
  agent: string;
  timezone: string;
  at: string;
  hour: number;
  minute: number;
  days: number[];
  catchUp: CatchUp;
  result: Result;
  contract?: ScheduleContractBinding;
}

export interface ScheduleRow extends ScheduleSpec {
  enabled: boolean;
  nextAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type ScheduleFireMode = "scheduled" | "catch_up" | "skipped";

export interface ScheduleFire {
  schedule: string;
  slot: string;
  scheduledAt: number;
  firedAt: number;
  factId: string | null;
  mode: ScheduleFireMode;
}

interface RawRow {
  id: string;
  spec: string;
  enabled: number;
  next_at: number | null;
  created_at: number;
  updated_at: number;
}

interface RawFire {
  schedule: string;
  slot: string;
  scheduled_at: number;
  fired_at: number;
  fact: string | null;
  mode: string;
}

export interface Occurrence {
  at: number;
  slot: string;
}

const ON_TIME_GRACE_MS = 60_000;
const MAX_BACKFILL = 366;
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];
const formatters = new Map<string, Intl.DateTimeFormat>();
type LocalDate = { year: number; month: number; day: number };

export function requireScheduleSchema(s: Store) {
  const version = s.schemaVersion;
  if (version < BOARD_SCHEDULE_SCHEMA_VERSION) {
    throw Error(
      "SCHEMA_UPGRADE_REQUIRED: schedule operations require board schema v" +
        BOARD_SCHEDULE_SCHEMA_VERSION +
        " (current schema v" +
        version +
        "); run `" +
        migrationCommand(s.path) +
        "` before enabling schedules",
    );
  }
}

function fields(obj: unknown, allowed: string[]) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw Error("invalid fields");
  if (Object.keys(obj as object).some((k) => !allowed.includes(k))) throw Error("invalid fields");
}

function clockValue(now: number) {
  if (!Number.isSafeInteger(now) || now < 0) throw Error("invalid clock");
  return now;
}

function contractKey(prefix: string, id: string, slot: string) {
  const raw = prefix + ":" + id + ":" + slot;
  if (raw.length <= 160) return name(raw);
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 24);
  return name(prefix.slice(0, 32) + ":" + hash);
}

function formatter(timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function validateTimezone(timeZone: unknown): string {
  if (typeof timeZone !== "string" || !timeZone.trim() || timeZone.length > 64)
    throw Error("invalid timezone");
  try {
    formatter(timeZone).format(new Date(0));
  } catch {
    throw Error("invalid timezone");
  }
  return timeZone;
}

/** Wall-clock fields in a timezone for an absolute instant. */
export function zonedParts(ms: number, timeZone: string) {
  if (!Number.isFinite(ms)) throw Error("invalid time");
  const parts = formatter(timeZone).formatToParts(new Date(ms));
  const read = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
    second: read("second"),
  };
}

function offsetAt(ms: number, timeZone: string) {
  const p = zonedParts(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** Convert local wall time to UTC milliseconds in the given timezone. */
// Forward transition (nonexistent local time): shift forward by the actual offset difference.
// Backward transition (repeated local time): use the first occurrence, i.e. the earliest UTC instant.
export function localToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
) {
  const target = Date.UTC(year, month - 1, day, hour, minute, second);
  const dayMs = 86_400_000;
  // Sample both sides widely enough to cover every UTC offset (-12h to +14h).
  const offsets = new Set<number>();
  for (const delta of [-2, -1, 0, 1, 2]) offsets.add(offsetAt(target + delta * dayMs, timeZone));

  const valid: number[] = [];
  for (const offset of offsets) {
    const candidate = target - offset;
    if (offsetAt(candidate, timeZone) === offset) valid.push(candidate);
  }
  if (valid.length) return Math.min(...valid);

  // In a gap, interpreting the local time with the pre-transition offset lands
  // after the transition, advanced by exactly the change in offset.
  const forward: { utc: number; local: number }[] = [];
  for (const offset of offsets) {
    const utc = target - offset;
    const actual = offsetAt(utc, timeZone);
    if (actual > offset) forward.push({ utc, local: utc + actual });
  }
  if (!forward.length) throw Error("no UTC time for local time");
  forward.sort((x, y) => x.local - y.local || x.utc - y.utc);
  return forward[0].utc;
}

const pad = (n: number) => String(n).padStart(2, "0");
const dateKey = (d: LocalDate) => pad(d.year) + "-" + pad(d.month) + "-" + pad(d.day);

function addDays(d: LocalDate, delta: number): LocalDate {
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day + delta));
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

function isoWeekday(d: LocalDate) {
  return ((new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay() + 6) % 7) + 1;
}

function occurrenceAt(spec: ScheduleSpec, date: LocalDate): Occurrence {
  return {
    at: localToUtc(date.year, date.month, date.day, spec.hour, spec.minute, 0, spec.timezone),
    slot: dateKey(date),
  };
}

export function nextOccurrenceAfter(spec: ScheduleSpec, afterMs: number): Occurrence {
  clockValue(afterMs);
  let date: LocalDate = zonedParts(afterMs, spec.timezone);
  for (let i = 0; i < 16; i++) {
    if (spec.days.includes(isoWeekday(date))) {
      const candidate = occurrenceAt(spec, date);
      if (candidate.at > afterMs) return candidate;
    }
    date = addDays(date, 1);
  }
  throw Error("no schedule occurrence");
}

export function latestOccurrenceBetween(
  spec: ScheduleSpec,
  fromMs: number,
  toMs: number,
): Occurrence | null {
  if (toMs < fromMs) return null;
  const startKey = dateKey(zonedParts(fromMs, spec.timezone));
  let date: LocalDate = zonedParts(toMs, spec.timezone);
  while (dateKey(date) >= startKey) {
    if (spec.days.includes(isoWeekday(date))) {
      const candidate = occurrenceAt(spec, date);
      if (candidate.at <= toMs) return candidate.at >= fromMs ? candidate : null;
    }
    date = addDays(date, -1);
  }
  return null;
}

/** Collect due occurrences in [fromMs, toMs] in chronological order (capped at MAX_BACKFILL, always including the latest). */
function collectDueOccurrences(spec: ScheduleSpec, fromMs: number, toMs: number): Occurrence[] {
  if (toMs < fromMs) return [];
  const startKey = dateKey(zonedParts(fromMs, spec.timezone));
  const out: Occurrence[] = [];
  let date: LocalDate = zonedParts(toMs, spec.timezone);
  while (dateKey(date) >= startKey && out.length < MAX_BACKFILL) {
    if (spec.days.includes(isoWeekday(date))) {
      const candidate = occurrenceAt(spec, date);
      if (candidate.at <= toMs && candidate.at >= fromMs) {
        out.push(candidate);
      }
    }
    date = addDays(date, -1);
  }
  return out.reverse();
}

function normalizeAt(input: unknown) {
  if (typeof input !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input))
    throw Error("invalid schedule time");
  const [hh, mm] = input.split(":").map(Number);
  return { at: input, hour: hh, minute: mm };
}

function normalizeDays(input: unknown) {
  if (input === undefined) return [...ALL_DAYS];
  if (!Array.isArray(input) || !input.length || input.length > 7) throw Error("invalid schedule days");
  if (input.some((d) => !Number.isSafeInteger(d) || d < 1 || d > 7))
    throw Error("invalid schedule days");
  return [...new Set(input as number[])].sort((a, b) => a - b);
}

function normalizeCatchUp(input: unknown): CatchUp {
  if (input === undefined) return "once";
  if (input !== "once" && input !== "skip") throw Error("invalid catch-up policy");
  return input;
}

function normalizeContract(input: unknown): ScheduleContractBinding | undefined {
  if (input === undefined) return undefined;
  fields(input, ["org", "role", "prefix", "title"]);
  const c = input as ScheduleContractBinding;
  const out: ScheduleContractBinding = {
    org: name(c.org),
    role: name(c.role),
  };
  if (c.prefix !== undefined) out.prefix = name(c.prefix);
  if (c.title !== undefined) {
    if (typeof c.title !== "string" || !c.title.trim() || c.title.length > 512 || c.title.includes("\0"))
      throw Error("invalid contract title");
    out.title = c.title;
  }
  return out;
}

export function normalizeSchedule(s: Store, input: ScheduleInput): ScheduleSpec {
  fields(input, ["id", "agent", "timezone", "at", "days", "catchUp", "result", "contract"]);
  const id = name(input.id);
  const agent = name(input.agent);
  const timezone = validateTimezone(input.timezone);
  const { at, hour, minute } = normalizeAt(input.at);
  const days = normalizeDays(input.days);
  const catchUp = normalizeCatchUp(input.catchUp);
  const { grant } = principal(s, agent);
  const result = normalizeResult(grant, input.result);
  if (result.summary.length > 16000) throw Error("schedule summary too long");
  const contract = normalizeContract(input.contract);
  const spec: ScheduleSpec = { id, agent, timezone, at, hour, minute, days, catchUp, result };
  if (contract) spec.contract = contract;
  return spec;
}

function toRow(row: RawRow): ScheduleRow {
  const spec = JSON.parse(row.spec) as ScheduleSpec;
  return {
    ...spec,
    enabled: row.enabled === 1,
    nextAt: row.next_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function load(s: Store, id: string): RawRow | null {
  return s.one<RawRow>("SELECT * FROM schedules WHERE project=? AND id=?", s.project, name(id));
}

export function defineSchedule(s: Store, input: ScheduleInput, now = Date.now()): ScheduleRow {
  requireScheduleSchema(s);
  clockValue(now);
  const spec = normalizeSchedule(s, input);
  const serialized = JSON.stringify(spec);
  const existing = load(s, spec.id);
  if (existing) {
    if (existing.spec !== serialized) throw Error("schedule conflict");
    return toRow(existing);
  }
  const nextAt = nextOccurrenceAfter(spec, now).at;
  s.run(
    "INSERT INTO schedules(project,id,spec,enabled,next_at,created_at,updated_at) VALUES (?,?,?,1,?,?,?)",
    s.project,
    spec.id,
    serialized,
    nextAt,
    now,
    now,
  );
  s.record("schedule_define", spec.agent, spec.id, spec.at + " " + spec.timezone);
  return toRow(load(s, spec.id)!);
}

export function setScheduleEnabled(
  s: Store,
  id: string,
  enabled: boolean,
  now = Date.now(),
): ScheduleRow {
  requireScheduleSchema(s);
  clockValue(now);
  if (typeof enabled !== "boolean") throw Error("invalid schedule state");
  const row = load(s, id);
  if (!row) throw Error("unknown schedule");
  const spec = JSON.parse(row.spec) as ScheduleSpec;
  if ((row.enabled === 1) === enabled) return toRow(row);
  const nextAt = enabled ? nextOccurrenceAfter(spec, now).at : null;
  s.run(
    "UPDATE schedules SET enabled=?, next_at=?, updated_at=? WHERE project=? AND id=?",
    enabled ? 1 : 0,
    nextAt,
    now,
    s.project,
    spec.id,
  );
  s.record("schedule_control", spec.agent, spec.id, enabled ? "enabled" : "disabled");
  return toRow(load(s, spec.id)!);
}

export function removeSchedule(s: Store, id: string, now = Date.now()) {
  requireScheduleSchema(s);
  clockValue(now);
  const row = load(s, id);
  if (!row) return false;
  const spec = JSON.parse(row.spec) as ScheduleSpec;
  s.run("DELETE FROM schedules WHERE project=? AND id=?", s.project, spec.id);
  s.record("schedule_remove", spec.agent, spec.id, "");
  return true;
}

export function listSchedules(s: Store): ScheduleRow[] {
  requireScheduleSchema(s);
  return s
    .all<RawRow>("SELECT * FROM schedules WHERE project=? ORDER BY id", s.project)
    .map(toRow);
}

export function listFires(s: Store, scheduleId?: string): ScheduleFire[] {
  requireScheduleSchema(s);
  const rows = scheduleId
    ? s.all<RawFire>(
        "SELECT schedule,slot,scheduled_at,fired_at,fact,mode FROM schedule_fires WHERE project=? AND schedule=? ORDER BY scheduled_at,rowid",
        s.project,
        name(scheduleId),
      )
    : s.all<RawFire>(
        "SELECT schedule,slot,scheduled_at,fired_at,fact,mode FROM schedule_fires WHERE project=? ORDER BY scheduled_at,rowid",
        s.project,
      );
  return rows.map((r) => ({
    schedule: r.schedule,
    slot: r.slot,
    scheduledAt: r.scheduled_at,
    firedAt: r.fired_at,
    factId: r.fact,
    mode:
      r.mode === "catch_up"
        ? "catch_up"
        : r.mode === "skipped"
          ? "skipped"
          : "scheduled",
  }));
}

function renderTemplate(template: string, slot: string, scheduledAt: number, maxLen: number) {
  const rendered = template
    .replaceAll("{{date}}", slot)
    .replaceAll("{{scheduled_at}}", new Date(scheduledAt).toISOString());
  if (rendered.length > maxLen) throw Error("schedule text too long");
  return rendered;
}

function authorActive(s: Store, agent: string) {
  try {
    return principal(s, agent).mode === "active";
  } catch {
    return false;
  }
}

function advance(s: Store, spec: ScheduleSpec, nextAt: number, now: number) {
  s.run(
    "UPDATE schedules SET next_at=?, updated_at=? WHERE project=? AND id=?",
    nextAt,
    now,
    s.project,
    spec.id,
  );
}

function recordSkipped(s: Store, spec: ScheduleSpec, occ: Occurrence, now: number) {
  s.run(
    "INSERT OR IGNORE INTO schedule_fires(project,schedule,slot,scheduled_at,fired_at,fact,mode) VALUES (?,?,?,?,?,NULL,'skipped')",
    s.project,
    spec.id,
    occ.slot,
    occ.at,
    now,
  );
}

/**
 * Fire due persistent schedules once. When multiple slots were missed during downtime,
 * only the latest missed slot fires (mode="catch_up", recording original scheduled_at);
 * earlier missed slots are recorded in schedule_fires with mode="skipped" and no fact.
 */
class SkipError extends Error {}
class SavepointLostError extends Error {}

function failureReason(error: unknown): string {
  let detail: string;
  try {
    detail = error instanceof Error ? error.message : String(error);
  } catch {
    detail = "unknown error";
  }
  detail = detail.slice(0, 500);
  if (error instanceof SkipError) return detail;
  if (error instanceof ContractError && error.code === "STALE_GENERATION")
    return "stale generation: " + detail;
  return "unexpected error: " + detail;
}

/** Record a failed occurrence after rolling back that schedule's partial writes. */
function recordFailedSchedule(s: Store, row: RawRow, now: number, error: unknown) {
  let spec: ScheduleSpec | undefined;
  try {
    const parsed = JSON.parse(row.spec);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) spec = parsed as ScheduleSpec;
  } catch {
    // The raw row still identifies the schedule.
  }

  let due: Occurrence[] = [];
  let nextAt: number;
  try {
    if (!spec) throw Error("invalid stored schedule");
    if (row.next_at !== null) due = collectDueOccurrences(spec, row.next_at, now);
    nextAt = nextOccurrenceAfter(spec, now).at;
    if (!Number.isSafeInteger(nextAt) || nextAt <= now) throw Error("invalid next occurrence");
  } catch {
    // A corrupt stored definition cannot compute its calendar. Defer only this schedule.
    due = [];
    nextAt = now + 86_400_000;
  }
  if (!due.length) {
    const at = row.next_at !== null && row.next_at <= now ? row.next_at : now;
    due = [{ at, slot: "failed:" + at }];
  }
  for (const occ of due) {
    s.run(
      "INSERT OR IGNORE INTO schedule_fires(project,schedule,slot,scheduled_at,fired_at,fact,mode) VALUES (?,?,?,?,?,NULL,'skipped')",
      s.project,
      row.id,
      occ.slot,
      occ.at,
      now,
    );
  }
  // Keep the schedule enabled so a later appointment or transient recovery applies next time.
  s.run(
    "UPDATE schedules SET next_at=?, updated_at=? WHERE project=? AND id=?",
    nextAt,
    now,
    s.project,
    row.id,
  );
  const latest = due[due.length - 1];
  s.record(
    "schedule_skip",
    typeof spec?.agent === "string" ? spec.agent : null,
    row.id,
    JSON.stringify({
      slot: latest.slot,
      scheduledAt: latest.at,
      mode: "skipped",
      reason: failureReason(error),
      nextAt,
    }),
  );
}

function tickOneSchedule(
  s: Store,
  row: RawRow,
  now: number,
  fired: ScheduleFire[],
  getContracts?: () => ContractsV2,
) {
  // Do not touch or reparse a schedule before its next occurrence.
  if (row.next_at !== null && now < row.next_at) return;
  const spec = JSON.parse(row.spec) as ScheduleSpec;
  let nextAt = row.next_at;
  if (nextAt === null) {
    nextAt = nextOccurrenceAfter(spec, now).at;
    advance(s, spec, nextAt, now);
    return;
  }
  if (now < nextAt) return;

  const due = collectDueOccurrences(spec, nextAt, now);
  if (!due.length) {
    advance(s, spec, nextOccurrenceAfter(spec, now).at, now);
    return;
  }

  const latest = due[due.length - 1];
  const earlier = due.slice(0, -1);

  if (spec.catchUp === "skip" && now - latest.at > ON_TIME_GRACE_MS) {
    for (const occ of due) recordSkipped(s, spec, occ, now);
    advance(s, spec, nextOccurrenceAfter(spec, now).at, now);
    s.record("schedule_skip", spec.agent, spec.id, "missed");
    return;
  }

  if (!authorActive(s, spec.agent)) {
    for (const occ of due) recordSkipped(s, spec, occ, now);
    advance(s, spec, nextOccurrenceAfter(spec, now).at, now);
    s.record("schedule_skip", spec.agent, spec.id, "agent inactive");
    return;
  }

  // Record earlier missed occurrences as skipped (no fact emitted).
  for (const occ of earlier) recordSkipped(s, spec, occ, now);

  const exists = s.one(
    "SELECT 1 FROM schedule_fires WHERE project=? AND schedule=? AND slot=?",
    s.project,
    spec.id,
    latest.slot,
  );
  if (!exists) {
    const contracts = spec.contract ? getContracts?.() : undefined;
    if (spec.contract && !contracts) throw Error("contracts unavailable");
    let appt: ReturnType<ContractsV2["requireAgentCapability"]> | null = null;
    if (spec.contract) {
      try {
        appt = contracts!.requireAgentCapability(
          s.project,
          spec.contract.org,
          spec.agent,
          "dispatch",
        );
      } catch (error) {
        if (
          error instanceof ContractError &&
          (error.code === "STALE_GENERATION" || error.code === "FORBIDDEN")
        ) {
          const reason =
            error.code === "STALE_GENERATION"
              ? "dispatch appointment revoked"
              : "dispatch appointment missing";
          throw new SkipError(reason + ": " + error.message);
        }
        throw error;
      }
    }

    const summary = renderTemplate(spec.result.summary, latest.slot, latest.at, 16384);
    const result: Result = { ...spec.result, summary };
    const fact = append(s, spec.agent, result, "schedule:" + spec.id + ":" + latest.slot);

    if (spec.contract && contracts && appt) {
      const key = contractKey(spec.contract.prefix ?? "schedule", spec.id, latest.slot);
      const title = spec.contract.title
        ? renderTemplate(spec.contract.title, latest.slot, latest.at, 512)
        : summary.slice(0, 512);
      contracts.dispatch({
        v: 2,
        project: s.project,
        org: spec.contract.org,
        actor: { agent: spec.agent, role: appt.role, generation: appt.generation },
        action: key,
        task: key,
        title,
        role: spec.contract.role,
        workflow: fact.workflow,
        event: fact.id,
      });
    }

    const mode: ScheduleFire["mode"] =
      now - latest.at <= ON_TIME_GRACE_MS ? "scheduled" : "catch_up";
    s.run(
      "INSERT INTO schedule_fires(project,schedule,slot,scheduled_at,fired_at,fact,mode) VALUES (?,?,?,?,?,?,?)",
      s.project,
      spec.id,
      latest.slot,
      latest.at,
      now,
      fact.id,
      mode,
    );
    s.record("schedule", spec.agent, fact.id, spec.id + ":" + latest.slot + ":" + mode);
    fired.push({
      schedule: spec.id,
      slot: latest.slot,
      scheduledAt: latest.at,
      firedAt: now,
      factId: fact.id,
      mode,
    });
  }

  advance(s, spec, nextOccurrenceAfter(spec, now).at, now);
}

/** Each schedule has its own savepoint: a failure skips only that schedule's occurrence. */
export function tickSchedules(
  s: Store,
  now = Date.now(),
  getContracts?: () => ContractsV2,
): ScheduleFire[] {
  requireScheduleSchema(s);
  clockValue(now);
  const rows = s.all<RawRow>(
    "SELECT * FROM schedules WHERE project=? AND enabled=1 ORDER BY id",
    s.project,
  );
  const db = s.database();
  const fired: ScheduleFire[] = [];

  const isolated = (fn: () => void) => {
    db.exec("SAVEPOINT schedule_tick");
    try {
      fn();
      db.exec("RELEASE SAVEPOINT schedule_tick");
    } catch (error) {
      try {
        db.exec("ROLLBACK TO SAVEPOINT schedule_tick");
        db.exec("RELEASE SAVEPOINT schedule_tick");
      } catch {
        throw new SavepointLostError(failureReason(error));
      }
      throw error;
    }
  };

  for (const row of rows) {
    const local: ScheduleFire[] = [];
    try {
      isolated(() => tickOneSchedule(s, row, now, local, getContracts));
      fired.push(...local);
    } catch (error) {
      if (error instanceof SavepointLostError) throw error;
      try {
        isolated(() => recordFailedSchedule(s, row, now, error));
      } catch (recoveryError) {
        if (recoveryError instanceof SavepointLostError) throw recoveryError;
        console.error(
          "schedule failure could not be recorded (" + row.id + "): " + failureReason(recoveryError),
        );
      }
    }
  }
  return fired;
}
