import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import * as notify from "../src/notify";
import { ClientRegistry } from "../src/client-auth";
import { Membership } from "../src/neo/membership";
import { IdentityStore, identityStorePath } from "../src/identity";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "nb33-g5-"));
  dirs.push(dir);
  const dbPath = join(dir, "board.sqlite");
  const init = new Board(dbPath, "shop");
  init.close();
  Board.migrate(dbPath, { to: 11 });
  const board = new Board(dbPath, "shop");
  board.contracts.createOrganization({
    v: 2,
    project: "shop",
    org: "studio",
    by: "bridge",
    roles: { manager: ["dispatch", "submit"], maker: ["submit"] },
  });
  const membership = new Membership(board, "studio", "bridge");
  membership.join("bridge", { employee: "mgr-int", role: "manager", session: "s1", read: ["room"], publish: ["room"] });
  membership.join("bridge", { employee: "maker1", role: "maker", session: "s2", read: ["room"], publish: ["room"] });
  const registry = new ClientRegistry(board, membership);
  return { dir, dbPath, board, membership, registry };
}

function jobsFor(board: Board, agent: string) {
  return board
    .storeHandle()
    .all<{ dedup: string; state: string }>(
      "SELECT dedup,state FROM jobs WHERE project=? AND agent=? AND dedup LIKE 'new-project:%' ORDER BY dedup",
      "shop",
      agent,
    );
}
function audits(board: Board) {
  return board
    .storeHandle()
    .all<{ agent: string; ref: string }>(
      "SELECT agent,ref FROM audit_log WHERE project=? AND action='project.new_notified' ORDER BY agent",
      "shop",
    );
}

test("G5: publishing a new project notifies subscribed managers once, including replay", async () => {
  const { dbPath, board } = setup();
  try {
    board.contracts.createOrganization({
      v: 2,
      project: "shop",
      org: "studio3",
      by: "bridge",
      roles: { manager: ["dispatch", "submit"] },
    });
    const registry = new ClientRegistry(board, new Membership(board, "studio3", "bridge"));
    await registry.registerExternalMember("bridge", {
      employee: "steve",
      labels: ["决策"],
      read: ["room"],
      publish: ["room"],
    });
    const { token } = registry.createInvite("bridge", {
      employee: "steve",
      role: "manager",
      name: "steve",
      read: ["room"],
      publish: ["room"],
    });
    registry.redeemInvite(token, { channel: "network" });

    board.subscribe({ agent: "mgr-int", name: "np", all: [{ topic: "room", type: "project.new" }] });
    board.subscribe({ agent: "steve", name: "np", all: [{ topic: "room", type: "project.new" }] });
    board.subscribe({ agent: "maker1", name: "np", all: [{ topic: "room", type: "project.new" }] });
    board.contracts.createOrganization({
    v: 2,
    project: "shop",
    org: "studio2",
    by: "bridge",
    roles: { manager: ["dispatch", "submit"] },
  });
  const membership2 = new Membership(board, "studio2", "bridge");
  membership2.join("bridge", { employee: "mgr-late", role: "manager", session: "s3", read: ["room"], publish: ["room"] });
  board.contracts.createOrganization({
    v: 2,
    project: "shop",
    org: "studio3",
    by: "bridge",
    roles: { manager: ["dispatch", "submit"] },
  });

    const store = IdentityStore.open(identityStorePath(dbPath), { boardPath: dbPath, adminSubs: ["sub-a"] });
    try {
      const human = store.upsertFromOidc({ sub: "sub-a", email: "a@example.com", name: "A" });
      const first = store.createOrGetNewProject(human, { topic: "hello", projectNumber: "P0001" }, board);
      expect(first.created).toBe(true);
      const factId = first.project.factId!;
      expect(jobsFor(board, "mgr-int").map((j) => j.dedup)).toEqual(["new-project:" + factId + ":mgr-int"]);
      expect(jobsFor(board, "steve")).toHaveLength(0);
      expect(jobsFor(board, "maker1")).toHaveLength(0);
      expect(jobsFor(board, "mgr-late")).toHaveLength(0);
      expect(audits(board).map((a) => a.agent)).toEqual(["mgr-int", "steve"]);

      const repeat = store.createOrGetNewProject(human, { topic: "hello", projectNumber: "P0001" }, board);
      expect(repeat.created).toBe(false);
      // Replay after the identity row is lost: the board returns the existing fact and notifies again.
      const idb = new Database(identityStorePath(dbPath));
      idb.exec("DELETE FROM new_projects");
      idb.close();
      const replay = store.createOrGetNewProject(human, { topic: "hello", projectNumber: "P0001" }, board);
      expect(replay.created).toBe(true);
      expect(replay.project.factId).toBe(factId);
      expect(board.history().filter((f) => f.type === "project.new")).toHaveLength(1);
      expect(jobsFor(board, "mgr-int")).toHaveLength(1);
      expect(audits(board)).toHaveLength(2);

      board.dispatch();
      expect(jobsFor(board, "mgr-int")).toHaveLength(1);
      expect(audits(board).filter((a) => a.agent === "steve")).toHaveLength(1);
      expect(audits(board).some((a) => a.agent === "maker1" || a.agent === "mgr-late")).toBe(false);
    } finally {
      store.close();
    }
  } finally {
    board.close();
  }
});

