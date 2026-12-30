import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { Goals } from "../src/goals";
import { neoMailbox, online, Room } from "../src/neo/room";
import {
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
    expect(board.schemaVersion).toBe(5);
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

test("legacy v4 board.sqlite copy upgrades to v5, preserves history, is idempotent, rolls back cleanly, and upgrades again", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-v4-mig-"));
  const seedPath = join(dir, "seed-v4.sqlite");
  const copyPath = join(dir, "copy-board.sqlite");
  const backupPath = join(dir, "copy-board.v4.bak");

  try {
    // 1. Create a realistic v4 board database (without any contract_* tables)
    const seed = new Board(seedPath, "orders");
    seed.register({ agent: "alice", read: ["room"], publish: ["room"] });
    seed.register({ agent: "bob", read: ["room"], publish: ["room"] });
    seed.subscribe({ agent: "bob", name: "orders", all: [{ topic: "room", type: "order" }] });
    const legacyEvent = seed.publish("alice", { topic: "room", type: "order", summary: "legacy-order-001" }, "leg-1");
    seed.dispatch();
    const job = seed.claim("bob")!;
    seed.complete(job);
    seed.close();

    // Downgrade seed to pure v4 schema (drop v5 contract_* tables and set PRAGMA user_version=4)
    const rawSeed = new Database(seedPath, { strict: true });
    rawSeed.exec(`
      DROP INDEX IF EXISTS contract_live_appointment;
      DROP TABLE IF EXISTS contract_outcomes;
      DROP TABLE IF EXISTS contract_reviews;
      DROP TABLE IF EXISTS contract_submissions;
      DROP TABLE IF EXISTS contract_attempts;
      DROP TABLE IF EXISTS contract_actions;
      DROP TABLE IF EXISTS contract_tasks;
      DROP TABLE IF EXISTS contract_appointments;
      DROP TABLE IF EXISTS contract_orgs;
      PRAGMA user_version=4;
    `);
    rawSeed.close();

    // Work strictly on a copy of the legacy database (never mutate the original)
    copyFileSync(seedPath, copyPath);

    // 2. Upgrade copy from v4 -> v5
    const upgraded = new Board(copyPath, "orders", { backupFile: backupPath });
    expect(upgraded.migration).toEqual({ from: 4, to: 5, migrated: true, backup: backupPath });
    expect(existsSync(backupPath)).toBe(true);

    // Pre-migration backup is still a valid v4 database
    const bakDb = new Database(backupPath, { readonly: true, strict: true });
    expect(bakDb.query("PRAGMA user_version").get()).toEqual({ user_version: 4 });
    bakDb.close();

    // All historical v4 events, jobs and audit entries remain readable
    const history = upgraded.facts("bob");
    expect(history.map((f) => f.id)).toEqual([legacyEvent.id]);
    expect(history[0].summary).toBe("legacy-order-001");
    expect(upgraded.status().jobs[0].state).toBe("done");
    expect(upgraded.audit().length).toBeGreaterThanOrEqual(3);

    // New v2 contracts can immediately reference historical v4 events
    upgraded.contracts.createOrganization({
      v: 2,
      project: "orders",
      org: "shop",
      by: "founder",
      roles: { lead: ["dispatch"], maker: ["submit"] },
    });
    const lead = upgraded.contracts.appoint({ v: 2, project: "orders", org: "shop", by: "founder", role: "lead", agent: "alice" });
    upgraded.contracts.appoint({ v: 2, project: "orders", org: "shop", by: "founder", role: "maker", agent: "bob" });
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
    upgraded.close();

    // 3. Repeated upgrade is idempotent and preserves both history and v2 contract rows
    const backupMtimeBefore = new Database(backupPath, { readonly: true }).query("PRAGMA user_version").get();
    const reopened = new Board(copyPath, "orders", { backupFile: backupPath });
    expect(reopened.migration).toEqual({ from: 5, to: 5, migrated: false, backup: null });
    expect(reopened.facts("bob")[0].id).toBe(legacyEvent.id);
    expect(reopened.contracts.report("orders", "shop", "legacy-followup-1").event).toBe(legacyEvent.id);
    reopened.close();
    expect(new Database(backupPath, { readonly: true }).query("PRAGMA user_version").get()).toEqual(backupMtimeBefore);

    // 4. Rollback drill restores exact v4 state (user_version=4, no contract_* tables, history intact)
    Board.rollback(copyPath, backupPath);
    const rolledBack = new Database(copyPath, { readonly: true, strict: true });
    expect(rolledBack.query("PRAGMA user_version").get()).toEqual({ user_version: 4 });
    const v5Tables = rolledBack
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'contract_%'")
      .all();
    expect(v5Tables).toHaveLength(0);
    const legacyRow = rolledBack
      .query<{ id: string }, [string]>("SELECT id FROM events WHERE id=?")
      .get(legacyEvent.id);
    expect(legacyRow?.id).toBe(legacyEvent.id);
    rolledBack.close();

    // 5. Re-upgrading after rollback succeeds cleanly again
    const reUpgraded = new Board(copyPath, "orders", { backupFile: backupPath });
    expect(reUpgraded.migration).toEqual({ from: 4, to: 5, migrated: true, backup: backupPath });
    expect(reUpgraded.facts("bob")[0].id).toBe(legacyEvent.id);
    reUpgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
