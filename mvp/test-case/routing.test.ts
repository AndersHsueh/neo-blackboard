import { test, expect, afterEach } from "bun:test";
import { Board } from "../src/board";

const b = () => new Board(":memory:", "studio");
let board: Board;
afterEach(() => board.close());
const source = { topic: "schema", type: "ready", summary: "v1" };
const rule = { agent: "dev", name: "build", all: [{ topic: "schema", type: "ready", from: "author" }] };
function setup() {
  board = b();
  board.register({ agent: "author", read: [], publish: ["schema"] });
  board.register({ agent: "dev", read: ["schema"], publish: ["build"] });
}
test("subscriptions start and end at publish time, including dispatch lag and overlapping matches", () => {
  setup();
  board.publish("author", source, "before");
  board.subscribe(rule);
  board.subscribe({ ...rule, name: "also" });
  const match = board.publish("author", source, "match");
  board.publish("author", { ...source, type: "draft" }, "draft");
  board.unsubscribe("dev", "build");
  board.unsubscribe("dev", "also");
  board.publish("author", source, "after");
  while (board.dispatch(1)) {}
  expect(board.status().jobs).toHaveLength(1);
  expect(board.claim("dev")!.inputs).toEqual([match]);
});
test("new revisions do not overwrite facts or fork a stale head; retries must agree", () => {
  setup();
  const old = board.publish("author", source, "v1");
  const updated = { ...source, summary: "v2" };
  const v2 = board.publish("author", updated, "v2", old.id);
  expect(v2).toMatchObject({ version: 2, previousId: old.id });
  expect(v2.workflow).not.toBe(old.workflow);
  expect(board.publish("author", updated, "v2", old.id)).toEqual(v2);
  expect(() => board.publish("author", source, "v2")).toThrow("conflict");
  expect(() => board.publish("author", source, "fork", old.id)).toThrow("stale");
  expect(board.facts("dev")).toEqual([old, v2]);
});
test("AND join is scoped by producer and workflow; inputs preserve dependency order", () => {
  setup();
  board.subscribe(rule);
  board.register({ agent: "api", read: ["schema"], publish: ["build"] });
  board.subscribe({ ...rule, agent: "api" });
  board.register({ agent: "qa", read: ["build"], publish: [] });
  const join = {
    agent: "qa",
    name: "test",
    all: ["dev", "api"].map((from) => ({ topic: "build", type: "done", from })),
  };
  board.subscribe(join);
  const one = board.publish("author", source, "one");
  const two = board.publish("author", source, "two");
  board.dispatch();
  const build = { topic: "build", type: "done", summary: "built" };
  const dev1 = board.claim("dev")!;
  board.complete(dev1, build);
  board.complete(board.claim("dev")!, build);
  board.dispatch();
  expect(board.claim("qa")).toBeNull();
  board.complete(board.claim("api")!, build);
  board.dispatch();
  const first = board.claim("qa")!;
  expect(first.workflow).toBe(one.id);
  expect(first.inputs.map((f) => f.author)).toEqual(["dev", "api"]);
  board.complete(first);
  board.complete(board.claim("api")!, build);
  board.dispatch();
  expect(board.claim("qa")!.workflow).toBe(two.id);
  expect(board.status().jobs.filter((j) => j.agent === "qa")).toHaveLength(2);
});
test("stop discards in-flight and not-yet-routed events; resume accepts fresh work", () => {
  setup();
  board.subscribe(rule);
  board.publish("author", source, "first");
  board.dispatch();
  const running = board.claim("dev")!;
  board.publish("author", source, "behind");
  board.control("dev", "stopped");
  board.publish("author", source, "stopped");
  board.control("dev", "active");
  expect(board.complete(running)).toBe(false);
  const last = board.publish("author", source, "fresh");
  board.dispatch();
  expect(board.claim("dev")!.workflow).toBe(last.id);
  expect(board.status().jobs.map((j) => j.state)).toEqual(["cancelled", "running"]);
});

test("130 workflows cross multiple dispatch batches on two schedulers without mixing results", async () => {
  const { Runtime } = await import("../src/runtime");
  setup();
  board.subscribe(rule);
  board.register({ agent: "api", read: ["schema"], publish: ["build"] });
  board.subscribe({ ...rule, agent: "api" });
  board.register({ agent: "qa", read: ["build"], publish: [] });
  board.subscribe({
    agent: "qa",
    name: "test",
    all: ["dev", "api"].map((from) => ({ topic: "build", type: "done", from })),
  });
  const seen: string[][] = [];
  const produce = async ({ inputs }: import("../src/types").Input) => ({
    topic: "build",
    type: "done",
    summary: inputs[0].summary,
  });
  const first = new Runtime(board, { dev: produce, api: produce });
  const second = new Runtime(board, {
    qa: async ({ inputs }) => {
      seen.push(inputs.map((f) => f.summary));
    },
  });
  for (let i = 0; i < 130; i++) board.publish("author", { ...source, summary: String(i) }, String(i));
  second.start();
  try {
    await first.drain();
    await second.drain();
    expect(seen).toHaveLength(130);
    expect(new Set(seen.map((row) => row[0])).size).toBe(130);
    expect(seen.every(([a, b]) => a === b)).toBe(true);
    expect(board.status().jobs.filter((j) => j.state === "done")).toHaveLength(390);
    expect(board.status().pending).toBe(0);
  } finally {
    await second.stop();
  }
});
