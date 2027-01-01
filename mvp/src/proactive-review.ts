import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Board } from "./board";
import { captureParentDirIdentity, readRegularFileWithParentCheck, type ParentDirIdentity } from "./handover";
import {
  MAX_REVIEW_ATTEMPTS,
  beginReviewAttempt,
  ensureReviewRetrySchema,
  exhaustReviewCycle,
  failReviewAttempt,
  finishReviewCycle,
  journalGet,
  journalPut,
  makeReviewCycle,
  recordReviewAuditOnce,
  savedCycleInspection,
  type ReviewCycle,
} from "./review-cycle";
import { name } from "./contracts";
import { ContractError, type Capability } from "./contracts-v2";
import type { Goals } from "./goals";
import { Membership } from "./neo/membership";
import type { ScheduleInput } from "./schedule";
import { BOARD_SCHEDULE_SCHEMA_VERSION, migrationCommand } from "./storage";

/** Minimum board schema required by proactive review (v7 schedules + v5 contracts). */
export const PROACTIVE_REVIEW_MIN_SCHEMA_VERSION = BOARD_SCHEDULE_SCHEMA_VERSION;

export type LongTermGoalStatus = "active" | "paused";

export interface MetricSpec {
  id: string;
  label: string;
  /** Optional deterministic threshold kind for built-in evaluation when no custom rule is bound. */
  kind?: "max_unsold_days" | "min_inventory" | "max_idle_cash";
  threshold?: number;
  unit?: string;
}

export interface ConstraintSpec {
  id: string;
  description: string;
  limit?: number;
}

export interface LongTermGoalInput {
  id: string;
  org: string;
  title: string;
  ownerRole: string;
  metrics: MetricSpec[];
  constraints: ConstraintSpec[];
  /** Host-registered read-only snapshot source ID. */
  snapshotSource: string;
  /** Optional host-registered deterministic rule ID (uses built-in metric evaluator if omitted). */
  ruleId?: string;
  /** Review period in ms (also default for cooldownMs and shortGoalDurationMs). */
  reviewPeriodMs: number;
  /** Cooldown period in ms after a short goal closes or exhausts (defaults to reviewPeriodMs). */
  cooldownMs?: number;
  /** Short goal deadline duration in ms (defaults to reviewPeriodMs; TL0 decision #8). */
  shortGoalDurationMs?: number;
  /** Maximum acceptable snapshot age in ms (defaults to reviewPeriodMs). */
  maxSnapshotAgeMs?: number;
  /** Optional #6 schedule definition; if omitted, an existing scheduleId must be supplied. */
  schedule?: Omit<ScheduleInput, "id">;
  /** Existing or desired #6 schedule ID. Defaults to "review:" + id. */
  scheduleId?: string;
}

export interface LongTermGoalRecord {
  id: string;
  project: string;
  org: string;
  title: string;
  ownerRole: string;
  metrics: MetricSpec[];
  constraints: ConstraintSpec[];
  snapshotSource: string;
  ruleId: string | null;
  scheduleId: string;
  reviewPeriodMs: number;
  cooldownMs: number;
  shortGoalDurationMs: number;
  maxSnapshotAgeMs: number;
  status: LongTermGoalStatus;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface BusinessSnapshot {
  source: string;
  at: number;
  data: Record<string, unknown>;
}

export type SnapshotReader = (now: number) => BusinessSnapshot | null | undefined;

export interface RuleFinding {
  metric: string;
  subject: string;
  gap: boolean;
  title: string;
  acceptance: string;
  assigneeRole?: string;
  rationale: string;
  /** "create_goal" (default when gap=true), "abandon_trade" (deliberate non-action), or "no_action". */
  recommendedAction?: "create_goal" | "abandon_trade" | "no_action";
}

export type DeterministicRule = (
  goal: LongTermGoalRecord,
  snapshot: BusinessSnapshot,
  now: number,
) => RuleFinding[];

export type InspectionStatus =
  | "gap_found"
  | "merged"
  | "cooldown"
  | "no_action"
  | "resolved"
  | "undetermined"
  | "host_notified";

export interface IssueTrackerRecord {
  project: string;
  longGoalId: string;
  issueKey: string;
  metric: string;
  subject: string;
  occurrence: number;
  activeGoalId: string | null;
  activeCreator: string | null;
  state: "open" | "resolved" | "exhausted";
  cooldownUntil: number | null;
  lastSeenAt: number;
  lastResolutionReason: string | null;
}

export interface InspectionRecord {
  id: string;
  project: string;
  longGoalId: string;
  scheduleId: string;
  slot: string | null;
  inspectorAgent: string;
  inspectorRole: string;
  snapshotSource: string | null;
  snapshotAt: number | null;
  snapshotHash: string | null;
  status: InspectionStatus;
  findings: RuleFinding[];
  basis: string;
  supplementNote: string | null;
  createdGoalIds: string[];
  closedGoalIds: string[];
  at: number;
}

export interface DutyAssessment {
  role: string;
  agent: string;
  checkedOnSchedule: boolean;
  basisRecorded: boolean;
  shortGoalAccepted: boolean | null;
  summary: string;
}

export interface DecisionBasis {
  snapshotSource: string;
  snapshotAt: number;
  snapshotHash: string;
  constraintsApplied: string[];
  decision: string;
  rationale: string;
}

export interface PnlReference {
  action: string;
  task: string;
  version: number;
  revenue: number;
  cost: number;
  profit: number;
  currency: string;
  outcomeAt: number;
}

export type ReviewKind = "periodic" | "abandoned_trade" | "loss_review" | "resolution";

export interface ReviewRecordInput {
  longGoalId: string;
  kind: ReviewKind;
  duty: DutyAssessment;
  decisionBasis: DecisionBasis;
  /** Optional ContractsV2 action ID; P&L is loaded strictly from ContractsV2 outcomes (TL0 #6). */
  pnlAction?: string;
}

export interface ReviewRecord {
  id: string;
  project: string;
  org: string;
  longGoalId: string;
  kind: ReviewKind;
  duty: DutyAssessment;
  decisionBasis: DecisionBasis;
  pnlRef: PnlReference | null;
  createdBy: string;
  at: number;
}

export type RoleAdjustmentKind = "recruit" | "transfer" | "downsize" | "pause" | "rebalance";

export interface RoleAdjustmentInput {
  longGoalId: string;
  targetRole: string;
  suggestionKind: RoleAdjustmentKind;
  rationale: string;
}

export interface RoleAdjustmentRecord {
  id: string;
  project: string;
  org: string;
  longGoalId: string;
  proposedBy: string;
  proposedRole: string;
  targetRole: string;
  suggestionKind: RoleAdjustmentKind;
  rationale: string;
  status: "proposed" | "approved" | "rejected";
  decidedBy: string | null;
  decidedAt: number | null;
  decisionNote: string | null;
  createdAt: number;
}

export interface ProactiveReviewOptions {
  now?: () => number;
  hostEventTopic?: string;
  busyTimeoutMs?: number;
}

const REVIEWS_SCHEMA = `
CREATE TABLE IF NOT EXISTS long_term_goals (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  org TEXT NOT NULL,
  title TEXT NOT NULL,
  owner_role TEXT NOT NULL,
  metrics TEXT NOT NULL,
  constraints TEXT NOT NULL,
  snapshot_source TEXT NOT NULL,
  rule_id TEXT,
  schedule_id TEXT NOT NULL,
  review_period_ms INTEGER NOT NULL,
  cooldown_ms INTEGER NOT NULL,
  short_goal_duration_ms INTEGER NOT NULL,
  max_snapshot_age_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS issue_trackers (
  project TEXT NOT NULL,
  long_goal_id TEXT NOT NULL,
  issue_key TEXT NOT NULL,
  metric TEXT NOT NULL,
  subject TEXT NOT NULL,
  occurrence INTEGER NOT NULL DEFAULT 0,
  active_goal_id TEXT,
  active_creator TEXT,
  state TEXT NOT NULL,
  cooldown_until INTEGER,
  last_seen_at INTEGER NOT NULL,
  last_resolution_reason TEXT,
  PRIMARY KEY (project, long_goal_id, issue_key)
);
CREATE TABLE IF NOT EXISTS inspections (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  long_goal_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  slot TEXT,
  inspector_agent TEXT NOT NULL,
  inspector_role TEXT NOT NULL,
  snapshot_source TEXT,
  snapshot_at INTEGER,
  snapshot_hash TEXT,
  status TEXT NOT NULL,
  findings TEXT NOT NULL,
  basis TEXT NOT NULL,
  supplement_note TEXT,
  created_goal_ids TEXT NOT NULL,
  closed_goal_ids TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS review_records (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  org TEXT NOT NULL,
  long_goal_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  duty TEXT NOT NULL,
  decision_basis TEXT NOT NULL,
  pnl_ref TEXT,
  created_by TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS role_adjustments (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  org TEXT NOT NULL,
  long_goal_id TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  proposed_role TEXT NOT NULL,
  target_role TEXT NOT NULL,
  suggestion_kind TEXT NOT NULL,
  rationale TEXT NOT NULL,
  status TEXT NOT NULL,
  decided_by TEXT,
  decided_at INTEGER,
  decision_note TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS processed_fires (
  project TEXT NOT NULL,
  long_goal_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  inspection_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (project, long_goal_id, schedule_id, slot)
);
CREATE TABLE IF NOT EXISTS review_goal_bindings (
  project TEXT NOT NULL,
  long_goal_id TEXT NOT NULL,
  goals_path TEXT NOT NULL,
  contract_project TEXT,
  contract_org TEXT,
  PRIMARY KEY (project, long_goal_id)
);
CREATE TABLE IF NOT EXISTS review_snapshot_files (
  project TEXT NOT NULL,
  source_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  registered_by TEXT NOT NULL,
  parent_realpath TEXT,
  parent_dev INTEGER,
  parent_ino INTEGER,
  PRIMARY KEY (project, source_id)
);
`;

class SnapshotFileError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

function snapshotFileReader(path: string, expectedParent: ParentDirIdentity | null): SnapshotReader {
  return () => {
    if (!expectedParent) {
      throw new SnapshotFileError("parent_identity_missing_reregister_required");
    }
    const result = readRegularFileWithParentCheck(path, expectedParent);
    if (result.kind === "missing") throw new SnapshotFileError("missing");
    if (result.kind === "invalid") throw new SnapshotFileError(result.reason);
    try {
      return JSON.parse(result.bytes.toString("utf8")) as BusinessSnapshot;
    } catch {
      throw new SnapshotFileError("invalid_json");
    }
  };
}

interface CyclePlan {
  undeterminedReason: string | null;
  detail?: string;
  snapshot?: { source: string; at: number; hash: string | null };
  ruleUndetermined: boolean;
  findings: RuleFinding[];
}

interface FindingResult {
  createdGoalIds: string[];
  closedGoalIds: string[];
  statuses: InspectionStatus[];
  basisParts: string[];
}

/** Record an inspection failure and alert without allowing reporting failures to escape. */
export function reportScheduledReviewError(board: Board, ref: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  try {
    const store = board.storeHandle();
    store.write(() => {
      const detail = JSON.stringify({ project: board.project, ref, error: message });
      store.record("review.inspection_failed", "schedule-host", ref, detail);
    });
  } catch {
    // The alert below is still emitted if the audit database is unavailable.
  }
  try {
    console.error("schedule-host inspection failed (" + board.project + "/" + ref + "): " + message);
  } catch {
    // Never interrupt the schedule loop.
  }
}

function positiveInt(v: number, label: string): number {
  if (!Number.isSafeInteger(v) || v < 1) {
    throw new ContractError("INVALID_CONTRACT", label + " must be a positive integer");
  }
  return v;
}

function nonEmpty(v: string, label: string, max = 2000): string {
  if (typeof v !== "string" || !v.trim() || v.length > max || v.includes("\0")) {
    throw new ContractError("INVALID_CONTRACT", "invalid " + label);
  }
  return v.trim();
}

function sha256Json(v: unknown): string {
  return createHash("sha256").update(JSON.stringify(v)).digest("hex");
}

/** Deterministic issue key: longGoalId + metric + subject. */
export function buildIssueKey(longGoalId: string, metric: string, subject: string): string {
  return longGoalId + ":" + metric + ":" + subject;
}

/** Deterministic short goal ID: derived from issueKey and occurrence so crash recovery is idempotent. */
export function deterministicShortGoalId(longGoalId: string, issueKey: string, occurrence: number): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([longGoalId, issueKey]))
    .digest("hex")
    .slice(0, 12);
  return "ltg-" + digest + "-" + occurrence;
}

