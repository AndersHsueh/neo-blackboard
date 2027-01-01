import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Board } from "../src/board";
import { ContractError } from "../src/contracts-v2";
import {
  KnowledgeHandover,
  RECALL_ITEM_MAX_BYTES,
  RECALL_MAX_BYTES,
  RECALL_MAX_ITEMS,
} from "../src/handover";
import { proposals, propose, review } from "../src/knowledge";
import { ClientRegistry } from "../src/client-auth";
import { Membership } from "../src/neo/membership";
import { neoMailbox, online, Room } from "../src/neo/room";
import { projectById, type Project } from "../src/project";
import { Recruitment } from "../src/recruitment";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
import {
  BOARD_DEFAULT_SCHEMA_VERSION,
  BOARD_KNOWLEDGE_SCHEMA_VERSION,
  BOARD_SCHEMA_VERSION,
} from "../src/storage";
import * as V9 from "./fixtures/storage-v9";

const here = dirname(fileURLToPath(import.meta.url));
const mvpRoot = resolve(here, "..");
const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length) {
    rmSync(cleanup.pop()!, { recursive: true, force: true });
  }
});

function mkDir(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

function version(dbPath: string): number {
  const db = openReadOnlyDatabase(dbPath);
  try {
    return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

function columns(dbPath: string, table: string): string[] {
  const db = openReadOnlyDatabase(dbPath);
  try {
    return (db.query("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]).map((r) => r.name);
  } finally {
    db.close();
  }
}

function tables(dbPath: string): string[] {
  const db = openReadOnlyDatabase(dbPath);
  try {
    return (
      db
        .query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all() as { name: string }[]
    ).map((r) => r.name);
  } finally {
    db.close();
  }
}

function cli(...args: string[]) {
  const proc = Bun.spawnSync(["bun", "migrate.ts", ...args], {
    cwd: mvpRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    out: proc.stdout.toString().trim(),
    err: proc.stderr.toString().trim(),
  };
}

function setupOrg(board: Board, org = "studio") {
  board.contracts.createOrganization({
    v: 2,
    project: board.project,
    org,
    by: "bridge",
    roles: {
      lead: ["dispatch", "accept"],
      dev1: ["submit"],
      dev2: ["submit"],
      auditor: ["submit"],
      ops: ["submit"],
    },
  });
}

function makeProjectFixture(root: string, id = "team"): { project: Project; rawFile: string } {
  const kbRoot = join(root, "kb-" + id);
  const desk = join(root, "desk-" + id);
  mkdirSync(join(kbRoot, "raw"), { recursive: true });
  mkdirSync(join(kbRoot, "wiki"), { recursive: true });
  mkdirSync(desk, { recursive: true });
  const rawFile = join(kbRoot, "raw", "rules.md");
  writeFileSync(
    rawFile,
    [
      "# 规范原件",
      "第一条：发布前必须通过全部回归测试。",
      "第二条：生产迁移前必须停写并保留快照。",
      "第三条：审计员独立复核，不得自审。",
      "第四条：所有外部披露必须脱敏。",
      "第五条：临时促销规则月底失效。",
    ].join("\n") + "\n",
  );
  const regFile = join(root, "registry-" + id + ".json");
  writeFileSync(
    regFile,
    JSON.stringify({
      projects: [
        {
          id,
          directories: [desk],
          knowledge: { provider: "karpathy-wiki", root: kbRoot },
        },
      ],
    }),
  );
  const project = projectById(id, regFile);
  mkdirSync(join(project.stateDir, "proposals"), { recursive: true });
  return { project, rawFile };
}

function makeV10Board(dir: string, project = "team") {
  const path = join(dir, project + ".sqlite");
  const init = new Board(path, project);
  init.close();
  const mig = Board.migrate(path);
  expect(mig.to).toBe(BOARD_SCHEMA_VERSION);
  return { path, board: new Board(path, project) };
}

function seedCheckpoint(board: Board, dir: string, agent: string, secretText: string): string {
  const snapDir = join(dir, "private-" + agent);
  mkdirSync(snapDir, { recursive: true, mode: 0o700 });
  const snapFile = join(snapDir, "session.json");
  writeFileSync(snapFile, JSON.stringify({ agent, privateMemory: secretText }), { mode: 0o600 });
  chmodSync(snapDir, 0o700);
  board.storeHandle().write(() => {
    board.storeHandle().run(
      `INSERT INTO checkpoints(project,agent,path) VALUES (?,?,?)
       ON CONFLICT(project,agent) DO UPDATE SET path=excluded.path`,
      board.project,
      agent,
      snapFile,
    );
  });
  return snapFile;
}

test("schema v10 stepwise migration from v9, storage-v9 fixture parity, fail-closed v9 Store, default v4 zero-write, and rollbacks", () => {
  const fixture = resolve(here, "fixtures/storage-v9.ts");
  const repoRoot = resolve(here, "../..");
  const ref = Bun.spawnSync(["git", "-C", repoRoot, "show", "6d31926:mvp/src/storage.ts"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (ref.exitCode === 0) {
    const expected = ref.stdout
      .toString()
      .replace('from "./sqlite-readonly";', 'from "../../src/sqlite-readonly";')
      .replace('from "./cost-schema";', 'from "../../src/cost-schema";')
      .replace('from "./cost-backup";', 'from "../../src/cost-backup";');
    expect(readFileSync(fixture, "utf8")).toBe(expected);
  }

  expect(BOARD_DEFAULT_SCHEMA_VERSION).toBe(4);
  expect(BOARD_KNOWLEDGE_SCHEMA_VERSION).toBe(10);
  expect(BOARD_SCHEMA_VERSION).toBeGreaterThanOrEqual(10);

  const dir = mkDir("nb-i11-v10-");

  // 1. Default open creates v4; re-open performs zero writes.
  const v4Path = join(dir, "v4.sqlite");
  const b4 = new Board(v4Path, "team");
  try {
    expect(b4.schemaVersion).toBe(4);
    b4.register({ agent: "alice", read: ["room"], publish: ["room"] });
    b4.publish("alice", { topic: "room", type: "note", summary: "seed-v4" }, "seed-1");
  } finally {
    b4.close();
  }
  const v4Bytes = readFileSync(v4Path);
  const b4Reopen = new Board(v4Path, "team");
  expect(b4Reopen.schemaVersion).toBe(4);
  b4Reopen.close();
  expect(readFileSync(v4Path).equals(v4Bytes)).toBe(true);

  // 2. v9 DB refuses KnowledgeHandover with SCHEMA_UPGRADE_REQUIRED.
  const v9Path = join(dir, "from-v9.sqlite");
  copyFileSync(v4Path, v9Path);
  expect(V9.Store.migrate(v9Path)).toMatchObject({ from: 4, to: 9, migrated: true });
  expect(version(v9Path)).toBe(9);

  const b9 = new Board(v9Path, "team");
  try {
    setupOrg(b9);
    const ms9 = new Membership(b9, "studio", "bridge");
    let err: unknown;
    try {
      new KnowledgeHandover(b9, ms9, { stateDir: dir });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ContractError);
    expect((err as ContractError).code).toBe("SCHEMA_UPGRADE_REQUIRED");
    expect((err as ContractError).message).toContain("v10");
    expect((err as ContractError).message).toContain("migrate.ts");
  } finally {
    b9.close();
  }
  expect(version(v9Path)).toBe(9);

  // 3. Single-step v9 -> v10 via CLI creates .v9.bak and v10 tables.
  const up10 = cli("upgrade", v9Path, "--to", "10");
  expect(up10.code).toBe(0);
  expect(JSON.parse(up10.out)).toMatchObject({
    from: 9,
    to: 10,
    migrated: true,
    backup: v9Path + ".v9.bak",
  });
  expect(version(v9Path)).toBe(10);
  expect(version(v9Path + ".v9.bak")).toBe(9);
  expect(tables(v9Path)).toEqual(expect.arrayContaining(["knowledge_bindings", "memory_seals"]));
  expect(columns(v9Path, "knowledge_bindings")).toContain("file_sha256");

  // Repeat upgrade is idempotent; v9 Store refuses to open v10 (fail-closed).
  const snap9 = readFileSync(v9Path + ".v9.bak");
  expect(Board.migrate(v9Path, { to: 10 })).toEqual({ from: 10, to: 10, migrated: false, backup: null });
  expect(readFileSync(v9Path + ".v9.bak").equals(snap9)).toBe(true);
  expect(() => new V9.Store(v9Path, "team", {})).toThrow("unsupported schema version");

  // 4. Stepwise v4 -> v10 and stepwise rollback v10 -> v9 -> ... -> v4.
  const step = cli("upgrade", v4Path, "--to", "10");
  expect(step.code).toBe(0);
  expect(JSON.parse(step.out)).toMatchObject({ from: 4, to: 10, migrated: true });
  expect(version(v4Path)).toBe(10);
  for (const v of [4, 5, 6, 7, 8, 9]) {
    expect(existsSync(v4Path + ".v" + v + ".bak")).toBe(true);
    expect(version(v4Path + ".v" + v + ".bak")).toBe(v);
  }
  for (const target of [9, 8, 7, 6, 5, 4]) {
    const rb = cli("rollback", v4Path, "--to", String(target));
    expect(rb.code).toBe(0);
    expect(version(v4Path)).toBe(target);
    if (target === 9) {
      expect(tables(v4Path)).not.toContain("knowledge_bindings");
      expect(tables(v4Path)).not.toContain("memory_seals");
    }
  }
});

test("role knowledge stays outside project wiki/, uses immutable versioned files, and enforces session->employee->active-role approval", () => {
  const dir = mkDir("nb-i11-role-auth-");
  const { project, rawFile } = makeProjectFixture(dir, "team");
  const { board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const rec = new Recruitment(board, ms);
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });

    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room", "dev"], publish: ["room", "dev"] });
    ms.join("bridge", { employee: "bob", role: "auditor", session: "sess-bob", read: ["room", "audit"], publish: ["room", "audit"] });

    // 1. Unbound session proposing role knowledge -> approval rejected (FORBIDDEN).
    const pUnbound = join(project.stateDir, "proposals", crypto.randomUUID() + ".json");
    const idUnbound = pUnbound.slice(pUnbound.lastIndexOf("/") + 1, -5);
    writeFileSync(
      pUnbound,
      JSON.stringify({
        id: idUnbound,
        project: "team",
        session: "sess-ghost",
        at: new Date().toISOString(),
        page: "发布规范",
        text: "幽灵会话提议",
        source: "raw/rules.md#L2",
        scope: { kind: "role", role: "dev1" },
      }),
    );
    expect(() =>
      kh.approveKnowledge("bridge", {
        project,
        proposalId: idUnbound,
        digest: review(project, idUnbound).digest,
        scope: { kind: "role", role: "dev1" },
      }),
    ).toThrow("not bound");

    // 2. Project policy proposal from unbound session is NOT blocked by role appointment check.
    //    The approval scope must equal the proposal scope, so this uses its own project-scoped proposal.
    const idUnboundProject = crypto.randomUUID();
    writeFileSync(
      join(project.stateDir, "proposals", idUnboundProject + ".json"),
      JSON.stringify({
        id: idUnboundProject,
        project: "team",
        session: "sess-ghost",
        at: new Date().toISOString(),
        page: "发布规范",
        text: "幽灵会话提议",
        source: "raw/rules.md#L2",
      }),
    );
    const projBinding = kh.approveKnowledge("bridge", {
      project,
      proposalId: idUnboundProject,
      digest: review(project, idUnboundProject).digest,
      scope: { kind: "project" },
    });
    expect(projBinding.kind).toBe("project");
    expect(existsSync(join(project.knowledge!.root, "wiki", "发布规范.md"))).toBe(true);

    // 3. Employee without target role (bob holds auditor, not dev1) -> approval for dev1 rejected.
    const idWrongRole = crypto.randomUUID();
    writeFileSync(
      join(project.stateDir, "proposals", idWrongRole + ".json"),
      JSON.stringify({
        id: idWrongRole,
        project: "team",
        session: "sess-bob",
        at: new Date().toISOString(),
        page: "研发手册",
        text: "越岗提议",
        source: "raw/rules.md#L2",
        scope: { kind: "role", role: "dev1" },
      }),
    );
    expect(() =>
      kh.approveKnowledge("bridge", {
        project,
        proposalId: idWrongRole,
        digest: review(project, idWrongRole).digest,
        scope: { kind: "role", role: "dev1" },
      }),
    ).toThrow("does not hold an active appointment");

    // 4. Active role holder (alice on dev1) proposes -> non-host cannot approve, host can approve.
    const p1 = kh.proposeKnowledge(project, {
      session: "sess-alice",
      page: "研发手册",
      text: "发布前必须跑完回归测试 v1。",
      source: "raw/rules.md#L2",
      scope: { kind: "role" }, // single role inferred
    });
    const rev1 = review(project, p1.id);
    expect(() =>
      kh.approveKnowledge("alice", {
        project,
        proposalId: p1.id,
        digest: rev1.digest,
        scope: { kind: "role", role: "dev1" },
      }),
    ).toThrow("only host");

    const b1 = kh.approveKnowledge("bridge", {
      project,
      proposalId: p1.id,
      digest: rev1.digest,
      scope: { kind: "role", role: "dev1" },
    });
    expect(b1.kind).toBe("role");
    expect(b1.role).toBe("dev1");
    expect(b1.version).toBe(1);
    expect(b1.proposedBy).toBe("alice");

    // Assert role knowledge file is under knowledge-scopes/role/dev1/ and NOT under project wiki/
    const wikiDir = resolve(project.knowledge!.root, "wiki");
    expect(b1.filePath.startsWith(wikiDir + sep)).toBe(false);
    expect(b1.filePath).toContain(join("knowledge-scopes", "role", "dev1"));
    expect(existsSync(join(wikiDir, "研发手册.md"))).toBe(false);
    expect(proposals(project).find((x) => x.id === p1.id)?.status).toBe("approved");

    // 5. Immutable v1 file is not overwritten when v2 is approved; host can propose role knowledge directly.
    const v1Bytes = readFileSync(b1.filePath);
    const p2 = kh.proposeKnowledge(project, {
      session: "bridge",
      page: "研发手册",
      text: "发布前必须跑完回归测试并停写备份 v2。",
      source: "raw/rules.md#L2-L3",
      scope: { kind: "role", role: "dev1" },
    });
    const b2 = kh.approveKnowledge("bridge", {
      project,
      proposalId: p2.id,
      digest: review(project, p2.id).digest,
      scope: { kind: "role", role: "dev1" },
      supersedes: b1.proposalId,
    });
    expect(b2.version).toBe(2);
    expect(b2.filePath).not.toBe(b1.filePath);
    expect(readFileSync(b1.filePath).equals(v1Bytes)).toBe(true);

    // 6. Paused employee on role -> approval for that role rejected.
    const pPaused = kh.proposeKnowledge(project, {
      session: "sess-alice",
      page: "暂停测试页",
      text: "暂停前提交的提议",
      source: "raw/rules.md#L3",
      scope: { kind: "role", role: "dev1" },
    });
    const revPaused = review(project, pPaused.id);
    rec.downsize("bridge", { employee: "alice", role: "dev1", action: "pause", reason: "break" });
    expect(() =>
      kh.approveKnowledge("bridge", {
        project,
        proposalId: pPaused.id,
        digest: revPaused.digest,
        scope: { kind: "role", role: "dev1" },
      }),
    ).toThrow(/not bound|paused/);

    // 7. Raw source change invalidates digest.
    const origRaw = readFileSync(rawFile, "utf8");
    const pChanged = kh.proposeKnowledge(project, {
      session: "bridge",
      page: "摘要校验页",
      text: "校验原件变更",
      source: "raw/rules.md#L2",
      scope: { kind: "project" },
    });
    const staleDigest = review(project, pChanged.id).digest;
    writeFileSync(rawFile, origRaw + "追加一行\n");
    expect(() =>
      kh.approveKnowledge("bridge", {
        project,
        proposalId: pChanged.id,
        digest: staleDigest,
        scope: { kind: "project" },
      }),
    ).toThrow("changed");
  } finally {
    board.close();
  }
});

test("supersedes chain prevents older proposal approved later from overwriting newer approved policy, while preserving traceability", () => {
  const dir = mkDir("nb-i11-supersedes-");
  const { project } = makeProjectFixture(dir, "team");
  const { board } = makeV10Board(dir, "team");
  let now = 10_000;
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge", { now: () => now });
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir, now: () => now });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice" });

    // Create two proposals: pOld (older) and pNew (newer, supersedes pOld).
    const pOld = kh.proposeKnowledge(project, {
      session: "bridge",
      page: "合规制度",
      text: "旧制度：口头复核即可。",
      source: "raw/rules.md#L4",
      scope: { kind: "project" },
    });
    const pNew = kh.proposeKnowledge(project, {
      session: "bridge",
      page: "合规制度",
      text: "新制度：必须独立审计并留痕。",
      source: "raw/rules.md#L4",
      scope: { kind: "project" },
    });

    // Approve pNew FIRST at t=10000 with supersedes = pOld.id.
    const bNew = kh.approveKnowledge("bridge", {
      project,
      proposalId: pNew.id,
      digest: review(project, pNew.id).digest,
      scope: { kind: "project" },
      supersedes: pOld.id,
    });
    expect(bNew.version).toBe(1);

    // Approve pOld LATER at t=20000 (later approved_at!). Must NOT overwrite pNew.
    now = 20_000;
    const bOld = kh.approveKnowledge("bridge", {
      project,
      proposalId: pOld.id,
      digest: review(project, pOld.id).digest,
      scope: { kind: "project" },
    });
    expect(bOld.approvedAt).toBeGreaterThan(bNew.approvedAt);

    // Recall MUST return pNew (active head in supersedes chain), NOT pOld.
    const recall = kh.recallFor("alice");
    const policyItems = recall.items.filter((i) => i.page === "合规制度");
    expect(policyItems).toHaveLength(1);
    expect(policyItems[0]!.proposalId).toBe(pNew.id);
    expect(policyItems[0]!.content).toContain("必须独立审计并留痕");

    // Competing unlinked proposal cannot overwrite active pNew without supersedes: pNew.id.
    const pStale = kh.proposeKnowledge(project, {
      session: "bridge",
      page: "合规制度",
      text: "陈旧分支建议",
      source: "raw/rules.md#L4",
      scope: { kind: "project" },
    });
    expect(() =>
      kh.approveKnowledge("bridge", {
        project,
        proposalId: pStale.id,
        digest: review(project, pStale.id).digest,
        scope: { kind: "project" },
      }),
    ).toThrow("STATE_CONFLICT" in {} ? "" : "already has active approved version");
    expect(() =>
      kh.approveKnowledge("bridge", {
        project,
        proposalId: pStale.id,
        digest: review(project, pStale.id).digest,
        scope: { kind: "project" },
        supersedes: pOld.id,
      }),
    ).toThrow("already superseded");

    // Rejected proposal never appears in recall.
    const pRejected = kh.proposeKnowledge(project, {
      session: "bridge",
      page: "被拒制度",
      text: "不应生效的内容",
      source: "raw/rules.md#L5",
      scope: { kind: "project" },
    });
    kh.rejectKnowledge("bridge", project, pRejected.id, review(project, pRejected.id).digest);
    expect(kh.recallFor("alice").items.map((i) => i.page)).not.toContain("被拒制度");

    // Full traceability retains both pNew (active) and pOld (superseded) with digests and sources.
    const trace = kh.traceKnowledge({ kind: "project", page: "合规制度" });
    expect(trace.find((t) => t.proposalId === pNew.id)?.status).toBe("active");
    expect(trace.find((t) => t.proposalId === pOld.id)?.status).toBe("superseded");
    expect(trace.find((t) => t.proposalId === pOld.id)?.source).toBe("raw/rules.md#L4");
  } finally {
    board.close();
  }
});

test("recall enforces byte/item budgets, excludes expired entries while keeping trace, and isolates cross-project materials", () => {
  const dir = mkDir("nb-i11-budget-");
  const { project: projA } = makeProjectFixture(dir, "team");
  const { project: projB } = makeProjectFixture(dir, "other");
  const { board: boardA } = makeV10Board(dir, "team");
  const { board: boardB } = makeV10Board(dir, "other");
  let now = 50_000;
  try {
    expect(RECALL_MAX_BYTES).toBe(16 * 1024);
    expect(RECALL_MAX_ITEMS).toBe(20);
    expect(RECALL_ITEM_MAX_BYTES).toBe(4 * 1024);

    setupOrg(boardA);
    setupOrg(boardB);
    const msA = new Membership(boardA, "studio", "bridge", { now: () => now });
    const msB = new Membership(boardB, "studio", "bridge", { now: () => now });
    const khA = new KnowledgeHandover(boardA, msA, { stateDir: projA.stateDir, now: () => now });
    const khB = new KnowledgeHandover(boardB, msB, { stateDir: projB.stateDir, now: () => now });

    msA.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice" });
    msB.join("bridge", { employee: "bob", role: "dev1", session: "sess-bob" });

    // Cross-project proposal/approval rejected.
    expect(() =>
      khA.proposeKnowledge(projB, {
        session: "bridge",
        page: "跨项目",
        text: "不应跨项目",
        source: "raw/rules.md#L2",
        scope: { kind: "project" },
      }),
    ).toThrow("cross-project");

    // Approve item in projB; must never appear in projA recall.
    const pB = khB.proposeKnowledge(projB, {
      session: "bridge",
      page: "他项目机密",
      text: "OTHER_PROJECT_SECRET_CONTENT",
      source: "raw/rules.md#L5",
      scope: { kind: "project" },
    });
    khB.approveKnowledge("bridge", {
      project: projB,
      proposalId: pB.id,
      digest: review(projB, pB.id).digest,
      scope: { kind: "project" },
    });

    // Approve expiring item in projA.
    const pExp = khA.proposeKnowledge(projA, {
      session: "bridge",
      page: "限时规则",
      text: "月底失效的促销策略",
      source: "raw/rules.md#L6",
      scope: { kind: "project" },
    });
    khA.approveKnowledge("bridge", {
      project: projA,
      proposalId: pExp.id,
      digest: review(projA, pExp.id).digest,
      scope: { kind: "project" },
      expiresAt: now + 1000,
    });

    // Before expiry: included.
    expect(khA.recallFor("alice", { now: now + 500 }).items.map((i) => i.page)).toContain("限时规则");
    // After expiry: excluded from recall, still traceable as expired.
    expect(khA.recallFor("alice", { now: now + 2000 }).items.map((i) => i.page)).not.toContain("限时规则");
    const traceExp = khA.traceKnowledge({ page: "限时规则", now: now + 2000 });
    expect(traceExp).toHaveLength(1);
    expect(traceExp[0]!.status).toBe("expired");

    // Approve 5 large items and verify tight byte & item budgets truncate cleanly.
    for (let i = 1; i <= 5; i++) {
      const p = khA.proposeKnowledge(projA, {
        session: "bridge",
        page: "大文档" + i,
        text: "正文片段-" + i + "-" + "A".repeat(1500),
        source: "raw/rules.md#L2",
        scope: { kind: "role", role: "dev1" },
      });
      khA.approveKnowledge("bridge", {
        project: projA,
        proposalId: p.id,
        digest: review(projA, p.id).digest,
        scope: { kind: "role", role: "dev1" },
      });
    }

    const rBudget = khA.recallFor("alice", { maxBytes: 1200, maxItems: 3, itemMaxBytes: 500, now: now + 2000 });
    expect(rBudget.totalBytes).toBeLessThanOrEqual(1200);
    expect(rBudget.items.length).toBeLessThanOrEqual(3);
    expect(rBudget.truncated).toBe(true);
    expect(rBudget.omittedRefs.length).toBeGreaterThan(0);
    expect(rBudget.items.some((x) => x.truncated && x.content.includes("[truncated; ref:"))).toBe(true);
    expect(JSON.stringify(rBudget)).not.toContain("OTHER_PROJECT_SECRET_CONTENT");
  } finally {
    boardA.close();
    boardB.close();
  }
});

test("multi-role union recall, explicit role requirement on propose, pause/resume isolation, and transfer/revoke handover + memory sealing", () => {
  const dir = mkDir("nb-i11-handover-");
  const { project } = makeProjectFixture(dir, "team");
  const { board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const rec = new Recruitment(board, ms);
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });

    // Multi-role employee alice: dev1 + auditor; successor bob: dev2; lead: lead.
    ms.join("bridge", { employee: "lead1", role: "lead", session: "sess-lead", read: ["room"], publish: ["room"] });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room", "dev"], publish: ["room", "dev"] });
    ms.join("bridge", { employee: "alice", role: "auditor", session: "sess-alice", read: ["room", "audit"], publish: ["room", "audit"] });
    ms.join("bridge", { employee: "bob", role: "dev2", session: "sess-bob", read: ["room", "dev", "audit"], publish: ["room", "dev"] });

    // Seed alice's private personal memory checkpoint.
    const aliceSnap = seedCheckpoint(board, dir, "alice", "ALICE_PRIVATE_SECRET_NOTE");

    // Approve dev1 role knowledge, auditor role knowledge, and project policy.
    const pDev = kh.proposeKnowledge(project, {
      session: "sess-alice",
      page: "研发规范",
      text: "DEV1_ONLY_BODY_CONTENT",
      source: "raw/rules.md#L2",
      scope: { kind: "role", role: "dev1" },
    });
    const bDev = kh.approveKnowledge("bridge", {
      project,
      proposalId: pDev.id,
      digest: review(project, pDev.id).digest,
      scope: { kind: "role", role: "dev1" },
    });

    const pAud = kh.proposeKnowledge(project, {
      session: "sess-alice",
      page: "审计规范",
      text: "AUDITOR_ONLY_BODY_CONTENT",
      source: "raw/rules.md#L4",
      scope: { kind: "role", role: "auditor" },
    });
    kh.approveKnowledge("bridge", {
      project,
      proposalId: pAud.id,
      digest: review(project, pAud.id).digest,
      scope: { kind: "role", role: "auditor" },
    });

    const pProj = kh.proposeKnowledge(project, {
      session: "bridge",
      page: "总则",
      text: "PROJECT_POLICY_BODY",
      source: "raw/rules.md#L5",
      scope: { kind: "project" },
    });
    kh.approveKnowledge("bridge", {
      project,
      proposalId: pProj.id,
      digest: review(project, pProj.id).digest,
      scope: { kind: "project" },
    });

    // Multi-role propose without explicit role -> STATE_CONFLICT listing active roles.
    expect(() =>
      kh.proposeKnowledge(project, {
        session: "sess-alice",
        page: "归属不明",
        text: "没写岗位",
        source: "raw/rules.md#L2",
        scope: { kind: "role" },
      }),
    ).toThrow("must specify role");

    // Multi-role recall returns union of dev1 + auditor + project.
    const rUnion = kh.recallFor("alice");
    expect(rUnion.activeRoles).toEqual(["auditor", "dev1"]);
    expect(rUnion.items.map((i) => i.page)).toEqual(expect.arrayContaining(["研发规范", "审计规范", "总则"]));

    // Pause dev1 only: dev1 knowledge disappears, auditor remains, personal memory NOT sealed.
    rec.downsize("bridge", { employee: "alice", role: "dev1", action: "pause", handoverTo: "bob", reason: "temp-pause" });
    const rAfterPause = kh.recallFor("alice");
    expect(rAfterPause.items.map((i) => i.page)).not.toContain("研发规范");
    expect(rAfterPause.items.map((i) => i.page)).toContain("审计规范");
    expect(board.checkpoint("alice")).toBe(aliceSnap);
    expect(kh.memorySealStatus("alice")).toBeNull();

    // Resume dev1: dev1 knowledge returns.
    rec.resume("bridge", { employee: "alice", role: "dev1" });
    expect(kh.recallFor("alice").items.map((i) => i.page)).toContain("研发规范");

    // Create unfinished jobs on room (ambiguous between dev1 and auditor) + leased contract attempt on dev1.
    board.subscribe({ agent: "alice", name: "sub-room", all: [{ topic: "room", type: "task" }] });
    board.publish("lead1", { topic: "room", type: "task", summary: "ambig-job-1" }, "k-ambig-1");
    board.publish("lead1", { topic: "room", type: "task", summary: "ambig-job-2" }, "k-ambig-2");
    board.dispatch();
    const aliceJobs = board
      .storeHandle()
      .all<{ id: string }>("SELECT id FROM jobs WHERE project=? AND agent=? AND state='ready' ORDER BY rowid", "team", "alice");
    expect(aliceJobs.length).toBe(2);

    const dispatched = board.contracts.dispatch({
      v: 2,
      project: "team",
      org: "studio",
      actor: { agent: "lead1", role: "lead", generation: 1 },
      action: "act-dev1",
      task: "t-dev1",
      title: "Fix pipeline",
      role: "dev1",
    });
    expect(dispatched.agent).toBe("alice");

    // Downsize revoke dev1 with jobDisposition (handover job0, keep job1) and dispatcher for leased attempt.
    const ds = rec.downsize("bridge", {
      employee: "alice",
      role: "dev1",
      action: "revoke",
      handoverTo: "bob",
      dispatcher: { agent: "lead1", role: "lead", generation: 1 },
      jobDisposition: {
        [aliceJobs[0]!.id]: "handover",
        [aliceJobs[1]!.id]: "keep",
      },
      reason: "reorg",
    });
    expect(ds.movedJobs).toBe(1);
    expect(ds.movedAttempts).toBe(1);
    expect(ds.reassignedAttempts).toHaveLength(1);

    // Alice still holds auditor -> personal memory NOT sealed yet, dev1 knowledge gone, auditor remains.
    expect(kh.memorySealStatus("alice")).toBeNull();
    expect(board.checkpoint("alice")).toBe(aliceSnap);
    expect(kh.recallFor("alice").items.map((i) => i.page)).not.toContain("研发规范");
    expect(kh.recallFor("alice").items.map((i) => i.page)).toContain("审计规范");

    // Bob now holds dev1 -> automatically recalls dev1 knowledge + project policy, sees handover checklist
    // with version ref ONLY (no body copied, no alice private memory), and CANNOT read alice's personal memory!
    const bobWake = kh.buildWakeContext("bob");
    expect(bobWake.recall.items.map((i) => i.page)).toContain("研发规范");
    expect(bobWake.recall.items.map((i) => i.page)).toContain("总则");
    const checklists = bobWake.handover.filter((h) => h.title.includes("Role handover checklist (dev1)"));
    expect(checklists.length).toBe(2); // one from pause, one from revoke
    const checklist = checklists[checklists.length - 1]!;
    expect(checklist.summary).toContain("研发规范@v1");
    expect(checklist.summary).toContain(ds.reassignedAttempts[0]!.attemptId);
    expect(checklist!.summary).toContain(aliceJobs[0]!.id);
    expect(checklist!.summary).not.toContain(aliceJobs[1]!.id);
    const checklistJobs = (JSON.parse(checklist!.artifact!) as { jobs: { id: string }[] }).jobs.map((j) => j.id);
    expect(checklistJobs).toEqual([aliceJobs[0]!.id]);
    expect(checklist!.artifact).not.toContain(aliceJobs[1]!.id);
    expect(
      board.storeHandle().all<{ id: string; agent: string }>(
        "SELECT id,agent FROM jobs WHERE project=? AND id IN (?,?) ORDER BY rowid",
        "team",
        aliceJobs[0]!.id,
        aliceJobs[1]!.id,
      ),
    ).toEqual([
      { id: aliceJobs[0]!.id, agent: "bob" },
      { id: aliceJobs[1]!.id, agent: "alice" },
    ]);
    expect(checklist!.summary).not.toContain("DEV1_ONLY_BODY_CONTENT");
    expect(checklist!.summary).not.toContain("ALICE_PRIVATE_SECRET_NOTE");
    expect(checklist!.artifact).toContain(bDev.proposalId);
    expect(checklist!.artifact).not.toContain("DEV1_ONLY_BODY_CONTENT");
    expect(() => kh.readPersonalMemory("bob", "alice")).toThrow("cannot read personal memory");

    // Transfer alice's last remaining role (auditor) to bob -> alice's personal memory is SEALED (not deleted!).
    const tr = ms.transfer("bridge", {
      from: "alice",
      to: "bob",
      role: "auditor",
      session: "sess-bob",
      read: ["room", "audit"],
      publish: ["room", "audit"],
    });
    expect(tr.handover.some((h) => h.title.includes("Role handover checklist (auditor)"))).toBe(true);
    expect(existsSync(aliceSnap)).toBe(true); // file preserved on disk
    expect(board.checkpoint("alice")).toBeNull(); // blocked by seal
    expect(kh.memorySealStatus("alice")?.sealed).toBe(true);
    expect(board.audit().some((a) => a.action === "memory.seal" && a.agent === "alice")).toBe(true);
    expect(() => kh.recallFor("alice")).toThrow("no active unpaused role");

    // Host can still audit alice's sealed memory path.
    const hostAudit = kh.readPersonalMemory("bridge", "alice");
    expect(hostAudit.sealed).toBe(true);
    expect(hostAudit.path).toBe(aliceSnap);

    // Re-appoint alice -> personal memory stays SEALED by default (not auto-restored).
    ms.join("bridge", { employee: "alice", role: "ops", session: "sess-alice-2", read: ["room"], publish: ["room"] });
    expect(board.checkpoint("alice")).toBeNull();
    expect(kh.readPersonalMemory("alice", "alice")).toMatchObject({ path: null, sealed: true });

    // Non-host cannot unseal; host explicit unseal restores checkpoint and records memory.unseal audit.
    expect(() => kh.unsealPersonalMemory("alice", "alice", "self")).toThrow("only host");
    const unsealed = kh.unsealPersonalMemory("bridge", "alice", "rehire_approved");
    expect(unsealed.sealed).toBe(false);
    expect(unsealed.unsealedBy).toBe("bridge");
    expect(board.checkpoint("alice")).toBe(aliceSnap);
    expect(kh.readPersonalMemory("alice", "alice")).toMatchObject({ path: aliceSnap, sealed: false });
    expect(board.audit().some((a) => a.action === "memory.unseal" && a.agent === "alice")).toBe(true);
  } finally {
    board.close();
  }
});

test("immutable versioned role knowledge files remain intact on DB rollback and wake summary stays within budget", () => {
  const dir = mkDir("nb-i11-rollback-file-");
  const { project } = makeProjectFixture(dir, "team");
  const { path: dbPath, board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice" });

    // Approve v1
    const p1 = kh.proposeKnowledge(project, {
      session: "sess-alice",
      page: "运维手册",
      text: "版本一正文：先备份再升级。",
      source: "raw/rules.md#L3",
      scope: { kind: "role", role: "dev1" },
    });
    const b1 = kh.approveKnowledge("bridge", {
      project,
      proposalId: p1.id,
      digest: review(project, p1.id).digest,
      scope: { kind: "role", role: "dev1" },
    });
    const v1Content = readFileSync(b1.filePath, "utf8");

    // Take a snapshot of the DB at v1
    board.close();
    const snapV1 = join(dir, "at-v1.sqlite");
    copyFileSync(dbPath, snapV1);

    // Reopen and approve v2 superseding v1
    const board2 = new Board(dbPath, "team");
    try {
      const ms2 = new Membership(board2, "studio", "bridge");
      const kh2 = new KnowledgeHandover(board2, ms2, { stateDir: project.stateDir });
      const p2 = kh2.proposeKnowledge(project, {
        session: "bridge",
        page: "运维手册",
        text: "版本二正文：停写、备份、再升级。",
        source: "raw/rules.md#L3",
        scope: { kind: "role", role: "dev1" },
      });
      const b2 = kh2.approveKnowledge("bridge", {
        project,
        proposalId: p2.id,
        digest: review(project, p2.id).digest,
        scope: { kind: "role", role: "dev1" },
        supersedes: b1.proposalId,
      });
      expect(b2.version).toBe(2);
      expect(kh2.recallFor("alice").items.find((i) => i.page === "运维手册")?.version).toBe(2);
      expect(readFileSync(b1.filePath, "utf8")).toBe(v1Content);
    } finally {
      board2.close();
    }

    // Rollback DB to snapV1 -> index naturally points back to immutable v1 file!
    Board.rollback(dbPath, snapV1);
    const boardRb = new Board(dbPath, "team");
    try {
      const msRb = new Membership(boardRb, "studio", "bridge");
      const khRb = new KnowledgeHandover(boardRb, msRb, { stateDir: project.stateDir });
      const recalled = khRb.recallFor("alice").items.find((i) => i.page === "运维手册");
      expect(recalled?.version).toBe(1);
      expect(recalled?.content).toBe(v1Content);
    } finally {
      boardRb.close();
    }
  } finally {
    // board already closed above
  }
});

test("Room delivers one handover notification per role#generation to a multi-role successor", async () => {
  const dir = mkDir("nb-i11-room-split-");
  const { project } = makeProjectFixture(dir, "team");
  const { board } = makeV10Board(dir, "team");
  const mailRoot = join(dir, "mail");
  const modules = await neoMailbox();
  let room: Room | null = null;
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice" });
    ms.join("bridge", { employee: "alice", role: "auditor", session: "sess-alice" });
    ms.join("bridge", { employee: "alice", role: "ops", session: "sess-alice" });
    ms.join("bridge", { employee: "bob", role: "dev2", session: "sess-bob" });

    for (const [role, page] of [
      ["dev1", "开发手册"],
      ["auditor", "审计手册"],
      ["ops", "运维手册"],
    ] as const) {
      const p = kh.proposeKnowledge(project, {
        session: "bridge",
        page,
        text: role + " 的岗位知识",
        source: "raw/rules.md#L2",
        scope: { kind: "role", role },
      });
      const first = kh.approveKnowledge("bridge", {
        project,
        proposalId: p.id,
        digest: review(project, p.id).digest,
        scope: { kind: "role", role },
      });
      if (role === "auditor") {
        const p2 = kh.proposeKnowledge(project, {
          session: "bridge",
          page,
          text: "auditor 的第二版岗位知识",
          source: "raw/rules.md#L4",
          scope: { kind: "role", role },
        });
        kh.approveKnowledge("bridge", {
          project,
          proposalId: p2.id,
          digest: review(project, p2.id).digest,
          scope: { kind: "role", role },
          supersedes: first.proposalId,
        });
      }
    }

    modules.identity.createIdentity({ root: mailRoot, sessionId: "sess-bob", name: "Bob", cwd: dir });
    const mailbox = new modules.Mailbox({ root: mailRoot, sessionId: "sess-bob" });
    const notices = (): string[] =>
      mailbox
        .poll()
        .map((m: { body: string }) => m.body)
        .filter((b: string) => b.includes("授权交接内容"));

    const dev = ms.transfer("bridge", { from: "alice", to: "bob", role: "dev1", session: "sess-bob" });
    const aud = ms.transfer("bridge", { from: "alice", to: "bob", role: "auditor", session: "sess-bob" });
    expect(ms.handoverFor("bob").map((h) => h.role + "#" + h.generation).sort()).toEqual(
      ["auditor#" + aud.appointed.generation, "dev1#" + dev.appointed.generation].sort(),
    );

    room = new Room(modules, mailRoot, board, "StudioRoom", "bridge", online(modules, mailRoot), () => {}, 100, {
      membership: ms,
    });
    room.tick();
    const got = notices();
    expect(got).toHaveLength(2);
    const devNotice = got.filter((b) => b.startsWith("岗位 dev1 授权交接内容"));
    const audNotice = got.filter((b) => b.startsWith("岗位 auditor 授权交接内容"));
    expect(devNotice).toHaveLength(1);
    expect(audNotice).toHaveLength(1);
    expect(devNotice[0]).toContain("[dev1]");
    expect(devNotice[0]).toContain("开发手册@v1");
    expect(devNotice[0]).not.toContain("[auditor]");
    expect(devNotice[0]).not.toContain("审计手册");
    expect(audNotice[0]).toContain("[auditor]");
    expect(audNotice[0]).toContain("审计手册@v2");
    expect(audNotice[0]).not.toContain("[dev1]");
    expect(audNotice[0]).not.toContain("开发手册");

    // Already delivered role generations are not sent again.
    room.tick();
    expect(notices()).toHaveLength(0);

    // A newly acquired role produces only its own notification.
    ms.transfer("bridge", { from: "alice", to: "bob", role: "ops", session: "sess-bob" });
    room.tick();
    const later = notices();
    expect(later).toHaveLength(1);
    expect(later[0]!.startsWith("岗位 ops 授权交接内容")).toBe(true);
    expect(later[0]).toContain("运维手册@v1");
    expect(later[0]).not.toContain("开发手册");
    expect(later[0]).not.toContain("审计手册");
  } finally {
    room?.close();
    board.close();
  }
});

