import { Database } from "bun:sqlite";
import { test, expect, afterEach } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { Goals, type GoalOptions } from "../src/goals";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
function setup(options: GoalOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "goals-"));
  const path = join(root, "state.db");
  let clock = 1000;
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  function open() {
    const g = new Goals(path, { ...options, now: () => clock });
    cleanups.push(() => g.close());
    return g;
  }
  const g = open();
  let i = 0;
  function cmd(actor: string, text: string) {
    return g.command(actor, text, "r" + ++i);
  }
  function submit(artifact: string) {
    const token = cmd("dev", "CLAIM g t").split("=")[1];
    cmd("dev", "START g t " + token);
    return cmd("dev", "SUBMIT g t " + token + " " + artifact).split("=")[1];
  }
  cmd("user", "GOPEN g objective\ncriteria");
  cmd("dev", "TASK g t build");
  return { path, g, cmd, submit, open, advance: (ms: number) => (clock += ms) };
}

test("goal and task lifecycle requires independent, version-bound acceptance", () => {
  const { g, cmd, submit, open } = setup();
  expect(() => cmd("qa", "FINISH g premature")).toThrow("unaccepted");
  const old = submit("draft");
  expect(() => cmd("dev", "ACCEPT g t " + old + " looks-good")).toThrow("self review");
  cmd("qa", "REJECT g t " + old + " incomplete");
  const next = submit("corrected");
  expect(() => cmd("qa", "ACCEPT g t " + old + " stale")).toThrow("stale");
  cmd("qa", "ACCEPT g t " + next + " inspected");
  expect(() => cmd("dev", "FINISH g merged")).toThrow("self verification");
  expect(g.active("g")).toBe(true);
  expect(cmd("qa", "FINISH g merged")).toContain("SUCCEEDED");
  expect(() => cmd("dev", "TASK g t2 more")).toThrow("inactive");
  g.close();
  const recovered = open();
  expect(recovered.active("g")).toBe(false);
  expect(recovered.tick()).toEqual(["Goal g SUCCEEDED STATUS g"]);
  expect(recovered.tick()).toEqual([]);
  expect(JSON.parse(recovered.status("g")).tasks[0].review.actor).toBe("qa");
});

test("claim is atomic; lease fencing and replay survive a restart", () => {
  const { g, cmd, open, advance } = setup({ leaseMs: 10 });
  const retry = open();
  const claim = g.command("dev", "CLAIM g t", "once");
  const token = claim.split("=")[1];
  expect(retry.command("dev", "CLAIM g t", "once")).toBe(claim);
  expect(() => retry.command("dev", "RENEW g t " + token, "once")).toThrow("conflict");
  expect(() => retry.command("other", "CLAIM g t", "once")).toThrow("unavailable");
  expect(g.status("g")).not.toContain(token);
  expect(() => cmd("other", "START g t " + token)).toThrow("lease");
  expect(() => cmd("dev", "SUBMIT g t " + token + " early")).toThrow("START");
  cmd("dev", "START g t " + token);
  advance(9);
  cmd("dev", "RENEW g t " + token);
  advance(9);
  expect(retry.tick()).toEqual([]);
  advance(1);
  expect(retry.tick().join("")).toContain("lease expired");
  const next = cmd("other", "CLAIM g t").split("=")[1];
  expect(() => cmd("dev", "SUBMIT g t " + token + " stale")).toThrow("lease");
  cmd("other", "RELEASE g t " + next);
  expect(JSON.parse(g.status("g")).tasks[0].state).toBe("OPEN");
});

test("policy, no-progress alerts and budgets survive restart; reads do not count as progress", () => {
  const { path, g, cmd, advance, open } = setup({
    creators: ["user"],
    idleMs: 5,
    maxDurationMs: 10,
  });
  expect(() => new Goals(path)).toThrow("policy mismatch");
  expect(() => cmd("dev", "GOPEN h more")).toThrow("creator denied");
  expect(() => cmd("dev", "CANCEL g because")).toThrow("creator only");
  advance(5);
  cmd("dev", "STATUS g");
  expect(g.tick().join("")).toContain("STALLED");
  expect(g.tick()).toEqual([]);
  advance(5);
  const retry = open();
  expect(retry.active("g")).toBe(false);
  expect(() => cmd("dev", "CLAIM g t")).toThrow("inactive");
  expect(retry.tick().join("")).toContain("BUDGET_EXHAUSTED deadline");
  const b = setup({ maxCommands: 3 });
  expect(b.cmd("dev", "CLAIM g t")).toContain("BUDGET_EXHAUSTED");
  expect(b.open().tick().join("")).toContain("BUDGET_EXHAUSTED commands");
});

