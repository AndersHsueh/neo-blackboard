import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import type { Fact, Subscription } from "./types";
import type { Store } from "./storage";

export type Tier = "critical" | "work" | "discussion";

export const NOTIFY_SCHEMA_VERSION = 1;

export interface NotifyPolicy {
  /** Maximum ready jobs in the project queue. Critical notifications bypass it. */
  projectQueue?: number;
  /** Maximum ready jobs for one member. Critical notifications bypass it. */
  memberQueue?: number;
  /** Maximum discussion events folded into one digest wake. */
  digestBatch?: number;
  /** Oldest-buffered age that forces a digest wake; 0 flushes at the end of every dispatch. */
  digestDelayMs?: number;
  /** Repeat-acknowledgement suppression window; 0 disables duplicate suppression. */
  dedupWindowMs?: number;
  /** First backoff after a member's queue saturates. */
  backoffMs?: number;
  /** Backoff ceiling. */
  maxBackoffMs?: number;
  /** Maximum deferred notifications held per member before load shedding. */
  pendingLimit?: number;
  /** Override the built-in responsibility-based tier rules. */
  classify?: (fact: Pick<Fact, "topic" | "type" | "summary">) => Tier;
  /** Injectable clock for deterministic replay; never persisted. */
  now?: () => number;
}

type Policy = Required<Omit<NotifyPolicy, "classify" | "now">> &
  Pick<NotifyPolicy, "classify" | "now">;

const defaults = {
  projectQueue: 512,
  memberQueue: 256,
  digestBatch: 8,
  digestDelayMs: 0,
  dedupWindowMs: 300_000,
  backoffMs: 250,
  maxBackoffMs: 30_000,
  pendingLimit: 256,
};

const policies = new WeakMap<Store, NotifyPolicy>();
const attachedStores = new WeakSet<Store>();

/** Sidecar SQLite path for notification state; keeps board.sqlite schema untouched. */
export function notifyStorePath(boardPath: string): string {
  if (boardPath === ":memory:" || boardPath === "") return ":memory:";
  return boardPath.endsWith(".sqlite")
    ? boardPath.slice(0, -".sqlite".length) + ".notify.sqlite"
    : boardPath + ".notify.sqlite";
}

export function isAttached(s: Store): boolean {
  return attachedStores.has(s);
}

/** Register optional notify policy overrides for a Board without touching disk yet. */
export function configure(s: Store, override?: NotifyPolicy) {
  if (override) policies.set(s, { ...override });
  // Validate early so invalid policy options fail in Board constructor.
  policyOf(s);
  attachIfPresent(s);
}

/**
 * Sidecar files that exist but are empty (0 bytes) are treated as missing: another
 * process may have just created the file and not yet committed its schema. Opening
 * never writes them; dispatch/claim initialize them. Non-SQLite content is refused.
 */
