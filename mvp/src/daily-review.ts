import { Database } from "bun:sqlite";
import { chmodSync, closeSync, constants, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, type Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Board } from "./board";
import { name } from "./contracts";
import { ContractError } from "./contracts-v2";
import { CostLedger, costLedgerPath } from "./cost";
import { OwnerControl } from "./owner-control";
import { deterministicShortGoalId } from "./proactive-review";
import { localToUtc, zonedParts } from "./schedule";
import { openReadOnlyDatabase } from "./sqlite-readonly";
import { BOARD_RECRUITMENT_SCHEMA_VERSION, migrationCommand } from "./storage";

export const DAILY_REVIEW_MIN_SCHEMA_VERSION = BOARD_RECRUITMENT_SCHEMA_VERSION;
export const DEFAULT_SUPERVISION_BUSY_TIMEOUT_MS = 200;
export const DEFAULT_SUPERVISION_TICK_BUDGET_MS = 1000;
export const DEFAULT_SUPERVISION_TICK_MAX_PROJECTS = 5;
export const SUPERVISION_DB_FILENAME = "supervision.sqlite";

export type OpenItemState = "open" | "acknowledged" | "resolved";
export type OpenItemKind =
  | "short_goal"
  | "dead_job"
  | "join_wait"
  | "pending_approval"
  | "inspection_risk"
  | "commitment";

export type ReportMode = "on_time" | "catch_up" | "manual";
export type SectionStatus = "ok" | "unverified";

export interface EvidenceRef {
  store: string;
  table: string;
  id?: string;
  hash?: string;
  note?: string;
}

export interface ReportSection {
  status: SectionStatus;
  data?: unknown;
  evidence: EvidenceRef[];
  reason?: string;
}

export interface DailyReportContent {
  fundsInventory: ReportSection;
  pnl: ReportSection;
  modelCost: ReportSection;
  risks: ReportSection;
  pendingApprovals: ReportSection;
  nextDayActions: ReportSection;
}

