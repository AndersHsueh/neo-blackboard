import { afterEach, test, expect } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin, resolve } from "node:path";
import { Board } from "../src/board";
import {
  ClientRegistry,
  foldDisplayNameForMarkerCheck,
  formatMemberDisplayName,
  writeSecretFileStrict,
} from "../src/client-auth";
import { ClientGateway } from "../src/client-gateway";
import { ClientHost } from "../src/client-host";
import {
  assertSafeWebhookUrl,
  ipv4MappedToV4,
  isBlockedIp,
  signWebhookBody,
  verifyWebhookSignature,
  WEBHOOK_MAX_ATTEMPTS,
} from "../src/client-webhook";
import { Goals } from "../src/goals";
import { KnowledgeHandover } from "../src/handover";
import { Membership } from "../src/neo/membership";
import { projectById } from "../src/project";
import { CLIENT_PROTOCOL_VERSION } from "../src/client-protocol";
import { BlackboardClient } from "../src/client";
import { review } from "../src/knowledge";

const cleanup: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (closers.length) {
    await closers.pop()!();
  }
  while (cleanup.length) {
    rmSync(cleanup.pop()!, { recursive: true, force: true });
  }
});

function tempDir(prefix: string) {
  const dir = mkdtempSync(pathJoin(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

function setupOrg(board: Board, org = "studio", by = "bridge") {
  board.contracts.createOrganization({
    v: 2,
    project: board.project,
    org,
    by,
    roles: {
      lead: ["dispatch", "submit"],
      maker: ["submit"],
      qa: ["accept"],
      pub: ["submit"],
      ext1: ["submit"],
      ext2: ["submit"],
      ext3: ["submit"],
    },
  });
}

function ensurePublisher(board: Board, org = "studio", host = "bridge") {
  const membership = new Membership(board, org, host);
  membership.join(host, {
    employee: "alice",
    role: "pub",
    session: "s-alice",
    name: "Alice",
    read: ["room"],
    publish: ["room"],
  });
}

function makeV11(dir: string, project = "shop") {
  const path = pathJoin(dir, "board.sqlite");
  const init = new Board(path, project);
  expect(init.schemaVersion).toBe(4);
  init.close();
  Board.migrate(path, { to: 11 });
  const board = new Board(path, project);
  expect(board.schemaVersion).toBe(11);
  setupOrg(board);
  ensurePublisher(board);
  return { path, board };
}

function makeV4(dir: string, project = "shop") {
  const path = pathJoin(dir, "board.sqlite");
  const board = new Board(path, project);
  expect(board.schemaVersion).toBe(4);
  return { path, board };
}

async function startGateway(opts: {
  board: Board;
  org?: string;
  host?: string;
  allowLoopbackWebhook?: boolean;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  networkCredentialTtlMs?: number;
  knowledge?: KnowledgeHandover;
  knowledgeProject?: ReturnType<typeof projectById>;
  goals?: Goals;
  manualWebhook?: boolean;
}) {
  const membership = new Membership(opts.board, opts.org ?? "studio", opts.host ?? "bridge");
  const registry = new ClientRegistry(opts.board, membership);
  const logs: Array<Record<string, unknown>> = [];
  const gateway = new ClientGateway({
    board: opts.board,
    membership,
    registry,
    goals: opts.goals,
    knowledge: opts.knowledge,
    knowledgeProject: opts.knowledgeProject,
    port: 0,
    allowLoopbackWebhook: opts.allowLoopbackWebhook,
    fetchImpl: opts.fetchImpl,
    networkCredentialTtlMs: opts.networkCredentialTtlMs,
    manualWebhook: opts.manualWebhook ?? true,
    log: (e) => logs.push(e),
  });
  const addr = await gateway.start();
  closers.push(() => gateway.close());
  return { gateway, registry, membership, addr, logs, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function gatewayCall(
  baseUrl: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const res = await fetch(baseUrl + "/v1/client", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

test("1 normal flow: register, join via gateway, signed webhook, subscribe claim reply publish", async () => {
  const dir = tempDir("nb21-flow-");
  const { board } = makeV11(dir);
  const secretPath = pathJoin(dir, "hook.secret");
  writeSecretFileStrict(secretPath, "test-webhook-secret-value-32b!!!!");
  const received: Array<{
    body: string;
    headers: Headers;
    url: string;
    ts?: string;
    delivery?: string;
    sig?: string;
  }> = [];
  const goalsPath = pathJoin(dir, "goals.sqlite");
  const goals = new Goals(goalsPath, {
    contracts: { ledger: board.contracts, project: board.project, org: "studio" },
  });
  closers.push(() => goals.close());
  const { gateway, registry, baseUrl } = await startGateway({
    board,
    allowLoopbackWebhook: true,
    goals,
    fetchImpl: async (input, init) => {
      const h = { ...(init?.headers as Record<string, string>) };
      received.push({
        url: String(input),
        body: String(init?.body ?? ""),
        headers: h as unknown as Headers,
        ts: h["X-NB-Timestamp"],
        delivery: h["X-NB-Delivery"],
        sig: h["X-NB-Signature"],
      });
      return new Response("ok", { status: 200 });
    },
  });

  await registry.registerExternalMember(
    "bridge",
    {
      employee: "steve",
      labels: ["决策"],
      read: ["room"],
      publish: ["room"],
      webhookUrl: "https://127.0.0.1:9/hook",
      webhookSecretRef: "file:" + secretPath,
    },
    { allowLoopbackWebhook: true },
  );

  const { invite, token: inviteToken } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
    read: ["room"],
    publish: ["room"],
  });
  expect(invite.employee).toBe("steve");

  const joinRes = await gatewayCall(baseUrl, {
    v: CLIENT_PROTOCOL_VERSION,
    id: "j1",
    op: "join",
    invite: inviteToken,
  });
  expect(joinRes.status).toBe(200);
  expect(joinRes.json.ok).toBe(true);
  const credToken = joinRes.json.data.token as string;
  expect(credToken.startsWith("nbc_")).toBe(true);
  expect(joinRes.json.data.credential.channel).toBe("network");
  expect(joinRes.json.data.credential.expiresAt).toBeGreaterThan(Date.now());

  const auth = (op: string, fields: Record<string, unknown> = {}) =>
    gatewayCall(
      baseUrl,
      { v: CLIENT_PROTOCOL_VERSION, id: crypto.randomUUID(), op, ...fields },
      { authorization: "Bearer " + credToken },
    );

  expect((await auth("subscribe", { name: "room-all", topic: "room", type: "note" })).json.ok).toBe(
    true,
  );

  board.publish("alice", { topic: "room", type: "note", summary: "hello steve" }, "k-hello");
  await gateway.webhook.tick();
  expect(received.length).toBeGreaterThanOrEqual(1);
  const last = received[received.length - 1]!;
  const ts = Number(last.ts);
  const delivery = last.delivery!;
  const sig = last.sig!;
  const secret = readFileSync(secretPath, "utf8").replace(/\r?\n$/, "");
  verifyWebhookSignature(secret, ts, delivery, last.body, sig);
  const payload = JSON.parse(last.body);
  expect(payload.fact.summary).toBe("hello steve");

  goals.command("steve", "GOPEN g1 target", "gopen-1");
  goals.command("steve", "TASK g1 t1 first", "task-1");
  const claim = await auth("claim", { goal: "g1", task: "t1", key: "claim-1" });
  expect(claim.json.ok).toBe(true);
  const leaseToken = claim.json.data.leaseToken as string;
  expect(leaseToken).toBeTruthy();

  const reply = await auth("reply", {
    parent: payload.fact.id,
    summary: "acked",
    key: "reply-1",
    type: "note",
    topic: "room",
  });
  expect(reply.json.ok).toBe(true);

  const pub = await auth("publish", {
    topic: "room",
    type: "note",
    summary: "done",
    key: "pub-1",
  });
  expect(pub.json.ok).toBe(true);
  expect(formatMemberDisplayName("Steve", "external", ["决策"])).toBe("Steve (ext) · 决策");
});

test("2 tokens: invalid expired revoked rotated cross-project and body/url rejected", async () => {
  const dir = tempDir("nb21-token-");
  const { board } = makeV11(dir);
  const { registry, baseUrl } = await startGateway({
    board,
    networkCredentialTtlMs: 30,
  });
  await registry.registerExternalMember("bridge", {
    employee: "codex",
    labels: ["决策"],
  });
  const { token: invite } = registry.createInvite("bridge", {
    employee: "codex",
    role: "lead",
    name: "Codex",
  });
  const joinRes = await gatewayCall(baseUrl, {
    v: 1,
    id: "1",
    op: "join",
    invite,
  });
  const token = joinRes.json.data.token as string;

  // body token rejected
  const bodyTok = await gatewayCall(baseUrl, {
    v: 1,
    id: "2",
    op: "login",
    token,
  });
  expect(bodyTok.json.ok).toBe(false);
  expect(bodyTok.json.error.code).toBe("FORBIDDEN");

  // URL token rejected
  const urlTok = await fetch(baseUrl + "/v1/client?token=abc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ v: 1, id: "3", op: "login" }),
  });
  expect((await urlTok.json()).error.code).toBe("FORBIDDEN");

  // invalid
  const bad = await gatewayCall(
    baseUrl,
    { v: 1, id: "4", op: "login" },
    { authorization: "Bearer nbc_deadbeefdeadbeefdeadbeef_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
  );
  expect(bad.json.ok).toBe(false);

  // expire
  await Bun.sleep(40);
  const expired = await gatewayCall(
    baseUrl,
    { v: 1, id: "5", op: "login" },
    { authorization: "Bearer " + token },
  );
  expect(expired.json.error.message).toContain("expired");

  // fresh credential then revoke / rotate
  await registry.registerExternalMember("bridge", { employee: "coder", labels: ["执行"] });
  const { token: invite2 } = registry.createInvite("bridge", {
    employee: "coder",
    role: "ext1",
    name: "Coder",
  });
  const join2 = await gatewayCall(baseUrl, { v: 1, id: "6", op: "join", invite: invite2 });
  const token2 = join2.json.data.token as string;
  const credId = join2.json.data.credential.id as string;
  registry.revokeCredential("bridge", credId);
  const revoked = await gatewayCall(
    baseUrl,
    { v: 1, id: "7", op: "login" },
    { authorization: "Bearer " + token2 },
  );
  expect(revoked.json.ok).toBe(false);

  await registry.registerExternalMember("bridge", { employee: "rot", labels: ["执行"] });
  const { token: invite3 } = registry.createInvite("bridge", {
    employee: "rot",
    role: "ext2",
    name: "Rot",
  });
  const join3 = await gatewayCall(baseUrl, { v: 1, id: "8", op: "join", invite: invite3 });
  const oldTok = join3.json.data.token as string;
  const rotated = registry.rotateCredential("bridge", "rot");
  const oldAfter = await gatewayCall(
    baseUrl,
    { v: 1, id: "9", op: "login" },
    { authorization: "Bearer " + oldTok },
  );
  expect(oldAfter.json.ok).toBe(false);
  const newOk = await gatewayCall(
    baseUrl,
    { v: 1, id: "10", op: "login" },
    { authorization: "Bearer " + rotated.token },
  );
  expect(newOk.json.ok).toBe(true);

  // cross project
  const otherDir = tempDir("nb21-other-");
  const other = makeV11(otherDir, "other");
  const otherGw = await startGateway({ board: other.board });
  const cross = await gatewayCall(
    otherGw.baseUrl,
    { v: 1, id: "11", op: "login" },
    { authorization: "Bearer " + rotated.token },
  );
  expect(cross.json.ok).toBe(false);
});

test("3 authorization boundaries", async () => {
  const dir = tempDir("nb21-authz-");
  const { board } = makeV11(dir);
  const { registry, baseUrl } = await startGateway({ board });
  await registry.registerExternalMember("bridge", {
    employee: "phone",
    labels: ["闲鱼操作"],
    read: ["room"],
    publish: ["room"],
  });
  const { token: invite } = registry.createInvite("bridge", {
    employee: "phone",
    role: "maker",
    name: "Phone",
    read: ["room"],
    publish: ["room"],
  });
  const joinRes = await gatewayCall(baseUrl, { v: 1, id: "1", op: "join", invite });
  const token = joinRes.json.data.token as string;
  const call = (op: string, fields: Record<string, unknown> = {}) =>
    gatewayCall(
      baseUrl,
      { v: 1, id: crypto.randomUUID(), op, ...fields },
      { authorization: "Bearer " + token },
    );

  expect((await call("subscribe", { name: "x", topic: "secret", type: "x" })).json.ok).toBe(false);
  expect(
    (await call("publish", { topic: "secret", type: "x", summary: "no", key: "k1" })).json.ok,
  ).toBe(false);
  // Identity fields on the wire are not accepted (cannot impersonate).
  expect((await call("login", { employee: "bridge" })).json.error.code).toBe("FORBIDDEN");
  expect(
    (await call("publish", {
      topic: "room",
      type: "note",
      summary: "spoof",
      key: "spoof-1",
      employee: "alice",
    })).json.error.code,
  ).toBe("FORBIDDEN");
  expect(
    (await call("publish", {
      topic: "room",
      type: "note",
      summary: "spoof2",
      key: "spoof-2",
      author: "alice",
    })).json.ok,
  ).toBe(false);

  // Reading another project with this credential is rejected.
  const otherDir = tempDir("nb21-authz-other-");
  const other = makeV11(otherDir, "other");
  const otherGw = await startGateway({ board: other.board });
  const crossRead = await gatewayCall(
    otherGw.baseUrl,
    { v: 1, id: "cross-read", op: "read", cursor: 0, limit: 10 },
    { authorization: "Bearer " + token },
  );
  expect(crossRead.json.ok).toBe(false);
  expect(crossRead.json.error.code).toBe("FORBIDDEN");
});

test("4 webhook signature tamper and skew rejected by reference verifier", () => {
  const secret = "test-webhook-secret-value-32b!!!!";
  const body = JSON.stringify({ hello: "world" });
  const ts = Date.now();
  const delivery = "abc123";
  const sig = signWebhookBody(secret, ts, delivery, body);
  verifyWebhookSignature(secret, ts, delivery, body, sig);
  expect(() => verifyWebhookSignature(secret, ts, delivery, body + "x", sig)).toThrow();
  expect(() => verifyWebhookSignature(secret, ts + 1, delivery, body, sig)).toThrow();
  expect(() => verifyWebhookSignature(secret, ts, delivery + "x", body, sig)).toThrow();
  // Mutate the signature itself (one hex character) — reference verifier must reject.
  const flipped =
    (sig[0] === "a" ? "b" : "a") + sig.slice(1);
  expect(flipped).not.toBe(sig);
  expect(() => verifyWebhookSignature(secret, ts, delivery, body, flipped)).toThrow(
    /invalid webhook signature|FORBIDDEN/,
  );
  expect(() =>
    verifyWebhookSignature(secret, ts - 6 * 60 * 1000, delivery, body, sig, Date.now()),
  ).toThrow(/skew/);
});

test("5 disconnect catch-up via read/poll cursor", async () => {
  const dir = tempDir("nb21-cursor-");
  const { board } = makeV11(dir);
  const secretPath = pathJoin(dir, "hook.secret");
  writeSecretFileStrict(secretPath, "test-webhook-secret-value-32b!!!!");
  let receiverOnline = false;
  let accepted = 0;
  const { gateway, registry, baseUrl } = await startGateway({
    board,
    allowLoopbackWebhook: true,
    fetchImpl: async () => {
      // Offline: reject delivery. Online: accept.
      if (!receiverOnline) return new Response("unavailable", { status: 503 });
      accepted += 1;
      return new Response("ok", { status: 200 });
    },
  });
  await registry.registerExternalMember(
    "bridge",
    {
      employee: "steve",
      labels: ["决策"],
      read: ["room"],
      publish: ["room"],
      webhookUrl: "https://127.0.0.1:9/hook",
      webhookSecretRef: "file:" + secretPath,
    },
    { allowLoopbackWebhook: true },
  );
  const { token: invite } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
    read: ["room"],
    publish: ["room"],
  });
  const joinRes = await gatewayCall(baseUrl, { v: 1, id: "1", op: "join", invite });
  const token = joinRes.json.data.token as string;
  const cursor0 = joinRes.json.data.cursor as number;

  // Receiver stays offline while events are produced.
  expect(receiverOnline).toBe(false);
  board.publish("alice", { topic: "room", type: "note", summary: "a" }, "a");
  board.publish("alice", { topic: "room", type: "note", summary: "b" }, "b");
  board.publish("alice", { topic: "room", type: "note", summary: "c" }, "c");
  await gateway.webhook.tick();
  expect(accepted).toBe(0);

  // Recover: catch up by cursor; order preserved, nothing lost.
  receiverOnline = true;
  const read = await gatewayCall(
    baseUrl,
    { v: 1, id: "2", op: "read", cursor: cursor0, limit: 10 },
    { authorization: "Bearer " + token },
  );
  expect(read.json.ok).toBe(true);
  const events = read.json.data.events as Array<{ fact: { summary: string }; seq: number }>;
  expect(events.map((e) => e.fact.summary)).toEqual(["a", "b", "c"]);
  const seqs = events.map((e) => e.seq);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
});

test("6 duplicate delivery dedupe and publish idempotency (receiver Set dedupe is reference behavior, not a product guarantee)", async () => {
  const dir = tempDir("nb21-dedupe-");
  const { board } = makeV11(dir);
  const { registry, baseUrl } = await startGateway({ board });
  await registry.registerExternalMember("bridge", { employee: "steve", labels: ["决策"] });
  const { token: invite } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
  });
  const joinRes = await gatewayCall(baseUrl, { v: 1, id: "1", op: "join", invite });
  const token = joinRes.json.data.token as string;
  const pub1 = await gatewayCall(
    baseUrl,
    {
      v: 1,
      id: "2",
      op: "publish",
      topic: "room",
      type: "note",
      summary: "one",
      key: "same-key",
    },
    { authorization: "Bearer " + token },
  );
  const pub2 = await gatewayCall(
    baseUrl,
    {
      v: 1,
      id: "3",
      op: "publish",
      topic: "room",
      type: "note",
      summary: "one",
      key: "same-key",
    },
    { authorization: "Bearer " + token },
  );
  expect(pub1.json.data.fact.id).toBe(pub2.json.data.fact.id);
  const conflict = await gatewayCall(
    baseUrl,
    {
      v: 1,
      id: "4",
      op: "publish",
      topic: "room",
      type: "note",
      summary: "two",
      key: "same-key",
    },
    { authorization: "Bearer " + token },
  );
  expect(conflict.json.ok).toBe(false);

  // Reference receiver dedupe by fact.id (test-only Set). This documents expected
  // client-side behavior for duplicate pushes; it is NOT a product/server guarantee.
  const seen = new Set<string>();
  const deliveries = [pub1.json.data.fact.id, pub1.json.data.fact.id];
  let unique = 0;
  for (const id of deliveries) {
    if (seen.has(id)) continue;
    seen.add(id);
    unique++;
  }
  expect(unique).toBe(1);
});

test("7 webhook retry limit marks failed; success does not advance client cursor", async () => {
  const dir = tempDir("nb21-retry-");
  const { board } = makeV11(dir);
  const secretPath = pathJoin(dir, "hook.secret");
  writeSecretFileStrict(secretPath, "test-webhook-secret-value-32b!!!!");
  let fails = 0;
  const { gateway, registry } = await startGateway({
    board,
    allowLoopbackWebhook: true,
    fetchImpl: async () => {
      fails++;
      return new Response("no", { status: 500 });
    },
  });
  await registry.registerExternalMember(
    "bridge",
    {
      employee: "steve",
      labels: ["决策"],
      webhookUrl: "https://127.0.0.1:9/hook",
      webhookSecretRef: "file:" + secretPath,
    },
    { allowLoopbackWebhook: true },
  );
  const { token: invite } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
  });
  const redeemed = registry.redeemInvite(invite, { channel: "network" });
  const cursorBefore = redeemed.cursor;
  board.publish("alice", { topic: "room", type: "note", summary: "x" }, "x1");
  for (let i = 0; i < WEBHOOK_MAX_ATTEMPTS + 1; i++) {
    board.storeHandle().run(
      "UPDATE client_webhook_outbox SET next_attempt_at=? WHERE status=?",
      0,
      "pending",
    );
    await gateway.webhook.tick();
  }
  expect(fails).toBeGreaterThanOrEqual(WEBHOOK_MAX_ATTEMPTS);
  const backlog = gateway.webhook.backlog("steve");
  expect(backlog.failed).toBeGreaterThanOrEqual(1);
  const auth = registry.authenticate(redeemed.token);
  expect(auth.cursorSeq).toBe(cursorBefore);
});

