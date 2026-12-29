import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { Runtime } from "../src/runtime";
import type { Handler, Input } from "../src/types";

const work = { topic: "source", type: "work.ready", summary: "work" };
const result = { topic: "reports", type: "report.ready", summary: "completed" };
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function setup(handlers: Record<string, Handler>, options = {}, policy = {}) {
  const directory = mkdtempSync(join(tmpdir(), "board-runtime-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "state.db");
  const board = new Board(path, "demo", { retryMs: 10, ...policy });
  cleanup.push(() => board.close());
  board.register({ agent: "source", read: ["reports"], publish: ["source"] });
  for (const agent of Object.keys(handlers)) {
    board.register({ agent, read: ["source"], publish: ["reports"] });
    board.subscribe({ agent, name: "build", all: [{ topic: "source", type: "work.ready" }] });
  }
  const runtime = new Runtime(board, handlers, { scanMs: 10, ...options });
  cleanup.push(() => runtime.stop());
  return { path, board, runtime, publish: (key: string) => board.publish("source", work, key) };
}

test("local commit wakes idle handlers without a scan; agents run in parallel and never re-enter", async () => {
  const gate = Promise.withResolvers<void>();
  const bothStarted = Promise.withResolvers<void>();
  const seen: Input[] = [];
  const handler: Handler = async (input) => {
    seen.push(input);
    if (seen.length === 2) bothStarted.resolve();
    await gate.promise;
    return result;
  };
  const { board, runtime, publish } = setup({ left: handler, right: handler }, { scanMs: 60_000 });
  runtime.start();
  await Bun.sleep(20); // Let the one startup scan complete.
  const first = publish("first");
  await bothStarted.promise;
  expect(seen.map((x) => x.agent).sort()).toEqual(["left", "right"]);
  expect(Object.keys(seen[0]).sort()).toEqual([
    "agent",
    "attempt",
    "id",
    "inputs",
    "project",
    "workflow",
  ]);
  const second = publish("second");
  await Bun.sleep(20);
  expect(seen).toHaveLength(2);
  expect(board.status().jobs.filter((j) => j.state === "ready")).toHaveLength(2);
  gate.resolve();
  await runtime.drain();
  expect(seen.map((x) => x.workflow)).toEqual([first.id, first.id, second.id, second.id]);
  expect(board.facts("source")).toHaveLength(4);
});

test("lease heartbeat prevents another runtime from taking over a long job", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { board, runtime, publish, path } = setup(
    {
      worker: async () => {
        started.resolve();
        await release.promise;
        return result;
      },
    },
    {},
    { leaseMs: 180 },
  );
  const other = new Board(path, "demo");
  cleanup.push(() => other.close());
  publish("first");
  runtime.start();
  await started.promise;
  await Bun.sleep(300);
  expect(other.claim("worker")).toBeNull();
  release.resolve();
  await runtime.drain();
  expect(board.status().jobs[0]).toMatchObject({ attempt: 1, state: "done" });
});

test("recovery scan observes another connection; approval and offline modes hold pending work", async () => {
  const triggered = Promise.withResolvers<void>();
  const { board, runtime, publish, path } = setup({
    worker: async () => {
      triggered.resolve();
      return result;
    },
  });
  board.control("worker", "awaiting_approval");
  publish("pending");
  await runtime.drain();
  board.control("worker", "offline");
  await runtime.drain();
  expect(board.status().jobs[0]).toMatchObject({ state: "ready", attempt: 0 });
  const other = new Board(path, "demo");
  cleanup.push(() => other.close());
  runtime.start();
  await Bun.sleep(30);
  other.control("worker", "active");
  await triggered.promise;
  await runtime.drain();
  expect(board.facts("source")).toHaveLength(1);
});

test("timeout retries with stable job ID and fences a late in-process result", async () => {
  const late = Promise.withResolvers<void>();
  const attempts: Input[] = [];
  let aborted = false;
  const { board, runtime, publish } = setup(
    {
      worker: async (input, signal) => {
        attempts.push(input);
        if (input.attempt === 1) {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
          await late.promise;
          return { ...result, summary: "stale" };
        }
        return result;
      },
    },
    { timeoutMs: 60 },
  );
  publish("first");
  await runtime.drain();
  late.resolve();
  await Bun.sleep(5);
  expect(aborted).toBe(true);
  expect(attempts.map((a) => a.attempt)).toEqual([1, 2]);
  expect(attempts[0].id).toBe(attempts[1].id);
  expect(board.facts("source").map((f) => f.summary)).toEqual(["completed"]);
});

test("operator stop cancels in-flight work, while scheduler shutdown permits recovery", async () => {
  const started = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  let cancellations = 0;
  const { board, runtime, publish } = setup({
    worker: async (input, signal) => {
      if (input.attempt === 1) started.resolve();
      else resumed.resolve();
      return await new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => {
          cancellations++;
          reject(signal.reason);
        }),
      );
    },
  });
  publish("first");
  runtime.start();
  await started.promise;
  await runtime.stop();
  expect(board.status().jobs[0].state).toBe("ready");
  runtime.start();
  await resumed.promise;
  board.control("worker", "stopped");
  await runtime.drain();
  expect(cancellations).toBe(2);
  expect(board.status().jobs[0].state).toBe("cancelled");
  expect(board.facts("source")).toEqual([]);
});
