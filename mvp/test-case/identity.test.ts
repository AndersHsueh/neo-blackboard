import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Board } from "../src/board";
import { ClientRegistry } from "../src/client-auth";
import { ClientProtocol } from "../src/client-protocol";
import { Membership } from "../src/neo/membership";
import {
  IDENTITY_MIN_BOARD_SCHEMA_VERSION,
  IdentityError,
  IdentityStore,
  MAX_AVATAR_BYTES,
  identityStorePath,
  listDefaultAvatars,
  pickDefaultAvatarForMember,
  sniffAvatarMimeType,
  validateAvatarBytes,
  validateNewProjectInput,
} from "../src/identity";
import { formatMemberDisplayName, validateHumanDisplayName } from "../src/member-labels";

const dirs: string[] = [];
const cleanups: (() => void)[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeBoard(dir: string, version: number, project = "shop"): { board: Board; dbPath: string } {
  const dbPath = join(dir, "board.sqlite");
  const board = new Board(dbPath, project);
  cleanups.push(() => board.close());
  if (version > 4) {
    board.migrate();
    if (version < IDENTITY_MIN_BOARD_SCHEMA_VERSION) {
      const raw = new Database(dbPath);
      raw.exec("PRAGMA user_version=" + version);
      raw.close();
    }
  }
  return { board, dbPath };
}

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

test("schema guard: refuses below v11 without creating identity.sqlite, and does not bump board schema", () => {
  const dir4 = tempDir("nb25-v4-");
  const { dbPath: db4 } = makeBoard(dir4, 4);
  const id4 = identityStorePath(db4);
  expect(() => IdentityStore.open(id4, { boardPath: db4 })).toThrow(/SCHEMA_UPGRADE_REQUIRED/);
  expect(existsSync(id4)).toBe(false);

  const dir10 = tempDir("nb25-v10-");
  const { dbPath: db10 } = makeBoard(dir10, 10);
  const id10 = identityStorePath(db10);
  expect(() => IdentityStore.open(id10, { boardPath: db10 })).toThrow(/SCHEMA_UPGRADE_REQUIRED/);
  expect(existsSync(id10)).toBe(false);

  const dir11 = tempDir("nb25-v11-");
  const { board: b11, dbPath: db11 } = makeBoard(dir11, IDENTITY_MIN_BOARD_SCHEMA_VERSION);
  const id11 = identityStorePath(db11);
  const store = IdentityStore.open(id11, { boardPath: db11, adminSubs: ["sub-anders"] });
  cleanups.push(() => store.close());
  expect(existsSync(id11)).toBe(true);
  expect(b11.schemaVersion).toBe(IDENTITY_MIN_BOARD_SCHEMA_VERSION);
});

test("human member lifecycle: OIDC sub binding, displayName, last-admin & self protection, disable & soft-delete", () => {
  const dir = tempDir("nb25-life-");
  const { dbPath } = makeBoard(dir, 11);
  const store = IdentityStore.open(identityStorePath(dbPath), {
    boardPath: dbPath,
    adminSubs: ["sub-anders"],
  });
  cleanups.push(() => store.close());

  const anders = store.upsertFromOidc({
    sub: "sub-anders",
    email: "anders@example.com",
    name: "Anders Hsueh",
  });
  expect(anders.role).toBe("admin");
  expect(anders.displayName).toBe("Anders Hsueh");
  expect(IdentityStore.displayLabel(anders)).toBe("Anders Hsueh (人类)");

  // Edit displayName on blackboard; re-login updates email but preserves edited displayName
  const renamed = store.updateDisplayName(anders.memberId, "Anders");
  expect(renamed.displayName).toBe("Anders");
  const relogin = store.upsertFromOidc({
    sub: "sub-anders",
    email: "anders-new@example.com",
    name: "Logto Original Name",
  });
  expect(relogin.displayName).toBe("Anders");
  expect(relogin.email).toBe("anders-new@example.com");

  // Reserved suffixes and invalid display names rejected
  for (const bad of [
    "",
    "   ",
    "a".repeat(41),
    "Bad\nName",
    "Bad\u200BName",
    "Alice (ext)",
    "Bob (人类)",
    "Carol（人类）",
    "Dave (EXT)",
  ]) {
    expect(() => store.updateDisplayName(anders.memberId, bad)).toThrow(/INVALID_DISPLAY_NAME/);
    expect(() => validateHumanDisplayName(bad)).toThrow();
  }

  // Second user registers as member with no project grants
  const bob = store.upsertFromOidc({
    sub: "sub-bob",
    email: "bob@example.com",
    name: "Bob",
  });
  expect(bob.role).toBe("member");
  expect(store.listGrantedProjectIds(bob.memberId)).toEqual([]);

  // Last-admin and self-action protection
  expect(() => store.disableMember(anders.memberId, anders.memberId)).toThrow(/SELF_ACTION_FORBIDDEN/);
  expect(() => store.softDeleteMember(anders.memberId, anders.memberId)).toThrow(/SELF_ACTION_FORBIDDEN/);
  expect(() => store.setRole(anders.memberId, anders.memberId, "member")).toThrow(/SELF_ACTION_FORBIDDEN/);
  expect(() => store.disableMember("system", anders.memberId)).toThrow(/LAST_ADMIN_PROTECTED/);
  expect(() => store.softDeleteMember("system", anders.memberId)).toThrow(/LAST_ADMIN_PROTECTED/);
  expect(() => store.setRole("system", anders.memberId, "member")).toThrow(/LAST_ADMIN_PROTECTED/);

  // Grant project to bob, create session, then disable -> session immediately invalid (MEMBER_DISABLED)
  store.grantProject(anders.memberId, bob.memberId, "proj-1");
  expect(store.listGrantedProjectIds(bob.memberId)).toEqual(["proj-1"]);
  const { rawToken } = store.createSession(bob.memberId);
  expect(store.validateSession(rawToken).ok).toBe(true);

  store.disableMember(anders.memberId, bob.memberId);
  const afterDisable = store.validateSession(rawToken);
  expect(afterDisable).toEqual({ ok: false, code: "MEMBER_DISABLED" });
  expect(() =>
    store.upsertFromOidc({ sub: "sub-bob", email: "bob@example.com", name: "Bob" }),
  ).toThrow(/MEMBER_DISABLED/);

  // Unfreeze works
  store.enableMember(anders.memberId, bob.memberId);
  const { rawToken: tok2 } = store.createSession(bob.memberId);
  expect(store.validateSession(tok2).ok).toBe(true);

  // Soft-delete revokes sessions, removes project grants, preserves member record & audit
  store.softDeleteMember(anders.memberId, bob.memberId);
  expect(store.validateSession(tok2)).toEqual({ ok: false, code: "MEMBER_DISABLED" });
  expect(store.listGrantedProjectIds(bob.memberId)).toEqual([]);
  const deletedBob = store.getMemberById(bob.memberId);
  expect(deletedBob?.status).toBe("deleted");
  expect(deletedBob?.deletedAt).toBeGreaterThan(0);
  expect(store.auditLog().some((e) => e.action === "member.deleted" && e.target === bob.memberId)).toBe(true);
});

test("avatars: magic-byte sniffing, 256 KB cap, reject SVG, deterministic default from bot-icons", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

  expect(sniffAvatarMimeType(png)).toBe("image/png");
  expect(sniffAvatarMimeType(jpg)).toBe("image/jpeg");
  expect(sniffAvatarMimeType(webp)).toBe("image/webp");
  expect(sniffAvatarMimeType(svg)).toBeNull();
  expect(() => validateAvatarBytes(svg)).toThrow(/INVALID_AVATAR/);

  const tooBig = new Uint8Array(MAX_AVATAR_BYTES + 1);
  tooBig.set(png, 0);
  expect(() => validateAvatarBytes(tooBig)).toThrow(/AVATAR_TOO_LARGE/);

  const botIconsDir = resolve(import.meta.dir, "../../bot-icons");
  const defaults = listDefaultAvatars(botIconsDir);
  expect(defaults.length).toBe(21);
  expect(defaults.every((d) => !d.id.startsWith("."))).toBe(true);
  const pick1 = pickDefaultAvatarForMember("human-abc", defaults);
  const pick2 = pickDefaultAvatarForMember("human-abc", defaults);
  expect(pick1).toEqual(pick2);
});

