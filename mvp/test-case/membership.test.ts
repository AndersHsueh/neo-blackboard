import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { BOARD_SCHEMA_VERSION } from "../src/storage";
import { Goals } from "../src/goals";
import { ContractError } from "../src/contracts-v2";
import { Membership } from "../src/neo/membership";
import { neoMailbox, online, Room } from "../src/neo/room";

function makeMigratedBoard(dir: string, filename: string, project: string) {
  const path = join(dir, filename);
  const init = new Board(path, project);
  expect(init.schemaVersion).toBe(4);
  init.close();
  const mig = Board.migrate(path);
  expect(mig.to).toBe(BOARD_SCHEMA_VERSION);
  return { path, board: new Board(path, project) };
}

test("online join Spark without restarting room and reconnect restores subscriptions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "membership-join-reconnect-"));
  const mailRoot = join(dir, "mail");
  const modules = await neoMailbox();
  const { board } = makeMigratedBoard(dir, "board.sqlite", "alpha");

  board.contracts.createOrganization({
    v: 2,
    project: "alpha",
    org: "studio",
    by: "bridge",
    roles: {
      lead: ["dispatch"],
      maker: ["submit"],
      qa: ["accept"],
    },
  });
  const ms = new Membership(board, "studio", "bridge");

  function createPeer(sessionId: string, displayName: string) {
    modules.identity.createIdentity({ root: mailRoot, sessionId, name: displayName, cwd: dir });
    const mailbox = new modules.Mailbox({ root: mailRoot, sessionId });
    return {
      sessionId,
      send: (text: string) => mailbox.send("StudioRoom", text, { expect_reply: false }),
      poll: () => mailbox.poll().map((m: { body: string }) => m.body),
    };
  }

  const alice1 = createPeer("sess-alice-1", "Alice");
  const bob1 = createPeer("sess-bob-1", "Bob");

  ms.join("bridge", { employee: "alice", role: "lead", session: alice1.sessionId, name: "Alice" });
  ms.join("bridge", { employee: "bob", role: "maker", session: bob1.sessionId, name: "Bob" });

  const room = new Room(
    modules,
    mailRoot,
    board,
    "StudioRoom",
    "bridge",
    online(modules, mailRoot),
    () => {},
    100,
    { membership: ms },
  );

  try {
    // Alice and Bob subscribe and work normally
    alice1.send("SUB build");
    bob1.send("SUB build");
    room.tick();

    // Online join Spark WITHOUT restarting Room
    const spark1 = createPeer("sess-spark-1", "Spark");
    const joinedSpark = ms.join("bridge", {
      employee: "spark",
      role: "qa",
      session: spark1.sessionId,
      name: "Spark",
    });
    expect(joinedSpark.generation).toBe(1);
    room.tick();

    // Spark subscribes and publishes; Alice and Bob keep working seamlessly
    spark1.send("SUB build");
    room.tick();
    bob1.send("PUB build release-rc1");
    room.tick();

    const aliceGot = alice1.poll();
    const sparkGot = spark1.poll();
    expect(aliceGot.some((b: string) => b.includes("release-rc1"))).toBe(true);
    expect(sparkGot.some((b: string) => b.includes("release-rc1"))).toBe(true);
    room.tick();

    // Alice legally switches to a new process session (reconnect): generation stays 1, subscriptions restored
    const alice2 = createPeer("sess-alice-2", "Alice");
    const reconnected = ms.reconnect("bridge", {
      employee: "alice",
      session: alice2.sessionId,
      name: "Alice",
    });
    expect(reconnected.generation).toBe(1);
    room.tick();

    // Old process sess-alice-1 is immediately rejected
    alice1.send("PUB build stale-old-session");
    room.tick();
    expect(board.history().some((f) => f.summary === "stale-old-session")).toBe(false);

    // New process sess-alice-2 receives new publications on her original "build" subscription without re-SUB
    spark1.send("PUB build qa-passed-rc1");
    room.tick();
    const alice2Got = alice2.poll();
    expect(alice2Got.some((b: string) => b.includes("qa-passed-rc1"))).toBe(true);
    room.tick();
  } finally {
    room.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-name impersonation, cross-project reads and revoked old-process submissions are rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "membership-security-"));
  const mailRoot = join(dir, "mail");
  const modules = await neoMailbox();
  const { path: sharedPath, board: boardA } = makeMigratedBoard(dir, "shared.sqlite", "alpha");
  const boardB = new Board(sharedPath, "beta");
  const goalsA = new Goals(join(dir, "goals-a.sqlite"), {
    contracts: { ledger: boardA.contracts, project: "alpha", org: "studio" },
  });

  boardA.contracts.createOrganization({
    v: 2,
    project: "alpha",
    org: "studio",
    by: "bridgeA",
    roles: { lead: ["dispatch"], maker: ["submit"], qa: ["accept"] },
  });
  boardB.contracts.createOrganization({
    v: 2,
    project: "beta",
    org: "studio",
    by: "bridgeB",
    roles: { lead: ["dispatch"], maker: ["submit"] },
  });

  const msA = new Membership(boardA, "studio", "bridgeA");
  const msB = new Membership(boardB, "studio", "bridgeB");

  function createPeer(sessionId: string, displayName: string) {
    modules.identity.createIdentity({ root: mailRoot, sessionId, name: displayName, cwd: dir });
    const mailbox = new modules.Mailbox({ root: mailRoot, sessionId });
    return {
      sessionId,
      sendTo: (roomAlias: string, text: string) =>
        mailbox.send(roomAlias, text, { expect_reply: false }),
      poll: () => mailbox.poll().map((m: { body: string }) => m.body),
    };
  }

  const aliceA = createPeer("sess-alice-a", "Alice");
  const bobA = createPeer("sess-bob-a", "Bob");
  // Impostor with identical display name "Alice"
  const impostor = createPeer("sess-impostor", "Alice");
  // Member belonging to project B only
  const malloryB = createPeer("sess-mallory-b", "Mallory");

  msA.join("bridgeA", { employee: "alice", role: "lead", session: aliceA.sessionId, name: "Alice" });
  msA.join("bridgeA", { employee: "bob", role: "maker", session: bobA.sessionId, name: "Bob" });
  msB.join("bridgeB", { employee: "mallory", role: "maker", session: malloryB.sessionId, name: "Mallory" });

  const roomA = new Room(
    modules,
    mailRoot,
    boardA,
    "RoomA",
    "bridgeA",
    online(modules, mailRoot),
    () => {},
    100,
    { goals: goalsA, membership: msA },
  );

  try {
    // Seed a secret event in project A
    aliceA.sendTo("RoomA", "PUB secret alpha-only-data");
    roomA.tick();
    expect(boardA.history().some((f) => f.summary === "alpha-only-data")).toBe(true);

    // 1. Same-name impersonation rejected (both authenticate() and Room commands)
    expect(() => msA.authenticate(impostor.sessionId)).toThrow("FORBIDDEN");
    impostor.sendTo("RoomA", "PUB secret forged-by-same-name");
    impostor.sendTo("RoomA", "READ secret");
    roomA.tick();
    expect(boardA.history().some((f) => f.summary === "forged-by-same-name")).toBe(false);
    expect(impostor.poll()).toHaveLength(0);

    // 2. Cross-project reads rejected (project B cannot authenticate, read facts, or see project A events)
    expect(() => msA.authenticate(malloryB.sessionId)).toThrow("FORBIDDEN");
    malloryB.sendTo("RoomA", "READ secret");
    malloryB.sendTo("RoomA", "LIST");
    roomA.tick();
    expect(malloryB.poll()).toHaveLength(0);
    expect(boardB.facts("mallory")).toHaveLength(0);

    // 3. Revoked old process submission rejected across Goals, Room, and Board.complete; queued work returned
    goalsA.command("alice", "GOPEN g-sec Security task", "g1");
    goalsA.command("alice", "TASK g-sec t-sec Deliver secure artifact", "g2");
    const claimed = goalsA.command("bob", "CLAIM g-sec t-sec", "g3");
    const tok = /token=(\S+)/.exec(claimed)![1];
    goalsA.command("bob", "START g-sec t-sec " + tok, "g4");

    // Also give bob an in-flight board job
    boardA.subscribe({ agent: "bob", name: "sec", all: [{ topic: "room", type: "sec" }] });
    boardA.publish("alice", { topic: "room", type: "sec", summary: "work-item" }, "p1");
    boardA.dispatch();
    const bobJob = boardA.claim("bob")!;
    expect(bobJob).not.toBeNull();

    // Host revokes bob
    const revoked = msA.deactivate("bridgeA", { employee: "bob", reason: "revoked" });
    expect(revoked).toHaveLength(1);
    expect(revoked[0].revokedAt).not.toBeNull();

    // Old board job token is invalidated (returned to ready queue)
    expect(boardA.complete(bobJob)).toBe(false);
    expect(boardA.status().jobs.some((j) => j.id === bobJob.id && j.state === "ready")).toBe(true);

    // Old process cannot submit via Goals
    expect(() => goalsA.command("bob", "SUBMIT g-sec t-sec " + tok + " late-payload", "g5")).toThrow(
      "STALE_GENERATION",
    );

    // Old process cannot submit/publish via Room
    bobA.sendTo("RoomA", "PUB secret late-from-revoked-bob");
    bobA.sendTo("RoomA", "SUBMIT g-sec t-sec " + tok + " late-via-room");
    roomA.tick();
    expect(boardA.history().some((f) => f.summary === "late-from-revoked-bob")).toBe(false);

    // Revoked employee cannot reconnect
    expect(() =>
      msA.reconnect("bridgeA", { employee: "bob", session: "sess-bob-new" }),
    ).toThrow("STALE_GENERATION");
  } finally {
    roomA.close();
    goalsA.close();
    boardB.close();
    boardA.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("post transfer hands successor only host-authorized handover content and isolates predecessor private scope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "membership-transfer-"));
  const mailRoot = join(dir, "mail");
  const modules = await neoMailbox();
  const { board } = makeMigratedBoard(dir, "board.sqlite", "alpha");

  board.contracts.createOrganization({
    v: 2,
    project: "alpha",
    org: "studio",
    by: "bridge",
    roles: { lead: ["dispatch"], maker: ["submit"] },
  });
  const ms = new Membership(board, "studio", "bridge");

  function createPeer(sessionId: string, displayName: string) {
    modules.identity.createIdentity({ root: mailRoot, sessionId, name: displayName, cwd: dir });
    const mailbox = new modules.Mailbox({ root: mailRoot, sessionId });
    return {
      sessionId,
      send: (text: string) => mailbox.send("HandoverRoom", text, { expect_reply: false }),
      poll: () => mailbox.poll().map((m: { body: string }) => m.body),
    };
  }

  const alice = createPeer("sess-alice", "Alice");
  const bob = createPeer("sess-bob", "Bob");
  const spark = createPeer("sess-spark", "Spark");

  ms.join("bridge", {
    employee: "alice",
    role: "lead",
    session: alice.sessionId,
    name: "Alice",
    read: ["room", "private"],
    publish: ["room", "private"],
  });
  ms.join("bridge", {
    employee: "bob",
    role: "maker",
    session: bob.sessionId,
    name: "Bob",
    read: ["room", "private"],
    publish: ["room", "private"],
  });

  // Seed both a public room event and a private event that Bob can read, plus queued jobs for both
  board.subscribe({ agent: "bob", name: "priv", all: [{ topic: "private", type: "secret" }] });
  board.subscribe({ agent: "bob", name: "pub", all: [{ topic: "room", type: "order" }] });
  board.publish("alice", { topic: "private", type: "secret", summary: "bob-private-secret" }, "priv-1");
  board.publish("alice", { topic: "room", type: "order", summary: "order-public-1" }, "pub-1");
  board.dispatch();

  const room = new Room(
    modules,
    mailRoot,
    board,
    "HandoverRoom",
    "bridge",
    online(modules, mailRoot),
    () => {},
    100,
    { membership: ms },
  );

  try {
    // Transfer maker role from Bob -> Spark with restricted read=["room"] and explicit handover note
    const result = ms.transfer("bridge", {
      from: "bob",
      to: "spark",
      role: "maker",
      session: spark.sessionId,
      name: "Spark",
      read: ["room"],
      publish: ["room"],
      handover: [
        {
          title: "订单交接",
          summary: "order-public-1 待打包发货",
          artifact: "doc://handover/order-1",
        },
      ],
      handoverJobs: true,
    });

    expect(result.revoked.generation).toBe(1);
    expect(result.appointed.generation).toBe(2);
    // Only the "room" job is moved; the "private" job is NOT handed over to Spark
    expect(result.movedJobs).toBe(1);
    expect(result.handover).toHaveLength(1);
    expect(result.handover[0].title).toBe("订单交接");
    expect(result.handover[0].generation).toBe(2);

    // Spark cannot read Bob's private topic facts
    const sparkFacts = board.facts("spark");
    expect(sparkFacts.some((f) => f.topic === "private")).toBe(false);
    expect(sparkFacts.some((f) => f.summary === "order-public-1")).toBe(true);

    // Room delivers the authorized handover notice to Spark (without private data)
    room.tick();
    const sparkMsgs = spark.poll();
    expect(sparkMsgs.some((m: string) => m.includes("授权交接内容") && m.includes("order-public-1 待打包发货"))).toBe(true);
    expect(sparkMsgs.some((m: string) => m.includes("bob-private-secret"))).toBe(false);

    // Predecessor Bob has no handover access and cannot act anymore
    expect(ms.handoverFor("bob")).toHaveLength(0);
    expect(() => ms.authenticate(bob.sessionId)).toThrow("FORBIDDEN");

    // Verify no separate identity table was created: appointments live in contract_appointments
    const raw = new Database(join(dir, "board.sqlite"), { readonly: true });
    try {
      const apptRows = raw
        .query<{ agent: string; generation: number; revoked_at: number | null }, []>(
          "SELECT agent,generation,revoked_at FROM contract_appointments WHERE project='alpha' AND org='studio' AND role='maker' ORDER BY generation",
        )
        .all();
      expect(apptRows).toHaveLength(2);
      expect(apptRows[0].agent).toBe("bob");
      expect(apptRows[0].revoked_at).not.toBeNull();
      expect(apptRows[1].agent).toBe("spark");
      expect(apptRows[1].generation).toBe(2);
      expect(apptRows[1].revoked_at).toBeNull();
    } finally {
      raw.close();
    }
  } finally {
    room.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host-only enforcement and explicit v5 schema gate on Membership", () => {
  const dir = mkdtempSync(join(tmpdir(), "membership-gate-"));
  const v4Path = join(dir, "v4.sqlite");
  const v4Board = new Board(v4Path, "alpha");
  try {
    expect(v4Board.schemaVersion).toBe(4);
    let err: unknown;
    try {
      new Membership(v4Board, "studio", "bridge");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ContractError);
    expect((err as ContractError).code).toBe("SCHEMA_UPGRADE_REQUIRED");
    // Must remain v4 (no implicit upgrade)
    expect(v4Board.schemaVersion).toBe(4);
    v4Board.close();

    // After explicit migration, non-host calls are rejected
    Board.migrate(v4Path);
    const v5Board = new Board(v4Path, "alpha");
    try {
      v5Board.contracts.createOrganization({
        v: 2,
        project: "alpha",
        org: "studio",
        by: "bridge",
        roles: { maker: ["submit"] },
      });
      const ms = new Membership(v5Board, "studio", "bridge");
      expect(() =>
        ms.join("not-host", { employee: "bob", role: "maker", session: "s1" }),
      ).toThrow("FORBIDDEN");
      ms.join("bridge", { employee: "bob", role: "maker", session: "s1" });
      expect(() =>
        ms.reconnect("not-host", { employee: "bob", session: "s2" }),
      ).toThrow("FORBIDDEN");
      expect(() =>
        ms.deactivate("not-host", { employee: "bob" }),
      ).toThrow("FORBIDDEN");
    } finally {
      v5Board.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
