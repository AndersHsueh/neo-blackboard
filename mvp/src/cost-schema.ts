import { openReadOnlyDatabase } from "./sqlite-readonly";
import { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";

export const COST_SCHEMA_VERSION = 2;
/** Written only into a board backup whose matching cost snapshot is <backup>.cost. */
export const COST_BACKUP_MARKER = 0x4e424331;

export class CostStoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(code + ": " + message);
    this.name = "CostStoreError";
  }
}

export const costSchema = `
CREATE TABLE cost_policy (
  project TEXT PRIMARY KEY, policy TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE cost_account (
  project TEXT PRIMARY KEY, principal_cents INTEGER NOT NULL,
  fee_limit_micro INTEGER NOT NULL, call_limit INTEGER NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0, alerted INTEGER NOT NULL DEFAULT 0,
  pause_reason TEXT
);
CREATE TABLE cost_entries (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, job TEXT, agent TEXT NOT NULL,
  workflow TEXT, kind TEXT NOT NULL, attempt INTEGER NOT NULL,
  provider TEXT NOT NULL, model TEXT NOT NULL, params TEXT NOT NULL,
  reserved_micro INTEGER NOT NULL, state TEXT NOT NULL,
  actual_micro INTEGER, receipt TEXT,
  created_at INTEGER NOT NULL, settled_at INTEGER
);
CREATE INDEX cost_entries_project ON cost_entries(project,state);
CREATE TABLE cost_claims (
  project TEXT NOT NULL, job TEXT NOT NULL, attempt INTEGER NOT NULL,
  entry TEXT NOT NULL UNIQUE, PRIMARY KEY(project,job,attempt)
);
CREATE TABLE cost_advisor_claims (
  project TEXT NOT NULL, job TEXT NOT NULL, attempt INTEGER NOT NULL,
  entry TEXT NOT NULL UNIQUE, PRIMARY KEY(project,job,attempt)
);
CREATE TABLE cost_alert_state (
  project TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(project,kind)
);
CREATE TABLE cost_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
  at INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL
);
CREATE TABLE cost_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
  at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL
);
`;

const normalizeSql = (sql: string) =>
  sql.replace(/\s+/g, " ").trim().replace(/;$/, "");
const expectedObjects = new Map<string, string>();
for (const statement of costSchema.split(";")) {
  const sql = normalizeSql(statement);
  const m = sql.match(/^CREATE (?:TABLE|INDEX) (\w+)/);
  if (m) expectedObjects.set(m[1], sql);
}

const columnCache = new Map<string, string[]>();
function expectedColumns(table: string): string[] {
  if (columnCache.size === 0) {
    const reference = new Database(":memory:");
    try {
      reference.exec(costSchema);
      for (const [name, sql] of expectedObjects) {
        if (sql.startsWith("CREATE TABLE "))
          columnCache.set(
            name,
            (reference.query('PRAGMA table_info("' + name + '")').all() as { name: string }[]).map(
              (c) => c.name,
            ),
          );
      }
    } finally {
      reference.close();
    }
  }
  return columnCache.get(table) ?? [];
}

export function existsCostFile(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

/** Validate without creating, migrating or changing journal mode. */
export function checkCostDatabase(db: Database): void {
  let version: number;
  let objects: { name: string; sql: string | null }[];
  try {
    version = (
      db.query("PRAGMA user_version").get() as { user_version: number }
    ).user_version;
    objects = db
      .query(
        "SELECT name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string; sql: string | null }[];
  } catch (e) {
    throw new CostStoreError(
      "COST_DB_INVALID",
      "cannot read cost database: " +
        (e instanceof Error ? e.message : String(e)),
    );
  }
  if (version !== COST_SCHEMA_VERSION)
    throw new CostStoreError(
      "COST_SCHEMA_VERSION_MISMATCH",
      "cost database schema version " +
        version +
        " is not supported; expected " +
        COST_SCHEMA_VERSION +
        "; refusing implicit initialization or migration",
    );
  for (const [table, sql] of expectedObjects) {
    if (!sql.startsWith("CREATE TABLE ")) continue;
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
      throw new CostStoreError("COST_SCHEMA_TABLE_MISSING", "cost database is missing table " + table);
    const columns = new Set(
      (db.query('PRAGMA table_info("' + table + '")').all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    for (const column of expectedColumns(table)) {
      if (!columns.has(column))
        throw new CostStoreError(
          "COST_SCHEMA_COLUMN_MISSING",
          "cost database table " + table + " is missing column " + column,
        );
    }
  }
  const actual = new Map(
    objects.map((o) => [o.name, normalizeSql(o.sql ?? "")]),
  );
  if (
    actual.size !== expectedObjects.size ||
    [...expectedObjects].some(([k, sql]) => actual.get(k) !== sql)
  )
    throw new CostStoreError(
      "COST_DB_INVALID",
      "cost database schema does not match version " + COST_SCHEMA_VERSION,
    );
}

export function openCheckedCost(path: string, readonly = false): Database {
  if (!existsCostFile(path))
    throw new CostStoreError(
      "COST_DB_NOT_INITIALIZED",
      "cost database does not exist: " +
        path +
        "; initialize it explicitly with CostLedger.create",
    );
  if (!lstatSync(path).isFile())
    throw new CostStoreError(
      "COST_DB_INVALID",
      "cost database is not a regular file: " + path,
    );
  let db: Database;
  try {
    db = readonly
      ? openReadOnlyDatabase(path, { strict: true })
      : new Database(path, { create: false, strict: true });
  } catch (e) {
    throw new CostStoreError(
      "COST_DB_INVALID",
      "cannot open cost database: " +
        (e instanceof Error ? e.message : String(e)),
    );
  }
  try {
    db.exec("PRAGMA busy_timeout=5000");
    checkCostDatabase(db);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
