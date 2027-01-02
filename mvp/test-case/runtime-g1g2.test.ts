import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Board } from "../src/board";
import { ExecHost, type ExecHostInternalOptions } from "../src/exec-host";
import {
  startModelStandin,
  writeStandinPolicy,
  writeStandinSettings,
  type ModelStandin,
} from "../src/model-standin";
import { defaultTier } from "../src/notify";
import { computeDeliverableHash, createDeliverableHandler, getDeliverableReviewFailure } from "../src/deliverable";
import { Runtime } from "../src/runtime";
import {
  loadRuntimeConfig,
  DEFAULT_REVIEW_TIMEOUT_MS,
  normalizeRuntimeConfig,
  validateRuntimeSettingsDir,
  type DeliverableContext,
  type DeliverableReview,
  type DeliverableReviewsProvider,
  type RuntimeActorLike,
  type RuntimeConfig,
} from "../src/runtime-config";
import { BOARD_SCHEMA_VERSION } from "../src/storage";

const dirs: string[] = [];
const standins: ModelStandin[] = [];

// Runtime config rejects world-writable ancestors such as /tmp; keep test data in the ignored worktree .data dir.
const testTempParent = resolve(import.meta.dir, "../.data");

function mkDir(prefix: string): string {
  mkdirSync(testTempParent, { recursive: true, mode: 0o700 });
  const d = mkdtempSync(join(testTempParent, prefix));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
}

function setupOrg(board: Board, roles: Record<string, string>) {
  board.contracts.createOrganization({
    v: 2,
    project: "demo",
    org: "acme",
    by: "boss",
    roles: Object.fromEntries(Object.keys(roles).map((k) => [k, ["submit"]])),
  });
}

function appointRole(board: Board, role: string, agent: string) {
  board.contracts.appoint({ v: 2, project: "demo", org: "acme", role, agent, by: "boss" });
}

function makeMigratedBoard(dir: string, project = "demo"): string {
  const dbPath = join(dir, project + ".sqlite");
  const init = new Board(dbPath, project);
  init.close();
  Board.migrate(dbPath, { to: BOARD_SCHEMA_VERSION });
  return dbPath;
}

function writeConfigFile(dir: string, filename: string, obj: unknown, mode = 0o600): string {
  const filePath = join(dir, filename);
  writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n", { mode });
  chmodSync(filePath, mode);
  return filePath;
}

async function waitFor(fn: () => boolean, timeoutMs = 15_000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(stepMs);
  }
  throw Error("timed out waiting for condition");
}

function collectFilesText(dir: string): string {
  if (!existsSync(dir)) return "";
  let out = "";
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out += collectFilesText(full);
    else if (entry.isFile()) out += readFileSync(full, "utf8") + "\n";
  }
  return out;
}

afterEach(() => {
  while (standins.length) standins.pop()!.stop();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

test("#33 model stand-in serves Anthropic /v1/models and /v1/messages (SSE & JSON) for text, tool_use, multi-tool, auth, and errors", async () => {
  const standin = startModelStandin({
    apiKey: "sk-standin-secret-999",
    model: "claude-standin-1",
    steps: [
      { type: "text", text: "hello json", usage: { inputTokens: 10, outputTokens: 5 } },
      { type: "text", text: "hello sse", usage: { inputTokens: 12, outputTokens: 6 } },
      {
        type: "tool_use",
        id: "toolu_1",
        name: "ws_write",
        input: { path: "index.html", content: "<h1>hi</h1>" },
      },
      {
        type: "tool_calls",
        calls: [
          { id: "toolu_a", name: "ws_list", input: {} },
          { id: "toolu_b", name: "ws_read", input: { path: "index.html" } },
        ],
      },
      { type: "error", status: 500, errorType: "server_error", message: "boom" },
    ],
  });
  standins.push(standin);

  // 1. Missing/wrong key -> 401
  const unauth = await fetch(standin.url + "/v1/models");
  expect(unauth.status).toBe(401);

  // 2. /v1/models with valid key
  const modelsRes = await fetch(standin.url + "/v1/models", {
    headers: { "x-api-key": standin.apiKey },
  });
  expect(modelsRes.status).toBe(200);
  const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
  expect(modelsJson.data[0]?.id).toBe("claude-standin-1");

  // 3. Non-streaming JSON text
  const r1 = await fetch(standin.url + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": standin.apiKey },
    body: JSON.stringify({
      model: standin.model,
      stream: false,
      messages: [{ role: "user", content: "ping" }],
      tools: [{ name: "ws_write", description: "write", input_schema: { type: "object" } }],
    }),
  });
  expect(r1.status).toBe(200);
  const j1 = (await r1.json()) as { content: Array<{ type: string; text?: string }>; stop_reason: string };
  expect(j1.stop_reason).toBe("end_turn");
  expect(j1.content[0]?.text).toBe("hello json");
  expect(standin.requests[0]?.toolNames).toEqual(["ws_write"]);
  expect(standin.requests[0]?.hasApiKey).toBe(true);

  // 4. Streaming SSE text
  const r2 = await fetch(standin.url + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + standin.apiKey },
    body: JSON.stringify({ model: standin.model, stream: true, messages: [{ role: "user", content: "sse" }] }),
  });
  expect(r2.status).toBe(200);
  const sseText = await r2.text();
  expect(sseText).toContain("event: message_start");
  expect(sseText).toContain('"text_delta","text":"hello sse"');
  expect(sseText).toContain("event: message_stop");

  // 5. Streaming tool_use
  const r3 = await fetch(standin.url + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": standin.apiKey },
    body: JSON.stringify({ model: standin.model, stream: true, messages: [{ role: "user", content: "tool" }] }),
  });
  const sseTool = await r3.text();
  expect(sseTool).toContain('"type":"tool_use","id":"toolu_1","name":"ws_write"');
  expect(sseTool).toContain('"stop_reason":"tool_use"');

  // 6. Non-streaming multi-tool
  const r4 = await fetch(standin.url + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": standin.apiKey },
    body: JSON.stringify({ model: standin.model, stream: false, messages: [{ role: "user", content: "multi" }] }),
  });
  const j4 = (await r4.json()) as { content: Array<{ type: string; name?: string }>; stop_reason: string };
  expect(j4.stop_reason).toBe("tool_use");
  expect(j4.content.map((b) => b.name)).toEqual(["ws_list", "ws_read"]);

  // 7. Error response
  const r5 = await fetch(standin.url + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": standin.apiKey },
    body: JSON.stringify({ model: standin.model, stream: false, messages: [{ role: "user", content: "err" }] }),
  });
  expect(r5.status).toBe(500);
});

test("#33 G1 Runtime addHandler and removeHandler affect only future claims without interrupting running jobs", async () => {
  const dir = mkDir("nb-i33-rt-");
  const dbPath = join(dir, "rt.sqlite");
  const board = new Board(dbPath, "demo");
  board.register({ agent: "boss", read: ["room", "reports"], publish: ["room", "reports"] });
  board.register({ agent: "maker1", read: ["room", "reports"], publish: ["room", "reports"] });
  board.subscribe({ agent: "maker1", name: "tasks", all: [{ topic: "room", type: "task" }] });

  const rt = new Runtime(board, {}, { scanMs: 50, timeoutMs: 10_000 });
  rt.start();

  try {
    board.publish("boss", { topic: "room", type: "task", summary: "job-1" }, "k1");
    await Bun.sleep(100);
    expect(rt.hasHandler("maker1")).toBe(false);
    expect(board.liveStatus().jobs.filter((j) => j.state === "ready").length).toBe(1);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let startedFirst!: () => void;
    const firstStarted = new Promise<void>((r) => {
      startedFirst = r;
    });
    const handled: string[] = [];

    rt.addHandler("maker1", async (input) => {
      handled.push(input.inputs[0]!.summary);
      if (input.inputs[0]!.summary === "job-1") {
        startedFirst();
        await firstGate;
      }
      return { topic: "reports", type: "result", summary: "done:" + input.inputs[0]!.summary };
    });

    await firstStarted;
    expect(rt.isRunning("maker1")).toBe(true);

    // Queue a second job and remove handler while job-1 is still running.
    board.publish("boss", { topic: "room", type: "task", summary: "job-2" }, "k2");
    expect(rt.removeHandler("maker1")).toBe(true);
    expect(rt.hasHandler("maker1")).toBe(false);
    expect(rt.isRunning("maker1")).toBe(true);

    // Release job-1: it must complete normally, while job-2 stays ready.
    releaseFirst();
    await waitFor(() => !rt.isRunning("maker1"));
    await Bun.sleep(120);
    expect(handled).toEqual(["job-1"]);
    const results1 = board.history().filter((e) => e.topic === "reports" && e.type === "result");
    expect(results1.map((e) => e.summary)).toEqual(["done:job-1"]);
    expect(board.liveStatus().jobs.filter((j) => j.state === "ready").length).toBe(1);

    // Re-adding handler claims job-2.
    rt.addHandler("maker1", async (input) => {
      handled.push(input.inputs[0]!.summary);
      return { topic: "reports", type: "result", summary: "done:" + input.inputs[0]!.summary };
    });
    await waitFor(
      () => board.history().filter((e) => e.topic === "reports" && e.type === "result").length === 2,
    );
    expect(handled).toEqual(["job-1", "job-2"]);
  } finally {
    await rt.stop();
    board.close();
  }
});

