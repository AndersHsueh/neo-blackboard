import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { BOARD_DEFAULT_SCHEMA_VERSION } from "../src/storage";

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
  const ledger = new CostLedger(ledgerPath, "shop-iso");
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
  const ledger = new CostLedger(join(dir, "cost.sqlite"), "shop-pending");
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
  const costPath = join(dir, "race.cost.sqlite");
  const ledger = new CostLedger(costPath, "shop-race");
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
  const board = new Board(join(dir, "board.sqlite"), "shop-exhaust", { retryMs: 5 });
  const ledger = new CostLedger(costLedgerPath(join(dir, "board.sqlite")), "shop-exhaust");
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
  const board = new Board(join(dir, "board.sqlite"), "shop-real", { maxAttempts: 1 });
  const ledger = new CostLedger(costLedgerPath(join(dir, "board.sqlite")), "shop-real");
  const policy = makePolicy({
    provider: "minimax",
    model: "DeepSeek-Flash",
    maxCalls: 5,
    maxCallMicroUSD: 10_000,
    feeLimitMicroUSD: 50_000,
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
      expect(requests.at(-1)?.tools).toContain("advisor");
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
