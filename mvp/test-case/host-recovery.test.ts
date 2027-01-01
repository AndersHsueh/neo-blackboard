import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Board } from "../src/board";
import { ClientRegistry } from "../src/client-auth";
import { ClientHost } from "../src/client-host";
import { ContractError } from "../src/contracts-v2";
import {
  actorPrivateDir,
  DEFAULT_MAX_CONCURRENCY,
  ExecHost,
  type ExecHostInternalOptions,
} from "../src/exec-host";
import { KnowledgeHandover } from "../src/handover";
import { review } from "../src/knowledge";
import { NeoActor } from "../src/neo/actor";
import { Membership } from "../src/neo/membership";
import { projectById } from "../src/project";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
import { BOARD_DEFAULT_SCHEMA_VERSION } from "../src/storage";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) {
    rmSync(cleanup.pop()!, { recursive: true, force: true });
  }
});

function mkDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

function makeMigratedDb(dir: string, to = 10, project = "alpha", policy?: Record<string, number>) {
  const dbPath = join(dir, project + ".sqlite");
  const init = new Board(dbPath, project, policy);
  init.close();
  Board.migrate(dbPath, { to });
  return dbPath;
}

function startFakeProvider() {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/models") {
        return Response.json({ object: "list", data: [{ id: "stub" }] });
      }
      if (path !== "/v1/chat/completions") {
        return new Response(null, { status: 404 });
      }
      const body = await request.text();
      requests.push(body);
      const reply = "ack-" + requests.length;
      return new Response(
        [
          'data: {"choices":[{"delta":{"content":"' + reply + '"}}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
          "data: [DONE]",
          "",
        ].join("\n\n"),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { server, requests };
}

function writeFakeSettings(settingsDir: string, port: number) {
  mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(settingsDir, "settings.json"),
    JSON.stringify({
      default_provider: "local",
      default_model_tier: "default",
      classifier_provider: "local",
      classifier_model_name: "stub",
      providers: [
        {
          provider_name: "local",
          provider_type: "openai",
          base_url: "http://127.0.0.1:" + port + "/v1",
          api_key: "local-test",
          default_model_name: "stub",
          deep_reasoning_model_name: "stub",
          balanced_model_name: "stub",
          fast_model_name: "stub",
          max_tokens: 64,
          temperature: 0,
          context_window: 100_000,
        },
      ],
      retry: { max_attempts: 1 },
      memory: { enabled: false },
    }),
  );
}

function makeProjectFixture(dir: string, id: string) {
  const desk = join(dir, "desk-" + id);
  const kbRoot = join(dir, "kb-" + id);
  mkdirSync(desk, { recursive: true });
  mkdirSync(join(kbRoot, "raw"), { recursive: true });
  mkdirSync(join(kbRoot, "wiki"), { recursive: true });
  writeFileSync(join(kbRoot, "raw", "rules.md"), "# rules\nline2\nline3\n");
  const regFile = join(dir, "projects-" + id + ".json");
  writeFileSync(
    regFile,
    JSON.stringify({
      projects: [{ id, directories: [desk], knowledge: { provider: "karpathy-wiki", root: kbRoot } }],
    }),
  );
  const project = projectById(id, regFile);
  mkdirSync(join(project.stateDir, "proposals"), { recursive: true });
  return project;
}

// 1. On-demand Spark wake (no external client), worker idle reclamation, and history restoration
test("on-demand exec-host wakes Spark without clients, reclaims idle worker, and restores committed history next run", async () => {
  const source = process.env.NEO_SOURCE_DIR;
  expect(source).toBeTruthy();
  const dir = mkDir("nb-i7-spark-");
  const dbPath = makeMigratedDb(dir, 10, "alpha");
  const actorRoot = join(dir, "actors");
  const settingsDir = join(dir, "settings");
  const { server, requests } = startFakeProvider();
  writeFakeSettings(settingsDir, server.port!);

  try {
    const setupBoard = new Board(dbPath, "alpha");
    try {
      setupBoard.register({ agent: "host", read: ["room", "out"], publish: ["room"] });
      setupBoard.register({ agent: "spark", read: ["room"], publish: ["out"] });
      setupBoard.subscribe({
        agent: "spark",
        name: "spark-work",
        all: [{ topic: "room", type: "task" }],
      });
      setupBoard.publish("host", { topic: "room", type: "task", summary: "FIRST_MARKER_771" }, "t1");
    } finally {
      setupBoard.close();
    }

    // Run 1: on-demand exec-host wakes Spark, finishes job, reclaims worker after workerIdleMs, then exits.
    let workerClosed1 = 0;
    let actor1: NeoActor | null = null;
    const host1Opts: ExecHostInternalOptions = {
      dbPath,
      project: "alpha",
      host: "host",
      actorRoot,
      mode: "on-demand",
      scanMs: 40,
      workerIdleMs: 120,
      hostIdleMs: 260,
      agents: [
        {
          agent: "spark",
          mode: "managed",
          handler: async (input, signal, context) => {
            if (!actor1) {
              actor1 = new NeoActor({
                board: host1.boardHandle(),
                agent: "spark",
                root: actorRoot,
                system: "You are Spark.",
                source,
                settings: settingsDir,
                provider: "local",
              });
            }
            const answer = await actor1.send(input, signal, context!, "Handle: " + input.inputs[0]!.summary);
            return { topic: "out", type: "done", summary: answer };
          },
          closeWorker: async () => {
            workerClosed1++;
            await actor1?.close();
          },
        },
      ],
    };
    const host1 = new ExecHost(host1Opts);
    host1.start();
    await host1.waitUntilStopped();

    expect(requests.length).toBe(1);
    expect(requests[0]).toContain("FIRST_MARKER_771");
    expect(workerClosed1).toBeGreaterThanOrEqual(1);

    const mid = new Board(dbPath, "alpha");
    const ckptAfterRun1 = mid.checkpoint("spark");
    mid.publish("host", { topic: "room", type: "task", summary: "SECOND_MARKER_882" }, "t2");
    mid.close();
    expect(ckptAfterRun1).toBeTruthy();

    // Run 2: new on-demand exec-host restores the same Spark identity and committed session history.
    let actor2: NeoActor | null = null;
    const host2Opts: ExecHostInternalOptions = {
      dbPath,
      project: "alpha",
      host: "host",
      actorRoot,
      mode: "on-demand",
      scanMs: 40,
      workerIdleMs: 120,
      hostIdleMs: 240,
      agents: [
        {
          agent: "spark",
          mode: "managed",
          handler: async (input, signal, context) => {
            if (!actor2) {
              actor2 = new NeoActor({
                board: host2.boardHandle(),
                agent: "spark",
                root: actorRoot,
                system: "You are Spark.",
                source,
                settings: settingsDir,
                provider: "local",
              });
            }
            const answer = await actor2.send(input, signal, context!, "Handle: " + input.inputs[0]!.summary);
            return { topic: "out", type: "done", summary: answer };
          },
          closeWorker: async () => {
            await actor2?.close();
          },
        },
      ],
    };
    const host2 = new ExecHost(host2Opts);
    host2.start();
    await host2.waitUntilStopped();

    expect(requests.length).toBe(2);
    // Second model call must include restored history from the first turn!
    expect(requests[1]).toContain("FIRST_MARKER_771");
    expect(requests[1]).toContain("SECOND_MARKER_882");
  } finally {
    server.stop(true);
  }
}, 30_000);

