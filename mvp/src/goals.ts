import { openReadOnlyDatabase } from "./sqlite-readonly";
import { Database } from "bun:sqlite";
import { name } from "./contracts";
import { ContractError, type Capability, type ContractsV2 } from "./contracts-v2";

export const goalProtocol = [
  "GOPEN 目标ID 目标及验收标准；TASK 目标ID 任务ID 工作内容；STATUS [目标ID [任务ID]]。HISTORY 目标ID 任务ID [version] 查询历史交付。",
  "CLAIM 目标ID 任务ID 返回私有 token，START/RENEW/RELEASE 目标ID 任务ID token。",
  "SUBMIT 目标ID 任务ID token 产物版本或正文，返回 version。",
  "其他人 ACCEPT/REJECT 目标ID 任务ID version 验收依据。被打回后重新 CLAIM。",
  "全部任务通过后由未提交产物的验收者 FINISH 目标ID 集成版本或证据。创建者 CANCEL/FAIL 目标ID 原因。",
  "创建者或持约人 BLOCK 目标ID 原因（释放租约），创建者或报告人 RESUME 目标ID 原因。",
].join("");
const verbs =
  /^(GOPEN|TASK|STATUS|HISTORY|CLAIM|START|RENEW|RELEASE|SUBMIT|ACCEPT|REJECT|FINISH|CANCEL|FAIL|BLOCK|RESUME)(?:\s|$)/i;
export function isGoalCommand(text: string) {
  return verbs.test(text.trim());
}

export interface GoalContractBinding {
  ledger: ContractsV2;
  project: string;
  org: string;
}

export type GoalOptions = {
  contracts?: GoalContractBinding;
  creators?: string[];
  reviewers?: string[];
  fingerprint?: string;
  // A trusted *read-only* predicate on a version, never a shell command from a message.
  verify?: (input: {
    goal: string;
    task: string | null;
    actor: string;
    artifact: string;
    submissions: { task: string; version: string; artifact: string }[];
  }) => {
    ok: boolean;
    evidence: string;
  };
  leaseMs?: number;
  maxDurationMs?: number;
  maxCommands?: number;
  idleMs?: number;
  busyTimeoutMs?: number;
  now?: () => number;
};

type GoalNotice = { kind: "alert" | "change"; id: string; goal: string; body: string };

type Task = {
  id: string;
  description: string;
  rejections?: number;
  state: "OPEN" | "CLAIMED" | "WORKING" | "SUBMITTED" | "ACCEPTED" | "REJECTED";
  lease?: {
    owner: string;
    token: string;
    expires: number;
    action?: string;
    attemptId?: string;
    contractToken?: string;
    role?: string;
    generation?: number;
  };
  submission?: {
    author: string;
    version: string;
    artifact: string;
    contractVersion?: number;
    action?: string;
    attemptId?: string;
    role?: string;
    generation?: number;
  };
  review?: { actor: string; evidence: string; verification?: string };
};
type Goal = {
  id: string;
  creator: string;
  objective: string;
  integrationFailures?: number;
  state: "ACTIVE" | "SUCCEEDED" | "BUDGET_EXHAUSTED" | "CANCELLED" | "FAILED" | "BLOCKED";
  block?: { actor: string; reason: string };
  tasks: Task[];
  commands: number;
  progressAt: number;
  warned: boolean;
  deadline: number;
  result?: { actor: string; evidence: string; verification?: string };
};
const defaults = { leaseMs: 600_000, maxDurationMs: 3_600_000, maxCommands: 200, idleMs: 900_000 };
function required(value: string) {
  if (!value) throw Error("missing argument");
  return value;
}

