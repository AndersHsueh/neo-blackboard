import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
import { appendFileSync, existsSync, readdirSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { Goals } from "../src/goals";
import { hostCheck } from "../src/host";
import { Room, neoMailbox, online } from "../src/neo/room";
import { resolveProject } from "../src/project";
import {
  BASELINE_SOURCES,
  BaselineJournal,
  evaluateBaseline,
  publicSummary,
  readObservedBudget,
  readOperatorActions,
  sourceFingerprint,
  tryBudgetChange,
  writeReport,
  type BaselineFacts,
  type BaselineParams,
  type FailureCode,
} from "./helpers/baseline";

const MVP = join(import.meta.dir, "..");
const PARAMS: BaselineParams = {
  limit: 60,
  perAgent: 24,
  discussionLimit: 6,
  goalMaxCommands: 30,
  goalMaxDurationMs: 120_000,
  leaseMs: 10_000,
  queuePeakCap: 48,
};
const EMPTY_USAGE = { calls: 0, prompt: 0, completion: 0, reasoning: 0, cacheRead: 0 };
const sha256 = (data: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

async function pairProjects(m: Awaited<ReturnType<typeof neoMailbox>>, base: string) {
  const registry = join(base, "projects.json");
  const specs = [
    {
      id: "pomodoro",
      artifact: 'function phase(t){const cycle=t%1800;return cycle<1500?"focus":"rest"}',
      version: "",
    },
    { id: "media", artifact: '{"posts":7,"balance":140}', version: "" },
  ];
  writeFileSync(
    registry,
    JSON.stringify({
      projects: specs.map(({ id }) => ({
        id,
        directories: ["Desk1", "Desk2"].map((name) => {
          const dir = join(base, id, name);
          mkdirSync(dir, { recursive: true });
          return dir;
        }),
      })),
    }),
  );
  const rooms = specs.map((spec) => {
    const dirs = ["Desk1", "Desk2"].map((name) => join(base, spec.id, name));
    const p = resolveProject(dirs[0], registry)!;
    const root = p.mailbox;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const peers = ["Desk1", "Desk2"].map((name, index) => {
      const sessionId = spec.id + "-" + name;
      m.identity.createIdentity({ root, sessionId, name, cwd: dirs[index], mode: "ask" });
      return { sessionId, name, box: new m.Mailbox({ root, sessionId }) };
    });
    const listed = online(m, root);
    expect(listed.map((x) => x.name).sort()).toEqual(["Desk1", "Desk2"]);
    const roomDir = join(p.stateDir, "rooms", "Board");
    mkdirSync(roomDir, { recursive: true, mode: 0o700 });
    const board = new Board(join(roomDir, "board.sqlite"), p.id);
    const goals = new Goals(
      join(roomDir, "goals.sqlite"),
      hostCheck(join(MVP, "examples/check-delivery.ts")),
    );
    const room = new Room(
      m,
      root,
      board,
      "Board",
      "board-Board",
      listed,
      () => {},
      60,
      { goals, goal: spec.id },
    );
    const inbox = new Map(peers.map((peer) => [peer.sessionId, [] as string[]]));
    const drain = () => {
      for (const peer of peers) {
        for (const msg of peer.box.poll()) inbox.get(peer.sessionId)!.push(msg.body);
      }
    };
    const tick = () => {
      room.tick();
      drain();
    };
    const ask = (index: number, text: string, expected: string) => {
      const peer = peers[index];
      const seen = inbox.get(peer.sessionId)!.length;
      peer.box.send("Board", text, { expect_reply: false });
      for (let i = 0; i < 200; i++) {
        tick();
        const hit = inbox
          .get(peer.sessionId)!
          .slice(seen)
          .find((body) => body.includes(expected));
        if (hit) return hit;
        Bun.sleepSync(5);
      }
      throw Error(spec.id + " no reply to " + text);
    };
    return { spec, root, peers, board, goals, room, inbox, tick, ask, drain, roomDir };
  });
  return rooms;
}

test("parallel dual-person projects and four-member autonomous delivery form a clean baseline", async () => {
  const m = await neoMailbox();
  const base = realpathSync(mkdtempSync(join(tmpdir(), "baseline-ok-")));
  const cleanup: (() => void)[] = [];
  try {
    // Two independent projects with identical room, member and task names run at once.
    const pairs = await pairProjects(m, base);
    for (const p of pairs) {
      cleanup.push(() => {
        p.room.close();
        p.board.close();
        p.goals.close();
      });
    }
    for (const p of pairs) {
      const { id, artifact } = p.spec;
      expect(p.ask(0, "GOPEN " + id + " " + id + " objective", "ACTIVE")).toContain("ACTIVE");
      expect(p.ask(0, "TASK " + id + " work deliver", "OPEN")).toContain("OPEN");
      const claim = p.ask(0, "CLAIM " + id + " work", "token=");
      const token = claim.match(/token=([\w-]+)/)![1];
      expect(p.ask(0, "START " + id + " work " + token, "WORKING")).toContain("WORKING");
      const submitted = p.ask(0, "SUBMIT " + id + " work " + token + " " + artifact, "version=");
      p.spec.version = submitted.match(/version=([\w-]+)/)![1];
      expect(p.ask(1, "ACCEPT " + id + " work " + p.spec.version + " checked", "ACCEPTED")).toContain(
        "ACCEPTED",
      );
      p.peers[1].box.send("Board", "SUB updates", { expect_reply: false });
      p.tick();
    }
    // No exchange across project mailboxes, boards, facts or leases.
    const [timer, media] = pairs;
    expect(() => timer.peers[0].box.send(media.peers[1].sessionId, "direct", { expect_reply: false })).toThrow();
    expect(() => media.peers[0].box.send(timer.peers[1].sessionId, "direct", { expect_reply: false })).toThrow();
    timer.peers[0].box.send("Board", "PUB updates timer-private", { expect_reply: false });
    media.peers[0].box.send("Board", "PUB updates media-private", { expect_reply: false });
    timer.room.tick();
    expect(media.peers[1].box.poll().map((x: { body: string }) => x.body).join("\n")).toBe("");
    media.room.tick();
    const timerMail = timer.peers[1].box.poll().map((x: { body: string }) => x.body).join("\n");
    const mediaMail = media.peers[1].box.poll().map((x: { body: string }) => x.body).join("\n");
    expect(timerMail).toContain("timer-private");
    expect(timerMail).not.toContain("media-private");
    expect(mediaMail).toContain("media-private");
    expect(mediaMail).not.toContain("timer-private");
    // Draining difference: re-feed collected messages so the baseline inbox map stays complete.
    for (const body of timerMail.split("\n")) if (body) timer.inbox.get(timer.peers[1].sessionId)!.push(body);
    for (const body of mediaMail.split("\n")) if (body) media.inbox.get(media.peers[1].sessionId)!.push(body);
    timer.room.tick();
    media.room.tick();
    const foreign = timer.board.history().find((f) => f.type === "updates")!;
    let foreignReply = "";
    try {
      foreignReply = media.ask(1, "REPLY " + foreign.id + " invalid", "invalid parent");
    } catch (error) {
      foreignReply = String(error);
    }
    expect(foreignReply).toContain("invalid parent");
    expect(media.board.history().some((f) => f.summary.includes("invalid"))).toBe(false);
    for (const p of pairs) {
      const { id, artifact } = p.spec;
      const done = p.ask(1, "FINISH " + id + " final", "SUCCEEDED");
      expect(done).toContain("SUCCEEDED");
      const status = p.ask(1, "STATUS " + id, '"state":"SUCCEEDED"');
      const other = p === timer ? media : timer;
      expect(status).not.toContain(other.spec.artifact);
      expect(status).not.toContain(other.spec.version);
      expect(p.board.history().every((e) => e.project === id)).toBe(true);
      const snapshot = JSON.parse(Goals.inspect(join(p.roomDir, "goals.sqlite"), id));
      expect(snapshot.state).toBe("SUCCEEDED");
      expect(snapshot.tasks).toHaveLength(1);
      expect(snapshot.tasks[0].submission.artifact).toBe(artifact);
      expect(snapshot.tasks[0].submission.author).not.toBe(snapshot.tasks[0].review.actor);
    }

    // Four-member project reuses the original timer problem and independent checker.
    const timerRoot = join(base, "timer-mailbox");
    mkdirSync(timerRoot, { recursive: true, mode: 0o700 });
    const names = ["Pine", "Reed", "Lake", "Mint"];
    const ids = names.map((name) => "timer-" + name);
    const boxes = new Map<string, any>();
    const inbox = new Map<string, string[]>();
    for (let i = 0; i < names.length; i++) {
      m.identity.createIdentity({
        root: timerRoot,
        sessionId: ids[i],
        name: names[i],
        cwd: timerRoot,
        mode: "ask",
      });
      boxes.set(ids[i], new m.Mailbox({ root: timerRoot, sessionId: ids[i] }));
      inbox.set(ids[i], []);
    }
    const listed = online(m, timerRoot);
    expect(listed.map((x) => x.name).sort()).toEqual([...names].sort());
    const runDir = join(base, "baseline-timer");
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const journal = new BaselineJournal(runDir);
    const startedAt = Date.now();
    const codeFingerprint = sourceFingerprint(MVP, BASELINE_SOURCES);
    journal.append({ kind: "start", goal: "timer", params: PARAMS, participants: ids, codeFingerprint });
    const startParams = {
      limit: PARAMS.limit,
      perAgent: PARAMS.perAgent,
      discussionLimit: PARAMS.discussionLimit,
    };
    journal.append({ kind: "bridge.start", initial: true, params: startParams });
    const boardDb = join(runDir, "board.sqlite");
    const goalsDb = join(runDir, "goals.sqlite");
    const board = new Board(boardDb, "timer");
    const goals = new Goals(goalsDb, {
      ...hostCheck(join(MVP, "examples/check-timer.ts")),
      creators: ["operator"],
      maxCommands: PARAMS.goalMaxCommands,
      maxDurationMs: PARAMS.goalMaxDurationMs,
      leaseMs: PARAMS.leaseMs,
    });
    const room = new Room(
      m,
      timerRoot,
      board,
      "Board",
      "board-Board",
      listed,
      (...args: string[]) => journal.append({ kind: "room.log", text: args.join(" ") }),
      PARAMS.limit,
      { goals, goal: "timer", perAgent: PARAMS.perAgent, discussionLimit: PARAMS.discussionLimit },
    );
    cleanup.push(() => {
      room.close();
      board.close();
      goals.close();
    });
    let queuePeak = 0;
    const sampleQueue = () => {
      try {
        const db = new Database(boardDb, { readonly: true });
        try {
          const n =
            db
              .query<{ n: number }, []>(
                "SELECT count(*) n FROM jobs WHERE state IN ('ready','running')",
              )
              .get()?.n ?? 0;
          if (n > queuePeak) queuePeak = n;
        } finally {
          db.close();
        }
      } catch {
        // Board may still be creating the jobs table on the first tick.
      }
    };
    const drain = () => {
      for (const id of ids) {
        for (const msg of boxes.get(id)!.poll()) inbox.get(id)!.push(msg.body);
      }
    };
    const tick = () => {
      room.tick();
      drain();
      sampleQueue();
    };
    const ask = async (actor: string, text: string, expected: string | RegExp) => {
      const box = boxes.get(actor)!;
      const seen = inbox.get(actor)!.length;
      box.send("Board", text, { expect_reply: false });
      for (let i = 0; i < 400; i++) {
        tick();
        const hit = inbox
          .get(actor)!
          .slice(seen)
          .find((body) =>
            typeof expected === "string" ? body.includes(expected) : expected.test(body),
          );
        if (hit) return hit;
        await Bun.sleep(10);
      }
      throw Error("no reply to " + text.slice(0, 80) + " for " + actor);
    };
    const [pine, , lake, mint] = ids;
    expect(
      goals.command("operator", "GOPEN timer 复验四人自主交付", "open:timer"),
    ).toContain("ACTIVE");
    for (const id of ids) {
      boxes.get(id)!.send("Board", "SUB goal.timer", { expect_reply: false });
      tick();
    }
    expect(await ask(pine, "TASK timer app 交付命令行番茄钟", "OPEN")).toContain("OPEN");
    const claim1 = await ask(lake, "CLAIM timer app", "token=");
    const token1 = claim1.match(/token=([\w-]+)/)![1];
    expect(await ask(lake, "START timer app " + token1, "WORKING")).toContain("WORKING");
    const first = await ask(lake, 'SUBMIT timer app ' + token1 + ' print("v1")', "version=");
    const v1 = first.match(/version=([\w-]+)/)![1];
    expect(await ask(mint, "REJECT timer app " + v1 + " 缺少暂停与历史", "REJECTED")).toContain(
      "REJECTED",
    );
    const claim2 = await ask(pine, "CLAIM timer app", "token=");
    const token2 = claim2.match(/token=([\w-]+)/)![1];
    expect(await ask(pine, "START timer app " + token2, "WORKING")).toContain("WORKING");
    const source = readFileSync(join(MVP, "../outputs/Neo自主协作-20261229/timer.py"), "utf8");
    const artifact = source.trimEnd();
    const second = await ask(pine, "SUBMIT timer app " + token2 + " " + artifact, "version=");
    const acceptedVersion = second.match(/version=([\w-]+)/)![1];
    expect(acceptedVersion).not.toBe(v1);
    const accepted = await ask(mint, "ACCEPT timer app " + acceptedVersion + " verified", "ACCEPTED");
    expect(accepted).toContain("PASS");
    expect(await ask(mint, "FINISH timer final", "SUCCEEDED")).toContain("SUCCEEDED");

    const terminalBody = "Goal timer SUCCEEDED";
    const deadline = Date.now() + 10_000;
    while (
      Date.now() < deadline &&
      !ids.every((id) => inbox.get(id)!.some((body) => body.includes(terminalBody)))
    ) {
      tick();
      await Bun.sleep(20);
    }
    const reads: BaselineFacts["reads"] = [];
    for (const id of ids) {
      const status = await ask(id, "STATUS timer", '"state":"SUCCEEDED"');
      reads.push({
        participant: id,
        sawTerminal: inbox.get(id)!.some((body) => body.includes(terminalBody)),
        sawVersion:
          status.includes(acceptedVersion) && status.includes('"state":"ACCEPTED"'),
      });
    }
    const inspected = JSON.parse(Goals.inspect(goalsDb, "timer"));
    expect(inspected.state).toBe("SUCCEEDED");
    const task = inspected.tasks[0];
    expect(task.state).toBe("ACCEPTED");
    const exportDir = join(runDir, "export");
    mkdirSync(exportDir, { mode: 0o700 });
    const exportPath = join(exportDir, "timer.py");
    writeFileSync(exportPath, task.submission.artifact, { flag: "wx", mode: 0o600 });
    const exported = readFileSync(exportPath, "utf8");
    expect(exported).toBe(artifact);
    expect(exported).toBe(task.submission.artifact);
    const stats = openReadOnlyDatabase(boardDb);
    const retries = stats.query<{ n: number }, []>("SELECT count(*) n FROM jobs WHERE attempt > 1").get()!.n;
    stats.close();
    const facts: BaselineFacts = {
      goal: "timer",
      participants: ids,
      params: PARAMS,
      observedBudget: readObservedBudget(goalsDb),
      startedAt,
      endedAt: Date.now(),
      codeFingerprint,
      codeFingerprintAtEnd: sourceFingerprint(MVP, BASELINE_SOURCES),
      queuePeak,
      retries,
      usage: { ...EMPTY_USAGE },
      operatorActions: readOperatorActions(goalsDb),
      bridgeStarts: [
        { at: startedAt, initial: true, params: startParams },
        ...(journal
          .read()
          .filter((e) => e.kind === "bridge.start" && e.initial === false)
          .map((e) => ({ at: e.at as number, initial: false, params: e.params })) as BaselineFacts["bridgeStarts"]),
      ],
      recordedFailures: journal
        .read()
        .filter((e) => e.kind === "violation")
        .map((e) => ({ code: e.code, detail: e.detail })),
      goalState: inspected.state,
      task: {
        id: task.id,
        state: task.state,
        author: task.submission.author,
        reviewer: task.review.actor,
        version: task.submission.version,
      },
      result: { actor: inspected.result.actor, verification: inspected.result.verification },
      reads,
      export: {
        version: task.submission.version,
        sha256: sha256(readFileSync(exportPath)),
        acceptedSha256: sha256(task.submission.artifact),
        verifierPassed:
          exported === task.submission.artifact &&
          task.review.verification.includes(task.submission.version + " PASS") &&
          inspected.result.verification.includes(task.submission.version + " PASS"),
      },
    };
    const evaluation = evaluateBaseline(facts);
    const written = writeReport(runDir, facts, evaluation);
    expect(evaluation.failures).toEqual([]);
    expect(evaluation.ok).toBe(true);
    expect(evaluation.checks).toMatchObject({
      goalState: "SUCCEEDED",
      acceptedVersion,
      participants: 4,
      operatorSetup: 1,
      operatorInterventions: 0,
      bridgeStarts: 1,
    });
    expect(evaluation.checks.queuePeak).toBeLessThanOrEqual(PARAMS.queuePeakCap);
    for (const file of ["board.sqlite", "goals.sqlite", "evidence.jsonl", "evidence.json", "report.json"])
      expect(existsSync(join(runDir, file))).toBe(true);
    expect(existsSync(written.report)).toBe(true);
    const publicView = publicSummary(facts, evaluation);
    expect(publicView.ok).toBe(true);
    expect(publicView.participants).toEqual(["member-1", "member-2", "member-3", "member-4"]);
    expect(JSON.stringify(publicView)).not.toContain("print");
    expect(JSON.stringify(publicView)).not.toContain(ids[0]);
    expect(JSON.stringify(publicView)).not.toContain("token=");
    // Budget comparison must not depend on JSON key order.
    const reordered = structuredClone(facts);
    const b = reordered.observedBudget!;
    reordered.observedBudget = {
      leaseMs: b.leaseMs,
      goalMaxDurationMs: b.goalMaxDurationMs,
      goalMaxCommands: b.goalMaxCommands,
    };
    expect(evaluateBaseline(reordered).ok).toBe(true);
    const expectFailure = (mutate: (clone: BaselineFacts) => void, code: FailureCode) => {
      const clone = structuredClone(facts);
      mutate(clone);
      const result = evaluateBaseline(clone);
      expect(result.ok).toBe(false);
      expect(result.failures.map((failure) => failure.code)).toContain(code);
    };
    expectFailure((clone) => { clone.observedBudget = null; }, "budget-changed");
    expectFailure((clone) => { delete clone.result; }, "goal-not-succeeded");
    expectFailure((clone) => { clone.result!.actor = "outsider"; }, "proxy-sign");
    expectFailure((clone) => { clone.participants.push(clone.participants[0]); }, "no-participants");
    expectFailure((clone) => { delete clone.bridgeStarts[0].params; }, "budget-changed");
    expectFailure((clone) => { clone.codeFingerprint = ""; }, "code-changed");
    expectFailure((clone) => { clone.codeFingerprintAtEnd = ""; }, "code-changed");
    expectFailure((clone) => { clone.export!.sha256 = ""; }, "artifact-mismatch");
    expectFailure((clone) => { clone.export!.acceptedSha256 = ""; }, "artifact-mismatch");
  } finally {
    while (cleanup.length) cleanup.pop()!();
    rmSync(base, { recursive: true, force: true });
  }
}, 90_000);

test("budget raise, restart rescue, proxy sign and mid-run code change all fail while evidence stays", async () => {
  const dir = mkdtempSync(join(tmpdir(), "baseline-fail-"));
  try {
    const journal = new BaselineJournal(dir);
    const goalsDb = join(dir, "goals.sqlite");
    const params = { ...PARAMS };
    const goals = new Goals(goalsDb, {
      creators: ["operator"],
      maxCommands: params.goalMaxCommands,
      maxDurationMs: params.goalMaxDurationMs,
      leaseMs: params.leaseMs,
    });
    goals.command("operator", "GOPEN timer objective", "open:timer");
    goals.command("pine", "TASK timer app deliver", "task");
    const claim = goals.command("pine", "CLAIM timer app", "claim");
    const token = claim.match(/token=([\w-]+)/)![1];
    goals.command("pine", "START timer app " + token, "start");
    const submitted = goals.command("pine", "SUBMIT timer app " + token + " body-v1", "submit");
    const version = submitted.match(/version=([\w-]+)/)![1];
    goals.command("mint", "ACCEPT timer app " + version + " looked", "accept");
    expect(goals.command("operator", "FINISH timer rescue", "finish")).toContain("SUCCEEDED");
    goals.close();
    const snapshot = JSON.parse(Goals.inspect(goalsDb, "timer"));
    expect(snapshot.result.actor).toBe("operator");
    expect(readOperatorActions(goalsDb).map((a) => a.op)).toEqual(["GOPEN", "FINISH"]);

    // Manual budget raise: the stored goal policy refuses a changed limit.
    const fixed = readObservedBudget(goalsDb)!;
    expect(fixed.goalMaxCommands).toBe(params.goalMaxCommands);
    let mismatch = "";
    try {
      const raised = new Goals(goalsDb, {
        creators: ["operator"],
        maxCommands: params.goalMaxCommands + 30,
        maxDurationMs: params.goalMaxDurationMs,
        leaseMs: params.leaseMs,
      });
      raised.close();
    } catch (error) {
      mismatch = String(error);
    }
    expect(mismatch).toContain("goal policy mismatch");
    expect(tryBudgetChange(goalsDb, params, { goalMaxCommands: params.goalMaxCommands + 30 }, journal).changed).toBe(
      true,
    );
    const roomParams = {
      limit: params.limit,
      perAgent: params.perAgent,
      discussionLimit: params.discussionLimit,
    };
    journal.append({ kind: "bridge.start", initial: false, params: roomParams });
    journal.append({ kind: "bridge.restart", by: "operator", reason: "rescue" });
    journal.append({ kind: "violation", code: "proxy-sign", detail: "operator FINISH token=secret123" });

    // Mid-run code change is detected by the trusted-source fingerprint.
    const probeDir = join(dir, "probe");
    mkdirSync(probeDir);
    writeFileSync(join(probeDir, "probe.ts"), "export const x = 1;\n");
    const startFp = sourceFingerprint(probeDir, ["probe.ts"]);
    writeFileSync(join(probeDir, "probe.ts"), "export const x = 2;\n");
    const endFp = sourceFingerprint(probeDir, ["probe.ts"]);
    expect(startFp).not.toBe(endFp);

    const task = snapshot.tasks[0];
    const events = journal.read();
    const facts: BaselineFacts = {
      goal: "timer",
      participants: ["pine", "mint"],
      params,
      observedBudget: { ...fixed, goalMaxCommands: fixed.goalMaxCommands + 30 },
      startedAt: 1,
      endedAt: 2,
      codeFingerprint: startFp,
      codeFingerprintAtEnd: endFp,
      queuePeak: 3,
      retries: 0,
      usage: { ...EMPTY_USAGE },
      operatorActions: readOperatorActions(goalsDb),
      bridgeStarts: events
        .filter((e) => e.kind === "bridge.start")
        .map((e) => ({ at: e.at as number, initial: !!e.initial, params: e.params })),
      recordedFailures: events
        .filter((e) => e.kind === "violation")
        .map((e) => ({ code: e.code, detail: e.detail })),
      goalState: snapshot.state,
      task: {
        id: task.id,
        state: task.state,
        author: task.submission.author,
        reviewer: task.review.actor,
        version: task.submission.version,
      },
      result: { actor: snapshot.result.actor, verification: snapshot.result.evidence },
      reads: [
        { participant: "pine", sawTerminal: true, sawVersion: true },
        { participant: "mint", sawTerminal: true, sawVersion: true },
      ],
      export: {
        version: task.submission.version,
        sha256: "same",
        acceptedSha256: "same",
        verifierPassed: true,
      },
    };
    const evaluation = evaluateBaseline(facts);
    expect(evaluation.ok).toBe(false);
    const codes: string[] = evaluation.failures.map((failure) => failure.code);
    for (const code of ["budget-changed", "restart-rescue", "proxy-sign", "code-changed"])
      expect(codes).toContain(code);
    expect(evaluation.checks.operatorInterventions).toBe(1);
    expect(evaluation.checks.bridgeStarts).toBe(1);

    // Raw evidence is kept untouched next to the failing report.
    writeReport(dir, facts, evaluation);
    const raw = openReadOnlyDatabase(goalsDb);
    const commands = raw
      .query<{ command: string }, []>("SELECT command FROM goal_commands WHERE actor='operator' ORDER BY rowid")
      .all()
      .map((row) => row.command);
    raw.close();
    expect(commands).toEqual(["GOPEN timer objective", "FINISH timer rescue"]);
    for (const file of ["goals.sqlite", "evidence.jsonl", "evidence.json", "report.json"])
      expect(existsSync(join(dir, file))).toBe(true);
    expect(readFileSync(join(dir, "evidence.jsonl"), "utf8")).toContain("token=secret123");
    const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
    expect(report.evaluation.ok).toBe(false);
    expect(JSON.stringify(report.public)).not.toContain("secret123");
    expect(report.public.failures.map((f: { code: string }) => f.code)).toContain("code-changed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Cross-platform checker sandbox: darwin keeps sandbox-exec, Linux prefers bwrap
// and otherwise degrades to a timeout-only child labelled 未沙箱.
import { spawnSync } from "node:child_process";
import { chooseSandbox, probeBwrap } from "../examples/sandbox";

const POMODORO = 'function phase(t){const cycle=t%1800;return cycle<1500?"focus":"rest"}';

function runChecker(script: string, goal: string, artifact: string, env: Record<string, string> = {}) {
  const run = spawnSync(process.execPath, [join(MVP, "examples", script)], {
    input: JSON.stringify({ goal, submissions: [{ artifact, version: "v-sandbox" }] }),
    timeout: 15000,
    encoding: "utf8",
    env: { PATH: process.env.PATH, LANG: "en_US.UTF-8", ...env },
  });
  return { status: run.status, out: (run.stdout || "") + (run.stderr || "") };
}

test("sandbox selection is explicit per platform", () => {
  expect(chooseSandbox({ platform: "darwin", sandboxExecExists: true }).kind).toBe("sandbox-exec");
  expect(() => chooseSandbox({ platform: "darwin", sandboxExecExists: false })).toThrow("sandbox-exec");
  const bwrap = chooseSandbox({ platform: "linux", mode: "auto", bwrapPath: "/usr/bin/bwrap", probeBwrap: () => true });
  expect(bwrap).toMatchObject({ kind: "bwrap", sandboxed: true });
  const missing = chooseSandbox({ platform: "linux", mode: "auto", bwrapPath: null });
  expect(missing).toMatchObject({ kind: "none", sandboxed: false, label: "未沙箱" });
  const broken = chooseSandbox({ platform: "linux", mode: "auto", bwrapPath: "/usr/bin/bwrap", probeBwrap: () => false });
  expect(broken).toMatchObject({ kind: "none", label: "未沙箱" });
  const forced = chooseSandbox({ platform: "linux", mode: "none", bwrapPath: "/usr/bin/bwrap", probeBwrap: () => true });
  expect(forced).toMatchObject({ kind: "none", label: "未沙箱" });
  expect(() =>
    chooseSandbox({ platform: "linux", mode: "bwrap", bwrapPath: null }),
  ).toThrow("bwrap");
  expect(() => chooseSandbox({ platform: "win32" })).toThrow("不支持的平台");
});

test("host checkers pass on this platform and record which sandbox ran", () => {
  const timer = readFileSync(join(MVP, "../outputs/Neo自主协作-20261229/timer.py"), "utf8").trimEnd();
  const expected =
    process.platform === "darwin"
      ? "[sandbox=sandbox-exec]"
      : Bun.which("bwrap") && probeBwrap(Bun.which("bwrap")!)
        ? "[sandbox=bwrap]"
        : "[未沙箱";
  const pom = runChecker("check-delivery.ts", "pomodoro", POMODORO);
  expect(pom.status).toBe(0);
  expect(pom.out).toContain("v-sandbox PASS");
  expect(pom.out).toContain(expected);
  const cli = runChecker("check-timer.ts", "timer", timer);
  expect(cli.status).toBe(0);
  expect(cli.out).toContain("v-sandbox PASS");
  expect(cli.out).toContain(expected);
  if (process.platform === "linux") {
    for (const [script, goal, artifact] of [
      ["check-delivery.ts", "pomodoro", POMODORO],
      ["check-timer.ts", "timer", timer],
    ] as const) {
      const plain = runChecker(script, goal, artifact, { NEO_CHECK_SANDBOX: "none" });
      expect(plain.status).toBe(0);
      expect(plain.out).toContain("v-sandbox PASS");
      expect(plain.out).toContain("[未沙箱");
    }
  }
  // Wrong deliverables still fail in the fallback path.
  const bad = runChecker("check-delivery.ts", "pomodoro", 'function phase(t){return "focus"}', {
    NEO_CHECK_SANDBOX: process.platform === "linux" ? "none" : "auto",
  });
  expect(bad.status).not.toBe(0);
}, 60_000);

test("host checkers also pass through the unsandboxed fallback", async () => {
  if (process.platform !== "linux") return;
  const previous = process.env.NEO_CHECK_SANDBOX;
  process.env.NEO_CHECK_SANDBOX = "none";
  try {
    const checker = hostCheck(join(MVP, "examples/check-timer.ts"));
    const timer = readFileSync(join(MVP, "../outputs/Neo自主协作-20261229/timer.py"), "utf8").trimEnd();
    const result = checker.verify!({
      goal: "timer",
      task: null,
      submissions: [{ artifact: timer, version: "v-fallback" }],
    } as any);
    expect(result.ok).toBe(true);
    expect(result.evidence).toContain("[未沙箱");
    const delivery = hostCheck(join(MVP, "examples/check-delivery.ts"));
    const pom = delivery.verify!({
      goal: "pomodoro",
      task: null,
      submissions: [{ artifact: POMODORO, version: "v-fallback" }],
    } as any);
    expect(pom.ok).toBe(true);
    expect(pom.evidence).toContain("[未沙箱");
  } finally {
    if (previous === undefined) delete process.env.NEO_CHECK_SANDBOX;
    else process.env.NEO_CHECK_SANDBOX = previous;
  }
}, 60_000);

// ---------------------------------------------------------------------------
// Online judgement: run-baseline evaluates each live project with
// evaluateOnlineProject, which collects facts from the persisted room state and
// applies the same evaluateBaseline rules as the offline suite.
import { Goals as GoalsClass } from "../src/goals";
import { evaluateOnlineProject, readJournalLines } from "./helpers/baseline";
import { runInProcessGroup } from "../examples/sandbox";

const TIMER_PARAMS: BaselineParams = {
  limit: 165,
  perAgent: 45,
  discussionLimit: 12,
  goalMaxCommands: 200,
  goalMaxDurationMs: 1_800_000,
  leaseMs: 600_000,
  queuePeakCap: 165,
};
const ONLINE_MEMBERS = ["s-pine", "s-reed", "s-lake", "s-mint"];


// Frames are built with the real formatter of the paired Neo checkout (0535b20).
const { formatIncomingFrame } = (await import(
  join(process.env.NEO_SOURCE_DIR ?? join(MVP, "../../neo"), "src/mailbox/inbound.ts")
)) as { formatIncomingFrame: (env: unknown) => string };

function incomingFrame(
  to: string,
  body: string,
  at: number,
  id: string,
  sender: { session: string; name: string } = { session: "board-Board", name: "Board" },
) {
  return formatIncomingFrame({
    v: 1,
    id,
    from: { session: sender.session, name: sender.name, cwd: tmpdir(), mode: "ask" },
    to,
    created_at: new Date(at).toISOString(),
    body,
  });
}

// Session transcripts in the real neo 0535b20 format (SessionFile: version/meta/messages).
// mode: "after" = STATUS call + reply after the terminal notice;
//       "notice-only" = only pushed task/terminal notices, no STATUS call;
//       "before" = STATUS call and reply before the terminal time.
function writeSession(sessions: string, member: string, goal: string, version: string, mode: "after" | "notice-only" | "before") {
  const finishAt = (() => {
    const db = openReadOnlyDatabase(join(sessions, "..", "goals.sqlite"));
    try {
      return db
        .query<{ at: number }, []>("SELECT at FROM goal_commands WHERE command LIKE 'FINISH%' ORDER BY rowid DESC")
        .get()!.at;
    } finally {
      db.close();
    }
  })();
  const frame = (body: string, at: number, id: string) => incomingFrame(member, body, at, id);
  const statusReply = (at: number, req: string) =>
    frame(
      "白板 STATUS " + JSON.stringify({ id: "app", state: "ACCEPTED", submission: { author: "s-lake", version } }) + "\n请求 " + req,
      at,
      "reply-" + req,
    );
  const call = (req: string) => ({
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id: "call_" + req,
        type: "function",
        function: { name: "send_message", arguments: JSON.stringify({ target: "Board", body: "STATUS " + goal + " app", expect_reply: false }) },
      },
    ],
  });
  const delivered = (req: string) => ({
    role: "tool",
    tool_call_id: "call_" + req,
    name: "send_message",
    content: "已投递到 Board，消息 id=" + req + "。发起方：@" + member + "。",
  });
  const terminalNotice = { role: "user", content: frame("Goal " + goal + " SUCCEEDED STATUS " + goal, finishAt + 500, "notice-1") };
  const taskNotice = { role: "user", content: frame("Goal " + goal + " Task app ACCEPTED " + version + " by s-mint. STATUS " + goal + " app", finishAt - 1000, "notice-0") };
  let messages: unknown[];
  if (mode === "after")
    messages = [taskNotice, terminalNotice, call("req-after"), delivered("req-after"), { role: "user", content: statusReply(finishAt + 2000, "req-after") }];
  else if (mode === "before")
    messages = [call("req-before"), delivered("req-before"), { role: "user", content: statusReply(finishAt - 2000, "req-before") }, taskNotice, terminalNotice];
  else messages = [taskNotice, terminalNotice];
  writeFileSync(
    join(sessions, member + ".json"),
    JSON.stringify({
      version: 1,
      meta: { id: member, path: join(sessions, member + ".json"), createdAt: new Date(finishAt - 60000).toISOString(), updatedAt: new Date(finishAt + 3000).toISOString(), model: "fixture", cwd: sessions, turns: 1 },
      messages,
    }),
  );
}

function buildOnlineRoom(options: { operatorFinish?: boolean } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "baseline-online-")));
  const board = new Board(join(dir, "board.sqlite"), "timer");
  const goals = new GoalsClass(join(dir, "goals.sqlite"), {
    ...hostCheck(join(MVP, "examples/check-timer.ts")),
    creators: ["operator"],
    maxCommands: TIMER_PARAMS.goalMaxCommands,
    maxDurationMs: TIMER_PARAMS.goalMaxDurationMs,
    leaseMs: TIMER_PARAMS.leaseMs,
  });
  for (const m of ONLINE_MEMBERS) {
    board.register({ agent: m, read: ["room"], publish: ["room"] });
    board.subscribe({ agent: m, name: "g", all: [{ topic: "room", type: "goal.timer" }] });
  }
  board.register({ agent: "board-Board", read: ["room"], publish: ["room"] });
  let n = 0;
  const cmd = (actor: string, text: string) => goals.command(actor, text, "req-" + ++n);
  cmd("operator", "GOPEN timer objective");
  cmd("s-pine", "TASK timer app 交付命令行番茄钟");
  const token = cmd("s-lake", "CLAIM timer app").match(/token=([\w-]+)/)![1];
  cmd("s-lake", "START timer app " + token);
  const source = readFileSync(join(MVP, "../outputs/Neo自主协作-20261229/timer.py"), "utf8").trimEnd();
  const version = cmd("s-lake", "SUBMIT timer app " + token + " " + source).match(/version=([\w-]+)/)![1];
  cmd("s-mint", "ACCEPT timer app " + version + " ok");
  cmd(options.operatorFinish ? "operator" : "s-mint", "FINISH timer final");
  for (const m of ONLINE_MEMBERS) cmd(m, "STATUS timer app");
  board.publish(
    "board-Board",
    { topic: "room", type: "goal.timer", summary: "Goal timer SUCCEEDED STATUS timer" },
    "notice:1",
    undefined,
    "timer",
  );
  board.dispatch();
  for (const m of ONLINE_MEMBERS) {
    for (;;) {
      const job = board.claim(m);
      if (!job) break;
      board.complete(job);
    }
  }
  board.close();
  goals.close();
  const sessions = join(dir, "sessions");
  mkdirSync(sessions, { recursive: true });
  for (const m of ONLINE_MEMBERS) writeSession(sessions, m, "timer", version, "after");
  const journalPath = join(dir, "events.jsonl");
  const bridgeParams = {
    limit: TIMER_PARAMS.limit,
    perAgent: TIMER_PARAMS.perAgent,
    discussionLimit: TIMER_PARAMS.discussionLimit,
  };
  writeFileSync(
    journalPath,
    JSON.stringify({ at: Date.now(), kind: "bridge.start", project: "timer", initial: true, params: bridgeParams }) + "\n",
  );
  return { dir, journalPath, version };
}

function judgeOnline(room: { dir: string; journalPath: string }, overrides: Partial<BaselineParams> = {}, fingerprints?: [string, string]) {
  const checker = hostCheck(join(MVP, "examples/check-timer.ts"));
  return evaluateOnlineProject("timer", {
    goal: "timer",
    roomDir: room.dir,
    sessionsDir: join(room.dir, "sessions"),
    participants: ONLINE_MEMBERS,
    params: { ...TIMER_PARAMS, ...overrides },
    startedAt: Date.now(),
    endedAt: Date.now(),
    codeFingerprint: fingerprints?.[0] ?? "fp-start",
    codeFingerprintAtEnd: fingerprints?.[1] ?? "fp-start",
    queuePeak: 1,
    journal: readJournalLines(room.journalPath),
    exportDir: join(room.dir, "export"),
    recheck: (artifact, version) => {
      const result = checker.verify!({
        goal: "timer",
        task: null,
        submissions: [{ artifact, version }],
      } as any);
      return result.ok === true && result.evidence.includes(version + " PASS");
    },
  });
}

test("online judgement passes a clean autonomous timer delivery", () => {
  const room = buildOnlineRoom();
  try {
    const result = judgeOnline(room);
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
  } finally {
    rmSync(room.dir, { recursive: true, force: true });
  }
}, 60_000);

test("online judgement fails when the operator signs off the timer (no audit-live exemption)", () => {
  const room = buildOnlineRoom({ operatorFinish: true });
  try {
    const result = judgeOnline(room);
    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => f.code)).toContain("proxy-sign");
    expect(result.facts.result?.actor).toBe("operator");
    expect(result.facts.operatorActions.some((a) => a.op === "FINISH")).toBe(true);
  } finally {
    rmSync(room.dir, { recursive: true, force: true });
  }
}, 60_000);