test("8 SSRF: http, loopback, private, link-local, metadata, redirects refused", async () => {
  expect(isBlockedIp("127.0.0.1")).toBe(true);
  expect(isBlockedIp("10.0.0.1")).toBe(true);
  expect(isBlockedIp("192.168.1.1")).toBe(true);
  expect(isBlockedIp("169.254.169.254")).toBe(true);
  expect(isBlockedIp("8.8.8.8")).toBe(false);
  await expect(assertSafeWebhookUrl("http://example.com/x")).rejects.toThrow(/https/);
  await expect(assertSafeWebhookUrl("https://127.0.0.1/x")).rejects.toThrow(/blocked/);
  await expect(assertSafeWebhookUrl("https://169.254.169.254/latest")).rejects.toThrow(/blocked/);
  await expect(
    assertSafeWebhookUrl("https://127.0.0.1/x", { allowLoopback: true }),
  ).resolves.toBeInstanceOf(URL);

  const dir = tempDir("nb21-ssrf-");
  const { board } = makeV11(dir);
  const secretPath = pathJoin(dir, "hook.secret");
  writeSecretFileStrict(secretPath, "test-webhook-secret-value-32b!!!!");
  let sawRedirect = false;
  const { gateway, registry } = await startGateway({
    board,
    allowLoopbackWebhook: true,
    fetchImpl: async () => {
      sawRedirect = true;
      return new Response(null, {
        status: 302,
        headers: { location: "https://127.0.0.1/inner" },
      });
    },
  });
  await registry.registerExternalMember(
    "bridge",
    {
      employee: "steve",
      labels: ["决策"],
      webhookUrl: "https://127.0.0.1:9/hook",
      webhookSecretRef: "file:" + secretPath,
    },
    { allowLoopbackWebhook: true },
  );
  const { token: invite } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
  });
  registry.redeemInvite(invite, { channel: "network" });
  board.publish("alice", { topic: "room", type: "note", summary: "r" }, "r1");
  await gateway.webhook.tick();
  expect(sawRedirect).toBe(true);
  const row = board.storeHandle().one<{ status: string; last_error: string | null }>(
    "SELECT status, last_error FROM client_webhook_outbox WHERE employee='steve'",
  );
  expect(row?.last_error ?? "").toContain("redirect");
});

