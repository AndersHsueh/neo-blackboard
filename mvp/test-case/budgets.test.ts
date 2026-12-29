import { test, expect } from "bun:test";
import { Board } from "../src/board";
import { Runtime } from "../src/runtime";

for (const [reason, options, runLimit] of [
  ["event budget", { maxEvents: 3 }, undefined],
  ["depth budget", { maxDepth: 2 }, undefined],
  ["run budget", {}, 2],
] as const) {
  test(reason + " halts a self-triggered loop with an auditable cause", async () => {
    const b = new Board(":memory:", "loop", options);
    try {
      const fact = { topic: "echo", type: "again", summary: "echo" };
      b.register({ agent: "echo", read: ["echo"], publish: ["echo"], runLimit });
      b.subscribe({ agent: "echo", name: "loop", all: [{ topic: "echo", type: "again" }] });
      b.publish("echo", fact, "initial");
      await new Runtime(b, { echo: async () => fact }).drain();
      expect(b.status().events).toBe(3);
      expect(b.status().jobs.at(-1)).toMatchObject({ state: "dead", reason });
      expect(b.audit().at(-1)).toMatchObject({ action: "dead", detail: reason });
    } finally {
      b.close();
    }
  });
}
test("retries use a stable idempotency key, then dead-letter; sibling succeeds independently", async () => {
  const b = new Board(":memory:", "retry", { maxAttempts: 3, retryMs: 2 });
  try {
    const work = { topic: "input", type: "go", summary: "start" };
    for (const agent of ["bad", "ok"]) {
      b.register({ agent, read: ["input"], publish: ["input"] });
      b.subscribe({ agent, name: "go", all: [{ topic: "input", type: "go" }] });
    }
    const effects = new Set<string>();
    b.publish("ok", work, "key");
    await new Runtime(
      b,
      {
        bad: async ({ id }) => {
          effects.add(id);
          throw Error("sensitive");
        },
        ok: async () => {},
      },
      { scanMs: 5 },
    ).drain();
    expect(effects.size).toBe(1);
    expect(b.status().jobs.find((j) => j.agent === "bad")).toMatchObject({ attempt: 3, state: "dead" });
    expect(b.status().jobs.find((j) => j.agent === "ok")).toMatchObject({ attempt: 1, state: "done" });
    expect(JSON.stringify(b.audit())).not.toContain("sensitive");
  } finally {
    b.close();
  }
});
