import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Board } from "../src/board";
import { ClientRegistry } from "../src/client-auth";
import { ClientGateway } from "../src/client-gateway";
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
  isNewProjectPayload,
  parseNewProjectText,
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

  // B: Strict #新项目# detection — any normalized occurrence of #新项目# or #项目编号: is rejected.
  const plainFact = board.publish(
    "agent-1",
    { topic: "room", type: "news", summary: "我们来讨论一下 新项目 的审批流程" },
    "k-plain-1",
  );
  expect(plainFact.summary).toContain("新项目");
  expect(board.history().some((f) => f.id === plainFact.id)).toBe(true);

  const plainReply = board.reply(
    "agent-1",
    plainFact.id,
    { topic: "room", type: "news", summary: "同意，新项目 只走人类入口" },
    "k-plain-reply",
  );
  expect(board.history().some((f) => f.id === plainReply.id)).toBe(true);

  const plainApi = proto.dispatchAuthenticated(
    auth,
    redeemed.token,
    "publish",
    {
      v: 1,
      id: "req-plain",
      op: "publish",
      topic: "room",
      type: "news",
      summary: "提醒：新项目 需要编号和主题",
      key: "k-ext-plain",
    },
    "network",
  );
  expect(plainApi.kind).toBe("data");

  const countBeforeMention = board.history().length;
  expect(() =>
    board.publish(
      "agent-1",
      { topic: "room", type: "news", summary: "我们来讨论一下 #新项目# 的审批流程" },
      "k-mention-1",
    ),
  ).toThrow(/FORBIDDEN/);
  expect(() =>
    board.reply(
      "agent-1",
      plainFact.id,
      { topic: "room", type: "news", summary: "同意，#新项目# 只走人类入口" },
      "k-mention-reply",
    ),
  ).toThrow(/FORBIDDEN/);
  expect(() =>
    proto.dispatchAuthenticated(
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
    ),
  ).toThrow(/FORBIDDEN/);
  expect(board.history().length).toBe(countBeforeMention);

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
      plainFact.id,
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

