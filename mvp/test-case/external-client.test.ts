import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as V8 from "./fixtures/storage-v8";
import { Board } from "../src/board";
import {
  ClientRegistry,
  INVITE_DEFAULT_TTL_MS,
  readSecretFileStrict,
  writeSecretFileStrict,
} from "../src/client-auth";
import { ClientHost } from "../src/client-host";
import { BlackboardClient } from "../src/client";
import { ContractError } from "../src/contracts-v2";
import { Goals } from "../src/goals";
import { Membership } from "../src/neo/membership";
import { neoMailbox, online, Room } from "../src/neo/room";
import { Recruitment } from "../src/recruitment";
import {
  BOARD_CLIENT_SCHEMA_VERSION,
  BOARD_DEFAULT_SCHEMA_VERSION,
  BOARD_SCHEMA_VERSION,
} from "../src/storage";

const here = import.meta.dir;

function runScript(script: string, args: string[], envExtra: Record<string, string> = {}) {
  const p = Bun.spawnSync([process.execPath, resolve(here, "..", script), ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...envExtra },
  });
  return {
    code: p.exitCode,
    out: p.stdout.toString("utf8"),
    err: p.stderr.toString("utf8"),
  };
}

async function runScriptAsync(
  script: string,
  args: string[],
  envExtra: Record<string, string> = {},
) {
  const p = Bun.spawn([process.execPath, resolve(here, "..", script), ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...envExtra },
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, out, err };
}

