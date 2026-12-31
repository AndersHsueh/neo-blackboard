import { openReadOnlyDatabase } from "./sqlite-readonly";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  COST_BACKUP_MARKER,
  CostStoreError,
  existsCostFile as present,
  checkCostDatabase,
  openCheckedCost,
} from "./cost-schema";

const suffixes = ["", "-wal", "-shm", "-journal"];
export const liveCost = (board: string) => board + ".cost.sqlite";
export const backupCost = (boardBackup: string) => boardBackup + ".cost";

function copyRaw(from: string, to: string) {
  for (const suffix of suffixes) {
    rmSync(to + suffix, { force: true });
    if (present(from + suffix)) copyFileSync(from + suffix, to + suffix);
  }
}
function removeRaw(path: string) {
  for (const suffix of suffixes) rmSync(path + suffix, { force: true });
}

/** Hold both write locks while taking a consistent pair of snapshots. */
export function withPairedSnapshot<T>(
  path: string,
  fn: (cost: Database | null) => T,
): T {
  const costPath = liveCost(path);
  if (!present(costPath)) return fn(null);
  const board = new Database(path, { create: false, strict: true });
  let cost: Database | undefined;
  let reader: Database | undefined;
  try {
    board.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    cost = openCheckedCost(costPath);
    cost.exec("BEGIN IMMEDIATE");
    reader = openCheckedCost(costPath, true);
    return fn(reader);
  } finally {
    reader?.close();
    if (cost) {
      try {
        cost.exec("ROLLBACK");
      } finally {
        cost.close();
      }
    }
    try {
      board.exec("ROLLBACK");
    } finally {
      board.close();
    }
  }
}

export function backupMarker(db: Database): boolean {
  return (
    (db.query("PRAGMA application_id").get() as { application_id: number })
      .application_id === COST_BACKUP_MARKER
  );
}

type FileHashes = {
  db: string;
  wal: string | null;
  shm: string | null;
  journal: string | null;
};

interface Journal {
  format: "neo-blackboard/cost-restore";
  version: 1;
  id: string;
  target: string;
  hadBoard: boolean;
  hadCost: boolean;
  board: FileHashes | null;
  cost: FileHashes | null;
  checksum: string;
}

const journalFormat = "neo-blackboard/cost-restore";
const fileParts = [
  ["db", ""],
  ["wal", "-wal"],
  ["shm", "-shm"],
  ["journal", "-journal"],
] as const;

const journalPath = (path: string) => path + ".cost-restore";
const savedBoard = (path: string) => path + ".cost-restore-board";
const savedCost = (path: string) => path + ".cost-restore-cost";

function invalidRestore(message: string): never {
  throw new CostStoreError(
    "COST_RESTORE_INVALID",
    message + "; refusing restore recovery and leaving existing files unchanged",
  );
}

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

function requireRegular(path: string) {
  if (!present(path)) invalidRestore("restore file does not exist: " + path);
  if (!lstatSync(path).isFile()) invalidRestore("restore file is not a regular file: " + path);
}

function restoreTarget(path: string): string {
  const absolute = resolve(path);
  try {
    return join(realpathSync(dirname(absolute)), basename(absolute));
  } catch {
    return absolute;
  }
}

function snapshotHashes(path: string): FileHashes {
  requireRegular(path);
  const result = {} as Record<string, string | null>;
  for (const [key, suffix] of fileParts) {
    const file = path + suffix;
    if (!present(file)) {
      result[key] = null;
      continue;
    }
    requireRegular(file);
    result[key] = sha256(readFileSync(file));
  }
  return result as unknown as FileHashes;
}

function journalChecksum(journal: Omit<Journal, "checksum"> | Record<string, unknown>): string {
  const entries = Object.entries(journal)
    .filter(([key]) => key !== "checksum")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256(JSON.stringify(entries));
}