// 2. Kill worker / restart host at 3 points (after claim, before commit, after commit); stale attempts fenced
test("killing worker or restarting host after claim, before commit, and after commit never lets stale attempts overwrite new results", async () => {
  const dir = mkDir("nb-i7-3points-");
  const dbPath = makeMigratedDb(dir, 10, "alpha", { leaseMs: 150, retryMs: 30, maxAttempts: 3 });
  const actorRoot = join(dir, "actors");
  const sparkDir = actorPrivateDir(actorRoot, "alpha", "spark");
  mkdirSync(sparkDir, { recursive: true, mode: 0o700 });

  const makeValidSnap = (id: string, note: string) => {
    const p = join(sparkDir, id + ".json");
    writeFileSync(
      p,
      JSON.stringify({ meta: { id, cwd: sparkDir }, messages: [{ role: "assistant", content: note }] }),
    );
    return p;
  };

  // --- Point A: killed after claim (before lease expires, not stolen; after expiry, recovered; old token fenced) ---
  const b0 = new Board(dbPath, "alpha", { leaseMs: 150, retryMs: 30, maxAttempts: 3 });
  b0.register({ agent: "host", read: ["room", "out"], publish: ["room"] });
  b0.register({ agent: "spark", read: ["room"], publish: ["out"] });
  b0.subscribe({ agent: "spark", name: "w", all: [{ topic: "room", type: "task" }] });
  b0.publish("host", { topic: "room", type: "task", summary: "point-a" }, "pa");
  b0.dispatch();
  const staleJobA = b0.claim("spark")!;
  expect(staleJobA.attempt).toBe(1);
  b0.close();

  // Restart host BEFORE lease expires: must NOT steal unexpired lease
  const hEarly = new ExecHost({ dbPath, project: "alpha", host: "host", actorRoot });
  const repEarly = hEarly.start();
  expect(repEarly.reclaimedRunning).toBe(0);
  await hEarly.stop();

  // Wait for lease to expire, then restart host -> recovers with backoff and completes via attempt 2
  await Bun.sleep(190);
  const snapA2 = makeValidSnap("snap-a2", "new-outcome-a2");
  const hA = new ExecHost({
    dbPath,
    project: "alpha",
    host: "host",
    actorRoot,
    mode: "on-demand",
    scanMs: 25,
    workerIdleMs: 80,
    hostIdleMs: 120,
    agents: [
      {
        agent: "spark",
        handler: async (_input, _sig, ctx) => {
          ctx!.saveCheckpoint(snapA2);
          return { topic: "out", type: "done", summary: "FRESH_A2" };
        },
      },
    ],
  } as ExecHostInternalOptions);
  const repA = hA.start();
  expect(repA.reclaimedRunning).toBe(1);
  expect(repA.retriedJobs).toEqual([staleJobA.id]);
  await hA.waitUntilStopped();

  // Stale attempt 1 tries to complete/saveCheckpoint/fail -> must be fenced!
  const bCheckA = new Board(dbPath, "alpha");
  expect(() => bCheckA.turn(staleJobA).saveCheckpoint(makeValidSnap("snap-stale-a", "stale"))).toThrow("lease lost");
  expect(bCheckA.complete(staleJobA, { topic: "out", type: "done", summary: "STALE_A1" })).toBe(false);
  expect(bCheckA.checkpoint("spark")).toBe(snapA2);
  expect(bCheckA.history().filter((e) => e.topic === "out").map((e) => e.summary)).toEqual(["FRESH_A2"]);

  // --- Point B: killed right before commit (handler aborted on host stop; lease preserved; next host takes over) ---
  bCheckA.publish("host", { topic: "room", type: "task", summary: "point-b" }, "pb");
  bCheckA.close();

  const enteredB = Promise.withResolvers<void>();
  const uncommittedSnap = makeValidSnap("snap-b-uncommitted", "uncommitted");
  const hB1 = new ExecHost({
    dbPath,
    project: "alpha",
    host: "host",
    actorRoot,
    mode: "resident",
    scanMs: 25,
    agents: [
      {
        agent: "spark",
        handler: async (_input, signal, ctx) => {
          ctx!.saveCheckpoint(uncommittedSnap);
          enteredB.resolve();
          // Hang until host stops right before finish() commits
          await new Promise<void>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          );
          return { topic: "out", type: "done", summary: "NEVER_COMMITTED" };
        },
      },
    ],
  });
  hB1.start();
  await enteredB.promise;
  await hB1.stop(); // Preserves lease; finish() did NOT commit!

  const bMidB = new Board(dbPath, "alpha");
  expect(bMidB.checkpoint("spark")).toBe(snapA2); // Checkpoint did NOT advance!
  expect(bMidB.history().filter((e) => e.topic === "out").map((e) => e.summary)).toEqual(["FRESH_A2"]);
  bMidB.close();

  await Bun.sleep(190);
  const snapB2 = makeValidSnap("snap-b2", "committed-b2");
  const hB2 = new ExecHost({
    dbPath,
    project: "alpha",
    host: "host",
    actorRoot,
    mode: "on-demand",
    scanMs: 25,
    workerIdleMs: 80,
    hostIdleMs: 120,
    agents: [
      {
        agent: "spark",
        handler: async (_input, _sig, ctx) => {
          ctx!.saveCheckpoint(snapB2);
          return { topic: "out", type: "done", summary: "FRESH_B2" };
        },
      },
    ],
  } as ExecHostInternalOptions);
  hB2.start();
  await hB2.waitUntilStopped();

  const bCheckB = new Board(dbPath, "alpha");
  expect(bCheckB.checkpoint("spark")).toBe(snapB2);
  expect(bCheckB.history().filter((e) => e.topic === "out").map((e) => e.summary)).toEqual(["FRESH_A2", "FRESH_B2"]);

  // --- Point C: killed / host restarted right AFTER commit (job stays done, checkpoint stays committed) ---
  bCheckB.publish("host", { topic: "room", type: "task", summary: "point-c" }, "pc");
  bCheckB.dispatch();
  const jobC = bCheckB.claim("spark")!;
  const snapC = makeValidSnap("snap-c", "committed-c");
  bCheckB.turn(jobC).saveCheckpoint(snapC);
  expect(bCheckB.complete(jobC, { topic: "out", type: "done", summary: "COMMITTED_C" })).toBeTruthy();
  bCheckB.close();

  // Restart host after commit -> must not re-run done job, and stale completion is rejected
  let ranC = 0;
  const hC = new ExecHost({
    dbPath,
    project: "alpha",
    host: "host",
    actorRoot,
    mode: "on-demand",
    scanMs: 25,
    workerIdleMs: 60,
    hostIdleMs: 100,
    agents: [
      {
        agent: "spark",
        handler: async () => {
          ranC++;
          return { topic: "out", type: "done", summary: "DUP_C" };
        },
      },
    ],
  } as ExecHostInternalOptions);
  hC.start();
  await hC.waitUntilStopped();
  expect(ranC).toBe(0);

  const bCheckC = new Board(dbPath, "alpha");
  expect(bCheckC.complete(jobC, { topic: "out", type: "done", summary: "STALE_C" })).toBe(false);
  expect(bCheckC.checkpoint("spark")).toBe(snapC);
  expect(bCheckC.history().filter((e) => e.topic === "out").map((e) => e.summary)).toEqual(["FRESH_A2", "FRESH_B2", "COMMITTED_C"]);
  bCheckC.close();
});