test("9 (ext) display and reserved displayName rejected", async () => {
  const dir = tempDir("nb21-ext-");
  const { board } = makeV11(dir);
  const { registry } = await startGateway({ board });
  await registry.registerExternalMember("bridge", {
    employee: "steve",
    labels: ["决策"],
  });
  expect(formatMemberDisplayName("Steve", "external", ["决策"])).toBe("Steve (ext) · 决策");
  expect(formatMemberDisplayName("Neo", "internal")).toBe("Neo");
  expect(formatMemberDisplayName("Anders Hsueh", "human")).toBe("Anders Hsueh (人类)");
  expect(formatMemberDisplayName("board-main", "system")).toBe("board-main");
  const { token } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
  });
  expect(() => registry.redeemInvite(token, { displayName: "X (ext)" })).toThrow(/INVALID_CONTRACT/);

  const cases = [
    "Name (EXT)",
    "Name ( ext )",
    "Name (\uFF45\uFF58\uFF54)",
    "Name （ext)",
    "Steve (ex\u200Bt)",
    "Steve (ex\u200Dt)",
    "Steve (ex\u3164t)",
    "Steve\u200B (ext)",
    "Alice (人类)",
    "Bob（人类）",
  ];
  for (const displayName of cases) {
    const folded = foldDisplayNameForMarkerCheck(displayName);
    expect(folded.includes("(ext)") || folded.includes("(人类)")).toBe(true);
    const { token: tok } = registry.createInvite("bridge", {
      employee: "steve",
      role: "lead",
      name: "Steve",
    });
    expect(() => registry.redeemInvite(tok, { displayName })).toThrow(/INVALID_CONTRACT|reserved/);
  }
});