test("downsizing several roles lists each attributable job only in its own role checklist", () => {
  const dir = mkDir("nb-i11-job-split-");
  const { board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const rec = new Recruitment(board, ms);
    ms.join("bridge", { employee: "lead1", role: "lead", session: "sess-lead", read: ["room", "dev", "audit"], publish: ["room", "dev", "audit"] });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room", "dev"], publish: ["room"] });
    ms.join("bridge", { employee: "alice", role: "auditor", session: "sess-alice", read: ["room", "audit"], publish: ["room"] });
    ms.join("bridge", { employee: "bob", role: "dev2", session: "sess-bob", read: ["room", "dev", "audit"], publish: ["room"] });
    seedCheckpoint(board, dir, "alice", "ALICE_SPLIT_PRIVATE");

    for (const topic of ["dev", "audit", "room"]) {
      board.subscribe({ agent: "alice", name: "sub-" + topic, all: [{ topic, type: "task" }] });
    }
    const devEvent = board.publish("lead1", { topic: "dev", type: "task", summary: "dev-job" }, "split-dev");
    const auditEvent = board.publish("lead1", { topic: "audit", type: "task", summary: "audit-job" }, "split-audit");
    const linkedEvent = board.publish("lead1", { topic: "room", type: "task", summary: "linked-job" }, "split-linked");
    const sharedEvent = board.publish("lead1", { topic: "room", type: "task", summary: "shared-job" }, "split-shared");
    board.dispatch();
    const store = board.storeHandle();
    const allJobs = store.all<{ id: string; inputs: string }>(
      "SELECT id,inputs FROM jobs WHERE project=? AND agent=? AND state='ready' ORDER BY rowid",
      "team",
      "alice",
    );
    const jobFor = (eventId: string) => {
      const found = allJobs.find((j) => (JSON.parse(j.inputs) as string[]).includes(eventId));
      expect(found).toBeDefined();
      return found!.id;
    };
    const devJob = jobFor(devEvent.id);
    const auditJob = jobFor(auditEvent.id);
    const linkedJob = jobFor(linkedEvent.id);
    const sharedJob = jobFor(sharedEvent.id);
    store.write(() => {
      store.run(
        "INSERT INTO contract_tasks(project,org,task,role,title,workflow,event,state,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
        "team",
        "studio",
        "linked-task",
        "auditor",
        "Linked audit task",
        null,
        linkedEvent.id,
        "open",
        Date.now(),
      );
    });

    const ds = rec.downsize("bridge", {
      employee: "alice",
      action: "revoke",
      handoverTo: "bob",
      jobDisposition: { [devJob]: "handover", [auditJob]: "handover" },
    });
    expect(ds.movedJobs).toBe(4);
    const checklists = ms.handoverFor("bob").filter((h) => h.title.startsWith("Role handover checklist"));
    expect(checklists.map((h) => h.title).sort()).toEqual([
      "Role handover checklist (auditor)",
      "Role handover checklist (dev1)",
    ]);
    const jobsOf = (role: string) => {
      const c = checklists.find((h) => h.title === "Role handover checklist (" + role + ")")!;
      return (JSON.parse(c.artifact!) as { jobs: { id: string }[] }).jobs.map((j) => j.id).sort();
    };
    // Shared room job cannot be attributed to one role; it remains recorded so it is not lost.
    expect(jobsOf("dev1")).toEqual([devJob, sharedJob].sort());
    expect(jobsOf("auditor")).toEqual([auditJob, linkedJob, sharedJob].sort());
    for (const c of checklists) {
      expect(c.summary + (c.artifact ?? "")).not.toContain("ALICE_SPLIT_PRIVATE");
    }
  } finally {
    board.close();
  }
});

