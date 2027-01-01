import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  assertNoInvisibleCharacters,
  detectFreeTextMoneyRisk,
  MAX_DELEGATION_TEXT_LENGTH,
  parseCapitalSlot,
} from "./capital-parser";
export {
  assertNoInvisibleCharacters,
  delegationSkeleton,
  detectFreeTextMoneyRisk,
  MAX_DELEGATION_TEXT_LENGTH,
  parseCapitalSlot,
} from "./capital-parser";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Board } from "./board";
import type { ClientRegistry } from "./client-auth";
import { name } from "./contracts";
import { ContractError } from "./contracts-v2";
import { Goals } from "./goals";
import { type ParentDirIdentity, readRegularFileWithParentCheck } from "./handover";
import {
  DEFAULT_HEARTBEAT_MAX_AGE_MS,
  type HostLivenessResult,
  probeHostService,
  tryAcquireFlock,
} from "./host-liveness";
import { Membership } from "./neo/membership";
import { OwnerControl } from "./owner-control";
import { ProactiveReview } from "./proactive-review";
import { Recruitment } from "./recruitment";
import { openReadOnlyDatabase } from "./sqlite-readonly";
import {
  BOARD_RECRUITMENT_SCHEMA_VERSION,
  BOARD_SCHEMA_VERSION,
  migrationCommand,
} from "./storage";

/** Full takeover requires membership (v6), schedules (v7), and recruitment (v8) (TL0 #3). */
export const BOOTSTRAP_MIN_SCHEMA_VERSION = BOARD_RECRUITMENT_SCHEMA_VERSION;

/** Default daily report time avoids the 21:00 shop window (TL0 #6). */
export const DEFAULT_REPORT_TIMEZONE = "Asia/Shanghai";
export const DEFAULT_REPORT_AT = "22:00";

export const SERVICE_DISCOVERY_DIRNAME = "service-discovery";
export const SERVICE_DISCOVERY_FILENAME = "blackboard-service.json";
const MAX_DISCOVERY_BYTES = 64 * 1024;
const DEFAULT_REVIEW_PERIOD_MS = 24 * 60 * 60 * 1000;
export const MAX_RISK_CONFIRMATION_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_BOOTSTRAP_WAIT_TIMEOUT_MS = 10_000;

const FORBIDDEN_CREDENTIAL_KEY_RE = /token|secret|password|passwd|api[_-]?key|credential|auth|cookie|private[_-]?key/i;
function isSqliteBusy(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code ?? "");
  const message = String((err as { message?: unknown })?.message ?? err ?? "");
  return (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    code.startsWith("SQLITE_BUSY") ||
    code.startsWith("SQLITE_LOCKED") ||
    /database is locked|database table is locked/i.test(message)
  );
}

function sqliteBusyConflict(err: unknown): never {
  const code = String((err as { code?: unknown })?.code ?? "SQLITE_BUSY");
  throw new ContractError("STATE_CONFLICT", "bootstrap database is busy (" + code + ")");
}

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

/**
 * Caller identity for bootstrap & confirmation operations.
 * Mirrors #13 OwnerCaller: only authenticated host operators can act as host/owner (TL0 #4).
 */
export type BootstrapCaller =
  | { kind: "host"; actor: string }
  | { kind: "client"; registry: ClientRegistry; token: string }
  | { kind: "membership"; membership: Membership; session: string }
  | { kind: "board_message"; author: string; text?: string; eventId?: string };

export interface ServiceDiscoveryRecord {
  available: boolean;
  dbPath: string;
  project: string;
  host: string;
  scheduleHostRunning?: boolean;
  execHostRunning?: boolean;
  updatedAt: number;
}

export interface ServiceDiscoveryResult {
  discovered: boolean;
  filePath: string;
  record: ServiceDiscoveryRecord | null;
  scheduleHost: HostLivenessResult | null;
  execHost: HostLivenessResult | null;
  reasons: string[];
}

export type MissingFieldName =
  | "objective"
  | "capitalRange"
  | "approvalMode"
  | "reportCycle"
  | "manager";

export interface ParsedDelegation {
  recognized: boolean;
  objective: string | null;
  capitalRange: { amount: number; currency: string; simulated: boolean } | null;
  approvalMode: "per_purchase" | null;
  reportCycle: {
    frequency: "daily";
    at: string;
    timezone: string;
    explicitTime: boolean;
  } | null;
  manager: { mode: "self_organized" | "assigned"; id: string | null } | null;
  addressedSession: string | null;
  realMoneyDetected: boolean;
  riskTerms: string[];
  capitalSource: "explicit_slot" | "compatible_clause" | "none";
  capitalConflict: boolean;
  missingFields: MissingFieldName[];
}

export interface BootstrapMissingForm {
  status: "needs_input";
  managed: false;
  canExit: false;
  recognized: false;
  missingFields: MissingFieldName[];
  parsed: ParsedDelegation;
  fields: Array<{
    name: MissingFieldName;
    label: string;
    required: true;
    current: unknown;
    hint: string;
  }>;
}

export interface BootstrapStructuredInput {
  objective: string;
  capitalRange: { amount: number; currency?: string; simulated: boolean };
  approvalMode: "per_purchase";
  reportCycle: { frequency: "daily"; at?: string; timezone?: string };
  manager: string;
  org?: string;
  reviewPeriodMs?: number;
  snapshotSource?: string;
}

export interface BootstrapInput {
  /** Natural language delegation text, parsed deterministically with zero model calls (TL0 #1). */
  text?: string;
  /** Structured input (for example after filling in the missing-fields form). */
  structured?: BootstrapStructuredInput;
  /** Optional explicit idempotency key; defaults to deterministic hash of host + normalized request + project. */
  idempotencyKey?: string;
  /** Optional organization ID (defaults to "org-" + project). */
  org?: string;
  /** Optional manager agent ID when natural language says "自行组队" (defaults to "manager"). */
  manager?: string;
  /** Optional long-term review period in ms (defaults to 24h). */
  reviewPeriodMs?: number;
  /** Optional snapshot source ID for the long-term review goal. */
  snapshotSource?: string;
  /** Single-use confirmation ID returned by a prior risk_confirm_required response (10.8B + §11). */
  riskConfirmationId?: string;
  /** Optional TTL (ms, capped at 30 minutes) for a newly created risk confirmation form. */
  riskConfirmationTtlMs?: number;
}

export interface BootstrapRiskConfirmation {
  confirmationId: string;
  textSha256: string;
  host: string;
  policyVersion: number;
  expiresAt: number;
  matchedSnippets: string[];
  capitalRange: { amount: number; currency: string; simulated: true };
}

export interface RoleProposalInput {
  demandKey: string;
  role: string;
  responsibilities: string;
  capabilities: string[];
  workload: number;
  budgetMicroUSD: number;
  acceptanceCriteria: string;
  employee?: string;
  session?: string;
  sessionMode?: string;
  read?: string[];
  publish?: string[];
}

export interface SubscriptionProposalInput {
  agent: string;
  name: string;
  topic: string;
  types?: string[];
  session?: string;
  sessionMode?: string;
  read?: string[];
  publish?: string[];
}

export interface BootstrapProposalRecord {
  id: string;
  idempotencyKey: string;
  project: string;
  kind: "role" | "subscription";
  proposedBy: string;
  payload: RoleProposalInput | SubscriptionProposalInput;
  status: "pending" | "confirmed" | "rejected";
  confirmedBy: string | null;
  confirmedAt: number | null;
  createdAt: number;
}

export interface BootstrapResult {
  status: "managed" | "unmanaged" | "needs_input" | "risk_confirm_required";
  managed: boolean;
  canExit: boolean;
  exitNotice: string;
  reasons: string[];
  idempotencyKey?: string;
  project?: string;
  org?: string;
  host?: string;
  objective?: string;
  simulated?: boolean;
  capitalRange?: { amount: number; currency: string; simulated: true };
  manager?: string;
  approvalConstraint?: {
    mode: "per_purchase";
    policyVersion: number;
    ownerControlDbPath: string;
    note: string;
  };
  reportSchedule?: {
    scheduleId: string;
    timezone: string;
    at: string;
    nextAt: number | null;
  };
  inspectionSchedule?: {
    goalId: string;
    scheduleId: string;
    reviewPeriodMs: number;
    nextAt: number | null;
  };
  hostConfirmed?: boolean;
  proposals?: BootstrapProposalRecord[];
  discovery?: ServiceDiscoveryResult;
  form?: BootstrapMissingForm;
  riskConfirmation?: BootstrapRiskConfirmation;
}

