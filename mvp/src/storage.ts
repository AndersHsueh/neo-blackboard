import { Database, type SQLQueryBindings as Value } from "bun:sqlite";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
];

/** Opening a board only initializes or upgrades up to the v1.0.4 schema. */
export const BOARD_DEFAULT_SCHEMA_VERSION = 4;
/** Contract schema; reached only through an explicit Store.migrate call. */
export const BOARD_SCHEMA_VERSION = migrations.length;

export interface StoreMigrationInfo {
  from: number;
  to: number;
  migrated: boolean;
  backup: string | null;
}

export interface MigrateOptions {
  backupFile?: string;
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
    const snap = new Database(backup, { readonly: true, strict: true });
    try {
      return versionOf(snap) === version && snapshotContent(snap) === content();
    } finally {
      snap.close();
    }
  } catch {
    return false;
  }
}

function createSnapshot(db: Database, destination: string, mode: number): boolean {
  const temp = destination + "." + crypto.randomUUID() + ".tmp";
  try {
    db.query("VACUUM INTO ?").run(temp);
    let check: { quick_check: string } | null;
    try {
      const snap = new Database(temp, { readonly: true, strict: true });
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

function upgrade(db: Database, path: string | null, options: MigrateOptions): StoreMigrationInfo {
  const version = versionOf(db);
  requireBoard(db, version);
  if (version === BOARD_SCHEMA_VERSION)
    return { from: version, to: version, migrated: false, backup: null };

  let backup: string | null = null;
  const dataVersion = () =>
    (db.query("PRAGMA data_version").get() as { data_version: number }).data_version;
  const before = dataVersion();

  if (path !== null) {
    const base = options.backupFile ?? path + ".v" + version + ".bak";
    const target = canonical(path);
    let cached: string | undefined;
    const content = () => (cached ??= db.transaction(() => snapshotContent(db)).deferred());
    for (let n = 0; ; n++) {
      const candidate = n === 0 ? base : base + "." + n;
      const c = canonical(candidate);
      if ([target, target + "-wal", target + "-shm", target + "-journal"].includes(c))
        throw Error("backup path must differ from database");
      if (!present(candidate) && createSnapshot(db, candidate, statSync(path).mode)) {
        backup = candidate;
        break;
      }
      if (sameSnapshot(db, candidate, version, content)) {
        backup = candidate;
        break;
      }
      if (options.backupFile !== undefined)
        throw Error(
          "existing backup differs from the current database and was not overwritten: " +
            candidate +
            "; choose another backup file",
        );
      if (n >= 1000) throw Error("too many backup snapshots for " + path);
    }
  } else if (options.backupFile !== undefined) {
    throw Error("backupFile is not supported for an in-memory board");
  }

  return db
    .transaction(() => {
      const current = versionOf(db);
      if (current === BOARD_SCHEMA_VERSION)
        return { from: current, to: current, migrated: false, backup: null };
      requireBoard(db, current);
      if (current !== version || dataVersion() !== before)
        throw Error("database changed during migration; stop all writers and retry");
      for (const migration of migrations.slice(current)) db.exec(migration);
      db.exec("PRAGMA user_version=" + BOARD_SCHEMA_VERSION);
      return {
        from: current,
        to: BOARD_SCHEMA_VERSION,
        migrated: true,
        backup,
      };
    })
    .immediate();
}

/** Shared offline restore for board databases and standalone contract ledgers. */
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
  const snap = new Database(backupFile, { readonly: true, strict: true });
  try {
    const check = snap.query("PRAGMA quick_check").get() as { quick_check: string } | null;
    if (check?.quick_check !== "ok") throw Error("backup integrity check failed");
    const version = versionOf(snap);
    if (kind === "board") {
      if (version < 1 || version > BOARD_DEFAULT_SCHEMA_VERSION)
        throw Error("rollback requires a pre-v5 board snapshot");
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
  record(action: string, agent: string | null, ref: string | null, detail = "") {
    this.run(
      "INSERT INTO audit_log VALUES (?,?,?,?,?,?)",
      this.project,
      Date.now(),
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
  /** Explicitly migrate an existing board database to schema v5. Stop writers first. */
  static migrate(path: string, options: MigrateOptions = {}): StoreMigrationInfo {
    if (path === ":memory:" || path === "")
      throw Error("use board.migrate() for an in-memory board");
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
  close() {
    this.db.close();
  }
}