// 3. exec.lock single-instance, SIGKILL lock release, and coexistence with client-host host.lock
test("exec.lock enforces single exec-host, releases on SIGKILL, and coexists with client-host", async () => {
  const dir = mkDir("nb-i7-lock-");
  const dbPath = makeMigratedDb(dir, 10, "alpha");
  const actorRoot = join(dir, "actors");
  const sockPath = join(dir, "sock", "client.sock");

  const b = new Board(dbPath, "alpha");
  b.contracts.createOrganization({
    v: 2,
    project: "alpha",
    org: "studio",
    by: "host",
    roles: { dev: ["submit"] },
  });
  const ms = new Membership(b, "studio", "host");
  const reg = new ClientRegistry(b, ms);
  const clientHost = new ClientHost({ board: b, membership: ms, registry: reg, socketPath: sockPath });
  await clientHost.start();

  const h1 = new ExecHost({ dbPath, project: "alpha", host: "host", actorRoot, mode: "resident" });
  const h2 = new ExecHost({ dbPath, project: "alpha", host: "host", actorRoot, mode: "resident" });
  try {
    // ExecHost and ClientHost run simultaneously (independent locks).
    h1.start();
    const inv = reg.createInvite("host", { employee: "ext1", role: "dev", read: ["room"], publish: ["room"] });
    expect(reg.redeemInvite(inv.token).member.employee).toBe("ext1");

    // Second ExecHost on the same DB fails closed.
    expect(() => h2.start()).toThrow("already running");
  } finally {
    await h1.stop();
    await clientHost.close();
    b.close();
  }

  // SIGKILL a child holding exec.lock -> kernel releases lock -> new ExecHost acquires it.
  const holderScript = join(dir, "hold.ts");
  writeFileSync(
    holderScript,
    `import { ExecHost } from ${JSON.stringify(resolve(import.meta.dir, "../src/exec-host.ts"))};
const h = new ExecHost({ dbPath: ${JSON.stringify(dbPath)}, project: "alpha", host: "host", actorRoot: ${JSON.stringify(actorRoot)}, mode: "resident" });
h.start();
console.log("LOCKED");
await new Promise(() => {});`,
  );
  const child = Bun.spawn([process.execPath, holderScript], { stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();
  const firstChunk = await reader.read();
  expect(new TextDecoder().decode(firstChunk.value)).toContain("LOCKED");

  // While child holds lock, another ExecHost is refused.
  const blocked = new ExecHost({ dbPath, project: "alpha", host: "host", actorRoot, mode: "resident" });
  expect(() => blocked.start()).toThrow("already running");

  child.kill("SIGKILL");
  await child.exited;

  // After SIGKILL, lock is released by kernel and new ExecHost starts cleanly.
  const h3 = new ExecHost({ dbPath, project: "alpha", host: "host", actorRoot, mode: "resident" });
  h3.start();
  await h3.stop();
});

// 4. Corrupted snapshots: missing, corrupt JSON, truncated, FIFO, symlink, meta mismatch; host-only resolution; rollback persistence
test("corrupted snapshots quarantine without spawning worker or calling model, require host resolution, and survive DB rollback", async () => {
  const dir = mkDir("nb-i7-corrupt-");
  const dbPath = makeMigratedDb(dir, 10, "alpha");
  const actorRoot = join(dir, "actors");
  let modelCalls = 0;

  const b = new Board(dbPath, "alpha");
  b.contracts.createOrganization({
    v: 2, project: "alpha", org: "studio", by: "host", roles: { dev: ["submit"] },
  });
  b.register({ agent: "host", read: ["room", "out"], publish: ["room"] });
  const cases = ["a-missing", "a-json", "a-trunc", "a-fifo", "a-symlink", "a-meta"];
  for (const ag of cases) {
    b.register({ agent: ag, read: ["room"], publish: ["out"] });
    b.subscribe({ agent: ag, name: "sub-" + ag, all: [{ topic: "room", type: "go-" + ag }] });
    const d = actorPrivateDir(actorRoot, "alpha", ag);
    mkdirSync(d, { recursive: true, mode: 0o700 });
    let ckptPath = join(d, "sess.json");
    if (ag === "a-missing") {
      // Do not create file
    } else if (ag === "a-json") {
      writeFileSync(ckptPath, "{not valid json!!!");
    } else if (ag === "a-trunc") {
      writeFileSync(ckptPath, '{"meta":{"id":"sess","cwd":' + JSON.stringify(d) + '},"messages":[');
    } else if (ag === "a-fifo") {
      const mk = Bun.spawnSync(["mkfifo", ckptPath]);
      expect(mk.exitCode).toBe(0);
    } else if (ag === "a-symlink") {
      const target = join(dir, "outside.json");
      writeFileSync(target, JSON.stringify({ meta: { id: "sess", cwd: d }, messages: [] }));
      symlinkSync(target, ckptPath);
    } else if (ag === "a-meta") {
      writeFileSync(ckptPath, JSON.stringify({ meta: { id: "wrong-id", cwd: d }, messages: [] }));
    }
    b.storeHandle().write(() =>
      b.storeHandle().run("INSERT OR REPLACE INTO checkpoints(project,agent,path) VALUES (?,?,?)", "alpha", ag, ckptPath),
    );
    b.publish("host", { topic: "room", type: "go-" + ag, summary: "work-" + ag }, "k-" + ag);
  }
  b.close();

  const t0 = Date.now();
  const eh = new ExecHost({
    dbPath,
    project: "alpha",
    host: "host",
    actorRoot,
    mode: "on-demand",
    scanMs: 30,
    workerIdleMs: 60,
    hostIdleMs: 120,
    agents: cases.map((ag) => ({
      agent: ag,
      handler: async () => {
        modelCalls++;
        return { topic: "out", type: "done", summary: "should-not-run" };
      },
    })),
  } as ExecHostInternalOptions);
  const report = eh.start();
  await eh.waitUntilStopped();
  expect(Date.now() - t0).toBeLessThan(3000); // FIFO did not block!
  expect(modelCalls).toBe(0);
  expect(report.quarantinedAgents.sort()).toEqual([...cases].sort());

  // Check quarantine dir/file permissions (0700 / 0600) and original files preserved
  expect(statSync(eh.quarantineDir).mode & 0o777).toBe(0o700);
  expect(existsSync(join(actorPrivateDir(actorRoot, "alpha", "a-json"), "sess.json"))).toBe(true);
  expect(readFileSync(join(actorPrivateDir(actorRoot, "alpha", "a-json"), "sess.json"), "utf8")).toBe("{not valid json!!!");

  // Non-host cannot clear or abandon
  expect(() => eh.clearQuarantine("a-json", "a-json")).toThrow(ContractError);
  expect(() => eh.abandonSnapshotHistory("a-json", "a-json")).toThrow(ContractError);

  // Host cannot clear while snapshot is still corrupt
  expect(() => eh.clearQuarantine("host", "a-json")).toThrow("still invalid");

  // Host repairs a-json and clears quarantine -> a-json now executes
  const jsonDir = actorPrivateDir(actorRoot, "alpha", "a-json");
  writeFileSync(
    join(jsonDir, "sess.json"),
    JSON.stringify({ meta: { id: "sess", cwd: jsonDir }, messages: [] }),
  );
  eh.clearQuarantine("host", "a-json", "repaired_by_host");
  expect(eh.getQuarantine("a-json")).toBeNull();

  // Host explicitly abandons history for a-missing -> starts fresh session without auto-fallback
  eh.abandonSnapshotHistory("host", "a-missing", "host_accepted_fresh_start");
  expect(eh.getQuarantine("a-missing")).toBeNull();

  // Verify audit records & jobs still queued for both resolved agents
  const bAud = new Board(dbPath, "alpha");
  const acts = bAud.audit().map((a) => a.action);
  expect(acts).toContain("memory.snapshot_corrupt");
  expect(acts).toContain("memory.quarantine_cleared");
  expect(acts).toContain("memory.snapshot_abandoned");
  bAud.close();

  // Run exec-host again -> only repaired a-json and abandoned a-missing run
  const ran: string[] = [];
  const eh2 = new ExecHost({
    dbPath,
    project: "alpha",
    host: "host",
    actorRoot,
    mode: "on-demand",
    scanMs: 30,
    workerIdleMs: 60,
    hostIdleMs: 120,
    agents: cases.map((ag) => ({
      agent: ag,
      handler: async () => {
        ran.push(ag);
        return { topic: "out", type: "done", summary: "ok-" + ag };
      },
    })),
  } as ExecHostInternalOptions);
  eh2.start();
  await eh2.waitUntilStopped();
  expect(ran.sort()).toEqual(["a-json", "a-missing"]);

  // Quarantine files remain intact across DB rollback (TL0 #2).
  Board.rollback(dbPath, dbPath + ".v9.bak");
  expect(eh2.getQuarantine("a-trunc")).not.toBeNull();
  expect(eh2.getQuarantine("a-fifo")).not.toBeNull();
});

// 5. Sealed employee is NOT treated as corrupt, stays blocked with host event until host unseals
test("sealed employee is blocked without quarantine, emits host event, and runs only after host unseals", async () => {
  const dir = mkDir("nb-i7-sealed-");
  const dbPath = makeMigratedDb(dir, 10, "alpha");
  const actorRoot = join(dir, "actors");
  let workerRuns = 0;

  const b = new Board(dbPath, "alpha");
  b.contracts.createOrganization({
    v: 2,
    project: "alpha",
    org: "studio",
    by: "host",
    roles: { dev: ["submit"] },
  });
  const ms = new Membership(b, "studio", "host");
  const kh = new KnowledgeHandover(b, ms, { stateDir: dir });
  b.register({ agent: "host", read: ["room", "out"], publish: ["room"] });
  ms.join("host", { employee: "alice", role: "dev", session: "s-alice", read: ["room"], publish: ["out"] });
  b.subscribe({ agent: "alice", name: "sub", all: [{ topic: "room", type: "task" }] });
  kh.sealPersonalMemory("host", "alice", "offboarded");
  b.publish("host", { topic: "room", type: "task", summary: "wait-for-unseal" }, "k1");
  b.close();

  const eh1 = new ExecHost({
    dbPath,
    project: "alpha",
    host: "host",
    actorRoot,
    mode: "on-demand",
    scanMs: 30,
    workerIdleMs: 60,
    hostIdleMs: 120,
    hostEventTopic: "room",
    agents: [
      {
        agent: "alice",
        handler: async () => {
          workerRuns++;
          return { topic: "out", type: "done", summary: "ran" };
        },
      },
    ],
  } as ExecHostInternalOptions);
  const rep = eh1.start();
  await eh1.waitUntilStopped();
  expect(workerRuns).toBe(0);
  expect(eh1.getQuarantine("alice")).toBeNull(); // Distinct from corruption!
  expect(rep.sealedBlockedAgents).toEqual(["alice"]);

  const b2 = new Board(dbPath, "alpha");
  expect(b2.audit().some((a) => a.action === "exec.sealed_blocked" && a.agent === "alice")).toBe(true);
  expect(b2.history().filter((e) => e.topic === "room").some((e) => e.type === "exec.sealed_blocked")).toBe(true);
  expect(b2.status().jobs.filter((j) => j.agent === "alice" && j.state === "ready")).toHaveLength(1);
  // Host unseals alice -> now exec-host wakes alice and runs the queued job
  const kh2 = new KnowledgeHandover(b2, new Membership(b2, "studio", "host"), { stateDir: dir });
  kh2.unsealPersonalMemory("host", "alice", "rehired");
  b2.close();

  const eh2 = new ExecHost({
    dbPath,
    project: "alpha",
    host: "host",
    actorRoot,
    mode: "on-demand",
    scanMs: 30,
    workerIdleMs: 60,
    hostIdleMs: 120,
    agents: [
      {
        agent: "alice",
        handler: async () => {
          workerRuns++;
          return { topic: "out", type: "done", summary: "ran-after-unseal" };
        },
      },
    ],
  } as ExecHostInternalOptions);
  eh2.start();
  await eh2.waitUntilStopped();
  expect(workerRuns).toBe(1);
});

// 6. Idle period sends zero model requests (countable fake provider)
test("idle period sends zero model requests in resident mode and after worker reclamation", async () => {
  const source = process.env.NEO_SOURCE_DIR;
  expect(source).toBeTruthy();
  const dir = mkDir("nb-i7-idle-");
  const dbPath = makeMigratedDb(dir, 10, "alpha");
  const actorRoot = join(dir, "actors");
  const settingsDir = join(dir, "settings");
  const { server, requests } = startFakeProvider();
  writeFakeSettings(settingsDir, server.port!);

  try {
    const b = new Board(dbPath, "alpha");
    b.register({ agent: "host", read: ["room", "out"], publish: ["room"] });
    b.register({ agent: "spark", read: ["room"], publish: ["out"] });
    b.subscribe({ agent: "spark", name: "sub", all: [{ topic: "room", type: "task" }] });
    b.close();

    let actor: NeoActor | null = null;
    const eh = new ExecHost({
      dbPath,
      project: "alpha",
      host: "host",
      actorRoot,
      mode: "resident",
      scanMs: 40,
      workerIdleMs: 100,
      agents: [
        {
          agent: "spark",
          handler: async (input, signal, context) => {
            if (!actor) {
              actor = new NeoActor({
                board: eh.boardHandle(),
                agent: "spark",
                root: actorRoot,
                system: "You are Spark.",
                source,
                settings: settingsDir,
                provider: "local",
              });
            }
            const answer = await actor.send(input, signal, context!, input.inputs[0]!.summary);
            return { topic: "out", type: "done", summary: answer };
          },
          closeWorker: async () => {
            await actor?.close();
          },
        },
      ],
    } as ExecHostInternalOptions);
    eh.start();
    try {
      // Wait across several scan ticks with no tasks -> 0 model requests!
      await Bun.sleep(250);
      expect(requests.length).toBe(0);
    } finally {
      await eh.stop();
    }
    expect(requests.length).toBe(0);
  } finally {
    server.stop(true);
  }
});

// 7. Retry exhaustion -> dead, uniform host owner, IDs only (no job body), no auto-reclaim
test("retry exhaustion marks job dead with host owner, logs IDs only without job body, and never auto-reclaims", async () => {
  const dir = mkDir("nb-i7-dead-");
  const dbPath = makeMigratedDb(dir, 10, "alpha", { maxAttempts: 2, retryMs: 20, leaseMs: 100 });
  const actorRoot = join(dir, "actors");
  const secretBody = "SENSITIVE_JOB_BODY_991122";

  const b = new Board(dbPath, "alpha", { maxAttempts: 2, retryMs: 20, leaseMs: 100 });
  b.register({ agent: "host", read: ["room", "out"], publish: ["room"] });
  b.register({ agent: "worker1", read: ["room"], publish: ["out"] });
  b.subscribe({ agent: "worker1", name: "sub", all: [{ topic: "room", type: "task" }] });
  b.publish("host", { topic: "room", type: "task", summary: secretBody }, "dead-1");
  b.close();

  let attempts = 0;
  const eh1 = new ExecHost({
    dbPath,
    project: "alpha",
    host: "host",
    actorRoot,
    mode: "on-demand",
    scanMs: 25,
    workerIdleMs: 60,
    hostIdleMs: 150,
    agents: [
      {
        agent: "worker1",
        handler: async () => {
          attempts++;
          throw new Error("boom " + secretBody);
        },
      },
    ],
  } as ExecHostInternalOptions);
  eh1.start();
  await eh1.waitUntilStopped();
  expect(attempts).toBe(2);

  const b2 = new Board(dbPath, "alpha");
  const deadJobs = b2.status().jobs.filter((j) => j.state === "dead");
  expect(deadJobs).toHaveLength(1);
  const deadId = deadJobs[0]!.id;
  const deadAlert = b2.audit().find((a) => a.action === "alert" && a.ref === "dead:" + deadId);
  expect(deadAlert).toBeTruthy();
  expect(deadAlert!.detail).toContain(deadId);
  expect(deadAlert!.detail).toContain("owner=host");
  expect(deadAlert!.detail).not.toContain(secretBody);

  const ownerAudit = b2.audit().find((a) => a.action === "exec.dead_owner" && a.ref === deadId);
  expect(ownerAudit).toBeTruthy();
  expect(JSON.parse(ownerAudit!.detail)).toMatchObject({ job_id: deadId, agent: "worker1", owner: "host" });
  expect(ownerAudit!.detail).not.toContain(secretBody);
  b2.close();

  // Restarting exec-host must NOT auto-reclaim dead jobs
  const eh2 = new ExecHost({
    dbPath,
    project: "alpha",
    host: "host",
    actorRoot,
    mode: "on-demand",
    scanMs: 25,
    workerIdleMs: 60,
    hostIdleMs: 100,
    agents: [
      {
        agent: "worker1",
        handler: async () => {
          attempts++;
          return { topic: "out", type: "done", summary: "never" };
        },
      },
    ],
  } as ExecHostInternalOptions);
  eh2.start();
  await eh2.waitUntilStopped();
  expect(attempts).toBe(2);
});

// 8. Concurrency limit: default 2, configurable to 1
test("exec-host enforces global concurrency limit (default 2, configurable to 1)", async () => {
  expect(DEFAULT_MAX_CONCURRENCY).toBe(2);

  for (const limit of [2, 1]) {
    const dir = mkDir("nb-i7-conc-" + limit + "-");
    const dbPath = makeMigratedDb(dir, 10, "alpha");
    const actorRoot = join(dir, "actors");
    const agents = ["w1", "w2", "w3"];

    const b = new Board(dbPath, "alpha");
    b.register({ agent: "host", read: ["room", "out"], publish: ["room"] });
    for (const a of agents) {
      b.register({ agent: a, read: ["room"], publish: ["out"] });
      b.subscribe({ agent: a, name: "s-" + a, all: [{ topic: "room", type: "go" }] });
    }
    b.publish("host", { topic: "room", type: "go", summary: "fanout" }, "fan-1");
    b.close();

    let inFlight = 0;
    let peak = 0;
    let done = 0;
    const eh = new ExecHost({
      dbPath,
      project: "alpha",
      host: "host",
      actorRoot,
      mode: "on-demand",
      maxConcurrency: limit,
      scanMs: 20,
      workerIdleMs: 50,
      hostIdleMs: 120,
      agents: agents.map((a) => ({
        agent: a,
        handler: async () => {
          inFlight++;
          if (inFlight > peak) peak = inFlight;
          await Bun.sleep(80);
          inFlight--;
          done++;
          return { topic: "out", type: "done", summary: "ok-" + a };
        },
      })),
    } as ExecHostInternalOptions);
    eh.start();
    await eh.waitUntilStopped();
    expect(done).toBe(3);
    expect(peak).toBe(limit);
  }
});

// 9. Expired contract attempt is NOT auto-reassigned to another employee; same-employee retry uses ContractsV2.dispatch
test("exec-host does not auto-reassign expired contract attempts; same-employee retry uses ContractsV2.dispatch", async () => {
  const dir = mkDir("nb-i7-contract-");
  const dbPath = makeMigratedDb(dir, 10, "alpha", { leaseMs: 50 });
  const actorRoot = join(dir, "actors");

  const b = new Board(dbPath, "alpha", { leaseMs: 50 });
  b.contracts.createOrganization({
    v: 2,
    project: "alpha",
    org: "studio",
    by: "host",
    roles: { lead: ["dispatch", "accept"], dev1: ["submit"], dev2: ["submit"] },
  });
  const lead = b.contracts.appoint({ v: 2, project: "alpha", org: "studio", role: "lead", agent: "lead1", by: "host" });
  b.contracts.appoint({ v: 2, project: "alpha", org: "studio", role: "dev1", agent: "alice", by: "host" });
  b.contracts.appoint({ v: 2, project: "alpha", org: "studio", role: "dev2", agent: "bob", by: "host" });

  const first = b.contracts.dispatch({
    v: 2,
    project: "alpha",
    org: "studio",
    actor: { agent: "lead1", role: "lead", generation: lead.generation },
    action: "act-1",
    task: "task-1",
    title: "build feature",
    role: "dev1",
  });
  expect(first.agent).toBe("alice");
  b.close();

  await Bun.sleep(80);
  const eh = new ExecHost({ dbPath, project: "alpha", host: "host", actorRoot });
  eh.start();
  await eh.stop();

  const b2 = new Board(dbPath, "alpha");
  // Bob was NOT auto-assigned alice's expired task!
  const attempts = b2
    .storeHandle()
    .all<{ agent: string; role: string }>("SELECT agent, role FROM contract_attempts WHERE action='act-1'");
  expect(attempts).toEqual([{ agent: "alice", role: "dev1" }]);

  // Same-employee retry goes explicitly through ContractsV2.dispatch
  const retry = b2.contracts.dispatch({
    v: 2,
    project: "alpha",
    org: "studio",
    actor: { agent: "lead1", role: "lead", generation: lead.generation },
    action: "act-1",
    task: "task-1",
    title: "build feature",
    role: "dev1",
  });
  expect(retry.agent).toBe("alice");
  expect(retry.attempt).toBe(2);
  b2.close();
});

// 10. Version file reading hardening (FIFO, symlink, directory) never blocks recall or trace
test("handover recall and trace never block on FIFO, symlink, or directory version files and treat them as integrity failures", () => {
  const dir = mkDir("nb-i7-handover-safe-");
  const project = makeProjectFixture(dir, "team");
  const dbPath = makeMigratedDb(dir, 10, "team");
  const board = new Board(dbPath, "team");
  try {
    board.contracts.createOrganization({
      v: 2,
      project: "team",
      org: "studio",
      by: "bridge",
      roles: { dev1: ["submit"] },
    });
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room"], publish: ["room"] });
    const scope = { kind: "role" as const, role: "dev1" };

    const approvePage = (page: string) => {
      const p = kh.proposeKnowledge(project, {
        session: "sess-alice",
        page,
        text: "body-" + page,
        source: "raw/rules.md#L2",
        scope,
      });
      return kh.approveKnowledge("bridge", {
        project,
        proposalId: p.id,
        digest: review(project, p.id).digest,
        scope,
      });
    };

    const bFifo = approvePage("fifo-page");
    const bLink = approvePage("link-page");
    const bDir = approvePage("dir-page");
    const bOk = approvePage("ok-page");

    // 1. Replace with FIFO
    chmodSync(bFifo.filePath, 0o600);
    unlinkSync(bFifo.filePath);
    expect(Bun.spawnSync(["mkfifo", bFifo.filePath]).exitCode).toBe(0);

    // 2. Replace with symlink pointing to a real file
    const linkTarget = join(dir, "symlink-target.md");
    writeFileSync(linkTarget, readFileSync(bLink.filePath));
    chmodSync(bLink.filePath, 0o600);
    unlinkSync(bLink.filePath);
    symlinkSync(linkTarget, bLink.filePath);

    // 3. Replace with directory
    chmodSync(bDir.filePath, 0o600);
    unlinkSync(bDir.filePath);
    mkdirSync(bDir.filePath);

    const t0 = Date.now();
    const recalled = kh.recallFor("alice");
    const traced = kh.traceKnowledge({ kind: "role", role: "dev1" });
    expect(Date.now() - t0).toBeLessThan(2000); // Zero blocking on FIFO!

    expect(recalled.items.map((i) => i.page)).toEqual(["ok-page"]);
    expect(recalled.omittedRefs.map((r) => r.page).sort()).toEqual(["dir-page", "fifo-page", "link-page"]);
    expect(traced.find((t) => t.proposalId === bFifo.proposalId)?.integrity).toBe("mismatch");
    expect(traced.find((t) => t.proposalId === bLink.proposalId)?.integrity).toBe("mismatch");
    expect(traced.find((t) => t.proposalId === bDir.proposalId)?.integrity).toBe("mismatch");
    expect(traced.find((t) => t.proposalId === bOk.proposalId)?.integrity).toBe("ok");

    const audits = board
      .storeHandle()
      .all<{ ref: string }>("SELECT ref FROM audit_log WHERE action='knowledge.integrity_failed'");
    expect(audits.map((a) => a.ref).sort()).toEqual(
      [bDir.proposalId, bFifo.proposalId, bLink.proposalId].sort(),
    );
  } finally {
    board.close();
  }
});

// 11. Default v4 zero-write; exec-host refuses v4/v5 DB with SCHEMA_UPGRADE_REQUIRED and never creates/migrates
test("default open stays v4 with zero writes; exec-host refuses schema < v6 without creating or migrating", () => {
  const dir = mkDir("nb-i7-schema-");
  const v4Path = join(dir, "v4.sqlite");
  const b4 = new Board(v4Path, "alpha");
  expect(b4.schemaVersion).toBe(BOARD_DEFAULT_SCHEMA_VERSION);
  b4.close();

  const bytesBefore = readFileSync(v4Path);
  const reopen = new Board(v4Path, "alpha");
  expect(reopen.schemaVersion).toBe(4);
  reopen.close();
  expect(readFileSync(v4Path).equals(bytesBefore)).toBe(true);

  const eh = new ExecHost({ dbPath: v4Path, project: "alpha", host: "host", actorRoot: join(dir, "actors") });
  let err: unknown;
  try {
    eh.start();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ContractError);
  expect((err as ContractError).code).toBe("SCHEMA_UPGRADE_REQUIRED");
  expect(readFileSync(v4Path).equals(bytesBefore)).toBe(true);

  const ro = openReadOnlyDatabase(v4Path);
  try {
    expect((ro.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(4);
  } finally {
    ro.close();
  }

  // Non-existent DB must fail without creating it
  const missing = join(dir, "does-not-exist.sqlite");
  const ehMissing = new ExecHost({ dbPath: missing, project: "alpha", host: "host", actorRoot: join(dir, "actors") });
  expect(() => ehMissing.start()).toThrow("does not exist");
  expect(existsSync(missing)).toBe(false);
});

// 12. Replacing the path between open and read must not change the verified file being read
test("handover reads and hashes the opened version file fd when its path is replaced by another regular file", () => {
  const dir = mkDir("nb-i7-handover-fd-");
  const project = makeProjectFixture(dir, "team");
  const dbPath = makeMigratedDb(dir, 10, "team");
  const board = new Board(dbPath, "team");
  try {
    board.contracts.createOrganization({
      v: 2,
      project: "team",
      org: "studio",
      by: "bridge",
      roles: { dev1: ["submit"] },
    });
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room"], publish: ["room"] });
    const scope = { kind: "role" as const, role: "dev1" };
    const p = kh.proposeKnowledge(project, {
      session: "sess-alice",
      page: "fd-page",
      text: "ORIGINAL_FD_CONTENT",
      source: "raw/rules.md#L2",
      scope,
    });
    const binding = kh.approveKnowledge("bridge", {
      project,
      proposalId: p.id,
      digest: review(project, p.id).digest,
      scope,
    });
    const path = binding.filePath;
    const original = readFileSync(path, "utf8");
    const replacement = "REPLACEMENT_CONTENT";
    const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
    const staged = join(dir, "staged.md");

    const realOpen = fs.openSync;
    const realStat = fs.fstatSync;
    const realRead = fs.readFileSync;
    const replace = (content: string) => {
      writeFileSync(staged, content);
      fs.renameSync(staged, path);
    };
    const withSwap = <T>(initial: string, next: string, action: () => T): T => {
      replace(initial);
      const opened = new Set<number>();
      let swaps = 0;
      let reads = 0;
      const openSpy = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
        const fd = realOpen(...args);
        if (args[0] === path) {
          opened.add(fd);
          const flags = args[1] as number;
          expect(flags & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK);
          expect(flags & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
        }
        return fd;
      }) as typeof fs.openSync);
      const statSpy = spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
        const result = realStat(...args);
        if (opened.has(args[0] as number) && swaps === 0) {
          swaps++;
          replace(next);
        }
        return result;
      }) as typeof fs.fstatSync);
      const readSpy = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
        if (args[0] === path || (typeof args[0] === "number" && opened.has(args[0]))) {
          reads++;
          expect(typeof args[0]).toBe("number");
        }
        return realRead(...args);
      }) as typeof fs.readFileSync);
      try {
        const result = action();
        expect(swaps).toBe(1);
        expect(reads).toBe(1);
        expect(opened.size).toBeGreaterThan(0);
        for (const fd of opened) expect(() => realStat(fd)).toThrow();
        expect(realRead(path, "utf8")).toBe(next);
        return result;
      } finally {
        readSpy.mockRestore();
        statSpy.mockRestore();
        openSpy.mockRestore();
      }
    };

    // The opened file is valid; the path now points to different content.
    const recalled = withSwap(original, replacement, () => kh.recallFor("alice"));
    expect(recalled.items.find((i) => i.page === "fd-page")?.content).toBe(original);
    const tracedOriginal = withSwap(original, replacement, () => kh.traceKnowledge(scope));
    expect(tracedOriginal.find((e) => e.proposalId === p.id)?.integrity).toBe("ok");

    // The opened file is invalid; the path now points to the valid content.
    // The recorded hash must still be that of the opened file.
    const tampered = withSwap(replacement, original, () => kh.recallFor("alice"));
    expect(tampered.items.some((i) => i.page === "fd-page")).toBe(false);
    const audit = board
      .storeHandle()
      .all<{ detail: string }>(
        "SELECT detail FROM audit_log WHERE action='knowledge.integrity_failed' AND ref=?",
        p.id,
      );
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]!.detail)).toMatchObject({
      expected_digest: hash(original),
      actual_digest: hash(replacement),
    });
    const tracedTampered = withSwap(replacement, original, () => kh.traceKnowledge(scope));
    expect(tracedTampered.find((e) => e.proposalId === p.id)?.integrity).toBe("mismatch");
  } finally {
    board.close();
  }
});