export interface OrganizationBootstrapOptions {
  now?: () => number;
  maxHeartbeatAgeMs?: number;
  bootstrapWaitTimeoutMs?: number;
  bootstrapDbPath?: string;
  ownerControlDbPath?: string;
  reviewsDbPath?: string;
}

const BOOTSTRAP_SCHEMA = `
CREATE TABLE IF NOT EXISTS bootstrap_records (
  idempotency_key TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  org TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  host TEXT NOT NULL,
  manager TEXT NOT NULL,
  objective TEXT NOT NULL,
  capital_amount REAL NOT NULL,
  capital_currency TEXT NOT NULL,
  simulated INTEGER NOT NULL,
  approval_mode TEXT NOT NULL,
  policy_version INTEGER NOT NULL DEFAULT 1,
  report_timezone TEXT NOT NULL,
  report_at TEXT NOT NULL,
  report_schedule_id TEXT,
  review_goal_id TEXT,
  review_schedule_id TEXT,
  review_period_ms INTEGER NOT NULL,
  step TEXT NOT NULL,
  owner_pid INTEGER,
  started_at INTEGER,
  host_confirmed INTEGER NOT NULL DEFAULT 0,
  host_confirmed_at INTEGER,
  host_confirmed_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bootstrap_proposals (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL,
  confirmed_by TEXT,
  confirmed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bootstrap_proposals_key
  ON bootstrap_proposals(idempotency_key, kind, status);
CREATE TABLE IF NOT EXISTS bootstrap_risk_confirmations (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  host TEXT NOT NULL,
  text_sha256 TEXT NOT NULL,
  policy_version INTEGER NOT NULL,
  matched_snippets_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bootstrap_risk_confirmations_project
  ON bootstrap_risk_confirmations(project, host, expires_at);
`;

function nonEmpty(v: string, label: string, max = 1000): string {
  if (typeof v !== "string" || !v.trim() || v.length > max || v.includes("\0")) {
    throw new ContractError("INVALID_CONTRACT", "invalid " + label);
  }
  return v.trim();
}

function assertNotAutoAll(sessionMode: unknown): void {
  if (typeof sessionMode === "string" && sessionMode.trim() === "auto-all") {
    throw new ContractError("FORBIDDEN", "auto-all session is not allowed for organization bootstrap");
  }
}

export function parseLongTermDelegation(textInput: string): ParsedDelegation {
  if (typeof textInput === "string" && textInput.length > MAX_DELEGATION_TEXT_LENGTH) {
    throw new ContractError(
      "INVALID_CONTRACT",
      "delegation text exceeds maximum length of " + MAX_DELEGATION_TEXT_LENGTH + " characters",
    );
  }
  if (typeof textInput === "string") assertNoInvisibleCharacters(textInput);
  const raw = typeof textInput === "string" ? textInput.normalize("NFC").trim() : "";
  if (!raw) {
    return {
      recognized: false,
      objective: null,
      capitalRange: null,
      approvalMode: null,
      reportCycle: null,
      manager: null,
      addressedSession: null,
      realMoneyDetected: false,
      riskTerms: [],
      capitalSource: "none",
      capitalConflict: false,
      missingFields: ["objective", "capitalRange", "approvalMode", "reportCycle", "manager"],
    };
  }

  let body = raw;
  let addressedSession: string | null = null;
  const addrMatch = body.match(/^([0-9一二三四五六七八九十]+)\s*号\s*[，,：:\s]+/);
  if (addrMatch) {
    addressedSession = addrMatch[1]! + "号";
    body = body.slice(addrMatch[0].length);
  }

  // 1. Capital slot + compatible same-clause simulated capital (10.9B + §11)
  // Explicit 「资金：」 slot with non-simulated wording throws INVALID_CONTRACT immediately.
  const cap = parseCapitalSlot(body);
  const riskTerms = detectFreeTextMoneyRisk(body);
  const hasRealMoney = riskTerms.length > 0;
  let capitalRange: ParsedDelegation["capitalRange"] = cap.capitalRange;
  if (capitalRange === null && !cap.conflict && hasRealMoney) {
    capitalRange = { amount: 0, currency: "CNY", simulated: false };
  }

  // 2. Continuous business objective
  let objective: string | null = null;
  const objMatch = body.match(/((?:经营|运营|管理|打理)[^，,。；;！？!\n]{2,40})/);
  if (objMatch) {
    objective = objMatch[1]!.trim();
  }

  // 3. Approval mode
  let approvalMode: ParsedDelegation["approvalMode"] = null;
  if (/(初期采购逐笔报我审批|采购逐笔报我审批|初期采购逐笔审批|采购逐笔审批|逐笔报我审批|逐笔审批)/.test(body)) {
    approvalMode = "per_purchase";
  }

  // 4. Report cycle (default Asia/Shanghai 22:00 per TL0 #6)
  let reportCycle: ParsedDelegation["reportCycle"] = null;
  const explicitTimeMatch = body.match(
    /(?:每天|每日)\s*(?:([01]?\d|2[0-3])\s*[:：]\s*([0-5]\d)|([01]?\d|2[0-3])\s*(?:点|时)(?:([0-5]\d)\s*分?)?)\s*(?:左右)?(?:汇报|日报|做汇报|发日报)/,
  );
  if (explicitTimeMatch) {
    const hh = String(Number(explicitTimeMatch[1] ?? explicitTimeMatch[3])).padStart(2, "0");
    const mm = String(Number(explicitTimeMatch[2] ?? explicitTimeMatch[4] ?? "0")).padStart(2, "0");
    reportCycle = {
      frequency: "daily",
      at: hh + ":" + mm,
      timezone: DEFAULT_REPORT_TIMEZONE,
      explicitTime: true,
    };
  } else if (/(?:每天|每日)(?:定期|定时|按时)?(?:汇报|日报|做汇报|发日报)/.test(body)) {
    reportCycle = {
      frequency: "daily",
      at: DEFAULT_REPORT_AT,
      timezone: DEFAULT_REPORT_TIMEZONE,
      explicitTime: false,
    };
  }

  // 5. Manager / team formation
  let manager: ParsedDelegation["manager"] = null;
  if (/(自行组队|自己组队|自建团队|自主组队)/.test(body)) {
    manager = { mode: "self_organized", id: null };
  } else {
    const mgrMatch = body.match(/(?:负责人(?:为|是|：|:)?\s*|由\s*)([a-zA-Z0-9_-]{2,40})(?:\s*负责)?/);
    if (mgrMatch) {
      manager = { mode: "assigned", id: mgrMatch[1]! };
    }
  }

  const missingFields: MissingFieldName[] = [];
  if (!objective) missingFields.push("objective");
  if (!capitalRange || !capitalRange.simulated || cap.conflict) missingFields.push("capitalRange");
  if (!approvalMode) missingFields.push("approvalMode");
  if (!reportCycle) missingFields.push("reportCycle");
  if (!manager) missingFields.push("manager");

  return {
    recognized: missingFields.length === 0,
    objective,
    capitalRange,
    approvalMode,
    reportCycle,
    manager,
    addressedSession,
    realMoneyDetected: hasRealMoney,
    riskTerms,
    capitalSource: cap.source,
    capitalConflict: cap.conflict,
    missingFields,
  };
}