test("host verifies submitted and integrated artifacts independently; replay skips checks", () => {
  const checks: string[] = [];
  const { g, cmd, submit } = setup({
    reviewers: ["qa"],
    verify: ({ task, artifact, submissions }) => {
      expect(submissions.map((s) => s.task + " " + s.artifact)).toEqual([
        "t " + (task ? artifact : "good"),
      ]);
      checks.push((task ?? "integrated") + " " + artifact);
      return { ok: artifact === "good", evidence: "verification " + artifact };
    },
  });
  const bad = submit("bad");
  expect(() => cmd("outsider", "ACCEPT g t " + bad + " trust")).toThrow("reviewer denied");
  expect(cmd("qa", "ACCEPT g t " + bad + " trust")).toContain("REJECTED");
  const good = submit("good");
  const request = "ACCEPT g t " + good + " evidence";
  expect(g.command("qa", request, "verify")).toContain("ACCEPTED");
  expect(g.command("qa", request, "verify")).toContain("ACCEPTED");
  expect(cmd("qa", "FINISH g bad")).toContain("verification failed");
  expect(g.active("g")).toBe(true);
  expect(cmd("qa", "FINISH g good")).toContain("SUCCEEDED");
  expect(checks).toEqual(["t bad", "t good", "integrated bad", "integrated good"]);
  expect(JSON.parse(g.status("g")).result.verification).toBe("verification good");
});

test("verifier holds no database writer lock and cannot commit against stale state", () => {
  let peer: Goals;
  const { g, submit, cmd, open } = setup({
    verify: () => {
      peer.command("user", "CANCEL g stop", "concurrent");
      return { ok: true, evidence: "passed" };
    },
  });
  peer = open();
  const version = submit("correct");
  expect(() => cmd("qa", "ACCEPT g t " + version + " evidence")).toThrow("stale verification");
  expect(g.tick().join("")).toContain("CANCELLED");
});
test("explicit blocking releases the lease, needs authorization to resume and preserves deadline", () => {
  const { cmd, g, advance } = setup({ maxDurationMs: 100 });
  const lease = cmd("dev", "CLAIM g t").split("=")[1];
  expect(() => cmd("qa", "BLOCK g stop")).toThrow("creator or lease holder");
  cmd("dev", "BLOCK g missing docs");
  expect(g.active("g")).toBe(false);
  expect(() => cmd("other", "RESUME g now")).toThrow("resume denied");
  cmd("dev", "RESUME g docs found");
  expect(() => cmd("dev", "START g t " + lease)).toThrow("expired");
  cmd("user", "BLOCK g pause");
  advance(100);
  expect(g.tick().at(-1)).toContain("BUDGET_EXHAUSTED");
  const b = setup();
  expect(() => b.cmd("dev", "FAIL g error")).toThrow("creator only");
  b.cmd("user", "FAIL g error");
  expect(b.g.tick()).toEqual(["Goal g FAILED STATUS g"]);
});

test("goal topics are subscribable, verifier policy stays pinned and large submissions are individually readable", () => {
  const { cmd, path, submit } = setup({
    verify: () => ({ ok: true, evidence: "checked" }),
    fingerprint: "suite-v1",
  });
  expect(
    () =>
      new Goals(path, {
        verify: () => ({ ok: true, evidence: "unchecked" }),
        fingerprint: "suite-v2",
      }),
  ).toThrow("policy mismatch");
  expect(() => cmd("user", "GOPEN " + "a".repeat(56) + " too long")).toThrow("invalid goal id");
  const artifact = "a".repeat(11000);
  const version = submit(artifact);
  cmd("dev", "TASK g other " + "b".repeat(5000));
  expect(JSON.parse(cmd("qa", "STATUS g")).details).toContain("STATUS g");
  expect(JSON.parse(cmd("qa", "STATUS g t")).submission).toEqual({
    author: "dev",
    version,
    artifact,
  });
});
test("operator inspection is read-only and cannot expose a claim token", () => {
  const { cmd, path, g } = setup({ creators: ["user"] });
  const token = cmd("dev", "CLAIM g t").split("=")[1];
  expect(Goals.inspect(path, "g")).toBe(g.status("g"));
  expect(Goals.inspect(path, "g")).not.toContain(token);
  expect(Goals.inspect(path)).toBe(g.status());
  expect(() => Goals.inspect(path + ".missing")).toThrow();
});

