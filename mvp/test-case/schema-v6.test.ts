import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as V105 from "./fixtures/storage-v1.0.5";
import { Board } from "../src/board";
import { BOARD_SCHEMA_VERSION } from "../src/storage";
import { Membership } from "../src/neo/membership";
import { ContractError } from "../src/contracts-v2";

const fixture = join(import.meta.dir, "fixtures/storage-v1.0.5.ts");

function cli(...args: string[]) {
  const p = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../migrate.ts"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

function version(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

function tables(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return (
      db.query("SELECT name FROM sqlite_master WHERE type IN ('table','index') ORDER BY name").all() as {
        name: string;
      }[]
    ).map((r) => r.name);
  } finally {
    db.close();
  }
}

function schemaDump(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all();
  } finally {
    db.close();
  }
}

function backups(dir: string, base: string) {
  return readdirSync(dir)
    .filter((f) => f.startsWith(base) && f.includes(".bak"))
    .sort();
}

/** A real v4 board with some history, produced by the current code's default open (v4). */
function seedV4(path: string) {
  const b = new Board(path, "alpha");
  b.register({ agent: "alice", read: ["room"], publish: ["room"] });
  b.publish("alice", { topic: "room", type: "note", summary: "seed-v4" }, "seed-1");
  expect(b.schemaVersion).toBe(4);
  b.close();
}

/** A real v5 board exactly as released v1.0.5 produces it. */
function v105ToV5(path: string) {
  seedV4(path);
  const r = V105.Store.migrate(path);
  expect(r).toMatchObject({ from: 4, to: 5, migrated: true });
  expect(version(path)).toBe(5);
  expect(tables(path)).toContain("contract_orgs");
  expect(tables(path)).not.toContain("member_bindings");
  expect(tables(path)).not.toContain("member_handovers");
}

function org(board: Board) {
  return board.contracts.createOrganization({
    v: 2,
    project: "alpha",
    org: "studio",
    by: "bridge",
    roles: { maker: ["submit"] },
  });
}

