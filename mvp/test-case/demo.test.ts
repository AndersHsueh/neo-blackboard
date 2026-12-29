import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import type { Fact } from "../src/types";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "neo board "));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function cli(args: string[], expected = 0) {
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      join(import.meta.dir, "../cli.ts"),
      ...args,
      "--json",
      "--db",
      join(dir, "test.sqlite"),
    ],
    cwd: dir,
    timeout: 8000,
  });
  expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(expected);
  return JSON.parse(child.stdout.toString()) as {
    history: Fact[];
    status: ReturnType<Board["status"]>;
    audit: ReturnType<Board["audit"]>;
    workflow: string;
  };
}

test("CLI runs real workers, joins both contracts once and replays without duplicating work", () => {
  const { history, status, workflow } = cli(["demo", "--key", "first"]);
  expect(history.map((f) => f.type)).toEqual([
    "schema.ready",
    "implementation.ready",
    "implementation.ready",
    "test.passed",
  ]);
  const [start, left, right, end] = history;
  expect([left.author, right.author].sort()).toEqual(["backend", "frontend"]);
  expect(left.parents).toEqual([start.id]);
  expect(right.parents).toEqual([start.id]);
  expect(end.parents.sort()).toEqual([left.id, right.id].sort());
  expect(end.summary).toContain("GET /health");
  expect(end.summary).toContain('{"status":"ok"}');
  expect(status.pending).toBe(0);
  expect(status.jobs.map((j) => j.agent).sort()).toEqual(["backend", "frontend", "qa"]);
  expect(status.jobs.every((j) => j.state === "done" && j.attempt === 1)).toBe(true);
  expect(cli(["demo", "--key", "first"]).workflow).toBe(workflow);
  expect(cli(["demo"]).workflow).not.toBe(workflow);
  expect(cli(["status"]).history).toHaveLength(8);
  expect(cli(["audit"]).audit.some((row) => row.agent === "qa")).toBe(true);
}, 20_000);

test("paused QA retains both inputs across CLI restarts and resumes without replaying upstream", () => {
  cli(["demo"]);
  cli(["pause", "qa"]);
  const partial = cli(["demo"], 2);
  expect(partial.history).toHaveLength(3);
  expect(partial.status.jobs.find((j) => j.agent === "qa")).toMatchObject({
    state: "ready",
    attempt: 0,
  });
  cli(["resume", "qa"]);
  const final = cli(["run"]);
  expect(
    final.history.filter((f) => f.workflow === partial.workflow && f.type === "test.passed"),
  ).toHaveLength(1);
  expect(final.status.jobs).toHaveLength(6);
  expect(final.status.jobs.every((j) => j.state === "done" && j.attempt === 1)).toBe(true);
}, 20_000);

test("an interrupted registration can be completed safely on restart", () => {
  const board = new Board(join(dir, "test.sqlite"), "demo");
  board.register({ agent: "architect", read: ["architecture"], publish: ["architecture"] });
  board.close();
  expect(cli(["demo"]).status.subscriptions).toHaveLength(3);
}, 10_000);

test("a resident scheduler picks up work committed by a separate CLI and exits cleanly", async () => {
  const server = Bun.spawn({
    cmd: [
      process.execPath,
      join(import.meta.dir, "../cli.ts"),
      "serve",
      "--json",
      "--db",
      join(dir, "test.sqlite"),
    ],
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 12_000,
  });
  try {
    const { value } = await server.stdout.getReader().read();
    expect(JSON.parse(new TextDecoder().decode(value))).toMatchObject({ ready: true });
    const { workflow } = cli(["publish", "--key", "separate"]);
    expect(cli(["publish", "--key", "separate"]).workflow).toBe(workflow);
    const deadline = Date.now() + 6000;
    let history: Fact[];
    do {
      await Bun.sleep(100);
      history = cli(["status"]).history;
    } while (history.length < 4 && Date.now() < deadline);
    expect(history).toHaveLength(4);
    expect(history.at(-1)).toMatchObject({ workflow, type: "test.passed" });
  } finally {
    server.kill("SIGTERM");
    const code = await server.exited;
    expect(code, await new Response(server.stderr).text()).toBe(0);
  }
}, 15_000);

test("QA evaluates actual worker output and reports a mismatched backend", () => {
  const data = {
    agent: "qa",
    inputs: [
      {
        author: "frontend",
        summary:
          '{"method":"GET","path":"/health","status":200,"required":["status"],"properties":{"status":{"const":"ok"}}}',
      },
      {
        author: "backend",
        summary: '{"method":"GET","path":"/health","status":200,"body":{"status":"down"}}',
      },
    ],
  };
  const worker = Bun.spawnSync({
    cmd: [process.execPath, join(import.meta.dir, "../src/demo.ts")],
    stdin: Buffer.from(JSON.stringify(data)),
    cwd: dir,
    timeout: 5000,
  });
  expect(worker.exitCode, worker.stderr.toString()).toBe(0);
  expect(JSON.parse(worker.stdout.toString()).type).toBe("test.failed");
});