test("10 knowledge read scoped; propose does not approve", async () => {
  const dir = tempDir("nb21-know-");
  const { board } = makeV11(dir);
  const registryFile = pathJoin(dir, "projects.json");
  const knowledgeRoot = pathJoin(dir, "knowledge");
  mkdirSync(pathJoin(knowledgeRoot, "raw"), { recursive: true });
  mkdirSync(pathJoin(knowledgeRoot, "wiki"), { recursive: true });
  writeFileSync(pathJoin(knowledgeRoot, "raw", "source.md"), "# 需求\n一行内容\n第二行\n");
  writeFileSync(
    registryFile,
    JSON.stringify({
      projects: [
        {
          id: board.project,
          directories: [pathJoin(dir, "desk")],
          knowledge: { provider: "karpathy-wiki", root: knowledgeRoot },
        },
      ],
    }),
  );
  mkdirSync(pathJoin(dir, "desk"), { recursive: true });
  const project = projectById(board.project, registryFile);
  const membership = new Membership(board, "studio", "bridge");
  const knowledge = new KnowledgeHandover(board, membership, { stateDir: project.stateDir });
  const { registry, baseUrl } = await startGateway({
    board,
    knowledge,
    knowledgeProject: project,
  });
  await registry.registerExternalMember("bridge", { employee: "steve", labels: ["决策"] });
  const { token: invite } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
  });
  const joinRes = await gatewayCall(baseUrl, { v: 1, id: "1", op: "join", invite });
  const token = joinRes.json.data.token as string;

  // Project-scoped knowledge approved for this project — steve (lead) may recall it.
  const projProposal = knowledge.proposeKnowledge(project, {
    session: "bridge",
    page: "制度",
    text: "只读制度-PROJECT-VISIBLE",
    source: "raw/source.md#L2-L3",
    scope: { kind: "project" },
  });
  const projDigest = review(project, projProposal.id).digest;
  knowledge.approveKnowledge("bridge", {
    project,
    proposalId: projProposal.id,
    digest: projDigest,
    scope: { kind: "project" },
  });

  // Role-scoped knowledge for a different post (maker). Steve is lead — must not see it.
  membership.join("bridge", {
    employee: "maker1",
    role: "maker",
    session: "sess-maker1",
    name: "Maker One",
    read: ["room"],
    publish: ["room"],
  });
  const roleProposal = knowledge.proposeKnowledge(project, {
    session: "sess-maker1",
    page: "闲鱼手册",
    text: "ROLE-MAKER-SECRET-SHOULD-NOT-LEAK",
    source: "raw/source.md#L2-L3",
    scope: { kind: "role", role: "maker" },
  });
  const roleDigest = review(project, roleProposal.id).digest;
  knowledge.approveKnowledge("bridge", {
    project,
    proposalId: roleProposal.id,
    digest: roleDigest,
    scope: { kind: "role", role: "maker" },
  });

  const readRes = await gatewayCall(
    baseUrl,
    { v: 1, id: "2", op: "knowledge.read" },
    { authorization: "Bearer " + token },
  );
  expect(readRes.json.ok).toBe(true);
  const recallBlob = JSON.stringify(readRes.json.data.recall ?? {});
  expect(recallBlob).toContain("只读制度-PROJECT-VISIBLE");
  expect(recallBlob).not.toContain("ROLE-MAKER-SECRET-SHOULD-NOT-LEAK");

  // Other project knowledge is not visible through this gateway / credential.
  const otherDir = tempDir("nb21-know-other-");
  const otherBoard = makeV11(otherDir, "other");
  const otherRegistryFile = pathJoin(otherDir, "projects.json");
  const otherKnowRoot = pathJoin(otherDir, "knowledge");
  mkdirSync(pathJoin(otherKnowRoot, "raw"), { recursive: true });
  mkdirSync(pathJoin(otherKnowRoot, "wiki"), { recursive: true });
  writeFileSync(pathJoin(otherKnowRoot, "raw", "source.md"), "# 需求\n一行内容\n第二行\n");
  writeFileSync(
    otherRegistryFile,
    JSON.stringify({
      projects: [
        {
          id: "other",
          directories: [pathJoin(otherDir, "desk")],
          knowledge: { provider: "karpathy-wiki", root: otherKnowRoot },
        },
      ],
    }),
  );
  mkdirSync(pathJoin(otherDir, "desk"), { recursive: true });
  const otherProject = projectById("other", otherRegistryFile);
  const otherMs = new Membership(otherBoard.board, "studio", "bridge");
  const otherKh = new KnowledgeHandover(otherBoard.board, otherMs, { stateDir: otherProject.stateDir });
  const otherProp = otherKh.proposeKnowledge(otherProject, {
    session: "bridge",
    page: "外项目机密",
    text: "OTHER-PROJECT-SECRET",
    source: "raw/source.md#L2-L3",
    scope: { kind: "project" },
  });
  otherKh.approveKnowledge("bridge", {
    project: otherProject,
    proposalId: otherProp.id,
    digest: review(otherProject, otherProp.id).digest,
    scope: { kind: "project" },
  });
  expect(recallBlob).not.toContain("OTHER-PROJECT-SECRET");
  const otherGw = await startGateway({
    board: otherBoard.board,
    knowledge: otherKh,
    knowledgeProject: otherProject,
  });
  const crossKnow = await gatewayCall(
    otherGw.baseUrl,
    { v: 1, id: "cross-k", op: "knowledge.read" },
    { authorization: "Bearer " + token },
  );
  expect(crossKnow.json.ok).toBe(false);

  const propose = await gatewayCall(
    baseUrl,
    {
      v: 1,
      id: "3",
      op: "knowledge.propose",
      page: "建议",
      text: "一条建议",
      source: "raw/source.md#L2-L3",
      scope: "project",
    },
    { authorization: "Bearer " + token },
  );
  expect(propose.json.ok).toBe(true);
  expect(propose.json.data.proposal.status).toBe("pending");
  // not auto-approved: wiki page should not exist yet
  expect(existsSync(pathJoin(knowledgeRoot, "wiki", "建议.md"))).toBe(false);
});
test("11 rate limit 429 and 64KiB frame limit", async () => {
  const dir = tempDir("nb21-rate-");
  const { board } = makeV11(dir);
  const { registry, baseUrl } = await startGateway({ board });
  await registry.registerExternalMember("bridge", { employee: "steve", labels: ["决策"] });
  const { token: invite } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
  });
  const joinRes = await gatewayCall(baseUrl, { v: 1, id: "1", op: "join", invite });
  const token = joinRes.json.data.token as string;
  let saw429 = false;
  for (let i = 0; i < 130; i++) {
    const res = await gatewayCall(
      baseUrl,
      { v: 1, id: String(i), op: "login" },
      { authorization: "Bearer " + token },
    );
    if (res.status === 429) {
      saw429 = true;
      break;
    }
  }
  expect(saw429).toBe(true);

  const huge = "x".repeat(65 * 1024);
  const big = await fetch(baseUrl + "/v1/client", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ v: 1, id: "big", op: "publish", topic: "room", type: "note", summary: huge, key: "big" }),
  });
  expect([400, 413].includes(big.status)).toBe(true);
});

