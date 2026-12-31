import { expect, test } from "bun:test";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as V7 from "./fixtures/storage-v7";
import { Board } from "../src/board";
import { CostLedger, costLedgerPath } from "../src/cost";
import { ContractError } from "../src/contracts-v2";
import { Membership } from "../src/neo/membership";
import { Recruitment } from "../src/recruitment";
import {
  BOARD_DEFAULT_SCHEMA_VERSION,
  BOARD_RECRUITMENT_SCHEMA_VERSION,
  BOARD_SCHEMA_VERSION,
} from "../src/storage";

const here = import.meta.dir;

function cli(...args: string[]) {
  const p = Bun.spawnSync([process.execPath, resolve(here, "../migrate.ts"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

function version(path: string) {
  const db = openReadOnlyDatabase(path, { strict: true });
  try {
    return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

function tables(path: string) {
  const db = openReadOnlyDatabase(path, { strict: true });
  try {
    return (
      db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
        name: string;
      }[]
    ).map((r) => r.name);
  } finally {
    db.close();
  }
}

function makeBoard(dir: string, filename = "board.sqlite", project = "alpha") {
  const path = join(dir, filename);
  const init = new Board(path, project);
  expect(init.schemaVersion).toBe(BOARD_DEFAULT_SCHEMA_VERSION);
  init.close();
  const mig = Board.migrate(path);
  expect(mig.to).toBe(BOARD_SCHEMA_VERSION);
  return { path, board: new Board(path, project) };
}

function basePolicy(overrides: Record<string, unknown> = {}) {
  return {
    provider: "openai",
    model: "gpt-4o-mini",
    autoModel: false,
    fallback: false,
    advisor: "off",
    maxCalls: 5,
    maxCallMicroUSD: 200,
    feeLimitMicroUSD: 1000,
    principalCents: 10_000,
    pricing: [{ provider: "openai", model: "gpt-4o-mini", input: 150, output: 600 }],
    ...overrides,
  };
}

function setupOrg(board: Board) {
  board.contracts.createOrganization({
    v: 2,
    project: board.project,
    org: "studio",
    by: "bridge",
    roles: {
      lead: ["dispatch", "accept"],
      dev1: ["submit"],
      dev2: ["submit"],
      dev3: ["submit"],
      auditor: ["submit"],
      perf1: ["submit"],
      perf2: ["submit"],
    },
  });
}

test("schema v8 stepwise migration from v7, fail-closed v7 Store, default open stays v4, and rollbacks", () => {
  const fixture = resolve(here, "fixtures/storage-v7.ts");
  const repoRoot = resolve(here, "../..");
  const ref = Bun.spawnSync(["git", "-C", repoRoot, "show", "d7d1c24:mvp/src/storage.ts"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (ref.exitCode === 0) {
    const expected = ref.stdout
      .toString()
      .replace('from "./sqlite-readonly";', 'from "../../src/sqlite-readonly";')
      .replace('from "./cost-schema";', 'from "../../src/cost-schema";')
      .replace('from "./cost-backup";', 'from "../../src/cost-backup";');
    expect(readFileSync(fixture, "utf8")).toBe(expected);
  }

  expect(BOARD_DEFAULT_SCHEMA_VERSION).toBe(4);
  expect(BOARD_RECRUITMENT_SCHEMA_VERSION).toBe(8);
  expect(BOARD_SCHEMA_VERSION).toBeGreaterThanOrEqual(8);

  const dir = mkdtempSync(join(tmpdir(), "recruitment-schema-v8-"));
  try {
    const v4Path = join(dir, "v4.sqlite");
    const b4 = new Board(v4Path, "alpha");
    try {
      expect(b4.schemaVersion).toBe(4);
      b4.register({ agent: "alice", read: ["room"], publish: ["room"] });
      b4.publish("alice", { topic: "room", type: "note", summary: "seed-v4" }, "seed-1");
    } finally {
      b4.close();
    }

    // Upgrade v4 -> v7 with the v7 fixture Store; v7 refuses Recruitment with SCHEMA_UPGRADE_REQUIRED.
    const v7Path = join(dir, "from-v7.sqlite");
    copyFileSync(v4Path, v7Path);
    expect(V7.Store.migrate(v7Path)).toMatchObject({ from: 4, to: 7, migrated: true });
    expect(version(v7Path)).toBe(7);

    const b7 = new Board(v7Path, "alpha");
    try {
      expect(b7.schemaVersion).toBe(7);
      setupOrg(b7);
      const ms7 = new Membership(b7, "studio", "bridge");
      let err: unknown;
      try {
        new Recruitment(b7, ms7);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ContractError);
      expect((err as ContractError).code).toBe("SCHEMA_UPGRADE_REQUIRED");
      expect((err as ContractError).message).toContain("v8");
      expect((err as ContractError).message).toContain("migrate.ts");
    } finally {
      b7.close();
    }

    // CLI upgrade v7 -> v8 alone creates .v7.bak and v8 tables.
    const up8 = cli("upgrade", v7Path, "--to", "8");
    expect(up8.code).toBe(0);
    expect(JSON.parse(up8.out)).toMatchObject({
      from: 7,
      to: 8,
      migrated: true,
      backup: v7Path + ".v7.bak",
    });
    expect(version(v7Path)).toBe(8);
    expect(version(v7Path + ".v7.bak")).toBe(7);
    expect(tables(v7Path)).toEqual(
      expect.arrayContaining([
        "recruitment_policies",
        "recruitment_profiles",
        "recruitment_postings",
        "recruitment_applications",
      ]),
    );

    // Repeat upgrade is idempotent; v7 Store refuses to open v8 (fail-closed).
    const snap7 = readFileSync(v7Path + ".v7.bak");
    expect(Board.migrate(v7Path, { to: 8 })).toEqual({ from: 8, to: 8, migrated: false, backup: null });
    expect(readFileSync(v7Path + ".v7.bak").equals(snap7)).toBe(true);
    expect(() => new V7.Store(v7Path, "alpha", {})).toThrow("unsupported schema version");

    // Stepwise v4 -> v8 via CLI and rollbacks v8 -> v7 and v8 -> v4.
    const step = cli("upgrade", v4Path, "--to", "8");
    expect(step.code).toBe(0);
    expect(JSON.parse(step.out)).toMatchObject({ from: 4, to: 8, migrated: true });
    expect(version(v4Path)).toBe(8);
    expect(version(v4Path + ".v7.bak")).toBe(7);

    const rb7 = cli("rollback", v4Path, "--to", "7");
    expect(rb7.code).toBe(0);
    expect(JSON.parse(rb7.out)).toMatchObject({ rolledBack: true, from: 8, to: 7 });
    expect(version(v4Path)).toBe(7);
    expect(tables(v4Path)).not.toContain("recruitment_postings");

    expect(cli("upgrade", v4Path, "--to", "8").code).toBe(0);
    const rb4 = cli("rollback", v4Path, "--to", "4");
    expect(rb4.code).toBe(0);
    expect(version(v4Path)).toBe(4);
    const b4After = new Board(v4Path, "alpha");
    try {
      expect(b4After.history().map((f) => f.summary)).toContain("seed-v4");
    } finally {
      b4After.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reuses qualified idle employee without spawning; enforces poster auth and supports voluntary application", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recruitment-idle-reuse-"));
  const { board } = makeBoard(dir);
  let spawnCalls = 0;
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const rec = new Recruitment(board, ms, {
      spawner: (req) => {
        spawnCalls++;
        return { employee: req.employee, session: "sess-" + req.employee };
      },
    });
    rec.configurePolicy("bridge", {
      maxHeadcount: 6,
      autoApproveBudgetMicroUSD: 1000,
      offerTtlMs: 30_000,
      authorizedPosters: ["dev1"],
    });

    ms.join("bridge", { employee: "lead1", role: "lead", session: "s-lead1", read: ["room", "work"], publish: ["room", "work"] });
    ms.join("bridge", { employee: "dev1", role: "dev1", session: "s-dev1", read: ["room", "work"], publish: ["room", "work"] });
    ms.join("bridge", { employee: "dev2", role: "dev2", session: "s-dev2", read: ["room", "work"], publish: ["room", "work"] });

    rec.setProfile("bridge", { employee: "dev1", capabilities: ["typescript", "sql"], maxWorkload: 1 });
    rec.setProfile("bridge", { employee: "dev2", capabilities: ["typescript", "sql"], maxWorkload: 1 });

    // Unauthorized employee (dev2) cannot post demands.
    expect(() =>
      rec.postDemand("dev2", {
        demandKey: "unauth-1",
        role: "auditor",
        responsibilities: "check",
        capabilities: ["typescript"],
        workload: 1,
        budgetMicroUSD: 100,
        acceptanceCriteria: "ok",
      }),
    ).toThrow("FORBIDDEN");

    // Make dev1 busy with a queued Board job so dev2 (idle) is chosen instead.
    board.subscribe({ agent: "dev1", name: "work-sub", all: [{ topic: "work", type: "task" }] });
    board.publish("lead1", { topic: "work", type: "task", summary: "busy-task" }, "busy-1");
    board.dispatch();

    // Authorized poster (lead1) posts demand -> reuses idle dev2, zero spawns.
    const staffed = await rec.staffDemand(
      "lead1",
      {
        demandKey: "sql-migration-1",
        role: "auditor",
        responsibilities: "Write SQL migration",
        capabilities: ["typescript", "sql"],
        workload: 1,
        budgetMicroUSD: 300,
        acceptanceCriteria: "Migration passes tests",
      },
      { employee: "newbie", read: ["room", "work"], publish: ["room", "work"] },
    );
    expect(staffed.outcome).toBe("offered");
    expect(staffed.spawned).toBe(false);
    expect(staffed.offer?.agent).toBe("dev2");
    expect(spawnCalls).toBe(0);

    // dev2 accepts the offer -> posting filled by existing employee, still zero spawns.
    const accepted = rec.respondOffer("dev2", staffed.offer!.id, "accept", "happy to take it");
    expect(accepted.application.status).toBe("accepted");
    expect(accepted.posting.status).toBe("filled");
    expect(accepted.posting.assignedAgent).toBe("dev2");
    expect(spawnCalls).toBe(0);

    // Authorized non-lead employee (dev1) can post a demand, and dev2 can voluntarily apply.
    const { posting: p2 } = rec.postDemand("dev1", {
      demandKey: "voluntary-1",
      role: "auditor",
      responsibilities: "Review query plan",
      capabilities: ["sql"],
      workload: 1,
      budgetMicroUSD: 200,
      acceptanceCriteria: "Explain output reviewed",
    });
    const app = rec.apply("dev2", p2.id, "I have SQL experience");
    expect(app.kind).toBe("application");
    expect(app.status).toBe("pending");
    const selected = rec.selectApplicant("dev1", app.id);
    expect(selected.posting.status).toBe("filled");
    expect(selected.posting.assignedAgent).toBe("dev2");
    expect(spawnCalls).toBe(0);
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("offer rejection and timeout allow reassignment to next qualified employee", () => {
  const dir = mkdtempSync(join(tmpdir(), "recruitment-reject-timeout-"));
  const { board } = makeBoard(dir);
  let now = 1_000_000;
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge", { now: () => now });
    const rec = new Recruitment(board, ms, { now: () => now });
    rec.configurePolicy("bridge", {
      maxHeadcount: 6,
      autoApproveBudgetMicroUSD: 1000,
      offerTtlMs: 5_000,
    });

    ms.join("bridge", { employee: "lead1", role: "lead", session: "s-lead1" });
    ms.join("bridge", { employee: "dev1", role: "dev1", session: "s-dev1" });
    ms.join("bridge", { employee: "dev2", role: "dev2", session: "s-dev2" });
    ms.join("bridge", { employee: "dev3", role: "dev3", session: "s-dev3" });

    rec.setProfile("bridge", { employee: "dev1", capabilities: ["design"] });
    rec.setProfile("bridge", { employee: "dev2", capabilities: ["design"] });
    rec.setProfile("bridge", { employee: "dev3", capabilities: ["design"] });

    const { posting } = rec.postDemand("lead1", {
      demandKey: "landing-page",
      role: "auditor",
      responsibilities: "Design landing page",
      capabilities: ["design"],
      workload: 1,
      budgetMicroUSD: 250,
      acceptanceCriteria: "Approved mockup",
    });

    // 1st offer goes to dev1 -> dev1 rejects.
    const first = rec.matchAndOffer("lead1", posting.id);
    expect(first.matched).toBe(true);
    expect(first.offer!.agent).toBe("dev1");
    const rej = rec.respondOffer("dev1", first.offer!.id, "reject", "busy on sprint");
    expect(rej.application.status).toBe("rejected");
    expect(rej.posting.status).toBe("open");

    // Reassign -> goes to dev2 -> clock advances past TTL -> dev2 times out.
    const second = rec.reassign("lead1", posting.id);
    expect(second.matched).toBe(true);
    expect(second.offer!.agent).toBe("dev2");

    now += 6_000;
    expect(() => rec.respondOffer("dev2", second.offer!.id, "accept")).toThrow("timed out");

    // Reassign -> goes to dev3 -> dev3 accepts.
    const third = rec.reassign("lead1", posting.id);
    expect(third.matched).toBe(true);
    expect(third.offer!.agent).toBe("dev3");
    const done = rec.respondOffer("dev3", third.offer!.id, "accept");
    expect(done.posting.status).toBe("filled");
    expect(done.posting.assignedAgent).toBe("dev3");

    const apps = rec.listApplications(posting.id);
    expect(apps.map((a) => [a.agent, a.status])).toEqual([
      ["dev1", "rejected"],
      ["dev2", "timed_out"],
      ["dev3", "accepted"],
    ]);
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-process concurrent publishing of same demand does not double-expand, and headcount cap holds under race", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recruitment-mp-race-"));
  const { path, board } = makeBoard(dir);
  const spawnLog = join(dir, "spawns.log");
  try {
    setupOrg(board);
    const ms = new Membership(board, "studio", "bridge");
    const rec = new Recruitment(board, ms);
    // Only 2 total headcount: lead1 (1) + at most 1 new employee.
    rec.configurePolicy("bridge", {
      maxHeadcount: 2,
      autoApproveBudgetMicroUSD: 1000,
      offerTtlMs: 30_000,
    });
    ms.join("bridge", { employee: "lead1", role: "lead", session: "s-lead1" });

    // Attach #12 CostLedger with enough room for multiple hires so we isolate concurrency/headcount.
    const ledger = CostLedger.create(costLedgerPath(path), "alpha");
    ledger.configure(basePolicy({ feeLimitMicroUSD: 5000, maxCalls: 20 }));
    ledger.close();
  } finally {
    board.close();
  }

  const racerScript = resolve(here, "helpers/recruit-racer.ts");
  async function runRace(
    specs: { demandKey: string; role: string; employee: string; caps: string }[],
  ): Promise<{ outcome: string; created: boolean; spawned: boolean; reason: string | null; postingId: string; assignedAgent: string | null }[]> {
    const readies = specs.map((_, i) => join(dir, "ready-" + Date.now() + "-" + i));
    const procs = specs.map((spec, i) =>
      Bun.spawn(
        [
          process.execPath,
          racerScript,
          path,
          "alpha",
          "studio",
          "bridge",
          spec.demandKey,
          spec.role,
          spec.employee,
          spec.caps,
          spawnLog,
          readies[i]!,
        ],
        { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      ),
    );
    const deadline = Date.now() + 15_000;
    while (!readies.every((r) => existsSync(r))) {
      if (Date.now() > deadline) throw Error("racer barrier timeout");
      await Bun.sleep(10);
    }
    for (const p of procs) {
      p.stdin.write("go");
      p.stdin.end();
    }
    const outputs = await Promise.all(
      procs.map(async (p) => {
        const [code, out, err] = await Promise.all([
          p.exited,
          new Response(p.stdout).text(),
          new Response(p.stderr).text(),
        ]);
        if (code !== 0) throw Error("racer failed (" + code + "): " + err);
        return JSON.parse(out.trim());
      }),
    );
    return outputs;
  }

  try {
    // 1. Six concurrent processes publish the EXACT same demandKey -> at most 1 posting, 1 spawn.
    const sameDemand = Array.from({ length: 6 }, () => ({
      demandKey: "rust-perf-same",
      role: "perf1",
      employee: "rustacean1",
      caps: "rust,perf",
    }));
    const res1 = await runRace(sameDemand);
    expect(res1.filter((r) => r.created).length).toBe(1);
    expect(res1.filter((r) => r.spawned).length).toBe(1);
    expect(new Set(res1.map((r) => r.postingId)).size).toBe(1);

    const logLines = readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
    expect(logLines).toEqual(["rustacean1"]);

    // 2. Now headcount is 2/2 (lead1 + rustacean1). Two concurrent NEW demands must both be blocked.
    const overCap = [
      { demandKey: "rust-perf-extra-a", role: "perf2", employee: "rustacean2", caps: "cuda" },
      { demandKey: "rust-perf-extra-b", role: "auditor", employee: "rustacean3", caps: "cuda" },
    ];
    const res2 = await runRace(overCap);
    expect(res2.every((r) => !r.spawned)).toBe(true);
    expect(res2.every((r) => r.outcome === "pending_approval" && r.reason === "headcount_limit")).toBe(true);

    const verify = new Board(path, "alpha");
    try {
      const live = verify.contracts
        .listAppointments("alpha", "studio")
        .filter((a) => a.revokedAt === null);
      expect(live.map((a) => a.agent).sort()).toEqual(["lead1", "rustacean1"]);
    } finally {
      verify.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blocks spawn when exceeding headcount, #12 CostLedger limits, or auto-approve threshold until resolved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recruitment-limits-"));
  const { path, board } = makeBoard(dir);
  let spawnCalls = 0;
  try {
    setupOrg(board);
    const ledger = CostLedger.create(costLedgerPath(path), "alpha");
    ledger.configure(basePolicy({ feeLimitMicroUSD: 1000, maxCallMicroUSD: 200, maxCalls: 5 }));
    board.attachCost(ledger);

    const ms = new Membership(board, "studio", "bridge");
    const rec = new Recruitment(board, ms, {
      spawner: (req) => {
        spawnCalls++;
        return { employee: req.employee, session: "sess-" + req.employee };
      },
    });
    rec.configurePolicy("bridge", {
      maxHeadcount: 3,
      autoApproveBudgetMicroUSD: 500,
    });
    ms.join("bridge", { employee: "lead1", role: "lead", session: "s-lead1" });

    // A. Exceeds #12 CostLedger remainingMicroUSD (1500 > 1000) -> blocked, spawner NOT called.
    const overFee = await rec.staffDemand(
      "lead1",
      {
        demandKey: "over-fee",
        role: "auditor",
        responsibilities: "Heavy audit",
        capabilities: ["audit"],
        workload: 1,
        budgetMicroUSD: 1500,
        estimatedCalls: 2,
        acceptanceCriteria: "Report delivered",
      },
      { employee: "aud1" },
    );
    expect(overFee.outcome).toBe("pending_approval");
    expect(overFee.reason).toBe("cost_limit");
    expect(overFee.spawned).toBe(false);
    expect(spawnCalls).toBe(0);

    // Even if operator approves without topping up CostLedger, #12 ledger still blocks spawn.
    rec.decideApproval("operator", overFee.posting.id, "approve");
    const stillBlocked = await rec.requestSpawn("lead1", overFee.posting.id, { employee: "aud1" });
    expect(stillBlocked.status).toBe("pending_approval");
    expect(stillBlocked.reason).toBe("cost_limit");
    expect(spawnCalls).toBe(0);

    // B. Exceeds #12 CostLedger callsRemaining (10 > 5) -> blocked.
    const overCalls = await rec.staffDemand(
      "lead1",
      {
        demandKey: "over-calls",
        role: "perf1",
        responsibilities: "Many calls",
        capabilities: ["perf"],
        workload: 1,
        budgetMicroUSD: 300,
        estimatedCalls: 10,
        acceptanceCriteria: "Done",
      },
      { employee: "p1" },
    );
    expect(overCalls.outcome).toBe("pending_approval");
    expect(overCalls.reason).toBe("cost_limit");
    expect(spawnCalls).toBe(0);

    // C. When #12 CostLedger is paused by operator, even a small within-budget demand is blocked.
    board.costDecision("operator", "pause", { reason: "review" });
    const whilePaused = await rec.staffDemand(
      "lead1",
      {
        demandKey: "while-paused",
        role: "perf2",
        responsibilities: "Small task",
        capabilities: ["perf2"],
        workload: 1,
        budgetMicroUSD: 200,
        estimatedCalls: 1,
        acceptanceCriteria: "Done",
      },
      { employee: "p2" },
    );
    expect(whilePaused.outcome).toBe("pending_approval");
    expect(whilePaused.reason).toBe("cost_paused");
    expect(spawnCalls).toBe(0);

    // Resume and top up CostLedger via #12's operator decision API.
    board.costDecision("operator", "resume");
    board.costDecision("operator", "topup", { addFeeMicroUSD: 2000, addCalls: 5 });

    // D. Above autoApproveBudgetMicroUSD (800 > 500) but within #12 CostLedger -> pending_approval.
    const needsApproval = await rec.staffDemand(
      "lead1",
      {
        demandKey: "needs-approval",
        role: "dev1",
        responsibilities: "Complex feature",
        capabilities: ["ml"],
        workload: 1,
        budgetMicroUSD: 800,
        estimatedCalls: 2,
        acceptanceCriteria: "Model trained",
      },
      { employee: "ml1" },
    );
    expect(needsApproval.outcome).toBe("pending_approval");
    expect(needsApproval.reason).toBe("budget_approval_required");
    expect(spawnCalls).toBe(0);

    // Non-operator cannot approve.
    expect(() => rec.decideApproval("lead1", needsApproval.posting.id, "approve")).toThrow("FORBIDDEN");

    // Operator approves -> now spawn succeeds!
    rec.decideApproval("operator", needsApproval.posting.id, "approve");
    const hired = await rec.requestSpawn("lead1", needsApproval.posting.id, { employee: "ml1" });
    expect(hired.status).toBe("filled");
    expect(hired.spawned).toBe(true);
    expect(hired.member?.employee).toBe("ml1");
    expect(spawnCalls).toBe(1);

    // And the earlier overFee posting (already operator-approved) now succeeds after top-up.
    rec.decideApproval("operator", overFee.posting.id, "approve");
    const hired2 = await rec.requestSpawn("lead1", overFee.posting.id, { employee: "aud1" });
    expect(hired2.status).toBe("filled");
    expect(hired2.spawned).toBe(true);
    expect(spawnCalls).toBe(2);

    // E. Headcount is now 3/3 (lead1, ml1, aud1) -> next spawn blocked by headcount_limit.
    const overCap = await rec.staffDemand(
      "lead1",
      {
        demandKey: "over-headcount",
        role: "dev2",
        responsibilities: "Extra dev",
        capabilities: ["go"],
        workload: 1,
        budgetMicroUSD: 200,
        estimatedCalls: 1,
        acceptanceCriteria: "Done",
      },
      { employee: "go1" },
    );
    expect(overCap.outcome).toBe("pending_approval");
    expect(overCap.reason).toBe("headcount_limit");
    expect(spawnCalls).toBe(2);

    ledger.close();
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("newly spawned employee completes first independent delivery, then downsizing hands over unfinished work and revokes permissions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recruitment-delivery-downsize-"));
  const { path, board } = makeBoard(dir);
  try {
    setupOrg(board);
    const ledger = CostLedger.create(costLedgerPath(path), "alpha");
    ledger.configure(basePolicy({ feeLimitMicroUSD: 5000, maxCallMicroUSD: 200, maxCalls: 20 }));
    board.attachCost(ledger);

    const ms = new Membership(board, "studio", "bridge");
    const rec = new Recruitment(board, ms, {
      spawner: (req) => ({
        employee: req.employee,
        session: "sess-" + req.employee,
        name: "Security " + req.employee,
        read: req.read,
        publish: req.publish,
      }),
    });
    rec.configurePolicy("bridge", {
      maxHeadcount: 4,
      autoApproveBudgetMicroUSD: 1000,
    });

    const lead = ms.join("bridge", {
      employee: "lead1",
      role: "lead",
      session: "s-lead1",
      read: ["room", "work", "audit"],
      publish: ["room", "work", "audit"],
    });
    ms.join("bridge", {
      employee: "dev1",
      role: "dev1",
      session: "s-dev1",
      read: ["room", "work", "audit"],
      publish: ["room", "work", "audit"],
    });
    ms.join("bridge", {
      employee: "dev2",
      role: "dev2",
      session: "s-dev2",
      read: ["room"],
      publish: ["room"],
    });
    rec.setProfile("bridge", { employee: "dev1", capabilities: ["typescript"] });
    rec.setProfile("bridge", { employee: "dev2", capabilities: ["docs"] });

    // 1. Spawn new specialist employee sec1 on demand (within auto-approve & limits).
    const staffed = await rec.staffDemand(
      "lead1",
      {
        demandKey: "sec-audit-q1",
        role: "auditor",
        responsibilities: "Complete security audit",
        capabilities: ["security-audit"],
        workload: 1,
        budgetMicroUSD: 400,
        estimatedCalls: 2,
        acceptanceCriteria: "Audit report accepted by lead",
      },
      {
        employee: "sec1",
        read: ["room", "audit"],
        publish: ["room", "audit"],
      },
    );
    expect(staffed.outcome).toBe("filled");
    expect(staffed.spawned).toBe(true);
    expect(staffed.member?.employee).toBe("sec1");
    expect(staffed.member?.generation).toBe(1);

    // Identity lives in #3 contract_appointments.
    const liveAppt = board.contracts.activeAppointment("alpha", "studio", "auditor");
    expect(liveAppt?.agent).toBe("sec1");
    expect(ms.authenticate("sess-sec1").employee).toBe("sec1");

    // 2. First independent delivery: Board job + ContractsV2 dispatch -> ack -> submit -> accept.
    board.subscribe({ agent: "sec1", name: "audit-tasks", all: [{ topic: "audit", type: "task" }] });
    const taskEvent = board.publish(
      "lead1",
      { topic: "audit", type: "task", summary: "Audit auth module" },
      "audit-task-1",
    );
    board.dispatch();

    const dispatched = board.contracts.dispatch({
      v: 2,
      project: "alpha",
      org: "studio",
      actor: { agent: "lead1", role: "lead", generation: lead.generation },
      action: "act-audit-1",
      task: "task-audit-1",
      title: "Audit auth module",
      role: "auditor",
      workflow: taskEvent.workflow,
      event: taskEvent.id,
    });

    const job = board.claim("sec1");
    expect(job).not.toBeNull();
    board.contracts.acknowledge({
      v: 2,
      project: "alpha",
      org: "studio",
      action: "act-audit-1",
      attemptId: dispatched.attemptId,
      token: dispatched.token,
      eventId: taskEvent.id,
    });

    const completed = board.complete(job!, {
      topic: "audit",
      type: "report",
      summary: "Auth audit clean: 0 critical findings",
      artifacts: [{ uri: "file:///reports/auth-audit-v1.md", version: "1" }],
    });
    expect(completed).toBe(true);
    expect(board.history().some((f) => f.author === "sec1" && f.type === "report")).toBe(true);

    const sub = board.contracts.submit({
      v: 2,
      project: "alpha",
      org: "studio",
      action: "act-audit-1",
      attemptId: dispatched.attemptId,
      token: dispatched.token,
      artifact: "file:///reports/auth-audit-v1.md",
      summary: "Auth audit clean: 0 critical findings",
    });
    expect(sub.version).toBe(1);

    const accepted = board.contracts.accept({
      v: 2,
      project: "alpha",
      org: "studio",
      actor: { agent: "lead1", role: "lead", generation: lead.generation },
      action: "act-audit-1",
      version: 1,
      verdict: "accepted",
      evidence: "Verified report and test coverage",
    });
    expect(accepted.verdict).toBe("accepted");
    expect(board.contracts.report("alpha", "studio", "act-audit-1").state).toBe("accepted");

    // 3. Queue a new unfinished task for sec1, then test downsizing safeguards & handover.
    board.publish("lead1", { topic: "audit", type: "task", summary: "Follow-up audit #2" }, "audit-task-2");
    board.dispatch();

    // Refuses downsize without a successor when unfinished work exists.
    expect(() =>
      rec.downsize("bridge", { employee: "sec1", action: "pause", reason: "no successor" }),
    ).toThrow("STATE_CONFLICT");

    // Refuses downsize when successor (dev2) lacks read scope for "audit".
    expect(() =>
      rec.downsize("bridge", { employee: "sec1", action: "pause", handoverTo: "dev2" }),
    ).toThrow("FORBIDDEN");

    // Downsize with action: "pause" and valid successor dev1.
    const paused = rec.downsize("bridge", {
      employee: "sec1",
      action: "pause",
      handoverTo: "dev1",
      handover: [{ title: "Follow-up audit #2", summary: "Take over pending audit task" }],
      reason: "pause after Q1",
    });
    expect(paused.action).toBe("pause");
    expect(paused.movedJobs).toBe(1);
    expect(paused.pausedAt).not.toBeNull();
    expect(paused.handover.some((h) => h.title === "Follow-up audit #2")).toBe(true);

    // Original permissions of paused sec1 are invalidated.
    expect(() => ms.authenticate("sess-sec1")).toThrow("FORBIDDEN");
    expect(() =>
      board.publish("sec1", { topic: "audit", type: "report", summary: "unauthorized" }, "bad-1"),
    ).toThrow("publish denied");
    expect(board.claim("sec1")).toBeNull();

    // Successor dev1 receives and completes the handed-over job!
    const handedJob = board.claim("dev1");
    expect(handedJob).not.toBeNull();
    expect(handedJob!.inputs[0]!.summary).toBe("Follow-up audit #2");
    board.complete(handedJob!, { topic: "audit", type: "report", summary: "dev1 finished #2" });

    // Resume sec1, queue another unfinished job, then permanently downsize with action: "revoke".
    const resumed = rec.resume("bridge", {
      employee: "sec1",
      session: "sess-sec1-v2",
      read: ["room", "audit"],
      publish: ["room", "audit"],
    });
    expect(resumed.status).toBe("active");
    board.subscribe({ agent: "sec1", name: "audit-tasks-2", all: [{ topic: "audit", type: "task" }] });
    board.publish("lead1", { topic: "audit", type: "task", summary: "Final audit #3" }, "audit-task-3");
    board.dispatch();

    const revoked = rec.downsize("bridge", {
      employee: "sec1",
      action: "revoke",
      handoverTo: "dev1",
      handover: [{ title: "Final audit #3", summary: "Handing off before role elimination" }],
      reason: "Q2 downsizing",
    });
    expect(revoked.action).toBe("revoke");
    expect(revoked.movedJobs).toBe(1);
    expect(revoked.revoked).toHaveLength(1);
    expect(revoked.revoked[0]!.revokedAt).not.toBeNull();

    // Successor dev1 gets unfinished job #3.
    const handedJob3 = board.claim("dev1");
    expect(handedJob3).not.toBeNull();
    expect(handedJob3!.inputs[0]!.summary).toBe("Final audit #3");
    board.complete(handedJob3!, { topic: "audit", type: "report", summary: "dev1 finished #3" });

    // sec1's original permissions are permanently invalidated across Membership, Board, and ContractsV2.
    expect(board.contracts.activeAppointment("alpha", "studio", "auditor")).toBeNull();
    expect(() => ms.authenticate("sess-sec1-v2")).toThrow("FORBIDDEN");
    expect(() =>
      board.publish("sec1", { topic: "audit", type: "report", summary: "ghost publish" }, "bad-2"),
    ).toThrow("publish denied");
    expect(board.claim("sec1")).toBeNull();
    expect(() =>
      rec.postDemand("sec1", {
        demandKey: "ghost-demand",
        role: "auditor",
        responsibilities: "none",
        capabilities: ["audit"],
        workload: 1,
        budgetMicroUSD: 100,
        acceptanceCriteria: "none",
      }),
    ).toThrow("STALE_GENERATION");

    ledger.close();
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deterministic concurrency during spawning blocks matchAndOffer/over-headcount, enforces idempotency vs conflict, and guards completion with conditional update", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recruitment-det-race-"));
  const { board } = makeBoard(dir);
  try {
    board.contracts.createOrganization({
      v: 2,
      project: "alpha",
      org: "studio",
      by: "bridge",
      roles: {
        lead: ["dispatch", "accept"],
        dev1: ["submit"],
        dev2: ["submit"],
        dev3: ["submit"],
      },
    });
    const ms = new Membership(board, "studio", "bridge");
    ms.join("bridge", { employee: "lead1", role: "lead", session: "s-lead", read: ["room"], publish: ["room"] });
    ms.join("bridge", { employee: "idle1", role: "dev2", session: "s-idle1", read: ["room"], publish: ["room"] });

    let releaseSpawn!: () => void;
    let spawnStarted!: () => void;
    const spawnStartedP = new Promise<void>((r) => {
      spawnStarted = r;
    });
    const spawnGateP = new Promise<void>((r) => {
      releaseSpawn = r;
    });
    let spawnCount = 0;

    const rec = new Recruitment(board, ms, {
      spawner: async (req) => {
        spawnCount++;
        if (req.employee === "new1") {
          spawnStarted();
          await spawnGateP;
        }
        return {
          employee: req.employee,
          session: "sess-" + req.employee,
          read: req.read,
          publish: req.publish,
        };
      },
    });
    // maxHeadcount = 3 (lead1 + idle1 = 2 -> only 1 expansion allowed).
    rec.configurePolicy("bridge", { maxHeadcount: 3, autoApproveBudgetMicroUSD: 1000 });

    const dRace = {
      demandKey: "k-race",
      role: "dev1",
      responsibilities: "GPU kernel",
      capabilities: ["cuda"],
      workload: 1,
      budgetMicroUSD: 200,
      estimatedCalls: 1,
      acceptanceCriteria: "Passes bench",
    };

    // A starts spawning new1 and blocks inside spawner.
    const racerAP = rec.staffDemand("lead1", dRace, { employee: "new1" });
    await spawnStartedP;
    const during = rec.listPostings()[0]!;
    expect(during.status).toBe("spawning");
    expect(during.spawnEmployee).toBe("new1");

    // Same-params call during spawning is idempotent; different-params call throws STATE_CONFLICT.
    const idemDuring = await rec.staffDemand("lead1", dRace, { employee: "new1" });
    expect(idemDuring.outcome).toBe("spawning");
    expect(idemDuring.spawned).toBe(false);
    expect(idemDuring.created).toBe(false);
    await expect(
      rec.staffDemand("lead1", { ...dRace, budgetMicroUSD: 999 }, { employee: "new2" }),
    ).rejects.toThrow("STATE_CONFLICT");

    // idle1 gains cuda capability while A is still spawning.
    rec.setProfile("bridge", { employee: "idle1", capabilities: ["cuda"] });

    // B calls matchAndOffer during spawning -> must NOT match, issue offer, or clobber status.
    const racerB = rec.matchAndOffer("lead1", during.id);
    expect(racerB.matched).toBe(false);
    expect(racerB.offer).toBeNull();
    expect(racerB.posting.status).toBe("spawning");

    // C posts a DIFFERENT demand for dev3 while A is still spawning -> blocked by headcount_limit.
    const racerC = await rec.staffDemand(
      "lead1",
      {
        demandKey: "k-extra",
        role: "dev3",
        responsibilities: "Extra work",
        capabilities: ["zig"],
        workload: 1,
        budgetMicroUSD: 200,
        estimatedCalls: 1,
        acceptanceCriteria: "ok",
      },
      { employee: "extra1" },
    );
    expect(racerC.outcome).toBe("pending_approval");
    expect(racerC.reason).toBe("headcount_limit");
    expect(racerC.spawned).toBe(false);

    // matchAndOffer on pending_approval posting also does not match or change status.
    rec.setProfile("bridge", { employee: "idle1", capabilities: ["cuda", "zig"] });
    const matchPending = rec.matchAndOffer("lead1", racerC.posting.id);
    expect(matchPending.matched).toBe(false);
    expect(matchPending.offer).toBeNull();
    expect(matchPending.posting.status).toBe("pending_approval");

    // Release A -> completes cleanly: total headcount <= 3, spawnCount === 1, only new1 on dev1.
    releaseSpawn();
    const racerA = await racerAP;
    expect(racerA.outcome).toBe("filled");
    expect(racerA.spawned).toBe(true);
    expect(racerA.posting.assignedAgent).toBe("new1");
    expect(spawnCount).toBe(1);

    const liveAgents = new Set(
      board.contracts
        .listAppointments("alpha", "studio")
        .filter((a) => a.revokedAt === null)
        .map((a) => a.agent),
    );
    expect(liveAgents.size).toBe(3);
    expect(board.contracts.activeAppointment("alpha", "studio", "dev1")?.agent).toBe("new1");

    // Same-params call after filled is idempotent; different-params throws STATE_CONFLICT.
    const idemAfter = await rec.staffDemand("lead1", dRace, { employee: "new9" });
    expect(idemAfter.outcome).toBe("filled");
    expect(idemAfter.spawned).toBe(false);
    expect(idemAfter.posting.assignedAgent).toBe("new1");
    await expect(
      rec.staffDemand("lead1", { ...dRace, budgetMicroUSD: 888 }, { employee: "new9" }),
    ).rejects.toThrow("STATE_CONFLICT");

    // Conditional completion guard: if posting is no longer 'spawning' when spawner resolves,
    // new employee is NOT admitted and audit 'recruitment.spawn_superseded' is recorded.
    let releaseSup!: () => void;
    let supStarted!: () => void;
    const supStartedP = new Promise<void>((r) => {
      supStarted = r;
    });
    const supGateP = new Promise<void>((r) => {
      releaseSup = r;
    });
    const recSup = new Recruitment(board, ms, {
      spawner: async (req) => {
        supStarted();
        await supGateP;
        return { employee: req.employee, session: "sess-" + req.employee, read: req.read, publish: req.publish };
      },
    });
    recSup.configurePolicy("bridge", { maxHeadcount: 5, autoApproveBudgetMicroUSD: 1000 });
    const supP = recSup.staffDemand(
      "lead1",
      {
        demandKey: "k-superseded",
        role: "dev3",
        responsibilities: "Superseded test",
        capabilities: ["go"],
        workload: 1,
        budgetMicroUSD: 100,
        estimatedCalls: 1,
        acceptanceCriteria: "ok",
      },
      { employee: "ghost1" },
    );
    await supStartedP;
    const supPosting = recSup.listPostings("spawning").find((p) => p.demandKey === "k-superseded")!;
    // Simulate external state transition away from 'spawning' while spawner is in flight.
    board.storeHandle().run("UPDATE recruitment_postings SET status='cancelled' WHERE id=?", supPosting.id);
    releaseSup();
    const supRes = await supP;
    expect(supRes.spawned).toBe(false);
    expect(board.contracts.activeAppointment("alpha", "studio", "dev3")).toBeNull();
    const audit = board
      .storeHandle()
      .all<{ action: string; agent: string }>(
        "SELECT action,agent FROM audit_log WHERE project='alpha' AND action='recruitment.spawn_superseded'",
      );
    expect(audit.some((a) => a.agent === "ghost1")).toBe(true);
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-role pause/revoke enforces ContractsV2 FORBIDDEN, preserves other roles' union scope, rejects ambiguous jobs, and transfers leased attempts atomically", () => {
  const dir = mkdtempSync(join(tmpdir(), "recruitment-per-role-"));
  const { board } = makeBoard(dir);
  try {
    board.contracts.createOrganization({
      v: 2,
      project: "alpha",
      org: "studio",
      by: "bridge",
      roles: {
        lead: ["dispatch", "accept"],
        dev1: ["submit"],
        auditor: ["submit"],
        backup: ["submit"],
      },
    });
    const ms = new Membership(board, "studio", "bridge");
    const rec = new Recruitment(board, ms);
    const lead = ms.join("bridge", {
      employee: "lead1",
      role: "lead",
      session: "s-lead",
      read: ["room", "work", "audit"],
      publish: ["room", "work", "audit"],
    });
    ms.join("bridge", {
      employee: "bak1",
      role: "backup",
      session: "s-bak",
      read: ["room", "work", "audit"],
      publish: ["room", "work", "audit"],
    });

    // 1. P4.afterPause: pause blocks Membership, Board, AND ContractsV2 (FORBIDDEN); resume restores ContractsV2.
    ms.join("bridge", {
      employee: "emp1",
      role: "auditor",
      session: "s-emp1",
      read: ["room", "audit"],
      publish: ["room", "audit"],
    });
    const d1 = board.contracts.dispatch({
      v: 2,
      project: "alpha",
      org: "studio",
      actor: { agent: "lead1", role: "lead", generation: lead.generation },
      action: "act-pause-1",
      task: "t-pause-1",
      title: "audit pause test",
      role: "auditor",
    });
    const ev1 = board.publish("lead1", { topic: "audit", type: "task", summary: "ev-pause" }, "ev-pause");
    // Acknowledge first so attempt state is 'acked' (not 'leased', stays with emp1 when paused).
    board.contracts.acknowledge({
      v: 2,
      project: "alpha",
      org: "studio",
      action: "act-pause-1",
      attemptId: d1.attemptId,
      token: d1.token,
      eventId: ev1.id,
    });

    rec.downsize("bridge", { employee: "emp1", role: "auditor", action: "pause", reason: "paused" });
    expect(() => ms.authenticate("s-emp1")).toThrow("FORBIDDEN");
    expect(() =>
      board.publish("emp1", { topic: "audit", type: "report", summary: "nope" }, "pub-paused"),
    ).toThrow("publish denied");
    expect(() =>
      board.contracts.submit({
        v: 2,
        project: "alpha",
        org: "studio",
        action: "act-pause-1",
        attemptId: d1.attemptId,
        token: d1.token,
        artifact: "file:///a",
        summary: "while paused",
      }),
    ).toThrow("FORBIDDEN");

    // Resume restores ContractsV2 submit.
    rec.resume("bridge", {
      employee: "emp1",
      role: "auditor",
      session: "s-emp1-resumed",
      read: ["room", "audit"],
      publish: ["room", "audit"],
    });
    const subAfterResume = board.contracts.submit({
      v: 2,
      project: "alpha",
      org: "studio",
      action: "act-pause-1",
      attemptId: d1.attemptId,
      token: d1.token,
      artifact: "file:///a",
      summary: "after resume",
    });
    expect(subAfterResume.version).toBe(1);
    rec.downsize("bridge", { employee: "emp1", action: "revoke", handoverTo: "bak1" });

    // 2. P4.multiRolePauseOne: multi1 holds dev1 (room,work) and auditor (room,audit); pause ONLY auditor.
    ms.join("bridge", {
      employee: "multi1",
      role: "dev1",
      session: "s-multi",
      read: ["room", "work"],
      publish: ["room", "work"],
    });
    ms.join("bridge", {
      employee: "multi1",
      role: "auditor",
      session: "s-multi",
      read: ["room", "audit"],
      publish: ["room", "audit"],
    });
    const dDev = board.contracts.dispatch({
      v: 2,
      project: "alpha",
      org: "studio",
      actor: { agent: "lead1", role: "lead", generation: lead.generation },
      action: "act-dev-1",
      task: "t-dev-1",
      title: "dev task",
      role: "dev1",
    });
    const dAud = board.contracts.dispatch({
      v: 2,
      project: "alpha",
      org: "studio",
      actor: { agent: "lead1", role: "lead", generation: lead.generation },
      action: "act-aud-1",
      task: "t-aud-1",
      title: "aud task",
      role: "auditor",
    });
    const evAud = board.publish("lead1", { topic: "audit", type: "task", summary: "ev-aud" }, "ev-aud");
    board.contracts.acknowledge({
      v: 2,
      project: "alpha",
      org: "studio",
      action: "act-aud-1",
      attemptId: dAud.attemptId,
      token: dAud.token,
      eventId: evAud.id,
    });

    rec.downsize("bridge", { employee: "multi1", role: "auditor", action: "pause", reason: "pause auditor only" });
    // dev1 remains completely unaffected across Membership, Board, and ContractsV2!
    const authMulti = ms.authenticate("s-multi");
    expect(authMulti.employee).toBe("multi1");
    expect(authMulti.publish).toEqual(["room", "work"]);
    expect(() =>
      board.publish("multi1", { topic: "audit", type: "report", summary: "blocked" }, "pub-aud-paused"),
    ).toThrow("publish denied");
    board.publish("multi1", { topic: "work", type: "report", summary: "work ok" }, "pub-work-paused");
    expect(
      board.contracts.submit({
        v: 2,
        project: "alpha",
        org: "studio",
        action: "act-dev-1",
        attemptId: dDev.attemptId,
        token: dDev.token,
        artifact: "file:///dev",
        summary: "dev ok",
      }).version,
    ).toBe(1);
    expect(() =>
      board.contracts.submit({
        v: 2,
        project: "alpha",
        org: "studio",
        action: "act-aud-1",
        attemptId: dAud.attemptId,
        token: dAud.token,
        artifact: "file:///aud",
        summary: "aud paused",
      }),
    ).toThrow("FORBIDDEN");

    // Resume auditor before testing multi-role revoke + ambiguous jobs.
    rec.resume("bridge", { employee: "multi1", role: "auditor" });

    // 3. P4.multiRoleRevokeOne + ambiguous job rejection & explicit jobDisposition.
    board.subscribe({ agent: "multi1", name: "work-sub", all: [{ topic: "work", type: "task" }] });
    board.subscribe({ agent: "multi1", name: "audit-sub", all: [{ topic: "audit", type: "task" }] });
    board.subscribe({ agent: "multi1", name: "room-sub", all: [{ topic: "room", type: "task" }] });
    board.publish("lead1", { topic: "work", type: "task", summary: "dev1-work-item" }, "mr-w1");
    board.publish("lead1", { topic: "audit", type: "task", summary: "auditor-audit-item" }, "mr-a1");
    board.publish("lead1", { topic: "room", type: "task", summary: "shared-room-item" }, "mr-r1");
    board.dispatch();

    // Shared topic 'room' job is ambiguous between dev1 and auditor -> downsize rejects listing job id.
    let ambErr = "";
    try {
      rec.downsize("bridge", { employee: "multi1", role: "auditor", action: "revoke", handoverTo: "bak1" });
    } catch (e: any) {
      ambErr = String(e.message);
    }
    expect(ambErr).toContain("ambiguous unfinished jobs");
    expect(ambErr).toContain("(room)");

    const roomJob = board
      .storeHandle()
      .all<{ id: string; inputs: string }>("SELECT id,inputs FROM jobs WHERE project='alpha' AND agent='multi1'")
      .find((j) => {
        const ids = JSON.parse(j.inputs) as string[];
        const ev = board.storeHandle().one<{ fact: string }>("SELECT fact FROM events WHERE id=?", ids[0]!);
        return ev && JSON.parse(ev.fact).topic === "room";
      })!;

    const revAud = rec.downsize("bridge", {
      employee: "multi1",
      role: "auditor",
      action: "revoke",
      handoverTo: "bak1",
      jobDisposition: { [roomJob.id]: "keep" },
      reason: "drop auditor",
    });
    expect(revAud.revoked.map((r) => r.role)).toEqual(["auditor"]);
    expect(revAud.movedJobs).toBe(1); // ONLY the auditor-audit-item moved!
    const bakJob = board.claim("bak1");
    expect(bakJob?.inputs[0]?.summary).toBe("auditor-audit-item");
    board.complete(bakJob!, { topic: "audit", type: "report", summary: "bak finished audit" });

    // multi1 still holds dev1 with union scope ['room','work'], audit revoked on Membership & Board.
    expect(board.contracts.activeAppointment("alpha", "studio", "dev1")?.agent).toBe("multi1");
    expect(board.contracts.activeAppointment("alpha", "studio", "auditor")).toBeNull();
    expect(ms.authenticate("s-multi").publish).toEqual(["room", "work"]);
    expect(() =>
      board.publish("multi1", { topic: "audit", type: "report", summary: "revoked" }, "mr-aud-denied"),
    ).toThrow("publish denied");
    board.publish("multi1", { topic: "work", type: "report", summary: "still ok" }, "mr-work-ok");

    // 4. P4.leasedAttemptAfterRevoke & pause refusal:
    ms.join("bridge", {
      employee: "aud2",
      role: "auditor",
      session: "s-aud2",
      read: ["room", "audit"],
      publish: ["room", "audit"],
    });
    const dispLeased = board.contracts.dispatch({
      v: 2,
      project: "alpha",
      org: "studio",
      actor: { agent: "lead1", role: "lead", generation: lead.generation },
      action: "act-leased-1",
      task: "t-leased-1",
      title: "leased transfer test",
      role: "auditor",
    });

    // 4a. Pause with a leased attempt is rejected, listing attempt_id.
    let pauseErr = "";
    try {
      rec.downsize("bridge", { employee: "aud2", role: "auditor", action: "pause", handoverTo: "bak1" });
    } catch (e: any) {
      pauseErr = String(e.message);
    }
    expect(pauseErr).toContain(dispLeased.attemptId);
    expect(pauseErr).toContain("revoke/transfer");

    // 4b. Revoke without handoverTo or without dispatcher is rejected.
    expect(() =>
      rec.downsize("bridge", { employee: "aud2", role: "auditor", action: "revoke" }),
    ).toThrow("STATE_CONFLICT");
    expect(() =>
      rec.downsize("bridge", { employee: "aud2", role: "auditor", action: "revoke", handoverTo: "bak1" }),
    ).toThrow("INVALID_CONTRACT");

    // 4c. Dispatcher without dispatch capability fails and rolls back atomically (original appt & lease intact).
    const bakAppt = board.contracts.activeAppointment("alpha", "studio", "backup")!;
    expect(() =>
      rec.downsize("bridge", {
        employee: "aud2",
        role: "auditor",
        action: "revoke",
        handoverTo: "bak1",
        dispatcher: { agent: "bak1", role: "backup", generation: bakAppt.generation },
      }),
    ).toThrow("FORBIDDEN");
    expect(board.contracts.activeAppointment("alpha", "studio", "auditor")?.agent).toBe("aud2");
    const stillLeased = board
      .storeHandle()
      .one<{ agent: string; state: string }>(
        "SELECT agent,state FROM contract_attempts WHERE attempt_id=?",
        dispLeased.attemptId,
      )!;
    expect(stillLeased).toEqual({ agent: "aud2", state: "leased" });

    // 4d. Valid revoke + dispatcher transfers appointment to bak1 and re-dispatches via ContractsV2.dispatch().
    const revLeased = rec.downsize("bridge", {
      employee: "aud2",
      role: "auditor",
      action: "revoke",
      handoverTo: "bak1",
      dispatcher: { agent: "lead1", role: "lead", generation: lead.generation },
    });
    expect(revLeased.movedAttempts).toBe(1);
    expect(revLeased.reassignedAttempts).toHaveLength(1);
    const nextAttempt = revLeased.reassignedAttempts[0]!;
    expect(nextAttempt.agent).toBe("bak1");
    expect(nextAttempt.role).toBe("auditor");
    expect(nextAttempt.attempt).toBe(2);

    // Old attempt is superseded and old holder receives STALE_GENERATION on submit.
    const oldAtt = board
      .storeHandle()
      .one<{ state: string }>("SELECT state FROM contract_attempts WHERE attempt_id=?", dispLeased.attemptId)!;
    expect(oldAtt.state).toBe("superseded");
    expect(() =>
      board.contracts.submit({
        v: 2,
        project: "alpha",
        org: "studio",
        action: "act-leased-1",
        attemptId: dispLeased.attemptId,
        token: dispLeased.token,
        artifact: "file:///stale",
        summary: "stale submit",
      }),
    ).toThrow("STALE_GENERATION");

    // Successor bak1 completes acknowledge AND submit using the token returned in reassignedAttempts!
    const evH = board.publish("lead1", { topic: "audit", type: "task", summary: "ev-leased-handover" }, "ev-lh-1");
    const acked = board.contracts.acknowledge({
      v: 2,
      project: "alpha",
      org: "studio",
      action: "act-leased-1",
      attemptId: nextAttempt.attemptId,
      token: nextAttempt.token,
      eventId: evH.id,
    });
    expect(acked.attemptId).toBe(nextAttempt.attemptId);
    const submitted = board.contracts.submit({
      v: 2,
      project: "alpha",
      org: "studio",
      action: "act-leased-1",
      attemptId: nextAttempt.attemptId,
      token: nextAttempt.token,
      artifact: "file:///bak-delivery",
      summary: "bak1 completed handed-over attempt",
    });
    expect(submitted.author).toBe("bak1");
    expect(submitted.version).toBe(1);
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v7->v8 migration backfills role_states preserving permissions, v8 transfer syncs both sides, keep on all-paused remaining and foreign jobDisposition are rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "recruitment-v7-upgrade-"));
  try {
    // 1. Pre-v8 employee retains authenticate & read/publish scopes after v7 -> v8 upgrade.
    const v7Path = join(dir, "upgrade.sqlite");
    new Board(v7Path, "alpha").close();
    Board.migrate(v7Path, { to: 7 });
    const b7 = new Board(v7Path, "alpha");
    try {
      b7.contracts.createOrganization({
        v: 2,
        project: "alpha",
        org: "studio",
        by: "bridge",
        roles: { lead: ["dispatch", "accept"], dev1: ["submit"], dev2: ["submit"], auditor: ["submit"] },
      });
      const ms7 = new Membership(b7, "studio", "bridge");
      ms7.join("bridge", {
        employee: "alice",
        role: "dev1",
        session: "s-alice",
        read: ["room", "work"],
        publish: ["room", "work"],
      });
      // Multi-role pre-v8 employee carol shares scope across dev2 & auditor.
      ms7.join("bridge", {
        employee: "carol",
        role: "dev2",
        session: "s-carol",
        read: ["room", "work", "audit"],
        publish: ["room", "work", "audit"],
      });
      ms7.join("bridge", {
        employee: "carol",
        role: "auditor",
        session: "s-carol",
        read: ["room", "work", "audit"],
        publish: ["room", "work", "audit"],
      });
    } finally {
      b7.close();
    }

    expect(Board.migrate(v7Path, { to: 8 })).toMatchObject({ from: 7, to: 8, migrated: true });
    const b8 = new Board(v7Path, "alpha");
    try {
      const ms8 = new Membership(b8, "studio", "bridge");
      const alicePeer = ms8.authenticate("s-alice");
      expect(alicePeer.read).toEqual(["room", "work"]);
      expect(alicePeer.publish).toEqual(["room", "work"]);
      ms8.assertRead(alicePeer, ["room", "work"]);
      ms8.assertPublish(alicePeer, "work");

      // Multi-role pre-v8 employee revoking 1 role keeps shared scope while other role stays active.
      const rec8 = new Recruitment(b8, ms8);
      rec8.downsize("bridge", { employee: "carol", role: "auditor", action: "revoke" });
      const carolPeer = ms8.authenticate("s-carol");
      expect(carolPeer.read).toEqual(["audit", "room", "work"]);
      expect(carolPeer.publish).toEqual(["audit", "room", "work"]);

      // 2. Membership.transfer on v8 syncs both from and to role states so successor can publish.
      ms8.transfer("bridge", {
        from: "alice",
        to: "bob",
        role: "dev1",
        session: "s-bob",
        read: ["room", "work"],
        publish: ["room", "work"],
      });
      const bobPeer = ms8.authenticate("s-bob");
      expect(bobPeer.read).toEqual(["room", "work"]);
      expect(bobPeer.publish).toEqual(["room", "work"]);
      ms8.assertPublish(bobPeer, "work");
      expect(() => ms8.authenticate("s-alice")).toThrow("FORBIDDEN");

      // 3. Item 3 + Suggestion c: when remaining role (dev1) is already paused, keep on room job is rejected;
      // foreign jobId in jobDisposition is also rejected.
      ms8.join("bridge", {
        employee: "lead1",
        role: "lead",
        session: "s-lead",
        read: ["room", "work", "audit"],
        publish: ["room", "work", "audit"],
      });
      ms8.join("bridge", {
        employee: "m1",
        role: "auditor",
        session: "s-m1",
        read: ["room", "audit"],
        publish: ["room", "audit"],
      });
      // Transfer dev2 from carol to m1 so m1 holds dev2 + auditor, then pause dev2.
      ms8.transfer("bridge", {
        from: "carol",
        to: "m1",
        role: "dev2",
        session: "s-m1",
        read: ["room", "work"],
        publish: ["room", "work"],
      });
      rec8.downsize("bridge", { employee: "m1", role: "dev2", action: "pause" });

      b8.subscribe({ agent: "m1", name: "m1-room", all: [{ topic: "room", type: "task" }] });
      b8.subscribe({ agent: "lead1", name: "lead-note", all: [{ topic: "room", type: "note" }] });
      b8.publish("lead1", { topic: "room", type: "task", summary: "m1-room-job" }, "r-m1-1");
      b8.publish("lead1", { topic: "room", type: "note", summary: "lead-foreign" }, "r-lead-1");
      b8.dispatch();
      const m1Job = b8.storeHandle().one<{ id: string }>("SELECT id FROM jobs WHERE agent='m1' AND state='ready'")!;
      const leadJob = b8.storeHandle().one<{ id: string }>("SELECT id FROM jobs WHERE agent='lead1' AND state='ready'")!;

      // Foreign job id rejected with INVALID_CONTRACT.
      expect(() =>
        rec8.downsize("bridge", {
          employee: "m1",
          role: "auditor",
          action: "revoke",
          handoverTo: "bob",
          jobDisposition: { [leadJob.id]: "handover" },
        }),
      ).toThrow("INVALID_CONTRACT");

      // Keep rejected when all remaining roles (dev2) are paused!
      expect(() =>
        rec8.downsize("bridge", {
          employee: "m1",
          role: "auditor",
          action: "revoke",
          handoverTo: "bob",
          jobDisposition: { [m1Job.id]: "keep" },
        }),
      ).toThrow("STATE_CONFLICT");

      // Without keep, m1's job is handed over cleanly to bob.
      const ok = rec8.downsize("bridge", {
        employee: "m1",
        role: "auditor",
        action: "revoke",
        handoverTo: "bob",
      });
      expect(ok.movedJobs).toBe(1);
    } finally {
      b8.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
