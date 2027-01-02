import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { ClientRegistry } from "../src/client-auth";
import { ClientGateway } from "../src/client-gateway";
import { Membership } from "../src/neo/membership";
import { Recruitment } from "../src/recruitment";
import { CLIENT_PROTOCOL_VERSION } from "../src/client-protocol";

const dirs: string[] = [];
const closers: (() => unknown)[] = [];
afterEach(async () => {
  while (closers.length) {
    try {
      await closers.pop()!();
    } catch {}
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir() {
  const d = mkdtempSync(join(tmpdir(), "nb33-g3-"));
  dirs.push(d);
  return d;
}

async function call(baseUrl: string, body: Record<string, unknown>, token?: string) {
  const res = await fetch(baseUrl + "/v1/client", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function setup() {
  const dir = tempDir();
  const path = join(dir, "board.sqlite");
  const init = new Board(path, "shop");
  init.close();
  Board.migrate(path, { to: 11 });
  const board = new Board(path, "shop");
  closers.push(() => board.close());
  board.contracts.createOrganization({
    v: 2,
    project: "shop",
    org: "studio",
    by: "bridge",
    roles: { manager: ["dispatch", "submit"], maker: ["submit"] },
  });
  const membership = new Membership(board, "studio", "bridge");
  const registry = new ClientRegistry(board, membership);
  const rec = new Recruitment(board, membership);
  rec.configurePolicy("bridge", {
    maxHeadcount: 8,
    autoApproveBudgetMicroUSD: 1_000_000,
    offerTtlMs: 60_000,
    authorizedPosters: [],
  });
  const gateway = new ClientGateway({ board, membership, registry, port: 0, manualWebhook: true });
  const addr = await gateway.start();
  closers.push(() => gateway.close());
  const baseUrl = "http://127.0.0.1:" + addr.port;

  async function joinAs(employee: string, role: string, external: boolean) {
    if (external) {
      await registry.registerExternalMember("bridge", {
        employee,
        labels: ["决策"],
        read: ["room"],
        publish: ["room"],
      });
    }
    const { token } = registry.createInvite("bridge", {
      employee,
      role,
      name: employee,
      read: ["room"],
      publish: ["room"],
    });
    const joined = await call(baseUrl, { v: CLIENT_PROTOCOL_VERSION, id: "j-" + employee, op: "join", invite: token });
    expect(joined.status).toBe(200);
    return joined.json.data.token as string;
  }
  return { board, membership, registry, rec, baseUrl, joinAs };
}

const demand = (key: string) => ({
  demandKey: key,
  demandRole: "maker",
  responsibilities: "实现 hello world 页面",
  capabilitiesRequired: ["typescript"],
  workload: 1,
  budgetMicroUSD: 1000,
  acceptanceCriteria: "页面可访问",
});

test("G3: authorized external manager can post, staff, offer and list recruitment over /v1/client", async () => {
  const { baseUrl, joinAs, rec } = await setup();
  const mgr = await joinAs("steve", "manager", true);

  const post = await call(baseUrl, { v: 1, id: "p1", op: "recruit.post", ...demand("d-post") }, mgr);
  expect(post.status).toBe(200);
  expect(post.json.ok).toBe(true);
  expect(post.json.data.posting.postedBy).toBe("steve");
  expect(post.json.data.created).toBe(true);

  const again = await call(baseUrl, { v: 1, id: "p2", op: "recruit.post", ...demand("d-post") }, mgr);
  expect(again.status).toBe(200);
  expect(again.json.data.created).toBe(false);
  expect(again.json.data.posting.id).toBe(post.json.data.posting.id);

  const offer = await call(
    baseUrl,
    { v: 1, id: "o1", op: "recruit.offer", postingId: post.json.data.posting.id },
    mgr,
  );
  expect(offer.status).toBe(200);
  expect(typeof offer.json.data.matched).toBe("boolean");

  const staff = await call(baseUrl, { v: 1, id: "s1", op: "recruit.staff", ...demand("d-staff") }, mgr);
  expect(staff.status).toBe(200);
  expect(staff.json.data.posting.demandKey).toBe("d-staff");

  const staffSpawn = await call(
    baseUrl,
    {
      v: 1,
      id: "s2",
      op: "recruit.staff",
      ...demand("d-spawn"),
      spawn: { employee: "maker-new", read: ["room"], publish: ["room"] },
    },
    mgr,
  );
  expect(staffSpawn.status).toBe(200);
  expect(["filled", "spawning", "offered", "pending_approval", "open"]).toContain(staffSpawn.json.data.outcome);

  const list = await call(baseUrl, { v: 1, id: "l1", op: "recruit.list" }, mgr);
  expect(list.status).toBe(200);
  const keys = list.json.data.postings.map((p: any) => p.posting.demandKey).sort();
  expect(keys).toEqual(["d-post", "d-spawn", "d-staff"]);
  expect(rec.listPostings()).toHaveLength(3);
});

test("G3: external member without recruitment authority is rejected for every recruitment op", async () => {
  const { baseUrl, joinAs, rec } = await setup();
  const maker = await joinAs("maker1", "maker", true);
  const before = rec.listPostings().length;
  for (const body of [
    { op: "recruit.post", ...demand("x-post") },
    { op: "recruit.staff", ...demand("x-staff") },
    { op: "recruit.offer", postingId: "nope" },
    { op: "recruit.list" },
  ]) {
    const res = await call(baseUrl, { v: 1, id: "u-" + body.op, ...body }, maker);
    expect(res.status).toBe(403);
    expect(res.json.ok).toBe(false);
    expect(res.json.error.code).toBe("FORBIDDEN");
  }
  expect(rec.listPostings().length).toBe(before);

  const mgr = await joinAs("steve", "manager", true);
  const ident = await call(
    baseUrl,
    { v: 1, id: "ident", op: "recruit.post", ...demand("x-ident"), employee: "bridge" },
    maker,
  );
  expect(ident.json.error.code).toBe("FORBIDDEN");
  const identMgr = await call(
    baseUrl,
    { v: 1, id: "ident2", op: "recruit.post", ...demand("x-ident2"), role: "manager" },
    mgr,
  );
  expect(identMgr.json.error.code).toBe("FORBIDDEN");
  expect(rec.listPostings().length).toBe(before);
});

test("G3: approval over the network interface is rejected and pending approval stays pending", async () => {
  const { baseUrl, joinAs, rec } = await setup();
  rec.configurePolicy("bridge", {
    maxHeadcount: 8,
    autoApproveBudgetMicroUSD: 0,
    offerTtlMs: 60_000,
    authorizedPosters: [],
  });
  const mgr = await joinAs("steve", "manager", true);
  const staff = await call(
    baseUrl,
    { v: 1, id: "s1", op: "recruit.staff", ...demand("d-approve"), spawn: { employee: "maker-pending" } },
    mgr,
  );
  expect(staff.status).toBe(200);
  expect(staff.json.data.posting.status).toBe("pending_approval");
  const postingId = staff.json.data.posting.id as string;

  for (const op of ["recruit.approve", "recruit.decide", "recruit.reject", "recruit.approval"]) {
    const res = await call(baseUrl, { v: 1, id: "a-" + op, op, postingId, decision: "approve" }, mgr);
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe("FORBIDDEN");
  }
  const withDecision = await call(
    baseUrl,
    { v: 1, id: "a-staff", op: "recruit.staff", ...demand("d-approve"), decision: "approve" },
    mgr,
  );
  expect(withDecision.json.ok).toBe(false);
  expect(rec.listPostings().find((p) => p.id === postingId)!.status).toBe("pending_approval");

  // Local host operator approval still works through #4.
  rec.decideApproval("operator", postingId, "approve");
  expect(rec.listPostings().find((p) => p.id === postingId)!.status).not.toBe("pending_approval");
});

test("G3: manager staff then offer puts a spawned employee on duty without respond", async () => {
  const { baseUrl, joinAs, board } = await setup();
  const mgr = await joinAs("steve", "manager", true);

  const staff = await call(
    baseUrl,
    {
      v: 1,
      id: "staff-hw",
      op: "recruit.staff",
      ...demand("hello-world"),
      spawn: { employee: "maker1", read: ["room"], publish: ["room"] },
    },
    mgr,
  );
  expect(staff.status).toBe(200);
  expect(staff.json.data.outcome).toBe("filled");
  expect(staff.json.data.spawned).toBe(true);
  expect(staff.json.data.posting.assignedAgent).toBe("maker1");

  const post = await call(baseUrl, { v: 1, id: "post-2", op: "recruit.post", ...demand("hello-world-2") }, mgr);
  expect(post.status).toBe(200);
  const offer = await call(
    baseUrl,
    { v: 1, id: "offer-2", op: "recruit.offer", postingId: post.json.data.posting.id },
    mgr,
  );
  expect(offer.status).toBe(200);
  expect(offer.json.data.matched).toBe(true);
  expect(offer.json.data.offer.agent).toBe("maker1");
  expect(offer.json.data.offer.status).toBe("accepted");
  expect(offer.json.data.posting.status).toBe("filled");
  expect(offer.json.data.posting.assignedAgent).toBe("maker1");

  const audit = board
    .storeHandle()
    .all<{ action: string; agent: string; ref: string }>(
      "SELECT action,agent,ref FROM audit_log WHERE project=? AND action='recruitment.auto_accept'",
      "shop",
    );
  expect(audit).toEqual([
    { action: "recruitment.auto_accept", agent: "bridge", ref: post.json.data.posting.id },
  ]);

  const listed = await call(
    baseUrl,
    { v: 1, id: "list-2", op: "recruit.list", postingId: post.json.data.posting.id },
    mgr,
  );
  expect(listed.json.data.postings[0].posting.status).toBe("filled");
  expect(listed.json.data.postings[0].applications[0].status).toBe("accepted");
});