/** Built-in deterministic evaluator for declarative MetricSpecs (zero model calls). */
function defaultEvaluateMetrics(goal: LongTermGoalRecord, snapshot: BusinessSnapshot): RuleFinding[] {
  const findings: RuleFinding[] = [];
  const data = snapshot.data as {
    items?: { id: string; name?: string; unsoldDays?: number; inventory?: number }[];
    idleCash?: number;
  };
  for (const m of goal.metrics) {
    if (m.kind === "max_unsold_days" && typeof m.threshold === "number") {
      for (const item of data.items ?? []) {
        if (typeof item.unsoldDays !== "number") continue;
        const gap = item.unsoldDays > m.threshold;
        findings.push({
          metric: m.id,
          subject: item.id,
          gap,
          title: gap
            ? `处理滞销商品 ${item.name ?? item.id}（连续 ${item.unsoldDays} 天未售出）`
            : `商品 ${item.name ?? item.id} 动销正常（${item.unsoldDays} 天）`,
          acceptance: `将商品 ${item.id} 连续未售天数降至 <= ${m.threshold} 天或形成合规清仓验收证据`,
          assigneeRole: goal.ownerRole,
          rationale: `unsoldDays=${item.unsoldDays} vs threshold=${m.threshold}`,
          recommendedAction: gap ? "create_goal" : "no_action",
        });
      }
    } else if (m.kind === "min_inventory" && typeof m.threshold === "number") {
      for (const item of data.items ?? []) {
        if (typeof item.inventory !== "number") continue;
        const gap = item.inventory < m.threshold;
        findings.push({
          metric: m.id,
          subject: item.id,
          gap,
          title: gap
            ? `补货商品 ${item.name ?? item.id}（库存 ${item.inventory} < ${m.threshold}）`
            : `商品 ${item.name ?? item.id} 库存充足（${item.inventory}）`,
          acceptance: `将商品 ${item.id} 库存补足至 >= ${m.threshold}`,
          assigneeRole: goal.ownerRole,
          rationale: `inventory=${item.inventory} vs threshold=${m.threshold}`,
          recommendedAction: gap ? "create_goal" : "no_action",
        });
      }
    } else if (m.kind === "max_idle_cash" && typeof m.threshold === "number") {
      if (typeof data.idleCash === "number") {
        const gap = data.idleCash > m.threshold;
        findings.push({
          metric: m.id,
          subject: "cash",
          gap,
          title: gap
            ? `配置闲置资金（当前 ${data.idleCash} > ${m.threshold}）`
            : `闲置资金在阈值内（${data.idleCash}）`,
          acceptance: `将闲置资金降至 <= ${m.threshold} 或提交合规资金配置方案`,
          assigneeRole: goal.ownerRole,
          rationale: `idleCash=${data.idleCash} vs threshold=${m.threshold}`,
          recommendedAction: gap ? "create_goal" : "no_action",
        });
      }
    }
  }
  return findings;
}

/**
 * Proactive review & long-term goal inspection service (#9).
 * Stores long-term goals, issue trackers, inspections, separated review records, and role adjustment
 * suggestions in a standalone reviews.sqlite without modifying board.sqlite schema.
 */