test("#33 G1 runtime-config validates permissions (0600/0640), rejects symlinks, secret keys, and shell toolTier", () => {
  const dir = mkDir("nb-i33-cfg-");
  const standin = startModelStandin();
  standins.push(standin);
  const settingsDir = join(dir, "settings");
  writeStandinSettings(settingsDir, standin);
  const policyFile = join(dir, "policy.json");
  writeStandinPolicy(policyFile, standin);

  const baseCfg = {
    org: "acme",
    neoSource: resolve(process.env.NEO_SOURCE_DIR ?? "/workspace/nb-eval/base/neo"),
    settingsDir,
    policyFile,
    workspaceRoot: join(dir, "workspaces"),
    roles: {
      maker: {
        systemPrompt: "You are a maker.",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "workspace",
        turnTimeoutMs: 15_000,
      },
    },
    deploy: {
      dir: join(dir, "deploy"),
      allowedFiles: ["index.html"],
      maxBytes: 65536,
      checkUrl: "http://127.0.0.1:8080/index.html",
      expectedText: "Hello",
    },
    manager: "steve",
    limits: { maxConcurrency: 2, workerIdleMs: 30_000, scanIntervalMs: 2_000 },
  };

  // 0600 accepted
  const f600 = writeConfigFile(dir, "rc-600.json", baseCfg, 0o600);
  const loaded = loadRuntimeConfig(f600);
  expect(loaded.org).toBe("acme");
  expect(loaded.policy.provider).toBe(standin.providerName);
  expect(loaded.roles.maker?.toolTier).toBe("workspace");

  // 0640 accepted
  const f640 = writeConfigFile(dir, "rc-640.json", baseCfg, 0o640);
  expect(loadRuntimeConfig(f640).org).toBe("acme");

  // 0644 rejected
  const f644 = writeConfigFile(dir, "rc-644.json", baseCfg, 0o644);
  expect(() => loadRuntimeConfig(f644)).toThrow(/permissions must be 0600 or 0640/);

  // Symlink rejected
  const sym = join(dir, "rc-sym.json");
  symlinkSync(f600, sym);
  expect(() => loadRuntimeConfig(sym)).toThrow(/regular file/);

  // Secret key rejected
  const fSec = writeConfigFile(dir, "rc-sec.json", { ...baseCfg, apiKey: "leaked" }, 0o600);
  expect(() => loadRuntimeConfig(fSec)).toThrow(/secret field/);

  // Shell toolTier rejected
  const fShell = writeConfigFile(
    dir,
    "rc-shell.json",
    {
      ...baseCfg,
      roles: {
        maker: { ...baseCfg.roles.maker, toolTier: "shell" },
      },
    },
    0o600,
  );
  expect(() => loadRuntimeConfig(fShell)).toThrow(/toolTier/);

  // Path traversal in deploy.allowedFiles rejected
  const fTrav = writeConfigFile(
    dir,
    "rc-trav.json",
    {
      ...baseCfg,
      deploy: { ...baseCfg.deploy, allowedFiles: ["../evil.html"] },
    },
    0o600,
  );
  expect(() => loadRuntimeConfig(fTrav)).toThrow(/invalid filename/);
});

