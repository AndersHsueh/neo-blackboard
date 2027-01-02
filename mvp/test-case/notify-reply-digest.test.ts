import { afterEach, expect, test } from "bun:test";
import { Board } from "../src/board";
import * as notify from "../src/notify";
import type { Result } from "../src/types";

const boards: Board[] = [];
afterEach(() => {
  while (boards.length) boards.pop()!.close();
});

function setup(delay = 0) {
  let now = Date.now();
  const board = new Board(":memory:", "p", {
    notify: { digestDelayMs: delay, now: () => now },
  });
  boards.push(board);
  for (const agent of ["host", "worker", "listener", "other-listener"])
    board.register({ agent, read: ["room", "delivery"], publish: ["room", "delivery"] });
  board.subscribe({ agent: "worker", name: "tasks", all: [{ topic: "delivery", type: "task" }] });
  for (const topic of ["room", "delivery"]) {
    for (const type of ["discussion", "note", "result", "deliverable"]) {
      board.subscribe({
        agent: "listener",
        name: topic + "-" + type,
        all: [{ topic, type, from: "worker" }],
      });
      board.subscribe({
        agent: "other-listener",
        name: topic + "-" + type,
        all: [{ topic, type, from: "host" }],
      });
    }
  }
  const jobsFor = (id: string) =>
    board
      .storeHandle()
      .all<{ agent: string; dedup: string; inputs: string }>(
        "SELECT agent,dedup,inputs FROM jobs WHERE project='p' ORDER BY rowid",
      )
      .filter((j) => (JSON.parse(j.inputs) as string[]).includes(id));
  const advance = (ms: number) => {
    now += ms;
    board.dispatch();
  };
  return { board, jobsFor, advance };
}

test("agent finishing a task on a non-room topic delivers discussion as digest and work as work", () => {
  const { board, jobsFor } = setup();
  const outputs: Result[] = [
    { topic: "delivery", type: "discussion", summary: "我补充一下思路" },
    { topic: "delivery", type: "note", summary: "附带一条说明" },
    { topic: "delivery", type: "result", summary: "任务结果" },
    { topic: "delivery", type: "deliverable", summary: "交付文件" },
  ];
  for (const [i, output] of outputs.entries()) {
    const task = board.publish(
      "host",
      { topic: "delivery", type: "task", summary: "任务 " + i },
      "task-" + i,
      undefined,
      "g",
    );
    board.dispatch();
    // Deliver notifications already queued for other agents separately; worker only receives tasks.
    const job = board.claim("worker");
    expect(job).not.toBeNull();
    expect(job!.inputs[0]!.id).toBe(task.id);
    expect(board.complete(job!, output)).toBeTrue();

    const stored = board
      .storeHandle()
      .one<{ fact: string; request: string }>(
        "SELECT fact,request FROM events WHERE project='p' AND request=?",
        "job:" + job!.id,
      )!;
    expect(stored).not.toBeNull();
    const fact = JSON.parse(stored.fact);
    expect(fact.author).toBe("worker");
    expect(fact.topic).toBe("delivery");
    expect(fact.type).toBe(output.type);
    expect(fact.parents).toEqual([task.id]);
    expect(fact.goal).toBe("g");

    board.dispatch();
    const jobs = jobsFor(fact.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.agent).toBe("listener");
    if (output.type === "discussion" || output.type === "note") {
      expect(jobs[0]!.dedup).not.toBe("event:" + fact.id);
      expect(jobs[0]!.dedup.startsWith("digest:listener:")).toBe(true);
    } else {
      expect(jobs[0]!.dedup).toBe("event:" + fact.id);
    }
  }
});