function buildMissingForm(parsed: ParsedDelegation): BootstrapMissingForm {
  const catalog: Record<MissingFieldName, { label: string; current: unknown; hint: string }> = {
    objective: { label: "持续经营目标", current: parsed.objective, hint: "例如：经营二手店" },
    capitalRange: { label: "资金范围", current: parsed.capitalRange, hint: "例如：10000 CNY（必须为模拟资金 simulated: true）" },
    approvalMode: { label: "审批方式", current: parsed.approvalMode, hint: "例如：per_purchase（初期采购逐笔审批）" },
    reportCycle: {
      label: "汇报周期",
      current: parsed.reportCycle,
      hint: "例如：daily，默认 Asia/Shanghai 22:00（避开 21:00 店铺运行窗口）",
    },
    manager: { label: "负责人", current: parsed.manager, hint: "例如：manager（负责人不是老板）" },
  };
  return {
    status: "needs_input",
    managed: false,
    canExit: false,
    recognized: false,
    missingFields: parsed.missingFields,
    parsed,
    fields: parsed.missingFields.map((f) => ({
      name: f,
      label: catalog[f].label,
      required: true,
      current: catalog[f].current,
      hint: catalog[f].hint,
    })),
  };
}

function assertNoCredentials(value: unknown, seen = new WeakSet<object>()): void {
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoCredentials(item, seen);
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_CREDENTIAL_KEY_RE.test(key)) {
      throw new ContractError("INVALID_CONTRACT", "service discovery file must not contain credentials: " + key);
    }
    assertNoCredentials(nested, seen);
  }
}

/**
 * Host-side registration of the local service discovery file (TL0 #7).
 * Directory is enforced 0700 and file is enforced 0600, derived strictly from stateDir.
 */
export function registerServiceDiscovery(
  stateDir: string,
  record: Omit<ServiceDiscoveryRecord, "updatedAt"> & { updatedAt?: number },
): string {
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    throw new ContractError("INVALID_CONTRACT", "registerServiceDiscovery requires stateDir");
  }
  assertNoCredentials(record as unknown as Record<string, unknown>);
  const payload: ServiceDiscoveryRecord = {
    available: Boolean(record.available),
    dbPath: resolve(nonEmpty(record.dbPath, "dbPath", 4096)),
    project: name(record.project),
    host: name(record.host),
    ...(record.scheduleHostRunning !== undefined ? { scheduleHostRunning: Boolean(record.scheduleHostRunning) } : {}),
    ...(record.execHostRunning !== undefined ? { execHostRunning: Boolean(record.execHostRunning) } : {}),
    updatedAt: record.updatedAt ?? Date.now(),
  };
  const dir = join(resolve(stateDir), SERVICE_DISCOVERY_DIRNAME);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const target = join(dir, SERVICE_DISCOVERY_FILENAME);
  const tmp = target + ".tmp." + process.pid + "." + crypto.randomUUID().slice(0, 8);
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, target);
  return target;
}

/**
 * Hardened service discovery (TL0 #5 + TL0 #7):
 * - Derives path strictly from stateDir (never scans user directories).
 * - Enforces 0700 directory, 0600 file, no symlinks, parent realpath + dev/ino + O_NOFOLLOW|O_NONBLOCK.
 * - Probes actual schedule-host and exec-host locks & heartbeats rather than trusting config flags.
 */
export function discoverBlackboardService(
  stateDir: string,
  options: {
    now?: number;
    maxHeartbeatAgeMs?: number;
    expectedDbPath?: string;
    expectedProject?: string;
  } = {},
): ServiceDiscoveryResult {
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    throw new ContractError("INVALID_CONTRACT", "discoverBlackboardService requires stateDir");
  }
  const resolvedStateDir = resolve(stateDir);
  const logicalFilePath = join(resolvedStateDir, SERVICE_DISCOVERY_DIRNAME, SERVICE_DISCOVERY_FILENAME);
  const reasons: string[] = [];

  let baseReal: string;
  try {
    baseReal = realpathSync(resolvedStateDir);
  } catch {
    return {
      discovered: false,
      filePath: logicalFilePath,
      record: null,
      scheduleHost: null,
      execHost: null,
      reasons: ["discovery_state_dir_missing"],
    };
  }

  const discoveryDir = join(baseReal, SERVICE_DISCOVERY_DIRNAME);
  let dirStat: ReturnType<typeof lstatSync>;
  let dirReal: string;
  try {
    dirStat = lstatSync(discoveryDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        discovered: false,
        filePath: logicalFilePath,
        record: null,
        scheduleHost: null,
        execHost: null,
        reasons: ["discovery_dir_not_real_directory"],
      };
    }
    if ((dirStat.mode & 0o777) !== 0o700) {
      return {
        discovered: false,
        filePath: logicalFilePath,
        record: null,
        scheduleHost: null,
        execHost: null,
        reasons: ["discovery_dir_insecure_mode"],
      };
    }
    dirReal = realpathSync(discoveryDir);
    if (dirReal !== discoveryDir) {
      return {
        discovered: false,
        filePath: logicalFilePath,
        record: null,
        scheduleHost: null,
        execHost: null,
        reasons: ["discovery_dir_realpath_mismatch"],
      };
    }
  } catch {
    return {
      discovered: false,
      filePath: logicalFilePath,
      record: null,
      scheduleHost: null,
      execHost: null,
      reasons: ["discovery_file_missing"],
    };
  }

  const filePath = join(dirReal, SERVICE_DISCOVERY_FILENAME);
  let fileStat: ReturnType<typeof lstatSync>;
  try {
    fileStat = lstatSync(filePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return {
        discovered: false,
        filePath,
        record: null,
        scheduleHost: null,
        execHost: null,
        reasons: ["discovery_file_not_regular"],
      };
    }
    if ((fileStat.mode & 0o777) !== 0o600) {
      return {
        discovered: false,
        filePath,
        record: null,
        scheduleHost: null,
        execHost: null,
        reasons: ["discovery_file_insecure_mode"],
      };
    }
  } catch {
    return {
      discovered: false,
      filePath,
      record: null,
      scheduleHost: null,
      execHost: null,
      reasons: ["discovery_file_missing"],
    };
  }

  const parentIdentity: ParentDirIdentity = {
    realpath: dirReal,
    dev: Number(dirStat.dev),
    ino: Number(dirStat.ino),
  };
  const readRes = readRegularFileWithParentCheck(filePath, parentIdentity, MAX_DISCOVERY_BYTES);
  if (readRes.kind !== "ok") {
    return {
      discovered: false,
      filePath,
      record: null,
      scheduleHost: null,
      execHost: null,
      reasons: ["discovery_file_" + (readRes.kind === "missing" ? "missing" : readRes.reason)],
    };
  }

  let record: ServiceDiscoveryRecord;
  try {
    const raw = JSON.parse(readRes.bytes.toString("utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw Error("not object");
    }
    assertNoCredentials(raw);
    if (
      typeof raw.available !== "boolean" ||
      typeof raw.dbPath !== "string" ||
      typeof raw.project !== "string" ||
      typeof raw.host !== "string"
    ) {
      throw Error("missing required fields");
    }
    record = {
      available: raw.available,
      dbPath: resolve(raw.dbPath),
      project: name(raw.project),
      host: name(raw.host),
      scheduleHostRunning: typeof raw.scheduleHostRunning === "boolean" ? raw.scheduleHostRunning : undefined,
      execHostRunning: typeof raw.execHostRunning === "boolean" ? raw.execHostRunning : undefined,
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    };
  } catch {
    return {
      discovered: false,
      filePath,
      record: null,
      scheduleHost: null,
      execHost: null,
      reasons: ["discovery_file_malformed"],
    };
  }

  if (!record.available) {
    reasons.push("service_marked_unavailable");
  }

  let mismatch = false;
  if (options.expectedProject !== undefined && record.project !== options.expectedProject) {
    mismatch = true;
  }
  if (!mismatch && options.expectedDbPath !== undefined) {
    try {
      const expectedReal = realpathSync(resolve(options.expectedDbPath));
      const recordReal = realpathSync(resolve(record.dbPath));
      if (expectedReal !== recordReal) mismatch = true;
    } catch {
      mismatch = true;
    }
  }
  if (mismatch) {
    return {
      discovered: false,
      filePath,
      record,
      scheduleHost: null,
      execHost: null,
      reasons: ["discovery_mismatch"],
    };
  }

  const probeDbPath = options.expectedDbPath ? resolve(options.expectedDbPath) : record.dbPath;
  const probeProject = options.expectedProject ?? record.project;
  const now = options.now ?? Date.now();
  const maxAge = options.maxHeartbeatAgeMs ?? DEFAULT_HEARTBEAT_MAX_AGE_MS;
  const scheduleHost = probeHostService({
    service: "schedule-host",
    dbPath: probeDbPath,
    project: probeProject,
    now,
    maxHeartbeatAgeMs: maxAge,
  });
  const execHost = probeHostService({
    service: "exec-host",
    dbPath: probeDbPath,
    project: probeProject,
    now,
    maxHeartbeatAgeMs: maxAge,
  });

  if (!scheduleHost.alive) reasons.push(scheduleHost.reason ?? "schedule-host_unavailable");
  if (!execHost.alive) reasons.push(execHost.reason ?? "exec-host_unavailable");

  return {
    discovered: record.available && scheduleHost.alive && execHost.alive,
    filePath,
    record,
    scheduleHost,
    execHost,
    reasons,
  };
}