function parse(text: string) {
  // Preserve multiline payloads, including spaces inside an artifact.
  function pop() {
    const word = text.match(/^\S+/)?.[0] ?? "";
    text = text.slice(word.length).trimStart();
    return word;
  }
  if (!isGoalCommand(text) || text.length > 12000 || text.includes("\0"))
    throw Error("invalid goal command");
  const op = pop().toUpperCase();
  const goal = pop();
  if (op === "HISTORY") {
    const task = name(pop());
    return { op, goal: name(goal), task, key: text ? name(text) : "", body: "" };
  }
  if (op === "STATUS") {
    const t = pop();
    if (text) throw Error("STATUS [goal [task]]");
    return { op, goal: goal ? name(goal) : "", task: t ? name(t) : "", key: "", body: "" };
  }
  if (!/^[\p{L}\p{N}_.:/-]{1,55}$/u.test(goal)) throw Error("invalid goal id");
  const task = ["GOPEN", "CANCEL", "FINISH", "BLOCK", "RESUME", "FAIL"].includes(op)
    ? ""
    : name(pop());
  const key = ["START", "RENEW", "RELEASE", "SUBMIT", "ACCEPT", "REJECT"].includes(op)
    ? name(pop())
    : "";
  if (["CLAIM", "START", "RENEW", "RELEASE"].includes(op)) {
    if (text) throw Error("unexpected argument");
  } else required(text);
  return { op, goal, task, key, body: text };
}

// Each room/project owns its own SQLite file. One small goal snapshot per row;
// the append-only command journal retains older artifact versions and reviews.
export class Goals {
  private db: Database;
  private config: typeof defaults;
  private clock: () => number;