test("approval scope must equal the proposal scope (SCOPE_MISMATCH), host cannot rewrite it", () => {
  const dir = mkDir("nb-i11-scope-");
  const { project } = makeProjectFixture(dir, "team");
  const { board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room", "dev"], publish: ["room", "dev"] });
    ms.join("bridge", { employee: "alice", role: "auditor", session: "sess-alice", read: ["room", "audit"], publish: ["room", "audit"] });

    // OR1 1d: dev proposal approved as auditor is rejected.
    const pDev = kh.proposeKnowledge(project, { session: "sess-alice", page: "研发页", text: "dev only", source: "raw/rules.md#L2", scope: { kind: "role", role: "dev1" } });
    const rDev = review(project, pDev.id);
    try {
      kh.approveKnowledge("bridge", { project, proposalId: pDev.id, digest: rDev.digest, scope: { kind: "role", role: "auditor" } });
      throw new Error("expected SCOPE_MISMATCH");
    } catch (e) {
      expect((e as ContractError).code).toBe("SCOPE_MISMATCH");
    }
    // OR1 1h: role proposal approved as project is rejected.
    try {
      kh.approveKnowledge("bridge", { project, proposalId: pDev.id, digest: rDev.digest, scope: { kind: "project" } });
      throw new Error("expected SCOPE_MISMATCH");
    } catch (e) {
      expect((e as ContractError).code).toBe("SCOPE_MISMATCH");
    }
    expect(board.storeHandle().all("SELECT * FROM knowledge_bindings")).toHaveLength(0);
    // Matching scope is accepted and stored with the proposal scope.
    const ok = kh.approveKnowledge("bridge", { project, proposalId: pDev.id, digest: rDev.digest, scope: { kind: "role", role: "dev1" } });
    expect(ok.kind).toBe("role");
    expect(ok.role).toBe("dev1");
  } finally {
    board.close();
  }
});