/**
 * Read-only schema inspection for #8 bootstrap (TL0 #3).
 * Refuses schema < v8 without opening for writes or migrating; leaves v4 databases untouched.
 */
export function inspectBootstrapDatabase(dbPath: string): { path: string; schemaVersion: number } {
  const path = resolve(dbPath);
  if (!existsSync(path)) {
    throw new ContractError("INVALID_CONTRACT", "board database does not exist: " + path);
  }
  const ro = openReadOnlyDatabase(path, { strict: true });
  try {
    ro.exec("PRAGMA busy_timeout=5000");
    const version = (ro.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version < BOOTSTRAP_MIN_SCHEMA_VERSION) {
      throw new ContractError(
        "SCHEMA_UPGRADE_REQUIRED",
        "bootstrap requires board schema v" +
          BOOTSTRAP_MIN_SCHEMA_VERSION +
          " (current v" +
          version +
          "); stop writers and run: " +
          migrationCommand(path),
      );
    }
    if (version > BOARD_SCHEMA_VERSION) {
      throw new ContractError("INVALID_CONTRACT", "unsupported board schema version: v" + version);
    }
    return { path, schemaVersion: version };
  } finally {
    ro.close();
  }
}

function toProposalRecord(r: Record<string, unknown>): BootstrapProposalRecord {
  return {
    id: r.id as string,
    idempotencyKey: r.idempotency_key as string,
    project: r.project as string,
    kind: r.kind as "role" | "subscription",
    proposedBy: r.proposed_by as string,
    payload: JSON.parse(r.payload as string) as RoleProposalInput | SubscriptionProposalInput,
    status: r.status as "pending" | "confirmed" | "rejected",
    confirmedBy: (r.confirmed_by as string | null) ?? null,
    confirmedAt: (r.confirmed_at as number | null) ?? null,
    createdAt: r.created_at as number,
  };
}

/**
 * Organization bootstrap & background handover coordinator (#8).
 * Stores bootstrap state & proposals in standalone bootstrap.sqlite without changing board schema.
 */
export class OrganizationBootstrap {
  readonly dbPath: string;
  readonly project: string;
  readonly stateDir: string;
  readonly bootstrapDbPath: string;
  readonly ownerControlDbPath: string;
  readonly reviewsDbPath: string;
  readonly board: Board;
  private readonly db: Database;
  private readonly clock: () => number;
  private readonly maxHeartbeatAgeMs: number;
  private readonly waitTimeoutMs: number;
  private readonly bootstrapLockDir: string;

  constructor(
    dbPath: string,
    project: string,
    stateDir: string,
    options: OrganizationBootstrapOptions = {},
  ) {
    if (typeof stateDir !== "string" || !stateDir.trim()) {
      throw new ContractError("INVALID_CONTRACT", "OrganizationBootstrap requires stateDir");
    }
    this.stateDir = resolve(stateDir);
    this.project = name(project);
    this.clock = options.now ?? Date.now;
    this.maxHeartbeatAgeMs = options.maxHeartbeatAgeMs ?? DEFAULT_HEARTBEAT_MAX_AGE_MS;
    this.waitTimeoutMs = options.bootstrapWaitTimeoutMs ?? DEFAULT_BOOTSTRAP_WAIT_TIMEOUT_MS;

    // 1. Read-only schema check BEFORE creating bootstrap.sqlite or writing to board.sqlite (TL0 #3).
    const inspected = inspectBootstrapDatabase(dbPath);
    this.dbPath = inspected.path;
    this.bootstrapDbPath = resolve(options.bootstrapDbPath ?? join(this.stateDir, "bootstrap.sqlite"));
    this.ownerControlDbPath = resolve(options.ownerControlDbPath ?? join(this.stateDir, "owner-control.sqlite"));
    this.reviewsDbPath = resolve(options.reviewsDbPath ?? join(dirname(this.dbPath), "reviews.sqlite"));
    this.bootstrapLockDir = this.dbPath + ".bootstrap";

    mkdirSync(dirname(this.bootstrapDbPath), { recursive: true, mode: 0o700 });
    let board: Board | undefined;
    try {
      board = new Board(this.dbPath, this.project);
      this.board = board;
      this.db = new Database(this.bootstrapDbPath, { create: true, strict: true });
      this.db.exec(
        "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
      );
      this.db.exec(BOOTSTRAP_SCHEMA);
      const cols = new Set(
        (this.db.query("PRAGMA table_info(bootstrap_records)").all() as { name: string }[]).map((c) => c.name),
      );
      if (!cols.has("owner_pid")) this.db.exec("ALTER TABLE bootstrap_records ADD COLUMN owner_pid INTEGER");
      if (!cols.has("started_at")) this.db.exec("ALTER TABLE bootstrap_records ADD COLUMN started_at INTEGER");
    } catch (err) {
      try {
        board?.close();
      } catch {
        // ignore close failure while reporting the original error
      }
      if (isSqliteBusy(err)) sqliteBusyConflict(err);
      throw err;
    }
  }

  close(): void {
    try {
      this.db.close();
    } finally {
      this.board.close();
    }
  }

  private audit(action: string, agent: string | null, ref: string | null, detail: Record<string, unknown>): void {
    const store = this.board.storeHandle();
    store.write(() => {
      store.record(action, agent, ref, JSON.stringify(detail));
    });
  }

  private authenticateCaller(
    caller: BootstrapCaller,
    operation: string,
  ): { actor: string; via: "host" | "client" | "membership" } {
    if (caller.kind === "board_message") {
      this.audit("bootstrap.impersonation_denied", caller.author ?? null, this.project, {
        operation,
        via: "board_message",
        eventId: caller.eventId ?? null,
        reason: "board_message_cannot_authorize",
      });
      throw new ContractError(
        "FORBIDDEN",
        "ordinary whiteboard messages cannot authorize bootstrap operation: " + operation,
      );
    }
    if (caller.kind === "client") {
      const auth = caller.registry.authenticate(caller.token);
      if (auth.project !== this.project) {
        throw new ContractError("FORBIDDEN", "client credential project mismatch");
      }
      return { actor: auth.employee, via: "client" };
    }
    if (caller.kind === "membership") {
      if (caller.membership.project !== this.project) {
        throw new ContractError("FORBIDDEN", "membership project mismatch");
      }
      const peer = caller.membership.authenticate(caller.session);
      return { actor: peer.employee, via: "membership" };
    }
    return { actor: name(caller.actor), via: "host" };
  }

  /**
   * Require authenticated host operator (TL0 #4).
   * When an organization already exists, caller must match orgs.creator.
   */
  private requireHost(
    caller: BootstrapCaller,
    operation: string,
    allowInitialOrg = false,
  ): string {
    const auth = this.authenticateCaller(caller, operation);
    const orgs = this.board.contracts.projectHosts();
    let denied = "";
    if (auth.via !== "host") {
      denied = "host_requires_authenticated_operator";
    } else if (orgs.length === 0) {
      if (!allowInitialOrg) denied = "no_project_host";
    } else {
      const hosts = new Set(orgs.map((o) => o.host));
      if (hosts.size !== 1) denied = "project_host_ambiguous";
      else if (auth.actor !== orgs[0]!.host) denied = "actor_not_project_owner";
    }
    if (denied) {
      this.audit("bootstrap.host_denied", auth.actor, this.project, {
        operation,
        claimedActor: auth.actor,
        via: auth.via,
        reason: denied,
      });
      throw new ContractError("FORBIDDEN", "host operation denied (" + denied + ")");
    }
    return auth.actor;
  }

