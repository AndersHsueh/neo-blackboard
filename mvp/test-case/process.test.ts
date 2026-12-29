import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { neoHandler, processHandler } from "../src/process";
import type { Input } from "../src/types";

const input: Input = {
  id: "job",
  project: "test",
  agent: "counter",
  workflow: "wf",
  attempt: 1,
  inputs: [
    {
      id: "event",
      project: "test",
      author: "writer",
      workflow: "wf",
      topic: "source",
      type: "submitted",
      parents: [],
      depth: 0,
      createdAt: 0,
      summary: "Hello agent",
    },
  ],
};

test("a real worker reads only the supplied facts and reports a computed result", async () => {
  const count = processHandler([process.execPath, join(import.meta.dir, "../examples/word-count.ts")]);
  const result = await count(input, new AbortController().signal);
  expect(result?.type).toBe("words.counted");
  expect(JSON.parse(result!.summary)).toEqual({ words: 2, characters: 11 });
});

test("workers have a restricted environment; JSON null means ACK without a result", async () => {
  const worker = processHandler(
    [
      process.execPath,
      "-e",
      `
    if (process.env.BOARD_PRIVATE_TEST || process.env.EXPLICIT !== "yes") process.exit(1);
    console.log("null");
  `,
    ],
    { env: { EXPLICIT: "yes" } },
  );
  const old = process.env.BOARD_PRIVATE_TEST;
  process.env.BOARD_PRIVATE_TEST = "private";
  try {
    expect(await worker(input, new AbortController().signal)).toBeUndefined();
  } finally {
    if (old === undefined) delete process.env.BOARD_PRIVATE_TEST;
    else process.env.BOARD_PRIVATE_TEST = old;
  }
});

test("exit failure, invalid JSON, oversized output and cancellation reject the attempt", async () => {
  const run = (code: string, signal = new AbortController().signal) =>
    processHandler([process.execPath, "-e", code], { maxOutputBytes: 128 })(input, signal);
  await expect(run("console.log('null'); process.exit(7)")).rejects.toThrow("Worker exit 7");
  await expect(run("console.log('private text')")).rejects.toThrow("one JSON value");
  await expect(run("console.log('x'.repeat(129))")).rejects.toThrow("exceeded");
  await expect(run("setInterval(()=>{}, 1000)", AbortSignal.timeout(80))).rejects.toThrow();
});

test("offline Neo CLI fixture verifies read-only flags, stdin and answer extraction", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "neo-worker-"));
  try {
    const executable = join(cwd, "neo.ts");
    writeFileSync(
      executable,
      `#!${process.execPath}
      const args = process.argv.slice(2);
      if (args.join(" ") !== "--safe-mode --plan --output-format json -p -") process.exit(3);
      const stdin = await Bun.stdin.text();
      const data = JSON.parse(stdin.trim().split("\\n").at(-1));
      if (data.id !== "job" || !stdin.startsWith("summarize")) process.exit(4);
      console.log(JSON.stringify({ok:true, answer:" Finished ", session_id:"private"}));
    `,
      { mode: 0o700 },
    );
    const run = neoHandler({
      executable,
      cwd,
      env: { HOME: cwd },
      instruction: "summarize",
      topic: "reports",
      type: "report.ready",
    });
    expect(await run(input, new AbortController().signal)).toEqual({
      topic: "reports",
      type: "report.ready",
      summary: "Finished",
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