test("12 no token or secret leakage in gateway logs and errors", async () => {
  const dir = tempDir("nb21-leak-");
  const { board } = makeV11(dir);
  const secretPath = pathJoin(dir, "hook.secret");
  const webhookSecret = "test-webhook-secret-value-32b!!!!";
  writeSecretFileStrict(secretPath, webhookSecret);
  const { registry, baseUrl, logs } = await startGateway({
    board,
    allowLoopbackWebhook: true,
    fetchImpl: async () => new Response("ok", { status: 200 }),
  });
  await registry.registerExternalMember(
    "bridge",
    {
      employee: "steve",
      labels: ["决策"],
      read: ["room"],
      publish: ["room"],
      webhookUrl: "https://127.0.0.1:9/hook",
      webhookSecretRef: "file:" + secretPath,
    },
    { allowLoopbackWebhook: true },
  );
  const { token: invite } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
    read: ["room"],
    publish: ["room"],
  });
  const joinRes = await gatewayCall(baseUrl, { v: 1, id: "1", op: "join", invite });
  const token = joinRes.json.data.token as string;
  await gatewayCall(baseUrl, { v: 1, id: "2", op: "login" }, { authorization: "Bearer " + token });
  await gatewayCall(
    baseUrl,
    {
      v: 1,
      id: "3",
      op: "publish",
      topic: "room",
      type: "note",
      summary: "leak-check",
      key: "leak-1",
    },
    { authorization: "Bearer " + token },
  );

  const logBlob = JSON.stringify(logs) + JSON.stringify(joinRes.json.error ?? {});
  expect(logBlob.includes(token)).toBe(false);
  expect(logBlob.includes(invite)).toBe(false);
  expect(logBlob.includes(webhookSecret)).toBe(false);
  expect(logBlob.toLowerCase()).not.toContain("authorization");

  const boardBlob =
    JSON.stringify(board.history()) +
    JSON.stringify(board.audit());
  expect(boardBlob.includes(token)).toBe(false);
  expect(boardBlob.includes(invite)).toBe(false);
  expect(boardBlob.includes(webhookSecret)).toBe(false);

  const socketPath = pathJoin(dir, "host.sock");
  const membership = new Membership(board, "studio", "bridge");
  const host = new ClientHost({ board, membership, registry, socketPath });
  await host.start();
  closers.push(() => host.close());
  const credFile = pathJoin(dir, "cred.secret");
  writeSecretFileStrict(credFile, token);
  const mvpRoot = resolve(import.meta.dir, "..");
  // Async spawn so the in-process ClientHost can accept the CLI connection.
  const cli = Bun.spawn(
    [
      "bun",
      mvpRoot + "/client.ts",
      "login",
      "--socket",
      socketPath,
      "--credential-file",
      credFile,
    ],
    { cwd: mvpRoot, stdout: "pipe", stderr: "pipe" },
  );
  const cliOut =
    (await new Response(cli.stdout).text()) + (await new Response(cli.stderr).text());
  const cliCode = await cli.exited;
  expect(cliCode).toBe(0);
  expect(cliOut.includes(token)).toBe(false);
  expect(cliOut.includes(invite)).toBe(false);
  expect(cliOut.includes(webhookSecret)).toBe(false);
});