  /**
   * Idempotent bootstrap from a natural language delegation or structured form input.
   */
  bootstrap(caller: BootstrapCaller, input: BootstrapInput): BootstrapResult {
    // 1. Deterministic recognition (TL0 #1): never calls a model, returns form if incomplete.
    let objective: string;
    let capitalRange: { amount: number; currency: string; simulated: boolean };
    let approvalMode: "per_purchase";
    let reportCycle: { frequency: "daily"; at: string; timezone: string };
    let managerId: string;
    let orgId: string;
    let reviewPeriodMs: number;
    let snapshotSource: string;

    if (input.structured) {
      const s = input.structured;
      objective = nonEmpty(s.objective, "objective", 200);
      if (typeof s.capitalRange?.amount !== "number" || !Number.isFinite(s.capitalRange.amount) || s.capitalRange.amount <= 0) {
        throw new ContractError("INVALID_CONTRACT", "capitalRange.amount must be a positive number");
      }
      if (s.capitalRange.simulated !== true) {
        throw new ContractError("INVALID_CONTRACT", "only simulated capital is supported (simulated must be true)");
      }
      capitalRange = {
        amount: s.capitalRange.amount,
        currency: nonEmpty(s.capitalRange.currency ?? "CNY", "currency", 16),
        simulated: true,
      };
      if (s.approvalMode !== "per_purchase") {
        throw new ContractError("INVALID_CONTRACT", "unsupported approvalMode: " + String(s.approvalMode));
      }
      approvalMode = "per_purchase";
      if (s.reportCycle?.frequency !== "daily") {
        throw new ContractError("INVALID_CONTRACT", "reportCycle.frequency must be daily");
      }
      reportCycle = {
        frequency: "daily",
        at: nonEmpty(s.reportCycle.at ?? DEFAULT_REPORT_AT, "reportCycle.at", 16),
        timezone: nonEmpty(s.reportCycle.timezone ?? DEFAULT_REPORT_TIMEZONE, "reportCycle.timezone", 64),
      };
      managerId = name(s.manager);
      orgId = name(s.org ?? input.org ?? "org-" + this.project);
      reviewPeriodMs = s.reviewPeriodMs ?? input.reviewPeriodMs ?? DEFAULT_REVIEW_PERIOD_MS;
      snapshotSource = name(s.snapshotSource ?? input.snapshotSource ?? "bootstrap-snapshot-" + orgId);
    } else {
      const rawText = input.text ?? "";
      const parsed = parseLongTermDelegation(rawText);
      if (parsed.capitalConflict) {
        const form = buildMissingForm(parsed);
        return {
          status: "needs_input",
          managed: false,
          canExit: false,
          exitNotice: "未托管：资金槽位与正文金额冲突，请补齐确认资金表单，切勿退出。",
          reasons: ["capital_slot_conflict"],
          form,
        };
      }
      if (parsed.capitalRange?.simulated === false) {
        throw new ContractError(
          "INVALID_CONTRACT",
          "only simulated capital is supported (real-money terms detected)",
        );
      }
      if (!parsed.recognized) {
        const form = buildMissingForm(parsed);
        return {
          status: "needs_input",
          managed: false,
          canExit: false,
          exitNotice: "未托管：未能完整识别持续委托，请补齐表单中缺失字段，切勿退出。",
          reasons: ["incomplete_delegation:" + parsed.missingFields.join(",")],
          form,
        };
      }

      // 8B + §11: Valid simulated capital + free-text money risk words -> host confirmation form.
      if (parsed.riskTerms.length > 0) {
        const verifiedHost = this.requireHost(caller, "bootstrap", true);
        const textSha256 = createHash("sha256").update(rawText.normalize("NFC")).digest("hex");
        const policyVersion = this.readCurrentPolicyVersionReadOnly();
        const now = this.clock();

        if (!input.riskConfirmationId) {
          const requestedTtl = input.riskConfirmationTtlMs ?? MAX_RISK_CONFIRMATION_TTL_MS;
          if (!Number.isFinite(requestedTtl) || requestedTtl <= 0 || requestedTtl > MAX_RISK_CONFIRMATION_TTL_MS) {
            throw new ContractError(
              "INVALID_CONTRACT",
              "riskConfirmationTtlMs must be between 1 and " + MAX_RISK_CONFIRMATION_TTL_MS,
            );
          }
          const confirmationId = "rc-" + randomBytes(12).toString("hex");
          const expiresAt = now + Math.floor(requestedTtl);
          this.db
            .query(
              "INSERT INTO bootstrap_risk_confirmations(" +
                "id, project, host, text_sha256, policy_version, matched_snippets_json, expires_at, consumed_at, created_at" +
                ") VALUES (?,?,?,?,?,?,?,NULL,?)",
            )
            .run(
              confirmationId,
              this.project,
              verifiedHost,
              textSha256,
              policyVersion,
              JSON.stringify(parsed.riskTerms),
              expiresAt,
              now,
            );
          return {
            status: "risk_confirm_required",
            managed: false,
            canExit: false,
            exitNotice: "未托管：委托自由文本包含高风险资金词，请宿主核对后使用确认表单确认继续，切勿退出。",
            reasons: ["risk_confirm_required:" + parsed.riskTerms.join(",")],
            riskConfirmation: {
              confirmationId,
              textSha256,
              host: verifiedHost,
              policyVersion,
              expiresAt,
              matchedSnippets: parsed.riskTerms,
              capitalRange: parsed.capitalRange as { amount: number; currency: string; simulated: true },
            },
          };
        }

        // Consume single-use confirmation bound to (textSha256, host, policyVersion, expiresAt)
        const confirmId = name(input.riskConfirmationId);
        this.db.transaction(() => {
          const row = this.db
            .query<{
              id: string;
              project: string;
              host: string;
              text_sha256: string;
              policy_version: number;
              expires_at: number;
              consumed_at: number | null;
            }, [string, string]>(
              "SELECT id, project, host, text_sha256, policy_version, expires_at, consumed_at " +
                "FROM bootstrap_risk_confirmations WHERE id=? AND project=?",
            )
            .get(confirmId, this.project);
          if (!row) {
            throw new ContractError("UNKNOWN_ACTION", "risk confirmation not found: " + confirmId);
          }
          if (row.host !== verifiedHost) {
            throw new ContractError("FORBIDDEN", "risk confirmation belongs to a different host");
          }
          if (row.consumed_at !== null) {
            throw new ContractError("STATE_CONFLICT", "risk confirmation already consumed: " + confirmId);
          }
          if (now > row.expires_at) {
            throw new ContractError("STATE_CONFLICT", "risk confirmation expired: " + confirmId);
          }
          if (row.text_sha256 !== textSha256) {
            throw new ContractError("INVALID_CONTRACT", "risk confirmation text_mismatch");
          }
          if (row.policy_version !== policyVersion) {
            throw new ContractError("STATE_CONFLICT", "risk confirmation policy_version_mismatch");
          }
          const upd = this.db
            .query(
              "UPDATE bootstrap_risk_confirmations SET consumed_at=? WHERE id=? AND project=? AND consumed_at IS NULL",
            )
            .run(now, confirmId, this.project);
          if (upd.changes !== 1) {
            throw new ContractError("STATE_CONFLICT", "risk confirmation concurrently consumed: " + confirmId);
          }
        }).immediate();
      }

      objective = parsed.objective!;
      capitalRange = parsed.capitalRange!;
      approvalMode = parsed.approvalMode!;
      reportCycle = {
        frequency: parsed.reportCycle!.frequency,
        at: parsed.reportCycle!.at,
        timezone: parsed.reportCycle!.timezone,
      };
      managerId = name(input.manager ?? parsed.manager!.id ?? "manager");
      orgId = name(input.org ?? "org-" + this.project);
      reviewPeriodMs = input.reviewPeriodMs ?? DEFAULT_REVIEW_PERIOD_MS;
      snapshotSource = name(input.snapshotSource ?? "bootstrap-snapshot-" + orgId);
    }

    // 2. Authenticate host operator (TL0 #4).
    const host = this.requireHost(caller, "bootstrap", true);
    if (managerId === host) {
      throw new ContractError("INVALID_CONTRACT", "manager must be distinct from project host/owner");
    }

    // 3. Stable idempotency key & request fingerprint.
    const canonicalPayload = JSON.stringify({
      project: this.project,
      org: orgId,
      host,
      manager: managerId,
      objective,
      capitalRange,
      approvalMode,
      reportCycle,
    });
    const fingerprint = createHash("sha256").update(canonicalPayload).digest("hex");
    const idempotencyKey = input.idempotencyKey
      ? nonEmpty(input.idempotencyKey, "idempotencyKey", 200)
      : "boot-" + fingerprint.slice(0, 32);

    const keyHash = createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 32);
    const lockFile = keyHash + ".lock";
    const isCompletedStep = (step: unknown) => step === "awaiting_proposals" || step === "confirmed";