test("OR1 bypass variants are rejected on publish, reply, API and ClientGateway, and nothing is written", async () => {
  const dir = tempDir("nb25-bypass-");
  const { board, dbPath } = makeBoard(dir, 11);
  board.contracts.createOrganization({
    v: 2,
    project: board.project,
    org: "studio",
    by: "bridge",
    roles: { lead: ["dispatch", "submit"] },
  });
  board.register({ agent: "agent-1", read: ["room"], publish: ["room"] });
  const parent = board.publish("agent-1", { topic: "room", type: "news", summary: "普通讨论" }, "parent-1");

  const membership = new Membership(board, "studio", "bridge");
  const registry = new ClientRegistry(board, membership);
  await registry.registerExternalMember("bridge", {
    employee: "ext1",
    labels: ["决策"],
    read: ["room", "new-project", "NEW-PROJECT"],
    publish: ["room", "new-project", "NEW-PROJECT"],
  });
  const inv = registry.createInvite("bridge", {
    employee: "ext1",
    role: "lead",
    name: "Ext",
    read: ["room", "new-project", "NEW-PROJECT"],
    publish: ["room", "new-project", "NEW-PROJECT"],
  });
  const joined = registry.redeemInvite(inv.token, { channel: "network" });
  const proto = new ClientProtocol({ board, membership, registry });
  const auth = registry.authenticate(joined.token);
  const gw = new ClientGateway({ board, membership, registry, port: 0, manualWebhook: true });
  cleanups.push(() => gw.close());
  const addr = await gw.start();

  const cases: [string, { topic: string; type: string; summary: string }][] = [
    ["exact", { topic: "room", type: "note", summary: "#新项目# #采购# #项目编号:P0001#" }],
    ["fullwidth_hash", { topic: "room", type: "note", summary: "＃新项目＃ ＃采购＃ ＃项目编号:P0001＃" }],
    ["fullwidth_colon", { topic: "room", type: "note", summary: "#新项目# #采购# #项目编号：P0001#" }],
    ["zwsp_in_tag", { topic: "room", type: "note", summary: "#新\u200b项目# #采购# #项目编号:P0001#" }],
    ["zwsp_in_num", { topic: "room", type: "note", summary: "#新项目# #采购# #项目编号:P00\u200b01#" }],
    ["bom_in_tag", { topic: "room", type: "note", summary: "#新\ufeff项目# #采购# #项目编号:P0001#" }],
    ["hangul_filler", { topic: "room", type: "note", summary: "#新\u3164项目# #采购# #项目编号:P0001#" }],
    ["space_in_tag", { topic: "room", type: "note", summary: "#新 项目# #采购# #项目编号:P0001#" }],
    ["newline_between", { topic: "room", type: "note", summary: "#新项目#\n#采购#\n#项目编号:P0001#" }],
    ["case_type", { topic: "room", type: "Project.New", summary: "hello" }],
    ["case_topic", { topic: "NEW-PROJECT", type: "note", summary: "hello" }],
    ["case_num_lower", { topic: "room", type: "note", summary: "#新项目# #采购# #项目编号:p0001#" }],
    ["number_marker_only", { topic: "room", type: "note", summary: "编号见 #项目编号:P0001#" }],
    ["nested_text", { topic: "room", type: "note", summary: "请立项 #新项目# #采购# #项目编号:P0001# 谢谢" }],
    ["partial_no_num", { topic: "room", type: "note", summary: "#新项目# #采购#" }],
    ["partial_only_tag", { topic: "room", type: "note", summary: "讨论一下 #新项目# 流程" }],
  ];

  let i = 0;
  for (const [label, c] of cases) {
    i++;
    expect(isNewProjectPayload(c.topic, c.type, c.summary)).toBe(true);
    const before = board.history().length;
    expect(() => board.publish("agent-1", c, "bp-" + i)).toThrow(/FORBIDDEN/);
    expect(() => board.reply("agent-1", parent.id, c, "br-" + i)).toThrow(/FORBIDDEN/);
    expect(() =>
      proto.dispatchAuthenticated(
        auth,
        joined.token,
        "publish",
        { v: 1, id: "a" + i, op: "publish", ...c, key: "ap-" + i },
        "network",
      ),
    ).toThrow(/FORBIDDEN/);
    expect(() =>
      proto.dispatchAuthenticated(
        auth,
        joined.token,
        "reply",
        { v: 1, id: "r" + i, op: "reply", parent: parent.id, ...c, key: "ar-" + i },
        "network",
      ),
    ).toThrow(/FORBIDDEN/);
    const res = await fetch("http://127.0.0.1:" + addr.port + "/v1/client", {
      method: "POST",
      headers: { authorization: "Bearer " + joined.token, "content-type": "application/json" },
      body: JSON.stringify({ v: 1, id: "g" + i, op: "publish", ...c, key: "gp-" + i }),
    });
    const body = (await res.json()) as { ok: boolean; error?: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error?.code).toBe("FORBIDDEN");
    const rep = await fetch("http://127.0.0.1:" + addr.port + "/v1/client", {
      method: "POST",
      headers: { authorization: "Bearer " + joined.token, "content-type": "application/json" },
      body: JSON.stringify({ v: 1, id: "gr" + i, op: "reply", parent: parent.id, ...c, key: "grp-" + i }),
    });
    const repBody = (await rep.json()) as { ok: boolean; error?: { code: string } };
    expect(repBody.ok).toBe(false);
    expect(repBody.error?.code).toBe("FORBIDDEN");
    expect(board.history().length).toBe(before);
    expect(label.length).toBeGreaterThan(0);
  }

  // Plain text 「新项目」 without # is allowed on every entry.
  const beforePlain = board.history().length;
  board.publish("agent-1", { topic: "room", type: "news", summary: "新项目 讨论" }, "plain-p");
  board.reply("agent-1", parent.id, { topic: "room", type: "news", summary: "新项目 回复" }, "plain-r");
  const gwPlain = await fetch("http://127.0.0.1:" + addr.port + "/v1/client", {
    method: "POST",
    headers: { authorization: "Bearer " + joined.token, "content-type": "application/json" },
    body: JSON.stringify({ v: 1, id: "gp", op: "publish", topic: "room", type: "news", summary: "新项目 网关", key: "plain-g" }),
  });
  expect(((await gwPlain.json()) as { ok: boolean }).ok).toBe(true);
  expect(board.history().length).toBe(beforePlain + 3);
  expect(existsSync(dbPath)).toBe(true);
});