test("G5: failed publish leaves no notification, and concurrent publishers notify once", async () => {
  const { dbPath, board } = setup();
  try {
    board.subscribe({ agent: "mgr-int", name: "np", all: [{ topic: "room", type: "project.new" }] });
    const store = IdentityStore.open(identityStorePath(dbPath), { boardPath: dbPath, adminSubs: ["sub-a"] });
    const human = store.upsertFromOidc({ sub: "sub-a", email: "a@example.com", name: "A" });
    const raw = new Database(dbPath);
    raw.exec(
      "CREATE TRIGGER fail_notify BEFORE INSERT ON jobs WHEN NEW.dedup LIKE 'new-project:%' BEGIN SELECT RAISE(ABORT, 'forced notify failure'); END;",
    );
    expect(() => store.createOrGetNewProject(human, { topic: "fail", projectNumber: "P0002" }, board)).toThrow();
    expect(board.history().filter((f) => f.type === "project.new")).toHaveLength(0);
    expect(jobsFor(board, "mgr-int")).toHaveLength(0);
    expect(audits(board)).toHaveLength(0);
    raw.exec("DROP TRIGGER fail_notify");
    raw.close();
    store.close();
    board.close();

    const script = join(import.meta.dir, "runtime-g5-publisher.ts");
    const kids = [0, 1].map(() =>
      Bun.spawn(["bun", script, dbPath], { stdout: "pipe", stderr: "pipe" }),
    );
    const outputs = await Promise.all(kids.map(async (k) => {
      const out = await new Response(k.stdout).text();
      const err = await new Response(k.stderr).text();
      const code = await k.exited;
      return { out, err, code };
    }));
    const ok = outputs.filter((o) => o.code === 0);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const o of outputs) {
      if (o.code !== 0) expect(o.err).toContain("UNIQUE constraint failed");
    }

    const check = new Board(dbPath, "shop");
    try {
      expect(check.history().filter((f) => f.type === "project.new")).toHaveLength(1);
      expect(jobsFor(check, "mgr-int")).toHaveLength(1);
      expect(audits(check)).toHaveLength(1);
    } finally {
      check.close();
    }
  } catch (e) {
    try { board.close(); } catch {}
    throw e;
  }
});