const isHash = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function validateSavedSnapshot(
  saved: string,
  had: boolean,
  hashes: FileHashes | null,
  kind: "board" | "cost",
) {
  if (!had) {
    if (hashes !== null) invalidRestore("inconsistent " + kind + " restore journal");
    for (const [, suffix] of fileParts)
      if (present(saved + suffix))
        invalidRestore("unexpected " + kind + " restore snapshot: " + saved + suffix);
    return;
  }
  if (hashes === null) invalidRestore("missing " + kind + " snapshot metadata");
  const actual = snapshotHashes(saved);
  for (const [key, suffix] of fileParts)
    if (actual[key] !== hashes[key])
      invalidRestore("restore snapshot does not match journal: " + saved + suffix);

  // Check a private copy so SQLite cannot alter the saved snapshot or its sidecars.
  const dir = mkdtempSync(join(tmpdir(), "board-restore-check-"));
  try {
    const copy = join(dir, "snapshot.sqlite");
    for (const [, suffix] of fileParts)
      if (present(saved + suffix)) copyFileSync(saved + suffix, copy + suffix);
    const checked = snapshotHashes(copy);
    for (const [key, suffix] of fileParts)
      if (checked[key] !== hashes[key])
        invalidRestore("restore snapshot changed during validation: " + saved + suffix);
    const header = readFileSync(copy).subarray(0, 16).toString("latin1");
    if (header !== "SQLite format 3" + String.fromCharCode(0))
      invalidRestore(kind + " restore snapshot is not a SQLite database");
    let db: Database | undefined;
    try {
      db = openReadOnlyDatabase(copy, { strict: true });
      const rows = db.query("PRAGMA integrity_check").all() as Record<string, unknown>[];
      if (
        rows.length !== 1 ||
        Object.values(rows[0]).length !== 1 ||
        Object.values(rows[0])[0] !== "ok"
      )
        invalidRestore(kind + " restore snapshot failed integrity_check");
      if (kind === "cost") checkCostDatabase(db);
      else if (
        !db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'")
          .get()
      )
        invalidRestore("board restore snapshot is not a board database");
    } catch (error) {
      if (error instanceof CostStoreError) throw error;
      invalidRestore(
        kind +
          " restore snapshot failed integrity_check: " +
          (error instanceof Error ? error.message : String(error)),
      );
    } finally {
      db?.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readRestoreJournal(path: string): Journal {
  const file = journalPath(path);
  requireRegular(file);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    invalidRestore("cannot read restore journal: " + file);
  }
  if (!isRecord(value)) invalidRestore("invalid restore journal: " + file);
  const keys = [
    "format",
    "version",
    "id",
    "target",
    "hadBoard",
    "hadCost",
    "board",
    "cost",
    "checksum",
  ];
  if (!exactKeys(value, keys))
    invalidRestore("incomplete or unknown restore journal: " + file);
  if (
    value.format !== journalFormat ||
    value.version !== 1 ||
    typeof value.id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.id) ||
    typeof value.target !== "string" ||
    value.target !== restoreTarget(path) ||
    typeof value.hadBoard !== "boolean" ||
    typeof value.hadCost !== "boolean" ||
    !isHash(value.checksum)
  )
    invalidRestore("invalid or unknown restore journal fields: " + file);
  for (const kind of ["board", "cost"] as const) {
    const saved = value[kind];
    if (saved === null) continue;
    if (
      !isRecord(saved) ||
      !exactKeys(saved, ["db", "wal", "shm", "journal"]) ||
      !isHash(saved.db) ||
      ["wal", "shm", "journal"].some((key) => saved[key] !== null && !isHash(saved[key]))
    )
      invalidRestore("invalid " + kind + " restore snapshot metadata");
  }
  if (value.checksum !== journalChecksum(value))
    invalidRestore("restore journal checksum mismatch: " + file);
  const journal = value as unknown as Journal;
  validateSavedSnapshot(savedBoard(path), journal.hadBoard, journal.board, "board");
  validateSavedSnapshot(savedCost(path), journal.hadCost, journal.cost, "cost");
  for (const live of [path, liveCost(path)])
    for (const [, suffix] of fileParts)
      if (present(live + suffix) && !lstatSync(live + suffix).isFile())
        invalidRestore("live restore target is not a regular file: " + live + suffix);
  return journal;
}

/** Undo an interrupted paired restore before either database is opened again. */
export function recoverCostRestore(path: string) {
  if (path === ":memory:" || path === "" || !present(journalPath(path))) return;
  // Validate everything before changing either live database or the journal.
  const journal = readRestoreJournal(path);
  if (journal.hadBoard) copyRaw(savedBoard(path), path);
  else removeRaw(path);
  if (journal.hadCost) copyRaw(savedCost(path), liveCost(path));
  else removeRaw(liveCost(path));
  rmSync(journalPath(path), { force: true });
  removeRaw(savedBoard(path));
  removeRaw(savedCost(path));
}

/** Prepare and validate the cost side before either live database changes. */
export function prepareCostRestore(path: string, backup: string) {
  recoverCostRestore(path);
  const live = liveCost(path);
  const companion = backupCost(backup);
  const db = openReadOnlyDatabase(backup, { strict: true });
  let marked: boolean;
  try {
    marked = backupMarker(db);
  } finally {
    db.close();
  }
  const hasCompanion = present(companion);
  if (marked && !hasCompanion)
    throw new CostStoreError(
      "COST_BACKUP_MISSING",
      "cost backup does not exist: " + companion,
    );
  if (!marked && hasCompanion)
    throw new CostStoreError(
      "COST_BACKUP_MISMATCH",
      "board backup is not marked as paired with cost backup: " + companion,
    );
  if (!marked && !present(live)) return null;
  if (present(live)) {
    // Refuse to discard a cost database whose version this code cannot interpret.
    const current = openCheckedCost(live, true);
    current.close();
  }
  if (hasCompanion) {
    const cost = openCheckedCost(companion, true);
    try {
      const check = cost.query("PRAGMA quick_check").get() as {
        quick_check: string;
      };
      if (check.quick_check !== "ok")
        throw new CostStoreError(
          "COST_DB_INVALID",
          "cost backup integrity check failed",
        );
    } finally {
      cost.close();
    }
  }
  return { live, companion: hasCompanion ? companion : null };
}

export function restorePaired(
  path: string,
  backup: string,
  plan: NonNullable<ReturnType<typeof prepareCostRestore>>,
) {
  const boardTemp = path + "." + crypto.randomUUID() + ".restore.tmp";
  const costTemp = plan.live + "." + crypto.randomUUID() + ".restore.tmp";
  try {
    copyFileSync(backup, boardTemp);
    const board = new Database(boardTemp, { strict: true });
    try {
      if (backupMarker(board)) board.exec("PRAGMA application_id=0");
    } finally {
      board.close();
    }
    for (const suffix of suffixes.slice(1))
      rmSync(boardTemp + suffix, { force: true });

    if (plan.companion) {
      const cost = openCheckedCost(plan.companion, true);
      try {
        cost.query("VACUUM INTO ?").run(costTemp);
      } finally {
        cost.close();
      }
    } else if (present(plan.live)) {
      // Restoring a snapshot taken before cost control was enabled.
      // Preserve the later fee ledger for audit instead of deleting its records.
      const archive = plan.live + ".before-rollback-" + crypto.randomUUID();
      const cost = openCheckedCost(plan.live, true);
      try {
        cost.query("VACUUM INTO ?").run(archive);
      } finally {
        cost.close();
      }
    }

    removeRaw(savedBoard(path));
    removeRaw(savedCost(path));
    const hadBoard = present(path);
    const hadCost = present(plan.live);
    if (hadBoard) copyRaw(path, savedBoard(path));
    if (hadCost) copyRaw(plan.live, savedCost(path));
    const unsigned: Omit<Journal, "checksum"> = {
      format: journalFormat,
      version: 1,
      id: crypto.randomUUID(),
      target: restoreTarget(path),
      hadBoard,
      hadCost,
      board: hadBoard ? snapshotHashes(savedBoard(path)) : null,
      cost: hadCost ? snapshotHashes(savedCost(path)) : null,
    };
    const journal: Journal = { ...unsigned, checksum: journalChecksum(unsigned) };
    const journalTemp = journalPath(path) + ".tmp";
    writeFileSync(journalTemp, JSON.stringify(journal), {
      mode: 0o600,
      flush: true,
    });
    renameSync(journalTemp, journalPath(path));
    try {
      validateSavedSnapshot(savedBoard(path), journal.hadBoard, journal.board, "board");
      validateSavedSnapshot(savedCost(path), journal.hadCost, journal.cost, "cost");
    } catch (error) {
      // Live databases have not been touched by this restore yet.
      rmSync(journalPath(path), { force: true });
      removeRaw(savedBoard(path));
      removeRaw(savedCost(path));
      throw error;
    }
    try {
      for (const suffix of suffixes.slice(1))
        rmSync(plan.live + suffix, { force: true });
      if (plan.companion) renameSync(costTemp, plan.live);
      else rmSync(plan.live, { force: true });
      for (const suffix of suffixes.slice(1))
        rmSync(path + suffix, { force: true });
      renameSync(boardTemp, path);
      rmSync(journalPath(path), { force: true });
    } catch (error) {
      recoverCostRestore(path);
      throw error;
    }
    removeRaw(savedBoard(path));
    removeRaw(savedCost(path));
  } finally {
    rmSync(boardTemp, { force: true });
    rmSync(costTemp, { force: true });
  }
}

export function costMode(path: string): number {
  return statSync(liveCost(path)).mode;
}
