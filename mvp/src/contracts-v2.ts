import { Database, type SQLQueryBindings as Value } from "bun:sqlite";
import { restoreSnapshot } from "./storage";
import { existsSync, rmSync } from "node:fs";
import { name } from "./contracts";
import {
  BOARD_CONTRACT_SCHEMA_VERSION,
  BOARD_SCHEMA_VERSION,
  migrationCommand,
  type Store,
} from "./storage";

/**
 * Versioned organization / task / attempt / business-action contracts (contract v2).
 *
 * This layer sits next to the board (which owns event_id, workflow and delivery
 * ACK) and adds durable responsibility attribution: organizations, role
 * appointments with generations, tasks, stable business action ids with
 * retryable attempts, leases, versioned submissions, independent reviews and
 * business outcomes (P&L). ACK, acceptance and P&L are three separate facts.
 *
 * Board.contracts attaches to the board database after an explicit v4 -> v5
 * migration. A separate standalone contract ledger is also supported. Board
 * migrations take a consistent backup snapshot before upgrading.
 */
export const CONTRACT_VERSION = 2 as const;
export const CONTRACT_SCHEMA_VERSION = 2;

export const CAPABILITIES = ["dispatch", "submit", "accept", "settle"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export type ContractErrorCode =
  | "INVALID_CONTRACT"
  | "UNSUPPORTED_VERSION"
  | "SCHEMA_UPGRADE_REQUIRED"
  | "PROJECT_MISMATCH"
  | "UNKNOWN_ORG"
  | "UNKNOWN_ROLE"
  | "UNKNOWN_AGENT"
  | "UNKNOWN_EVENT"
  | "WORKFLOW_MISMATCH"
  | "UNKNOWN_TASK"
  | "UNKNOWN_ACTION"
  | "STALE_GENERATION"
  | "FORBIDDEN"
  | "ACTION_CONFLICT"
  | "TASK_CONFLICT"
  | "STATE_CONFLICT"
  | "LEASE_INVALID"
  | "STALE_VERSION"
  | "SELF_REVIEW"
  | "NOT_ACCEPTED"
  | "OUTCOME_CONFLICT"
  | "SCOPE_MISMATCH";

export class ContractError extends Error {
  readonly code: ContractErrorCode;
  constructor(code: ContractErrorCode, detail: string) {
    super(code + ": " + detail);
    this.name = "ContractError";
    this.code = code;
  }
}

export interface Actor {
  agent: string;
  role: string;
  generation: number;
}

export interface ContractsOptions {
  /** Board SQLite file used to verify event_id / workflow ownership. */
  boardDb?: string;
  /** Lease duration for a dispatched attempt. Default 60s. */
  leaseMs?: number;
  /** Clock injection for lease expiry tests. */
  now?: () => number;
  /** Snapshot target for a v1 -> v2 migration. Defaults to "<path>.v1.bak". */
  backupFile?: string;
}

export interface MigrationInfo {
  from: number;
  to: number;
  migrated: boolean;
  backup: string | null;
}

export interface Appointment {
  project: string;
  org: string;
  role: string;
  agent: string;
  generation: number;
  appointedBy: string;
  appointedAt: number;
  revokedAt: number | null;
  revokedBy: string | null;
}

export interface CreateOrgInput {
  v: 2;
  project: string;
  org: string;
  by: string;
  roles: Record<string, Capability[]>;
}

export interface AppointInput {
  v: 2;
  project: string;
  org: string;
  by: string;
  role: string;
  agent: string;
}

export interface RevokeInput {
  v: 2;
  project: string;
  org: string;
  by: string;
  role: string;
  generation?: number;
}

export interface DispatchInput {
  v: 2;
  project: string;
  org: string;
  actor: Actor;
  action: string;
  task: string;
  title: string;
  role: string;
  workflow?: string;
  event?: string;
}

export interface AcknowledgeInput {
  v: 2;
  project: string;
  org: string;
  action: string;
  attemptId: string;
  token: string;
  eventId: string;
}

export interface SubmitInput {
  v: 2;
  project: string;
  org: string;
  action: string;
  attemptId: string;
  token: string;
  artifact: string;
  summary: string;
}

export interface AcceptInput {
  v: 2;
  project: string;
  org: string;
  actor: Actor;
  action: string;
  version: number;
  verdict: "accepted" | "rejected";
  evidence: string;
}

export interface SettleInput {
  v: 2;
  project: string;
  org: string;
  actor: Actor;
  action: string;
  revenue: number;
  cost: number;
  currency?: string;
  evidence: string;
}

export interface DispatchResult {
  contract: "dispatch";
  v: 2;
  project: string;
  org: string;
  action: string;
  task: string;
  title: string;
  role: string;
  agent: string;
  generation: number;
  attempt: number;
  attemptId: string;
  token: string;
  leaseUntil: number;
  state: string;
  workflow: string | null;
  event: string | null;
}

interface OrgRow {
  project: string;
  org: string;
  creator: string;
  roles: string;
  created_at: number;
}
interface AppointmentRow {
  project: string;
  org: string;
  role: string;
  agent: string;
  generation: number;
  appointed_by: string;
  appointed_at: number;
  revoked_at: number | null;
  revoked_by: string | null;
}
interface TaskRow {
  project: string;
  org: string;
  task: string;
  role: string;
  title: string;
  workflow: string | null;
  event: string | null;
  state: string;
  created_at: number;
  action: string | null;
}
interface ActionRow {
  project: string;
  org: string;
  action: string;
  task: string;
  state: string;
  attempts: number;
  created_at: number;
  updated_at: number;
}
interface AttemptRow {
  attempt_id: string;
  project: string;
  org: string;
  action: string;
  attempt: number;
  agent: string;
  role: string;
  generation: number;
  token: string;
  lease_until: number;
  state: string;
  acked_event: string | null;
  acked_at: number | null;
  created_at: number;
}
interface SubmissionRow {
  project: string;
  org: string;
  task: string;
  version: number;
  author: string;
  artifact: string;
  at: number;
  action: string | null;
  attempt_id: string | null;
  role: string | null;
  generation: number | null;
  summary: string | null;
}
interface ReviewRow {
  project: string;
  org: string;
  task: string;
  version: number;
  actor: string;
  verdict: string;
  evidence: string;
  at: number;
  actor_generation: number | null;
}
interface OutcomeRow {
  project: string;
  org: string;
  action: string;
  task: string;
  version: number;
  revenue: number;
  cost: number;
  profit: number;
  currency: string;
  evidence: string;
  recorded_by: string;
  recorded_role: string;
  recorded_generation: number;
  at: number;
}

// Fresh schema (v2) and migrated schema (v1 -> v2) must be column-identical.
const SCHEMA_V2 = `
CREATE TABLE orgs(
  project TEXT NOT NULL, org TEXT NOT NULL, creator TEXT NOT NULL, roles TEXT NOT NULL,
  created_at INTEGER NOT NULL, PRIMARY KEY(project, org)
);
CREATE TABLE appointments(
  project TEXT NOT NULL, org TEXT NOT NULL, role TEXT NOT NULL, agent TEXT NOT NULL,
  generation INTEGER NOT NULL, appointed_by TEXT NOT NULL, appointed_at INTEGER NOT NULL,
  revoked_at INTEGER, revoked_by TEXT, PRIMARY KEY(project, org, role, generation)
);
CREATE UNIQUE INDEX live_appointment ON appointments(project, org, role) WHERE revoked_at IS NULL;
CREATE TABLE tasks(
  project TEXT NOT NULL, org TEXT NOT NULL, task TEXT NOT NULL, role TEXT NOT NULL, title TEXT NOT NULL,
  workflow TEXT, event TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, action TEXT,
  PRIMARY KEY(project, org, task)
);
CREATE TABLE actions(
  project TEXT NOT NULL, org TEXT NOT NULL, action TEXT NOT NULL, task TEXT NOT NULL,
  state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(project, org, action)
);
CREATE TABLE attempts(
  attempt_id TEXT PRIMARY KEY, project TEXT NOT NULL, org TEXT NOT NULL, action TEXT NOT NULL,
  attempt INTEGER NOT NULL, agent TEXT NOT NULL, role TEXT NOT NULL, generation INTEGER NOT NULL,
  token TEXT NOT NULL, lease_until INTEGER NOT NULL, state TEXT NOT NULL,
  acked_event TEXT, acked_at INTEGER, created_at INTEGER NOT NULL,
  UNIQUE(project, org, action, attempt)
);
CREATE TABLE submissions(
  project TEXT NOT NULL, org TEXT NOT NULL, task TEXT NOT NULL, version INTEGER NOT NULL,
  author TEXT NOT NULL, artifact TEXT NOT NULL, at INTEGER NOT NULL,
  action TEXT, attempt_id TEXT, role TEXT, generation INTEGER, summary TEXT,
  PRIMARY KEY(project, org, task, version)
);
CREATE TABLE reviews(
  project TEXT NOT NULL, org TEXT NOT NULL, task TEXT NOT NULL, version INTEGER NOT NULL,
  actor TEXT NOT NULL, verdict TEXT NOT NULL, evidence TEXT NOT NULL, at INTEGER NOT NULL,
  actor_generation INTEGER, PRIMARY KEY(project, org, task, version)
);
CREATE TABLE outcomes(
  project TEXT NOT NULL, org TEXT NOT NULL, action TEXT NOT NULL, task TEXT NOT NULL,
  version INTEGER NOT NULL, revenue INTEGER NOT NULL, cost INTEGER NOT NULL, profit INTEGER NOT NULL,
  currency TEXT NOT NULL, evidence TEXT NOT NULL, recorded_by TEXT NOT NULL, recorded_role TEXT NOT NULL,
  recorded_generation INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(project, org, action)
);
PRAGMA user_version=2;
`;

// v1 legacy databases stored only one live role row (no generation history,
// no actions/attempts/outcomes, submissions had no action/attempt columns).
function migrateV1(db: Database) {
  db.exec(`
    CREATE TABLE appointments(
      project TEXT NOT NULL, org TEXT NOT NULL, role TEXT NOT NULL, agent TEXT NOT NULL,
      generation INTEGER NOT NULL, appointed_by TEXT NOT NULL, appointed_at INTEGER NOT NULL,
      revoked_at INTEGER, revoked_by TEXT, PRIMARY KEY(project, org, role, generation)
    );
    INSERT INTO appointments(project, org, role, agent, generation, appointed_by, appointed_at)
      SELECT project, org, role, agent, generation, appointed_by, appointed_at FROM roles;
    DROP TABLE roles;
    CREATE UNIQUE INDEX live_appointment ON appointments(project, org, role) WHERE revoked_at IS NULL;
    ALTER TABLE tasks ADD COLUMN action TEXT;
    ALTER TABLE submissions ADD COLUMN action TEXT;
    ALTER TABLE submissions ADD COLUMN attempt_id TEXT;
    ALTER TABLE submissions ADD COLUMN role TEXT;
    ALTER TABLE submissions ADD COLUMN generation INTEGER;
    ALTER TABLE submissions ADD COLUMN summary TEXT;
    ALTER TABLE reviews ADD COLUMN actor_generation INTEGER;
    CREATE TABLE actions(
      project TEXT NOT NULL, org TEXT NOT NULL, action TEXT NOT NULL, task TEXT NOT NULL,
      state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(project, org, action)
    );
    CREATE TABLE attempts(
      attempt_id TEXT PRIMARY KEY, project TEXT NOT NULL, org TEXT NOT NULL, action TEXT NOT NULL,
      attempt INTEGER NOT NULL, agent TEXT NOT NULL, role TEXT NOT NULL, generation INTEGER NOT NULL,
      token TEXT NOT NULL, lease_until INTEGER NOT NULL, state TEXT NOT NULL,
      acked_event TEXT, acked_at INTEGER, created_at INTEGER NOT NULL,
      UNIQUE(project, org, action, attempt)
    );
    CREATE TABLE outcomes(
      project TEXT NOT NULL, org TEXT NOT NULL, action TEXT NOT NULL, task TEXT NOT NULL,
      version INTEGER NOT NULL, revenue INTEGER NOT NULL, cost INTEGER NOT NULL, profit INTEGER NOT NULL,
      currency TEXT NOT NULL, evidence TEXT NOT NULL, recorded_by TEXT NOT NULL, recorded_role TEXT NOT NULL,
      recorded_generation INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(project, org, action)
    );
    PRAGMA user_version=2;
  `);
}

function sqlLiteral(s: string) {
  return "'" + s.replaceAll("'", "''") + "'";
}

function text(value: unknown, max: number, label: string) {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0"))
    throw new ContractError("INVALID_CONTRACT", "invalid " + label);
  return value;
}

function checkVersion(v: unknown) {
  if (v !== CONTRACT_VERSION)
    throw new ContractError(
      "UNSUPPORTED_VERSION",
      "contracts must be issued with v: " + CONTRACT_VERSION + " (v1 records are read-only history)",
    );
}

function checkActor(actor: unknown): Actor {
  if (!actor || typeof actor !== "object" || Array.isArray(actor))
    throw new ContractError("INVALID_CONTRACT", "invalid actor");
  const a = actor as Record<string, unknown>;
  if (Object.keys(a).some((k) => !["agent", "role", "generation"].includes(k)))
    throw new ContractError("INVALID_CONTRACT", "invalid actor fields");
  if (typeof a.generation !== "number" || !Number.isSafeInteger(a.generation) || a.generation < 1)
    throw new ContractError("INVALID_CONTRACT", "invalid actor generation");
  return { agent: name(a.agent as string), role: name(a.role as string), generation: a.generation };
}

function toAppointment(r: AppointmentRow): Appointment {
  return {
    project: r.project,
    org: r.org,
    role: r.role,
    agent: r.agent,
    generation: r.generation,
    appointedBy: r.appointed_by,
    appointedAt: r.appointed_at,
    revokedAt: r.revoked_at,
    revokedBy: r.revoked_by,
  };
}

function toReview(r: ReviewRow) {
  return {
    version: r.version,
    actor: r.actor,
    verdict: r.verdict,
    evidence: r.evidence,
    at: r.at,
    actorGeneration: r.actor_generation,
  };
}

function toSubmission(r: SubmissionRow) {
  return {
    version: r.version,
    author: r.author,
    artifact: r.artifact,
    at: r.at,
    action: r.action,
    attemptId: r.attempt_id,
    role: r.role,
    generation: r.generation,
    summary: r.summary,
  };
}

function toOutcome(r: OutcomeRow) {
  return {
    task: r.task,
    version: r.version,
    revenue: r.revenue,
    cost: r.cost,
    profit: r.profit,
    currency: r.currency,
    evidence: r.evidence,
    recordedBy: r.recorded_by,
    role: r.recorded_role,
    generation: r.recorded_generation,
    at: r.at,
  };
}

function assertBoardSchema(store: Store) {
  const version = store.schemaVersion;
  // Contracts need v5; newer explicit schemas (v6 membership) keep the v5 contract tables.
  if (version >= BOARD_CONTRACT_SCHEMA_VERSION && version <= BOARD_SCHEMA_VERSION) return;
  if (version > BOARD_SCHEMA_VERSION)
    throw new ContractError("UNSUPPORTED_VERSION", "board schema " + version + " is not supported");
  throw new ContractError(
    "SCHEMA_UPGRADE_REQUIRED",
    "contracts require board schema v" +
      BOARD_CONTRACT_SCHEMA_VERSION +
      " (current v" +
      version +
      "); stop writers and run: " +
      migrationCommand(store.path),
  );
}

export class ContractsV2 {
  private db: Database;
  private board: Database | null | undefined;
  private readonly project: string;
  private readonly leaseMs: number;
  private readonly clock: () => number;
  private readonly options: ContractsOptions;
  private readonly tablePrefix: string;
  private readonly ownsDb: boolean;
  private readonly store?: Store;
  readonly migration: MigrationInfo;

  /** Attach ContractsV2 directly onto a Board's SQLite Store (schema v5 contract_* tables). */
  static attach(store: Store, options: Pick<ContractsOptions, "leaseMs" | "now"> = {}): ContractsV2 {
    return new ContractsV2(store, store.project, options);
  }

  constructor(pathOrStore: string | Store, project: string, options: ContractsOptions = {}) {
    this.options = options;
    this.project = name(project);
    this.clock = options.now ?? Date.now;
    const leaseMs = options.leaseMs ?? 60_000;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1)
      throw new ContractError("INVALID_CONTRACT", "invalid lease policy");
    this.leaseMs = leaseMs;
    if (typeof pathOrStore !== "string") {
      assertBoardSchema(pathOrStore);
      this.store = pathOrStore;
      this.db = pathOrStore.database();
      this.board = pathOrStore.database();
      this.tablePrefix = "contract_";
      this.ownsDb = false;
      this.migration = { ...pathOrStore.migration };
      return;
    }
    const path = pathOrStore;
    this.tablePrefix = "";
    this.ownsDb = true;
    this.db = new Database(path, { create: true, strict: true });
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
      let version = this.row<{ user_version: number }>("PRAGMA user_version")!.user_version;
      const tables = this.rows<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      );
      // Pre-versioned legacy files still have the v1 tables but user_version 0.
      if (version === 0 && tables.some((t) => t.name === "orgs")) version = 1;
      if (version > CONTRACT_SCHEMA_VERSION)
        throw new ContractError(
          "UNSUPPORTED_VERSION",
          "contract schema " + version + " is newer than supported " + CONTRACT_SCHEMA_VERSION,
        );
      let backup: string | null = null;
      if (version === 1) {
        backup = options.backupFile ?? path + ".v1.bak";
        if (backup === path) throw new ContractError("INVALID_CONTRACT", "backup path must differ from database");
        // A consistent SQLite snapshot of the old file, taken before any DDL.
        for (const suffix of ["", "-wal", "-shm"]) rmSync(backup + suffix, { force: true });
        this.db.exec("VACUUM INTO " + sqlLiteral(backup));
      }
      let info: MigrationInfo;
      this.db
        .transaction(() => {
          if (version === 0) {
            if (tables.length)
              throw new ContractError("UNSUPPORTED_VERSION", "unversioned database with unknown tables");
            this.db.exec(SCHEMA_V2);
            info = { from: 0, to: 2, migrated: true, backup: null };
          } else if (version === 1) {
            migrateV1(this.db);
            info = { from: 1, to: 2, migrated: true, backup };
          } else {
            info = { from: 2, to: 2, migrated: false, backup: null };
          }
        })
        .immediate();
      this.migration = info!;
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private mapSql(sql: string): string {
    if (!this.tablePrefix) return sql;
    this.requireSchema();
    return sql.replace(
      /\b(FROM|INTO|UPDATE)\s+(orgs|appointments|tasks|actions|attempts|submissions|reviews|outcomes)\b/g,
      (_, kw: string, tbl: string) => kw + " " + this.tablePrefix + tbl,
    );
  }
  private audit(op: string, agent: string | null, ref: string | null, detail = "") {
    if (this.store) this.store.record("contract." + op, agent, ref, detail);
  }
  private row<T>(sql: string, ...args: Value[]): T | null {
    return this.db.query(this.mapSql(sql)).get(...args) as T | null;
  }
  private rows<T>(sql: string, ...args: Value[]): T[] {
    return this.db.query(this.mapSql(sql)).all(...args) as T[];
  }
  private run(sql: string, ...args: Value[]): number {
    return this.db.query(this.mapSql(sql)).run(...args).changes;
  }
  private tx<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }
  private now() {
    return this.clock();
  }
  private checkProject(project: unknown) {
    if (project !== this.project)
      throw new ContractError("PROJECT_MISMATCH", "contract is issued for a different project");
    return this.project;
  }
  /** Persisted project hosts: organization creators, which ContractsV2 authorizes to appoint and revoke. */
  projectHosts(): { org: string; host: string }[] {
    return this.rows<{ org: string }>(
      "SELECT org FROM orgs WHERE project=? ORDER BY org",
      this.project,
    ).map(({ org }) => ({ org, host: this.orgRow(this.project, org).creator }));
  }

  private orgRow(project: string, org: string): OrgRow {
    name(org);
    const row = this.row<OrgRow>("SELECT * FROM orgs WHERE project=? AND org=?", project, org);
    if (!row) throw new ContractError("UNKNOWN_ORG", "organization " + org + " is not created in " + project);
    return row;
  }
  private rolesOf(org: OrgRow): Record<string, Capability[]> {
    return JSON.parse(org.roles) as Record<string, Capability[]>;
  }
  private appointment(project: string, org: string, role: string, generation: number) {
    return this.row<AppointmentRow>(
      "SELECT * FROM appointments WHERE project=? AND org=? AND role=? AND generation=?",
      project,
      org,
      role,
      generation,
    );
  }
  private assertRoleNotPaused(project: string, org: string, agent: string, role: string) {
    const hasTable = this.row<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='recruitment_role_states'",
    );
    if (!hasTable) return;
    const state = this.row<{ paused_at: number | null }>(
      "SELECT paused_at FROM recruitment_role_states WHERE project=? AND org=? AND agent=? AND role=?",
      project,
      org,
      agent,
      role,
    );
    if (state && state.paused_at !== null)
      throw new ContractError("FORBIDDEN", "role " + role + " for agent " + agent + " is paused");
  }
  private requireCapability(org: OrgRow, actor: Actor, capability: Capability): AppointmentRow {
    const appt = this.appointment(org.project, org.org, actor.role, actor.generation);
    if (!appt) {
      const known = this.row<{ n: number }>(
        "SELECT count(*) n FROM appointments WHERE project=? AND org=? AND role=?",
        org.project,
        org.org,
        actor.role,
      )!.n;
      if (known) throw new ContractError("STALE_GENERATION", "appointment generation " + actor.generation + " is not current");
      throw new ContractError("UNKNOWN_ROLE", "role " + actor.role + " is not appointed");
    }
    if (appt.revoked_at !== null)
      throw new ContractError("STALE_GENERATION", "appointment " + appt.role + "#" + appt.generation + " is revoked");
    if (appt.agent !== actor.agent)
      throw new ContractError("FORBIDDEN", "actor is not the holder of " + appt.role + "#" + appt.generation);
    this.assertRoleNotPaused(org.project, org.org, appt.agent, appt.role);
    const caps = this.rolesOf(org)[appt.role];
    if (!caps || !caps.includes(capability))
      throw new ContractError("FORBIDDEN", "role " + appt.role + " lacks capability " + capability);
    return appt;
  }
  private requireAttemptAppointment(project: string, org: string, attempt: AttemptRow) {
    const appt = this.appointment(project, org, attempt.role, attempt.generation);
    if (!appt || appt.revoked_at !== null || appt.agent !== attempt.agent)
      throw new ContractError(
        "STALE_GENERATION",
        "attempt appointment " + attempt.role + "#" + attempt.generation + " is no longer current",
      );
    this.assertRoleNotPaused(project, org, appt.agent, appt.role);
    return appt;
  }
  private boardDb(): Database | null {
    if (this.board === undefined) {
      if (!this.options || !this.options.boardDb) this.board = null;
      else if (!existsSync(this.options.boardDb))
        throw new ContractError("UNKNOWN_EVENT", "board database does not exist: " + this.options.boardDb);
      else this.board = new Database(this.options.boardDb, { strict: true });
    }
    return this.board;
  }
  private verifyRefs(event?: string, workflow?: string): { event: string | null; workflow: string | null } {
    if (event === undefined && workflow === undefined) return { event: null, workflow: null };
    if (event !== undefined) name(event);
    if (workflow !== undefined) name(workflow);
    const db = this.boardDb();
    if (!db)
      throw new ContractError("UNKNOWN_EVENT", "event references require a configured board database");
    if (event !== undefined) {
      const row = db
        .query<{ project: string; workflow: string }, [string]>("SELECT project,workflow FROM events WHERE id=?")
        .get(event);
      if (!row) throw new ContractError("UNKNOWN_EVENT", "event " + event + " is not on the board");
      if (row.project !== this.project)
        throw new ContractError("PROJECT_MISMATCH", "event " + event + " belongs to another project");
      if (workflow !== undefined && row.workflow !== workflow)
        throw new ContractError("WORKFLOW_MISMATCH", "event " + event + " belongs to workflow " + row.workflow);
      return { event, workflow: row.workflow };
    }
    const root = workflow!;
    const row = db
      .query<{ id: string; project: string; workflow: string }, [string]>(
        "SELECT id,project,workflow FROM events WHERE id=?",
      )
      .get(root);
    if (!row) throw new ContractError("UNKNOWN_EVENT", "workflow " + root + " is not on the board");
    if (row.project !== this.project)
      throw new ContractError("PROJECT_MISMATCH", "workflow " + root + " belongs to another project");
    if (row.workflow !== row.id)
      throw new ContractError("WORKFLOW_MISMATCH", "workflow must reference a root event");
    return { event: null, workflow: row.id };
  }
  // ---- contracts -----------------------------------------------------------

  createOrganization(input: CreateOrgInput) {
    checkVersion(input.v);
    const project = this.checkProject(input.project);
    const org = name(input.org);
    const by = name(input.by);
    if (!input.roles || typeof input.roles !== "object" || Array.isArray(input.roles))
      throw new ContractError("INVALID_CONTRACT", "roles must be declared");
    const roles: Record<string, Capability[]> = {};
    for (const role of Object.keys(input.roles).sort()) {
      name(role);
      const caps = input.roles[role];
      if (!Array.isArray(caps) || !caps.length || caps.some((c) => !CAPABILITIES.includes(c)))
        throw new ContractError("INVALID_CONTRACT", "invalid capabilities for role " + role);
      roles[role] = [...new Set(caps)].sort() as Capability[];
    }
    if (!Object.keys(roles).length) throw new ContractError("INVALID_CONTRACT", "at least one role is required");
    const canonical = JSON.stringify(roles);
    return this.tx(() => {
      const existing = this.row<OrgRow>("SELECT * FROM orgs WHERE project=? AND org=?", project, org);
      if (existing) {
        if (existing.creator === by && existing.roles === canonical)
          return { contract: "create", v: CONTRACT_VERSION, project, org, creator: by, roles, createdAt: existing.created_at };
        throw new ContractError("STATE_CONFLICT", "organization " + org + " already exists with another contract");
      }
      const at = this.now();
      this.run("INSERT INTO orgs VALUES (?,?,?,?,?)", project, org, by, canonical, at);
      this.audit("create", by, org, Object.keys(roles).join(","));
      return { contract: "create", v: CONTRACT_VERSION, project, org, creator: by, roles, createdAt: at };
    });
  }

  appoint(input: AppointInput): Appointment & { contract: "appoint"; v: 2 } {
    checkVersion(input.v);
    const project = this.checkProject(input.project);
    const org = name(input.org);
    const by = name(input.by);
    const role = name(input.role);
    const agent = name(input.agent);
    return this.tx(() => {
      const o = this.orgRow(project, org);
      if (o.creator !== by) throw new ContractError("FORBIDDEN", "only the organization creator can appoint");
      if (!this.rolesOf(o)[role]) throw new ContractError("UNKNOWN_ROLE", "role " + role + " is not declared");
      const live = this.row<AppointmentRow>(
        "SELECT * FROM appointments WHERE project=? AND org=? AND role=? AND revoked_at IS NULL",
        project,
        org,
        role,
      );
      if (live) {
        if (live.agent === agent) return { contract: "appoint", v: CONTRACT_VERSION, ...toAppointment(live) };
        throw new ContractError("STATE_CONFLICT", "role " + role + " is held by " + live.agent + "; revoke first");
      }
      const generation =
        this.row<{ g: number }>(
          "SELECT COALESCE(MAX(generation),0) g FROM appointments WHERE project=? AND org=? AND role=?",
          project,
          org,
          role,
        )!.g + 1;
      const at = this.now();
      this.run(
        "INSERT INTO appointments(project,org,role,agent,generation,appointed_by,appointed_at) VALUES (?,?,?,?,?,?,?)",
        project,
        org,
        role,
        agent,
        generation,
        by,
        at,
      );
      this.audit("appoint", agent, org + ":" + role, "gen=" + generation);
      return {
        contract: "appoint",
        v: CONTRACT_VERSION,
        project,
        org,
        role,
        agent,
        generation,
        appointedBy: by,
        appointedAt: at,
        revokedAt: null,
        revokedBy: null,
      };
    });
  }

  revoke(input: RevokeInput): Appointment & { contract: "revoke"; v: 2 } {
    checkVersion(input.v);
    const project = this.checkProject(input.project);
    const org = name(input.org);
    const by = name(input.by);
    const role = name(input.role);
    if (input.generation !== undefined && (!Number.isSafeInteger(input.generation) || input.generation < 1))
      throw new ContractError("INVALID_CONTRACT", "invalid generation");
    return this.tx(() => {
      const o = this.orgRow(project, org);
      if (o.creator !== by) throw new ContractError("FORBIDDEN", "only the organization creator can revoke");
      if (!this.rolesOf(o)[role]) throw new ContractError("UNKNOWN_ROLE", "role " + role + " is not declared");
      const live = this.row<AppointmentRow>(
        "SELECT * FROM appointments WHERE project=? AND org=? AND role=? AND revoked_at IS NULL",
        project,
        org,
        role,
      );
      if (input.generation !== undefined) {
        if (live && live.generation !== input.generation)
          throw new ContractError("STALE_GENERATION", "appointment generation " + input.generation + " is not current");
        if (!live) {
          const old = this.appointment(project, org, role, input.generation);
          if (old && old.revoked_at !== null)
            return { contract: "revoke", v: CONTRACT_VERSION, ...toAppointment(old) };
          throw new ContractError("STALE_GENERATION", "appointment generation " + input.generation + " is not current");
        }
      }
      if (!live) throw new ContractError("STATE_CONFLICT", "role " + role + " has no live appointment");
      const at = this.now();
      this.run(
        "UPDATE appointments SET revoked_at=?,revoked_by=? WHERE project=? AND org=? AND role=? AND generation=?",
        at,
        by,
        project,
        org,
        role,
        live.generation,
      );
      this.audit("revoke", live.agent, org + ":" + role, "gen=" + live.generation);
      return {
        contract: "revoke",
        v: CONTRACT_VERSION,
        ...toAppointment({ ...live, revoked_at: at, revoked_by: by }),
      };
    });
  }

  dispatch(input: DispatchInput): DispatchResult {
    checkVersion(input.v);
    const project = this.checkProject(input.project);
    const org = name(input.org);
    const actor = checkActor(input.actor);
    const action = name(input.action);
    const task = name(input.task);
    const title = text(input.title, 512, "title");
    const targetRole = name(input.role);
    if (input.event !== undefined || input.workflow !== undefined) {
      if (input.event !== undefined) name(input.event);
      if (input.workflow !== undefined) name(input.workflow);
    }
    return this.tx(() => {
      const o = this.orgRow(project, org);
      this.requireCapability(o, actor, "dispatch");
      const roles = this.rolesOf(o);
      if (!roles[targetRole]) throw new ContractError("UNKNOWN_ROLE", "role " + targetRole + " is not declared");
      if (!roles[targetRole].includes("submit"))
        throw new ContractError("FORBIDDEN", "role " + targetRole + " cannot submit");
      const target = this.row<AppointmentRow>(
        "SELECT * FROM appointments WHERE project=? AND org=? AND role=? AND revoked_at IS NULL",
        project,
        org,
        targetRole,
      );
      if (!target) throw new ContractError("UNKNOWN_ROLE", "role " + targetRole + " is not appointed");
      const refs = this.verifyRefs(input.event, input.workflow);
      const now = this.now();
      const existing = this.row<ActionRow>(
        "SELECT * FROM actions WHERE project=? AND org=? AND action=?",
        project,
        org,
        action,
      );
      let attempt: number;
      if (existing) {
        if (existing.task !== task) throw new ContractError("ACTION_CONFLICT", "action belongs to task " + existing.task);
        if (existing.state !== "dispatched" && existing.state !== "rejected")
          throw new ContractError("STATE_CONFLICT", "action " + action + " is " + existing.state);
        const t = this.taskRow(project, org, task)!;
        if (
          t.title !== title ||
          t.role !== targetRole ||
          t.workflow !== refs.workflow ||
          t.event !== refs.event
        )
          throw new ContractError("ACTION_CONFLICT", "retry must keep the same task, role, workflow and event");
        attempt = existing.attempts + 1;
        this.run(
          "UPDATE attempts SET state='superseded' WHERE project=? AND org=? AND action=? AND state IN ('leased','acked')",
          project,
          org,
          action,
        );
        this.run(
          "UPDATE actions SET state='dispatched',attempts=?,updated_at=? WHERE project=? AND org=? AND action=?",
          attempt,
          now,
          project,
          org,
          action,
        );
      } else {
        if (this.taskRow(project, org, task))
          throw new ContractError("TASK_CONFLICT", "task " + task + " already exists under another contract");
        this.run(
          "INSERT INTO tasks(project,org,task,role,title,workflow,event,state,created_at,action) VALUES (?,?,?,?,?,?,?,?,?,?)",
          project,
          org,
          task,
          targetRole,
          title,
          refs.workflow,
          refs.event,
          "dispatched",
          now,
          action,
        );
        this.run(
          "INSERT INTO actions(project,org,action,task,state,attempts,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
          project,
          org,
          action,
          task,
          "dispatched",
          0,
          now,
          now,
        );
        attempt = 1;
      }
      const attemptId = crypto.randomUUID();
      const token = crypto.randomUUID();
      const leaseUntil = now + this.leaseMs;
      this.run(
        `INSERT INTO attempts(attempt_id,project,org,action,attempt,agent,role,generation,token,lease_until,state,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        attemptId,
        project,
        org,
        action,
        attempt,
        target.agent,
        targetRole,
        target.generation,
        token,
        leaseUntil,
        "leased",
        now,
      );
      this.run(
        "UPDATE actions SET attempts=?,updated_at=? WHERE project=? AND org=? AND action=?",
        attempt,
        now,
        project,
        org,
        action,
      );
      this.run(
        "UPDATE tasks SET state='dispatched' WHERE project=? AND org=? AND task=?",
        project,
        org,
        task,
      );
      this.audit("dispatch", target.agent, action, task + "#" + attempt);
      return {
        contract: "dispatch" as const,
        v: CONTRACT_VERSION,
        project,
        org,
        action,
        task,
        title,
        role: targetRole,
        agent: target.agent,
        generation: target.generation,
        attempt,
        attemptId,
        token,
        leaseUntil,
        state: "dispatched",
        workflow: refs.workflow,
        event: refs.event,
      };
    });
  }

  acknowledge(input: AcknowledgeInput) {
    checkVersion(input.v);
    const project = this.checkProject(input.project);
    const org = name(input.org);
    const action = name(input.action);
    const attemptId = name(input.attemptId);
    const token = text(input.token, 128, "token");
    const eventId = name(input.eventId);
    return this.tx(() => {
      this.orgRow(project, org);
      const a = this.actionRow(project, org, action);
      const attempt = this.attemptFor(a, attemptId);
      if (attempt.state === "superseded") {
        this.requireAttemptAppointment(project, org, attempt);
        throw new ContractError("LEASE_INVALID", "attempt has been superseded");
      }
      if (attempt.acked_event !== null) {
        this.requireAttemptAppointment(project, org, attempt);
        if (attempt.token !== token)
          throw new ContractError("LEASE_INVALID", "lease token mismatch");
        if (attempt.acked_event === eventId)
          return {
            contract: "ack" as const,
            v: CONTRACT_VERSION,
            project,
            org,
            action,
            attemptId,
            attempt: attempt.attempt,
            eventId,
            ackedAt: attempt.acked_at,
          };
        throw new ContractError("STATE_CONFLICT", "attempt already acknowledged by another event");
      }
      if (attempt.state === "submitted")
        throw new ContractError("STATE_CONFLICT", "attempt already submitted without acknowledgement");
      this.requireAttemptAppointment(project, org, attempt);
      if (attempt.token !== token || attempt.lease_until <= this.now())
        throw new ContractError("LEASE_INVALID", "lease expired or token mismatch");
      if (a.state !== "dispatched") throw new ContractError("STATE_CONFLICT", "action " + action + " is " + a.state);
      const t = this.taskRow(project, org, a.task)!;
      const refs = this.verifyRefs(eventId);
      if (t.workflow !== null && refs.workflow !== t.workflow)
        throw new ContractError("WORKFLOW_MISMATCH", "acknowledgement event is not in workflow " + t.workflow);
      const at = this.now();
      this.run(
        "UPDATE attempts SET state='acked',acked_event=?,acked_at=? WHERE attempt_id=?",
        eventId,
        at,
        attemptId,
      );
      this.audit("ack", attempt.agent, action, eventId);
      return {
        contract: "ack" as const,
        v: CONTRACT_VERSION,
        project,
        org,
        action,
        attemptId,
        attempt: attempt.attempt,
        eventId,
        ackedAt: at,
      };
    });
  }

  submit(input: SubmitInput) {
    checkVersion(input.v);
    const project = this.checkProject(input.project);
    const org = name(input.org);
    const action = name(input.action);
    const attemptId = name(input.attemptId);
    const token = text(input.token, 128, "token");
    const artifact = text(input.artifact, 2048, "artifact");
    const summary = text(input.summary, 16384, "summary");
    return this.tx(() => {
      this.orgRow(project, org);
      const a = this.actionRow(project, org, action);
      const attempt = this.attemptFor(a, attemptId);
      const existing = this.row<SubmissionRow>(
        "SELECT * FROM submissions WHERE project=? AND org=? AND task=? AND attempt_id=?",
        project,
        org,
        a.task,
        attemptId,
      );
      if (existing) {
        this.requireAttemptAppointment(project, org, attempt);
        if (attempt.token !== token)
          throw new ContractError("LEASE_INVALID", "lease token mismatch");
        if (existing.artifact === artifact && existing.summary === summary)
          return {
            contract: "submit" as const,
            v: CONTRACT_VERSION,
            project,
            org,
            task: a.task,
            action,
            attemptId,
            attempt: attempt.attempt,
            author: existing.author,
            role: existing.role,
            generation: existing.generation,
            version: existing.version,
            artifact,
            summary,
            at: existing.at,
          };
        throw new ContractError("STATE_CONFLICT", "attempt already submitted with another artifact");
      }
      if (attempt.state === "superseded") {
        this.requireAttemptAppointment(project, org, attempt);
        throw new ContractError("LEASE_INVALID", "attempt has been superseded");
      }
      if (attempt.state === "submitted") throw new ContractError("STATE_CONFLICT", "attempt already submitted");
      this.requireAttemptAppointment(project, org, attempt);
      if (attempt.token !== token || attempt.lease_until <= this.now())
        throw new ContractError("LEASE_INVALID", "lease expired or token mismatch");
      if (a.state !== "dispatched") throw new ContractError("STATE_CONFLICT", "action " + action + " is " + a.state);
      const version =
        this.row<{ v: number }>(
          "SELECT COALESCE(MAX(version),0) v FROM submissions WHERE project=? AND org=? AND task=?",
          project,
          org,
          a.task,
        )!.v + 1;
      const at = this.now();
      this.run(
        `INSERT INTO submissions(project,org,task,version,author,artifact,at,action,attempt_id,role,generation,summary)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        project,
        org,
        a.task,
        version,
        attempt.agent,
        artifact,
        at,
        action,
        attemptId,
        attempt.role,
        attempt.generation,
        summary,
      );
      this.run("UPDATE attempts SET state='submitted' WHERE attempt_id=?", attemptId);
      this.run(
        "UPDATE actions SET state='submitted',updated_at=? WHERE project=? AND org=? AND action=?",
        at,
        project,
        org,
        action,
      );
      this.run("UPDATE tasks SET state='submitted' WHERE project=? AND org=? AND task=?", project, org, a.task);
      this.audit("submit", attempt.agent, action, "v" + version);
      return {
        contract: "submit" as const,
        v: CONTRACT_VERSION,
        project,
        org,
        task: a.task,
        action,
        attemptId,
        attempt: attempt.attempt,
        author: attempt.agent,
        role: attempt.role,
        generation: attempt.generation,
        version,
        artifact,
        summary,
        at,
      };
    });
  }

  accept(input: AcceptInput) {
    checkVersion(input.v);
    const project = this.checkProject(input.project);
    const org = name(input.org);
    const actor = checkActor(input.actor);
    const action = name(input.action);
    const verdict = input.verdict;
    if (verdict !== "accepted" && verdict !== "rejected")
      throw new ContractError("INVALID_CONTRACT", "verdict must be accepted or rejected");
    if (!Number.isSafeInteger(input.version) || input.version < 1)
      throw new ContractError("INVALID_CONTRACT", "invalid submission version");
    const evidence = text(input.evidence, 4096, "evidence");
    return this.tx(() => {
      const o = this.orgRow(project, org);
      this.requireCapability(o, actor, "accept");
      const a = this.actionRow(project, org, action);
      const existing = this.row<ReviewRow>(
        "SELECT * FROM reviews WHERE project=? AND org=? AND task=? AND version=?",
        project,
        org,
        a.task,
        input.version,
      );
      if (existing) {
        if (
          existing.actor === actor.agent &&
          existing.verdict === verdict &&
          existing.evidence === evidence &&
          existing.actor_generation === actor.generation
        )
          return {
            contract: "accept" as const,
            v: CONTRACT_VERSION,
            project,
            org,
            task: a.task,
            action,
            version: input.version,
            verdict,
            accepted: verdict === "accepted",
            reviewer: actor.agent,
            role: actor.role,
            generation: actor.generation,
            evidence,
            at: existing.at,
          };
        throw new ContractError("STATE_CONFLICT", "submission already reviewed");
      }
      if (a.state !== "submitted") throw new ContractError("STATE_CONFLICT", "action " + action + " is " + a.state);
      const latest = this.row<SubmissionRow>(
        "SELECT * FROM submissions WHERE project=? AND org=? AND task=? ORDER BY version DESC LIMIT 1",
        project,
        org,
        a.task,
      );
      if (!latest || latest.version !== input.version)
        throw new ContractError("STALE_VERSION", "submission version " + input.version + " is not the latest");
      if (latest.author === actor.agent)
        throw new ContractError("SELF_REVIEW", "submitter cannot review its own artifact");
      const at = this.now();
      this.run(
        "INSERT INTO reviews(project,org,task,version,actor,verdict,evidence,at,actor_generation) VALUES (?,?,?,?,?,?,?,?,?)",
        project,
        org,
        a.task,
        input.version,
        actor.agent,
        verdict,
        evidence,
        at,
        actor.generation,
      );
      this.run(
        "UPDATE actions SET state=?,updated_at=? WHERE project=? AND org=? AND action=?",
        verdict,
        at,
        project,
        org,
        action,
      );
      this.run("UPDATE tasks SET state=? WHERE project=? AND org=? AND task=?", verdict, project, org, a.task);
      this.audit("accept", actor.agent, action, verdict + ":v" + input.version);
      return {
        contract: "accept" as const,
        v: CONTRACT_VERSION,
        project,
        org,
        task: a.task,
        action,
        version: input.version,
        verdict,
        accepted: verdict === "accepted",
        reviewer: actor.agent,
        role: actor.role,
        generation: actor.generation,
        evidence,
        at,
      };
    });
  }

  settle(input: SettleInput) {
    checkVersion(input.v);
    const project = this.checkProject(input.project);
    const org = name(input.org);
    const actor = checkActor(input.actor);
    const action = name(input.action);
    if (!Number.isSafeInteger(input.revenue) || !Number.isSafeInteger(input.cost) || input.cost < 0)
      throw new ContractError("INVALID_CONTRACT", "revenue and cost must be safe integers (cost >= 0)");
    const currency = input.currency ?? "CNY";
    if (!/^[A-Z]{3}$/.test(currency)) throw new ContractError("INVALID_CONTRACT", "invalid currency");
    const evidence = text(input.evidence, 4096, "evidence");
    const profit = input.revenue - input.cost;
    if (!Number.isSafeInteger(profit)) throw new ContractError("INVALID_CONTRACT", "amount overflow");
    return this.tx(() => {
      const o = this.orgRow(project, org);
      this.requireCapability(o, actor, "settle");
      const a = this.actionRow(project, org, action);
      const existing = this.row<OutcomeRow>(
        "SELECT * FROM outcomes WHERE project=? AND org=? AND action=?",
        project,
        org,
        action,
      );
      if (existing) {
        if (
          existing.revenue === input.revenue &&
          existing.cost === input.cost &&
          existing.currency === currency
        )
          return {
            contract: "settle" as const,
            v: CONTRACT_VERSION,
            project,
            org,
            action,
            ...toOutcome(existing),
          };
        throw new ContractError("OUTCOME_CONFLICT", "action already settled with another amount");
      }
      if (a.state !== "accepted")
        throw new ContractError("NOT_ACCEPTED", "action " + action + " is " + a.state + "; acceptance is required");
      const accepted = this.row<ReviewRow>(
        "SELECT * FROM reviews WHERE project=? AND org=? AND task=? AND verdict='accepted' ORDER BY version DESC LIMIT 1",
        project,
        org,
        a.task,
      );
      if (!accepted) throw new ContractError("NOT_ACCEPTED", "no accepted submission for action " + action);
      const at = this.now();
      this.run(
        `INSERT INTO outcomes(project,org,action,task,version,revenue,cost,profit,currency,evidence,recorded_by,recorded_role,recorded_generation,at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        project,
        org,
        action,
        a.task,
        accepted.version,
        input.revenue,
        input.cost,
        profit,
        currency,
        evidence,
        actor.agent,
        actor.role,
        actor.generation,
        at,
      );
      this.run(
        "UPDATE actions SET state='settled',updated_at=? WHERE project=? AND org=? AND action=?",
        at,
        project,
        org,
        action,
      );
      this.run("UPDATE tasks SET state='settled' WHERE project=? AND org=? AND task=?", project, org, a.task);
      this.audit("settle", actor.agent, action, "profit=" + profit);
      return {
        contract: "settle" as const,
        v: CONTRACT_VERSION,
        project,
        org,
        action,
        task: a.task,
        version: accepted.version,
        revenue: input.revenue,
        cost: input.cost,
        profit,
        currency,
        evidence,
        recordedBy: actor.agent,
        role: actor.role,
        generation: actor.generation,
        at,
      };
    });
  }

  // ---- read models ---------------------------------------------------------

  appointments(project: string, org: string): Appointment[] {
    const p = this.checkProject(project);
    this.orgRow(p, org);
    return this.rows<AppointmentRow>(
      "SELECT * FROM appointments WHERE project=? AND org=? ORDER BY role,generation",
      p,
      org,
    ).map(toAppointment);
  }

  /** Three independent business facts: delivery ACK, acceptance, and P&L. */
  report(project: string, org: string, action: string) {
    const p = this.checkProject(project);
    this.orgRow(p, org);
    const a = this.actionRow(p, org, action);
    const t = this.taskRow(p, org, a.task)!;
    const attempts = this.rows<AttemptRow>(
      "SELECT * FROM attempts WHERE project=? AND org=? AND action=? ORDER BY attempt",
      p,
      org,
      action,
    ).map((r) => ({
      attempt: r.attempt,
      attemptId: r.attempt_id,
      agent: r.agent,
      role: r.role,
      generation: r.generation,
      state: r.state,
      leaseUntil: r.lease_until,
      ackedEvent: r.acked_event,
      ackedAt: r.acked_at,
      createdAt: r.created_at,
    }));
    const review = this.row<ReviewRow>(
      "SELECT * FROM reviews WHERE project=? AND org=? AND task=? ORDER BY version DESC LIMIT 1",
      p,
      org,
      a.task,
    );
    const outcome = this.row<OutcomeRow>(
      "SELECT * FROM outcomes WHERE project=? AND org=? AND action=?",
      p,
      org,
      action,
    );
    return {
      contract: "report" as const,
      v: CONTRACT_VERSION,
      project: p,
      org,
      action,
      task: a.task,
      title: t.title,
      state: a.state,
      attemptsCount: a.attempts,
      workflow: t.workflow,
      event: t.event,
      ack: {
        acknowledged: attempts.some((x) => x.ackedEvent !== null),
        attempts,
      },
      acceptance: review
        ? {
            version: review.version,
            verdict: review.verdict,
            accepted: review.verdict === "accepted",
            reviewer: review.actor,
            actorGeneration: review.actor_generation,
            evidence: review.evidence,
            at: review.at,
          }
        : null,
      outcome: outcome ? toOutcome(outcome) : null,
    };
  }

  /** Full versioned history of a task, including rows written by legacy v1 programs. */
  history(project: string, org: string, task: string) {
    const p = this.checkProject(project);
    this.orgRow(p, org);
    const t = name(task);
    const submissions = this.rows<SubmissionRow>(
      "SELECT * FROM submissions WHERE project=? AND org=? AND task=? ORDER BY version",
      p,
      org,
      t,
    ).map(toSubmission);
    const reviews = this.rows<ReviewRow>(
      "SELECT * FROM reviews WHERE project=? AND org=? AND task=? ORDER BY version",
      p,
      org,
      t,
    ).map(toReview);
    const existence = this.taskRow(p, org, t);
    return {
      contract: "history" as const,
      v: CONTRACT_VERSION,
      project: p,
      org,
      task: t,
      task_known: !!existence,
      legacy: submissions.some((s) => s.action === null),
      submissions,
      reviews,
    };
  }

  private taskRow(project: string, org: string, task: string): TaskRow | null {
    return this.row<TaskRow>("SELECT * FROM tasks WHERE project=? AND org=? AND task=?", project, org, task);
  }
  private actionRow(project: string, org: string, action: string): ActionRow {
    const row = this.row<ActionRow>(
      "SELECT * FROM actions WHERE project=? AND org=? AND action=?",
      project,
      org,
      action,
    );
    if (!row) throw new ContractError("UNKNOWN_ACTION", "action " + action + " is not dispatched");
    return row;
  }
  private attemptFor(action: ActionRow, attemptId: string): AttemptRow {
    const attempt = this.row<AttemptRow>("SELECT * FROM attempts WHERE attempt_id=?", attemptId);
    if (!attempt || attempt.project !== action.project || attempt.org !== action.org || attempt.action !== action.action)
      throw new ContractError("LEASE_INVALID", "unknown attempt for action " + action.action);
    if (attempt.attempt !== action.attempts) {
      this.requireAttemptAppointment(action.project, action.org, attempt);
      throw new ContractError("LEASE_INVALID", "attempt " + attempt.attempt + " is not current");
    }
    return attempt;
  }

  /**
   * Restore a pre-migration snapshot over <path>. Stop all writers and close
   * handles first. The restored file is a v1 database again; an old program
   * can read it directly, while a v2 program will re-run the same migration.
   */
  static rollback(path: string, backupFile: string) {
    if (!existsSync(backupFile)) throw new ContractError("INVALID_CONTRACT", "backup snapshot not found");
    try {
      restoreSnapshot(path, backupFile, "contracts");
    } catch (e) {
      throw new ContractError("INVALID_CONTRACT", e instanceof Error ? e.message : String(e));
    }
  }

  /** Current live appointment for a role, or null if vacant/revoked. */
  activeAppointment(project: string, org: string, role: string): Appointment | null {
    const p = this.checkProject(project);
    this.orgRow(p, org);
    const row = this.row<AppointmentRow>("SELECT * FROM appointments WHERE project=? AND org=? AND role=? AND revoked_at IS NULL", p, org, name(role));
    return row ? toAppointment(row) : null;
  }

  /** Current live appointment for an agent (optionally filtered by required capability). */
  activeAppointmentForAgent(
    project: string,
    org: string,
    agent: string,
    capability?: Capability,
  ): Appointment | null {
    const p = this.checkProject(project);
    const orgRow = this.orgRow(p, org);
    const roles = this.rolesOf(orgRow);
    const live = this.rows<AppointmentRow>(
      "SELECT * FROM appointments WHERE project=? AND org=? AND agent=? AND revoked_at IS NULL ORDER BY generation DESC",
      p,
      org,
      name(agent),
    );
    for (const row of live) {
      if (!capability || (roles[row.role] && roles[row.role].includes(capability))) {
        return toAppointment(row);
      }
    }
    return null;
  }

  /** Require an active appointment with the exact capability needed by a command. */
  requireAgentCapability(
    project: string,
    org: string,
    agent: string,
    capability: Capability,
  ): Appointment {
    const live = this.activeAppointmentForAgent(project, org, agent, capability);
    if (live) return live;
    const roles = this.rolesOf(this.orgRow(project, org));
    const revoked = this.rows<AppointmentRow>(
      "SELECT * FROM appointments WHERE project=? AND org=? AND agent=? AND revoked_at IS NOT NULL",
      project,
      org,
      name(agent),
    ).some((r) => roles[r.role]?.includes(capability));
    throw new ContractError(
      revoked ? "STALE_GENERATION" : "FORBIDDEN",
      "actor " +
        agent +
        (revoked
          ? " appointment has been revoked for capability "
          : " lacks active appointment for capability ") +
        capability,
    );
  }

  /** True when the agent previously held an appointment in this org and all appointments are now revoked. */
  hasRevokedOnly(project: string, org: string, agent: string): boolean {
    const p = this.checkProject(project);
    const orgExists = this.row<OrgRow>("SELECT * FROM orgs WHERE project=? AND org=?", p, name(org));
    if (!orgExists) return false;
    const rows = this.rows<AppointmentRow>(
      "SELECT * FROM appointments WHERE project=? AND org=? AND agent=?",
      p,
      org,
      name(agent),
    );
    return rows.length > 0 && rows.every((r) => r.revoked_at !== null);
  }

  /** All appointment records (live and revoked) for an org, ordered by role and generation. */
  listAppointments(project: string, org: string): Appointment[] {
    const p = this.checkProject(project);
    this.orgRow(p, org);
    return this.rows<AppointmentRow>(
      "SELECT * FROM appointments WHERE project=? AND org=? ORDER BY role, generation",
      p,
      org,
    ).map(toAppointment);
  }

  /** Find the latest unacknowledged leased attempt for an agent on a workflow (used by Room delivery ACK). */
  findLeasedAttempt(
    project: string,
    org: string,
    workflow: string,
    agent: string,
  ): { action: string; attemptId: string; token: string; generation: number; role: string } | null {
    const p = this.checkProject(project);
    const orgExists = this.row<OrgRow>("SELECT * FROM orgs WHERE project=? AND org=?", p, name(org));
    if (!orgExists) return null;
    const tasks = this.rows<TaskRow>(
      "SELECT * FROM tasks WHERE project=? AND org=? AND workflow=? AND action IS NOT NULL",
      p,
      org,
      name(workflow),
    );
    for (const t of tasks) {
      if (!t.action) continue;
      const a = this.row<ActionRow>(
        "SELECT * FROM actions WHERE project=? AND org=? AND action=? AND state='dispatched'",
        p,
        org,
        t.action,
      );
      if (!a) continue;
      const att = this.row<AttemptRow>(
        "SELECT * FROM attempts WHERE project=? AND org=? AND action=? AND attempt=? AND agent=? AND state='leased' AND acked_event IS NULL",
        p,
        org,
        a.action,
        a.attempts,
        name(agent),
      );
      if (att && att.lease_until > this.now()) {
        return {
          action: a.action,
          attemptId: att.attempt_id,
          token: att.token,
          generation: att.generation,
          role: att.role,
        };
      }
    }
    return null;
  }

  /** Lookup the bound action and latest attempt for a task (used by Goals integration). */
  actionForTask(project: string, org: string, task: string) {
    const p = this.checkProject(project);
    this.orgRow(p, org);
    const t = this.taskRow(p, org, name(task));
    if (!t || !t.action) return null;
    const a = this.row<ActionRow>(
      "SELECT * FROM actions WHERE project=? AND org=? AND action=?",
      p,
      org,
      t.action,
    );
    if (!a) return null;
    const att =
      a.attempts > 0
        ? this.row<AttemptRow>(
            "SELECT * FROM attempts WHERE project=? AND org=? AND action=? AND attempt=?",
            p,
            org,
            a.action,
            a.attempts,
          )
        : null;
    return {
      action: a.action,
      state: a.state,
      task: t.task,
      role: t.role,
      latestAttempt: att
        ? {
            attemptId: att.attempt_id,
            attempt: att.attempt,
            agent: att.agent,
            role: att.role,
            generation: att.generation,
            token: att.token,
            leaseUntil: att.lease_until,
            state: att.state,
          }
        : null,
    };
  }

  /** Recheck the underlying board schema without changing it. */
  requireSchema() {
    if (this.store) assertBoardSchema(this.store);
  }

  close() {
    if (this.ownsDb) {
      if (this.board) this.board.close();
      this.board = undefined;
      this.db.close();
    }
  }
}