async function quarantineAuthFixture(operation: "quarantine-clear" | "quarantine-abandon", organization = true, startupHost = "real-host") {
  const dir = mkDir("nb-i7-quarantine-auth-");
  const dbPath = makeMigratedDb(dir, 10, "alpha");
  const actorRoot = join(dir, "actors");
  const agentDir = actorPrivateDir(actorRoot, "alpha", "spark");
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const snapshot = join(agentDir, "sess.json");
  writeFileSync(snapshot, "SNAPSHOT_PRIVATE_BODY");

  const b = new Board(dbPath, "alpha");
  try {
    if (organization) {
      b.contracts.createOrganization({
        v: 2, project: "alpha", org: "studio", by: "real-host", roles: { dev: ["submit"] },
      });
    }
    b.register({ agent: "real-host", read: ["room", "out"], publish: ["room"] });
    b.register({ agent: "spark", read: ["room"], publish: ["out"] });
    b.subscribe({ agent: "spark", name: "sub", all: [{ topic: "room", type: "task" }] });
    b.publish("real-host", { topic: "room", type: "task", summary: "JOB_PRIVATE_BODY" }, "k1");
    b.storeHandle().write(() =>
      b.storeHandle().run(
        "INSERT OR REPLACE INTO checkpoints(project,agent,path) VALUES (?,?,?)",
        "alpha", "spark", snapshot,
      ),
    );
  } finally {
    b.close();
  }

  const host = new ExecHost({
    dbPath, project: "alpha", host: startupHost, actorRoot, mode: "resident",
    agents: [{ agent: "spark", handler: async () => ({ topic: "out", type: "done", summary: "unexpected" }) }],
  } as ExecHostInternalOptions);
  host.start();
  await host.stop();

  if (operation === "quarantine-clear") {
    writeFileSync(snapshot, JSON.stringify({ meta: { id: "sess", cwd: agentDir }, messages: [] }));
  }
  const key = createHash("sha256").update(JSON.stringify(["alpha", "spark"])).digest("hex");
  const quarantineFile = join(host.quarantineDir, key + ".json");
  const cli = (actor: string) => {
    const p = Bun.spawnSync([
      process.execPath, resolve(import.meta.dir, "../exec-host.ts"), operation,
      "--db", dbPath, "--project", "alpha", "--host", actor, "--agent", "spark",
      "--actor-root", actorRoot, "--reason", "CALLER_PRIVATE_REASON",
    ], { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, text: p.stdout.toString() + p.stderr.toString() };
  };
  const denied = () => {
    const board = new Board(dbPath, "alpha");
    try {
      return board.storeHandle().all<{ agent: string; ref: string; detail: string }>(
        "SELECT agent,ref,detail FROM audit_log WHERE action='memory.quarantine_denied' ORDER BY rowid",
      );
    } finally {
      board.close();
    }
  };
  const checkpoint = () => {
    const board = new Board(dbPath, "alpha");
    try {
      return board.checkpoint("spark");
    } finally {
      board.close();
    }
  };
  return { dbPath, actorRoot, host, quarantineFile, snapshot, cli, denied, checkpoint };
}

// 13. Quarantine resolution is authorized by the persisted project host, not by CLI arguments
for (const operation of ["quarantine-clear", "quarantine-abandon"] as const) {
  test("CLI " + operation + " rejects a forged --host and allows the real project host", async () => {
    const f = await quarantineAuthFixture(operation);
    expect(f.host.getQuarantine("spark")?.owner).toBe("real-host");
    const before = readFileSync(f.quarantineFile, "utf8");

    const forged = f.cli("attacker");
    expect(forged.code).not.toBe(0);
    expect(forged.text).toContain("FORBIDDEN");

    // The API must also ignore the host supplied to the ExecHost constructor.
    const attacker = new ExecHost({ dbPath: f.dbPath, project: "alpha", host: "attacker", actorRoot: f.actorRoot });
    const call = () => operation === "quarantine-clear"
      ? attacker.clearQuarantine("attacker", "spark", "CALLER_PRIVATE_REASON")
      : attacker.abandonSnapshotHistory("attacker", "spark", "CALLER_PRIVATE_REASON");
    let code: unknown;
    try { call(); } catch (err) { code = (err as ContractError).code; }
    expect(code).toBe("FORBIDDEN");

    expect(readFileSync(f.quarantineFile, "utf8")).toBe(before);
    expect(f.checkpoint()).toBe(f.snapshot);
    const denied = f.denied();
    expect(denied).toHaveLength(2);
    for (const d of denied) {
      expect(d.agent).toBe("spark");
      expect(d.ref).toBe("attacker");
      expect(JSON.parse(d.detail)).toEqual({
        agent: "spark", claimedActor: "attacker", reason: "actor_not_project_host",
      });
      for (const secret of ["SNAPSHOT_PRIVATE_BODY", "JOB_PRIVATE_BODY", "CALLER_PRIVATE_REASON"])
        expect(JSON.stringify(d)).not.toContain(secret);
    }

    const allowed = f.cli("real-host");
    expect(allowed.text).not.toContain("FORBIDDEN");
    expect(allowed.code).toBe(0);
    expect(existsSync(f.quarantineFile)).toBe(false);
    expect(f.checkpoint()).toBe(operation === "quarantine-clear" ? f.snapshot : null);
    expect(existsSync(f.snapshot)).toBe(true);
    expect(f.denied()).toHaveLength(2);
  });

  test(operation + " without an organization rejects every caller until the creator of a new organization resolves it", async () => {
    const f = await quarantineAuthFixture(operation, false);
    expect(f.host.getQuarantine("spark")?.owner).toBe("unresolved");
    const before = readFileSync(f.quarantineFile, "utf8");
    // "forged-host" is forged; "real-host" is the identity used when exec-host started.
    const claims = ["forged-host", "real-host"];
    for (const claim of claims) {
      const result = f.cli(claim);
      expect(result.code).not.toBe(0);
      expect(result.text).toContain("FORBIDDEN");
      expect(result.text).toContain("no_project_host");
      expect(result.text).toContain("请先创建组织、确定宿主，再解除隔离");

      const caller = new ExecHost({ dbPath: f.dbPath, project: "alpha", host: claim, actorRoot: f.actorRoot });
      let caught: ContractError | undefined;
      try {
        if (operation === "quarantine-clear") caller.clearQuarantine(claim, "spark", "CALLER_PRIVATE_REASON");
        else caller.abandonSnapshotHistory(claim, "spark", "CALLER_PRIVATE_REASON");
      } catch (err) {
        caught = err as ContractError;
      }
      expect(caught?.code).toBe("FORBIDDEN");
      expect(caught?.message).toContain("no_project_host");
      expect(caught?.message).toContain("请先创建组织、确定宿主，再解除隔离");
      expect(readFileSync(f.quarantineFile, "utf8")).toBe(before);
      expect(f.checkpoint()).toBe(f.snapshot);
    }
    const denied = f.denied();
    expect(denied.map((x) => JSON.parse(x.detail))).toEqual(
      claims.flatMap((claim) => [
        { agent: "spark", claimedActor: claim, reason: "no_project_host" },
        { agent: "spark", claimedActor: claim, reason: "no_project_host" },
      ]),
    );
    for (const x of denied) {
      for (const secret of ["SNAPSHOT_PRIVATE_BODY", "JOB_PRIVATE_BODY", "CALLER_PRIVATE_REASON"])
        expect(JSON.stringify(x)).not.toContain(secret);
    }

    const board = new Board(f.dbPath, "alpha");
    try {
      board.contracts.createOrganization({
        v: 2, project: "alpha", org: "studio", by: "org-creator", roles: { dev: ["submit"] },
      });
    } finally {
      board.close();
    }
    const mismatch = f.cli("real-host");
    expect(mismatch.code).not.toBe(0);
    expect(mismatch.text).toContain("actor_not_project_host");
    expect(readFileSync(f.quarantineFile, "utf8")).toBe(before);

    const allowed = f.cli("org-creator");
    expect(allowed.text).not.toContain("FORBIDDEN");
    expect(allowed.code).toBe(0);
    expect(existsSync(f.quarantineFile)).toBe(false);
    expect(f.checkpoint()).toBe(operation === "quarantine-clear" ? f.snapshot : null);
    expect(existsSync(f.snapshot)).toBe(true);
    expect(f.denied()).toHaveLength(5);
  });

  test(operation + " rejects a quarantine record whose owner differs from the project host", async () => {
    const f = await quarantineAuthFixture(operation);
    const record = JSON.parse(readFileSync(f.quarantineFile, "utf8")) as Record<string, unknown>;
    writeFileSync(f.quarantineFile, JSON.stringify({ ...record, owner: "someone-else" }));
    const before = readFileSync(f.quarantineFile, "utf8");

    const cli = f.cli("real-host");
    expect(cli.code).not.toBe(0);
    expect(cli.text).toContain("FORBIDDEN");

    let code: unknown;
    try {
      if (operation === "quarantine-clear") f.host.clearQuarantine("real-host", "spark");
      else f.host.abandonSnapshotHistory("real-host", "spark");
    } catch (err) {
      code = (err as ContractError).code;
    }
    expect(code).toBe("FORBIDDEN");
    expect(readFileSync(f.quarantineFile, "utf8")).toBe(before);
    expect(f.checkpoint()).toBe(f.snapshot);
    expect(f.denied().map((d) => JSON.parse(d.detail))).toEqual([
      { agent: "spark", claimedActor: "real-host", reason: "quarantine_owner_mismatch" },
      { agent: "spark", claimedActor: "real-host", reason: "quarantine_owner_mismatch" },
    ]);
  });
}

// 14. A version file replaced between lstat and open is an integrity failure
test("handover rejects a version file replaced between lstat and open by comparing dev and ino", () => {
  const dir = mkDir("nb-i7-handover-inode-");
  const project = makeProjectFixture(dir, "team");
  const dbPath = makeMigratedDb(dir, 10, "team");
  const board = new Board(dbPath, "team");
  try {
    board.contracts.createOrganization({
      v: 2, project: "team", org: "studio", by: "bridge", roles: { dev1: ["submit"] },
    });
    const ms = new Membership(board, "studio", "bridge");
    const kh = new KnowledgeHandover(board, ms, { stateDir: project.stateDir });
    ms.join("bridge", { employee: "alice", role: "dev1", session: "sess-alice", read: ["room"], publish: ["room"] });
    const scope = { kind: "role" as const, role: "dev1" };
    const p = kh.proposeKnowledge(project, {
      session: "sess-alice", page: "inode-page", text: "INODE_CONTENT", source: "raw/rules.md#L2", scope,
    });
    const binding = kh.approveKnowledge("bridge", {
      project, proposalId: p.id, digest: review(project, p.id).digest, scope,
    });
    const path = binding.filePath;
    // Identical bytes ensure only the dev/ino comparison can reject the replacement.
    const bytes = readFileSync(path);
    const realOpen = fs.openSync;
    let swaps = 0;

    const swapBeforeOpen = <T>(action: () => T): T => {
      const spy = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
        if (args[0] === path) {
          const staged = join(dir, "replacement-" + swaps + ".md");
          writeFileSync(staged, bytes);
          fs.renameSync(staged, path);
          swaps++;
        }
        return realOpen(...args);
      }) as typeof fs.openSync);
      try {
        return action();
      } finally {
        spy.mockRestore();
      }
    };

    expect(kh.recallFor("alice").items.map((i) => i.page)).toEqual(["inode-page"]);
    const recalled = swapBeforeOpen(() => kh.recallFor("alice"));
    expect(swaps).toBe(1);
    expect(recalled.items).toEqual([]);
    expect(recalled.omittedRefs.map((r) => r.page)).toEqual(["inode-page"]);
    const traced = swapBeforeOpen(() => kh.traceKnowledge(scope));
    expect(swaps).toBe(2);
    expect(traced.find((t) => t.proposalId === p.id)?.integrity).toBe("mismatch");
    expect(kh.recallFor("alice").items.map((i) => i.page)).toEqual(["inode-page"]);
  } finally {
    board.close();
  }
});