    const readExisting = () =>
      this.db
        .query<Record<string, unknown>, [string]>(
          "SELECT * FROM bootstrap_records WHERE idempotency_key=?",
        )
        .get(idempotencyKey);

    let lock = tryAcquireFlock(this.bootstrapLockDir, lockFile);
    if (!lock) {
      const deadline = Date.now() + this.waitTimeoutMs;
      while (!lock) {
        const row = readExisting();
        if (row) {
          if (row.request_fingerprint !== fingerprint) {
            throw new ContractError(
              "STATE_CONFLICT",
              "idempotency key conflict: same key submitted with different delegation content",
            );
          }
          if (isCompletedStep(row.step)) {
            return this.getStatus(idempotencyKey);
          }
        }
        if (Date.now() >= deadline) {
          throw new ContractError(
            "STATE_CONFLICT",
            "bootstrap in_progress for idempotencyKey: " + idempotencyKey,
          );
        }
        sleepSync(25);
        lock = tryAcquireFlock(this.bootstrapLockDir, lockFile);
      }
    }

    try {
      const now = this.clock();
      let claim: { done: boolean };
      try {
        claim = this.db
        .transaction(() => {
          const existing = readExisting();
          if (existing) {
            if (existing.request_fingerprint !== fingerprint) {
              throw new ContractError(
                "STATE_CONFLICT",
                "idempotency key conflict: same key submitted with different delegation content",
              );
            }
            if (isCompletedStep(existing.step)) {
              return { done: true as const };
            }
            this.db
              .query(
                "UPDATE bootstrap_records SET owner_pid=?, started_at=?, updated_at=? WHERE idempotency_key=?",
              )
              .run(process.pid, now, now, idempotencyKey);
            return { done: false as const };
          }
          this.db
            .query(
              "INSERT INTO bootstrap_records(" +
                "idempotency_key,project,org,request_fingerprint,host,manager,objective," +
                "capital_amount,capital_currency,simulated,approval_mode,policy_version," +
                "report_timezone,report_at,review_period_ms,step,owner_pid,started_at,host_confirmed,created_at,updated_at" +
                ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'in_progress',?,?,0,?,?)",
            )
            .run(
              idempotencyKey,
              this.project,
              orgId,
              fingerprint,
              host,
              managerId,
              objective,
              capitalRange.amount,
              capitalRange.currency,
              1,
              approvalMode,
              1,
              reportCycle.timezone,
              reportCycle.at,
              reviewPeriodMs,
              process.pid,
              now,
              now,
              now,
            );
          return { done: false as const };
        })
        .immediate();
      } catch (err) {
        if (err instanceof ContractError) throw err;
        if (isSqliteBusy(err)) sqliteBusyConflict(err);
        throw err;
      }

      if (claim.done) {
        return this.getStatus(idempotencyKey);
      }

      const currentRow = () => readExisting()!;

      // Step A: Create organization & appoint manager (idempotent via ContractsV2).
      if (currentRow().step === "in_progress" || currentRow().step === "init") {
        this.board.contracts.createOrganization({
          v: 2,
          project: this.project,
          org: orgId,
          by: host,
          roles: {
            manager: ["dispatch", "submit"],
            buyer: ["submit"],
            operator: ["submit"],
            reviewer: ["accept", "settle"],
          },
        });
        const hostExists = this.board
          .storeHandle()
          .one<{ x: number }>("SELECT 1 AS x FROM agents WHERE project=? AND agent=?", this.project, host);
        if (!hostExists) {
          this.board.register({
            agent: host,
            read: ["room", "alerts", "reports"],
            publish: ["room", "alerts", "reports"],
          });
        }
        const mgrExists = this.board
          .storeHandle()
          .one<{ x: number }>("SELECT 1 AS x FROM agents WHERE project=? AND agent=?", this.project, managerId);
        if (!mgrExists) {
          this.board.register({
            agent: managerId,
            read: ["room", "alerts", "reports"],
            publish: ["room", "reports"],
          });
        }
        const existingMgr = this.board.contracts
          .listAppointments(this.project, orgId)
          .find((a) => a.revokedAt === null && a.role === "manager" && a.agent === managerId);
        if (!existingMgr) {
          this.board.contracts.appoint({
            v: 2,
            project: this.project,
            org: orgId,
            role: "manager",
            agent: managerId,
            by: host,
          });
        }
        this.db
          .query("UPDATE bootstrap_records SET step='org_created', updated_at=? WHERE idempotency_key=?")
          .run(this.clock(), idempotencyKey);
      }

      // Step B: Register simulated capital ceiling & per-purchase approval policy in #13 OwnerControl (at most once).
      if (currentRow().step === "org_created") {
        const oc = new OwnerControl(this.board, this.ownerControlDbPath, { now: this.clock });
        try {
          const note =
            "初期采购逐笔审批（模拟资金 " +
            capitalRange.amount +
            " " +
            capitalRange.currency +
            ", simulated=true, key=" +
            idempotencyKey +
            "）";
          const currentPolicy = oc.getCurrentPolicy();
          let policyVersion = currentPolicy.version;
          const alreadyApplied =
            currentPolicy.version > 1 &&
            currentPolicy.rules.maxSingleAmount === capitalRange.amount &&
            currentPolicy.rules.note === note;
          if (!alreadyApplied) {
            const { policy } = oc.updatePolicy(
              { kind: "host", actor: host },
              { maxSingleAmount: capitalRange.amount, note },
            );
            policyVersion = policy.version;
          }
          this.db
            .query(
              "UPDATE bootstrap_records SET step='constraints_registered', policy_version=?, updated_at=? WHERE idempotency_key=?",
            )
            .run(policyVersion, this.clock(), idempotencyKey);
        } finally {
          oc.close();
        }
      }