test("project number canonical form: lowercase and full-width p conflict with existing P0001; topic rejects # : Cf", () => {
  const dir = tempDir("nb25-canon-");
  const { board, dbPath } = makeBoard(dir, 11);
  const store = IdentityStore.open(identityStorePath(dbPath), { boardPath: dbPath, adminSubs: ["sub-anders"] });
  cleanups.push(() => store.close());
  const anders = store.upsertFromOidc({ sub: "sub-anders", email: "a@example.com", name: "Anders" });

  const first = store.createOrGetNewProject(anders, { topic: "闲鱼倒卖", projectNumber: "P0001" }, board);
  expect(first.created).toBe(true);
  expect(first.project.projectNumber).toBe("P0001");

  const same = store.createOrGetNewProject(anders, { topic: "闲鱼倒卖", projectNumber: "p0001" }, board);
  expect(same.created).toBe(false);
  expect(same.project.projectNumber).toBe("P0001");

  for (const num of ["p0001", "Ｐ０００１"]) {
    try {
      store.createOrGetNewProject(anders, { topic: "另一个主题", projectNumber: num }, board);
      throw Error("expected conflict for " + num);
    } catch (err) {
      expect(err).toBeInstanceOf(IdentityError);
      expect((err as IdentityError).code).toBe("PROJECT_NUMBER_CONFLICT");
    }
  }

  // Operator CLI uses the same canonical number.
  board.contracts.createOrganization({ v: 2, project: board.project, org: "studio", by: "bridge", roles: { worker: ["submit"] } });
  try {
    store.createOrGetNewProjectAsOperator(board, "studio", "bridge", { topic: "另一个主题", projectNumber: "p0001" });
    throw Error("expected operator conflict");
  } catch (err) {
    expect((err as IdentityError).code).toBe("PROJECT_NUMBER_CONFLICT");
  }
  const opSame = store.createOrGetNewProjectAsOperator(board, "studio", "bridge", { topic: "闲鱼倒卖", projectNumber: "p0001" });
  expect(opSame.created).toBe(false);

  // Leading zeros are folded: p00001 is the same number as P0001 and conflicts with a different topic.
  try {
    store.createOrGetNewProject(anders, { topic: "长编号", projectNumber: "p00001" }, board);
    throw Error("expected conflict for p00001");
  } catch (err) {
    expect((err as IdentityError).code).toBe("PROJECT_NUMBER_CONFLICT");
  }

  for (const topic of ["采购＃测试", "采购:测试", "采购：测试", "采购\u200b测试", "采购\ufeff测试", "采购\u3164测试", "采购\n测试"]) {
    expect(() => validateNewProjectInput({ topic, projectNumber: "P0020" })).toThrow(/INVALID_PROJECT/);
  }
  expect(validateNewProjectInput({ topic: "  采购  ", projectNumber: " p0021 " })).toEqual({
    topic: "采购",
    projectNumber: "P0021",
  });
});

test("createOrGetNewProject rejects caller-built or inactive members with FORBIDDEN", () => {
  const dir = tempDir("nb25-fake-");
  const { board, dbPath } = makeBoard(dir, 11);
  const store = IdentityStore.open(identityStorePath(dbPath), { boardPath: dbPath, adminSubs: ["sub-anders"] });
  cleanups.push(() => store.close());
  const anders = store.upsertFromOidc({ sub: "sub-anders", email: "a@example.com", name: "Anders" });
  const fake = { ...anders, memberId: "m-fake-not-in-db", logtoSub: "fake-sub" };
  const before = store.listNewProjects().length;
  try {
    store.createOrGetNewProject(fake, { topic: "伪造对象", projectNumber: "P0003" }, board);
    throw Error("expected FORBIDDEN");
  } catch (err) {
    expect((err as IdentityError).code).toBe("FORBIDDEN");
  }
  const bob = store.upsertFromOidc({ sub: "sub-bob", email: "b@example.com", name: "Bob" });
  store.disableMember(anders.memberId, bob.memberId);
  try {
    store.createOrGetNewProject({ ...bob, status: "active" }, { topic: "停用成员", projectNumber: "P0004" }, board);
    throw Error("expected FORBIDDEN");
  } catch (err) {
    expect((err as IdentityError).code).toBe("FORBIDDEN");
  }
  expect(store.listNewProjects().length).toBe(before);
});

