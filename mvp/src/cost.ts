import { Database } from "bun:sqlite";
import { linkSync, rmSync } from "node:fs";
import {
  COST_SCHEMA_VERSION,
  CostStoreError,
  checkCostDatabase,
  costSchema,
  existsCostFile,
  openCheckedCost,
} from "./cost-schema";
import type { Store } from "./storage";
import {
  normalizeModelPolicy,
  requestRecord,
  type ModelCallKind,
  type ModelPolicy,
} from "./policy";

export interface UsageReceipt {
  promptTokens: number;
  completionTokens: number;
  provider?: string;
  model?: string;
  advisorUsage?: {
    promptTokens: number;
    completionTokens: number;
    provider?: string;
    model?: string;
  };
  advisorUnused?: boolean;
}

/** Advisor calls reserve their own conservative cap. */
export function reservationAmount(policy: ModelPolicy, kind: ModelCallKind): number {
  if (kind !== "advisor") return policy.maxCallMicroUSD;
  if (policy.advisorMaxCallMicroUSD !== undefined) return policy.advisorMaxCallMicroUSD;
  const advisor = policy.pricing.find(
    (p) => p.provider === policy.advisorProvider && p.model === policy.advisorModel,
  );
  const main = policy.pricing.find(
    (p) => p.provider === policy.provider && p.model === policy.model,
  );
  if (!advisor || !main) return policy.maxCallMicroUSD;
  let ratio = 0;
  for (const key of ["input", "output"] as const) {
    if (main[key] > 0) ratio = Math.max(ratio, advisor[key] / main[key]);
    else if (advisor[key] > 0) return Math.max(1, Math.ceil(policy.maxCallMicroUSD));
  }
  const amount = Math.max(1, Math.ceil(policy.maxCallMicroUSD * ratio));
  if (!Number.isSafeInteger(amount)) throw Error("invalid advisor reservation amount");
  return amount;
}

export interface ReserveInput {
  jobId?: string;
  agent: string;
  workflow?: string;
  kind: ModelCallKind;
  attempt?: number;
  /** Board dispatch reservation, idempotent for (jobId, attempt). */
  boardClaim?: boolean;
  /** Explicit flag for advisor calls; automatic paths never set it. */
  explicit?: boolean;
  params?: Record<string, unknown>;
}

export type ReserveResult =
  | { ok: true; id: string; reservedMicroUSD: number; params: Record<string, unknown> }
  | { ok: false; reason: string; paused: boolean };

export interface Settlement {
  state: "settled" | "pending";
  actualMicroUSD: number | null;
  releasedMicroUSD: number;
  overrunMicroUSD: number;
  reason?: string;
}

interface PolicyRow {
  policy: string;
}
interface AccountRow {
  principal_cents: number;
  fee_limit_micro: number;
  call_limit: number;
  paused: number;
  alerted: number;
  pause_reason: string | null;
}
interface EntryRow {
  id: string;
  job: string | null;
  agent: string;
  workflow: string | null;
  kind: string;
  attempt: number;
  provider: string;
  model: string;
  params: string;
  reserved_micro: number;
  state: "reserved" | "settled" | "pending" | "released";
  actual_micro: number | null;
  receipt: string | null;
  created_at: number;
  settled_at: number | null;
}
export interface CostAlert {
  id: number;
  at: number;
  kind: string;
  detail: string;
}
export interface CostDecision {
  id: number;
  at: number;
  actor: string;
  action: string;
  detail: Record<string, unknown>;
}

export interface ReconcileReport {
  released: string[];
  pending: string[];
  settled: string[];
  repaired: string[];
  stopped: string[];
}

interface BoardJob {
  id: string;
  agent: string;
  workflow: string;
  state: string;
  attempt: number;
  expires: number | null;
}

const memoryInit = Symbol("cost ledger memory initialization");

function positiveAdd(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw Error("invalid decision " + field);
  return value;
}

/**
 * Inference fee ledger isolated from the simulated operating principal.
 * Stored in a dedicated sidecar SQLite database so inference billing never touches
 * board.sqlite schema (v4..v7) or operating capital.
 * Reservations use synchronous SQLite IMMEDIATE transactions so concurrent workers
 * cannot both spend the last call allowance.
 */