test("online judgement fails on bridge restart, budget change and code fingerprint change", () => {
  const restarted = buildOnlineRoom();
  try {
    appendFileSync(
      restarted.journalPath,
      JSON.stringify({ at: Date.now(), kind: "bridge.start", project: "timer", initial: false }) + "\n",
    );
    const result = judgeOnline(restarted);
    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => f.code)).toContain("restart-rescue");
  } finally {
    rmSync(restarted.dir, { recursive: true, force: true });
  }

  const budget = buildOnlineRoom();
  try {
    // The persisted policy says 200 commands; a baseline fixed at 150 is a budget change.
    const result = judgeOnline(budget, { goalMaxCommands: 150 });
    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => f.code)).toContain("budget-changed");
  } finally {
    rmSync(budget.dir, { recursive: true, force: true });
  }

  const code = buildOnlineRoom();
  try {
    const result = judgeOnline(code, {}, ["fp-start", "fp-end"]);
    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => f.code)).toContain("code-changed");
  } finally {
    rmSync(code.dir, { recursive: true, force: true });
  }
}, 120_000);

test("unsandboxed fallback kills the whole process group on timeout", async () => {
  if (process.platform === "win32") return;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "baseline-group-")));
  const pidFile = join(dir, "grandchild.pid");
  try {
    const started = Date.now();
    const result = await runInProcessGroup(
      "/bin/sh",
      ["-c", `sleep 300 & echo $! > '${pidFile}'; sleep 300`],
      { timeoutMs: 800 },
    );
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    const grandchild = Number(readFileSync(pidFile, "utf8").trim());
    expect(grandchild).toBeGreaterThan(1);
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(grandchild, 0);
        // A zombie still answers kill(pid, 0); treat it as gone if it is one.
        const stat = existsSync(`/proc/${grandchild}/stat`)
          ? readFileSync(`/proc/${grandchild}/stat`, "utf8")
          : "";
        if (/\) Z /.test(stat)) alive = false;
      } catch {
        alive = false;
      }
      if (alive) await Bun.sleep(100);
    }
    expect(alive).toBe(false);
    if (result.pid) {
      let groupAlive = true;
      try {
        process.kill(-result.pid, 0);
        // Only zombies left in the group means every live member is gone.
        const members = readdirSync("/proc")
          .filter((name) => /^\d+$/.test(name))
          .map((name) => {
            try {
              return readFileSync("/proc/" + name + "/stat", "utf8");
            } catch {
              return "";
            }
          })
          .filter((stat) => {
            const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
            return Number(fields[2]) === result.pid && fields[0] !== "Z";
          });
        groupAlive = members.length > 0;
      } catch {
        groupAlive = false;
      }
      expect(groupAlive).toBe(false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("unsandboxed fallback does not fail a correct delivery whose child leaves a descendant", () => {
  if (process.platform !== "linux") return;
  // A correct phase function is evaluated by node; simulate a descendant that
  // keeps stdout open by checking the group runner directly.
  const started = Date.now();
  return runInProcessGroup("/bin/sh", ["-c", "sleep 60 & echo done"], { timeoutMs: 10_000 }).then((result) => {
    expect(result.stdout.trim()).toBe("done");
    expect(result.status).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(8_000);
  });
}, 30_000);

test("online judgement fails when members only received notices and never re-read STATUS", () => {
  const room = buildOnlineRoom();
  try {
    for (const m of ONLINE_MEMBERS) writeSession(join(room.dir, "sessions"), m, "timer", room.version, "notice-only");
    const result = judgeOnline(room);
    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => f.code)).toContain("terminal-read-missing");
  } finally {
    rmSync(room.dir, { recursive: true, force: true });
  }
}, 60_000);