test("notice persistence upgrades a populated queue, preserves order and never reuses delivery IDs", () => {
  const { g, path, open, advance } = setup({ idleMs: 10 });
  g.close();
  const db = new Database(path);
  db.exec(
    "DROP TABLE goal_notices; CREATE TABLE goal_notices(id INTEGER PRIMARY KEY,body TEXT); INSERT INTO goal_notices(body) VALUES ('Goal g legacy')",
  );
  db.close();
  const old = open();
  const first = old.pendingNotices();
  expect(first[0].body).toBe("Goal g legacy");
  expect(first[0].goal).toBe("g");
  const next = open();
  expect(next.pendingNotices()).toEqual(first);
  next.ackNotice(first[0].id);
  advance(10);
  const second = next.pendingNotices();
  expect(second[0].id).not.toEqual(first[0].id);
  old.ackNotice(first[0].id);
  expect(old.pendingNotices()).toEqual(second);
  next.ackNotice(second[0].id);
  expect(old.pendingNotices()).toEqual([]);
});

test("rejection lineage is queryable without lease tokens after the next delivery", () => {
  const { submit, cmd, open } = setup();
  const first = submit("initial text\nline two");
  cmd("qa", "REJECT g t " + first + " incorrect boundary");
  const next = submit("corrected");
  cmd("qa", "ACCEPT g t " + next + " checked");
  const db = open();
  const list = JSON.parse(db.command("qa", "HISTORY g t", "history"));
  expect(list.map((r: { state: string }) => r.state)).toEqual(["REJECTED", "ACCEPTED"]);
  const data = JSON.parse(cmd("qa", "HISTORY g t " + first));
  expect(data.review.evidence).toBe("incorrect boundary");
  expect(data.artifact).toBe("initial text\nline two");
  expect(data.token).toBeUndefined();
  expect(() => cmd("qa", "HISTORY g t missing")).toThrow("unknown submission");
});
test("task outbox is committed once per change, persists until acknowledged and hides private content", () => {
  const { g, submit, open } = setup();
  const version = submit("private artifact");
  const request = "ACCEPT g t " + version + " checked";
  g.command("qa", request, "same");
  const db = open();
  db.command("qa", request, "same");
  const list = db.pendingNotices();
  expect(list.map((n) => n.kind)).toEqual(["change", "change", "change"]);
  expect(list[1].body).toContain("SUBMITTED");
  expect(list[1].body).not.toContain("private artifact");
  expect(list[2].body).toContain("ACCEPTED");
  for (const n of list) db.ackNotice(n.id);
  expect(g.pendingNotices()).toEqual([]);
});

test("repeated rejections raise a single escalation without blocking the team or publishing evidence", () => {
  const { g, cmd, submit } = setup();
  for (let i = 0; i < 4; i++) {
    const v = submit("private source");
    cmd("qa", "REJECT g t " + v + " private review");
  }
  const notices = g.pendingNotices();
  expect(notices.filter((n) => n.kind === "alert")).toHaveLength(1);
  expect(JSON.stringify(notices)).not.toContain("private");
  expect(g.active("g")).toBe(true);
  cmd("user", "CANCEL g private instructions");
  expect(JSON.stringify(g.pendingNotices())).not.toContain("private");
});
test("integration failure alerts are bounded and redact host verification output", () => {
  const { g, cmd, submit } = setup({
    verify: ({ task }) => ({ ok: !!task, evidence: "private verifier output" }),
  });
  const version = submit("source");
  cmd("qa", "ACCEPT g t " + version + " verified");
  for (let i = 0; i < 4; i++) cmd("qa", "FINISH g sensitive");
  const alerts = g.tick();
  expect(alerts).toHaveLength(2);
  expect(alerts.at(-1)).toContain("failed x3");
  expect(JSON.stringify(alerts)).not.toContain("private");
});
