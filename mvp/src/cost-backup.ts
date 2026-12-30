import { Database } from "bun:sqlite";
import {
  copyFileSync,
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

interface Journal {
  hadBoard: boolean;
  hadCost: boolean;
}

const journalPath = (path: string) => path + ".cost-restore";
const savedBoard = (path: string) => path + ".cost-restore-board";
const savedCost = (path: string) => path + ".cost-restore-cost";

/** Undo an interrupted paired restore before either database is opened again. */
export function recoverCostRestore(path: string) {
  if (path === ":memory:" || path === "" || !present(journalPath(path))) return;
  const journal = JSON.parse(
    readFileSync(journalPath(path), "utf8"),
  ) as Journal;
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
  const db = new Database(backup, { readonly: true, strict: true });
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

    const journal: Journal = {
      hadBoard: present(path),
      hadCost: present(plan.live),
    };
    removeRaw(savedBoard(path));
    removeRaw(savedCost(path));
    if (journal.hadBoard) copyRaw(path, savedBoard(path));
    if (journal.hadCost) copyRaw(plan.live, savedCost(path));
    const journalTemp = journalPath(path) + ".tmp";
    writeFileSync(journalTemp, JSON.stringify(journal), {
      mode: 0o600,
      flush: true,
    });
    renameSync(journalTemp, journalPath(path));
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