export class CostLedger {
  private db: Database;
  readonly project: string;
  readonly path: string;
  /** Open an existing ledger. Never creates or migrates a database unless CostLedger.create is used. */
  constructor(path: string, project: string, memory?: typeof memoryInit) {
    if (!project || project.length > 160) throw Error("invalid cost project");
    this.project = project;
    this.path = path;
    if (memory === memoryInit) {
      this.db = new Database(":memory:", { create: true, strict: true });
      this.db.exec(costSchema);
      this.db.exec("PRAGMA user_version=" + COST_SCHEMA_VERSION);
    } else this.db = openCheckedCost(path);
    try {
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Explicitly initialize a new cost database. Existing files are never overwritten. */
  static create(path: string, project: string): CostLedger {
    if (!project || project.length > 160) throw Error("invalid cost project");
    if (path === ":memory:" || path === "")
      return new CostLedger(":memory:", project, memoryInit);
    if (existsCostFile(path))
      throw new CostStoreError(
        "COST_DB_EXISTS",
        "cost database already exists: " + path,
      );
    const temp = path + "." + crypto.randomUUID() + ".tmp";
    try {
      const db = new Database(temp, { create: true, strict: true });
      try {
        db.exec("PRAGMA synchronous=FULL");
        db.transaction(() => {
          db.exec(costSchema);
          db.exec("PRAGMA user_version=" + COST_SCHEMA_VERSION);
        }).immediate();
      } finally {
        db.close();
      }
      // Publish only a fully initialized database, without replacing a racing creator.
      try {
        linkSync(temp, path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST")
          throw new CostStoreError(
            "COST_DB_EXISTS",
            "cost database already exists: " + path,
          );
        throw e;
      }
    } finally {
      rmSync(temp, { force: true });
    }
    return new CostLedger(path, project);
  }

  private state(): { policy: ModelPolicy; account: AccountRow } {
    this.checkVersion();
    const saved = this.db
      .query<PolicyRow, [string]>("SELECT policy FROM cost_policy WHERE project=?")
      .get(this.project);
    const account = this.db
      .query<AccountRow, [string]>(
        "SELECT principal_cents,fee_limit_micro,call_limit,paused,alerted,pause_reason FROM cost_account WHERE project=?",
      )
      .get(this.project);
    if (!saved || !account) throw Error("cost policy not configured");
    return { policy: JSON.parse(saved.policy) as ModelPolicy, account };
  }
  private totals() {
    return this.db
      .query<
        {
          calls: number;
          settled: number;
          held: number;
          pending: number;
          reserved: number;
        },
        [string]
      >(
        `SELECT count(CASE WHEN state<>'released' THEN 1 END) calls,
          coalesce(sum(CASE WHEN state='settled' THEN actual_micro ELSE 0 END),0) settled,
          coalesce(sum(CASE WHEN state IN ('reserved','pending') THEN reserved_micro ELSE 0 END),0) held,
          coalesce(sum(CASE WHEN state='pending' THEN 1 ELSE 0 END),0) pending,
          coalesce(sum(CASE WHEN state='reserved' THEN 1 ELSE 0 END),0) reserved
         FROM cost_entries WHERE project=?`,
      )
      .get(this.project)!;
  }
  private alert(kind: string, detail: string, once = true) {
    this.db
      .transaction(() => {
        this.state();
        const seen = this.db
          .query("SELECT 1 FROM cost_alert_state WHERE project=? AND kind=?")
          .get(this.project, kind);
        if (once && seen) return;
        this.db
          .query("INSERT INTO cost_alerts(project,at,kind,detail) VALUES (?,?,?,?)")
          .run(this.project, Date.now(), kind, detail);
        if (once)
          this.db
            .query("INSERT OR IGNORE INTO cost_alert_state(project,kind) VALUES (?,?)")
            .run(this.project, kind);
        if (once)
          this.db.query("UPDATE cost_account SET alerted=1 WHERE project=?").run(this.project);
      })
      .immediate();
  }

  private resetAlerts() {
    this.db.query("DELETE FROM cost_alert_state WHERE project=?").run(this.project);
  }
  private pause(detail: string) {
    this.db
      .query(
        "UPDATE cost_account SET paused=1,pause_reason='exhausted' WHERE project=?",
      )
      .run(this.project);
    this.alert("exhausted", detail);
  }
  configure(input: unknown): ModelPolicy {
    const policy = normalizeModelPolicy(input);
    const serialized = JSON.stringify(policy);
    this.db
      .transaction(() => {
        const existing = this.db
          .query<PolicyRow, [string]>("SELECT policy FROM cost_policy WHERE project=?")
          .get(this.project);
        if (existing) {
          if (existing.policy !== serialized) throw Error("cost policy conflict");
          return;
        }
        this.db
          .query("INSERT INTO cost_policy(project,policy,created_at) VALUES (?,?,?)")
          .run(this.project, serialized, Date.now());
        this.db
          .query(
            "INSERT INTO cost_account(project,principal_cents,fee_limit_micro,call_limit) VALUES (?,?,?,?)",
          )
          .run(this.project, policy.principalCents, policy.feeLimitMicroUSD, policy.maxCalls);
      })
      .immediate();
    return policy;
  }
  policy(): ModelPolicy | undefined {
    const row = this.db
      .query<PolicyRow, [string]>("SELECT policy FROM cost_policy WHERE project=?")
      .get(this.project);
    return row ? (JSON.parse(row.policy) as ModelPolicy) : undefined;
  }
  isPaused(): boolean {
    const account = this.db
      .query<{ paused: number }, [string]>("SELECT paused FROM cost_account WHERE project=?")
      .get(this.project);
    return !!account?.paused;
  }

  /** Open the default persisted sidecar only when this project has configured it. */
  static discover(boardPath: string, project: string): CostLedger | undefined {
    if (boardPath === ":memory:" || boardPath === "") return undefined;
    const path = costLedgerPath(boardPath);
    if (!existsCostFile(path)) return undefined;
    const ledger = new CostLedger(path, project);
    try {
      if (ledger.db.query("SELECT 1 FROM cost_policy WHERE project=?").get(project)) return ledger;
      ledger.close();
      return undefined;
    } catch (error) {
      ledger.close();
      throw error;
    }
  }

  reserve(input: ReserveInput): ReserveResult {
    if (input.kind === "advisor" && input.explicit !== true)
      return { ok: false, reason: "advisor requires an explicit call", paused: this.isPaused() };
    for (const field of ["agent", "jobId", "workflow"] as const)
      if (input[field] !== undefined && (typeof input[field] !== "string" || !input[field]!.trim()))
        throw Error("invalid reservation " + field);
    const attempt = input.attempt ?? 1;
    if (!Number.isSafeInteger(attempt) || attempt < 1)
      throw Error("invalid reservation attempt");
    if (input.boardClaim && !input.jobId)
      throw Error("board claim requires a job id");
    return this.db
      .transaction((): ReserveResult => {
        const { policy, account } = this.state();
        if (input.jobId !== undefined) {
          let existing: EntryRow | null;
          if (input.boardClaim) {
            const table = input.kind === "advisor" ? "cost_advisor_claims" : "cost_claims";
            existing = this.db
              .query<EntryRow, [string, string, number]>(
                "SELECT e.* FROM " +
                  table +
                  " c JOIN cost_entries e ON e.id=c.entry WHERE c.project=? AND c.job=? AND c.attempt=?",
              )
              .get(this.project, input.jobId, attempt);
          } else {
            existing =
              this.db
                .query<EntryRow, [string, string, number]>(
                  "SELECT * FROM cost_entries WHERE project=? AND job=? AND attempt=? AND state<>'released' ORDER BY rowid",
                )
                .all(this.project, input.jobId, attempt)
                .find((e) => {
                  const category = (k: string) => (k === "retry" ? "primary" : k);
                  return category(e.kind) === category(input.kind);
                }) ?? null;
          }
          if (!existing && input.boardClaim) {
            // Reuse an existing reservation for this job attempt instead of charging twice.
            const direct = this.db
              .query<EntryRow, [string, string, number]>(
                "SELECT * FROM cost_entries WHERE project=? AND job=? AND attempt=? AND state<>'released' ORDER BY rowid",
              )
              .all(this.project, input.jobId, attempt)
              .find(
                (e) =>
                  (input.kind === "advisor"
                    ? e.kind === "advisor"
                    : e.kind === "primary" || e.kind === "retry"),
              );
            if (direct) {
              if (account.paused)
                return { ok: false, reason: "inference paused", paused: true };
              if (
                direct.state !== "reserved" ||
                direct.agent !== input.agent
              )
                throw Error("cost reservation conflict for job attempt");
              const table = input.kind === "advisor" ? "cost_advisor_claims" : "cost_claims";
              this.db
                .query("INSERT INTO " + table + "(project,job,attempt,entry) VALUES (?,?,?,?)")
                .run(this.project, input.jobId, attempt, direct.id);
              return {
                ok: true,
                id: direct.id,
                reservedMicroUSD: direct.reserved_micro,
                params: JSON.parse(direct.params) as Record<string, unknown>,
              };
            }
          }
          if (existing) {
            if (
              (input.boardClaim && existing.state !== "reserved") ||
              existing.agent !== input.agent ||
              (input.boardClaim
                ? existing.kind !== input.kind
                : (existing.kind === "retry" ? "primary" : existing.kind) !==
                  (input.kind === "retry" ? "primary" : input.kind))
            )
              throw Error("cost reservation conflict for job attempt");
            return {
              ok: true,
              id: existing.id,
              reservedMicroUSD: existing.reserved_micro,
              params: JSON.parse(existing.params) as Record<string, unknown>,
            };
          }
        }
        if (input.kind === "advisor" && policy.advisor !== "explicit")
          return { ok: false, reason: "advisor disabled by host policy", paused: !!account.paused };
        if (account.paused) return { ok: false, reason: "inference paused", paused: true };
        const totals = this.totals();
        if (totals.calls + 1 > account.call_limit) {
          this.pause("call limit reached");
          return { ok: false, reason: "call limit reached", paused: true };
        }
        const amount = reservationAmount(policy, input.kind);
        if (totals.settled + totals.held + amount > account.fee_limit_micro) {
          this.pause("fee limit reached");
          return { ok: false, reason: "fee limit reached", paused: true };
        }
        const params = requestRecord(policy, input.kind, input.params ?? {});
        const provider = input.kind === "advisor" ? policy.advisorProvider! : policy.provider;
        const model = input.kind === "advisor" ? policy.advisorModel! : policy.model;
        const id = crypto.randomUUID();
        this.db
          .query(
            `INSERT INTO cost_entries
          (id,project,job,agent,workflow,kind,attempt,provider,model,params,reserved_micro,state,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,'reserved',?)`,
          )
          .run(
            id,
            this.project,
            input.jobId ?? null,
            input.agent,
            input.workflow ?? null,
            input.kind,
            attempt,
            provider,
            model,
            JSON.stringify(params),
            amount,
            Date.now(),
          );
        if (input.boardClaim) {
          const table = input.kind === "advisor" ? "cost_advisor_claims" : "cost_claims";
          this.db
            .query(
              "INSERT INTO " + table + "(project,job,attempt,entry) VALUES (?,?,?,?)",
            )
            .run(this.project, input.jobId!, attempt, id);
        }
        return {
          ok: true,
          id,
          reservedMicroUSD: amount,
          params,
        };
      })
      .immediate();
  }

  private checkVersion() {
    const version = (
      this.db.query("PRAGMA user_version").get() as { user_version: number }
    ).user_version;
    if (version !== COST_SCHEMA_VERSION) checkCostDatabase(this.db);
  }

  claimEntry(
    jobId: string,
    attempt: number,
  ): { id: string; state: string } | null {
    this.checkVersion();
    return this.db
      .query<{ id: string; state: string }, [string, string, number]>(
        "SELECT e.id,e.state FROM cost_claims c JOIN cost_entries e ON e.id=c.entry WHERE c.project=? AND c.job=? AND c.attempt=?",
      )
      .get(this.project, jobId, attempt);
  }

  requireClaim(jobId: string, attempt: number): string {
    const entry = this.claimEntry(jobId, attempt);
    if (!entry || (entry.state !== "reserved" && entry.state !== "pending"))
      throw Error(
        "COST_RESERVATION_MISSING: running job has no active cost reservation",
      );
    return entry.id;
  }

  /** Persist usage before the board finishes, so reconciliation can settle after a crash. */
  saveClaimReceipt(jobId: string, attempt: number, receipt: UsageReceipt) {
    this.db
      .transaction(() => {
        const entry = this.claimEntry(jobId, attempt);
        if (!entry)
          throw Error("COST_RESERVATION_MISSING: running job has no cost reservation");
        const clean = (r: {
          promptTokens: number;
          completionTokens: number;
          provider?: string;
          model?: string;
        }) => {
          if (
            !r ||
            !Number.isSafeInteger(r.promptTokens) ||
            !Number.isSafeInteger(r.completionTokens) ||
            r.promptTokens < 0 ||
            r.completionTokens < 0
          )
            throw Error("invalid usage receipt");
          return JSON.stringify({
            promptTokens: r.promptTokens,
            completionTokens: r.completionTokens,
            ...(r.provider !== undefined ? { provider: r.provider } : {}),
            ...(r.model !== undefined ? { model: r.model } : {}),
          });
        };
        const write = (id: string, value: string) =>
          this.db
            .query(
              "UPDATE cost_entries SET receipt=? WHERE project=? AND id=? AND state='reserved'",
            )
            .run(value, this.project, id);
        write(entry.id, clean(receipt));
        const advisor = this.advisorEntry(jobId, attempt);
        if (receipt.advisorUsage !== undefined || receipt.advisorUnused === true) {
          if (!advisor) throw Error("COST_RESERVATION_MISSING: advisor call has no reservation");
          if (receipt.advisorUsage !== undefined && receipt.advisorUnused === true)
            throw Error("invalid advisor usage receipt");
          write(
            advisor.id,
            receipt.advisorUnused
              ? JSON.stringify({ advisorUnused: true })
              : clean(receipt.advisorUsage!),
          );
        }
      })
      .immediate();
  }

  /** Settle one persisted board claim using its durable receipt. */
  settleClaimEntry(id: string): Settlement | null {
    const row = this.db
      .query<{ state: string; receipt: string | null }, [string, string]>(
        "SELECT state,receipt FROM cost_entries WHERE project=? AND id=?",
      )
      .get(this.project, id);
    if (!row) return null;
    const saved = row.state === "reserved" && row.receipt ? JSON.parse(row.receipt) : null;
    if (saved?.advisorUnused === true) {
      this.db
        .query(
          "UPDATE cost_entries SET state='released',actual_micro=0,settled_at=? WHERE project=? AND id=? AND state='reserved'",
        )
        .run(Date.now(), this.project, id);
      return {
        state: "settled",
        actualMicroUSD: 0,
        releasedMicroUSD: 0,
        overrunMicroUSD: 0,
        reason: "advisor not used",
      };
    }
    return this.settle(id, saved as UsageReceipt | null);
  }

  /** Persist the receipt first; main model and advisor are then settled separately. */
  finishClaims(job: { id: string; attempt: number }, receipt: UsageReceipt | null) {
    const main = this.claimEntry(job.id, job.attempt);
    if (main && receipt) this.saveClaimReceipt(job.id, job.attempt, receipt);
    const advisor = this.advisorEntry(job.id, job.attempt);
    let failed = false;
    let failure: unknown;
    for (const entry of [main, advisor]) {
      if (!entry) continue;
      try {
        // Already finalized entries are idempotent and must not be charged again.
        if (entry.state === "reserved") this.settleClaimEntry(entry.id);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
    if (failed) throw failure;
  }

  advisorEntry(jobId: string, attempt: number): { id: string; state: string } | null {
    this.checkVersion();
    return this.db
      .query<{ id: string; state: string }, [string, string, number]>(
        "SELECT e.id,e.state FROM cost_advisor_claims c JOIN cost_entries e ON e.id=c.entry WHERE c.project=? AND c.job=? AND c.attempt=?",
      )
      .get(this.project, jobId, attempt);
  }

  reserveAdvisor(
    job: { id: string; agent: string; workflow: string; attempt: number },
    expected: { provider?: string; model?: string } = {},
  ): string {
    this.requireClaim(job.id, job.attempt);
    const { policy } = this.state();
    if (
      (expected.provider !== undefined && expected.provider !== policy.advisorProvider) ||
      (expected.model !== undefined && expected.model !== policy.advisorModel)
    )
      throw Error("advisor model differs from the cost ledger policy");
    const result = this.reserve({
      jobId: job.id,
      agent: job.agent,
      workflow: job.workflow,
      attempt: job.attempt,
      kind: "advisor",
      explicit: true,
      boardClaim: true,
      params: { entry: "board-advisor", attempt: job.attempt },
    });
    if (!result.ok) throw Error("COST_ADVISOR_DENIED: " + result.reason);
    return result.id;
  }

  private openClaims() {
    return this.db
      .query<EntryRow & { claim_job: string; claim_attempt: number }, [string]>(
        "SELECT e.*,c.job AS claim_job,c.attempt AS claim_attempt FROM (SELECT project,job,attempt,entry FROM cost_claims UNION ALL SELECT project,job,attempt,entry FROM cost_advisor_claims) c JOIN cost_entries e ON e.id=c.entry WHERE c.project=? AND e.state='reserved' ORDER BY e.rowid",
      )
      .all(this.project);
  }

  needsReconcile(board: Store): boolean {
    this.checkVersion();
    const now = Date.now();
    for (const c of this.openClaims()) {
      const j = board.one<BoardJob>(
        "SELECT id,agent,workflow,state,attempt,expires FROM jobs WHERE project=? AND id=?",
        board.project,
        c.claim_job,
      );
      if (
        !j ||
        j.attempt !== c.claim_attempt ||
        j.state !== "running" ||
        (j.expires ?? 0) <= now
      )
        return true;
    }
    const running = board.all<{ id: string; attempt: number }>(
      "SELECT id,attempt FROM jobs WHERE project=? AND state='running'",
      board.project,
    );
    return running.some((j) => !this.claimEntry(j.id, j.attempt));
  }

  /**
   * Caller must hold the board write transaction. Every board claim reserves inside
   * that same lock, so an in-flight claim cannot be mistaken for an orphan.
   */
  reconcile(board: Store): ReconcileReport {
    this.checkVersion();
    const report: ReconcileReport = {
      released: [],
      pending: [],
      settled: [],
      repaired: [],
      stopped: [],
    };
    for (const entry of this.openClaims()) {
      const job = board.one<BoardJob>(
        "SELECT id,agent,workflow,state,attempt,expires FROM jobs WHERE project=? AND id=?",
        board.project,
        entry.claim_job,
      );
      if (!job || job.attempt < entry.claim_attempt) {
        // The board transaction never committed this attempt: nothing was dispatched.
        this.db
          .transaction(() => {
            this.db
              .query(
                "UPDATE cost_entries SET state='released',actual_micro=0,receipt=?,settled_at=? WHERE id=?",
              )
              .run(
                JSON.stringify({ reason: "claim not committed" }),
                Date.now(),
                entry.id,
              );
            const mapping = entry.kind === "advisor" ? "cost_advisor_claims" : "cost_claims";
            this.db
              .query(
                "DELETE FROM " + mapping + " WHERE project=? AND job=? AND attempt=?",
              )
              .run(this.project, entry.claim_job, entry.claim_attempt);
            const { policy, account } = this.state();
            if (account.paused && account.pause_reason === "exhausted") {
              const totals = this.totals();
              if (
                totals.calls < account.call_limit &&
                totals.settled + totals.held + policy.maxCallMicroUSD <=
                  account.fee_limit_micro
              ) {
                this.db
                  .query(
                    "UPDATE cost_account SET paused=0,alerted=0,pause_reason=NULL WHERE project=?",
                  )
                  .run(this.project);
                this.resetAlerts();
              }
            }
          })
          .immediate();
        report.released.push(entry.id);
        continue;
      }
      const active =
        job.attempt === entry.claim_attempt &&
        job.state === "running" &&
        (job.expires ?? 0) > Date.now();
      if (active) continue;
      // A dispatched call without a receipt has unknown cost: keep holding its funds.
      const result = this.settleClaimEntry(entry.id);
      if (result?.state === "settled") {
        if (result.reason === "advisor not used") report.released.push(entry.id);
        else report.settled.push(entry.id);
      } else report.pending.push(entry.id);
    }

    const running = board.all<BoardJob>(
      "SELECT id,agent,workflow,state,attempt,expires FROM jobs WHERE project=? AND state='running'",
      board.project,
    );
    for (const job of running) {
      if (this.claimEntry(job.id, job.attempt)) continue;
      const active = (job.expires ?? 0) > Date.now();
      if (active) {
        const result = this.reserve({
          jobId: job.id,
          agent: job.agent,
          workflow: job.workflow,
          attempt: Math.max(1, job.attempt),
          kind: job.attempt > 1 ? "retry" : "primary",
          boardClaim: true,
          params: { entry: "reconcile", attempt: job.attempt },
        });
        if (result.ok) {
          report.repaired.push(job.id);
          continue;
        }
        if (!this.isPaused()) {
          this.db
            .transaction(() => this.pause("missing cost reservation: " + result.reason))
            .immediate();
        }
      }
      // Only an expired lease with no remaining attempts makes the job dead.
      const dead = !active && job.attempt >= board.policy.maxAttempts;
      board.run(
        "UPDATE jobs SET state=?,due=?,reason=?,token=NULL,expires=NULL WHERE project=? AND id=? AND state='running' AND attempt=?",
        dead ? "dead" : "ready",
        Date.now(),
        "missing cost reservation",
        board.project,
        job.id,
        job.attempt,
      );
      board.record("cost_unreserved", job.agent, job.id, String(job.attempt));
      this.alert(
        "missing reservation",
        "stopped running job without cost reservation: " + job.id,
        false,
      );
      report.stopped.push(job.id);
    }
    return report;
  }

  /** Applies the same pause and alert rules after automatic and manual settlement.
   *  Must run inside the transaction that settled the entry. */
  private applySettlementLimits(actual: number, reservedMicro: number) {
    const { account } = this.state();
    const totals = this.totals();
    const committed = totals.settled + totals.held;
    // A single call that cost more than its reservation pauses the project until
    // the operator handles it, even when the project total is still within the limit.
    const callOverrun = actual > reservedMicro;
    if (callOverrun || committed > account.fee_limit_micro) {
      this.db
        .query(
          "UPDATE cost_account SET paused=1,pause_reason='overrun' WHERE project=?",
        )
        .run(this.project);
      this.alert(
        "overrun",
        callOverrun
          ? "settled cost exceeded its reservation"
          : "settled cost exceeded fee limit",
      );
    }
    // Only settled cost exhausts the budget: outstanding reservations may still
    // settle for less. If the remaining budget cannot fund a later request,
    // reserve() pauses and alerts. An overrun pause keeps its reason so that
    // reconciliation never lifts it automatically.
    if (totals.settled >= account.fee_limit_micro) {
      if (account.paused && account.pause_reason !== "exhausted") {
        this.alert("exhausted", "fee limit reached");
      } else if (callOverrun || committed > account.fee_limit_micro) {
        this.db.query("UPDATE cost_account SET paused=1 WHERE project=?").run(this.project);
        this.alert("exhausted", "fee limit reached");
      } else {
        this.pause("fee limit reached");
      }
    }
  }

  settle(id: string, receipt?: UsageReceipt | null): Settlement | null {
    if (typeof id !== "string" || !id) throw Error("invalid reservation id");
    return this.db
      .transaction((): Settlement | null => {
        const row = this.db
          .query<EntryRow, [string, string]>(
            "SELECT * FROM cost_entries WHERE project=? AND id=?",
          )
          .get(this.project, id);
        if (!row) return null;
        if (row.state === "released")
          return {
            state: "settled",
            actualMicroUSD: 0,
            releasedMicroUSD: 0,
            overrunMicroUSD: 0,
            reason: "released before dispatch",
          };
        if (row.state === "settled")
          return {
            state: "settled",
            actualMicroUSD: row.actual_micro,
            releasedMicroUSD: 0,
            overrunMicroUSD: 0,
          };
        if (row.state === "pending")
          return {
            state: "pending",
            actualMicroUSD: null,
            releasedMicroUSD: 0,
            overrunMicroUSD: 0,
            reason: "already pending",
          };
        const { policy } = this.state();
        const pending = (reason: string, extra?: Record<string, unknown>): Settlement => {
          this.db
            .query("UPDATE cost_entries SET state='pending',receipt=?,settled_at=? WHERE id=?")
            .run(
              receipt
                ? JSON.stringify({ ...receipt, reason, ...(extra ?? {}) })
                : JSON.stringify(extra ? { reason, ...extra } : { reason }),
              Date.now(),
              row.id,
            );
          return {
            state: "pending",
            actualMicroUSD: null,
            releasedMicroUSD: 0,
            overrunMicroUSD: 0,
            reason,
          };
        };
        if (
          !receipt ||
          !Number.isSafeInteger(receipt.promptTokens) ||
          !Number.isSafeInteger(receipt.completionTokens) ||
          receipt.promptTokens < 0 ||
          receipt.completionTokens < 0
        )
          return pending("missing receipt");
        const expected =
          row.kind === "advisor"
            ? { provider: policy.advisorProvider!, model: policy.advisorModel! }
            : { provider: policy.provider, model: policy.model };
        const provider = receipt.provider ?? row.provider;
        const model = receipt.model ?? row.model;
        if (provider !== expected.provider || model !== expected.model) {
          this.alert(
            "policy mismatch",
            provider + "/" + model + " != " + expected.provider + "/" + expected.model,
            false,
          );
          return pending("policy mismatch", { actualProvider: provider, actualModel: model });
        }
        const rate = policy.pricing.find((p) => p.provider === provider && p.model === model);
        if (!rate) return pending("unknown price");
        const rawActual = receipt.promptTokens * rate.input + receipt.completionTokens * rate.output;
        const actual = Math.ceil(rawActual);
        if (!Number.isSafeInteger(actual) || actual < 0) return pending("invalid cost");
        this.db
          .query(
            "UPDATE cost_entries SET state='settled',actual_micro=?,receipt=?,provider=?,model=?,settled_at=? WHERE id=?",
          )
          .run(
            actual,
            JSON.stringify({ ...receipt, provider, model }),
            provider,
            model,
            Date.now(),
            row.id,
          );
        this.applySettlementLimits(actual, row.reserved_micro);
        return {
          state: "settled",
          actualMicroUSD: actual,
          releasedMicroUSD: Math.max(0, row.reserved_micro - actual),
          overrunMicroUSD: Math.max(0, actual - row.reserved_micro),
        };
      })
      .immediate();
  }

  entries() {
    return this.db
      .query<EntryRow, [string]>(
        "SELECT * FROM cost_entries WHERE project=? ORDER BY created_at,rowid",
      )
      .all(this.project)
      .map((row) => ({
        id: row.id,
        job: row.job,
        agent: row.agent,
        workflow: row.workflow,
        kind: row.kind,
        attempt: row.attempt,
        provider: row.provider,
        model: row.model,
        params: JSON.parse(row.params) as Record<string, unknown>,
        reservedMicroUSD: row.reserved_micro,
        state: row.state,
        actualMicroUSD: row.actual_micro,
        receipt: row.receipt ? (JSON.parse(row.receipt) as Record<string, unknown>) : null,
        createdAt: row.created_at,
        settledAt: row.settled_at,
      }));
  }
  alerts(): CostAlert[] {
    return this.db
      .query<CostAlert, [string]>(
        "SELECT id,at,kind,detail FROM cost_alerts WHERE project=? ORDER BY id",
      )
      .all(this.project);
  }
  decisions(): CostDecision[] {
    return this.db
      .query<{ id: number; at: number; actor: string; action: string; detail: string }, [string]>(
        "SELECT id,at,actor,action,detail FROM cost_decisions WHERE project=? ORDER BY id",
      )
      .all(this.project)
      .map((row) => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }));
  }
  summary() {
    const { policy, account } = this.state();
    const totals = this.totals();
    const committed = totals.settled + totals.held;
    return {
      project: this.project,
      policy,
      principalCents: account.principal_cents,
      feeLimitMicroUSD: account.fee_limit_micro,
      callLimit: account.call_limit,
      paused: !!account.paused,
      pauseReason: account.pause_reason,
      callsUsed: totals.calls,
      callsRemaining: Math.max(0, account.call_limit - totals.calls),
      spentMicroUSD: totals.settled,
      heldMicroUSD: totals.held,
      committedMicroUSD: committed,
      remainingMicroUSD: Math.max(0, account.fee_limit_micro - committed),
      pendingEntries: totals.pending,
      reservedEntries: totals.reserved,
      entryCount: totals.calls,
      alerts: this.alerts(),
      decisions: this.decisions(),
    };
  }

  /** Only a human operator may change the inference allowance. Principal is never touched. */
  decide(actor: string, action: string, detail: Record<string, unknown> = {}) {
    if (actor !== "operator") throw Error("human operator decision required");
    return this.db
      .transaction(() => {
        this.state();
        if (action === "topup") {
          const addFee = positiveAdd(detail.addFeeMicroUSD ?? 0, "addFeeMicroUSD");
          const addCalls = positiveAdd(detail.addCalls ?? 0, "addCalls");
          if (!addFee && !addCalls) throw Error("topup requires allowance");
          this.db
            .query(
              "UPDATE cost_account SET fee_limit_micro=fee_limit_micro+?,call_limit=call_limit+?,paused=0,alerted=0,pause_reason=NULL WHERE project=?",
            )
            .run(addFee, addCalls, this.project);
        } else if (action === "pause") {
          this.db
            .query(
              "UPDATE cost_account SET paused=1,pause_reason='manual' WHERE project=?",
            )
            .run(this.project);
        } else if (action === "resume") {
          this.db
            .query(
              "UPDATE cost_account SET paused=0,alerted=0,pause_reason=NULL WHERE project=?",
            )
            .run(this.project);
        } else if (action === "resolve") {
          // Human reconciliation of an interrupted or uncertain dispatched call.
          const id = detail.id;
          if (typeof id !== "string" || !id) throw Error("invalid decision id");
          if (detail.actualMicroUSD === undefined)
            throw Error("resolve requires actualMicroUSD");
          const actual = positiveAdd(detail.actualMicroUSD, "actualMicroUSD");
          const row = this.db
            .query<EntryRow, [string, string]>(
              "SELECT * FROM cost_entries WHERE project=? AND id=?",
            )
            .get(this.project, id);
          if (!row || row.state !== "pending")
            throw Error("only pending cost entries can be resolved");
          this.db
            .query(
              "UPDATE cost_entries SET state='settled',actual_micro=?,receipt=?,settled_at=? WHERE id=?",
            )
            .run(
              actual,
              JSON.stringify({
                resolvedBy: actor,
                previous: row.receipt ? JSON.parse(row.receipt) : null,
              }),
              Date.now(),
              id,
            );
          // The row was read in this transaction; resolving the entry keeps its original reservation.
          this.applySettlementLimits(actual, row.reserved_micro);
        } else {
          throw Error("invalid cost decision");
        }
        if (action === "topup" || action === "resume") this.resetAlerts();
        this.db
          .query(
            "INSERT INTO cost_decisions(project,at,actor,action,detail) VALUES (?,?,?,?,?)",
          )
          .run(this.project, Date.now(), actor, action, JSON.stringify(detail));
        return this.summary();
      })
      .immediate();
  }
  close() {
    this.db.close();
  }
}

type ReceiptJob = { id: string; attempt: number; token: string };

/** In-memory turn receipts are retained until they are durable and settlement succeeds. */
export class TurnReceipts extends Map<string, UsageReceipt> {
  private unfinished = new Map<string, ReceiptJob>();

  keep(job: ReceiptJob, receipt: UsageReceipt) {
    this.set(job.token, {
      promptTokens: receipt.promptTokens,
      completionTokens: receipt.completionTokens,
      ...(receipt.provider !== undefined ? { provider: receipt.provider } : {}),
      ...(receipt.model !== undefined ? { model: receipt.model } : {}),
      ...(receipt.advisorUsage !== undefined
        ? {
            advisorUsage: {
              promptTokens: receipt.advisorUsage?.promptTokens,
              completionTokens: receipt.advisorUsage?.completionTokens,
              ...(receipt.advisorUsage?.provider !== undefined
                ? { provider: receipt.advisorUsage.provider }
                : {}),
              ...(receipt.advisorUsage?.model !== undefined
                ? { model: receipt.advisorUsage.model }
                : {}),
            },
          }
        : {}),
      ...(receipt.advisorUnused !== undefined ? { advisorUnused: receipt.advisorUnused } : {}),
    });
  }

  finish(ledger: CostLedger | undefined, job: ReceiptJob, receipt: UsageReceipt | null) {
    if (ledger) {
      try {
        ledger.finishClaims(job, receipt);
      } catch (error) {
        this.unfinished.set(job.token, { id: job.id, attempt: job.attempt, token: job.token });
        throw error;
      }
    }
    this.delete(job.token);
    this.unfinished.delete(job.token);
  }

  reconcile(ledger: CostLedger, board: Store): ReconcileReport {
    for (const job of this.unfinished.values()) {
      const receipt = this.get(job.token);
      if (receipt && ledger.claimEntry(job.id, job.attempt))
        ledger.saveClaimReceipt(job.id, job.attempt, receipt);
    }
    const report = ledger.reconcile(board);
    for (const [token, job] of this.unfinished) {
      const entries = [
        ledger.claimEntry(job.id, job.attempt),
        ledger.advisorEntry(job.id, job.attempt),
      ];
      if (entries.every((e) => !e || e.state !== "reserved")) {
        this.delete(token);
        this.unfinished.delete(token);
      }
    }
    return report;
  }
}

/** Sidecar SQLite next to the board database, isolated from the board schema. */
export function costLedgerPath(boardPath: string): string {
  return boardPath === ":memory:" ? ":memory:" : boardPath + ".cost.sqlite";
}