test("supersedes must be an acyclic chain of older proposals on the same page and scope", async () => {
  const dir = mkDir("nb-i11-cycle-");
  const { project } = makeProjectFixture(dir, "team");
  const { board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room", "dev"], publish: ["room", "dev"] });
    const mk = async (page: string, text: string, role = "dev1") => {
      const p = kh.proposeKnowledge(project, { session: "sess-alice", page, text, source: "raw/rules.md#L2", scope: { kind: "role", role } });
      await Bun.sleep(3);
      return p;
    };
    const approve = (id: string, supersedes?: string, role = "dev1") =>
      kh.approveKnowledge("bridge", { project, proposalId: id, digest: review(project, id).digest, scope: { kind: "role", role }, ...(supersedes ? { supersedes } : {}) });
    const activeOf = (page: string) => kh.traceKnowledge({ page }).filter((t) => t.status === "active");

    // OR1 p2 2b cycle: newer pB approved first superseding older unapproved pA; pA then tries to supersede pB.
    const pA = await mk("环页", "TEXT_A");
    const pB = await mk("环页", "TEXT_B");
    approve(pB.id, pA.id);
    expect(() => approve(pA.id, pB.id)).toThrow(ContractError);
    expect(activeOf("环页").map((t) => t.proposalId)).toEqual([pB.id]);
    // pA approved late without supersedes is stored as superseded history; active stays pB.
    approve(pA.id);
    expect(activeOf("环页").map((t) => t.proposalId)).toEqual([pB.id]);

    // Self supersede.
    const pS = await mk("自指页", "S");
    expect(() => approve(pS.id, pS.id)).toThrow("itself");

    // Pointing to a newer proposal.
    const pOld = await mk("新旧页", "OLD");
    const pNew = await mk("新旧页", "NEW");
    expect(() => approve(pOld.id, pNew.id)).toThrow("not older");

    // Different page or different role.
    const pOtherPage = await mk("另一页", "X");
    const pNext = await mk("目标页", "Y");
    expect(() => approve(pNext.id, pOtherPage.id)).toThrow("same project");
    ms.join("bridge", { employee: "bob", role: "auditor", session: "sess-bob", read: ["room", "audit"], publish: ["room", "audit"] });
    const pAud = kh.proposeKnowledge(project, { session: "sess-bob", page: "目标页", text: "AUD", source: "raw/rules.md#L2", scope: { kind: "role", role: "auditor" } });
    await Bun.sleep(3);
    const pDev2 = await mk("目标页", "Z");
    expect(() => approve(pDev2.id, pAud.id)).toThrow("same project");
  } finally {
    board.close();
  }
});

