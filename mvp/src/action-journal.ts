import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Board } from "./board";
import { name } from "./contracts";
import { ContractError } from "./contracts-v2";
import type { OwnerControl, OwnerCaller } from "./owner-control";
import { BOARD_CONTRACT_SCHEMA_VERSION, migrationCommand } from "./storage";

export const ACTION_JOURNAL_MIN_BOARD_SCHEMA_VERSION = BOARD_CONTRACT_SCHEMA_VERSION;
export const DEFAULT_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_LEASE_TTL_MS = 30 * 1000;
export const DEFAULT_RECONCILE_TICK_MAX_ACTIONS = 5;
export const DEFAULT_RECONCILE_TICK_BUDGET_MS = 1000;
export const DEFAULT_RECONCILE_TICK_BUSY_TIMEOUT_MS = 200;

export type BusinessActionKind = "purchase" | "order" | "message" | "after_sales";
export type BusinessActionStatus =
  | "prepared"
  | "sending"
  | "unknown"
  | "frozen"
  | "succeeded"
  | "failed_confirmed"
  | "cancelled";

export type AdapterLookupOutcome =
  | "succeeded"
  | "failed_confirmed"
  | "not_found_confirmed"
  | "not_found_uncertain"
  | "unavailable";

export interface ActionReceipt {
  externalId: string;
  idempotencyKey: string;
  paramsDigest: string;
  amountMinor: number;
  currency: string;
  leaseGen?: number;
  occurredAt?: number;
  raw?: Record<string, unknown>;
}

export interface AdapterSendRequest {
  project: string;
  actionId: string;
  kind: BusinessActionKind;
  idempotencyKey: string;
  paramsDigest: string;
  params: Record<string, unknown>;
  amountMinor: number;
  currency: string;
  leaseGen: number;
  authorizationId: string | null;
}

export interface AdapterSendResponse {
  outcome: "succeeded" | "failed_confirmed" | "timeout" | "unknown";
  receipt?: ActionReceipt;
  reason?: string;
}

export interface AdapterLookupRequest {
  project: string;
  actionId: string;
  kind: BusinessActionKind;
  idempotencyKey: string;
  paramsDigest: string;
  /** Action params, so simulated adapters can enforce simulated=true (§11.2 #1). */
  params?: Record<string, unknown>;
  amountMinor: number;
  currency: string;
  authorizationId: string | null;
}

export interface AdapterLookupResponse {
  outcome: AdapterLookupOutcome;
  receipt?: ActionReceipt;
  reason?: string;
}

export interface ActionAdapter {
  readonly id: string;
  readonly version: string;
  readonly idempotent: boolean;
  send(req: AdapterSendRequest): Promise<AdapterSendResponse>;
  lookup(req: AdapterLookupRequest): Promise<AdapterLookupResponse>;
}

export interface ReadOnlyActionAdapter {
  readonly id: string;
  readonly version: string;
  readonly idempotent: boolean;
  lookup(req: AdapterLookupRequest): Promise<AdapterLookupResponse>;
}

export interface BusinessActionRecord {
  id: string;
  project: string;
  actionId: string;
  kind: BusinessActionKind;
  authorizationId: string | null;
  paramsDigest: string;
  params: Record<string, unknown>;
  amountMinor: number;
  currency: string;
  adapterId: string;
  adapterVersion: string;
  idempotencyKey: string;
  idempotencyExpiresAt: number;
  status: BusinessActionStatus;
  leaseHolder: string | null;
  leaseGen: number;
  leaseExpiresAt: number | null;
  appointmentId: string | null;
  contractId: string | null;
  receipt: ActionReceipt | null;
  failureReason: string | null;
  hostDecision: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
}

export interface ActionAttemptRecord {
  id: string;
  project: string;
  actionId: string;
  attemptKind: "send" | "lookup";
  leaseGen: number;
  idempotencyKey: string;
  outcomeClass: string;
  detail: Record<string, unknown> | null;
  startedAt: number;
  finishedAt: number;
}

export interface PendingSummary {
  project: string;
  totalCount: number;
  byStatus: {
    sending: number;
    unknown: number;
    frozen: number;
  };
  byCurrency: Array<{
    currency: string;
    count: number;
    amountMinor: number;
  }>;
}

export interface ExecuteActionInput {
  actionId: string;
  kind: BusinessActionKind;
  adapterId: string;
  params: Record<string, unknown>;
  amountMinor?: number;
  currency?: string;
  authorizationId?: string;
  executionToken?: string;
  appointmentId?: string;
  contractId?: string;
  leaseHolder?: string;
  idempotencyTtlMs?: number;
  leaseTtlMs?: number;
}

export interface ReconcileOptions {
  readOnly?: boolean;
  maxLookupAttempts?: number;
  lookupBackoffMs?: number[];
  leaseHolder?: string;
  leaseTtlMs?: number;
  executionToken?: string;
}

export interface HostFrozenDecisionInput {
  actionId: string;
  decision: "approve_retry_same_key" | "terminate_failed" | "confirm_succeeded";
  reason?: string;
  receipt?: ActionReceipt;
  leaseHolder?: string;
  executionToken?: string;
}

export interface ActionJournalOptions {
  now?: () => number;
  busyTimeoutMs?: number;
  ownerControl?: OwnerControl;
  sleep?: (ms: number) => Promise<void>;
}

const ACTIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS business_actions (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  action_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  authorization_id TEXT,
  params_digest TEXT NOT NULL,
  params_json TEXT NOT NULL,
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL,
  adapter_id TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  idempotency_expires_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  lease_holder TEXT,
  lease_gen INTEGER NOT NULL DEFAULT 0,
  lease_token_hash TEXT,
  lease_expires_at INTEGER,
  appointment_id TEXT,
  contract_id TEXT,
  receipt_json TEXT,
  failure_reason TEXT,
  host_decision_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(project, action_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_business_actions_purchase_auth
  ON business_actions(project, authorization_id)
  WHERE kind = 'purchase' AND authorization_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_business_actions_status
  ON business_actions(project, status, updated_at);

CREATE TABLE IF NOT EXISTS action_attempts (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  action_id TEXT NOT NULL,
  attempt_kind TEXT NOT NULL,
  lease_gen INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL,
  outcome_class TEXT NOT NULL,
  detail_json TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_action_attempts_action
  ON action_attempts(project, action_id, started_at);

CREATE TABLE IF NOT EXISTS action_outbox (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  action_id TEXT NOT NULL,
  target TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  delivered_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_action_outbox_pending
  ON action_outbox(project, delivered_at, created_at);
`;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

function isSqliteBusy(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code ?? "");
  const message = String((err as { message?: unknown })?.message ?? err ?? "");
  return (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    code.startsWith("SQLITE_BUSY") ||
    code.startsWith("SQLITE_LOCKED") ||
    /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message)
  );
}

function assertNotSymlink(path: string, label: string): void {
  if (!existsSync(path)) return;
  const st = lstatSync(path);
  if (st.isSymbolicLink()) {
    throw new ContractError("INVALID_CONTRACT", label + " must not be a symlink: " + path);
  }
}

/**
 * Test-only crash injection (design §9.2). Enabled only when NEO_ACTION_CRASH_AT names a point;
 * unset in production, so this is a no-op outside tests.
 */
function crashPoint(point: string): void {
  if (process.env.NEO_ACTION_CRASH_AT === point) {
    process.kill(process.pid, "SIGKILL");
  }
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

function toActionRecord(r: Record<string, unknown>): BusinessActionRecord {
  return {
    id: r.id as string,
    project: r.project as string,
    actionId: r.action_id as string,
    kind: r.kind as BusinessActionKind,
    authorizationId: (r.authorization_id as string | null) ?? null,
    paramsDigest: r.params_digest as string,
    params: JSON.parse(r.params_json as string) as Record<string, unknown>,
    amountMinor: r.amount_minor as number,
    currency: r.currency as string,
    adapterId: r.adapter_id as string,
    adapterVersion: r.adapter_version as string,
    idempotencyKey: r.idempotency_key as string,
    idempotencyExpiresAt: r.idempotency_expires_at as number,
    status: r.status as BusinessActionStatus,
    leaseHolder: (r.lease_holder as string | null) ?? null,
    leaseGen: r.lease_gen as number,
    leaseExpiresAt: (r.lease_expires_at as number | null) ?? null,
    appointmentId: (r.appointment_id as string | null) ?? null,
    contractId: (r.contract_id as string | null) ?? null,
    receipt: r.receipt_json ? (JSON.parse(r.receipt_json as string) as ActionReceipt) : null,
    failureReason: (r.failure_reason as string | null) ?? null,
    hostDecision: r.host_decision_json ? (JSON.parse(r.host_decision_json as string) as Record<string, unknown>) : null,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

/**
 * Host-only adapter registry distinguishing read-only lookup adapters from effect-capable adapters.
 * Verifiers only receive ReadOnlyActionAdapter views (never send).
 */
export class ActionAdapterRegistry {
  private readonly adapters = new Map<string, ActionAdapter>();
  private readonly hostToken = Symbol("host-adapter-registry");

  registerHostAdapter(adapter: ActionAdapter): void {
    const id = name(adapter.id);
    if (!adapter.version || typeof adapter.version !== "string") {
      throw new ContractError("INVALID_CONTRACT", "adapter.version must be a non-empty string");
    }
    this.adapters.set(id, adapter);
  }

  getEffectAdapter(idInput: string): ActionAdapter {
    const id = name(idInput);
    const a = this.adapters.get(id);
    if (!a) throw new ContractError("UNKNOWN_ACTION", "unregistered action adapter: " + id);
    return a;
  }

  getReadOnlyAdapter(idInput: string): ReadOnlyActionAdapter {
    const a = this.getEffectAdapter(idInput);
    return Object.freeze({
      id: a.id,
      version: a.version,
      idempotent: a.idempotent,
      lookup: (req: AdapterLookupRequest) => a.lookup(req),
    });
  }

  has(idInput: string): boolean {
    return this.adapters.has(name(idInput));
  }

  listIds(): string[] {
    return [...this.adapters.keys()];
  }

  /** Internal token marker to prove registry originated from host setup. */
  getHostMarker(): symbol {
    return this.hostToken;
  }
}

export interface ReadOnlyActionVerifier {
  inspectAction(actionId: string): BusinessActionRecord | null;
  listPending(): BusinessActionRecord[];
  pendingSummary(): PendingSummary;
  lookupReadOnly(actionId: string): Promise<AdapterLookupResponse>;
}

export function createReadOnlyVerifier(
  journal: ActionJournal,
  registry: ActionAdapterRegistry,
): ReadOnlyActionVerifier {
  return Object.freeze({
    inspectAction: (actionId: string) => journal.getAction(actionId),
    listPending: () => journal.listPendingActions(),
    pendingSummary: () => journal.pendingSummary(),
    lookupReadOnly: async (actionId: string) => {
      const action = journal.getAction(actionId);
      if (!action) throw new ContractError("UNKNOWN_ACTION", "action not found: " + actionId);
      const ro = registry.getReadOnlyAdapter(action.adapterId);
      return ro.lookup({
        project: action.project,
        actionId: action.actionId,
        kind: action.kind,
        idempotencyKey: action.idempotencyKey,
        paramsDigest: action.paramsDigest,
        params: action.params,
        amountMinor: action.amountMinor,
        currency: action.currency,
        authorizationId: action.authorizationId,
      });
    },
  });
}

export class ActionJournal {
  readonly board: Board;
  readonly project: string;
  readonly dbPath: string;
  private readonly db: Database;
  private readonly clock: () => number;
  private readonly ownerControl?: OwnerControl;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(board: Board, dbPath: string, options: ActionJournalOptions = {}) {
    this.board = board;
    this.project = board.project;
    this.dbPath = resolve(dbPath);
    this.clock = options.now ?? (() => Date.now());
    this.ownerControl = options.ownerControl;
    this.sleepFn = options.sleep ?? defaultSleep;

    // 10.1A: Check board.sqlite schema version BEFORE creating actions.sqlite or its directory.
    const boardSchema = board.storeHandle().schemaVersion;
    if (boardSchema < ACTION_JOURNAL_MIN_BOARD_SCHEMA_VERSION) {
      throw new ContractError(
        "SCHEMA_UPGRADE_REQUIRED",
        "ActionJournal requires board schema >= v" +
          ACTION_JOURNAL_MIN_BOARD_SCHEMA_VERSION +
          " (got v" +
          boardSchema +
          "); run " +
          migrationCommand(board.storeHandle().path),
      );
    }

    const dir = dirname(this.dbPath);
    assertNotSymlink(dir, "actions.sqlite parent directory");
    assertNotSymlink(this.dbPath, "actions.sqlite");
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try { chmodSync(dir, 0o700); } catch { /* ignore if not owner */ }

    const busyMs = options.busyTimeoutMs ?? 5000;
    this.db = new Database(this.dbPath);
    try {
      this.db.exec("PRAGMA busy_timeout=" + Math.max(0, Math.floor(busyMs)) + ";");
      this.db.exec("PRAGMA journal_mode=WAL;");
      this.db.exec("PRAGMA synchronous=FULL;");
      this.db.exec("PRAGMA foreign_keys=ON;");
      this.db.exec(ACTIONS_SCHEMA);
      try { chmodSync(this.dbPath, 0o600); } catch { /* ignore */ }
    } catch (err) {
      this.db.close();
      if (isSqliteBusy(err)) {
        throw new ContractError("STATE_CONFLICT", "actions.sqlite busy: " + String(err));
      }
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  getAction(actionIdInput: string): BusinessActionRecord | null {
    const actionId = name(actionIdInput);
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM business_actions WHERE project=? AND action_id=?",
      )
      .get(this.project, actionId);
    return row ? toActionRecord(row) : null;
  }

  listAttempts(actionIdInput: string): ActionAttemptRecord[] {
    const actionId = name(actionIdInput);
    return this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM action_attempts WHERE project=? AND action_id=? ORDER BY started_at ASC, rowid ASC",
      )
      .all(this.project, actionId)
      .map((r) => ({
        id: r.id as string,
        project: r.project as string,
        actionId: r.action_id as string,
        attemptKind: r.attempt_kind as "send" | "lookup",
        leaseGen: r.lease_gen as number,
        idempotencyKey: r.idempotency_key as string,
        outcomeClass: r.outcome_class as string,
        detail: r.detail_json ? (JSON.parse(r.detail_json as string) as Record<string, unknown>) : null,
        startedAt: r.started_at as number,
        finishedAt: r.finished_at as number,
      }));
  }

  listPendingActions(limit?: number): BusinessActionRecord[] {
    const sql =
      "SELECT * FROM business_actions WHERE project=? AND status IN ('sending','unknown','frozen') " +
      "ORDER BY updated_at ASC, created_at ASC" +
      (limit !== undefined ? " LIMIT " + Math.max(1, Math.floor(limit)) : "");
    return this.db
      .query<Record<string, unknown>, [string]>(sql)
      .all(this.project)
      .map(toActionRecord);
  }

  pendingSummary(): PendingSummary {
    const rows = this.db
      .query<{ status: string; currency: string; amount_minor: number }, [string]>(
        "SELECT status, currency, amount_minor FROM business_actions " +
          "WHERE project=? AND status IN ('sending','unknown','frozen')",
      )
      .all(this.project);
    const byStatus = { sending: 0, unknown: 0, frozen: 0 };
    const currMap = new Map<string, { currency: string; count: number; amountMinor: number }>();
    for (const r of rows) {
      if (r.status === "sending") byStatus.sending++;
      else if (r.status === "unknown") byStatus.unknown++;
      else if (r.status === "frozen") byStatus.frozen++;
      const cur = currMap.get(r.currency) ?? { currency: r.currency, count: 0, amountMinor: 0 };
      cur.count++;
      cur.amountMinor += r.amount_minor;
      currMap.set(r.currency, cur);
    }
    return {
      project: this.project,
      totalCount: rows.length,
      byStatus,
      byCurrency: [...currMap.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
    };
  }

  private recordAttempt(
    actionId: string,
    attemptKind: "send" | "lookup",
    leaseGen: number,
    idempotencyKey: string,
    outcomeClass: string,
    detail: Record<string, unknown> | null,
    startedAt: number,
    finishedAt: number,
  ): void {
    const id = "att-" + randomBytes(10).toString("hex");
    this.db
      .query(
        "INSERT INTO action_attempts(" +
          "id, project, action_id, attempt_kind, lease_gen, idempotency_key, outcome_class, detail_json, started_at, finished_at" +
          ") VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        this.project,
        actionId,
        attemptKind,
        leaseGen,
        idempotencyKey,
        outcomeClass,
        detail ? JSON.stringify(detail) : null,
        startedAt,
        finishedAt,
      );
  }

  private enqueueOutbox(
    actionId: string,
    target: "owner_control" | "board_audit",
    eventType: string,
    payload: Record<string, unknown>,
    dedupeKey: string,
  ): void {
    const id = "obx-" + randomBytes(10).toString("hex");
    this.db
      .query(
        "INSERT OR IGNORE INTO action_outbox(" +
          "id, project, action_id, target, event_type, payload_json, dedupe_key, delivered_at, attempts, last_error, created_at" +
          ") VALUES (?,?,?,?,?,?,?,NULL,0,NULL,?)",
      )
      .run(id, this.project, actionId, target, eventType, JSON.stringify(payload), dedupeKey, this.clock());
  }

  flushOutbox(executionTokens?: Map<string, string>): { delivered: number; failed: number } {
    const rows = this.db
      .query<{
        id: string;
        action_id: string;
        target: string;
        event_type: string;
        payload_json: string;
        attempts: number;
      }, [string]>(
        "SELECT id, action_id, target, event_type, payload_json, attempts FROM action_outbox " +
          "WHERE project=? AND delivered_at IS NULL ORDER BY created_at ASC LIMIT 50",
      )
      .all(this.project);
    let delivered = 0;
    let failed = 0;
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      try {
        if (row.target === "board_audit") {
          const store = this.board.storeHandle();
          store.write(() => {
            store.record(row.event_type, (payload.actor as string | null) ?? null, row.action_id, row.payload_json);
          });
          this.db
            .query("UPDATE action_outbox SET delivered_at=?, attempts=attempts+1, last_error=NULL WHERE id=?")
            .run(this.clock(), row.id);
          delivered++;
        } else if (row.target === "owner_control") {
          crashPoint("before_owner_sync");
          if (!this.ownerControl) {
            this.db
              .query("UPDATE action_outbox SET delivered_at=?, attempts=attempts+1, last_error=NULL WHERE id=?")
              .run(this.clock(), row.id);
            delivered++;
            continue;
          }
          const authId = payload.authorizationId as string | undefined;
          const ok = payload.ok as boolean;
          const token = executionTokens?.get(row.action_id) ?? (payload.executionToken as string | undefined);
          if (authId && token) {
            try {
              this.ownerControl.recordExecutionOutcome(authId, { ok, result: payload }, token);
            } catch (err) {
              // If already terminal in owner_control, treat as idempotently delivered.
              if (!(err instanceof ContractError && err.code === "STATE_CONFLICT")) {
                throw err;
              }
            }
          }
          this.db
            .query("UPDATE action_outbox SET delivered_at=?, attempts=attempts+1, last_error=NULL WHERE id=?")
            .run(this.clock(), row.id);
          delivered++;
        }
      } catch (err) {
        failed++;
        this.db
          .query("UPDATE action_outbox SET attempts=attempts+1, last_error=? WHERE id=?")
          .run(String(err), row.id);
      }
    }
    return { delivered, failed };
  }

  private verifyReceipt(action: BusinessActionRecord, receipt: ActionReceipt | undefined, expectedLeaseGen?: number): string | null {
    if (!receipt || typeof receipt !== "object") return "missing_receipt";
    if (!receipt.externalId || typeof receipt.externalId !== "string") return "missing_external_id";
    if (receipt.idempotencyKey !== action.idempotencyKey) return "idempotency_key_mismatch";
    if (receipt.paramsDigest !== action.paramsDigest) return "params_digest_mismatch";
    if (receipt.amountMinor !== action.amountMinor) return "amount_minor_mismatch";
    if (receipt.currency !== action.currency) return "currency_mismatch";
    if (expectedLeaseGen !== undefined && receipt.leaseGen !== undefined && receipt.leaseGen !== expectedLeaseGen) {
      return "lease_gen_mismatch";
    }
    return null;
  }

  /**
   * Record a rejected write from an outdated lease. Does not change action state.
   */
  private recordStaleLease(
    action: BusinessActionRecord,
    attemptKind: "send" | "lookup",
    leaseGen: number,
    intended: string,
  ): BusinessActionRecord {
    const now = this.clock();
    const current = this.getAction(action.actionId) ?? action;
    this.recordAttempt(
      action.actionId,
      attemptKind,
      leaseGen,
      action.idempotencyKey,
      "stale_lease",
      { intended, currentLeaseGen: current.leaseGen, currentStatus: current.status },
      now,
      now,
    );
    return current;
  }

  private leaseStillHeld(actionId: string, leaseGen: number): boolean {
    const row = this.db
      .query<{ lease_gen: number }, [string, string]>(
        "SELECT lease_gen FROM business_actions WHERE project=? AND action_id=?",
      )
      .get(this.project, actionId);
    return row !== null && row.lease_gen === leaseGen;
  }

  /**
   * Terminal write. When expectedLeaseGen is set (send/reconcile writeback), the row is updated
   * only if lease_gen still equals it. Host decisions omit expectedLeaseGen but still cannot overwrite a terminal state.
   */
  private transitionTerminal(
    action: BusinessActionRecord,
    status: "succeeded" | "failed_confirmed",
    receipt: ActionReceipt | null,
    failureReason: string | null,
    executionToken?: string,
    expectedLeaseGen?: number,
    attemptKind: "send" | "lookup" = "send",
  ): BusinessActionRecord {
    const now = this.clock();
    let applied = false;
    let stale = false;
    this.db.transaction(() => {
      const leaseClause = expectedLeaseGen === undefined ? "" : " AND lease_gen=?";
      const args: Array<string | number | null> = [
        status,
        receipt ? JSON.stringify(receipt) : null,
        failureReason,
        now,
        this.project,
        action.actionId,
      ];
      if (expectedLeaseGen !== undefined) args.push(expectedLeaseGen);
      const upd = this.db
        .query(
          "UPDATE business_actions SET status=?, receipt_json=?, failure_reason=?, lease_holder=NULL, lease_expires_at=NULL, updated_at=? " +
            "WHERE project=? AND action_id=? AND status NOT IN ('succeeded','failed_confirmed','cancelled')" +
            leaseClause,
        )
        .run(...args);
      if (upd.changes !== 1) {
        if (expectedLeaseGen !== undefined && !this.leaseStillHeld(action.actionId, expectedLeaseGen)) stale = true;
        return;
      }
      applied = true;
      this.enqueueOutbox(
        action.actionId,
        "board_audit",
        "action." + status,
        {
          actionId: action.actionId,
          kind: action.kind,
          authorizationId: action.authorizationId,
          idempotencyKey: action.idempotencyKey,
          amountMinor: action.amountMinor,
          currency: action.currency,
          externalId: receipt?.externalId ?? null,
          failureReason,
        },
        this.project + ":" + action.actionId + ":board_audit:" + status,
      );
      if (action.kind === "purchase" && action.authorizationId) {
        this.enqueueOutbox(
          action.actionId,
          "owner_control",
          "action.owner_sync",
          {
            actionId: action.actionId,
            authorizationId: action.authorizationId,
            ok: status === "succeeded",
            externalId: receipt?.externalId ?? null,
            failureReason,
            idempotencyKey: action.idempotencyKey,
          },
          this.project + ":" + action.actionId + ":owner_control:" + status,
        );
      }
    }).immediate();

    if (stale) return this.recordStaleLease(action, attemptKind, expectedLeaseGen!, status);
    if (!applied) return this.getAction(action.actionId)!;
    crashPoint("after_receipt");
    const tokens = executionToken ? new Map([[action.actionId, executionToken]]) : undefined;
    this.flushOutbox(tokens);
    return this.getAction(action.actionId)!;
  }

  private transitionFrozen(
    actionId: string,
    reason: string,
    expectedLeaseGen?: number,
    attemptKind: "send" | "lookup" = "lookup",
  ): BusinessActionRecord {
    const now = this.clock();
    let applied = false;
    let stale = false;
    this.db.transaction(() => {
      const leaseClause = expectedLeaseGen === undefined ? "" : " AND lease_gen=?";
      const args: Array<string | number> = [reason, now, this.project, actionId];
      if (expectedLeaseGen !== undefined) args.push(expectedLeaseGen);
      const upd = this.db
        .query(
          "UPDATE business_actions SET status='frozen', failure_reason=?, lease_holder=NULL, lease_expires_at=NULL, updated_at=? " +
            "WHERE project=? AND action_id=? AND status NOT IN ('succeeded','failed_confirmed','cancelled')" +
            leaseClause,
        )
        .run(...args);
      if (upd.changes !== 1) {
        if (expectedLeaseGen !== undefined && !this.leaseStillHeld(actionId, expectedLeaseGen)) stale = true;
        return;
      }
      applied = true;
      this.enqueueOutbox(
        actionId,
        "board_audit",
        "action.frozen",
        { actionId, reason },
        this.project + ":" + actionId + ":board_audit:frozen:" + reason,
      );
    }).immediate();
    if (stale) {
      const current = this.getAction(actionId)!;
      return this.recordStaleLease(current, attemptKind, expectedLeaseGen!, "frozen:" + reason);
    }
    if (applied) this.flushOutbox();
    return this.getAction(actionId)!;
  }

  /** Mark a send timeout/unknown only while this send still holds the lease. */
  private markUnknownIfLeaseHeld(action: BusinessActionRecord, leaseGen: number): { action: BusinessActionRecord; stale: boolean } {
    const finishedAt = this.clock();
    const upd = this.db
      .query(
        "UPDATE business_actions SET status='unknown', updated_at=? WHERE project=? AND action_id=? AND status='sending' AND lease_gen=?",
      )
      .run(finishedAt, this.project, action.actionId, leaseGen);
    if (upd.changes !== 1 && !this.leaseStillHeld(action.actionId, leaseGen)) {
      return { action: this.recordStaleLease(action, "send", leaseGen, "unknown"), stale: true };
    }
    return { action: this.getAction(action.actionId)!, stale: false };
  }

  async executeAction(
    registry: ActionAdapterRegistry,
    input: ExecuteActionInput,
  ): Promise<{ action: BusinessActionRecord; reconciled: boolean; sent: boolean }> {
    const actionId = name(input.actionId);
    const kind = input.kind;
    if (!["purchase", "order", "message", "after_sales"].includes(kind)) {
      throw new ContractError("INVALID_CONTRACT", "invalid business action kind: " + String(kind));
    }
    const amountMinor = kind === "message" ? 0 : (input.amountMinor ?? 0);
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
      throw new ContractError("INVALID_CONTRACT", "amountMinor must be a non-negative safe integer");
    }
    const currency = (input.currency ?? "CNY").trim().toUpperCase();
    if (!currency) throw new ContractError("INVALID_CONTRACT", "currency must be non-empty");
    const adapter = registry.getEffectAdapter(input.adapterId);
    const paramsJson = canonicalJson(input.params ?? {});
    const paramsDigest = sha256(paramsJson);
    const authId = input.authorizationId ? name(input.authorizationId) : null;
    const leaseHolder = input.leaseHolder ? name(input.leaseHolder) : "executor";
    const leaseTtlMs = input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    const idempotencyTtlMs = input.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
    const now = this.clock();

    type PrepResult =
      | { mode: "terminal"; action: BusinessActionRecord }
      | { mode: "reconcile"; action: BusinessActionRecord }
      | { mode: "send"; action: BusinessActionRecord; leaseGen: number };

    const prep: PrepResult = this.db.transaction(() => {
      const existing = this.getAction(actionId);
      if (existing) {
        if (
          existing.kind !== kind ||
          existing.paramsDigest !== paramsDigest ||
          existing.authorizationId !== authId ||
          existing.amountMinor !== amountMinor ||
          existing.currency !== currency
        ) {
          this.enqueueOutbox(
            actionId,
            "board_audit",
            "action.conflict",
            { actionId, kind, expectedDigest: existing.paramsDigest, actualDigest: paramsDigest },
            this.project + ":" + actionId + ":conflict:" + paramsDigest,
          );
          throw new ContractError("ACTION_CONFLICT", "action_id already exists with different parameters: " + actionId);
        }
        if (
          existing.status === "succeeded" ||
          existing.status === "failed_confirmed" ||
          existing.status === "cancelled"
        ) {
          return { mode: "terminal" as const, action: existing };
        }
        // sending / unknown / frozen -> NEVER blind resend; enter reconciliation
        return { mode: "reconcile" as const, action: existing };
      }

      if (kind === "purchase" && this.ownerControl?.isPaused("purchase")) {
        throw new ContractError("FORBIDDEN", "purchase actions are paused by owner");
      }

      const id = "act-" + randomBytes(10).toString("hex");
      const idempotencyKey = "ik-" + sha256(this.project + ":" + actionId + ":" + paramsDigest).slice(0, 32);
      const leaseTokenHash = sha256(randomBytes(16).toString("hex"));
      const leaseGen = 1;
      try {
        this.db
          .query(
            "INSERT INTO business_actions(" +
              "id, project, action_id, kind, authorization_id, params_digest, params_json, amount_minor, currency, " +
              "adapter_id, adapter_version, idempotency_key, idempotency_expires_at, status, " +
              "lease_holder, lease_gen, lease_token_hash, lease_expires_at, appointment_id, contract_id, " +
              "receipt_json, failure_reason, host_decision_json, created_at, updated_at" +
              ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'sending',?,?,?,?,?,?,NULL,NULL,NULL,?,?)",
          )
          .run(
            id,
            this.project,
            actionId,
            kind,
            authId,
            paramsDigest,
            paramsJson,
            amountMinor,
            currency,
            adapter.id,
            adapter.version,
            idempotencyKey,
            now + idempotencyTtlMs,
            leaseHolder,
            leaseGen,
            leaseTokenHash,
            now + leaseTtlMs,
            input.appointmentId ?? null,
            input.contractId ?? null,
            now,
            now,
          );
      } catch (err) {
        if (String(err).includes("UNIQUE constraint failed")) {
          throw new ContractError("ACTION_CONFLICT", "duplicate action or purchase authorization: " + actionId);
        }
        throw err;
      }
      return { mode: "send" as const, action: this.getAction(actionId)!, leaseGen };
    }).immediate();

    this.flushOutbox();
    if (prep.mode === "send") crashPoint("after_register");

    if (prep.mode === "terminal") {
      return { action: prep.action, reconciled: false, sent: false };
    }
    if (prep.mode === "reconcile") {
      const rec = await this.reconcileAction(registry, actionId, {
        leaseHolder,
        leaseTtlMs,
        executionToken: input.executionToken,
      });
      return { action: rec.action, reconciled: true, sent: rec.resent };
    }

    const sendResult = await this.invokeSend(adapter, prep.action, prep.leaseGen, input.executionToken);
    if (sendResult.stale) {
      return { action: sendResult.action, reconciled: false, sent: true };
    }
    if (sendResult.needsReconcile) {
      const rec = await this.reconcileAction(registry, actionId, {
        leaseHolder,
        leaseTtlMs,
        executionToken: input.executionToken,
      });
      return { action: rec.action, reconciled: true, sent: true };
    }
    return { action: sendResult.action, reconciled: false, sent: true };
  }

  private async invokeSend(
    adapter: ActionAdapter,
    action: BusinessActionRecord,
    leaseGen: number,
    executionToken?: string,
  ): Promise<{ action: BusinessActionRecord; needsReconcile: boolean; stale: boolean }> {
    const startedAt = this.clock();
    crashPoint("before_send");
    try {
      const res = await adapter.send({
        project: action.project,
        actionId: action.actionId,
        kind: action.kind,
        idempotencyKey: action.idempotencyKey,
        paramsDigest: action.paramsDigest,
        params: action.params,
        amountMinor: action.amountMinor,
        currency: action.currency,
        leaseGen,
        authorizationId: action.authorizationId,
      });
      const finishedAt = this.clock();
      crashPoint("after_send");
      this.recordAttempt(
        action.actionId,
        "send",
        leaseGen,
        action.idempotencyKey,
        res.outcome,
        { reason: res.reason ?? null, externalId: res.receipt?.externalId ?? null },
        startedAt,
        finishedAt,
      );
      if (res.outcome === "succeeded") {
        const mismatch = this.verifyReceipt(action, res.receipt, leaseGen);
        if (mismatch) {
          this.recordAttempt(
            action.actionId,
            "send",
            leaseGen,
            action.idempotencyKey,
            "receipt_mismatch",
            { mismatch },
            finishedAt,
            finishedAt,
          );
          const frozen = this.transitionFrozen(action.actionId, "receipt_mismatch:" + mismatch, leaseGen, "send");
          return { action: frozen, needsReconcile: false, stale: !this.leaseStillHeld(action.actionId, leaseGen) };
        }
        const done = this.transitionTerminal(action, "succeeded", res.receipt!, null, executionToken, leaseGen, "send");
        return { action: done, needsReconcile: false, stale: !this.leaseStillHeld(action.actionId, leaseGen) };
      }
      if (res.outcome === "failed_confirmed") {
        const failed = this.transitionTerminal(
          action,
          "failed_confirmed",
          null,
          res.reason ?? "failed_confirmed",
          executionToken,
          leaseGen,
          "send",
        );
        return {
          action: failed,
          needsReconcile: false,
          stale: !this.leaseStillHeld(action.actionId, leaseGen),
        };
      }
      // timeout or unknown -> mark unknown and reconcile
      const marked = this.markUnknownIfLeaseHeld(action, leaseGen);
      return { action: marked.action, needsReconcile: !marked.stale, stale: marked.stale };
    } catch (err) {
      const finishedAt = this.clock();
      this.recordAttempt(
        action.actionId,
        "send",
        leaseGen,
        action.idempotencyKey,
        "timeout",
        { error: String(err) },
        startedAt,
        finishedAt,
      );
      const marked = this.markUnknownIfLeaseHeld(action, leaseGen);
      return { action: marked.action, needsReconcile: !marked.stale, stale: marked.stale };
    }
  }

  /**
   * 10.3A: Always query external state first (even for idempotent adapters).
   * Pure read lookup retries up to maxLookupAttempts (default 3) with exponential backoff.
   */
  async reconcileAction(
    registry: ActionAdapterRegistry,
    actionIdInput: string,
    options: ReconcileOptions = {},
  ): Promise<{ action: BusinessActionRecord; lookupAttempts: number; resent: boolean }> {
    const actionId = name(actionIdInput);
    const current = this.getAction(actionId);
    if (!current) throw new ContractError("UNKNOWN_ACTION", "action not found: " + actionId);
    if (
      current.status === "succeeded" ||
      current.status === "failed_confirmed" ||
      current.status === "cancelled"
    ) {
      return { action: current, lookupAttempts: 0, resent: false };
    }
    const readOnly = options.readOnly === true;
    const roAdapter = registry.getReadOnlyAdapter(current.adapterId);
    const maxAttempts = Math.max(1, options.maxLookupAttempts ?? 3);
    const backoff = options.lookupBackoffMs ?? [50, 100, 200];

    let lookupRes: AdapterLookupResponse | null = null;
    let attempts = 0;
    for (let i = 0; i < maxAttempts; i++) {
      attempts++;
      const startedAt = this.clock();
      try {
        const res = await roAdapter.lookup({
          project: current.project,
          actionId: current.actionId,
          kind: current.kind,
          idempotencyKey: current.idempotencyKey,
          paramsDigest: current.paramsDigest,
          params: current.params,
          amountMinor: current.amountMinor,
          currency: current.currency,
          authorizationId: current.authorizationId,
        });
        const finishedAt = this.clock();
        this.recordAttempt(
          current.actionId,
          "lookup",
          current.leaseGen,
          current.idempotencyKey,
          res.outcome,
          { attempt: attempts, reason: res.reason ?? null, externalId: res.receipt?.externalId ?? null },
          startedAt,
          finishedAt,
        );
        if (res.outcome === "unavailable" && i + 1 < maxAttempts) {
          await this.sleepFn(backoff[Math.min(i, backoff.length - 1)] ?? 0);
          continue;
        }
        lookupRes = res;
        break;
      } catch (err) {
        const finishedAt = this.clock();
        this.recordAttempt(
          current.actionId,
          "lookup",
          current.leaseGen,
          current.idempotencyKey,
          "network_error",
          { attempt: attempts, error: String(err) },
          startedAt,
          finishedAt,
        );
        if (i + 1 < maxAttempts) {
          await this.sleepFn(backoff[Math.min(i, backoff.length - 1)] ?? 0);
        }
      }
    }

    if (!lookupRes) {
      return {
        action: this.transitionFrozen(current.actionId, "lookup_exhausted", current.leaseGen, "lookup"),
        lookupAttempts: attempts,
        resent: false,
      };
    }

    if (lookupRes.outcome === "succeeded") {
      const mismatch = this.verifyReceipt(current, lookupRes.receipt);
      if (mismatch) {
        return {
          action: this.transitionFrozen(current.actionId, "receipt_mismatch:" + mismatch, current.leaseGen, "lookup"),
          lookupAttempts: attempts,
          resent: false,
        };
      }
      return {
        action: this.transitionTerminal(current, "succeeded", lookupRes.receipt!, null, options.executionToken, current.leaseGen, "lookup"),
        lookupAttempts: attempts,
        resent: false,
      };
    }

    if (lookupRes.outcome === "failed_confirmed") {
      return {
        action: this.transitionTerminal(
          current,
          "failed_confirmed",
          null,
          lookupRes.reason ?? "failed_confirmed",
          options.executionToken,
          current.leaseGen,
          "lookup",
        ),
        lookupAttempts: attempts,
        resent: false,
      };
    }

    if (lookupRes.outcome === "not_found_uncertain" || lookupRes.outcome === "unavailable") {
      return {
        action: this.transitionFrozen(current.actionId, "reconcile_" + lookupRes.outcome, current.leaseGen, "lookup"),
        lookupAttempts: attempts,
        resent: false,
      };
    }

    // lookupRes.outcome === "not_found_confirmed"
    const now = this.clock();
    if (!roAdapter.idempotent) {
      return {
        action: this.transitionFrozen(current.actionId, "non_idempotent_not_found_awaiting_host", current.leaseGen, "lookup"),
        lookupAttempts: attempts,
        resent: false,
      };
    }
    if (now > current.idempotencyExpiresAt) {
      return {
        action: this.transitionFrozen(current.actionId, "idempotency_key_expired", current.leaseGen, "lookup"),
        lookupAttempts: attempts,
        resent: false,
      };
    }
    if (current.kind === "purchase" && this.ownerControl?.isPaused("purchase")) {
      return {
        action: this.transitionFrozen(current.actionId, "purchase_paused", current.leaseGen, "lookup"),
        lookupAttempts: attempts,
        resent: false,
      };
    }
    if (readOnly) {
      // schedule-host / startup recovery never sends; leave in unknown for executor/host
      return { action: this.getAction(current.actionId)!, lookupAttempts: attempts, resent: false };
    }

    // Idempotent adapter + not_found_confirmed + within TTL + not paused -> resend with SAME idempotency_key
    const leaseHolder = options.leaseHolder ? name(options.leaseHolder) : "reconciler";
    const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    const nextGen = this.db.transaction(() => {
      const fresh = this.getAction(current.actionId)!;
      if (fresh.leaseGen !== current.leaseGen) return null;
      const gen = fresh.leaseGen + 1;
      const tokenHash = sha256(randomBytes(16).toString("hex"));
      const upd = this.db
        .query(
          "UPDATE business_actions SET status='sending', lease_holder=?, lease_gen=?, lease_token_hash=?, lease_expires_at=?, updated_at=? " +
            "WHERE project=? AND action_id=? AND lease_gen=? AND status IN ('sending','unknown','frozen')",
        )
        .run(leaseHolder, gen, tokenHash, now + leaseTtlMs, now, this.project, current.actionId, current.leaseGen);
      return upd.changes === 1 ? gen : null;
    }).immediate();
    if (nextGen === null) {
      return {
        action: this.recordStaleLease(current, "lookup", current.leaseGen, "resend"),
        lookupAttempts: attempts,
        resent: false,
      };
    }

    const effectAdapter = registry.getEffectAdapter(current.adapterId);
    const updatedAction = this.getAction(current.actionId)!;
    const sendRes = await this.invokeSend(effectAdapter, updatedAction, nextGen, options.executionToken);
    if (sendRes.stale) {
      return { action: sendRes.action, lookupAttempts: attempts, resent: true };
    }
    if (sendRes.needsReconcile) {
      return {
        action: this.transitionFrozen(current.actionId, "resend_timeout", nextGen, "send"),
        lookupAttempts: attempts,
        resent: true,
      };
    }
    return { action: sendRes.action, lookupAttempts: attempts, resent: true };
  }

  private requireHost(caller: OwnerCaller): string {
    if (caller.kind !== "host") {
      throw new ContractError("FORBIDDEN", "action journal host decision requires verified host caller");
    }
    const actor = name(caller.actor);
    const hosts = this.board.contracts.projectHosts();
    if (hosts.length > 0 && !hosts.some((h) => h.host === actor)) {
      throw new ContractError("FORBIDDEN", "caller is not project host/owner: " + actor);
    }
    return actor;
  }

  /**
   * 10.11A: Host decision on frozen action (e.g. non-idempotent not_found_confirmed).
   * - approve_retry_same_key: retries with ORIGINAL idempotency_key.
   * - terminate_failed: marks failed_confirmed and syncs execution_failed to owner_control (never restores approved).
   * - confirm_succeeded: verifies external receipt and closes as succeeded.
   */
  async hostResolveFrozenAction(
    caller: OwnerCaller,
    registry: ActionAdapterRegistry,
    input: HostFrozenDecisionInput,
  ): Promise<BusinessActionRecord> {
    const host = this.requireHost(caller);
    const actionId = name(input.actionId);
    const current = this.getAction(actionId);
    if (!current) throw new ContractError("UNKNOWN_ACTION", "action not found: " + actionId);
    if (current.status !== "frozen") {
      throw new ContractError("STATE_CONFLICT", "action is not frozen: " + current.status);
    }
    const now = this.clock();
    const decisionMeta = {
      decision: input.decision,
      by: host,
      reason: input.reason ?? null,
      at: now,
    };

    if (input.decision === "terminate_failed") {
      this.db
        .query("UPDATE business_actions SET host_decision_json=?, updated_at=? WHERE project=? AND action_id=?")
        .run(JSON.stringify(decisionMeta), now, this.project, actionId);
      return this.transitionTerminal(
        this.getAction(actionId)!,
        "failed_confirmed",
        null,
        input.reason ?? "host_terminated",
        input.executionToken,
      );
    }

    if (input.decision === "confirm_succeeded") {
      const mismatch = this.verifyReceipt(current, input.receipt);
      if (mismatch) {
        throw new ContractError("INVALID_CONTRACT", "invalid confirmation receipt: " + mismatch);
      }
      this.db
        .query("UPDATE business_actions SET host_decision_json=?, updated_at=? WHERE project=? AND action_id=?")
        .run(JSON.stringify(decisionMeta), now, this.project, actionId);
      return this.transitionTerminal(
        this.getAction(actionId)!,
        "succeeded",
        input.receipt!,
        null,
        input.executionToken,
      );
    }

    // approve_retry_same_key (10.11A)
    if (current.kind === "purchase" && this.ownerControl?.isPaused("purchase")) {
      throw new ContractError("FORBIDDEN", "cannot retry purchase while purchases are paused");
    }
    const leaseHolder = input.leaseHolder ? name(input.leaseHolder) : host;
    const nextGen = this.db.transaction(() => {
      const fresh = this.getAction(actionId)!;
      if (fresh.status !== "frozen") {
        throw new ContractError("STATE_CONFLICT", "action is no longer frozen: " + fresh.status);
      }
      const gen = fresh.leaseGen + 1;
      const tokenHash = sha256(randomBytes(16).toString("hex"));
      this.db
        .query(
          "UPDATE business_actions SET status='sending', lease_holder=?, lease_gen=?, lease_token_hash=?, " +
            "lease_expires_at=?, host_decision_json=?, updated_at=? WHERE project=? AND action_id=? AND status='frozen'",
        )
        .run(
          leaseHolder,
          gen,
          tokenHash,
          now + DEFAULT_LEASE_TTL_MS,
          JSON.stringify(decisionMeta),
          now,
          this.project,
          actionId,
        );
      return gen;
    }).immediate();

    const adapter = registry.getEffectAdapter(current.adapterId);
    const updated = this.getAction(actionId)!;
    const sendRes = await this.invokeSend(adapter, updated, nextGen, input.executionToken);
    if (sendRes.stale) return sendRes.action;
    if (sendRes.needsReconcile) {
      return this.transitionFrozen(actionId, "host_approved_retry_timeout", nextGen, "send");
    }
    return sendRes.action;
  }

  /**
   * 10.4B + §11: Bounded read-only tick reconciliation for schedule-host & exec-host startup recovery.
   * Reconciles at most maxActions (default 5) within budgetMs (default 1000ms), never sends,
   * and skips gracefully if actions.sqlite is locked (busy_timeout 200ms).
   */
  async reconcilePendingTick(
    registry: ActionAdapterRegistry,
    options: {
      maxActions?: number;
      budgetMs?: number;
      lookupBackoffMs?: number[];
    } = {},
  ): Promise<{ reconciled: number; skippedBusy: boolean; budgetExhausted: boolean; outboxDelivered: number }> {
    const maxActions = Math.max(1, options.maxActions ?? DEFAULT_RECONCILE_TICK_MAX_ACTIONS);
    const budgetMs = Math.max(1, options.budgetMs ?? DEFAULT_RECONCILE_TICK_BUDGET_MS);
    const startMs = Date.now();
    let reconciled = 0;
    let budgetExhausted = false;
    try {
      const pending = this.db
        .query<Record<string, unknown>, [string, number]>(
          "SELECT * FROM business_actions WHERE project=? AND status IN ('sending','unknown') " +
            "ORDER BY updated_at ASC, created_at ASC LIMIT ?",
        )
        .all(this.project, maxActions)
        .map(toActionRecord);

      for (const act of pending) {
        if (Date.now() - startMs >= budgetMs) {
          budgetExhausted = true;
          break;
        }
        if (!registry.has(act.adapterId)) {
          // §11.2 #5: unknown adapter keeps the original status, never sends, audits once, stays pending.
          this.enqueueOutbox(
            act.actionId,
            "board_audit",
            "action.adapter_unavailable",
            { actionId: act.actionId, adapterId: act.adapterId, status: act.status },
            this.project + ":" + act.actionId + ":board_audit:adapter_unavailable:" + act.adapterId,
          );
          continue;
        }
        await this.reconcileAction(registry, act.actionId, {
          readOnly: true,
          maxLookupAttempts: 1,
          lookupBackoffMs: options.lookupBackoffMs ?? [0],
        });
        reconciled++;
      }
      const ob = this.flushOutbox();
      return { reconciled, skippedBusy: false, budgetExhausted, outboxDelivered: ob.delivered };
    } catch (err) {
      if (isSqliteBusy(err)) {
        return { reconciled, skippedBusy: true, budgetExhausted, outboxDelivered: 0 };
      }
      throw err;
    }
  }
}

export const SIMULATED_EXTERNAL_FILENAME = "simulated-external.sqlite";
/** Test-only crash point: when this file exists in stateDir, a simulated send blocks after committing the external effect. */
export const SIMULATED_HOLD_AFTER_EFFECT_FILENAME = "simulated-hold-after-effect";
export const SIMULATED_EFFECT_COMMITTED_FILENAME = "simulated-effect-committed";

const SIMULATED_EXTERNAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS simulated_external_effects (
  idempotency_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL,
  params_digest TEXT NOT NULL,
  orders INTEGER NOT NULL,
  charges INTEGER NOT NULL,
  messages INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`;

interface SimulatedEffectRow {
  idempotency_key: string;
  kind: string;
  external_id: string;
  amount_minor: number;
  currency: string;
  params_digest: string;
  orders: number;
  charges: number;
  messages: number;
}

/** Lazily opened simulated external side, persisted so a restarted host can still look results up (§11.2 #1). */
class SimulatedExternalStore {
  private db: Database | null = null;
  readonly dir: string;
  readonly path: string;

  constructor(stateDir: string) {
    this.dir = resolve(stateDir);
    this.path = join(this.dir, SIMULATED_EXTERNAL_FILENAME);
  }

  private open(): Database {
    if (this.db) return this.db;
    assertNotSymlink(this.dir, "simulated-external state directory");
    assertNotSymlink(this.path, "simulated-external.sqlite");
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.dir, 0o700); } catch { /* ignore if not owner */ }
    const db = new Database(this.path);
    try {
      db.exec("PRAGMA busy_timeout=5000;");
      db.exec("PRAGMA journal_mode=WAL;");
      db.exec("PRAGMA synchronous=FULL;");
      db.exec(SIMULATED_EXTERNAL_SCHEMA);
      try { chmodSync(this.path, 0o600); } catch { /* ignore */ }
    } catch (err) {
      db.close();
      throw err;
    }
    this.db = db;
    return db;
  }

  get(idempotencyKey: string): SimulatedEffectRow | null {
    if (!existsSync(this.path) && !this.db) return null;
    return (
      this.open()
        .query<SimulatedEffectRow, [string]>("SELECT * FROM simulated_external_effects WHERE idempotency_key=?")
        .get(idempotencyKey) ?? null
    );
  }

  record(row: Omit<SimulatedEffectRow, never>): SimulatedEffectRow {
    const db = this.open();
    db.query(
      "INSERT OR IGNORE INTO simulated_external_effects(" +
        "idempotency_key, kind, external_id, amount_minor, currency, params_digest, orders, charges, messages, created_at" +
        ") VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run(
      row.idempotency_key,
      row.kind,
      row.external_id,
      row.amount_minor,
      row.currency,
      row.params_digest,
      row.orders,
      row.charges,
      row.messages,
      Date.now(),
    );
    return this.get(row.idempotency_key)!;
  }

  counts(): { orders: number; charges: number; messages: number; effects: number } {
    if (!existsSync(this.path) && !this.db) return { orders: 0, charges: 0, messages: 0, effects: 0 };
    const r = this.open()
      .query<{ orders: number | null; charges: number | null; messages: number | null; effects: number }, []>(
        "SELECT SUM(orders) AS orders, SUM(charges) AS charges, SUM(messages) AS messages, COUNT(*) AS effects " +
          "FROM simulated_external_effects",
      )
      .get();
    return { orders: r?.orders ?? 0, charges: r?.charges ?? 0, messages: r?.messages ?? 0, effects: r?.effects ?? 0 };
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}

export interface BuiltinSimulatedRegistry extends ActionAdapterRegistry {
  /** Read persisted simulated external counts (opens the store lazily). */
  simulatedExternalCounts(): { orders: number; charges: number; messages: number; effects: number };
  closeSimulatedExternal(): void;
}

function simulatedReceipt(row: SimulatedEffectRow, leaseGen?: number): ActionReceipt {
  return {
    externalId: row.external_id,
    idempotencyKey: row.idempotency_key,
    paramsDigest: row.params_digest,
    amountMinor: row.amount_minor,
    currency: row.currency,
    leaseGen,
  };
}

/**
 * §11.2: built-in simulated adapters for purchase, order and message, injected by host processes at startup.
 * Nothing touches the filesystem until the first send/lookup, so hosts never create
 * simulated-external.sqlite when actions.sqlite is absent.
 */
export function createBuiltinSimulatedRegistry(stateDir: string): BuiltinSimulatedRegistry {
  const store = new SimulatedExternalStore(stateDir);
  const registry = new ActionAdapterRegistry() as BuiltinSimulatedRegistry;
  for (const kind of ["purchase", "order", "message"] as const) {
    const adapter: ActionAdapter = {
      id: kind,
      version: "simulated-1",
      idempotent: true,
      async send(req: AdapterSendRequest): Promise<AdapterSendResponse> {
        if (req.params?.simulated !== true) {
          return { outcome: "failed_confirmed", reason: "simulated_adapter_requires_simulated_true" };
        }
        const row = store.record({
          idempotency_key: req.idempotencyKey,
          kind,
          external_id: "sim-" + kind + "-" + req.idempotencyKey.slice(-12),
          amount_minor: req.amountMinor,
          currency: req.currency,
          params_digest: req.paramsDigest,
          orders: kind === "message" ? 0 : 1,
          charges: kind === "purchase" ? 1 : 0,
          messages: kind === "message" ? 1 : 0,
        });
        if (existsSync(join(store.dir, SIMULATED_HOLD_AFTER_EFFECT_FILENAME))) {
          writeFileSync(join(store.dir, SIMULATED_EFFECT_COMMITTED_FILENAME), req.idempotencyKey + "\n");
          await new Promise<void>(() => {});
        }
        return { outcome: "succeeded", receipt: simulatedReceipt(row, req.leaseGen) };
      },
      async lookup(req: AdapterLookupRequest): Promise<AdapterLookupResponse> {
        if (req.params !== undefined && req.params.simulated !== true) {
          return { outcome: "unavailable", reason: "simulated_adapter_requires_simulated_true" };
        }
        const row = store.get(req.idempotencyKey);
        if (!row) return { outcome: "not_found_confirmed" };
        if (row.params_digest !== req.paramsDigest || row.amount_minor !== req.amountMinor || row.currency !== req.currency) {
          return { outcome: "not_found_uncertain", reason: "simulated_external_mismatch" };
        }
        return { outcome: "succeeded", receipt: simulatedReceipt(row) };
      },
    };
    registry.registerHostAdapter(adapter);
  }
  registry.simulatedExternalCounts = () => store.counts();
  registry.closeSimulatedExternal = () => store.close();
  return registry;
}
