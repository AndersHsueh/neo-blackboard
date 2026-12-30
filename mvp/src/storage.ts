import { Database, type SQLQueryBindings as Value } from "bun:sqlite";
import { copyFileSync, existsSync, rmSync } from "node:fs";

export interface Options {
  leaseMs?: number;
  maxAttempts?: number;
  retryMs?: number;
  maxDepth?: number;
  maxEvents?: number;
  /** Optional snapshot path when upgrading an existing board database. */
  backupFile?: string;
}
type PolicyKey = "leaseMs" | "maxAttempts" | "retryMs" | "maxDepth" | "maxEvents";
export type PolicyOptions = Record<PolicyKey, number>;

export interface StoreMigrationInfo {
  from: number;
  to: number;
  migrated: boolean;
  backup: string | null;
}

const defaults: PolicyOptions = {
  leaseMs: 30_000,
  maxAttempts: 3,
  retryMs: 200,
  maxDepth: 16,
  maxEvents: 128,
};

// A schema change gets its own forward migration. Never silently open a newer file.
const migrations = [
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
];

export const BOARD_SCHEMA_VERSION = migrations.length;

export class Store {
  private db: Database;
  readonly policy: PolicyOptions;
  readonly schemaVersion = migrations.length;
  readonly migration: StoreMigrationInfo;
  constructor(
    path: string,
    readonly project: string,
    opts: Options,
  ) {
    this.db = new Database(path, { create: true, strict: true });
    try {
      this.db.exec(
        "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
      );
      const preVersion = this.one<{ user_version: number }>("PRAGMA user_version")!.user_version;
      if (preVersion > migrations.length) throw Error("unsupported schema version");
      let backup: string | null = null;
      if (preVersion > 0 && preVersion < migrations.length && path !== ":memory:") {
        backup = opts.backupFile ?? path + ".v" + preVersion + ".bak";
        if (!existsSync(backup)) {
          this.db.query("VACUUM INTO ?").run(backup);
        }
      }
      let from = preVersion;
      this.policy = this.write(() => {
        const version = this.one<{ user_version: number }>("PRAGMA user_version")!.user_version;
        from = version;
        if (version > migrations.length) throw Error("unsupported schema version");
        for (const migration of migrations.slice(version)) this.db.exec(migration);
        if (version < migrations.length) this.db.exec("PRAGMA user_version=" + migrations.length);
        const saved = this.one<{ policy: string }>(
          "SELECT policy FROM projects WHERE project=?",
          project,
        );
        const policy: PolicyOptions = saved
          ? JSON.parse(saved.policy)
          : {
              leaseMs: opts.leaseMs ?? defaults.leaseMs,
              maxAttempts: opts.maxAttempts ?? defaults.maxAttempts,
              retryMs: opts.retryMs ?? defaults.retryMs,
              maxDepth: opts.maxDepth ?? defaults.maxDepth,
              maxEvents: opts.maxEvents ?? defaults.maxEvents,
            };
        for (const k of Object.keys(defaults) as PolicyKey[]) {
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
      this.migration = {
        from,
        to: migrations.length,
        migrated: from < migrations.length,
        backup: from > 0 && from < migrations.length ? backup : null,
      };
    } catch (error) {
      this.close();
      throw error;
    }
  }
  /** Internal handle for co-located schema modules (e.g. ContractsV2.attach). */
  database(): Database {
    return this.db;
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
  /** Restore a board database from its pre-migration snapshot. Close writers first. */
  static rollback(path: string, backupFile: string) {
    if (!existsSync(backupFile)) throw Error("backup file does not exist: " + backupFile);
    copyFileSync(backupFile, path);
    for (const suffix of ["-wal", "-shm"]) rmSync(path + suffix, { force: true });
  }
  close() {
    this.db.close();
  }
}
