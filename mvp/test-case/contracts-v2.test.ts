import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
import { copyFileSync, existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as OldStorage from "./fixtures/storage-v1.0.4";
import { Store } from "../src/storage";
import { Board } from "../src/board";
import { BOARD_SCHEMA_VERSION } from "../src/storage";
import { Goals } from "../src/goals";
import { neoMailbox, online, Room } from "../src/neo/room";
import {
  ContractError,
  ContractsV2,
  type Capability,
  type DispatchInput,
  type CreateOrgInput,
} from "../src/contracts-v2";

const ROLES: Record<string, Capability[]> = {
  sales: ["dispatch"],
  fulfillment: ["submit"],
  qa: ["accept"],
  finance: ["settle"],
};

function workspace(name: string) {
  return mkdtempSync(join(tmpdir(), "contracts-v2-" + name + "-"));
}

function setupOrderBoard(boardPath: string) {
  const board = new Board(boardPath, "orders");
  board.register({ agent: "buyer", read: [], publish: ["order"] });
  board.register({ agent: "bob", read: ["order"], publish: ["order"] });
  board.subscribe({
    agent: "bob",
    name: "orders",
    all: [{ topic: "order", type: "order.placed", from: "buyer" }],
  });
  return board;
}

function createLegacyV1(path: string) {
  const db = new Database(path);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE orgs(project TEXT NOT NULL, org TEXT NOT NULL, creator TEXT NOT NULL, roles TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(project, org));
    CREATE TABLE roles(project TEXT NOT NULL, org TEXT NOT NULL, role TEXT NOT NULL, agent TEXT NOT NULL, generation INTEGER NOT NULL, appointed_by TEXT NOT NULL, appointed_at INTEGER NOT NULL, PRIMARY KEY(project, org, role));
    CREATE TABLE tasks(project TEXT NOT NULL, org TEXT NOT NULL, task TEXT NOT NULL, role TEXT NOT NULL, title TEXT NOT NULL, workflow TEXT, event TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(project, org, task));
    CREATE TABLE submissions(project TEXT NOT NULL, org TEXT NOT NULL, task TEXT NOT NULL, version INTEGER NOT NULL, author TEXT NOT NULL, artifact TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(project, org, task, version));
    CREATE TABLE reviews(project TEXT NOT NULL, org TEXT NOT NULL, task TEXT NOT NULL, version INTEGER NOT NULL, actor TEXT NOT NULL, verdict TEXT NOT NULL, evidence TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(project, org, task, version));
    INSERT INTO orgs VALUES ('orders','shop','owner','{"fulfillment":["submit"],"qa":["accept"],"sales":["dispatch"]}',500);
    INSERT INTO roles VALUES ('orders','shop','sales','alice',1,'owner',500),('orders','shop','fulfillment','bob',1,'owner',500),('orders','shop','qa','carol',1,'owner',500);
    INSERT INTO tasks VALUES ('orders','shop','legacy-1','fulfillment','legacy job',NULL,NULL,'ACCEPTED',600);
    INSERT INTO submissions VALUES ('orders','shop','legacy-1',1,'bob','s3://legacy/artifact-1',700);
    INSERT INTO reviews VALUES ('orders','shop','legacy-1',1,'carol','accepted','checked',800);
    PRAGMA user_version=1;
  `);
  db.close();
}

test("one simulated order links event, task, review and P&L; ACK, acceptance and outcome are distinct", () => {
  const dir = workspace("order");
  const boardPath = join(dir, "board.sqlite");
  const ledgerPath = join(dir, "contracts.sqlite");
  const now = 1_000_000;
  const board = setupOrderBoard(boardPath);
  const ledger = new ContractsV2(ledgerPath, "orders", {
    boardDb: boardPath,
    leaseMs: 60_000,
    now: () => now,
  });
  try {
    const created = ledger.createOrganization({
      v: 2,
      project: "orders",
      org: "shop",
      by: "owner",
      roles: ROLES,
    });
    expect(created.org).toBe("shop");
    // idempotent create
    expect(ledger.createOrganization({ v: 2, project: "orders", org: "shop", by: "owner", roles: ROLES }).org).toBe("shop");
    for (const [role, agent] of [
      ["sales", "alice"],
      ["fulfillment", "bob"],
      ["qa", "carol"],
      ["finance", "dave"],
    ] as const)
      expect(ledger.appoint({ v: 2, project: "orders", org: "shop", by: "owner", role, agent }).generation).toBe(1);

    // 1) Board event -> delivery job -> ACK
    const order = board.publish(
      "buyer",
      { topic: "order", type: "order.placed", summary: "order 1024: 2 widgets, 12000 minor units" },
      "order-1024",
    );
    board.dispatch();
    const job = board.claim("bob")!;
    expect(job.inputs[0].id).toBe(order.id);
    board.complete(job, {
      topic: "order",
      type: "order.result",
      summary: "picked and packed for order 1024",
      artifacts: [{ uri: "s3://orders/1024/invoice.txt", version: "1" }],
    });
    const ackEvent = board.history().find((f) => f.type === "order.result")!;
    expect(ackEvent).toBeTruthy();
    expect(board.audit().some((r) => r.action === "ack")).toBe(true);

    // 2) contract dispatch: same workflow/event, stable business action id
    const action = "order-1024:fulfil";
    const dispatch = ledger.dispatch({
      v: 2,
      project: "orders",
      org: "shop",
      actor: { agent: "alice", role: "sales", generation: 1 },
      action,
      task: "task-1024",
      title: "fulfil order 1024",
      role: "fulfillment",
      workflow: order.workflow,
      event: order.id,
    });
    expect(dispatch.workflow).toBe(order.id);
    expect(dispatch.event).toBe(order.id);
    expect(dispatch.attempt).toBe(1);

    let report = ledger.report("orders", "shop", action);
    expect(report.ack.acknowledged).toBe(false);
    expect(report.acceptance).toBeNull();
    expect(report.outcome).toBeNull();

    // 3) explicit delivery ACK referenced to the board event. No acceptance, no P&L yet.
    const ack = ledger.acknowledge({
      v: 2,
      project: "orders",
      org: "shop",
      action,
      attemptId: dispatch.attemptId,
      token: dispatch.token,
      eventId: ackEvent.id,
    });
    expect(ack.attempt).toBe(1);
    // idempotent ack
    expect(
      ledger.acknowledge({
        v: 2,
        project: "orders",
        org: "shop",
        action,
        attemptId: dispatch.attemptId,
        token: dispatch.token,
        eventId: ackEvent.id,
      }).ackedAt,
    ).toBe(ack.ackedAt);
    report = ledger.report("orders", "shop", action);
    expect(report.ack.acknowledged).toBe(true);
    expect(report.acceptance).toBeNull();
    expect(report.outcome).toBeNull();
    expect(report.state).toBe("dispatched");

    // 4) submission with version; still no acceptance and no P&L
    const submitted = ledger.submit({
      v: 2,
      project: "orders",
      org: "shop",
      action,
      attemptId: dispatch.attemptId,
      token: dispatch.token,
      artifact: "s3://orders/1024/invoice.txt",
      summary: "invoice for order 1024",
    });
    expect(submitted.version).toBe(1);
    expect(submitted.author).toBe("bob");
    report = ledger.report("orders", "shop", action);
    expect(report.acceptance).toBeNull();
    expect(report.outcome).toBeNull();
    expect(report.state).toBe("submitted");

    // 5) independent acceptance by another appointed agent
    const accepted = ledger.accept({
      v: 2,
      project: "orders",
      org: "shop",
      actor: { agent: "carol", role: "qa", generation: 1 },
      action,
      version: 1,
      verdict: "accepted",
      evidence: "invoice matches order 1024",
    });
    expect(accepted.accepted).toBe(true);
    report = ledger.report("orders", "shop", action);
    expect(report.acceptance?.verdict).toBe("accepted");
    expect(report.acceptance?.version).toBe(1);
    expect(report.acceptance?.reviewer).toBe("carol");
    expect(report.outcome).toBeNull(); // acceptance is not P&L
    expect(report.state).toBe("accepted");

    // 6) business outcome / P&L, only after acceptance
    const settled = ledger.settle({
      v: 2,
      project: "orders",
      org: "shop",
      actor: { agent: "dave", role: "finance", generation: 1 },
      action,
      revenue: 12000,
      cost: 4500,
      currency: "CNY",
      evidence: "invoice 1024 booked",
    });
    expect(settled.profit).toBe(7500);
    expect(settled.version).toBe(1);
    report = ledger.report("orders", "shop", action);
    expect(report.state).toBe("settled");
    expect(report.acceptance?.accepted).toBe(true);
    expect(report.outcome).toMatchObject({
      revenue: 12000,
      cost: 4500,
      profit: 7500,
      currency: "CNY",
      recordedBy: "dave",
    });
    // idempotent settle with identical numbers; conflicting numbers rejected
    expect(
      ledger.settle({
        v: 2,
        project: "orders",
        org: "shop",
        actor: { agent: "dave", role: "finance", generation: 1 },
        action,
        revenue: 12000,
        cost: 4500,
        evidence: "invoice 1024 booked",
      }).profit,
    ).toBe(7500);
    expect(() =>
      ledger.settle({
        v: 2,
        project: "orders",
        org: "shop",
        actor: { agent: "dave", role: "finance", generation: 1 },
        action,
        revenue: 13000,
        cost: 4500,
        evidence: "amended",
      }),
    ).toThrow("OUTCOME_CONFLICT");

    // tokens are never exposed through read models
    expect(JSON.stringify(report)).not.toContain(dispatch.token);
  } finally {
    ledger.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retrying an action changes only the attempt identity; forged project and stale generation are rejected", () => {
  const dir = workspace("retry");
  const boardPath = join(dir, "board.sqlite");
  const ledgerPath = join(dir, "contracts.sqlite");
  let now = 2_000_000;
  const board = setupOrderBoard(boardPath);
  const ledger = new ContractsV2(ledgerPath, "orders", {
    boardDb: boardPath,
    leaseMs: 60_000,
    now: () => now,
  });
  try {
    ledger.createOrganization({ v: 2, project: "orders", org: "shop", by: "owner", roles: ROLES });
    for (const [role, agent] of [
      ["sales", "alice"],
      ["fulfillment", "bob"],
      ["qa", "carol"],
      ["finance", "dave"],
    ] as const)
      ledger.appoint({ v: 2, project: "orders", org: "shop", by: "owner", role, agent });

    const order = board.publish("buyer", { topic: "order", type: "order.placed", summary: "order 77" }, "order-77");
    const action = "order-77:charge";
    const base = {
      v: 2 as const,
      project: "orders",
      org: "shop",
      actor: { agent: "alice", role: "sales", generation: 1 },
      action,
      task: "task-77",
      title: "charge order 77",
      role: "fulfillment",
      workflow: order.workflow,
      event: order.id,
    };
    const first = ledger.dispatch(base);
    const retry = ledger.dispatch(base);
    expect(retry.action).toBe(first.action);
    expect(retry.task).toBe(first.task);
    expect(retry.attempt).toBe(2);
    expect(retry.attemptId).not.toBe(first.attemptId);
    expect(retry.token).not.toBe(first.token);
    let report = ledger.report("orders", "shop", action);
    expect(report.attemptsCount).toBe(2);
    expect(report.ack.attempts.map((a) => a.state)).toEqual(["superseded", "leased"]);

    // the superseded attempt's lease cannot be used any more
    expect(() =>
      ledger.submit({
        v: 2,
        project: "orders",
        org: "shop",
        action,
        attemptId: first.attemptId,
        token: first.token,
        artifact: "s3://orders/77/charge.txt",
        summary: "charge 77",
      }),
    ).toThrow("LEASE_INVALID");

    // same action id cannot be re-pointed at a different task
    expect(() => ledger.dispatch({ ...base, task: "task-other" })).toThrow("ACTION_CONFLICT");
    // another action cannot hijack an existing task
    expect(() => ledger.dispatch({ ...base, action: "order-77:other" })).toThrow("TASK_CONFLICT");

    // forged project in the envelope
    expect(() => ledger.dispatch({ ...base, project: "forged" })).toThrow("PROJECT_MISMATCH");
    // event issued for another project on the same board database
    const evil = new Board(boardPath, "evil");
    evil.register({ agent: "buyer", read: [], publish: ["order"] });
    const evilEvent = evil.publish("buyer", { topic: "order", type: "order.placed", summary: "evil order" }, "e1");
    evil.close();
    expect(() =>
      ledger.dispatch({ ...base, action: "order-77:evil", task: "task-evil", event: evilEvent.id, workflow: undefined }),
    ).toThrow("PROJECT_MISMATCH");
    expect(() =>
      ledger.acknowledge({
        v: 2,
        project: "orders",
        org: "shop",
        action,
        attemptId: retry.attemptId,
        token: retry.token,
        eventId: evilEvent.id,
      }),
    ).toThrow("PROJECT_MISMATCH");

    // stale generation: the attempt was leased to fulfilled generation 1; revoke + re-appoint -> generation 2
    const revoked = ledger.revoke({ v: 2, project: "orders", org: "shop", by: "owner", role: "fulfillment" });
    expect(revoked.revokedAt).toBe(now);
    const reappointed = ledger.appoint({
      v: 2,
      project: "orders",
      org: "shop",
      by: "owner",
      role: "fulfillment",
      agent: "bob",
    });
    expect(reappointed.generation).toBe(2);
    expect(() =>
      ledger.submit({
        v: 2,
        project: "orders",
        org: "shop",
        action,
        attemptId: retry.attemptId,
        token: retry.token,
        artifact: "s3://orders/77/charge.txt",
        summary: "charge 77",
      }),
    ).toThrow("STALE_GENERATION");

    // stale dispatcher appointment
    ledger.revoke({ v: 2, project: "orders", org: "shop", by: "owner", role: "sales" });
    expect(
      ledger.appoint({ v: 2, project: "orders", org: "shop", by: "owner", role: "sales", agent: "alice" }).generation,
    ).toBe(2);
    expect(() => ledger.dispatch(base)).toThrow("STALE_GENERATION");

    // fresh dispatch under current generations works; attempt counter continues for the same action id
    const third = ledger.dispatch({ ...base, actor: { agent: "alice", role: "sales", generation: 2 } });
    expect(third.attempt).toBe(3);
    expect(third.generation).toBe(2);
    const v1 = ledger.submit({
      v: 2,
      project: "orders",
      org: "shop",
      action,
      attemptId: third.attemptId,
      token: third.token,
      artifact: "s3://orders/77/charge.txt",
      summary: "charge 77",
    });
    expect(v1.version).toBe(1);
    // idempotent resubmission of the same attempt
    expect(
      ledger.submit({
        v: 2,
        project: "orders",
        org: "shop",
        action,
        attemptId: third.attemptId,
        token: third.token,
        artifact: "s3://orders/77/charge.txt",
        summary: "charge 77",
      }).version,
    ).toBe(1);

    // stale reviewer generation is rejected; current generation accepts
    ledger.revoke({ v: 2, project: "orders", org: "shop", by: "owner", role: "qa" });
    ledger.appoint({ v: 2, project: "orders", org: "shop", by: "owner", role: "qa", agent: "carol" });
    expect(() =>
      ledger.accept({
        v: 2,
        project: "orders",
        org: "shop",
        actor: { agent: "carol", role: "qa", generation: 1 },
        action,
        version: 1,
        verdict: "accepted",
        evidence: "stale reviewer",
      }),
    ).toThrow("STALE_GENERATION");
    expect(
      ledger.accept({
        v: 2,
        project: "orders",
        org: "shop",
        actor: { agent: "carol", role: "qa", generation: 2 },
        action,
        version: 1,
        verdict: "accepted",
        evidence: "checked",
      }).accepted,
    ).toBe(true);

    // lease expiry: same action retried, old token rejected by expiry
    const notify = "order-77:notify";
    const current = { ...base, actor: { agent: "alice", role: "sales", generation: 2 } };
    const n1 = ledger.dispatch({ ...current, action: notify, task: "task-77-notify", title: "notify order 77" });
    now += 60_001;
    expect(() =>
      ledger.submit({
        v: 2,
        project: "orders",
        org: "shop",
        action: notify,
        attemptId: n1.attemptId,
        token: n1.token,
        artifact: "s3://orders/77/notify.txt",
        summary: "sent",
      }),
    ).toThrow("LEASE_INVALID");
    const n2 = ledger.dispatch({ ...current, action: notify, task: "task-77-notify", title: "notify order 77" });
    expect(n2.action).toBe(n1.action);
    expect(n2.attempt).toBe(2);
    expect(n2.attemptId).not.toBe(n1.attemptId);
    report = ledger.report("orders", "shop", notify);
    expect(report.ack.attempts.map((a) => a.state)).toEqual(["superseded", "leased"]);
  } finally {
    ledger.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy v1 copy upgrades, re-reads history, repeated upgrade is safe, rollback drill restores the original", () => {
  const dir = workspace("migrate");
  const original = join(dir, "legacy-original.sqlite");
  const work = join(dir, "legacy-copy.sqlite");
  const backup = join(dir, "legacy.v1.bak");
  createLegacyV1(original);
  copyFileSync(original, work);
  try {
    const ledger = new ContractsV2(work, "orders", { backupFile: backup });
    expect(ledger.migration).toEqual({ from: 1, to: 2, migrated: true, backup });
    expect(existsSync(backup)).toBe(true);
    // snapshot is a v1 database the old program can still read
    const snap = new Database(backup, { readonly: true, strict: true });
    expect(snap.query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
    expect(snap.query("SELECT name FROM sqlite_master WHERE type='table' AND name='roles'").get()).toBeTruthy();
    snap.close();

    const history = ledger.history("orders", "shop", "legacy-1");
    expect(history.legacy).toBe(true);
    expect(history.submissions).toHaveLength(1);
    expect(history.submissions[0]).toMatchObject({
      version: 1,
      author: "bob",
      artifact: "s3://legacy/artifact-1",
      action: null,
      attemptId: null,
      generation: null,
    });
    expect(history.reviews[0]).toMatchObject({
      version: 1,
      actor: "carol",
      verdict: "accepted",
      evidence: "checked",
      actorGeneration: null,
    });
    // v1 roles are migrated to live generation-1 appointments
    const appts = ledger.appointments("orders", "shop");
    expect(appts.map((a) => [a.role, a.agent, a.generation, a.revokedAt])).toEqual([
      ["fulfillment", "bob", 1, null],
      ["qa", "carol", 1, null],
      ["sales", "alice", 1, null],
    ]);
    // new v2 contracts work against migrated appointments and keep history intact
    const d = ledger.dispatch({
      v: 2,
      project: "orders",
      org: "shop",
      actor: { agent: "alice", role: "sales", generation: 1 },
      action: "order-200:ship",
      task: "task-200",
      title: "ship order 200",
      role: "fulfillment",
    });
    expect(d.attempt).toBe(1);
    const s = ledger.submit({
      v: 2,
      project: "orders",
      org: "shop",
      action: "order-200:ship",
      attemptId: d.attemptId,
      token: d.token,
      artifact: "s3://orders/200/ship.txt",
      summary: "shipped",
    });
    expect(s.version).toBe(1);
    expect(ledger.history("orders", "shop", "legacy-1")).toEqual(history);
    ledger.close();

    const backupBytes = readFileSync(backup);
    const again = new ContractsV2(work, "orders", { backupFile: backup });
    expect(again.migration).toEqual({ from: 2, to: 2, migrated: false, backup: null });
    expect(again.history("orders", "shop", "legacy-1")).toEqual(history);
    expect(readFileSync(backup).equals(backupBytes)).toBe(true);
    expect(again.history("orders", "shop", "task-200").submissions).toHaveLength(1);
    again.close();

    // a file from a newer program version fails closed
    const future = join(dir, "future.sqlite");
    const raw = new Database(future);
    raw.exec("PRAGMA user_version=3");
    raw.close();
    expect(() => new ContractsV2(future, "orders")).toThrow("UNSUPPORTED_VERSION");

    // rollback drill: restore the pre-migration snapshot and read it again
    const restored = join(dir, "restored.sqlite");
    ContractsV2.rollback(restored, backup);
    const old = new Database(restored, { strict: true });
    expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
    expect(old.query("SELECT name FROM sqlite_master WHERE type='table' AND name='roles'").get()).toBeTruthy();
    expect(old.query("SELECT version,author FROM submissions WHERE task='legacy-1'").all()).toEqual([
      { version: 1, author: "bob" },
    ]);
    old.close();
    const redo = new ContractsV2(restored, "orders", { backupFile: join(dir, "restored.v1.bak") });
    expect(redo.migration).toEqual({ from: 1, to: 2, migrated: true, backup: join(dir, "restored.v1.bak") });
    expect(redo.history("orders", "shop", "legacy-1")).toEqual(history);
    redo.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unsupported contract versions, self review and out-of-order acceptance/settlement are rejected", () => {
  const dir = workspace("guards");
  const ledgerPath = join(dir, "contracts.sqlite");
  const ledger = new ContractsV2(ledgerPath, "orders");
  try {
    const legacyCreate = { v: 1, project: "orders", org: "shop", by: "owner", roles: ROLES } as unknown as CreateOrgInput;
    expect(() => ledger.createOrganization(legacyCreate)).toThrow("UNSUPPORTED_VERSION");
    ledger.createOrganization({
      v: 2,
      project: "orders",
      org: "shop",
      by: "owner",
      roles: { qa: ["dispatch", "submit", "accept"], finance: ["settle"] },
    });
    ledger.appoint({ v: 2, project: "orders", org: "shop", by: "owner", role: "qa", agent: "carol" });
    ledger.appoint({ v: 2, project: "orders", org: "shop", by: "owner", role: "finance", agent: "dave" });
    // only the creator can appoint/revoke
    expect(() =>
      ledger.appoint({ v: 2, project: "orders", org: "shop", by: "mallory", role: "qa", agent: "eve" }),
    ).toThrow("FORBIDDEN");
    // qa can submit, but carol cannot accept her own submission
    const payload: DispatchInput = {
      v: 2,
      project: "orders",
      org: "shop",
      actor: { agent: "carol", role: "qa", generation: 1 },
      action: "order-9:quote",
      task: "task-9",
      title: "quote order 9",
      role: "qa",
    };
    const d = ledger.dispatch(payload);
    const legacyDispatch = { ...payload, v: 1 } as unknown as DispatchInput;
    expect(() => ledger.dispatch(legacyDispatch)).toThrow("UNSUPPORTED_VERSION");
    // P&L before acceptance is rejected
    expect(() =>
      ledger.settle({
        v: 2,
        project: "orders",
        org: "shop",
        actor: { agent: "dave", role: "finance", generation: 1 },
        action: "order-9:quote",
        revenue: 100,
        cost: 40,
        evidence: "premature",
      }),
    ).toThrow("NOT_ACCEPTED");
    ledger.submit({
      v: 2,
      project: "orders",
      org: "shop",
      action: "order-9:quote",
      attemptId: d.attemptId,
      token: d.token,
      artifact: "s3://orders/9/quote.txt",
      summary: "quote",
    });
    // unknown or stale submission version
    expect(() =>
      ledger.accept({
        v: 2,
        project: "orders",
        org: "shop",
        actor: { agent: "carol", role: "qa", generation: 1 },
        action: "order-9:quote",
        version: 2,
        verdict: "accepted",
        evidence: "wrong version",
      }),
    ).toThrow("STALE_VERSION");
    expect(() =>
      ledger.accept({
        v: 2,
        project: "orders",
        org: "shop",
        actor: { agent: "carol", role: "qa", generation: 1 },
        action: "order-9:quote",
        version: 1,
        verdict: "accepted",
        evidence: "self review",
      }),
    ).toThrow("SELF_REVIEW");
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("integrated Board + Goals + Room: simulated order flows end-to-end with separate ACK, acceptance and P&L", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contracts-v2-e2e-"));
  const boardPath = join(dir, "board.sqlite");
  const goalsPath = join(dir, "goals.sqlite");
  const mailRoot = join(dir, "mail");
  const modules = await neoMailbox();
  let clock = 2_000_000;
  const board = new Board(boardPath, "orders", { contractLeaseMs: 60_000, now: () => clock });
  expect(board.schemaVersion).toBe(4);
  expect(Board.migrate(boardPath).to).toBe(BOARD_SCHEMA_VERSION);
  const goals = new Goals(goalsPath, {
    now: () => clock,
    contracts: { ledger: board.contracts, project: "orders", org: "shop" },
  });

  function peer(sessionId: string) {
    modules.identity.createIdentity({ root: mailRoot, sessionId, name: sessionId, cwd: dir });
    const mailbox = new modules.Mailbox({ root: mailRoot, sessionId });
    return {
      send: (text: string) => mailbox.send("OrderRoom", text, { expect_reply: false }),
      mailbox,
    };
  }

  const alice = peer("alice");
  const bob = peer("bob");
  const carol = peer("carol");
  peer("dave");

  const room = new Room(
    modules,
    mailRoot,
    board,
    "OrderRoom",
    "bridge",
    online(modules, mailRoot),
    () => {},
    100,
    { goals, contractOrg: "shop" },
  );

  try {
    expect(board.schemaVersion).toBe(BOARD_SCHEMA_VERSION);
    // 1. Create org and appoint roles inside board.sqlite (schema v5 contract_* tables)
    board.contracts.createOrganization({
      v: 2,
      project: "orders",
      org: "shop",
      by: "founder",
      roles: {
        lead: ["dispatch"],
        maker: ["submit"],
        reviewer: ["accept"],
        finance: ["settle"],
      },
    });
    const leadAppt = board.contracts.appoint({ v: 2, project: "orders", org: "shop", by: "founder", role: "lead", agent: "alice" });
    board.contracts.appoint({ v: 2, project: "orders", org: "shop", by: "founder", role: "maker", agent: "bob" });
    board.contracts.appoint({ v: 2, project: "orders", org: "shop", by: "founder", role: "reviewer", agent: "carol" });
    const finAppt = board.contracts.appoint({ v: 2, project: "orders", org: "shop", by: "founder", role: "finance", agent: "dave" });

    // 2. Bob subscribes to order topic in Room; Alice publishes an order event
    bob.send("SUB order");
    room.tick();
    alice.send("PUB order order-2026-101 qty=2");
    room.tick();

    const orderEvent = board.history().find((f) => f.type === "order")!;
    expect(orderEvent).toBeDefined();

    // 3. Lead dispatches business action bound to the board event & workflow
    const d1 = board.contracts.dispatch({
      v: 2,
      project: "orders",
      org: "shop",
      actor: { agent: "alice", role: "lead", generation: leadAppt.generation },
      action: "order-2026-101",
      task: "fulfill-101",
      title: "Fulfill order 2026-101",
      role: "maker",
      event: orderEvent.id,
    });
    expect(d1.attempt).toBe(1);
    expect(d1.workflow).toBe(orderEvent.workflow);

    // 4. Bob receives the delivered event (native Neo receipt) -> Room records contract ACK
    const delivered = bob.mailbox.poll();
    expect(delivered.some((m: { body: string }) => m.body.includes("order-2026-101"))).toBe(true);
    room.tick();

    const afterAck = board.contracts.report("orders", "shop", "order-2026-101");
    expect(afterAck.ack.acknowledged).toBe(true);
    expect(afterAck.ack.attempts[0].ackedEvent).toBe(orderEvent.id);
    // ACK must be distinct from acceptance and P&L
    expect(afterAck.acceptance).toBeNull();
    expect(afterAck.outcome).toBeNull();

    // 5. Goals workflow through Room: GOPEN -> TASK -> CLAIM -> START -> SUBMIT (v1)
    alice.send("GOPEN g101 Fulfill order 2026-101");
    room.tick();
    alice.send("TASK g101 fulfill-101 Pack and ship order 2026-101");
    room.tick();
    alice.mailbox.poll();

    bob.send("CLAIM g101 fulfill-101");
    room.tick();
    const claimReply = bob.mailbox.poll().find((m: { body: string }) => m.body.includes("CLAIMED token="))!;
    expect(claimReply).toBeDefined();
    const goalToken1 = /token=(\S+)/.exec(claimReply.body)![1];

    // STATUS must not leak either lease token or contractToken
    const statusJson = goals.status("g101", "fulfill-101");
    expect(statusJson).not.toContain(goalToken1);
    expect(statusJson).not.toContain(d1.token);

    bob.send("START g101 fulfill-101 " + goalToken1);
    room.tick();
    bob.send("SUBMIT g101 fulfill-101 " + goalToken1 + " pkg://order-101@v1");
    room.tick();
    const submitReply1 = bob.mailbox.poll().find((m: { body: string }) => m.body.includes("SUBMITTED version="))!;
    const goalVer1 = /version=(\S+)/.exec(submitReply1.body)![1];

    // 6. Independent reviewer rejects v1 via Room -> Goals & board.contracts both record REJECTED
    carol.send("REJECT g101 fulfill-101 " + goalVer1 + " missing customs slip");
    room.tick();
    carol.mailbox.poll();
    const afterReject = board.contracts.report("orders", "shop", "order-2026-101");
    expect(afterReject.state).toBe("rejected");
    expect(afterReject.acceptance?.accepted).toBe(false);
    expect(afterReject.outcome).toBeNull();

    // Maker cannot reclaim before a fresh dispatch (retry must issue a new attempt id)
    expect(() => goals.command("bob", "CLAIM g101 fulfill-101", "reclaim-without-dispatch")).toThrow("STATE_CONFLICT");

    // 7. Lead retries the SAME action -> only attempt identity changes
    const d2 = board.contracts.dispatch({
      v: 2,
      project: "orders",
      org: "shop",
      actor: { agent: "alice", role: "lead", generation: leadAppt.generation },
      action: "order-2026-101",
      task: "fulfill-101",
      title: "Fulfill order 2026-101",
      role: "maker",
      event: orderEvent.id,
    });
    expect(d2.action).toBe(d1.action);
    expect(d2.attempt).toBe(2);
    expect(d2.attemptId).not.toBe(d1.attemptId);

    // Bob claims attempt 2, submits v2, Carol accepts v2
    bob.send("CLAIM g101 fulfill-101");
    room.tick();
    const claimReply2 = bob.mailbox.poll().find((m: { body: string }) => m.body.includes("CLAIMED token="))!;
    const goalToken2 = /token=(\S+)/.exec(claimReply2.body)![1];

    bob.send("START g101 fulfill-101 " + goalToken2);
    room.tick();
    bob.send("SUBMIT g101 fulfill-101 " + goalToken2 + " pkg://order-101@v2");
    room.tick();
    const submitReply2 = bob.mailbox.poll().find((m: { body: string }) => m.body.includes("SUBMITTED version="))!;
    const goalVer2 = /version=(\S+)/.exec(submitReply2.body)![1];

    carol.send("ACCEPT g101 fulfill-101 " + goalVer2 + " verified customs slip and tracking");
    room.tick();
    carol.mailbox.poll();

    const afterAccept = board.contracts.report("orders", "shop", "order-2026-101");
    expect(afterAccept.state).toBe("accepted");
    expect(afterAccept.acceptance?.accepted).toBe(true);
    expect(afterAccept.acceptance?.version).toBe(2);
    expect(afterAccept.acceptance?.reviewer).toBe("carol");
    // Acceptance is still distinct from P&L
    expect(afterAccept.outcome).toBeNull();

    // 8. Finance settles P&L
    const settled = board.contracts.settle({
      v: 2,
      project: "orders",
      org: "shop",
      actor: { agent: "dave", role: "finance", generation: finAppt.generation },
      action: "order-2026-101",
      revenue: 19900,
      cost: 11400,
      currency: "CNY",
      evidence: "settlement://2026-101",
    });
    expect(settled.profit).toBe(8500);

    const finalReport = board.contracts.report("orders", "shop", "order-2026-101");
    expect(finalReport.ack.acknowledged).toBe(true);
    expect(finalReport.acceptance?.accepted).toBe(true);
    expect(finalReport.outcome?.profit).toBe(8500);
    expect(finalReport.attemptsCount).toBe(2);
    expect(finalReport.ack.attempts.map((a) => a.state)).toEqual(["submitted", "submitted"]);
    expect(finalReport.ack.attempts.map((a) => a.attempt)).toEqual([1, 2]);
    expect(finalReport.ack.attempts[0].attemptId).not.toBe(finalReport.ack.attempts[1].attemptId);

    // Board audit log records the integrated contract lifecycle
    const auditActions = board.audit().map((r) => r.action);
    expect(auditActions).toContain("contract.create");
    expect(auditActions).toContain("contract.appoint");
    expect(auditActions).toContain("contract.dispatch");
    expect(auditActions).toContain("contract.ack");
    expect(auditActions).toContain("contract.submit");
    expect(auditActions).toContain("contract.accept");
    expect(auditActions).toContain("contract.settle");
  } finally {
    room.close();
    goals.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("integrated Board + Goals + Room: forged project and revoked generation are rejected across Room and Goals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contracts-v2-guard-"));
  const boardPath = join(dir, "board.sqlite");
  const goalsPath = join(dir, "goals.sqlite");
  const mailRoot = join(dir, "mail");
  const modules = await neoMailbox();
  const board = new Board(boardPath, "orders");
  expect(board.schemaVersion).toBe(4);
  expect(Board.migrate(boardPath).to).toBe(BOARD_SCHEMA_VERSION);
  const evilBoard = new Board(boardPath, "evil");
  const goals = new Goals(goalsPath, {
    contracts: { ledger: board.contracts, project: "orders", org: "shop" },
  });

  function peer(sessionId: string) {
    modules.identity.createIdentity({ root: mailRoot, sessionId, name: sessionId, cwd: dir });
    const mailbox = new modules.Mailbox({ root: mailRoot, sessionId });
    return {
      send: (text: string) => mailbox.send("GuardRoom", text, { expect_reply: false }),
      mailbox,
    };
  }

  peer("alice");
  const bob = peer("bob");
  const room = new Room(
    modules,
    mailRoot,
    board,
    "GuardRoom",
    "bridge",
    online(modules, mailRoot),
    () => {},
    100,
    { goals, contractOrg: "shop" },
  );

  try {
    board.contracts.createOrganization({
      v: 2,
      project: "orders",
      org: "shop",
      by: "founder",
      roles: { lead: ["dispatch"], maker: ["submit"], reviewer: ["accept"] },
    });
    const lead = board.contracts.appoint({ v: 2, project: "orders", org: "shop", by: "founder", role: "lead", agent: "alice" });
    const maker1 = board.contracts.appoint({ v: 2, project: "orders", org: "shop", by: "founder", role: "maker", agent: "bob" });

    // Forged project envelope rejected
    expect(() =>
      board.contracts.dispatch({
        v: 2,
        project: "evil",
        org: "shop",
        actor: { agent: "alice", role: "lead", generation: lead.generation },
        action: "act-forged",
        task: "t-forged",
        title: "Forged",
        role: "maker",
      }),
    ).toThrow("PROJECT_MISMATCH");

    // Cross-project board event reference rejected
    evilBoard.register({ agent: "mallory", read: ["room"], publish: ["room"] });
    const evilEvent = evilBoard.publish("mallory", { topic: "room", type: "order", summary: "evil" }, "e1");
    expect(() =>
      board.contracts.dispatch({
        v: 2,
        project: "orders",
        org: "shop",
        actor: { agent: "alice", role: "lead", generation: lead.generation },
        action: "act-cross",
        task: "t-cross",
        title: "Cross",
        role: "maker",
        event: evilEvent.id,
      }),
    ).toThrow("PROJECT_MISMATCH");

    // Dispatch legitimate task, bob claims in Goals, then founder revokes bob (gen 1)
    board.contracts.dispatch({
      v: 2,
      project: "orders",
      org: "shop",
      actor: { agent: "alice", role: "lead", generation: lead.generation },
      action: "act-rev",
      task: "t-rev",
      title: "Revocation test",
      role: "maker",
    });
    goals.command("alice", "GOPEN grev Revocation check", "r1");
    goals.command("alice", "TASK grev t-rev Work item", "r2");
    const claimed = goals.command("bob", "CLAIM grev t-rev", "r3");
    const tok = /token=(\S+)/.exec(claimed)![1];
    goals.command("bob", "START grev t-rev " + tok, "r4");

    // Revoke bob's generation 1 appointment
    board.contracts.revoke({ v: 2, project: "orders", org: "shop", by: "founder", role: "maker", generation: maker1.generation });

    // Bob's in-flight Goals SUBMIT is rejected with STALE_GENERATION
    expect(() => goals.command("bob", "SUBMIT grev t-rev " + tok + " late-work", "r5")).toThrow("STALE_GENERATION");

    // Bob's Room write command is also rejected with STALE_GENERATION
    bob.send("PUB order unauthorized-after-revoke");
    room.tick();
    const denyMsg = bob.mailbox.poll().find((m: { body: string }) => m.body.includes("STALE_GENERATION"));
    expect(denyMsg).toBeDefined();
    expect(board.history().filter((f) => f.summary === "unauthorized-after-revoke")).toHaveLength(0);

    // Re-appoint bob as generation 2; generation 1 remains stale while generation 2 works
    const maker2 = board.contracts.appoint({ v: 2, project: "orders", org: "shop", by: "founder", role: "maker", agent: "bob" });
    expect(maker2.generation).toBe(2);
    expect(() =>
      board.contracts.revoke({ v: 2, project: "orders", org: "shop", by: "founder", role: "maker", generation: 1 }),
    ).toThrow("STALE_GENERATION");

    bob.send("PUB order authorized-gen2");
    room.tick();
    expect(board.history().some((f) => f.summary === "authorized-gen2")).toBe(true);
  } finally {
    room.close();
    goals.close();
    evilBoard.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function inspectBoard(path: string) {
  const db = openReadOnlyDatabase(path, { strict: true });
  try {
    const { user_version } = db.query("PRAGMA user_version").get() as {
      user_version: number;
    };
    const contracts = (
      db
        .query("SELECT name FROM sqlite_master WHERE name LIKE 'contract_%' ORDER BY name")
        .all() as { name: string }[]
    ).map((r) => r.name);
    const schema = db.query("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();
    return { version: user_version, contracts, schema };
  } finally {
    db.close();
  }
}

function runCli(...args: string[]) {
  const p = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../migrate.ts"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: p.exitCode,
    out: p.stdout.toString(),
    err: p.stderr.toString(),
  };
}

function seedLegacy(path: string) {
  const old = new OldStorage.Store(path, "orders", {});
  try {
    const alice = { agent: "alice", read: ["room"], publish: ["room"] };
    const bob = { agent: "bob", read: ["room"], publish: ["room"] };
    old.write(() => {
      for (const g of [alice, bob])
        old.run(
          "INSERT INTO agents(project,agent,mode,config) VALUES ('orders',?,'active',?)",
          g.agent,
          JSON.stringify(g),
        );
      const id = "legacy-order-001";
      const fact = {
        id,
        project: "orders",
        author: "alice",
        workflow: id,
        parents: [],
        depth: 0,
        createdAt: 1000,
        topic: "room",
        type: "order",
        summary: "legacy-order-001",
      };
      old.run(
        "INSERT INTO events(project,id,author,workflow,request,fact) VALUES ('orders',?,'alice',?,'legacy',?)",
        id,
        id,
        JSON.stringify(fact),
      );
      old.run(
        "INSERT INTO jobs(id,project,agent,workflow,dedup,inputs,state,attempt,due) VALUES ('legacy-job','orders','bob',?,'legacy',?,'ready',0,0)",
        id,
        JSON.stringify([id]),
      );
      old.run("UPDATE events SET routed=1 WHERE id=?", id);
      old.record("publish", "alice", id, "order");
    });
  } finally {
    old.close();
  }
  return { id: "legacy-order-001", workflow: "legacy-order-001" };
}

test("opening v4 boards keeps v4 and remains usable by v1.0.4 code", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-v4-open-"));
  const seed = join(dir, "old.sqlite");
  const path = join(dir, "copy.sqlite");
  try {
    const git = Bun.spawnSync(
      ["git", "show", "35602fe5dc9ea2a0482d02c1b684ff3fcf64c8d6:mvp/src/storage.ts"],
      { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" },
    );
    // Shallow clones and source archives still contain the committed v1.0.4 fixture.
    if (git.exitCode === 0)
      expect(readFileSync(join(import.meta.dir, "fixtures/storage-v1.0.4.ts"), "utf8")).toBe(
        git.stdout.toString(),
      );

    seedLegacy(seed);
    copyFileSync(seed, path);
    const before = inspectBoard(path);
    expect(before.version).toBe(4);

    const board = new Board(path, "orders");
    try {
      expect(board.schemaVersion).toBe(4);
      expect(board.migration).toEqual({
        from: 4,
        to: 4,
        migrated: false,
        backup: null,
      });
      expect(board.history().map((f) => f.id)).toEqual(["legacy-order-001"]);
      const job = board.claim("bob")!;
      expect(job.inputs[0].id).toBe("legacy-order-001");
      expect(board.complete(job)).toBe(true);
      board.publish(
        "alice",
        { topic: "room", type: "order", summary: "written by new code" },
        "new",
      );
      expect(inspectBoard(path)).toEqual(before);
      expect(readdirSync(dir).filter((f) => f.includes(".bak"))).toEqual([]);
    } finally {
      board.close();
    }

    const store = new Store(path, "orders", {});
    try {
      expect(store.schemaVersion).toBe(4);
    } finally {
      store.close();
    }

    const old = new OldStorage.Store(path, "orders", {});
    try {
      const events = old.all<{ fact: string }>(
        "SELECT fact FROM events WHERE project='orders' ORDER BY seq",
      );
      expect(events.map((e) => JSON.parse(e.fact).summary)).toEqual([
        "legacy-order-001",
        "written by new code",
      ]);
      expect(
        old.one<{ state: string }>("SELECT state FROM jobs WHERE id='legacy-job'")?.state,
      ).toBe("done");
      old.record("publish", "alice", "legacy-order-001", "written by old code");
    } finally {
      old.close();
    }
    expect(inspectBoard(path)).toEqual(before);
    expect(readdirSync(dir).filter((f) => f.includes(".bak"))).toEqual([]);

    // New file-backed and in-memory boards also start at v4.
    const freshPath = join(dir, "fresh.sqlite");
    const fresh = new Board(freshPath, "orders");
    expect(fresh.schemaVersion).toBe(4);
    fresh.close();
    const oldFresh = new OldStorage.Store(freshPath, "orders", {});
    oldFresh.close();
    const memory = new Board(":memory:", "orders");
    try {
      expect(memory.schemaVersion).toBe(4);
      expect(() => memory.contracts).toThrow("SCHEMA_UPGRADE_REQUIRED");
      expect(memory.migrate()).toEqual({
        from: 4,
        to: BOARD_SCHEMA_VERSION,
        migrated: true,
        backup: null,
      });
      expect(
        memory.contracts.createOrganization({
          v: 2,
          project: "orders",
          org: "shop",
          by: "founder",
          roles: ROLES,
        }).contract,
      ).toBe("create");
      expect(memory.migrate().migrated).toBe(false);
    } finally {
      memory.close();
    }
    expect(readdirSync(dir).filter((f) => f.includes(".bak"))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v4 boards reject enabling contracts through Board, Goals and Room without upgrading", async () => {
  const dir = mkdtempSync(join(tmpdir(), "board-v4-contract-"));
  const path = join(dir, "board.sqlite");
  const goalsPath = join(dir, "goals.sqlite");
  const board = new Board(path, "orders");
  const modules = await neoMailbox();
  try {
    const before = inspectBoard(path);
    const expectUpgrade = (fn: () => unknown) => {
      let caught: unknown;
      try {
        fn();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ContractError);
      const error = caught as ContractError;
      expect(error.code).toBe("SCHEMA_UPGRADE_REQUIRED");
      expect(error.message).toContain("migrate.ts");
      expect(error.message).toContain("upgrade");
      expect(error.message).toContain(path);
    };
    expectUpgrade(() => board.contracts);
    expectUpgrade(() => {
      new Goals(goalsPath, {
        contracts: { ledger: board.contracts, project: "orders", org: "shop" },
      });
    });

    // A retained ledger must also refuse GoalOptions.contracts after its schema is v4.
    new Board(join(dir, "other.sqlite"), "orders").close();
    Board.migrate(join(dir, "other.sqlite"));
    const other = new Board(join(dir, "other.sqlite"), "orders");
    try {
      const ledger = other.contracts;
      const raw = new Database(join(dir, "other.sqlite"));
      try {
        raw.exec("PRAGMA user_version=4");
        expectUpgradeOther(() => {
          new Goals(goalsPath, {
            contracts: { ledger, project: "orders", org: "shop" },
          });
        });
        raw.exec("PRAGMA user_version=5");
        const goals = new Goals(join(dir, "enabled-goals.sqlite"), {
          contracts: { ledger, project: "orders", org: "shop" },
        });
        raw.exec("PRAGMA user_version=4");
        try {
          expectUpgradeOther(() => goals.command("alice", "GOPEN g1 test", "req1"));
        } finally {
          goals.close();
          raw.exec("PRAGMA user_version=5");
        }
      } finally {
        raw.close();
      }
    } finally {
      other.close();
    }
    expect(existsSync(goalsPath)).toBe(false);

    const mailRoot = join(dir, "mail");
    expectUpgrade(
      () =>
        new Room(modules, mailRoot, board, "Room", "bridge", [], () => {}, 60, {
          contractOrg: "shop",
        }),
    );
    expect(board.status().agents).toHaveLength(0);
    expect(inspectBoard(path)).toEqual(before);
    expect(
      readdirSync(dir).filter((f) => f.startsWith("board.sqlite") && f.includes(".bak")),
    ).toEqual([]);

    // Legacy Goals and Room continue to work on the same v4 board.
    const goals = new Goals(goalsPath);
    const room = new Room(modules, mailRoot, board, "Room", "bridge", [], () => {}, 60, { goals });
    try {
      expect(goals.command("alice", "GOPEN legacy legacy goal", "legacy")).toContain("ACTIVE");
      expect(board.schemaVersion).toBe(4);
    } finally {
      room.close();
      goals.close();
    }
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function expectUpgradeOther(fn: () => unknown) {
  expect(fn).toThrow("SCHEMA_UPGRADE_REQUIRED");
}

test("legacy v4 board.sqlite copy upgrades explicitly to v5, preserves history, is idempotent, rolls back cleanly, and upgrades again", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-v4-mig-"));
  const seedPath = join(dir, "seed-v4.sqlite");
  const copyPath = join(dir, "copy board.sqlite");
  const backupPath = copyPath + ".v4.bak";

  try {
    const legacyEvent = seedLegacy(seedPath);
    const seedBefore = readFileSync(seedPath);
    // Work strictly on a copy of the legacy database (never mutate the original).
    copyFileSync(seedPath, copyPath);
    const v4 = inspectBoard(copyPath);

    const initial = new Board(copyPath, "orders");
    const job = initial.claim("bob")!;
    initial.complete(job);
    initial.close();

    // 1. Explicit migration through the CLI.
    const migrated = runCli("upgrade", copyPath, "--to", "5", "--backup", backupPath);
    expect(migrated.code).toBe(0);
    expect(JSON.parse(migrated.out)).toEqual({
      from: 4,
      to: 5,
      migrated: true,
      backup: backupPath,
    });
    const backupBytes = readFileSync(backupPath);
    expect(inspectBoard(copyPath).version).toBe(5);
    expect(inspectBoard(copyPath).contracts).toContain("contract_orgs");
    expect(inspectBoard(backupPath)).toEqual(v4);
    expect(() => new OldStorage.Store(copyPath, "orders", {})).toThrow(
      "unsupported schema version",
    );

    const upgraded = new Board(copyPath, "orders");
    try {
      expect(upgraded.schemaVersion).toBe(5);
      const history = upgraded.facts("bob");
      expect(history.map((f) => f.id)).toEqual([legacyEvent.id]);
      expect(history[0].summary).toBe("legacy-order-001");
      expect(upgraded.status().jobs[0].state).toBe("done");
      expect(upgraded.audit().length).toBeGreaterThanOrEqual(1);

      upgraded.contracts.createOrganization({
        v: 2,
        project: "orders",
        org: "shop",
        by: "founder",
        roles: { lead: ["dispatch"], maker: ["submit"] },
      });
      const lead = upgraded.contracts.appoint({
        v: 2,
        project: "orders",
        org: "shop",
        by: "founder",
        role: "lead",
        agent: "alice",
      });
      upgraded.contracts.appoint({
        v: 2,
        project: "orders",
        org: "shop",
        by: "founder",
        role: "maker",
        agent: "bob",
      });
      const disp = upgraded.contracts.dispatch({
        v: 2,
        project: "orders",
        org: "shop",
        actor: { agent: "alice", role: "lead", generation: lead.generation },
        action: "legacy-followup-1",
        task: "t-leg-1",
        title: "Follow up legacy order",
        role: "maker",
        event: legacyEvent.id,
      });
      expect(disp.workflow).toBe(legacyEvent.workflow);
      upgraded.publish(
        "alice",
        { topic: "room", type: "order", summary: "after migration" },
        "post-migration",
      );
    } finally {
      upgraded.close();
    }

    // 2. Repeated migration is a no-op and preserves the snapshot.
    expect(Board.migrate(copyPath, { backupFile: backupPath, to: 5 })).toEqual({
      from: 5,
      to: 5,
      migrated: false,
      backup: null,
    });
    const repeated = runCli("upgrade", copyPath, "--to", "5");
    expect(repeated.code).toBe(0);
    expect(JSON.parse(repeated.out).migrated).toBe(false);
    expect(readFileSync(backupPath).equals(backupBytes)).toBe(true);

    const reopened = new Board(copyPath, "orders");
    try {
      expect(reopened.schemaVersion).toBe(5);
      expect(reopened.contracts.report("orders", "shop", "legacy-followup-1").event).toBe(
        legacyEvent.id,
      );
    } finally {
      reopened.close();
    }

    // An invalid rollback snapshot must leave the current database untouched.
    const invalid = join(dir, "invalid.bak");
    writeFileSync(invalid, "not a sqlite database");
    expect(() => Board.rollback(copyPath, invalid)).toThrow();
    expect(inspectBoard(copyPath).version).toBe(5);

    // 3. Roll back to the snapshot.
    Board.rollback(copyPath, backupPath);
    expect(inspectBoard(copyPath)).toEqual(v4);
    expect(readFileSync(backupPath).equals(backupBytes)).toBe(true);
    const old = new OldStorage.Store(copyPath, "orders", {});
    try {
      expect(old.all("SELECT id FROM events WHERE project='orders'").length).toBe(1);
    } finally {
      old.close();
    }
    const rolledBack = new Board(copyPath, "orders");
    expect(rolledBack.schemaVersion).toBe(4);
    expect(() => rolledBack.contracts).toThrow("SCHEMA_UPGRADE_REQUIRED");
    rolledBack.close();

    // 4. Re-upgrade; the existing identical snapshot is reused unchanged.
    expect(Board.migrate(copyPath, { to: 5 })).toEqual({
      from: 4,
      to: 5,
      migrated: true,
      backup: backupPath,
    });
    expect(readFileSync(backupPath).equals(backupBytes)).toBe(true);
    const reUpgraded = new Board(copyPath, "orders");
    expect(reUpgraded.facts("bob")[0].id).toBe(legacyEvent.id);
    expect(reUpgraded.contracts).toBeDefined();
    reUpgraded.close();

    // 5. If old code writes after a rollback, preserve the earlier snapshot and take a new one.
    expect(runCli("rollback", copyPath, "--backup", backupPath).code).toBe(0);
    const legacyWriter = new OldStorage.Store(copyPath, "orders", {});
    legacyWriter.record("publish", "alice", legacyEvent.id, "after rollback");
    legacyWriter.close();

    expect(() => Board.migrate(copyPath, { backupFile: backupPath, to: 5 })).toThrow(
      "was not overwritten",
    );
    expect(inspectBoard(copyPath).version).toBe(4);
    const again = Board.migrate(copyPath, { to: 5 });
    expect(again).toEqual({
      from: 4,
      to: 5,
      migrated: true,
      backup: backupPath + ".1",
    });
    expect(readFileSync(backupPath).equals(backupBytes)).toBe(true);
    const latest = new Database(backupPath + ".1", { readonly: true });
    try {
      expect(
        latest.query("SELECT detail FROM audit_log WHERE detail='after rollback'").all(),
      ).toHaveLength(1);
    } finally {
      latest.close();
    }

    // Invalid targets are not created or modified.
    const missing = join(dir, "missing.sqlite");
    expect(runCli("upgrade", missing).code).not.toBe(0);
    expect(existsSync(missing)).toBe(false);
    expect(runCli("upgrade", invalid).code).not.toBe(0);
    expect(readFileSync(seedPath).equals(seedBefore)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function reviewFixture() {
  const dir = mkdtempSync(join(tmpdir(), "contracts-v2-review-"));
  const path = join(dir, "board.sqlite");
  new Board(path, "orders").close();
  Board.migrate(path);
  const board = new Board(path, "orders");
  const c = board.contracts;
  const base = { v: 2 as const, project: "orders", org: "shop" };
  c.createOrganization({
    ...base,
    by: "founder",
    roles: {
      lead: ["dispatch"],
      maker: ["submit"],
      reviewer: ["accept"],
      finance: ["settle"],
      finance2: ["settle"],
      finance3: ["settle"],
      final: ["accept"],
    },
  });
  for (const [role, agent] of [
    ["lead", "alice"],
    ["maker", "bob"],
    ["reviewer", "carol"],
    ["final", "erin"],
  ])
    c.appoint({ ...base, by: "founder", role, agent });

  let seq = 0;
  let verificationCalls = 0;
  const goals = new Goals(join(dir, "goals.sqlite"), {
    contracts: { ledger: c, project: "orders", org: "shop" },
    verify: () => {
      verificationCalls++;
      return { ok: true, evidence: "host verified" };
    },
  });
  const cmd = (actor: string, text: string, id = "review-" + ++seq) =>
    goals.command(actor, text, id);
  const token = (reply: string) => /token=(\S+)/.exec(reply)![1];
  const revoke = (role: string, generation = 1) =>
    c.revoke({ ...base, by: "founder", role, generation });
  const modules = await neoMailbox();
  const mailRoot = join(dir, "mail");
  const peers = new Map<string, { send: (text: string) => unknown; poll: () => string[] }>();
  for (const id of ["alice", "bob", "carol", "erin", "stranger"]) {
    modules.identity.createIdentity({ root: mailRoot, sessionId: id, name: id, cwd: dir });
    const mailbox = new modules.Mailbox({ root: mailRoot, sessionId: id });
    peers.set(id, {
      send: (text: string) => mailbox.send("ReviewRoom", text, { expect_reply: false }),
      poll: () => mailbox.poll().map((m: { body: string }) => m.body),
    });
  }
  const room = new Room(
    modules,
    mailRoot,
    board,
    "ReviewRoom",
    "bridge",
    online(modules, mailRoot),
    () => {},
    200,
    { goals, contractOrg: "shop" },
  );
  const roomCmd = (actor: string, text: string) => {
    const peer = peers.get(actor)!;
    peer.poll();
    peer.send(text);
    room.tick();
    return peer.poll().join("\n");
  };
  const submit = (goal: string, task: string) => {
    const t = token(cmd("bob", "CLAIM " + goal + " " + task));
    cmd("bob", "START " + goal + " " + task + " " + t);
    const submitted = cmd("bob", "SUBMIT " + goal + " " + task + " " + t + " artifact");
    return /version=(\S+)/.exec(submitted)![1];
  };
  const acceptedGoal = (goal: string) => {
    cmd("alice", "GOPEN " + goal + " deliver");
    cmd("alice", "TASK " + goal + " " + goal + "-task work");
    const version = submit(goal, goal + "-task");
    cmd("carol", "ACCEPT " + goal + " " + goal + "-task " + version + " checked");
  };
  return {
    dir,
    path,
    board,
    c,
    base,
    goals,
    cmd,
    token,
    revoke,
    roomCmd,
    submit,
    acceptedGoal,
    verificationCalls: () => verificationCalls,
    close() {
      room.close();
      goals.close();
      board.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("FINISH is rejected after reviewer revocation, directly and through Room", async () => {
  const f = await reviewFixture();
  try {
    f.acceptedGoal("g1");
    const before = f.goals.status("g1");
    const calls = f.verificationCalls();
    f.revoke("reviewer");
    expect(() => f.cmd("carol", "FINISH g1 integrated")).toThrow("STALE_GENERATION");
    expect(f.roomCmd("carol", "FINISH g1 integrated")).toContain("STALE_GENERATION");
    expect(f.goals.status("g1")).toBe(before);
    expect(f.verificationCalls()).toBe(calls);

    expect(f.roomCmd("erin", "FINISH g1 integrated")).toContain("SUCCEEDED");
    expect(JSON.parse(f.goals.status("g1")).state).toBe("SUCCEEDED");
  } finally {
    f.close();
  }
});

test("FINISH still requires the accept capability when the revoked reviewer retains another role", async () => {
  const f = await reviewFixture();
  try {
    f.acceptedGoal("g2");
    f.c.appoint({ ...f.base, by: "founder", role: "finance", agent: "carol" });
    f.revoke("reviewer");
    expect(f.c.activeAppointmentForAgent("orders", "shop", "carol", "settle")).not.toBeNull();
    const before = f.goals.status("g2");
    expect(() => f.cmd("carol", "FINISH g2 integrated")).toThrow("STALE_GENERATION");
    expect(f.roomCmd("carol", "FINISH g2 integrated")).toContain("STALE_GENERATION");
    expect(() => f.cmd("stranger", "FINISH g2 integrated")).toThrow("FORBIDDEN");
    expect(f.roomCmd("alice", "FINISH g2 integrated")).toContain("FORBIDDEN");
    expect(f.goals.status("g2")).toBe(before);
    expect(f.cmd("erin", "FINISH g2 integrated")).toContain("SUCCEEDED");
  } finally {
    f.close();
  }
});

test("all contract-bound goal writes and write replays require the appropriate current appointment", async () => {
  const f = await reviewFixture();
  try {
    f.cmd("alice", "GOPEN m1 managed goal", "open-m1");
    for (const task of ["claimed", "working", "released", "review"])
      f.cmd("alice", "TASK m1 " + task + " work");
    const claimed = f.token(f.cmd("bob", "CLAIM m1 claimed", "claim-m1"));
    const working = f.token(f.cmd("bob", "CLAIM m1 working"));
    f.cmd("bob", "START m1 working " + working);
    const released = f.token(f.cmd("bob", "CLAIM m1 released"));
    f.cmd("bob", "RELEASE m1 released " + released, "release-m1");
    const version = f.submit("m1", "review");

    f.cmd("alice", "GOPEN m2 blocked by lead");
    f.cmd("alice", "BLOCK m2 wait");
    f.cmd("alice", "GOPEN m3 blocked by worker");
    f.cmd("alice", "TASK m3 t3 work");
    f.cmd("bob", "CLAIM m3 t3");
    f.cmd("bob", "BLOCK m3 wait");
    f.acceptedGoal("finished");
    f.cmd("erin", "FINISH finished integrated", "finish-finished");

    // Each revoked actor keeps another role, so Room's general revocation check does not stop them.
    f.c.appoint({ ...f.base, by: "founder", role: "finance", agent: "alice" });
    f.c.appoint({ ...f.base, by: "founder", role: "finance2", agent: "bob" });
    f.c.appoint({ ...f.base, by: "founder", role: "finance3", agent: "carol" });
    f.revoke("lead");
    f.revoke("maker");
    f.revoke("reviewer");

    const cases: [string, string][] = [
      ["alice", "GOPEN m4 new goal"],
      ["alice", "TASK m1 another work"],
      ["alice", "CANCEL m1 cancel"],
      ["alice", "FAIL m1 fail"],
      ["alice", "BLOCK m1 block"],
      ["alice", "RESUME m2 resume"],
      ["bob", "RESUME m3 resume"],
      ["bob", "BLOCK m1 block"],
      ["bob", "CLAIM m1 released"],
      ["bob", "START m1 claimed " + claimed],
      ["bob", "RENEW m1 working " + working],
      ["bob", "RELEASE m1 claimed " + claimed],
      ["bob", "SUBMIT m1 working " + working + " artifact"],
      ["carol", "ACCEPT m1 review " + version + " ok"],
      ["carol", "REJECT m1 review " + version + " no"],
    ];
    const snapshot = () => JSON.stringify(["m1", "m2", "m3"].map((g) => f.goals.status(g)));
    const before = snapshot();
    for (const [actor, text] of cases) {
      expect(() => f.cmd(actor, text)).toThrow("STALE_GENERATION");
      expect(f.roomCmd(actor, text)).toContain("STALE_GENERATION");
    }
    expect(() => f.cmd("alice", "GOPEN m1 managed goal", "open-m1")).toThrow("STALE_GENERATION");
    expect(() => f.cmd("bob", "CLAIM m1 claimed", "claim-m1")).toThrow("STALE_GENERATION");
    expect(() => f.cmd("bob", "RELEASE m1 released " + released, "release-m1")).toThrow(
      "STALE_GENERATION",
    );
    f.revoke("final");
    expect(() => f.cmd("erin", "FINISH finished integrated", "finish-finished")).toThrow(
      "STALE_GENERATION",
    );
    expect(snapshot()).toBe(before);

    expect(() => f.cmd("stranger", "GOPEN m5 new goal")).toThrow("FORBIDDEN");
    expect(f.roomCmd("stranger", "PUB room unauthorized")).toContain("FORBIDDEN");
    expect(f.board.history().some((h) => h.summary === "unauthorized")).toBe(false);

    // Reappointing the same worker does not revive the lease issued to the old generation.
    f.c.appoint({ ...f.base, by: "founder", role: "maker", agent: "bob" });
    expect(() => f.cmd("bob", "START m1 claimed " + claimed)).toThrow("STALE_GENERATION");
    expect(() => f.cmd("bob", "RENEW m1 working " + working)).toThrow("STALE_GENERATION");
    expect(() => f.cmd("bob", "RELEASE m1 working " + working)).toThrow("STALE_GENERATION");
    expect(() => f.cmd("bob", "SUBMIT m1 working " + working + " artifact")).toThrow(
      "STALE_GENERATION",
    );
  } finally {
    f.close();
  }
});

test("accept replays identical reviews idempotently and rejects conflicting reviews", () => {
  const dir = mkdtempSync(join(tmpdir(), "contracts-v2-accept-"));
  const path = join(dir, "board.sqlite");
  new Board(path, "orders").close();
  Board.migrate(path);
  const board = new Board(path, "orders");
  const c = board.contracts;
  const base = { v: 2 as const, project: "orders", org: "shop" };
  try {
    c.createOrganization({
      ...base,
      by: "founder",
      roles: { lead: ["dispatch"], maker: ["submit"], reviewer: ["accept"], finance: ["settle"] },
    });
    c.appoint({ ...base, by: "founder", role: "lead", agent: "alice" });
    c.appoint({ ...base, by: "founder", role: "maker", agent: "bob" });
    c.appoint({ ...base, by: "founder", role: "reviewer", agent: "carol" });
    c.appoint({ ...base, by: "founder", role: "finance", agent: "dave" });
    const lead = { agent: "alice", role: "lead", generation: 1 };
    const carol = { agent: "carol", role: "reviewer", generation: 1 };
    const dispatch = () =>
      c.dispatch({
        ...base,
        actor: lead,
        action: "a1",
        task: "t1",
        title: "work",
        role: "maker",
      });

    const d1 = dispatch();
    c.submit({ ...base, action: "a1", attemptId: d1.attemptId, token: d1.token, artifact: "a", summary: "first" });
    const reject = {
      ...base,
      actor: carol,
      action: "a1",
      version: 1,
      verdict: "rejected" as const,
      evidence: "fix it",
    };
    const rejected = c.accept(reject);
    expect(c.accept(reject)).toEqual(rejected);

    const d2 = dispatch();
    c.submit({ ...base, action: "a1", attemptId: d2.attemptId, token: d2.token, artifact: "b", summary: "second" });
    expect(c.accept(reject)).toEqual(rejected);
    expect(c.report("orders", "shop", "a1").state).toBe("submitted");

    const accept = {
      ...base,
      actor: carol,
      action: "a1",
      version: 2,
      verdict: "accepted" as const,
      evidence: "good",
    };
    const accepted = c.accept(accept);
    const auditCount = () => board.audit().filter((r) => r.action === "contract.accept").length;
    expect(auditCount()).toBe(2);
    expect(c.accept(accept)).toEqual(accepted);
    expect(() => c.accept({ ...accept, verdict: "rejected" })).toThrow("STATE_CONFLICT");
    expect(() => c.accept({ ...accept, evidence: "different" })).toThrow("STATE_CONFLICT");
    expect(() => c.accept({ ...accept, version: 3 })).toThrow("STATE_CONFLICT");

    c.settle({
      ...base,
      actor: { agent: "dave", role: "finance", generation: 1 },
      action: "a1",
      revenue: 10,
      cost: 3,
      evidence: "paid",
    });
    expect(c.accept(accept)).toEqual(accepted);
    expect(c.report("orders", "shop", "a1").state).toBe("settled");
    expect(auditCount()).toBe(2);

    c.revoke({ ...base, by: "founder", role: "reviewer", generation: 1 });
    expect(() => c.accept(accept)).toThrow("STALE_GENERATION");
    c.appoint({ ...base, by: "founder", role: "reviewer", agent: "erin" });
    expect(() =>
      c.accept({ ...accept, actor: { agent: "erin", role: "reviewer", generation: 2 } }),
    ).toThrow("STATE_CONFLICT");
    expect(c.history("orders", "shop", "t1").reviews).toHaveLength(2);

  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function enlargeDatabase(path: string) {
  const db = new Database(path);
  try {
    const table = db.query("SELECT 1 FROM sqlite_master WHERE name='submissions'").get();
    for (let i = 0; i < 100; i++) {
      if (table)
        db.query(
          "INSERT INTO submissions(project,org,task,version,author,artifact,at) VALUES ('orders','shop','large',?,'bob',?,1)",
        ).run(i + 1, "x".repeat(200));
      else
        db.query(
          "INSERT INTO audit_log(project,at,action,agent,ref,detail) VALUES ('orders',1,'test',NULL,NULL,?)",
        ).run("x".repeat(200));
    }
  } finally {
    db.close();
  }
}

function corruptDatabase(path: string) {
  const data = readFileSync(path);
  // Keep the SQLite header and damage every subsequent page when possible.
  const pageSize = data.readUInt16BE(16) || 65536;
  if (data.length <= pageSize) throw Error("test database needs multiple pages");
  data.fill(255, pageSize);
  writeFileSync(path, data);
}

test("migration rejects a damaged new snapshot, deletes it and leaves the board at v4", () => {
  const dir = mkdtempSync(join(tmpdir(), "contracts-v2-snapshot-"));
  const path = join(dir, "board.sqlite");
  const backup = path + ".v4.bak";
  try {
    seedLegacy(path);
    enlargeDatabase(path);
    const before = inspectBoard(path);
    for (const mode of ["corrupt", "reported"] as const) {
      const original = Database.prototype.query;
      let corruptReported = false;
      const implementation = function (
        this: Database,
        ...args: Parameters<Database["query"]>
      ) {
        const sql = args[0];
        const statement = original.apply(this, args);
        if (sql === "VACUUM INTO ?") {
          return {
            run: (...values: Parameters<typeof statement.run>) => {
              const result = statement.run(...values);
              if (mode === "corrupt") corruptDatabase(String(values[0]));
              else corruptReported = true;
              return result;
            },
          } as unknown as typeof statement;
        }
        if (sql === "PRAGMA quick_check" && corruptReported) {
          return {
            get: () => ({ quick_check: "simulated integrity failure" }),
          } as unknown as typeof statement;
        }
        return statement;
      };
      Database.prototype.query = implementation as unknown as typeof Database.prototype.query;
      try {
        expect(() => Board.migrate(path)).toThrow("backup integrity check failed");
      } finally {
        Database.prototype.query = original;
      }
      expect(inspectBoard(path)).toEqual(before);
      expect(existsSync(backup)).toBe(false);
      expect(readdirSync(dir).filter((f) => f.includes(".bak"))).toEqual([]);
    }
    expect(Board.migrate(path).to).toBe(BOARD_SCHEMA_VERSION);
    for (const suffix of ["-journal"]) writeFileSync(path + suffix, "stale journal");
    Board.rollback(path, backup);
    expect(existsSync(path + "-journal")).toBe(false);
    expect(inspectBoard(path)).toEqual(before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("standalone contract rollback validates snapshots and replaces files atomically", () => {
  const dir = mkdtempSync(join(tmpdir(), "contracts-v2-standalone-rollback-"));
  const path = join(dir, "contracts.sqlite");
  const backup = join(dir, "backup.sqlite");
  try {
    createLegacyV1(path);
    enlargeDatabase(path);
    const ledger = new ContractsV2(path, "orders", { backupFile: backup });
    ledger.close();
    const backupBytes = readFileSync(backup);
    const current = readFileSync(path);

    expect(() => ContractsV2.rollback(path, path)).toThrow("backup path must differ");
    linkSync(path, join(dir, "hardlink.sqlite"));
    expect(() => ContractsV2.rollback(path, join(dir, "hardlink.sqlite"))).toThrow(
      "backup path must differ",
    );
    symlinkSync(path, join(dir, "symlink.sqlite"));
    expect(() => ContractsV2.rollback(path, join(dir, "symlink.sqlite"))).toThrow(
      "backup path must differ",
    );
    // Removing an unsuccessful target would lose data; failed restores must preserve it.
    expect(readFileSync(path).equals(current)).toBe(true);

    const corrupt = join(dir, "corrupt.sqlite");
    copyFileSync(backup, corrupt);
    corruptDatabase(corrupt);
    expect(() => ContractsV2.rollback(path, corrupt)).toThrow();

    const currentCopy = join(dir, "current-v2.sqlite");
    copyFileSync(path, currentCopy);
    expect(() => ContractsV2.rollback(path, currentCopy)).toThrow("pre-v2 contract snapshot");
    expect(readFileSync(path).equals(current)).toBe(true);

    const inode = statSync(path).ino;
    for (const suffix of ["-wal", "-shm", "-journal"])
      writeFileSync(path + suffix, "stale");
    ContractsV2.rollback(path, backup);
    for (const suffix of ["-wal", "-shm", "-journal"])
      expect(existsSync(path + suffix)).toBe(false);
    expect(readFileSync(path).equals(backupBytes)).toBe(true);
    expect(readFileSync(backup).equals(backupBytes)).toBe(true);
    expect(statSync(path).ino).not.toBe(inode);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    rmSync(join(dir, "hardlink.sqlite"));

    const old = new Database(path, { readonly: true });
    try {
      expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
    } finally {
      old.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Goals cached write replays reject stale lease/submission generation even after reappointment", async () => {
  const f = await reviewFixture();
  try {
    f.cmd("alice", "GOPEN rep1 replay generation check");
    f.cmd("alice", "TASK rep1 t-lease active lease task");
    f.cmd("alice", "TASK rep1 t-sub submitted task");

    const claim1 = f.cmd("bob", "CLAIM rep1 t-lease", "req-claim-1");
    const tok1 = f.token(claim1);
    const start1 = f.cmd("bob", "START rep1 t-lease " + tok1, "req-start-1");
    const renew1 = f.cmd("bob", "RENEW rep1 t-lease " + tok1, "req-renew-1");

    // While still on generation 1, cached replays return idempotently
    expect(f.cmd("bob", "CLAIM rep1 t-lease", "req-claim-1")).toBe(claim1);
    expect(f.cmd("bob", "START rep1 t-lease " + tok1, "req-start-1")).toBe(start1);
    expect(f.cmd("bob", "RENEW rep1 t-lease " + tok1, "req-renew-1")).toBe(renew1);

    const claimSub = f.cmd("bob", "CLAIM rep1 t-sub", "req-claim-sub");
    const tokSub = f.token(claimSub);
    f.cmd("bob", "START rep1 t-sub " + tokSub, "req-start-sub");
    const sub1 = f.cmd("bob", "SUBMIT rep1 t-sub " + tokSub + " artifact-gen1", "req-sub-1");
    expect(f.cmd("bob", "SUBMIT rep1 t-sub " + tokSub + " artifact-gen1", "req-sub-1")).toBe(sub1);

    // Revoke bob (gen 1) and reappoint bob as gen 2: bob has submit capability again,
    // but cached replays of gen-1 lease/submission commands must fail with STALE_GENERATION.
    f.revoke("maker", 1);
    const maker2 = f.c.appoint({ ...f.base, by: "founder", role: "maker", agent: "bob" });
    expect(maker2.generation).toBe(2);

    expect(() => f.cmd("bob", "CLAIM rep1 t-lease", "req-claim-1")).toThrow("STALE_GENERATION");
    expect(() => f.cmd("bob", "START rep1 t-lease " + tok1, "req-start-1")).toThrow("STALE_GENERATION");
    expect(() => f.cmd("bob", "RENEW rep1 t-lease " + tok1, "req-renew-1")).toThrow("STALE_GENERATION");
    expect(() => f.cmd("bob", "SUBMIT rep1 t-sub " + tokSub + " artifact-gen1", "req-sub-1")).toThrow(
      "STALE_GENERATION",
    );
  } finally {
    f.close();
  }
});