  constructor(
    path: string,
    private options: GoalOptions = {},
  ) {
    this.options = {
      ...options,
      creators: options.creators?.slice(),
      reviewers: options.reviewers?.slice(),
    };
    this.clock = options.now ?? Date.now;
    this.config = { ...defaults };
    for (const k of Object.keys(defaults) as (keyof typeof defaults)[]) {
      const n = options[k] ?? defaults[k];
      if (!Number.isSafeInteger(n) || n < 1) throw Error("invalid goal policy: " + k);
      this.config[k] = n;
    }
    if (this.options.contracts !== undefined) this.options.contracts.ledger.requireSchema();
    const busyTimeout = options.busyTimeoutMs ?? 5000;
    if (!Number.isSafeInteger(busyTimeout) || busyTimeout < 0) throw Error("invalid goal policy: busyTimeoutMs");
    this.db = new Database(path, { strict: true, create: true });
    try {
      this.db.exec(
        "PRAGMA busy_timeout=" + busyTimeout + "; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;\n" + `
        CREATE TABLE IF NOT EXISTS goals(id TEXT PRIMARY KEY, state TEXT, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS goal_commands(
          actor TEXT, request TEXT, command TEXT, result TEXT, at INTEGER, PRIMARY KEY(actor,request));
        CREATE TABLE IF NOT EXISTS goal_notices(id INTEGER PRIMARY KEY, body TEXT);
        CREATE TABLE IF NOT EXISTS goal_policy(id INTEGER PRIMARY KEY, value TEXT);
      `);
      // The original integer queue used rowid allocation. Draining it can
      // recycle 1, so never use the row number for cross-database deduplication.
      this.db
        .transaction(() => {
          const columns = this.db
            .query<{ name: string }, []>("PRAGMA table_info(goal_notices)")
            .all();
          if (!columns.some((c) => c.name === "kind"))
            this.db.exec("ALTER TABLE goal_notices ADD COLUMN kind TEXT NOT NULL DEFAULT 'alert'");
          if (!columns.some((c) => c.name === "notice_id")) {
            this.db.exec(
              "ALTER TABLE goal_notices ADD COLUMN notice_id TEXT; ALTER TABLE goal_notices ADD COLUMN goal TEXT;",
            );
            const rows = this.db
              .query<{ id: number; body: string }, []>("SELECT id,body FROM goal_notices")
              .all();
            for (const row of rows)
              this.db
                .query("UPDATE goal_notices SET notice_id=?,goal=? WHERE id=?")
                .run(crypto.randomUUID(), row.body.split(" ")[1], row.id);
            this.db.exec("CREATE UNIQUE INDEX goal_notice_identity ON goal_notices(notice_id)");
          }
        })
        .immediate();
      // A restart cannot accidentally lift a verification or budget requirement.
      const policy = JSON.stringify({
        ...this.config,
        creators: options.creators,
        reviewers: options.reviewers,
        verify: !!options.verify,
        fingerprint: options.fingerprint,
      });
      this.db.query("INSERT OR IGNORE INTO goal_policy VALUES (1,?)").run(policy);
      if (!this.db.query("SELECT 1 FROM goal_policy WHERE id=1 AND value=?").get(policy))
        throw Error("goal policy mismatch");
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  /** Trusted host metadata used to reconnect a separate schedule host to this goal store. */
  reviewBinding() {
    const contracts = this.options.contracts;
    return {
      path: this.db.filename,
      contractOrg: contracts ? contracts.org : null,
      contractProject: contracts ? contracts.project : null,
    };
  }
  /** Whether this goal store was configured to use contracts. */
  get usesContracts() {
    return this.options.contracts !== undefined;
  }
  close() {
    this.db.close();
  }

  private read(id: string): Goal | undefined {
    const row = this.db
      .query<{ data: string }, [string]>("SELECT data FROM goals WHERE id=?")
      .get(id);
    return row ? JSON.parse(row.data) : undefined;
  }
  private save(g: Goal) {
    this.db
      .query("INSERT OR REPLACE INTO goals VALUES (?,?,?)")
      .run(g.id, g.state, JSON.stringify(g));
  }
  private notify(goal: string, body: string, kind: GoalNotice["kind"] = "alert") {
    this.db
      .query("INSERT INTO goal_notices(notice_id,goal,body,kind) VALUES (?,?,?,?)")
      .run(crypto.randomUUID(), goal, body, kind);
  }
  private end(g: Goal, state: Exclude<Goal["state"], "ACTIVE">, reason: string) {
    g.state = state;
    for (const t of g.tasks)
      if (t.lease) {
        delete t.lease;
        t.state = "OPEN";
      }
    // Do not echo artifact text or command payloads to every member.
    const detail = state === "BUDGET_EXHAUSTED" ? reason : "STATUS " + g.id;
    this.notify(g.id, `Goal ${g.id} ${state} ${detail}`);
  }
  private supervise(g: Goal, now: number) {
    if (g.state !== "ACTIVE" && g.state !== "BLOCKED") return;
    if (now >= g.deadline || g.commands >= this.config.maxCommands) {
      this.end(g, "BUDGET_EXHAUSTED", now >= g.deadline ? "deadline" : "commands");
      this.save(g);
      return;
    }
    if (g.state === "BLOCKED") return;
    let changed = false;
    for (const t of g.tasks) {
      if (t.lease && now >= t.lease.expires) {
        this.notify(g.id, `Goal ${g.id} Task ${t.id} lease expired; OPEN`);
        delete t.lease;
        t.state = "OPEN";
        changed = true;
      }
    }
    if (!g.warned && now - g.progressAt >= this.config.idleMs) {
      g.warned = true;
      changed = true;
      this.notify(g.id, `Goal ${g.id} STALLED: no delivery progress; STATUS ${g.id}`);
    }
    if (changed) this.save(g);
  }
  pendingNotices(): GoalNotice[] {
    return this.db
      .transaction(() => {
        const now = this.clock();
        const active = this.db
          .query<{ data: string }, []>("SELECT data FROM goals WHERE state IN ('ACTIVE','BLOCKED')")
          .all();
        for (const row of active) this.supervise(JSON.parse(row.data), now);
        return this.db
          .query<GoalNotice, []>(
            "SELECT notice_id AS id,goal,body,kind FROM goal_notices ORDER BY goal_notices.id ASC",
          )
          .all();
      })
      .immediate();
  }
  ackNotice(id: string) {
    this.db.query("DELETE FROM goal_notices WHERE notice_id=?").run(id);
  }
  // Convenience for callers that assume responsibility for immediate delivery.
  // Real transports should commit pending notices before acknowledging them.
  tick(): string[] {
    return this.pendingNotices().flatMap((n) => {
      this.ackNotice(n.id);
      return n.kind === "alert" ? [n.body] : [];
    });
  }
  ended(id: string) {
    const row = this.db
      .query<{ state: string }, [string]>("SELECT state FROM goals WHERE id=?")
      .get(id);
    return !!row && row.state !== "ACTIVE" && row.state !== "BLOCKED";
  }
  active(id: string) {
    const g = this.read(id);
    return (
      !!g &&
      g.state === "ACTIVE" &&
      this.clock() < g.deadline &&
      g.commands < this.config.maxCommands
    );
  }
  static inspect(path: string, id?: string): string {
    const db = openReadOnlyDatabase(path, { strict: true });
    try {
      return Goals.view(db, id);
    } finally {
      db.close();
    }
  }
  status(id?: string, task?: string): string {
    return Goals.view(this.db, id, task);
  }
  private static view(db: Database, id?: string, task?: string): string {
    if (!id) return JSON.stringify(db.query("SELECT id,state FROM goals ORDER BY id").all());
    const row = db.query<{ data: string }, [string]>("SELECT data FROM goals WHERE id=?").get(id);
    if (!row) throw Error("unknown goal");
    const g: Goal = JSON.parse(row.data);
    const view = task ? g.tasks.find((t) => t.id === task) : g;
    if (!view) throw Error("unknown task");
    return JSON.stringify(view, (key, value) => (key === "token" || key === "contractToken" ? undefined : value));
  }

  // Reconstruct from the append-only request journal. Do not expose raw
  // command text because SUBMIT also carries a private lease token.
  private history(goal: string, task: string, version: string) {
    type Entry = { actor: string; at: number; command: string; result: string };
    type Record = {
      author: string;
      at: number;
      version: string;
      artifact?: string;
      state: string;
      review?: { actor: string; at: number; evidence: string; verification: string };
    };
    const records = new Map<string, Record>();
    const rows = this.db
      .query<Entry, [string, string]>(
        `SELECT actor,at,command,result FROM goal_commands
      WHERE upper(substr(command,1,6)) IN ('SUBMIT','ACCEPT','REJECT')
      AND instr(command,?)>0 AND instr(command,?)>0 ORDER BY rowid`,
      )
      .all(goal, task);
    for (const row of rows) {
      const cmd = parse(row.command);
      if (cmd.goal !== goal || cmd.task !== task) continue;
      const result = row.result.slice(goal.length + task.length + 2);
      if (cmd.op === "SUBMIT") {
        const v = result.slice("SUBMITTED version=".length).split(" ")[0];
        records.set(v, {
          author: row.actor,
          version: v,
          at: row.at,
          state: "SUBMITTED",
          artifact: version ? cmd.body : undefined,
        });
      } else {
        const record = records.get(cmd.key);
        if (!record) continue;
        const [state, ...details] = result.split(" ");
        record.state = state;
        record.review = {
          actor: row.actor,
          at: row.at,
          evidence: cmd.body,
          verification: details.join(" "),
        };
      }
    }
    if (!version)
      return JSON.stringify(
        [...records.values()].map(({ version, author, at, state }) => ({
          version,
          author,
          at,
          state,
        })),
      );
    const row = records.get(version);
    if (!row) throw Error("unknown submission");
    return JSON.stringify(row);
  }

  command(actor: string, text: string, requestId: string, options?: { durationMs?: number }): string {
    if (this.options.contracts !== undefined) this.options.contracts.ledger.requireSchema();
    name(actor);
    name(requestId);
    text = text.trim();
    const cmd = parse(text);
    if (cmd.op === "HISTORY") return this.history(cmd.goal, cmd.task, cmd.key);
    if (cmd.op === "STATUS") {
      const data = this.status(cmd.goal, cmd.task);
      if (!cmd.goal || cmd.task || data.length < 15000) return data;
      const g: Goal = JSON.parse(data);
      return JSON.stringify({
        id: g.id,
        state: g.state,
        tasks: g.tasks.map((t) => ({ id: t.id, state: t.state })),
        details: "STATUS " + cmd.goal + " <task>",
      });
    }
    const cached = () => {
      const row = this.db
        .query<{ command: string; result: string }, [string, string]>(
          "SELECT command,result FROM goal_commands WHERE actor=? AND request=?",
        )
        .get(actor, requestId);
      if (row && row.command !== text) throw Error("idempotency conflict");
      return row?.result;
    };
    this.authorizeContractWrite(actor, cmd, true);
    const previous = cached();
    if (previous !== undefined) return previous;

    // Run host checks outside the writer lock. Recheck the reviewed snapshot
    // inside the commit transaction, including author, version and deadline.
    let checked: { snapshot: string; evidence: string; ok: boolean } | undefined;
    if (this.options.verify && (cmd.op === "ACCEPT" || cmd.op === "FINISH")) {
      const g = this.read(cmd.goal);
      if (!g || !this.active(cmd.goal)) throw Error("inactive goal");
      const artifact = this.reviewable(g, actor, cmd)?.submission?.artifact ?? cmd.body;
      const submissions = g.tasks.flatMap((t) =>
        t.submission && (t.state === "ACCEPTED" || t.id === cmd.task)
          ? [{ task: t.id, version: t.submission.version, artifact: t.submission.artifact }]
          : [],
      );
      const result = this.options.verify({
        goal: g.id,
        task: cmd.task || null,
        actor,
        artifact,
        submissions,
      });
      checked = {
        snapshot: JSON.stringify(g),
        ok: result.ok === true,
        evidence: required(result.evidence).slice(0, 2000),
      };
    }
    return this.db
      .transaction(() => {
        const replay = cached();
        this.authorizeContractWrite(actor, cmd, true);
        if (replay !== undefined) return replay;
        const now = this.clock();
        let g = this.read(cmd.goal);
        if (checked && JSON.stringify(g) !== checked.snapshot) throw Error("stale verification");
        let result: string;
        if (cmd.op === "GOPEN") {
          if (options?.durationMs !== undefined && (!Number.isSafeInteger(options.durationMs) || options.durationMs < 1)) throw Error("invalid durationMs");
          if (this.options.creators && !this.options.creators.includes(actor))
            throw Error("creator denied");
          if (g) throw Error("goal exists");
          g = {
            id: cmd.goal,
            creator: actor,
            objective: cmd.body,
            state: "ACTIVE",
            tasks: [],
            commands: 0,
            progressAt: now,
            warned: false,
            deadline: now + (options?.durationMs ?? this.config.maxDurationMs),
          };
          result = "ACTIVE";
        } else {
          if (
            !g ||
            now >= g.deadline ||
            (g.state !== "ACTIVE" &&
              !(g.state === "BLOCKED" && ["RESUME", "CANCEL", "FAIL"].includes(cmd.op)))
          )
            throw Error("inactive goal");
          result = this.apply(g, actor, cmd, now, checked);
        }
        if (["TASK", "RELEASE", "SUBMIT", "ACCEPT", "REJECT"].includes(cmd.op)) {
          const { state, submission } = g.tasks.find((t) => t.id === cmd.task)!;
          const version = submission && state !== "OPEN" ? " version=" + submission.version : "";
          this.notify(
            g.id,
            `Goal ${g.id} Task ${cmd.task} ${state}${version} by ${actor}. STATUS ${g.id} ${cmd.task}`,
            "change",
          );
        }
        g.commands++;
        this.supervise(g, now);
        this.save(g);
        const reply =
          `${cmd.goal} ${cmd.task ? cmd.task + " " : ""}${result}` +
          (g.state === "BUDGET_EXHAUSTED" ? " BUDGET_EXHAUSTED" : "");
        this.db
          .query("INSERT INTO goal_commands VALUES (?,?,?,?,?)")
          .run(actor, requestId, text, reply, now);
        return reply;
      })
      .immediate();
  }

  // Every contract-bound write passes this gate, including cached write replays.
  private authorizeContractWrite(actor: string, cmd: ReturnType<typeof parse>, checkLease: boolean) {
    const binding = this.options.contracts;
    if (!binding) return;
    const { ledger, project, org } = binding;
    const need = (capability: Capability) =>
      ledger.requireAgentCapability(project, org, actor, capability);
    const op = cmd.op;
    if (op === "STATUS" || op === "HISTORY") return;
    if (op === "ACCEPT" || op === "REJECT" || op === "FINISH") {
      need("accept");
      return;
    }
    if (["GOPEN", "TASK", "CANCEL", "FAIL"].includes(op)) {
      need("dispatch");
      return;
    }
    if (op === "BLOCK" || op === "RESUME") {
      const g = this.read(cmd.goal);
      if (!g) throw Error("inactive goal");
      if (op === "BLOCK") {
        if (actor === g.creator) {
          need("dispatch");
          return;
        }
        const held = g.tasks.filter(
          (t) => t.lease?.owner === actor && t.lease.expires > this.clock(),
        );
        let lastError: unknown;
        for (const t of held) {
          try {
            need("submit");
            this.requireLeaseAppointment(t.lease!);
            return;
          } catch (e) {
            lastError = e;
          }
        }
        if (lastError) throw lastError;
        need("submit");
        return;
      }
      if (actor === g.creator) {
        need("dispatch");
        return;
      }
      if (ledger.activeAppointmentForAgent(project, org, actor, "dispatch")) return;
      need("submit");
      return;
    }
    if (["CLAIM", "START", "RENEW", "RELEASE", "SUBMIT"].includes(op)) {
      need("submit");
      if (checkLease) {
        const taskRow = this.read(cmd.goal)?.tasks.find((t) => t.id === cmd.task);
        const lease = taskRow?.lease;
        if (lease && lease.owner === actor) this.requireLeaseAppointment(lease);
        // On cached replays of SUBMIT (after lease was cleared), still verify the submission's generation.
        if (op === "SUBMIT" && !lease && taskRow?.submission?.author === actor) {
          this.requireAppointmentGeneration(actor, taskRow.submission.role, taskRow.submission.generation);
        }
      }
      return;
    }
    throw new ContractError("FORBIDDEN", "unsupported contract command " + op);
  }
  private requireAppointmentGeneration(actor: string, role?: string, generation?: number) {
    if (!this.options.contracts) return;
    const { ledger, project, org } = this.options.contracts;
    if (role !== undefined || generation !== undefined) {
      const appt = role ? ledger.activeAppointment(project, org, role) : null;
      if (!appt || appt.agent !== actor || appt.generation !== generation)
        throw new ContractError("STALE_GENERATION", "task lease appointment is no longer current");
    }
  }
  private requireLeaseAppointment(lease: NonNullable<Task["lease"]>) {
    this.requireAppointmentGeneration(lease.owner, lease.role, lease.generation);
  }

  private reviewable(g: Goal, actor: string, cmd: ReturnType<typeof parse>) {
    if (this.options.reviewers && !this.options.reviewers.includes(actor))
      throw Error("reviewer denied");
    if (cmd.op === "FINISH") {
      if (!g.tasks.length || g.tasks.some((t) => t.state !== "ACCEPTED"))
        throw Error("unaccepted tasks");
      if (g.tasks.some((t) => t.submission?.author === actor))
        throw Error("self verification denied");
      return;
    }
    const t = g.tasks.find((t) => t.id === cmd.task);
    if (!t || t.state !== "SUBMITTED" || t.submission?.version !== cmd.key)
      throw Error("stale submission");
    if (t.submission.author === actor) throw Error("self review denied");
    return t;
  }
  private apply(
    g: Goal,
    actor: string,
    cmd: ReturnType<typeof parse>,
    now: number,
    check?: { ok: boolean; evidence: string },
  ) {
    const { task, op, key, body } = cmd;
    const progress = () => {
      g.progressAt = now;
      g.warned = false;
    };
    if (op === "BLOCK") {
      if (
        actor !== g.creator &&
        !g.tasks.some((t) => t.lease?.owner === actor && t.lease.expires > now)
      )
        throw Error("creator or lease holder only");
      g.block = { actor, reason: body };
      this.end(g, "BLOCKED", body);
      return "BLOCKED";
    }
    if (op === "RESUME") {
      if (g.state !== "BLOCKED" || (g.creator !== actor && g.block?.actor !== actor))
        throw Error("resume denied");
      delete g.block;
      g.state = "ACTIVE";
      progress();
      this.notify(g.id, `Goal ${g.id} RESUMED; STATUS ${g.id}`);
      return "ACTIVE";
    }
    if (op === "CANCEL" || op === "FAIL") {
      if (g.creator !== actor) throw Error("creator only");
      g.result = { actor, evidence: body };
      this.end(g, op === "FAIL" ? "FAILED" : "CANCELLED", body);
      return g.state;
    }
    if (["ACCEPT", "REJECT", "FINISH"].includes(op)) {
      const t = this.reviewable(g, actor, cmd);
      const review = { actor, evidence: body, verification: check?.evidence };
      if (!t) {
        if (op !== "FINISH") throw Error("unknown submission");
        this.authorizeContractWrite(actor, cmd, true);
        if (check && !check.ok) {
          g.integrationFailures = (g.integrationFailures ?? 0) + 1;
          if (g.integrationFailures === 1 || g.integrationFailures === 3)
            this.notify(
              g.id,
              `Goal ${g.id} integration failed x${g.integrationFailures}; STATUS ${g.id}`,
            );
          return "verification failed: " + check.evidence;
        }
        g.result = review;
        this.end(g, "SUCCEEDED", body);
        return "SUCCEEDED";
      }
      const nextState = op === "REJECT" || check?.ok === false ? "REJECTED" : "ACCEPTED";
      if (this.options.contracts) {
        const { ledger, project, org } = this.options.contracts;
        const appt = ledger.activeAppointmentForAgent(project, org, actor, "accept");
        if (!appt) {
          if (ledger.hasRevokedOnly(project, org, actor))
            throw new ContractError("STALE_GENERATION", "reviewer " + actor + " appointment has been revoked");
          throw new ContractError("FORBIDDEN", "reviewer " + actor + " lacks active accept appointment");
        }
        if (t.submission?.action && t.submission.contractVersion !== undefined) {
          ledger.accept({
            v: 2,
            project,
            org,
            actor: { agent: actor, role: appt.role, generation: appt.generation },
            action: t.submission.action,
            version: t.submission.contractVersion,
            verdict: nextState === "ACCEPTED" ? "accepted" : "rejected",
            evidence: body,
          });
        }
      }
      t.state = nextState;
      t.review = review;
      if (t.state === "ACCEPTED") {
        progress();
        g.integrationFailures = 0;
      } else {
        t.rejections = (t.rejections ?? 0) + 1;
        if (t.rejections === 3)
          this.notify(
            g.id,
            `Goal ${g.id} Task ${t.id} rejected three times; HISTORY ${g.id} ${t.id}`,
          );
      }
      return t.state + (check ? " " + check.evidence : "");
    }
    const t = g.tasks.find((t) => t.id === task);
    if (op === "TASK") {
      if (t) throw Error("task exists");
      g.tasks.push({ id: task, description: body, state: "OPEN" });
      return "OPEN";
    }
    if (!t) throw Error("unknown task");
    if (op === "CLAIM") {
      if (t.state !== "OPEN" && t.state !== "REJECTED" && !(t.lease && t.lease.expires <= now))
        throw Error("task unavailable");
      let contractLease:
        | { action: string; attemptId: string; contractToken: string; role: string; generation: number }
        | undefined;
      if (this.options.contracts) {
        const { ledger, project, org } = this.options.contracts;
        const appt = ledger.activeAppointmentForAgent(project, org, actor, "submit");
        if (!appt) {
          if (ledger.hasRevokedOnly(project, org, actor))
            throw new ContractError("STALE_GENERATION", "actor " + actor + " appointment has been revoked");
          throw new ContractError("FORBIDDEN", "actor " + actor + " lacks active submit appointment");
        }
        const bound = ledger.actionForTask(project, org, task);
        if (bound) {
          const att = bound.latestAttempt;
          if (bound.state !== "dispatched" || !att || att.state === "superseded" || att.state === "submitted")
            throw new ContractError("STATE_CONFLICT", "action " + bound.action + " requires active dispatched attempt before CLAIM");
          if (att.agent !== actor)
            throw new ContractError("FORBIDDEN", "attempt is assigned to " + att.agent);
          if (att.generation !== appt.generation)
            throw new ContractError("STALE_GENERATION", "attempt generation is stale");
          contractLease = {
            action: bound.action,
            attemptId: att.attemptId,
            contractToken: att.token,
            role: att.role,
            generation: att.generation,
          };
        }
      }
      t.state = "CLAIMED";
      let unboundAppointment: { role: string; generation: number } | undefined;
      if (this.options.contracts && !contractLease) {
        const { ledger, project, org } = this.options.contracts;
        const appt = ledger.requireAgentCapability(project, org, actor, "submit");
        unboundAppointment = { role: appt.role, generation: appt.generation };
      }
      t.lease = {
        owner: actor,
        token: crypto.randomUUID(),
        expires: now + this.config.leaseMs,
        ...unboundAppointment,
        ...contractLease,
      };
      return "CLAIMED token=" + t.lease.token;
    }
    const l = t.lease;
    if (!l || l.token !== key || l.owner !== actor || now >= l.expires)
      throw Error("invalid or expired lease");
    if (op === "RELEASE") {
      delete t.lease;
      t.state = "OPEN";
    } else if (op === "SUBMIT") {
      if (t.state !== "WORKING") throw Error("START required");
      let contractMeta:
        | { contractVersion?: number; action?: string; attemptId?: string; role: string; generation: number }
        | undefined;
      if (this.options.contracts) {
        const { ledger, project, org } = this.options.contracts;
        if (l.action && l.attemptId && l.contractToken) {
          const submitted = ledger.submit({
            v: 2,
            project,
            org,
            action: l.action,
            attemptId: l.attemptId,
            token: l.contractToken,
            artifact: body,
            summary: body,
          });
          contractMeta = {
            contractVersion: submitted.version,
            action: l.action,
            attemptId: l.attemptId,
            role: submitted.role ?? l.role ?? "",
            generation: submitted.generation ?? l.generation ?? 0,
          };
        } else {
          const appt = ledger.activeAppointmentForAgent(project, org, actor, "submit");
          if (!appt) {
            if (ledger.hasRevokedOnly(project, org, actor))
              throw new ContractError("STALE_GENERATION", "actor " + actor + " appointment has been revoked");
            throw new ContractError("FORBIDDEN", "actor " + actor + " lacks active submit appointment");
          }
          contractMeta = {
            role: l.role ?? appt.role,
            generation: l.generation ?? appt.generation,
          };
        }
      }
      delete t.lease;
      delete t.review;
      t.state = "SUBMITTED";
      t.submission = { author: actor, artifact: body, version: crypto.randomUUID(), ...contractMeta };
      progress();
      return "SUBMITTED version=" + t.submission.version;
    } else {
      if (op === "START") t.state = "WORKING";
      l.expires = now + this.config.leaseMs;
    }
    return t.state;
  }
}