test("13 v4 board: gateway refuses to start and creates no new files", async () => {
  const dir = tempDir("nb21-v4-");
  const { path, board } = makeV4(dir);
  expect(board.schemaVersion).toBe(4);
  board.close();
  const before = readdirSync(dir).sort();
  expect(before).toEqual(["board.sqlite"]);

  // Drive the real CLI against a pure v4 database (no migrate). Logs go outside the db dir.
  const mvpRoot = resolve(import.meta.dir, "..");
  const outLog = pathJoin(dir, "..", "gw-v4-or2.out");
  const errLog = pathJoin(dir, "..", "gw-v4-or2.err");
  const proc = Bun.spawnSync({
    cmd: [
      "bun",
      mvpRoot + "/client-gateway.ts",
      "serve",
      "--db",
      path,
      "--project",
      "shop",
      "--org",
      "studio",
      "--host",
      "bridge",
      "--port",
      "0",
    ],
    cwd: mvpRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const combined = proc.stdout.toString("utf8") + proc.stderr.toString("utf8");
  writeFileSync(outLog, proc.stdout.toString("utf8"));
  writeFileSync(errLog, proc.stderr.toString("utf8"));
  expect(proc.exitCode).not.toBe(0);
  expect(combined).toMatch(/SCHEMA_UPGRADE_REQUIRED/);
  expect(combined).toMatch(/current v4/);

  const after = readdirSync(dir).sort();
  expect(after).toEqual(before);
});

test("14 socket path regression still works for #5 host", async () => {
  const dir = tempDir("nb21-socket-");
  const path = pathJoin(dir, "board.sqlite");
  const init = new Board(path, "shop");
  init.close();
  Board.migrate(path, { to: 9 });
  const board = new Board(path, "shop");
  setupOrg(board);
  const membership = new Membership(board, "studio", "bridge");
  const registry = new ClientRegistry(board, membership);
  const socketPath = pathJoin(dir, "host.sock");
  const host = new ClientHost({ board, membership, registry, socketPath });
  await host.start();
  closers.push(() => host.close());
  const { token: invite } = registry.createInvite("bridge", {
    employee: "spark",
    role: "maker",
    name: "Spark",
  });
  const client = new BlackboardClient({ socketPath });
  const inviteFile = pathJoin(dir, "invite.secret");
  const credFile = pathJoin(dir, "cred.secret");
  writeSecretFileStrict(inviteFile, invite);
  const joined = await client.joinFromInviteFile(inviteFile, credFile);
  expect(joined.member.employee).toBe("spark");
  const authed = new BlackboardClient({ socketPath, credentialFile: credFile });
  const login = await authed.login();
  expect(login.employee).toBe("spark");
});


test("15 OR1: revokeMember then publish does not increase webhook calls", async () => {
  const dir = tempDir("nb21-revoke-hook-");
  const { board } = makeV11(dir);
  const secretPath = pathJoin(dir, "hook.secret");
  writeSecretFileStrict(secretPath, "test-webhook-secret-value-32b!!!!");
  let calls = 0;
  const { gateway, registry, baseUrl } = await startGateway({
    board,
    allowLoopbackWebhook: true,
    fetchImpl: async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    },
  });
  await registry.registerExternalMember(
    "bridge",
    {
      employee: "steve",
      labels: ["决策"],
      read: ["room"],
      publish: ["room"],
      webhookUrl: "https://127.0.0.1:9/hook",
      webhookSecretRef: "file:" + secretPath,
    },
    { allowLoopbackWebhook: true },
  );
  const { token: invite } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
    read: ["room"],
    publish: ["room"],
  });
  const join = await gatewayCall(baseUrl, {
    v: CLIENT_PROTOCOL_VERSION,
    id: "j1",
    op: "join",
    invite,
  });
  expect(join.json.ok).toBe(true);

  board.publish("alice", { topic: "room", type: "note", summary: "before revoke" }, "pre-rev");
  await gateway.webhook.tick();
  expect(calls).toBeGreaterThanOrEqual(1);
  const afterJoinCalls = calls;

  registry.revokeMember("bridge", "steve");
  board.publish("alice", { topic: "room", type: "note", summary: "after revoke" }, "post-rev");
  await gateway.webhook.tick();
  await gateway.webhook.tick();
  expect(calls).toBe(afterJoinCalls);

  const cancelled = board.storeHandle().all<{ last_error: string | null; attempts: number }>(
    "SELECT last_error, attempts FROM client_webhook_outbox WHERE employee='steve' AND status='cancelled'",
  );
  expect(cancelled.some((r) => r.last_error === "revoked")).toBe(true);
  expect(cancelled.every((r) => r.attempts === 0)).toBe(true);
});