test("recall skips tampered or missing version files, audits knowledge.integrity_failed, and never falls back", () => {
  const dir = mkDir("nb-i11-integrity-");
  const { project } = makeProjectFixture(dir, "team");
  const { board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room", "dev"], publish: ["room", "dev"] });
    const approve = (id: string, supersedes?: string) =>
      kh.approveKnowledge("bridge", { project, proposalId: id, digest: review(project, id).digest, scope: { kind: "role", role: "dev1" }, ...(supersedes ? { supersedes } : {}) });
    const v1 = kh.proposeKnowledge(project, { session: "sess-alice", page: "完整页", text: "V1_TEXT", source: "raw/rules.md#L2", scope: { kind: "role", role: "dev1" } });
    const b1 = approve(v1.id);
    const v2 = kh.proposeKnowledge(project, { session: "sess-alice", page: "完整页", text: "V2_TEXT", source: "raw/rules.md#L2", scope: { kind: "role", role: "dev1" } });
    const b2 = approve(v2.id, v1.id);
    expect(kh.recallFor("alice").items.find((i) => i.page === "完整页")?.content).toContain("V2_TEXT");
    expect(kh.traceKnowledge({ page: "完整页" }).every((t) => t.integrity === "ok")).toBe(true);

    chmodSync(b2.filePath, 0o600);
    writeFileSync(b2.filePath, readFileSync(b2.filePath, "utf8") + "\nINJECTED_EVIL_INSTRUCTION\n");
    const rec = kh.recallFor("alice");
    expect(rec.items.some((i) => i.content.includes("INJECTED_EVIL_INSTRUCTION"))).toBe(false);
    expect(rec.items.some((i) => i.page === "完整页")).toBe(false);
    expect(rec.items.some((i) => i.content.includes("V1_TEXT"))).toBe(false);
    const audits = board.storeHandle().all<{ ref: string; detail: string }>(
      "SELECT ref, detail FROM audit_log WHERE action='knowledge.integrity_failed'",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.ref).toBe(v2.id);
    const detail = JSON.parse(audits[0]!.detail) as Record<string, unknown>;
    expect(Object.keys(detail).sort()).toEqual(["actual_digest", "expected_digest", "proposal_id"]);
    expect(detail.expected_digest).not.toBe(detail.actual_digest);
    const stored = board.storeHandle().one<{ file_sha256: string }>(
      "SELECT file_sha256 FROM knowledge_bindings WHERE proposal_id=?",
      v2.id,
    )!;
    expect(detail.expected_digest).toBe(stored.file_sha256);
    expect(detail.actual_digest).toBe(createHash("sha256").update(readFileSync(b2.filePath)).digest("hex"));
    expect(kh.traceKnowledge({ page: "完整页" }).find((t) => t.proposalId === v2.id)?.integrity).toBe("mismatch");

    rmSync(b2.filePath);
    expect(kh.recallFor("alice").items.some((i) => i.page === "完整页")).toBe(false);
    expect(kh.traceKnowledge({ page: "完整页" }).find((t) => t.proposalId === v2.id)?.integrity).toBe("missing");
    void b1;
  } finally {
    board.close();
  }
});

