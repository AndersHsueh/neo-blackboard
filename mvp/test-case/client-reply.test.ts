import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { ClientRegistry } from "../src/client-auth";
import { ClientGateway } from "../src/client-gateway";
import { Membership } from "../src/neo/membership";
import * as notify from "../src/notify";
import { defaultTier } from "../src/notify";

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

async function setup(extraTopics: string[] = []) {
  const topics = ["room", ...extraTopics];
  const dir = mkdtempSync(join(tmpdir(), "nb33-reply-"));
  dirs.push(dir);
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
  const gateway = new ClientGateway({ board, membership, registry, port: 0, manualWebhook: true });
  const addr = await gateway.start();
  closers.push(() => gateway.close());
  board.register({ agent: "host", read: topics, publish: topics });
  board.register({ agent: "listener", read: ["room"], publish: ["room"] });
  for (const type of ["task", "discussion", "note", "result"]) {
    board.subscribe({ agent: "listener", name: "listen-" + type, all: [{ topic: "room", type }] });
  }

  async function call(body: Record<string, unknown>, token?: string) {
    const res = await fetch("http://127.0.0.1:" + addr.port + "/v1/client", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify({ v: 1, id: crypto.randomUUID(), ...body }),
    });
    return { status: res.status, json: (await res.json()) as any };
  }
  async function joinAs(employee: string, role: string, external: boolean) {
    if (external) {
      await registry.registerExternalMember("bridge", {
        employee,
        labels: ["决策"],
        read: topics,
        publish: topics,
      });
    }
    const { token } = registry.createInvite("bridge", {
      employee,
      role,
      name: employee,
      read: topics,
      publish: topics,
    });
    const joined = await call({ op: "join", invite: token });
    expect(joined.status).toBe(200);
    return joined.json.data.token as string;
  }
  const ext = await joinAs("steve", "manager", true);
  const internal = await joinAs("worker", "maker", false);
  const task = board.publish("host", { topic: "room", type: "task", summary: "做一个页面" }, "task-1");
  board.dispatch();
  return { board, call, ext, internal, task };
}

test("external member replies reject work and critical types and allow discussion", async () => {
  const { board, call, ext, task } = await setup();
  const before = board.history().length;
  for (const [i, type] of ["task", "result", "deliverable", "review", "goal.done"].entries()) {
    const res = await call({ op: "reply", parent: task.id, summary: "外部回复", key: "ext-w-" + i, type }, ext);
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe("FORBIDDEN");
    expect(res.json.error.message).toContain("reply_external_work_forbidden");
  }
  for (const [i, type] of ["approval", "urgent", "urgent.cost", "decision", "final"].entries()) {
    const res = await call({ op: "reply", parent: task.id, summary: "外部回复", key: "ext-c-" + i, type }, ext);
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe("FORBIDDEN");
    expect(res.json.error.message).toContain("reply_critical_forbidden");
  }
  expect(board.history().length).toBe(before);
  for (const [i, type] of ["discussion", "note"].entries()) {
    const res = await call({ op: "reply", parent: task.id, summary: "外部讨论 " + i, key: "ext-d-" + i, type }, ext);
    expect(res.status).toBe(200);
    expect(res.json.data.fact.type).toBe(type);
    expect(res.json.data.fact.parents).toEqual([task.id]);
  }
});

test("internal member replies allow discussion and work types but reject critical types", async () => {
  const { board, call, internal, task } = await setup();
  for (const [i, type] of ["discussion", "result", "deliverable", "review"].entries()) {
    const res = await call({ op: "reply", parent: task.id, summary: "内部回复 " + i, key: "in-" + i, type }, internal);
    expect(res.status).toBe(200);
    expect(res.json.data.fact.type).toBe(type);
    expect(res.json.data.fact.parents).toEqual([task.id]);
  }
  const before = board.history().length;
  const cases = [
    { type: "approval", summary: "同意" },
    { type: "urgent", summary: "紧急" },
    { type: "verification", summary: "终验" },
    { type: "goal.finish", summary: "goal SUCCEEDED" },
  ];
  for (const [i, c] of cases.entries()) {
    const res = await call({ op: "reply", parent: task.id, key: "in-c-" + i, ...c }, internal);
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe("FORBIDDEN");
    expect(res.json.error.message).toContain("reply_critical_forbidden");
  }
  expect(board.history().length).toBe(before);
});

