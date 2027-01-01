import { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Board } from "./board";
import type { ClientRegistry } from "./client-auth";
import { name } from "./contracts";
import { ContractError } from "./contracts-v2";
import type { Membership } from "./neo/membership";
import { openReadOnlyDatabase } from "./sqlite-readonly";
import { BOARD_MEMBERSHIP_SCHEMA_VERSION, migrationCommand } from "./storage";

/** Minimum board schema required by owner control (v6 membership + v5 contracts). */
export const OWNER_CONTROL_MIN_SCHEMA_VERSION = BOARD_MEMBERSHIP_SCHEMA_VERSION;

/** Extensible pause scopes. v1 supports "purchase" (after-sales continues uninterrupted). */
export const SUPPORTED_PAUSE_SCOPES = ["purchase"] as const;
export type PauseScope = (typeof SUPPORTED_PAUSE_SCOPES)[number];

export type BusinessActionKind = "purchase" | "after_sales";

export type PurchaseAuthorizationStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "revoked"
  | "consumed";

/** Structured reconciliation evidence (10.5A + §11): never stores raw evidence text. */
export interface StructuredReconciliationEvidence {
  source: string;
  externalReceiptId?: string | null;
  amount?: number | null;
  occurredAt?: number | null;
  summarySha256: string;
}

export interface HostReconcileInput {
  authorizationId: string;
  outcome: "executed" | "execution_failed";
  mode: "external_query" | "manual_evidence";
  evidence: StructuredReconciliationEvidence;
  activeLeaseHeld?: boolean;
  executorStoppedConfirmed?: boolean;
}

export interface OwnerReconciliationRecord {
  id: string;
  authorizationId: string;
  project: string;
  outcome: "executed" | "execution_failed";
  reconciledBy: string;
  mode: "external_query" | "manual_evidence";
  evidenceSource: string;
  externalReceiptId: string | null;
  amount: number | null;
  occurredAt: number | null;
  summarySha256: string;
  createdAt: number;
}

export type PurchaseExecutionState =
  | "consumed_pending_execution"
  | "executed"
  | "execution_failed";

/**
 * Authenticated caller identity for owner control operations.
 * Plain whiteboard messages are explicitly modeled as untrusted and always rejected.
 */
export type OwnerCaller =
  | { kind: "host"; actor: string }
  | { kind: "client"; registry: ClientRegistry; token: string }
  | { kind: "membership"; membership: Membership; session: string }
  | { kind: "board_message"; author: string; text?: string; eventId?: string };

export interface OwnerPolicyRules {
  maxSingleAmount?: number;
  maxQuantity?: number;
  allowedItems?: string[];
  requireConditions?: string[];
  note?: string;
}

export interface OwnerPolicyRecord {
  project: string;
  version: number;
  rules: OwnerPolicyRules;
  updatedBy: string;
  updatedAt: number;
}

export interface PauseStateRecord {
  project: string;
  scope: PauseScope;
  paused: boolean;
  reason: string;
  updatedBy: string;
  updatedAt: number;
}

export interface PurchaseRequestInput {
  org: string;
  item: string;
  amount: number;
  quantity: number;
  conditions: Record<string, unknown> | string[] | string;
  expiresAt: number;
  contractAction?: string;
}

export interface PurchaseBindingCheck {
  project: string;
  item: string;
  amount: number;
  quantity: number;
  conditions: Record<string, unknown> | string[] | string;
  policyVersion?: number;
}

export interface PurchaseAuthorizationRecord {
  id: string;
  project: string;
  org: string;
  version: number;
  supersedesId: string | null;
  item: string;
  amount: number;
  quantity: number;
  conditions: string;
  expiresAt: number;
  policyVersion: number;
  applicant: string;
  applicantGeneration: number | null;
  approver: string | null;
  approverGeneration: number | null;
  status: PurchaseAuthorizationStatus;
  contractAction: string | null;
  decisionNote: string | null;
  decidedAt: number | null;
  consumedAt: number | null;
  consumedBy: string | null;
  executionState: PurchaseExecutionState | null;
  executionResult: Record<string, unknown> | null;
  executionAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface OwnerControlOptions {
  now?: () => number;
}

const OWNER_CONTROL_SCHEMA = `
CREATE TABLE IF NOT EXISTS owner_policies (
  project TEXT NOT NULL,
  version INTEGER NOT NULL,
  rules TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project, version)
);
CREATE TABLE IF NOT EXISTS owner_pauses (
  project TEXT NOT NULL,
  scope TEXT NOT NULL,
  paused INTEGER NOT NULL,
  reason TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project, scope)
);
CREATE TABLE IF NOT EXISTS purchase_authorizations (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  org TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  supersedes_id TEXT,
  item TEXT NOT NULL,
  amount REAL NOT NULL,
  quantity INTEGER NOT NULL,
  conditions TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  policy_version INTEGER NOT NULL,
  applicant TEXT NOT NULL,
  applicant_generation INTEGER,
  approver TEXT,
  approver_generation INTEGER,
  status TEXT NOT NULL,
  contract_action TEXT,
  decision_note TEXT,
  decided_at INTEGER,
  consumed_at INTEGER,
  consumed_by TEXT,
  execution_state TEXT,
  execution_result TEXT,
  execution_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_purchase_auth_project_status
  ON purchase_authorizations(project, status, created_at);
-- Execution fencing tokens (#13 r3): only the SHA-256 hash is stored; the token itself is returned once to the executor.
-- CREATE TABLE IF NOT EXISTS keeps owner-control.sqlite files written by earlier #13 builds readable without migration.
CREATE TABLE IF NOT EXISTS purchase_execution_tokens (
  authorization_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_reconciliations (
  id TEXT PRIMARY KEY,
  authorization_id TEXT NOT NULL,
  project TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reconciled_by TEXT NOT NULL,
  mode TEXT NOT NULL,
  evidence_source TEXT NOT NULL,
  external_receipt_id TEXT,
  amount REAL,
  occurred_at INTEGER,
  summary_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_reconciliations_auth
  ON owner_reconciliations(project, authorization_id, created_at);
`;

function nonEmpty(v: string, label: string, max = 2000): string {
  if (typeof v !== "string" || !v.trim() || v.length > max || v.includes("\0")) {
    throw new ContractError("INVALID_CONTRACT", "invalid " + label);
  }
  return v.trim();
}

function positiveAmount(v: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    throw new ContractError("INVALID_CONTRACT", "amount must be a positive finite number");
  }
  return v;
}

function positiveQuantity(v: number): number {
  if (!Number.isSafeInteger(v) || v < 1) {
    throw new ContractError("INVALID_CONTRACT", "quantity must be a positive integer");
  }
  return v;
}

