import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import type { Database, Statement, SQLQueryBindings as Value } from "bun:sqlite";
import type { Fact, Subscription } from "./types";
import type { Store } from "./storage";
import { trustedWebPost, webPostDelivery, webPostTier, type WebPostAudit } from "./web-post";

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
  dropSidecarStatements(s);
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
    else {
      db.exec("DETACH DATABASE notify_db");
      dropSidecarStatements(s);
    }
  } catch (error) {
    try {
      db.exec("DETACH DATABASE notify_db");
    } catch {
      /* ignore detach error */
    }
    dropSidecarStatements(s);
    throw error;
  }
}

/**
 * Detach the notify sidecar and checkpoint the board WAL so closing the Store
 * cannot leave board.sqlite dependent on an unflushed -wal file. Paired restore
 * and file copies assume the main database is self-contained after Board.close().
 *
 * Merge note (#10+#12): without this, Board.close after notify.attach leaves a
 * tiny board.sqlite + large -wal; interrupted cost paired-restore then removes
 * the -wal and cost-control tests 21/22 fail with a schema-version error instead
 * of COST_RESTORE_INVALID. Main (no notify attach) does not hit this.
 */
export function detach(s: Store) {
  if (!attachedStores.has(s)) return;
  const db = s.database();
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    /* best-effort checkpoint before detach */
  }
  try {
    db.exec("DETACH DATABASE notify_db");
  } catch {
    /* ignore detach error */
  }
  attachedStores.delete(s);
  dropSidecarStatements(s);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    /* best-effort checkpoint after detach */
  }
}

/**
 * Bun caches statements created through db.query() in a small per-connection cache
 * (about 20 entries). The notify sidecar adds enough distinct statements to overflow it,
 * which made every board statement recompile on each call. notify therefore keeps its own
 * prepared statements, created with db.prepare(), outside that cache.
 * Statements naming notify_db are dropped whenever the sidecar is detached or re-attached.
 */
const prepared = new WeakMap<Database, Map<string, Statement>>();
const sidecarStatements = new WeakSet<Statement>();

function statement(s: Store, sql: string): Statement {
  const db = s.database();
  let cache = prepared.get(db);
  if (!cache) prepared.set(db, (cache = new Map()));
  let st = cache.get(sql);
  if (!st) {
    st = db.prepare(sql);
    cache.set(sql, st);
    if (sql.includes("notify_db")) sidecarStatements.add(st);
  }
  return st;
}

function dropSidecarStatements(s: Store) {
  const cache = prepared.get(s.database());
  if (!cache) return;
  for (const [sql, st] of cache) if (sidecarStatements.has(st)) cache.delete(sql);
}

function qOne<T>(s: Store, sql: string, ...args: Value[]): T | null {
  return statement(s, sql).get(...(args as never[])) as T | null;
}
function qAll<T>(s: Store, sql: string, ...args: Value[]): T[] {
  return statement(s, sql).all(...(args as never[])) as T[];
}
function qRun(s: Store, sql: string, ...args: Value[]): number {
  return statement(s, sql).run(...(args as never[])).changes;
}

/**
 * The notify sidecar is a cache that board.sqlite can fully rebuild.
 * 1. Drop pending rows whose event no longer exists (board rolled back independently).
 * 2. Rebuild work and critical wakes that should exist but have neither a job nor a
 *    pending row, e.g. after the sidecar was deleted. Discussion is never rebuilt.
 *
 * Rebuilds are incremental. notify_stats["rebuild_seq"] is the per-project watermark:
 * the highest seq already checked. It lives in the sidecar, so losing or recreating the
 * sidecar loses the watermark and forces one full rebuild. A normal flush or claim only
 * checks events routed after the watermark. Pending rows are released by flush as before.
 *
 * The watermark relies on dispatch routing events in ascending seq order (router.dispatch):
 * once an event is routed, every earlier event of the project has already been routed.
 * If events could be routed out of order, advancing the watermark could skip an event that
 * is routed later, and this logic would have to change.
 */
const WATERMARK = "rebuild_seq";