for (const topic of ["delivery", "room"]) {
  test("ending a goal drops delayed discussion on " + topic + " and preserves other pending notifications", () => {
    const { board, jobsFor, advance } = setup(60_000);
    const s = board.storeHandle();
    const root = board.publish("host", { topic, type: "task", summary: "结束的目标" }, "root", undefined, "g");
    const other = board.publish(
      "host",
      { topic, type: "task", summary: "另一个目标" },
      "other",
      undefined,
      "other-goal",
    );
    const ended = board.reply(
      "worker",
      root.id,
      { topic, type: "discussion", summary: "这个讨论不应再发出" },
      "ended",
    );
    const endedNote = board.reply(
      "worker",
      root.id,
      { topic, type: "note", summary: "这条说明也不应再发出" },
      "ended-note",
    );
    const hostReply = board.reply(
      "host",
      root.id,
      { topic, type: "discussion", summary: "主持人的最终说明" },
      "host-reply",
    );
    const kept = board.reply(
      "worker",
      other.id,
      { topic, type: "discussion", summary: "其他目标的讨论" },
      "kept",
    );
    board.dispatch();
    const pending = () => notify.buffered(s).map((r) => r.event);
    for (const f of [ended, endedNote, hostReply, kept]) {
      expect(pending()).toContain(f.id);
      expect(jobsFor(f.id)).toEqual([]);
    }

    board.closeDiscussion("g", "host");
    expect(pending()).not.toContain(ended.id);
    expect(pending()).not.toContain(endedNote.id);
    expect(pending()).toContain(hostReply.id);
    expect(pending()).toContain(kept.id);
    for (const f of [ended, endedNote]) {
      expect(
        s.one(
          "SELECT 1 FROM audit_log WHERE project='p' AND action='suppress' AND agent='listener' AND ref=? AND detail='goal_ended'",
          f.id,
        ),
      ).not.toBeNull();
      expect(board.history().some((x) => x.id === f.id)).toBeTrue();
    }

    advance(60_001);
    expect(jobsFor(ended.id)).toEqual([]);
    expect(jobsFor(endedNote.id)).toEqual([]);
    expect(jobsFor(hostReply.id).map((j) => j.dedup.split(":")[0])).toEqual(["digest"]);
    expect(jobsFor(kept.id).map((j) => j.dedup.split(":")[0])).toEqual(["digest"]);
    expect(pending()).toEqual([]);
  });
}

