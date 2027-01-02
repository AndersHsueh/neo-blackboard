import * as supervision from "./supervision";
import type {
  Fact,
  Grant,
  Job,
  Mode,
  Result,
  Subscription,
  TurnContext,
  UsageReceipt,
} from "./types";
import { CostLedger, TurnReceipts, costLedgerPath } from "./cost";
import { BOARD_KNOWLEDGE_SCHEMA_VERSION, Store, type MigrateOptions, type Options as StoreOptions } from "./storage";
import { ContractsV2 } from "./contracts-v2";
import { append, name, normalizeGrant, principal } from "./contracts";
import * as router from "./router";
import * as inbox from "./inbox";
import * as notify from "./notify";
import * as schedule from "./schedule";
import * as external from "./external";
import { isValidWebPostProof } from "./identity";
import { writeWebPost } from "./web-post-store";
import type { WebPostWrite } from "./web-post";
import {
  isValidNewProjectProof,
  isNewProjectPayload,
  parseNewProjectText,
} from "./identity";
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname, resolve } from "node:path";

interface Summary {
  id: string;
  agent: string;
  state: "ready" | "running" | "done" | "dead" | "cancelled";
  workflow: string;
  attempt: number;
  reason: string | null;
}
interface RecordRow {
  at: number;
  action: string;
  agent: string | null;
  ref: string | null;
  detail: string;
}

export interface BoardOptions extends StoreOptions {
  contractLeaseMs?: number;
  now?: () => number;
  notify?: notify.NotifyPolicy;
}