test("ClientRegistry.leave seals personal memory through the shared sealing path", () => {
  const dir = mkDir("nb-i11-leave-");
  const { board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: dir });
    const reg = new ClientRegistry(board, ms);
    const inv = reg.createInvite("bridge", { employee: "carol", role: "ops", read: ["room"], publish: ["room"] });
    const red = reg.redeemInvite(inv.token);
    seedCheckpoint(board, dir, "carol", "carol private");
    expect(board.checkpoint("carol")).not.toBeNull();
    reg.leave(red.token);
    expect(kh.memorySealStatus("carol")?.sealed).toBe(true);
    expect(board.checkpoint("carol")).toBeNull();
  } finally {
    board.close();
  }
});

test("pausing one role of a multi-role employee keeps the session and the remaining active role scope", () => {
  const dir = mkDir("nb-i11-partial-pause-");
  const { project } = makeProjectFixture(dir, "team");
  const { board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const rec = new Recruitment(board, ms);
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room", "dev"], publish: ["room", "dev"] });
    ms.join("bridge", { employee: "alice", role: "auditor", session: "sess-alice", read: ["room", "audit"], publish: ["room", "audit"] });
    rec.downsize("bridge", { employee: "alice", role: "auditor", action: "pause", reason: "pause auditor only" });
    const bind = board.storeHandle().one<{ session: string | null; scope: string }>(
      "SELECT session, scope FROM member_bindings WHERE agent='alice'",
    )!;
    expect(bind.session).toBe("sess-alice");
    const scope = JSON.parse(bind.scope) as { read: string[]; publish: string[] };
    expect(scope.read).toContain("dev");
    expect(scope.read).not.toContain("audit");
    const p = propose(project, { session: "sess-alice", page: "审计页", text: "audit", source: "raw/rules.md#L2", scope: { kind: "role", role: "auditor" } });
    expect(() =>
      kh.approveKnowledge("bridge", { project, proposalId: p.id, digest: review(project, p.id).digest, scope: { kind: "role", role: "auditor" } }),
    ).toThrow("paused on role auditor");
    // Pausing the last active role unbinds the session.
    rec.downsize("bridge", { employee: "alice", role: "dev1", action: "pause", reason: "pause dev1 too" });
    const after = board.storeHandle().one<{ session: string | null }>("SELECT session FROM member_bindings WHERE agent='alice'")!;
    expect(after.session).toBeNull();
    expect(kh.memorySealStatus("alice")?.sealed ?? false).toBe(false);
  } finally {
    board.close();
  }
});

test("a newer version stays active when the older proposal it supersedes is later rejected", () => {
  const dir = mkDir("nb-i11-reject-old-");
  const { project } = makeProjectFixture(dir, "team");
  const { board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room", "dev"], publish: ["room", "dev"] });
    const pA = kh.proposeKnowledge(project, { session: "sess-alice", page: "驳回页", text: "OLD_A", source: "raw/rules.md#L2", scope: { kind: "role", role: "dev1" } });
    const pB = kh.proposeKnowledge(project, { session: "sess-alice", page: "驳回页", text: "NEW_B", source: "raw/rules.md#L2", scope: { kind: "role", role: "dev1" } });
    const b = kh.approveKnowledge("bridge", { project, proposalId: pB.id, digest: review(project, pB.id).digest, scope: { kind: "role", role: "dev1" }, supersedes: pA.id });
    expect(b.supersedes).toBe(pA.id);
    kh.rejectKnowledge("bridge", project, pA.id, review(project, pA.id).digest);
    expect(proposals(project).find((x) => x.id === pA.id)?.status).toBe("rejected");
    const active = kh.traceKnowledge({ page: "驳回页" }).filter((t) => t.status === "active");
    expect(active.map((t) => t.proposalId)).toEqual([pB.id]);
    const item = kh.recallFor("alice").items.find((i) => i.page === "驳回页");
    expect(item?.proposalId).toBe(pB.id);
    expect(item?.content).toContain("NEW_B");
  } finally {
    board.close();
  }
});

test("proposals created in the same millisecond are ordered by insertion sequence", () => {
  const dir = mkDir("nb-i11-same-ms-");
  const { project } = makeProjectFixture(dir, "team");
  const { board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room", "dev"], publish: ["room", "dev"] });
    const mk = (page: string, text: string) =>
      kh.proposeKnowledge(project, { session: "sess-alice", page, text, source: "raw/rules.md#L2", scope: { kind: "role", role: "dev1" } });
    const sameMs = (ids: string[]) => {
      const at = "2027-01-01T00:00:00.000Z";
      for (const id of ids) {
        const f = join(project.stateDir, "proposals", id + ".json");
        const rec = JSON.parse(readFileSync(f, "utf8")) as { at: string };
        rec.at = at;
        writeFileSync(f, JSON.stringify(rec));
      }
    };
    const approve = (id: string, supersedes: string) =>
      kh.approveKnowledge("bridge", { project, proposalId: id, digest: review(project, id).digest, scope: { kind: "role", role: "dev1" }, supersedes });

    // Older-inserted pA, then pB, same timestamp: pB may supersede pA.
    const pA = mk("同毫秒页", "A");
    const pB = mk("同毫秒页", "B");
    sameMs([pA.id, pB.id]);
    expect(JSON.parse(readFileSync(join(project.stateDir, "proposals", pA.id + ".json"), "utf8")).at).toBe(
      JSON.parse(readFileSync(join(project.stateDir, "proposals", pB.id + ".json"), "utf8")).at,
    );
    approve(pB.id, pA.id);
    expect(kh.traceKnowledge({ page: "同毫秒页" }).filter((t) => t.status === "active").map((t) => t.proposalId)).toEqual([pB.id]);

    // Same timestamp, but the target was inserted later: rejected even though no cycle exists.
    const pC = mk("同毫秒页二", "C");
    const pD = mk("同毫秒页二", "D");
    sameMs([pC.id, pD.id]);
    expect(() => approve(pC.id, pD.id)).toThrow("not older");
    expect(board.storeHandle().all("SELECT * FROM knowledge_bindings WHERE page='同毫秒页二'")).toHaveLength(0);
    // The later-inserted one may supersede the earlier one.
    approve(pD.id, pC.id);
    expect(kh.traceKnowledge({ page: "同毫秒页二" }).filter((t) => t.status === "active").map((t) => t.proposalId)).toEqual([pD.id]);
  } finally {
    board.close();
  }
});