test("legacy untyped replies to a task default to discussion, keep parents, and do not wake work", async () => {
  const { board, call, ext, internal, task } = await setup();
  const jobs = () =>
    board
      .storeHandle()
      .all<{ id: string; agent: string; dedup: string; inputs: string }>(
        "SELECT id,agent,dedup,inputs FROM jobs WHERE project=? ORDER BY rowid",
        "shop",
      );
  const jobsBefore = jobs();
  for (const [i, token] of [ext, internal].entries()) {
    const request = { op: "reply", parent: task.id, summary: "收到，补充说明 " + i, key: "legacy-" + i };
    const res = await call(request, token);
    expect(res.status).toBe(200);
    const fact = res.json.data.fact;
    expect(fact.type).toBe("discussion");
    expect(fact.parents).toEqual([task.id]);
    expect(fact.workflow).toBe(task.workflow);
    expect(defaultTier(fact)).toBe("discussion");

    const replay = await call(request, token);
    expect(replay.status).toBe(200);
    expect(replay.json.data.fact.id).toBe(fact.id);

    board.dispatch();
    const replyJobs = jobs().filter((j) => j.inputs.includes(fact.id));
    expect(replyJobs.filter((j) => !j.dedup.startsWith("digest:"))).toEqual([]);
  }
  expect(board.history().filter((f) => f.type === "task").map((f) => f.id)).toEqual([task.id]);
  const beforeIds = new Set(jobsBefore.map((j) => j.id));
  expect(jobs().filter((j) => !beforeIds.has(j.id) && !j.dedup.startsWith("digest:"))).toEqual([]);
});

test("non-room replies are permitted by type and discussion replies use discussion digests", async () => {
  const topic = "delivery";
  const { board, call, ext, internal } = await setup([topic]);
  for (const [agent, type] of [
    ["task-listener", "task"],
    ["discussion-listener", "discussion"],
    ["note-listener", "note"],
  ] as const) {
    board.register({ agent, read: [topic], publish: [topic] });
    board.subscribe({ agent, name: "listen-" + type, all: [{ topic, type }] });
  }
  const task = board.publish("host", { topic, type: "task", summary: "交付一个页面" }, "delivery-task");
  board.dispatch();
  const jobsFor = (id: string) =>
    board
      .storeHandle()
      .all<{ agent: string; dedup: string; inputs: string }>(
        "SELECT agent,dedup,inputs FROM jobs WHERE project=? ORDER BY rowid",
        "shop",
      )
      .filter((j) => j.inputs.includes(id));

  const allowed: { token: string; type?: string; expected: string }[] = [
    { token: ext, expected: "discussion" },
    { token: ext, type: "discussion", expected: "discussion" },
    { token: ext, type: "note", expected: "note" },
    { token: internal, expected: "discussion" },
    { token: internal, type: "result", expected: "result" },
  ];
  for (const [i, c] of allowed.entries()) {
    const res = await call(
      {
        op: "reply",
        parent: task.id,
        summary: "非 room 主题的回复 " + i,
        key: "delivery-ok-" + i,
        ...(c.type !== undefined ? { type: c.type } : {}),
      },
      c.token,
    );
    expect(res.status).toBe(200);
    const fact = res.json.data.fact;
    expect(fact.topic).toBe(topic);
    expect(fact.type).toBe(c.expected);
    expect(fact.parents).toEqual([task.id]);
    board.dispatch();
    const jobs = jobsFor(fact.id);
    if (c.expected === "result") {
      expect(jobs).toEqual([]);
    } else {
      expect(defaultTier(fact)).toBe("discussion");
      expect(jobs.some((j) => j.dedup === "event:" + fact.id)).toBe(false);
      expect(jobs.map((j) => j.agent)).toEqual([c.expected + "-listener"]);
      expect(jobs[0]!.dedup.startsWith("digest:" + c.expected + "-listener:")).toBe(true);
    }
  }

  const before = board.history().length;
  for (const [i, type] of ["task", "result", "goal.progress"].entries()) {
    const res = await call(
      { op: "reply", parent: task.id, summary: "外部工作回复", key: "delivery-work-" + i, type },
      ext,
    );
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe("FORBIDDEN");
    expect(res.json.error.message).toContain("reply_external_work_forbidden");
  }
  for (const [i, c] of [
    { type: "approval", summary: "同意" },
    { type: "decision", summary: "决定" },
    { type: "goal.finish", summary: "goal SUCCEEDED" },
  ].entries()) {
    for (const [j, token] of [internal, ext].entries()) {
      const res = await call(
        { op: "reply", parent: task.id, key: "delivery-critical-" + i + "-" + j, ...c },
        token,
      );
      expect(res.status).toBe(403);
      expect(res.json.error.code).toBe("FORBIDDEN");
      expect(res.json.error.message).toContain("reply_critical_forbidden");
    }
  }
  expect(board.history().length).toBe(before);
  expect(board.history().filter((f) => f.topic === topic && f.type === "task").map((f) => f.id)).toEqual([
    task.id,
  ]);
});

test("non-room reply still requires publish permission for that topic", async () => {
  const { board, call, ext } = await setup();
  const parent = board.publish(
    "host",
    { topic: "room", type: "task", summary: "room task" },
    "permission-parent",
  );
  const res = await call(
    { op: "reply", parent: parent.id, topic: "delivery", summary: "没有权限", key: "no-permission" },
    ext,
  );
  expect(res.status).toBe(403);
  expect(res.json.error.code).toBe("FORBIDDEN");
  expect(res.json.error.message).toContain("cannot publish topic delivery");
});

