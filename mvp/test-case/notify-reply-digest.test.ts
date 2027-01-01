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
