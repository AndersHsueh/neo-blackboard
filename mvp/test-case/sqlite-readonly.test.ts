import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";

// Regression for #2 on macOS: Apple's system SQLite cannot open a WAL-mode database
// read-only when its -wal/-shm sidecars are missing (as after copyFileSync), and fails
// with "unable to open database file". Linux uses upstream SQLite, which creates the
// sidecars, so these cases pass on Linux both before and after the fix; they pin the
// open semantics that the macOS fallback must preserve.

function walDatabase(path: string, version: number) {
  const db = new Database(path, { create: true });
  db.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1); PRAGMA user_version=" + version,
  );
  db.close();
}

test("read-only open reads a WAL-mode copy that has no -wal/-shm sidecars and never creates a missing file", () => {
  const dir = mkdtempSync(join(tmpdir(), "sqlite-readonly-copy-"));
  try {
    const src = join(dir, "src.sqlite");
    walDatabase(src, 4);
    const copy = join(dir, "copy board.sqlite");
    copyFileSync(src, copy);
    expect(existsSync(copy + "-wal")).toBe(false);
    expect(existsSync(copy + "-shm")).toBe(false);
    const before = readFileSync(copy);

    const db = openReadOnlyDatabase(copy, { strict: true });
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 4 });
      expect(db.query("SELECT x FROM t").all()).toEqual([{ x: 1 }]);
      expect(() => db.exec("INSERT INTO t VALUES (2)")).toThrow();
      expect(() => db.exec("PRAGMA user_version=9")).toThrow();
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 4 });
    } finally {
      db.close();
    }
    expect(readFileSync(copy).equals(before)).toBe(true);

    const missing = join(dir, "missing.sqlite");
    expect(() => openReadOnlyDatabase(missing, { strict: true })).toThrow("unable to open database file");
    expect(existsSync(missing)).toBe(false);
    expect(readdirSync(dir).filter((f) => f.startsWith("missing"))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migrate.ts status (child process) reads a WAL-mode copy that has no sidecars", () => {
  const dir = mkdtempSync(join(tmpdir(), "sqlite-readonly-status-"));
  try {
    const src = join(dir, "src.sqlite");
    walDatabase(src, 4);
    const copy = join(dir, "copy.sqlite");
    copyFileSync(src, copy);
    const p = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../migrate.ts"), "status", copy], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(p.stderr.toString()).toBe("");
    expect(p.exitCode).toBe(0);
    expect(JSON.parse(p.stdout.toString()).schemaVersion).toBe(4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