test("online judgement ignores a STATUS re-read made before the terminal time", () => {
  const room = buildOnlineRoom();
  try {
    for (const m of ONLINE_MEMBERS) writeSession(join(room.dir, "sessions"), m, "timer", room.version, "before");
    const result = judgeOnline(room);
    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => f.code)).toContain("terminal-read-missing");
  } finally {
    rmSync(room.dir, { recursive: true, force: true });
  }
}, 60_000);

test("online judgement ignores STATUS text that only appears inside pushed notices", () => {
  const room = buildOnlineRoom();
  try {
    // A notice quoting a STATUS reply must not count as the member's own re-read.
    for (const m of ONLINE_MEMBERS) {
      writeSession(join(room.dir, "sessions"), m, "timer", room.version, "notice-only");
      const file = join(room.dir, "sessions", m + ".json");
      const session = JSON.parse(readFileSync(file, "utf8"));
      session.messages.push({
        role: "user",
        content: "白板 STATUS " + JSON.stringify({ state: "ACCEPTED", version: room.version }) + " SUCCEEDED",
      });
      writeFileSync(file, JSON.stringify(session));
    }
    const result = judgeOnline(room);
    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => f.code)).toContain("terminal-read-missing");
  } finally {
    rmSync(room.dir, { recursive: true, force: true });
  }
}, 60_000);

