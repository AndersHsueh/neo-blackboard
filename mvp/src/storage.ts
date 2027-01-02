import { openReadOnlyDatabase } from "./sqlite-readonly";
import { Database, type SQLQueryBindings as Value } from "bun:sqlite";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COST_BACKUP_MARKER, COST_SCHEMA_VERSION } from "./cost-schema";
import {
  backupCost,
  backupMarker,
  costMode,
  liveCost,
  prepareCostRestore,
  recoverCostRestore,
  restorePaired,
  withPairedSnapshot,
} from "./cost-backup";

export interface Options {
  leaseMs?: number;
  maxAttempts?: number;
  retryMs?: number;
  maxDepth?: number;
  maxEvents?: number;
}
const defaults = {
  leaseMs: 30_000,
  maxAttempts: 3,
  retryMs: 200,
  maxDepth: 16,
  maxEvents: 128,
};

// A schema change gets its own forward migration. Never silently open a newer file.
const migrations: string[] = [
  `
  CREATE TABLE projects (project TEXT PRIMARY KEY, policy TEXT NOT NULL);
  CREATE TABLE agents (
    project TEXT, agent TEXT, mode TEXT NOT NULL, config TEXT NOT NULL,
    discard_through INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project,agent)
  );
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY, project TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
    author TEXT NOT NULL, workflow TEXT NOT NULL, request TEXT NOT NULL,
    fact TEXT NOT NULL, routed INTEGER NOT NULL DEFAULT 0, UNIQUE(project,author,request)
  );
  CREATE INDEX outbox ON events(project,seq) WHERE routed=0;
  CREATE INDEX workflow_events ON events(project,workflow);
  CREATE TABLE rules (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, agent TEXT NOT NULL, name TEXT NOT NULL,
    spec TEXT NOT NULL, after_seq INTEGER NOT NULL, through_seq INTEGER
  );
  CREATE UNIQUE INDEX active_rule ON rules(project,agent,name) WHERE through_seq IS NULL;
  CREATE TABLE arrivals (
    rule INTEGER, workflow TEXT, slot INTEGER, event TEXT NOT NULL REFERENCES events(id),
    PRIMARY KEY(rule,workflow,slot)
  );
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, agent TEXT NOT NULL, workflow TEXT NOT NULL,
    dedup TEXT NOT NULL, inputs TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL, token TEXT, expires INTEGER, reason TEXT,
    UNIQUE(project,agent,dedup), FOREIGN KEY(project,agent) REFERENCES agents(project,agent)
  );
  CREATE UNIQUE INDEX single_runner ON jobs(project,agent) WHERE state='running';
  CREATE INDEX inbox ON jobs(project,agent,state,due);
  CREATE TABLE audit_log (
    project TEXT NOT NULL, at INTEGER NOT NULL, action TEXT NOT NULL, agent TEXT, ref TEXT, detail TEXT NOT NULL
  );
  CREATE INDEX project_audit ON audit_log(project);
`,
  `
  CREATE TABLE revisions (
    previous TEXT PRIMARY KEY REFERENCES events(id), successor TEXT NOT NULL UNIQUE REFERENCES events(id)
  );
  CREATE INDEX active_jobs ON jobs(project,state) WHERE state IN ('ready','running');
`,
  `
  CREATE TABLE checkpoints (
    project TEXT NOT NULL, agent TEXT NOT NULL, path TEXT NOT NULL,
    PRIMARY KEY(project,agent), FOREIGN KEY(project,agent) REFERENCES agents(project,agent)
  );
`,
  `
  CREATE TABLE IF NOT EXISTS commands (
    project TEXT, actor TEXT, request TEXT, body TEXT NOT NULL, PRIMARY KEY(project,actor,request)
  );
  CREATE TABLE IF NOT EXISTS notices (
    project TEXT, key TEXT, PRIMARY KEY(project,key)
  );
  CREATE INDEX IF NOT EXISTS commands_by_actor ON commands(project,actor);
`,
  `
  CREATE TABLE IF NOT EXISTS contract_orgs(
    project TEXT NOT NULL, org TEXT NOT NULL, creator TEXT NOT NULL, roles TEXT NOT NULL,
    created_at INTEGER NOT NULL, PRIMARY KEY(project, org)
  );
  CREATE TABLE IF NOT EXISTS contract_appointments(
    project TEXT NOT NULL, org TEXT NOT NULL, role TEXT NOT NULL, agent TEXT NOT NULL,
    generation INTEGER NOT NULL, appointed_by TEXT NOT NULL, appointed_at INTEGER NOT NULL,
    revoked_at INTEGER, revoked_by TEXT, PRIMARY KEY(project, org, role, generation)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS contract_live_appointment
    ON contract_appointments(project, org, role) WHERE revoked_at IS NULL;
  CREATE TABLE IF NOT EXISTS contract_tasks(
    project TEXT NOT NULL, org TEXT NOT NULL, task TEXT NOT NULL, role TEXT NOT NULL, title TEXT NOT NULL,
    workflow TEXT, event TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, action TEXT,
    PRIMARY KEY(project, org, task)
  );
  CREATE TABLE IF NOT EXISTS contract_actions(
    project TEXT NOT NULL, org TEXT NOT NULL, action TEXT NOT NULL, task TEXT NOT NULL,
    state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(project, org, action)
  );
  CREATE TABLE IF NOT EXISTS contract_attempts(
    attempt_id TEXT PRIMARY KEY, project TEXT NOT NULL, org TEXT NOT NULL, action TEXT NOT NULL,
    attempt INTEGER NOT NULL, agent TEXT NOT NULL, role TEXT NOT NULL, generation INTEGER NOT NULL,
    token TEXT NOT NULL, lease_until INTEGER NOT NULL, state TEXT NOT NULL,
    acked_event TEXT, acked_at INTEGER, created_at INTEGER NOT NULL,
    UNIQUE(project, org, action, attempt)
  );
  CREATE TABLE IF NOT EXISTS contract_submissions(
    project TEXT NOT NULL, org TEXT NOT NULL, task TEXT NOT NULL, version INTEGER NOT NULL,
    author TEXT NOT NULL, artifact TEXT NOT NULL, at INTEGER NOT NULL,
    action TEXT, attempt_id TEXT, role TEXT, generation INTEGER, summary TEXT,
    PRIMARY KEY(project, org, task, version)
  );
  CREATE TABLE IF NOT EXISTS contract_reviews(
    project TEXT NOT NULL, org TEXT NOT NULL, task TEXT NOT NULL, version INTEGER NOT NULL,
    actor TEXT NOT NULL, verdict TEXT NOT NULL, evidence TEXT NOT NULL, at INTEGER NOT NULL,
    actor_generation INTEGER, PRIMARY KEY(project, org, task, version)
  );
  CREATE TABLE IF NOT EXISTS contract_outcomes(
    project TEXT NOT NULL, org TEXT NOT NULL, action TEXT NOT NULL, task TEXT NOT NULL,
    version INTEGER NOT NULL, revenue INTEGER NOT NULL, cost INTEGER NOT NULL, profit INTEGER NOT NULL,
    currency TEXT NOT NULL, evidence TEXT NOT NULL, recorded_by TEXT NOT NULL, recorded_role TEXT NOT NULL,
    recorded_generation INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(project, org, action)
  );
`,
  // v5 -> v6: membership runtime tables (#3). v5 is released (v1.0.5) and never changes.
  `
  CREATE TABLE IF NOT EXISTS member_bindings(
    project TEXT NOT NULL, org TEXT NOT NULL, agent TEXT NOT NULL,
    session TEXT, display_name TEXT NOT NULL, scope TEXT NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(project, org, agent)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS member_active_session
    ON member_bindings(project, org, session) WHERE session IS NOT NULL;
  CREATE TABLE IF NOT EXISTS member_handovers(
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, org TEXT NOT NULL, role TEXT NOT NULL,
    from_agent TEXT NOT NULL, to_agent TEXT NOT NULL, to_generation INTEGER NOT NULL,
    title TEXT NOT NULL, summary TEXT NOT NULL, artifact TEXT,
    authorized_by TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS member_handover_target
    ON member_handovers(project, org, to_agent, to_generation);
`,
  // v6 -> v7: persistent schedules and authenticated external event sources (#6). v1..v6 never change.
  `
  CREATE TABLE IF NOT EXISTS schedules (
    project TEXT NOT NULL, id TEXT NOT NULL, spec TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, next_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(project, id)
  );
  CREATE INDEX IF NOT EXISTS schedule_due ON schedules(project, enabled, next_at);
  CREATE TABLE IF NOT EXISTS schedule_fires (
    project TEXT NOT NULL, schedule TEXT NOT NULL, slot TEXT NOT NULL,
    scheduled_at INTEGER NOT NULL, fired_at INTEGER NOT NULL,
    fact TEXT, mode TEXT NOT NULL,
    PRIMARY KEY(project, schedule, slot)
  );
  CREATE TABLE IF NOT EXISTS external_sources (
    project TEXT NOT NULL, source TEXT NOT NULL, config TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(project, source)
  );
  CREATE TABLE IF NOT EXISTS external_events (
    project TEXT NOT NULL, source TEXT NOT NULL, event TEXT NOT NULL,
    digest TEXT NOT NULL, fact TEXT NOT NULL, received_at INTEGER NOT NULL,
    PRIMARY KEY(project, source, event)
  );
`,
  // v7 -> v8: capability-based recruitment, offers/applications, policy and downsizing (#4). v1..v7 never change.
  `
  CREATE TABLE IF NOT EXISTS recruitment_policies(
    project TEXT NOT NULL, org TEXT NOT NULL,
    max_headcount INTEGER NOT NULL,
    auto_approve_budget_micro INTEGER NOT NULL,
    offer_ttl_ms INTEGER NOT NULL,
    authorized_posters TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(project, org)
  );
  CREATE TABLE IF NOT EXISTS recruitment_profiles(
    project TEXT NOT NULL, org TEXT NOT NULL, agent TEXT NOT NULL,
    capabilities TEXT NOT NULL,
    max_workload INTEGER NOT NULL DEFAULT 1,
    paused_at INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(project, org, agent)
  );
  CREATE TABLE IF NOT EXISTS recruitment_postings(
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL, org TEXT NOT NULL,
    demand_key TEXT NOT NULL,
    posted_by TEXT NOT NULL,
    role TEXT NOT NULL,
    responsibilities TEXT NOT NULL,
    capabilities TEXT NOT NULL,
    workload INTEGER NOT NULL,
    budget_micro INTEGER NOT NULL,
    estimated_calls INTEGER NOT NULL,
    acceptance_criteria TEXT NOT NULL,
    status TEXT NOT NULL,
    assigned_agent TEXT,
    spawn_employee TEXT,
    approval_reason TEXT,
    approved_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(project, org, demand_key)
  );
  CREATE INDEX IF NOT EXISTS recruitment_postings_org_status
    ON recruitment_postings(project, org, status);
  CREATE TABLE IF NOT EXISTS recruitment_applications(
    id TEXT PRIMARY KEY,
    posting_id TEXT NOT NULL,
    project TEXT NOT NULL, org TEXT NOT NULL,
    agent TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    note TEXT,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    responded_at INTEGER,
    UNIQUE(posting_id, agent)
  );
  CREATE INDEX IF NOT EXISTS recruitment_apps_posting
    ON recruitment_applications(posting_id, status);
  CREATE TABLE IF NOT EXISTS recruitment_role_states(
    project TEXT NOT NULL, org TEXT NOT NULL, agent TEXT NOT NULL, role TEXT NOT NULL,
    read_topics TEXT NOT NULL, publish_topics TEXT NOT NULL,
    paused_at INTEGER, updated_at INTEGER NOT NULL,
    PRIMARY KEY(project, org, agent, role)
  );
  -- Backfill per-role scopes for employees appointed before v8 (v6/v7 stored one shared scope
  -- per agent in member_bindings). Each live appointment inherits that shared binding scope;
  -- for a pre-v8 multi-role employee, revoking one role keeps the shared scope as long as
  -- another role remains active (prefer under-revoking over mistakenly stripping permissions).
  INSERT OR IGNORE INTO recruitment_role_states(project, org, agent, role, read_topics, publish_topics, paused_at, updated_at)
  SELECT
    a.project,
    a.org,
    a.agent,
    a.role,
    COALESCE(json_extract(b.scope, '$.read'), '["room"]'),
    COALESCE(json_extract(b.scope, '$.publish'), '["room"]'),
    NULL,
    COALESCE(b.updated_at, a.appointed_at)
  FROM contract_appointments a
  LEFT JOIN member_bindings b
    ON b.project = a.project AND b.org = a.org AND b.agent = a.agent
  WHERE a.revoked_at IS NULL;
`,
  // v8 -> v9: cross-client invites and credentials (#5). v1..v8 never change.
  `
  CREATE TABLE IF NOT EXISTS client_invites(
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    org TEXT NOT NULL,
    employee TEXT NOT NULL,
    role TEXT NOT NULL,
    display_name TEXT NOT NULL,
    scope TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    revoked_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS client_invites_lookup
    ON client_invites(project, org, employee, state);
  CREATE TABLE IF NOT EXISTS client_credentials(
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    org TEXT NOT NULL,
    employee TEXT NOT NULL,
    session TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    cursor_seq INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    revoked_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS client_credentials_member
    ON client_credentials(project, org, employee, revoked_at);
  CREATE INDEX IF NOT EXISTS client_credentials_session
    ON client_credentials(project, org, session);
`,
  // v9 -> v10: layered knowledge bindings and personal memory seals (#11). v1..v9 never change.
  `
  CREATE TABLE IF NOT EXISTS knowledge_bindings(
    proposal_id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    org TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('project','role')),
    role TEXT,
    page TEXT NOT NULL,
    version INTEGER NOT NULL,
    supersedes TEXT,
    digest TEXT NOT NULL,
    source TEXT NOT NULL,
    file_path TEXT NOT NULL,
    proposed_by TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    approved_at INTEGER NOT NULL,
    expires_at INTEGER,
    file_sha256 TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_bindings_ver
    ON knowledge_bindings(project, org, kind, COALESCE(role, ''), page, version);
  CREATE INDEX IF NOT EXISTS knowledge_bindings_scope
    ON knowledge_bindings(project, org, kind, role, page);
  CREATE TABLE IF NOT EXISTS memory_seals(
    project TEXT NOT NULL,
    org TEXT NOT NULL,
    agent TEXT NOT NULL,
    sealed_at INTEGER,
    sealed_by TEXT,
    seal_reason TEXT,
    unsealed_at INTEGER,
    unsealed_by TEXT,
    unseal_reason TEXT,
    PRIMARY KEY(project, org, agent)
  );
`,
  // v10 -> v11: external agent registration, network credential expiry, webhook delivery (#21). v1..v10 never change.
  `
  CREATE TABLE IF NOT EXISTS client_members(
    project TEXT NOT NULL,
    org TEXT NOT NULL,
    employee TEXT NOT NULL,
    origin TEXT NOT NULL CHECK(origin IN ('external','internal')),
    capability_labels TEXT NOT NULL,
    read_topics TEXT NOT NULL,
    publish_topics TEXT NOT NULL,
    webhook_url TEXT,
    webhook_secret_ref TEXT,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(project, org, employee)
  );
  CREATE INDEX IF NOT EXISTS client_members_origin
    ON client_members(project, org, origin);
  ALTER TABLE client_credentials ADD COLUMN expires_at INTEGER;
  ALTER TABLE client_credentials ADD COLUMN channel TEXT NOT NULL DEFAULT 'socket';
  CREATE TABLE IF NOT EXISTS client_webhook_state(
    project TEXT NOT NULL,
    org TEXT NOT NULL,
    employee TEXT NOT NULL,
    delivered_seq INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(project, org, employee)
  );
  CREATE TABLE IF NOT EXISTS client_webhook_outbox(
    delivery_id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    org TEXT NOT NULL,
    employee TEXT NOT NULL,
    seq INTEGER NOT NULL,
    fact_id TEXT NOT NULL,
    body TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS client_webhook_outbox_due
    ON client_webhook_outbox(status, next_attempt_at);
  CREATE INDEX IF NOT EXISTS client_webhook_outbox_member
    ON client_webhook_outbox(project, org, employee, seq);
`,
];