test("non-room discussion replies use digests while work, critical and top-level tiers stay unchanged", async () => {
  const { board, call, ext, internal } = await setup(["delivery"]);
  const types = ["discussion", "note", "result", "deliverable", "decision", "goal.finish"];
  for (const topic of ["room", "delivery"]) {
    for (const type of types) {
      const agent = topic + "-" + type.replace(".", "-");
      board.register({ agent, read: [topic], publish: [topic] });
      board.subscribe({ agent, name: "listen", all: [{ topic, type }] });
    }
  }
  const jobsFor = (id: string) =>
    board
      .storeHandle()
      .all<{ agent: string; dedup: string; inputs: string }>(
        "SELECT agent,dedup,inputs FROM jobs WHERE project=? ORDER BY rowid",
        "shop",
      )
      .filter((j) => j.agent !== "listener" && (JSON.parse(j.inputs) as string[]).includes(id))
      .map((j) => j.dedup);

  let n = 0;
  for (const topic of ["delivery", "room"]) {
    const prefix = topic + ":";
    const root = board.publish("host", { topic, type: "task", summary: prefix + "任务" }, "tier-root-" + topic);
    board.dispatch();

    for (const [token, type] of [[ext, undefined], [ext, "discussion"], [ext, "note"], [internal, "note"]] as const) {
      const summary = prefix + "讨论内容 " + ++n;
      const res = await call(
        { op: "reply", parent: root.id, summary, key: "tier-" + n, ...(type ? { type } : {}) },
        token,
      );
      expect(res.status).toBe(200);
      const fact = res.json.data.fact;
      board.dispatch();
      expect(defaultTier(fact)).toBe("discussion");
      const jobs = jobsFor(fact.id);
      expect(jobs).not.toContain("event:" + fact.id);
      expect(jobs.length).toBeGreaterThan(0);
      expect(jobs.every((j) => j.startsWith("digest:"))).toBe(true);

      const duplicate = await call(
        { op: "reply", parent: root.id, summary, key: "tier-" + ++n, ...(type ? { type } : {}) },
        token,
      );
      expect(duplicate.status).toBe(200);
      board.dispatch();
      const duplicateId = duplicate.json.data.fact.id;
      expect(jobsFor(duplicateId)).toEqual([]);
      expect(
        board.storeHandle().one(
          "SELECT 1 FROM audit_log WHERE project=? AND action='suppress' AND ref=? AND detail='duplicate'",
          "shop",
          duplicateId,
        ),
      ).not.toBeNull();
    }

    for (const type of ["result", "deliverable"]) {
      const res = await call(
        { op: "reply", parent: root.id, summary: prefix + type, key: "tier-" + ++n, type },
        internal,
      );
      expect(res.status).toBe(200);
      board.dispatch();
      expect(defaultTier(res.json.data.fact)).toBe("work");
      expect(jobsFor(res.json.data.fact.id)).toEqual(["event:" + res.json.data.fact.id]);
    }

    for (const type of ["discussion", "note"]) {
      const top = board.publish("host", { topic, type, summary: prefix + "顶层 " + ++n }, "tier-" + n);
      board.dispatch();
      expect(top.parents).toEqual([]);
      if (topic === "room") {
        expect(defaultTier(top)).toBe("discussion");
        expect(jobsFor(top.id)[0]?.startsWith("digest:")).toBe(true);
      } else {
        expect(defaultTier(top)).toBe("work");
        expect(jobsFor(top.id)).toEqual(["event:" + top.id]);
      }
    }

    for (const [type, summary] of [
      ["decision", "决定 " + ++n],
      ["goal.finish", "goal " + n + " SUCCEEDED"],
    ]) {
      const critical = board.reply("host", root.id, { topic, type: type!, summary: summary! }, "tier-" + ++n);
      board.dispatch();
      expect(defaultTier(critical)).toBe("critical");
      expect(jobsFor(critical.id)).toEqual(["critical:" + critical.id]);
    }

    const goal = board.reply("host", root.id, { topic, type: "goal.progress", summary: "进行中 " + ++n }, "tier-" + n);
    expect(defaultTier(goal)).toBe("work");
  }

  const root = board.publish("host", { topic: "delivery", type: "task", summary: "自定义分级" }, "custom-root");
  board.dispatch();
  notify.configure(board.storeHandle(), { classify: () => "work" });
  const custom = await call({ op: "reply", parent: root.id, summary: "自定义仍然优先", key: "custom-reply" }, ext);
  expect(custom.status).toBe(200);
  board.dispatch();
  expect(jobsFor(custom.json.data.fact.id)).toEqual(["event:" + custom.json.data.fact.id]);
});