type RereadVariant = {
  target?: string;
  sender?: { session: string; name: string };
  payload?: (version: string) => unknown;
};

// Rewrite every member's final re-read using real Neo incoming frames.
function setRereadVariant(room: { dir: string; version: string }, variant: RereadVariant) {
  const db = openReadOnlyDatabase(join(room.dir, "goals.sqlite"));
  const finishAt = db
    .query<{ at: number }, []>("SELECT at FROM goal_commands WHERE command LIKE 'FINISH%' ORDER BY rowid DESC")
    .get()!.at;
  db.close();
  for (const m of ONLINE_MEMBERS) {
    const dir = join(room.dir, "sessions");
    writeSession(dir, m, "timer", room.version, "after");
    const file = join(dir, m + ".json");
    const session = JSON.parse(readFileSync(file, "utf8"));
    const callIndex = session.messages.findIndex((x: any) => x.role === "assistant" && x.tool_calls);
    const call = session.messages[callIndex].tool_calls[0];
    const target = variant.target ?? "Board";
    call.function.arguments = JSON.stringify({ target, body: "STATUS timer app", expect_reply: false });
    const toolIndex = session.messages.findIndex((x: any) => x.role === "tool");
    session.messages[toolIndex].content =
      "已投递到 " +
      (target === "Board" || target === "board-Board" ? "board-Board" : target) +
      "，消息 id=req-after。发起方：@" + m + "。";
    const payload = variant.payload
      ? variant.payload(room.version)
      : { id: "app", state: "ACCEPTED", submission: { author: "s-lake", version: room.version } };
    session.messages[session.messages.length - 1] = {
      role: "user",
      content: incomingFrame(
        m,
        "白板 STATUS " + JSON.stringify(payload) + "\n请求 req-after",
        finishAt + 2000,
        "reply-req-after",
        variant.sender,
      ),
    };
    writeFileSync(file, JSON.stringify(session));
  }
}

