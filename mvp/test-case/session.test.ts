import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../src/board";
import { Runtime } from "../src/runtime";

const filter = { topic: "notes", type: "submitted", from: "analyst" };
const root = { topic: "work", type: "start", summary: "assignment" };
const note = { topic: "notes", type: "submitted", summary: "new finding" };
const output = { topic: "answer", type: "ready", summary: "final" };
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
function setup(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "turn-"));
  const path = join(dir, "board.sqlite");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  function open(project = "studio") {
    const b = new Board(path, project, options);
    cleanup.push(() => b.close());
    b.register({ agent: "author", read: [], publish: ["work"] });
    b.register({ agent: "analyst", read: ["work"], publish: ["notes"] });
    b.register({ agent: "writer", read: ["work", "notes"], publish: ["answer"] });
    for (const agent of ["writer", "analyst"])
      b.subscribe({ agent, name: "start", all: [{ topic: "work", type: "start" }] });
    b.subscribe({ agent: "writer", name: "update", all: [filter] });
    return b;
  }
  const b = open();
  const first = b.publish("author", root, "first");
  b.dispatch();
  function publishNote() {
    expect(b.complete(b.claim("analyst")!, note)).toBe(true);
    b.dispatch();
    return b.history().at(-1)!;
  }
  return { b, open, first, publishNote, path };
}

test("running handler folds one authenticated sibling delivery into its result and persists a private checkpoint", async () => {
  const { b, first, publishNote, open } = setup();
  const checkpoint = "/private/unique-session.json";
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const seen: string[] = [];
  const rt = new Runtime(
    b,
    {
      writer: async (_input, _signal, ctx) => {
        started.resolve();
        await proceed.promise;
        expect(ctx!.take({ ...filter, from: "author" })).toBeNull();
        expect(ctx!.take({ ...filter, type: "unrelated" })).toBeNull();
        expect(ctx!.take({ ...filter, topic: "private" })).toBeNull();
        const update = ctx!.take(filter)!;
        seen.push(update.id);
        update.id = "not authoritative";
        expect(ctx!.take(filter)).toBeNull();
        ctx!.saveCheckpoint(checkpoint);
        expect(ctx!.checkpoint()).toBeNull();
        return output;
      },
    },
    { scanMs: 25 },
  );
  rt.start();
  try {
    await started.promise;
    const update = publishNote();
    proceed.resolve();
    await rt.drain();
    expect(seen).toEqual([update.id]);
    expect(b.history().at(-1)!.parents).toEqual([first.id, update.id]);
    expect(b.audit().filter((a) => a.action === "ack" && a.agent === "writer")).toHaveLength(2);
    expect(b.audit().find((a) => a.action === "in_turn")?.detail).toBe(update.id);
    expect(JSON.stringify([b.status(), b.history(), b.audit()])).not.toContain(checkpoint);
    expect(open().checkpoint("writer")).toBe(checkpoint);
    expect(open("other").checkpoint("writer")).toBeNull();
    expect(b.checkpoint("analyst")).toBeNull();
  } finally {
    await rt.stop();
  }
});
test("failed ACK rolls back both deliveries, result and checkpoint; the note remains available", () => {
  const { b, publishNote, path } = setup({ retryMs: 0 });
  const job = b.claim("writer")!;
  const ctx = b.turn(job);
  const update = publishNote();
  expect(ctx.take(filter)?.id).toBe(update.id);
  ctx.saveCheckpoint("/private/provisional.json");
  const db = new Database(path);
  try {
    db.exec(`CREATE TRIGGER fail_primary BEFORE UPDATE ON jobs
       WHEN OLD.state='running' AND NEW.state='done'
       BEGIN SELECT RAISE(ABORT,'ACK fault'); END;`);
    expect(() => b.complete(job, output)).toThrow("ACK fault");
    expect(b.checkpoint("writer")).toBeNull();
    expect(b.history()).toHaveLength(2);
    expect(
      b
        .status()
        .jobs.filter((x) => x.agent === "writer")
        .map((x) => x.state),
    ).toEqual(["running", "ready"]);
    expect(b.audit().some((a) => a.action === "in_turn")).toBe(false);
    db.exec("DROP TRIGGER fail_primary");
  } finally {
    db.close();
  }
  expect(b.fail(job, "rollback")).toBe(true);
  expect(b.checkpoint("writer")).toBeNull();
  const retry = b.claim("writer")!;
  expect(b.complete(retry)).toBe(true);
  expect(b.complete(b.claim("writer")!)).toBe(true);
  expect(b.checkpoint("writer")).toBeNull();
});
test("an attempted primary job cannot be silently absorbed as a side input", async () => {
  const { b, publishNote } = setup({ retryMs: 100 });
  const work = b.claim("writer")!;
  publishNote();
  b.fail(work, "interrupted");
  const noteJob = b.claim("writer")!;
  expect(noteJob.inputs[0].topic).toBe("notes");
  await Bun.sleep(130);
  expect(b.turn(noteJob).take({ from: "author", topic: "work", type: "start" })).toBeNull();
  b.complete(noteJob);
  expect(b.claim("writer")!.attempt).toBe(2);
});
test("pause and cross-workflow boundaries prevent consuming unrelated work", () => {
  const { b, publishNote } = setup();
  const active = b.claim("writer")!;
  const turn = b.turn(active);
  b.publish("author", root, "other");
  b.dispatch();
  const one = publishNote();
  publishNote();
  b.control("writer", "awaiting_approval");
  expect(turn.take(filter)).toBeNull();
  b.control("writer", "active");
  expect(turn.take(filter)?.id).toBe(one.id);
  expect(turn.take(filter)).toBeNull();
  b.control("writer", "paused");
  expect(() => b.complete(active, output)).toThrow("no longer eligible");
  expect(b.history().some((f) => f.type === "ready")).toBe(false);
  expect(b.fail(active, "paused")).toBe(true);
  expect(b.status().jobs.filter((j) => j.agent === "writer" && j.state === "ready")).toHaveLength(4);
});
test("an expired lease cannot commit a private snapshot over the replacement", async () => {
  const { b } = setup({ leaseMs: 100, retryMs: 0 });
  const prior = b.claim("writer")!;
  const stale = b.turn(prior);
  stale.saveCheckpoint("/private/lost.json");
  await Bun.sleep(130);
  const replacement = b.claim("writer")!;
  b.turn(replacement).saveCheckpoint("/private/winner.json");
  expect(b.complete(replacement, output)).toBe(true);
  expect(b.complete(prior, output)).toBe(false);
  expect(() => stale.saveCheckpoint("/private/late.json")).toThrow("lease lost");
  expect(stale.take(filter)).toBeNull();
  expect(stale.checkpoint()).toBeNull();
  expect(b.checkpoint("writer")).toBe("/private/winner.json");
});
