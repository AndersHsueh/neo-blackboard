import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Board } from "./board";
import { name } from "./contracts";
import { ContractError } from "./contracts-v2";
import { CostLedger, costLedgerPath } from "./cost";
import { Goals } from "./goals";
import { OwnerControl } from "./owner-control";
import { ProactiveReview } from "./proactive-review";
import { zonedParts } from "./schedule";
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
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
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
      this.db = new Database(dbPath, { create: true, strict: true });
    }
    this.busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_SUPERVISION_BUSY_TIMEOUT_MS;
    this.db.exec("PRAGMA busy_timeout=" + this.busyTimeoutMs);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
    this.db.exec(SCHEMA);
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
    const windowStart = Math.min(item.createdAt, item.deadline);
    const windowEnd = Math.max(item.deadline, this.clock());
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
      this.db
        .query(
          `UPDATE open_items SET subject=?, responsible_role=?, responsible_agent=?,
            deadline=?, next_check_at=?, escalate_to=?, evidence=?, updated_at=?
           WHERE id=?`,
        )
        .run(
          nonEmpty(input.subject, "subject", 2000),
          nonEmpty(input.responsibleRole, "responsibleRole", 64),
          input.responsibleAgent ?? null,
          input.deadline,
          input.nextCheckAt ?? input.deadline,
          input.escalateTo ?? (existing.escalate_to as string),
          JSON.stringify((input.evidence ?? JSON.parse(existing.evidence as string)) as EvidenceRef[]),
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
          resolved_by,resolved_at,evidence,created_at,updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?, 'open', NULL, NULL, NULL, NULL, ?,?,?)`,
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

  /** Pull open items from board/goals/owner-control/reviews sources (read-only). */
  syncOpenItemsFromSources(): OpenItemRecord[] {
    const created: OpenItemRecord[] = [];
    const now = this.clock();
    const { boss } = this.resolveBoss();
    const managers = this.listActiveManagers();
    const managerAgent = managers[0]?.agent ?? null;
    const managerRole = managers[0]?.role ?? "manager";

    // Dead jobs
    const store = this.board.storeHandle();
    for (const job of store.all<{ id: string; agent: string; reason: string }>(
      "SELECT id,agent,reason FROM jobs WHERE project=? AND state='dead'",
      this.board.project,
    )) {
      created.push(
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
        }),
      );
    }

    // Short goals overdue
    if (existsSync(this.goalsDbPath)) {
      try {
        const goals = new Goals(this.goalsDbPath, {
          now: this.clock,
          busyTimeoutMs: this.busyTimeoutMs,
        });
        try {
          const rows = JSON.parse(goals.status()) as { id: string; state: string }[];
          for (const row of rows) {
            if (row.state !== "ACTIVE" && row.state !== "BLOCKED") continue;
            const detail = JSON.parse(goals.status(row.id)) as {
              id: string;
              deadline: number;
              objective: string;
              creator: string;
              state: string;
            };
            if (detail.deadline > now) continue;
            created.push(
              this.upsertOpenItem({
                kind: "short_goal",
                subject: "超期短目标 " + detail.id + " " + detail.objective,
                sourceRef: "goal:" + detail.id,
                responsibleRole: managerRole,
                responsibleAgent: managerAgent ?? detail.creator,
                deadline: detail.deadline,
                nextCheckAt: detail.deadline,
                escalateTo: boss ?? "unresolved",
                evidence: [{ store: "goals.sqlite", table: "goals", id: detail.id }],
              }),
            );
          }
        } finally {
          goals.close();
        }
      } catch {
        // goals unreadable
      }
    }

    // Pending purchase approvals
    for (const auth of OwnerControl.readPending(this.ownerControlDbPath, this.board.project)) {
      created.push(
        this.upsertOpenItem({
          kind: "pending_approval",
          subject: "待批采购 " + auth.item + " amount=" + auth.amount,
          sourceRef: "approval:" + auth.id,
          responsibleRole: "host",
          responsibleAgent: boss,
          deadline: auth.expiresAt,
          nextCheckAt: Math.min(auth.expiresAt, now),
          escalateTo: boss ?? "unresolved",
          evidence: [{ store: "owner-control.sqlite", table: "purchase_authorizations", id: auth.id }],
        }),
      );
    }

    // Inspection risks
    if (existsSync(this.reviewsDbPath)) {
      try {
        const db = openReadOnlyDatabase(this.reviewsDbPath, { strict: true });
        try {
          db.exec("PRAGMA busy_timeout=" + this.busyTimeoutMs);
          const has = db
            .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='issue_trackers'")
            .get();
          if (has) {
            const rows = db
              .query<{ issue_key: string; metric: string; subject: string; long_goal_id: string }, [string]>(
                `SELECT issue_key,metric,subject,long_goal_id FROM issue_trackers
                 WHERE project=? AND state='open'`,
              )
              .all(this.board.project);
            for (const row of rows) {
              created.push(
                this.upsertOpenItem({
                  kind: "inspection_risk",
                  subject: "巡检风险 " + row.metric + " " + row.subject,
                  sourceRef: "issue:" + row.issue_key,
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
                }),
              );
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
  escalateDueItems(): EscalationRecord[] {
    const now = this.clock();
    const { boss } = this.resolveBoss();
    const out: EscalationRecord[] = [];
    const due = this.listOpenItems().filter(
      (item) => item.state !== "resolved" && item.deadline <= now && item.nextCheckAt <= now,
    );
    for (const item of due) {
      const absence = this.managerAbsentForItem(item);
      const managers = this.listActiveManagers();
      const target = absence.absent ? boss ?? "unresolved" : managers[0]?.agent ?? boss ?? "unresolved";
      const level = absence.absent ? 2 : 1;
      const acknowledgedPending = item.state === "acknowledged";
      const reason =
        (absence.absent ? "manager_absent:" + absence.reason : "manager_present") +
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
      });
      this.publishHostAlert(
        "supervision.escalation",
        item.id,
        `升级事项 ${item.subject} -> ${target} level=${level}`,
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

  private buildReportContent(businessDate: string): DailyReportContent {
    const nextDayActions = this.listOpenItems().filter((i) => i.state !== "resolved");
    return {
      fundsInventory: this.sectionFunds(),
      pnl: this.sectionPnl(),
      modelCost: this.sectionModelCost(),
      risks: this.sectionRisks(),
      pendingApprovals: this.sectionPending(),
      nextDayActions: okSection(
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
      ),
    };
  }

  private sectionFunds(): ReportSection {
    // Shop truth ledger lives in tests; production shop state is optional and not modified here.
    // Prefer ContractsV2 outcomes aggregate when available; otherwise mark unverified.
    try {
      const hosts = this.board.contracts.projectHosts();
      if (!hosts.length) return unverified("no_organization");
      const orders: unknown[] = [];
      const evidence: EvidenceRef[] = [];
      for (const { org } of hosts) {
        // No dedicated inventory table in board; mark unverified unless contracts outcomes exist.
        evidence.push({ store: "board", table: "contract_outcomes", note: org });
      }
      if (!orders.length) {
        return unverified("funds_inventory_source_unavailable", evidence);
      }
      return okSection({ orders }, evidence);
    } catch (error) {
      return unverified("funds_inventory_unreadable:" + messageOf(error));
    }
  }

  private sectionPnl(): ReportSection {
    try {
      const hosts = this.board.contracts.projectHosts();
      if (!hosts.length) return unverified("no_organization");
      const rows: unknown[] = [];
      const evidence: EvidenceRef[] = [];
      for (const { org } of hosts) {
        // Scan recent loss reviews as P&L evidence when present.
        if (!existsSync(this.reviewsDbPath)) continue;
        const db = openReadOnlyDatabase(this.reviewsDbPath, { strict: true });
        try {
          db.exec("PRAGMA busy_timeout=" + this.busyTimeoutMs);
          const has = db
            .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_records'")
            .get();
          if (!has) continue;
          const found = db
            .query<{ id: string; pnl_ref: string | null }, [string, string]>(
              `SELECT id,pnl_ref FROM review_records WHERE project=? AND org=? AND kind='loss_review'`,
            )
            .all(this.board.project, org);
          for (const row of found) {
            rows.push({ id: row.id, pnlRef: row.pnl_ref ? JSON.parse(row.pnl_ref) : null });
            evidence.push({ store: "reviews.sqlite", table: "review_records", id: row.id });
          }
        } finally {
          db.close();
        }
      }
      if (!rows.length) return unverified("pnl_source_unavailable", evidence);
      return okSection({ losses: rows }, evidence);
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
    const pending = OwnerControl.readPending(this.ownerControlDbPath, this.board.project);
    if (!pending.length && !existsSync(this.ownerControlDbPath)) {
      return unverified("owner_control_not_enabled", [
        { store: "owner-control.sqlite", table: "purchase_authorizations" },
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
  processDueReportFires(): DailyReportRecord[] {
    const out: DailyReportRecord[] = [];
    const fires = this.board.scheduleFires();
    const { boss } = this.resolveBoss();
    const generatedBy = boss ?? "schedule-host";
    for (const fire of fires) {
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

    // Execution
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
        evidence: [{ store: "board", table: "contract_actions", id: action }],
      };
    } catch (error) {
      trail.execution = {
        status: "unverified",
        data: null,
        evidence: [],
        reason: messageOf(error),
      };
    }

    // Review + valuation from loss_review
    if (existsSync(this.reviewsDbPath)) {
      try {
        const goals = new Goals(this.goalsDbPath, {
          now: this.clock,
          busyTimeoutMs: this.busyTimeoutMs,
          contracts: { ledger: this.board.contracts, project: this.board.project, org },
        });
        const pr = new ProactiveReview(this.board, goals, this.reviewsDbPath, {
          now: this.clock,
          busyTimeoutMs: this.busyTimeoutMs,
        });
        try {
          const reviews = pr.listReviews().filter((r) => r.kind === "loss_review");
          const match = reviews.find((r) => r.pnlRef?.action === action) ?? null;
          if (match) {
            trail.review = {
              status: "ok",
              data: match,
              evidence: [{ store: "reviews.sqlite", table: "review_records", id: match.id }],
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
                },
              ],
            };
          } else {
            trail.review = {
              status: "unverified",
              data: null,
              evidence: [{ store: "reviews.sqlite", table: "review_records" }],
              reason: "no_loss_review_for_action",
            };
            trail.valuation = {
              status: "unverified",
              data: null,
              evidence: [{ store: "reviews.sqlite", table: "review_records" }],
              reason: "no_loss_review_for_action",
            };
          }
        } finally {
          pr.close();
          goals.close();
        }
      } catch (error) {
        trail.review = {
          status: "unverified",
          data: null,
          evidence: [],
          reason: messageOf(error),
        };
        trail.valuation = {
          status: "unverified",
          data: null,
          evidence: [],
          reason: messageOf(error),
        };
      }
    }

    // Approval via owner-control contractAction link
    if (!existsSync(this.ownerControlDbPath)) {
      trail.approval = {
        status: "unverified",
        data: null,
        evidence: [{ store: "owner-control.sqlite", table: "purchase_authorizations" }],
        reason: "owner_control_not_enabled",
      };
    } else {
      try {
        const oc = new OwnerControl(this.board, this.ownerControlDbPath, { now: this.clock });
        try {
          const all = oc.listAuthorizations({ org });
          const match =
            all.find((a) => a.contractAction === action) ??
            all.find((a) => a.id === action) ??
            null;
          if (match) {
            trail.approval = {
              status: "ok",
              data: match,
              evidence: [
                {
                  store: "owner-control.sqlite",
                  table: "purchase_authorizations",
                  id: match.id,
                },
              ],
            };
          } else {
            trail.approval = {
              status: "unverified",
              data: null,
              evidence: [
                { store: "owner-control.sqlite", table: "purchase_authorizations" },
              ],
              reason: "no_authorization_for_action",
            };
          }
        } finally {
          oc.close();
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

  /** One project tick: sync, escalate, process report fires. */
  runTick(): {
    synced: number;
    escalations: number;
    reports: number;
  } {
    const synced = this.syncOpenItemsFromSources().length;
    const escalations = this.escalateDueItems().length;
    const reports = this.processDueReportFires().length;
    return { synced, escalations, reports };
  }
}

export interface SupervisionTickState {
  startedAt: number;
  projects: number;
  budgetMs: number;
  maxProjects: number;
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
 */
export function runDailySupervision(
  board: Board,
  now: number,
  state?: SupervisionTickState,
  options: DailyReviewOptions & TickOptions = {},
): { ran: boolean; skippedReason?: string } {
  const wallNow = options.wallNow ?? (() => performance.now());
  const tick = state ?? createSupervisionTickState(options);
  if (tick.projects >= tick.maxProjects) return { ran: false, skippedReason: "max_projects" };
  if (wallNow() - tick.startedAt >= tick.budgetMs) {
    return { ran: false, skippedReason: "budget" };
  }
  const boardPath = board.storeHandle().path;
  if (boardPath === ":memory:" || boardPath === "") {
    return { ran: false, skippedReason: "memory_board" };
  }
  if (board.schemaVersion < DAILY_REVIEW_MIN_SCHEMA_VERSION) {
    return { ran: false, skippedReason: "schema" };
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
    });
    review.runTick();
    tick.projects += 1;
    return { ran: true };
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
