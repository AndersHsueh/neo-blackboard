import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { recoverCostRestore } from "../src/cost-backup";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Board } from "../src/board";
import { CostLedger, costLedgerPath } from "../src/cost";
import { NeoActor } from "../src/neo/actor";
import {
  applyPolicyToConfig,
  cliArgs,
  normalizeModelPolicy,
  redact,
  requestRecord,
  type ModelPolicy,
  type NeoConfigLike,
} from "../src/policy";
import { neoHandler } from "../src/process";
import { Runtime } from "../src/runtime";
import { Database } from "bun:sqlite";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
import { BOARD_DEFAULT_SCHEMA_VERSION, Store } from "../src/storage";
import { COST_SCHEMA_VERSION, CostStoreError } from "../src/cost-schema";

const defaultNeoSource = resolve(import.meta.dir, "../../../neo");
const neoSource =
  process.env.NEO_SOURCE_DIR ??
  (existsSync(join(defaultNeoSource, "src/agent/loop.ts")) ? defaultNeoSource : undefined);

function makePolicy(overrides: Record<string, unknown> = {}): ModelPolicy {
  return normalizeModelPolicy({
    provider: "minimax",
    model: "DeepSeek-Flash",
    reasoningEffort: "xhigh",
    autoModel: false,
    fallback: false,
    advisor: "explicit",
    advisorProvider: "minimax",
    advisorModel: "MiniMax-M4",
    advisorReasoningEffort: "max",
    maxCalls: 6,
    maxCallMicroUSD: 10_000,
    feeLimitMicroUSD: 50_000,
    principalCents: 1_000_000,
    pricing: [
      { provider: "minimax", model: "DeepSeek-Flash", input: 2, output: 8 },
      { provider: "minimax", model: "MiniMax-M4", input: 10, output: 30 },
    ],
    ...overrides,
  });
}

