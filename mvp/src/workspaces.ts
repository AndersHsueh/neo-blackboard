import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";

interface Policy {
  project?: string;
  repo: string;
  root: string;
  branch: string;
  suites: Record<string, string[]>;
  timeoutMs?: number;
  approvalMs?: number;
}

interface Request {
  key: string;
  agent: string;
  suite: string;
  sha: string;
  base: string;
  branch: string;
  policy: string;
  expires: number;
  state:
    "pending" | "approved" | "rejected" | "running" | "failed" | "integrated";
  result: string | null;
  evidence: string | null;
}

function name(input: string) {
  if (!input || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(input))
    throw Error("invalid identifier");
  return input;
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function git(cwd: string, args: string[], stdin = "") {
  const p = Bun.spawnSync({
    cmd: [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "--no-replace-objects",
      ...args,
    ],
    cwd,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
    stdin: Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30000,
    killSignal: "SIGKILL",
  });
  if (!p.success)
    throw Error(
      "git " + args[0] + " failed: " + p.stderr.toString().slice(0, 512),
    );
  return p.stdout.toString().trim();
}

// Host configuration and Git metadata are trusted. Detached trees isolate edits,
// not malicious programs. Never read the policy from the submitted checkout.
export class Workspaces {
  private db: Database;
  private p: Policy;
  private digest: string;
  private ref: string;
  constructor(policyPath: string, expectedProject?: string) {
    const p = (this.p = JSON.parse(readFileSync(policyPath, "utf8")) as Policy);
    if (expectedProject !== undefined && expectedProject !== p.project)
      throw Error("workspace policy must match project");
    if (!isAbsolute(p.repo) || !isAbsolute(p.root))
      throw Error("require absolute repo and root");
    p.repo = realpathSync(p.repo);
    if (git(p.repo, ["rev-parse", "--show-toplevel"]) !== p.repo)
      throw Error("require repo root");
    this.ref = "refs/heads/" + name(p.branch);
    git(p.repo, ["check-ref-format", this.ref]);
    for (const ms of [p.timeoutMs, p.approvalMs])
      if (
        ms !== undefined &&
        (!Number.isSafeInteger(ms) || ms <= 0 || ms > 2147483647)
      )
        throw Error("invalid timeout");
    mkdirSync(p.root, { recursive: true, mode: 0o700 });
    p.root = realpathSync(p.root);
    if (p.root === p.repo || p.root.startsWith(p.repo + sep))
      throw Error("workspace root must be outside repo");
    this.digest = hash(JSON.stringify(p));
    this.db = new Database(join(p.root, "approvals.sqlite"), {
      create: true,
      strict: true,
    });
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS approvals(
        key TEXT PRIMARY KEY,agent TEXT NOT NULL,suite TEXT NOT NULL,sha TEXT NOT NULL,
        base TEXT NOT NULL,branch TEXT NOT NULL,policy TEXT NOT NULL,expires INTEGER NOT NULL,
        state TEXT NOT NULL,result TEXT,evidence TEXT
      )`);
  }

  close() {
    this.db.close();
  }
  private head() {
    return git(this.p.repo, ["rev-parse", "--verify", this.ref]);
  }
  private suite(suite: string) {
    const suites = this.p.suites;
    if (!Object.hasOwn(suites, name(suite))) throw Error("suite not allowed");
    const cmd = suites[suite];
    if (
      !Array.isArray(cmd) ||
      !cmd.length ||
      !cmd.every(
        (x) => typeof x === "string" && x.length > 0 && !x.includes("\0"),
      )
    )
      throw Error("invalid verifier");
    return cmd;
  }
  private commit(sha: string) {
    if (
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ||
      git(this.p.repo, ["rev-parse", "--verify", sha + "^{commit}"]) !== sha
    )
      throw Error("require full commit id");
    return sha;
  }
  private dir(agent: string) {
    return join(this.p.root, "agent-" + name(agent));
  }
  create(agent: string) {
    const path = this.dir(agent);
    const base = this.head();
    git(this.p.repo, ["worktree", "add", "--detach", path, base]);
    return { agent, path, base };
  }
  snapshot(agent: string) {
    const dir = this.dir(agent);
    if (
      realpathSync(dir) !== dir ||
      git(dir, ["rev-parse", "--show-toplevel"]) !== dir ||
      git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]) !==
        git(this.p.repo, [
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ])
    )
      throw Error("invalid agent worktree");
    if (git(dir, ["status", "--porcelain", "--untracked-files=normal"]))
      throw Error("commit changes before snapshot");
    const sha = this.commit(git(dir, ["rev-parse", "HEAD"]));
    git(this.p.repo, ["update-ref", this.pin(agent, sha), sha]);
    return { agent, sha };
  }
  private pin(agent: string, sha: string) {
    return (
      "refs/neo/artifacts/" + hash(this.p.root + "\0" + name(agent)) + "/" + sha
    );
  }
  private requireHead(suite: string, sha: string) {
    if (
      this.head() !== sha ||
      !this.db
        .query(
          "SELECT 1 FROM approvals WHERE policy=? AND suite=? AND result=? AND state='integrated'",
        )
        .get(this.digest, suite, sha)
    )
      throw Error("expect current approved integrated version");
  }
  verify(
    suite: string,
    sha: string,
    requireIntegrated = false,
    submissions: { artifact: string }[] = [],
  ) {
    const cmd = this.suite(suite);
    this.commit(sha);
    if (requireIntegrated) {
      this.requireHead(suite, sha);
      for (const submission of submissions)
        git(this.p.repo, [
          "merge-base",
          "--is-ancestor",
          this.commit(submission.artifact),
          sha,
        ]);
    }
    const path = join(this.p.root, "check-" + randomUUID());
    git(this.p.repo, ["worktree", "add", "--detach", path, sha]);
    try {
      const proc = Bun.spawnSync({
        cmd,
        cwd: path,
        env: { PATH: process.env.PATH },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        timeout: this.p.timeoutMs ?? 60000,
        killSignal: "SIGKILL",
      });
      if (requireIntegrated) this.requireHead(suite, sha);
      const evidence = JSON.stringify({
        suite,
        sha,
        policy: this.digest,
        exit: proc.exitCode,
        signal: proc.signalCode,
        at: Date.now(),
      });
      return { ok: proc.success, evidence };
    } finally {
      git(this.p.repo, ["worktree", "remove", "--force", path]);
    }
  }
  pending(project: string, now = Date.now()) {
    if (!project || project !== this.p.project)
      throw Error("workspace policy must match project");
    return this.db
      .query<
        Pick<
          Request,
          "key" | "agent" | "suite" | "sha" | "base" | "branch" | "expires"
        >,
        [string, number]
      >(
        "SELECT key,agent,suite,sha,base,branch,expires FROM approvals WHERE policy=? AND state='pending' AND expires>? ORDER BY expires,key",
      )
      .all(this.digest, now);
  }
  list() {
    return this.db
      .query<Request, []>("SELECT * FROM approvals ORDER BY rowid")
      .all();
  }
  private get(key: string) {
    return this.db
      .query<Request, [string]>("SELECT * FROM approvals WHERE key=?")
      .get(name(key));
  }
  request(key: string, agent: string, suite: string, sha: string) {
    this.suite(suite);
    this.commit(sha);
    if (
      git(this.p.repo, ["rev-parse", "--verify", this.pin(agent, sha)]) !== sha
    )
      throw Error("missing artifact");
    this.db.run(
      "INSERT INTO approvals(key,agent,suite,sha,base,branch,policy,expires,state) VALUES(?,?,?,?,?,?,?,?,'pending') ON CONFLICT(key) DO NOTHING",
      [
        name(key),
        agent,
        suite,
        sha,
        this.head(),
        this.p.branch,
        this.digest,
        Date.now() + (this.p.approvalMs ?? 3600000),
      ],
    );
    const r = this.get(key)!;
    if (
      r.agent !== agent ||
      r.sha !== sha ||
      r.suite !== suite ||
      r.policy !== this.digest
    )
      throw Error("idempotency key already used");
    return r;
  }
  decide(key: string, approve: boolean) {
    const state = approve ? "approved" : "rejected";
    const r = this.get(key);
    if (!r || r.policy !== this.digest)
      throw Error("unknown request or changed policy");
    if (r.state === state) return r;
    if (
      this.db.run(
        "UPDATE approvals SET state=? WHERE key=? AND state='pending' AND expires>?",
        [state, key, Date.now()],
      ).changes !== 1
    )
      throw Error("request expired or decided");
    return this.get(key)!;
  }

  // Compute the exact integrated tree without touching the user's checked-out branch.
  private merge(r: Request) {
    const tree = git(this.p.repo, [
      "merge-tree",
      "--write-tree",
      r.base,
      r.sha,
    ]).split("\n")[0];
    return git(this.p.repo, [
      "-c",
      "user.name=Neo Board",
      "-c",
      "user.email=board@local.invalid",
      "commit-tree",
      tree,
      "-p",
      r.base,
      "-p",
      r.sha,
      "-m",
      "Integrate " + r.key,
    ]);
  }
  integrate(key: string) {
    const r = this.get(key);
    if (!r || r.policy !== this.digest)
      throw Error("unknown request or changed policy");
    if (r.state === "integrated") return r;
    const receipt = "refs/neo/integrated/" + hash(this.p.root + "\0" + key);
    if (r.state === "running") {
      // Recovery only. Never repeat effects in the ambiguous crash window.
      const confirmed = git(this.p.repo, [
        "for-each-ref",
        "--format=%(objectname)",
        receipt,
      ]);
      if (!r.result || confirmed !== r.result)
        throw Error("in progress or interrupted; inspect before retry");
      this.db.run(
        "UPDATE approvals SET state='integrated' WHERE key=? AND state='running'",
        [key],
      );
      return this.get(key)!;
    }
    if (
      this.db.run(
        "UPDATE approvals SET state='running' WHERE key=? AND state='approved' AND expires>?",
        [key, Date.now()],
      ).changes !== 1
    )
      throw Error("approval required or expired");
    try {
      if (this.head() !== r.base) throw Error("base changed");
      const result = this.merge(r);
      const { ok, evidence } = this.verify(r.suite, result);
      this.db.run("UPDATE approvals SET result=?,evidence=? WHERE key=?", [
        result,
        evidence,
        key,
      ]);
      if (!ok) throw Error("integrated verification failed");
      if (Date.now() >= r.expires) throw Error("approval expired");
      if (
        git(this.p.repo, ["worktree", "list", "--porcelain"])
          .split("\n")
          .includes("branch " + this.ref)
      )
        throw Error("integration branch checked out");
      // Both refs or neither. The old SHA fences concurrent integrations.
      git(
        this.p.repo,
        ["update-ref", "--stdin"],
        "update " +
          this.ref +
          " " +
          result +
          " " +
          r.base +
          "\ncreate " +
          receipt +
          " " +
          result +
          "\n",
      );
    } catch (e) {
      const confirmed = git(this.p.repo, [
        "for-each-ref",
        "--format=%(objectname)",
        receipt,
      ]);
      if (!confirmed)
        this.db.run(
          "UPDATE approvals SET state='failed',evidence=coalesce(evidence,'') || ? WHERE key=? AND state='running'",
          [" " + String(e), key],
        );
      throw e;
    }
    this.db.run(
      "UPDATE approvals SET state='integrated' WHERE key=? AND state='running'",
      [key],
    );
    return this.get(key)!;
  }
}

export function verify(
  policyPath: string,
  suite: string,
  sha: string,
  requireIntegrated = false,
  submissions: { artifact: string }[] = [],
): { ok: boolean; evidence: string } {
  let ws: Workspaces | undefined;
  try {
    ws = new Workspaces(policyPath);
    return ws.verify(suite, sha, requireIntegrated, submissions);
  } catch (e) {
    return { ok: false, evidence: String(e).slice(0, 512) };
  } finally {
    ws?.close();
  }
}