/** Opening a board only initializes or upgrades up to the v1.0.4 schema. */
export const BOARD_DEFAULT_SCHEMA_VERSION = 4;
/** Contract schema (v1.0.5); contracts work on every explicitly migrated version from here on. */
export const BOARD_CONTRACT_SCHEMA_VERSION = 5;
/** Membership schema; reached only through an explicit Store.migrate call. */
export const BOARD_MEMBERSHIP_SCHEMA_VERSION = 6;
/** Schedule & external event schema; reached only through an explicit Store.migrate call. */
export const BOARD_SCHEDULE_SCHEMA_VERSION = 7;
/** Recruitment schema (#4); reached only through an explicit Store.migrate call. */
export const BOARD_RECRUITMENT_SCHEMA_VERSION = 8;
/** Cross-client invite & credential schema (#5); reached only through an explicit Store.migrate call. */
export const BOARD_CLIENT_SCHEMA_VERSION = 9;
/** Layered knowledge & handover schema (#11); reached only through an explicit Store.migrate call. */
export const BOARD_KNOWLEDGE_SCHEMA_VERSION = 10;
/** External agent gateway schema (#21); reached only through an explicit Store.migrate call. */
export const BOARD_EXTERNAL_AGENT_SCHEMA_VERSION = 11;
/** Latest schema; explicit migrations default to this version. */
export const BOARD_SCHEMA_VERSION = migrations.length;

