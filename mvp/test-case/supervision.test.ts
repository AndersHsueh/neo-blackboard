import { expect, test } from "bun:test";
import { Board } from "../src/board";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const data = { topic: "x", type: "msg", summary: "body" };
function init(path = ":memory:") {
  const b = new Board(path, "pr", { maxDepth: 2, maxEvents: 4, maxAttempts: 1 });
  for (const agent of ["a", "b", "c"]) b.register({ agent, read: ["x"], publish: ["x"] });
  return b;
}
test("reply derives trusted ancestry; depth, siblings, authorization and replay", () => {
  const b = init();
  try {
    const root = b.publish("a", data, "1");
    const one = b.reply("b", root.id, data, "2");
    const two = b.reply("a", one.id, data, "3");
    expect(two.workflow).toBe(root.id);
    expect(two.depth).toBe(2);
    expect(() => b.reply("b", two.id, data, "4")).toThrow("depth budget");
    expect(() => b.reply("b", one.id, data, "2")).toThrow("conflict");
    expect(() => b.reply("c", "unknown", data, "4")).toThrow("denied");
    b.reply("c", root.id, data, "4");
    expect(() => b.reply("a", one.id, data, "5")).toThrow("event budget");
    expect(b.reply("a", one.id, data, "3")).toEqual(two);
  } finally {
    b.close();
  }
});
test("room and agent quotas survive restart, retries do not spend twice", () => {
  const dir = mkdtempSync(join(tmpdir(), "quota-"));
  try {
    const path = join(dir, "b");
    let b = init(path);
    expect(b.reserveCommand("a", "1", "a", 2, 1)).toBeTrue();
    b.close();
    b = init(path);
    expect(b.reserveCommand("a", "1", "a", 2, 1)).toBeTrue();
    expect(b.reserveCommand("a", "2", "b", 2, 1)).toBeFalse();
    expect(b.reserveCommand("b", "2", "b", 2, 1)).toBeTrue();
    expect(b.reserveCommand("c", "3", "c", 2, 1)).toBeFalse();
    b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("partial joins and dead deliveries raise one persistent alarm each", () => {
  const b = init();
  try {
    b.subscribe({
      agent: "c",
      name: "both",
      all: ["a", "b"].map((from) => ({ topic: "x", type: "msg", from })),
    });
    b.subscribe({ agent: "b", name: "one", all: [{ topic: "x", type: "msg" }] });
    b.publish("a", data, "1");
    b.dispatch();
    b.fail(b.claim("b")!, "unreachable");
    expect(b.alerts(0)).toHaveLength(2);
    expect(b.alerts(0)).toEqual([]);
    expect(b.claim("c")).toBeNull();
  } finally {
    b.close();
  }
});
test("bound actor keeps quota across sessions and goal travels with the reply", () => {
  const b = init();
  try {
    const root = b.publish("a", data, "1", undefined, "goal1");
    expect(b.reply("b", root.id, data, "2").goal).toBe("goal1");
    expect(() => b.publish("a", data, "1", undefined, "goal2")).toThrow("conflict");
    expect(b.reserveCommand("a", "cmd", "x", 10, 1, "owner")).toBeTrue();
    expect(b.reserveCommand("c", "cmd2", "y", 10, 1, "owner")).toBeFalse();
  } finally {
    b.close();
  }
});
test("room control notifications overtake discussion and terminal goals retire only their ready messages", () => {
  const board = new Board(":memory:", "p");
  try {
    for (const agent of ["board", "member", "peer"])
      board.register({ agent, read: ["room"], publish: ["room"] });
    for (const type of ["chat", "goal.g"])
      board.subscribe({ agent: "member", name: type, all: [{ topic: "room", type }] });
    const chat = { topic: "room", type: "chat", summary: "old discussion" };
    board.publish("peer", chat, "1", undefined, "g");
    board.publish("peer", chat, "2", undefined, "another");
    board.publish("board", { ...chat, type: "goal.g", summary: "SUCCEEDED" }, "3", undefined, "g");
    board.dispatch();
    const job = board.claim("member", "board")!;
    expect(job.inputs[0].type).toBe("goal.g");
    expect(board.closeDiscussion("g", "board")).toBe(1);
    expect(board.complete(job)).toBeTrue();
    expect(board.claim("member", "board", true)).toBeNull();
    expect(board.claim("member")!.inputs[0].goal).toBe("another");
    expect(board.history()).toHaveLength(3);
  } finally {
    board.close();
  }
});