export function reconcile(s: Store) {
  qRun(s,
    "DELETE FROM notify_db.notify_pending WHERE project=? " +
      "AND NOT EXISTS (SELECT 1 FROM main.events e WHERE e.project=notify_pending.project AND e.id=notify_pending.event)",
    s.project,
  );
  const saved = qOne<{ value: number }>(s,
    "SELECT value FROM notify_db.notify_stats WHERE project=? AND key=?",
    s.project,
    WATERMARK,
  );
  // Highest seq of the contiguous routed prefix. This watermark is valid only because
  // dispatch routes events in seq order.
  const prefix = qOne<{ n: number | null }>(s,
    "SELECT min(seq) n FROM events WHERE project=? AND routed=0",
    s.project,
  )!.n;
  const top =
    prefix === null
      ? qOne<{ n: number }>(s,
          "SELECT coalesce(max(seq),0) n FROM events WHERE project=?",
          s.project,
        )!.n
      : prefix - 1;
  let from = saved ? saved.value : 0;
  // A watermark beyond the board history means board.sqlite was rolled back: recheck everything.
  if (from > top) from = 0;
  if (saved && from === saved.value && top <= from) return;
  rebuild(s, from);
  qRun(s,
    "INSERT INTO notify_db.notify_stats(project,key,value) VALUES (?,?,?) " +
      "ON CONFLICT(project,key) DO UPDATE SET value=excluded.value",
    s.project,
    WATERMARK,
    top,
  );
}

interface RebuildRule {
  agent: string;
  after: number;
  through: number | null;
  spec: string;
}

type DeliveredInputs = Map<string, Set<unknown>>;

// Delivered means any job of this member, whatever its dedup prefix or state, carries the event.
// The dedup probe uses the (project,agent,dedup) index. On a miss, check the inputs of every
// other job of the member: join:, digest:, legacy and NULL dedups, and any event:/critical: job
// whose inputs differ from its dedup. Those inputs are loaded once per member per rebuild.
function hasJob(s: Store, agent: string, event: string, cache: DeliveredInputs) {
  if (
    qOne(s,
      "SELECT 1 FROM jobs WHERE project=? AND agent=? AND dedup IN (?, ?) LIMIT 1",
      s.project,
      agent,
      "event:" + event,
      "critical:" + event,
    )
  )
    return true;
  let delivered = cache.get(agent);
  if (!delivered) {
    delivered = new Set(
      qAll<{ value: unknown }>(s,
        "SELECT x.value AS value FROM jobs j, json_each(j.inputs) x " +
          "WHERE j.project=? AND j.agent=? AND (" +
          "j.dedup IS NULL OR " +
          "(j.dedup IS NOT ('event:' || x.value) AND j.dedup IS NOT ('critical:' || x.value)))",
        s.project,
        agent,
      ).map((r) => r.value),
    );
    cache.set(agent, delivered);
  }
  return delivered.has(event);
}