test("#新项目# unified validation, idempotency, conflict, GM offline queue, and non-human rejection (Board + API)", () => {
  const dir = tempDir("nb25-proj-");
  const { board, dbPath } = makeBoard(dir, 11);
  const store = IdentityStore.open(identityStorePath(dbPath), {
    boardPath: dbPath,
    adminSubs: ["sub-anders"],
  });
  cleanups.push(() => store.close());

  const anders = store.upsertFromOidc({ sub: "sub-anders", email: "a@example.com", name: "Anders" });

  // Register offline GM subscribing to project.new
  board.register({ agent: "gm", read: ["room"], publish: ["room"] });
  board.subscribe({ agent: "gm", name: "new-proj", all: [{ topic: "room", type: "project.new" }] });
  board.control("gm", "offline");

  // Validation errors state what is missing/invalid
  expect(() => validateNewProjectInput({ topic: "", projectNumber: "P0001" })).toThrow(/项目主题/);
  expect(() => validateNewProjectInput({ topic: "闲鱼倒卖", projectNumber: "" })).toThrow(/项目编号/);
  expect(() => validateNewProjectInput({ topic: "bad#topic", projectNumber: "P0001" })).toThrow(/INVALID_PROJECT/);
  expect(() => validateNewProjectInput({ topic: "a".repeat(41), projectNumber: "P0001" })).toThrow(/INVALID_PROJECT/);
  expect(() => validateNewProjectInput({ topic: "合法", projectNumber: "P001" })).toThrow(/INVALID_PROJECT/);

  // Create new project as authenticated human
  const first = store.createOrGetNewProject(anders, { topic: "闲鱼倒卖", projectNumber: "P0001" }, board);
  expect(first.created).toBe(true);
  expect(first.project.projectNumber).toBe("P0001");
  expect(first.project.factId).toBeTruthy();

  // Duplicate same number + same topic -> idempotent, no duplicate fact
  const repeat = store.createOrGetNewProject(anders, { topic: "闲鱼倒卖", projectNumber: "P0001" }, board);
  expect(repeat.created).toBe(false);
  expect(repeat.project.id).toBe(first.project.id);
  expect(board.history().filter((f) => f.type === "project.new")).toHaveLength(1);

  // Same number + different topic -> conflict with existing details
  try {
    store.createOrGetNewProject(anders, { topic: "另一项目", projectNumber: "P0001" }, board);
    throw Error("should have thrown");
  } catch (err) {
    expect(err).toBeInstanceOf(IdentityError);
    const ie = err as IdentityError;
    expect(ie.code).toBe("PROJECT_NUMBER_CONFLICT");
    expect(ie.extra).toEqual({ existing: { projectNumber: "P0001", topic: "闲鱼倒卖" } });
  }

  // GM offline -> fact waits and is delivered once GM comes online
  board.dispatch();
  expect(board.claim("gm")).toBeNull();
  board.control("gm", "active");
  const job = board.claim("gm");
  expect(job).toBeDefined();
  expect(job!.inputs.map((f) => f.id)).toEqual([first.project.factId!]);

  // Direct Board publish/reply by agent or forged human name with #新项目# -> FORBIDDEN
  board.register({ agent: "agent-1", read: ["room"], publish: ["room"] });
  expect(() =>
    board.publish("agent-1", { topic: "room", type: "news", summary: "#新项目# #测试# #项目编号:P0002#" }, "k1"),
  ).toThrow(/FORBIDDEN/);
  expect(() =>
    board.publish("agent-1", { topic: "room", type: "project.new", summary: "fake" }, "k2"),
  ).toThrow(/FORBIDDEN/);

  // External agent via ClientProtocol API with #新项目# -> FORBIDDEN
  board.contracts.createOrganization({ v: 2, project: board.project, org: "studio", by: "bridge", roles: { worker: ["submit"] } });
  const membership = new Membership(board, "studio", "bridge");
  const registry = new ClientRegistry(board, membership);
  const proto = new ClientProtocol({ board, membership, registry });
  const { token: invite } = registry.createInvite("bridge", {
    employee: "ext-bot",
    role: "worker",
    name: "ExtBot",
    read: ["room"],
    publish: ["room"],
  });
  const redeemed = registry.redeemInvite(invite, { displayName: "ExtBot", channel: "network" });
  const auth = registry.authenticate(redeemed.token);
  expect(() =>
    proto.dispatchAuthenticated(
      auth,
      redeemed.token,
      "publish",
      {
        v: 1,
        id: "req-1",
        op: "publish",
        topic: "room",
        type: "news",
        summary: "#新项目# #伪造# #项目编号:P0009#",
        key: "k-ext",
      },
      "network",
    ),
  ).toThrow(/FORBIDDEN/);

  expect(formatMemberDisplayName("Anders", "human")).toBe("Anders (人类)");

  // A: Unforgeable private Symbol() proof — Symbol.for and fresh Symbol cannot forge publishNewProjectAsHuman
  const eventsBeforeForge = board.history().length;
  for (const fakeProof of [
    Symbol.for("neo.blackboard.humanNewProject"),
    Symbol.for("neo.blackboard.newProjectProof"),
    Symbol("neo.blackboard.newProjectProof"),
  ]) {
    expect(() =>
      board.publishNewProjectAsHuman(
        "agent-1",
        { topic: "room", type: "project.new", summary: "#新项目# #伪造# #项目编号:P0099#" },
        "new-project:P0099",
        fakeProof,
      ),
    ).toThrow(/FORBIDDEN/);
  }
  expect(board.history().length).toBe(eventsBeforeForge);

  // B: Narrowed #新项目# detection — mentioning #新项目# without a complete declaration is allowed;
  // complete declaration by agent is rejected and NOT written to DB.
  const mentionFact = board.publish(
    "agent-1",
    { topic: "room", type: "news", summary: "我们来讨论一下 #新项目# 的审批流程" },
    "k-mention-1",
  );
  expect(mentionFact.summary).toContain("#新项目#");
  expect(board.history().some((f) => f.id === mentionFact.id)).toBe(true);

  const mentionReply = board.reply(
    "agent-1",
    mentionFact.id,
    { topic: "room", type: "news", summary: "同意，#新项目# 只走人类入口" },
    "k-mention-reply",
  );
  expect(board.history().some((f) => f.id === mentionReply.id)).toBe(true);

  const mentionApi = proto.dispatchAuthenticated(
    auth,
    redeemed.token,
    "publish",
    {
      v: 1,
      id: "req-mention",
      op: "publish",
      topic: "room",
      type: "news",
      summary: "提醒：#新项目# 需要编号和主题",
      key: "k-ext-mention",
    },
    "network",
  );
  expect(mentionApi.kind).toBe("data");

  const countBeforeReject = board.history().length;
  expect(() =>
    board.publish(
      "agent-1",
      { topic: "room", type: "news", summary: "#新项目# #完整声明# #项目编号:P0003#" },
      "k-full-decl",
    ),
  ).toThrow(/FORBIDDEN/);
  expect(() =>
    board.reply(
      "agent-1",
      mentionFact.id,
      { topic: "room", type: "news", summary: "#新项目# #回复完整声明# #项目编号:P0004#" },
      "k-reply-decl",
    ),
  ).toThrow(/FORBIDDEN/);
  expect(board.history().length).toBe(countBeforeReject);

  // C: Emergency local host operator CLI path for #新项目#
  const opFirst = store.createOrGetNewProjectAsOperator(board, "studio", "bridge", {
    topic: "应急项目",
    projectNumber: "P0007",
  });
  expect(opFirst.created).toBe(true);
  expect(opFirst.project.createdBy).toBe("bridge");
  // Idempotent repeat via operator
  const opRepeat = store.createOrGetNewProjectAsOperator(board, "studio", "bridge", {
    topic: "应急项目",
    projectNumber: "P0007",
  });
  expect(opRepeat.created).toBe(false);
  // Conflict via operator
  expect(() =>
    store.createOrGetNewProjectAsOperator(board, "studio", "bridge", {
      topic: "冲突主题",
      projectNumber: "P0007",
    }),
  ).toThrow(/PROJECT_NUMBER_CONFLICT/);
  // Non-host rejected with FORBIDDEN and nothing written
  const projectsBeforeBadOp = store.listNewProjects().length;
  const eventsBeforeBadOp = board.history().length;
  expect(() =>
    store.createOrGetNewProjectAsOperator(board, "studio", "not-host", {
      topic: "越权项目",
      projectNumber: "P0008",
    }),
  ).toThrow(/FORBIDDEN/);
  expect(store.listNewProjects().length).toBe(projectsBeforeBadOp);
  expect(board.history().length).toBe(eventsBeforeBadOp);
});