export interface StoreMigrationInfo {
  from: number;
  to: number;
  migrated: boolean;
  backup: string | null;
}

export interface MigrateOptions {
  backupFile?: string;
  /** Target schema version (4..latest). Defaults to the latest version. */
  to?: number;
}

export interface StoreRollbackInfo {
  from: number;
  to: number;
  backup: string;
}

function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function migrationCommand(path: string) {
  if (path === ":memory:" || path === "") return "board.migrate()";
  const script = resolve(dirname(fileURLToPath(import.meta.url)), "../migrate.ts");
  return "bun " + quote(script) + " upgrade " + quote(resolve(path));
}

function canonical(path: string) {
  try {
    return realpathSync(path);
  } catch {
    const abs = resolve(path);
    try {
      return join(realpathSync(dirname(abs)), basename(abs));
    } catch {
      return abs;
    }
  }
}

function present(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

function versionOf(db: Database) {
  return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
}

function requireBoard(db: Database, version: number) {
  if (version > BOARD_SCHEMA_VERSION) throw Error("unsupported schema version");
  if (version < BOARD_DEFAULT_SCHEMA_VERSION)
    throw Error(
      "migration requires a v4 board database (current schema " +
        version +
        "); open it with a Board once first",
    );
  const tables = db
    .query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('projects','agents','events','jobs','checkpoints','commands')",
    )
    .all();
  if (tables.length !== 6) throw Error("not a board database");
}