function rebuild(s: Store, from: number) {
  const policy = policyOf(s);
  const now = (policy.now ?? Date.now)();
  const rules = qAll<RebuildRule>(s,
    "SELECT agent, after_seq after, through_seq through, spec FROM rules WHERE project=? ORDER BY id",
    s.project,
  );
  if (
    !rules.length &&
    !qOne(s,
      "SELECT 1 FROM events WHERE project=? AND routed=1 AND seq>? AND substr(request,1,8)='webpost:' LIMIT 1",
      s.project,
      from,
    )
  )
    return;
  const modes = new Map(
    qAll<{ agent: string; mode: string; discard: number }>(s,
        "SELECT agent, mode, discard_through discard FROM agents WHERE project=?",
        s.project,
      )
      .map((a) => [a.agent, a]),
  );
  // Load shed markers once instead of probing audit_log (indexed only by project) per event.
  const shed = new Set(
    qAll<{ agent: string | null; ref: string | null }>(s,
        "SELECT agent, ref FROM audit_log WHERE project=? AND action='notify_shed'",
        s.project,
      )
      .map((r) => r.agent + "\u0000" + r.ref),
  );
  // Jobs created later in this rebuild use event:/critical: dedups and are found by the fast path.
  const delivered: DeliveredInputs = new Map();
  const events = qAll<{ seq: number; fact: string }>(s,
    "SELECT seq, fact FROM events WHERE project=? AND routed=1 AND seq>? ORDER BY seq",
    s.project,
    from,
  );
  for (const { seq, fact } of events) {
    const event = JSON.parse(fact) as Fact;
    const web: WebPostAudit | null = event.provenance ? trustedWebPost(s, event) : null;
    const tier = web ? webPostTier(web) : tierOf(policy, event);
    if (tier === "discussion") continue;
    const agents = new Set<string>();
    if (web) {
      for (const agent of webPostDelivery(s, seq, web).agents) agents.add(agent);
    } else for (const rule of rules) {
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
      if (hasJob(s, agent, event.id, delivered)) continue;
      if (
        qOne(s,
          "SELECT 1 FROM notify_db.notify_pending WHERE project=? AND agent=? AND event=?",
          s.project,
          agent,
          event.id,
        )
      )
        continue;
      // Intentionally shed by pendingLimit: recorded in board.sqlite, so it survives sidecar loss.
      if (shed.has(agent + "\u0000" + event.id)) continue;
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
type TierFact = Pick<Fact, "topic" | "type" | "summary"> & Partial<Pick<Fact, "parents">>;

export function defaultTier(fact: TierFact): Tier {
  if (criticalType.test(fact.type)) return "critical";
  if (/^goal\./i.test(fact.type)) {
    if (terminalText.test(fact.summary)) return "critical";
    return "work";
  }
  if (workType.test(fact.type)) return "work";
  if (fact.topic === "room") return "discussion";
  // Non-room replies and agent outputs are discussion only for discussion-class types.
  // Custom and unknown types stay work, including agent outputs that carry parents.
  if (
    Array.isArray(fact.parents) &&
    fact.parents.length > 0 &&
    /^(discussion|note)([._-]|$)/i.test(fact.type)
  )
    return "discussion";
  return "work";
}

export function tierOf(policy: Policy, fact: TierFact): Tier {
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
  return qOne<{ n: number }>(s,
    "SELECT count(*) n FROM jobs WHERE project=? AND agent=? AND state IN ('ready','running')",
    s.project,
    agent,
  )!.n;
}

function countReady(s: Store, agent: string | null) {
  return qOne<{ n: number }>(s,
    agent === null
      ? "SELECT count(*) n FROM jobs WHERE project=? AND state='ready'"
      : "SELECT count(*) n FROM jobs WHERE project=? AND agent=? AND state='ready'",
    ...(agent === null ? [s.project] : [s.project, agent]),
  )!.n;
}

function pendingCount(s: Store, agent: string) {
  return qOne<{ n: number }>(s,
    "SELECT count(*) n FROM notify_db.notify_pending WHERE project=? AND agent=?",
    s.project,
    agent,
  )!.n;
}

function ensureMember(s: Store, agent: string) {
  qRun(s,
    "INSERT OR IGNORE INTO notify_db.notify_member(project,agent) VALUES (?,?)",
    s.project,
    agent,
  );
  return qOne<{ level: number; backoff_until: number; last_grant: number }>(s,
    "SELECT level,backoff_until,last_grant FROM notify_db.notify_member WHERE project=? AND agent=?",
    s.project,
    agent,
  )!;
}

function touchGrant(s: Store, agent: string) {
  const next = qOne<{ n: number }>(s,
    "SELECT coalesce(max(last_grant),0)+1 n FROM notify_db.notify_member WHERE project=?",
    s.project,
  )!.n;
  qRun(s,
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
  qRun(s,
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
  const inserted = qRun(s,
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
  qRun(s,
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
  const inserted = qRun(s,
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
    qRun(s,
      "DELETE FROM notify_db.notify_seen WHERE project=? AND at<?",
      s.project,
      now - policy.dedupWindowMs * 2,
    );
}

function bump(s: Store, key: string, value: number) {
  qRun(s,
    "INSERT INTO notify_db.notify_stats(project,key,value) VALUES (?,?,?) " +
      "ON CONFLICT(project,key) DO UPDATE SET value=max(value,excluded.value)",
    s.project,
    key,
    value,
  );
}

export function observe(s: Store) {
  if (!attachedStores.has(s)) return;
  const ready = qOne<{ n: number }>(s,
    "SELECT count(*) n FROM jobs WHERE project=? AND state='ready'",
    s.project,
  )!.n;
  const running = qOne<{ n: number }>(s,
    "SELECT count(*) n FROM jobs WHERE project=? AND state='running'",
    s.project,
  )!.n;
  const pending = qOne<{ n: number }>(s,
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
export function routeEvent(s: Store, event: Fact, agents: string[], fixedTier?: Tier) {
  if (!agents.length) return;
  const policy = policyOf(s);
  const now = (policy.now ?? Date.now)();
  cleanupSeen(s, policy, now);
  const tier = fixedTier ?? tierOf(policy, event);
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
    const seen = qOne<{ at: number }>(s,
      "SELECT at FROM notify_db.notify_seen WHERE project=? AND workflow=? AND type=? AND digest=?",
      s.project,
      event.workflow,
      event.type,
      digest,
    );
    if (seen && now - seen.at <= policy.dedupWindowMs) duplicate = true;
    else
      qRun(s,
        "INSERT OR REPLACE INTO notify_db.notify_seen(project,workflow,type,digest,at) VALUES (?,?,?,?,?)",
        s.project,
        event.workflow,
        event.type,
        digest,
        now,
      );
  }
  for (const agent of agents) {
    // G5 already created the internal manager's critical new-project job for this event.
    // Do not also fold that same event into a discussion digest.
    if (
      event.topic === "room" &&
      event.type === "project.new" &&
      qOne(
        s,
        "SELECT 1 FROM jobs WHERE project=? AND agent=? AND dedup=? LIMIT 1",
        s.project,
        agent,
        "new-project:" + event.id + ":" + agent,
      )
    )
      continue;
    if (duplicate) {
      s.record("suppress", agent, event.id, "duplicate");
      continue;
    }
    defer(s, event, agent, "discussion", "discussion_merged", now, policy);
  }
  observe(s);
}

function pendingRows(s: Store, agent: string): PendingRow[] {
  return qAll<PendingRow>(s,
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
  grantedThisFlush: Set<string>,
): boolean {
  const principal = qOne<{ mode: string }>(s,
    "SELECT mode FROM agents WHERE project=? AND agent=?",
    s.project,
    agent,
  );
  if (!principal) return false;
  const rows = pendingRows(s, agent);
  if (!rows.length) return false;
  if (principal.mode === "stopped") {
    for (const row of rows) {
      qRun(s,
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
    // Rule: if this flush released a wake for the member and the queue became full because of
    // it, do not add another backoff. If the member's queue was already full when this flush
    // started, back off as before.
    if (!grantedThisFlush.has(agent) && !backedOffThisFlush.has(agent)) {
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
    qRun(s,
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
        qRun(s,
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
  const grantedThisFlush = new Set<string>();
  let granted = 0;
  while (true) {
    const agents = qAll<{ agent: string }>(s,
      "SELECT p.agent agent FROM notify_db.notify_pending p " +
        "LEFT JOIN notify_db.notify_member m ON m.project=p.project AND m.agent=p.agent " +
        "WHERE p.project=? GROUP BY p.agent ORDER BY coalesce(m.last_grant,0), p.agent",
      s.project,
    );
    if (!agents.length) break;
    let roundGranted = 0;
    for (const { agent } of agents) {
      if (grantOne(s, policy, agent, now, backedOffThisFlush, grantedThisFlush)) {
        grantedThisFlush.add(agent);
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
  return qAll<PendingRow>(s,
    agent === undefined
      ? "SELECT agent,event,tier,workflow,topic,type,goal,at,reason FROM notify_db.notify_pending WHERE project=? ORDER BY at,rowid"
      : "SELECT agent,event,tier,workflow,topic,type,goal,at,reason FROM notify_db.notify_pending WHERE project=? AND agent=? ORDER BY at,rowid",
    ...(agent === undefined ? [s.project] : [s.project, agent]),
  );
}

/** Drop buffered discussion of an ended goal so it cannot resurrect after terminal. */
export function endDiscussion(s: Store, goal: string, host: string) {
  if (!attachedStores.has(s)) return 0;
  const rows = qAll<{ agent: string; event: string }>(s,
    "SELECT p.agent agent,p.event event FROM notify_db.notify_pending p JOIN main.events e ON e.id=p.event " +
      "WHERE p.project=? AND p.tier='discussion' " +
      "AND json_extract(e.fact,'$.goal')=? AND e.author<>?",
    s.project,
    goal,
    host,
  );
  for (const row of rows) {
    qRun(s,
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
  "CASE WHEN j.dedup LIKE 'critical:%' OR j.dedup LIKE 'new-project:%' THEN 2 WHEN j.dedup LIKE 'digest:%' THEN 0 ELSE 1 END";

/** Measured backlog, suppression reasons, delivery latency and claim (model) calls. */
export function report(s: Store): NotifyReport {
  const stats = attachedStores.has(s)
    ? new Map(
        qAll<{ key: string; value: number }>(s,
            "SELECT key,value FROM notify_db.notify_stats WHERE project=?",
            s.project,
          )
          .map((r) => [r.key, r.value]),
      )
    : new Map<string, number>();
  const suppressed: Record<string, number> = {};
  for (const row of qAll<{ detail: string; n: number }>(s,
    "SELECT detail,count(*) n FROM audit_log WHERE project=? AND action='suppress' GROUP BY detail",
    s.project,
  ))
    suppressed[row.detail] = row.n;
  const rows = qAll<{
    job: string;
    agent: string;
    priority: number;
    due: number;
    claimed: number;
    fact: string;
  }>(s,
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
  const totalCritical = qOne<{ n: number }>(s,
    "SELECT count(*) n FROM jobs WHERE project=? AND (dedup LIKE 'critical:%' OR dedup LIKE 'new-project:%')",
    s.project,
  )!.n;
  const ready = qOne<{ n: number }>(s,
    "SELECT count(*) n FROM jobs WHERE project=? AND state='ready'",
    s.project,
  )!.n;
  const running = qOne<{ n: number }>(s,
    "SELECT count(*) n FROM jobs WHERE project=? AND state='running'",
    s.project,
  )!.n;
  const pending = attachedStores.has(s)
    ? qOne<{ n: number }>(s,
        "SELECT count(*) n FROM notify_db.notify_pending WHERE project=?",
        s.project,
      )!.n
    : 0;
  const undelivered = qOne<{ n: number }>(s,
    "SELECT count(*) n FROM jobs WHERE project=? AND (dedup LIKE 'critical:%' OR dedup LIKE 'new-project:%') AND state IN ('ready','running')",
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
    modelCalls: qOne<{ n: number }>(s,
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

/**
 * G5: notify managers subscribed to room/project.new, inside the transaction that writes the fact.
 * Dedup key per design: new-project:<factId>:<member>. Internal managers get a ready job with that
 * dedup; external managers read the event by polling (or webhook), so only the audit is written.
 * Each member is notified once: an existing job with the dedup key, or an existing
 * project.new_notified audit row for that key, means already notified.
 */
export function notifyNewProjectManagers(s: Store, event: Fact): void {
  if (event.topic !== "room" || event.type !== "project.new") return;
  const hasTable = (name: string) =>
    !!s.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name);
  const hasAppointments = hasTable("contract_appointments");
  if (!hasAppointments) return;
  const hasClientMembers = hasTable("client_members");
  const rules = s.all<{ agent: string; spec: string }>(
    "SELECT agent,spec FROM rules WHERE project=? AND through_seq IS NULL ORDER BY id",
    s.project,
  );
  const subscribers = new Set<string>();
  for (const rule of rules) {
    let spec: Subscription;
    try {
      spec = JSON.parse(rule.spec) as Subscription;
    } catch {
      continue;
    }
    const filters = Array.isArray(spec.all) ? spec.all : [];
    const matches = filters.some(
      (f) =>
        f.topic === "room" &&
        f.type === "project.new" &&
        (f.from === undefined || f.from === event.author),
    );
    if (matches) subscribers.add(rule.agent);
  }
  for (const agent of [...subscribers].sort()) {
    const manager = s.one(
      "SELECT 1 FROM contract_appointments WHERE project=? AND agent=? AND role='manager' AND revoked_at IS NULL LIMIT 1",
      s.project,
      agent,
    );
    if (!manager) continue;
    const key = "new-project:" + event.id + ":" + agent;
    const external =
      hasClientMembers &&
      !!s.one(
        "SELECT 1 FROM client_members WHERE project=? AND employee=? AND origin='external' LIMIT 1",
        s.project,
        agent,
      );
    if (external) {
      const seen = s.one(
        "SELECT 1 FROM audit_log WHERE project=? AND action='project.new_notified' AND agent=? AND ref=? LIMIT 1",
        s.project,
        agent,
        key,
      );
      if (seen) continue;
      s.record("project.new_notified", agent, key, JSON.stringify({ event: event.id, channel: "poll" }));
      continue;
    }
    const inserted = s.run(
      "INSERT INTO jobs(id,project,agent,workflow,dedup,inputs,state,due) VALUES (?,?,?,?,?,?,'ready',?) ON CONFLICT(project,agent,dedup) DO NOTHING",
      crypto.randomUUID(),
      s.project,
      agent,
      event.workflow,
      key,
      JSON.stringify([event.id]),
      Date.now(),
    );
    if (inserted) {
      s.record(
        "project.new_notified",
        agent,
        key,
        JSON.stringify({ event: event.id, channel: "job", tier: "critical" }),
      );
    }
  }
}
