import { afterEach, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Workspaces, verify } from "../src/workspaces";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
function git(cwd: string, ...args: string[]) {
  const p = Bun.spawnSync({
    cmd: [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Tester",
      "-c",
      "user.email=test@local.invalid",
      ...args,
    ],
    cwd,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (!p.success) throw Error(p.stderr.toString());
  return p.stdout.toString().trim();
}
function commit(path: string, file: string, content = "ok") {
  writeFileSync(join(path, file), content);
  git(path, "add", file);
  git(path, "commit", "-m", file);
  return git(path, "rev-parse", "HEAD");
}
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-integration-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-b", "main", "repo");
  const repo = join(dir, "repo"),
    root = join(dir, "workspaces");
  const base = commit(repo, "initial");
  git(repo, "branch", "integrate");
  const config = join(dir, "policy.json");
  const policy = {
    repo,
    root,
    branch: "integrate",
    suites: {
      unit: [
        process.execPath,
        "-e",
        "process.exit(await Bun.file('timer').text() === 'ok' ? 0 : 1)",
      ],
    },
  };
  writeFileSync(config, JSON.stringify(policy));
  function open() {
    const ws = new Workspaces(config);
    cleanup.push(() => ws.close());
    return ws;
  }
  const ws = open();
  return { repo, root, base, policy, config, ws, open };
}

test("two isolated worktrees, clean snapshots, exact commit verification, durable approval and one integration", () => {
  const { repo, root, config, ws, open, base } = fixture();
  const a = ws.create("author"),
    b = ws.create("review");
  const sha = commit(a.path, "timer");
  expect(existsSync(join(b.path, "timer"))).toBe(false);
  expect(existsSync(join(repo, "timer"))).toBe(false);
  expect(ws.snapshot("author").sha).toBe(sha);
  writeFileSync(join(a.path, "timer"), "bad");
  expect(() => ws.snapshot("author")).toThrow("commit changes");
  expect(verify(config, "unit", sha).ok).toBe(true);
  expect(verify(config, "unit", "HEAD").ok).toBe(false);
  expect(verify(config, "unit", base).ok).toBe(false);
  expect(verify(config, "__proto__", sha).ok).toBe(false);
  expect(() => ws.create("../bad")).toThrow();
  expect(() => ws.request("x", "review", "unit", sha)).toThrow();
  const r = ws.request("x", "author", "unit", sha);
  expect(ws.request("x", "author", "unit", sha)).toEqual(r);
  expect(() => ws.integrate("x")).toThrow("approval");
  const other = open();
  expect(other.list()).toEqual([r]);
  other.decide("x", true);
  const result = ws.integrate("x");
  expect(result.state).toBe("integrated");
  expect(git(repo, "rev-parse", "integrate")).toBe(result.result!);
  expect(git(repo, "rev-parse", "HEAD")).toBe(base);
  expect(JSON.parse(result.evidence!).sha).toBe(result.result);
  expect(other.integrate("x")).toEqual(result);
  expect(verify(config, "unit", sha, true).ok).toBe(false);
  expect(
    verify(config, "unit", result.result!, true, [{ artifact: sha }]).ok,
  ).toBe(true);
  const missing = commit(b.path, "still-unmerged");
  expect(
    verify(config, "unit", result.result!, true, [
      { artifact: sha },
      { artifact: missing },
    ]).ok,
  ).toBe(false);
  const db = new Database(join(root, "approvals.sqlite"));
  db.run("UPDATE approvals SET state='running'");
  db.close();
  expect(other.integrate("x")).toEqual(result);
  expect(git(repo, "rev-list", "--count", "integrate")).toBe("3");
});

test("failed independent verification, refusal and stale approval leave branch untouched", () => {
  const { repo, ws, base } = fixture();
  const a = ws.create("author");
  const sha = commit(a.path, "timer", "broken");
  ws.snapshot("author");
  for (const key of ["bad", "refused", "outdated"]) {
    ws.request(key, "author", "unit", sha);
    ws.decide(key, key !== "refused");
  }
  expect(() => ws.integrate("bad")).toThrow("verification failed");
  expect(ws.list()[0].state).toBe("failed");
  expect(() => ws.integrate("refused")).toThrow("approval");
  expect(git(repo, "rev-parse", "integrate")).toBe(base);
  const newer = commit(repo, "other");
  git(repo, "update-ref", "refs/heads/integrate", newer, base);
  expect(() => ws.integrate("outdated")).toThrow("base changed");
  expect(git(repo, "rev-parse", "integrate")).toBe(newer);
});

test("approvals cannot cross policy versions, idempotency key payloads or a checked-out target", () => {
  const { repo, ws, policy, config, open, base } = fixture();
  const a = ws.create("author");
  const sha = commit(a.path, "timer");
  ws.snapshot("author");
  ws.request("key", "author", "unit", sha);
  ws.decide("key", true);
  const changed = commit(a.path, "other");
  ws.snapshot("author");
  expect(() => ws.request("key", "author", "unit", changed)).toThrow(
    "already used",
  );
  writeFileSync(config, JSON.stringify({ ...policy, timeoutMs: 1000 }));
  expect(() => open().integrate("key")).toThrow("changed policy");
  writeFileSync(config, JSON.stringify(policy));
  git(repo, "switch", "integrate");
  expect(() => ws.integrate("key")).toThrow("checked out");
  expect(git(repo, "rev-parse", "integrate")).toBe(base);
});