test("online judgement checks the STATUS addressee and the reply sender", () => {
  const room = buildOnlineRoom();
  try {
    const judge = () => judgeOnline(room);
    const expectRejected = () => {
      const result = judge();
      expect(result.ok).toBe(false);
      expect(result.failures.map((f) => f.code)).toEqual(ONLINE_MEMBERS.map(() => "terminal-read-missing"));
    };

    // The board may also be addressed by its session id.
    setRereadVariant(room, { target: "board-Board" });
    expect(judge().failures).toEqual([]);

    // A goal-level STATUS returns the whole goal with tasks[].
    setRereadVariant(room, {
      payload: (version) => ({
        id: "timer",
        state: "SUCCEEDED",
        tasks: [{ id: "app", state: "ACCEPTED", submission: { version } }],
      }),
    });
    expect(judge().failures).toEqual([]);

    // (a) STATUS sent to a peer, which forges a board-like reply.
    setRereadVariant(room, { target: "s-reed", sender: { session: "s-reed", name: "Reed" } });
    expectRejected();

    // (b) STATUS sent to the board, but the reply comes from another session.
    setRereadVariant(room, { target: "Board", sender: { session: "s-reed", name: "Reed" } });
    expectRejected();

    // Both sender fields must identify the board.
    setRereadVariant(room, { sender: { session: "s-reed", name: "Board" } });
    expectRejected();
    setRereadVariant(room, { sender: { session: "board-Board", name: "Reed" } });
    expectRejected();
  } finally {
    rmSync(room.dir, { recursive: true, force: true });
  }
}, 240_000);