test("sanitizeReturnTo rejects open-redirect forms and keeps same-origin paths", async () => {
  const { sanitizeReturnTo } = await import("../src/oidc");
  const origin = "https://board.example.com";
  for (const bad of [
    "/\\evil.example",
    "/%5Cevil",
    "/%5cevil.example",
    "//evil",
    "https://evil",
    "/\t/evil",
    "/\\t/evil",
    "/ok\r\nX: 1",
  ]) {
    const out = sanitizeReturnTo(bad, origin);
    expect(out).toBe("/");
    expect(new URL(out, origin).origin).toBe(origin);
  }
  expect(sanitizeReturnTo("/settings", origin)).toBe("/settings");
  expect(sanitizeReturnTo("/settings?tab=avatar", origin)).toBe("/settings?tab=avatar");
});

test("OR1 r2 bypass variants are rejected on publish, reply, API, ClientGateway and ingestExternalEvent, and nothing is written", async () => {
  const dir = tempDir("nb25-r3-bypass-");
  const { board, dbPath } = makeBoard(dir, 11);
  board.contracts.createOrganization({
    v: 2,
    project: board.project,
    org: "studio",
    by: "bridge",
    roles: { lead: ["dispatch", "submit"] },
  });
  board.register({ agent: "agent-1", read: ["room"], publish: ["room"] });
  board.register({ agent: "gateway", read: ["external"], publish: ["external"] });
  const parent = board.publish("agent-1", { topic: "room", type: "news", summary: "普通讨论" }, "parent-1");

  const membership = new Membership(board, "studio", "bridge");
  const registry = new ClientRegistry(board, membership);
  const topics = ["room", "new-project", "NEW-PROJECT"];
  await registry.registerExternalMember("bridge", { employee: "ext1", labels: ["决策"], read: topics, publish: topics });
  const inv = registry.createInvite("bridge", { employee: "ext1", role: "lead", name: "Ext", read: topics, publish: topics });
  const joined = registry.redeemInvite(inv.token, { channel: "network" });
  const proto = new ClientProtocol({ board, membership, registry });
  const auth = registry.authenticate(joined.token);
  const gw = new ClientGateway({ board, membership, registry, port: 0, manualWebhook: true });
  cleanups.push(() => gw.close());
  const addr = await gw.start();

  const secret = "s3cret-s3cret-s3cret";
  process.env.NB25_R3_EXT_SECRET = secret;
  board.registerExternalSource({
    source: "market-api",
    project: "shop",
    secretRef: "env:NB25_R3_EXT_SECRET",
    agent: "gateway",
    topic: "external",
    types: ["inquiry", "project.new"],
  });
  const { signExternalEvent } = await import("../src/external");
  let extN = 0;
  const ingest = (type: string, payload: string) => {
    extN++;
    const ev = { source: "market-api", project: "shop", id: "e-" + extN, type, payload, sentAt: Date.now() };
    return board.ingestExternalEvent(signExternalEvent(secret, ev) as any, ev.sentAt);
  };

  const cases: [string, { topic: string; type: string; summary: string }][] = [
    // traditional and mixed traditional/simplified
    ["trad_full", { topic: "room", type: "note", summary: "#新項目# #採購# #項目編號:P0001#" }],
    ["trad_xiang_only", { topic: "room", type: "note", summary: "#新項目#" }],
    ["trad_bian_hao", { topic: "room", type: "note", summary: "#項目編號:P0001#" }],
    ["mixed_bianhao", { topic: "room", type: "note", summary: "#项目编號:P0001#" }],
    ["fullwidth_trad", { topic: "room", type: "note", summary: "＃新項目＃" }],
    ["zwsp_trad", { topic: "room", type: "note", summary: "#新\u200b項目#" }],
    ["braille_trad", { topic: "room", type: "note", summary: "#新\u2800項目#" }],
    ["trad_reply_form", { topic: "room", type: "note", summary: "#新項目# #項目編號:P0001#" }],
    // default ignorable
    ["cgj_U034F", { topic: "room", type: "note", summary: "#新\u034f项目#" }],
    ["vs16_UFE0F", { topic: "room", type: "note", summary: "#新\ufe0f项目#" }],
    ["vs15_UFE0E", { topic: "room", type: "note", summary: "#新项目\ufe0e#" }],
    ["vs_supplement_E0100", { topic: "room", type: "note", summary: "#新项目\u{e0100}#" }],
    ["mongolian_fvs_U180B", { topic: "room", type: "note", summary: "#新\u180b项目#" }],
    ["khmer_U17B4", { topic: "room", type: "note", summary: "#新\u17b4项目#" }],
    ["khmer_U17B5", { topic: "room", type: "note", summary: "#新\u17b5项目#" }],
    ["keycap_on_hash", { topic: "room", type: "note", summary: "#\ufe0f新项目#\ufe0f" }],
    // combining marks
    ["combining_on_hash", { topic: "room", type: "note", summary: "#\u0301新项目#\u0301" }],
    ["combining_grave_hash", { topic: "room", type: "note", summary: "#\u0300新项目#" }],
    // braille blank and other blank-looking characters
    ["braille_U2800", { topic: "room", type: "note", summary: "#新\u2800项目#" }],
    ["musical_U1D159", { topic: "room", type: "note", summary: "#新\u{1d159}项目#" }],
    ["egypt_U13441", { topic: "room", type: "note", summary: "#新\u{13441}项目#" }],
    ["egypt_U13442", { topic: "room", type: "note", summary: "#新\u{13442}项目#" }],
    // look-alike # and :
    ["hash_U266F", { topic: "room", type: "note", summary: "\u266f新项目\u266f \u266f采购\u266f \u266f项目编号:P0001\u266f" }],
    ["hash_U22D5", { topic: "room", type: "note", summary: "\u22d5新项目\u22d5" }],
    ["hash_UFE5F", { topic: "room", type: "note", summary: "\ufe5f新项目\ufe5f" }],
    ["colon_U2236", { topic: "room", type: "note", summary: "#项目编号\u2236P0001#" }],
    ["colon_UA789", { topic: "room", type: "note", summary: "#项目编号\ua789P0001#" }],
    ["colon_UFE30", { topic: "room", type: "note", summary: "#项目编号\ufe30P0001#" }],
    ["colon_U02D0", { topic: "room", type: "note", summary: "#项目编号\u02d0P0001#" }],
    ["colon_UFE55", { topic: "room", type: "note", summary: "#项目编号\ufe55P0001#" }],
    // HTML entities and Markdown escapes
    ["html_decimal", { topic: "room", type: "note", summary: "&#35;新项目&#35; &#35;采购&#35; &#35;项目编号:P0001&#35;" }],
    ["html_hex", { topic: "room", type: "note", summary: "&#x23;新项目&#x23;" }],
    ["html_named", { topic: "room", type: "note", summary: "&num;新项目&num; &num;项目编号&colon;P0001&num;" }],
    ["html_double", { topic: "room", type: "note", summary: "&amp;#35;新项目&amp;#35;" }],
    ["md_escape", { topic: "room", type: "note", summary: "\\#新项目\\#" }],
    ["md_escape_colon", { topic: "room", type: "note", summary: "#项目编号\\:P0001#" }],
    // earlier round variants stay blocked
    ["fullwidth_hash", { topic: "room", type: "note", summary: "＃新项目＃ ＃采购＃ ＃项目编号:P0001＃" }],
    ["space_in_tag", { topic: "room", type: "note", summary: "#新 项目# #采购# #项目编号:P0001#" }],
    ["partial_only_tag", { topic: "room", type: "note", summary: "讨论一下 #新项目# 流程" }],
  ];

  let i = 0;
  for (const [label, c] of cases) {
    i++;
    expect(isNewProjectPayload(c.topic, c.type, c.summary), label).toBe(true);
    const before = board.history().length;
    expect(() => board.publish("agent-1", c, "bp-" + i), label).toThrow(/FORBIDDEN/);
    expect(() => board.reply("agent-1", parent.id, c, "br-" + i), label).toThrow(/FORBIDDEN/);
    expect(
      () =>
        proto.dispatchAuthenticated(auth, joined.token, "publish", { v: 1, id: "a" + i, op: "publish", ...c, key: "ap-" + i }, "network"),
      label,
    ).toThrow(/FORBIDDEN/);
    expect(
      () =>
        proto.dispatchAuthenticated(
          auth,
          joined.token,
          "reply",
          { v: 1, id: "r" + i, op: "reply", parent: parent.id, ...c, key: "ar-" + i },
          "network",
        ),
      label,
    ).toThrow(/FORBIDDEN/);
    for (const body of [
      { v: 1, id: "g" + i, op: "publish", ...c, key: "gp-" + i },
      { v: 1, id: "gr" + i, op: "reply", parent: parent.id, ...c, key: "grp-" + i },
    ]) {
      const res = await fetch("http://127.0.0.1:" + addr.port + "/v1/client", {
        method: "POST",
        headers: { authorization: "Bearer " + joined.token, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const jb = (await res.json()) as { ok: boolean; error?: { code: string } };
      expect(jb.ok, label).toBe(false);
      expect(jb.error?.code, label).toBe("FORBIDDEN");
    }
    expect(() => ingest("inquiry", c.summary), label).toThrow(/FORBIDDEN/);
    if (c.topic !== "room") expect(() => ingest("inquiry", c.topic), label).toThrow(/FORBIDDEN/);
    expect(board.history().length, label).toBe(before);
  }
  // A topic that is itself the traditional marker: board publish/reply reject it with FORBIDDEN;
  // the API/gateway reject "#新項目#" earlier as an invalid topic identifier. Either way nothing is written.
  {
    const c = { topic: "#新項目#", type: "note", summary: "hello" };
    expect(isNewProjectPayload(c.topic, c.type, c.summary)).toBe(true);
    const before = board.history().length;
    expect(() => board.publish("agent-1", c, "bp-trad-topic")).toThrow(/FORBIDDEN/);
    expect(() => board.reply("agent-1", parent.id, c, "br-trad-topic")).toThrow(/FORBIDDEN/);
    for (const body of [
      { v: 1, id: "gt", op: "publish", ...c, key: "gp-trad-topic" },
      { v: 1, id: "gtr", op: "reply", parent: parent.id, ...c, key: "grp-trad-topic" },
    ]) {
      const res = await fetch("http://127.0.0.1:" + addr.port + "/v1/client", {
        method: "POST",
        headers: { authorization: "Bearer " + joined.token, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const jb = (await res.json()) as { ok: boolean };
      expect(jb.ok).toBe(false);
    }
    expect(() => ingest("inquiry", c.topic)).toThrow(/FORBIDDEN/);
    expect(board.history().length).toBe(before);
  }

  // External event whose type names a new project.
  const beforeType = board.history().length;
  expect(() => ingest("project.new", "hello")).toThrow(/FORBIDDEN/);
  expect(board.history().length).toBe(beforeType);

  // Plain text 「新项目」, 「项目编号:」 without #, and 【新项目】 are allowed on every entry.
  const allowed = ["新项目 讨论", "我们下周讨论新项目的排期", "项目编号:P0001 已确认", "【新项目】 【项目编号:P0001】", "#讨论# 新项目 #排期#"];
  let k = 0;
  for (const summary of allowed) {
    k++;
    expect(isNewProjectPayload("room", "news", summary), summary).toBe(false);
    const before = board.history().length;
    board.publish("agent-1", { topic: "room", type: "news", summary }, "ok-p-" + k);
    board.reply("agent-1", parent.id, { topic: "room", type: "news", summary }, "ok-r-" + k);
    proto.dispatchAuthenticated(
      auth,
      joined.token,
      "publish",
      { v: 1, id: "ok" + k, op: "publish", topic: "room", type: "news", summary, key: "ok-a-" + k },
      "network",
    );
    const res = await fetch("http://127.0.0.1:" + addr.port + "/v1/client", {
      method: "POST",
      headers: { authorization: "Bearer " + joined.token, "content-type": "application/json" },
      body: JSON.stringify({ v: 1, id: "okg" + k, op: "publish", topic: "room", type: "news", summary, key: "ok-g-" + k }),
    });
    expect(((await res.json()) as { ok: boolean }).ok, summary).toBe(true);
    ingest("inquiry", summary);
    expect(board.history().length, summary).toBe(before + 5);
  }
  expect(existsSync(dbPath)).toBe(true);
});

test("project numbers: leading zeros fold to the same number; superscript and non ASCII/full-width digits are rejected", () => {
  const dir = tempDir("nb25-r3-num-");
  const { board, dbPath } = makeBoard(dir, 11);
  const store = IdentityStore.open(identityStorePath(dbPath), { boardPath: dbPath, adminSubs: ["sub-anders"] });
  cleanups.push(() => store.close());
  const anders = store.upsertFromOidc({ sub: "sub-anders", email: "a@example.com", name: "Anders" });
  board.contracts.createOrganization({ v: 2, project: board.project, org: "studio", by: "bridge", roles: { worker: ["submit"] } });

  const first = store.createOrGetNewProject(anders, { topic: "闲鱼倒卖", projectNumber: "P0001" }, board);
  expect(first.project.projectNumber).toBe("P0001");
  for (const num of ["P00001", "p000001", "Ｐ００００１"]) {
    const same = store.createOrGetNewProject(anders, { topic: "闲鱼倒卖", projectNumber: num }, board);
    expect(same.created, num).toBe(false);
    expect(same.project.projectNumber, num).toBe("P0001");
    try {
      store.createOrGetNewProject(anders, { topic: "另一个主题", projectNumber: num }, board);
      throw Error("expected conflict for " + num);
    } catch (err) {
      expect((err as IdentityError).code, num).toBe("PROJECT_NUMBER_CONFLICT");
    }
  }
  try {
    store.createOrGetNewProjectAsOperator(board, "studio", "bridge", { topic: "另一个主题", projectNumber: "P00001" });
    throw Error("expected operator conflict");
  } catch (err) {
    expect((err as IdentityError).code).toBe("PROJECT_NUMBER_CONFLICT");
  }
  const five = store.createOrGetNewProject(anders, { topic: "五位", projectNumber: "P10000" }, board);
  expect(five.project.projectNumber).toBe("P10000");

  for (const num of ["P00\u00b9\u00b2", "P\u00b9\u00b2\u00b3\u2074", "P\u2460\u2461\u2462\u2463", "P\u0660\u0661\u0662\u0663", "P00\u200b01", "P 0001", "P-0001", "X0001"]) {
    expect(() => validateNewProjectInput({ topic: "采购", projectNumber: num }), num).toThrow(/INVALID_PROJECT/);
    const before = store.listNewProjects().length;
    expect(() => store.createOrGetNewProject(anders, { topic: "采购", projectNumber: num }, board), num).toThrow(/INVALID_PROJECT/);
    expect(store.listNewProjects().length, num).toBe(before);
  }
  expect(validateNewProjectInput({ topic: "采购", projectNumber: "p\uff10\uff10\uff10\uff12" }).projectNumber).toBe("P0002");
  expect(() => parseNewProjectText("#新项目# #采购# #项目编号:P00\u00b9\u00b2#")).toThrow(/INVALID_PROJECT/);
  expect(parseNewProjectText("#新项目# #采购# #项目编号:P00001#").projectNumber).toBe("P0001");
});