for (const topic of ["delivery", "room"]) {
  test("ending a goal cancels ready digest jobs on " + topic + " but keeps running digests", () => {
    const board = new Board(":memory:", "p", { notify: { digestDelayMs: 0 } });
    boards.push(board);
    const s = board.storeHandle();
    for (const agent of ["host", "worker", "ready-agent", "running-agent", "work-agent"])
      board.register({ agent, read: ["room", "delivery"], publish: ["room", "delivery"] });
    for (const agent of ["ready-agent", "running-agent"])
      board.subscribe({ agent, name: "discussion", all: [{ topic, type: "discussion", from: "worker" }] });
    board.subscribe({ agent: "work-agent", name: "task", all: [{ topic, type: "task" }] });
    board.subscribe({ agent: "work-agent", name: "result", all: [{ topic, type: "result" }] });

    const root = board.publish("host", { topic, type: "task", summary: "目标任务" }, "root", undefined, "g");
    const other = board.publish(
      "host",
      { topic, type: "task", summary: "其他目标" },
      "other",
      undefined,
      "other-goal",
    );
    const discussion = board.reply(
      "worker",
      root.id,
      { topic, type: "discussion", summary: "目标结束前的讨论" },
      "discussion",
    );
    const result = board.reply(
      "worker",
      root.id,
      { topic, type: "result", summary: "目标结果" },
      "result",
    );
    const otherDiscussion = board.reply(
      "worker",
      other.id,
      { topic, type: "discussion", summary: "其他目标的讨论" },
      "other-discussion",
    );
    board.dispatch();

    const jobFor = (agent: string, event: string) => {
      const jobs = s.all<{
        id: string;
        state: string;
        dedup: string;
        inputs: string;
        reason: string | null;
        token: string | null;
      }>("SELECT id,state,dedup,inputs,reason,token FROM jobs WHERE project='p' AND agent=?", agent);
      const matches = jobs.filter((j) => (JSON.parse(j.inputs) as string[]).includes(event));
      expect(matches).toHaveLength(1);
      return matches[0]!;
    };

    const claimed = board.claim("running-agent");
    expect(claimed).not.toBeNull();
    expect(claimed!.inputs[0]!.id).toBe(discussion.id);

    const ready = jobFor("ready-agent", discussion.id);
    const running = jobFor("running-agent", discussion.id);
    expect(ready.dedup.startsWith("digest:")).toBe(true);
    expect(ready.state).toBe("ready");
    expect(running.dedup.startsWith("digest:")).toBe(true);
    expect(running.state).toBe("running");
    const workRoot = jobFor("work-agent", root.id);
    const workResult = jobFor("work-agent", result.id);
    expect(workRoot.dedup).toBe("event:" + root.id);
    expect(workResult.dedup).toBe("event:" + result.id);

    const count = board.closeDiscussion("g", "host");

    expect(jobFor("ready-agent", discussion.id).state).toBe("cancelled");
    expect(jobFor("ready-agent", discussion.id).reason).toBe("goal ended");
    expect(
      s.all(
        "SELECT agent,ref,detail FROM audit_log WHERE project='p' AND action='suppress' AND ref=? AND detail='goal_ended'",
        ready.id,
      ),
    ).toEqual([{ agent: "ready-agent", ref: ready.id, detail: "goal_ended" }]);

    expect(jobFor("running-agent", discussion.id)).toEqual(running);
    expect(board.complete(claimed!)).toBeTrue();

    // Room previously cancelled every ready job of the ended goal; keep that behavior.
    const workState = topic === "room" ? "cancelled" : "ready";
    // The root task was published by the host, so it is always kept.
    expect(jobFor("work-agent", root.id).state).toBe("ready");
    expect(jobFor("work-agent", result.id).state).toBe(workState);
    expect(count).toBe(topic === "room" ? 2 : 1);

    expect(jobFor("ready-agent", otherDiscussion.id).state).toBe("ready");
    expect(jobFor("running-agent", otherDiscussion.id).state).toBe("ready");
    expect(jobFor("work-agent", other.id).state).toBe("ready");

    expect(board.closeDiscussion("g", "host")).toBe(0);
    expect(
      s.all(
        "SELECT 1 FROM audit_log WHERE project='p' AND action='suppress' AND ref=? AND detail='goal_ended'",
        ready.id,
      ),
    ).toHaveLength(1);
  });
}

test("non-room agent output with parents and a custom type is still delivered as work", () => {
  const { board, jobsFor } = setup();
  board.subscribe({
    agent: "listener",
    name: "custom",
    all: [{ topic: "delivery", type: "totals.ready", from: "worker" }],
  });
  const task = board.publish(
    "host",
    { topic: "delivery", type: "task", summary: "自定义结果" },
    "custom-task",
    undefined,
    "g",
  );
  board.dispatch();
  const job = board.claim("worker");
  expect(job).not.toBeNull();
  expect(job!.inputs[0]!.id).toBe(task.id);
  expect(board.complete(job!, { topic: "delivery", type: "totals.ready", summary: "自定义类型结果" })).toBeTrue();
  const stored = board
    .storeHandle()
    .one<{ fact: string }>(
      "SELECT fact FROM events WHERE project='p' AND request=?",
      "job:" + job!.id,
    )!;
  const fact = JSON.parse(stored.fact);
  expect(fact.parents).toEqual([task.id]);
  expect(fact.type).toBe("totals.ready");
  expect(notify.defaultTier(fact)).toBe("work");
  board.dispatch();
  const jobs = jobsFor(fact.id);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.agent).toBe("listener");
  expect(jobs[0]!.dedup).toBe("event:" + fact.id);
});