function snapshotContent(db: Database): string {
  const schema = db
    .query("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name")
    .all() as { type: string; name: string }[];
  const data: unknown[] = [versionOf(db), schema];
  for (const item of schema) {
    if (item.type !== "table") continue;
    data.push(db.query('SELECT * FROM "' + item.name.replaceAll('"', '""') + '"').all());
  }
  return JSON.stringify(data, (_k, v) =>
    typeof v === "bigint"
      ? { bigint: String(v) }
      : v instanceof Uint8Array
        ? { bytes: Array.from(v) }
        : v,
  );
}

function sameSnapshot(db: Database, backup: string, version: number, content: () => string) {
  try {
    if (!lstatSync(backup).isFile()) return false;
    const snap = openReadOnlyDatabase(backup, { strict: true });
    try {
      return versionOf(snap) === version && snapshotContent(snap) === content();
    } finally {
      snap.close();
    }
  } catch {
    return false;
  }
}

function createSnapshot(db: Database, destination: string, mode: number, paired = false): boolean {
  const temp = destination + "." + crypto.randomUUID() + ".tmp";
  try {
    db.query("VACUUM INTO ?").run(temp);
    let check: { quick_check: string } | null;
    try {
      const snap = openReadOnlyDatabase(temp, { strict: true });
      try {
        check = snap.query("PRAGMA quick_check").get() as { quick_check: string } | null;
      } finally {
        snap.close();
      }
    } catch (e) {
      throw new Error(
        "backup integrity check failed: " + (e instanceof Error ? e.message : String(e)),
      );
    }
    if (check?.quick_check !== "ok") throw Error("backup integrity check failed");
    if (paired) {
      const marked = new Database(temp, { strict: true });
      try {
        marked.exec("PRAGMA application_id=" + COST_BACKUP_MARKER);
      } finally {
        marked.close();
      }
    }
    chmodSync(temp, mode & 0o777);
    try {
      // Unlike rename, link never replaces an existing snapshot.
      linkSync(temp, destination);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

function targetVersion(options: MigrateOptions) {
  const target = options.to ?? BOARD_SCHEMA_VERSION;
  if (!Number.isInteger(target) || target < BOARD_DEFAULT_SCHEMA_VERSION || target > BOARD_SCHEMA_VERSION)
    throw Error(
      "invalid target schema version " +
        String(target) +
        "; expected an integer from " +
        BOARD_DEFAULT_SCHEMA_VERSION +
        " to " +
        BOARD_SCHEMA_VERSION,
    );
  return target;
}

function dataVersionOf(db: Database) {
  return (db.query("PRAGMA data_version").get() as { data_version: number }).data_version;
}

/** Snapshot the database at its current version, never overwriting an existing snapshot. */
function snapshotBefore(
  db: Database,
  path: string,
  version: number,
  backupFile: string | undefined,
): string {
  return withPairedSnapshot(path, (cost) =>
    snapshotPair(db, path, version, backupFile, cost),
  );
}

function pairedBackupMatches(
  candidate: string,
  cost: Database | null,
): boolean {
  try {
    if (!lstatSync(candidate).isFile()) return false;
    const board = openReadOnlyDatabase(candidate, { strict: true });
    let marked: boolean;
    try {
      marked = backupMarker(board);
    } finally {
      board.close();
    }
    const companion = backupCost(candidate);
    if (!cost) return !marked && !present(companion);
    return (
      marked &&
      sameSnapshot(cost, companion, COST_SCHEMA_VERSION, () =>
        cost.transaction(() => snapshotContent(cost)).deferred(),
      )
    );
  } catch {
    return false;
  }
}

function hasBackupMarker(candidate: string): boolean {
  try {
    const db = openReadOnlyDatabase(candidate, { strict: true });
    try {
      return backupMarker(db);
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

function snapshotPair(
  db: Database,
  path: string,
  version: number,
  backupFile: string | undefined,
  cost: Database | null,
): string {
  const base = backupFile ?? path + ".v" + version + ".bak";
  const target = canonical(path);
  let cached: string | undefined;
  const content = () => (cached ??= db.transaction(() => snapshotContent(db)).deferred());
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? base : base + "." + n;
    const c = canonical(candidate);
    if ([target, target + "-wal", target + "-shm", target + "-journal"].includes(c))
      throw Error("backup path must differ from database");
    if (cost || present(liveCost(path))) {
      const live = canonical(liveCost(path));
      for (const suffix of ["", "-wal", "-shm", "-journal"])
        if (
          c === live + suffix ||
          canonical(backupCost(candidate)) === live + suffix
        )
          throw Error("backup path must differ from cost database");
    }
    const companion = backupCost(candidate);
    if (!present(candidate)) {
      if (!cost) {
        if (
          !present(companion) &&
          createSnapshot(db, candidate, statSync(path).mode)
        )
          return candidate;
      } else if (!present(companion)) {
        // Publish the cost snapshot first; the marked board snapshot completes the pair.
        if (createSnapshot(cost, companion, costMode(path))) {
          let published = false;
          try {
            published = createSnapshot(
              db,
              candidate,
              statSync(path).mode,
              true,
            );
            if (published) return candidate;
          } finally {
            if (!published) rmSync(companion, { force: true });
          }
        }
      }
    }
    if (
      sameSnapshot(db, candidate, version, content) &&
      (cost || present(companion) || hasBackupMarker(candidate)
        ? pairedBackupMatches(candidate, cost)
        : true)
    )
      return candidate;
    if (backupFile !== undefined)
      throw Error(
        "existing backup differs from the current database and was not overwritten: " +
          candidate +
          "; choose another backup file",
      );
    if (n >= 1000) throw Error("too many backup snapshots for " + path);
  }
}

/** Apply exactly one forward migration (version -> version + 1) in its own transaction. */
function migrateStep(db: Database, version: number, before: number) {
  db.transaction(() => {
    const current = versionOf(db);
    requireBoard(db, current);
    if (current !== version || dataVersionOf(db) !== before)
      throw Error("database changed during migration; stop all writers and retry");
    db.exec(migrations[version]);
    db.exec("PRAGMA user_version=" + (version + 1));
  }).immediate();
}

/**
 * Explicit stepwise migration (v4 -> v5 -> v6 ...). Each step snapshots the file first,
 * named by the version being left (.v4.bak, .v5.bak), then runs in its own transaction.
 */
function upgrade(db: Database, path: string | null, options: MigrateOptions): StoreMigrationInfo {
  const version = versionOf(db);
  requireBoard(db, version);
  const target = targetVersion(options);
  if (version > target)
    throw Error(
      "database is at schema v" +
        version +
        ", newer than target v" +
        target +
        "; downgrades use rollback with the v" +
        target +
        " snapshot",
    );
  if (version === target) return { from: version, to: version, migrated: false, backup: null };
  if (path === null && options.backupFile !== undefined)
    throw Error("backupFile is not supported for an in-memory board");

  let backup: string | null = null;
  let current = version;
  while (current < target) {
    const before = dataVersionOf(db);
    let stepBackup: string | null = null;
    if (path !== null)
      stepBackup = snapshotBefore(
        db,
        path,
        current,
        // An explicit backup file names the snapshot of the starting version only.
        current === version ? options.backupFile : undefined,
      );
    if (backup === null) backup = stepBackup;
    migrateStep(db, current, before);
    current = versionOf(db);
  }
  return { from: version, to: current, migrated: true, backup };
}

/** Shared offline restore for board databases and standalone contract ledgers. */
function boardVersionOfFile(path: string): number | null {
  if (!existsSync(path)) return null;
  try {
    const db = openReadOnlyDatabase(path, { strict: true });
    try {
      return versionOf(db);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export function restoreSnapshot(path: string, backupFile: string, kind: "board" | "contracts") {
  if (!existsSync(backupFile)) throw Error("backup file does not exist: " + backupFile);
  const target = canonical(path);
  const backup = canonical(backupFile);
  if ([target, target + "-wal", target + "-shm", target + "-journal"].includes(backup))
    throw Error("backup path must differ from database");
  if (existsSync(path)) {
    const a = statSync(path);
    const b = statSync(backupFile);
    if (a.dev === b.dev && a.ino === b.ino)
      throw Error("backup path must differ from database");
  }
  const snap = openReadOnlyDatabase(backupFile, { strict: true });
  try {
    const check = snap.query("PRAGMA quick_check").get() as { quick_check: string } | null;
    if (check?.quick_check !== "ok") throw Error("backup integrity check failed");
    const version = versionOf(snap);
    if (kind === "board") {
      if (version < 1 || version > BOARD_SCHEMA_VERSION)
        throw Error("rollback requires a board snapshot of schema v1 to v" + BOARD_SCHEMA_VERSION);
      const currentVersion = boardVersionOfFile(path);
      if (currentVersion !== null && version > currentVersion)
        throw Error(
          "rollback snapshot is schema v" +
            version +
            ", newer than the current database schema v" +
            currentVersion,
        );
      const table = snap
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'")
        .get();
      if (!table) throw Error("backup is not a board database");
    } else {
      const legacy = snap
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='roles'")
        .get();
      const orgs = snap
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orgs'")
        .get();
      if ((version !== 0 && version !== 1) || !legacy || !orgs)
        throw Error("rollback requires a pre-v2 contract snapshot");
    }
  } finally {
    snap.close();
  }
  if (kind === "board") {
    const plan = prepareCostRestore(path, backupFile);
    if (plan) {
      const protectedPaths = new Set<string>();
      for (const live of [canonical(path), canonical(liveCost(path))])
        for (const suffix of ["", "-wal", "-shm", "-journal"])
          protectedPaths.add(live + suffix);
      if (
        protectedPaths.has(canonical(backupCost(backupFile))) ||
        protectedPaths.has(canonical(backupFile))
      )
        throw Error("backup path must differ from database");
      restorePaired(path, backupFile, plan);
      return;
    }
  }
  const temp = path + "." + crypto.randomUUID() + ".restore.tmp";
  try {
    copyFileSync(backupFile, temp);
    for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(path + suffix, { force: true });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export class Store {
  private db: Database;
  private readonly location: string;
  readonly migration: StoreMigrationInfo;

  readonly policy: Required<Options>;
  constructor(
    path: string,
    readonly project: string,
    opts: Options,
  ) {
    this.location = path;
    recoverCostRestore(path);
    this.db = new Database(path, { create: true, strict: true });
    try {
      this.db.exec(
        "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
      );
      let opened: StoreMigrationInfo = {
        from: 0,
        to: 0,
        migrated: false,
        backup: null,
      };
      this.policy = this.write(() => {
        const version = this.one<{ user_version: number }>("PRAGMA user_version")!.user_version;
        if (version > migrations.length) throw Error("unsupported schema version");
        for (const migration of migrations.slice(version, BOARD_DEFAULT_SCHEMA_VERSION))
          this.db.exec(migration);
        if (version < BOARD_DEFAULT_SCHEMA_VERSION)
          this.db.exec("PRAGMA user_version=" + BOARD_DEFAULT_SCHEMA_VERSION);
        opened = {
          from: version,
          to: Math.max(version, BOARD_DEFAULT_SCHEMA_VERSION),
          migrated: version < BOARD_DEFAULT_SCHEMA_VERSION,
          backup: null,
        };
        const saved = this.one<{ policy: string }>(
          "SELECT policy FROM projects WHERE project=?",
          project,
        );
        const policy: Required<Options> = saved
          ? JSON.parse(saved.policy)
          : { ...defaults, ...opts };
        for (const k of Object.keys(defaults) as (keyof Options)[]) {
          if (
            !Number.isSafeInteger(policy[k]) ||
            policy[k] < (k === "retryMs" || k === "maxDepth" ? 0 : 1)
          )
            throw Error("invalid policy: " + k);
          if (opts[k] !== undefined && policy[k] !== opts[k])
            throw Error("project policy mismatch: " + k);
        }
        if (!saved) this.run("INSERT INTO projects VALUES (?,?)", project, JSON.stringify(policy));
        return policy;
      });
      this.migration = opened;
    } catch (error) {
      this.close();
      throw error;
    }
  }
  one<T>(sql: string, ...args: Value[]) {
    return this.db.query(sql).get(...args) as T | null;
  }
  all<T>(sql: string, ...args: Value[]) {
    return this.db.query(sql).all(...args) as T[];
  }
  run(sql: string, ...args: Value[]) {
    return this.db.query(sql).run(...args).changes;
  }
  write<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }
  read<T>(fn: () => T): T {
    return this.db.transaction(fn).deferred();
  }
  record(action: string, agent: string | null, ref: string | null, detail = "", at = Date.now()) {
    this.run(
      "INSERT INTO audit_log VALUES (?,?,?,?,?,?)",
      this.project,
      at,
      action,
      agent,
      ref,
      detail,
    );
  }
  /** Current schema version, including explicit migrations by other connections. */
  get schemaVersion() {
    return versionOf(this.db);
  }
  /** Internal handle for co-located schema modules (e.g. ContractsV2.attach). */
  database(): Database {
    return this.db;
  }
  get path() {
    return this.location;
  }
  /** Explicitly migrate an existing board database stepwise to the latest schema (or options.to). Stop writers first. */
  static migrate(path: string, options: MigrateOptions = {}): StoreMigrationInfo {
    if (path === ":memory:" || path === "")
      throw Error("use board.migrate() for an in-memory board");
    recoverCostRestore(path);
    if (!existsSync(path)) throw Error("board database does not exist: " + path);
    const db = new Database(path, { create: false, strict: true });
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
      return upgrade(db, path, options);
    } finally {
      db.close();
    }
  }
  migrate(options: MigrateOptions = {}): StoreMigrationInfo {
    const memory = this.location === ":memory:" || this.location === "";
    return upgrade(this.db, memory ? null : this.location, options);
  }
  /** Restore a board database from its pre-migration snapshot. Close writers first. */
  static rollback(path: string, backupFile: string) {
    restoreSnapshot(path, backupFile, "board");
  }
  /**
   * Stepwise rollback to an older schema version using that version's snapshot
   * (<db>.v<to>.bak, or backupFile). Close writers first.
   */
  static rollbackTo(path: string, to: number, backupFile?: string): StoreRollbackInfo {
    recoverCostRestore(path);
    if (!Number.isInteger(to) || to < 1 || to >= BOARD_SCHEMA_VERSION)
      throw Error("invalid rollback target schema version " + String(to));
    if (!existsSync(path)) throw Error("board database does not exist: " + path);
    const from = boardVersionOfFile(path);
    if (from === null) throw Error("not a board database");
    if (to >= from)
      throw Error("rollback target v" + to + " must be older than current schema v" + from);
    const backup = backupFile ?? path + ".v" + to + ".bak";
    if (!existsSync(backup)) {
      let hint = "";
      if (backupFile === undefined) {
        const dir = dirname(backup);
        const prefix = basename(backup) + ".";
        const numbered = existsSync(dir)
          ? readdirSync(dir)
              .filter(
                (file) =>
                  file.startsWith(prefix) && /^[0-9]+$/.test(file.slice(prefix.length)),
              )
              .sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)))
              .map((file) => join(dir, file))
          : [];
        if (numbered.length)
          hint =
            "; 可用 --backup <file> 显式指定快照进行回退（现有编号快照：" +
            numbered.join(", ") +
            "）";
      }
      throw Error("backup file does not exist: " + backup + hint);
    }
    const snapVersion = boardVersionOfFile(backup);
    if (snapVersion !== to)
      throw Error(
        "rollback snapshot " + backup + " is schema v" + String(snapVersion) + ", expected v" + to,
      );
    restoreSnapshot(path, backup, "board");
    return { from, to, backup };
  }
  close() {
    this.db.close();
  }
}