test("operator CLI subprocess: host can run client-host.ts project-create, non-host is rejected", () => {
  const dir = tempDir("nb25-cli-op-");
  const { board, dbPath } = makeBoard(dir, 11);
  board.contracts.createOrganization({
    v: 2,
    project: board.project,
    org: "studio",
    by: "bridge",
    roles: { worker: ["submit"] },
  });
  const cliScript = resolve(import.meta.dir, "../client-host.ts");

  const okProc = Bun.spawnSync(
    [
      "bun",
      cliScript,
      "project-create",
      "--db",
      dbPath,
      "--project",
      board.project,
      "--org",
      "studio",
      "--host",
      "bridge",
      "--topic",
      "本机应急",
      "--number",
      "P0010",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(okProc.exitCode).toBe(0);
  const parsed = JSON.parse(okProc.stdout.toString("utf8")) as {
    created: boolean;
    project: { projectNumber: string; topic: string; createdBy: string };
  };
  expect(parsed.created).toBe(true);
  expect(parsed.project.projectNumber).toBe("P0010");
  expect(parsed.project.topic).toBe("本机应急");
  expect(parsed.project.createdBy).toBe("bridge");

  const badProc = Bun.spawnSync(
    [
      "bun",
      cliScript,
      "project-create",
      "--db",
      dbPath,
      "--project",
      board.project,
      "--org",
      "studio",
      "--host",
      "impostor",
      "--topic",
      "越权",
      "--number",
      "P0011",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(badProc.exitCode).not.toBe(0);
  expect(badProc.stderr.toString("utf8")).toContain("FORBIDDEN");
});