test("1. strict isolation: inference billing, overrun, exhaustion and topup never touch principal; board schema stays v4", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-cost-iso-"));
  const boardPath = join(dir, "board.sqlite");
  const ledgerPath = costLedgerPath(boardPath);
  const board = new Board(boardPath, "shop-iso");
  const ledger = CostLedger.create(ledgerPath, "shop-iso");
  try {
    expect(ledgerPath).toBe(boardPath + ".cost.sqlite");
    expect(((() => { const d = new Database(boardPath, { readonly: true }); try { return (d.query("PRAGMA user_version").get() as { user_version: number }).user_version; } finally { d.close(); } })())).toBe(BOARD_DEFAULT_SCHEMA_VERSION);

    ledger.configure(makePolicy({ maxCalls: 2, maxCallMicroUSD: 10_000, feeLimitMicroUSD: 15_000 }));
    board.attachCost(ledger);

    // Reserve conservative upper bound (10,000 microUSD) and settle at actual (1,000 microUSD -> releases 9,000)
    const r1 = ledger.reserve({ agent: "buyer", kind: "primary", workflow: "wf-1" });
    expect(r1.ok).toBe(true);
    if (!r1.ok) throw Error("unreachable");
    expect(r1.reservedMicroUSD).toBe(10_000);
    expect(board.costSummary().heldMicroUSD).toBe(10_000);
    expect(board.costSummary().remainingMicroUSD).toBe(5_000);
    expect(board.costSummary().principalCents).toBe(1_000_000);

    const s1 = ledger.settle(r1.id, { promptTokens: 100, completionTokens: 100 });
    expect(s1).toEqual({
      state: "settled",
      actualMicroUSD: 1_000,
      releasedMicroUSD: 9_000,
      overrunMicroUSD: 0,
    });
    expect(board.costSummary().spentMicroUSD).toBe(1_000);
    expect(board.costSummary().heldMicroUSD).toBe(0);
    expect(board.costSummary().remainingMicroUSD).toBe(14_000);
    expect(board.costSummary().principalCents).toBe(1_000_000);

    // Second call triggers overrun (settled > fee_limit_micro) -> pauses + alerts, principal untouched
    const r2 = ledger.reserve({ agent: "buyer", kind: "primary", workflow: "wf-1" });
    expect(r2.ok).toBe(true);
    if (!r2.ok) throw Error("unreachable");
    const s2 = ledger.settle(r2.id, { promptTokens: 1_000, completionTokens: 2_000 });
    expect(s2?.state).toBe("settled");
    expect(s2?.actualMicroUSD).toBe(18_000);
    expect(s2?.overrunMicroUSD).toBe(8_000);
    expect(board.inferencePaused()).toBe(true);
    expect(board.costSummary().alerts.some((a) => a.kind === "overrun")).toBe(true);
    expect(board.costSummary().principalCents).toBe(1_000_000);

    // Operator topup increases fee/call allowance only, principal still untouched
    const afterTopup = board.costDecision("operator", "topup", {
      addFeeMicroUSD: 30_000,
      addCalls: 3,
    });
    expect(afterTopup.paused).toBe(false);
    expect(afterTopup.feeLimitMicroUSD).toBe(45_000);
    expect(afterTopup.callLimit).toBe(5);
    expect(afterTopup.principalCents).toBe(1_000_000);
    expect(((() => { const d = new Database(boardPath, { readonly: true }); try { return (d.query("PRAGMA user_version").get() as { user_version: number }).user_version; } finally { d.close(); } })())).toBe(BOARD_DEFAULT_SCHEMA_VERSION);
  } finally {
    ledger.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. unknown price, missing receipt, policy mismatch and fractional rates: never release unsettled reservations", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-cost-pending-"));
  const ledger = CostLedger.create(join(dir, "cost.sqlite"), "shop-pending");
  try {
    // Unknown price for DeepSeek-Flash (only MiniMax-M4 priced)
    ledger.configure(
      makePolicy({
        maxCalls: 5,
        maxCallMicroUSD: 10_000,
        feeLimitMicroUSD: 50_000,
        pricing: [{ provider: "minimax", model: "MiniMax-M4", input: 0.15, output: 0.6 }],
      }),
    );

    // (a) Unknown price stays pending, holds full reservation
    const rUnknown = ledger.reserve({ agent: "a1", kind: "primary" });
    expect(rUnknown.ok).toBe(true);
    if (!rUnknown.ok) throw Error("unreachable");
    const sUnknown = ledger.settle(rUnknown.id, { promptTokens: 50, completionTokens: 20 });
    expect(sUnknown?.state).toBe("pending");
    expect(sUnknown?.reason).toBe("unknown price");
    expect(sUnknown?.releasedMicroUSD).toBe(0);
    expect(ledger.summary().heldMicroUSD).toBe(10_000);
    expect(ledger.summary().pendingEntries).toBe(1);

    // (b) Missing receipt stays pending, holds full reservation
    const rMissing = ledger.reserve({ agent: "a1", kind: "primary" });
    expect(rMissing.ok).toBe(true);
    if (!rMissing.ok) throw Error("unreachable");
    const sMissing = ledger.settle(rMissing.id, null);
    expect(sMissing?.state).toBe("pending");
    expect(sMissing?.reason).toBe("missing receipt");
    expect(sMissing?.releasedMicroUSD).toBe(0);
    expect(ledger.summary().heldMicroUSD).toBe(20_000);
    expect(ledger.summary().pendingEntries).toBe(2);

    // (c) Receipt model mismatch stays pending + emits policy mismatch alert, holds full reservation
    const rMismatch = ledger.reserve({ agent: "a1", kind: "primary" });
    expect(rMismatch.ok).toBe(true);
    if (!rMismatch.ok) throw Error("unreachable");
    const sMismatch = ledger.settle(rMismatch.id, {
      promptTokens: 10,
      completionTokens: 10,
      provider: "openai",
      model: "gpt-4o",
    });
    expect(sMismatch?.state).toBe("pending");
    expect(sMismatch?.reason).toBe("policy mismatch");
    expect(sMismatch?.releasedMicroUSD).toBe(0);
    expect(ledger.summary().heldMicroUSD).toBe(30_000);
    expect(ledger.summary().pendingEntries).toBe(3);
    expect(ledger.alerts().some((a) => a.kind === "policy mismatch")).toBe(true);

    // (d) Fractional price rounds up conservatively (Math.ceil) and releases exact difference
    const rFrac = ledger.reserve({ agent: "a1", kind: "advisor", explicit: true });
    expect(rFrac.ok).toBe(true);
    if (!rFrac.ok) throw Error("unreachable");
    // 10 * 0.15 + 10 * 0.6 = 7.5 -> ceil = 8 microUSD
    const sFrac = ledger.settle(rFrac.id, { promptTokens: 10, completionTokens: 10 });
    expect(sFrac).toEqual({
      state: "settled",
      actualMicroUSD: 8,
      releasedMicroUSD: 9_992,
      overrunMicroUSD: 0,
    });
    expect(ledger.summary().spentMicroUSD).toBe(8);
    expect(ledger.summary().heldMicroUSD).toBe(30_000);
    expect(ledger.summary().remainingMicroUSD).toBe(50_000 - 30_008);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. multi-process concurrent race for last 1 call admits strictly one; retries, advisor and subtasks share one budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "board-cost-race-"));
  const costPath = costLedgerPath(join(dir, "board.sqlite"));
  const ledger = CostLedger.create(costPath, "shop-race");
  const workerScript = join(dir, "racer.ts");
  try {
    // Allow 1 call total; spawn 2 independent OS processes competing simultaneously
    ledger.configure(makePolicy({ maxCalls: 1, maxCallMicroUSD: 10_000, feeLimitMicroUSD: 20_000 }));
    writeFileSync(
      workerScript,
      `import { CostLedger } from ${JSON.stringify(resolve(import.meta.dir, "../src/cost.ts"))};
const ledger = new CostLedger(process.argv[2], "shop-race");
const res = ledger.reserve({ agent: process.argv[3], kind: "primary", params: { entry: "race" } });
ledger.close();
console.log(JSON.stringify(res));
`,
    );

    const runRacer = (agent: string) =>
      Bun.spawn([process.execPath, workerScript, costPath, agent], {
        stdout: "pipe",
        stderr: "pipe",
      });
    const p1 = runRacer("worker-1");
    const p2 = runRacer("worker-2");
    const [out1, out2] = await Promise.all([
      new Response(p1.stdout).text(),
      new Response(p2.stdout).text(),
    ]);
    await Promise.all([p1.exited, p2.exited]);
    const r1 = JSON.parse(out1.trim()) as { ok: boolean; reason?: string };
    const r2 = JSON.parse(out2.trim()) as { ok: boolean; reason?: string };

    expect([r1.ok, r2.ok].filter(Boolean).length).toBe(1);
    expect([r1.ok, r2.ok].filter((ok) => !ok).length).toBe(1);
    expect(ledger.summary().callsUsed).toBe(1);
    expect(ledger.summary().paused).toBe(true);
    expect(ledger.alerts().some((a) => a.kind === "exhausted")).toBe(true);

    // Top up to test retries, explicit advisor, and subtasks all charging the same budget
    ledger.decide("operator", "topup", { addCalls: 4, addFeeMicroUSD: 40_000 });

    // Implicit advisor call must be rejected without consuming budget
    const badAdvisor = ledger.reserve({ agent: "worker-1", kind: "advisor" });
    expect(badAdvisor.ok).toBe(false);
    expect(ledger.summary().callsUsed).toBe(1);

    // Explicit advisor + subtask + Board retry all count toward the same ledger
    const adv = ledger.reserve({ agent: "worker-1", kind: "advisor", explicit: true });
    expect(adv.ok).toBe(true);
    if (adv.ok) ledger.settle(adv.id, { promptTokens: 20, completionTokens: 10 }); // 200+300=500

    const sub = ledger.reserve({ agent: "worker-1", kind: "subtask", workflow: "wf-sub" });
    expect(sub.ok).toBe(true);
    if (sub.ok) ledger.settle(sub.id, { promptTokens: 100, completionTokens: 50 }); // 200+400=600

    const board = new Board(join(dir, "board.sqlite"), "shop-race", {
      maxAttempts: 2,
      retryMs: 1,
    });
    try {
      board.attachCost(ledger);
      board.register({ agent: "boss", read: ["out"], publish: ["work"] });
      board.register({ agent: "worker-1", read: ["work"], publish: ["out"] });
      board.subscribe({
        agent: "worker-1",
        name: "do",
        all: [{ topic: "work", type: "task" }],
      });
      board.publish("boss", { topic: "work", type: "task", summary: "retry me" }, "req-retry");
      board.dispatch();

      // Attempt 1 fails without usage receipt -> reservation stays pending
      const j1 = board.claim("worker-1");
      expect(j1).not.toBeNull();
      expect(j1!.attempt).toBe(1);
      board.fail(j1!, "transient error");

      await Bun.sleep(10);

      // Attempt 2 (retry) reserves a new call on the same ledger and succeeds with receipt
      const j2 = board.claim("worker-1");
      expect(j2).not.toBeNull();
      expect(j2!.attempt).toBe(2);
      const turn2 = board.turn(j2!);
      turn2.reportUsage?.({ promptTokens: 50, completionTokens: 50 }); // 100+400=500
      board.complete(j2!, { topic: "out", type: "done", summary: "ok on retry" });

      const kinds = ledger.entries().map((e) => e.kind);
      expect(kinds).toEqual(["primary", "advisor", "subtask", "primary", "retry"]);
      const sum = ledger.summary();
      expect(sum.callsUsed).toBe(5);
      expect(sum.callsRemaining).toBe(0);
      expect(sum.spentMicroUSD).toBe(500 + 600 + 500);
      // 1st race entry still reserved (10,000) + attempt 1 pending (10,000) = 20,000 held
      expect(sum.heldMicroUSD).toBe(20_000);
      expect(sum.pendingEntries).toBe(1);
      expect(sum.principalCents).toBe(1_000_000);
    } finally {
      board.close();
    }
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. exhaustion pauses Runtime dispatch with alert, while ledger queries and human operator decisions remain available", async () => {
  const dir = mkdtempSync(join(tmpdir(), "board-cost-exhaust-"));
  const board = new Board(join(dir, "board.sqlite"), "shop-exhaust", {
    retryMs: 5,
  });
  const ledger = CostLedger.create(
    costLedgerPath(join(dir, "board.sqlite")),
    "shop-exhaust",
  );
  try {
    ledger.configure(makePolicy({ maxCalls: 1, maxCallMicroUSD: 10_000, feeLimitMicroUSD: 10_000 }));
    board.attachCost(ledger);
    board.register({ agent: "operator", read: ["result", "decision"], publish: ["task", "decision"] });
    board.register({ agent: "worker", read: ["task"], publish: ["result"] });
    board.subscribe({
      agent: "worker",
      name: "tasks",
      all: [{ topic: "task", type: "run" }],
    });

    const seen: string[] = [];
    const rt = new Runtime(board, {
      worker: async (input, _signal, ctx) => {
        seen.push(input.inputs[0].summary);
        ctx?.reportUsage?.({ promptTokens: 100, completionTokens: 100 });
        return { topic: "result", type: "done", summary: "done:" + input.inputs[0].summary };
      },
    });
    rt.start();

    try {
      board.publish("operator", { topic: "task", type: "run", summary: "job-1" }, "r1");
      board.publish("operator", { topic: "task", type: "run", summary: "job-2" }, "r2");
      await rt.drain();

      // Exactly job-1 ran; job-2 stayed ready (not dead) because call limit (1) was exhausted
      expect(seen).toEqual(["job-1"]);
      expect(board.inferencePaused()).toBe(true);
      const summary = board.costSummary();
      expect(summary.paused).toBe(true);
      expect(summary.callsUsed).toBe(1);
      expect(summary.spentMicroUSD).toBe(1_000);
      expect(summary.principalCents).toBe(1_000_000);
      expect(summary.alerts.some((a) => a.kind === "exhausted")).toBe(true);

      // While paused: querying board status and recording a human decision on the board still work
      const live = board.liveStatus();
      expect(live.jobs.some((j) => j.state === "ready" && j.agent === "worker")).toBe(true);
      const humanNote = board.publish(
        "operator",
        { topic: "decision", type: "budget", summary: "approved +1 call" },
        "human-dec-1",
      );
      expect(humanNote.topic).toBe("decision");

      // Non-operator cannot approve topup
      expect(() => board.costDecision("worker", "topup", { addCalls: 1 })).toThrow(
        "human operator decision required",
      );

      // Human operator tops up -> Runtime automatically wakes and completes job-2
      board.costDecision("operator", "topup", { addCalls: 1, addFeeMicroUSD: 10_000 });
      await rt.drain();

      expect(seen).toEqual(["job-1", "job-2"]);
      expect(board.costSummary().callsUsed).toBe(2);
      expect(board.costSummary().decisions.length).toBe(1);
      expect(board.costSummary().principalCents).toBe(1_000_000);
    } finally {
      await rt.stop();
    }
  } finally {
    ledger.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. fixed model policy: compatible with online params, rejects auto/fallback, redacts secrets on all entry points", async () => {
  const onlinePolicy = makePolicy();

  // Reject autoModel, fallback, implicit/auto advisor, advisor binding when advisor=off
  expect(() => normalizeModelPolicy({ ...onlinePolicy, autoModel: true })).toThrow(
    "auto model selection is not allowed",
  );
  expect(() => normalizeModelPolicy({ ...onlinePolicy, fallback: true })).toThrow(
    "model failover is not allowed",
  );
  expect(() => normalizeModelPolicy({ ...onlinePolicy, advisor: "auto" })).toThrow(
    "advisor must be off or explicit",
  );
  expect(() =>
    normalizeModelPolicy({
      ...onlinePolicy,
      advisor: "off",
      advisorProvider: "minimax",
      advisorModel: "MiniMax-M4",
    }),
  ).toThrow("advisor binding requires explicit advisor policy");

  // Online fixed CLI args: -P minimax -m DeepSeek-Flash --auto off --no-fallback --advisor ...
  expect(cliArgs(onlinePolicy, "primary")).toEqual([
    "-P",
    "minimax",
    "-m",
    "DeepSeek-Flash",
    "--auto",
    "off",
    "--no-fallback",
    "--advisor",
    "off",
  ]);
  expect(cliArgs(onlinePolicy, "advisor")).toEqual([
    "-P",
    "minimax",
    "-m",
    "DeepSeek-Flash",
    "--auto",
    "off",
    "--no-fallback",
    "--advisor",
    "minimax/MiniMax-M4",
  ]);

  // Config enforcement for direct worker: locks main model, clears fallback, enforces effort, advisor off by default
  const cfg: NeoConfigLike = {
    providerName: "minimax",
    model: "some-other-model",
    modelFallback: ["openai:gpt-4o"],
    modelRoutes: {
      default: { provider: "openai", model: "gpt-4o", fallbackAllowed: true },
    },
    classifierProvider: "openai",
    classifierModel: "gpt-4o-mini",
    advisor: { enabled: true, provider: "openai", model: "o3" },
  };
  applyPolicyToConfig(cfg, onlinePolicy, "primary");
  expect(cfg.model).toBe("DeepSeek-Flash");
  expect(cfg.reasoningEffort).toBe("xhigh");
  expect(cfg.modelFallback).toEqual([]);
  expect(cfg.modelRoutes?.default).toEqual({
    provider: "minimax",
    model: "DeepSeek-Flash",
    fallbackAllowed: false,
  });
  expect(cfg.classifierProvider).toBe("minimax");
  expect(cfg.classifierModel).toBe("DeepSeek-Flash");
  expect(cfg.advisor).toEqual({ enabled: false });

  // Explicit advisor mode enables MiniMax-M4 with effort max
  applyPolicyToConfig(cfg, onlinePolicy, "advisor");
  expect(cfg.advisor).toEqual({
    enabled: true,
    provider: "minimax",
    model: "MiniMax-M4",
    reasoningEffort: "max",
  });

  // Request parameter recording + redaction (keeps token counts, scrubs all secrets, cannot override fixed fields)
  const rec = requestRecord(onlinePolicy, "advisor", {
    provider: "hijack-provider",
    model: "hijack-model",
    autoModel: true,
    fallback: true,
    apiKey: "sk-secret1234567890",
    MINIMAX_API_KEY: "sk-minimax987654321",
    headers: {
      Authorization: "Bearer supersecret-token-value",
      Cookie: "sid=abc123",
    },
    note: "leak sk-inline999999 and Bearer tok_12345678",
    promptTokens: 321,
    completionTokens: 123,
    maxTokens: 2048,
  });
  expect(rec.provider).toBe("minimax");
  expect(rec.model).toBe("DeepSeek-Flash");
  expect(rec.reasoningEffort).toBe("xhigh");
  expect(rec.autoModel).toBe(false);
  expect(rec.fallback).toBe(false);
  expect(rec.advisor).toEqual({
    enabled: true,
    provider: "minimax",
    model: "MiniMax-M4",
    reasoningEffort: "max",
    explicit: true,
  });
  expect(rec.apiKey).toBe("[REDACTED]");
  expect(rec.MINIMAX_API_KEY).toBe("[REDACTED]");
  expect((rec.headers as Record<string, unknown>).Authorization).toBe("[REDACTED]");
  expect((rec.headers as Record<string, unknown>).Cookie).toBe("[REDACTED]");
  expect(rec.note).toBe("leak [REDACTED] and [REDACTED]");
  expect(rec.promptTokens).toBe(321);
  expect(rec.completionTokens).toBe(123);
  expect(rec.maxTokens).toBe(2048);
  expect(redact({ access_token: "abc", token: "xyz", totalTokens: 500 })).toEqual({
    access_token: "[REDACTED]",
    token: "[REDACTED]",
    totalTokens: 500,
  });

  // CLI neoHandler entry point: passes fixed args and records redacted request params
  const dir = mkdtempSync(join(tmpdir(), "board-cost-cli-"));
  const stubCli = join(dir, "stub-neo.ts");
  try {
    writeFileSync(
      stubCli,
      `const argv = process.argv.slice(2);
console.log(JSON.stringify({ ok: true, answer: JSON.stringify(argv), usage: { promptTokens: 40, completionTokens: 20 } }));
`,
    );
    const cliRecords: Record<string, unknown>[] = [];
    const reported: unknown[] = [];
    const handler = neoHandler({
      executable: process.execPath,
      entrypoint: stubCli,
      cwd: dir,
      env: { HOME: dir, MINIMAX_API_KEY: "sk-cli-secret-999999" },
      instruction: "echo",
      topic: "out",
      type: "reply",
      policy: onlinePolicy,
      onRequest: (r) => cliRecords.push(r),
    });
    const out = await handler(
      { id: "j1", project: "p", agent: "a", workflow: "w", inputs: [], attempt: 1 },
      new AbortController().signal,
      {
        checkpoint: () => null,
        saveCheckpoint: () => {},
        take: () => null,
        reportUsage: (u) => reported.push(u),
      },
    );
    const seenArgs = JSON.parse(out!.summary) as string[];
    expect(seenArgs.slice(0, 10)).toEqual([
      "-P",
      "minimax",
      "-m",
      "DeepSeek-Flash",
      "--auto",
      "off",
      "--no-fallback",
      "--advisor",
      "off",
      "--safe-mode",
    ]);
    expect(cliRecords.length).toBe(1);
    expect(cliRecords[0].entry).toBe("cli");
    expect((cliRecords[0].env as Record<string, unknown>).MINIMAX_API_KEY).toBe("[REDACTED]");
    expect(reported).toEqual([{ promptTokens: 40, completionTokens: 20 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6. real CLI and direct NeoActor worker share one main model under host policy, never failover, and settle usage", async () => {
  expect(neoSource).toBeDefined();
  const dir = mkdtempSync(join(tmpdir(), "board-cost-real-neo-"));
  const requests: { model?: string; tools?: string[] }[] = [];
  let failNext = false;
  let callAdvisor = false;
  const stub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/models")
        return Response.json({ object: "list", data: [{ id: "DeepSeek-Flash" }] });
      if (path !== "/v1/chat/completions") return new Response(null, { status: 404 });
      const body = (await request.json()) as {
        model?: string;
        tools?: { function?: { name?: string } }[];
      };
      requests.push({
        model: body.model,
        tools: (body.tools ?? []).map((t) => t.function?.name ?? ""),
      });
      if (body.model === "MiniMax-M4") {
        return new Response(
          [
            'data: {"choices":[{"delta":{"content":"Advisor reply."}}]}',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":10}}',
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (callAdvisor) {
        callAdvisor = false;
        return new Response(
          [
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_advisor","type":"function","function":{"name":"advisor","arguments":"{}"}}]}}]}',
            'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":50}}',
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (failNext) {
        failNext = false;
        return new Response(JSON.stringify({ error: { message: "upstream 503" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        [
          'data: {"choices":[{"delta":{"content":"Fixed model reply."}}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":50}}',
          "data: [DONE]",
          "",
        ].join("\n\n"),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const board = new Board(join(dir, "board.sqlite"), "shop-real", {
    maxAttempts: 1,
  });
  const ledger = CostLedger.create(
    costLedgerPath(join(dir, "board.sqlite")),
    "shop-real",
  );
  const policy = makePolicy({
    provider: "minimax",
    model: "DeepSeek-Flash",
    maxCalls: 8,
    maxCallMicroUSD: 10_000,
    advisorMaxCallMicroUSD: 12_000,
    feeLimitMicroUSD: 100_000,
  });
  ledger.configure(policy);
  board.attachCost(ledger);

  const settingsDir = join(dir, "settings");
  const cliHome = join(dir, "cli-home");
  const actorHome = join(dir, "actor-home");
  const settingsJson = JSON.stringify({
    default_provider: "other",
    default_model_tier: "default",
    classifier_provider: "other",
    classifier_model_name: "wrong-classifier",
    model_fallback: [{ provider: "other", model: "wrong-fallback" }],
    providers: [
      {
        provider_name: "minimax",
        provider_type: "openai",
        base_url: `http://127.0.0.1:${stub.port}/v1`,
        api_key: "sk-local-test-secret-0001",
        default_model_name: "wrong-default",
        deep_reasoning_model_name: "MiniMax-M4",
        balanced_model_name: "DeepSeek-Flash",
        fast_model_name: "DeepSeek-Flash",
        max_tokens: 64,
        temperature: 0,
        context_window: 100_000,
      },
      {
        provider_name: "other",
        provider_type: "openai",
        base_url: "http://127.0.0.1:1/v1",
        api_key: "sk-other-secret-0002",
        default_model_name: "wrong-fallback",
        deep_reasoning_model_name: "wrong-fallback",
        balanced_model_name: "wrong-fallback",
        fast_model_name: "wrong-fallback",
        max_tokens: 64,
        temperature: 0,
        context_window: 100_000,
      },
    ],
    retry: { max_attempts: 3 },
    memory: { enabled: false },
  });
  try {
    for (const d of [settingsDir, cliHome, join(cliHome, ".neo"), actorHome]) {
      Bun.spawnSync(["mkdir", "-p", d]);
    }
    writeFileSync(join(settingsDir, "settings.json"), settingsJson);
    writeFileSync(join(cliHome, "settings.json"), settingsJson);

    board.register({ agent: "boss", read: ["out"], publish: ["work"] });
    board.register({ agent: "cli-agent", read: ["work"], publish: ["out"] });
    board.register({ agent: "worker-agent", read: ["work"], publish: ["out"] });
    board.subscribe({ agent: "cli-agent", name: "c", all: [{ topic: "work", type: "cli" }] });
    board.subscribe({ agent: "worker-agent", name: "w", all: [{ topic: "work", type: "worker" }] });

    // 1) Ordinary Neo CLI under host policy
    board.publish("boss", { topic: "work", type: "cli", summary: "hi cli" }, "cli-1");
    board.dispatch();
    const cliJob = board.claim("cli-agent")!;
    expect(cliJob).not.toBeNull();
    const cliRequests: Record<string, unknown>[] = [];
    const cliRun = neoHandler({
      executable: process.execPath,
      entrypoint: resolve(neoSource!, "src/index.ts"),
      cwd: cliHome,
      env: { HOME: cliHome, NEO_ENV_HOME: cliHome, NEO_MEMORY_DISABLE: "1" },
      instruction: "Reply briefly.",
      topic: "out",
      type: "done",
      policy,
      onRequest: (r) => cliRequests.push(r),
    });
    const cliOut = await cliRun(cliJob, new AbortController().signal, board.turn(cliJob));
    expect(cliOut?.summary).toContain("Fixed model reply.");
    board.complete(cliJob, cliOut);
    expect(requests.at(-1)?.model).toBe("DeepSeek-Flash");
    expect(requests.at(-1)?.tools).not.toContain("advisor");
    expect(cliRequests.length).toBe(1);
    const settledCli = ledger.entries().find((e) => e.agent === "cli-agent");
    expect(settledCli?.state).toBe("settled");
    expect(settledCli?.actualMicroUSD).toBe(600);

    // 2) Direct loaded NeoActor worker under the exact same host policy
    const workerRequests: Record<string, unknown>[] = [];
    const actor = new NeoActor({
      board,
      agent: "worker-agent",
      root: actorHome,
      system: "Reply briefly.",
      source: neoSource!,
      settings: settingsDir,
      policy,
      onRequest: (r) => workerRequests.push(r),
    });
    try {
      board.publish("boss", { topic: "work", type: "worker", summary: "hi worker" }, "wrk-1");
      board.dispatch();
      const wJob = board.claim("worker-agent")!;
      expect(wJob).not.toBeNull();
      const ans = await actor.send(wJob, new AbortController().signal, board.turn(wJob), "Say hi");
      expect(ans).toContain("Fixed model reply.");
      board.complete(wJob, { topic: "out", type: "done", summary: ans });

      expect(requests.at(-1)?.model).toBe("DeepSeek-Flash");
      expect(requests.at(-1)?.tools).not.toContain("advisor");
      expect(workerRequests.length).toBe(1);
      expect(workerRequests[0].entry).toBe("worker");
      expect(workerRequests[0].model).toBe("DeepSeek-Flash");

      // Settled worker usage: 100*2 + 50*8 = 600 microUSD
      const settledWorker = ledger.entries().find((e) => e.agent === "worker-agent");
      expect(settledWorker?.state).toBe("settled");
      expect(settledWorker?.actualMicroUSD).toBe(600);

      // 2b) Explicit advisor turn exposes advisor tool; subsequent normal turn resets advisor off
      board.publish("boss", { topic: "work", type: "worker", summary: "adv turn" }, "wrk-adv");
      board.dispatch();
      const advJob = board.claim("worker-agent")!;
      expect(advJob).not.toBeNull();
      expect(ledger.entries().filter((e) => e.kind === "advisor")).toHaveLength(0);
      callAdvisor = true;
      const advAns = await actor.send(
        advJob,
        new AbortController().signal,
        board.turn(advJob),
        "Explicit advisor turn",
        undefined,
        true,
      );
      expect(advAns).toContain("Fixed model reply.");
      board.complete(advJob, { topic: "out", type: "done", summary: advAns });
      expect(requests.some((r) => r.model === "MiniMax-M4")).toBe(true);
      expect(requests.at(-1)?.tools).toContain("advisor");
      expect(
        ledger.entries().filter((e) => e.job === advJob.id).map((e) => [
          e.kind,
          e.reservedMicroUSD,
          e.state,
          e.actualMicroUSD,
        ]),
      ).toEqual([
        ["primary", 10_000, "settled", 1200],
        ["advisor", 12_000, "settled", 500],
      ]);
      expect(workerRequests.at(-1)?.kind).toBe("advisor");
      expect(workerRequests.at(-1)?.advisor).toEqual({
        enabled: true,
        provider: "minimax",
        model: "MiniMax-M4",
        reasoningEffort: "max",
        explicit: true,
      });

      // 3) Failure on main model does NOT failover to "other:wrong-fallback" and does NOT retry internally
      board.publish("boss", { topic: "work", type: "worker", summary: "fail once" }, "wrk-2");
      board.dispatch();
      const fJob = board.claim("worker-agent")!;
      expect(fJob).not.toBeNull();
      const beforeFailCount = requests.length;
      failNext = true;
      await expect(
        actor.send(fJob, new AbortController().signal, board.turn(fJob), "Trigger 503"),
      ).rejects.toThrow(/Neo turn failed/);
      board.fail(fJob, "upstream 503");

      // Only 1 HTTP attempt was made (no silent retry, no fallback model)
      expect(requests.length).toBe(beforeFailCount + 1);
      expect(requests.at(-1)?.model).toBe("DeepSeek-Flash");
      expect(requests.at(-1)?.tools).not.toContain("advisor");
      // Failed turn with missing usage receipt stays pending (held)
      const failedEntry = ledger.entries().at(-1);
      expect(failedEntry?.state).toBe("pending");
    } finally {
      await actor.close();
    }
  } finally {
    stub.stop(true);
    ledger.close();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function recoveryFixture(overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "board-cost-recovery-"));
  const path = join(dir, "board.sqlite");
  const costPath = costLedgerPath(path);
  const board = new Board(path, "recovery", { retryMs: 0, maxAttempts: 3 });
  board.register({ agent: "boss", read: ["out"], publish: ["work"] });
  board.register({ agent: "worker", read: ["work"], publish: ["out"] });
  board.register({ agent: "standalone", read: ["out"], publish: ["out"] });
  board.subscribe({ agent: "worker", name: "do", all: [{ topic: "work", type: "task" }] });
  const ledger = CostLedger.create(costPath, "recovery");
  ledger.configure(makePolicy(overrides));
  board.attachCost(ledger);
  const publish = (key: string) => {
    board.publish("boss", { topic: "work", type: "task", summary: key }, key);
    board.dispatch();
  };
  return { dir, path, costPath, board, ledger, publish };
}

function sqlRun(path: string, sql: string) {
  const db = new Database(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}
function sqlGet<T>(path: string, sql: string): T {
  const db = openReadOnlyDatabase(path);
  try {
    return db.query(sql).get() as T;
  } finally {
    db.close();
  }
}

test("7. crash or exception between claim and reservation never dispatches without reserving", () => {
  const f = recoveryFixture({ maxCalls: 1 });
  let reopened: Board | undefined;
  let reopenedLedger: CostLedger | undefined;
  try {
    f.publish("one");
    const original = f.ledger.reserve.bind(f.ledger);
    f.ledger.reserve = () => {
      throw Error("injected failure before reservation");
    };
    expect(() => f.board.claim("worker")).toThrow("injected failure before reservation");
    expect(f.board.status().jobs[0].state).toBe("ready");
    expect(f.ledger.entries()).toHaveLength(0);

    f.ledger.reserve = (input) => {
      original(input);
      throw Error("injected failure after reservation");
    };
    expect(() => f.board.claim("worker")).toThrow("injected failure after reservation");
    expect(f.board.status().jobs[0].state).toBe("ready");
    expect(f.ledger.entries().map((e) => e.state)).toEqual(["released"]);
    expect(f.ledger.summary().heldMicroUSD).toBe(0);
    expect(f.ledger.summary().callsUsed).toBe(0);
    f.ledger.reserve = original;

    // The same job attempt can be reserved again after the orphan was released.
    const job = f.board.claim("worker")!;
    expect(job.attempt).toBe(1);
    const duplicate = f.ledger.reserve({
      jobId: job.id,
      agent: job.agent,
      workflow: job.workflow,
      attempt: job.attempt,
      kind: "primary",
      boardClaim: true,
    });
    expect(duplicate.ok).toBe(true);
    expect(f.ledger.summary().callsUsed).toBe(1);
    f.board.close();
    f.ledger.close();

    // Restart discovers the sidecar automatically and keeps the live reservation.
    reopened = new Board(f.path, "recovery", { retryMs: 0, maxAttempts: 3 });
    reopenedLedger = new CostLedger(f.costPath, "recovery");
    expect(reopened.reconcileCost()).toEqual({
      released: [],
      pending: [],
      settled: [],
      repaired: [],
      stopped: [],
    });
    reopened.turn(job).reportUsage?.({ promptTokens: 100, completionTokens: 100 });
    expect(reopened.complete(job, { topic: "out", type: "done", summary: "ok" })).toBe(true);
    expect(reopenedLedger.summary().spentMicroUSD).toBe(1000);
    expect(reopenedLedger.summary().heldMicroUSD).toBe(0);
  } finally {
    if (reopened) {
      reopened.close();
      reopenedLedger?.close();
    } else {
      tryClean(f);
    }
    rmSync(f.dir, { recursive: true, force: true });
  }
});

function tryClean(f: ReturnType<typeof recoveryFixture>) {
  try {
    f.board.close();
  } catch {}
  try {
    f.ledger.close();
  } catch {}
}

test("8. failed board update releases reservation; killed process is reconciled after restart", async () => {
  const f = recoveryFixture({ maxCalls: 1 });
  let closed = false;
  try {
    f.publish("one");
    sqlRun(
      f.path,
      "CREATE TRIGGER injected_claim_failure BEFORE UPDATE ON jobs WHEN NEW.state='running' BEGIN SELECT RAISE(ABORT,'injected board claim failure'); END;",
    );
    expect(() => f.board.claim("worker")).toThrow("injected board claim failure");
    expect(f.board.status().jobs[0].state).toBe("ready");
    expect(f.ledger.entries().map((e) => e.state)).toEqual(["released"]);
    expect(f.ledger.summary().heldMicroUSD).toBe(0);
    sqlRun(f.path, "DROP TRIGGER injected_claim_failure");

    const manual = f.ledger.reserve({ agent: "standalone", jobId: "external", kind: "subtask" });
    expect(manual.ok).toBe(true);
    if (manual.ok) f.ledger.settle(manual.id, { promptTokens: 0, completionTokens: 0 });
    f.ledger.decide("operator", "topup", { addCalls: 2 });

    f.board.close();
    f.ledger.close();
    closed = true;

    const childCode = [
      "import { Board } from " + JSON.stringify(resolve(import.meta.dir, "../src/board.ts")) + ";",
      "import { CostLedger } from " + JSON.stringify(resolve(import.meta.dir, "../src/cost.ts")) + ";",
      "const board = new Board(process.argv[2], 'recovery', { retryMs: 0, maxAttempts: 3 });",
      "const original = CostLedger.prototype.reserve;",
      "CostLedger.prototype.reserve = function (...args) {",
      "  const result = original.apply(this, args);",
      "  if (result.ok) process.kill(process.pid, 'SIGKILL');",
      "  return result;",
      "};",
      "board.claim('worker');",
    ].join("\n");
    const script = join(f.dir, "crash.ts");
    writeFileSync(script, childCode);
    const child = Bun.spawn([process.execPath, script, f.path], { stdout: "pipe", stderr: "pipe" });
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");

    const check = new CostLedger(f.costPath, "recovery");
    expect(check.entries().filter((e) => e.state === "reserved")).toHaveLength(1);
    check.close();

    const board = new Board(f.path, "recovery", { retryMs: 0, maxAttempts: 3 });
    try {
      const summary = board.costSummary();
      expect(summary.heldMicroUSD).toBe(0);
      expect(summary.callsUsed).toBe(1); // standalone call remains accounted for
      expect(board.status().jobs[0].state).toBe("ready");
      const job = board.claim("worker")!;
      expect(job).not.toBeNull();
      expect(job.attempt).toBe(1);
      expect(board.costSummary().heldMicroUSD).toBe(10_000);

      // A dispatched call that loses its lease has unknown cost and stays pending.
      sqlRun(f.path, "UPDATE jobs SET state=state,expires=0 WHERE state='running'");
      const expired = board.reconcileCost();
      expect(expired.pending).toHaveLength(1);
      expect(board.costSummary().heldMicroUSD).toBe(10_000);
      const pendingId = expired.pending[0];
      expect(() =>
        board.costDecision("worker", "resolve", { id: pendingId, actualMicroUSD: 0 }),
      ).toThrow("human operator decision required");
      board.costDecision("operator", "resolve", { id: pendingId, actualMicroUSD: 300 });
      expect(board.costSummary().heldMicroUSD).toBe(0);
      expect(board.costSummary().spentMicroUSD).toBe(300);
    } finally {
      board.close();
    }
  } finally {
    if (!closed) tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("9. reconciliation repairs running jobs without reservations or stops them; saved receipts settle", () => {
  const f = recoveryFixture({ maxCalls: 2 });
  try {
    f.publish("one");
    const first = f.board.claim("worker")!;
    // Simulate a running board job whose reservation is absent.
    sqlRun(f.costPath, "DELETE FROM cost_claims; DELETE FROM cost_entries;");
    expect(() => f.board.turn(first)).toThrow("COST_RESERVATION_MISSING");
    expect(f.board.renew(first)).toBe(false);
    expect(f.board.reconcileCost().repaired).toEqual([first.id]);
    expect(f.board.renew(first)).toBe(true);
    f.board.turn(first).reportUsage?.({ promptTokens: 100, completionTokens: 100 });

    // Simulate board completion committed just before a crash prevented settlement.
    sqlRun(f.path, "UPDATE jobs SET state='done',token=NULL,expires=NULL WHERE state='running'");
    expect(f.board.reconcileCost().settled).toHaveLength(1);
    expect(f.ledger.summary().spentMicroUSD).toBe(1000);

    f.publish("two");
    const second = f.board.claim("worker")!;
    sqlRun(f.costPath, "DELETE FROM cost_claims WHERE job='" + second.id + "';");
    f.ledger.decide("operator", "pause");
    const report = f.board.reconcileCost();
    expect(report.stopped).toEqual([second.id]);
    expect(f.board.status().jobs.find((j) => j.id === second.id)?.state).toBe("ready");
    expect(f.board.renew(second)).toBe(false);
    expect(f.ledger.alerts().some((a) => a.kind === "missing reservation")).toBe(true);
  } finally {
    tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("10. cost database requires explicit initialization and rejects unsupported versions without changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-cost-version-"));
  const path = join(dir, "cost.sqlite");
  try {
    expect(() => new CostLedger(path, "p")).toThrow("COST_DB_NOT_INITIALIZED");
    expect(existsSync(path)).toBe(false);
    const ledger = CostLedger.create(path, "p");
    ledger.configure(makePolicy());
    ledger.close();
    expect(sqlGet<{ user_version: number }>(path, "PRAGMA user_version").user_version).toBe(COST_SCHEMA_VERSION);
    expect(() => CostLedger.create(path, "p")).toThrow("COST_DB_EXISTS");
    new CostLedger(path, "p").close();

    for (const version of [0, 1, 99]) {
      sqlRun(path, "PRAGMA user_version=" + version);
      const before = readFileSync(path);
      let caught: unknown;
      try {
        new CostLedger(path, "p");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CostStoreError);
      expect((caught as CostStoreError).code).toBe("COST_SCHEMA_VERSION_MISMATCH");
      expect(readFileSync(path).equals(before)).toBe(true);
      expect(sqlGet<{ user_version: number }>(path, "PRAGMA user_version").user_version).toBe(version);
    }
    sqlRun(path, "PRAGMA user_version=" + COST_SCHEMA_VERSION + "; DROP TABLE cost_alerts;");
    expect(() => new CostLedger(path, "p")).toThrow("COST_SCHEMA_TABLE_MISSING");
    expect(
      sqlGet(path, "SELECT name FROM sqlite_master WHERE name='cost_alerts'"),
    ).toBeNull();

    const empty = join(dir, "empty.sqlite");
    writeFileSync(empty, "");
    expect(() => new CostLedger(empty, "p")).toThrow("COST_SCHEMA_VERSION_MISMATCH");
    expect(readFileSync(empty).length).toBe(0);

    const boardPath = join(dir, "board.sqlite");
    new Board(boardPath, "p").close();
    const sidecar = CostLedger.create(costLedgerPath(boardPath), "p");
    sidecar.configure(makePolicy());
    sidecar.close();
    sqlRun(costLedgerPath(boardPath), "PRAGMA user_version=3");
    expect(() => new Board(boardPath, "p")).toThrow("COST_SCHEMA_VERSION_MISMATCH");
    expect(sqlGet<{ user_version: number }>(costLedgerPath(boardPath), "PRAGMA user_version").user_version).toBe(3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function migrateCli(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../migrate.ts"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

test("11. migration backups and rollback restore the cost database together with the board", () => {
  const f = recoveryFixture();
  let closed = false;
  try {
    f.publish("one");
    const job = f.board.claim("worker")!;
    f.board.turn(job).reportUsage?.({ promptTokens: 100, completionTokens: 100 });
    f.board.complete(job);
    const pending = f.ledger.reserve({ agent: "worker", kind: "subtask" });
    if (!pending.ok) throw Error("unreachable");
    f.ledger.settle(pending.id, null);
    const beforeEntries = f.ledger.entries();
    const beforeSummary = f.ledger.summary();

    // Backup includes committed WAL data even while the ledger connection is open.
    const custom = join(f.dir, "custom.bak");
    f.board.close();
    const upgraded = migrateCli("upgrade", f.path, "--to", "6", "--backup", custom);
    expect(upgraded.stderr).toBe("");
    expect(upgraded.code).toBe(0);
    expect(existsSync(custom + ".cost")).toBe(true);
    expect(existsSync(f.path + ".v5.bak.cost")).toBe(true);

    f.ledger.settle(pending.id, null);
    f.ledger.decide("operator", "topup", { addCalls: 5, addFeeMicroUSD: 1000 });
    f.ledger.decide("operator", "resolve", { id: pending.id, actualMicroUSD: 700 });
    f.ledger.close();
    closed = true;

    // A missing companion must abort before changing either live database.
    renameSync(custom + ".cost", custom + ".saved");
    const missing = migrateCli("rollback", f.path, "--backup", custom);
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("COST_BACKUP_MISSING");
    expect(sqlGet<{ user_version: number }>(f.path, "PRAGMA user_version").user_version).toBe(6);
    renameSync(custom + ".saved", custom + ".cost");

    const rolled = migrateCli("rollback", f.path, "--backup", custom);
    expect(rolled.stderr).toBe("");
    expect(rolled.code).toBe(0);
    expect(sqlGet<{ user_version: number }>(f.path, "PRAGMA user_version").user_version).toBe(4);
    const restored = new CostLedger(f.costPath, "recovery");
    try {
      expect(restored.entries()).toEqual(beforeEntries);
      expect(restored.summary()).toEqual(beforeSummary);
    } finally {
      restored.close();
    }

    // Default stepwise upgrade and rollback --to.
    const board = new Board(f.path, "recovery");
    const info = board.migrate({ to: 7 });
    board.close();
    expect(info.backup).not.toBeNull();
    expect(existsSync(info.backup! + ".cost")).toBe(true);
    const changed = new CostLedger(f.costPath, "recovery");
    changed.decide("operator", "topup", { addCalls: 3 });
    changed.close();
    const step = migrateCli("rollback", f.path, "--to", "6");
    expect(step.code).toBe(0);
    const after = new CostLedger(f.costPath, "recovery");
    try {
      expect(after.summary()).toEqual(beforeSummary);
    } finally {
      after.close();
    }
    expect(sqlGet<{ user_version: number }>(f.path, "PRAGMA user_version").user_version).toBe(6);
  } finally {
    if (!closed) tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("12. backup reuse accounts for changed costs; restoring a pre-cost backup archives the later ledger", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-cost-backup-"));
  const path = join(dir, "board.sqlite");
  try {
    const board = new Board(path, "p");
    board.migrate({ to: 5 });
    expect(existsSync(path + ".v4.bak.cost")).toBe(false);
    board.close();

    const ledger = CostLedger.create(costLedgerPath(path), "p");
    ledger.configure(makePolicy());
    const first = Store.migrate(path, { to: 6 }).backup!;
    const r = ledger.reserve({ agent: "a", kind: "primary" });
    if (!r.ok) throw Error("unreachable");
    ledger.settle(r.id, { promptTokens: 10, completionTokens: 10 });
    ledger.close();

    Store.rollbackTo(path, 5, first);
    const again = Store.migrate(path, { to: 6 }).backup!;
    expect(again).toBe(first);

    // Roll back to the earlier backup that predates the cost ledger.
    Store.rollbackTo(path, 4);
    expect(existsSync(costLedgerPath(path))).toBe(false);
    const archives = readdirSync(dir).filter((n) => n.startsWith("board.sqlite.cost.sqlite.before-rollback-"));
    expect(archives).toHaveLength(1);
    const archived = new CostLedger(join(dir, archives[0]), "p");
    archived.close();

    const fresh = CostLedger.create(costLedgerPath(path), "p");
    fresh.configure(makePolicy());
    fresh.close();
    const a = Store.migrate(path, { to: 5 }).backup!;
    expect(a).not.toBe(path + ".v4.bak");
    Store.rollbackTo(path, 4, a);
    const changed = new CostLedger(costLedgerPath(path), "p");
    changed.reserve({ agent: "a", kind: "primary" });
    changed.close();
    const b = Store.migrate(path, { to: 5 }).backup!;
    expect(b).not.toBe(a);
    expect(sqlGet<{ n: number }>(a + ".cost", "SELECT count(*) n FROM cost_entries").n).toBe(0);
    expect(sqlGet<{ n: number }>(b + ".cost", "SELECT count(*) n FROM cost_entries").n).toBe(1);

    // An incompatible cost database prevents migration and leaves the board unchanged.
    sqlRun(costLedgerPath(path), "PRAGMA user_version=9");
    expect(() => Store.migrate(path, { to: 6 })).toThrow("COST_SCHEMA_VERSION_MISMATCH");
    expect(sqlGet<{ user_version: number }>(path, "PRAGMA user_version").user_version).toBe(5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function memoryReceipts(board: Board): Map<string, unknown> {
  return (board as unknown as { receipts: Map<string, unknown> }).receipts;
}

test("13. kill -9 after committed claim is reconciled when restarted worker completes attempt 2", async () => {
  for (const savedReceipt of [false, true]) {
    const f = recoveryFixture({ maxCalls: 4 });
    try {
      f.publish("crash-after-claim");
      f.board.close();
      f.ledger.close();
      const script = join(f.dir, "committed-crash.ts");
      writeFileSync(
        script,
        [
          "import { Board } from " + JSON.stringify(resolve(import.meta.dir, "../src/board.ts")) + ";",
          "const board = new Board(process.argv[2], 'recovery', { retryMs: 0, maxAttempts: 3 });",
          "const job = board.claim('worker');",
          "if (!job) throw Error('no job');",
          savedReceipt
            ? "board.turn(job).reportUsage({ promptTokens: 10, completionTokens: 10 });"
            : "",
          "process.kill(process.pid, 'SIGKILL');",
        ].join("\n"),
      );
      const child = Bun.spawn([process.execPath, script, f.path], { stdout: "pipe", stderr: "pipe" });
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");

      const before = new CostLedger(f.costPath, "recovery");
      expect(before.entries().map((e) => [e.attempt, e.state])).toEqual([[1, "reserved"]]);
      before.close();
      expect(sqlGet<{ state: string }>(f.path, "SELECT state FROM jobs").state).toBe("running");

      // The dead process can no longer renew its lease.
      sqlRun(f.path, "UPDATE jobs SET expires=0 WHERE state='running'");
      const board = new Board(f.path, "recovery", { retryMs: 0, maxAttempts: 3 });
      const ledger = new CostLedger(f.costPath, "recovery");
      try {
        const second = board.claim("worker")!;
        expect(second).not.toBeNull();
        expect(second.attempt).toBe(2);
        board.turn(second).reportUsage?.({ promptTokens: 100, completionTokens: 100 });
        expect(board.complete(second, { topic: "out", type: "done", summary: "retry ok" })).toBe(true);
        board.reconcileCost();
        const entries = ledger.entries();
        expect(entries.map((e) => e.attempt)).toEqual([1, 2]);
        expect(entries[0].state).toBe(savedReceipt ? "settled" : "pending");
        expect(entries[1].state).toBe("settled");
        expect(entries[1].actualMicroUSD).toBe(1000);
        expect(ledger.summary().reservedEntries).toBe(0);
        if (!savedReceipt)
          board.costDecision("operator", "resolve", { id: entries[0].id, actualMicroUSD: 100 });
        expect(ledger.summary().heldMicroUSD).toBe(0);
        expect(ledger.summary().spentMicroUSD).toBe(1100);
      } finally {
        ledger.close();
        board.close();
      }
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
});

test("14. settlement persists receipt before clearing memory; retry and reconciliation recover failed settlement", () => {
  const f = recoveryFixture({ maxCalls: 6 });
  try {
    const trigger =
      "CREATE TRIGGER fail_settle BEFORE UPDATE OF state ON cost_entries " +
      "WHEN NEW.state='settled' BEGIN SELECT RAISE(ABORT,'injected settle failure'); END;";
    const usage = { promptTokens: 100, completionTokens: 100 };

    // Retry in the same process.
    f.publish("retry-settle");
    const first = f.board.claim("worker")!;
    f.board.turn(first).reportUsage?.(usage);
    sqlRun(f.costPath, trigger);
    expect(() => f.board.complete(first)).toThrow("injected settle failure");
    expect(f.board.status().jobs.find((j) => j.id === first.id)?.state).toBe("done");
    expect(f.ledger.entries()[0].state).toBe("reserved");
    expect(f.ledger.entries()[0].receipt).toMatchObject(usage);
    expect(memoryReceipts(f.board).get(first.token)).toMatchObject(usage);

    sqlRun(f.costPath, "DROP TRIGGER fail_settle");
    f.board.complete(first);
    expect(memoryReceipts(f.board).has(first.token)).toBe(false);
    expect(f.ledger.entries()[0].state).toBe("settled");
    expect(f.ledger.entries()[0].actualMicroUSD).toBe(1000);

    // Persistence itself fails: keep memory, and reconciliation must persist before settling.
    f.publish("persistence-failure");
    const second = f.board.claim("worker")!;
    sqlRun(
      f.costPath,
      "CREATE TRIGGER fail_receipt BEFORE UPDATE OF receipt ON cost_entries " +
        "BEGIN SELECT RAISE(ABORT,'injected receipt failure'); END;",
    );
    expect(() => f.board.turn(second).reportUsage?.(usage)).toThrow("injected receipt failure");
    expect(() => f.board.complete(second)).toThrow("injected receipt failure");
    expect(memoryReceipts(f.board).get(second.token)).toMatchObject(usage);
    expect(f.ledger.entries()[1].receipt).toBeNull();
    sqlRun(f.costPath, "DROP TRIGGER fail_receipt");

    const order: boolean[] = [];
    const original = f.ledger.saveClaimReceipt.bind(f.ledger);
    f.ledger.saveClaimReceipt = (id, attempt, receipt) => {
      order.push(memoryReceipts(f.board).has(second.token));
      original(id, attempt, receipt);
    };
    expect(f.board.reconcileCost().settled).toEqual([f.ledger.entries()[1].id]);
    expect(order).toEqual([true]);
    expect(memoryReceipts(f.board).has(second.token)).toBe(false);
    expect(f.ledger.entries()[1].actualMicroUSD).toBe(1000);
    f.ledger.saveClaimReceipt = original;

    // Restart loses process memory; reconciliation settles from the cost database.
    f.publish("restart-settle");
    const third = f.board.claim("worker")!;
    f.board.turn(third).reportUsage?.(usage);
    sqlRun(f.costPath, trigger);
    expect(() => f.board.complete(third)).toThrow("injected settle failure");
    expect(memoryReceipts(f.board).has(third.token)).toBe(true);
    sqlRun(f.costPath, "DROP TRIGGER fail_settle");
    f.board.close();
    f.ledger.close();

    const board = new Board(f.path, "recovery", { retryMs: 0, maxAttempts: 3 });
    const ledger = new CostLedger(f.costPath, "recovery");
    try {
      board.reconcileCost();
      expect(ledger.entries().map((e) => [e.state, e.actualMicroUSD])).toEqual([
        ["settled", 1000],
        ["settled", 1000],
        ["settled", 1000],
      ]);
      for (const e of ledger.entries()) expect(e.receipt).toMatchObject(usage);
      board.complete(third);
      expect(ledger.summary().spentMicroUSD).toBe(3000);
      expect(ledger.summary().heldMicroUSD).toBe(0);
    } finally {
      ledger.close();
      board.close();
    }
  } finally {
    tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("15. repeated reserve for the same job and attempt is idempotent, including the last allowance", () => {
  const f = recoveryFixture({ maxCalls: 2, feeLimitMicroUSD: 20_000 });
  try {
    const input = { jobId: "same-job", attempt: 1, agent: "worker", kind: "primary" as const };
    const first = f.ledger.reserve(input);
    expect(first.ok).toBe(true);
    if (!first.ok) throw Error("unreachable");

    const other = new CostLedger(f.costPath, "recovery");
    try {
      const second = other.reserve(input);
      expect(second.ok).toBe(true);
      if (second.ok) expect(second.id).toBe(first.id);
    } finally {
      other.close();
    }
    expect(f.ledger.entries()).toHaveLength(1);
    expect(f.ledger.summary().heldMicroUSD).toBe(10_000);
    expect(() => f.ledger.reserve({ ...input, agent: "standalone" })).toThrow(
      "cost reservation conflict",
    );

    f.ledger.settle(first.id, { promptTokens: 100, completionTokens: 100 });
    const afterSettle = f.ledger.reserve(input);
    if (!afterSettle.ok) throw Error("duplicate must return the original reservation");
    expect(afterSettle.id).toBe(first.id);
    expect(f.ledger.summary().spentMicroUSD).toBe(1000);

    const next = f.ledger.reserve({ ...input, attempt: 2, kind: "retry" });
    expect(next.ok).toBe(true);
    if (next.ok) expect(next.id).not.toBe(first.id);
    expect(f.ledger.reserve({ ...input, attempt: 2, kind: "retry" }).ok).toBe(true);
    expect(f.ledger.summary().callsUsed).toBe(2);
    expect(f.ledger.isPaused()).toBe(false);
  } finally {
    tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("16. correct cost schema version with a missing column refuses to open without modifying database", () => {
  const f = recoveryFixture();
  try {
    f.board.close();
    f.ledger.close();
    sqlRun(f.costPath, "ALTER TABLE cost_entries DROP COLUMN workflow;");
    expect(sqlGet<{ user_version: number }>(f.costPath, "PRAGMA user_version").user_version).toBe(
      COST_SCHEMA_VERSION,
    );
    const before = readFileSync(f.costPath);
    let caught: unknown;
    try {
      new CostLedger(f.costPath, "recovery");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CostStoreError);
    expect((caught as CostStoreError).code).toBe("COST_SCHEMA_COLUMN_MISSING");
    expect((caught as Error).message).toContain("cost_entries is missing column workflow");
    expect(() => new Board(f.path, "recovery")).toThrow("COST_SCHEMA_COLUMN_MISSING");
    expect(readFileSync(f.costPath).equals(before)).toBe(true);

    sqlRun(f.costPath, "ALTER TABLE cost_entries ADD COLUMN workflow TEXT; DROP TABLE cost_advisor_claims;");
    let missingTable: unknown;
    try {
      new CostLedger(f.costPath, "recovery");
    } catch (error) {
      missingTable = error;
    }
    expect((missingTable as CostStoreError).code).toBe("COST_SCHEMA_TABLE_MISSING");
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("17. policy mismatch does not suppress exhausted alert; each alert kind is deduplicated separately", () => {
  const f = recoveryFixture({ maxCalls: 1 });
  try {
    const first = f.ledger.reserve({ agent: "worker", kind: "primary" });
    if (!first.ok) throw Error("unreachable");
    f.ledger.settle(first.id, { promptTokens: 10, completionTokens: 10, model: "WRONG-MODEL" });
    const exhausted = f.ledger.reserve({ agent: "worker", kind: "primary" });
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) expect(exhausted.paused).toBe(true);
    f.ledger.reserve({ agent: "worker", kind: "primary" });
    expect(f.ledger.alerts().map((a) => a.kind)).toEqual(["policy mismatch", "exhausted"]);
  } finally {
    tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

function advisorCli(f: ReturnType<typeof recoveryFixture>, enabled: boolean, extra = "") {
  const stub = join(f.dir, "advisor-cli.ts");
  const marker = join(f.dir, "advisor-cli-called");
  writeFileSync(
    stub,
    "import { appendFileSync } from 'node:fs';" +
      "appendFileSync(" + JSON.stringify(marker) + ", 'called');" +
      "console.log(JSON.stringify({ok:true,answer:'ok',usage:{promptTokens:100,completionTokens:50}" +
      (enabled
        ? ",advisorUsage:{promptTokens:20,completionTokens:10,provider:'minimax',model:'MiniMax-M4'}"
        : "") +
      extra + "}));",
  );
  const handler = neoHandler({
    executable: process.execPath,
    entrypoint: stub,
    cwd: f.dir,
    env: { HOME: f.dir },
    instruction: "Reply briefly.",
    topic: "out",
    type: "done",
    policy: f.ledger.policy(),
    callKind: enabled ? "advisor" : "primary",
  });
  return { handler, marker };
}

test("18. advisor disabled reserves and settles only the main model", async () => {
  const f = recoveryFixture({ advisorMaxCallMicroUSD: 7000 });
  try {
    f.publish("no-advisor");
    const job = f.board.claim("worker")!;
    const cli = advisorCli(f, false);
    const out = await cli.handler(job, new AbortController().signal, f.board.turn(job));
    expect(f.ledger.entries().map((e) => e.kind)).toEqual(["primary"]);
    expect(f.board.complete(job, out)).toBe(true);
    expect(f.ledger.entries().map((e) => [e.kind, e.state, e.actualMicroUSD])).toEqual([
      ["primary", "settled", 600],
    ]);
    expect(f.ledger.summary().callsUsed).toBe(1);
  } finally {
    tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("19. explicit advisor reserves its own cap and settles separately; missing advisor usage stays pending", async () => {
  const f = recoveryFixture({ advisorMaxCallMicroUSD: 7000, feeLimitMicroUSD: 100_000 });
  try {
    f.publish("advisor");
    const job = f.board.claim("worker")!;
    expect(f.ledger.entries().map((e) => e.kind)).toEqual(["primary"]);
    const ctx = f.board.turn(job);
    ctx.reserveAdvisor?.();
    ctx.reserveAdvisor?.(); // repeated request for the same turn is idempotent
    expect(
      f.ledger.entries().map((e) => [e.kind, e.model, e.reservedMicroUSD, e.state]),
    ).toEqual([
      ["primary", "DeepSeek-Flash", 10_000, "reserved"],
      ["advisor", "MiniMax-M4", 7000, "reserved"],
    ]);
    expect(f.board.reconcileCost()).toEqual({
      released: [], pending: [], settled: [], repaired: [], stopped: [],
    });
    const out = await advisorCli(f, true).handler(job, new AbortController().signal, ctx);
    expect(f.ledger.entries()).toHaveLength(2);

    sqlRun(
      f.costPath,
      "CREATE TRIGGER fail_advisor BEFORE UPDATE OF state ON cost_entries " +
        "WHEN NEW.kind='advisor' AND NEW.state='settled' " +
        "BEGIN SELECT RAISE(ABORT,'advisor settlement failed'); END;",
    );
    expect(() => f.board.complete(job, out)).toThrow("advisor settlement failed");
    expect(f.ledger.entries().map((e) => [e.kind, e.state, e.actualMicroUSD])).toEqual([
      ["primary", "settled", 600],
      ["advisor", "reserved", null],
    ]);
    expect(memoryReceipts(f.board).has(job.token)).toBe(true);
    sqlRun(f.costPath, "DROP TRIGGER fail_advisor");
    f.board.reconcileCost();
    expect(f.ledger.entries().map((e) => [e.kind, e.state, e.actualMicroUSD])).toEqual([
      ["primary", "settled", 600],
      ["advisor", "settled", 500],
    ]);
    expect(memoryReceipts(f.board).has(job.token)).toBe(false);
    expect(f.ledger.summary().spentMicroUSD).toBe(1100);

    f.publish("missing-advisor-usage");
    const missing = f.board.claim("worker")!;
    const missingCtx = f.board.turn(missing);
    missingCtx.reserveAdvisor?.();
    missingCtx.reportUsage?.({ promptTokens: 100, completionTokens: 50 });
    f.board.complete(missing);
    expect(f.ledger.entries().filter((e) => e.job === missing.id).map((e) => [e.kind, e.state])).toEqual([
      ["primary", "settled"],
      ["advisor", "pending"],
    ]);
    expect(f.ledger.summary().heldMicroUSD).toBe(7000);
  } finally {
    tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("20. insufficient advisor fee or call allowance denies dispatch and pauses inference", async () => {
  const cases: Record<string, unknown>[] = [
    { advisorMaxCallMicroUSD: 30_000, maxCalls: 4, feeLimitMicroUSD: 35_000 },
    { advisorMaxCallMicroUSD: 7000, maxCalls: 1, feeLimitMicroUSD: 100_000 },
    { maxCalls: 4, feeLimitMicroUSD: 35_000 }, // derived advisor cap: 10,000 * 5 = 50,000
  ];
  for (const overrides of cases) {
    const f = recoveryFixture(overrides);
    try {
      f.publish("advisor-denied");
      const job = f.board.claim("worker")!;
      const cli = advisorCli(f, true);
      await expect(
        Promise.resolve(cli.handler(job, new AbortController().signal, f.board.turn(job))),
      ).rejects.toThrow("COST_ADVISOR_DENIED");
      expect(existsSync(cli.marker)).toBe(false);
      expect(f.ledger.entries().map((e) => e.kind)).toEqual(["primary"]);
      expect(f.ledger.isPaused()).toBe(true);
      expect(f.ledger.alerts().some((a) => a.kind === "exhausted")).toBe(true);
    } finally {
      tryClean(f);
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
});

function fileHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

type RestoreJournal = Record<string, any>;

function signJournal(journal: RestoreJournal): RestoreJournal {
  const entries = Object.entries(journal)
    .filter(([key]) => key !== "checksum")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    ...journal,
    checksum: createHash("sha256").update(JSON.stringify(entries)).digest("hex"),
  };
}

/** Run a real rollback and kill it after replacing the cost database, before replacing the board. */
function interruptedRestore(withOriginalCost = true) {
  const f = recoveryFixture();
  f.publish("before-backup");
  f.board.close();
  f.ledger.close();
  const backup = join(f.dir, "backup.sqlite");
  Store.migrate(f.path, { to: 5, backupFile: backup });

  if (withOriginalCost) {
    const ledger = new CostLedger(f.costPath, "recovery");
    ledger.reserve({ agent: "worker", kind: "subtask" });
    ledger.close();
  } else {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(f.costPath + suffix, { force: true });
  }
  const beforeVersion = sqlGet<{ user_version: number }>(f.path, "PRAGMA user_version").user_version;

  const preload = join(f.dir, "kill-restore.cjs");
  writeFileSync(
    preload,
    [
      "const fs = require('fs');",
      "const original = fs.renameSync;",
      "fs.renameSync = function(a, b) {",
      "  if (b === process.env.RESTORE_BOARD && String(a).endsWith('.restore.tmp')) process.kill(process.pid, 'SIGKILL');",
      "  return original(a, b);",
      "};",
    ].join("\n"),
  );
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--preload",
      preload,
      resolve(import.meta.dir, "../migrate.ts"),
      "rollback",
      f.path,
      "--backup",
      backup,
    ],
    { env: { ...process.env, RESTORE_BOARD: f.path }, stdout: "pipe", stderr: "pipe" },
  );
  expect(child.signalCode).toBe("SIGKILL");
  const marker = f.path + ".cost-restore";
  expect(existsSync(marker)).toBe(true);
  return { ...f, backup, marker, beforeVersion };
}

function expectRestored(f: ReturnType<typeof interruptedRestore>, withOriginalCost = true) {
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(f.path + ".cost-restore-board")).toBe(false);
  expect(existsSync(f.path + ".cost-restore-cost")).toBe(false);
  expect(sqlGet<{ user_version: number }>(f.path, "PRAGMA user_version").user_version).toBe(
    f.beforeVersion,
  );
  expect(sqlGet<{ n: number }>(f.path, "SELECT count(*) n FROM jobs").n).toBe(1);
  if (withOriginalCost) {
    const ledger = new CostLedger(f.costPath, "recovery");
    try {
      expect(ledger.entries().map((e) => e.kind)).toEqual(["subtask"]);
    } finally {
      ledger.close();
    }
  } else {
    expect(existsSync(f.costPath)).toBe(false);
  }
}

test("21. invalid restore journals are rejected by Store, direct recovery and rollback without changing databases", () => {
  const f = interruptedRestore();
  const pristine = mkdtempSync(join(tmpdir(), "board-restore-pristine-"));
  const reset = (from: string) => {
    for (const name of readdirSync(f.dir)) rmSync(join(f.dir, name), { recursive: true, force: true });
    for (const name of readdirSync(from)) {
      const src = join(from, name);
      if (lstatSync(src).isFile()) writeFileSync(join(f.dir, name), readFileSync(src));
    }
  };
  try {
    for (const name of readdirSync(f.dir))
      writeFileSync(join(pristine, name), readFileSync(join(f.dir, name)));
    const readMarker = () => JSON.parse(readFileSync(f.marker, "utf8")) as RestoreJournal;
    const writeMarker = (value: unknown) => writeFileSync(f.marker, JSON.stringify(signJournal(value as RestoreJournal)));
    const saved = {
      board: f.path + ".cost-restore-board",
      cost: f.path + ".cost-restore-cost",
    };

    const cases: { name: string; change: () => void }[] = [
      { name: "empty object", change: () => writeFileSync(f.marker, "{}") },
      { name: "legacy journal without snapshots", change: () => writeFileSync(f.marker, '{"hadBoard":true,"hadCost":true}') },
      { name: "invalid JSON", change: () => writeFileSync(f.marker, "{") },
      { name: "unknown source", change: () => writeMarker({ ...readMarker(), format: "unknown" }) },
      { name: "different database", change: () => writeMarker({ ...readMarker(), target: f.path + ".other" }) },
      { name: "missing board snapshot", change: () => rmSync(saved.board) },
      { name: "missing cost snapshot", change: () => rmSync(saved.cost) },
      {
        name: "missing both snapshots",
        change: () => {
          rmSync(saved.board);
          rmSync(saved.cost);
        },
      },
      { name: "corrupted board snapshot", change: () => writeFileSync(saved.board, "corrupted") },
      {
        name: "corrupted board snapshot with matching hashes",
        change: () => corruptRestoreSnapshot(f, "board"),
      },
      {
        name: "corrupted cost snapshot with matching hashes",
        change: () => corruptRestoreSnapshot(f, "cost"),
      },
      { name: "string hadBoard", change: () => writeMarker({ ...readMarker(), hadBoard: "false" }) },
      { name: "number hadCost", change: () => writeMarker({ ...readMarker(), hadCost: 1 }) },
      { name: "null hadBoard", change: () => writeMarker({ ...readMarker(), hadBoard: null }) },
      { name: "invalid metadata", change: () => writeMarker({ ...readMarker(), cost: "invalid" }) },
      {
        name: "forged deletion without checksum",
        change: () =>
          writeFileSync(
            f.marker,
            JSON.stringify({ ...readMarker(), hadBoard: false, hadCost: false, board: null, cost: null }),
          ),
      },
      {
        name: "forged deletion with existing snapshots",
        change: () => writeMarker({ ...readMarker(), hadBoard: false, hadCost: false, board: null, cost: null }),
      },
    ];

    for (const c of cases) {
      for (const entry of ["store", "direct", "rollback"] as const) {
        reset(pristine);
        c.change();
        const boardBefore = fileHash(f.path);
        const costBefore = fileHash(f.costPath);
        const markerBefore = readFileSync(f.marker);
        let error = "";
        if (entry === "rollback") {
          const result = migrateCli("rollback", f.path, "--backup", f.backup);
          expect(result.code).not.toBe(0);
          error = result.stderr;
        } else {
          try {
            if (entry === "store") {
              const store = new Store(f.path, "recovery", { retryMs: 0, maxAttempts: 3 });
              store.close();
            } else recoverCostRestore(f.path);
          } catch (e) {
            error = e instanceof Error ? e.message : String(e);
          }
        }
        expect({ case: c.name, entry, error: error.split(":")[0].replace(/^.*?(COST_RESTORE_INVALID).*$/, "$1") })
          .toEqual({ case: c.name, entry, error: "COST_RESTORE_INVALID" });
        expect(fileHash(f.path)).toBe(boardBefore);
        expect(fileHash(f.costPath)).toBe(costBefore);
        expect(existsSync(f.marker)).toBe(true);
        expect(readFileSync(f.marker).equals(markerBefore)).toBe(true);
      }
    }
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
    rmSync(pristine, { recursive: true, force: true });
  }
});

function corruptRestoreSnapshot(
  f: ReturnType<typeof interruptedRestore>,
  kind: "board" | "cost",
) {
  const saved = f.path + ".cost-restore-" + kind;
  const data = readFileSync(saved);
  // Keep the SQLite file header, but destroy the first schema page.
  data.fill(0xff, 100, Math.min(data.length, 4096));
  for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(saved + suffix, { force: true });
  writeFileSync(saved, data);
  const journal = JSON.parse(readFileSync(f.marker, "utf8")) as RestoreJournal;
  journal[kind] = { db: fileHash(saved), wal: null, shm: null, journal: null };
  writeFileSync(f.marker, JSON.stringify(signJournal(journal)));
}

test("22. valid interrupted restores recover both databases through every recovery entry", () => {
  for (const entry of ["store", "direct", "rollback"] as const) {
    const f = interruptedRestore();
    try {
      if (entry === "store") {
        new Store(f.path, "recovery", { retryMs: 0, maxAttempts: 3 }).close();
        expectRestored(f);
      } else if (entry === "direct") {
        recoverCostRestore(f.path);
        expectRestored(f);
      } else {
        // Stop once rollback has recovered the interrupted restore, before it starts another one.
        const preload = join(f.dir, "observe-recovery.cjs");
        writeFileSync(
          preload,
          [
            "const fs = require('fs');",
            "const original = fs.rmSync;",
            "fs.rmSync = function(p, ...args) {",
            "  const result = original(p, ...args);",
            "  if (p === process.env.RESTORE_BOARD + '.cost-restore') process.kill(process.pid, 'SIGKILL');",
            "  return result;",
            "};",
          ].join("\n"),
        );
        const child = Bun.spawnSync(
          [
            process.execPath,
            "--preload",
            preload,
            resolve(import.meta.dir, "../migrate.ts"),
            "rollback",
            f.path,
            "--backup",
            f.backup,
          ],
          { env: { ...process.env, RESTORE_BOARD: f.path }, stdout: "pipe", stderr: "pipe" },
        );
        expect(child.signalCode).toBe("SIGKILL");
        expect(sqlGet<{ user_version: number }>(f.path, "PRAGMA user_version").user_version).toBe(
          f.beforeVersion,
        );
        expect(sqlGet<{ n: number }>(f.path, "SELECT count(*) n FROM jobs").n).toBe(1);
        const ledger = new CostLedger(f.costPath, "recovery");
        try {
          expect(ledger.entries().map((e) => e.kind)).toEqual(["subtask"]);
        } finally {
          ledger.close();
        }
        const again = migrateCli("rollback", f.path, "--backup", f.backup);
        expect(again.code).toBe(0);
        expect(sqlGet<{ user_version: number }>(f.path, "PRAGMA user_version").user_version).toBe(4);
      }
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  }

  // If the cost database did not exist before the interrupted restore, recovery removes the restored one.
  const f = interruptedRestore(false);
  try {
    expect(existsSync(f.costPath)).toBe(true);
    recoverCostRestore(f.path);
    expectRestored(f, false);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("23. reconciliation without budget returns the job to ready and pauses until topup", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-cost-repair-pause-"));
  const path = join(dir, "board.sqlite");
  const board = new Board(path, "repair", { retryMs: 0, maxAttempts: 1 });
  let ledger: CostLedger | undefined;
  try {
    board.register({ agent: "boss", read: ["out"], publish: ["work"] });
    board.register({ agent: "worker", read: ["work"], publish: ["out"] });
    board.subscribe({ agent: "worker", name: "do", all: [{ topic: "work", type: "task" }] });
    board.publish("boss", { topic: "work", type: "task", summary: "one" }, "one");
    board.dispatch();
    const unfunded = board.claim("worker")!;
    expect(unfunded).not.toBeNull();
    expect(unfunded.attempt).toBe(1);

    ledger = CostLedger.create(costLedgerPath(path), "repair");
    ledger.configure(makePolicy({ maxCalls: 1 }));
    const used = ledger.reserve({ agent: "standalone", kind: "subtask" });
    if (!used.ok) throw Error("unreachable");
    ledger.settle(used.id, { promptTokens: 1, completionTokens: 1 });

    board.attachCost(ledger);
    expect(sqlGet(path, "SELECT state,token,expires FROM jobs")).toEqual({
      state: "ready",
      token: null,
      expires: null,
    });
    expect(board.renew(unfunded)).toBe(false);
    expect(board.inferencePaused()).toBe(true);
    expect(ledger.alerts().some((a) => a.kind === "exhausted")).toBe(true);
    expect(board.claim("worker")).toBeNull();

    board.costDecision("operator", "topup", { addCalls: 1 });
    expect(board.inferencePaused()).toBe(false);
    const resumed = board.claim("worker")!;
    expect(resumed).not.toBeNull();
    expect(resumed.id).toBe(unfunded.id);
    expect(ledger.claimEntry(resumed.id, resumed.attempt)?.state).toBe("reserved");
    board.turn(resumed).reportUsage?.({ promptTokens: 10, completionTokens: 10 });
    expect(board.complete(resumed, { topic: "out", type: "done", summary: "continued" })).toBe(true);
    expect(board.status().jobs[0].state).toBe("done");
  } finally {
    board.close();
    ledger?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("24. reconciliation marks an unreserved job dead only when its lease expired and attempts are exhausted", () => {
  for (const maxAttempts of [1, 2]) {
    const dir = mkdtempSync(join(tmpdir(), "board-cost-repair-expired-"));
    const path = join(dir, "board.sqlite");
    const board = new Board(path, "repair", { retryMs: 0, maxAttempts });
    let ledger: CostLedger | undefined;
    try {
      board.register({ agent: "boss", read: ["out"], publish: ["work"] });
      board.register({ agent: "worker", read: ["work"], publish: ["out"] });
      board.subscribe({ agent: "worker", name: "do", all: [{ topic: "work", type: "task" }] });
      board.publish("boss", { topic: "work", type: "task", summary: "one" }, "one");
      board.dispatch();
      expect(board.claim("worker")).not.toBeNull();
      sqlRun(path, "UPDATE jobs SET expires=0 WHERE state='running'");
      ledger = CostLedger.create(costLedgerPath(path), "repair");
      ledger.configure(makePolicy({ maxCalls: 1 }));
      board.attachCost(ledger);
      expect(board.status().jobs[0].state).toBe(maxAttempts === 1 ? "dead" : "ready");
    } finally {
      board.close();
      ledger?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("25. manual resolution above the fee limit pauses inference and records an overrun alert", () => {
  // Reserve the full fee limit so resolving exactly 15,000 exhausts the budget without a single-call overrun.
  const f = recoveryFixture({ maxCalls: 5, maxCallMicroUSD: 15_000, feeLimitMicroUSD: 15_000 });
  try {
    const first = f.ledger.reserve({ agent: "worker", kind: "primary" });
    if (!first.ok) throw Error("unreachable");
    f.ledger.settle(first.id, null);
    f.ledger.decide("operator", "resolve", { id: first.id, actualMicroUSD: 15_000 });
    expect(f.ledger.isPaused()).toBe(true);
    expect(sqlGet(f.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
      paused: 1,
      pause_reason: "exhausted",
    });
    expect(f.ledger.alerts().filter((a) => a.kind === "exhausted")).toHaveLength(1);
    expect(f.ledger.alerts().filter((a) => a.kind === "overrun")).toHaveLength(0);

    // Use another fixture because the first settlement consumed the full fee limit.
  } finally {
    tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }

  const g = recoveryFixture({ maxCalls: 5, maxCallMicroUSD: 10_000, feeLimitMicroUSD: 15_000 });
  try {
    const pending = g.ledger.reserve({ agent: "worker", kind: "primary" });
    if (!pending.ok) throw Error("unreachable");
    g.ledger.settle(pending.id, null);
    const summary = g.board.costDecision("operator", "resolve", {
      id: pending.id,
      actualMicroUSD: 16_000,
    });
    expect(summary.paused).toBe(true);
    expect(summary.spentMicroUSD).toBe(16_000);
    expect(summary.principalCents).toBe(1_000_000);
    expect(sqlGet(g.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
      paused: 1,
      pause_reason: "overrun",
    });
    expect(g.ledger.alerts().filter((a) => a.kind === "overrun")).toHaveLength(1);
    expect(g.ledger.reserve({ agent: "worker", kind: "primary" }).ok).toBe(false);
  } finally {
    tryClean(g);
    rmSync(g.dir, { recursive: true, force: true });
  }
});

test("26. settling exactly to the fee limit pauses immediately with an exhausted alert and denies the next reservation", () => {
  const f = recoveryFixture({ maxCalls: 5, maxCallMicroUSD: 10_000, feeLimitMicroUSD: 10_000 });
  try {
    const first = f.ledger.reserve({ agent: "worker", kind: "primary" });
    if (!first.ok) throw Error("unreachable");
    expect(first.reservedMicroUSD).toBe(10_000);
    // 1,000 * 2 + 1,000 * 8 = 10,000 microUSD: exactly the fee limit.
    const settled = f.ledger.settle(first.id, { promptTokens: 1_000, completionTokens: 1_000 });
    expect(settled?.actualMicroUSD).toBe(10_000);
    expect(f.ledger.summary().spentMicroUSD).toBe(10_000);
    expect(f.ledger.summary().remainingMicroUSD).toBe(0);
    expect(f.ledger.isPaused()).toBe(true);
    expect(f.board.inferencePaused()).toBe(true);
    expect(f.ledger.alerts().filter((a) => a.kind === "exhausted")).toHaveLength(1);
    expect(sqlGet(f.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
      paused: 1,
      pause_reason: "exhausted",
    });
    const next = f.ledger.reserve({ agent: "worker", kind: "primary" });
    expect(next.ok).toBe(false);
    if (!next.ok) expect(next.paused).toBe(true);
    expect(f.ledger.alerts().filter((a) => a.kind === "exhausted")).toHaveLength(1);

    // A board job waiting for dispatch stays ready (paused), never dead, and resumes after topup.
    f.publish("after-exact-exhaustion");
    expect(f.board.claim("worker")).toBeNull();
    expect(f.board.status().jobs.map((j) => j.state)).toEqual(["ready"]);
    f.board.costDecision("operator", "topup", { addFeeMicroUSD: 10_000 });
    expect(f.board.inferencePaused()).toBe(false);
    const resumed = f.board.claim("worker")!;
    expect(resumed).not.toBeNull();
    expect(f.ledger.claimEntry(resumed.id, resumed.attempt)?.state).toBe("reserved");
  } finally {
    tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("27. a single call costing more than its reservation alerts overrun and pauses until the operator acts, for advisor and main calls", () => {
  // Advisor reserved 1,000 microUSD, actual 110 * 10 = 1,100 microUSD; cumulative stays below the limit.
  const f = recoveryFixture({
    advisorMaxCallMicroUSD: 1_000,
    maxCalls: 6,
    maxCallMicroUSD: 10_000,
    feeLimitMicroUSD: 100_000,
  });
  try {
    f.publish("advisor-overrun");
    const job = f.board.claim("worker")!;
    expect(job).not.toBeNull();
    const ctx = f.board.turn(job);
    ctx.reserveAdvisor?.();
    const advisor = f.ledger.advisorEntry(job.id, job.attempt)!;
    expect(f.ledger.entries().find((e) => e.id === advisor.id)?.reservedMicroUSD).toBe(1_000);
    ctx.reportUsage?.({
      promptTokens: 100,
      completionTokens: 50,
      advisorUsage: { promptTokens: 110, completionTokens: 0 },
    });
    expect(f.board.complete(job, { topic: "out", type: "done", summary: "advisor overrun" })).toBe(true);
    const advisorRow = f.ledger.entries().find((e) => e.id === advisor.id)!;
    expect([advisorRow.state, advisorRow.actualMicroUSD]).toEqual(["settled", 1_100]);
    expect(f.ledger.summary().spentMicroUSD).toBeLessThan(100_000);
    expect(f.ledger.alerts().filter((a) => a.kind === "overrun")).toHaveLength(1);
    expect(f.ledger.isPaused()).toBe(true);
    expect(sqlGet(f.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
      paused: 1,
      pause_reason: "overrun",
    });

    // Later calls are not approved while paused; the waiting job stays ready, never dead.
    expect(f.ledger.reserve({ agent: "standalone", kind: "subtask" }).ok).toBe(false);
    f.publish("after-advisor-overrun");
    expect(f.board.claim("worker")).toBeNull();
    expect(f.board.status().jobs.find((j) => j.id !== job.id)?.state).toBe("ready");
    f.board.reconcileCost();
    expect(f.ledger.isPaused()).toBe(true);
    expect(f.board.status().jobs.find((j) => j.id !== job.id)?.state).toBe("ready");

    // Operator handles the overrun pause.
    f.board.costDecision("operator", "resume");
    expect(f.board.inferencePaused()).toBe(false);
    const resumed = f.board.claim("worker")!;
    expect(resumed).not.toBeNull();
    expect(resumed.id).not.toBe(job.id);
  } finally {
    tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }

  // Ordinary inference: reserved 10,000, actual 1,000 * 2 + 1,500 * 8 = 14,000; cumulative below the limit.
  const g = recoveryFixture({ maxCalls: 6, maxCallMicroUSD: 10_000, feeLimitMicroUSD: 100_000 });
  try {
    const call = g.ledger.reserve({ agent: "worker", kind: "primary" });
    if (!call.ok) throw Error("unreachable");
    const settled = g.ledger.settle(call.id, { promptTokens: 1_000, completionTokens: 1_500 });
    expect(settled?.actualMicroUSD).toBe(14_000);
    expect(settled?.overrunMicroUSD).toBe(4_000);
    expect(g.ledger.alerts().filter((a) => a.kind === "overrun")).toHaveLength(1);
    expect(g.ledger.isPaused()).toBe(true);
    expect(sqlGet(g.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
      paused: 1,
      pause_reason: "overrun",
    });
    // Settling again is idempotent and does not duplicate the alert.
    g.ledger.settle(call.id, { promptTokens: 1_000, completionTokens: 1_500 });
    expect(g.ledger.alerts().filter((a) => a.kind === "overrun")).toHaveLength(1);
    const denied = g.ledger.reserve({ agent: "worker", kind: "primary" });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.reason).toBe("inference paused");

    g.publish("after-main-overrun");
    expect(g.board.claim("worker")).toBeNull();
    expect(g.board.status().jobs.map((j) => j.state)).toEqual(["ready"]);
    g.board.costDecision("operator", "topup", { addFeeMicroUSD: 10_000 });
    expect(g.board.inferencePaused()).toBe(false);
    expect(g.board.claim("worker")).not.toBeNull();
  } finally {
    tryClean(g);
    rmSync(g.dir, { recursive: true, force: true });
  }
});

test("28. manual resolution above the entry's reservation alerts overrun and pauses until the operator resumes", () => {
  const f = recoveryFixture({
    advisorMaxCallMicroUSD: 1_000,
    maxCalls: 6,
    maxCallMicroUSD: 10_000,
    feeLimitMicroUSD: 100_000,
  });
  try {
    // Another entry with a larger reservation stays open, so the check must use this entry's own reservation.
    const other = f.ledger.reserve({ agent: "other", kind: "primary" });
    if (!other.ok) throw Error("unreachable");
    const pending = f.ledger.reserve({ agent: "worker", kind: "advisor", explicit: true });
    if (!pending.ok) throw Error("unreachable");
    expect(pending.reservedMicroUSD).toBe(1_000);
    f.ledger.settle(pending.id, null);
    expect(f.ledger.isPaused()).toBe(false);

    const summary = f.board.costDecision("operator", "resolve", {
      id: pending.id,
      actualMicroUSD: 1_100,
    });
    expect(summary.spentMicroUSD).toBe(1_100);
    expect(summary.committedMicroUSD).toBeLessThan(100_000);
    expect(summary.paused).toBe(true);
    expect(f.ledger.alerts().filter((a) => a.kind === "overrun")).toHaveLength(1);
    expect(f.ledger.alerts().filter((a) => a.kind === "exhausted")).toHaveLength(0);
    expect(sqlGet(f.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
      paused: 1,
      pause_reason: "overrun",
    });

    const denied = f.ledger.reserve({ agent: "worker", kind: "primary" });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.reason).toBe("inference paused");
    f.publish("after-manual-overrun");
    expect(f.board.claim("worker")).toBeNull();
    f.board.reconcileCost();
    expect(f.board.inferencePaused()).toBe(true);
    expect(f.board.status().jobs.map((j) => j.state)).toEqual(["ready"]);

    f.board.costDecision("operator", "resume");
    expect(f.board.inferencePaused()).toBe(false);
    const next = f.ledger.reserve({ agent: "standalone", kind: "subtask" });
    expect(next.ok).toBe(true);
    expect(f.board.claim("worker")).not.toBeNull();
  } finally {
    tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("29. manual resolution above its reservation keeps the overrun pause when the total reaches the fee limit", () => {
  for (const actual of [15_000, 16_000]) {
    const f = recoveryFixture({ maxCalls: 5, maxCallMicroUSD: 10_000, feeLimitMicroUSD: 15_000 });
    try {
      const pending = f.ledger.reserve({ agent: "worker", kind: "primary" });
      if (!pending.ok) throw Error("unreachable");
      expect(pending.reservedMicroUSD).toBe(10_000);
      f.ledger.settle(pending.id, null);
      const summary = f.ledger.decide("operator", "resolve", { id: pending.id, actualMicroUSD: actual });
      expect(summary.paused).toBe(true);
      expect(summary.spentMicroUSD).toBe(actual);
      expect(sqlGet(f.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
        paused: 1,
        pause_reason: "overrun",
      });
      expect(f.ledger.alerts().filter((a) => a.kind === "overrun")).toHaveLength(1);
      expect(f.ledger.alerts().filter((a) => a.kind === "exhausted")).toHaveLength(1);
      f.board.reconcileCost();
      expect(sqlGet(f.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
        paused: 1,
        pause_reason: "overrun",
      });
      expect(f.ledger.reserve({ agent: "worker", kind: "primary" }).ok).toBe(false);
    } finally {
      tryClean(f);
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
});

test("30. manual resolution equal to its reservation below the fee limit does not pause; later manual exhaustion does", () => {
  const f = recoveryFixture({ maxCalls: 5, maxCallMicroUSD: 10_000, feeLimitMicroUSD: 15_000 });
  try {
    const first = f.ledger.reserve({ agent: "worker", kind: "primary" });
    if (!first.ok) throw Error("unreachable");
    f.ledger.settle(first.id, null);
    f.ledger.decide("operator", "resolve", { id: first.id, actualMicroUSD: 5_000 });
    expect(f.ledger.isPaused()).toBe(false);

    const second = f.ledger.reserve({ agent: "worker", kind: "primary" });
    if (!second.ok) throw Error("unreachable");
    expect(second.reservedMicroUSD).toBe(10_000);
    expect(f.ledger.isPaused()).toBe(false);
    f.ledger.settle(second.id, null);
    f.ledger.decide("operator", "resolve", { id: second.id, actualMicroUSD: 10_000 });
    expect(sqlGet(f.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
      paused: 1,
      pause_reason: "exhausted",
    });
    expect(f.ledger.alerts().map((a) => a.kind)).toEqual(["exhausted"]);
  } finally {
    tryClean(f);
    rmSync(f.dir, { recursive: true, force: true });
  }

  const g = recoveryFixture({ maxCalls: 5, maxCallMicroUSD: 10_000, feeLimitMicroUSD: 50_000 });
  try {
    const pending = g.ledger.reserve({ agent: "worker", kind: "primary" });
    if (!pending.ok) throw Error("unreachable");
    g.ledger.settle(pending.id, null);
    g.ledger.decide("operator", "resolve", { id: pending.id, actualMicroUSD: pending.reservedMicroUSD });
    expect(g.ledger.isPaused()).toBe(false);
    expect(g.ledger.alerts()).toHaveLength(0);
  } finally {
    tryClean(g);
    rmSync(g.dir, { recursive: true, force: true });
  }
});

for (const mode of ["automatic", "manual"] as const) {
  test((mode === "automatic" ? "31" : "32") + ". " + mode + " settlement below the settled fee limit does not pause while other reservations fill the limit, and budget frees up later", () => {
    for (const secondActual of [0, 4_000]) {
      const f = recoveryFixture({ maxCalls: 6, maxCallMicroUSD: 10_000, feeLimitMicroUSD: 20_000 });
      try {
        const first = f.ledger.reserve({ agent: "one", kind: "primary" });
        const second = f.ledger.reserve({ agent: "two", kind: "primary" });
        if (!first.ok || !second.ok) throw Error("unreachable");
        expect([first.reservedMicroUSD, second.reservedMicroUSD]).toEqual([10_000, 10_000]);
        expect(f.ledger.summary().committedMicroUSD).toBe(20_000);
        const finish = (id: string, actual: number) => {
          if (mode === "manual") {
            f.ledger.settle(id, null);
            f.board.costDecision("operator", "resolve", { id, actualMicroUSD: actual });
          } else {
            // Input price is 2 microUSD per prompt token.
            expect(f.ledger.settle(id, { promptTokens: actual / 2, completionTokens: 0 })?.actualMicroUSD).toBe(actual);
          }
        };

        finish(first.id, 10_000);
        expect(f.ledger.summary().spentMicroUSD).toBe(10_000);
        expect(f.ledger.summary().heldMicroUSD).toBe(10_000);
        expect(f.ledger.summary().committedMicroUSD).toBe(20_000);
        expect(sqlGet(f.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
          paused: 0,
          pause_reason: null,
        });
        expect(f.ledger.alerts()).toHaveLength(0);

        finish(second.id, secondActual);
        expect(f.ledger.summary().spentMicroUSD).toBe(10_000 + secondActual);
        expect(f.ledger.summary().heldMicroUSD).toBe(0);
        f.board.reconcileCost();
        expect(f.ledger.isPaused()).toBe(false);
        expect(f.board.inferencePaused()).toBe(false);
        expect(f.ledger.alerts()).toHaveLength(0);

        if (secondActual === 0) {
          expect(f.ledger.summary().remainingMicroUSD).toBe(10_000);
          expect(f.ledger.reserve({ agent: "three", kind: "primary" }).ok).toBe(true);
        } else {
          // Remaining 6,000 is insufficient for another 10,000 reservation:
          // the existing reserve path pauses and alerts.
          const next = f.ledger.reserve({ agent: "three", kind: "primary" });
          expect(next.ok).toBe(false);
          if (!next.ok) expect(next.reason).toBe("fee limit reached");
          expect(sqlGet(f.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
            paused: 1,
            pause_reason: "exhausted",
          });
          expect(f.ledger.alerts().filter((a) => a.kind === "exhausted")).toHaveLength(1);
        }
      } finally {
        tryClean(f);
        rmSync(f.dir, { recursive: true, force: true });
      }
    }
  });

  test((mode === "automatic" ? "33" : "34") + ". " + mode + " settlement of two full reservations pauses immediately when settled cost reaches the fee limit", () => {
    const f = recoveryFixture({ maxCalls: 6, maxCallMicroUSD: 10_000, feeLimitMicroUSD: 20_000 });
    try {
      const first = f.ledger.reserve({ agent: "one", kind: "primary" });
      const second = f.ledger.reserve({ agent: "two", kind: "primary" });
      if (!first.ok || !second.ok) throw Error("unreachable");
      expect(f.ledger.summary().committedMicroUSD).toBe(20_000);
      const finish = (id: string) => {
        if (mode === "manual") {
          f.ledger.settle(id, null);
          f.board.costDecision("operator", "resolve", { id, actualMicroUSD: 10_000 });
        } else {
          f.ledger.settle(id, { promptTokens: 5_000, completionTokens: 0 });
        }
      };
      finish(first.id);
      expect(f.ledger.isPaused()).toBe(false);
      expect(f.ledger.alerts().filter((a) => a.kind === "exhausted")).toHaveLength(0);

      finish(second.id);
      expect(f.ledger.summary().spentMicroUSD).toBe(20_000);
      expect(sqlGet(f.costPath, "SELECT paused,pause_reason FROM cost_account")).toEqual({
        paused: 1,
        pause_reason: "exhausted",
      });
      expect(f.ledger.alerts().map((a) => a.kind)).toEqual(["exhausted"]);
      expect(f.ledger.reserve({ agent: "three", kind: "primary" }).ok).toBe(false);
    } finally {
      tryClean(f);
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
}