function version(path: string): number {
  const db = new Database(path, { readonly: true });
  try {
    return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

function tables(path: string): string[] {
  const db = new Database(path, { readonly: true });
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

function setupOrg(board: Board, org = "studio", by = "bridge") {
  board.contracts.createOrganization({
    v: 2,
    project: board.project,
    org,
    by,
    roles: {
      lead: ["dispatch"],
      maker: ["submit"],
      qa: ["accept"],
      helper: ["submit"],
    },
  });
}

function makeV9Board(dir: string, filename: string, project: string) {
  const path = join(dir, filename);
  const init = new Board(path, project);
  expect(init.schemaVersion).toBe(4);
  init.close();
  const mig = Board.migrate(path, { to: 9 });
  expect(mig.to).toBe(9);
  return { path, board: new Board(path, project) };
}

test("schema v9 stepwise migration from v8, fail-closed v8 Store, default open stays v4, and v9->v4 rollbacks", () => {
  expect(BOARD_DEFAULT_SCHEMA_VERSION).toBe(4);
  expect(BOARD_CLIENT_SCHEMA_VERSION).toBe(9);
  expect(BOARD_SCHEMA_VERSION).toBeGreaterThanOrEqual(9);

  const dir = mkdtempSync(join(tmpdir(), "nb-i5-v9-"));
  try {
    // 1. Default open creates v4 and re-opening v4 performs zero writes.
    const v4Path = join(dir, "v4.sqlite");
    const b4 = new Board(v4Path, "alpha");
    try {
      expect(b4.schemaVersion).toBe(4);
      b4.register({ agent: "alice", read: ["room"], publish: ["room"] });
      b4.publish("alice", { topic: "room", type: "note", summary: "seed-v4" }, "seed-1");
    } finally {
      b4.close();
    }
    const v4BytesBefore = readFileSync(v4Path);
    const b4Reopen = new Board(v4Path, "alpha");
    expect(b4Reopen.schemaVersion).toBe(4);
    b4Reopen.close();
    expect(readFileSync(v4Path).equals(v4BytesBefore)).toBe(true);

    // 2. Upgrade v4 -> v8 using v8 fixture Store; v8 refuses ClientRegistry with SCHEMA_UPGRADE_REQUIRED.
    const v8Path = join(dir, "from-v8.sqlite");
    copyFileSync(v4Path, v8Path);
    expect(V8.Store.migrate(v8Path)).toMatchObject({ from: 4, to: 8, migrated: true });
    expect(version(v8Path)).toBe(8);

    const b8 = new Board(v8Path, "alpha");
    try {
      expect(b8.schemaVersion).toBe(8);
      setupOrg(b8);
      const ms8 = new Membership(b8, "studio", "bridge");
      let err: unknown;
      try {
        new ClientRegistry(b8, ms8);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ContractError);
      expect((err as ContractError).code).toBe("SCHEMA_UPGRADE_REQUIRED");
      expect((err as ContractError).message).toContain("v9");
      expect((err as ContractError).message).toContain("migrate.ts");
    } finally {
      b8.close();
    }
    expect(version(v8Path)).toBe(8);

    // 3. Single-step v8 -> v9 via migrate.ts creates .v8.bak and v9 tables.
    const up9 = runScript("migrate.ts", ["upgrade", v8Path, "--to", "9"]);
    expect(up9.code).toBe(0);
    expect(JSON.parse(up9.out)).toMatchObject({
      from: 8,
      to: 9,
      migrated: true,
      backup: v8Path + ".v8.bak",
    });
    expect(version(v8Path)).toBe(9);
    expect(version(v8Path + ".v8.bak")).toBe(8);
    expect(tables(v8Path)).toEqual(
      expect.arrayContaining(["client_invites", "client_credentials"]),
    );

    // Repeat upgrade is idempotent; v8 Store refuses to open v9 (fail-closed).
    const snap8 = readFileSync(v8Path + ".v8.bak");
    expect(Board.migrate(v8Path, { to: 9 })).toEqual({ from: 9, to: 9, migrated: false, backup: null });
    expect(readFileSync(v8Path + ".v8.bak").equals(snap8)).toBe(true);
    expect(() => new V8.Store(v8Path, "alpha", {})).toThrow("unsupported schema version");

    // 4. Stepwise v4 -> v5 -> v6 -> v7 -> v8 -> v9 and stepwise rollback v9 -> v8 -> v7 -> v6 -> v5 -> v4.
    const step = runScript("migrate.ts", ["upgrade", v4Path, "--to", "9"]);
    expect(step.code).toBe(0);
    expect(JSON.parse(step.out)).toMatchObject({ from: 4, to: 9, migrated: true });
    expect(version(v4Path)).toBe(9);
    for (const v of [4, 5, 6, 7, 8]) {
      expect(existsSync(v4Path + ".v" + v + ".bak")).toBe(true);
      expect(version(v4Path + ".v" + v + ".bak")).toBe(v);
    }

    for (const target of [8, 7, 6, 5, 4]) {
      const rb = runScript("migrate.ts", ["rollback", v4Path, "--to", String(target)]);
      expect(rb.code).toBe(0);
      expect(version(v4Path)).toBe(target);
      if (target === 8) {
        expect(tables(v4Path)).not.toContain("client_invites");
        expect(tables(v4Path)).not.toContain("client_credentials");
      }
    }

    const b4After = new Board(v4Path, "alpha");
    try {
      expect(b4After.history().map((f) => f.summary)).toContain("seed-v4");
    } finally {
      b4After.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Unix socket 0700/0600 permissions, strict 0600 secret file guard, and atomic invite+join rollback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-perm-"));
  const { board } = makeV9Board(dir, "board.sqlite", "alpha");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const reg = new ClientRegistry(board, ms);
    const sockDir = join(dir, "sock");
    const sockPath = join(sockDir, "host.sock");
    const host = new ClientHost({ board, membership: ms, registry: reg, socketPath: sockPath });
    await host.start();
    try {
      expect(statSync(sockDir).mode & 0o777).toBe(0o700);
      expect(statSync(sockPath).mode & 0o777).toBe(0o600);

      // Invite file with 0644 permissions must be rejected.
      const { invite, token: inviteToken } = reg.createInvite("bridge", {
        employee: "bob",
        role: "maker",
        read: ["room"],
        publish: ["room"],
      });
      const looseFile = join(dir, "loose.secret");
      writeSecretFileStrict(looseFile, inviteToken);
      chmodSync(looseFile, 0o644);
      expect(() => readSecretFileStrict(looseFile)).toThrow("INSECURE_FILE_PERMISSIONS");

      // Strict 0600 succeeds; test credential file permission guard too.
      chmodSync(looseFile, 0o600);
      const credFile = join(dir, "bob.cred");
      const client = new BlackboardClient({ socketPath: sockPath, credentialFile: credFile });
      const joined = await client.joinFromInviteFile(looseFile, credFile);
      expect(joined.member.employee).toBe("bob");
      expect(statSync(credFile).mode & 0o777).toBe(0o600);

      // Loosening credential file to 0644 causes client to refuse loading it.
      chmodSync(credFile, 0o644);
      await expect(client.login()).rejects.toThrow("INSECURE_FILE_PERMISSIONS");
      chmodSync(credFile, 0o600);
      const logged = await client.login();
      expect(logged.employee).toBe("bob");

      // Atomic rollback: maker role is already held by bob, so charlie's invite redeem
      // fails inside Membership.join and MUST roll back client_invites to 'pending' with no credential written.
      const { invite: charlieInv, token: charlieToken } = reg.createInvite("bridge", {
        employee: "charlie",
        role: "maker",
        read: ["room"],
        publish: ["room"],
      });
      expect(() => reg.redeemInvite(charlieToken)).toThrow("role maker is held by bob");
      const afterFail = reg.listInvites("bridge").find((i) => i.id === charlieInv.id)!;
      expect(afterFail.state).toBe("pending");
      expect(afterFail.usedAt).toBeNull();
      const credCount = board
        .storeHandle()
        .one<{ n: number }>("SELECT COUNT(*) n FROM client_credentials WHERE employee='charlie'")!.n;
      expect(credCount).toBe(0);
      expect(invite.id).toBeTruthy();
    } finally {
      await host.close();
    }
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Neo Room and external reference client interop: cross-client delivery both ways", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-interop-"));
  const mailRoot = join(dir, "mail");
  const modules = await neoMailbox();
  const { board } = makeV9Board(dir, "board.sqlite", "alpha");
  const goals = new Goals(join(dir, "goals.sqlite"), {
    contracts: { ledger: board.contracts, project: board.project, org: "studio" },
    creators: ["alice"],
  });
  let room: Room | undefined;
  let host: ClientHost | undefined;

  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const reg = new ClientRegistry(board, ms);

    // Neo peer: Alice (lead)
    const aliceSession = "neo-alice-1";
    modules.identity.createIdentity({ root: mailRoot, sessionId: aliceSession, name: "Alice", cwd: dir });
    const aliceBox = new modules.Mailbox({ sessionId: aliceSession, root: mailRoot });
    ms.join("bridge", {
      employee: "alice",
      role: "lead",
      session: aliceSession,
      name: "Alice",
      read: ["room"],
      publish: ["room"],
    });

    // Open a goal & task for cross-client delivery
    goals.command("alice", "GOPEN G1 跨客户端协同交付", "gopen-1");
    goals.command("alice", "TASK G1 T1 由外部客户端完成交付", "task-1");

    room = new Room(
      modules,
      mailRoot,
      board,
      "Board",
      "bridge",
      online(modules, mailRoot),
      () => {},
      60,
      { membership: ms, goals, goal: "G1" },
    );

    // Alice subscribes to 'delivery' topic in Neo Room
    aliceBox.send("Board", "SUB delivery", { expect_reply: false });
    room.tick();

    // Start Unix socket ClientHost for external client Bob (maker)
    const sockPath = join(dir, "c", "host.sock");
    host = new ClientHost({ board, membership: ms, registry: reg, goals, socketPath: sockPath });
    await host.start();

    const { token: bobInvite } = reg.createInvite("bridge", {
      employee: "bob",
      role: "maker",
      name: "External Bob",
      read: ["room"],
      publish: ["room"],
    });
    const bobInviteFile = join(dir, "bob.invite");
    const bobCredFile = join(dir, "bob.cred");
    writeSecretFileStrict(bobInviteFile, bobInvite);

    const bob = new BlackboardClient({ socketPath: sockPath, credentialFile: bobCredFile });
    const joined = await bob.joinFromInviteFile(bobInviteFile, bobCredFile, { initialCursor: 0 });
    expect(joined.member.employee).toBe("bob");

    // Bob checks read-only capabilities & subscribes
    const caps = await bob.capabilities();
    expect(caps.employee).toBe("bob");
    expect(caps.role).toBe("maker");
    expect(caps.contractCapabilities).toEqual(["submit"]);
    await bob.subscribe("bob-brief", [{ topic: "room", type: "brief" }]);

    // Neo (Alice) publishes a brief -> Board
    aliceBox.send("Board", "PUB brief 请外部客户端认领 G1 T1 并交付", { expect_reply: false });
    room.tick();

    // External client (Bob) catches up via poll, sees Alice's brief, claims & submits G1 T1, and publishes delivery
    const polled = await bob.poll({ cursor: 0 });
    const brief = polled.events.find((e) => e.fact.type === "brief");
    expect(brief).toBeTruthy();
    expect(brief!.fact.author).toBe("alice");

    const claimRes = await bob.claim("G1", "T1", "bob-claim-1");
    const leaseToken = claimRes.leaseToken!;
    expect(leaseToken.length).toBeGreaterThan(8);
    await bob.start("G1", "T1", leaseToken, "bob-start-1");
    const subRes = await bob.submit("G1", "T1", leaseToken, "artifact://bob-delivery-v1", "bob-submit-1");
    expect(subRes.result).toContain("SUBMITTED version=");

    const pubRes = await bob.publish({
      topic: "room",
      type: "delivery",
      summary: "外部客户端已完成 G1 T1 交付",
      key: "bob-delivery-event-1",
      goal: "G1",
    });
    expect(pubRes.fact.author).toBe("bob");

    // Neo Room ticks and delivers Bob's event to Alice's Neo mailbox!
    room.tick();
    const aliceMsgs = aliceBox.poll() as { body: string }[];
    expect(aliceMsgs.some((m) => m.body.includes("外部客户端已完成 G1 T1 交付"))).toBe(true);
  } finally {
    await host?.close();
    room?.close();
    goals.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disconnect cursor catch-up, replay idempotency, watch push consistency, and backlog CLI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-sync-"));
  const { path: dbPath, board } = makeV9Board(dir, "board.sqlite", "alpha");
  const goals = new Goals(join(dir, "goals.sqlite"), {
    contracts: { ledger: board.contracts, project: board.project, org: "studio" },
    creators: ["alice"],
  });
  let host: ClientHost | undefined;

  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const reg = new ClientRegistry(board, ms);
    ms.join("bridge", { employee: "alice", role: "lead", session: "s-alice", read: ["room"], publish: ["room"] });
    goals.command("alice", "GOPEN G2 幂等与补读", "gopen-2");
    goals.command("alice", "TASK G2 T1 提交幂等", "task-2");

    const sockPath = join(dir, "c", "host.sock");
    host = new ClientHost({ board, membership: ms, registry: reg, goals, socketPath: sockPath, pollIntervalMs: 30 });
    await host.start();

    const { token: bobInv } = reg.createInvite("bridge", {
      employee: "bob",
      role: "maker",
      read: ["room"],
      publish: ["room"],
    });
    const bobInvFile = join(dir, "bob.inv");
    const bobCredFile = join(dir, "bob.cred");
    writeSecretFileStrict(bobInvFile, bobInv);
    const bob = new BlackboardClient({ socketPath: sockPath, credentialFile: bobCredFile });
    const joined = await bob.joinFromInviteFile(bobInvFile, bobCredFile);
    const startCursor = joined.cursor;

    // While bob is disconnected, alice publishes 3 events
    const e1 = board.publish("alice", { topic: "room", type: "msg", summary: "offline-1" }, "a-1");
    const e2 = board.publish("alice", { topic: "room", type: "msg", summary: "offline-2" }, "a-2");
    const e3 = board.publish("alice", { topic: "room", type: "msg", summary: "offline-3" }, "a-3");

    // Check backlog via host CLI and client CLI before bob catches up
    const hostBacklogCli = runScript("client-host.ts", [
      "backlog",
      "--db",
      dbPath,
      "--project",
      "alpha",
      "--org",
      "studio",
      "--host",
      "bridge",
    ]);
    expect(hostBacklogCli.code).toBe(0);
    expect(hostBacklogCli.out).toContain("bob");
    expect(hostBacklogCli.out).toContain("unread=3");
    expect(hostBacklogCli.out).toMatch(/earliest_seq=\d+/);

    const clientBacklogCli = await runScriptAsync(
      "client.ts",
      ["backlog", "--socket", sockPath, "--credential-file-env", "NB_BOB_CRED"],
      { NB_BOB_CRED: bobCredFile },
    );
    expect(clientBacklogCli.code).toBe(0);
    expect(clientBacklogCli.out).toContain("unread=3");

    // Reconnect and catch up by cursor
    const catchup = await bob.poll({ cursor: startCursor });
    expect(catchup.events.map((e) => e.fact.id)).toEqual([e1.id, e2.id, e3.id]);
    expect(catchup.events.map((e) => e.seq)).toEqual(
      [...catchup.events.map((e) => e.seq)].sort((a, b) => a - b),
    );
    expect(catchup.backlog?.unreadCount).toBe(0);

    // Watch push receives new events in exact seq order matching poll
    const pushed: { seq: number; id: string }[] = [];
    const watchHandle = await bob.watch({
      cursor: catchup.cursor,
      onEvent(item) {
        pushed.push({ seq: item.seq, id: item.fact.id });
      },
    });
    const e4 = board.publish("alice", { topic: "room", type: "msg", summary: "live-4" }, "a-4");
    const e5 = board.publish("alice", { topic: "room", type: "msg", summary: "live-5" }, "a-5");
    for (let i = 0; i < 40 && pushed.length < 2; i++) {
      await Bun.sleep(20);
    }
    watchHandle.close();
    expect(pushed.map((p) => p.id)).toEqual([e4.id, e5.id]);
    expect(pushed[0].seq).toBeLessThan(pushed[1].seq);

    // Compare watch results with read(cursor: catchup.cursor)
    const readCheck = await bob.read({ cursor: catchup.cursor });
    expect(readCheck.events.map((e) => ({ seq: e.seq, id: e.fact.id }))).toEqual(pushed);

    // Replay idempotency: publish, reply, submit
    const p1 = await bob.publish({ topic: "room", type: "out", summary: "same", key: "k-pub-1" });
    const p2 = await bob.publish({ topic: "room", type: "out", summary: "same", key: "k-pub-1" });
    expect(p2.fact.id).toBe(p1.fact.id);
    await expect(
      bob.publish({ topic: "room", type: "out", summary: "changed", key: "k-pub-1" }),
    ).rejects.toThrow("IDEMPOTENCY_CONFLICT");

    const r1 = await bob.reply({ parent: e1.id, summary: "ack-same", key: "k-rep-1" });
    const r2 = await bob.reply({ parent: e1.id, summary: "ack-same", key: "k-rep-1" });
    expect(r2.fact.id).toBe(r1.fact.id);
    await expect(
      bob.reply({ parent: e1.id, summary: "ack-diff", key: "k-rep-1" }),
    ).rejects.toThrow("IDEMPOTENCY_CONFLICT");

    const claim = await bob.claim("G2", "T1", "k-claim-2");
    const lease = claim.leaseToken!;
    await bob.start("G2", "T1", lease, "k-start-2");
    const s1 = await bob.submit("G2", "T1", lease, "art-v1", "k-sub-2");
    const s2 = await bob.submit("G2", "T1", lease, "art-v1", "k-sub-2");
    expect(s2.result).toBe(s1.result);
    await expect(
      bob.submit("G2", "T1", lease, "art-different", "k-sub-2"),
    ).rejects.toThrow("IDEMPOTENCY_CONFLICT");
  } finally {
    await host?.close();
    goals.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invites (expired/reused/revoked/cross-project), identity/scope enforcement, deactivate & #4 downsize pause/revoke, and zero secret leakage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-sec-"));
  const { path: dbPath, board } = makeV9Board(dir, "board.sqlite", "alpha");
  const boardBeta = new Board(dbPath, "beta");
  let now = 1_700_000_000_000;
  const clock = () => now;
  const hostLogs: unknown[] = [];
  let host: ClientHost | undefined;
  let hostBeta: ClientHost | undefined;

  try {
    setupOrg(board, "studio", "bridge");
    setupOrg(boardBeta, "studio", "bridge");

    const ms = new Membership(board, "studio", "bridge", { now: clock });
    const reg = new ClientRegistry(board, ms, { now: clock });
    const rec = new Recruitment(board, ms, { now: clock });
    rec.configurePolicy("bridge", {
      maxHeadcount: 10,
      autoApproveBudgetMicroUSD: 1_000_000,
      offerTtlMs: 60_000,
      authorizedPosters: ["bridge"],
    });

    const msBeta = new Membership(boardBeta, "studio", "bridge", { now: clock });
    const regBeta = new ClientRegistry(boardBeta, msBeta, { now: clock });

    const sockPath = join(dir, "a", "host.sock");
    const sockBetaPath = join(dir, "b", "host.sock");
    host = new ClientHost({
      board,
      membership: ms,
      registry: reg,
      socketPath: sockPath,
      pollIntervalMs: 25,
      log: (entry) => hostLogs.push(entry),
    });
    hostBeta = new ClientHost({
      board: boardBeta,
      membership: msBeta,
      registry: regBeta,
      socketPath: sockBetaPath,
    });
    await host.start();
    await hostBeta.start();

    // 1. Expired invite fails after 15m default TTL
    const expInv = reg.createInvite("bridge", { employee: "exp-user", role: "maker" });
    expect(expInv.invite.expiresAt - expInv.invite.createdAt).toBe(INVITE_DEFAULT_TTL_MS);
    now += INVITE_DEFAULT_TTL_MS + 1;
    expect(() => reg.redeemInvite(expInv.token)).toThrow("expired");

    // 2. Revoked invite fails
    const revInv = reg.createInvite("bridge", { employee: "rev-user", role: "maker" });
    reg.revokeInvite("bridge", revInv.invite.id);
    expect(() => reg.redeemInvite(revInv.token)).toThrow("revoked");

    // 3. Cross-project invite fails on beta host
    const alphaInv = reg.createInvite("bridge", {
      employee: "bob",
      role: "maker",
      name: "Bob",
      read: ["room"],
      publish: ["room"],
    });
    expect(() => regBeta.redeemInvite(alphaInv.token)).toThrow("not valid for project beta");

    // 4. Redeem alpha invite via CLI (tracks secrets for leak scan!)
    const bobInvFile = join(dir, "bob.inv");
    const bobCredFile = join(dir, "bob.cred");
    writeSecretFileStrict(bobInvFile, alphaInv.token);
    const joinCli = await runScriptAsync("client.ts", [
      "join",
      "--socket",
      sockPath,
      "--invite-file",
      bobInvFile,
      "--credential-out",
      bobCredFile,
    ]);
    expect(joinCli.code).toBe(0);
    const bobCredToken = readSecretFileStrict(bobCredFile);

    // 5. Reusing invite fails
    expect(() => reg.redeemInvite(alphaInv.token)).toThrow("already been used");

    const bob = new BlackboardClient({ socketPath: sockPath, credentialFile: bobCredFile });

    // 6. Identity spoofing & capability self-declaration rejected
    await expect(
      bob.request({
        op: "publish",
        token: bobCredToken,
        author: "alice",
        topic: "room",
        type: "t",
        summary: "spoof",
        key: "spoof-1",
      }),
    ).rejects.toThrow("FORBIDDEN");

    await expect(
      bob.request({
        op: "capabilities",
        token: bobCredToken,
        capabilities: ["dispatch", "settle"],
      }),
    ).rejects.toThrow("FORBIDDEN");

    // 7. Scope enforcement: bob only has read=["room"], publish=["room"]
    await expect(
      bob.subscribe("secret-sub", [{ topic: "finance", type: "tx" }]),
    ).rejects.toThrow("FORBIDDEN");
    await expect(bob.read({ topic: "finance" })).rejects.toThrow("FORBIDDEN");
    await expect(
      bob.publish({ topic: "finance", type: "tx", summary: "nope", key: "fin-1" }),
    ).rejects.toThrow("FORBIDDEN");

    // Cross-project credential rejected on beta host
    const bobOnBeta = new BlackboardClient({ socketPath: sockBetaPath, credentialFile: bobCredFile });
    await expect(bobOnBeta.login()).rejects.toThrow("FORBIDDEN");

    // 8. Rotation: old credential immediately fails, new credential works
    const rotOutFile = join(dir, "bob-rot.cred");
    const rotCli = runScript("client-host.ts", [
      "credential-rotate",
      "--db",
      dbPath,
      "--project",
      "alpha",
      "--org",
      "studio",
      "--host",
      "bridge",
      "--employee",
      "bob",
      "--out",
      rotOutFile,
    ]);
    expect(rotCli.code).toBe(0);
    const bobRotToken = readSecretFileStrict(rotOutFile);
    await expect(bob.login()).rejects.toThrow("FORBIDDEN");
    const bobRot = new BlackboardClient({ socketPath: sockPath, credentialFile: rotOutFile });
    expect((await bobRot.login()).employee).toBe("bob");

    // 9. #4 Downsizing with action="pause" immediately invalidates credential & closes watch
    let watchRevokedCode = "";
    const watch = await bobRot.watch({
      onEvent: () => {},
      onRevoked: (info) => {
        watchRevokedCode = info.code;
      },
    });
    rec.downsize("bridge", { employee: "bob", action: "pause", reason: "idle shrink" });
    await expect(bobRot.login()).rejects.toThrow("FORBIDDEN");
    for (let i = 0; i < 40 && !watchRevokedCode; i++) {
      await Bun.sleep(20);
    }
    watch.close();
    expect(watchRevokedCode).toBe("FORBIDDEN");

    // 10. #4 Downsizing with action="revoke" immediately invalidates credential
    const helperInv = reg.createInvite("bridge", {
      employee: "dan",
      role: "helper",
      read: ["room"],
      publish: ["room"],
    });
    const danRedeem = reg.redeemInvite(helperInv.token);
    const danCredFile = join(dir, "dan.cred");
    writeSecretFileStrict(danCredFile, danRedeem.token);
    const dan = new BlackboardClient({ socketPath: sockPath, credentialFile: danCredFile });
    expect((await dan.login()).employee).toBe("dan");
    rec.downsize("bridge", { employee: "dan", action: "revoke", reason: "downsize revoke" });
    await expect(dan.login()).rejects.toThrow("FORBIDDEN");

    // 11. Membership.deactivate immediately invalidates credential
    const qaInv = reg.createInvite("bridge", {
      employee: "eve",
      role: "qa",
      read: ["room"],
      publish: ["room"],
    });
    const eveRedeem = reg.redeemInvite(qaInv.token);
    const eveCredFile = join(dir, "eve.cred");
    writeSecretFileStrict(eveCredFile, eveRedeem.token);
    const eve = new BlackboardClient({ socketPath: sockPath, credentialFile: eveCredFile });
    expect((await eve.login()).employee).toBe("eve");
    ms.deactivate("bridge", { employee: "eve", reason: "offboard" });
    await expect(eve.login()).rejects.toThrow("FORBIDDEN");

    // 12. Clean leave revokes credential immediately
    const leadInv = reg.createInvite("bridge", {
      employee: "frank",
      role: "lead",
      read: ["room"],
      publish: ["room"],
    });
    const frankRedeem = reg.redeemInvite(leadInv.token);
    const frankCredFile = join(dir, "frank.cred");
    writeSecretFileStrict(frankCredFile, frankRedeem.token);
    const frank = new BlackboardClient({ socketPath: sockPath, credentialFile: frankCredFile });
    expect((await frank.leave()).left).toBe(true);
    await expect(frank.login()).rejects.toThrow("FORBIDDEN");

    // 13. Zero secret leakage scan across logs, CLI outputs, audit_log, events, SQLite DB + WAL, and SKILL.md
    const secrets = [
      expInv.token,
      revInv.token,
      alphaInv.token,
      bobCredToken,
      bobRotToken,
      helperInv.token,
      danRedeem.token,
      qaInv.token,
      eveRedeem.token,
      leadInv.token,
      frankRedeem.token,
    ];
    const logBlob = JSON.stringify(hostLogs);
    const cliBlob = joinCli.out + joinCli.err + rotCli.out + rotCli.err;
    const auditBlob = JSON.stringify(board.audit());
    const eventsBlob = JSON.stringify(board.history());
    const dbFiles = [dbPath, dbPath + "-wal", dbPath + "-shm"].filter((f) => existsSync(f));
    const dbBlobs = dbFiles.map((f) => readFileSync(f).toString("latin1"));

    for (const secret of secrets) {
      expect(logBlob).not.toContain(secret);
      expect(cliBlob).not.toContain(secret);
      expect(auditBlob).not.toContain(secret);
      expect(eventsBlob).not.toContain(secret);
      for (const blob of dbBlobs) {
        expect(blob).not.toContain(secret);
      }
    }

    const skillText = readFileSync(
      resolve(here, "../../skills/neo-blackboard-client/SKILL.md"),
      "utf8",
    );
    expect(skillText).not.toMatch(/nb[ic]_[0-9a-f]{24}_/);
  } finally {
    await host?.close();
    await hostBeta?.close();
    boardBeta.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-role #4 downsize keeps the credential only while another role stays active, and narrows scope to the Membership union", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-per-role-"));
  const { board } = makeV9Board(dir, "board.sqlite", "alpha");
  let host: ClientHost | undefined;
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const reg = new ClientRegistry(board, ms);
    const rec = new Recruitment(board, ms);
    const sockPath = join(dir, "c", "host.sock");
    host = new ClientHost({ board, membership: ms, registry: reg, socketPath: sockPath, pollIntervalMs: 25 });
    await host.start();

    async function joinMulti(employee: string) {
      const inv = reg.createInvite("bridge", {
        employee,
        role: "maker",
        read: ["room", "work"],
        publish: ["room", "work"],
      });
      const redeemed = reg.redeemInvite(inv.token);
      ms.join("bridge", {
        employee,
        role: "helper",
        session: redeemed.credential.session,
        read: ["room", "audit"],
        publish: ["room", "audit"],
      });
      const file = join(dir, employee + ".cred");
      writeSecretFileStrict(file, redeemed.token);
      const client = new BlackboardClient({ socketPath: sockPath, credentialFile: file });
      return client;
    }

    // Partial pause: pause only the helper role. The credential stays valid, scope narrows.
    const gina = await joinMulti("gina");
    const before = await gina.login();
    expect([...before.read].sort()).toEqual(["audit", "room", "work"]);
    rec.downsize("bridge", { employee: "gina", role: "helper", action: "pause", reason: "pause helper only" });
    const afterPause = await gina.login();
    expect(afterPause.employee).toBe("gina");
    expect([...afterPause.read].sort()).toEqual(["room", "work"]);
    expect([...afterPause.publish].sort()).toEqual(["room", "work"]);
    const caps = await gina.capabilities();
    expect([...caps.read].sort()).toEqual(["room", "work"]);
    await expect(
      gina.publish({ topic: "audit", type: "report", summary: "paused role", key: "gina-audit-1" }),
    ).rejects.toThrow("FORBIDDEN");
    await expect(gina.read({ topic: "audit" })).rejects.toThrow("FORBIDDEN");
    const okWork = await gina.publish({ topic: "work", type: "report", summary: "still on duty", key: "gina-work-1" });
    expect(okWork.fact.author).toBe("gina");

    // Pausing the remaining role leaves no active role: the old credential fails immediately.
    rec.downsize("bridge", { employee: "gina", role: "maker", action: "pause", reason: "pause last role" });
    await expect(gina.login()).rejects.toThrow("FORBIDDEN");
    // Release the maker role so the next multi-role member can take it. gina stays paused.
    rec.downsize("bridge", { employee: "gina", action: "revoke", reason: "release roles" });

    // Partial revoke: revoke only the helper role. Credential stays valid with narrowed scope.
    const hank = await joinMulti("hank");
    expect([...(await hank.login()).publish].sort()).toEqual(["audit", "room", "work"]);
    rec.downsize("bridge", { employee: "hank", role: "helper", action: "revoke", reason: "revoke helper only" });
    const afterRevoke = await hank.login();
    expect([...afterRevoke.read].sort()).toEqual(["room", "work"]);
    await expect(
      hank.publish({ topic: "audit", type: "report", summary: "revoked role", key: "hank-audit-1" }),
    ).rejects.toThrow("FORBIDDEN");
    expect(
      (await hank.publish({ topic: "work", type: "report", summary: "maker ok", key: "hank-work-1" })).fact.author,
    ).toBe("hank");

    // Revoking the remaining role revokes the member: the old credential fails immediately.
    rec.downsize("bridge", { employee: "hank", role: "maker", action: "revoke", reason: "revoke last role" });
    await expect(hank.login()).rejects.toThrow("FORBIDDEN");
  } finally {
    await host?.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v7 role-state backfill, missing role-state fallback, transfer, and leased-attempt revoke keep client credential scopes aligned with Membership", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-v8-semantics-"));
  let host: ClientHost | undefined;
  let board: Board | undefined;
  let goals: Goals | undefined;
  try {
    // 1. Pre-v8 member created on v7, then upgraded stepwise to v9. Backfilled role state preserves scope.
    const path = join(dir, "board.sqlite");
    new Board(path, "alpha").close();
    Board.migrate(path, { to: 7 });
    const b7 = new Board(path, "alpha");
    try {
      setupOrg(b7);
      const ms7 = new Membership(b7, "studio", "bridge");
      ms7.join("bridge", {
        employee: "alice",
        role: "maker",
        session: "s-alice-v7",
        read: ["room", "work"],
        publish: ["room", "work"],
      });
    } finally {
      b7.close();
    }
    expect(Board.migrate(path, { to: 9 })).toMatchObject({ from: 7, to: 9, migrated: true });
    board = new Board(path, "alpha");
    const ms = new Membership(board, "studio", "bridge");
    const reg = new ClientRegistry(board, ms);
    const rec = new Recruitment(board, ms);
    const sockPath = join(dir, "c", "host.sock");
    goals = new Goals(join(dir, "goals.sqlite"), {
      contracts: { ledger: board.contracts, project: "alpha", org: "studio" },
      creators: ["lead1"],
    });
    host = new ClientHost({ board, membership: ms, registry: reg, goals, socketPath: sockPath });
    await host.start();

    const aliceInv = reg.createInvite("bridge", {
      employee: "alice",
      role: "maker",
      read: ["room", "work"],
      publish: ["room", "work"],
    });
    const aliceRedeem = reg.redeemInvite(aliceInv.token);
    const aliceFile = join(dir, "alice.cred");
    writeSecretFileStrict(aliceFile, aliceRedeem.token);
    const alice = new BlackboardClient({ socketPath: sockPath, credentialFile: aliceFile });
    const aliceLogin = await alice.login();
    expect([...aliceLogin.read].sort()).toEqual(["room", "work"]);
    expect([...aliceLogin.publish].sort()).toEqual(["room", "work"]);
    expect(
      (await alice.publish({ topic: "work", type: "note", summary: "backfilled", key: "alice-work-1" })).fact.author,
    ).toBe("alice");

    // Missing role-state row falls back to the binding scope instead of stripping permissions.
    board.storeHandle().run(
      "DELETE FROM recruitment_role_states WHERE project=? AND org=? AND agent=? AND role=?",
      "alpha",
      "studio",
      "alice",
      "maker",
    );
    const fallbackLogin = await alice.login();
    expect([...fallbackLogin.read].sort()).toEqual(["room", "work"]);
    expect([...fallbackLogin.publish].sort()).toEqual(["room", "work"]);
    expect(
      (await alice.publish({ topic: "work", type: "note", summary: "fallback", key: "alice-work-2" })).fact.author,
    ).toBe("alice");

    // 2. Transfer maker from alice to bob. Alice has no remaining role, so her credential fails.
    // Bob joins as helper first, then receives maker; his credential scope becomes the union.
    const bobInv = reg.createInvite("bridge", {
      employee: "bob",
      role: "helper",
      read: ["room", "audit"],
      publish: ["room", "audit"],
    });
    const bobRedeem = reg.redeemInvite(bobInv.token);
    const bobFile = join(dir, "bob.cred");
    writeSecretFileStrict(bobFile, bobRedeem.token);
    const bob = new BlackboardClient({ socketPath: sockPath, credentialFile: bobFile });
    expect([...(await bob.login()).read].sort()).toEqual(["audit", "room"]);

    ms.transfer("bridge", {
      from: "alice",
      to: "bob",
      role: "maker",
      session: bobRedeem.credential.session,
      read: ["room", "work"],
      publish: ["room", "work"],
    });
    await expect(alice.login()).rejects.toThrow("FORBIDDEN");
    const bobAfter = await bob.login();
    expect(bobAfter.employee).toBe("bob");
    expect([...bobAfter.read].sort()).toEqual(["audit", "room", "work"]);
    expect([...bobAfter.publish].sort()).toEqual(["audit", "room", "work"]);
    expect(
      (await bob.publish({ topic: "work", type: "note", summary: "bob maker", key: "bob-work-1" })).fact.author,
    ).toBe("bob");
    expect(
      (await bob.publish({ topic: "audit", type: "note", summary: "bob helper", key: "bob-audit-1" })).fact.author,
    ).toBe("bob");

    // 3. Leased attempt: pause is rejected and the holder's credential stays valid.
    ms.join("bridge", {
      employee: "lead1",
      role: "lead",
      session: "s-lead",
      read: ["room", "work", "audit"],
      publish: ["room", "work", "audit"],
    });
    const lead = board.contracts.activeAppointment("alpha", "studio", "lead")!;
    goals.command("lead1", "GOPEN G9 交接后的契约提交", "gopen-9");
    goals.command("lead1", "TASK G9 T1 由接手人提交", "task-9");
    const leased = board.contracts.dispatch({
      v: 2,
      project: "alpha",
      org: "studio",
      actor: { agent: "lead1", role: "lead", generation: lead.generation },
      action: "act-client-leased",
      task: "T1",
      title: "client leased handover",
      role: "maker",
    });
    expect(leased.agent).toBe("bob");
    expect(() =>
      rec.downsize("bridge", { employee: "bob", role: "maker", action: "pause", handoverTo: "alice" }),
    ).toThrow("cannot pause");
    expect((await bob.login()).employee).toBe("bob");

    // Revoke maker with dispatcher re-dispatches to the successor. Alice is offline after transfer,
    // so appoint a successor client first.
    const caraInv = reg.createInvite("bridge", {
      employee: "cara",
      role: "qa",
      read: ["room"],
      publish: ["room"],
    });
    const caraRedeem = reg.redeemInvite(caraInv.token);
    const caraFile = join(dir, "cara.cred");
    writeSecretFileStrict(caraFile, caraRedeem.token);
    const cara = new BlackboardClient({ socketPath: sockPath, credentialFile: caraFile });

    const revoked = rec.downsize("bridge", {
      employee: "bob",
      role: "maker",
      action: "revoke",
      handoverTo: "cara",
      dispatcher: { agent: "lead1", role: "lead", generation: lead.generation },
    });
    expect(revoked.reassignedAttempts).toHaveLength(1);
    expect(revoked.reassignedAttempts[0]!.agent).toBe("cara");

    // Bob still holds helper, so his credential remains, but maker scope is gone.
    const bobNarrow = await bob.login();
    expect([...bobNarrow.publish].sort()).toEqual(["audit", "room"]);
    await expect(
      bob.publish({ topic: "work", type: "note", summary: "no longer maker", key: "bob-work-2" }),
    ).rejects.toThrow("FORBIDDEN");

    const caraLogin = await cara.login();
    expect(caraLogin.employee).toBe("cara");
    // Successor keeps the scope #4 grants on reassignment; the client reports that union.
    expect(caraLogin.publish.length).toBeGreaterThan(0);

    // Successor completes the handed-over attempt through the client protocol.
    const claim = await cara.claim("G9", "T1", "cara-claim-1");
    expect(claim.leaseToken).toBeTruthy();
    await cara.start("G9", "T1", claim.leaseToken!, "cara-start-1");
    const submitted = await cara.submit("G9", "T1", claim.leaseToken!, "artifact://cara-handover", "cara-submit-1");
    expect(submitted.result).toContain("SUBMITTED");
    const attempt = board
      .storeHandle()
      .one<{ state: string; agent: string }>(
        "SELECT state, agent FROM contract_attempts WHERE attempt_id=?",
        revoked.reassignedAttempts[0]!.attemptId,
      )!;
    expect(attempt.agent).toBe("cara");
    expect(attempt.state).toBe("submitted");
  } finally {
    await host?.close();
    goals?.close();
    board?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OR1 fix: live socket is not hijacked, dead socket is reclaimed, dangling symlink is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-sock-"));
  const { board } = makeV9Board(dir, "board.sqlite", "alpha");
  const hosts: ClientHost[] = [];
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const reg = new ClientRegistry(board, ms);

    // Live socket owned by another host: refuse, and leave the original inode in place.
    const liveDir = join(dir, "live");
    const livePath = join(liveDir, "host.sock");
    const first = new ClientHost({ board, membership: ms, registry: reg, socketPath: livePath });
    hosts.push(first);
    await first.start();
    const liveIno = lstatSync(livePath).ino;
    const second = new ClientHost({ board, membership: ms, registry: reg, socketPath: livePath });
    await expect(second.start()).rejects.toThrow("already running");
    expect(lstatSync(livePath).ino).toBe(liveIno);
    expect(lstatSync(livePath).isSocket()).toBe(true);
    const probe = createConnection(livePath);
    await new Promise<void>((resolve, reject) => {
      probe.once("connect", () => resolve());
      probe.once("error", reject);
    });
    probe.destroy();

    // Dead socket left by a killed listener: reclaim it and start.
    const deadDir = join(dir, "dead");
    mkdirSync(deadDir, { mode: 0o700 });
    const deadPath = join(deadDir, "host.sock");
    child = Bun.spawn(
      [
        process.execPath,
        "-e",
        "require('node:net').createServer().listen(process.argv[1]); setTimeout(() => {}, 60000);",
        deadPath,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    for (let i = 0; i < 100 && !(existsSync(deadPath) && lstatSync(deadPath).isSocket()); i++) {
      await Bun.sleep(20);
    }
    expect(lstatSync(deadPath).isSocket()).toBe(true);
    child.kill(9);
    await child.exited;
    expect(lstatSync(deadPath).isSocket()).toBe(true);
    const revived = new ClientHost({ board, membership: ms, registry: reg, socketPath: deadPath });
    hosts.push(revived);
    await revived.start();
    expect(lstatSync(deadPath).isSocket()).toBe(true);
    const revivedProbe = createConnection(deadPath);
    await new Promise<void>((resolve, reject) => {
      revivedProbe.once("connect", () => resolve());
      revivedProbe.once("error", reject);
    });
    revivedProbe.destroy();
    expect(statSync(deadPath).mode & 0o777).toBe(0o600);

    // Dangling symlink: refuse and do not delete it.
    const linkDir = join(dir, "link");
    mkdirSync(linkDir, { mode: 0o700 });
    const linkPath = join(linkDir, "host.sock");
    symlinkSync(join(linkDir, "missing-target"), linkPath);
    const linked = new ClientHost({ board, membership: ms, registry: reg, socketPath: linkPath });
    await expect(linked.start()).rejects.toThrow("non-socket");
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(existsSync(join(linkDir, "missing-target"))).toBe(false);
  } finally {
    if (child && child.exitCode === null) child.kill(9);
    for (const h of hosts) await h.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OR1 fix: secret rewrite never leaves plaintext in a 0644 file, and a wide parent directory is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-secret-"));
  try {
    const secretDir = join(dir, "sec");
    mkdirSync(secretDir, { mode: 0o700 });
    const target = join(secretDir, "cred.secret");
    writeFileSync(target, "old-placeholder\n", { mode: 0o644 });
    chmodSync(target, 0o644);
    const oldIno = lstatSync(target).ino;
    const secret = "nbi_newsecretvalue_0123456789abcdef";

    let sawLoosePlaintext = false;
    let stop = false;
    const scan = () => {
      for (const name of readdirSync(secretDir)) {
        const p = join(secretDir, name);
        let st;
        try {
          st = lstatSync(p);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        if ((st.mode & 0o077) === 0) continue;
        let body = "";
        try {
          body = readFileSync(p, "utf8");
        } catch {
          continue;
        }
        if (body.includes(secret)) sawLoosePlaintext = true;
      }
    };
    const poller = (async () => {
      while (!stop) {
        scan();
        await Bun.sleep(0);
      }
    })();

    writeSecretFileStrict(target, secret);
    stop = true;
    scan();
    expect(sawLoosePlaintext).toBe(false);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(readFileSync(target, "utf8")).toBe(secret + "\n");
    expect(lstatSync(target).ino).not.toBe(oldIno);
    expect(readdirSync(secretDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    void poller;

    const wideDir = join(dir, "wide");
    mkdirSync(wideDir, { mode: 0o755 });
    chmodSync(wideDir, 0o755);
    const wideTarget = join(wideDir, "cred.secret");
    expect(() => writeSecretFileStrict(wideTarget, secret)).toThrow("INSECURE_FILE_PERMISSIONS");
    expect(existsSync(wideTarget)).toBe(false);
    expect(statSync(wideDir).mode & 0o777).toBe(0o755);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OR1 fix: watch FORBIDDEN removes the watcher and closes the connection instead of repeating errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-watch-"));
  const { board } = makeV9Board(dir, "board.sqlite", "alpha");
  let host: ClientHost | undefined;
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const reg = new ClientRegistry(board, ms);
    const rec = new Recruitment(board, ms);
    const sockPath = join(dir, "s", "host.sock");
    host = new ClientHost({ board, membership: ms, registry: reg, socketPath: sockPath, pollIntervalMs: 25 });
    await host.start();

    const inv = reg.createInvite("bridge", {
      employee: "erin",
      role: "maker",
      read: ["room", "work"],
      publish: ["room", "work"],
    });
    const redeemed = reg.redeemInvite(inv.token);
    ms.join("bridge", {
      employee: "erin",
      role: "helper",
      session: redeemed.credential.session,
      read: ["room", "audit"],
      publish: ["room", "audit"],
    });

    const frames: any[] = [];
    let closed = false;
    const sock = createConnection(sockPath);
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) frames.push(JSON.parse(line));
      }
    });
    sock.on("close", () => {
      closed = true;
    });
    sock.write(
      JSON.stringify({ v: 1, id: "w-audit", op: "watch", token: redeemed.token, cursor: 0, topic: "audit" }) + "\n",
    );
    await Bun.sleep(80);
    expect(frames.some((f) => f.ok === true)).toBe(true);

    rec.downsize("bridge", { employee: "erin", role: "helper", action: "revoke", reason: "drop audit role" });
    await Bun.sleep(250);
    const errors = frames.filter((f) => f.push === "error" && f.code === "FORBIDDEN");
    expect(errors.length).toBe(1);
    expect(closed).toBe(true);
    sock.destroy();
  } finally {
    await host?.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OR1 fix: capabilities merges contract capabilities of all active unpaused roles", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-caps-"));
  const { board } = makeV9Board(dir, "board.sqlite", "alpha");
  let host: ClientHost | undefined;
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const reg = new ClientRegistry(board, ms);
    const rec = new Recruitment(board, ms);
    const sockPath = join(dir, "s", "host.sock");
    host = new ClientHost({ board, membership: ms, registry: reg, socketPath: sockPath });
    await host.start();

    const inv = reg.createInvite("bridge", {
      employee: "fay",
      role: "maker",
      read: ["room"],
      publish: ["room"],
    });
    const redeemed = reg.redeemInvite(inv.token);
    ms.join("bridge", {
      employee: "fay",
      role: "qa",
      session: redeemed.credential.session,
      read: ["room"],
      publish: ["room"],
    });
    const credFile = join(dir, "fay.cred");
    writeSecretFileStrict(credFile, redeemed.token);
    const fay = new BlackboardClient({ socketPath: sockPath, credentialFile: credFile });
    const both = await fay.capabilities();
    expect([...both.contractCapabilities].sort()).toEqual(["accept", "submit"]);

    rec.downsize("bridge", { employee: "fay", role: "qa", action: "pause", reason: "pause qa" });
    const paused = await fay.capabilities();
    expect([...paused.contractCapabilities].sort()).toEqual(["submit"]);
  } finally {
    await host?.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capabilities returns FORBIDDEN when all roles are paused or revoked before the credential is revoked", () => {
  const scenarios = ["all paused", "all revoked", "one paused and one revoked"] as const;
  for (const scenario of scenarios) {
    const dir = mkdtempSync(join(tmpdir(), "nb-i5-caps-none-"));
    const { board } = makeV9Board(dir, "board.sqlite", "alpha");
    try {
      setupOrg(board);
      const ms = new Membership(board, "studio", "bridge");
      const reg = new ClientRegistry(board, ms);
      const inv = reg.createInvite("bridge", {
        employee: "fay",
        role: "maker",
        read: ["room"],
        publish: ["room"],
      });
      const redeemed = reg.redeemInvite(inv.token);
      ms.join("bridge", {
        employee: "fay",
        role: "qa",
        session: redeemed.credential.session,
        read: ["room"],
        publish: ["room"],
      });

      // Keep the earlier authenticated context so capabilities() itself must recheck the roles.
      const auth = reg.authenticate(redeemed.token);
      expect([...reg.capabilities(auth).contractCapabilities].sort()).toEqual(["accept", "submit"]);

      const store = board.storeHandle();
      const pause = (role: string) =>
        store.run(
          "UPDATE recruitment_role_states SET paused_at=? WHERE project=? AND org=? AND agent=? AND role=?",
          Date.now(),
          "alpha",
          "studio",
          "fay",
          role,
        );
      const revoke = (role: string) =>
        store.run(
          "UPDATE contract_appointments SET revoked_at=?,revoked_by=? WHERE project=? AND org=? AND agent=? AND role=? AND revoked_at IS NULL",
          Date.now(),
          "bridge",
          "alpha",
          "studio",
          "fay",
          role,
        );

      if (scenario === "all paused") {
        expect(pause("maker")).toBe(1);
        expect(pause("qa")).toBe(1);
      } else if (scenario === "all revoked") {
        expect(revoke("maker")).toBe(1);
        expect(revoke("qa")).toBe(1);
      } else {
        expect(pause("maker")).toBe(1);
        expect(revoke("qa")).toBe(1);
      }

      const cred = store.one<{ revoked_at: number | null }>(
        "SELECT revoked_at FROM client_credentials WHERE id=?",
        redeemed.credential.id,
      );
      expect(cred).not.toBeNull();
      expect(cred!.revoked_at).toBeNull();

      let error: unknown;
      try {
        reg.capabilities(auth);
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(ContractError);
      expect((error as ContractError).code).toBe("FORBIDDEN");
    } finally {
      board.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("concurrent host starts elect exactly one owner across 50 rounds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-race-"));
  const { path: dbPath, board } = makeV9Board(dir, "board.sqlite", "alpha");
  board.close();
  const n = 4;
  try {
    for (let round = 0; round < 50; round++) {
      const sockDir = join(dir, "r" + round);
      mkdirSync(sockDir, { mode: 0o700 });
      const sockPath = join(sockDir, "host.sock");
      const script = [
        'import { ClientHost } from "' + resolve(here, "../src/client-host") + '";',
        'import { Board } from "' + resolve(here, "../src/board") + '";',
        'import { Membership } from "' + resolve(here, "../src/neo/membership") + '";',
        'import { lstatSync } from "node:fs";',
        "const b = new Board(" + JSON.stringify(dbPath) + ', "alpha");',
        'const ms = new Membership(b, "studio", "bridge");',
        "const h = new ClientHost({ board: b, membership: ms, socketPath: " + JSON.stringify(sockPath) + " });",
        'if ((await Bun.stdin.text()) !== "go") process.exit(2);',
        "try {",
        "  await h.start();",
        "  console.log(JSON.stringify({ ok: true, ino: lstatSync(" + JSON.stringify(sockPath) + ").ino }));",
        "} catch (e) {",
        "  console.log(JSON.stringify({ ok: false, err: e instanceof Error ? e.message : String(e) }));",
        "}",
        "await Bun.sleep(400);",
        "process.exit(0);",
      ].join("\n");
      const procs = Array.from({ length: n }, () =>
        Bun.spawn([process.execPath, "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }),
      );
      await Bun.sleep(250);
      for (const pr of procs) {
        pr.stdin.write("go");
        pr.stdin.end();
      }
      const results = await Promise.all(
        procs.map(async (pr) => {
          const text = (await new Response(pr.stdout).text()).trim();
          const line = text.split("\n").pop() ?? "";
          try {
            return JSON.parse(line) as { ok: boolean; ino?: number; err?: string };
          } catch {
            return { ok: false, err: "unparseable: " + text };
          }
        }),
      );
      const winners = results.filter((r) => r.ok);
      expect(winners.length).toBe(1);
      const finalIno = lstatSync(sockPath).ino;
      expect(winners[0]!.ino).toBe(finalIno);
      for (const loser of results.filter((r) => !r.ok)) {
        expect(loser.err ?? "").toContain("another client host instance is already running");
      }
      expect(results.filter((r) => !r.ok).length).toBe(n - 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);

test("a host killed with SIGKILL releases the directory lock so a new host can start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-kill-"));
  const { path: dbPath, board } = makeV9Board(dir, "board.sqlite", "alpha");
  const sockDir = join(dir, "s");
  mkdirSync(sockDir, { mode: 0o700 });
  const sockPath = join(sockDir, "host.sock");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let host: ClientHost | undefined;
  try {
    const script = [
      'import { ClientHost } from "' + resolve(here, "../src/client-host") + '";',
      'import { Board } from "' + resolve(here, "../src/board") + '";',
      'import { Membership } from "' + resolve(here, "../src/neo/membership") + '";',
      "const b = new Board(" + JSON.stringify(dbPath) + ', "alpha");',
      'const ms = new Membership(b, "studio", "bridge");',
      "const h = new ClientHost({ board: b, membership: ms, socketPath: " + JSON.stringify(sockPath) + " });",
      "await h.start();",
      'console.log("ready");',
      "await Bun.sleep(60000);",
    ].join("\n");
    child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    let out = "";
    const deadline = Date.now() + 5000;
    while (!out.includes("ready") && Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      out += new TextDecoder().decode(chunk.value);
    }
    expect(out).toContain("ready");
    expect(lstatSync(sockPath).isSocket()).toBe(true);
    child.kill(9);
    await child.exited;
    expect(existsSync(join(sockDir, "host.lock"))).toBe(true);

    const ms = new Membership(board, "studio", "bridge");
    host = new ClientHost({ board, membership: ms, socketPath: sockPath });
    await host.start();
    expect(lstatSync(sockPath).isSocket()).toBe(true);
    const probe = createConnection(sockPath);
    await new Promise<void>((resolve, reject) => {
      probe.once("connect", () => resolve());
      probe.once("error", reject);
    });
    probe.destroy();
  } finally {
    if (child && child.exitCode === null) child.kill(9);
    await host?.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("self-probe tokens are single-use and replayed or token-shaped data cannot bypass authentication", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-selfprobe-"));
  const { board } = makeV9Board(dir, "board.sqlite", "alpha");
  const { Socket } = await import("node:net");
  const { spyOn } = await import("bun:test");
  let host: ClientHost | undefined;
  let spy: { mockRestore(): void } | undefined;
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const reg = new ClientRegistry(board, ms);
    const sockPath = join(dir, "s", "host.sock");
    host = new ClientHost({ board, membership: ms, socketPath: sockPath });

    const captured: string[] = [];
    const originalWrite = Socket.prototype.write;
    spy = spyOn(Socket.prototype, "write").mockImplementation(function (this: InstanceType<typeof Socket>, ...args: any[]) {
      if (typeof args[0] === "string" && args[0].startsWith("nb-self-probe ")) captured.push(args[0].trim());
      return (originalWrite as any).apply(this, args);
    } as any);
    await host.start();
    spy.mockRestore();
    spy = undefined;

    expect(captured.length).toBe(1);
    const used = captured[0]!;
    expect(used).toMatch(/^nb-self-probe [0-9a-f]{32}$/);
    expect((host as unknown as { selfProbeToken: string | null }).selfProbeToken).toBeNull();

    const exchange = (payloads: string[]) =>
      new Promise<any[]>((resolve, reject) => {
        const sock = createConnection(sockPath);
        const frames: any[] = [];
        let buf = "";
        const timer = setTimeout(() => {
          sock.destroy();
          reject(new Error("timed out waiting for host response; frames=" + JSON.stringify(frames)));
        }, 2000);
        sock.setEncoding("utf8");
        sock.on("connect", () => {
          for (const payload of payloads) sock.write(payload + "\n");
        });
        sock.on("data", (chunk: string) => {
          buf += chunk;
          let idx: number;
          while ((idx = buf.indexOf("\n")) !== -1) {
            frames.push(JSON.parse(buf.slice(0, idx)));
            buf = buf.slice(idx + 1);
          }
          if (frames.length === payloads.length) {
            clearTimeout(timer);
            sock.destroy();
            resolve(frames);
          }
        });
        sock.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

    const arbitrary = "nb-self-probe " + "a".repeat(32);
    for (const candidate of [used, arbitrary, "nb-self-probe anything"]) {
      const frames = await exchange([
        candidate,
        JSON.stringify({ v: 1, id: "read-no-auth", op: "read", topic: "room" }),
        JSON.stringify({ v: 1, id: "read-probe-token", op: "read", topic: "room", token: candidate }),
        JSON.stringify({
          v: 1,
          id: "publish-probe-token",
          op: "publish",
          topic: "room",
          type: "note",
          summary: "should not be published",
          key: "self-probe-" + candidate.length,
          token: candidate,
        }),
      ]);
      expect(frames[0].ok).toBe(false);
      expect(frames[0].error.code).toBe("INVALID_CONTRACT");
      expect(frames[1].ok).toBe(false);
      expect(frames[2].ok).toBe(false);
      expect(frames[2].error.code).toBe("FORBIDDEN");
      expect(frames[3].ok).toBe(false);
      expect(frames[3].error.code).toBe("FORBIDDEN");
    }

    // Restarting issues a different token, and the previous one remains invalid.
    await host.close();
    const firstToken = used;
    spy = spyOn(Socket.prototype, "write").mockImplementation(function (this: InstanceType<typeof Socket>, ...args: any[]) {
      if (typeof args[0] === "string" && args[0].startsWith("nb-self-probe ")) captured.push(args[0].trim());
      return (originalWrite as any).apply(this, args);
    } as any);
    await host.start();
    spy.mockRestore();
    spy = undefined;
    expect(captured.length).toBe(2);
    expect(captured[1]).not.toBe(firstToken);

    const inv = reg.createInvite("bridge", {
      employee: "bob",
      role: "maker",
      read: ["room"],
      publish: ["room"],
    });
    const redeemed = reg.redeemInvite(inv.token);
    const authenticated = await exchange([
      captured[1]!,
      JSON.stringify({ v: 1, id: "login-ok", op: "login", token: redeemed.token }),
    ]);
    expect(authenticated[0].ok).toBe(false);
    expect(authenticated[0].error.code).toBe("INVALID_CONTRACT");
    expect(authenticated[1].ok).toBe(true);
  } finally {
    spy?.mockRestore();
    await host?.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a probe connect that never resolves times out, preserves the socket, and releases the lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-i5-probe-timeout-"));
  const { path: dbPath, board } = makeV9Board(dir, "board.sqlite", "alpha");
  const sockDir = join(dir, "s");
  mkdirSync(sockDir, { mode: 0o700 });
  const sockPath = join(sockDir, "host.sock");
  const lockPath = join(sockDir, "host.lock");
  try {
    const leftover = Bun.spawnSync([
      process.execPath,
      "-e",
      "require('node:net').createServer().listen(process.argv[1], () => process.exit(0));",
      sockPath,
    ]);
    expect(leftover.exitCode).toBe(0);
    const before = lstatSync(sockPath);
    expect(before.isSocket()).toBe(true);

    const tryLock = () =>
      Bun.spawnSync([
        "python3",
        "-c",
        "import fcntl,sys\nf=open(sys.argv[1],'r+')\ntry:\n fcntl.flock(f.fileno(),fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError:\n sys.exit(3)\n",
        lockPath,
      ]).exitCode;

    const ms = new Membership(board, "studio", "bridge");
    let probeCalls = 0;
    let lockDuringProbe: number | null = null;
    const options: import("../src/client-host").ClientHostInternalOptions = {
      board,
      membership: ms,
      socketPath: sockPath,
      testProbeConnect: (path) => {
        probeCalls++;
        expect(path).toBe(sockPath);
        lockDuringProbe = tryLock();
        return new Promise<void>(() => {});
      },
    };
    const host = new ClientHost(options);
    const started = Date.now();
    let error: unknown;
    try {
      await host.start();
    } catch (err) {
      error = err;
    }
    const elapsed = Date.now() - started;

    expect(probeCalls).toBe(1);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("cannot determine whether socket");
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(3000);
    const after = lstatSync(sockPath);
    expect(after.isSocket()).toBe(true);
    expect(after.ino).toBe(before.ino);

    // Check before calling close(): the failed start itself must release the lock.
    expect(lockDuringProbe as number | null).toBe(3);
    expect(tryLock()).toBe(0);

    const script = [
      'import { ClientHost } from "' + resolve(here, "../src/client-host") + '";',
      'import { Board } from "' + resolve(here, "../src/board") + '";',
      'import { Membership } from "' + resolve(here, "../src/neo/membership") + '";',
      "const b = new Board(" + JSON.stringify(dbPath) + ', "alpha");',
      'const ms = new Membership(b, "studio", "bridge");',
      "const h = new ClientHost({ board: b, membership: ms, socketPath: " + JSON.stringify(sockPath) + " });",
      "await h.start();",
      "await h.close();",
      'console.log("started");',
      "process.exit(0);",
    ].join("\n");
    const other = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(other.stdout).text(),
      new Response(other.stderr).text(),
      other.exited,
    ]);
    expect({ code, out: out.trim(), err: code === 0 ? "" : err }).toEqual({
      code: 0,
      out: "started",
      err: "",
    });
    await host.close();
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