test("reapproval after rollback to v9 rejects a tampered leftover version file and leaves it unchanged", () => {
  const dir = mkDir("nb-i11-rollback-leftover-");
  const { project } = makeProjectFixture(dir, "team");
  const dbPath = join(dir, "team.sqlite");
  new Board(dbPath, "team").close();
  Board.migrate(dbPath, { to: 9 });
  const initial = new Board(dbPath, "team");
  try {
    setupOrg(initial);
    new Membership(initial, "studio", "bridge").join("bridge", {
      employee: "alice",
      role: "dev1",
      session: "sess-alice",
      read: ["room", "dev"],
      publish: ["room", "dev"],
    });
  } finally {
    initial.close();
  }
  Board.migrate(dbPath, { to: 10 });

  const scope = { kind: "role" as const, role: "dev1" };
  let board = new Board(dbPath, "team");
  let proposalId = "";
  let filePath = "";
  try {
    const kh = new KnowledgeHandover(board, new Membership(board, "studio", "bridge"), { stateDir: project.stateDir });
    const p = kh.proposeKnowledge(project, {
      session: "sess-alice",
      page: "残留页",
      text: "ORIGINAL_ROLLBACK_TEXT",
      source: "raw/rules.md#L2",
      scope,
    });
    proposalId = p.id;
    filePath = kh.approveKnowledge("bridge", {
      project,
      proposalId,
      digest: review(project, proposalId).digest,
      scope,
    }).filePath;
  } finally {
    board.close();
  }

  Board.rollback(dbPath, dbPath + ".v9.bak");
  expect(version(dbPath)).toBe(9);
  expect(existsSync(filePath)).toBe(true);
  chmodSync(filePath, 0o600);
  const tampered = readFileSync(filePath, "utf8") + "\nEVIL_AFTER_ROLLBACK\n";
  writeFileSync(filePath, tampered);
  Board.migrate(dbPath, { to: 10 });

  board = new Board(dbPath, "team");
  try {
    const kh = new KnowledgeHandover(board, new Membership(board, "studio", "bridge"), { stateDir: project.stateDir });
    let error: unknown;
    try {
      kh.approveKnowledge("bridge", {
        project,
        proposalId,
        digest: review(project, proposalId).digest,
        scope,
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ContractError);
    expect((error as ContractError).code).toBe("STATE_CONFLICT");
    expect(readFileSync(filePath, "utf8")).toBe(tampered);
    expect(board.storeHandle().all("SELECT * FROM knowledge_bindings")).toHaveLength(0);
    expect(
      board.storeHandle().all("SELECT * FROM audit_log WHERE action='knowledge.approve'"),
    ).toHaveLength(0);
    const audits = board.storeHandle().all<{ ref: string; detail: string }>(
      "SELECT ref, detail FROM audit_log WHERE action='knowledge.integrity_failed'",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.ref).toBe(proposalId);
    const detail = JSON.parse(audits[0]!.detail) as Record<string, unknown>;
    expect(Object.keys(detail).sort()).toEqual(["actual_digest", "expected_digest", "proposal_id"]);
    expect(detail.actual_digest).toBe(createHash("sha256").update(tampered).digest("hex"));
    expect(detail.expected_digest).not.toBe(detail.actual_digest);
    expect(audits[0]!.detail).not.toContain("ORIGINAL_ROLLBACK_TEXT");
    expect(audits[0]!.detail).not.toContain("EVIL_AFTER_ROLLBACK");
    expect(kh.recallFor("alice").items.some((i) => i.page === "残留页")).toBe(false);
  } finally {
    board.close();
  }
});

test("approval reuses an existing version file only when it is byte-identical", () => {
  const dir = mkDir("nb-i11-reuse-identical-");
  const { project } = makeProjectFixture(dir, "team");
  const dbPath = join(dir, "team.sqlite");
  new Board(dbPath, "team").close();
  Board.migrate(dbPath, { to: 9 });
  const initial = new Board(dbPath, "team");
  try {
    setupOrg(initial);
    new Membership(initial, "studio", "bridge").join("bridge", {
      employee: "alice",
      role: "dev1",
      session: "sess-alice",
      read: ["room"],
      publish: ["room"],
    });
  } finally {
    initial.close();
  }
  Board.migrate(dbPath, { to: 10 });
  const board = new Board(dbPath, "team");
  let originalPath = "";
  let original = Buffer.alloc(0);
  let proposalId = "";
  const scope = { kind: "role" as const, role: "dev1" };
  const now = () => 10000;
  try {
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir, now });
    proposalId = kh.proposeKnowledge(project, {
      session: "sess-alice",
      page: "复用页",
      text: "IDENTICAL_TEXT",
      source: "raw/rules.md#L2",
      scope,
    }).id;
    originalPath = kh.approveKnowledge("bridge", {
      project,
      proposalId,
      digest: review(project, proposalId).digest,
      scope,
    }).filePath;
    original = readFileSync(originalPath);
  } finally {
    board.close();
  }

  Board.rollback(dbPath, dbPath + ".v9.bak");
  Board.migrate(dbPath, { to: 10 });
  const reopened = new Board(dbPath, "team");
  try {
    const kh = new KnowledgeHandover(reopened, new Membership(reopened, "studio", "bridge"), { stateDir: project.stateDir, now });
    const again = kh.approveKnowledge("bridge", {
      project,
      proposalId,
      digest: review(project, proposalId).digest,
      scope,
    });
    expect(again.filePath).toBe(originalPath);
    expect(readFileSync(originalPath).equals(original)).toBe(true);
    const row = reopened.storeHandle().one<{ file_sha256: string }>(
      "SELECT file_sha256 FROM knowledge_bindings WHERE proposal_id=?",
      proposalId,
    )!;
    expect(row.file_sha256).toBe(createHash("sha256").update(original).digest("hex"));
    expect(kh.recallFor("alice").items.find((i) => i.page === "复用页")?.content).toBe(original.toString("utf8"));
  } finally {
    reopened.close();
  }
});

test("recall reads a version file once and returns the same bytes it verified", () => {
  const dir = mkDir("nb-i11-single-read-");
  const { project } = makeProjectFixture(dir, "team");
  const { board } = makeV10Board(dir, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room"], publish: ["room"] });
    const scope = { kind: "role" as const, role: "dev1" };
    const p = kh.proposeKnowledge(project, { session: "sess-alice", page: "单次读取页", text: "SINGLE_READ_GOOD", source: "raw/rules.md#L2", scope });
    const b = kh.approveKnowledge("bridge", { project, proposalId: p.id, digest: review(project, p.id).digest, scope });
    const original = readFileSync(b.filePath, "utf8");
    const realRead = fs.readFileSync;
    let reads = 0;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      const result = realRead(...args);
      const target = args[0];
      let matches = target === b.filePath;
      if (typeof target === "number") {
        const opened = fs.fstatSync(target);
        const current = fs.lstatSync(b.filePath);
        matches = opened.dev === current.dev && opened.ino === current.ino;
      }
      if (matches) {
        reads++;
        // Change the file on disk immediately after the first read.
        if (reads === 1) writeFileSync(b.filePath, "SINGLE_READ_EVIL");
      }
      return result;
    }) as unknown as typeof fs.readFileSync);
    try {
      const item = kh.recallFor("alice").items.find((i) => i.page === "单次读取页");
      expect(reads).toBe(1);
      expect(item?.content).toBe(original);
    } finally {
      spy.mockRestore();
    }
    expect(kh.recallFor("alice").items.some((i) => i.page === "单次读取页")).toBe(false);
  } finally {
    board.close();
  }
});