function inspectSidecar(target: string): "missing" | "empty" | "present" {
  let stat;
  try {
    stat = lstatSync(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw e;
  }
  if (!stat.isFile())
    throw Error("invalid notify store file (not a regular file): " + target + "; refusing to modify it");
  if (stat.size === 0) return "empty";
  const fd = openSync(target, "r");
  try {
    const header = Buffer.alloc(16);
    const n = readSync(fd, header, 0, 16, 0);
    if (n < 16 || header.toString("latin1") !== "SQLite format 3\u0000")
      throw Error("invalid notify store file (not a SQLite database): " + target + "; refusing to modify it");
  } finally {
    closeSync(fd);
  }
  return "present";
}

const notifySchema = `
CREATE TABLE notify_pending (
  project TEXT NOT NULL, agent TEXT NOT NULL, event TEXT NOT NULL, tier TEXT NOT NULL,
  workflow TEXT NOT NULL, topic TEXT NOT NULL, type TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL, reason TEXT, PRIMARY KEY(project,agent,event)
);
CREATE INDEX notify_pending_due ON notify_pending(project,agent,at);
CREATE TABLE notify_seen (
  project TEXT NOT NULL, workflow TEXT NOT NULL, type TEXT NOT NULL, digest TEXT NOT NULL,
  at INTEGER NOT NULL, PRIMARY KEY(project,workflow,type,digest)
);
CREATE TABLE notify_member (
  project TEXT NOT NULL, agent TEXT NOT NULL, level INTEGER NOT NULL DEFAULT 0,
  backoff_until INTEGER NOT NULL DEFAULT 0, last_grant INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(project,agent)
);
CREATE TABLE notify_stats (
  project TEXT NOT NULL, key TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY(project,key)
);
`;

const normalizeSql = (sql: string) => sql.replace(/\s+/g, " ").trim().replace(/;$/, "");
const expectedObjects = new Map<string, string>();
for (const statement of notifySchema.split(";")) {
  const sql = normalizeSql(statement);
  const m = sql.match(/^CREATE (?:TABLE|INDEX) (\w+)/);
  if (m) expectedObjects.set(m[1], sql);
}

/** Per-table, per-column validation of an existing notify store; never migrates it. */
function validateSidecar(db: ReturnType<Store["database"]>) {
  const version = (
    db.query("PRAGMA notify_db.user_version").get() as { user_version: number }
  ).user_version;
  if (version !== NOTIFY_SCHEMA_VERSION)
    throw Error(
      "unsupported notify store schema version " +
        (version === 0 ? "0 (uninitialized or missing user_version)" : "v" + version) +
        "; expected v" +
        NOTIFY_SCHEMA_VERSION +
        "; refusing implicit initialization or migration",
    );
  for (const [name, sql] of expectedObjects) {
    if (!sql.startsWith("CREATE TABLE ")) continue;
    if (!db.query("SELECT 1 FROM notify_db.sqlite_master WHERE type='table' AND name=?").get(name))
      throw Error("not a valid notify store database: missing table " + name);
    const columns = new Set(
      (db.query('PRAGMA notify_db.table_info("' + name + '")').all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    const expected = [...sql.matchAll(/(?:\(|,)\s*(\w+)\s+(?:TEXT|INTEGER)/g)].map((m) => m[1]);
    for (const column of expected)
      if (!columns.has(column))
        throw Error("not a valid notify store database: table " + name + " is missing column " + column);
  }
  const actual = new Map(
    (
      db
        .query(
          "SELECT name,sql FROM notify_db.sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { name: string; sql: string | null }[]
    ).map((o) => [o.name, normalizeSql(o.sql ?? "")]),
  );
  if (
    actual.size !== expectedObjects.size ||
    [...expectedObjects].some(([k, sql]) => actual.get(k) !== sql)
  )
    throw Error("not a valid notify store database: schema does not match v" + NOTIFY_SCHEMA_VERSION);
}

function isInitialized(s: Store) {
  return (
    (s.database().query("PRAGMA notify_db.user_version").get() as { user_version: number })
      .user_version === NOTIFY_SCHEMA_VERSION
  );
}

/** Attach the sidecar notify store only when in-memory or already present on disk. */
export function attachIfPresent(s: Store) {
  if (attachedStores.has(s)) return;
  const target = notifyStorePath(s.path);
  if (target === ":memory:") return attach(s);
  if (inspectSidecar(target) !== "missing") attach(s, true);
}

/**
 * Attach the sidecar notify store on the board's SQLite connection so board and
 * notify mutations commit in the same transaction. A missing sidecar is created
 * and initialized at v1 (dispatch only); an existing one is validated and never
 * implicitly initialized. A fresh sidecar is rebuilt from board.sqlite.
 * Must be called outside an active SQLite transaction.
 */
export function attach(s: Store, probeOnly = false) {
  if (attachedStores.has(s)) return;
  const target = notifyStorePath(s.path);
  const state = target === ":memory:" ? "missing" : inspectSidecar(target);
  const fresh = state === "missing" || state === "empty";
  const db = s.database();
  db.query("ATTACH DATABASE ? AS notify_db").run(target);
  try {
    if (target !== ":memory:") {
      db.exec("PRAGMA notify_db.synchronous=FULL");
    }
    s.write(() => {
      const version0 = (
        db.query("PRAGMA notify_db.user_version").get() as { user_version: number }
      ).user_version;
      const tables0 = db
        .query("SELECT name FROM notify_db.sqlite_master WHERE type='table' LIMIT 1")
        .get();
      const uninitialized = version0 === 0 && !tables0;
      if (probeOnly && uninitialized) return;
      if ((fresh || target === ":memory:" || uninitialized) && uninitialized) {
        const version = (
          db.query("PRAGMA notify_db.user_version").get() as { user_version: number }
        ).user_version;
        const existing = db
          .query("SELECT name FROM notify_db.sqlite_master WHERE type='table' LIMIT 1")
          .get();
        if (version !== 0 || existing)
          throw Error("unsupported notify store schema version; expected v" + NOTIFY_SCHEMA_VERSION);
        db.exec(
          notifySchema
            .split("\n")
            .map((line) => line.replace(/^CREATE (TABLE|INDEX) (\w+)/, "CREATE $1 notify_db.$2"))
            .join("\n") +
            "\nPRAGMA notify_db.user_version = " +
            NOTIFY_SCHEMA_VERSION +
            ";\n",
        );
      } else {
        validateSidecar(db);
      }
      reconcile(s);
    });
    if (!probeOnly || isInitialized(s)) attachedStores.add(s);
    else db.exec("DETACH DATABASE notify_db");
  } catch (error) {
    try {
      db.exec("DETACH DATABASE notify_db");
    } catch {
      /* ignore detach error */
    }
    throw error;
  }
}

/**
 * The notify sidecar is a cache that board.sqlite can fully rebuild.
 * 1. Drop pending rows whose event no longer exists (board rolled back independently).
 * 2. Rebuild work and critical wakes that should exist but have neither a job nor a
 *    pending row, e.g. after the sidecar was deleted. Discussion is never rebuilt.
 */
export function reconcile(s: Store) {
  s.run(
    "DELETE FROM notify_db.notify_pending WHERE project=? " +
      "AND NOT EXISTS (SELECT 1 FROM main.events e WHERE e.project=notify_pending.project AND e.id=notify_pending.event)",
    s.project,
  );
  rebuild(s);
}

interface RebuildRule {
  agent: string;
  after: number;
  through: number | null;
  spec: string;
}

function hasJob(s: Store, agent: string, event: string) {
  return !!s.one(
    "SELECT 1 FROM jobs j, json_each(j.inputs) x WHERE j.project=? AND j.agent=? AND x.value=? LIMIT 1",
    s.project,
    agent,
    event,
  );
}

function rebuild(s: Store) {
  const policy = policyOf(s);
  const now = (policy.now ?? Date.now)();
  const rules = s.all<RebuildRule>(
    "SELECT agent, after_seq after, through_seq through, spec FROM rules WHERE project=? ORDER BY id",
    s.project,
  );
  if (!rules.length) return;
  const modes = new Map(
    s
      .all<{ agent: string; mode: string; discard: number }>(
        "SELECT agent, mode, discard_through discard FROM agents WHERE project=?",
        s.project,
      )
      .map((a) => [a.agent, a]),
  );
  const events = s.all<{ seq: number; fact: string }>(
    "SELECT seq, fact FROM events WHERE project=? AND routed=1 ORDER BY seq",
    s.project,
  );
  for (const { seq, fact } of events) {
    const event = JSON.parse(fact) as Fact;
    const tier = tierOf(policy, event);
    if (tier === "discussion") continue;
    const agents = new Set<string>();
    for (const rule of rules) {
      if (!(rule.after < seq) || (rule.through !== null && rule.through < seq)) continue;
      const state = modes.get(rule.agent);
      // Stopped members had their ready/running jobs cancelled; never resurrect them.
      if (!state || state.mode === "stopped" || !(state.discard < seq)) continue;
      const sub = JSON.parse(rule.spec) as Subscription;
      if (sub.all.length !== 1) continue;
      const f = sub.all[0];
      if (f.topic === event.topic && f.type === event.type && (!f.from || f.from === event.author))
        agents.add(rule.agent);
    }
    for (const agent of agents) {
      if (hasJob(s, agent, event.id)) continue;
      if (
        s.one(
          "SELECT 1 FROM notify_db.notify_pending WHERE project=? AND agent=? AND event=?",
          s.project,
          agent,
          event.id,
        )
      )
        continue;
      // Intentionally shed by pendingLimit: recorded in board.sqlite, so it survives sidecar loss.
      if (
        s.one(
          "SELECT 1 FROM audit_log WHERE project=? AND action='notify_shed' AND agent=? AND ref=?",
          s.project,
          agent,
          event.id,
        )
      )
        continue;
      if (tier === "critical") {
        enqueue(s, agent, event.workflow, "critical:" + event.id, [event.id]);
        s.record("notify_rebuild", agent, event.id, "critical");
        continue;
      }
      const member = ensureMember(s, agent);
      const reason =
        member.backoff_until > now ? "backoff" : saturation(s, policy, agent);
      if (!reason) {
        enqueue(s, agent, event.workflow, "event:" + event.id, [event.id]);
        s.record("notify_rebuild", agent, event.id, "work");
        continue;
      }
      if (defer(s, event, agent, "work", reason, now, policy))
        s.record("notify_rebuild", agent, event.id, "work:" + reason);
      if (reason === "member_queue") bumpBackoff(s, agent, policy, now);
    }
  }
}

export function policyOf(s: Store): Policy {
  const saved = (s.policy as unknown as { notify?: NotifyPolicy }).notify;
  const merged: Policy = { ...defaults, ...saved, ...policies.get(s) };
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    const min = key === "digestDelayMs" || key === "dedupWindowMs" ? 0 : 1;
    if (!Number.isSafeInteger(merged[key]) || merged[key] < min)
      throw Error("invalid notify policy: " + key);
  }
  if (merged.maxBackoffMs < merged.backoffMs)
    throw Error("invalid notify policy: maxBackoffMs");
  return merged;
}

const criticalType =
  /^(approval|approve|urgent|final|acceptance|verify|verification|decision)([._-]|$)/i;
const terminalText = new RegExp("\\b(SUCCEEDED|FAILED|CANCELLED|BUDGET_EXHAUSTED)\\b");
const workType =
  /^(task|result|deliverable|handoff|review|submit|submission|blocked|stall)([._-]|$)/i;

/** Responsibility-based tiers: approvals and final acceptance wake; chatter is archived/merged. */
export function defaultTier(fact: Pick<Fact, "topic" | "type" | "summary">): Tier {
  if (criticalType.test(fact.type)) return "critical";
  if (/^goal\./i.test(fact.type)) {
    if (terminalText.test(fact.summary)) return "critical";
    return "work";
  }
  if (workType.test(fact.type)) return "work";
  if (fact.topic === "room") return "discussion";
  return "work";
}

export function tierOf(policy: Policy, fact: Pick<Fact, "topic" | "type" | "summary">): Tier {
  return policy.classify ? policy.classify(fact) : defaultTier(fact);
}

const ackToken =
  "(?:谢谢大家|感谢各位|谢谢分享|感谢分享|谢谢|感谢|多谢|辛苦了?|不客气|别客气|不用谢|客气|没问题|thanks(?:alot)?|thankyou(?:somuch)?|yourewelcome|appreciateit|thx|ty|收到|了解|明白|好的|好|ok(?:ay)?|嗯|赞|厉害|gotit|ack|roger|wellreceived|welcome|noproblem|np)";
const ackOnly = new RegExp("^(?:" + ackToken + ")+$", "iu");

/** Canonical discussion text; pure acknowledgements collapse to one token. */
export function canonicalDiscussion(summary: string): string {
  const text = summary
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
  if (!text) return "empty";
  return ackOnly.test(text) ? "ack:thank" : text.slice(0, 240);
}

export interface PendingRow {
  agent: string;
  event: string;
  tier: "work" | "discussion";
  workflow: string;
  topic: string;
  type: string;
  goal: string;
  at: number;
  reason: string | null;
}

function countActive(s: Store, agent: string) {
  return s.one<{ n: number }>(
    "SELECT count(*) n FROM jobs WHERE project=? AND agent=? AND state IN ('ready','running')",
    s.project,
    agent,
  )!.n;
}

function countReady(s: Store, agent: string | null) {
  return s.one<{ n: number }>(
    agent === null
      ? "SELECT count(*) n FROM jobs WHERE project=? AND state='ready'"
      : "SELECT count(*) n FROM jobs WHERE project=? AND agent=? AND state='ready'",
    ...(agent === null ? [s.project] : [s.project, agent]),
  )!.n;
}

function pendingCount(s: Store, agent: string) {
  return s.one<{ n: number }>(
    "SELECT count(*) n FROM notify_db.notify_pending WHERE project=? AND agent=?",
    s.project,
    agent,
  )!.n;
}

function ensureMember(s: Store, agent: string) {
  s.run(
    "INSERT OR IGNORE INTO notify_db.notify_member(project,agent) VALUES (?,?)",
    s.project,
    agent,
  );
  return s.one<{ level: number; backoff_until: number; last_grant: number }>(
    "SELECT level,backoff_until,last_grant FROM notify_db.notify_member WHERE project=? AND agent=?",
    s.project,
    agent,
  )!;
}

function touchGrant(s: Store, agent: string) {
  const next = s.one<{ n: number }>(
    "SELECT coalesce(max(last_grant),0)+1 n FROM notify_db.notify_member WHERE project=?",
    s.project,
  )!.n;
  s.run(
    "INSERT INTO notify_db.notify_member(project,agent,level,backoff_until,last_grant) VALUES (?,?,0,0,?) " +
      "ON CONFLICT(project,agent) DO UPDATE SET level=0,backoff_until=0,last_grant=excluded.last_grant",
    s.project,
    agent,
    next,
  );
}

function bumpBackoff(s: Store, agent: string, policy: Policy, now: number) {
  const row = ensureMember(s, agent);
  const level = Math.min(row.level + 1, 20);
  const delay = Math.min(
    policy.maxBackoffMs,
    policy.backoffMs * 2 ** Math.min(level - 1, 20),
  );
  const until = now + delay;
  s.run(
    "UPDATE notify_db.notify_member SET level=?,backoff_until=? WHERE project=? AND agent=?",
    level,
    until,
    s.project,
    agent,
  );
  s.record("backoff", agent, null, JSON.stringify({ level, until }));
}

function enqueue(
  s: Store,
  agent: string,
  workflow: string,
  dedup: string,
  inputs: string[],
) {
  const job = crypto.randomUUID();
  const inserted = s.run(
    "INSERT INTO jobs(id,project,agent,workflow,dedup,inputs,state,due) " +
      "VALUES (?,?,?,?,?,?,'ready',?) ON CONFLICT(project,agent,dedup) DO NOTHING",
    job,
    s.project,
    agent,
    workflow,
    dedup,
    JSON.stringify(inputs),
    Date.now(),
  );
  if (inserted) {
    s.record("enqueue", agent, job, JSON.stringify(inputs));
    touchGrant(s, agent);
  }
  return !!inserted;
}

function markReason(s: Store, row: PendingRow, reason: string) {
  if (row.reason === reason) return;
  s.run(
    "UPDATE notify_db.notify_pending SET reason=? WHERE project=? AND agent=? AND event=?",
    reason,
    s.project,
    row.agent,
    row.event,
  );
  s.record("suppress", row.agent, row.event, reason);
  row.reason = reason;
}

function defer(
  s: Store,
  event: Fact,
  agent: string,
  tier: "work" | "discussion",
  reason: string,
  at: number,
  policy: Policy,
) {
  if (pendingCount(s, agent) >= policy.pendingLimit) {
    s.record("suppress", agent, event.id, reason);
    // Durable in board.sqlite so a rebuilt sidecar does not resurrect shed wakes.
    if (tier === "work") s.record("notify_shed", agent, event.id, reason);
    return false;
  }
  const inserted = s.run(
    "INSERT OR IGNORE INTO notify_db.notify_pending(project,agent,event,tier,workflow,topic,type,goal,at,reason) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?)",
    s.project,
    agent,
    event.id,
    tier,
    event.workflow,
    event.topic,
    event.type,
    event.goal ?? "",
    at,
    reason,
  );
  if (inserted) s.record("suppress", agent, event.id, reason);
  return !!inserted;
}

function saturation(s: Store, policy: Policy, agent: string): string | null {
  if (countReady(s, agent) >= policy.memberQueue) return "member_queue";
  if (countReady(s, null) >= policy.projectQueue) return "project_queue";
  return null;
}

function cleanupSeen(s: Store, policy: Policy, now: number) {
  if (policy.dedupWindowMs > 0)
    s.run(
      "DELETE FROM notify_db.notify_seen WHERE project=? AND at<?",
      s.project,
      now - policy.dedupWindowMs * 2,
    );
}

function bump(s: Store, key: string, value: number) {
  s.run(
    "INSERT INTO notify_db.notify_stats(project,key,value) VALUES (?,?,?) " +
      "ON CONFLICT(project,key) DO UPDATE SET value=max(value,excluded.value)",
    s.project,
    key,
    value,
  );
}

export function observe(s: Store) {
  if (!attachedStores.has(s)) return;
  const ready = s.one<{ n: number }>(
    "SELECT count(*) n FROM jobs WHERE project=? AND state='ready'",
    s.project,
  )!.n;
  const running = s.one<{ n: number }>(
    "SELECT count(*) n FROM jobs WHERE project=? AND state='running'",
    s.project,
  )!.n;
  const pending = s.one<{ n: number }>(
    "SELECT count(*) n FROM notify_db.notify_pending WHERE project=?",
    s.project,
  )!.n;
  bump(s, "peak_ready", ready);
  bump(s, "peak_backlog", ready + running);
  bump(s, "peak_pending", pending);
}

/**
 * Route one published event to the members whose single-filter subscriptions matched.
 * Critical wakes bypass every queue cap and backoff; work is deferred when saturated;
 * discussion is deduplicated and folded into per-member digests. Every non-immediate
 * wake leaves an auditable suppress/backoff reason, and the event stays queryable.
 */
export function routeEvent(s: Store, event: Fact, agents: string[]) {
  if (!agents.length) return;
  const policy = policyOf(s);
  const now = (policy.now ?? Date.now)();
  cleanupSeen(s, policy, now);
  const tier = tierOf(policy, event);
  if (tier === "critical") {
    for (const agent of agents)
      enqueue(s, agent, event.workflow, "critical:" + event.id, [event.id]);
    observe(s);
    return;
  }
  if (tier === "work") {
    for (const agent of agents) {
      const member = ensureMember(s, agent);
      if (member.backoff_until > now) {
        defer(s, event, agent, "work", "backoff", now, policy);
        continue;
      }
      const reason = saturation(s, policy, agent);
      if (!reason) {
        enqueue(s, agent, event.workflow, "event:" + event.id, [event.id]);
        continue;
      }
      defer(s, event, agent, "work", reason, now, policy);
      if (reason === "member_queue") bumpBackoff(s, agent, policy, now);
    }
    observe(s);
    return;
  }
  let duplicate = false;
  const digest = canonicalDiscussion(event.summary);
  if (policy.dedupWindowMs > 0) {
    const seen = s.one<{ at: number }>(
      "SELECT at FROM notify_db.notify_seen WHERE project=? AND workflow=? AND type=? AND digest=?",
      s.project,
      event.workflow,
      event.type,
      digest,
    );
    if (seen && now - seen.at <= policy.dedupWindowMs) duplicate = true;
    else
      s.run(
        "INSERT OR REPLACE INTO notify_db.notify_seen(project,workflow,type,digest,at) VALUES (?,?,?,?,?)",
        s.project,
        event.workflow,
        event.type,
        digest,
        now,
      );
  }
  for (const agent of agents) {
    if (duplicate) {
      s.record("suppress", agent, event.id, "duplicate");
      continue;
    }
    defer(s, event, agent, "discussion", "discussion_merged", now, policy);
  }
  observe(s);
}

function pendingRows(s: Store, agent: string): PendingRow[] {
  return s.all<PendingRow>(
    "SELECT agent,event,tier,workflow,topic,type,goal,at,reason FROM notify_db.notify_pending " +
      "WHERE project=? AND agent=? ORDER BY CASE tier WHEN 'work' THEN 0 ELSE 1 END, at, rowid",
    s.project,
    agent,
  );
}

/**
 * Grant at most one wake (one work job or one discussion digest) to a single agent.
 * Returning false means this agent cannot make further progress in this flush pass.
 */
function grantOne(
  s: Store,
  policy: Policy,
  agent: string,
  now: number,
  backedOffThisFlush: Set<string>,
): boolean {
  const principal = s.one<{ mode: string }>(
    "SELECT mode FROM agents WHERE project=? AND agent=?",
    s.project,
    agent,
  );
  if (!principal) return false;
  const rows = pendingRows(s, agent);
  if (!rows.length) return false;
  if (principal.mode === "stopped") {
    for (const row of rows) {
      s.run(
        "DELETE FROM notify_db.notify_pending WHERE project=? AND agent=? AND event=?",
        s.project,
        agent,
        row.event,
      );
      s.record("suppress", agent, row.event, "stopped");
    }
    return false;
  }
  const member = ensureMember(s, agent);
  if (member.backoff_until > now) {
    for (const row of rows) markReason(s, row, "backoff");
    return false;
  }
  const projectReady = countReady(s, null);
  const agentReady = countReady(s, agent);
  if (agentReady >= policy.memberQueue) {
    for (const row of rows) markReason(s, row, "member_queue");
    if (!backedOffThisFlush.has(agent)) {
      backedOffThisFlush.add(agent);
      bumpBackoff(s, agent, policy, now);
    }
    return false;
  }
  if (projectReady >= policy.projectQueue) {
    for (const row of rows) markReason(s, row, "project_queue");
    return false;
  }
  // Work items always flush ahead of discussion digests.
  const firstWork = rows.find((r) => r.tier === "work");
  if (firstWork) {
    enqueue(s, agent, firstWork.workflow, "event:" + firstWork.event, [firstWork.event]);
    s.run(
      "DELETE FROM notify_db.notify_pending WHERE project=? AND agent=? AND event=?",
      s.project,
      agent,
      firstWork.event,
    );
    return true;
  }
  // Group discussions by (goal, topic) preserving arrival order.
  const groups: PendingRow[][] = [];
  const byKey = new Map<string, PendingRow[]>();
  for (const row of rows) {
    if (row.tier !== "discussion") continue;
    const key = row.goal + "\u0000" + row.topic;
    let group = byKey.get(key);
    if (!group) {
      group = [];
      byKey.set(key, group);
      groups.push(group);
    }
    group.push(row);
  }
  // In immediate-flush mode (digestDelayMs === 0), an idle member receives the leading
  // discussion event alone while subsequent discussions coalesce into digest batches behind
  // that active turn. When digestDelayMs > 0, all discussions wait for the configured window.
  const activeForAgent = policy.digestDelayMs === 0 ? countActive(s, agent) : 1;
  for (const group of groups) {
    if (group.length >= policy.digestBatch || now - group[0].at >= policy.digestDelayMs) {
      const batchLimit =
        policy.digestDelayMs === 0 && activeForAgent === 0 ? 1 : policy.digestBatch;
      const chunk = group.slice(0, Math.min(batchLimit, group.length));
      const first = chunk[0];
      enqueue(
        s,
        agent,
        first.workflow,
        "digest:" + agent + ":" + first.event,
        chunk.map((row) => row.event),
      );
      for (const row of chunk)
        s.run(
          "DELETE FROM notify_db.notify_pending WHERE project=? AND agent=? AND event=?",
          s.project,
          agent,
          row.event,
        );
      return true;
    }
  }
  return false;
}

/** Fairly release deferred work and merged discussion digests in round-robin order. */
export function flush(s: Store, at?: number): number {
  if (!attachedStores.has(s)) return 0;
  const policy = policyOf(s);
  const now = at ?? (policy.now ?? Date.now)();
  cleanupSeen(s, policy, now);
  reconcile(s);
  const backedOffThisFlush = new Set<string>();
  let granted = 0;
  while (true) {
    const agents = s.all<{ agent: string }>(
      "SELECT p.agent agent FROM notify_db.notify_pending p " +
        "LEFT JOIN notify_db.notify_member m ON m.project=p.project AND m.agent=p.agent " +
        "WHERE p.project=? GROUP BY p.agent ORDER BY coalesce(m.last_grant,0), p.agent",
      s.project,
    );
    if (!agents.length) break;
    let roundGranted = 0;
    for (const { agent } of agents) {
      if (grantOne(s, policy, agent, now, backedOffThisFlush)) {
        roundGranted++;
        granted++;
      }
    }
    if (!roundGranted) break;
  }
  observe(s);
  return granted;
}

/** Suppressed or buffered notifications (still readable from the event store). */
export function buffered(s: Store, agent?: string): PendingRow[] {
  if (!attachedStores.has(s)) return [];
  return s.all<PendingRow>(
    agent === undefined
      ? "SELECT agent,event,tier,workflow,topic,type,goal,at,reason FROM notify_db.notify_pending WHERE project=? ORDER BY at,rowid"
      : "SELECT agent,event,tier,workflow,topic,type,goal,at,reason FROM notify_db.notify_pending WHERE project=? AND agent=? ORDER BY at,rowid",
    ...(agent === undefined ? [s.project] : [s.project, agent]),
  );
}

/** Drop buffered discussion of an ended goal so it cannot resurrect after terminal. */
export function endDiscussion(s: Store, goal: string, host: string) {
  if (!attachedStores.has(s)) return 0;
  const rows = s.all<{ agent: string; event: string }>(
    "SELECT p.agent agent,p.event event FROM notify_db.notify_pending p JOIN main.events e ON e.id=p.event " +
      "WHERE p.project=? AND p.tier='discussion' AND json_extract(e.fact,'$.topic')='room' " +
      "AND json_extract(e.fact,'$.goal')=? AND e.author<>?",
    s.project,
    goal,
    host,
  );
  for (const row of rows) {
    s.run(
      "DELETE FROM notify_db.notify_pending WHERE project=? AND agent=? AND event=?",
      s.project,
      row.agent,
      row.event,
    );
    s.record("suppress", row.agent, row.event, "goal_ended");
  }
  return rows.length;
}

export interface Delivery {
  job: string;
  agent: string;
  event: string;
  type: string;
  tier: Tier;
  priority: number;
  enqueuedAt: number;
  claimedAt: number;
  latencyMs: number;
}

export interface NotifyReport {
  project: string;
  queue: {
    ready: number;
    running: number;
    pending: number;
    peakReady: number;
    peakBacklog: number;
    peakPending: number;
  };
  suppressed: Record<string, number>;
  modelCalls: number;
  deliveries: Delivery[];
  critical: {
    total: number;
    delivered: number;
    undelivered: number;
    maxLatencyMs: number | null;
  };
}

const priorityExpr =
  "CASE WHEN j.dedup LIKE 'critical:%' THEN 2 WHEN j.dedup LIKE 'digest:%' THEN 0 ELSE 1 END";

/** Measured backlog, suppression reasons, delivery latency and claim (model) calls. */
export function report(s: Store): NotifyReport {
  const stats = attachedStores.has(s)
    ? new Map(
        s
          .all<{ key: string; value: number }>(
            "SELECT key,value FROM notify_db.notify_stats WHERE project=?",
            s.project,
          )
          .map((r) => [r.key, r.value]),
      )
    : new Map<string, number>();
  const suppressed: Record<string, number> = {};
  for (const row of s.all<{ detail: string; n: number }>(
    "SELECT detail,count(*) n FROM audit_log WHERE project=? AND action='suppress' GROUP BY detail",
    s.project,
  ))
    suppressed[row.detail] = row.n;
  const rows = s.all<{
    job: string;
    agent: string;
    priority: number;
    due: number;
    claimed: number;
    fact: string;
  }>(
    "SELECT j.id job,j.agent agent," +
      priorityExpr +
      " priority,j.due due,min(a.at) claimed,e.fact fact " +
      "FROM jobs j JOIN audit_log a ON a.project=j.project AND a.action='claim' AND a.ref=j.id " +
      "JOIN events e ON e.project=j.project AND e.id=json_extract(j.inputs,'$[0]') " +
      "WHERE j.project=? GROUP BY j.id ORDER BY claimed",
    s.project,
  );
  const deliveries: Delivery[] = rows.map((row) => {
    const fact = JSON.parse(row.fact) as Fact;
    return {
      job: row.job,
      agent: row.agent,
      event: fact.id,
      type: fact.type,
      tier: row.priority >= 2 ? "critical" : row.priority === 1 ? "work" : "discussion",
      priority: row.priority,
      enqueuedAt: row.due,
      claimedAt: row.claimed,
      latencyMs: Math.max(0, row.claimed - row.due),
    };
  });
  const critical = deliveries.filter((d) => d.tier === "critical");
  const totalCritical = s.one<{ n: number }>(
    "SELECT count(*) n FROM jobs WHERE project=? AND dedup LIKE 'critical:%'",
    s.project,
  )!.n;
  const ready = s.one<{ n: number }>(
    "SELECT count(*) n FROM jobs WHERE project=? AND state='ready'",
    s.project,
  )!.n;
  const running = s.one<{ n: number }>(
    "SELECT count(*) n FROM jobs WHERE project=? AND state='running'",
    s.project,
  )!.n;
  const pending = attachedStores.has(s)
    ? s.one<{ n: number }>(
        "SELECT count(*) n FROM notify_db.notify_pending WHERE project=?",
        s.project,
      )!.n
    : 0;
  const undelivered = s.one<{ n: number }>(
    "SELECT count(*) n FROM jobs WHERE project=? AND dedup LIKE 'critical:%' AND state IN ('ready','running')",
    s.project,
  )!.n;
  return {
    project: s.project,
    queue: {
      ready,
      running,
      pending,
      peakReady: stats.get("peak_ready") ?? ready,
      peakBacklog: stats.get("peak_backlog") ?? ready + running,
      peakPending: stats.get("peak_pending") ?? pending,
    },
    suppressed,
    modelCalls: s.one<{ n: number }>(
      "SELECT count(*) n FROM audit_log WHERE project=? AND action='claim'",
      s.project,
    )!.n,
    deliveries,
    critical: {
      total: totalCritical,
      delivered: critical.length,
      undelivered,
      maxLatencyMs: critical.length
        ? Math.max(...critical.map((d) => d.latencyMs))
        : null,
    },
  };
}
