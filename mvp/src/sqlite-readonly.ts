import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";

function isCantOpen(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code.startsWith("SQLITE_CANTOPEN")) return true;
  return error instanceof Error && error.message.includes("unable to open database file");
}

/**
 * Open an existing SQLite database for reading without changing its content.
 *
 * Normally this is a plain SQLITE_OPEN_READONLY connection. Apple's system SQLite
 * (used by Bun on macOS) refuses to create missing -wal/-shm files for a read-only
 * connection, so a WAL-mode database that was copied without its sidecars (for
 * example with copyFileSync) fails with SQLITE_CANTOPEN "unable to open database
 * file", even when the directory is writable. Upstream SQLite, as bundled by Bun
 * on Linux and shipped by Homebrew, creates the sidecars and succeeds.
 *
 * In that case fall back to a read-write connection that cannot create the file
 * (SQLITE_OPEN_READWRITE without CREATE), which lets SQLite create the sidecars,
 * and set PRAGMA query_only=ON. query_only makes SQLite reject ordinary writes
 * (INSERT/UPDATE/DELETE/DDL, and PRAGMA user_version), but it does not block every
 * write: PRAGMA journal_mode=DELETE still succeeds and rewrites the main file's
 * header, and PRAGMA query_only=OFF succeeds and lifts the restriction. The
 * fallback relies on callers only issuing reads.
 * If the fallback also fails (for example the directory is not writable), the
 * original read-only error is rethrown.
 */
export function openReadOnlyDatabase(path: string, options: { strict?: boolean } = {}): Database {
  const strict = options.strict === true;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true, strict });
    // SQLite may defer opening the pager until the first statement.
    db.query("PRAGMA schema_version").get();
    return db;
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {}
    }
    if (!isCantOpen(error) || path === "" || path === ":memory:") throw error;
    let regular = false;
    try {
      regular = existsSync(path) && statSync(path).isFile();
    } catch {
      regular = false;
    }
    if (!regular) throw error;
    let rw: Database | undefined;
    try {
      rw = new Database(path, { create: false, strict });
      rw.exec("PRAGMA query_only=ON");
      rw.query("PRAGMA schema_version").get();
      return rw;
    } catch {
      if (rw) {
        try {
          rw.close();
        } catch {}
      }
      throw error;
    }
  }
}