function canonicalValue(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(canonicalValue);
  const src = v as Record<string, unknown>;
  const normalizedPairs: [string, unknown][] = [];
  const seen = new Set<string>();
  for (const rawKey of Object.keys(src)) {
    const nfcKey = rawKey.normalize("NFC");
    if (seen.has(nfcKey)) {
      throw new ContractError(
        "INVALID_CONTRACT",
        "duplicate condition key after NFC normalization: " + nfcKey,
      );
    }
    seen.add(nfcKey);
    normalizedPairs.push([nfcKey, canonicalValue(src[rawKey])]);
  }
  normalizedPairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, val] of normalizedPairs) {
    Object.defineProperty(out, k, {
      value: val,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function normalizeStoredConditionsForComparison(stored: string): string {
  try {
    const parsed = JSON.parse(stored) as unknown;
    if (typeof parsed === "string") return JSON.stringify(parsed);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return JSON.stringify((parsed as string[]).map(normalizeConditionItem));
    }
    if (parsed !== null && typeof parsed === "object") {
      return JSON.stringify(canonicalValue(parsed));
    }
  } catch {
    // fall through to exact string comparison
  }
  return stored;
}

function normalizeConditionItem(v: string): string {
  return v.normalize("NFC").trim();
}

export function normalizeConditions(conditions: Record<string, unknown> | string[] | string): string {
  if (typeof conditions === "string") {
    return JSON.stringify(nonEmpty(conditions, "conditions", 4000));
  }
  if (Array.isArray(conditions)) {
    const items: string[] = [];
    for (let i = 0; i < conditions.length; i++) {
      const item = conditions[i];
      if (typeof item !== "string") {
        throw new ContractError("INVALID_CONTRACT", "conditions array must contain only strings");
      }
      items.push(normalizeConditionItem(item));
    }
    return JSON.stringify(items);
  }
  if (!conditions || typeof conditions !== "object") {
    throw new ContractError("INVALID_CONTRACT", "conditions must be an object, a string array or non-empty string");
  }
  return JSON.stringify(canonicalValue(conditions));
}

function hashExecutionToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/** Return the policy rules that a purchase violates; only rules defined in the policy are checked. */
function policyViolations(
  rules: OwnerPolicyRules,
  purchase: { item: string; amount: number; quantity: number; conditions: string },
): string[] {
  const violations: string[] = [];
  if (rules.maxSingleAmount !== undefined && purchase.amount > rules.maxSingleAmount) {
    violations.push("amount_exceeds_max_single_amount");
  }
  if (rules.maxQuantity !== undefined && purchase.quantity > rules.maxQuantity) {
    violations.push("quantity_exceeds_max_quantity");
  }
  if (rules.allowedItems !== undefined && !rules.allowedItems.includes(purchase.item)) {
    violations.push("item_not_in_allowed_items");
  }
  if (rules.requireConditions !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(purchase.conditions);
    } catch {
      parsed = undefined;
    }
    if (!Array.isArray(rules.requireConditions)) {
      violations.push("invalid_required_conditions");
    } else {
      for (const required of rules.requireConditions) {
        let present = false;
        if (typeof required === "string") {
          if (Array.isArray(parsed)) {
            // Only a homogeneous string array can make affirmative declarations.
            const items: unknown[] = parsed;
            if (items.every((item) => typeof item === "string")) {
              const expected = normalizeConditionItem(required);
              present = items.some((item) => normalizeConditionItem(item as string) === expected);
            }
          } else if (parsed !== null && typeof parsed === "object") {
            const expectedKey = required.normalize("NFC");
            const obj = parsed as Record<string, unknown>;
            for (const rawKey of Object.keys(obj)) {
              if (rawKey.normalize("NFC") === expectedKey) {
                present = obj[rawKey] === true;
                break;
              }
            }
          }
        }
        // Free-text strings and all other values never satisfy a required condition.
        if (!present) violations.push("missing_required_condition:" + String(required));
      }
    }
  }
  return violations;
}

function assertPauseScope(scope: string): PauseScope {
  if (!(SUPPORTED_PAUSE_SCOPES as readonly string[]).includes(scope)) {
    throw new ContractError("INVALID_CONTRACT", "unsupported pause scope: " + scope);
  }
  return scope as PauseScope;
}

function toAuthRecord(r: Record<string, unknown>): PurchaseAuthorizationRecord {
  return {
    id: r.id as string,
    project: r.project as string,
    org: r.org as string,
    version: r.version as number,
    supersedesId: (r.supersedes_id as string | null) ?? null,
    item: r.item as string,
    amount: r.amount as number,
    quantity: r.quantity as number,
    conditions: r.conditions as string,
    expiresAt: r.expires_at as number,
    policyVersion: r.policy_version as number,
    applicant: r.applicant as string,
    applicantGeneration: (r.applicant_generation as number | null) ?? null,
    approver: (r.approver as string | null) ?? null,
    approverGeneration: (r.approver_generation as number | null) ?? null,
    status: r.status as PurchaseAuthorizationStatus,
    contractAction: (r.contract_action as string | null) ?? null,
    decisionNote: (r.decision_note as string | null) ?? null,
    decidedAt: (r.decided_at as number | null) ?? null,
    consumedAt: (r.consumed_at as number | null) ?? null,
    consumedBy: (r.consumed_by as string | null) ?? null,
    executionState: (r.execution_state as PurchaseExecutionState | null) ?? null,
    executionResult: r.execution_result ? (JSON.parse(r.execution_result as string) as Record<string, unknown>) : null,
    executionAt: (r.execution_at as number | null) ?? null,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

/**
 * Owner business authorization & emergency pause control (#13).
 * Stores authorizations, policy versions, pause states, and execution records in
 * standalone owner-control.sqlite without modifying board.sqlite schema.
 */
export class OwnerControl {
  readonly project: string;
  readonly dbPath: string;
  private readonly db: Database;
  private readonly clock: () => number;

  constructor(
    readonly board: Board,
    dbPath: string,
    options: OwnerControlOptions = {},
  ) {
    if (board.schemaVersion < OWNER_CONTROL_MIN_SCHEMA_VERSION) {
      throw new ContractError(
        "SCHEMA_UPGRADE_REQUIRED",
        "owner control requires board schema v" +
          OWNER_CONTROL_MIN_SCHEMA_VERSION +
          " (current v" +
          board.schemaVersion +
          "); stop writers and run: " +
          migrationCommand(board.storeHandle().path),
      );
    }
    this.project = board.project;
    this.dbPath = resolve(dbPath);
    this.clock = options.now ?? Date.now;

    mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(this.dbPath, { create: true, strict: true });
    this.db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
    );
    this.db.exec(OWNER_CONTROL_SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Read pending purchase authorizations from an existing owner-control.sqlite without creating or mutating it.
   * Used by mvp/approvals.ts.
   */
  static readPending(dbPath: string, project: string): PurchaseAuthorizationRecord[] {
    const resolved = resolve(dbPath);
    if (!existsSync(resolved)) return [];
    const db = openReadOnlyDatabase(resolved, { strict: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const hasTable = db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='purchase_authorizations'")
        .get();
      if (!hasTable) return [];
      return db
        .query<Record<string, unknown>, [string]>(
          "SELECT * FROM purchase_authorizations WHERE project=? AND status='pending' ORDER BY created_at ASC, id ASC",
        )
        .all(project)
        .map(toAuthRecord);
    } finally {
      db.close();
    }
  }

  /**
   * Resolve authoritative project owner identically to #7 and #9 using ContractsV2.projectHosts() (TL0 #1).
   * Refuses with no_project_host when no organization exists.
   */
  resolveOwner(): { owner: string | null; reason: string } {
    const orgs = this.board.contracts.projectHosts();
    if (orgs.length === 0) return { owner: null, reason: "no_project_host" };
    const hosts = new Set(orgs.map((o) => o.host));
    if (hosts.size !== 1) return { owner: null, reason: "project_host_ambiguous" };
    return { owner: orgs[0]!.host, reason: "" };
  }

  private audit(action: string, agent: string | null, ref: string | null, detail: Record<string, unknown>): void {
    const store = this.board.storeHandle();
    store.write(() => {
      store.record(action, agent, ref, JSON.stringify(detail));
    });
  }

  /** Authenticate caller identity; board messages are always rejected. */
  private authenticateCaller(
    caller: OwnerCaller,
    operation: string,
  ): { actor: string; generation: number | null; via: "host" | "client" | "membership" } {
    if (caller.kind === "board_message") {
      this.audit("owner.impersonation_denied", caller.author ?? null, this.project, {
        operation,
        via: "board_message",
        eventId: caller.eventId ?? null,
        reason: "board_message_cannot_authorize",
      });
      throw new ContractError(
        "FORBIDDEN",
        "ordinary whiteboard messages cannot authorize owner control operation: " + operation,
      );
    }
    if (caller.kind === "client") {
      const auth = caller.registry.authenticate(caller.token);
      if (auth.project !== this.project) {
        throw new ContractError("FORBIDDEN", "client credential project mismatch");
      }
      return { actor: auth.employee, generation: auth.generation, via: "client" };
    }
    if (caller.kind === "membership") {
      if (caller.membership.project !== this.project) {
        throw new ContractError("FORBIDDEN", "membership project mismatch");
      }
      const peer = caller.membership.authenticate(caller.session);
      return { actor: peer.employee, generation: peer.generation, via: "membership" };
    }
    return { actor: name(caller.actor), generation: null, via: "host" };
  }

  /** Require caller to be the authenticated project owner (TL0 #1). */
  private requireOwner(
    caller: OwnerCaller,
    operation: string,
    deniedAuditAction = "owner.host_denied",
  ): { owner: string; generation: number | null; via: "host" } {
    const auth = this.authenticateCaller(caller, operation);
    const resolved = this.resolveOwner();
    let denied = resolved.owner === null ? resolved.reason : "";
    if (!denied && auth.actor !== resolved.owner) {
      denied = "actor_not_project_owner";
    } else if (!denied && auth.via !== "host") {
      denied = "owner_requires_authenticated_host";
    }
    if (denied) {
      this.audit(deniedAuditAction, auth.actor, this.project, {
        operation,
        claimedActor: auth.actor,
        via: auth.via,
        reason: denied,
      });
      throw new ContractError(
        "FORBIDDEN",
        "owner operation denied (" +
          denied +
          ")" +
          (denied === "no_project_host" ? "; 请先创建组织、确定老板（项目宿主）" : ""),
      );
    }
    return { owner: resolved.owner!, generation: auth.generation, via: "host" };
  }

  /** Rules of a specific policy version (version 1 with no stored row is the empty default policy). */
  private policyRulesForVersion(version: number): OwnerPolicyRules | null {
    const row = this.db
      .query<{ rules: string }, [string, number]>("SELECT rules FROM owner_policies WHERE project=? AND version=?")
      .get(this.project, version);
    if (row) return JSON.parse(row.rules) as OwnerPolicyRules;
    return version === 1 ? {} : null;
  }

  private denyPolicyViolation(
    actor: string | null,
    ref: string | null,
    operation: string,
    policyVersion: number,
    violations: string[],
    purchase: { item: string; amount: number; quantity: number },
  ): never {
    this.audit("owner.purchase_policy_denied", actor, ref, {
      operation,
      policyVersion,
      violations,
      item: purchase.item,
      amount: purchase.amount,
      quantity: purchase.quantity,
    });
    throw new ContractError(
      "FORBIDDEN",
      "purchase denied by policy v" + policyVersion + " (" + violations.join(", ") + ")",
    );
  }

  getCurrentPolicy(): OwnerPolicyRecord {
    const row = this.db
      .query<Record<string, unknown>, [string]>(
        "SELECT * FROM owner_policies WHERE project=? ORDER BY version DESC LIMIT 1",
      )
      .get(this.project);
    if (!row) {
      return {
        project: this.project,
        version: 1,
        rules: {},
        updatedBy: this.resolveOwner().owner ?? "system",
        updatedAt: 0,
      };
    }
    return {
      project: row.project as string,
      version: row.version as number,
      rules: JSON.parse(row.rules as string) as OwnerPolicyRules,
      updatedBy: row.updated_by as string,
      updatedAt: row.updated_at as number,
    };
  }

  /**
   * Owner-only: update purchase policy, bump version, and invalidate all unconsumed authorizations
   * issued under older policy versions (TL0 #3).
   */
  updatePolicy(
    caller: OwnerCaller,
    rules: OwnerPolicyRules,
    note?: string,
  ): { policy: OwnerPolicyRecord; invalidatedIds: string[] } {
    const { owner, via } = this.requireOwner(caller, "updatePolicy");
    const now = this.clock();
    const normalizedRules: OwnerPolicyRules = {
      ...(rules.maxSingleAmount !== undefined ? { maxSingleAmount: positiveAmount(rules.maxSingleAmount) } : {}),
      ...(rules.maxQuantity !== undefined ? { maxQuantity: positiveQuantity(rules.maxQuantity) } : {}),
      ...(rules.allowedItems !== undefined ? { allowedItems: rules.allowedItems.map((i) => nonEmpty(i, "item", 200)) } : {}),
      ...(rules.requireConditions !== undefined
        ? { requireConditions: rules.requireConditions.map((c) => nonEmpty(c, "condition", 200)) }
        : {}),
      ...(note ? { note: nonEmpty(note, "note", 1000) } : rules.note ? { note: nonEmpty(rules.note, "note", 1000) } : {}),
    };

    const { policy, invalidatedIds } = this.db.transaction(() => {
      const current = this.getCurrentPolicy();
      const nextVersion = current.version + 1;
      this.db
        .query(
          "INSERT INTO owner_policies(project,version,rules,updated_by,updated_at) VALUES (?,?,?,?,?)",
        )
        .run(this.project, nextVersion, JSON.stringify(normalizedRules), owner, now);

      const stale = this.db
        .query<{ id: string }, [string, number]>(
          "SELECT id FROM purchase_authorizations WHERE project=? AND status IN ('pending','approved') AND policy_version < ?",
        )
        .all(this.project, nextVersion)
        .map((r) => r.id);

      if (stale.length > 0) {
        this.db
          .query(
            "UPDATE purchase_authorizations SET status='revoked', decision_note=?, updated_at=? WHERE project=? AND status IN ('pending','approved') AND policy_version < ?",
          )
          .run("policy_version_changed:v" + nextVersion, now, this.project, nextVersion);
      }

      return {
        policy: {
          project: this.project,
          version: nextVersion,
          rules: normalizedRules,
          updatedBy: owner,
          updatedAt: now,
        } satisfies OwnerPolicyRecord,
        invalidatedIds: stale,
      };
    }).immediate();

    this.audit("owner.policy_updated", owner, "v" + policy.version, {
      version: policy.version,
      via,
      invalidatedCount: invalidatedIds.length,
      invalidatedIds,
    });
    return { policy, invalidatedIds };
  }

  /**
   * Request a purchase authorization bound to project, item, amount, quantity, conditions, expiry, and policy version.
   * Starts in "pending" state and cannot be executed until approved by the owner.
   */
  requestPurchase(caller: OwnerCaller, input: PurchaseRequestInput): PurchaseAuthorizationRecord {
    const auth = this.authenticateCaller(caller, "requestPurchase");
    const org = name(input.org);
    const item = nonEmpty(input.item, "item", 300);
    const amount = positiveAmount(input.amount);
    const quantity = positiveQuantity(input.quantity);
    const conditions = normalizeConditions(input.conditions);
    const now = this.clock();
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now) {
      throw new ContractError("INVALID_CONTRACT", "expiresAt must be a future timestamp");
    }
    const contractAction = input.contractAction ? name(input.contractAction) : null;

    // Verify applicant is either project owner or holds a live appointment in the organization.
    const resolvedOwner = this.resolveOwner();
    if (resolvedOwner.owner === null) {
      throw new ContractError("FORBIDDEN", "cannot request purchase without organization (" + resolvedOwner.reason + ")");
    }
    let applicantGeneration = auth.generation;
    if (auth.actor !== resolvedOwner.owner) {
      const liveAppts = this.board.contracts
        .listAppointments(this.project, org)
        .filter((a) => a.revokedAt === null && a.agent === auth.actor);
      if (liveAppts.length === 0) {
        throw new ContractError("FORBIDDEN", "applicant " + auth.actor + " has no live appointment in org " + org);
      }
      applicantGeneration ??= liveAppts[0]!.generation;
    }

    const id = "pauth-" + crypto.randomUUID();
    const policy = this.getCurrentPolicy();
    const requestViolations = policyViolations(policy.rules, { item, amount, quantity, conditions });
    if (requestViolations.length > 0) {
      this.denyPolicyViolation(auth.actor, null, "requestPurchase", policy.version, requestViolations, {
        item,
        amount,
        quantity,
      });
    }
    this.db
      .query(
        `INSERT INTO purchase_authorizations(
          id,project,org,version,supersedes_id,item,amount,quantity,conditions,expires_at,policy_version,
          applicant,applicant_generation,approver,approver_generation,status,contract_action,decision_note,
          decided_at,consumed_at,consumed_by,execution_state,execution_result,execution_at,created_at,updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        this.project,
        org,
        1,
        null,
        item,
        amount,
        quantity,
        conditions,
        input.expiresAt,
        policy.version,
        auth.actor,
        applicantGeneration,
        null,
        null,
        "pending",
        contractAction,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        now,
        now,
      );

    this.audit("owner.purchase_requested", auth.actor, id, {
      org,
      item,
      amount,
      quantity,
      policyVersion: policy.version,
      expiresAt: input.expiresAt,
      contractAction,
    });
    return this.getAuthorization(id)!;
  }

  /**
   * Owner-only: approve a pending purchase authorization after re-checking bound fields.
   * Repeat approval clicks on an already-approved matching record are idempotent (take effect once).
   */
  approvePurchase(
    caller: OwnerCaller,
    authIdInput: string,
    expected: PurchaseBindingCheck,
    note?: string,
  ): PurchaseAuthorizationRecord {
    const { owner, generation, via } = this.requireOwner(caller, "approvePurchase");
    const authId = name(authIdInput);
    const now = this.clock();
    const expectedConditions = normalizeConditions(expected.conditions);
    const decisionNote = note ? nonEmpty(note, "note", 1000) : null;

    const { record, alreadyApproved, policyDenied, policyVersion, policyVersionMismatch } = this.db.transaction(() => {
      const row = this.db
        .query<Record<string, unknown>, [string, string]>(
          "SELECT * FROM purchase_authorizations WHERE id=? AND project=?",
        )
        .get(authId, this.project);
      if (!row) throw new ContractError("STATE_CONFLICT", "unknown purchase authorization " + authId);
      const current = toAuthRecord(row);

      if (
        expected.project !== this.project ||
        expected.item !== current.item ||
        expected.amount !== current.amount ||
        expected.quantity !== current.quantity ||
        expectedConditions !== normalizeStoredConditionsForComparison(current.conditions) ||
        (expected.policyVersion !== undefined && expected.policyVersion !== current.policyVersion)
      ) {
        throw new ContractError("STATE_CONFLICT", "binding_mismatch: authorization terms changed");
      }

      if (current.status === "approved" && current.approver === owner) {
        const currentPolicy = this.getCurrentPolicy();
        const repeatViolations = policyViolations(currentPolicy.rules, current);
        return {
          record: current,
          alreadyApproved: true,
          policyDenied: (repeatViolations.length > 0 ? repeatViolations : null) as string[] | null,
          policyVersion: currentPolicy.version,
          policyVersionMismatch: null as { boundPolicyVersion: number; currentPolicyVersion: number } | null,
        };
      }
      if (current.status !== "pending") {
        const curPolicy = this.getCurrentPolicy();
        if (current.status === "revoked" && current.policyVersion !== curPolicy.version) {
          return {
            record: current,
            alreadyApproved: false,
            policyDenied: null as string[] | null,
            policyVersion: curPolicy.version,
            policyVersionMismatch: {
              boundPolicyVersion: current.policyVersion,
              currentPolicyVersion: curPolicy.version,
            },
          };
        }
        throw new ContractError("STATE_CONFLICT", "authorization is " + current.status);
      }
      if (now >= current.expiresAt) {
        this.db
          .query("UPDATE purchase_authorizations SET status='expired', updated_at=? WHERE id=? AND project=?")
          .run(now, authId, this.project);
        throw new ContractError("STATE_CONFLICT", "authorization_expired");
      }
      const policy = this.getCurrentPolicy();
      if (current.policyVersion !== policy.version) {
        this.db
          .query(
            "UPDATE purchase_authorizations SET status='revoked', decision_note=?, updated_at=? WHERE id=? AND project=?",
          )
          .run("policy_version_mismatch", now, authId, this.project);
        return {
          record: current,
          alreadyApproved: false,
          policyDenied: null as string[] | null,
          policyVersion: policy.version,
          policyVersionMismatch: {
            boundPolicyVersion: current.policyVersion,
            currentPolicyVersion: policy.version,
          },
        };
      }
      const approvalViolations = policyViolations(policy.rules, current);
      if (approvalViolations.length > 0) {
        return {
          record: current,
          alreadyApproved: false,
          policyDenied: approvalViolations as string[] | null,
          policyVersion: policy.version,
          policyVersionMismatch: null as { boundPolicyVersion: number; currentPolicyVersion: number } | null,
        };
      }

      this.db
        .query(
          `UPDATE purchase_authorizations
           SET status='approved', approver=?, approver_generation=?, decision_note=?, decided_at=?, updated_at=?
           WHERE id=? AND project=? AND status='pending'`,
        )
        .run(owner, generation, decisionNote, now, now, authId, this.project);

      return {
        record: this.getAuthorization(authId)!,
        alreadyApproved: false,
        policyDenied: null as string[] | null,
        policyVersion: policy.version,
        policyVersionMismatch: null as { boundPolicyVersion: number; currentPolicyVersion: number } | null,
      };
    }).immediate();

    if (policyVersionMismatch) {
      this.audit("owner.purchase_policy_denied", owner, authId, {
        reason: "policy_version_mismatch",
        operation: "approvePurchase",
        boundPolicyVersion: policyVersionMismatch.boundPolicyVersion,
        currentPolicyVersion: policyVersionMismatch.currentPolicyVersion,
      });
      throw new ContractError("STATE_CONFLICT", "policy_version_mismatch");
    }

    if (policyDenied) {
      this.denyPolicyViolation(owner, authId, "approvePurchase", policyVersion, policyDenied, record);
    }

    if (!alreadyApproved) {
      this.audit("owner.purchase_approved", owner, authId, {
        version: record.version,
        policyVersion: record.policyVersion,
        item: record.item,
        amount: record.amount,
        quantity: record.quantity,
        via,
      });
    }
    return record;
  }

  /** Owner-only: reject a pending purchase authorization. */
  rejectPurchase(caller: OwnerCaller, authIdInput: string, reasonInput: string): PurchaseAuthorizationRecord {
    const { owner, generation, via } = this.requireOwner(caller, "rejectPurchase");
    const authId = name(authIdInput);
    const reason = nonEmpty(reasonInput, "reason", 1000);
    const now = this.clock();

    const record = this.db.transaction(() => {
      const current = this.getAuthorization(authId);
      if (!current) throw new ContractError("STATE_CONFLICT", "unknown purchase authorization " + authId);
      if (current.status !== "pending") {
        throw new ContractError("STATE_CONFLICT", "cannot reject authorization in status " + current.status);
      }
      this.db
        .query(
          `UPDATE purchase_authorizations
           SET status='rejected', approver=?, approver_generation=?, decision_note=?, decided_at=?, updated_at=?
           WHERE id=? AND project=? AND status='pending'`,
        )
        .run(owner, generation, reason, now, now, authId, this.project);
      return this.getAuthorization(authId)!;
    }).immediate();

    this.audit("owner.purchase_rejected", owner, authId, { reason, via });
    return record;
  }

  /** Owner-only: revoke an unconsumed (pending or approved) authorization. */
  revokeAuthorization(caller: OwnerCaller, authIdInput: string, reasonInput: string): PurchaseAuthorizationRecord {
    const { owner, via } = this.requireOwner(caller, "revokeAuthorization");
    const authId = name(authIdInput);
    const reason = nonEmpty(reasonInput, "reason", 1000);
    const now = this.clock();

    const record = this.db.transaction(() => {
      const current = this.getAuthorization(authId);
      if (!current) throw new ContractError("STATE_CONFLICT", "unknown purchase authorization " + authId);
      if (current.status === "consumed") {
        throw new ContractError("STATE_CONFLICT", "cannot revoke already consumed authorization");
      }
      if (current.status === "revoked") return current;
      if (current.status !== "pending" && current.status !== "approved") {
        throw new ContractError("STATE_CONFLICT", "cannot revoke authorization in status " + current.status);
      }
      this.db
        .query(
          "UPDATE purchase_authorizations SET status='revoked', decision_note=?, updated_at=? WHERE id=? AND project=?",
        )
        .run(reason, now, authId, this.project);
      return this.getAuthorization(authId)!;
    }).immediate();

    this.audit("owner.authorization_revoked", owner, authId, { reason, via });
    return record;
  }

  /**
   * Owner-only: directional correction ("定向纠偏") on an unexecuted authorization.
   * Atomically revokes the old version and creates a new version (version + 1) bound to current policy.
   */
  correctAuthorization(
    caller: OwnerCaller,
    authIdInput: string,
    correction: {
      item?: string;
      amount?: number;
      quantity?: number;
      conditions?: Record<string, unknown> | string[] | string;
      expiresAt?: number;
      note: string;
      autoApprove?: boolean;
    },
  ): PurchaseAuthorizationRecord {
    const { owner, generation, via } = this.requireOwner(caller, "correctAuthorization");
    const authId = name(authIdInput);
    const note = nonEmpty(correction.note, "note", 1000);
    const now = this.clock();

    const next = this.db.transaction(() => {
      const old = this.getAuthorization(authId);
      if (!old) throw new ContractError("STATE_CONFLICT", "unknown purchase authorization " + authId);
      if (old.status !== "pending" && old.status !== "approved") {
        throw new ContractError("STATE_CONFLICT", "cannot correct authorization in status " + old.status);
      }
      const newId = "pauth-" + crypto.randomUUID();
      const item = correction.item !== undefined ? nonEmpty(correction.item, "item", 300) : old.item;
      const amount = correction.amount !== undefined ? positiveAmount(correction.amount) : old.amount;
      const quantity = correction.quantity !== undefined ? positiveQuantity(correction.quantity) : old.quantity;
      const conditions =
        correction.conditions !== undefined ? normalizeConditions(correction.conditions) : old.conditions;
      const expiresAt = correction.expiresAt !== undefined ? correction.expiresAt : old.expiresAt;
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
        throw new ContractError("INVALID_CONTRACT", "expiresAt must be a future timestamp");
      }
      const policy = this.getCurrentPolicy();
      const correctionViolations = policyViolations(policy.rules, { item, amount, quantity, conditions });
      if (correctionViolations.length > 0) {
        return {
          denied: correctionViolations as string[] | null,
          policyVersion: policy.version,
          item,
          amount,
          quantity,
          record: null as PurchaseAuthorizationRecord | null,
        };
      }
      const status: PurchaseAuthorizationStatus = correction.autoApprove === false ? "pending" : "approved";

      this.db
        .query(
          "UPDATE purchase_authorizations SET status='revoked', decision_note=?, updated_at=? WHERE id=? AND project=?",
        )
        .run("superseded_by:" + newId + " (" + note + ")", now, old.id, this.project);

      this.db
        .query(
          `INSERT INTO purchase_authorizations(
            id,project,org,version,supersedes_id,item,amount,quantity,conditions,expires_at,policy_version,
            applicant,applicant_generation,approver,approver_generation,status,contract_action,decision_note,
            decided_at,consumed_at,consumed_by,execution_state,execution_result,execution_at,created_at,updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          newId,
          this.project,
          old.org,
          old.version + 1,
          old.id,
          item,
          amount,
          quantity,
          conditions,
          expiresAt,
          policy.version,
          old.applicant,
          old.applicantGeneration,
          status === "approved" ? owner : null,
          status === "approved" ? generation : null,
          status,
          old.contractAction,
          note,
          status === "approved" ? now : null,
          null,
          null,
          null,
          null,
          null,
          now,
          now,
        );
      return {
        denied: null as string[] | null,
        policyVersion: policy.version,
        item,
        amount,
        quantity,
        record: this.getAuthorization(newId)!,
      };
    }).immediate();

    if (next.denied) {
      this.denyPolicyViolation(owner, authId, "correctAuthorization", next.policyVersion, next.denied, next);
    }
    const corrected = next.record!;

    this.audit("owner.authorization_corrected", owner, corrected.id, {
      supersedesId: authId,
      version: corrected.version,
      policyVersion: corrected.policyVersion,
      item: corrected.item,
      amount: corrected.amount,
      quantity: corrected.quantity,
      status: corrected.status,
      note,
      via,
    });
    return corrected;
  }

  /**
   * Owner-only: emergency pause. Default scope is "purchase" (after-sales continues uninterrupted).
   * Independent of manager online/offline state.
   */
  pause(caller: OwnerCaller, input: { scope?: PauseScope; reason: string }): PauseStateRecord {
    const { owner, via } = this.requireOwner(caller, "pause");
    const scope = assertPauseScope(input.scope ?? "purchase");
    const reason = nonEmpty(input.reason, "reason", 1000);
    const now = this.clock();

    this.db
      .query(
        `INSERT INTO owner_pauses(project,scope,paused,reason,updated_by,updated_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(project,scope) DO UPDATE SET
           paused=excluded.paused,reason=excluded.reason,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
      )
      .run(this.project, scope, 1, reason, owner, now);

    this.audit("owner.paused", owner, scope, { scope, reason, via });
    return this.getPauseState(scope);
  }

  /** Owner-only: resume a paused scope (TL0 #5: only the owner can resume). */
  resume(caller: OwnerCaller, input: { scope?: PauseScope; reason: string }): PauseStateRecord {
    const { owner, via } = this.requireOwner(caller, "resume", "owner.resume_denied");
    const scope = assertPauseScope(input.scope ?? "purchase");
    const reason = nonEmpty(input.reason, "reason", 1000);
    const now = this.clock();

    this.db
      .query(
        `INSERT INTO owner_pauses(project,scope,paused,reason,updated_by,updated_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(project,scope) DO UPDATE SET
           paused=excluded.paused,reason=excluded.reason,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
      )
      .run(this.project, scope, 0, reason, owner, now);

    this.audit("owner.resumed", owner, scope, { scope, reason, via });
    return this.getPauseState(scope);
  }

  getPauseState(scope: PauseScope = "purchase"): PauseStateRecord {
    const s = assertPauseScope(scope);
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM owner_pauses WHERE project=? AND scope=?",
      )
      .get(this.project, s);
    if (!row) {
      return {
        project: this.project,
        scope: s,
        paused: false,
        reason: "",
        updatedBy: "system",
        updatedAt: 0,
      };
    }
    return {
      project: row.project as string,
      scope: row.scope as PauseScope,
      paused: row.paused === 1,
      reason: row.reason as string,
      updatedBy: row.updated_by as string,
      updatedAt: row.updated_at as number,
    };
  }

  isPaused(scope: PauseScope = "purchase"): boolean {
    return this.getPauseState(scope).paused;
  }

  /**
   * Check whether a business action kind is currently permitted by pause controls.
   * After-sales (returns/refunds) is never blocked by a purchase pause (TL0 #4).
   */
  isActionAllowed(kind: BusinessActionKind): { allowed: boolean; reason: string } {
    if (kind === "after_sales") {
      return { allowed: true, reason: "" };
    }
    const pause = this.getPauseState("purchase");
    if (pause.paused) {
      return { allowed: false, reason: "purchase_paused: " + pause.reason };
    }
    return { allowed: true, reason: "" };
  }

  /**
   * Atomic pre-execution checkpoint: re-checks pause state, status, expiry, policy version,
   * and all bound fields, then atomically transitions approved -> consumed (consume-before-execute).
   * If already consumed (repeat click or post-crash retry), returns consumed=false so caller does NOT re-execute.
   */
  consumeForExecution(
    authIdInput: string,
    execution: PurchaseBindingCheck,
    executorInput: string,
  ): { consumed: boolean; authorization: PurchaseAuthorizationRecord; executionToken?: string } {
    const authId = name(authIdInput);
    const executor = name(executorInput);
    const now = this.clock();
    const expectedConditions = normalizeConditions(execution.conditions);

    const outcome = this.db.transaction(() => {
      const row = this.db
        .query<Record<string, unknown>, [string, string]>(
          "SELECT * FROM purchase_authorizations WHERE id=? AND project=?",
        )
        .get(authId, this.project);
      if (!row) {
        return { kind: "blocked" as const, reason: "authorization_not_found" };
      }
      const current = toAuthRecord(row);

      if (current.status === "consumed") {
        return { kind: "already_consumed" as const, authorization: current };
      }

      if (this.isPaused("purchase")) {
        return { kind: "blocked" as const, reason: "purchase_paused" };
      }

      if (current.status !== "approved") {
        const curPolicy = this.getCurrentPolicy();
        if (current.status === "revoked" && current.policyVersion !== curPolicy.version) {
          return {
            kind: "blocked" as const,
            reason: "authorization_revoked: policy_version_mismatch",
            policyVersionMismatch: {
              boundPolicyVersion: current.policyVersion,
              currentPolicyVersion: curPolicy.version,
            },
          };
        }
        return {
          kind: "blocked" as const,
          reason: current.status === "pending" ? "not_approved" : "authorization_" + current.status,
        };
      }

      if (now >= current.expiresAt) {
        this.db
          .query("UPDATE purchase_authorizations SET status='expired', updated_at=? WHERE id=? AND project=?")
          .run(now, authId, this.project);
        return { kind: "blocked" as const, reason: "authorization_expired" };
      }

      const policy = this.getCurrentPolicy();
      if (current.policyVersion !== policy.version) {
        this.db
          .query(
            "UPDATE purchase_authorizations SET status='revoked', decision_note=?, updated_at=? WHERE id=? AND project=?",
          )
          .run("policy_version_mismatch", now, authId, this.project);
        return {
          kind: "blocked" as const,
          reason: "policy_version_mismatch",
          policyVersionMismatch: {
            boundPolicyVersion: current.policyVersion,
            currentPolicyVersion: policy.version,
          },
        };
      }

      // Re-check the rules of the policy version bound to this authorization before consuming it.
      const boundRules = this.policyRulesForVersion(current.policyVersion);
      if (boundRules === null) {
        return {
          kind: "blocked" as const,
          reason: "policy_version_unknown",
          policyDenied: { policyVersion: current.policyVersion, violations: ["policy_version_unknown"] },
        };
      }
      const executionViolations = policyViolations(boundRules, current);
      if (executionViolations.length > 0) {
        return {
          kind: "blocked" as const,
          reason: "policy_limit_exceeded:" + executionViolations.join(","),
          policyDenied: { policyVersion: current.policyVersion, violations: executionViolations },
        };
      }

      if (
        execution.project !== this.project ||
        execution.item !== current.item ||
        execution.amount !== current.amount ||
        execution.quantity !== current.quantity ||
        expectedConditions !== normalizeStoredConditionsForComparison(current.conditions) ||
        (execution.policyVersion !== undefined && execution.policyVersion !== current.policyVersion)
      ) {
        return { kind: "blocked" as const, reason: "binding_mismatch" };
      }

      const res = this.db
        .query(
          `UPDATE purchase_authorizations
           SET status='consumed', consumed_at=?, consumed_by=?, execution_state='consumed_pending_execution', updated_at=?
           WHERE id=? AND project=? AND status='approved'`,
        )
        .run(now, executor, now, authId, this.project);
      if (res.changes !== 1) {
        return { kind: "already_consumed" as const, authorization: this.getAuthorization(authId)! };
      }
      const executionToken = randomBytes(32).toString("base64url");
      this.db
        .query(
          "INSERT INTO purchase_execution_tokens(authorization_id,project,token_hash,created_at) VALUES (?,?,?,?)",
        )
        .run(authId, this.project, hashExecutionToken(executionToken).toString("hex"), now);
      return { kind: "consumed" as const, authorization: this.getAuthorization(authId)!, executionToken };
    }).immediate();

    if (outcome.kind === "blocked") {
      if ("policyVersionMismatch" in outcome && outcome.policyVersionMismatch) {
        this.audit("owner.purchase_policy_denied", executor, authId, {
          reason: "policy_version_mismatch",
          operation: "consumeForExecution",
          boundPolicyVersion: outcome.policyVersionMismatch.boundPolicyVersion,
          currentPolicyVersion: outcome.policyVersionMismatch.currentPolicyVersion,
          item: execution.item,
          amount: execution.amount,
          quantity: execution.quantity,
        });
        throw new ContractError("FORBIDDEN", "purchase execution blocked: " + outcome.reason);
      }
      if ("policyDenied" in outcome && outcome.policyDenied) {
        this.audit("owner.purchase_policy_denied", executor, authId, {
          operation: "consumeForExecution",
          policyVersion: outcome.policyDenied.policyVersion,
          violations: outcome.policyDenied.violations,
          item: execution.item,
          amount: execution.amount,
          quantity: execution.quantity,
        });
        throw new ContractError("FORBIDDEN", "purchase execution blocked: " + outcome.reason);
      }
      this.audit("owner.execution_blocked", executor, authId, {
        reason: outcome.reason,
        item: execution.item,
        amount: execution.amount,
        quantity: execution.quantity,
      });
      throw new ContractError("FORBIDDEN", "purchase execution blocked: " + outcome.reason);
    }

    if (outcome.kind === "already_consumed") {
      return { consumed: false, authorization: outcome.authorization };
    }

    this.audit("owner.authorization_consumed", executor, authId, {
      version: outcome.authorization.version,
      policyVersion: outcome.authorization.policyVersion,
      approver: outcome.authorization.approver,
      item: outcome.authorization.item,
      amount: outcome.authorization.amount,
      quantity: outcome.authorization.quantity,
    });
    return { consumed: true, authorization: outcome.authorization, executionToken: outcome.executionToken };
  }

  /**
   * Record final execution outcome after an authorization has been consumed.
   * Public for #14 reconciliation. Requires the execution token returned by consumeForExecution.
   * A terminal outcome (executed / execution_failed) is never overwritten.
   */
  recordExecutionOutcome(
    authIdInput: string,
    outcome: { ok: boolean; result: Record<string, unknown> },
    executionToken?: string,
  ): PurchaseAuthorizationRecord {
    const authId = name(authIdInput);
    const now = this.clock();
    const state: PurchaseExecutionState = outcome.ok ? "executed" : "execution_failed";

    const currentBefore = this.getAuthorization(authId);
    const denyToken = (): never => {
      this.audit("purchase_execution_record_denied", currentBefore?.consumedBy ?? null, authId, {
        id: authId,
        currentState: currentBefore?.executionState ?? null,
        requestedState: state,
      });
      throw new ContractError("FORBIDDEN", "execution token missing or invalid: " + authId);
    };

    if (typeof executionToken !== "string" || executionToken.length === 0) denyToken();
    const tokenRow = this.db
      .query<{ token_hash: string }, [string, string]>(
        "SELECT token_hash FROM purchase_execution_tokens WHERE authorization_id=? AND project=?",
      )
      .get(authId, this.project);
    const presented = hashExecutionToken(executionToken as string);
    const stored =
      tokenRow && /^[0-9a-f]{64}$/.test(tokenRow.token_hash) ? Buffer.from(tokenRow.token_hash, "hex") : null;
    const matches = timingSafeEqual(presented, stored ?? Buffer.alloc(presented.length));
    if (!stored || !matches) denyToken();

    const denied = this.db.transaction(() => {
      const res = this.db
        .query(
          `UPDATE purchase_authorizations
           SET execution_state=?, execution_result=?, execution_at=?, updated_at=?
           WHERE id=? AND project=? AND status='consumed' AND execution_state='consumed_pending_execution'`,
        )
        .run(state, JSON.stringify(outcome.result), now, now, authId, this.project);
      if (res.changes === 1) return null;
      const current = this.getAuthorization(authId);
      return { currentState: current?.executionState ?? current?.status ?? null };
    }).immediate();

    if (denied) {
      this.audit("purchase_execution_record_denied", currentBefore?.consumedBy ?? null, authId, {
        id: authId,
        currentState: denied.currentState,
        requestedState: state,
      });
      throw new ContractError(
        "STATE_CONFLICT",
        "execution outcome is not pending (current " + String(denied.currentState) + "): " + authId,
      );
    }
    const updated = this.getAuthorization(authId)!;
    this.audit("owner.purchase_execution_recorded", updated.consumedBy, authId, {
      executionState: state,
      result: outcome.result,
    });
    return updated;
  }

  /**
   * Consume-before-execute wrapper for purchase executors.
   * If already consumed (repeat click or post-crash retry), returns executed=false without running `run`.
   * If `run` crashes or throws before outcome recording, the authorization stays consumed
   * with executionState="consumed_pending_execution" for #14 reconciliation.
   */
  executeAuthorizedPurchase<T extends Record<string, unknown>>(
    authIdInput: string,
    execution: PurchaseBindingCheck,
    executorInput: string,
    run: (auth: PurchaseAuthorizationRecord) => T,
  ): { executed: boolean; authorization: PurchaseAuthorizationRecord; result?: T } {
    const check = this.consumeForExecution(authIdInput, execution, executorInput);
    if (!check.consumed) {
      return { executed: false, authorization: check.authorization };
    }
    const result = run(check.authorization);
    const updated = this.recordExecutionOutcome(check.authorization.id, { ok: true, result }, check.executionToken);
    return { executed: true, authorization: updated, result };
  }

  /**
   * Host-only reconciliation entry for authorizations stuck in consumed_pending_execution
   * when the plaintext execution token was lost (10.5A + §11).
   * Stores ONLY structured evidence fields (never raw evidence text) and invalidates any old token hash.
   */
  reconcileConsumedAuthorization(
    caller: OwnerCaller,
    input: HostReconcileInput,
  ): { authorization: PurchaseAuthorizationRecord; reconciliationId: string; idempotent: boolean } {
    const { owner } = this.requireOwner(caller, "reconcileConsumedAuthorization");
    const authId = name(input.authorizationId);
    if (input.outcome !== "executed" && input.outcome !== "execution_failed") {
      throw new ContractError("INVALID_CONTRACT", "invalid reconciliation outcome: " + String(input.outcome));
    }
    if (input.mode !== "external_query" && input.mode !== "manual_evidence") {
      throw new ContractError("INVALID_CONTRACT", "invalid reconciliation mode: " + String(input.mode));
    }
    if (!input.evidence || typeof input.evidence !== "object") {
      throw new ContractError("INVALID_CONTRACT", "reconciliation requires structured evidence");
    }
    const evidenceSource = nonEmpty(input.evidence.source, "evidence.source", 200);
    const summarySha256 =
      typeof input.evidence.summarySha256 === "string" ? input.evidence.summarySha256.trim().toLowerCase() : "";
    if (!/^[0-9a-f]{64}$/.test(summarySha256)) {
      throw new ContractError("INVALID_CONTRACT", "evidence.summarySha256 must be a 64-char hex SHA-256 digest");
    }
    const externalReceiptId =
      input.evidence.externalReceiptId !== undefined && input.evidence.externalReceiptId !== null
        ? nonEmpty(input.evidence.externalReceiptId, "evidence.externalReceiptId", 200)
        : null;
    if (input.outcome === "executed" && !externalReceiptId) {
      throw new ContractError("INVALID_CONTRACT", "executed reconciliation requires evidence.externalReceiptId");
    }
    let amount: number | null = null;
    if (input.evidence.amount !== undefined && input.evidence.amount !== null) {
      if (typeof input.evidence.amount !== "number" || !Number.isFinite(input.evidence.amount) || input.evidence.amount < 0) {
        throw new ContractError("INVALID_CONTRACT", "evidence.amount must be a non-negative finite number");
      }
      amount = input.evidence.amount;
    }
    let occurredAt: number | null = null;
    if (input.evidence.occurredAt !== undefined && input.evidence.occurredAt !== null) {
      if (!Number.isSafeInteger(input.evidence.occurredAt) || input.evidence.occurredAt < 0) {
        throw new ContractError("INVALID_CONTRACT", "evidence.occurredAt must be a non-negative integer timestamp");
      }
      occurredAt = input.evidence.occurredAt;
    }
    if (input.activeLeaseHeld === true) {
      throw new ContractError("STATE_CONFLICT", "cannot reconcile while active executor lease is held");
    }
    if (input.mode === "manual_evidence" && input.executorStoppedConfirmed !== true) {
      throw new ContractError(
        "STATE_CONFLICT",
        "manual reconciliation requires executorStoppedConfirmed=true",
      );
    }

    const now = this.clock();
    const recId = "rec-" + randomBytes(12).toString("hex");
    const txResult = this.db.transaction(() => {
      const current = this.getAuthorization(authId);
      if (!current) {
        throw new ContractError("UNKNOWN_ACTION", "purchase authorization not found: " + authId);
      }
      if (current.executionState === "executed" || current.executionState === "execution_failed") {
        const prev = this.db
          .query<Record<string, unknown>, [string, string]>(
            "SELECT * FROM owner_reconciliations WHERE project=? AND authorization_id=? ORDER BY created_at DESC LIMIT 1",
          )
          .get(this.project, authId);
        if (
          current.executionState === input.outcome &&
          prev &&
          (prev.external_receipt_id ?? null) === externalReceiptId &&
          prev.summary_sha256 === summarySha256
        ) {
          return {
            authorization: current,
            reconciliationId: prev.id as string,
            idempotent: true,
          };
        }
        throw new ContractError(
          "STATE_CONFLICT",
          "terminal execution outcome already recorded: " + current.executionState,
        );
      }
      if (current.status !== "consumed" || current.executionState !== "consumed_pending_execution") {
        throw new ContractError(
          "STATE_CONFLICT",
          "authorization is not consumed_pending_execution: " + current.status + "/" + String(current.executionState),
        );
      }

      const structuredResult = {
        reconciled: true,
        reconciliationId: recId,
        mode: input.mode,
        evidenceSource,
        externalReceiptId,
        amount,
        occurredAt,
        summarySha256,
        reconciledBy: owner,
        reconciledAt: now,
      };
      const upd = this.db
        .query(
          "UPDATE purchase_authorizations " +
            "SET execution_state=?, execution_result=?, execution_at=?, updated_at=? " +
            "WHERE id=? AND project=? AND status='consumed' AND execution_state='consumed_pending_execution'",
        )
        .run(input.outcome, JSON.stringify(structuredResult), now, now, authId, this.project);
      if (upd.changes !== 1) {
        throw new ContractError("STATE_CONFLICT", "concurrent execution outcome update on " + authId);
      }
      this.db
        .query("DELETE FROM purchase_execution_tokens WHERE authorization_id=? AND project=?")
        .run(authId, this.project);
      this.db
        .query(
          "INSERT INTO owner_reconciliations(" +
            "id, authorization_id, project, outcome, reconciled_by, mode, " +
            "evidence_source, external_receipt_id, amount, occurred_at, summary_sha256, created_at" +
            ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          recId,
          authId,
          this.project,
          input.outcome,
          owner,
          input.mode,
          evidenceSource,
          externalReceiptId,
          amount,
          occurredAt,
          summarySha256,
          now,
        );
      return {
        authorization: this.getAuthorization(authId)!,
        reconciliationId: recId,
        idempotent: false,
      };
    }).immediate();

    if (!txResult.idempotent) {
      this.audit("owner.authorization_reconciled", owner, authId, {
        reconciliationId: txResult.reconciliationId,
        outcome: input.outcome,
        mode: input.mode,
        evidenceSource,
        externalReceiptId,
        amount,
        occurredAt,
        summarySha256,
      });
    }
    return txResult;
  }

  getReconciliations(authIdInput: string): OwnerReconciliationRecord[] {
    const authId = name(authIdInput);
    return this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM owner_reconciliations WHERE project=? AND authorization_id=? ORDER BY created_at ASC, id ASC",
      )
      .all(this.project, authId)
      .map((r) => ({
        id: r.id as string,
        authorizationId: r.authorization_id as string,
        project: r.project as string,
        outcome: r.outcome as "executed" | "execution_failed",
        reconciledBy: r.reconciled_by as string,
        mode: r.mode as "external_query" | "manual_evidence",
        evidenceSource: r.evidence_source as string,
        externalReceiptId: (r.external_receipt_id as string | null) ?? null,
        amount: (r.amount as number | null) ?? null,
        occurredAt: (r.occurred_at as number | null) ?? null,
        summarySha256: r.summary_sha256 as string,
        createdAt: r.created_at as number,
      }));
  }

  getAuthorization(authIdInput: string): PurchaseAuthorizationRecord | null {
    const authId = name(authIdInput);
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM purchase_authorizations WHERE id=? AND project=?",
      )
      .get(authId, this.project);
    return row ? toAuthRecord(row) : null;
  }

  listAuthorizations(filter?: {
    status?: PurchaseAuthorizationStatus;
    org?: string;
  }): PurchaseAuthorizationRecord[] {
    let rows = this.db
      .query<Record<string, unknown>, [string]>(
        "SELECT * FROM purchase_authorizations WHERE project=? ORDER BY created_at ASC, id ASC",
      )
      .all(this.project)
      .map(toAuthRecord);
    if (filter?.status) rows = rows.filter((r) => r.status === filter.status);
    if (filter?.org) rows = rows.filter((r) => r.org === filter.org);
    return rows;
  }

  pendingPurchaseAuthorizations(): PurchaseAuthorizationRecord[] {
    return this.listAuthorizations({ status: "pending" });
  }
}