test("v1.0.5 storage fixture is byte-identical to c06b7f7 when git history is available", () => {
  const git = Bun.spawnSync(["git", "show", "c06b7f7:mvp/src/storage.ts"], {
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (git.exitCode === 0) expect(readFileSync(fixture, "utf8")).toBe(git.stdout.toString());
  const tag = Bun.spawnSync(["git", "show", "v1.0.5^{commit}:mvp/src/storage.ts"], {
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (tag.exitCode === 0) expect(readFileSync(fixture, "utf8")).toBe(tag.stdout.toString());
});

test("v4 -> v5 migration is identical to v1.0.5 and default open stays v4", () => {
  const dir = mkdtempSync(join(tmpdir(), "schema-v5-identical-"));
  try {
    const a = join(dir, "new.sqlite");
    const b = join(dir, "old.sqlite");
    seedV4(a);
    copyFileSync(a, b);
    expect(Board.migrate(a, { to: 5 })).toMatchObject({ from: 4, to: 5, migrated: true });
    V105.Store.migrate(b);
    expect(version(a)).toBe(5);
    expect(schemaDump(a)).toEqual(schemaDump(b));
    expect(readFileSync(a + ".v4.bak").length).toBeGreaterThan(0);

    // Default open of a v5 library keeps v5 and creates no membership tables; opening v4 stays v4.
    const opened = new Board(a, "alpha");
    expect(opened.schemaVersion).toBe(5);
    opened.close();
    expect(tables(a)).not.toContain("member_bindings");
    const fresh = join(dir, "fresh.sqlite");
    new Board(fresh, "alpha").close();
    expect(version(fresh)).toBe(4);
    expect(backups(dir, "fresh.sqlite")).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.0.5-migrated v5 library upgrades alone to v6; v1.0.5 Store still opens v5 but not v6", () => {
  const dir = mkdtempSync(join(tmpdir(), "schema-v5-to-v6-"));
  try {
    const path = join(dir, "board.sqlite");
    v105ToV5(path);
    const v5Schema = schemaDump(path);

    // v1.0.5 can open its own v5 library.
    const old5 = new V105.Store(path, "alpha", {});
    old5.close();

    // Opening with new code keeps v5 (no implicit upgrade).
    const opened = new Board(path, "alpha");
    expect(opened.schemaVersion).toBe(5);
    expect(opened.migration.migrated).toBe(false);
    // contracts work on v5
    expect(org(opened).contract).toBe("create");
    // membership on v5 requires v6 and names the migration command
    let err: unknown;
    try {
      new Membership(opened, "studio", "bridge");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ContractError);
    expect((err as ContractError).code).toBe("SCHEMA_UPGRADE_REQUIRED");
    expect((err as ContractError).message).toContain("v6");
    expect((err as ContractError).message).toContain("migrate.ts");
    expect((err as ContractError).message).toContain("upgrade");
    expect(opened.schemaVersion).toBe(5);
    opened.close();
    expect(schemaDump(path)).toEqual(v5Schema);
    expect(backups(dir, "board.sqlite")).toEqual(["board.sqlite.v4.bak"]);

    const status5 = cli("status", path);
    expect(status5.code).toBe(0);
    expect(JSON.parse(status5.out)).toMatchObject({ schemaVersion: 5, latestSchemaVersion: BOARD_SCHEMA_VERSION });

    // v5 -> v6 alone, through the CLI.
    const up = cli("upgrade", path, "--to", "6");
    expect(up.code).toBe(0);
    expect(JSON.parse(up.out)).toMatchObject({
      from: 5,
      to: 6,
      migrated: true,
      backup: path + ".v5.bak",
    });
    expect(version(path)).toBe(6);
    expect(version(path + ".v5.bak")).toBe(5);
    expect(schemaDump(path + ".v5.bak")).toEqual(v5Schema);
    expect(tables(path)).toContain("member_bindings");
    expect(tables(path)).toContain("member_handovers");

    const b6 = new Board(path, "alpha");
    try {
      expect(b6.schemaVersion).toBe(6);
      expect(b6.facts("alice").map((f) => f.summary)).toContain("seed-v4");
      // contracts keep working on v6 and the v5 org survived
      expect(b6.contracts.appoint({ v: 2, project: "alpha", org: "studio", by: "bridge", role: "maker", agent: "bob" }).generation).toBe(1);
      const ms = new Membership(b6, "studio", "bridge");
      ms.join("bridge", { employee: "bob", role: "maker", session: "s-bob" });
      expect(ms.authenticate("s-bob").employee).toBe("bob");
    } finally {
      b6.close();
    }
    expect(() => new V105.Store(path, "alpha", {})).toThrow("unsupported schema version");
    expect(JSON.parse(cli("status", path).out)).toMatchObject({ schemaVersion: 6, latestSchemaVersion: BOARD_SCHEMA_VERSION });

    // Idempotent repeat: no change, snapshots untouched.
    const snap5 = readFileSync(path + ".v5.bak");
    const schema6 = schemaDump(path);
    expect(Board.migrate(path, { to: 6 })).toEqual({ from: 6, to: 6, migrated: false, backup: null });
    expect(readFileSync(path + ".v5.bak").equals(snap5)).toBe(true);
    expect(schemaDump(path)).toEqual(schema6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v4 upgrades stepwise to v6 with per-step snapshots; repeats are idempotent and never overwrite snapshots", () => {
  const dir = mkdtempSync(join(tmpdir(), "schema-v4-to-v6-"));
  try {
    const path = join(dir, "board.sqlite");
    seedV4(path);
    const up = cli("upgrade", path, "--to", "6");
    expect(up.code).toBe(0);
    expect(JSON.parse(up.out)).toMatchObject({ from: 4, to: 6, migrated: true, backup: path + ".v4.bak" });
    expect(version(path)).toBe(6);
    expect(version(path + ".v4.bak")).toBe(4);
    expect(version(path + ".v5.bak")).toBe(5);
    expect(tables(path + ".v5.bak")).toContain("contract_orgs");
    expect(tables(path + ".v5.bak")).not.toContain("member_bindings");
    expect(tables(path)).toContain("member_handovers");

    const baks = backups(dir, "board.sqlite");
    const v4bak = readFileSync(path + ".v4.bak");
    const v5bak = readFileSync(path + ".v5.bak");
    const again = cli("upgrade", path, "--to", "6");
    expect(JSON.parse(again.out)).toEqual({ from: 6, to: 6, migrated: false, backup: null });
    expect(backups(dir, "board.sqlite")).toEqual(baks);
    expect(readFileSync(path + ".v4.bak").equals(v4bak)).toBe(true);
    expect(readFileSync(path + ".v5.bak").equals(v5bak)).toBe(true);

    // Downgrade through upgrade is refused.
    const down = cli("upgrade", path, "--to", "5");
    expect(down.code).not.toBe(0);
    expect(down.err).toContain("rollback");
    expect(version(path)).toBe(6);
    expect(cli("upgrade", path, "--to", String(BOARD_SCHEMA_VERSION + 1)).code).not.toBe(0);
    expect(cli("upgrade", path, "--to", "x").code).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rollback walks back stepwise: v6 -> v5 and v6 -> v4, then upgrades again", () => {
  const dir = mkdtempSync(join(tmpdir(), "schema-rollback-"));
  try {
    const path = join(dir, "board.sqlite");
    v105ToV5(path);
    const v5Schema = schemaDump(path);
    expect(cli("upgrade", path, "--to", "6").code).toBe(0);
    expect(version(path)).toBe(6);

    // v6 -> v5 using the v5 snapshot.
    const rb5 = cli("rollback", path, "--to", "5");
    expect(rb5.code).toBe(0);
    expect(JSON.parse(rb5.out)).toMatchObject({ rolledBack: true, from: 6, to: 5 });
    expect(version(path)).toBe(5);
    expect(schemaDump(path)).toEqual(v5Schema);
    const old5 = new V105.Store(path, "alpha", {});
    old5.close();
    const b5 = new Board(path, "alpha");
    expect(b5.schemaVersion).toBe(5);
    expect(() => new Membership(b5, "studio", "bridge")).toThrow("SCHEMA_UPGRADE_REQUIRED");
    b5.close();

    // v5 -> v6 again reuses the identical v5 snapshot.
    const v5bak = readFileSync(path + ".v5.bak");
    expect(Board.migrate(path, { to: 6 })).toMatchObject({ from: 5, to: 6, migrated: true, backup: path + ".v5.bak" });
    expect(readFileSync(path + ".v5.bak").equals(v5bak)).toBe(true);

    // v6 -> v4 in one go using the v4 snapshot.
    const rb4 = cli("rollback", path, "--to", "4");
    expect(rb4.code).toBe(0);
    expect(version(path)).toBe(4);
    expect(tables(path)).not.toContain("contract_orgs");
    const b4 = new Board(path, "alpha");
    expect(b4.schemaVersion).toBe(4);
    expect(() => b4.contracts).toThrow("SCHEMA_UPGRADE_REQUIRED");
    expect(b4.history().map((f) => f.summary)).toContain("seed-v4");
    b4.close();

    // A v5 snapshot cannot be used to roll a v4 library "forward".
    const fwd = cli("rollback", path, "--backup", path + ".v5.bak");
    expect(fwd.code).not.toBe(0);
    expect(version(path)).toBe(4);
    // --to must match the snapshot version.
    expect(Board.migrate(path, { to: 5 }).to).toBe(5);
    expect(() => Board.rollbackTo(path, 4, path + ".v5.bak")).toThrow("expected v4");
    expect(version(path)).toBe(5);

    // Upgrade again to v6.
    expect(cli("upgrade", path, "--to", "6").code).toBe(0);
    expect(version(path)).toBe(6);

    // Stepwise v6 -> v5 -> v4 through explicit --backup files.
    expect(cli("rollback", path, "--backup", path + ".v5.bak").code).toBe(0);
    expect(version(path)).toBe(5);
    expect(cli("rollback", path, "--backup", path + ".v4.bak").code).toBe(0);
    expect(version(path)).toBe(4);
    expect(existsSync(path + ".v4.bak")).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