test("16 OR1: rotate keeps delivery; disable cancels; restore catch-up via read", async () => {
  const dir = tempDir("nb21-rotate-disable-");
  const { board } = makeV11(dir);
  const secretPath = pathJoin(dir, "hook.secret");
  writeSecretFileStrict(secretPath, "test-webhook-secret-value-32b!!!!");
  let calls = 0;
  const { gateway, registry, baseUrl } = await startGateway({
    board,
    allowLoopbackWebhook: true,
    fetchImpl: async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    },
  });
  await registry.registerExternalMember(
    "bridge",
    {
      employee: "steve",
      labels: ["决策"],
      read: ["room"],
      publish: ["room"],
      webhookUrl: "https://127.0.0.1:9/hook",
      webhookSecretRef: "file:" + secretPath,
    },
    { allowLoopbackWebhook: true },
  );
  const { token: invite } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
    read: ["room"],
    publish: ["room"],
  });
  const join = await gatewayCall(baseUrl, {
    v: CLIENT_PROTOCOL_VERSION,
    id: "j1",
    op: "join",
    invite,
  });
  expect(join.json.ok).toBe(true);
  const cursorAtJoin = (join.json.data.cursor ?? join.json.data.credential.cursorSeq) as number;

  board.publish("alice", { topic: "room", type: "note", summary: "pre-rotate" }, "pre-rot");
  await gateway.webhook.tick();
  const afterFirst = calls;
  expect(afterFirst).toBeGreaterThanOrEqual(1);

  const rotated = registry.rotateCredential("bridge", "steve");
  expect(rotated.credential.channel).toBe("network");
  expect(rotated.credential.revokedAt).toBeNull();
  board.publish("alice", { topic: "room", type: "note", summary: "post-rotate" }, "post-rot");
  await gateway.webhook.tick();
  expect(calls).toBeGreaterThan(afterFirst);
  const afterRotate = calls;

  board.publish("alice", { topic: "room", type: "note", summary: "while-disabled" }, "dis1");
  // Pause before tick so the new outbox row is cancelled at delivery time.
  board.control("steve", "paused");
  await gateway.webhook.tick();
  expect(calls).toBe(afterRotate);
  const cancelledDisabled = board.storeHandle().all<{ last_error: string | null; attempts: number }>(
    "SELECT last_error, attempts FROM client_webhook_outbox WHERE employee='steve' AND status='cancelled'",
  );
  expect(cancelledDisabled.some((r) => r.last_error === "disabled")).toBe(true);
  expect(cancelledDisabled.every((r) => r.attempts === 0)).toBe(true);

  // Restore: re-activate and ensure catch-up read from original cursor still sees events.
  board.control("steve", "active");
  // Network credential from rotate is still valid — delivery may resume.
  board.publish("alice", { topic: "room", type: "note", summary: "after-restore" }, "rest1");
  await gateway.webhook.tick();
  expect(calls).toBeGreaterThan(afterRotate);

  const auth = registry.authenticate(rotated.token);
  const caught = registry.readEvents(auth, { cursor: cursorAtJoin, limit: 50 });
  const summaries = caught.events.map((e) => e.fact.summary);
  expect(summaries).toContain("while-disabled");
  expect(summaries).toContain("after-restore");
  expect(summaries).toContain("post-rotate");
});

