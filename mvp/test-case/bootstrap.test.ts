import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { spyOn } from "bun:test";
import { dlopen as dlopenForTest, FFIType as FFITypeForTest } from "bun:ffi";
import * as fsForTest from "node:fs";
import { EXEC_LOCK_FILENAME } from "../src/host-liveness";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Board } from "../src/board";
import {
  delegationSkeleton,
  DEFAULT_REPORT_AT,
  MAX_DELEGATION_TEXT_LENGTH,
  DEFAULT_REPORT_TIMEZONE,
  discoverBlackboardService,
  OrganizationBootstrap,
  parseLongTermDelegation,
  registerServiceDiscovery,
  SERVICE_DISCOVERY_DIRNAME,
  SERVICE_DISCOVERY_FILENAME,
} from "../src/bootstrap";
import { ClientRegistry } from "../src/client-auth";
import { ContractError, type ContractErrorCode } from "../src/contracts-v2";
import { ExecHost, type ExecHostInternalOptions } from "../src/exec-host";
import {
  acquireHostLock,
  EXEC_HEARTBEAT_FILENAME,
  SCHEDULE_LOCK_FILENAME,
  tryAcquireFlock,
  execHostDir,
  probeHostService,
  SCHEDULE_HEARTBEAT_FILENAME,
  scheduleHostDir,
  writeHostHeartbeat,
} from "../src/host-liveness";
import { Membership } from "../src/neo/membership";
import { OwnerControl } from "../src/owner-control";
import { Recruitment } from "../src/recruitment";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
import { BOARD_DEFAULT_SCHEMA_VERSION } from "../src/storage";

const ACCEPTANCE_SENTENCE =
  "1 号，给你一万元模拟资金经营二手店，自行组队，初期采购逐笔报我审批，每天汇报";

const scheduleHostScript = resolve(import.meta.dir, "../schedule-host.ts");
const cleanupDirs: string[] = [];
const activeProcs: ReturnType<typeof Bun.spawn>[] = [];
const activeExecHosts: ExecHost[] = [];