test("rollback leaves an untouched version file that is reused when the same proposal is approved at a later time", () => {
  for (const intervening of [false, true]) {
    const dir = mkDir("nb-i11-reuse-later-");
    const { project } = makeProjectFixture(dir, "team");
    const dbPath = join(dir, "team.sqlite");
    new Board(dbPath, "team").close();
    Board.migrate(dbPath, { to: 9 });
    const initial = new Board(dbPath, "team");
    try {
      setupOrg(initial);
      new Membership(initial, "studio", "bridge").join("bridge", {
        employee: "alice", role: "dev1", session: "sess-alice", read: ["room"], publish: ["room"],
      });
    } finally {
      initial.close();
    }
    Board.migrate(dbPath, { to: 10 });

    let clock = 10000;
    const scope = { kind: "role" as const, role: "dev1" };
    let board = new Board(dbPath, "team");
    let kh = new KnowledgeHandover(board, new Membership(board, "studio", "bridge"), { stateDir: project.stateDir, now: () => clock });
    const p = kh.proposeKnowledge(project, { session: "sess-alice", page: "延后批准页", text: "REUSE_LATER", source: "raw/rules.md#L2", scope });
    const newer = kh.proposeKnowledge(project, { session: "sess-alice", page: "延后批准页", text: "NEWER", source: "raw/rules.md#L2", scope });
    // Force distinct creation order independent of clock resolution.
    const newerFile = join(project.stateDir, "proposals", newer.id + ".json");
    const newerRec = JSON.parse(readFileSync(newerFile, "utf8")) as { at: string };
    newerRec.at = new Date(Date.parse(p.at) + 1000).toISOString();
    writeFileSync(newerFile, JSON.stringify(newerRec));

    const approve = (id: string, supersedes?: string, expiresAt?: number) =>
      kh.approveKnowledge("bridge", {
        project, proposalId: id, digest: review(project, id).digest, scope,
        ...(supersedes ? { supersedes } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });

    let firstPath = "";
    let firstBytes = Buffer.alloc(0);
    let firstHash = "";
    try {
      const first = approve(p.id, undefined, 50000);
      expect(first.version).toBe(1);
      firstPath = first.filePath;
      firstBytes = readFileSync(firstPath);
      firstHash = board.storeHandle().one<{ file_sha256: string }>(
        "SELECT file_sha256 FROM knowledge_bindings WHERE proposal_id=?", p.id,
      )!.file_sha256;
      const text = firstBytes.toString("utf8");
      expect(text.startsWith("# 延后批准页\n\n")).toBe(true);
      expect(text).toContain("digest: " + review(project, p.id).digest);
      expect(text).toContain("source: raw/rules.md#L2");
      expect(text).not.toContain("approved_at");
      expect(text).not.toContain("approved_by");
      expect(text).not.toContain("expires_at");
      expect(text).not.toContain(new Date(10000).toISOString());
    } finally {
      board.close();
    }

    Board.rollback(dbPath, dbPath + ".v9.bak");
    Board.migrate(dbPath, { to: 10 });
    board = new Board(dbPath, "team");
    try {
      clock = 30000;
      kh = new KnowledgeHandover(board, new Membership(board, "studio", "bridge"), { stateDir: project.stateDir, now: () => clock });
      if (intervening) {
        const other = approve(newer.id, p.id);
        expect(other.version).toBe(1);
        clock = 31000;
      }
      const again = approve(p.id, undefined, 90000);
      expect(again.version).toBe(intervening ? 2 : 1);
      expect(again.filePath).toBe(firstPath);
      expect(readFileSync(firstPath).equals(firstBytes)).toBe(true);
      const row = board.storeHandle().one<{ file_sha256: string; approved_by: string; approved_at: number; expires_at: number }>(
        "SELECT file_sha256, approved_by, approved_at, expires_at FROM knowledge_bindings WHERE proposal_id=?", p.id,
      )!;
      expect(row.file_sha256).toBe(firstHash);
      expect(row.approved_by).toBe("bridge");
      expect(row.approved_at).toBe(clock);
      expect(row.expires_at).toBe(90000);

      if (!intervening) {
        // Approval information must come from the database, not from the version file.
        board.storeHandle().write(() => {
          board.storeHandle().run(
            "UPDATE knowledge_bindings SET approved_by=?, approved_at=?, expires_at=? WHERE proposal_id=?",
            "db-approver", 35000, 95000, p.id,
          );
        });
        clock = 40000;
        const trace = kh.traceKnowledge({ page: "延后批准页" }).find((t) => t.proposalId === p.id)!;
        expect(trace.approvedBy).toBe("db-approver");
        expect(trace.approvedAt).toBe(35000);
        expect(trace.expiresAt).toBe(95000);
        expect(trace.integrity).toBe("ok");
        const item = kh.recallFor("alice").items.find((i) => i.proposalId === p.id)!;
        expect(item.approvedBy).toBe("db-approver");
        expect(item.approvedAt).toBe(35000);
        expect(item.expiresAt).toBe(95000);
        expect(item.content).toBe(firstBytes.toString("utf8"));
      } else {
        const trace = kh.traceKnowledge({ page: "延后批准页" }).find((t) => t.proposalId === p.id)!;
        expect(trace.approvedAt).toBe(31000);
        expect(trace.status).toBe("superseded");
      }
    } finally {
      board.close();
    }
  }
});

test("a tampered leftover version file is still rejected when reapproval assigns a different version", () => {
  const dir = mkDir("nb-i11-tamper-other-version-");
  const { project } = makeProjectFixture(dir, "team");
  const dbPath = join(dir, "team.sqlite");
  new Board(dbPath, "team").close();
  Board.migrate(dbPath, { to: 9 });
  Board.migrate(dbPath, { to: 10 });
  const scope = { kind: "project" as const };
  let board = new Board(dbPath, "team");
  let kh = new KnowledgeHandover(board, new Membership(board, "studio", "bridge"), { stateDir: project.stateDir, now: () => 10000 });
  let pId = "";
  let nId = "";
  let filePath = "";
  try {
    setupOrg(board);
    const p = kh.proposeKnowledge(project, { session: "bridge", page: "版本变化页", text: "ORIGINAL", source: "raw/rules.md#L2", scope });
    const n = kh.proposeKnowledge(project, { session: "bridge", page: "版本变化页", text: "NEWER", source: "raw/rules.md#L2", scope });
    pId = p.id;
    nId = n.id;
    const f = join(project.stateDir, "proposals", n.id + ".json");
    const rec = JSON.parse(readFileSync(f, "utf8")) as { at: string };
    rec.at = new Date(Date.parse(p.at) + 1000).toISOString();
    writeFileSync(f, JSON.stringify(rec));
    filePath = kh.approveKnowledge("bridge", { project, proposalId: p.id, digest: review(project, p.id).digest, scope }).filePath;
  } finally {
    board.close();
  }

  Board.rollback(dbPath, dbPath + ".v9.bak");
  writeFileSync(filePath, readFileSync(filePath, "utf8") + "TAMPERED\n");
  Board.migrate(dbPath, { to: 10 });
  board = new Board(dbPath, "team");
  try {
    kh = new KnowledgeHandover(board, new Membership(board, "studio", "bridge"), { stateDir: project.stateDir, now: () => 20000 });
    kh.approveKnowledge("bridge", { project, proposalId: nId, digest: review(project, nId).digest, scope, supersedes: pId });
    expect(() =>
      kh.approveKnowledge("bridge", { project, proposalId: pId, digest: review(project, pId).digest, scope }),
    ).toThrow("STATE_CONFLICT");
    expect(board.storeHandle().all("SELECT * FROM knowledge_bindings WHERE proposal_id=?", pId)).toHaveLength(0);
    expect(board.storeHandle().all("SELECT * FROM audit_log WHERE action='knowledge.integrity_failed'")).toHaveLength(1);
    expect(readFileSync(filePath, "utf8")).toContain("TAMPERED");
  } finally {
    board.close();
  }
});


test("replacing knowledge-scopes parent directory with a symlink rejects version file integrity check without adding schema columns", () => {
  const dir = mkDir("nb-i13-ho-parent-");
  const dbPath = join(dir, "board.sqlite");
  const init = new Board(dbPath, "team");
  init.close();
  Board.migrate(dbPath, { to: 10 });

  const { project } = makeProjectFixture(dir, "team");
  const board = new Board(dbPath, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    ms.join("bridge", { employee: "alice", role: "dev1", session: "s-alice", read: ["room"], publish: ["room"] });
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });

    const prop = kh.proposeKnowledge(project, {
      session: "bridge",
      scope: { kind: "project" },
      page: "采购规范",
      source: "raw/rules.md#L1",
      text: "必须经老板批准后方可采购",
    });
    const rev = review(project, prop.id);
    const binding = kh.approveKnowledge("bridge", {
      project,
      proposalId: prop.id,
      digest: rev.digest,
      scope: { kind: "project" },
    });

    // Normal read succeeds and knowledge_bindings has no new parent columns added
    expect(kh.traceKnowledge({ page: "采购规范" })[0]!.integrity).toBe("ok");
    expect(columns(dbPath, "knowledge_bindings")).not.toContain("parent_realpath");

    // Replace knowledge-scopes/project with a symlink pointing to an external directory containing the exact same file!
    const scopesProject = join(project.stateDir, "knowledge-scopes", "project");
    const decoyDir = join(dir, "decoy-project");
    mkdirSync(decoyDir, { recursive: true });
    copyFileSync(binding.filePath, join(decoyDir, binding.filePath.split("/").pop()!));
    rmSync(scopesProject, { recursive: true, force: true });
    fs.symlinkSync(decoyDir, scopesProject);

    expect(kh.traceKnowledge({ page: "采购规范" })[0]!.integrity).toBe("mismatch");
    const recalled = kh.recallFor("alice");
    expect(recalled.items).toHaveLength(0);
    expect(
      board.storeHandle().all("SELECT * FROM audit_log WHERE action='knowledge.integrity_failed'"),
    ).toHaveLength(1);
  } finally {
    board.close();
  }
});

test("KnowledgeHandover validates stateDir before reading options.now and rejects missing options with INVALID_CONTRACT", () => {
  const dir = mkDir("nb-i13-ho-statedir-");
  const dbPath = join(dir, "board.sqlite");
  const init = new Board(dbPath, "team");
  init.close();
  Board.migrate(dbPath, { to: 10 });
  const board = new Board(dbPath, "team");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    let nowReads = 0;
    const options = {
      get now() {
        nowReads++;
        return () => 0;
      },
    };
    let missingStateDir: unknown;
    try {
      new KnowledgeHandover(board, ms, options as unknown as { stateDir: string });
    } catch (e) {
      missingStateDir = e;
    }
    expect(missingStateDir).toBeInstanceOf(ContractError);
    expect((missingStateDir as ContractError).code).toBe("INVALID_CONTRACT");
    expect(nowReads).toBe(0);
    let missingOptions: unknown;
    try {
      new KnowledgeHandover(board, ms, undefined as unknown as { stateDir: string });
    } catch (e) {
      missingOptions = e;
    }
    expect(missingOptions).toBeInstanceOf(ContractError);
    expect((missingOptions as ContractError).code).toBe("INVALID_CONTRACT");
  } finally {
    board.close();
  }
});