export interface OpenItemRecord {
  id: string;
  project: string;
  kind: OpenItemKind;
  subject: string;
  sourceRef: string;
  responsibleRole: string;
  responsibleAgent: string | null;
  deadline: number;
  nextCheckAt: number;
  escalateTo: string;
  state: OpenItemState;
  acknowledgedBy: string | null;
  acknowledgedAt: number | null;
  resolvedBy: string | null;
  resolvedAt: number | null;
  evidence: EvidenceRef[];
  /** Source-side start time used as the activity-window origin (not open_items.created_at). */
  sourceStartedAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface EscalationRecord {
  id: string;
  project: string;
  itemId: string;
  level: number;
  target: string;
  reason: string;
  acknowledgedPending: boolean;
  at: number;
}

export interface DailyReportRecord {
  id: string;
  project: string;
  businessDate: string;
  scheduleId: string | null;
  slot: string | null;
  plannedAt: number | null;
  mode: ReportMode;
  content: DailyReportContent;
  generatedAt: number;
  generatedBy: string;
}

export interface ReportSkipRecord {
  project: string;
  businessDate: string;
  scheduleId: string;
  slot: string;
  plannedAt: number;
  reason: string;
  at: number;
}

export interface ReportReceiptRecord {
  id: string;
  project: string;
  reportId: string;
  recipient: string;
  confirmedAt: number;
  confirmedBy: string;
}

export type TrailSectionStatus = "ok" | "unverified";

export interface LossTrailSection<T = unknown> {
  status: TrailSectionStatus;
  data: T | null;
  evidence: EvidenceRef[];
  reason?: string;
}

export interface LossTrail {
  action: string;
  org: string;
  valuation: LossTrailSection;
  approval: LossTrailSection;
  execution: LossTrailSection;
  review: LossTrailSection;
}

export interface DailyReviewOptions {
  now?: () => number;
  busyTimeoutMs?: number;
  ownerControlDbPath?: string;
  goalsDbPath?: string;
  reviewsDbPath?: string;
  costDbPath?: string;
  hostEventTopic?: string;
  /** Join-wait timeout mirrored from supervision.alerts(waitMs); default 300_000. */
  joinWaitMs?: number;
  /** Timezone for business-day boundaries (next-day actions). Default Asia/Shanghai. */
  reportTimezone?: string;
}

export interface TickOptions {
  busyTimeoutMs?: number;
  budgetMs?: number;
  maxProjects?: number;
  wallNow?: () => number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS open_items (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  responsible_role TEXT NOT NULL,
  responsible_agent TEXT,
  deadline INTEGER NOT NULL,
  next_check_at INTEGER NOT NULL,
  escalate_to TEXT NOT NULL,
  state TEXT NOT NULL,
  acknowledged_by TEXT,
  acknowledged_at INTEGER,
  resolved_by TEXT,
  resolved_at INTEGER,
  evidence TEXT NOT NULL,
  source_started_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS open_items_source
  ON open_items(project, kind, source_ref);
CREATE INDEX IF NOT EXISTS open_items_check
  ON open_items(project, next_check_at, state);

CREATE TABLE IF NOT EXISTS escalations (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  item_id TEXT NOT NULL,
  level INTEGER NOT NULL,
  target TEXT NOT NULL,
  reason TEXT NOT NULL,
  acknowledged_pending INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL,
  UNIQUE(item_id, level)
);

CREATE TABLE IF NOT EXISTS daily_reports (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  business_date TEXT NOT NULL,
  schedule_id TEXT,
  slot TEXT,
  planned_at INTEGER,
  mode TEXT NOT NULL,
  content TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  generated_by TEXT NOT NULL,
  UNIQUE(project, business_date)
);

CREATE TABLE IF NOT EXISTS report_skips (
  project TEXT NOT NULL,
  business_date TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  planned_at INTEGER NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY(project, business_date, schedule_id)
);

CREATE TABLE IF NOT EXISTS report_receipts (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  report_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  confirmed_at INTEGER NOT NULL,
  confirmed_by TEXT NOT NULL,
  UNIQUE(report_id, recipient)
);

CREATE TABLE IF NOT EXISTS processed_report_fires (
  project TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  report_id TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY(project, schedule_id, slot)
);
CREATE TABLE IF NOT EXISTS tick_rotation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_project TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

function nonEmpty(v: string, label: string, max = 2000): string {
  if (typeof v !== "string" || !v.trim() || v.length > max || v.includes("\0")) {
    throw new ContractError("INVALID_CONTRACT", "invalid " + label);
  }
  return v.trim();
}

function unverified(reason: string, evidence: EvidenceRef[] = []): ReportSection {
  return { status: "unverified", reason, evidence };
}

function okSection(data: unknown, evidence: EvidenceRef[]): ReportSection {
  return { status: "ok", data, evidence };
}

function businessDateOf(ms: number, timeZone: string): string {
  const p = zonedParts(ms, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return pad(p.year) + "-" + pad(p.month) + "-" + pad(p.day);
}

function isBusyError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|busy/i.test(text);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function supervisionDbPath(boardPath: string): string {
  if (boardPath === ":memory:" || boardPath === "") return ":memory:";
  return join(dirname(resolve(boardPath)), SUPERVISION_DB_FILENAME);
}

function toOpenItem(row: Record<string, unknown>): OpenItemRecord {
  return {
    id: row.id as string,
    project: row.project as string,
    kind: row.kind as OpenItemKind,
    subject: row.subject as string,
    sourceRef: row.source_ref as string,
    responsibleRole: row.responsible_role as string,
    responsibleAgent: (row.responsible_agent as string | null) ?? null,
    deadline: row.deadline as number,
    nextCheckAt: row.next_check_at as number,
    escalateTo: row.escalate_to as string,
    state: row.state as OpenItemState,
    acknowledgedBy: (row.acknowledged_by as string | null) ?? null,
    acknowledgedAt: (row.acknowledged_at as number | null) ?? null,
    resolvedBy: (row.resolved_by as string | null) ?? null,
    resolvedAt: (row.resolved_at as number | null) ?? null,
    evidence: JSON.parse(row.evidence as string) as EvidenceRef[],
    sourceStartedAt: (row.source_started_at as number | null) ?? (row.created_at as number),
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}


/** Per-tick wall-clock budget shared across items/reports inside one project. */
export class TickBudget {
  constructor(
    readonly startedAt: number,
    readonly budgetMs: number,
    private readonly wallNow: () => number = () => performance.now(),
  ) {}
  remaining(): number {
    return this.budgetMs - (this.wallNow() - this.startedAt);
  }
  exhausted(): boolean {
    return this.remaining() <= 0;
  }
  /** Call before processing one item/report unit. */
  consume(): boolean {
    return !this.exhausted();
  }
}

function supervisionLstat(path: string): Stats | null {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      throw new ContractError("FORBIDDEN", "refusing to open supervision database through symbolic link: " + path);
    }
    return st;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Prepare a private supervision database without following links or changing existing directories. */
function prepareSupervisionFile(path: string): void {
  supervisionLstat(path);
  const missing: string[] = [];
  let dir = dirname(resolve(path));
  while (true) {
    try {
      lstatSync(dir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.push(dir);
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  for (const d of missing.reverse()) {
    try {
      mkdirSync(d, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    chmodSync(d, 0o700);
  }
  let st = supervisionLstat(path);
  if (!st) {
    try {
      const fd = openSync(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      st = supervisionLstat(path);
      if (!st) throw error;
    }
  }
  // Tighten broader permissions; leave an existing file that is already stricter unchanged.
  if (st.isFile() && ((st.mode & 0o7777) & ~0o600) !== 0) {
    supervisionLstat(path);
    chmodSync(path, 0o600);
  }
}

export class DailyReview {
  private db: Database;
  private readonly clock: () => number;
  private readonly busyTimeoutMs: number;
  private readonly ownerControlDbPath: string;
  private readonly goalsDbPath: string;
  private readonly reviewsDbPath: string;
  private readonly costDbPath: string | null;
  private readonly hostEventTopic: string;
  private readonly joinWaitMs: number;
  private readonly reportTimezone: string;

  constructor(
    private readonly board: Board,
    readonly dbPath: string,
    options: DailyReviewOptions = {},
  ) {
    if (board.schemaVersion < DAILY_REVIEW_MIN_SCHEMA_VERSION) {
      throw new ContractError(
        "SCHEMA_UPGRADE_REQUIRED",
        "daily review requires board schema v" +
          DAILY_REVIEW_MIN_SCHEMA_VERSION +
          " (current schema v" +
          board.schemaVersion +
          "); stop writers and run: " +
          migrationCommand(board.storeHandle().path),
      );
    }
    if (dbPath === ":memory:") {
      this.db = new Database(":memory:", { create: true, strict: true });
    } else {
      prepareSupervisionFile(dbPath);
      supervisionLstat(dbPath);
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const sidecar = dbPath + suffix;
        const st = supervisionLstat(sidecar);
        if (st && st.isFile() && ((st.mode & 0o7777) & ~0o600) !== 0) {
          chmodSync(sidecar, 0o600);
        }
      }
      this.db = new Database(dbPath, { create: true, strict: true });
    }
    this.busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_SUPERVISION_BUSY_TIMEOUT_MS;
    this.db.exec("PRAGMA busy_timeout=" + this.busyTimeoutMs);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
    this.db.exec(SCHEMA);
    this.ensureOpenItemSourceStartedColumn();
    this.clock = options.now ?? (() => Date.now());
    const boardPath = board.storeHandle().path;
    const dir = boardPath === ":memory:" || boardPath === "" ? "." : dirname(resolve(boardPath));
    this.ownerControlDbPath = resolve(
      options.ownerControlDbPath ?? join(dir, "owner-control.sqlite"),
    );
    this.goalsDbPath = resolve(options.goalsDbPath ?? join(dir, "goals.sqlite"));
    this.reviewsDbPath = resolve(options.reviewsDbPath ?? join(dir, "reviews.sqlite"));
    this.costDbPath =
      options.costDbPath !== undefined
        ? options.costDbPath
        : boardPath === ":memory:" || boardPath === ""
          ? null
          : costLedgerPath(boardPath);
    this.hostEventTopic = options.hostEventTopic ?? "alerts";
    this.joinWaitMs = options.joinWaitMs ?? 300_000;
    this.reportTimezone = options.reportTimezone ?? "Asia/Shanghai";
  }

  close(): void {
    this.db.close();
  }

  resolveBoss(): { boss: string | null; reason: string } {
    try {
      const hosts = new Set(this.board.contracts.projectHosts().map((o) => o.host));
      if (hosts.size === 1) return { boss: [...hosts][0]!, reason: "" };
      return {
        boss: null,
        reason: hosts.size === 0 ? "no_project_host" : "project_host_ambiguous",
      };
    } catch (error) {
      return { boss: null, reason: messageOf(error) };
    }
  }

  /** Manager agents that are appointed, not revoked, and agent mode is active (not paused). */
  listActiveManagers(): { org: string; role: string; agent: string }[] {
    const out: { org: string; role: string; agent: string }[] = [];
    const hosts = this.board.contracts.projectHosts();
    const modes = new Map(
      this.board.status().agents.map((a: { agent: string; mode: string }) => [a.agent, a.mode]),
    );
    for (const { org } of hosts) {
      for (const appt of this.board.contracts.listAppointments(this.board.project, org)) {
        if (appt.revokedAt !== null) continue;
        if (appt.role !== "manager") continue;
        const mode = modes.get(appt.agent) ?? "offline";
        if (mode !== "active") continue;
        out.push({ org, role: appt.role, agent: appt.agent });
      }
    }
    return out;
  }

  /** Activity within [from, to] for an agent: authored events, claims, audit, approvals. */
  agentHadActivity(agent: string, from: number, to: number): boolean {
    const store = this.board.storeHandle();
    const event = store.one(
      `SELECT 1 FROM events WHERE project=? AND author=? AND json_extract(fact,'$.createdAt')>=? AND json_extract(fact,'$.createdAt')<=? LIMIT 1`,
      this.board.project,
      agent,
      from,
      to,
    );
    if (event) return true;
    const claim = store.one(
      `SELECT 1 FROM audit_log WHERE project=? AND agent=? AND action IN ('claim','complete','fail','reply','publish') AND at>=? AND at<=? LIMIT 1`,
      this.board.project,
      agent,
      from,
      to,
    );
    if (claim) return true;
    if (existsSync(this.ownerControlDbPath)) {
      try {
        const db = openReadOnlyDatabase(this.ownerControlDbPath, { strict: true });
        try {
          db.exec("PRAGMA busy_timeout=" + this.busyTimeoutMs);
          const row = db
            .query(
              `SELECT 1 FROM purchase_authorizations
               WHERE project=? AND (applicant=? OR approver=? OR consumed_by=?)
                 AND ((decided_at IS NOT NULL AND decided_at>=? AND decided_at<=?)
                   OR (created_at>=? AND created_at<=?)
                   OR (consumed_at IS NOT NULL AND consumed_at>=? AND consumed_at<=?))
               LIMIT 1`,
            )
            .get(
              this.board.project,
              agent,
              agent,
              agent,
              from,
              to,
              from,
              to,
              from,
              to,
            );
          if (row) return true;
        } finally {
          db.close();
        }
      } catch {
        // owner-control unreadable: treat as no observed activity there
      }
    }
    return false;
  }

  managerAbsentForItem(item: OpenItemRecord): { absent: boolean; reason: string } {
    const managers = this.listActiveManagers();
    if (managers.length === 0) {
      return { absent: true, reason: "no_active_manager" };
    }
    // Activity window ends at the item deadline; activity after the deadline does not count.
    // If the deadline is still in the future, the window ends at now.
    const now = this.clock();
    const windowEnd = Math.min(item.deadline, now);
    // Window starts at the source event time (goal GOPEN / source created_at), not open_items write time.
    const windowStart = Math.min(item.sourceStartedAt, windowEnd);
    const active = managers.some((m) => this.agentHadActivity(m.agent, windowStart, windowEnd));
    if (!active) return { absent: true, reason: "manager_inactive_in_window" };
    return { absent: false, reason: "" };
  }

  upsertOpenItem(input: {
    kind: OpenItemKind;
    subject: string;
    sourceRef: string;
    responsibleRole: string;
    responsibleAgent?: string | null;
    deadline: number;
    nextCheckAt?: number;
    escalateTo?: string;
    evidence?: EvidenceRef[];
    /** Sync path: never move an unresolved item's next_check_at earlier. */
    keepLaterNextCheck?: boolean;
    /** Origin time from the source record (goal GOPEN, approval created_at, ...). */
    sourceStartedAt?: number;
  }): OpenItemRecord {
    const now = this.clock();
    const sourceRef = nonEmpty(input.sourceRef, "sourceRef", 512);
    const existing = this.db
      .query<Record<string, unknown>, [string, string, string]>(
        "SELECT * FROM open_items WHERE project=? AND kind=? AND source_ref=?",
      )
      .get(this.board.project, input.kind, sourceRef);
    if (existing) {
      if ((existing.state as string) === "resolved") return toOpenItem(existing);
      const incomingCheck = input.nextCheckAt ?? input.deadline;
      const storedCheck = existing.next_check_at as number;
      // Sync must not pull an unresolved item's next check earlier (escalation postpones it by 1h).
      const nextCheckAt = input.keepLaterNextCheck ? Math.max(storedCheck, incomingCheck) : incomingCheck;
      this.db
        .query(
          `UPDATE open_items SET subject=?, responsible_role=?, responsible_agent=?,
            deadline=?, next_check_at=?, escalate_to=?, evidence=?, source_started_at=?, updated_at=?
           WHERE id=?`,
        )
        .run(
          nonEmpty(input.subject, "subject", 2000),
          nonEmpty(input.responsibleRole, "responsibleRole", 64),
          input.responsibleAgent ?? null,
          input.deadline,
          nextCheckAt,
          input.escalateTo ?? (existing.escalate_to as string),
          JSON.stringify((input.evidence ?? JSON.parse(existing.evidence as string)) as EvidenceRef[]),
          (existing.source_started_at as number) || (existing.created_at as number),
          now,
          existing.id as string,
        );
      return this.getOpenItem(existing.id as string)!;
    }
    const { boss } = this.resolveBoss();
    const id = "item-" + crypto.randomUUID();
    this.db
      .query(
        `INSERT INTO open_items(
          id,project,kind,subject,source_ref,responsible_role,responsible_agent,
          deadline,next_check_at,escalate_to,state,acknowledged_by,acknowledged_at,
          resolved_by,resolved_at,evidence,source_started_at,created_at,updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?, 'open', NULL, NULL, NULL, NULL, ?,?,?,?)`,
      )
      .run(
        id,
        this.board.project,
        input.kind,
        nonEmpty(input.subject, "subject", 2000),
        sourceRef,
        nonEmpty(input.responsibleRole, "responsibleRole", 64),
        input.responsibleAgent ?? null,
        input.deadline,
        input.nextCheckAt ?? input.deadline,
        input.escalateTo ?? boss ?? "unresolved",
        JSON.stringify(input.evidence ?? []),
        input.sourceStartedAt ?? now,
        now,
        now,
      );
    return this.getOpenItem(id)!;
  }

  getOpenItem(id: string): OpenItemRecord | null {
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM open_items WHERE project=? AND id=?",
      )
      .get(this.board.project, name(id));
    return row ? toOpenItem(row) : null;
  }

  listOpenItems(filter?: { state?: OpenItemState }): OpenItemRecord[] {
    let rows = this.db
      .query<Record<string, unknown>, [string]>(
        "SELECT * FROM open_items WHERE project=? ORDER BY created_at ASC, id ASC",
      )
      .all(this.board.project)
      .map(toOpenItem);
    if (filter?.state) rows = rows.filter((r) => r.state === filter.state);
    return rows;
  }

  acknowledgeItem(actorInput: string, itemIdInput: string): OpenItemRecord {
    const actor = name(actorInput);
    const item = this.getOpenItem(itemIdInput);
    if (!item) throw new ContractError("STATE_CONFLICT", "unknown open item");
    const { boss } = this.resolveBoss();
    // Use the escalation history: source synchronization may reset open_items.escalate_to.
    const latest = this.db
      .query<{ target: string }, [string, string]>(
        "SELECT target FROM escalations WHERE project=? AND item_id=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(this.board.project, item.id);
    const currentTarget = latest && latest.target !== "unresolved" ? latest.target : null;
    const allowed =
      (item.responsibleAgent !== null && actor === item.responsibleAgent) ||
      (currentTarget !== null && actor === currentTarget) ||
      (boss !== null && actor === boss);
    if (!allowed) {
      this.audit("supervision.acknowledge_denied", actor, item.id, {
        reason: "FORBIDDEN",
        state: item.state,
        responsibleAgent: item.responsibleAgent,
        currentEscalationTarget: currentTarget,
      });
      throw new ContractError("FORBIDDEN", "actor cannot acknowledge open item");
    }
    if (item.state === "resolved") {
      throw new ContractError("STATE_CONFLICT", "resolved item cannot be acknowledged");
    }
    const now = this.clock();
    this.db
      .query(
        `UPDATE open_items SET state='acknowledged', acknowledged_by=?, acknowledged_at=?, updated_at=?
         WHERE id=? AND project=?`,
      )
      .run(actor, now, now, item.id, this.board.project);
    this.audit("supervision.acknowledged", actor, item.id, {
      previous: item.state,
    });
    return this.getOpenItem(item.id)!;
  }

  resolveItem(actorInput: string, itemIdInput: string): OpenItemRecord {
    const actor = name(actorInput);
    const item = this.getOpenItem(itemIdInput);
    if (!item) throw new ContractError("STATE_CONFLICT", "unknown open item");
    const { boss } = this.resolveBoss();
    const managers = this.listActiveManagers().map((m) => m.agent);
    if (actor !== boss && !managers.includes(actor) && actor !== item.responsibleAgent) {
      throw new ContractError("FORBIDDEN", "actor cannot resolve open item");
    }
    const now = this.clock();
    this.db
      .query(
        `UPDATE open_items SET state='resolved', resolved_by=?, resolved_at=?, updated_at=?
         WHERE id=? AND project=?`,
      )
      .run(actor, now, now, item.id, this.board.project);
    this.audit("supervision.resolved", actor, item.id, { previous: item.state });
    return this.getOpenItem(item.id)!;
  }

  listEscalations(itemId?: string): EscalationRecord[] {
    const rows = itemId
      ? this.db
          .query<Record<string, unknown>, [string, string]>(
            "SELECT * FROM escalations WHERE project=? AND item_id=? ORDER BY level ASC, at ASC",
          )
          .all(this.board.project, name(itemId))
      : this.db
          .query<Record<string, unknown>, [string]>(
            "SELECT * FROM escalations WHERE project=? ORDER BY at ASC, id ASC",
          )
          .all(this.board.project);
    return rows.map((r) => ({
      id: r.id as string,
      project: r.project as string,
      itemId: r.item_id as string,
      level: r.level as number,
      target: r.target as string,
      reason: r.reason as string,
      acknowledgedPending: !!(r.acknowledged_pending as number),
      at: r.at as number,
    }));
  }

  private ensureOpenItemSourceStartedColumn(): void {
    const cols = this.db.query<{ name: string }, []>("PRAGMA table_info(open_items)").all();
    if (!cols.some((c) => c.name === "source_started_at")) {
      this.db.exec(
        "ALTER TABLE open_items ADD COLUMN source_started_at INTEGER NOT NULL DEFAULT 0",
      );
      this.db.exec("UPDATE open_items SET source_started_at = created_at WHERE source_started_at = 0");
    }
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS tick_rotation (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        next_project TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
  }

  private markItemResolvedFromSource(itemId: string, reason: string, subjectSuffix = ""): void {
    const now = this.clock();
    const row = this.getOpenItem(itemId);
    if (!row || row.state === "resolved") return;
    const subject =
      subjectSuffix && !row.subject.includes(subjectSuffix.trim())
        ? row.subject + subjectSuffix
        : row.subject;
    this.db
      .query(
        `UPDATE open_items SET state='resolved', subject=?, resolved_by=?, resolved_at=?, updated_at=?
         WHERE id=? AND project=? AND state!='resolved'`,
      )
      .run(subject, "daily-review", now, now, itemId, this.board.project);
    this.audit("supervision.resolved", "daily-review", itemId, { reason, via: "source" });
  }

  /**
   * Project timezone used by daily reports: the timezone of the project's daily-report
   * schedule. If there is no such schedule, fall back to reportTimezone (option, default Asia/Shanghai).
   */
  projectTimezone(): string {
    try {
      const rows = this.board.schedules();
      const report = rows.find((row) => this.isDailyReportSchedule(row.id, row.result?.type));
      if (report?.timezone) return report.timezone;
    } catch {
      // schedules unavailable
    }
    return this.reportTimezone;
  }

  /** Read goals and their GOPEN creation time without writing the goals database. */
  private readGoalsReadOnly(): {
    id: string;
    state: string;
    deadline: number;
    objective: string;
    creator: string;
    createdAt: number | null;
  }[] {
    const db = openReadOnlyDatabase(this.goalsDbPath, { strict: true });
    try {
      db.exec("PRAGMA busy_timeout=" + this.busyTimeoutMs);
      const hasGoals = db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goals'")
        .get();
      if (!hasGoals) return [];
      const created = new Map<string, number>();
      const hasCommands = db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goal_commands'")
        .get();
      if (hasCommands) {
        const cmds = db
          .query<{ command: string; at: number }, []>("SELECT command,at FROM goal_commands")
          .all();
        for (const c of cmds) {
          const parts = c.command.trim().split(/\s+/);
          if (parts[0]?.toUpperCase() !== "GOPEN" || !parts[1]) continue;
          const prev = created.get(parts[1]);
          if (prev === undefined || c.at < prev) created.set(parts[1], c.at);
        }
      }
      const rows = db
        .query<{ id: string; data: string }, []>("SELECT id,data FROM goals ORDER BY id")
        .all();
      return rows.map((row) => {
        const g = JSON.parse(row.data) as {
          id: string;
          state: string;
          deadline: number;
          objective: string;
          creator: string;
        };
        const id = g.id ?? row.id;
        return {
          id,
          state: g.state,
          deadline: g.deadline,
          objective: g.objective,
          creator: g.creator,
          createdAt: created.get(id) ?? null,
        };
      });
    } finally {
      db.close();
    }
  }

  /** GOPEN creation time per goal id, read-only. Empty when goals.sqlite is missing or unreadable. */
  private readGoalCreatedAtReadOnly(): Map<string, number> {
    const out = new Map<string, number>();
    if (!existsSync(this.goalsDbPath)) return out;
    try {
      for (const g of this.readGoalsReadOnly()) {
        if (g.createdAt !== null) out.set(g.id, g.createdAt);
      }
    } catch {
      // goals unreadable: caller falls back
    }
    return out;
  }

  /**
   * Legacy inspection items used source_ref "issue:" + issue_key (no occurrence).
   * Returns false when the current round must not be registered.
   * - unresolved legacy item: adopt it into the current round's ref (same row, keeps state/acks).
   * - resolved legacy item: it belongs to the current round if it was resolved at or after this
   *   round's discovery time; then the round stays resolved.
   *   If it was resolved before this round was discovered, it belongs to an earlier round and the
   *   current round is registered as a new item.
   *   If the discovery time is unknown, the current round is also registered as a new item.
   */
  private adoptLegacyInspectionItem(
    issueKey: string,
    occurrence: number,
    sourceRef: string,
    discoveredAt: number | null,
  ): boolean | "unknown" {
    const find = (ref: string) =>
      this.db
        .query<Record<string, unknown>, [string, string]>(
          "SELECT * FROM open_items WHERE project=? AND kind='inspection_risk' AND source_ref=?",
        )
        .get(this.board.project, ref);
    if (find(sourceRef)) return true;
    const legacy = find("issue:" + issueKey);
    if (!legacy) return true;
    if ((legacy.state as string) !== "resolved") {
      this.db
        .query("UPDATE open_items SET source_ref=? WHERE id=? AND project=?")
        .run(sourceRef, legacy.id as string, this.board.project);
      this.audit("supervision.inspection_ref_migrated", "daily-review", legacy.id as string, {
        from: "issue:" + issueKey,
        to: sourceRef,
        occurrence,
      });
      return true;
    }
    const resolvedAt = (legacy.resolved_at as number | null) ?? (legacy.updated_at as number);
    if (discoveredAt === null) return "unknown";
    if (resolvedAt >= discoveredAt) return false;
    return true;
  }

  /** Pull open items from board/goals/owner-control/reviews sources (read-only). */
  syncOpenItemsFromSources(budget?: TickBudget): OpenItemRecord[] {
    const created: OpenItemRecord[] = [];
    const now = this.clock();
    const { boss } = this.resolveBoss();
    const managers = this.listActiveManagers();
    const managerAgent = managers[0]?.agent ?? null;
    const managerRole = managers[0]?.role ?? "manager";
    const store = this.board.storeHandle();

    const push = (item: OpenItemRecord | null) => {
      if (item) created.push(item);
    };
    const withinBudget = () => !budget || !budget.exhausted();

    // Close join-wait and dead-job items whose source condition has cleared, including acknowledged ones.
    for (const item of this.listOpenItems()) {
      if (!withinBudget()) break;
      if (item.state === "resolved") continue;
      let cleared = false;
      if (item.kind === "dead_job" && item.sourceRef.startsWith("dead:")) {
        const job = store.one<{ state: string }>(
          "SELECT state FROM jobs WHERE project=? AND id=?",
          this.board.project,
          item.sourceRef.slice("dead:".length),
        );
        cleared = !!job && job.state !== "dead";
      } else if (item.kind === "join_wait" && item.sourceRef.startsWith("join:")) {
        const rest = item.sourceRef.slice("join:".length);
        const sep = rest.indexOf(":");
        if (sep > 0) {
          const ruleId = rest.slice(0, sep);
          const workflow = rest.slice(sep + 1);
          const rule = store.one<{ through_seq: number | null; n: number; total: number }>(
            `SELECT r.through_seq,
                    (SELECT count(*) FROM arrivals a WHERE a.rule=r.id AND a.workflow=?) n,
                    json_array_length(r.spec,'$.all') total
             FROM rules r WHERE r.project=? AND CAST(r.id AS TEXT)=?`,
            workflow,
            this.board.project,
            ruleId,
          );
          cleared = !!rule && (rule.through_seq !== null || rule.n >= rule.total);
        }
      }
      if (cleared) {
        budget?.consume();
        this.markItemResolvedFromSource(item.id, "source_cleared");
      }
    }

    // Dead jobs
    if (withinBudget()) {
      for (const job of store.all<{ id: string; agent: string; reason: string }>(
        "SELECT id,agent,reason FROM jobs WHERE project=? AND state='dead'",
        this.board.project,
      )) {
        if (!withinBudget()) break;
        budget?.consume();
        push(
          this.upsertOpenItem({
            kind: "dead_job",
            subject: "死信任务 " + job.id + " " + job.agent + " " + job.reason,
            sourceRef: "dead:" + job.id,
            responsibleRole: managerRole,
            responsibleAgent: managerAgent,
            deadline: now,
            nextCheckAt: now,
            escalateTo: boss ?? "unresolved",
            evidence: [{ store: "board", table: "jobs", id: job.id }],
            keepLaterNextCheck: true,
          }),
        );
      }
    }

    // Join-wait timeouts: read-only reuse of supervision.alerts() SELECT (no notices write).
    if (withinBudget()) {
      const waitMs = this.joinWaitMs;
      const rows = store.all<{
        id: number;
        workflow: string;
        agent: string;
        name: string;
        n: number;
        total: number;
        wait_started: number;
        last_arrival: number;
      }>(
        `
   SELECT r.id,r.name,r.agent,a.workflow,count(*) n,json_array_length(r.spec,'$.all') total,
          min(json_extract(e.fact,'$.createdAt')) wait_started,
          max(json_extract(e.fact,'$.createdAt')) last_arrival
   FROM arrivals a JOIN rules r ON r.id=a.rule JOIN events e ON e.id=a.event
   WHERE r.project=? AND r.through_seq IS NULL GROUP BY r.id,a.workflow
   HAVING count(*) < json_array_length(r.spec,'$.all') AND max(json_extract(e.fact,'$.createdAt'))<=?`,
        this.board.project,
        now - waitMs,
      );
      for (const j of rows) {
        if (!withinBudget()) break;
        budget?.consume();
        const sourceRef = "join:" + j.id + ":" + j.workflow;
        const waitStarted = Number(j.wait_started);
        const deadline = Number(j.last_arrival) + waitMs;
        push(
          this.upsertOpenItem({
            kind: "join_wait",
            subject:
              "依赖等待超时 " + j.agent + " " + j.name + " " + j.workflow + " " + j.n + "/" + j.total,
            sourceRef,
            responsibleRole: managerRole,
            responsibleAgent: managerAgent ?? j.agent,
            deadline,
            nextCheckAt: now,
            escalateTo: boss ?? "unresolved",
            evidence: [
              {
                store: "board",
                table: "arrivals",
                id: String(j.id),
                note: j.workflow + ";wait_started=" + waitStarted,
              },
            ],
            sourceStartedAt: waitStarted,
            keepLaterNextCheck: true,
          }),
        );
      }
    }

    // Goals: overdue unfinished goals (ACTIVE/BLOCKED/BUDGET_EXHAUSTED).
    // BUDGET_EXHAUSTED means deadline/budget ended without completion — still unfinished.
    // SUCCEEDED/CANCELLED/FAILED are finished end-states and are not registered;
    // SUCCEEDED/CANCELLED/FAILED also resolve any previously registered open item.
    // A goal whose span from creation to deadline crosses a project-timezone natural-day
    // boundary is a commitment; otherwise it is an overdue short goal.
    if (withinBudget() && existsSync(this.goalsDbPath)) {
      try {
        const loaded = this.readGoalsReadOnly();
        const byId = new Map(loaded.map((g) => [g.id, g]));
        const tz = this.projectTimezone();
        for (const item of this.listOpenItems()) {
          if (item.kind !== "short_goal" && item.kind !== "commitment") continue;
          if (item.state === "resolved") continue;
          if (!item.sourceRef.startsWith("goal:")) continue;
          const gid = item.sourceRef.slice("goal:".length);
          const g = byId.get(gid);
          if (!g) continue;
          if (g.state === "SUCCEEDED" || g.state === "CANCELLED" || g.state === "FAILED") {
            this.markItemResolvedFromSource(
              item.id,
              "goal_" + g.state.toLowerCase(),
              g.state === "FAILED" ? " [FAILED]" : "",
            );
          }
        }
        const registered = this.db
          .query<{ kind: string; source_ref: string; state: string }, [string]>(
            "SELECT kind,source_ref,state FROM open_items WHERE project=? AND kind IN ('short_goal','commitment')",
          )
          .all(this.board.project);
        const shortRefs = new Set(
          registered
            .filter((r) => r.kind === "short_goal" && r.state !== "resolved")
            .map((r) => r.source_ref),
        );
        const commitRefs = new Set(
          registered
            .filter((r) => r.kind === "commitment" && r.state !== "resolved")
            .map((r) => r.source_ref),
        );
        for (const g of loaded) {
          if (!withinBudget()) break;
          if (g.state === "SUCCEEDED" || g.state === "CANCELLED" || g.state === "FAILED") continue;
          if (g.state !== "ACTIVE" && g.state !== "BLOCKED" && g.state !== "BUDGET_EXHAUSTED") continue;
          if (g.deadline > now) continue;
          const sourceRef = "goal:" + g.id;
          const sourceStartedAt = g.createdAt ?? g.deadline;
          const crossDay =
            g.createdAt !== null &&
            businessDateOf(g.createdAt, tz) !== businessDateOf(g.deadline, tz);
          const alreadyShort = shortRefs.has(sourceRef);
          const alreadyCommit = commitRefs.has(sourceRef);
          const asCommitment = !alreadyShort && (alreadyCommit || crossDay);
          budget?.consume();
          if (asCommitment) {
            push(
              this.upsertOpenItem({
                kind: "commitment",
                subject: "跨天承诺逾期 " + g.id + " " + g.objective,
                sourceRef,
                responsibleRole: managerRole,
                responsibleAgent: managerAgent ?? g.creator,
                deadline: g.deadline,
                nextCheckAt: g.deadline,
                escalateTo: boss ?? "unresolved",
                sourceStartedAt,
                evidence: [
                  { store: "goals.sqlite", table: "goals", id: g.id },
                  {
                    store: "goals.sqlite",
                    table: "goal_commands",
                    id: g.id,
                    note: "createdAt=" + g.createdAt + ";timezone=" + tz,
                  },
                ],
                keepLaterNextCheck: true,
              }),
            );
            commitRefs.add(sourceRef);
          } else {
            push(
              this.upsertOpenItem({
                kind: "short_goal",
                subject: "超期短目标 " + g.id + " " + g.objective,
                sourceRef,
                responsibleRole: managerRole,
                responsibleAgent: managerAgent ?? g.creator,
                deadline: g.deadline,
                nextCheckAt: g.deadline,
                escalateTo: boss ?? "unresolved",
                sourceStartedAt,
                evidence: [{ store: "goals.sqlite", table: "goals", id: g.id }],
                keepLaterNextCheck: true,
              }),
            );
            shortRefs.add(sourceRef);
          }
        }
      } catch {
        // goals unreadable
      }
    }
    // Pending purchase approvals
    if (withinBudget()) {
      let pendingAuths: ReturnType<typeof OwnerControl.readPending> = [];
      try {
        pendingAuths = OwnerControl.readPending(this.ownerControlDbPath, this.board.project);
      } catch {
        pendingAuths = [];
      }
      for (const auth of pendingAuths) {
        if (!withinBudget()) break;
        budget?.consume();
        push(
          this.upsertOpenItem({
            kind: "pending_approval",
            subject: "待批采购 " + auth.item + " amount=" + auth.amount,
            sourceRef: "approval:" + auth.id,
            responsibleRole: "host",
            responsibleAgent: boss,
            deadline: auth.expiresAt,
            nextCheckAt: Math.min(auth.expiresAt, now),
            escalateTo: boss ?? "unresolved",
            sourceStartedAt: auth.createdAt,
            evidence: [
              { store: "owner-control.sqlite", table: "purchase_authorizations", id: auth.id },
            ],
            keepLaterNextCheck: true,
          }),
        );
      }
    }

    // Inspection risks
    if (withinBudget() && existsSync(this.reviewsDbPath)) {
      try {
        const db = openReadOnlyDatabase(this.reviewsDbPath, { strict: true });
        try {
          db.exec("PRAGMA busy_timeout=" + this.busyTimeoutMs);
          const has = db
            .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='issue_trackers'")
            .get();
          if (has) {
            const rows = db
              .query<
                {
                  issue_key: string;
                  metric: string;
                  subject: string;
                  long_goal_id: string;
                  last_seen_at: number;
                  occurrence: number;
                  active_goal_id: string | null;
                },
                [string]
              >(
                `SELECT issue_key,metric,subject,long_goal_id,last_seen_at,occurrence,active_goal_id FROM issue_trackers
                 WHERE project=? AND state='open'`,
              )
              .all(this.board.project);
            const goalCreated = rows.length ? this.readGoalCreatedAtReadOnly() : new Map<string, number>();
            for (const row of rows) {
              if (!withinBudget()) break;
              budget?.consume();
              const occurrence = Number(row.occurrence);
              // Current round: the tracker's active short goal, else the deterministic id for this occurrence.
              const shortGoalId =
                row.active_goal_id && row.active_goal_id.trim()
                  ? row.active_goal_id
                  : deterministicShortGoalId(row.long_goal_id, row.issue_key, occurrence);
              const discoveredAt = goalCreated.get(shortGoalId);
              const sourceRef = inspectionSourceRef(row.issue_key, occurrence);
              const legacyDecision = this.adoptLegacyInspectionItem(row.issue_key, occurrence, sourceRef, discoveredAt ?? null);
              if (legacyDecision === false) {
                continue;
              }
              const item = this.upsertOpenItem({
                  kind: "inspection_risk",
                  subject: "巡检风险 " + row.metric + " " + row.subject,
                  sourceRef,
                  responsibleRole: managerRole,
                  responsibleAgent: managerAgent,
                  deadline: now,
                  nextCheckAt: now,
                  escalateTo: boss ?? "unresolved",
                  evidence: [
                    {
                      store: "reviews.sqlite",
                      table: "issue_trackers",
                      id: row.issue_key,
                      note: row.long_goal_id,
                    },
                  ],
                  keepLaterNextCheck: true,
                  // Discovery time of this round = short goal GOPEN time. Unreadable: first open_items write.
                  sourceStartedAt: discoveredAt,
          });
              push(item);
              if (legacyDecision === "unknown") {
                this.audit("supervision.inspection_registered", "daily-review", item.id, {
                  reason: "round_start_unknown",
                  legacySourceRef: "issue:" + row.issue_key,
                  sourceRef,
                  occurrence,
                });
              }
              if (discoveredAt !== undefined && item.state !== "resolved" && discoveredAt < item.sourceStartedAt) {
                // Only move the window start earlier, never later.
                this.db
                  .query("UPDATE open_items SET source_started_at=? WHERE id=? AND project=?")
                  .run(discoveredAt, item.id, this.board.project);
                this.audit("supervision.inspection_start_corrected", "daily-review", item.id, {
                  reason: "short_goal_created_earlier",
                  shortGoalId,
                  from: item.sourceStartedAt,
                  to: discoveredAt,
                });
                item.sourceStartedAt = discoveredAt;
              }
            }
          }
        } finally {
          db.close();
        }
      } catch {
        // reviews unreadable
      }
    }

    return created;
  }

  /** Escalate overdue open/acknowledged items. Same (item, level) only once. */
  escalateDueItems(budget?: TickBudget): EscalationRecord[] {
    const now = this.clock();
    const { boss } = this.resolveBoss();
    const out: EscalationRecord[] = [];
    const due = this.listOpenItems().filter(
      (item) => item.state !== "resolved" && item.deadline <= now && item.nextCheckAt <= now,
    );
    for (const item of due) {
      if (budget?.exhausted()) break;
      budget?.consume();
      const absence = this.managerAbsentForItem(item);
      const managers = this.listActiveManagers();
      const target = absence.absent ? boss ?? "unresolved" : managers[0]?.agent ?? boss ?? "unresolved";
      const level = absence.absent ? 2 : 1;
      const acknowledgedPending = item.state === "acknowledged";
      const prior = this.listEscalations(item.id);
      const promoted =
        level === 2 && prior.some((e) => e.level === 1)
          ? ";promoted_from_manager_level_1"
          : level === 2
            ? ";manager_absent_escalate_to_boss"
            : "";
      const reason =
        (absence.absent ? "manager_absent:" + absence.reason : "manager_present") +
        promoted +
        (acknowledgedPending ? ";acknowledged_unresolved" : "");
      const id = "esc-" + crypto.randomUUID();
      try {
        this.db
          .query(
            `INSERT INTO escalations(id,project,item_id,level,target,reason,acknowledged_pending,at)
             VALUES (?,?,?,?,?,?,?,?)`,
          )
          .run(
            id,
            this.board.project,
            item.id,
            level,
            target,
            reason,
            acknowledgedPending ? 1 : 0,
            now,
          );
      } catch (error) {
        if (/UNIQUE/i.test(messageOf(error))) continue;
        throw error;
      }
      this.db
        .query("UPDATE open_items SET escalate_to=?, next_check_at=?, updated_at=? WHERE id=?")
        .run(target, now + 3_600_000, now, item.id);
      this.audit("supervision.escalated", target, item.id, {
        level,
        reason,
        acknowledgedPending,
        promotedFromManager: promoted.includes("promoted_from_manager"),
      });
      this.publishHostAlert(
        "supervision.escalation",
        item.id,
        `升级事项 ${item.subject} -> ${target} level=${level}${promoted ? " (from manager)" : ""}`,
      );
      out.push({
        id,
        project: this.board.project,
        itemId: item.id,
        level,
        target,
        reason,
        acknowledgedPending,
        at: now,
      });
    }
    return out;
  }

  private publishHostAlert(type: string, ref: string, summary: string): void {
    try {
      const { boss } = this.resolveBoss();
      const agent = boss ?? "schedule-host";
      this.board.publish(
        agent,
        { topic: this.hostEventTopic, type, summary: summary.slice(0, 16000) },
        "supervision:" + type + ":" + ref + ":" + this.clock(),
      );
    } catch {
      // alerting must not break supervision
    }
  }

  private audit(action: string, agent: string, ref: string, detail: Record<string, unknown>): void {
    try {
      this.board.storeHandle().write(() => {
        this.board.storeHandle().record(action, agent, ref, JSON.stringify(detail));
      });
    } catch {
      // ignore
    }
  }

  private isDailyReportSchedule(scheduleId: string, resultType?: string): boolean {
    if (resultType === "daily_report.due" || resultType === "daily_report_due") return true;
    return (
      scheduleId.includes("report") ||
      scheduleId.startsWith("bootstrap:report:") ||
      scheduleId === "daily-report"
    );
  }

  private scheduleTimezone(scheduleId: string): string {
    const row = this.board.schedules().find((s) => s.id === scheduleId);
    return row?.timezone ?? "Asia/Shanghai";
  }

  /** Next calendar day after the business day of `now` in reportTimezone, as [startMs, endMs). */
  nextBusinessDayWindow(now = this.clock()): { date: string; startMs: number; endMs: number } {
    const tz = this.reportTimezone;
    const parts = zonedParts(now, tz);
    const tomorrow = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
    const y = tomorrow.getUTCFullYear();
    const m = tomorrow.getUTCMonth() + 1;
    const d = tomorrow.getUTCDate();
    const pad = (n: number) => String(n).padStart(2, "0");
    const date = pad(y) + "-" + pad(m) + "-" + pad(d);
    const startMs = localToUtc(y, m, d, 0, 0, 0, tz);
    const dayAfter = new Date(Date.UTC(y, m - 1, d + 1));
    const endMs = localToUtc(
      dayAfter.getUTCFullYear(),
      dayAfter.getUTCMonth() + 1,
      dayAfter.getUTCDate(),
      0,
      0,
      0,
      tz,
    );
    return { date, startMs, endMs };
  }

  private selectNextDayActions(now = this.clock()): OpenItemRecord[] {
    const win = this.nextBusinessDayWindow(now);
    return this.listOpenItems().filter((i) => {
      if (i.state === "resolved") return false;
      if (i.deadline <= now) return true; // overdue unresolved
      return i.nextCheckAt >= win.startMs && i.nextCheckAt < win.endMs;
    });
  }

  private listContractOutcomes(): {
    rows: {
      org: string;
      action: string;
      task: string;
      revenue: number;
      cost: number;
      profit: number;
      currency: string;
      at: number;
    }[];
    evidence: EvidenceRef[];
  } {
    const evidence: EvidenceRef[] = [];
    if (this.board.schemaVersion < 5) return { rows: [], evidence };
    try {
      const store = this.board.storeHandle();
      const rows = store.all<{
        org: string;
        action: string;
        task: string;
        revenue: number;
        cost: number;
        profit: number;
        currency: string;
        at: number;
      }>(
        `SELECT org,action,task,revenue,cost,profit,currency,at
           FROM contract_outcomes WHERE project=? ORDER BY at ASC, action ASC`,
        this.board.project,
      );
      for (const r of rows) {
        evidence.push({ store: "board", table: "contract_outcomes", id: r.action, note: r.org });
      }
      return { rows, evidence };
    } catch {
      return { rows: [], evidence };
    }
  }

  private buildReportContent(businessDate: string): DailyReportContent {
    const nextDayActions = this.selectNextDayActions();
    return {
      fundsInventory: this.sectionFunds(),
      pnl: this.sectionPnl(),
      modelCost: this.sectionModelCost(),
      risks: this.sectionRisks(),
      pendingApprovals: this.sectionPending(),
      nextDayActions: nextDayActions.length
        ? okSection(
            nextDayActions.map((i) => ({
              id: i.id,
              subject: i.subject,
              deadline: i.deadline,
              state: i.state,
              nextCheckAt: i.nextCheckAt,
            })),
            nextDayActions.map((i) => ({
              store: SUPERVISION_DB_FILENAME,
              table: "open_items",
              id: i.id,
            })),
          )
        : okSection([], [{ store: SUPERVISION_DB_FILENAME, table: "open_items", note: "none" }]),
    };
  }

  private sectionFunds(): ReportSection {
    try {
      const { rows, evidence } = this.listContractOutcomes();
      if (!rows.length) {
        return unverified("funds_inventory_source_unavailable", evidence);
      }
      const currency = rows[0]!.currency;
      const totalRevenue = rows.reduce((s, r) => s + r.revenue, 0);
      const totalCost = rows.reduce((s, r) => s + r.cost, 0);
      const totalProfit = rows.reduce((s, r) => s + r.profit, 0);
      // Inventory has no first-class board table; only funds from outcomes are verified here.
      return okSection(
        {
          currency,
          totalRevenue,
          totalCost,
          totalProfit,
          actionCount: rows.length,
          actions: rows.map((r) => ({
            org: r.org,
            action: r.action,
            task: r.task,
            revenue: r.revenue,
            cost: r.cost,
            profit: r.profit,
            at: r.at,
          })),
          inventory: { status: "unverified", reason: "inventory_ledger_not_available" },
        },
        evidence,
      );
    } catch (error) {
      return unverified("funds_inventory_unreadable:" + messageOf(error));
    }
  }

  private sectionPnl(): ReportSection {
    try {
      const { rows, evidence } = this.listContractOutcomes();
      const lossReviews: unknown[] = [];
      const lossEvidence: EvidenceRef[] = [...evidence];
      if (existsSync(this.reviewsDbPath)) {
        const db = openReadOnlyDatabase(this.reviewsDbPath, { strict: true });
        try {
          db.exec("PRAGMA busy_timeout=" + this.busyTimeoutMs);
          const has = db
            .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_records'")
            .get();
          if (has) {
            const found = db
              .query<{ id: string; pnl_ref: string | null; org: string }, [string]>(
                `SELECT id,pnl_ref,org FROM review_records WHERE project=? AND kind='loss_review'`,
              )
              .all(this.board.project);
            for (const row of found) {
              lossReviews.push({
                id: row.id,
                org: row.org,
                pnlRef: row.pnl_ref ? JSON.parse(row.pnl_ref) : null,
              });
              lossEvidence.push({ store: "reviews.sqlite", table: "review_records", id: row.id });
            }
          }
        } finally {
          db.close();
        }
      }
      if (!rows.length && !lossReviews.length) {
        return unverified("pnl_source_unavailable", lossEvidence);
      }
      const currency = rows[0]?.currency ?? "CNY";
      return okSection(
        {
          currency,
          totalRevenue: rows.reduce((s, r) => s + r.revenue, 0),
          totalCost: rows.reduce((s, r) => s + r.cost, 0),
          totalProfit: rows.reduce((s, r) => s + r.profit, 0),
          outcomes: rows,
          lossReviews,
        },
        lossEvidence,
      );
    } catch (error) {
      return unverified("pnl_unreadable:" + messageOf(error));
    }
  }

  private sectionModelCost(): ReportSection {
    if (!this.costDbPath || !existsSync(this.costDbPath)) {
      return unverified("cost_ledger_not_enabled", [
        { store: "cost", table: "cost_account", note: this.costDbPath ?? "none" },
      ]);
    }
    let ledger: CostLedger | undefined;
    try {
      ledger = new CostLedger(this.costDbPath, this.board.project);
      const summary = ledger.summary();
      return okSection(summary, [
        { store: this.costDbPath, table: "cost_entries", note: "summary" },
      ]);
    } catch (error) {
      return unverified("cost_ledger_unreadable:" + messageOf(error), [
        { store: this.costDbPath, table: "cost_account" },
      ]);
    } finally {
      ledger?.close();
    }
  }

  private sectionRisks(): ReportSection {
    const items = this.listOpenItems().filter(
      (i) => i.state !== "resolved" && (i.kind === "inspection_risk" || i.kind === "dead_job"),
    );
    if (!items.length) {
      return unverified("no_risk_records", [
        { store: SUPERVISION_DB_FILENAME, table: "open_items" },
      ]);
    }
    return okSection(
      items.map((i) => ({ id: i.id, kind: i.kind, subject: i.subject, state: i.state })),
      items.map((i) => ({ store: SUPERVISION_DB_FILENAME, table: "open_items", id: i.id })),
    );
  }

  private sectionPending(): ReportSection {
    try {
      if (!existsSync(this.ownerControlDbPath)) {
        return unverified("owner_control_not_enabled", [
          { store: "owner-control.sqlite", table: "purchase_authorizations" },
        ]);
      }
      const pending = OwnerControl.readPending(this.ownerControlDbPath, this.board.project);
      if (!pending.length) {
        return okSection([], [
          { store: "owner-control.sqlite", table: "purchase_authorizations", note: "none" },
        ]);
      }
      return okSection(
        pending.map((p) => ({
          id: p.id,
          item: p.item,
          amount: p.amount,
          status: p.status,
          expiresAt: p.expiresAt,
        })),
        pending.map((p) => ({
          store: "owner-control.sqlite",
          table: "purchase_authorizations",
          id: p.id,
        })),
      );
    } catch (error) {
      return unverified("owner_control_unreadable:" + messageOf(error), [
        { store: "owner-control.sqlite", table: "purchase_authorizations" },
      ]);
    }
  }

  private insertReport(input: {
    businessDate: string;
    scheduleId: string | null;
    slot: string | null;
    plannedAt: number | null;
    mode: ReportMode;
    generatedBy: string;
  }): DailyReportRecord {
    const id = "report-" + crypto.randomUUID();
    const content = this.buildReportContent(input.businessDate);
    const generatedAt = this.clock();
    try {
      this.db
        .query(
          `INSERT INTO daily_reports(
            id,project,business_date,schedule_id,slot,planned_at,mode,content,generated_at,generated_by
          ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          this.board.project,
          input.businessDate,
          input.scheduleId,
          input.slot,
          input.plannedAt,
          input.mode,
          JSON.stringify(content),
          generatedAt,
          input.generatedBy,
        );
    } catch (error) {
      if (/UNIQUE/i.test(messageOf(error))) {
        const existing = this.getDailyReport(input.businessDate);
        if (existing) return existing;
      }
      throw error;
    }
    this.audit("supervision.daily_report", input.generatedBy, id, {
      businessDate: input.businessDate,
      mode: input.mode,
      plannedAt: input.plannedAt,
    });
    return this.getDailyReport(input.businessDate)!;
  }

  getDailyReport(businessDate: string): DailyReportRecord | null {
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM daily_reports WHERE project=? AND business_date=?",
      )
      .get(this.board.project, nonEmpty(businessDate, "businessDate", 32));
    if (!row) return null;
    return {
      id: row.id as string,
      project: row.project as string,
      businessDate: row.business_date as string,
      scheduleId: (row.schedule_id as string | null) ?? null,
      slot: (row.slot as string | null) ?? null,
      plannedAt: (row.planned_at as number | null) ?? null,
      mode: row.mode as ReportMode,
      content: JSON.parse(row.content as string) as DailyReportContent,
      generatedAt: row.generated_at as number,
      generatedBy: row.generated_by as string,
    };
  }

  listDailyReports(): DailyReportRecord[] {
    return this.db
      .query<Record<string, unknown>, [string]>(
        "SELECT business_date FROM daily_reports WHERE project=? ORDER BY business_date ASC",
      )
      .all(this.board.project)
      .map((r) => this.getDailyReport(r.business_date as string)!)
      .filter(Boolean);
  }

  listReportSkips(): ReportSkipRecord[] {
    return this.db
      .query<Record<string, unknown>, [string]>(
        "SELECT * FROM report_skips WHERE project=? ORDER BY business_date ASC",
      )
      .all(this.board.project)
      .map((r) => ({
        project: r.project as string,
        businessDate: r.business_date as string,
        scheduleId: r.schedule_id as string,
        slot: r.slot as string,
        plannedAt: r.planned_at as number,
        reason: r.reason as string,
        at: r.at as number,
      }));
  }

  /** Process schedule_fires for daily report schedules: generate catch-up/on_time reports and record skips. */
  processDueReportFires(budget?: TickBudget): DailyReportRecord[] {
    const out: DailyReportRecord[] = [];
    const fires = this.board.scheduleFires();
    const { boss } = this.resolveBoss();
    const generatedBy = boss ?? "schedule-host";
    for (const fire of fires) {
      if (budget?.exhausted()) break;
      if (!this.isDailyReportSchedule(fire.schedule)) continue;
      const tz = this.scheduleTimezone(fire.schedule);
      const businessDate = fire.slot || businessDateOf(fire.scheduledAt, tz);
      if (fire.mode === "skipped") {
        this.db
          .query(
            `INSERT OR IGNORE INTO report_skips(
              project,business_date,schedule_id,slot,planned_at,reason,at
            ) VALUES (?,?,?,?,?,?,?)`,
          )
          .run(
            this.board.project,
            businessDate,
            fire.schedule,
            fire.slot,
            fire.scheduledAt,
            "catch_up_skipped_earlier_day",
            this.clock(),
          );
        continue;
      }
      const processed = this.db
        .query(
          "SELECT 1 FROM processed_report_fires WHERE project=? AND schedule_id=? AND slot=?",
        )
        .get(this.board.project, fire.schedule, fire.slot);
      if (processed) continue;
      if (budget?.exhausted()) break;
      budget?.consume();
      const mode: ReportMode = fire.mode === "catch_up" ? "catch_up" : "on_time";
      const report = this.insertReport({
        businessDate,
        scheduleId: fire.schedule,
        slot: fire.slot,
        plannedAt: fire.scheduledAt,
        mode,
        generatedBy,
      });
      this.db
        .query(
          `INSERT OR IGNORE INTO processed_report_fires(project,schedule_id,slot,report_id,at)
           VALUES (?,?,?,?,?)`,
        )
        .run(this.board.project, fire.schedule, fire.slot, report.id, this.clock());
      out.push(report);
    }
    return out;
  }

  /** Boss-only manual generation for a business date; still unique per (project, business_date). */
  generateManualReport(actorInput: string, businessDateInput: string): DailyReportRecord {
    const actor = name(actorInput);
    const { boss, reason } = this.resolveBoss();
    if (!boss || actor !== boss) {
      throw new ContractError(
        "FORBIDDEN",
        "only project host may manually generate daily reports" + (reason ? " (" + reason + ")" : ""),
      );
    }
    const businessDate = nonEmpty(businessDateInput, "businessDate", 32);
    return this.insertReport({
      businessDate,
      scheduleId: null,
      slot: businessDate,
      plannedAt: null,
      mode: "manual",
      generatedBy: actor,
    });
  }

  confirmReportReceipt(actorInput: string, reportIdInput: string): ReportReceiptRecord {
    const actor = name(actorInput);
    const { boss, reason } = this.resolveBoss();
    if (!boss || actor !== boss) {
      throw new ContractError(
        "FORBIDDEN",
        "only project host may confirm daily report receipt" + (reason ? " (" + reason + ")" : ""),
      );
    }
    const reportId = name(reportIdInput);
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM daily_reports WHERE project=? AND id=?",
      )
      .get(this.board.project, reportId);
    if (!row) throw new ContractError("STATE_CONFLICT", "unknown daily report");
    const existing = this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM report_receipts WHERE report_id=? AND recipient=?",
      )
      .get(reportId, actor);
    if (existing) {
      return {
        id: existing.id as string,
        project: existing.project as string,
        reportId: existing.report_id as string,
        recipient: existing.recipient as string,
        confirmedAt: existing.confirmed_at as number,
        confirmedBy: existing.confirmed_by as string,
      };
    }
    const id = "receipt-" + crypto.randomUUID();
    const confirmedAt = this.clock();
    this.db
      .query(
        `INSERT INTO report_receipts(id,project,report_id,recipient,confirmed_at,confirmed_by)
         VALUES (?,?,?,?,?,?)`,
      )
      .run(id, this.board.project, reportId, actor, confirmedAt, actor);
    this.audit("supervision.report_received", actor, reportId, { receiptId: id });
    return {
      id,
      project: this.board.project,
      reportId,
      recipient: actor,
      confirmedAt,
      confirmedBy: actor,
    };
  }

  listReportReceipts(reportId?: string): ReportReceiptRecord[] {
    const rows = reportId
      ? this.db
          .query<Record<string, unknown>, [string, string]>(
            "SELECT * FROM report_receipts WHERE project=? AND report_id=? ORDER BY confirmed_at ASC",
          )
          .all(this.board.project, name(reportId))
      : this.db
          .query<Record<string, unknown>, [string]>(
            "SELECT * FROM report_receipts WHERE project=? ORDER BY confirmed_at ASC",
          )
          .all(this.board.project);
    return rows.map((r) => ({
      id: r.id as string,
      project: r.project as string,
      reportId: r.report_id as string,
      recipient: r.recipient as string,
      confirmedAt: r.confirmed_at as number,
      confirmedBy: r.confirmed_by as string,
    }));
  }

  /** A3: loss trail for a ContractsV2 action. */
  queryLossTrail(orgInput: string, actionInput: string): LossTrail {
    const org = name(orgInput);
    const action = name(actionInput);
    const trail: LossTrail = {
      action,
      org,
      valuation: { status: "unverified", data: null, evidence: [], reason: "missing" },
      approval: { status: "unverified", data: null, evidence: [], reason: "missing" },
      execution: { status: "unverified", data: null, evidence: [], reason: "missing" },
      review: { status: "unverified", data: null, evidence: [], reason: "missing" },
    };

    try {
      const report = this.board.contracts.report(this.board.project, org, action);
      trail.execution = {
        status: "ok",
        data: {
          state: report.state,
          attempts: report.ack.attempts,
          acceptance: report.acceptance,
          outcome: report.outcome,
          task: report.task,
        },
        evidence: [{ store: "board", table: "contract_actions", id: action, note: org }],
      };
    } catch (error) {
      trail.execution = {
        status: "unverified",
        data: null,
        evidence: [],
        reason: messageOf(error),
      };
    }

    if (!existsSync(this.reviewsDbPath)) {
      trail.review = {
        status: "unverified",
        data: null,
        evidence: [{ store: "reviews.sqlite", table: "review_records" }],
        reason: "reviews_not_enabled",
      };
      trail.valuation = { ...trail.review };
    } else {
      try {
        const db = openReadOnlyDatabase(this.reviewsDbPath, { strict: true });
        try {
          db.exec("PRAGMA busy_timeout=" + this.busyTimeoutMs);
          const has = db
            .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_records'")
            .get();
          if (!has) {
            trail.review = {
              status: "unverified",
              data: null,
              evidence: [{ store: "reviews.sqlite", table: "review_records" }],
              reason: "no_review_records_table",
            };
            trail.valuation = { ...trail.review };
          } else {
            const rows = db
              .query<Record<string, unknown>, [string, string]>(
                `SELECT * FROM review_records WHERE project=? AND kind='loss_review' AND org=? ORDER BY at ASC, rowid ASC`,
              )
              .all(this.board.project, org);
            type LossRow = {
              id: string;
              org: string;
              decisionBasis: { snapshotHash?: string; [k: string]: unknown };
              pnlRef: { action?: string } | null;
              duty: unknown;
              createdBy: string;
              at: number;
              longGoalId: string;
            };
            const parsed: LossRow[] = rows.map((r) => ({
              id: r.id as string,
              org: r.org as string,
              decisionBasis: JSON.parse(r.decision_basis as string),
              pnlRef: r.pnl_ref ? (JSON.parse(r.pnl_ref as string) as { action?: string }) : null,
              duty: JSON.parse(r.duty as string),
              createdBy: r.created_by as string,
              at: r.at as number,
              longGoalId: r.long_goal_id as string,
            }));
            const match = parsed.find((r) => r.pnlRef?.action === action) ?? null;
            if (match) {
              trail.review = {
                status: "ok",
                data: match,
                evidence: [{ store: "reviews.sqlite", table: "review_records", id: match.id, note: org }],
              };
              trail.valuation = {
                status: "ok",
                data: match.decisionBasis,
                evidence: [
                  {
                    store: "reviews.sqlite",
                    table: "review_records",
                    id: match.id,
                    hash: match.decisionBasis.snapshotHash,
                    note: org,
                  },
                ],
              };
            } else {
              trail.review = {
                status: "unverified",
                data: null,
                evidence: [{ store: "reviews.sqlite", table: "review_records", note: org }],
                reason: "no_loss_review_for_action_org",
              };
              trail.valuation = { ...trail.review };
            }
          }
        } finally {
          db.close();
        }
      } catch (error) {
        trail.review = {
          status: "unverified",
          data: null,
          evidence: [],
          reason: messageOf(error),
        };
        trail.valuation = { ...trail.review };
      }
    }

    if (!existsSync(this.ownerControlDbPath)) {
      trail.approval = {
        status: "unverified",
        data: null,
        evidence: [{ store: "owner-control.sqlite", table: "purchase_authorizations" }],
        reason: "owner_control_not_enabled",
      };
    } else {
      try {
        const db = openReadOnlyDatabase(this.ownerControlDbPath, { strict: true });
        try {
          db.exec("PRAGMA busy_timeout=" + this.busyTimeoutMs);
          const has = db
            .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='purchase_authorizations'")
            .get();
          if (!has) {
            trail.approval = {
              status: "unverified",
              data: null,
              evidence: [{ store: "owner-control.sqlite", table: "purchase_authorizations" }],
              reason: "no_purchase_authorizations_table",
            };
          } else {
            const rows = db
              .query<Record<string, unknown>, [string, string]>(
                `SELECT * FROM purchase_authorizations WHERE project=? AND org=? ORDER BY created_at ASC, id ASC`,
              )
              .all(this.board.project, org);
            const match =
              rows.find((a) => (a.contract_action as string | null) === action) ??
              rows.find((a) => (a.id as string) === action) ??
              null;
            if (match) {
              trail.approval = {
                status: "ok",
                data: match,
                evidence: [
                  {
                    store: "owner-control.sqlite",
                    table: "purchase_authorizations",
                    id: match.id as string,
                    note: org,
                  },
                ],
              };
            } else {
              trail.approval = {
                status: "unverified",
                data: null,
                evidence: [{ store: "owner-control.sqlite", table: "purchase_authorizations", note: org }],
                reason: "no_authorization_for_action_org",
              };
            }
          }
        } finally {
          db.close();
        }
      } catch (error) {
        trail.approval = {
          status: "unverified",
          data: null,
          evidence: [],
          reason: messageOf(error),
        };
      }
    }

    return trail;
  }

  /** One project tick: sync, escalate, process report fires. Honors an optional wall-clock budget. */
  runTick(budget?: TickBudget): {
    synced: number;
    escalations: number;
    reports: number;
    budgetExhausted: boolean;
  } {
    const synced = this.syncOpenItemsFromSources(budget).length;
    const escalations = budget?.exhausted() ? 0 : this.escalateDueItems(budget).length;
    const reports = budget?.exhausted() ? 0 : this.processDueReportFires(budget).length;
    return { synced, escalations, reports, budgetExhausted: !!budget?.exhausted() };
  }
}

export interface SupervisionTickState {
  startedAt: number;
  projects: number;
  budgetMs: number;
  maxProjects: number;
  /** Projects selected for this host tick after applying the shared cursor. */
  plannedProjects?: string[];
  plannedSet?: Set<string>;
  /** Full project list rotated so the cursor is first. */
  rotatedAll?: string[];
  rotationCommitted?: boolean;
}

/** Open supervision.sqlite read-only for the rotation cursor. Never creates or alters anything. */
/** Inspection source ref carries the occurrence so a later round registers as a new item. */
function inspectionSourceRef(issueKey: string, occurrence: number): string {
  return "issue:" + issueKey + ":occ:" + occurrence;
}

function openSupervisionMetaDb(boardPath: string): Database | null {
  if (boardPath === ":memory:" || boardPath === "") return null;
  const dbPath = supervisionDbPath(boardPath);
  supervisionLstat(dbPath);
  if (!existsSync(dbPath)) return null;
  return openReadOnlyDatabase(dbPath, { strict: true });
}

/** Read shared rotation cursor from supervision.sqlite next to the board database. */
export function readProjectRotationCursor(boardPath: string): string {
  try {
    const db = openSupervisionMetaDb(boardPath);
    if (!db) return "";
    try {
      // Missing table means no rotation position yet; the read path never creates it.
      const has = db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tick_rotation'")
        .get();
      if (!has) return "";
      const row = db
        .query<{ next_project: string }, []>("SELECT next_project FROM tick_rotation WHERE id=1")
        .get();
      return row?.next_project ?? "";
    } finally {
      db.close();
    }
  } catch {
    return "";
  }
}

export function writeProjectRotationCursor(
  boardPath: string,
  nextProject: string,
  now = Date.now(),
): void {
  try {
    const dbPath = supervisionDbPath(boardPath);
    if (dbPath === ":memory:") return;
    supervisionLstat(dbPath);
    if (!existsSync(dbPath)) return;
    const db = new Database(dbPath, { create: false, strict: true });
    try {
      db.exec("PRAGMA busy_timeout=200");
      db.exec(
        `CREATE TABLE IF NOT EXISTS tick_rotation (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          next_project TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )`,
      );
      db.query(
        `INSERT INTO tick_rotation(id,next_project,updated_at) VALUES (1,?,?)
         ON CONFLICT(id) DO UPDATE SET next_project=excluded.next_project, updated_at=excluded.updated_at`,
      ).run(nextProject, now);
    } finally {
      db.close();
    }
  } catch {
    // rotation persistence must not break schedule-host
  }
}

function rotateProjectList(projects: string[], start: string): string[] {
  if (!start) return projects.slice();
  const idx = projects.indexOf(start);
  if (idx <= 0) return projects.slice();
  return projects.slice(idx).concat(projects.slice(0, idx));
}

function listBoardProjects(board: Board): string[] {
  try {
    return board
      .storeHandle()
      .all<{ project: string }>("SELECT project FROM projects ORDER BY project")
      .map((row) => row.project);
  } catch {
    return [board.project];
  }
}

function ensureSupervisionPlan(
  board: Board,
  boardPath: string,
  tick: SupervisionTickState,
): void {
  if (tick.plannedSet) return;
  const all = listBoardProjects(board);
  const cursor = readProjectRotationCursor(boardPath);
  const rotated = rotateProjectList(all, cursor);
  tick.rotatedAll = rotated;
  tick.plannedProjects = rotated.slice(0, tick.maxProjects);
  tick.plannedSet = new Set(tick.plannedProjects);
}

function commitSupervisionRotation(boardPath: string, tick: SupervisionTickState, nextProject: string): void {
  if (tick.rotationCommitted) return;
  writeProjectRotationCursor(boardPath, nextProject);
  tick.rotationCommitted = true;
}

export function createSupervisionTickState(
  options: TickOptions = {},
): SupervisionTickState {
  const wallNow = options.wallNow ?? (() => performance.now());
  return {
    startedAt: wallNow(),
    projects: 0,
    budgetMs: options.budgetMs ?? DEFAULT_SUPERVISION_TICK_BUDGET_MS,
    maxProjects: options.maxProjects ?? DEFAULT_SUPERVISION_TICK_MAX_PROJECTS,
  };
}

/**
 * Schedule-host hook. Safe to call after runScheduledReviews.
 * Skips when schema < v8, board is memory-only, budget exhausted, or supervision.sqlite is busy.
 * Never creates supervision.sqlite when schema < v8.
 * Project rotation is decided and persisted entirely inside this call; the host must keep
 * iterating projects in baseline order for schedules.
 */
export function runDailySupervision(
  board: Board,
  now: number,
  state?: SupervisionTickState,
  options: DailyReviewOptions & TickOptions = {},
): { ran: boolean; skippedReason?: string } {
  const wallNow = options.wallNow ?? (() => performance.now());
  const tick = state ?? createSupervisionTickState(options);
  const boardPath = board.storeHandle().path;
  if (boardPath === ":memory:" || boardPath === "") {
    return { ran: false, skippedReason: "memory_board" };
  }
  if (board.schemaVersion < DAILY_REVIEW_MIN_SCHEMA_VERSION) {
    return { ran: false, skippedReason: "schema" };
  }

  try {
    ensureSupervisionPlan(board, boardPath, tick);
  } catch {
    return { ran: false, skippedReason: "rotation_plan" };
  }

  if (!tick.plannedSet!.has(board.project)) {
    return { ran: false, skippedReason: "rotation" };
  }

  if (wallNow() - tick.startedAt >= tick.budgetMs) {
    commitSupervisionRotation(boardPath, tick, board.project);
    return { ran: false, skippedReason: "budget" };
  }

  const dbPath = supervisionDbPath(boardPath);
  let review: DailyReview | undefined;
  try {
    review = new DailyReview(board, dbPath, {
      now: () => now,
      busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_SUPERVISION_BUSY_TIMEOUT_MS,
      ownerControlDbPath: options.ownerControlDbPath,
      goalsDbPath: options.goalsDbPath,
      reviewsDbPath: options.reviewsDbPath,
      costDbPath: options.costDbPath,
      hostEventTopic: options.hostEventTopic,
      joinWaitMs: options.joinWaitMs,
      reportTimezone: options.reportTimezone,
    });
    const projectBudget = new TickBudget(
      tick.startedAt,
      tick.budgetMs,
      options.wallNow ?? (() => performance.now()),
    );
    review.runTick(projectBudget);
    tick.projects += 1;
    if (tick.projects >= (tick.plannedProjects?.length ?? tick.maxProjects)) {
      const next = tick.rotatedAll?.[tick.plannedProjects!.length] ?? "";
      commitSupervisionRotation(boardPath, tick, next);
    } else if (projectBudget.exhausted()) {
      // Leave remaining planned projects for the next host tick.
      const idx = tick.plannedProjects!.indexOf(board.project);
      const next =
        idx >= 0 && idx + 1 < tick.plannedProjects!.length
          ? tick.plannedProjects![idx + 1]!
          : tick.rotatedAll?.[tick.plannedProjects!.length] ?? "";
      commitSupervisionRotation(boardPath, tick, next);
    }
    return { ran: true, skippedReason: projectBudget.exhausted() ? "budget" : undefined };
  } catch (error) {
    if (isBusyError(error)) return { ran: false, skippedReason: "busy" };
    throw error;
  } finally {
    try {
      review?.close();
    } catch {
      // ignore
    }
  }
}