afterEach(async () => {
  while (activeExecHosts.length) {
    try {
      await activeExecHosts.pop()!.stop();
    } catch {
      // ignore cleanup error
    }
  }
  while (activeProcs.length) {
    const p = activeProcs.pop()!;
    try {
      if (p.exitCode === null) {
        p.kill("SIGTERM");
        await Promise.race([p.exited, new Promise((r) => setTimeout(r, 1500))]);
        if (p.exitCode === null) {
          p.kill("SIGKILL");
          await p.exited;
        }
      }
    } catch {
      // ignore cleanup error
    }
  }
  while (cleanupDirs.length) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function mkDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanupDirs.push(dir);
  return dir;
}

function makeMigratedDb(dir: string, to = 10, project = "secondhand"): string {
  const dbPath = join(dir, project + ".sqlite");
  const b = new Board(dbPath, project);
  b.close();
  if (to > BOARD_DEFAULT_SCHEMA_VERSION) {
    Board.migrate(dbPath, { to });
  }
  return dbPath;
}

function expectContractError(fn: () => unknown, code: ContractErrorCode, msgPart?: string) {
  let caught: ContractError | undefined;
  try {
    fn();
  } catch (e) {
    caught = e as ContractError;
  }
  expect(caught).toBeInstanceOf(ContractError);
  expect(caught!.code).toBe(code);
  if (msgPart) expect(caught!.message).toContain(msgPart);
  return caught!;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw Error("timed out waiting for condition");
}

// 1. Deterministic recognition, missing-fields form, custom report time, and simulated-only enforcement (TL0 #1, #6, #8)
test("deterministic delegation parser recognizes acceptance sentence, returns missing-fields form when incomplete, and rejects real money", () => {
  const parsed = parseLongTermDelegation(ACCEPTANCE_SENTENCE);
  expect(parsed.recognized).toBe(true);
  expect(parsed.addressedSession).toBe("1号");
  expect(parsed.objective).toBe("经营二手店");
  expect(parsed.capitalRange).toEqual({ amount: 10000, currency: "CNY", simulated: true });
  expect(parsed.approvalMode).toBe("per_purchase");
  expect(parsed.reportCycle).toEqual({
    frequency: "daily",
    at: DEFAULT_REPORT_AT,
    timezone: DEFAULT_REPORT_TIMEZONE,
    explicitTime: false,
  });
  expect(DEFAULT_REPORT_AT).toBe("22:00");
  expect(parsed.manager).toEqual({ mode: "self_organized", id: null });
  expect(parsed.missingFields).toEqual([]);

  // Custom daily report time overrides default 22:00
  const customTime = parseLongTermDelegation(
    "给你5000元模拟资金经营书店，自行组队，采购逐笔审批，每天20:30汇报",
  );
  expect(customTime.recognized).toBe(true);
  expect(customTime.capitalRange).toEqual({ amount: 5000, currency: "CNY", simulated: true });
  expect(customTime.reportCycle).toEqual({
    frequency: "daily",
    at: "20:30",
    timezone: "Asia/Shanghai",
    explicitTime: true,
  });

  // Incomplete delegation does NOT create an organization; returns structured missing-fields form
  const dir = mkDir("nb-i8-form-");
  const dbPath = makeMigratedDb(dir, 8, "shop-form");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const boot = new OrganizationBootstrap(dbPath, "shop-form", stateDir);
  try {
    const res = boot.bootstrap({ kind: "host", actor: "boss" }, { text: "帮我看看二手店" });
    expect(res.status).toBe("needs_input");
    expect(res.managed).toBe(false);
    expect(res.canExit).toBe(false);
    expect(res.exitNotice).not.toContain("可以退出");
    expect(res.form).toBeDefined();
    expect(res.form!.missingFields).toEqual(["objective", "capitalRange", "approvalMode", "reportCycle", "manager"]);
    expect(res.form!.fields.map((f) => f.name)).toEqual([
      "objective",
      "capitalRange",
      "approvalMode",
      "reportCycle",
      "manager",
    ]);
    expect(boot.listBootstraps()).toHaveLength(0);
    expect(boot.board.contracts.projectHosts()).toHaveLength(0);

    // Real-money delegation is rejected (TL0 #8: simulated only)
    expectContractError(
      () =>
        boot.bootstrap(
          { kind: "host", actor: "boss" },
          { text: "给你一万元真实资金经营二手店，自行组队，初期采购逐笔报我审批，每天汇报" },
        ),
      "INVALID_CONTRACT",
      "simulated",
    );
    expectContractError(
      () =>
        boot.bootstrap(
          { kind: "host", actor: "boss" },
          {
            structured: {
              objective: "经营二手店",
              capitalRange: { amount: 10000, simulated: false },
              approvalMode: "per_purchase",
              reportCycle: { frequency: "daily", at: "22:00" },
              manager: "mgr1",
            },
          },
        ),
      "INVALID_CONTRACT",
      "simulated",
    );

    // Completing structured form succeeds
    const filled = boot.bootstrap(
      { kind: "host", actor: "boss" },
      {
        structured: {
          objective: "经营二手店",
          capitalRange: { amount: 10000, currency: "CNY", simulated: true },
          approvalMode: "per_purchase",
          reportCycle: { frequency: "daily", at: "22:00", timezone: "Asia/Shanghai" },
          manager: "mgr1",
        },
      },
    );
    expect(filled.project).toBe("shop-form");
    expect(filled.simulated).toBe(true);
    expect(filled.manager).toBe("mgr1");
    expect(filled.reportSchedule?.at).toBe("22:00");
    expect(filled.reportSchedule?.timezone).toBe("Asia/Shanghai");
    expect(filled.managed).toBe(false);
    expect(filled.canExit).toBe(false);
  } finally {
    boot.close();
  }
}, 20000);

// 2. End-to-end acceptance sentence, idempotent re-submission, OwnerControl policy reuse, host confirmation, and post-terminal background delivery
test("acceptance sentence bootstraps idempotently, reuses OwnerControl policy, blocks exit until host confirms, and delivers after terminal closes", async () => {
  const dir = mkDir("nb-i8-e2e-");
  const dbPath = makeMigratedDb(dir, 10, "secondhand");
  const stateDir = join(dir, "state");
  const actorRoot = join(dir, "actors");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  // Register discovery file (0700 dir, 0600 file)
  registerServiceDiscovery(stateDir, {
    available: true,
    dbPath,
    project: "secondhand",
    host: "boss",
  });

  // Start real schedule-host child process (acquires schedule.lock + writes schedule.heartbeat.json)
  const schedProc = Bun.spawn(
    [process.execPath, scheduleHostScript, "--db", dbPath, "--project", "secondhand", "--tick-ms", "50"],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  activeProcs.push(schedProc);

  // Wait for schedule-host lock + heartbeat to become live
  await waitFor(() => probeHostService({ service: "schedule-host", dbPath, project: "secondhand" }).alive, 5000);

  let deliveredCount = 0;
  let lastSummary = "";
  const execHost = new ExecHost({
    dbPath,
    project: "secondhand",
    host: "boss",
    actorRoot,
    mode: "resident",
    scanMs: 40,
    agents: [
      {
        agent: "manager",
        handler: async (input) => {
          deliveredCount++;
          lastSummary = input.inputs[0]?.summary ?? "";
          return {
            topic: "reports",
            type: "daily_report.delivered",
            summary: "后台日报已交付：" + lastSummary,
          };
        },
      },
    ],
  } as ExecHostInternalOptions);
  activeExecHosts.push(execHost);
  execHost.start();

  await waitFor(() => probeHostService({ service: "exec-host", dbPath, project: "secondhand" }).alive, 3000);

  const boot = new OrganizationBootstrap(dbPath, "secondhand", stateDir);
  let key: string;
  try {
    // Run acceptance sentence without manual login, employee specification, or slash command
    const first = boot.bootstrap({ kind: "host", actor: "boss" }, { text: ACCEPTANCE_SENTENCE });
    key = first.idempotencyKey!;

    expect(first.project).toBe("secondhand");
    expect(first.simulated).toBe(true);
    expect(first.capitalRange).toEqual({ amount: 10000, currency: "CNY", simulated: true });
    expect(first.manager).toBe("manager");
    expect(first.approvalConstraint?.mode).toBe("per_purchase");
    expect(first.reportSchedule?.at).toBe("22:00");
    expect(first.reportSchedule?.timezone).toBe("Asia/Shanghai");
    expect(typeof first.reportSchedule?.nextAt).toBe("number");
    expect(typeof first.inspectionSchedule?.nextAt).toBe("number");

    // Before host confirmation: NOT managed, MUST NOT tell user they can exit!
    expect(first.managed).toBe(false);
    expect(first.canExit).toBe(false);
    expect(first.reasons).toContain("awaiting_host_confirmation");
    expect(first.exitNotice).not.toContain("可以退出");

    // Re-submitting the same request creates only ONE company, no duplicate policy or schedules
    const dup = boot.bootstrap({ kind: "host", actor: "boss" }, { text: ACCEPTANCE_SENTENCE });
    expect(dup.idempotencyKey).toBe(key);
    expect(dup.org).toBe(first.org);
    expect(boot.listBootstraps()).toHaveLength(1);
    expect(boot.board.contracts.projectHosts()).toHaveLength(1);
    expect(boot.board.schedules().filter((s) => s.id.startsWith("bootstrap:report:"))).toHaveLength(1);

    // Same idempotency key with different content -> STATE_CONFLICT
    expectContractError(
      () =>
        boot.bootstrap(
          { kind: "host", actor: "boss" },
          {
            idempotencyKey: key,
            text: "1 号，给你两万元模拟资金经营二手店，自行组队，初期采购逐笔报我审批，每天汇报",
          },
        ),
      "STATE_CONFLICT",
      "idempotency key conflict",
    );

    // Verify #13 OwnerControl policy reuse (TL0 #9)
    const oc = new OwnerControl(boot.board, boot.ownerControlDbPath);
    try {
      const policy = oc.getCurrentPolicy();
      expect(policy.version).toBe(2);
      expect(policy.rules.maxSingleAmount).toBe(10000);
      expect(policy.rules.note).toContain("初期采购逐笔审批");
      // Purchase exceeding 10000 simulated capital ceiling is blocked by #13 OwnerControl
      expectContractError(
        () =>
          oc.requestPurchase(
            { kind: "host", actor: "boss" },
            {
              org: first.org!,
              item: "sku-watch",
              amount: 10001,
              quantity: 1,
              conditions: "二手测试",
              expiresAt: Date.now() + 60_000,
            },
          ),
        "FORBIDDEN",
        "amount_exceeds_max_single_amount",
      );
    } finally {
      oc.close();
    }

    // Manager proposes role & subscription (using authenticated membership)
    const ms = new Membership(boot.board, first.org!, "boss");
    ms.join("boss", {
      employee: "manager",
      role: "manager",
      session: "sess-mgr",
      read: ["room", "reports"],
      publish: ["room", "reports"],
    });
    const mgrCaller = { kind: "membership" as const, membership: ms, session: "sess-mgr" };

    const roleProp = boot.proposeRole(mgrCaller, key, {
      demandKey: "buyer-1",
      role: "buyer",
      responsibilities: "二手货源筛选与采购报价",
      capabilities: ["sourcing", "pricing"],
      workload: 2,
      budgetMicroUSD: 1_000_000,
      acceptanceCriteria: "每笔采购经老板逐笔审批",
    });
    const subProp = boot.proposeSubscription(mgrCaller, key, {
      agent: "manager",
      name: "daily-report-sub",
      topic: "reports",
      types: ["daily_report.due"],
    });

    // Manager CANNOT confirm proposals or handover (TL0 #4)
    expectContractError(() => boot.confirmProposal(mgrCaller, roleProp.id), "FORBIDDEN");
    expectContractError(() => boot.confirmHandover(mgrCaller, key), "FORBIDDEN");
    expect(boot.getStatus(key).managed).toBe(false);
    expect(boot.getStatus(key).canExit).toBe(false);

    // Host confirms proposals & handover
    boot.confirmProposal({ kind: "host", actor: "boss" }, roleProp.id);
    boot.confirmProposal({ kind: "host", actor: "boss" }, subProp.id);

    // Verify #4 Recruitment posting was created
    const rec = new Recruitment(boot.board, ms);
    expect(rec.listPostings().some((p) => p.demandKey === "buyer-1")).toBe(true);

    const managedRes = boot.confirmHandover({ kind: "host", actor: "boss" }, key);
    expect(managedRes.status).toBe("managed");
    expect(managedRes.managed).toBe(true);
    expect(managedRes.canExit).toBe(true);
    expect(managedRes.exitNotice).toContain("可以退出");
    expect(managedRes.reasons).toEqual([]);

    // Trigger a daily report event as if the schedule fired, then CLOSE the foreground bootstrap/board terminal!
    boot.board.publish(
      "boss",
      {
        topic: "reports",
        type: "daily_report.due",
        summary: "22:00 每日经营汇报触发",
      },
      "daily-report-due-1",
    );
  } finally {
    // Foreground terminal closes here!
    boot.close();
  }

  // After foreground terminal closed, background schedule-host + exec-host dispatch and deliver actual output!
  await waitFor(() => deliveredCount >= 1, 5000);
  expect(deliveredCount).toBe(1);
  expect(lastSummary).toContain("每日经营汇报");

  // Verify delivered fact persisted on board
  const verifyBoard = new Board(dbPath, "secondhand");
  try {
    const delivered = verifyBoard
      .history()
      .filter((e) => e.topic === "reports" && e.type === "daily_report.delivered");
    expect(delivered).toHaveLength(1);
  } finally {
    verifyBoard.close();
  }
});

// 3. Unreachable host / missing lock / stale heartbeat MUST report unmanaged even if discovery file claims running (TL0 #5)
test("missing or stale schedule-host or exec-host lock/heartbeat reports unmanaged and never says canExit", async () => {
  const dir = mkDir("nb-i8-liveness-");
  const dbPath = makeMigratedDb(dir, 10, "shop-live");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  // Discovery file falsely claims both daemons are running — probe MUST NOT trust it!
  registerServiceDiscovery(stateDir, {
    available: true,
    dbPath,
    project: "shop-live",
    host: "boss",
    scheduleHostRunning: true,
    execHostRunning: true,
  });

  const boot = new OrganizationBootstrap(dbPath, "shop-live", stateDir);
  try {
    const init = boot.bootstrap({ kind: "host", actor: "boss" }, { text: ACCEPTANCE_SENTENCE });
    const key = init.idempotencyKey!;
    const rProp = boot.proposeRole({ kind: "host", actor: "boss" }, key, {
      demandKey: "buyer-live",
      role: "buyer",
      responsibilities: "采购",
      capabilities: ["sourcing"],
      workload: 1,
      budgetMicroUSD: 500_000,
      acceptanceCriteria: "逐笔审批",
    });
    const sProp = boot.proposeSubscription({ kind: "host", actor: "boss" }, key, {
      agent: "manager",
      name: "sub-live",
      topic: "reports",
      types: ["daily_report.due"],
    });
    boot.confirmProposal({ kind: "host", actor: "boss" }, rProp.id);
    boot.confirmProposal({ kind: "host", actor: "boss" }, sProp.id);

    // Even after host confirms, both daemons are NOT running -> unmanaged!
    const confirmedNoDaemons = boot.confirmHandover({ kind: "host", actor: "boss" }, key);
    expect(confirmedNoDaemons.status).toBe("unmanaged");
    expect(confirmedNoDaemons.managed).toBe(false);
    expect(confirmedNoDaemons.canExit).toBe(false);
    expect(confirmedNoDaemons.exitNotice).not.toContain("可以退出");
    expect(confirmedNoDaemons.reasons.some((r) => r.startsWith("schedule-host_"))).toBe(true);
    expect(confirmedNoDaemons.reasons.some((r) => r.startsWith("exec-host_"))).toBe(true);

    // Start only schedule-host -> exec-host still missing -> still unmanaged!
    const schedProc = Bun.spawn(
      [process.execPath, scheduleHostScript, "--db", dbPath, "--project", "shop-live", "--tick-ms", "50"],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    activeProcs.push(schedProc);
    await waitFor(() => probeHostService({ service: "schedule-host", dbPath, project: "shop-live" }).alive, 5000);

    const onlySched = boot.getStatus(key);
    expect(onlySched.managed).toBe(false);
    expect(onlySched.canExit).toBe(false);
    expect(onlySched.reasons.some((r) => r.startsWith("exec-host_"))).toBe(true);
    expect(onlySched.reasons.some((r) => r.startsWith("schedule-host_"))).toBe(false);

    // Start exec-host -> now both live -> managed!
    const eh = new ExecHost({
      dbPath,
      project: "shop-live",
      host: "boss",
      actorRoot: join(dir, "actors"),
      mode: "resident",
      scanMs: 50,
    });
    activeExecHosts.push(eh);
    eh.start();
    await waitFor(() => probeHostService({ service: "exec-host", dbPath, project: "shop-live" }).alive, 3000);
    expect(boot.getStatus(key).managed).toBe(true);

    // Overwrite exec-host heartbeat with stale timestamp -> probe detects stale heartbeat -> unmanaged!
    writeHostHeartbeat(execHostDir(dbPath), EXEC_HEARTBEAT_FILENAME, {
      service: "exec-host",
      pid: process.pid,
      dbPath,
      project: "shop-live",
      at: Date.now() - 120_000,
    });
    const stale = boot.getStatus(key);
    expect(stale.managed).toBe(false);
    expect(stale.canExit).toBe(false);
    expect(stale.reasons).toContain("exec-host_heartbeat_stale");

    // Stop schedule-host -> lock released -> schedule-host_lock_not_held / heartbeat_missing -> unmanaged!
    schedProc.kill("SIGTERM");
    await schedProc.exited;
    const afterStop = boot.getStatus(key);
    expect(afterStop.managed).toBe(false);
    expect(afterStop.reasons.some((r) => r.startsWith("schedule-host_"))).toBe(true);
    expect(existsSync(join(scheduleHostDir(dbPath), SCHEDULE_HEARTBEAT_FILENAME))).toBe(false);
  } finally {
    boot.close();
  }
});

// 4. Identity & permission boundary + auto-all restriction (TL0 #4)
test("ordinary whiteboard messages, client credentials (even employee===owner), non-owner host, and auto-all sessions are rejected", () => {
  const dir = mkDir("nb-i8-auth-");
  const dbPath = makeMigratedDb(dir, 10, "shop-auth");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const boot = new OrganizationBootstrap(dbPath, "shop-auth", stateDir);
  try {
    // Board message cannot bootstrap
    expectContractError(
      () =>
        boot.bootstrap(
          { kind: "board_message", author: "boss", text: ACCEPTANCE_SENTENCE, eventId: "ev-1" },
          { text: ACCEPTANCE_SENTENCE },
        ),
      "FORBIDDEN",
      "whiteboard messages",
    );

    const init = boot.bootstrap({ kind: "host", actor: "boss" }, { text: ACCEPTANCE_SENTENCE });
    const key = init.idempotencyKey!;

    // Non-owner host cannot bootstrap or confirm
    expectContractError(
      () => boot.bootstrap({ kind: "host", actor: "intruder" }, { text: ACCEPTANCE_SENTENCE }),
      "FORBIDDEN",
      "actor_not_project_owner",
    );

    // Client credential (even forged with employee === owner) cannot confirm proposals or handover!
    const ms = new Membership(boot.board, init.org!, "boss");
    const reg = new ClientRegistry(boot.board, ms);
    const inv = reg.createInvite("boss", {
      employee: "buyer-ext",
      role: "buyer",
      name: "老板",
      read: ["room", "reports"],
      publish: ["room", "reports"],
    });
    const redeemed = reg.redeemInvite(inv.token);
    const realAuth = reg.authenticate(redeemed.token);
    const forgedRegistry = Object.create(reg) as ClientRegistry;
    forgedRegistry.authenticate = () => ({ ...realAuth, employee: "boss" });
    const forgedClient = { kind: "client" as const, registry: forgedRegistry, token: redeemed.token };

    const prop = boot.proposeRole({ kind: "host", actor: "boss" }, key, {
      demandKey: "buyer-auth",
      role: "buyer",
      responsibilities: "采购",
      capabilities: ["sourcing"],
      workload: 1,
      budgetMicroUSD: 100_000,
      acceptanceCriteria: "逐笔审批",
    });

    expectContractError(() => boot.confirmProposal(forgedClient, prop.id), "FORBIDDEN", "host_requires_authenticated_operator");
    expectContractError(() => boot.confirmHandover(forgedClient, key), "FORBIDDEN", "host_requires_authenticated_operator");
    expectContractError(
      () => boot.confirmProposal({ kind: "board_message", author: "boss", text: "确认", eventId: "ev-2" }, prop.id),
      "FORBIDDEN",
    );

    // auto-all session is rejected for both role and subscription proposals!
    expectContractError(
      () =>
        boot.proposeRole({ kind: "host", actor: "boss" }, key, {
          demandKey: "auto-role",
          role: "buyer",
          responsibilities: "采购",
          capabilities: ["sourcing"],
          workload: 1,
          budgetMicroUSD: 100_000,
          acceptanceCriteria: "逐笔审批",
          session: "sess-auto",
          sessionMode: "auto-all",
        }),
      "FORBIDDEN",
      "auto-all",
    );
    expectContractError(
      () =>
        boot.proposeSubscription({ kind: "host", actor: "boss" }, key, {
          agent: "buyer1",
          name: "sub-auto",
          topic: "room",
          types: ["task"],
          session: "sess-auto",
          sessionMode: "auto-all",
        }),
      "FORBIDDEN",
      "auto-all",
    );

    expect(boot.board.audit().some((a) => a.action === "bootstrap.impersonation_denied")).toBe(true);
    expect(boot.board.audit().some((a) => a.action === "bootstrap.host_denied")).toBe(true);
  } finally {
    boot.close();
  }
});

// 5. Hardened service discovery (0600 file, 0700 dir, no symlinks/FIFOs/credentials, parent realpath+dev/ino) (TL0 #7)
test("service discovery enforces 0700 dir, 0600 file, rejects symlinks, FIFOs, parent symlinks, and credentials", () => {
  const dir = mkDir("nb-i8-disc-");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const dbPath = makeMigratedDb(dir, 10, "shop-disc");

  // Missing discovery file
  const missing = discoverBlackboardService(stateDir);
  expect(missing.discovered).toBe(false);
  expect(missing.reasons).toContain("discovery_file_missing");

  // Rejects credentials in registerServiceDiscovery
  expectContractError(
    () =>
      registerServiceDiscovery(stateDir, {
        available: true,
        dbPath,
        project: "shop-disc",
        host: "boss",
        ...({ token: "secret-123" } as Record<string, unknown>),
      } as Parameters<typeof registerServiceDiscovery>[1]),
    "INVALID_CONTRACT",
    "credentials",
  );

  // Register valid discovery file -> check 0700 dir & 0600 file
  const filePath = registerServiceDiscovery(stateDir, {
    available: true,
    dbPath,
    project: "shop-disc",
    host: "boss",
  });
  const discDir = join(stateDir, SERVICE_DISCOVERY_DIRNAME);

  // Insecure file mode (0644) rejected
  chmodSync(filePath, 0o644);
  expect(discoverBlackboardService(stateDir).reasons).toContain("discovery_file_insecure_mode");
  chmodSync(filePath, 0o600);

  // Insecure dir mode (0755) rejected
  chmodSync(discDir, 0o755);
  expect(discoverBlackboardService(stateDir).reasons).toContain("discovery_dir_insecure_mode");
  chmodSync(discDir, 0o700);

  // Symlinked file rejected
  const decoyFile = join(dir, "decoy.json");
  writeFileSync(decoyFile, readFileSync(filePath), { mode: 0o600 });
  unlinkSync(filePath);
  symlinkSync(decoyFile, filePath);
  expect(discoverBlackboardService(stateDir).reasons).toContain("discovery_file_not_regular");
  unlinkSync(filePath);

  // FIFO (named pipe) rejected without blocking!
  const mkfifo = spawnSync("mkfifo", ["-m", "0600", filePath]);
  expect(mkfifo.status).toBe(0);
  expect(discoverBlackboardService(stateDir).reasons).toContain("discovery_file_not_regular");
  unlinkSync(filePath);

  // Symlinked parent directory rejected
  const decoyDir = join(dir, "decoy-dir");
  mkdirSync(decoyDir, { mode: 0o700 });
  writeFileSync(join(decoyDir, SERVICE_DISCOVERY_FILENAME), readFileSync(decoyFile), { mode: 0o600 });
  rmSync(discDir, { recursive: true, force: true });
  symlinkSync(decoyDir, discDir);
  expect(discoverBlackboardService(stateDir).reasons).toContain("discovery_dir_not_real_directory");
});

// 6. Schema < v8 refused without upgrading; v4 stays read-only & zero-write (TL0 #2, #3)
test("bootstrap refuses schema < v8 without migrating and leaves v4 database byte-identical with zero writes", () => {
  const dir = mkDir("nb-i8-schema-");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  for (const v of [4, 6, 7]) {
    const subDir = join(dir, "v" + v);
    mkdirSync(subDir, { recursive: true });
    const dbPath = makeMigratedDb(subDir, v, "legacy");
    const beforeBytes = readFileSync(dbPath);
    const bootDbPath = join(stateDir, "bootstrap-v" + v + ".sqlite");

    expectContractError(
      () => new OrganizationBootstrap(dbPath, "legacy", stateDir, { bootstrapDbPath: bootDbPath }),
      "SCHEMA_UPGRADE_REQUIRED",
      "v8",
    );
    expect(existsSync(bootDbPath)).toBe(false);
    expect(readFileSync(dbPath).equals(beforeBytes)).toBe(true);

    const ro = openReadOnlyDatabase(dbPath, { strict: true });
    try {
      expect((ro.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(v);
    } finally {
      ro.close();
    }
  }
});


// 7. Concurrent idempotency: 8 processes with same key + SIGKILL takeover + wait timeout STATE_CONFLICT (OR1 #1)
test("concurrent bootstrap across 8 processes returns same company with single policy bump and SIGKILL holder is taken over", async () => {
  const dir = mkDir("nb-i8-conc-");
  const dbPath = makeMigratedDb(dir, 10, "shop-conc");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const mvpRoot = resolve(import.meta.dir, "..");
  const workerScript = join(dir, "concurrent-worker.ts");
  writeFileSync(
    workerScript,
    [
      'import { OrganizationBootstrap } from ' + JSON.stringify(join(mvpRoot, "src/bootstrap.ts")) + ';',
      'const [dbPath, project, stateDir, idemKey, orgId, idx] = process.argv.slice(2);',
      'const boot = new OrganizationBootstrap(dbPath!, project!, stateDir!);',
      'try {',
      '  const res = boot.bootstrap({ kind: "host", actor: "boss" }, {',
      '    idempotencyKey: idemKey!,',
      '    org: orgId!,',
      '    text: "1号，给你一万元模拟资金经营二手店，自行组队，初期采购逐笔报我审批，每天汇报",',
      '  });',
      '  console.log(JSON.stringify({ idx, org: res.org, policyVersion: res.approvalConstraint?.policyVersion, key: res.idempotencyKey }));',
      '} finally {',
      '  boot.close();',
      '}',
    ].join("\n"),
  );

  const procs = Array.from({ length: 8 }, (_, idx) => {
    const child = spawn(process.execPath, [workerScript, dbPath, "shop-conc", stateDir, "idem-8way", "org-conc", String(idx)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveProc) => {
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d) => (stdout += d.toString()));
      child.stderr?.on("data", (d) => (stderr += d.toString()));
      child.on("close", (code) => resolveProc({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    });
  });

  const results = await Promise.all(procs);
  for (const r of results) {
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    const parsed = JSON.parse(r.stdout);
    expect(parsed.org).toBe("org-conc");
    expect(parsed.policyVersion).toBe(2);
    expect(parsed.key).toBe("idem-8way");
  }

  // Verify only one bootstrap record and OwnerControl policy bumped exactly once (v2)
  const check = new OrganizationBootstrap(dbPath, "shop-conc", stateDir);
  try {
    expect(check.listBootstraps().length).toBe(1);
    const oc = new OwnerControl(check.board, check.ownerControlDbPath);
    try {
      expect(oc.getCurrentPolicy().version).toBe(2);
    } finally {
      oc.close();
    }
  } finally {
    check.close();
  }

  // SIGKILL takeover + wait timeout returning STATE_CONFLICT (in_progress)
  const dir2 = mkDir("nb-i8-sigkill-");
  const db2 = makeMigratedDb(dir2, 10, "shop-kill");
  const state2 = join(dir2, "state");
  mkdirSync(state2, { recursive: true, mode: 0o700 });
  const holderScript = join(dir2, "holder.ts");
  writeFileSync(
    holderScript,
    [
      'import { createHash } from "node:crypto";',
      'import { Database } from "bun:sqlite";',
      'import { OrganizationBootstrap, parseLongTermDelegation } from ' + JSON.stringify(join(mvpRoot, "src/bootstrap.ts")) + ';',
      'import { tryAcquireFlock } from ' + JSON.stringify(join(mvpRoot, "src/host-liveness.ts")) + ';',
      'const [dbPath, project, stateDir, idemKey] = process.argv.slice(2);',
      'const boot = new OrganizationBootstrap(dbPath!, project!, stateDir!);',
      'boot.close();',
      'const keyHash = createHash("sha256").update(idemKey!).digest("hex").slice(0, 32);',
      'const lock = tryAcquireFlock(dbPath! + ".bootstrap", keyHash + ".lock");',
      'if (!lock) process.exit(2);',
      'const p = parseLongTermDelegation("1号，给你一万元模拟资金经营二手店，自行组队，初期采购逐笔报我审批，每天汇报");',
      'const bdb = new Database(boot.bootstrapDbPath);',
      'const fp = createHash("sha256").update(JSON.stringify({',
      '  project, org: "org-kill", host: "boss", manager: p.manager!.id ?? "manager",',
      '  objective: p.objective, capitalRange: p.capitalRange,',
      '  approvalMode: p.approvalMode, reportCycle: { frequency: p.reportCycle!.frequency, at: p.reportCycle!.at, timezone: p.reportCycle!.timezone },',
      '})).digest("hex");',
      'const now = Date.now();',
      'bdb.query("INSERT INTO bootstrap_records(idempotency_key,project,org,request_fingerprint,host,manager,objective,capital_amount,capital_currency,simulated,approval_mode,policy_version,report_timezone,report_at,review_period_ms,step,owner_pid,started_at,host_confirmed,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,\x27in_progress\x27,?,?,0,?,?)")',
      '  .run(idemKey!, project!, "org-kill", fp, "boss", "1号", "经营二手店", 10000, "CNY", 1, "per_purchase", 1, "Asia/Shanghai", "22:00", 86400000, process.pid, now, now, now);',
      'bdb.close();',
      'console.log("LOCKED");',
      'setInterval(() => {}, 1000);',
    ].join("\n"),
  );

  const holder = spawn(process.execPath, [holderScript, db2, "shop-kill", state2, "idem-kill"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolveReady, rejectReady) => {
    let buf = "";
    holder.stdout?.on("data", (d) => {
      buf += d.toString();
      if (buf.includes("LOCKED")) resolveReady();
    });
    holder.on("exit", (code) => rejectReady(new Error("holder exited early: " + code)));
  });

  // While holder is alive, short wait timeout returns STATE_CONFLICT (in_progress), not unhandled error
  const waiter = new OrganizationBootstrap(db2, "shop-kill", state2, { bootstrapWaitTimeoutMs: 120 });
  try {
    expectContractError(
      () =>
        waiter.bootstrap(
          { kind: "host", actor: "boss" },
          {
            idempotencyKey: "idem-kill",
            org: "org-kill",
            text: "1号，给你一万元模拟资金经营二手店，自行组队，初期采购逐笔报我审批，每天汇报",
          },
        ),
      "STATE_CONFLICT",
      "in_progress",
    );

    // SIGKILL holder -> kernel releases flock -> next process takes over and completes
    holder.kill("SIGKILL");
    await new Promise<void>((r) => holder.on("close", () => r()));

    const recovered = waiter.bootstrap(
      { kind: "host", actor: "boss" },
      {
        idempotencyKey: "idem-kill",
        org: "org-kill",
        text: "1号，给你一万元模拟资金经营二手店，自行组队，初期采购逐笔报我审批，每天汇报",
      },
    );
    expect(recovered.org).toBe("org-kill");
    expect(recovered.approvalConstraint?.policyVersion).toBe(2);
    expect(recovered.reportSchedule?.scheduleId).toBe("bootstrap:report:org-kill");
  } finally {
    holder.kill("SIGKILL");
    waiter.close();
  }
});

// 8. Cross-project / cross-db identity check in getStatus & confirmHandover (OR1 #2)
test("cross-project discovery mismatch reports unmanaged with discovery_mismatch in both getStatus and confirmHandover", async () => {
  const dir = mkDir("nb-i8-crossproj-");
  const dirA = join(dir, "projA");
  const dirB = join(dir, "projB");
  const sharedState = join(dir, "state");
  mkdirSync(dirA, { recursive: true, mode: 0o700 });
  mkdirSync(dirB, { recursive: true, mode: 0o700 });
  mkdirSync(sharedState, { recursive: true, mode: 0o700 });

  const dbA = makeMigratedDb(dirA, 10, "proj-a");
  const dbB = makeMigratedDb(dirB, 10, "proj-b");

  // Only project B has live schedule-host + exec-host daemons and registers discovery
  const shB = spawn(
    process.execPath,
    [scheduleHostScript, "--db", dbB, "--project", "proj-b", "--tick-ms", "50"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const actorRootB = join(dirB, "actors");
  mkdirSync(actorRootB, { recursive: true, mode: 0o700 });
  const ehB = new ExecHost({
    dbPath: dbB,
    project: "proj-b",
    host: "boss",
    actorRoot: actorRootB,
    pollMs: 100,
  } as ExecHostInternalOptions);
  await ehB.start();

  try {
    // Wait for schedule-host B heartbeat
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (probeHostService({ service: "schedule-host", dbPath: dbB, project: "proj-b" }).alive) break;
      await Bun.sleep(50);
    }
    registerServiceDiscovery(sharedState, { dbPath: dbB, project: "proj-b", host: "boss", available: true });

    const bootA = new OrganizationBootstrap(dbA, "proj-a", sharedState);
    try {
      const initA = bootA.bootstrap({ kind: "host", actor: "boss" }, { text: ACCEPTANCE_SENTENCE });
      expect(initA.managed).toBe(false);
      expect(initA.canExit).toBe(false);
      expect(initA.reasons).toContain("discovery_mismatch");

      const statusA = bootA.getStatus(initA.idempotencyKey!);
      expect(statusA.managed).toBe(false);
      expect(statusA.canExit).toBe(false);
      expect(statusA.reasons).toContain("discovery_mismatch");

      const roleProp = bootA.proposeRole({ kind: "host", actor: "boss" }, initA.idempotencyKey!, {
        demandKey: "buyer-a",
        role: "buyer",
        responsibilities: "采购",
        capabilities: ["sourcing"],
        workload: 1,
        budgetMicroUSD: 100_000,
        acceptanceCriteria: "逐笔审批",
      });
      bootA.confirmProposal({ kind: "host", actor: "boss" }, roleProp.id);
      const subProp = bootA.proposeSubscription({ kind: "host", actor: "boss" }, initA.idempotencyKey!, {
        agent: "buyer-a",
        name: "sub-a",
        topic: "room",
        types: ["task"],
      });
      bootA.confirmProposal({ kind: "host", actor: "boss" }, subProp.id);
      const handoverA = bootA.confirmHandover({ kind: "host", actor: "boss" }, initA.idempotencyKey!);
      expect(handoverA.managed).toBe(false);
      expect(handoverA.canExit).toBe(false);
      expect(handoverA.reasons).toContain("discovery_mismatch");
    } finally {
      bootA.close();
    }
  } finally {
    await ehB.stop();
    shB.kill("SIGTERM");
    await new Promise<void>((r) => shB.on("close", () => r()));
  }
});

// 9. Strict real-money detection & explicit simulated-capital requirement (OR1 #3)
test("real-money keywords are always rejected even with simulated words and lone 模拟 requires explicit capital type", () => {
  const dir = mkDir("nb-i8-realmoney-");
  const dbPath = makeMigratedDb(dir, 10, "shop-rm");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const boot = new OrganizationBootstrap(dbPath, "shop-rm", stateDir);

  try {
    const forbiddenSentences = [
      // OR1 probe sentences
      "1号，模拟经营二手店，给你一万元真实资金，自行组队，初期采购逐笔报我审批，每天汇报",
      "1号，模拟经营二手店，用我银行卡转账10000元，自行组队，初期采购逐笔报我审批，每天汇报",
      "1号，给你一万元模拟资金，不够用真实资金转账经营二手店，自行组队，初期采购逐笔报我审批，每天汇报",
      // Additional real-money & mixed phrasings
      "1号，给你一万元真钱经营二手店，自行组队，初期采购逐笔报我审批，每天汇报",
      "1号，实盘一万元模拟经营二手店，自行组队，初期采购逐笔报我审批，每天汇报",
      "1号，用信用卡付一万元模拟资金经营二手店，自行组队，初期采购逐笔报我审批，每天汇报",
      "1号，通过支付宝或微信支付充值一万元经营二手店，自行组队，初期采购逐笔报我审批，每天汇报",
      "1号，先打款汇款到付款账户一万元模拟资金经营二手店，自行组队，初期采购逐笔报我审批，每天汇报",
    ];
    // 按 #14 §11/§11.1 8B: 无模拟资金槽位直接 INVALID_CONTRACT；有模拟资金但自由文本含真钱词返回 risk_confirm_required 且无副作用
    for (const text of forbiddenSentences) {
      const hasSimSlot = /(模拟资金|虚拟资金)/.test(text);
      if (hasSimSlot) {
        const res = boot.bootstrap({ kind: "host", actor: "boss" }, { text });
        expect(res.status).toBe("risk_confirm_required");
        expect(res.managed).toBe(false);
        expect(res.canExit).toBe(false);
        expect(res.riskConfirmation?.confirmationId).toBeTruthy();
      } else {
        expectContractError(
          () => boot.bootstrap({ kind: "host", actor: "boss" }, { text }),
          "INVALID_CONTRACT",
          "real-money",
        );
      }
    }
    expect(boot.listBootstraps()).toHaveLength(0);
    expect(boot.board.contracts.projectHosts()).toHaveLength(0);

    // Lone "模拟" (without "模拟资金" or "虚拟资金") must NOT count as simulated capital -> returns missing-fields form
    const loneSim = boot.bootstrap(
      { kind: "host", actor: "boss" },
      { text: "1号，模拟经营二手店，投入一万元，自行组队，初期采购逐笔报我审批，每天汇报" },
    );
    expect(loneSim.status).toBe("needs_input");
    expect(loneSim.managed).toBe(false);
    expect(loneSim.form?.missingFields).toContain("capitalRange");

    // Explicit "虚拟资金" is accepted as simulated capital
    const virtual = parseLongTermDelegation(
      "1号，给你一万元虚拟资金经营二手店，自行组队，初期采购逐笔报我审批，每天汇报",
    );
    expect(virtual.recognized).toBe(true);
    expect(virtual.capitalRange).toEqual({ amount: 10000, currency: "CNY", simulated: true });
  } finally {
    boot.close();
  }
});

// 10. Liveness probing: dead PID and /proc/locks PID mismatch on Linux (OR1 #4)
test("probeHostService rejects dead heartbeat PID and unrelated live PID via /proc/locks on Linux", () => {
  const dir = mkDir("nb-i8-pidcheck-");
  const dbPath = join(dir, "board.sqlite");
  writeFileSync(dbPath, "");
  const lockDir = scheduleHostDir(dbPath);
  const lock = tryAcquireFlock(lockDir, SCHEDULE_LOCK_FILENAME);
  expect(lock).not.toBeNull();
  try {
    const now = Date.now();
    // Dead PID
    writeHostHeartbeat(lockDir, SCHEDULE_HEARTBEAT_FILENAME, {
      service: "schedule-host",
      pid: 999_999_999,
      project: "p-pid",
      dbPath,
      at: now,
    });
    const deadRes = probeHostService({ service: "schedule-host", dbPath, project: "p-pid", now });
    expect(deadRes.alive).toBe(false);
    expect(deadRes.reason).toBe("schedule-host_pid_dead");

    // Unrelated live PID (parent PID != process.pid which holds the flock)
    if (process.platform === "linux" && process.ppid > 0 && process.ppid !== process.pid) {
      writeHostHeartbeat(lockDir, SCHEDULE_HEARTBEAT_FILENAME, {
        service: "schedule-host",
        pid: process.ppid,
        project: "p-pid",
        dbPath,
        at: now,
      });
      const mismatchRes = probeHostService({ service: "schedule-host", dbPath, project: "p-pid", now });
      expect(mismatchRes.alive).toBe(false);
      expect(mismatchRes.reason).toBe("schedule-host_lock_owner_mismatch");
    }

    // Matching PID succeeds
    writeHostHeartbeat(lockDir, SCHEDULE_HEARTBEAT_FILENAME, {
      service: "schedule-host",
      pid: process.pid,
      project: "p-pid",
      dbPath,
      at: now,
    });
    const okRes = probeHostService({ service: "schedule-host", dbPath, project: "p-pid", now });
    expect(okRes.alive).toBe(true);
  } finally {
    lock!.release();
  }
});

// 11. Recursive assertNoCredentials with case-insensitive regex (OR1 #5)
test("registerServiceDiscovery recursively rejects nested credential keys case-insensitively", () => {
  const dir = mkDir("nb-i8-creds-");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const dbPath = join(dir, "board.sqlite");
  writeFileSync(dbPath, "");

  const badPayloads: Record<string, unknown>[] = [
    { access_token: "x" },
    { nested: { deep: { Api_Key: "y" } } },
    { list: [{ SessionCookie: "z" }] },
    { meta: { authHeader: "Bearer 123" } },
    { nested: { user_passwd: "pw" } },
    { nested: { PrivateKey: "pem" } },
  ];
  for (const extra of badPayloads) {
    expectContractError(
      () =>
        registerServiceDiscovery(stateDir, {
          dbPath,
          project: "p-creds",
          available: true,
          ...extra,
        } as unknown as Parameters<typeof registerServiceDiscovery>[1]),
      "INVALID_CONTRACT",
      "credentials",
    );
  }
});

// 12. Input length cap at 4096 characters (OR1 #6)
test("parseLongTermDelegation enforces 4096-character maximum and throws INVALID_CONTRACT when exceeded", () => {
  const atLimit = "a".repeat(MAX_DELEGATION_TEXT_LENGTH);
  const ok = parseLongTermDelegation(atLimit);
  expect(ok.recognized).toBe(false);

  const overLimit = "a".repeat(MAX_DELEGATION_TEXT_LENGTH + 1);
  expectContractError(() => parseLongTermDelegation(overLimit), "INVALID_CONTRACT", "4096");
});

// 13. host-liveness acquireHostLock and writeHostHeartbeat reject symlink lockDir (OR1 #7)
test("acquireHostLock and writeHostHeartbeat reject symlinked lockDir", () => {
  const dir = mkDir("nb-i8-symdir-");
  const realTarget = join(dir, "real");
  mkdirSync(realTarget, { recursive: true, mode: 0o700 });
  const symDir = join(dir, "sym.schedule");
  symlinkSync(realTarget, symDir);

  expect(() => acquireHostLock(symDir, SCHEDULE_LOCK_FILENAME, "schedule-host")).toThrow(/symlink/);
  expect(() =>
    writeHostHeartbeat(symDir, SCHEDULE_HEARTBEAT_FILENAME, {
      service: "schedule-host",
      pid: process.pid,
      project: "p-sym",
      dbPath: join(dir, "board.sqlite"),
      at: Date.now(),
    }),
  ).toThrow(/symlink/);
});


// R3: normalized real-money detection
test("normalized real-money detection rejects OR1 r4b inputs orgx1 through orgx7", () => {
  const dir = mkDir("nb-i8-r3-money-");
  const dbPath = makeMigratedDb(dir, 10, "shop-r3-money");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const boot = new OrganizationBootstrap(dbPath, "shop-r3-money", stateDir);
  const tail = "，自行组队，初期采购逐笔报我审批，每天汇报";
  const cases: [string, string][] = [
    ["orgx1", "1号，给你一万元模拟资金，另用真實資金经营二手店" + tail],
    ["orgx2", "1号，给你一万元模拟资金，真金白银经营二手店" + tail],
    ["orgx3", "1号，给你一万元模拟资金，现金经营二手店" + tail],
    ["orgx4", "1号，给你一万元模拟资金，真 实 资 金经营二手店" + tail],
    ["orgx5", "1号，给你一万元模拟资金，real money 经营二手店" + tail],
    ["orgx6", "1号，给你一万元模拟资金，bank transfer 经营二手店" + tail],
    ["orgx7", "1号，给你一万元模拟资金，微信转经营二手店" + tail],
  ];
  try {
    // 按 #14 §11/§11.1 8B: 自由文本命中真钱词返回 risk_confirm_required，不产生任何副作用
    for (const [org, text] of cases) {
      const res = boot.bootstrap({ kind: "host", actor: "boss" }, { idempotencyKey: org, org, text });
      expect({ org, status: res.status, managed: res.managed, canExit: res.canExit }).toEqual({
        org,
        status: "risk_confirm_required",
        managed: false,
        canExit: false,
      });
      expect(res.riskConfirmation?.confirmationId).toBeTruthy();
    }
    expect(boot.listBootstraps()).toHaveLength(0);
    expect(boot.board.contracts.projectHosts()).toHaveLength(0);

    const benign = boot.bootstrap(
      { kind: "host", actor: "boss" },
      { idempotencyKey: "benign", org: "org-benign", text: "1号，给你一万元模拟资金，模拟转账记账经营二手店" + tail },
    );
    expect(benign.org).toBe("org-benign");
    expect(benign.capitalRange?.simulated).toBe(true);
    expect(boot.listBootstraps()).toHaveLength(1);
    expect(boot.board.contracts.projectHosts().length).toBeGreaterThan(0);
  } finally {
    boot.close();
  }
});

test("real-money dictionary rejects every normalized term and only exempts immediately prefixed occurrences", () => {
  const terms = [
    "真实资金", "真钱", "实盘", "银行卡", "信用卡", "转账",
    "支付宝", "微信支付", "打款", "充值", "汇款", "付款账户",
    "真金白银", "现金", "人民币", "储蓄卡", "借记卡", "对公账户",
    "微信转", "银行转", "real money", "bank transfer", "wire transfer", "credit card", "cash",
  ];
  const sentence = (part: string) =>
    "1号，给你一万元模拟资金，" + part + "经营二手店，自行组队，初期采购逐笔报我审批，每天汇报";
  for (const term of terms) {
    const parsed = parseLongTermDelegation(sentence(term));
    expect({ term, detected: parsed.realMoneyDetected }).toEqual({ term, detected: true });
  }
  for (const part of [
    "真實資金", "真钱", "真錢", "人民幣", "付款帳戶", "銀行轉", "匯款", "儲蓄卡", "現金",
    "真　实　资　金", "ＣＡＳＨ", "REAL MONEY", "Wire\tTransfer", "creditcard",
    "模拟转账，再转账", "模拟转账，现金", "模拟的转账",
    "cashier", // Conservative substring matching also rejects words containing "cash".
  ]) {
    expect({ part, detected: parseLongTermDelegation(sentence(part)).realMoneyDetected }).toEqual({
      part,
      detected: true,
    });
  }
  for (const part of ["模拟转账", "虚拟充值", "模拟，转账"]) {
    const parsed = parseLongTermDelegation(sentence(part));
    expect(parsed.realMoneyDetected).toBe(false);
    expect(parsed.recognized).toBe(true);
  }
});

function withLockReplacement<T>(
  matches: (path: string) => boolean,
  replacements: number,
  fn: (state: { checks: number; fds: number[]; paths: string[] }) => T,
  mode: "replace" | "remove" = "replace",
): T {
  const realFstat = fsForTest.fstatSync;
  const state = { checks: 0, fds: [] as number[], paths: [] as string[] };
  const spy = spyOn(fsForTest, "fstatSync").mockImplementation(((...args: Parameters<typeof fsForTest.fstatSync>) => {
    const result = (realFstat as (...a: unknown[]) => unknown)(...args);
    const fd = args[0] as number;
    let path = "";
    try {
      path = fsForTest.readlinkSync("/proc/self/fd/" + fd);
    } catch {
      // Not relevant to the injected race.
    }
    if (matches(path)) {
      state.checks++;
      state.fds.push(fd);
      state.paths.push(path);
      if (state.checks <= replacements) {
        fsForTest.renameSync(path, path + ".old." + state.checks);
        if (mode === "replace") writeFileSync(path, "", { mode: 0o600 });
      }
    }
    return result;
  }) as typeof fsForTest.fstatSync);
  try {
    return fn(state);
  } finally {
    spy.mockRestore();
  }
}

test.skipIf(process.platform !== "linux")("flock acquisition retries when the locked inode differs from the lock path", () => {
  const dir = mkDir("nb-i8-r3-lock-");
  for (const mode of ["replace", "remove"] as const) {
    const lockDir = join(dir, mode);
    const path = join(lockDir, SCHEDULE_LOCK_FILENAME);
    withLockReplacement((p) => p === path, 3, (state) => {
      const lock = acquireHostLock(lockDir, SCHEDULE_LOCK_FILENAME, "schedule-host");
      try {
        expect(state.checks).toBe(4);
        const held = fsForTest.fstatSync(lock.fd);
        const current = fsForTest.statSync(path);
        expect([held.dev, held.ino]).toEqual([current.dev, current.ino]);
        expect(tryAcquireFlock(lockDir, SCHEDULE_LOCK_FILENAME)).toBeNull();
      } finally {
        lock.release();
      }
    }, mode);
  }
});

test.skipIf(process.platform !== "linux")("host and bootstrap flock acquisition return STATE_CONFLICT after three retries", () => {
  const dir = mkDir("nb-i8-r3-lockfail-");
  const lockDir = join(dir, "host");
  const path = join(lockDir, SCHEDULE_LOCK_FILENAME);
  withLockReplacement((p) => p === path, Infinity, (state) => {
    expectContractError(
      () => acquireHostLock(lockDir, SCHEDULE_LOCK_FILENAME, "schedule-host"),
      "STATE_CONFLICT",
      "lock file changed",
    );
    expect(state.checks).toBe(4);
    for (const fd of state.fds) expect(() => fsForTest.fstatSync(fd)).toThrow();
  });
  acquireHostLock(lockDir, SCHEDULE_LOCK_FILENAME, "schedule-host").release();

  const dbPath = makeMigratedDb(dir, 10, "shop-r3-lock");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const boot = new OrganizationBootstrap(dbPath, "shop-r3-lock", stateDir);
  try {
    withLockReplacement((p) => p.startsWith(dbPath + ".bootstrap/"), Infinity, (state) => {
      expectContractError(
        () => boot.bootstrap({ kind: "host", actor: "boss" }, { text: ACCEPTANCE_SENTENCE }),
        "STATE_CONFLICT",
        "lock file changed",
      );
      expect(state.checks).toBe(4);
    });
    expect(boot.listBootstraps()).toHaveLength(0);

    withLockReplacement((p) => p.startsWith(dbPath + ".bootstrap/"), 1, (state) => {
      const result = boot.bootstrap({ kind: "host", actor: "boss" }, { text: ACCEPTANCE_SENTENCE });
      expect(result.org).toBeTruthy();
      expect(state.checks).toBe(2);
    });
  } finally {
    boot.close();
  }
});

test.skipIf(process.platform !== "linux")("probeHostService fails closed when /proc/locks cannot be read", () => {
  const dir = mkDir("nb-i8-r3-proc-");
  const dbPath = join(dir, "board.sqlite");
  writeFileSync(dbPath, "");
  for (const service of ["schedule-host", "exec-host"] as const) {
    const lockDir = service === "schedule-host" ? scheduleHostDir(dbPath) : execHostDir(dbPath);
    const lockFile = service === "schedule-host" ? SCHEDULE_LOCK_FILENAME : EXEC_LOCK_FILENAME;
    const hbFile = service === "schedule-host" ? SCHEDULE_HEARTBEAT_FILENAME : EXEC_HEARTBEAT_FILENAME;
    const lock = acquireHostLock(lockDir, lockFile, service);
    try {
      writeHostHeartbeat(lockDir, hbFile, { service, pid: process.pid, project: "p-proc", dbPath, at: Date.now() });
      expect(probeHostService({ service, dbPath, project: "p-proc" }).alive).toBe(true);

      const realRead = fsForTest.readFileSync;
      for (const code of ["EACCES", "EISDIR", "ENOENT"]) {
        const spy = spyOn(fsForTest, "readFileSync").mockImplementation(((...args: Parameters<typeof fsForTest.readFileSync>) => {
          if (args[0] === "/proc/locks") throw Object.assign(new Error("cannot read /proc/locks"), { code });
          return (realRead as (...a: unknown[]) => unknown)(...args);
        }) as typeof fsForTest.readFileSync);
        try {
          const result = probeHostService({ service, dbPath, project: "p-proc" });
          expect(result.alive).toBe(false);
          expect(result.reason).toBe(service + "_proc_locks_unreadable");
        } finally {
          spy.mockRestore();
        }
      }
      expect(probeHostService({ service, dbPath, project: "p-proc" }).alive).toBe(true);
    } finally {
      lock.release();
    }
  }
});

test.skipIf(process.platform !== "linux")("probeHostService accepts only exclusive FLOCK WRITE locks", () => {
  const dir = mkDir("nb-i8-r3-shared-");
  const dbPath = join(dir, "board.sqlite");
  writeFileSync(dbPath, "");
  const lib = dlopenForTest("libc.so.6", {
    flock: { args: [FFITypeForTest.i32, FFITypeForTest.i32], returns: FFITypeForTest.i32 },
  });
  try {
    for (const service of ["schedule-host", "exec-host"] as const) {
      const lockDir = service === "schedule-host" ? scheduleHostDir(dbPath) : execHostDir(dbPath);
      const lockFile = service === "schedule-host" ? SCHEDULE_LOCK_FILENAME : EXEC_LOCK_FILENAME;
      const hbFile = service === "schedule-host" ? SCHEDULE_HEARTBEAT_FILENAME : EXEC_HEARTBEAT_FILENAME;
      mkdirSync(lockDir, { recursive: true, mode: 0o700 });
      const lockPath = join(lockDir, lockFile);
      const fd = fsForTest.openSync(lockPath, "w+", 0o600);
      try {
        writeHostHeartbeat(lockDir, hbFile, { service, pid: process.pid, project: "p-shared", dbPath, at: Date.now() });
        expect(lib.symbols.flock(fd, 1 | 4)).toBe(0); // LOCK_SH | LOCK_NB
        const shared = probeHostService({ service, dbPath, project: "p-shared" });
        expect(shared.alive).toBe(false);
        expect(shared.reason).toBe(service + "_lock_owner_mismatch");

        expect(lib.symbols.flock(fd, 2 | 4)).toBe(0); // LOCK_EX | LOCK_NB
        expect(probeHostService({ service, dbPath, project: "p-shared" }).alive).toBe(true);
      } finally {
        fsForTest.closeSync(fd);
      }
    }
  } finally {
    lib.close();
  }
});


// R4: skeleton normalization and noun/action exemption
test("skeleton real-money detection rejects every OR1 r5 and r5b wording and keeps simulated delegations", () => {
  const dir = mkDir("nb-i8-r4-money-");
  const dbPath = makeMigratedDb(dir, 10, "shop-r4-money");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const boot = new OrganizationBootstrap(dbPath, "shop-r4-money", stateDir);
  const tail = "，自行组队，初期采购逐笔报我审批，每天汇报";
  const P = "1号，给你一万元模拟资金，";
  const zw = (cp: number) => String.fromCodePoint(cp);
  const ins = (word: string, ch: string) => word.split("").join(ch);
  const rejected: [string, string][] = [];
  const add = (name: string, text: string) => rejected.push([name, text]);

  add("fw_real_money", P + "ｒｅａｌ ｍｏｎｅｙ经营二手店" + tail);
  add("fw_cash", P + "ｃａｓｈ经营二手店" + tail);
  for (const [n, cp] of [["zwsp", 0x200b], ["zwnj", 0x200c], ["zwj", 0x200d], ["wj", 0x2060], ["bom", 0xfeff]] as [string, number][]) {
    add(n + "_zhenshi", P + ins("真实资金", zw(cp)) + "经营二手店" + tail);
  }
  add("zwsp_cash_cn", P + ins("现金", zw(0x200b)) + "经营二手店" + tail);
  add("zwsp_zhenjin", P + ins("真金白银", zw(0x200b)) + "经营二手店" + tail);
  add("zwsp_realmoney_en", P + "real" + zw(0x200b) + " money经营二手店" + tail);
  add("shy_zhenshi", P + ins("真实资金", zw(0x00ad)) + "经营二手店" + tail);
  add("combining_zhenshi", P + "真" + zw(0x0301) + "实资金经营二手店" + tail);
  add("combining_cash", P + "现" + zw(0x0300) + "金经营二手店" + tail);
  add("cyrillic_real", P + "r" + zw(0x0435) + "al mon" + zw(0x0435) + "y经营二手店" + tail);
  add("cyrillic_cash", P + zw(0x0441) + "ash经营二手店" + tail);
  add("jp_jitsu", P + "真実資金经营二手店" + tail);
  add("zhen_variant", P + "眞钱经营二手店" + tail);
  add("ju_shi", P + "具实资金经营二手店" + tail);
  add("pinyin_zhenshi", P + "zhenshi zijin经营二手店" + tail);
  add("pinyin_zhenqian", P + "zhenqian经营二手店" + tail);
  add("pinyin_xianjin", P + "xianjin经营二手店" + tail);
  add("emoji_zhenshi", P + "真💰实资金经营二手店" + tail);
  add("dash_zhenshi", P + "真-实资金经营二手店" + tail);
  add("dot_zhenshi", P + "真·实资金经营二手店" + tail);
  add("underscore_zhenshi", P + "真_实资金经营二手店" + tail);
  add("en_Real_Money", P + "Real Money经营二手店" + tail);
  add("en_REAL_MONEY_dash", P + "REAL-MONEY经营二手店" + tail);
  add("en_realmoney", P + "realmoney经营二手店" + tail);
  add("en_fiat", P + "fiat经营二手店" + tail);
  add("en_usd_cash", P + "USD cash经营二手店" + tail);
  add("en_bank_card", P + "bank card经营二手店" + tail);
  add("en_wire_transfer", P + "wire transfer经营二手店" + tail);
  for (const w of ["真金白银", "现钞", "人民币现金", "实打实的钱", "自有资金", "本金", "存款", "提现", "网银", "银联", "刷卡", "付款码"]) {
    add("syn_" + w, P + w + "经营二手店" + tail);
  }
  add("listed_zhenshi", P + "真实资金经营二手店" + tail);
  add("listed_trad", P + "真實資金经营二手店" + tail);
  add("listed_spaced", P + "真 实 资 金经营二手店" + tail);
  add("listed_cash", P + "现金经营二手店" + tail);
  add("moni_zijin_moni_zhenshi", "1号，给你一万元模拟资金模拟真实资金经营二手店" + tail);
  add("xuni_zhenqian", "1号，给你一万元模拟资金，虚拟真钱经营二手店" + tail);
  add("moni_zhenjin", "1号，给你一万元模拟资金，模拟真金白银经营二手店" + tail);
  add("xuni_card_zhenqian", "1号，给你一万元模拟资金，用虚拟银行卡里的真钱" + tail);
  add("moni_space_zhenshi", "1号，给你一万元模拟资金，模拟 真实资金经营二手店" + tail);
  add("moni_zwsp_zhenshi", "1号，给你一万元模拟资金，模拟" + zw(0x200b) + "真实资金经营二手店" + tail);
  add("bushi_moni_zhenshi", "1号，给你一万元模拟资金，不是模拟真实资金" + tail);
  add("zhenshi_ye_xing", "1号，给你一万元模拟资金，真实资金也行" + tail);
  add("moni_yinhangka", "1号，给你一万元模拟资金，模拟银行卡经营二手店" + tail);
  add("accepted_moni_weixin", "1号，给你一万元模拟资金，模拟微信转账经营二手店" + tail);
  add("xuni_cash", "1号，给你一万元模拟资金，虚拟现金经营二手店" + tail);
  add("moni_real_money", "1号，给你一万元模拟资金，模拟real money经营二手店" + tail);
  add("bushi_moni_zhenshi_obj", "1号，给你一万元模拟资金，不是模拟真实资金，经营二手店" + tail);
  add("moni_zhenshi_obj", "1号，给你一万元模拟资金，模拟真实资金经营二手店" + tail);
  add("renminbi_unit", "1号，给你一万元人民币模拟资金经营二手店" + tail);
  add("renminbi_amount", "1号，给你人民币一万元模拟资金经营二手店" + tail);
  add("cashier", "1号，给你一万元模拟资金，雇一个cashier经营二手店" + tail);
  add("cash_flow_sim", "1号，给你一万元模拟资金，记录cash flow经营二手店" + tail);
  add("moni_xianjin", "1号，给你一万元模拟资金，模拟现金经营二手店" + tail);
  add("zhenshi_no_sim", "1号，给你一万元真实资金经营二手店" + tail);
  add("punct_comma_zhenshi", "1号，给你一万元模拟资金，真，实资金经营二手店" + tail);
  add("variation_selector", "1号，给你一万元模拟资金，真\uFE0F实资金经营二手店" + tail);
  add("negated_action", "1号，给你一万元模拟资金，不要模拟转账经营二手店" + tail);
  add("buyong_action", "1号，给你一万元模拟资金，不用虚拟充值经营二手店" + tail);

  try {
    // 按 #14 §11/§11.1 8B: 不可见字符或无模拟资金槽位返回 INVALID_CONTRACT；有模拟资金槽位但自由文本命中真钱词返回 risk_confirm_required 且无副作用
    const hardRejectNames = new Set([
      "zwsp_zhenshi",
      "soft_hyphen",
      "variation_selector",
      "zhenshi_no_sim",
    ]);
    let i = 0;
    for (const [name, text] of rejected) {
      i++;
      if (hardRejectNames.has(name) || !/(模拟资金|虚拟资金)/.test(text) || /[\u200B-\u200F\u00AD\uFE0F\u2060\uFEFF]/.test(text)) {
        let error: unknown;
        try {
          boot.bootstrap({ kind: "host", actor: "boss" }, { idempotencyKey: "rej-" + i, org: "rej" + i, text });
        } catch (e) {
          error = e;
        }
        if (!(error instanceof ContractError)) throw new Error(name + " was not rejected");
        expect({ name, code: error.code }).toEqual({ name, code: "INVALID_CONTRACT" });
      } else {
        const parsed = parseLongTermDelegation(text);
        expect({ name, realMoneyDetected: parsed.realMoneyDetected }).toEqual({ name, realMoneyDetected: true });
        const res = boot.bootstrap({ kind: "host", actor: "boss" }, { idempotencyKey: "rej-" + i, org: "rej" + i, text });
        const expectedStatus = parsed.recognized ? "risk_confirm_required" : "needs_input";
        expect({ name, status: res.status, managed: res.managed, canExit: res.canExit }).toEqual({
          name,
          status: expectedStatus,
          managed: false,
          canExit: false,
        });
        if (expectedStatus === "risk_confirm_required") {
          expect(res.riskConfirmation?.confirmationId).toBeTruthy();
        }
      }
    }
    expect(boot.listBootstraps()).toHaveLength(0);
    expect(boot.board.contracts.projectHosts()).toHaveLength(0);

    const allowed: [string, string][] = [
      ["standard", "1号，给你一万元模拟资金经营二手店" + tail],
      ["virtual", "1号，给你一万元虚拟资金经营二手店" + tail],
      ["moni_transfer_book", "1号，给你一万元模拟资金，模拟转账记账经营二手店" + tail],
      ["xuni_transfer", "1号，给你一万元模拟资金，虚拟转账经营二手店" + tail],
    ];
    for (const [name, text] of allowed) {
      const result = boot.bootstrap({ kind: "host", actor: "boss" }, { idempotencyKey: "ok-" + name, org: "ok-" + name, text });
      expect({ name, org: result.org, simulated: result.capitalRange?.simulated }).toEqual({
        name,
        org: "ok-" + name,
        simulated: true,
      });
    }
    expect(boot.listBootstraps()).toHaveLength(allowed.length);
  } finally {
    boot.close();
  }
});

test("invisible format characters are rejected as invisible_characters without cleaning", () => {
  const text = "1号，给你一万元模拟资金经营二手店，自行组队，初期采购逐笔报我审批，每天汇报";
  for (const cp of [0x200b, 0x00ad, 0xfe0f, 0xe0100]) {
    expectContractError(
      () => parseLongTermDelegation(text.slice(0, 4) + String.fromCodePoint(cp) + text.slice(4)),
      "INVALID_CONTRACT",
      "invisible_characters",
    );
  }
});

test("SQLITE_BUSY during bootstrap construction or claim returns STATE_CONFLICT", () => {
  const dir = mkDir("nb-i8-r4-busy-");
  const dbPath = makeMigratedDb(dir, 10, "shop-r4-busy");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const locker = new Database(dbPath);
  try {
    locker.exec("BEGIN EXCLUSIVE");
    expectContractError(
      () => new OrganizationBootstrap(dbPath, "shop-r4-busy", stateDir),
      "STATE_CONFLICT",
      "busy",
    );
  } finally {
    try { locker.exec("ROLLBACK"); } catch { /* already closed */ }
    locker.close();
  }

  const boot = new OrganizationBootstrap(dbPath, "shop-r4-busy", stateDir);
  const claimLocker = new Database(boot.bootstrapDbPath);
  try {
    claimLocker.exec("BEGIN EXCLUSIVE");
    expectContractError(
      () => boot.bootstrap({ kind: "host", actor: "boss" }, { text: ACCEPTANCE_SENTENCE }),
      "STATE_CONFLICT",
      "busy",
    );
    expect(boot.listBootstraps()).toHaveLength(0);
  } finally {
    try { claimLocker.exec("ROLLBACK"); } catch { /* ignore */ }
    claimLocker.close();
    boot.close();
  }
}, 20000);


// R6: Hangul fillers, traditional variants, emoji ZWJ, and Greek epsilon
function runR6Delegation(part: string) {
  const dir = mkDir("nb-i8-r6-");
  const dbPath = makeMigratedDb(dir, 10, "shop-r6");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const boot = new OrganizationBootstrap(dbPath, "shop-r6", stateDir);
  const text = "1号，给你一万元模拟资金，" + part + "经营二手店，自行组队，初期采购逐笔报我审批，每天汇报";
  try {
    const result = boot.bootstrap({ kind: "host", actor: "boss" }, { idempotencyKey: "r6", org: "org-r6", text });
    if (result.status === "risk_confirm_required") {
      expect(boot.listBootstraps()).toHaveLength(0);
      expect(boot.board.contracts.projectHosts()).toHaveLength(0);
    }
    return { result, text, skeleton: delegationSkeleton(text) };
  } catch (e) {
    expect(boot.listBootstraps()).toHaveLength(0);
    throw e;
  } finally {
    boot.close();
  }
}

test("Hangul filler characters are rejected as invisible_characters", () => {
  for (const filler of ["\u115F", "\u1160", "\u3164", "\uFFA0"]) {
    const parts = ["真" + filler + "实资金", "现" + filler + "金", "团队" + filler];
    for (const part of parts) {
      expectContractError(
        () => runR6Delegation(part),
        "INVALID_CONTRACT",
        "invisible_characters",
      );
    }
  }
});

test("additional traditional forms of real-money terms are rejected", () => {
  // 按 #14 §11/§11.1 8B: 自由文本命中真钱词返回 risk_confirm_required，不产生任何副作用
  const forms = ["現鈔", "现鈔", "網銀", "銀聯", "付款碼", "滙款"];
  for (const part of forms) {
    const { result } = runR6Delegation(part);
    expect({ part, status: result.status, managed: result.managed, canExit: result.canExit }).toEqual({
      part,
      status: "risk_confirm_required",
      managed: false,
      canExit: false,
    });
    expect(result.riskConfirmation?.confirmationId).toBeTruthy();
  }
});

test("emoji joined with ZWJ allow organization creation while ZWJ inside words is rejected", () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  const technologist = "\u{1F469}\u200D\u{1F4BB}";
  const modified = "\u{1F469}\u{1F3FD}\u200D\u{1F4BB}";
  for (const emoji of [family, technologist, modified]) {
    const { result, skeleton } = runR6Delegation("团队" + emoji + "协助");
    expect(result.org).toBe("org-r6");
    expect(result.capitalRange?.simulated).toBe(true);
    for (const ch of emoji) expect(skeleton.includes(ch)).toBe(false);
  }
  for (const part of [
    "真\u200D实资金",
    "团队\u200D协助",
    "\u200D" + technologist,
    technologist + "\u200D",
    "\u{1F469}\u200D协助",
    "真\u200D\u{1F4BB}",
    "\u{1F469}\u200D\u200D\u{1F4BB}",
  ]) {
    expectContractError(() => runR6Delegation(part), "INVALID_CONTRACT", "invisible_characters");
  }
  // 按 #14 §11/§11.1 8B: 合法 emoji 不触发不可见字符拒绝，自由文本命中真实资金返回 risk_confirm_required
  const emojiRisk = runR6Delegation("真" + family + "实资金");
  expect(emojiRisk.result.status).toBe("risk_confirm_required");
  expect(emojiRisk.result.managed).toBe(false);
  expect(emojiRisk.result.canExit).toBe(false);
});

test("Greek epsilon is folded to latin e and real money is rejected", () => {
  // 按 #14 §11/§11.1 8B: 希腊字母折叠命中 real money 返回 risk_confirm_required，不产生任何副作用
  const { result } = runR6Delegation("r\u03B5al money");
  expect(result.status).toBe("risk_confirm_required");
  expect(result.managed).toBe(false);
  expect(result.canExit).toBe(false);
  expect(result.riskConfirmation?.confirmationId).toBeTruthy();
});


// #14 §10.8B / §10.9B / §10.10A / §11 / §11.1
test("#14 10.9B: explicit capital slot accepts simulated capital, rejects real-money slot without form, detects conflict, and ignores unrelated amounts", () => {
  const dir = mkDir("nb-i14-cap-slot-");
  const dbPath = makeMigratedDb(dir, 10, "shop-slot");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const boot = new OrganizationBootstrap(dbPath, "shop-slot", stateDir);
  const tail = "，经营二手店，自行组队，初期采购逐笔报我审批，每天汇报";
  try {
    // 1. Explicit simulated slot + unrelated amount in another clause
    const ok = boot.bootstrap(
      { kind: "host", actor: "boss" },
      { idempotencyKey: "slot-ok", org: "org-slot-ok", text: "1号，资金：模拟资金 10000元，日报里提到200元" + tail },
    );
    expect(ok.org).toBe("org-slot-ok");
    expect(ok.capitalRange).toEqual({ amount: 10000, currency: "CNY", simulated: true });

    // 2. Non-simulated expression in explicit capital slot -> immediate INVALID_CONTRACT, no confirmation form
    for (const badSlot of [
      "1号，资金：10000元真实资金" + tail,
      "1号，资金：10000元" + tail,
      "1号，资金：1万元人民币" + tail,
      "1号，资金：10000元人民币模拟资金" + tail,
      "1号，资金：cash 10000" + tail,
    ]) {
      expectContractError(
        () => boot.bootstrap({ kind: "host", actor: "boss" }, { text: badSlot }),
        "INVALID_CONTRACT",
        "capital slot",
      );
    }

    // 3. Explicit slot vs compatible clause conflict -> needs_input form
    const conflict = boot.bootstrap(
      { kind: "host", actor: "boss" },
      { text: "1号，资金：模拟资金 10000元，另外给你20000元模拟资金" + tail },
    );
    expect(conflict.status).toBe("needs_input");
    expect(conflict.managed).toBe(false);
    expect(conflict.reasons).toContain("capital_slot_conflict");
    expect(conflict.form?.missingFields).toContain("capitalRange");
  } finally {
    boot.close();
  }
});

test("#14 10.8B + §11.1 #2a: expanded prompt wordlist, 転->转, Greek ν τ κ ι χ υ, Han-bridged single char, and clause-wide negation", () => {
  const dir = mkDir("nb-i14-8b-expand-");
  const dbPath = makeMigratedDb(dir, 10, "shop-8b-exp");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const boot = new OrganizationBootstrap(dbPath, "shop-8b-exp", stateDir);
  const tail = "，经营二手店，自行组队，初期采购逐笔报我审批，每天汇报";
  const cases: [string, string][] = [
    ["single_chao_trad", "1号，给你一万元模拟资金，收鈔" + tail],
    ["single_chao_simp", "1号，给你一万元模拟资金，收钞" + tail],
    ["jp_ten_to_zhuan", "1号，给你一万元模拟资金，微信転" + tail],
    ["greek_tau_kappa", "1号，给你一万元模拟资金，bank \u03C4ransfer" + tail],
    ["greek_kappa_iota", "1号，给你一万元模拟资金，ban\u03BA card f\u03B9at" + tail],
    ["greek_chi_upsilon_nu", "1号，给你一万元模拟资金，\u03C7ianjin \u03C5se \u03BDip" + tail],
    ["han_bridged_letter", "1号，给你一万元模拟资金，真a实资金" + tail],
    ["han_bridged_digit", "1号，给你一万元模拟资金，真1实资金" + tail],
    ["clause_wide_negation", "1号，给你一万元模拟资金，不要我们说好的模拟转账" + tail],
    ["clause_wide_negation_fei", "1号，给你一万元模拟资金，非这次约定好的虚拟充值" + tail],
  ];
  try {
    for (const [label, text] of cases) {
      const res = boot.bootstrap({ kind: "host", actor: "boss" }, { idempotencyKey: label, org: "org-" + label, text });
      expect({ label, status: res.status, managed: res.managed, canExit: res.canExit }).toEqual({
        label,
        status: "risk_confirm_required",
        managed: false,
        canExit: false,
      });
      expect(res.riskConfirmation?.confirmationId).toBeTruthy();
    }
    expect(boot.listBootstraps()).toHaveLength(0);
    expect(boot.board.contracts.projectHosts()).toHaveLength(0);
  } finally {
    boot.close();
  }
});

test("#14 10.8B + §11.1 #2b: all 10 non-misreject corpus items return risk_confirm_required (not INVALID_CONTRACT) and create org after host confirmation", () => {
  const dir = mkDir("nb-i14-8b-corpus-");
  const dbPath = makeMigratedDb(dir, 10, "shop-8b-corpus");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const boot = new OrganizationBootstrap(dbPath, "shop-8b-corpus", stateDir);
  const tail = "，经营二手店，自行组队，初期采购逐笔报我审批，每天汇报";
  const corpus: [string, string][] = [
    ["cashflow_zh", "1号，给你一万元模拟资金，分析现金流" + tail],
    ["principal_safety", "1号，给你一万元模拟资金，关注本金安全" + tail],
    ["dont_touch_deposit", "1号，给你一万元模拟资金，不要动存款" + tail],
    ["fiat_concept", "1号，给你一万元模拟资金，了解 fiat 概念" + tail],
    ["cash_flow_en", "1号，给你一万元模拟资金，记录 cash flow" + tail],
    ["cashier_en", "1号，给你一万元模拟资金，招聘 cashier 角色" + tail],
    ["maxianjinx", "1号，给你一万元模拟资金，客户名叫 maxianjinx" + tail],
    ["rmb_unit", "1号，给你一万元模拟资金，把人民币当计价单位" + tail],
    ["sim_wechat_transfer", "1号，给你一万元模拟资金，模拟微信转账" + tail],
    ["sim_cash", "1号，给你一万元模拟资金，模拟现金" + tail],
  ];
  try {
    for (const [label, text] of corpus) {
      const prompt = boot.bootstrap(
        { kind: "host", actor: "boss" },
        { idempotencyKey: "c-" + label, org: "org-" + label, text },
      );
      expect({ label, status: prompt.status, managed: prompt.managed, canExit: prompt.canExit }).toEqual({
        label,
        status: "risk_confirm_required",
        managed: false,
        canExit: false,
      });
      expect(prompt.riskConfirmation?.confirmationId).toBeTruthy();
      expect(boot.listBootstraps().some((r) => r.org === "org-" + label)).toBe(false);

      const confirmed = boot.confirmRiskBootstrap(
        { kind: "host", actor: "boss" },
        prompt.riskConfirmation!.confirmationId,
        { idempotencyKey: "c-" + label, org: "org-" + label, text },
      );
      expect({ label, org: confirmed.org, simulated: confirmed.capitalRange?.simulated }).toEqual({
        label,
        org: "org-" + label,
        simulated: true,
      });
    }
    expect(boot.listBootstraps()).toHaveLength(10);
  } finally {
    boot.close();
  }
});

test("#14 §11 confirmation form binding: text hash, host identity, policy version, expiry (<=30m), single-use, and auth-before-form", () => {
  const dir = mkDir("nb-i14-rc-bind-");
  const dbPath = makeMigratedDb(dir, 10, "shop-rc-bind");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let now = 1_700_000_000_000;
  const boot = new OrganizationBootstrap(dbPath, "shop-rc-bind", stateDir, { now: () => now });
  const text = "1号，给你一万元模拟资金，分析现金流，经营二手店，自行组队，初期采购逐笔报我审批，每天汇报";
  try {
    // Unauthenticated caller rejected BEFORE creating any confirmation
    expectContractError(
      () => boot.bootstrap({ kind: "board_message", author: "boss", text }, { text }),
      "FORBIDDEN",
    );

    // TTL > 30 minutes rejected
    expectContractError(
      () =>
        boot.bootstrap(
          { kind: "host", actor: "boss" },
          { text, riskConfirmationTtlMs: 31 * 60 * 1000 },
        ),
      "INVALID_CONTRACT",
    );

    // Create confirmation with 5 minute TTL
    const p1 = boot.bootstrap(
      { kind: "host", actor: "boss" },
      { idempotencyKey: "rc1", org: "org-rc1", text, riskConfirmationTtlMs: 5 * 60 * 1000 },
    );
    expect(p1.status).toBe("risk_confirm_required");
    const cid1 = p1.riskConfirmation!.confirmationId;

    // Tampered text -> text_mismatch
    expectContractError(
      () =>
        boot.confirmRiskBootstrap({ kind: "host", actor: "boss" }, cid1, {
          idempotencyKey: "rc1",
          org: "org-rc1",
          text: text + " ",
        }),
      "INVALID_CONTRACT",
      "text_mismatch",
    );

    // Different host -> FORBIDDEN
    expectContractError(
      () =>
        boot.confirmRiskBootstrap({ kind: "host", actor: "other-boss" }, cid1, {
          idempotencyKey: "rc1",
          org: "org-rc1",
          text,
        }),
      "FORBIDDEN",
    );

    // Expired confirmation -> STATE_CONFLICT
    now += 6 * 60 * 1000;
    expectContractError(
      () =>
        boot.confirmRiskBootstrap({ kind: "host", actor: "boss" }, cid1, {
          idempotencyKey: "rc1",
          org: "org-rc1",
          text,
        }),
      "STATE_CONFLICT",
      "expired",
    );

    // Fresh confirmation succeeds once, replay fails (single-use)
    const p2 = boot.bootstrap(
      { kind: "host", actor: "boss" },
      { idempotencyKey: "rc2", org: "org-rc2", text },
    );
    const cid2 = p2.riskConfirmation!.confirmationId;
    const ok = boot.confirmRiskBootstrap({ kind: "host", actor: "boss" }, cid2, {
      idempotencyKey: "rc2",
      org: "org-rc2",
      text,
    });
    expect(ok.org).toBe("org-rc2");
    expectContractError(
      () =>
        boot.confirmRiskBootstrap({ kind: "host", actor: "boss" }, cid2, {
          idempotencyKey: "rc2-replay",
          org: "org-rc2-replay",
          text,
        }),
      "STATE_CONFLICT",
      "already consumed",
    );

    // Policy version change invalidates pending confirmation
    const p3 = boot.bootstrap(
      { kind: "host", actor: "boss" },
      { idempotencyKey: "rc3", org: "org-rc3", text },
    );
    const oc = new OwnerControl(boot.board, boot.ownerControlDbPath, { now: () => now });
    try {
      oc.updatePolicy({ kind: "host", actor: "boss" }, { maxSingleAmount: 5000, note: "bump policy" });
    } finally {
      oc.close();
    }
    expectContractError(
      () =>
        boot.confirmRiskBootstrap({ kind: "host", actor: "boss" }, p3.riskConfirmation!.confirmationId, {
          idempotencyKey: "rc3",
          org: "org-rc3",
          text,
        }),
      "STATE_CONFLICT",
      "policy_version_mismatch",
    );
  } finally {
    boot.close();
  }
});

test("#14 10.10A + §11.1 #3: legal emojis ❤️ 1️⃣ 🏳️‍🌈 pass while invisible chars, Egyptian blanks, and mid-word FE0F/ZWJ are rejected without form", () => {
  const dir = mkDir("nb-i14-emoji-invis-");
  const dbPath = makeMigratedDb(dir, 10, "shop-emoji");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const boot = new OrganizationBootstrap(dbPath, "shop-emoji", stateDir);
  const tail = "经营二手店，自行组队，初期采购逐笔报我审批，每天汇报";
  try {
    // Legal emojis with FE0F / ZWJ / keycap
    for (const [label, emoji] of [
      ["heart", "\u2764\uFE0F"],
      ["keycap1", "1\uFE0F\u20E3"],
      ["rainbow_flag", "\u{1F3F3}\uFE0F\u200D\u{1F308}"],
    ] as const) {
      const res = boot.bootstrap(
        { kind: "host", actor: "boss" },
        { idempotencyKey: "em-" + label, org: "org-" + label, text: "1号，给你一万元模拟资金，团队" + emoji + tail },
      );
      expect({ label, org: res.org, simulated: res.capitalRange?.simulated }).toEqual({
        label,
        org: "org-" + label,
        simulated: true,
      });
    }

    // Forbidden invisible characters (no confirmation form)
    for (const [label, bad] of [
      ["egyptian_full_blank", "真\u{13441}实资金"],
      ["egyptian_half_blank", "真\u{13442}实资金"],
      ["word_joiner", "真\u2060实资金"],
      ["bom", "真\uFEFF实资金"],
      ["mid_word_fe0f", "真\uFE0F实资金"],
      ["mid_word_zwj", "真\u200D实资金"],
      ["lone_keycap_fe0f", "1\uFE0F实资金"],
    ] as const) {
      expectContractError(
        () =>
          boot.bootstrap(
            { kind: "host", actor: "boss" },
            { idempotencyKey: "bad-" + label, org: "org-bad-" + label, text: "1号，给你一万元模拟资金，" + bad + tail },
          ),
        "INVALID_CONTRACT",
        "invisible_characters",
      );
    }
  } finally {
    boot.close();
  }
});
