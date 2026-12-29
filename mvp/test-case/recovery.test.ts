import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../src/board";
import { Runtime } from "../src/runtime";

test("on a local filesystem a separate publisher wakes a resident worker ahead of its 60s recovery scan", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  const path = join(dir, "test.db");
  const b = new Board(path, "demo");
  const received = Promise.withResolvers<string>();
  const rt = new Runtime(
    b,
    {
      worker: async (input) => {
        received.resolve(input.inputs[0].summary);
      },
    },
    { scanMs: 60000 },
  );
  try {
    b.register({ agent: "writer", publish: ["work"], read: [] });
    b.register({ agent: "worker", publish: [], read: ["work"] });
    b.subscribe({ agent: "worker", name: "watch", all: [{ topic: "work", type: "ready" }] });
    rt.start();
    await Bun.sleep(100);
    const mod = join(import.meta.dir, "../src/board.ts");
    const code = `import {Board} from ${JSON.stringify(mod)};
      const board=new Board(${JSON.stringify(path)},"demo");
      board.publish("writer",{topic:"work",type:"ready",summary:"hello"},"nonce");
      board.close();`;
    const child = Bun.spawn([process.execPath, "-e", code], { stderr: "inherit" });
    expect(await child.exited).toBe(0);
    expect(await Promise.race([received.promise, Bun.sleep(3000).then(() => "timeout")])).toBe("hello");
    await rt.drain();
    expect(b.status().jobs[0].state).toBe("done");
  } finally {
    await rt.stop();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("v1 migration preserves pending work and policy; incompatible versions fail closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "upgrade-"));
  const path = join(dir, "test.db");
  try {
    const first = new Board(path, "demo", { maxAttempts: 1 });
    first.register({ agent: "a", read: ["x"], publish: ["x"] });
    first.subscribe({ agent: "a", name: "all", all: [{ topic: "x", type: "new" }] });
    const fact = { topic: "x", type: "new", summary: "initial" };
    const event = first.publish("a", fact, "1");
    first.close();
    const db = new Database(path);
    db.exec(
      "DROP TABLE checkpoints; DROP TABLE revisions; DROP INDEX active_jobs; PRAGMA user_version=1",
    );
    db.close();
    const b = new Board(path, "demo");
    try {
      b.dispatch();
      const job = b.claim("a")!;
      expect(job.inputs[0].id).toBe(event.id);
      b.fail(job, "expected");
      expect(b.status().jobs[0].state).toBe("dead");
      expect(b.publish("a", fact, "2", event.id).version).toBe(2);
    } finally {
      b.close();
    }
    expect(() => new Board(path, "demo", { maxAttempts: 4 })).toThrow("policy mismatch");
    const future = new Database(path);
    future.exec("PRAGMA user_version=999");
    future.close();
    expect(() => new Board(path, "demo")).toThrow("unsupported schema");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