test("G5: internal manager new-project job is claimed ahead of an earlier work job", async () => {
  const { dbPath, board } = setup();
  try {
    board.subscribe({ agent: "mgr-int", name: "np", all: [{ topic: "room", type: "project.new" }] });
    board.subscribe({ agent: "mgr-int", name: "tasks", all: [{ topic: "room", type: "task" }] });
    board.publish("maker1", { topic: "room", type: "task", summary: "先到的工作" }, "work-first");
    board.dispatch();
    const store = IdentityStore.open(identityStorePath(dbPath), { boardPath: dbPath, adminSubs: ["sub-a"] });
    try {
      const human = store.upsertFromOidc({ sub: "sub-a", email: "a@example.com", name: "A" });
      const created = store.createOrGetNewProject(human, { topic: "hello", projectNumber: "P0100" }, board);
      expect(created.created).toBe(true);
      const factId = created.project.factId!;
      const jobs = jobsFor(board, "mgr-int");
      expect(jobs.map((j) => j.dedup)).toEqual(["new-project:" + factId + ":mgr-int"]);
      expect(jobs[0]!.state).toBe("ready");
      const claimed = board.claim("mgr-int");
      expect(claimed).not.toBeNull();
      expect(claimed!.inputs[0]!.id).toBe(factId);
      const notified = audits(board).filter((a) => a.agent === "mgr-int");
      expect(notified.map((a) => a.ref)).toEqual(["new-project:" + factId + ":mgr-int"]);
    } finally {
      store.close();
    }
  } finally {
    board.close();
  }
});

test("G5: internal manager new-project:<factId>:<member> job is critical", async () => {
  const { dbPath, board } = setup();
  try {
    board.subscribe({ agent: "mgr-int", name: "np", all: [{ topic: "room", type: "project.new" }] });
    board.subscribe({ agent: "mgr-int", name: "tasks", all: [{ topic: "room", type: "task" }] });
    board.publish("maker1", { topic: "room", type: "task", summary: "先到的工作" }, "work-first");
    const store = IdentityStore.open(identityStorePath(dbPath), { boardPath: dbPath, adminSubs: ["sub-a"] });
    try {
      const human = store.upsertFromOidc({ sub: "sub-a", email: "a@example.com", name: "A" });
      const created = store.createOrGetNewProject(human, { topic: "hello", projectNumber: "P0200" }, board);
      const factId = created.project.factId!;
      const key = "new-project:" + factId + ":mgr-int";
      board.dispatch();

      const jobs = board
        .storeHandle()
        .all<{ dedup: string; state: string }>(
          "SELECT dedup,state FROM jobs WHERE project=? AND agent=? ORDER BY dedup",
          "shop",
          "mgr-int",
        );
      expect(jobs.some((j) => j.dedup === key && j.state === "ready")).toBe(true);
      expect(jobs.some((j) => j.dedup.startsWith("digest:"))).toBe(false);

      const detail = board
        .storeHandle()
        .one<{ detail: string }>(
          "SELECT detail FROM audit_log WHERE project=? AND action='project.new_notified' AND agent=? AND ref=?",
          "shop",
          "mgr-int",
          key,
        );
      expect(JSON.parse(detail!.detail)).toEqual({ event: factId, channel: "job", tier: "critical" });

      const before = notify.report(board.storeHandle());
      expect(before.critical.total).toBe(1);
      expect(before.critical.undelivered).toBe(1);

      const claimed = board.claim("mgr-int");
      expect(claimed).not.toBeNull();
      expect(claimed!.inputs[0]!.id).toBe(factId);
      const row = board
        .storeHandle()
        .one<{ dedup: string }>("SELECT dedup FROM jobs WHERE project=? AND id=?", "shop", claimed!.id);
      expect(row!.dedup).toBe(key);

      const after = notify.report(board.storeHandle());
      const delivery = after.deliveries.find((d) => d.job === claimed!.id);
      expect(delivery?.tier).toBe("critical");
      expect(after.critical.total).toBe(1);
      expect(after.critical.delivered).toBe(1);
    } finally {
      store.close();
    }
  } finally {
    board.close();
  }
});