// Privileged host API. Only Input crosses the process boundary.
export class Board {
  private s: Store;
  private attachedContracts?: ContractsV2;
  private readonly contractOptions: { leaseMs?: number; now?: () => number };
  private turns = new WeakMap<Job, inbox.PendingTurn>();
  private listeners = new Set<() => void>();
  private watcher?: FSWatcher;
  private ledger?: CostLedger;
  private ownedCost?: CostLedger;
  private receipts = new TurnReceipts();
  constructor(
    private readonly path: string,
    readonly project: string,
    options: BoardOptions = {},
  ) {
    const { contractLeaseMs, now, notify: notifyPolicy, ...storeOptions } = options;
    this.s = new Store(path, name(project), storeOptions);
    this.contractOptions = { leaseMs: contractLeaseMs, now };
    try {
      // Corrupt notify sidecars throw here; cost discovery failures also land here.
      // Either way close the board Store (and any owned cost ledger) before rethrowing.
      notify.configure(this.s, notifyPolicy);
      this.discoverCost();
    } catch (error) {
      this.ownedCost?.close();
      notify.detach(this.s);
      this.s.close();
      throw error;
    }
  }
  /** Contract access requires an explicit migration to board schema v5. */
  get contracts(): ContractsV2 {
    if (this.attachedContracts) {
      this.attachedContracts.requireSchema();
      return this.attachedContracts;
    }
    this.attachedContracts = ContractsV2.attach(this.s, {
      leaseMs: this.contractOptions.leaseMs,
      now: this.contractOptions.now,
    });
    return this.attachedContracts;
  }
  /** Explicit v4 -> v5 migration of an existing database file. */
  static migrate(dbPath: string, options: MigrateOptions = {}) {
    return Store.migrate(dbPath, options);
  }
  /** Explicit migration of this open board, including in-memory boards. */
  migrate(options: MigrateOptions = {}) {
    return this.s.migrate(options);
  }
  get schemaVersion() {
    return this.s.schemaVersion;
  }
  get migration() {
    return this.s.migration;
  }
  static rollback(path: string, backupFile: string) {
    Store.rollback(path, backupFile);
  }
  /** Roll back to an older schema version using that version's snapshot (<db>.v<to>.bak or backupFile). */
  static rollbackTo(path: string, to: number, backupFile?: string) {
    return Store.rollbackTo(path, to, backupFile);
  }
  get leaseMs() {
    return this.s.policy.leaseMs;
  }
  /** Attach the separate inference-fee ledger. Principal and fees stay isolated. */
  attachCost(ledger: CostLedger) {
    if (ledger.project !== this.project)
      throw Error("cost ledger project mismatch");
    if (
      this.path !== ":memory:" &&
      this.path !== "" &&
      resolve(ledger.path) !== resolve(costLedgerPath(this.path))
    )
      throw Error("board cost ledger must use " + costLedgerPath(this.path));
    if (this.ownedCost && this.ownedCost !== ledger) this.ownedCost.close();
    if (this.ownedCost !== ledger) this.ownedCost = undefined;
    this.ledger = ledger;
    this.reconcileCost();
  }
  /** A persisted default sidecar remains authoritative after restart. */
  private discoverCost() {
    if (this.ledger) return;
    const ledger = CostLedger.discover(this.path, this.project);
    if (!ledger) return;
    this.ownedCost = ledger;
    try {
      this.ledger = ledger;
      this.reconcileCost();
    } catch (error) {
      this.ledger = undefined;
      this.ownedCost = undefined;
      ledger.close();
      throw error;
    }
  }
  reconcileCost() {
    this.discoverCost();
    const ledger = this.ledger;
    if (!ledger) throw Error("cost ledger not attached");
    return this.s.write(() => this.receipts.reconcile(ledger, this.s));
  }
  hasCostLedger() {
    this.discoverCost();
    return !!this.ledger;
  }
  costSummary() {
    if (!this.ledger) throw Error("cost ledger not attached");
    return this.ledger.summary();
  }
  costDecision(actor: string, action: string, detail: Record<string, unknown> = {}) {
    if (!this.ledger) throw Error("cost ledger not attached");
    const summary = this.ledger.decide(actor, action, detail);
    this.wake();
    return summary;
  }
  inferencePaused() {
    this.discoverCost();
    return this.ledger?.isPaused() ?? false;
  }
  // Watch the directory since SQLite may replace its WAL. A notification is only
  // a hint. Runtime still scans for missed writes, expired leases and retries.
  onWake(fn: () => void) {
    this.listeners.add(fn);
    if (!this.watcher && this.path !== ":memory:") {
      const file = resolve(this.path),
        wal = basename(file) + "-wal";
      try {
        this.watcher = watch(dirname(file), { persistent: false }, (_, entry) => {
          if (entry === wal) this.wake();
        });
        this.watcher.on("error", () => this.unwatch());
      } catch {
        /* Some filesystems have no watch support. */
      }
    }
    return () => {
      this.listeners.delete(fn);
      if (!this.listeners.size) this.unwatch();
    };
  }
  private unwatch() {
    this.watcher?.close();
    this.watcher = undefined;
  }
  private wake() {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        console.error("board wake callback failed");
      }
    }
  }
  register(grant: Grant) {
    const g = normalizeGrant(grant),
      config = JSON.stringify(g),
      s = this.s;
    s.write(() => {
      const old = s.one<{ config: string }>(
        "SELECT config FROM agents WHERE project=? AND agent=?",
        this.project,
        g.agent,
      );
      if (old) {
        if (old.config !== config) throw Error("grant conflict");
        return;
      }
      s.run(
        "INSERT INTO agents(project,agent,mode,config) VALUES (?,?,'active',?)",
        this.project,
        g.agent,
        config,
      );
      s.record("register", g.agent, null);
    });
  }
  subscribe(rule: Subscription) {
    this.s.write(() => router.subscribe(this.s, rule));
  }
  unsubscribe(agent: string, rule: string) {
    this.s.write(() => router.unsubscribe(this.s, agent, rule));
  }
  publish(agent: string, result: Result, key: string, previousId?: string, goal?: string) {
    if (typeof key !== "string" || !key.trim()) throw Error("invalid key");
    if (isNewProjectPayload(result.topic, result.type, result.summary)) {
      throw Error("FORBIDDEN: 只有已认证的人类成员可以发布 #新项目#");
    }
    const event = this.s.write(() =>
      append(this.s, agent, result, "external:" + key, [], previousId, goal),
    );
    this.wake();
    return event;
  }
  /** Verified human-only entry for publishing #新项目# facts (#25). */
  publishNewProjectAsHuman(humanMemberId: string, result: Result, key: string, proof: symbol) {
    if (!isValidNewProjectProof(proof)) {
      throw Error("FORBIDDEN: 只有已认证的人类成员可以发布 #新项目#");
    }
    if (typeof key !== "string" || !key.trim()) throw Error("invalid key");
    parseNewProjectText(result.summary);
    const event = this.s.write(() => {
      const existing = this.s.one<{ config: string }>(
        "SELECT config FROM agents WHERE project=? AND agent=?",
        this.project,
        humanMemberId,
      );
      if (!existing) {
        const g = normalizeGrant({
          agent: humanMemberId,
          read: [result.topic],
          publish: [result.topic],
        });
        this.s.run(
          "INSERT INTO agents(project,agent,mode,config) VALUES (?,?,'active',?)",
          this.project,
          g.agent,
          JSON.stringify(g),
        );
        this.s.record("register", g.agent, null);
      }
      const fact = append(this.s, humanMemberId, result, "external:" + key, [], undefined, undefined);
      notify.notifyNewProjectManagers(this.s, fact);
      return fact;
    });
    this.wake();
    return event;
  }
  /** Dedicated human web-post entry (#32). Uses a proof distinct from project creation. */
  publishWebPostAsHuman(humanMemberId: string, write: WebPostWrite, proof: symbol) {
    if (!isValidWebPostProof(proof))
      throw Error("FORBIDDEN: 只有已认证的人类成员可以发布网页帖子");
    const result = writeWebPost(this.s, humanMemberId, write, proof);
    if (result.created) this.wake();
    return result;
  }
  reply(agent: string, parent: string, result: Result, key: string) {
    if (!key.trim()) throw Error("invalid key");
    if (isNewProjectPayload(result.topic, result.type, result.summary)) {
      throw Error("FORBIDDEN: 只有已认证的人类成员可以发布 #新项目#");
    }
    const fact = supervision.respond(this.s, agent, parent, result, key);
    this.wake();
    return fact;
  }
  defineSchedule(input: schedule.ScheduleInput, now = Date.now()) {
    return this.s.write(() => schedule.defineSchedule(this.s, input, now));
  }
  setScheduleEnabled(id: string, enabled: boolean, now = Date.now()) {
    return this.s.write(() => schedule.setScheduleEnabled(this.s, id, enabled, now));
  }
  removeSchedule(id: string, now = Date.now()) {
    return this.s.write(() => schedule.removeSchedule(this.s, id, now));
  }
  schedules() {
    return this.s.read(() => schedule.listSchedules(this.s));
  }
  scheduleFires(id?: string) {
    return this.s.read(() => schedule.listFires(this.s, id));
  }
  // Fire due schedules and wake Runtime only after the transaction commits.
  tickSchedules(now = Date.now()) {
    const fired = this.s.write(() => schedule.tickSchedules(this.s, now, () => this.contracts));
    if (fired.length) this.wake();
    return fired;
  }
  registerExternalSource(input: external.ExternalSourceInput) {
    return this.s.write(() => external.registerSource(this.s, input));
  }
  setExternalSourceEnabled(source: string, enabled: boolean) {
    return this.s.write(() => external.setSourceEnabled(this.s, source, enabled));
  }
  externalSources() {
    return this.s.read(() => external.listSources(this.s));
  }
  // Restricted external entry: authenticated and validated facts join the same outbox.
  ingestExternalEvent(event: external.SignedExternalEvent, now = Date.now()) {
    const fact = this.s.write(() => external.ingest(this.s, event, now, () => this.contracts));
    this.wake();
    return fact;
  }
  // One Room owns the mailbox. Count committed publications, including new
  // roots, without loading their bodies. A replay is still checked by append.
  discussionFull(
    host: string,
    goal: string | undefined,
    limit: number,
    author: string,
    request: string,
  ) {
    return this.s.read(() => {
      if (
        this.s.one(
          "SELECT 1 FROM events WHERE project=? AND author=? AND request IN (?,?)",
          this.project,
          author,
          "external:" + request,
          "reply:" + request,
        )
      )
        return false;
      return (
        this.s.one<{ n: number }>(
          `SELECT count(*) n FROM events
        WHERE project=? AND author<>? AND json_extract(fact,'$.topic')='room'
        AND json_extract(fact,'$.goal') IS ?`,
          this.project,
          host,
          goal ?? null,
        )!.n >= limit
      );
    });
  }
  reserveCommand(
    agent: string,
    key: string,
    body: string,
    limit: number,
    perActor = limit,
    identity = agent,
  ) {
    return supervision.reserve(this.s, agent, key, body, limit, perActor, identity);
  }
  noticeOnce(key: string) {
    return this.s.write(() => supervision.mark(this.s, key));
  }
  alerts(waitMs = 300000, now = Date.now(), deadOwner = "host") {
    return supervision.alerts(this.s, waitMs, now, deadOwner);
  }
  dispatch(limit = 64) {
    notify.attach(this.s);
    this.discoverCost();
    if (this.ledger?.needsReconcile(this.s)) this.reconcileCost();
    const n = this.s.write(() => router.dispatch(this.s, limit));
    if (n) this.wake();
    return n;
  }
  // Bound rooms close pending discussion after a terminal goal. Keep receipts,
  // facts and the final system notification. No cancellation of running turns.
  closeDiscussion(goal: string, host: string) {
    const s = this.s;
    notify.attachIfPresent(s);
    return s.write(() => {
      // Room and other topics differ on purpose: a goal's room exists only for that goal, so every
      // queued non-host job in it loses meaning and is cancelled. On other topics work jobs come
      // from real results or deliverables and may outlive the discussion, so only unclaimed
      // discussion digests are cancelled; work and critical jobs remain available.
      const jobs = s.all<{ id: string; agent: string; dedup: string }>(
        `SELECT jobs.id,jobs.agent,jobs.dedup FROM jobs
         WHERE jobs.project=? AND jobs.state='ready' AND EXISTS (
           SELECT 1 FROM events e WHERE e.id=json_extract(jobs.inputs,'$[0]')
           AND e.author<>? AND json_extract(e.fact,'$.goal')=?
           AND (json_extract(e.fact,'$.topic')='room' OR substr(jobs.dedup,1,7)='digest:')
         )
         ORDER BY jobs.rowid`,
        s.project,
        host,
        goal,
      );
      let count = 0;
      for (const job of jobs) {
        const changed = s.run(
          "UPDATE jobs SET state='cancelled',reason='goal ended' WHERE project=? AND id=? AND state='ready'",
          s.project,
          job.id,
        );
        if (changed) {
          count += changed;
          if (job.dedup.startsWith("digest:")) s.record("suppress", job.agent, job.id, "goal_ended");
        }
      }
      notify.endDiscussion(s, goal, host);
      if (count) s.record("close_discussion", host, goal, String(count));
      return count;
    });
  }
  claim(agent: string, priorityAuthor?: string, onlyPriority = false) {
    // A deleted sidecar is recreated here and rebuilt from board.sqlite by reconcile.
    notify.attach(this.s);
    this.discoverCost();
    const ledger = this.ledger;
    if (!ledger)
      return this.s.write(() => {
        notify.flush(this.s);
        return inbox.claim(this.s, agent, priorityAuthor, onlyPriority);
      });
    try {
      return this.s.write(() => {
        notify.flush(this.s);
        this.receipts.reconcile(ledger, this.s);
        let denied: string | undefined;
        const job = inbox.claim(this.s, agent, priorityAuthor, onlyPriority, {
          reserve: (info) => {
            const result = ledger.reserve({
              jobId: info.jobId,
              agent: info.agent,
              workflow: info.workflow,
              kind: info.kind,
              attempt: info.attempt,
              boardClaim: true,
              params: { entry: "board", attempt: info.attempt },
            });
            if (!result.ok) {
              denied = result.reason;
              return false;
            }
            return true;
          },
        });
        if (denied) this.s.record("cost_paused", agent, null, denied);
        return job;
      });
    } catch (error) {
      // The board transaction rolled back. Release any reservation it left behind.
      // If this also fails, the next attach, claim or dispatch reconciles again.
      try {
        this.reconcileCost();
      } catch {
        /* Preserve the original claim error. */
      }
      throw error;
    }
  }
  notifyReport() {
    notify.attachIfPresent(this.s);
    return this.s.read(() => notify.report(this.s));
  }
  bufferedNotifications(agent?: string) {
    notify.attachIfPresent(this.s);
    return this.s.read(() => notify.buffered(this.s, agent));
  }
  checkpoint(agent: string): string | null {
    principal(this.s, agent);
    if (
      this.s.schemaVersion >= BOARD_KNOWLEDGE_SCHEMA_VERSION &&
      this.s.one(
        "SELECT 1 FROM memory_seals WHERE project=? AND agent=? AND sealed_at IS NOT NULL",
        this.project,
        agent,
      )
    ) {
      return null;
    }
    return (
      this.s.one<{ path: string }>(
        "SELECT path FROM checkpoints WHERE project=? AND agent=?",
        this.project,
        agent,
      )?.path ?? null
    );
  }
  turn(job: Job): TurnContext {
    this.discoverCost();
    if (this.ledger && inbox.owned(this.s, job)) this.ledger.requireClaim(job.id, job.attempt);
    const pending: inbox.PendingTurn = this.turns.get(job) ?? { taken: new Map() };
    this.turns.set(job, pending);
    return {
      checkpoint: () =>
        this.s.read(() => (inbox.owned(this.s, job) ? this.checkpoint(job.agent) : null)),
      saveCheckpoint: (path) => {
        if (typeof path !== "string" || !path.trim() || path.includes("\0"))
          throw Error("invalid checkpoint");
        if (!inbox.owned(this.s, job)) throw Error("lease lost");
        pending.checkpoint = path;
      },
      take: (filter) => this.s.read(() => inbox.take(this.s, job, pending, filter)),
      reportUsage: (receipt) => {
        if (
          !receipt ||
          !Number.isSafeInteger(receipt.promptTokens) ||
          !Number.isSafeInteger(receipt.completionTokens) ||
          receipt.promptTokens < 0 ||
          receipt.completionTokens < 0
        )
          throw Error("invalid usage receipt");
        this.receipts.keep(job, receipt);
        if (this.ledger)
          this.ledger.saveClaimReceipt(job.id, job.attempt, receipt);
      },
      ...(this.ledger
        ? {
            reserveAdvisor: (expected?: { provider?: string; model?: string }) =>
              this.s.write(() => {
                if (!inbox.owned(this.s, job)) throw Error("lease lost");
                this.ledger!.reserveAdvisor(job, expected);
              }),
          }
        : {}),
    };
  }
  private settleInvocation(job: Job, receipt: UsageReceipt | null) {
    this.receipts.finish(this.ledger, job, receipt);
  }
  renew(job: Job) {
    return this.s.write(() => {
      if (!inbox.owned(this.s, job)) return false;
      this.discoverCost();
      if (this.ledger) {
        const entry = this.ledger.claimEntry(job.id, job.attempt);
        if (!entry || entry.state === "released") return false;
      }
      this.s.run("UPDATE jobs SET expires=? WHERE id=?", Date.now() + this.leaseMs, job.id);
      return true;
    });
  }
  complete(job: Job, result?: Result | void) {
    const receipt = this.receipts.get(job.token) ?? null;
    const ok = this.s.write(() => inbox.finish(this.s, job, result, this.turns.get(job)));
    this.turns.delete(job);
    this.settleInvocation(job, receipt);
    this.wake();
    return ok;
  }
  fail(job: Job, reason: string) {
    const receipt = this.receipts.get(job.token) ?? null;
    const ok = this.s.write(() => {
      const row = inbox.owned(this.s, job);
      if (!row) return false;
      inbox.reject(this.s, row, reason.slice(0, 256));
      return true;
    });
    this.turns.delete(job);
    // A failed turn with no usage receipt keeps its reservation pending.
    this.settleInvocation(job, receipt);
    this.wake();
    return ok;
  }
  /** Host-only membership update: replace a grant and close subscriptions outside its read scope. */
  setGrant(grant: Grant) {
    const g = normalizeGrant(grant),
      config = JSON.stringify(g),
      s = this.s;
    let changed = false;
    s.write(() => {
      const old = s.one<{ config: string }>(
        "SELECT config FROM agents WHERE project=? AND agent=?",
        this.project,
        g.agent,
      );
      if (old) {
        if (old.config !== config) {
          s.run(
            "UPDATE agents SET config=? WHERE project=? AND agent=?",
            config,
            this.project,
            g.agent,
          );
          s.record("grant", g.agent, null);
          changed = true;
        }
      } else {
        s.run(
          "INSERT INTO agents(project,agent,mode,config) VALUES (?,?,'active',?)",
          this.project,
          g.agent,
          config,
        );
        s.record("register", g.agent, null);
        changed = true;
      }
      const active = s.all<{ id: number; spec: string }>(
        "SELECT id,spec FROM rules WHERE project=? AND agent=? AND through_seq IS NULL",
        this.project,
        g.agent,
      );
      for (const rule of active) {
        const spec = JSON.parse(rule.spec) as Subscription;
        if (spec.all.every((f) => g.read.includes(f.topic))) continue;
        s.run("UPDATE rules SET through_seq=? WHERE id=?", router.cursor(s), rule.id);
        s.record("unsubscribe", g.agent, spec.name, "grant");
        changed = true;
      }
    });
    if (changed) this.wake();
  }
  /** Host-only: return unfinished jobs to the ready queue and invalidate running tokens. */
  releaseJobs(agent: string, reason = "off post"): number {
    const who = name(agent);
    const s = this.s;
    const n = s.write(() => {
      const rows = s.all<{ id: string; state: string }>(
        "SELECT id,state FROM jobs WHERE project=? AND agent=? AND state IN ('ready','running')",
        this.project,
        who,
      );
      const now = Date.now(),
        detail = reason.slice(0, 200);
      for (const row of rows) {
        if (row.state === "running") {
          s.run(
            "UPDATE jobs SET state='ready',token=NULL,expires=NULL,due=?,reason=? WHERE id=? AND state='running'",
            now,
            detail,
            row.id,
          );
          s.record("requeue", who, row.id, detail);
        } else {
          s.run("UPDATE jobs SET due=?,reason=? WHERE id=? AND state='ready'", now, detail, row.id);
        }
      }
      return rows.length;
    });
    if (n) this.wake();
    return n;
  }
  /** Host-only: hand queued work from a former appointee to a successor within the successor's read scope. */
  handoverJobs(from: string, to: string, reason = "post handover"): number {
    const source = name(from),
      target = name(to);
    if (source === target) return 0;
    const s = this.s;
    const n = s.write(() => {
      const next = principal(s, target);
      if (next.mode !== "active") return 0;
      const rows = s.all<{ id: string; dedup: string; inputs: string }>(
        "SELECT id,dedup,inputs FROM jobs WHERE project=? AND agent=? AND state IN ('ready','running') ORDER BY rowid",
        this.project,
        source,
      );
      const now = Date.now(),
        detail = reason.slice(0, 200);
      let moved = 0;
      for (const row of rows) {
        const ids = JSON.parse(row.inputs) as string[];
        const inputs = ids.flatMap((id) => {
          const event = s.one<{ fact: string }>(
            "SELECT fact FROM events WHERE project=? AND id=?",
            this.project,
            id,
          );
          return event ? [JSON.parse(event.fact) as Fact] : [];
        });
        if (inputs.length !== ids.length || inputs.some((f) => !next.grant.read.includes(f.topic)))
          continue;
        const duplicate = s.one<{ id: string }>(
          "SELECT id FROM jobs WHERE project=? AND agent=? AND dedup=?",
          this.project,
          target,
          row.dedup,
        );
        if (duplicate) {
          s.run(
            "UPDATE jobs SET state='cancelled',token=NULL,expires=NULL,reason=? WHERE id=?",
            detail + " duplicate",
            row.id,
          );
          continue;
        }
        s.run(
          "UPDATE jobs SET agent=?,state='ready',token=NULL,expires=NULL,due=?,reason=? WHERE id=?",
          target,
          now,
          detail,
          row.id,
        );
        s.record("handover", target, row.id, source);
        moved++;
      }
      return moved;
    });
    if (n) this.wake();
    return n;
  }
  /** Internal Store handle for co-located host modules (e.g. Membership). */
  storeHandle(): Store {
    return this.s;
  }
  control(agent: string, mode: Mode) {
    if (!["active", "offline", "paused", "awaiting_approval", "stopped"].includes(mode))
      throw Error("invalid mode");
    const s = this.s;
    s.write(() => {
      const previous = principal(s, agent).mode;
      if (mode === "stopped" || previous === "stopped") {
        s.run(
          "UPDATE agents SET discard_through=? WHERE project=? AND agent=?",
          router.cursor(s),
          this.project,
          agent,
        );
        s.run(
          `UPDATE jobs SET state='cancelled',token=NULL,expires=NULL,reason='stopped'
          WHERE project=? AND agent=? AND state IN ('ready','running')`,
          this.project,
          agent,
        );
        s.run(
          "DELETE FROM arrivals WHERE rule IN (SELECT id FROM rules WHERE project=? AND agent=?)",
          this.project,
          agent,
        );
      }
      s.run("UPDATE agents SET mode=? WHERE project=? AND agent=?", mode, this.project, agent);
      s.record("control", agent, null, mode);
    });
    this.wake();
  }
  facts(agent: string) {
    const { grant } = principal(this.s, agent);
    return this.history().filter((f) => grant.read.includes(f.topic));
  }
  history(): Fact[] {
    return this.s
      .all<{ fact: string }>("SELECT fact FROM events WHERE project=? ORDER BY seq", this.project)
      .map((r) => JSON.parse(r.fact));
  }
  audit() {
    return this.s.all<RecordRow>(
      "SELECT at,action,agent,ref,detail FROM audit_log WHERE project=? ORDER BY rowid",
      this.project,
    );
  }
  private snapshot(live: boolean) {
    const s = this.s;
    const agents = s.all<{ agent: string; mode: Mode }>(
      "SELECT agent,mode FROM agents WHERE project=? ORDER BY agent",
      this.project,
    );
    const jobs = s.all<Summary>(
      "SELECT id,agent,state,workflow,attempt,reason FROM jobs WHERE project=?" +
        (live ? " AND state IN ('ready','running')" : "") +
        " ORDER BY rowid",
      this.project,
    );
    const pending = s.one<{ n: number }>(
      "SELECT count(*) n FROM events WHERE project=? AND routed=0",
      this.project,
    )!.n;
    return { agents, jobs, pending };
  }
  liveStatus() {
    return this.s.read(() => this.snapshot(true));
  }
  status() {
    return this.s.read(() => ({
      ...this.snapshot(false),
      subscriptions: this.s
        .all<{ spec: string }>(
          "SELECT spec FROM rules WHERE project=? AND through_seq IS NULL ORDER BY id",
          this.project,
        )
        .map((r) => JSON.parse(r.spec) as Subscription),
      events: this.s.one<{ n: number }>(
        "SELECT count(*) n FROM events WHERE project=?",
        this.project,
      )!.n,
    }));
  }
  close() {
    this.unwatch();
    this.listeners.clear();
    notify.detach(this.s);
    this.s.close();
    this.ownedCost?.close();
  }
}