test("17 OR1: expired network credential cancels without retry bump", async () => {
  const dir = tempDir("nb21-expired-hook-");
  const { board } = makeV11(dir);
  const secretPath = pathJoin(dir, "hook.secret");
  writeSecretFileStrict(secretPath, "test-webhook-secret-value-32b!!!!");
  let calls = 0;
  const { gateway, registry, baseUrl } = await startGateway({
    board,
    allowLoopbackWebhook: true,
    networkCredentialTtlMs: 20,
    fetchImpl: async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    },
  });
  await registry.registerExternalMember(
    "bridge",
    {
      employee: "steve",
      labels: ["决策"],
      read: ["room"],
      publish: ["room"],
      webhookUrl: "https://127.0.0.1:9/hook",
      webhookSecretRef: "file:" + secretPath,
    },
    { allowLoopbackWebhook: true },
  );
  const { token: invite } = registry.createInvite("bridge", {
    employee: "steve",
    role: "lead",
    name: "Steve",
    read: ["room"],
    publish: ["room"],
  });
  const join = await gatewayCall(baseUrl, {
    v: CLIENT_PROTOCOL_VERSION,
    id: "j1",
    op: "join",
    invite,
  });
  expect(join.json.ok).toBe(true);
  await Bun.sleep(50);
  const before = calls;
  board.publish("alice", { topic: "room", type: "note", summary: "after-expiry" }, "exp1");
  await gateway.webhook.tick();
  expect(calls).toBe(before);
  const rows = board.storeHandle().all<{ status: string; attempts: number; last_error: string | null }>(
    "SELECT status, attempts, last_error FROM client_webhook_outbox WHERE employee='steve'",
  );
  const expired = rows.filter((r) => r.status === "cancelled" && r.last_error === "expired");
  expect(expired.length).toBeGreaterThanOrEqual(1);
  expect(expired.every((r) => r.attempts === 0)).toBe(true);
});

test("18 hex IPv4-mapped IPv6 blocked; DNS returning it rejects delivery URL", async () => {
  expect(ipv4MappedToV4("::ffff:7f00:1")).toBe("127.0.0.1");
  expect(isBlockedIp("::ffff:7f00:1")).toBe(true);
  expect(isBlockedIp("::ffff:0a00:1")).toBe(true); // 10.0.0.1
  expect(isBlockedIp("::ffff:0808:0808")).toBe(false); // 8.8.8.8

  await expect(
    assertSafeWebhookUrl("https://hook.example/path", {
      lookupImpl: async () => [{ address: "::ffff:7f00:1", family: 6 }],
    }),
  ).rejects.toThrow(/blocked/);
});

test("19 gateway host localhost binds 127.0.0.1 not ::1", async () => {
  const dir = tempDir("nb21-localhost-");
  const { board } = makeV11(dir);
  const membership = new Membership(board, "studio", "bridge");
  const registry = new ClientRegistry(board, membership);
  const gateway = new ClientGateway({
    board,
    membership,
    registry,
    host: "localhost",
    port: 0,
    manualWebhook: true,
  });
  const addr = await gateway.start();
  closers.push(() => gateway.close());
  expect(addr.host).toBe("127.0.0.1");
  const res = await fetch(`http://127.0.0.1:${addr.port}/v1/client`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ v: 1, id: "x", op: "login" }),
  });
  expect(res.status).toBeGreaterThanOrEqual(400);
});