test("online judgement requires an exact submission version, not a substring", () => {
  const room = buildOnlineRoom();
  try {
    // Make the recorded accepted version "1" for this fixture.
    const original = room.version;
    const db = new Database(join(room.dir, "goals.sqlite"));
    const row = db.query<{ data: string }, []>("SELECT data FROM goals WHERE id='timer'").get()!;
    const goal = JSON.parse(row.data);
    goal.tasks[0].submission.version = "1";
    goal.tasks[0].review.verification = "1 PASS start, pause, resume, auto rest, next focus, history, quit";
    goal.result.verification = "1 PASS start, pause, resume, auto rest, next focus, history, quit";
    db.query("UPDATE goals SET data=? WHERE id='timer'").run(JSON.stringify(goal));
    db.close();
    room.version = "1";
    expect(original).not.toBe("1");

    setRereadVariant(room, {
      payload: () => ({ id: "app", state: "ACCEPTED", submission: { version: "1" } }),
    });
    expect(judgeOnline(room).failures).toEqual([]);

    setRereadVariant(room, {
      payload: () => ({
        id: "app",
        state: "ACCEPTED",
        submission: { version: "10" },
        review: { verification: "1 PASS" },
      }),
    });
    const taskLevel = judgeOnline(room);
    expect(taskLevel.ok).toBe(false);
    expect(taskLevel.failures.map((f) => f.code)).toEqual(ONLINE_MEMBERS.map(() => "terminal-read-missing"));

    setRereadVariant(room, {
      payload: () => ({
        id: "timer",
        state: "SUCCEEDED",
        tasks: [{ id: "app", state: "ACCEPTED", submission: { version: "10" } }],
      }),
    });
    const goalLevel = judgeOnline(room);
    expect(goalLevel.ok).toBe(false);
    expect(goalLevel.failures.map((f) => f.code)).toEqual(ONLINE_MEMBERS.map(() => "terminal-read-missing"));
  } finally {
    rmSync(room.dir, { recursive: true, force: true });
  }
}, 240_000);