      // Step C: Create daily report schedule (TL0 #6) and long-term review goal (#9).
      if (currentRow().step === "constraints_registered") {
        const reportScheduleId = "bootstrap:report:" + orgId;
        const existingReport = this.board.schedules().find((s) => s.id === reportScheduleId);
        if (!existingReport) {
          this.board.defineSchedule(
            {
              id: reportScheduleId,
              agent: host,
              timezone: reportCycle.timezone,
              at: reportCycle.at,
              catchUp: "once",
              result: {
                topic: "reports",
                type: "daily_report.due",
                summary:
                  "每日经营汇报（" +
                  objective +
                  "｜模拟资金 " +
                  capitalRange.amount +
                  " " +
                  capitalRange.currency +
                  "｜负责人 " +
                  managerId +
                  "）",
              },
            },
            this.clock(),
          );
        }

        const reviewGoalId = "bootstrap-goal-" + orgId;
        const reviewScheduleId = "review:" + reviewGoalId;
        const goalsPath = join(dirname(this.dbPath), "goals.sqlite");
        const goals = new Goals(goalsPath, { now: this.clock });
        const pr = new ProactiveReview(this.board, goals, this.reviewsDbPath, { now: this.clock });
        try {
          if (!pr.getLongTermGoal(reviewGoalId)) {
            pr.createLongTermGoal(host, {
              id: reviewGoalId,
              org: orgId,
              title: objective,
              ownerRole: "manager",
              metrics: [
                {
                  id: "simulated_capital_limit",
                  label: "模拟资金上限",
                  kind: "max_idle_cash",
                  threshold: capitalRange.amount,
                  unit: capitalRange.currency,
                },
              ],
              constraints: [
                {
                  id: "simulated_capital",
                  description: "模拟资金上限 " + capitalRange.amount + " " + capitalRange.currency + " (simulated=true)",
                  limit: capitalRange.amount,
                },
                {
                  id: "per_purchase_approval",
                  description: "初期采购逐笔报老板审批",
                },
              ],
              snapshotSource,
              reviewPeriodMs,
              scheduleId: reviewScheduleId,
              schedule: {
                agent: host,
                timezone: reportCycle.timezone,
                at: reportCycle.at,
                catchUp: "once",
                result: {
                  topic: "room",
                  type: "review.tick",
                  summary: "长期目标巡检：" + objective,
                },
              },
            });
          }
        } finally {
          pr.close();
          goals.close();
        }

        this.db
          .query(
            "UPDATE bootstrap_records " +
              "SET step='awaiting_proposals', report_schedule_id=?, review_goal_id=?, review_schedule_id=?, updated_at=? " +
              "WHERE idempotency_key=?",
          )
          .run(reportScheduleId, reviewGoalId, reviewScheduleId, this.clock(), idempotencyKey);

        this.audit("bootstrap.initialized", host, idempotencyKey, {
          project: this.project,
          org: orgId,
          manager: managerId,
          simulated: true,
          capitalAmount: capitalRange.amount,
          reportAt: reportCycle.at,
          reportTimezone: reportCycle.timezone,
        });
      }
    } finally {
      lock.release();
    }

    return this.getStatus(idempotencyKey);
  }

  /**
   * Manager (or host) proposes a role to recruit/staff. Cannot confirm or mark managed (TL0 #4).
   * Rejects auto-all sessions and plain whiteboard messages.
   */
  proposeRole(
    caller: BootstrapCaller,
    idempotencyKey: string,
    proposal: RoleProposalInput,
  ): BootstrapProposalRecord {
    assertNotAutoAll(proposal.sessionMode);
    const auth = this.authenticateCaller(caller, "proposeRole");
    const rec = this.requireRecord(idempotencyKey);
    if (auth.actor !== rec.manager && auth.actor !== rec.host) {
      this.audit("bootstrap.proposal_denied", auth.actor, idempotencyKey, {
        kind: "role",
        reason: "actor_not_manager_or_host",
      });
      throw new ContractError("FORBIDDEN", "only manager or host can propose roles");
    }
    const clean: RoleProposalInput = {
      demandKey: nonEmpty(proposal.demandKey, "demandKey", 200),
      role: name(proposal.role),
      responsibilities: nonEmpty(proposal.responsibilities, "responsibilities", 1000),
      capabilities: proposal.capabilities.map((c) => nonEmpty(c, "capability", 100)),
      workload: proposal.workload,
      budgetMicroUSD: proposal.budgetMicroUSD,
      acceptanceCriteria: nonEmpty(proposal.acceptanceCriteria, "acceptanceCriteria", 1000),
      ...(proposal.employee ? { employee: name(proposal.employee) } : {}),
      ...(proposal.session ? { session: nonEmpty(proposal.session, "session", 200) } : {}),
      ...(proposal.sessionMode ? { sessionMode: nonEmpty(proposal.sessionMode, "sessionMode", 64) } : {}),
      ...(proposal.read ? { read: proposal.read } : {}),
      ...(proposal.publish ? { publish: proposal.publish } : {}),
    };
    const id = "prop-role-" + crypto.randomUUID();
    const now = this.clock();
    this.db
      .query(
        `INSERT INTO bootstrap_proposals(id,idempotency_key,project,kind,proposed_by,payload,status,created_at)
         VALUES (?,?,?,'role',?,?,'pending',?)`,
      )
      .run(id, idempotencyKey, this.project, auth.actor, JSON.stringify(clean), now);
    this.audit("bootstrap.role_proposed", auth.actor, id, {
      idempotencyKey,
      role: clean.role,
      demandKey: clean.demandKey,
    });
    return this.getProposal(id)!;
  }

  /**
   * Manager (or host) proposes a board subscription. Cannot confirm or mark managed (TL0 #4).
   * Rejects auto-all sessions and plain whiteboard messages.
   */
  proposeSubscription(
    caller: BootstrapCaller,
    idempotencyKey: string,
    proposal: SubscriptionProposalInput,
  ): BootstrapProposalRecord {
    assertNotAutoAll(proposal.sessionMode);
    const auth = this.authenticateCaller(caller, "proposeSubscription");
    const rec = this.requireRecord(idempotencyKey);
    if (auth.actor !== rec.manager && auth.actor !== rec.host) {
      this.audit("bootstrap.proposal_denied", auth.actor, idempotencyKey, {
        kind: "subscription",
        reason: "actor_not_manager_or_host",
      });
      throw new ContractError("FORBIDDEN", "only manager or host can propose subscriptions");
    }
    const clean: SubscriptionProposalInput = {
      agent: name(proposal.agent),
      name: name(proposal.name),
      topic: name(proposal.topic),
      ...(proposal.types ? { types: proposal.types.map((t) => nonEmpty(t, "type", 120)) } : {}),
      ...(proposal.session ? { session: nonEmpty(proposal.session, "session", 200) } : {}),
      ...(proposal.sessionMode ? { sessionMode: nonEmpty(proposal.sessionMode, "sessionMode", 64) } : {}),
      ...(proposal.read ? { read: proposal.read } : {}),
      ...(proposal.publish ? { publish: proposal.publish } : {}),
    };
    const id = "prop-sub-" + crypto.randomUUID();
    const now = this.clock();
    this.db
      .query(
        `INSERT INTO bootstrap_proposals(id,idempotency_key,project,kind,proposed_by,payload,status,created_at)
         VALUES (?,?,?,'subscription',?,?,'pending',?)`,
      )
      .run(id, idempotencyKey, this.project, auth.actor, JSON.stringify(clean), now);
    this.audit("bootstrap.subscription_proposed", auth.actor, id, {
      idempotencyKey,
      agent: clean.agent,
      topic: clean.topic,
    });
    return this.getProposal(id)!;
  }

  /**
   * Host-only: confirm a pending role or subscription proposal (TL0 #4).
   * Applies the confirmed role via #4 Recruitment and subscription via Board.subscribe.
   */
  confirmProposal(caller: BootstrapCaller, proposalId: string): BootstrapProposalRecord {
    const host = this.requireHost(caller, "confirmProposal");
    const prop = this.getProposal(proposalId);
    if (!prop) {
      throw new ContractError("STATE_CONFLICT", "unknown proposal: " + proposalId);
    }
    if (prop.status === "confirmed") return prop;
    if (prop.status !== "pending") {
      throw new ContractError("STATE_CONFLICT", "proposal is " + prop.status);
    }
    const rec = this.requireRecord(prop.idempotencyKey);

    if (prop.kind === "role") {
      const p = prop.payload as RoleProposalInput;
      assertNotAutoAll(p.sessionMode);
      const ms = new Membership(this.board, rec.org as string, host, { now: this.clock });
      const recruitment = new Recruitment(this.board, ms, { now: this.clock });
      recruitment.postDemand(host, {
        demandKey: p.demandKey,
        role: p.role,
        responsibilities: p.responsibilities,
        capabilities: p.capabilities,
        workload: p.workload,
        budgetMicroUSD: p.budgetMicroUSD,
        acceptanceCriteria: p.acceptanceCriteria,
      });
      if (p.employee) {
        const exists = this.board
          .storeHandle()
          .one<{ x: number }>("SELECT 1 AS x FROM agents WHERE project=? AND agent=?", this.project, p.employee);
        if (!exists) {
          this.board.register({
            agent: p.employee,
            read: [...new Set(p.read ?? ["room", "reports"])],
            publish: [...new Set(p.publish ?? ["room", "reports"])],
          });
        }
      }
    } else {
      const p = prop.payload as SubscriptionProposalInput;
      assertNotAutoAll(p.sessionMode);
      const exists = this.board
        .storeHandle()
        .one<{ x: number }>("SELECT 1 AS x FROM agents WHERE project=? AND agent=?", this.project, p.agent);
      if (!exists) {
        this.board.register({
          agent: p.agent,
          read: [...new Set(p.read ?? [p.topic, "room", "reports"])],
          publish: [...new Set(p.publish ?? ["room", "reports"])],
        });
      }
      const types = p.types && p.types.length > 0 ? p.types : ["task"];
      this.board.subscribe({
        agent: p.agent,
        name: p.name,
        all: types.map((type) => ({ topic: p.topic, type })),
      });
    }

    const now = this.clock();
    this.db
      .query("UPDATE bootstrap_proposals SET status='confirmed', confirmed_by=?, confirmed_at=? WHERE id=?")
      .run(host, now, prop.id);
    this.audit("bootstrap.proposal_confirmed", host, prop.id, {
      idempotencyKey: prop.idempotencyKey,
      kind: prop.kind,
    });
    return this.getProposal(prop.id)!;
  }

  /**
   * Host-only: confirm handover after role and subscription proposals are confirmed (TL0 #4 + #5).
   * Still probes live schedule-host & exec-host locks/heartbeats before reporting managed=true.
   */
  confirmHandover(caller: BootstrapCaller, idempotencyKey: string): BootstrapResult {
    const host = this.requireHost(caller, "confirmHandover");
    this.requireRecord(idempotencyKey);
    const props = this.listProposals(idempotencyKey);
    const confirmedRoles = props.filter((p) => p.kind === "role" && p.status === "confirmed");
    const confirmedSubs = props.filter((p) => p.kind === "subscription" && p.status === "confirmed");
    if (confirmedRoles.length === 0 || confirmedSubs.length === 0) {
      throw new ContractError(
        "STATE_CONFLICT",
        "cannot confirm handover before at least one role and one subscription proposal are confirmed",
      );
    }

    const now = this.clock();
    this.db
      .query(
        `UPDATE bootstrap_records
         SET host_confirmed=1, host_confirmed_at=?, host_confirmed_by=?, step='confirmed', updated_at=?
         WHERE idempotency_key=?`,
      )
      .run(now, host, now, idempotencyKey);

    this.audit("bootstrap.host_confirmed", host, idempotencyKey, {
      confirmedRoles: confirmedRoles.length,
      confirmedSubscriptions: confirmedSubs.length,
    });
    return this.getStatus(idempotencyKey);
  }

  getProposal(id: string): BootstrapProposalRecord | null {
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM bootstrap_proposals WHERE id=? AND project=?",
      )
      .get(id, this.project);
    return row ? toProposalRecord(row) : null;
  }

  listProposals(idempotencyKey: string): BootstrapProposalRecord[] {
    return this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM bootstrap_proposals WHERE idempotency_key=? AND project=? ORDER BY created_at ASC, id ASC",
      )
      .all(idempotencyKey, this.project)
      .map(toProposalRecord);
  }

  /** Convenience wrapper to confirm a pending risk_confirm_required form and complete bootstrap (10.8B + §11). */
  confirmRiskBootstrap(
    caller: BootstrapCaller,
    confirmationId: string,
    input: Omit<BootstrapInput, "riskConfirmationId">,
  ): BootstrapResult {
    return this.bootstrap(caller, { ...input, riskConfirmationId: confirmationId });
  }

  private readCurrentPolicyVersionReadOnly(): number {
    if (!existsSync(this.ownerControlDbPath)) return 1;
    let db: Database | null = null;
    try {
      db = openReadOnlyDatabase(this.ownerControlDbPath);
      const row = db
        .query<{ v: number | null }, [string]>("SELECT MAX(version) AS v FROM owner_policies WHERE project=?")
        .get(this.project);
      return row?.v ?? 1;
    } catch {
      return 1;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  listBootstraps(): Array<{ idempotencyKey: string; project: string; org: string; hostConfirmed: boolean }> {
    return this.db
      .query<Record<string, unknown>, [string]>(
        "SELECT idempotency_key, project, org, host_confirmed FROM bootstrap_records WHERE project=? ORDER BY created_at ASC",
      )
      .all(this.project)
      .map((r) => ({
        idempotencyKey: r.idempotency_key as string,
        project: r.project as string,
        org: r.org as string,
        hostConfirmed: r.host_confirmed === 1,
      }));
  }

  private requireRecord(idempotencyKey: string): Record<string, unknown> {
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM bootstrap_records WHERE idempotency_key=? AND project=?",
      )
      .get(idempotencyKey, this.project);
    if (!row) {
      throw new ContractError("STATE_CONFLICT", "unknown bootstrap record: " + idempotencyKey);
    }
    return row;
  }

  /**
   * Evaluate live managed status (TL0 #5):
   * managed=true & canExit=true ONLY when:
   *   1. bootstrap state, org, constraints, and schedules are persisted;
   *   2. host has confirmed proposals and handover;
   *   3. service discovery succeeds AND schedule-host + exec-host locks & heartbeats are live.
   */
  getStatus(idempotencyKey: string): BootstrapResult {
    const rec = this.requireRecord(idempotencyKey);
    const props = this.listProposals(idempotencyKey);
    const schedules = this.board.schedules();
    const reportSched = schedules.find((s) => s.id === rec.report_schedule_id);
    const reviewSched = schedules.find((s) => s.id === rec.review_schedule_id);
    const discovery = discoverBlackboardService(this.stateDir, {
      now: this.clock(),
      maxHeartbeatAgeMs: this.maxHeartbeatAgeMs,
      expectedDbPath: this.dbPath,
      expectedProject: this.project,
    });

    const reasons: string[] = [];
    const persisted =
      rec.step !== "in_progress" &&
      rec.step !== "init" &&
      rec.step !== "org_created" &&
      rec.step !== "constraints_registered" &&
      Boolean(reportSched) &&
      Boolean(reviewSched);
    if (!persisted) reasons.push("bootstrap_not_fully_persisted");

    const hostConfirmed = rec.host_confirmed === 1;
    if (!hostConfirmed) reasons.push("awaiting_host_confirmation");

    if (!discovery.discovered) {
      for (const r of discovery.reasons) reasons.push(r);
    }

    const managed = persisted && hostConfirmed && discovery.discovered && reasons.length === 0;
    const exitNotice = managed
      ? "已托管，后台日程与执行服务均运行正常，您可以退出终端。"
      : "未托管（原因：" + reasons.join("，") + "）。后台尚未完成接管，请勿退出终端。";

    return {
      status: managed ? "managed" : "unmanaged",
      managed,
      canExit: managed,
      exitNotice,
      reasons,
      idempotencyKey,
      project: this.project,
      org: rec.org as string,
      host: rec.host as string,
      objective: rec.objective as string,
      simulated: rec.simulated === 1,
      capitalRange: {
        amount: rec.capital_amount as number,
        currency: rec.capital_currency as string,
        simulated: true,
      },
      manager: rec.manager as string,
      approvalConstraint: {
        mode: "per_purchase",
        policyVersion: rec.policy_version as number,
        ownerControlDbPath: this.ownerControlDbPath,
        note:
          "初期采购逐笔审批（模拟资金 " +
          String(rec.capital_amount) +
          " " +
          String(rec.capital_currency) +
          ", simulated=true）",
      },
      reportSchedule: {
        scheduleId: (rec.report_schedule_id as string) ?? "",
        timezone: rec.report_timezone as string,
        at: rec.report_at as string,
        nextAt: reportSched?.nextAt ?? null,
      },
      inspectionSchedule: {
        goalId: (rec.review_goal_id as string) ?? "",
        scheduleId: (rec.review_schedule_id as string) ?? "",
        reviewPeriodMs: rec.review_period_ms as number,
        nextAt: reviewSched?.nextAt ?? null,
      },
      hostConfirmed,
      proposals: props,
      discovery,
    };
  }
}