export class ProactiveReview {
  readonly project: string;
  readonly reviewsPath: string;
  private readonly db: Database;
  private readonly clock: () => number;
  private readonly hostEventTopic?: string;
  private readonly snapshotSources = new Map<string, SnapshotReader>();
  private readonly rules = new Map<string, DeterministicRule>();
  private activeCycle: ReviewCycle | null = null;

  constructor(
    readonly board: Board,
    readonly goals: Goals,
    reviewsPath: string,
    options: ProactiveReviewOptions = {},
  ) {
    // TL0 decision #8: refuse to enable when board schema < v7; never auto-migrate.
    if (board.schemaVersion < PROACTIVE_REVIEW_MIN_SCHEMA_VERSION) {
      throw new ContractError(
        "SCHEMA_UPGRADE_REQUIRED",
        "proactive review requires board schema v" +
          PROACTIVE_REVIEW_MIN_SCHEMA_VERSION +
          " (current v" +
          board.schemaVersion +
          "); stop writers and run: " +
          migrationCommand(board.storeHandle().path),
      );
    }
    this.project = board.project;
    this.reviewsPath = resolve(reviewsPath);
    this.clock = options.now ?? Date.now;
    this.hostEventTopic = options.hostEventTopic;

    mkdirSync(dirname(this.reviewsPath), { recursive: true, mode: 0o700 });
    const busyTimeout = options.busyTimeoutMs ?? 5000;
    if (!Number.isSafeInteger(busyTimeout) || busyTimeout < 0) {
      throw new ContractError("INVALID_CONTRACT", "invalid busyTimeoutMs");
    }
    this.db = new Database(this.reviewsPath, { create: true, strict: true });
    this.db.exec(
      "PRAGMA busy_timeout=" + busyTimeout + "; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
    );
    this.db.exec(REVIEWS_SCHEMA);
    ensureReviewRetrySchema(this.db);
    const files = this.db
      .query<
        {
          source_id: string;
          file_path: string;
          parent_realpath: string | null;
          parent_dev: number | null;
          parent_ino: number | null;
        },
        [string]
      >(
        "SELECT source_id,file_path,parent_realpath,parent_dev,parent_ino FROM review_snapshot_files WHERE project=?",
      )
      .all(this.project);
    for (const file of files) {
      const parent: ParentDirIdentity | null =
        file.parent_realpath !== null && file.parent_dev !== null && file.parent_ino !== null
          ? { realpath: file.parent_realpath, dev: file.parent_dev, ino: file.parent_ino }
          : null;
      this.snapshotSources.set(file.source_id, snapshotFileReader(file.file_path, parent));
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Resolve authoritative project host identically to #7 using ContractsV2.projectHosts() (TL0 #9).
   * Refuses with FORBIDDEN (no_project_host) when no organization exists.
   */
  resolveProjectHost(): { host: string | null; reason: string } {
    const orgs = this.board.contracts.projectHosts();
    if (orgs.length === 0) return { host: null, reason: "no_project_host" };
    const hosts = new Set(orgs.map((o) => o.host));
    if (hosts.size !== 1) return { host: null, reason: "project_host_ambiguous" };
    const first = orgs[0]!;
    const membership = new Membership(this.board, first.org, first.host);
    return { host: membership.host, reason: "" };
  }

  private requireProjectHost(actorInput: string): string {
    let actor: string | null = null;
    try {
      actor = name(actorInput);
    } catch {
      // audited below
    }
    const resolved = this.resolveProjectHost();
    let denied = resolved.host === null ? resolved.reason : "";
    if (!denied && (actor === null || actor !== resolved.host)) {
      denied = "actor_not_project_host";
    }
    if (denied) {
      const store = this.board.storeHandle();
      store.write(() => {
        store.record(
          "review.host_denied",
          actor,
          this.project,
          JSON.stringify({ claimedActor: actor, reason: denied }),
        );
      });
      throw new ContractError(
        "FORBIDDEN",
        "host operation denied (" +
          denied +
          ")" +
          (denied === "no_project_host" ? "; 请先创建组织、确定宿主，再执行宿主操作" : ""),
      );
    }
    return resolved.host!;
  }

  /** Host-only: register a trusted read-only business snapshot source (TL0 #7). */
  registerSnapshotSource(actor: string, sourceId: string, reader: SnapshotReader): void {
    this.requireProjectHost(actor);
    const id = name(sourceId);
    this.snapshotSources.set(id, reader);
  }

  /** Host-only: persist a read-only JSON snapshot file so a separate schedule-host process can inspect it. */
  registerSnapshotFileSource(actor: string, sourceId: string, filePath: string): void {
    const host = this.requireProjectHost(actor);
    const id = name(sourceId);
    const path = resolve(nonEmpty(filePath, "filePath", 4096));
    const parent = captureParentDirIdentity(path);
    this.db
      .query(
        `INSERT INTO review_snapshot_files(project,source_id,file_path,registered_by,parent_realpath,parent_dev,parent_ino) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(project,source_id) DO UPDATE SET
          file_path=excluded.file_path,
          registered_by=excluded.registered_by,
          parent_realpath=excluded.parent_realpath,
          parent_dev=excluded.parent_dev,
          parent_ino=excluded.parent_ino`,
      )
      .run(this.project, id, path, host, parent.realpath, parent.dev, parent.ino);
    this.snapshotSources.set(id, snapshotFileReader(path, parent));
  }

  /** Host-only: register a deterministic comparison rule (TL0 #2: zero model calls). */
  registerRule(actor: string, ruleId: string, rule: DeterministicRule): void {
    this.requireProjectHost(actor);
    const id = name(ruleId);
    this.rules.set(id, rule);
  }

  /** Host-only: create a long-term goal and optionally bind/create its #6 schedule. */
  createLongTermGoal(actor: string, input: LongTermGoalInput): LongTermGoalRecord {
    const host = this.requireProjectHost(actor);
    const id = name(input.id);
    const org = name(input.org);
    const title = nonEmpty(input.title, "title", 300);
    const ownerRole = name(input.ownerRole);
    const snapshotSource = name(input.snapshotSource);
    const ruleId = input.ruleId ? name(input.ruleId) : null;
    if (!Array.isArray(input.metrics) || input.metrics.length === 0) {
      throw new ContractError("INVALID_CONTRACT", "at least one metric is required");
    }
    if (!Array.isArray(input.constraints)) {
      throw new ContractError("INVALID_CONTRACT", "constraints must be an array");
    }
    const reviewPeriodMs = positiveInt(input.reviewPeriodMs, "reviewPeriodMs");
    const cooldownMs =
      input.cooldownMs !== undefined ? positiveInt(input.cooldownMs, "cooldownMs") : reviewPeriodMs;
    const shortGoalDurationMs =
      input.shortGoalDurationMs !== undefined
        ? positiveInt(input.shortGoalDurationMs, "shortGoalDurationMs")
        : reviewPeriodMs;
    const maxSnapshotAgeMs =
      input.maxSnapshotAgeMs !== undefined
        ? positiveInt(input.maxSnapshotAgeMs, "maxSnapshotAgeMs")
        : reviewPeriodMs;
    const scheduleId = name(input.scheduleId ?? "review:" + id);
    const now = this.clock();

    if (input.schedule) {
      this.board.defineSchedule({ ...input.schedule, id: scheduleId }, now);
    }

    const existing = this.db
      .query<{ id: string }, [string]>("SELECT id FROM long_term_goals WHERE id=?")
      .get(id);
    if (existing) {
      throw new ContractError("STATE_CONFLICT", "long-term goal " + id + " already exists");
    }

    this.db
      .query(
        `INSERT INTO long_term_goals(
          id,project,org,title,owner_role,metrics,constraints,snapshot_source,rule_id,schedule_id,
          review_period_ms,cooldown_ms,short_goal_duration_ms,max_snapshot_age_ms,status,created_by,created_at,updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        this.project,
        org,
        title,
        ownerRole,
        JSON.stringify(input.metrics),
        JSON.stringify(input.constraints),
        snapshotSource,
        ruleId,
        scheduleId,
        reviewPeriodMs,
        cooldownMs,
        shortGoalDurationMs,
        maxSnapshotAgeMs,
        "active",
        host,
        now,
        now,
      );

    const binding = this.goals.reviewBinding();
    this.db
      .query(
        "INSERT OR REPLACE INTO review_goal_bindings(project,long_goal_id,goals_path,contract_project,contract_org) VALUES (?,?,?,?,?)",
      )
      .run(
        this.project,
        id,
        binding.path === ":memory:" ? binding.path : resolve(binding.path),
        binding.contractProject,
        binding.contractOrg,
      );

    this.board.storeHandle().write(() => {
      this.board.storeHandle().record("review.long_goal_created", host, id, JSON.stringify({ org, ownerRole, scheduleId }));
    });
    return this.getLongTermGoal(id)!;
  }

  /** Host-only: pause or resume a long-term goal (long-term goals never auto-complete). */
  setLongTermGoalStatus(actor: string, idInput: string, status: LongTermGoalStatus): LongTermGoalRecord {
    const host = this.requireProjectHost(actor);
    const id = name(idInput);
    if (status !== "active" && status !== "paused") {
      throw new ContractError("INVALID_CONTRACT", "invalid status");
    }
    const existing = this.getLongTermGoal(id);
    if (!existing) throw new ContractError("STATE_CONFLICT", "unknown long-term goal " + id);
    const now = this.clock();
    this.db
      .query("UPDATE long_term_goals SET status=?, updated_at=? WHERE id=? AND project=?")
      .run(status, now, id, this.project);
    this.board.storeHandle().write(() => {
      this.board.storeHandle().record("review.long_goal_status", host, id, status);
    });
    return this.getLongTermGoal(id)!;
  }

  getLongTermGoal(idInput: string): LongTermGoalRecord | null {
    const id = name(idInput);
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM long_term_goals WHERE id=? AND project=?",
      )
      .get(id, this.project);
    return row ? this.toGoalRecord(row) : null;
  }

  listLongTermGoals(): LongTermGoalRecord[] {
    return this.db
      .query<Record<string, unknown>, [string]>(
        "SELECT * FROM long_term_goals WHERE project=? ORDER BY created_at ASC, id ASC",
      )
      .all(this.project)
      .map((r) => this.toGoalRecord(r));
  }

  private toGoalRecord(r: Record<string, unknown>): LongTermGoalRecord {
    return {
      id: r.id as string,
      project: r.project as string,
      org: r.org as string,
      title: r.title as string,
      ownerRole: r.owner_role as string,
      metrics: JSON.parse(r.metrics as string) as MetricSpec[],
      constraints: JSON.parse(r.constraints as string) as ConstraintSpec[],
      snapshotSource: r.snapshot_source as string,
      ruleId: (r.rule_id as string | null) ?? null,
      scheduleId: r.schedule_id as string,
      reviewPeriodMs: r.review_period_ms as number,
      cooldownMs: r.cooldown_ms as number,
      shortGoalDurationMs: r.short_goal_duration_ms as number,
      maxSnapshotAgeMs: r.max_snapshot_age_ms as number,
      status: r.status as LongTermGoalStatus,
      createdBy: r.created_by as string,
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
    };
  }

  /** Tick #6 schedules at `now` and execute deterministic inspections for any newly fired slots (TL0 #2). */
  runDueInspections(
    now = this.clock(),
    options: { scheduledHost?: boolean; longGoalIds?: ReadonlySet<string> } = {},
  ): InspectionRecord[] {
    const hosted = options.scheduledHost === true;
    if (!hosted) this.board.tickSchedules(now);
    const results: InspectionRecord[] = [];
    let goals: LongTermGoalRecord[];
    if (hosted) {
      // Parse each row separately so a malformed goal cannot block the other goals.
      goals = [];
      const rows = this.db
        .query<Record<string, unknown>, [string]>(
          "SELECT * FROM long_term_goals WHERE project=? ORDER BY created_at ASC, id ASC",
        )
        .all(this.project);
      for (const row of rows) {
        const id = String(row.id);
        if (options.longGoalIds && !options.longGoalIds.has(id)) continue;
        try {
          goals.push(this.toGoalRecord(row));
        } catch (error) {
          reportScheduledReviewError(this.board, id, error);
        }
      }
    } else {
      goals = this.listLongTermGoals();
    }
    for (const goal of goals) {
      if (goal.status !== "active") continue;
      try {
        const fires = this.board.scheduleFires(goal.scheduleId);
        for (const fire of fires) {
          if (fire.mode === "skipped") continue;
          const already = this.db
            .query<{ inspection_id: string }, [string, string, string, string]>(
              "SELECT inspection_id FROM processed_fires WHERE project=? AND long_goal_id=? AND schedule_id=? AND slot=?",
            )
            .get(this.project, goal.id, goal.scheduleId, fire.slot);
          if (already && !(hosted && already.inspection_id === "pending")) continue;
          if (!hosted) {
            const record = this.inspectGoal(goal.id, { now, slot: fire.slot });
            this.db.transaction(() => {
              this.db
                .query(
                  "INSERT OR IGNORE INTO processed_fires(project,long_goal_id,schedule_id,slot,inspection_id,at) VALUES (?,?,?,?,?,?)",
                )
                .run(this.project, goal.id, goal.scheduleId, fire.slot, record.id, now);
              this.recordLastRun(goal.id, goal.scheduleId, fire.slot, now);
            }).immediate();
            results.push(record);
            continue;
          }

          const cycle = makeReviewCycle(this.project, goal.id, goal.scheduleId, fire.slot);
          // The inspection itself may have committed just before a crash.
          if (savedCycleInspection(this.db, cycle)) {
            const saved = this.listInspections(goal.id).find((r) => r.id === "inspection-" + cycle.key)!;
            finishReviewCycle(this.db, cycle, saved.id, saved.at, true);
            results.push(saved);
            continue;
          }
          const attempts = beginReviewAttempt(this.db, cycle, this.board);
          if (attempts === null) continue;
          if (attempts === 0) {
            exhaustReviewCycle(
              this.db,
              this.board,
              cycle,
              Error("inspection interrupted; reached maximum of " + MAX_REVIEW_ATTEMPTS + " attempts"),
              now,
            );
            continue;
          }
          try {
            this.activeCycle = cycle;
            const record = this.inspectGoal(goal.id, { now, slot: fire.slot });
            finishReviewCycle(this.db, cycle, record.id, now, true);
            results.push(record);
          } catch (error) {
            this.activeCycle = null;
            failReviewAttempt(this.db, this.board, cycle, attempts, error, now);
            if (attempts < MAX_REVIEW_ATTEMPTS) break;
          } finally {
            this.activeCycle = null;
          }
        }
      } catch (error) {
        if (!hosted) throw error;
        reportScheduledReviewError(this.board, goal.id, error);
      }
    }
    return results;
  }

  private recordLastRun(longGoalId: string, scheduleId: string, slot: string, now: number): void {
    this.db
      .query(
        `INSERT INTO review_inspection_state(project,long_goal_id,last_run,schedule_id,last_slot) VALUES (?,?,?,?,?)
        ON CONFLICT(project,long_goal_id) DO UPDATE SET
          last_run=excluded.last_run,schedule_id=excluded.schedule_id,last_slot=excluded.last_slot`,
      )
      .run(this.project, longGoalId, now, scheduleId, slot);
  }

  private liveAppointeeForRole(org: string, role: string): { agent: string; hasDispatch: boolean } | null {
    const appts = this.board.contracts
      .listAppointments(this.project, org)
      .filter((a) => a.revokedAt === null && a.role === role);
    if (!appts.length) return null;
    const row = this.board
      .storeHandle()
      .one<{ roles: string }>(
        "SELECT roles FROM contract_orgs WHERE project=? AND org=?",
        this.project,
        org,
      );
    const roles = row ? (JSON.parse(row.roles) as Record<string, Capability[]>) : {};
    const caps = roles[role] ?? [];
    return { agent: appts[0]!.agent, hasDispatch: caps.includes("dispatch") };
  }

  private readShortGoalState(goalId: string): { state: string; creator: string; deadline: number } | null {
    // Advance any expired ACTIVE/BLOCKED goals to BUDGET_EXHAUSTED first.
    this.goals.pendingNotices();
    try {
      const parsed = JSON.parse(this.goals.status(goalId)) as {
        state: string;
        creator: string;
        deadline: number;
      };
      return parsed;
    } catch {
      return null;
    }
  }

  private notifyHost(action: string, ref: string, detail: Record<string, unknown>): void {
    const cycle = this.activeCycle;
    const store = this.board.storeHandle();
    let host = this.resolveProjectHost().host ?? "unresolved";
    let eventKey = action + ":" + ref + ":" + this.clock();
    if (cycle) {
      const suffix = action === "review.undetermined" ? "inspection" : "finding:" + (cycle.findingIndex ?? 0);
      const key = cycle.key + ":" + suffix + ":" + action;
      const recorded = recordReviewAuditOnce(this.board, action, host, ref, key, detail);
      host = recorded.agent;
      eventKey = "review:" + key;
    } else {
      store.write(() => {
        store.record(action, host, ref, JSON.stringify(detail));
      });
    }
    const topic =
      this.hostEventTopic ??
      (detail.detail === "parent_identity_missing_reregister_required" ? "alerts" : undefined);
    if (topic && host !== "unresolved") {
      try {
        this.board.publish(
          host,
          {
            topic,
            type:
              detail.detail === "parent_identity_missing_reregister_required"
                ? "review.snapshot_reregister_required"
                : action,
            summary:
              detail.detail === "parent_identity_missing_reregister_required"
                ? "快照源缺少父目录身份，需要宿主重新登记: " + ref
                : action + " " + ref,
          },
          eventKey,
        );
      } catch {
        // Best-effort event publication; audit record is already persisted.
      }
    }
  }

  /**
   * Execute one deterministic inspection for a long-term goal.
   * Zero model calls. Handles missing/stale snapshots, gap detection, merging, cooldown,
   * deadline/command exhaustion, crash-safe idempotent short goal creation, and resolution.
   */
  inspectGoal(
    longGoalIdInput: string,
    options: { now?: number; slot?: string | null; supplementNote?: string } = {},
  ): InspectionRecord {
    const goal = this.getLongTermGoal(longGoalIdInput);
    if (!goal) throw new ContractError("STATE_CONFLICT", "unknown long-term goal " + longGoalIdInput);
    if (goal.status !== "active") {
      throw new ContractError("STATE_CONFLICT", "long-term goal " + goal.id + " is paused");
    }

    const now = options.now ?? this.clock();
    const slot = options.slot ?? null;
    const supplementNote = options.supplementNote ? nonEmpty(options.supplementNote, "supplementNote", 1000) : null;
    const appointee = this.liveAppointeeForRole(goal.org, goal.ownerRole);
    const inspectorAgent = appointee?.agent ?? "unassigned";
    const cycle = this.activeCycle?.longGoalId === goal.id && this.activeCycle.slot === slot
      ? this.activeCycle
      : null;
    const inspectionId = cycle ? "inspection-" + cycle.key : crypto.randomUUID();
    const savedPlan = cycle ? journalGet<CyclePlan>(this.db, cycle, "plan") : null;

    // 1. Read host-registered read-only snapshot source (TL0 #7).
    const reader = this.snapshotSources.get(goal.snapshotSource);
    let snapshot: BusinessSnapshot | null = null;
    let undeterminedReason: string | null = null;
    let snapshotDetail: string | undefined;
    if (savedPlan) {
      undeterminedReason = savedPlan.undeterminedReason;
      snapshotDetail = savedPlan.detail;
      if (savedPlan.snapshot) {
        snapshot = { source: savedPlan.snapshot.source, at: savedPlan.snapshot.at, data: {} };
      }
    } else if (!reader) {
      undeterminedReason = "snapshot_source_unregistered";
    } else {
      try {
        const res = reader(now);
        if (!res || typeof res.at !== "number" || !Number.isFinite(res.at) || !res.data) {
          undeterminedReason = "snapshot_missing";
        } else if (now - res.at > goal.maxSnapshotAgeMs) {
          undeterminedReason = "snapshot_stale";
        } else {
          snapshot = res;
        }
      } catch (error) {
        undeterminedReason = "snapshot_read_error";
        if (error instanceof SnapshotFileError) snapshotDetail = error.reason;
      }
    }

    if (!snapshot || undeterminedReason) {
      const reason = undeterminedReason ?? "snapshot_missing";
      if (cycle && !savedPlan) {
        journalPut(this.db, cycle, "plan", {
          undeterminedReason: reason,
          ...(snapshotDetail ? { detail: snapshotDetail } : {}),
          ruleUndetermined: false,
          findings: [],
        } satisfies CyclePlan);
      }
      this.notifyHost("review.undetermined", goal.id, {
        longGoalId: goal.id,
        snapshotSource: goal.snapshotSource,
        reason,
        ...(snapshotDetail ? { detail: snapshotDetail } : {}),
      });
      return this.saveInspection({
        id: inspectionId,
        project: this.project,
        longGoalId: goal.id,
        scheduleId: goal.scheduleId,
        slot,
        inspectorAgent,
        inspectorRole: goal.ownerRole,
        snapshotSource: goal.snapshotSource,
        snapshotAt: null,
        snapshotHash: null,
        status: "undetermined",
        findings: [],
        basis: "无法判断：" + reason + (snapshotDetail ? " (" + snapshotDetail + ")" : ""),
        supplementNote,
        createdGoalIds: [],
        closedGoalIds: [],
        at: now,
      });
    }

    const snapshotHash = savedPlan?.snapshot?.hash ?? sha256Json(snapshot.data);

    // 2. Run deterministic rule (TL0 #2: zero model calls).
    const rule = goal.ruleId ? this.rules.get(goal.ruleId) : undefined;
    const ruleUndetermined = savedPlan ? savedPlan.ruleUndetermined : !!goal.ruleId && !rule;
    if (ruleUndetermined) {
      if (cycle && !savedPlan) {
        journalPut(this.db, cycle, "plan", {
          undeterminedReason: null,
          snapshot: { source: snapshot.source, at: snapshot.at, hash: snapshotHash },
          ruleUndetermined: true,
          findings: [],
        } satisfies CyclePlan);
      }
      this.notifyHost("review.undetermined", goal.id, {
        longGoalId: goal.id,
        ruleId: goal.ruleId,
        reason: "rule_unregistered",
      });
      return this.saveInspection({
        id: inspectionId,
        project: this.project,
        longGoalId: goal.id,
        scheduleId: goal.scheduleId,
        slot,
        inspectorAgent,
        inspectorRole: goal.ownerRole,
        snapshotSource: snapshot.source,
        snapshotAt: snapshot.at,
        snapshotHash,
        status: "undetermined",
        findings: [],
        basis: "无法判断：rule_unregistered",
        supplementNote,
        createdGoalIds: [],
        closedGoalIds: [],
        at: now,
      });
    }
    const findings = savedPlan
      ? savedPlan.findings
      : rule ? rule(goal, snapshot, now) : defaultEvaluateMetrics(goal, snapshot);
    if (cycle && !savedPlan) {
      journalPut(this.db, cycle, "plan", {
        undeterminedReason: null,
        snapshot: { source: snapshot.source, at: snapshot.at, hash: snapshotHash },
        ruleUndetermined: false,
        findings,
      } satisfies CyclePlan);
    }

    const createdGoalIds: string[] = [];
    const closedGoalIds: string[] = [];
    const statuses = new Set<InspectionStatus>();
    const basisParts: string[] = [];

    let findingIndex = -1;
    let pending:
      | { index: number; created: number; closed: number; basis: number; statuses: Set<InspectionStatus> }
      | null = null;
    const checkpoint = () => {
      if (!cycle || !pending) return;
      const before = pending.statuses;
      journalPut(this.db, cycle, "finding:" + pending.index + ":done", {
        createdGoalIds: createdGoalIds.slice(pending.created),
        closedGoalIds: closedGoalIds.slice(pending.closed),
        statuses: [...statuses].filter((status) => !before.has(status)),
        basisParts: basisParts.slice(pending.basis),
      } satisfies FindingResult);
      pending = null;
    };

    for (const f of findings) {
      checkpoint();
      findingIndex++;
      if (cycle) cycle.findingIndex = findingIndex;
      const issueKey = buildIssueKey(goal.id, f.metric, f.subject);
      if (cycle) {
        const done = journalGet<FindingResult>(this.db, cycle, "finding:" + findingIndex + ":done");
        if (done) {
          createdGoalIds.push(...done.createdGoalIds);
          closedGoalIds.push(...done.closedGoalIds);
          for (const status of done.statuses) statuses.add(status);
          basisParts.push(...done.basisParts);
          continue;
        }
        pending = {
          index: findingIndex,
          created: createdGoalIds.length,
          closed: closedGoalIds.length,
          basis: basisParts.length,
          statuses: new Set(statuses),
        };

        // Recover effects committed by an interrupted attempt of this same finding.
        const intent = journalGet<{
          kind: "create" | "cancel" | "notify";
          id?: string;
          tracker?: IssueTrackerRecord;
        }>(this.db, cycle, "finding:" + findingIndex + ":intent");
        if (intent?.kind === "notify") {
          statuses.add("host_notified");
          basisParts.push(issueKey + ": 负责岗位 " + goal.ownerRole + " 无 dispatch 能力，已通知宿主");
          continue;
        }
        if (intent?.kind === "create" && intent.id) {
          const current = this.getIssueTracker(goal.id, issueKey);
          if (current?.activeGoalId === intent.id) {
            createdGoalIds.push(intent.id);
            statuses.add("gap_found");
            basisParts.push(issueKey + ": 创建/关联短目标 " + intent.id);
            continue;
          }
        }
        if (intent?.kind === "cancel" && intent.id && intent.tracker) {
          const state = this.readShortGoalState(intent.id);
          if (state?.state === "CANCELLED") {
            this.upsertIssueTracker({
              ...intent.tracker,
              activeGoalId: null,
              activeCreator: null,
              state: "resolved",
              cooldownUntil: now + goal.cooldownMs,
              lastSeenAt: now,
              lastResolutionReason: f.rationale,
            });
            closedGoalIds.push(intent.id);
            statuses.add("resolved");
            basisParts.push(issueKey + ": 已解除并关闭短目标 " + intent.id + "（" + f.rationale + "）");
            continue;
          }
        }
      }
      const tracker = this.getIssueTracker(goal.id, issueKey);
      const activeGoal = tracker?.activeGoalId ? this.readShortGoalState(tracker.activeGoalId) : null;

      // Reconcile terminal states on previously active short goals first (TL0 #5).
      let effectiveTracker = tracker;
      if (tracker && tracker.activeGoalId && activeGoal && activeGoal.state !== "ACTIVE" && activeGoal.state !== "BLOCKED") {
        const isExhausted = activeGoal.state === "BUDGET_EXHAUSTED";
        const newState: IssueTrackerRecord["state"] = isExhausted
          ? "exhausted"
          : activeGoal.state === "SUCCEEDED" && !f.gap
            ? "resolved"
            : tracker.state === "open"
              ? "exhausted"
              : tracker.state;
        const cooldownBase = isExhausted ? Math.min(now, activeGoal.deadline) : now;
        const cooldownUntil = cooldownBase + goal.cooldownMs;
        effectiveTracker = this.upsertIssueTracker({
          project: this.project,
          longGoalId: goal.id,
          issueKey,
          metric: f.metric,
          subject: f.subject,
          occurrence: tracker.occurrence,
          activeGoalId: null,
          activeCreator: null,
          state: newState,
          cooldownUntil,
          lastSeenAt: now,
          lastResolutionReason: isExhausted
            ? "short_goal_budget_exhausted_not_resolved"
            : "short_goal_" + activeGoal.state.toLowerCase(),
        });
      }

      if (!f.gap) {
        // Problem resolved or no gap.
        if (effectiveTracker?.activeGoalId && activeGoal && (activeGoal.state === "ACTIVE" || activeGoal.state === "BLOCKED")) {
          // TL0 #4: close active short goal via CANCEL by creator, recording resolution basis.
          const creator = effectiveTracker.activeCreator ?? activeGoal.creator;
          const cancelReq = cycle
            ? "pr:" + effectiveTracker.activeGoalId + ":cancel:" + cycle.key
            : "pr:" + effectiveTracker.activeGoalId + ":cancel:" + now;
          if (cycle) {
            journalPut(this.db, cycle, "finding:" + findingIndex + ":intent", {
              kind: "cancel",
              id: effectiveTracker.activeGoalId,
              tracker: effectiveTracker,
            });
          }
          this.goals.command(
            creator,
            "CANCEL " + effectiveTracker.activeGoalId + " 问题已解除：" + f.rationale,
            cancelReq,
          );
          closedGoalIds.push(effectiveTracker.activeGoalId);
          this.upsertIssueTracker({
            ...effectiveTracker,
            activeGoalId: null,
            activeCreator: null,
            state: "resolved",
            cooldownUntil: now + goal.cooldownMs,
            lastSeenAt: now,
            lastResolutionReason: f.rationale,
          });
          statuses.add("resolved");
          basisParts.push(`${issueKey}: 已解除并关闭短目标 ${effectiveTracker.activeGoalId}（${f.rationale}）`);
        } else if (effectiveTracker && effectiveTracker.state !== "resolved") {
          // Short goal already ended via normal acceptance (SUCCEEDED) or exhausted earlier; mark resolved now.
          this.upsertIssueTracker({
            ...effectiveTracker,
            activeGoalId: null,
            activeCreator: null,
            state: "resolved",
            cooldownUntil: effectiveTracker.cooldownUntil ?? now + goal.cooldownMs,
            lastSeenAt: now,
            lastResolutionReason: f.rationale,
          });
          statuses.add("resolved");
          basisParts.push(`${issueKey}: 已解除（${f.rationale}）`);
        } else {
          statuses.add("no_action");
          basisParts.push(`${issueKey}: 无需行动（${f.rationale}）`);
        }
        continue;
      }

      // Gap exists.
      if (f.recommendedAction === "abandon_trade" || f.recommendedAction === "no_action") {
        statuses.add("no_action");
        basisParts.push(`${issueKey}: 决定不行动（${f.rationale}）`);
        continue;
      }

      // Merge into still-open short goal (TL0 #4).
      if (effectiveTracker?.activeGoalId && activeGoal && (activeGoal.state === "ACTIVE" || activeGoal.state === "BLOCKED")) {
        this.upsertIssueTracker({ ...effectiveTracker, lastSeenAt: now });
        statuses.add("merged");
        basisParts.push(`${issueKey}: 合并至未结束短目标 ${effectiveTracker.activeGoalId}`);
        continue;
      }

      // Respect cooldown (TL0 #4 & #5).
      if (effectiveTracker?.cooldownUntil && now < effectiveTracker.cooldownUntil) {
        this.upsertIssueTracker({ ...effectiveTracker, lastSeenAt: now });
        statuses.add("cooldown");
        basisParts.push(`${issueKey}: 冷却中直至 ${effectiveTracker.cooldownUntil}`);
        continue;
      }

      // TL0 #3: responsible role with dispatch capability creates short goal; otherwise notify host.
      if (!appointee || !appointee.hasDispatch) {
        this.notifyHost("review.dispatch_missing", goal.id, {
          longGoalId: goal.id,
          issueKey,
          ownerRole: goal.ownerRole,
          reason: !appointee ? "no_live_appointee" : "role_lacks_dispatch",
        });
        if (cycle) {
          journalPut(this.db, cycle, "finding:" + findingIndex + ":intent", { kind: "notify" });
        }
        statuses.add("host_notified");
        basisParts.push(`${issueKey}: 负责岗位 ${goal.ownerRole} 无 dispatch 能力，已通知宿主`);
        continue;
      }

      // Crash-safe deterministic short goal creation (Design §4 & §10 #10).
      const nextOccurrence = (effectiveTracker?.occurrence ?? 0) + 1;
      const shortGoalId = deterministicShortGoalId(goal.id, issueKey, nextOccurrence);
      const existingGoal = this.readShortGoalState(shortGoalId);
      const assignee = f.assigneeRole ?? goal.ownerRole;

      if (cycle) {
        journalPut(this.db, cycle, "finding:" + findingIndex + ":intent", { kind: "create", id: shortGoalId });
      }
      const taskCommand =
        "TASK " + shortGoalId + " t1 " + f.title + "（负责人岗位：" + assignee + "；验收：" + f.acceptance + "）";
      if (!existingGoal) {
        const objective = `[${goal.id}] ${f.title} | 负责人岗位: ${assignee} | 验收标准: ${f.acceptance}`;
        this.goals.command(
          appointee.agent,
          "GOPEN " + shortGoalId + " " + objective,
          "pr:" + shortGoalId + ":gopen",
          { durationMs: goal.shortGoalDurationMs },
        );
        this.goals.command(
          appointee.agent,
          taskCommand,
          "pr:" + shortGoalId + ":task",
        );
      } else if (cycle) {
        // GOPEN and TASK are separate commands; complete a missing task after a crash.
        const full = JSON.parse(this.goals.status(shortGoalId)) as {
          state: string;
          creator: string;
          tasks: unknown[];
        };
        if (full.state === "ACTIVE" && Array.isArray(full.tasks) && full.tasks.length === 0) {
          this.goals.command(full.creator, taskCommand, "pr:" + shortGoalId + ":task");
        }
      }

      this.upsertIssueTracker({
        project: this.project,
        longGoalId: goal.id,
        issueKey,
        metric: f.metric,
        subject: f.subject,
        occurrence: nextOccurrence,
        activeGoalId: shortGoalId,
        activeCreator: existingGoal?.creator ?? appointee.agent,
        state: "open",
        cooldownUntil: null,
        lastSeenAt: now,
        lastResolutionReason: null,
      });
      createdGoalIds.push(shortGoalId);
      statuses.add("gap_found");
      basisParts.push(`${issueKey}: 创建/关联短目标 ${shortGoalId}（第 ${nextOccurrence} 次）`);
    }

    checkpoint();

    const overallStatus: InspectionStatus =
      statuses.has("gap_found")
        ? "gap_found"
        : statuses.has("host_notified")
          ? "host_notified"
          : statuses.has("merged")
            ? "merged"
            : statuses.has("cooldown")
              ? "cooldown"
              : statuses.has("resolved")
                ? "resolved"
                : "no_action";

    return this.saveInspection({
      id: inspectionId,
      project: this.project,
      longGoalId: goal.id,
      scheduleId: goal.scheduleId,
      slot,
      inspectorAgent,
      inspectorRole: goal.ownerRole,
      snapshotSource: snapshot.source,
      snapshotAt: snapshot.at,
      snapshotHash,
      status: overallStatus,
      findings,
      basis: basisParts.length ? basisParts.join("; ") : "无异常指标，无需行动",
      supplementNote,
      createdGoalIds,
      closedGoalIds,
      at: now,
    });
  }

  private saveInspection(rec: InspectionRecord): InspectionRecord {
    if (this.activeCycle && rec.id === "inspection-" + this.activeCycle.key &&
        savedCycleInspection(this.db, this.activeCycle)) {
      return this.listInspections(rec.longGoalId).find((r) => r.id === rec.id)!;
    }
    this.db
      .query(
         `INSERT INTO inspections(
          id,project,long_goal_id,schedule_id,slot,inspector_agent,inspector_role,
          snapshot_source,snapshot_at,snapshot_hash,status,findings,basis,supplement_note,
          created_goal_ids,closed_goal_ids,at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        rec.id,
        rec.project,
        rec.longGoalId,
        rec.scheduleId,
        rec.slot,
        rec.inspectorAgent,
        rec.inspectorRole,
        rec.snapshotSource,
        rec.snapshotAt,
        rec.snapshotHash,
        rec.status,
        JSON.stringify(rec.findings),
        rec.basis,
        rec.supplementNote,
        JSON.stringify(rec.createdGoalIds),
        JSON.stringify(rec.closedGoalIds),
        rec.at,
      );
    return rec;
  }

  listInspections(longGoalId?: string): InspectionRecord[] {
    const rows = longGoalId
      ? this.db
          .query<Record<string, unknown>, [string, string]>(
            "SELECT * FROM inspections WHERE project=? AND long_goal_id=? ORDER BY at ASC, rowid ASC",
          )
          .all(this.project, name(longGoalId))
      : this.db
          .query<Record<string, unknown>, [string]>(
            "SELECT * FROM inspections WHERE project=? ORDER BY at ASC, rowid ASC",
          )
          .all(this.project);
    return rows.map((r) => ({
      id: r.id as string,
      project: r.project as string,
      longGoalId: r.long_goal_id as string,
      scheduleId: r.schedule_id as string,
      slot: (r.slot as string | null) ?? null,
      inspectorAgent: r.inspector_agent as string,
      inspectorRole: r.inspector_role as string,
      snapshotSource: (r.snapshot_source as string | null) ?? null,
      snapshotAt: (r.snapshot_at as number | null) ?? null,
      snapshotHash: (r.snapshot_hash as string | null) ?? null,
      status: r.status as InspectionStatus,
      findings: JSON.parse(r.findings as string) as RuleFinding[],
      basis: r.basis as string,
      supplementNote: (r.supplement_note as string | null) ?? null,
      createdGoalIds: JSON.parse(r.created_goal_ids as string) as string[],
      closedGoalIds: JSON.parse(r.closed_goal_ids as string) as string[],
      at: r.at as number,
    }));
  }

  getIssueTracker(longGoalIdInput: string, issueKey: string): IssueTrackerRecord | null {
    const row = this.db
      .query<Record<string, unknown>, [string, string, string]>(
        "SELECT * FROM issue_trackers WHERE project=? AND long_goal_id=? AND issue_key=?",
      )
      .get(this.project, name(longGoalIdInput), issueKey);
    if (!row) return null;
    return {
      project: row.project as string,
      longGoalId: row.long_goal_id as string,
      issueKey: row.issue_key as string,
      metric: row.metric as string,
      subject: row.subject as string,
      occurrence: row.occurrence as number,
      activeGoalId: (row.active_goal_id as string | null) ?? null,
      activeCreator: (row.active_creator as string | null) ?? null,
      state: row.state as IssueTrackerRecord["state"],
      cooldownUntil: (row.cooldown_until as number | null) ?? null,
      lastSeenAt: row.last_seen_at as number,
      lastResolutionReason: (row.last_resolution_reason as string | null) ?? null,
    };
  }

  private upsertIssueTracker(rec: IssueTrackerRecord): IssueTrackerRecord {
    this.db
      .query(
        `INSERT INTO issue_trackers(
          project,long_goal_id,issue_key,metric,subject,occurrence,active_goal_id,active_creator,
          state,cooldown_until,last_seen_at,last_resolution_reason
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(project,long_goal_id,issue_key) DO UPDATE SET
          occurrence=excluded.occurrence,
          active_goal_id=excluded.active_goal_id,
          active_creator=excluded.active_creator,
          state=excluded.state,
          cooldown_until=excluded.cooldown_until,
          last_seen_at=excluded.last_seen_at,
          last_resolution_reason=excluded.last_resolution_reason`,
      )
      .run(
        rec.project,
        rec.longGoalId,
        rec.issueKey,
        rec.metric,
        rec.subject,
        rec.occurrence,
        rec.activeGoalId,
        rec.activeCreator,
        rec.state,
        rec.cooldownUntil,
        rec.lastSeenAt,
        rec.lastResolutionReason,
      );
    return rec;
  }

  /**
   * Record a stage review with duty, decisionBasis, and ContractsV2 P&L reference strictly separated (TL0 #6).
   * P&L is never recomputed here: when pnlAction is provided, it is verified and copied from ContractsV2 outcomes.
   */
  recordReview(actorInput: string, input: ReviewRecordInput): ReviewRecord {
    const actor = name(actorInput);
    const goal = this.getLongTermGoal(input.longGoalId);
    if (!goal) throw new ContractError("STATE_CONFLICT", "unknown long-term goal " + input.longGoalId);

    const host = this.resolveProjectHost().host;
    const live = this.board.contracts
      .listAppointments(this.project, goal.org)
      .some((a) => a.revokedAt === null && a.agent === actor);
    if (actor !== host && !live) {
      throw new ContractError("FORBIDDEN", "actor " + actor + " is not authorized to record review");
    }

    let pnlRef: PnlReference | null = null;
    if (input.pnlAction !== undefined) {
      const actionId = name(input.pnlAction);
      const st = this.board.contracts.report(this.project, goal.org, actionId);
      if (!st.outcome) {
        throw new ContractError(
          "STATE_CONFLICT",
          "contract outcome not found for action " + actionId,
        );
      }
      pnlRef = {
        action: actionId,
        task: st.outcome.task,
        version: st.outcome.version,
        revenue: st.outcome.revenue,
        cost: st.outcome.cost,
        profit: st.outcome.profit,
        currency: st.outcome.currency,
        outcomeAt: st.outcome.at,
      };
    }

    const id = crypto.randomUUID();
    const now = this.clock();
    this.db
      .query(
        `INSERT INTO review_records(id,project,org,long_goal_id,kind,duty,decision_basis,pnl_ref,created_by,at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        this.project,
        goal.org,
        goal.id,
        input.kind,
        JSON.stringify(input.duty),
        JSON.stringify(input.decisionBasis),
        pnlRef ? JSON.stringify(pnlRef) : null,
        actor,
        now,
      );

    this.board.storeHandle().write(() => {
      this.board
        .storeHandle()
        .record("review.recorded", actor, id, JSON.stringify({ longGoalId: goal.id, kind: input.kind, pnlAction: pnlRef?.action ?? null }));
    });
    return {
      id,
      project: this.project,
      org: goal.org,
      longGoalId: goal.id,
      kind: input.kind,
      duty: input.duty,
      decisionBasis: input.decisionBasis,
      pnlRef,
      createdBy: actor,
      at: now,
    };
  }

  listReviews(longGoalId?: string): ReviewRecord[] {
    const rows = longGoalId
      ? this.db
          .query<Record<string, unknown>, [string, string]>(
            "SELECT * FROM review_records WHERE project=? AND long_goal_id=? ORDER BY at ASC, rowid ASC",
          )
          .all(this.project, name(longGoalId))
      : this.db
          .query<Record<string, unknown>, [string]>(
            "SELECT * FROM review_records WHERE project=? ORDER BY at ASC, rowid ASC",
          )
          .all(this.project);
    return rows.map((r) => ({
      id: r.id as string,
      project: r.project as string,
      org: r.org as string,
      longGoalId: r.long_goal_id as string,
      kind: r.kind as ReviewKind,
      duty: JSON.parse(r.duty as string) as DutyAssessment,
      decisionBasis: JSON.parse(r.decision_basis as string) as DecisionBasis,
      pnlRef: r.pnl_ref ? (JSON.parse(r.pnl_ref as string) as PnlReference) : null,
      createdBy: r.created_by as string,
      at: r.at as number,
    }));
  }

  /**
   * Propose a role adjustment (TL0 #7): records a suggestion ONLY; never modifies appointments or membership.
   */
  proposeRoleAdjustment(actorInput: string, input: RoleAdjustmentInput): RoleAdjustmentRecord {
    const actor = name(actorInput);
    const goal = this.getLongTermGoal(input.longGoalId);
    if (!goal) throw new ContractError("STATE_CONFLICT", "unknown long-term goal " + input.longGoalId);
    const host = this.resolveProjectHost().host;
    const liveAppt = this.board.contracts
      .listAppointments(this.project, goal.org)
      .find((a) => a.revokedAt === null && a.agent === actor);
    if (actor !== host && !liveAppt) {
      throw new ContractError("FORBIDDEN", "actor " + actor + " cannot propose role adjustment");
    }

    const id = crypto.randomUUID();
    const now = this.clock();
    const targetRole = name(input.targetRole);
    const rationale = nonEmpty(input.rationale, "rationale", 1000);
    const proposedRole = liveAppt?.role ?? "host";

    this.db
      .query(
        `INSERT INTO role_adjustments(
          id,project,org,long_goal_id,proposed_by,proposed_role,target_role,suggestion_kind,
          rationale,status,decided_by,decided_at,decision_note,created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        this.project,
        goal.org,
        goal.id,
        actor,
        proposedRole,
        targetRole,
        input.suggestionKind,
        rationale,
        "proposed",
        null,
        null,
        null,
        now,
      );

    this.board.storeHandle().write(() => {
      this.board
        .storeHandle()
        .record(
          "review.role_adjustment_proposed",
          actor,
          id,
          JSON.stringify({ longGoalId: goal.id, targetRole, suggestionKind: input.suggestionKind }),
        );
    });
    return this.listRoleAdjustments(goal.id).find((x) => x.id === id)!;
  }

  /** Host-only: approve or reject a role adjustment suggestion (still does not auto-mutate appointments; host runs #4). */
  decideRoleAdjustment(
    actor: string,
    idInput: string,
    decision: "approved" | "rejected",
    note = "",
  ): RoleAdjustmentRecord {
    const host = this.requireProjectHost(actor);
    const id = name(idInput);
    if (decision !== "approved" && decision !== "rejected") {
      throw new ContractError("INVALID_CONTRACT", "decision must be approved or rejected");
    }
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM role_adjustments WHERE id=? AND project=?",
      )
      .get(id, this.project);
    if (!row) throw new ContractError("STATE_CONFLICT", "unknown role adjustment " + id);
    if (row.status !== "proposed") {
      throw new ContractError("STATE_CONFLICT", "role adjustment " + id + " already decided");
    }
    const now = this.clock();
    this.db
      .query(
        "UPDATE role_adjustments SET status=?, decided_by=?, decided_at=?, decision_note=? WHERE id=? AND project=?",
      )
      .run(decision, host, now, note.trim() || null, id, this.project);

    this.board.storeHandle().write(() => {
      this.board
        .storeHandle()
        .record("review.role_adjustment_decided", host, id, JSON.stringify({ decision }));
    });
    return this.listRoleAdjustments().find((x) => x.id === id)!;
  }

  listRoleAdjustments(longGoalId?: string): RoleAdjustmentRecord[] {
    const rows = longGoalId
      ? this.db
          .query<Record<string, unknown>, [string, string]>(
            "SELECT * FROM role_adjustments WHERE project=? AND long_goal_id=? ORDER BY created_at ASC, rowid ASC",
          )
          .all(this.project, name(longGoalId))
      : this.db
          .query<Record<string, unknown>, [string]>(
            "SELECT * FROM role_adjustments WHERE project=? ORDER BY created_at ASC, rowid ASC",
          )
          .all(this.project);
    return rows.map((r) => ({
      id: r.id as string,
      project: r.project as string,
      org: r.org as string,
      longGoalId: r.long_goal_id as string,
      proposedBy: r.proposed_by as string,
      proposedRole: r.proposed_role as string,
      targetRole: r.target_role as string,
      suggestionKind: r.suggestion_kind as RoleAdjustmentKind,
      rationale: r.rationale as string,
      status: r.status as RoleAdjustmentRecord["status"],
      decidedBy: (r.decided_by as string | null) ?? null,
      decidedAt: (r.decided_at as number | null) ?? null,
      decisionNote: (r.decision_note as string | null) ?? null,
      createdAt: r.created_at as number,
    }));
  }
}