test("#33 G1 dynamic registration filters members, creates 0700 workspace & idempotent subscriptions, runs NeoActor via model stand-in with zero key leakage", async () => {
  const source = process.env.NEO_SOURCE_DIR;
  expect(source).toBeTruthy();

  const dir = mkDir("nb-i33-g1-");
  const dbPath = makeMigratedBoard(dir, "demo");
  const standin = startModelStandin({
    apiKey: "sk-standin-unique-leak-canary-778899",
    steps: [{ type: "text", text: "Built landing page successfully." }],
  });
  standins.push(standin);

  const settingsDir = join(dir, "settings");
  writeStandinSettings(settingsDir, standin);
  const policyFile = join(dir, "policy.json");
  writeStandinPolicy(policyFile, standin);
  const workspaceRoot = join(dir, "workspaces");

  const board = new Board(dbPath, "demo");
  setupOrg(board, {
    maker: "Maker",
    "maker-ext": "External Maker",
    "maker-paused": "Paused Maker",
    "maker-sealed": "Sealed Maker",
    "maker-quar": "Quarantined Maker",
    "maker-inactive": "Inactive Maker",
    "qa-unconfigured": "QA",
  });
  board.register({ agent: "boss", read: ["room", "reports", "alerts"], publish: ["room", "reports", "alerts"] });

  // 1. maker1: eligible internal active employee
  board.register({ agent: "maker1", read: ["room", "reports"], publish: ["room", "reports"] });
  appointRole(board, "maker", "maker1");

  // 2. ext-maker: external member in client_members
  board.register({ agent: "ext-maker", read: ["room", "reports"], publish: ["room", "reports"] });
  appointRole(board, "maker-ext", "ext-maker");
  board.storeHandle().write(() => {
    board.storeHandle().run(
      "INSERT INTO client_members(project,org,employee,origin,capability_labels,read_topics,publish_topics,created_by,created_at,updated_at) " +
        "VALUES (?,?,?,'external','[]',?,?,'boss',?,?)",
      "demo",
      "acme",
      "ext-maker",
      JSON.stringify(["room"]),
      JSON.stringify(["reports"]),
      Date.now(),
      Date.now(),
    );
  });

  // 3. paused-maker: paused in recruitment_role_states
  board.register({ agent: "paused-maker", read: ["room", "reports"], publish: ["room", "reports"] });
  appointRole(board, "maker-paused", "paused-maker");
  board.storeHandle().write(() => {
    board.storeHandle().run(
      "INSERT INTO recruitment_role_states(project,org,agent,role,read_topics,publish_topics,paused_at,updated_at) " +
        "VALUES (?,?,?,?,?,?,?,?)",
      "demo",
      "acme",
      "paused-maker",
      "maker-paused",
      JSON.stringify(["room"]),
      JSON.stringify(["reports"]),
      Date.now(),
      Date.now(),
    );
  });

  // 4. sealed-maker: sealed in memory_seals
  board.register({ agent: "sealed-maker", read: ["room", "reports"], publish: ["room", "reports"] });
  appointRole(board, "maker-sealed", "sealed-maker");
  board.storeHandle().write(() => {
    board.storeHandle().run(
      "INSERT INTO memory_seals(project,org,agent,sealed_at,sealed_by,seal_reason) VALUES (?,?,?,?,?,?)",
      "demo",
      "acme",
      "sealed-maker",
      Date.now(),
      "boss",
      "test-seal",
    );
  });

  // 4b. quar-maker: quarantined in <db>.exec/quarantine/
  board.register({ agent: "quar-maker", read: ["room", "reports"], publish: ["room", "reports"] });
  appointRole(board, "maker-quar", "quar-maker");
  const qDir = join(dbPath + ".exec", "quarantine");
  mkdirSync(qDir, { recursive: true, mode: 0o700 });
  const qKey = createHash("sha256").update(JSON.stringify(["demo", "quar-maker"])).digest("hex");
  writeFileSync(
    join(qDir, qKey + ".json"),
    JSON.stringify({ project: "demo", agent: "quar-maker", reason: "corrupt", checkpointPath: null, owner: "boss", detectedAt: Date.now() }),
    { mode: 0o600 },
  );

  // 5. inactive-maker: agents.mode = 'paused'
  board.register({ agent: "inactive-maker", read: ["room", "reports"], publish: ["room", "reports"] });
  board.control("inactive-maker", "paused");
  appointRole(board, "maker-inactive", "inactive-maker");

  // 6. unconfigured-role: role not in runtimeConfig.roles
  board.register({ agent: "unconfigured-emp", read: ["room", "reports"], publish: ["room", "reports"] });
  appointRole(board, "qa-unconfigured", "unconfigured-emp");
  board.close();

  const rcFile = writeConfigFile(dir, "runtime-config.json", {
    org: "acme",
    neoSource: resolve(source!),
    settingsDir,
    policyFile,
    workspaceRoot,
    roles: {
      maker: {
        systemPrompt: "Reply concisely to tasks.",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
        turnTimeoutMs: 25_000,
      },
      "maker-ext": {
        systemPrompt: "Reply.",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
      "maker-paused": {
        systemPrompt: "Reply.",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
      "maker-sealed": {
        systemPrompt: "Reply.",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
      "maker-quar": {
        systemPrompt: "Reply.",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
      "maker-inactive": {
        systemPrompt: "Reply.",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
    },
    manager: "boss",
    limits: { maxConcurrency: 2, workerIdleMs: 30_000, scanIntervalMs: 200 },
  });

  const logs: Record<string, unknown>[] = [];
  const deliverables: DeliverableContext[] = [];
  const host = new ExecHost({
    dbPath,
    project: "demo",
    host: "boss",
    actorRoot: join(dir, "actors"),
    mode: "resident",
    scanMs: 100,
    runtimeConfigPath: rcFile,
    onDeliverable: (ctx) => {
      deliverables.push(ctx);
    },
    log: (e) => logs.push(e),
  });

  host.start();
  try {
    expect(host.registeredDynamicAgents()).toEqual(["maker1"]);

    // Workspace 0700 created
    const ws = join(workspaceRoot, "maker1");
    expect(existsSync(ws)).toBe(true);
    expect(statSync(ws).mode & 0o777).toBe(0o700);

    // Repeated scan does not duplicate subscriptions
    const b = host.boardHandle();
    const rulesBefore = b
      .storeHandle()
      .all<{ name: string }>("SELECT name FROM rules WHERE project='demo' AND agent='maker1' AND through_seq IS NULL");
    expect(rulesBefore.length).toBe(1);
    host.scanAgentsNow();
    const rulesAfter = b
      .storeHandle()
      .all<{ name: string }>("SELECT name FROM rules WHERE project='demo' AND agent='maker1' AND through_seq IS NULL");
    expect(rulesAfter.length).toBe(1);

    // Publish task -> maker1 executes via NeoActor + Anthropic stand-in
    const task = b.publish("boss", { topic: "room", type: "task", summary: "Create index.html" }, "task-1");
    await waitFor(
      () => b.history().some((e) => e.topic === "reports" && e.type === "result" && e.author === "maker1"),
      25_000,
    );

    const resEvent = b
      .history()
      .find((e) => e.topic === "reports" && e.type === "result" && e.author === "maker1")!;
    expect(resEvent.summary).toContain("Built landing page successfully.");
    expect(resEvent.parents).toContain(task.id);
    expect(deliverables.length).toBe(1);
    expect(deliverables[0]?.agent).toBe("maker1");
    expect(deliverables[0]?.role).toBe("maker");
    expect(standin.requests.length).toBeGreaterThanOrEqual(1);
    expect(standin.requests[0]?.hasApiKey).toBe(true);

    // Leakage check: stand-in API key must not appear in board events, audit log, workspace, or host logs
    const canary = standin.apiKey;
    expect(JSON.stringify(b.history())).not.toContain(canary);
    expect(JSON.stringify(b.audit())).not.toContain(canary);
    expect(JSON.stringify(logs)).not.toContain(canary);
    expect(collectFilesText(workspaceRoot)).not.toContain(canary);
  } finally {
    await host.stop();
  }
}, 30_000);

test("#33 G1 unregistration on revoke removes handler without interrupting running task and closes actor afterward", async () => {
  const dir = mkDir("nb-i33-unreg-");
  const dbPath = makeMigratedBoard(dir, "demo");
  const standin = startModelStandin();
  standins.push(standin);
  const settingsDir = join(dir, "settings");
  writeStandinSettings(settingsDir, standin);
  const policyFile = join(dir, "policy.json");
  const policy = writeStandinPolicy(policyFile, standin);

  const board = new Board(dbPath, "demo");
  setupOrg(board, { maker: "Maker" });
  board.register({ agent: "boss", read: ["room", "reports"], publish: ["room", "reports"] });
  board.register({ agent: "maker1", read: ["room", "reports"], publish: ["room", "reports"] });
  appointRole(board, "maker", "maker1");
  board.close();

  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((r) => {
    releaseTurn = r;
  });
  let startedTurn!: () => void;
  const turnStarted = new Promise<void>((r) => {
    startedTurn = r;
  });
  let closedCount = 0;

  const runtimeConfig: RuntimeConfig = {
    org: "acme",
    neoSource: resolve(process.env.NEO_SOURCE_DIR ?? "/workspace/nb-eval/base/neo"),
    settingsDir,
    policyFile,
    policy,
    workspaceRoot: join(dir, "workspaces"),
    roles: {
      maker: {
        systemPrompt: "Make.",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
    },
    limits: { scanIntervalMs: 100 },
  };

  const host = new ExecHost({
    dbPath,
    project: "demo",
    host: "boss",
    actorRoot: join(dir, "actors"),
    mode: "resident",
    scanMs: 50,
    runtimeConfig,
    actorFactory: (): RuntimeActorLike => ({
      async send() {
        startedTurn();
        await turnGate;
        return "finished-in-flight";
      },
      close() {
        closedCount++;
      },
    }),
  });

  host.start();
  try {
    expect(host.registeredDynamicAgents()).toEqual(["maker1"]);
    const b = host.boardHandle();
    b.publish("boss", { topic: "room", type: "task", summary: "t1" }, "t1");
    await turnStarted;

    // Revoke appointment while t1 is running
    b.contracts.revoke({ v: 2, project: "demo", org: "acme", role: "maker", by: "boss" });
    host.scanAgentsNow();

    expect(host.registeredDynamicAgents()).toEqual([]);
    // Must not close actor while in-flight task is still executing
    expect(closedCount).toBe(0);

    // Publish second task: should NOT be claimed
    b.publish("boss", { topic: "room", type: "task", summary: "t2" }, "t2");

    // Release first task -> finishes and then closes actor
    releaseTurn();
    await waitFor(() => closedCount === 1);
    await Bun.sleep(120);

    const results = b.history().filter((e) => e.topic === "reports" && e.type === "result");
    expect(results.map((r) => r.summary)).toEqual(["finished-in-flight"]);
    expect(b.liveStatus().jobs.filter((j) => j.state === "ready").length).toBe(1);
  } finally {
    await host.stop();
  }
});

test("#33 G2 dynamic hire while ExecHost is running registers within 5 seconds without restart", async () => {
  const source = process.env.NEO_SOURCE_DIR;
  expect(source).toBeTruthy();

  const dir = mkDir("nb-i33-g2-hire-");
  const dbPath = makeMigratedBoard(dir, "demo");
  const standin = startModelStandin({
    steps: [{ type: "text", text: "new-hire-output" }],
  });
  standins.push(standin);
  const settingsDir = join(dir, "settings");
  writeStandinSettings(settingsDir, standin);
  const policyFile = join(dir, "policy.json");
  const policy = writeStandinPolicy(policyFile, standin);
  const workspaceRoot = join(dir, "workspaces");

  const board = new Board(dbPath, "demo");
  setupOrg(board, { maker: "Maker" });
  board.register({ agent: "boss", read: ["room", "reports", "alerts"], publish: ["room", "reports", "alerts"] });
  board.close();

  const runtimeConfig: RuntimeConfig = {
    org: "acme",
    neoSource: resolve(source!),
    settingsDir,
    policyFile,
    policy,
    workspaceRoot,
    roles: {
      maker: {
        systemPrompt: "You are a maker.",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
    },
    // Use default 2000ms scan interval to verify the real <5s SLA
  };

  const host = new ExecHost({
    dbPath,
    project: "demo",
    host: "boss",
    actorRoot: join(dir, "actors"),
    mode: "resident",
    scanMs: 100,
    runtimeConfig,
  });

  host.start();
  try {
    expect(host.registeredDynamicAgents()).toEqual([]);

    // Hire maker-new while ExecHost is already running (from a separate Board connection, like Recruitment)
    const hiredAt = Date.now();
    const extBoard = new Board(dbPath, "demo");
    try {
      extBoard.register({ agent: "maker-new", read: ["room", "reports"], publish: ["room", "reports"] });
      appointRole(extBoard, "maker", "maker-new");
    } finally {
      extBoard.close();
    }

    await waitFor(() => host.registeredDynamicAgents().includes("maker-new"), 5_000, 50);
    const delayMs = Date.now() - hiredAt;
    expect(delayMs).toBeLessThan(5_000);
    expect(statSync(join(workspaceRoot, "maker-new")).mode & 0o777).toBe(0o700);

    // Publish task and confirm new hire executes it without restarting ExecHost
    const b = host.boardHandle();
    b.publish("boss", { topic: "room", type: "task", summary: "welcome task" }, "w1");
    await waitFor(
      () => b.history().some((e) => e.topic === "reports" && e.type === "result" && e.author === "maker-new"),
      25_000,
    );
    const res = b.history().find((e) => e.topic === "reports" && e.type === "result" && e.author === "maker-new")!;
    expect(res.summary).toContain("new-hire-output");
  } finally {
    await host.stop();
  }
}, 30_000);

test("#33 G2 NeoActor start failure records runtime.worker_start_failed audit and critical alert without affecting other employees", async () => {
  const dir = mkDir("nb-i33-g2-fail-");
  const dbPath = makeMigratedBoard(dir, "demo");
  const standin = startModelStandin();
  standins.push(standin);
  const settingsDir = join(dir, "settings");
  writeStandinSettings(settingsDir, standin);
  const policyFile = join(dir, "policy.json");
  const policy = writeStandinPolicy(policyFile, standin);

  const board = new Board(dbPath, "demo");
  setupOrg(board, { "maker-a": "Maker A", "maker-b": "Maker B" });
  board.register({ agent: "boss", read: ["room", "reports", "alerts"], publish: ["room", "reports", "alerts"] });
  board.register({ agent: "bad-maker", read: ["room", "reports"], publish: ["room", "reports"] });
  board.register({ agent: "good-maker", read: ["room", "reports"], publish: ["room", "reports"] });
  appointRole(board, "maker-a", "bad-maker");
  appointRole(board, "maker-b", "good-maker");
  board.close();

  const runtimeConfig: RuntimeConfig = {
    org: "acme",
    neoSource: resolve(process.env.NEO_SOURCE_DIR ?? "/workspace/nb-eval/base/neo"),
    settingsDir,
    policyFile,
    policy,
    workspaceRoot: join(dir, "workspaces"),
    manager: "boss",
    roles: {
      "maker-a": {
        systemPrompt: "A",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
      "maker-b": {
        systemPrompt: "B",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
    },
    limits: { scanIntervalMs: 100 },
  };

  const host = new ExecHost({
    dbPath,
    project: "demo",
    host: "boss",
    actorRoot: join(dir, "actors"),
    mode: "resident",
    scanMs: 50,
    runtimeConfig,
    actorFactory: (ctx): RuntimeActorLike => {
      if (ctx.agent === "bad-maker") throw Error("simulated actor spawn failure");
      return {
        async send() {
          return "good-maker-ok";
        },
        close() {},
      };
    },
  });

  host.start();
  try {
    expect(host.registeredDynamicAgents()).toEqual(["good-maker"]);

    // Repeated scan must not duplicate the alert
    host.scanAgentsNow();
    host.scanAgentsNow();

    const b = host.boardHandle();
    const audits = b.audit().filter((a) => a.action === "runtime.worker_start_failed");
    expect(audits.length).toBe(1);
    expect(audits[0]?.agent).toBe("bad-maker");

    const alertEvents = b
      .history()
      .filter((e) => e.topic === "alerts" && e.type === "urgent.worker_start_failed");
    expect(alertEvents.length).toBe(1);
    expect(defaultTier(alertEvents[0]!)).toBe("critical");
    expect(alertEvents[0]!.summary).toContain("bad-maker");
    expect(alertEvents[0]!.summary).toContain("simulated actor spawn failure");

    // good-maker is unaffected and still processes tasks
    b.publish("boss", { topic: "room", type: "task", summary: "work-for-good" }, "g1");
    await waitFor(
      () => b.history().some((e) => e.topic === "reports" && e.type === "result" && e.author === "good-maker"),
    );
  } finally {
    await host.stop();
  }
});

test("#33 G2 restart recovery re-registers eligible employees automatically", async () => {
  const dir = mkDir("nb-i33-g2-restart-");
  const dbPath = makeMigratedBoard(dir, "demo");
  const standin = startModelStandin();
  standins.push(standin);
  const settingsDir = join(dir, "settings");
  writeStandinSettings(settingsDir, standin);
  const policyFile = join(dir, "policy.json");
  const policy = writeStandinPolicy(policyFile, standin);

  const board = new Board(dbPath, "demo");
  setupOrg(board, { maker: "Maker" });
  board.register({ agent: "boss", read: ["room", "reports"], publish: ["room", "reports"] });
  board.register({ agent: "maker1", read: ["room", "reports"], publish: ["room", "reports"] });
  appointRole(board, "maker", "maker1");
  board.close();

  const runtimeConfig: RuntimeConfig = {
    org: "acme",
    neoSource: resolve(process.env.NEO_SOURCE_DIR ?? "/workspace/nb-eval/base/neo"),
    settingsDir,
    policyFile,
    policy,
    workspaceRoot: join(dir, "workspaces"),
    roles: {
      maker: {
        systemPrompt: "M",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
    },
  };

  const makeHost = () =>
    new ExecHost({
      dbPath,
      project: "demo",
      host: "boss",
      actorRoot: join(dir, "actors"),
      mode: "resident",
      scanMs: 50,
      runtimeConfig,
      actorFactory: (): RuntimeActorLike => ({
        async send() {
          return "recovered-ok";
        },
        close() {},
      }),
    } as ExecHostInternalOptions);

  const h1 = makeHost();
  h1.start();
  expect(h1.registeredDynamicAgents()).toEqual(["maker1"]);
  await h1.stop();

  const h2 = makeHost();
  h2.start();
  try {
    expect(h2.registeredDynamicAgents()).toEqual(["maker1"]);
    const b = h2.boardHandle();
    b.publish("boss", { topic: "room", type: "task", summary: "after-restart" }, "r1");
    await waitFor(
      () => b.history().some((e) => e.topic === "reports" && e.type === "result" && e.author === "maker1"),
    );
  } finally {
    await h2.stop();
  }
});

test("#33 G1 exec-host CLI accepts --runtime-config, rejects bad permissions, and keeps legacy behavior when omitted", async () => {
  const dir = mkDir("nb-i33-cli-");
  const dbPath = makeMigratedBoard(dir, "demo");
  const standin = startModelStandin();
  standins.push(standin);
  const settingsDir = join(dir, "settings");
  writeStandinSettings(settingsDir, standin);
  const policyFile = join(dir, "policy.json");
  writeStandinPolicy(policyFile, standin);

  const cfgObj = {
    org: "acme",
    neoSource: resolve(process.env.NEO_SOURCE_DIR ?? "/workspace/nb-eval/base/neo"),
    settingsDir,
    policyFile,
    workspaceRoot: join(dir, "workspaces"),
    roles: {
      maker: {
        systemPrompt: "M",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
    },
  };
  const okCfg = writeConfigFile(dir, "ok.json", cfgObj, 0o600);
  const badCfg = writeConfigFile(dir, "bad.json", cfgObj, 0o644);
  const cli = resolve(import.meta.dir, "../exec-host.ts");

  const runCli = async (extra: string[]) => {
    const p = Bun.spawn(
      [process.execPath, cli, "recover", "--db", dbPath, "--project", "demo", "--host", "boss", "--json", ...extra],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const [code, stdout, stderr] = await Promise.all([
      p.exited,
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    return { code, stdout, stderr };
  };

  // Omitted --runtime-config (legacy behavior)
  const rLegacy = await runCli([]);
  expect(rLegacy.code).toBe(0);

  // Valid 0600 --runtime-config
  const rOk = await runCli(["--runtime-config", okCfg]);
  expect(rOk.code).toBe(0);

  // Bad 0644 --runtime-config rejected
  const rBad = await runCli(["--runtime-config", badCfg]);
  expect(rBad.code).not.toBe(0);
  expect(rBad.stderr).toContain("permissions must be 0600 or 0640");
});

test("#33 G2 missing settings.json on default NeoActor path audits runtime.worker_start_failed and publishes critical alert", async () => {
  const dir = mkDir("nb-i33-g2-noset-");
  const dbPath = makeMigratedBoard(dir, "demo");
  const standin = startModelStandin();
  standins.push(standin);
  const policyFile = join(dir, "policy.json");
  const policy = writeStandinPolicy(policyFile, standin);

  const board = new Board(dbPath, "demo");
  setupOrg(board, { maker: "Maker" });
  board.register({ agent: "boss", read: ["room", "reports", "alerts"], publish: ["room", "reports", "alerts"] });
  board.register({ agent: "maker1", read: ["room", "reports"], publish: ["room", "reports"] });
  appointRole(board, "maker", "maker1");
  board.close();

  const runtimeConfig: RuntimeConfig = {
    org: "acme",
    neoSource: resolve(process.env.NEO_SOURCE_DIR ?? "/workspace/nb-eval/base/neo"),
    settingsDir: join(dir, "missing-settings"),
    policyFile,
    policy,
    workspaceRoot: join(dir, "workspaces"),
    manager: "boss",
    roles: {
      maker: {
        systemPrompt: "M",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
    },
  };

  const host = new ExecHost({
    dbPath,
    project: "demo",
    host: "boss",
    actorRoot: join(dir, "actors"),
    mode: "resident",
    scanMs: 50,
    runtimeConfig,
  });

  host.start();
  try {
    expect(host.registeredDynamicAgents()).toEqual([]);
    const b = host.boardHandle();
    const audits = b.audit().filter((a) => a.action === "runtime.worker_start_failed");
    expect(audits.length).toBe(1);
    expect(audits[0]?.agent).toBe("maker1");
    const alerts = b.history().filter((e) => e.topic === "alerts" && e.type === "urgent.worker_start_failed");
    expect(alerts.length).toBe(1);
    expect(defaultTier(alerts[0]!)).toBe("critical");
  } finally {
    await host.stop();
  }
});

function securityConfigFixture() {
  const dir = mkDir("nb-i33-sec-");
  const standin = startModelStandin();
  standins.push(standin);
  const policyFile = join(dir, "policy.json");
  writeStandinPolicy(policyFile, standin);
  mkdirSync(join(dir, "settings"), { mode: 0o700 });
  const cfg = {
    org: "acme",
    neoSource: resolve(process.env.NEO_SOURCE_DIR ?? "/workspace/nb-eval/base/neo"),
    settingsDir: join(dir, "settings"),
    policyFile,
    workspaceRoot: join(dir, "workspaces"),
    roles: {
      maker: {
        systemPrompt: "Complete task-1 and avoid risk-free shortcuts.",
        subscriptions: [{ topic: "room", type: "task" }],
        toolTier: "text",
      },
    },
    deploy: { dir: join(dir, "deploy"), allowedFiles: ["index.html"], maxBytes: 1024 },
    manager: "boss",
  };
  return { dir, cfg, policyFile };
}

function errorText(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return "";
}

test("#33 runtime config accepts host-owned directories and root-owned system directories", () => {
  const { dir, cfg } = securityConfigFixture();
  const parent = join(dir, "parent");
  const leaf = join(parent, "leaf");
  mkdirSync(leaf, { recursive: true, mode: 0o700 });
  const file = writeConfigFile(leaf, "runtime.json", cfg);
  // / and other system ancestors are root-owned; the temporary directories below the worktree belong to this uid.
  expect(lstatSync("/").uid).toBe(0);
  expect(lstatSync(leaf).uid).toBe(process.getuid!());
  expect(loadRuntimeConfig(file).org).toBe("acme");
  chmodSync(leaf, 0o755);
  expect(loadRuntimeConfig(file).org).toBe("acme");
  // Relative paths are checked from the same root.
  expect(loadRuntimeConfig(relative(process.cwd(), file)).org).toBe("acme");
});

test("#33 runtime config rejects symlinked intermediate directories and a symlinked config directory", () => {
  const { dir, cfg } = securityConfigFixture();
  const real = join(dir, "real");
  mkdirSync(join(real, "child"), { recursive: true, mode: 0o700 });
  const childFile = writeConfigFile(join(real, "child"), "runtime.json", cfg);
  const directFile = writeConfigFile(real, "runtime.json", cfg);
  const link = join(dir, "link");
  symlinkSync(real, link);

  expect(loadRuntimeConfig(childFile).org).toBe("acme");
  expect(errorText(() => loadRuntimeConfig(join(link, "child", "runtime.json")))).toContain(
    "runtime config directory must not be a symlink: " + link,
  );
  expect(errorText(() => loadRuntimeConfig(join(link, "runtime.json")))).toContain(
    "runtime config directory must not be a symlink: " + link,
  );
  // Lexical normalization must not hide a symlink followed by "..".
  expect(errorText(() => loadRuntimeConfig(link + "/../real/runtime.json"))).toContain(
    "runtime config directory must not be a symlink: " + link,
  );
  expect(loadRuntimeConfig(directFile).org).toBe("acme");

  const dangling = join(dir, "dangling");
  symlinkSync(join(dir, "missing"), dangling);
  expect(errorText(() => loadRuntimeConfig(join(dangling, "runtime.json")))).toContain("must not be a symlink");
});

test("#33 runtime config rejects world-writable, sticky, and foreign-owned directories", () => {
  const { dir, cfg } = securityConfigFixture();
  const parent = join(dir, "parent");
  const leaf = join(parent, "leaf");
  mkdirSync(leaf, { recursive: true, mode: 0o700 });
  const file = writeConfigFile(leaf, "runtime.json", cfg);

  for (const mode of [0o777, 0o1777, 0o757]) {
    for (const target of [parent, leaf]) {
      chmodSync(target, mode);
      try {
        expect(errorText(() => loadRuntimeConfig(file))).toContain(
          "runtime config directory must not be world-writable: " + target,
        );
      } finally {
        chmodSync(target, 0o700);
      }
    }
  }
  expect(loadRuntimeConfig(file).org).toBe("acme");

  // /tmp is a root-owned sticky world-writable directory.
  if (existsSync("/tmp") && (lstatSync("/tmp").mode & 0o1002) === 0o1002) {
    expect(errorText(() => loadRuntimeConfig("/tmp/nb-i33-no-such-runtime.json"))).toContain(
      "runtime config directory must not be world-writable: /tmp",
    );
  }

  // Simulate a different process uid without requiring privileges to chown directories.
  const originalGetuid = process.getuid;
  const foreignUid = originalGetuid!() === 0 ? 42424 : originalGetuid!() + 42424;
  process.getuid = (() => foreignUid) as typeof process.getuid;
  try {
    expect(errorText(() => loadRuntimeConfig(file))).toContain(
      "runtime config directory has an untrusted owner or permissions",
    );
  } finally {
    process.getuid = originalGetuid;
  }
  expect(loadRuntimeConfig(file).org).toBe("acme");
});

const SECRET_MARKERS = ["sk-", "ghp_", "xai-", "Bearer ", "password=", "AKIA"];

test("#33 runtime config rejects secret-like values in nested fields without echoing the value", () => {
  const { dir, cfg, policyFile } = securityConfigFixture();
  expect(loadRuntimeConfig(writeConfigFile(dir, "ok.json", cfg)).org).toBe("acme");

  for (const marker of SECRET_MARKERS) {
    const secret = marker + "FAKESECRETVALUE123456";
    const cases: Array<{ path: string; mutate: (c: typeof cfg) => void }> = [
      { path: "runtimeConfig.roles.maker.systemPrompt", mutate: (c) => { c.roles.maker.systemPrompt = "Use " + secret; } },
      {
        path: "runtimeConfig.roles.maker.subscriptions[0].topic",
        mutate: (c) => { c.roles.maker.subscriptions[0]!.topic = secret; },
      },
      {
        path: "runtimeConfig.deploy.allowedFiles[0]",
        mutate: (c) => { c.deploy.allowedFiles[0] = secret; },
      },
      { path: "runtimeConfig.manager", mutate: (c) => { c.manager = secret; } },
    ];
    for (const item of cases) {
      const copy = structuredClone(cfg);
      item.mutate(copy);
      const file = writeConfigFile(dir, "secret.json", copy);
      const message = errorText(() => loadRuntimeConfig(file));
      expect(message).toBe("INVALID_CONTRACT: runtime config must not contain secret-like value in field: " + item.path);
      expect(message).not.toContain(secret);
      expect(message).not.toContain("FAKESECRETVALUE123456");
      expect(errorText(() => normalizeRuntimeConfig(copy))).toBe(message);
    }

    const roleCopy: Record<string, unknown> = {
      ...structuredClone(cfg),
      roles: { [marker + "FAKEROLE"]: cfg.roles.maker },
    };
    const roleMessage = errorText(() => normalizeRuntimeConfig(roleCopy));
    expect(roleMessage).toContain("runtimeConfig.roles.<redacted>");
    expect(roleMessage).not.toContain("FAKEROLE");
  }

  // The referenced policy file is loaded into the runtime config and is scanned too.
  const policy = JSON.parse(readFileSync(policyFile, "utf8"));
  policy.pricing[0].model = "sk-FAKEPOLICYVALUE123";
  writeConfigFile(dir, "policy.json", policy);
  const policyMessage = errorText(() => loadRuntimeConfig(writeConfigFile(dir, "policy-secret.json", cfg)));
  expect(policyMessage).toBe("INVALID_CONTRACT: runtime config must not contain secret-like value in field: policyFile.pricing[0].model");
  expect(policyMessage).not.toContain("FAKEPOLICYVALUE123");
});

for (const field of ["policyFile", "settingsDir"] as const) {
  test("#33 runtime config rejects symlinked " + field + " directories and ancestors", () => {
    const { dir, cfg, policyFile } = securityConfigFixture();
    const real = join(dir, "real");
    const child = join(real, "child");
    mkdirSync(child, { recursive: true, mode: 0o700 });
    writeFileSync(join(real, "policy.json"), readFileSync(policyFile), { mode: 0o600 });
    writeFileSync(join(child, "policy.json"), readFileSync(policyFile), { mode: 0o600 });
    writeFileSync(join(real, "settings.json"), "{}", { mode: 0o600 });
    writeFileSync(join(child, "settings.json"), "{}", { mode: 0o600 });
    const link = join(dir, "link");
    symlinkSync(real, link);
    const value = (d: string) => (field === "policyFile" ? join(d, "policy.json") : d);

    const load = (v: string) => loadRuntimeConfig(writeConfigFile(dir, "runtime.json", { ...cfg, [field]: v }));
    expect(load(value(real)).org).toBe("acme");
    expect(load(value(child)).org).toBe("acme");

    const cases = [
      value(link),
      value(join(link, "child")),
      field === "policyFile" ? link + "/../real/policy.json" : link + "/../real",
      relative(dir, value(link)),
    ];
    for (const v of cases) {
      expect(errorText(() => load(v))).toContain(field + " directory must not be a symlink: " + link);
    }
    if (field === "settingsDir") {
      expect(validateRuntimeSettingsDir(real)).toBe(join(real, "settings.json"));
      for (const v of [link, join(link, "child")]) {
        expect(errorText(() => validateRuntimeSettingsDir(v))).toContain("settingsDir directory must not be a symlink: " + link);
      }
    }
  });

  test("#33 runtime config rejects world-writable " + field + " directories and ancestors", () => {
    const { dir, cfg, policyFile } = securityConfigFixture();
    const parent = join(dir, "parent");
    const leaf = join(parent, "leaf");
    mkdirSync(leaf, { recursive: true, mode: 0o700 });
    writeFileSync(join(leaf, "policy.json"), readFileSync(policyFile), { mode: 0o600 });
    writeFileSync(join(leaf, "settings.json"), "{}", { mode: 0o600 });
    const file = writeConfigFile(dir, "runtime.json", {
      ...cfg,
      [field]: field === "policyFile" ? join(leaf, "policy.json") : leaf,
    });
    expect(loadRuntimeConfig(file).org).toBe("acme");
    for (const target of [parent, leaf]) {
      for (const mode of [0o777, 0o1777, 0o702]) {
        chmodSync(target, mode);
        try {
          const expected = field + " directory must not be world-writable: " + target;
          expect(errorText(() => loadRuntimeConfig(file))).toContain(expected);
          if (field === "settingsDir") {
            expect(errorText(() => validateRuntimeSettingsDir(leaf))).toContain(expected);
          }
        } finally {
          chmodSync(target, 0o700);
        }
      }
    }
    expect(loadRuntimeConfig(file).org).toBe("acme");
  });
}

test("#33 runtime config and policy JSON parse errors use fixed messages without echoing content", () => {
  const { dir, cfg, policyFile } = securityConfigFixture();
  const marker = "PRIVATE_FRAGMENT_91827";
  const invalid = [marker, '{"' + marker + '": }', '{"ok":' + marker + "}"];
  for (const content of invalid) {
    const file = join(dir, "invalid-runtime.json");
    writeFileSync(file, content, { mode: 0o600 });
    chmodSync(file, 0o600);
    const message = errorText(() => loadRuntimeConfig(file));
    expect(message).toBe("INVALID_CONTRACT: runtime config is not valid JSON");
    expect(message).not.toContain(marker);

    writeFileSync(policyFile, content);
    const validFile = writeConfigFile(dir, "runtime.json", cfg);
    const policyMessage = errorText(() => loadRuntimeConfig(validFile));
    expect(policyMessage).toBe("INVALID_CONTRACT: policyFile is not valid JSON");
    expect(policyMessage).not.toContain(marker);
  }
});

test("#33 runtime config rejects setuid, setgid, sticky bits, and hard links", () => {
  const { dir, cfg } = securityConfigFixture();
  const file = writeConfigFile(dir, "runtime.json", cfg);
  for (const base of [0o600, 0o640]) {
    for (const special of [0o4000, 0o2000, 0o1000, 0o7000]) {
      chmodSync(file, base | special);
      expect(lstatSync(file).mode & 0o7777).toBe(base | special);
      expect(errorText(() => loadRuntimeConfig(file))).toContain("runtime config must not have setuid, setgid, or sticky bits");
    }
    chmodSync(file, base);
    expect(loadRuntimeConfig(file).org).toBe("acme");
  }
  const hard = join(dir, "hardlink.json");
  linkSync(file, hard);
  expect(lstatSync(file).nlink).toBe(2);
  expect(errorText(() => loadRuntimeConfig(file))).toContain("runtime config must not be a hard link");
  expect(errorText(() => loadRuntimeConfig(hard))).toContain("runtime config must not be a hard link");
  rmSync(hard);
  expect(loadRuntimeConfig(file).org).toBe("acme");
});

test("#33 deploy config defaults maxTotalBytes to 1 MiB and accepts positive integers up to 16 MiB", () => {
  const { dir, cfg } = securityConfigFixture();
  const file = writeConfigFile(dir, "runtime.json", cfg);
  expect(loadRuntimeConfig(file).deploy?.maxTotalBytes).toBe(1048576);
  expect(normalizeRuntimeConfig(cfg).deploy?.maxTotalBytes).toBe(1048576);
  for (const maxTotalBytes of [1, 1048576, 16777216]) {
    const next = writeConfigFile(dir, "runtime.json", {
      ...cfg,
      deploy: { ...cfg.deploy, maxBytes: Math.min(cfg.deploy.maxBytes, maxTotalBytes), maxTotalBytes },
    });
    expect(loadRuntimeConfig(next).deploy?.maxTotalBytes).toBe(maxTotalBytes);
  }
});

test("#33 deploy config rejects invalid maxTotalBytes with a fixed error", () => {
  const { dir, cfg } = securityConfigFixture();
  const invalid: unknown[] = [
    0, -1, 1.5, 16777217, "1048576", "UNRELATED_FRAGMENT_7331", null, true, [], {}, NaN, Infinity,
  ];
  for (const maxTotalBytes of invalid) {
    const input = { ...cfg, deploy: { ...cfg.deploy, maxTotalBytes } };
    const message = errorText(() => normalizeRuntimeConfig(input));
    expect(message).toBe(
      "INVALID_CONTRACT: deploy.maxTotalBytes must be a positive integer no greater than 16777216",
    );
    expect(message).not.toContain("UNRELATED_FRAGMENT_7331");
    const file = writeConfigFile(dir, "runtime.json", input);
    expect(errorText(() => loadRuntimeConfig(file))).toBe(message);
  }
});

async function collectExtensionDeliverable(
  provider?: DeliverableReviewsProvider,
  programmaticDefaults = false,
): Promise<DeliverableContext> {
  const { dir, cfg } = securityConfigFixture();
  const dbPath = makeMigratedBoard(dir, "demo");
  const board = new Board(dbPath, "demo");
  setupOrg(board, { maker: "Maker" });
  board.register({ agent: "boss", read: ["room", "reports"], publish: ["room", "reports"] });
  board.register({ agent: "maker1", read: ["room", "reports"], publish: ["room", "reports"] });
  appointRole(board, "maker", "maker1");
  board.close();

  const runtimeConfig = normalizeRuntimeConfig(cfg);
  if (programmaticDefaults && runtimeConfig.deploy) {
    delete runtimeConfig.deploy.maxTotalBytes;
  }
  const received: DeliverableContext[] = [];
  const host = new ExecHost({
    dbPath,
    project: "demo",
    host: "boss",
    actorRoot: join(dir, "actors"),
    mode: "resident",
    scanMs: 50,
    runtimeConfig,
    actorFactory: (): RuntimeActorLike => ({
      async send() {
        return "delivered";
      },
      close() {},
    }),
    onDeliverable: (ctx) => {
      received.push(ctx);
    },
    ...(provider ? { getDeliverableReviews: provider } : {}),
  });
  host.start();
  try {
    const b = host.boardHandle();
    b.publish("boss", { topic: "room", type: "task", summary: "deliver" }, "deliver-1");
    await waitFor(() => received.length === 1);
    return received[0]!;
  } finally {
    await host.stop();
  }
}

test("#33 DeliverableContext forwards host-injected reviews and leaves absent reviews undefined", async () => {
  const reviews: DeliverableReview[] = [
    { verdict: "reject", reviewer: "qa1", at: 1_800_000_000_000 },
    { verdict: "pass", reviewer: "qa2", at: 1_800_000_001_000 },
  ];
  let requested = 0;
  const forwarded = await collectExtensionDeliverable(async (ctx) => {
    requested++;
    expect(ctx.agent).toBe("maker1");
    expect(ctx.answer).toBe("delivered");
    return reviews;
  });
  expect(requested).toBe(1);
  expect(forwarded.reviews).toEqual(reviews);
  expect(forwarded.reviews).toBe(reviews);
  expect(forwarded.deploy?.maxTotalBytes).toBe(1048576);

  const absent = await collectExtensionDeliverable(undefined, true);
  expect(absent.reviews).toBeUndefined();
  expect(absent.deploy?.maxTotalBytes).toBe(1048576);

  const undefinedResult = await collectExtensionDeliverable(() => undefined);
  expect(undefinedResult.reviews).toBeUndefined();

  const empty = await collectExtensionDeliverable(() => []);
  expect(empty.reviews).toEqual([]);
}, 30_000);

async function withReviewFixture(
  behavior: (
    ctx: Readonly<Omit<DeliverableContext, "reviews">>,
    attempt: number,
  ) => DeliverableReview[] | undefined | Promise<DeliverableReview[] | undefined>,
  run: (f: {
    host: ExecHost;
    board: Board;
    dir: string;
    calls: Record<string, number>;
    deployed: DeliverableContext[];
    results: { ctx: DeliverableContext; ok: boolean }[];
    workerCalls: Record<string, number>;
    logs: Record<string, unknown>[];
    publish: (name: string) => void;
    audits: () => { action: string; agent: string; ref: string; detail: string }[];
    alerts: () => ReturnType<Board["history"]>;
  }) => Promise<void>,
  options: { timeoutMs?: number; noDeploy?: boolean } = { timeoutMs: 300 },
): Promise<void> {
  const { dir, cfg } = securityConfigFixture();
  const dbPath = makeMigratedBoard(dir, "demo");
  const board = new Board(dbPath, "demo");
  setupOrg(board, { maker: "Maker", maker2: "Maker2" });
  board.register({
    agent: "boss",
    read: ["room", "reports", "alerts"],
    publish: ["room", "reports", "alerts"],
  });
  for (const agent of ["maker1", "maker2"]) {
    board.register({ agent, read: ["room", "reports"], publish: ["room", "reports"] });
    appointRole(board, agent === "maker1" ? "maker" : "maker2", agent);
  }
  const deployDir = join(dir, "deployed");
  mkdirSync(deployDir, { mode: 0o700 });
  const runtimeConfig = normalizeRuntimeConfig({
    ...cfg,
    deploy: { dir: deployDir, allowedFiles: ["index.html"], maxBytes: 1000 },
    ...(options.timeoutMs === undefined ? {} : { review: { timeoutMs: options.timeoutMs } }),
  });
  if (options.noDeploy) delete runtimeConfig.deploy;
  runtimeConfig.roles.maker2 = { ...runtimeConfig.roles.maker! };
  runtimeConfig.limits = { ...runtimeConfig.limits, scanIntervalMs: 60_000 };
  const calls: Record<string, number> = {};
  const workerCalls: Record<string, number> = {};
  const deployed: DeliverableContext[] = [];
  const results: { ctx: DeliverableContext; ok: boolean }[] = [];
  const logs: Record<string, unknown>[] = [];
  const host = new ExecHost({
    dbPath,
    project: "demo",
    host: "boss",
    actorRoot: join(dir, "actors"),
    mode: "resident",
    scanMs: 30,
    runtimeConfig,
    log: (entry) => logs.push(entry),
    actorFactory: (info): RuntimeActorLike => ({
      async send() {
        workerCalls[info.agent] = (workerCalls[info.agent] ?? 0) + 1;
        const answer = info.agent + "-" + workerCalls[info.agent];
        writeFileSync(join(info.workspaceDir, "index.html"), "<h1>Hello, world " + answer + "</h1>");
        return answer;
      },
      close() {},
    }),
    getDeliverableReviews: (ctx) => {
      calls[ctx.answer] = (calls[ctx.answer] ?? 0) + 1;
      return behavior(ctx, calls[ctx.answer]!);
    },
    onDeliverable: createDeliverableHandler({
      host: "boss",
      onResult: (result, ctx) => {
        results.push({ ctx, ok: result.ok });
        if (result.ok) deployed.push(ctx);
      },
    }),
  });
  let n = 0;
  try {
    host.start();
    await waitFor(
      () =>
        host.registeredDynamicAgents().includes("maker1") &&
        host.registeredDynamicAgents().includes("maker2"),
    );
    await run({
      host, board, dir, calls, deployed, results, workerCalls, logs,
      publish: (name) => {
        board.publish("boss", { topic: "room", type: "task", summary: name }, "review-task-" + ++n);
      },
      audits: () =>
        board.storeHandle().all(
          "SELECT action, agent, ref, detail FROM audit_log WHERE project='demo' AND action='review_error'",
        ),
      alerts: () =>
        board.history().filter((e) => e.topic === "alerts" && e.type === "urgent.review_error"),
    });
  } finally {
    await host.stop();
    board.close();
  }
}

const reviewSecret = "callback-private-content-do-not-record";

function approveReview(ctx: Readonly<Omit<DeliverableContext, "reviews">>): DeliverableReview[] {
  return [{
    verdict: "pass",
    reviewer: "boss",
    at: Date.now(),
    deliverableHash: computeDeliverableHash(ctx.workspaceDir, ctx.deploy?.allowedFiles),
  }];
}

for (const mode of ["throw", "reject", "timeout"] as const) {
  test("#33 review callback " + mode + " blocks only its delivery, audits and alerts without interrupting other work", async () => {
    let releaseLate: ((reviews: DeliverableReview[]) => void) | undefined;
    await withReviewFixture(
      (ctx, attempt) => {
        if (ctx.agent !== "maker1" || attempt > 1 || ctx.answer !== "maker1-1") {
          return approveReview(ctx);
        }
        const err = new Error(reviewSecret);
        err.name = reviewSecret;
        if (mode === "throw") throw err;
        if (mode === "reject") return Promise.reject(err);
        return new Promise<DeliverableReview[]>((resolveLate) => {
          releaseLate = resolveLate;
        });
      },
      async (f) => {
        f.publish("first");
        await waitFor(() =>
          f.results.some((r) => r.ctx.answer === "maker1-1") &&
          f.results.some((r) => r.ctx.answer === "maker2-1"),
        );
        expect(f.results.find((r) => r.ctx.answer === "maker1-1")?.ok).toBe(false);
        expect(f.deployed.map((d) => d.answer)).toEqual(["maker2-1"]);
        expect(f.audits()).toHaveLength(1);
        expect(f.audits()[0]!.agent).toBe("maker1");
        expect(JSON.parse(f.audits()[0]!.detail)).toMatchObject({
          code: mode === "timeout" ? "REVIEW_TIMEOUT" : "REVIEW_CALLBACK_ERROR",
        });
        expect(f.alerts()).toHaveLength(1);
        expect(defaultTier(f.alerts()[0]!)).toBe("critical");
        await Bun.sleep(80);
        releaseLate?.(approveReview(f.results[0]!.ctx));

        await f.host.scanDeliverablesNow();
        expect(f.calls["maker1-1"]).toBe(2);
        expect(f.deployed.map((d) => d.answer)).toEqual(["maker2-1", "maker1-1"]);
        await f.host.scanDeliverablesNow();
        expect(f.calls["maker1-1"]).toBe(2);
        expect(f.workerCalls).toEqual({ maker1: 1, maker2: 1 });
        expect(f.alerts()).toHaveLength(1);
        const recorded = JSON.stringify({
          audits: f.board.storeHandle().all("SELECT * FROM audit_log"),
          history: f.board.history(),
          logs: f.logs,
        });
        expect(recorded).not.toContain(reviewSecret);
      },
    );
  }, 30_000);
}

test("#33 internal queue retries failed reviews only once and keeps one alert per delivery", async () => {
  await withReviewFixture(
    (ctx, attempt) => {
      if (!ctx.answer.endsWith("-1")) return approveReview(ctx);
      if (attempt === 1) throw new Error(reviewSecret);
      return Promise.reject(new Error(reviewSecret));
    },
    async (f) => {
      f.publish("first");
      await waitFor(() => f.results.length === 2);
      expect(f.deployed).toHaveLength(0);
      expect(f.alerts()).toHaveLength(2);
      expect(new Set(f.alerts().map((a) => a.summary)).size).toBe(2);
      await Bun.sleep(80);

      await f.host.scanDeliverablesNow();
      for (let i = 0; i < 3; i++) await f.host.scanDeliverablesNow();
      expect(f.calls).toEqual({ "maker1-1": 2, "maker2-1": 2 });
      expect(f.deployed).toHaveLength(0);
      expect(f.audits()).toHaveLength(4);
      expect(f.alerts()).toHaveLength(2);
      expect(f.board.history().some((e) => e.topic === "alerts" && e.type === "review_error")).toBe(false);
      expect(JSON.stringify([f.audits(), f.alerts(), f.logs, f.board.history()])).not.toContain(reviewSecret);

      f.publish("later");
      await waitFor(() => f.deployed.length === 2);
      expect(f.deployed.map((d) => d.answer).sort()).toEqual(["maker1-2", "maker2-2"]);
    },
  );
});

test("#33 without deploy configuration deliveries are recorded without calling the review callback", async () => {
  await withReviewFixture(
    () => {
      throw new Error("review callback must not run without deploy configuration");
    },
    async (f) => {
      f.publish("first");
      const recorded = () =>
        f.board.storeHandle().all<{ agent: string; detail: string }>(
          "SELECT agent, detail FROM audit_log WHERE project='demo' AND action='runtime.deliverable_recorded' ORDER BY agent",
        );
      await waitFor(() => recorded().length === 2);
      await f.host.scanDeliverablesNow();
      expect(recorded().map((r) => r.agent)).toEqual(["maker1", "maker2"]);
      for (const r of recorded()) {
        expect(JSON.parse(r.detail)).toMatchObject({ status: "recorded", deployed: false });
      }
      expect(f.calls).toEqual({});
      expect(f.results).toHaveLength(0);
      expect(f.deployed).toHaveLength(0);
      expect(f.alerts()).toHaveLength(0);
      expect(readdirSync(join(f.dir, "deployed"))).toEqual([]);
      expect((f.host as unknown as { deliveryQueue: unknown }).deliveryQueue).toBeNull();
    },
    { noDeploy: true },
  );
});

test("#33 runtime config review.timeoutMs defaults to 5000 and rejects invalid values", () => {
  const { dir, cfg } = securityConfigFixture();
  const load = (review?: unknown) =>
    loadRuntimeConfig(writeConfigFile(dir, "runtime.json", review === undefined ? cfg : { ...cfg, review }));
  expect(load().review?.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS).toBe(5000);
  expect(load({}).review?.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS).toBe(5000);
  expect(load({ timeoutMs: 120 }).review).toEqual({ timeoutMs: 120 });
  for (const review of [
    null, [], 5,
    { timeoutMs: 0 }, { timeoutMs: -1 }, { timeoutMs: 1.5 },
    { timeoutMs: "5000" }, { timeoutMs: null }, { timeoutMs: 2_147_483_648 },
    { unknown: 1 },
  ]) {
    expect(() => normalizeRuntimeConfig({ ...cfg, review })).toThrow();
  }
});

for (const second of ["success", "failure"] as const) {
  test("#33 resolver exception hands the blocked delivery to the internal queue once and retries once (" + second + ")", async () => {
    let handoffs: DeliverableContext[] = [];
    let resolverExceptions = 0;
    await withReviewFixture(
      (ctx, attempt) => {
        if (ctx.agent !== "maker1") return approveReview(ctx);
        if (attempt === 1 || second === "failure") {
          const review = approveReview(ctx)[0]!;
          Object.defineProperty(review, "reviewer", {
            get() {
              resolverExceptions++;
              throw new Error(reviewSecret);
            },
          });
          return [review];
        }
        return approveReview(ctx);
      },
      async (f) => {
        // Count calls into the host's existing queue and its deployment handler.
        const internal = f.host as unknown as {
          deliveryQueue: {
            options: { handler: import("../src/runtime-config").DeliverableHandler };
            pendingCount(): number;
          };
        };
        const queue = internal.deliveryQueue;
        const original = queue.options.handler;
        queue.options.handler = async (ctx) => {
          if (ctx.agent === "maker1") {
            handoffs.push(ctx);
          }
          await original(ctx);
        };

        f.publish("first");
        await waitFor(() =>
          f.board.history().filter((e) => e.topic === "reports" && e.type === "result").length >= 2,
        );
        expect(resolverExceptions).toBe(1);
        expect(handoffs).toHaveLength(1);
        expect(getDeliverableReviewFailure(handoffs[0]!)?.code).toBe("REVIEW_CALLBACK_ERROR");
        expect(handoffs[0]!.reviews).toBeUndefined();
        expect(f.deployed.filter((d) => d.agent === "maker1")).toHaveLength(0);
        expect(existsSync(join(f.dir, "deployed", "index.html"))
          ? readFileSync(join(f.dir, "deployed", "index.html"), "utf8")
          : "").not.toContain("maker1-1");
        expect(f.audits()).toHaveLength(1);
        expect(f.audits()[0]!.agent).toBe("maker1");
        expect(f.alerts()).toHaveLength(1);
        expect(defaultTier(f.alerts()[0]!)).toBe("critical");
        expect(queue.pendingCount()).toBe(1);
        await Bun.sleep(80);
        expect(f.calls["maker1-1"]).toBe(1);

        await f.host.scanDeliverablesNow();
        expect(f.calls["maker1-1"]).toBe(2);
        expect(handoffs).toHaveLength(2);
        if (second === "success") {
          expect(f.deployed.filter((d) => d.agent === "maker1").map((d) => d.answer)).toEqual(["maker1-1"]);
          expect(f.audits()).toHaveLength(1);
        } else {
          expect(f.deployed.filter((d) => d.agent === "maker1")).toHaveLength(0);
          expect(f.audits()).toHaveLength(2);
        }
        expect(f.alerts()).toHaveLength(1);

        for (let i = 0; i < 3; i++) await f.host.scanDeliverablesNow();
        expect(f.calls["maker1-1"]).toBe(2);
        expect(handoffs).toHaveLength(2);
        expect(f.alerts()).toHaveLength(1);
        expect(JSON.stringify([f.audits(), f.board.history(), f.logs])).not.toContain(reviewSecret);
        handoffs = [];
      },
    );
  });
}

for (const failing of ["audit", "alert"] as const) {
  test("#33 resolver exception after partial " + failing + " reporting completes one audit and alert and hands off once", async () => {
    await withReviewFixture(
      (ctx, attempt) => {
        if (ctx.agent === "maker1" && attempt === 1) throw new Error(reviewSecret);
        return approveReview(ctx);
      },
      async (f) => {
        const hostBoard = f.host.boardHandle();
        let injectedFailures = 0;
        const store = hostBoard.storeHandle();
        const originalRecord = store.record.bind(store);
        const originalPublish = hostBoard.publish.bind(hostBoard);
        if (failing === "audit") {
          store.record = (...args: Parameters<typeof store.record>) => {
            if (args[0] === "review_error" && injectedFailures === 0) {
              injectedFailures++;
              throw new Error(reviewSecret);
            }
            return originalRecord(...args);
          };
        } else {
          hostBoard.publish = (...args: Parameters<typeof hostBoard.publish>) => {
            if (args[1].topic === "alerts" && args[1].type === "urgent.review_error" && injectedFailures === 0) {
              injectedFailures++;
              throw new Error(reviewSecret);
            }
            return originalPublish(...args);
          };
        }
        try {
          f.publish("first");
          await waitFor(() =>
            f.board.history().filter((e) => e.topic === "reports" && e.type === "result").length >= 2,
          );
          expect(injectedFailures).toBe(1);
          const initial = f.results.filter((r) => r.ctx.agent === "maker1");
          expect(initial).toHaveLength(1);
          expect(initial[0]!.ok).toBe(false);
          expect(f.deployed.filter((d) => d.agent === "maker1")).toHaveLength(0);
          expect(f.audits()).toHaveLength(1);
          expect(f.alerts()).toHaveLength(1);
        } finally {
          store.record = originalRecord;
          hostBoard.publish = originalPublish;
        }
        await Bun.sleep(80);
        await f.host.scanDeliverablesNow();
        await f.host.scanDeliverablesNow();
        expect(f.calls["maker1-1"]).toBe(2);
        expect(f.results.filter((r) => r.ctx.agent === "maker1").map((r) => r.ok)).toEqual([false, true]);
        expect(f.deployed.filter((d) => d.agent === "maker1")).toHaveLength(1);
        expect(f.audits()).toHaveLength(1);
        expect(f.alerts()).toHaveLength(1);
      },
    );
  });
}
