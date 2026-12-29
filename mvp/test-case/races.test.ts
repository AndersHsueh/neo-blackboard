import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import type { Job } from "../src/types";

const helper = join(import.meta.dir, "helpers", "racer.ts");
const result = { topic: "build", type: "build.ready", summary: "verified" };

function setup(path: string, leaseMs = 30_000) {
  const board = new Board(path, "race", { leaseMs, retryMs: 10, maxAttempts: 3 });
  try {
    board.register({ agent: "source", read: [], publish: ["build"] });
    board.register({ agent: "worker", read: ["build"], publish: ["build"] });
    board.subscribe({
      name: "compile",
      agent: "worker",
      all: [{ topic: "build", type: "schema.ready", from: "source" }],
    });
  } finally {
    board.close();
  }
}

async function contend<T>(path: string, operation: "publish" | "dispatch" | "claim") {
  const workers = Array.from({ length: 4 }, (_, i) => {
    const ready = path + "." + operation + "." + i;
    const child = Bun.spawn([process.execPath, helper, path, operation, ready], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      ready,
      child,
      stdout: new Response(child.stdout).text(),
      stderr: new Response(child.stderr).text(),
    };
  });
  const deadline = Date.now() + 5_000;
  try {
    while (!workers.every((w) => existsSync(w.ready))) {
      const failed = workers.find((w) => w.child.exitCode !== null);
      if (failed) throw new Error(operation + " worker exited: " + (await failed.stderr));
      if (Date.now() > deadline) throw new Error(operation + " barrier timed out");
      await Bun.sleep(5);
    }
    for (const { child } of workers) {
      child.stdin.write("go");
      child.stdin.end();
    }
    return await Promise.all(
      workers.map(async ({ child, stdout, stderr }) => {
        if ((await child.exited) !== 0) throw new Error(operation + " failed: " + (await stderr));
        return JSON.parse(await stdout) as T;
      }),
    );
  } finally {
    for (const { child } of workers) if (child.exitCode === null) child.kill("SIGKILL");
    await Promise.all(workers.map((w) => w.child.exited));
  }
}

test("concurrent processes share one idempotent publish, one delivery and one lease", async () => {
  const dir = mkdtempSync(join(tmpdir(), "board-race-"));
  const path = join(dir, "board.sqlite");
  try {
    setup(path);
    const ids = await contend<string>(path, "publish");
    expect(new Set(ids).size).toBe(1);
    const routed = await contend<number>(path, "dispatch");
    expect(routed.reduce((sum, count) => sum + count, 0)).toBe(1);
    const owners = (await contend<Job | null>(path, "claim")).filter((j): j is Job => !!j);
    expect(owners).toHaveLength(1);
    expect(owners[0].inputs.map((f) => f.id)).toEqual([ids[0]]);

    const board = new Board(path, "race");
    try {
      expect(board.status().jobs).toHaveLength(1);
      expect(board.history()).toHaveLength(1);
      expect(board.complete(owners[0], result)).toBe(true);
      expect(board.history()).toHaveLength(2);
    } finally {
      board.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("second inbox write fails mid-dispatch: both deliveries recover together", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-dispatch-"));
  const path = join(dir, "board.sqlite");
  try {
    setup(path);
    const board = new Board(path, "race");
    const fault = new Database(path);
    try {
      board.register({ agent: "second", read: ["build"], publish: [] });
      board.subscribe({
        name: "watch",
        agent: "second",
        all: [{ topic: "build", type: "schema.ready" }],
      });
      board.publish("source", { topic: "build", type: "schema.ready", summary: "v1" }, "fail");
      // Inject the fault inside the real transaction, after the first insert.
      fault.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON jobs
        WHEN (SELECT COUNT(*) FROM jobs) = 1
        BEGIN SELECT RAISE(ABORT, 'second inbox unavailable'); END;`);
      expect(() => board.dispatch()).toThrow("second inbox unavailable");
      expect(board.status().jobs).toHaveLength(0);
      expect(board.status().pending).toBe(1);
      fault.exec("DROP TRIGGER fail_second");
    } finally {
      fault.close();
      board.close();
    }
    const restored = new Board(path, "race");
    try {
      restored.dispatch();
      expect(
        restored
          .status()
          .jobs.map((j) => j.agent)
          .sort(),
      ).toEqual(["second", "worker"]);
      expect(restored.status().pending).toBe(0);
    } finally {
      restored.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed ACK rolls back the output event and allows an atomic retry", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-ack-"));
  const path = join(dir, "board.sqlite");
  try {
    setup(path);
    const board = new Board(path, "race");
    const fault = new Database(path);
    try {
      board.publish("source", { topic: "build", type: "schema.ready", summary: "v1" }, "ack");
      board.dispatch();
      const job = board.claim("worker")!;
      fault.exec(`CREATE TRIGGER fail_ack BEFORE UPDATE OF state ON jobs
        WHEN NEW.state = 'done'
        BEGIN SELECT RAISE(ABORT, 'ACK unavailable'); END;`);
      expect(() => board.complete(job, result)).toThrow("ACK unavailable");
      expect(board.history()).toHaveLength(1);
      expect(board.status().pending).toBe(0);
      expect(board.status().jobs[0].state).toBe("running");
      fault.exec("DROP TRIGGER fail_ack");
      expect(board.complete(job, result)).toBe(true);
      expect(board.complete(job, result)).toBe(false);
      expect(board.history()).toHaveLength(2);
      expect(board.status().pending).toBe(1);
      expect(board.status().jobs[0].state).toBe("done");
    } finally {
      fault.close();
      board.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SIGKILL after claim leaves recoverable work and fences the stale worker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "board-crash-"));
  const path = join(dir, "board.sqlite");
  const record = join(dir, "lease.json");
  try {
    setup(path, 500);
    const initial = new Board(path, "race");
    try {
      initial.publish(
        "source",
        {
          topic: "build",
          type: "schema.ready",
          summary: "v1",
        },
        "crash-key",
      );
      initial.dispatch();
    } finally {
      initial.close();
    }

    const child = Bun.spawn([process.execPath, helper, path, "crash", record], {
      stderr: "inherit",
    });
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    const stale: Job = JSON.parse(readFileSync(record, "utf8"));
    const board = new Board(path, "race");
    try {
      const deadline = Date.now() + 3_000;
      let next: Job | null = null;
      while (!next && Date.now() < deadline) {
        board.dispatch();
        next = board.claim("worker");
        if (!next) await Bun.sleep(10);
      }
      if (!next) throw new Error("expired lease never recovered");
      expect(next.id).toBe(stale.id);
      expect(next.token).not.toBe(stale.token);
      expect(next.attempt).toBe(stale.attempt + 1);
      expect(board.renew(stale)).toBe(false);
      expect(board.complete(stale, { ...result, summary: "stale" })).toBe(false);
      expect(board.fail(stale, "late failure")).toBe(false);
      expect(board.complete(next, result)).toBe(true);
      expect(board.history().map((f) => f.summary)).toEqual(["v1", "verified"]);
      expect(board.claim("worker")).toBeNull();
    } finally {
      board.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);
