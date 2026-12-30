import { Database } from "bun:sqlite";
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
}

export interface ReserveInput {
  jobId?: string;
  agent: string;
  workflow?: string;
  kind: ModelCallKind;
  attempt?: number;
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
  state: "reserved" | "settled" | "pending";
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

const schema = `
CREATE TABLE IF NOT EXISTS cost_policy (
  project TEXT PRIMARY KEY, policy TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cost_account (
  project TEXT PRIMARY KEY, principal_cents INTEGER NOT NULL,
  fee_limit_micro INTEGER NOT NULL, call_limit INTEGER NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0, alerted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS cost_entries (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, job TEXT, agent TEXT NOT NULL,
  workflow TEXT, kind TEXT NOT NULL, attempt INTEGER NOT NULL,
  provider TEXT NOT NULL, model TEXT NOT NULL, params TEXT NOT NULL,
  reserved_micro INTEGER NOT NULL, state TEXT NOT NULL,
  actual_micro INTEGER, receipt TEXT,
  created_at INTEGER NOT NULL, settled_at INTEGER
);
CREATE INDEX IF NOT EXISTS cost_entries_project ON cost_entries(project,state);
CREATE TABLE IF NOT EXISTS cost_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
  at INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cost_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
  at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL
);
`;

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
  constructor(path: string, project: string) {
    if (!project || project.length > 160) throw Error("invalid cost project");
    this.project = project;
    this.db = new Database(path, { create: true, strict: true });
    try {
      this.db.exec(
        "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
      );
      this.db.exec(schema);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private state(): { policy: ModelPolicy; account: AccountRow } {
    const saved = this.db
      .query<PolicyRow, [string]>("SELECT policy FROM cost_policy WHERE project=?")
      .get(this.project);
    const account = this.db
      .query<AccountRow, [string]>(
        "SELECT principal_cents,fee_limit_micro,call_limit,paused,alerted FROM cost_account WHERE project=?",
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
        `SELECT count(*) calls,
          coalesce(sum(CASE WHEN state='settled' THEN actual_micro ELSE 0 END),0) settled,
          coalesce(sum(CASE WHEN state IN ('reserved','pending') THEN reserved_micro ELSE 0 END),0) held,
          coalesce(sum(CASE WHEN state='pending' THEN 1 ELSE 0 END),0) pending,
          coalesce(sum(CASE WHEN state='reserved' THEN 1 ELSE 0 END),0) reserved
         FROM cost_entries WHERE project=?`,
      )
      .get(this.project)!;
  }
  private alert(kind: string, detail: string, once = true) {
    const { account } = this.state();
    if (once && account.alerted) return;
    this.db
      .query("INSERT INTO cost_alerts(project,at,kind,detail) VALUES (?,?,?,?)")
      .run(this.project, Date.now(), kind, detail);
    this.db.query("UPDATE cost_account SET alerted=1 WHERE project=?").run(this.project);
  }
  private pause(detail: string) {
    this.db.query("UPDATE cost_account SET paused=1 WHERE project=?").run(this.project);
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

  reserve(input: ReserveInput): ReserveResult {
    if (input.kind === "advisor" && input.explicit !== true)
      return { ok: false, reason: "advisor requires an explicit call", paused: this.isPaused() };
    for (const field of ["agent", "jobId", "workflow"] as const)
      if (input[field] !== undefined && (typeof input[field] !== "string" || !input[field]!.trim()))
        throw Error("invalid reservation " + field);
    const attempt = input.attempt ?? 1;
    if (!Number.isSafeInteger(attempt) || attempt < 1) throw Error("invalid reservation attempt");
    return this.db
      .transaction((): ReserveResult => {
        const { policy, account } = this.state();
        if (input.kind === "advisor" && policy.advisor !== "explicit")
          return { ok: false, reason: "advisor disabled by host policy", paused: !!account.paused };
        if (account.paused) return { ok: false, reason: "inference paused", paused: true };
        const totals = this.totals();
        if (totals.calls + 1 > account.call_limit) {
          this.pause("call limit reached");
          return { ok: false, reason: "call limit reached", paused: true };
        }
        if (totals.settled + totals.held + policy.maxCallMicroUSD > account.fee_limit_micro) {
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
            policy.maxCallMicroUSD,
            Date.now(),
          );
        return { ok: true, id, reservedMicroUSD: policy.maxCallMicroUSD, params };
      })
      .immediate();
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
        const { account } = this.state();
        const totals = this.totals();
        if (totals.settled + totals.held > account.fee_limit_micro) {
          this.db.query("UPDATE cost_account SET paused=1 WHERE project=?").run(this.project);
          this.alert("overrun", "settled cost exceeded fee limit");
        }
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
              "UPDATE cost_account SET fee_limit_micro=fee_limit_micro+?,call_limit=call_limit+?,paused=0,alerted=0 WHERE project=?",
            )
            .run(addFee, addCalls, this.project);
        } else if (action === "pause") {
          this.db.query("UPDATE cost_account SET paused=1 WHERE project=?").run(this.project);
        } else if (action === "resume") {
          this.db
            .query("UPDATE cost_account SET paused=0,alerted=0 WHERE project=?")
            .run(this.project);
        } else {
          throw Error("invalid cost decision");
        }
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

/** Sidecar SQLite next to the board database, isolated from the board schema. */
export function costLedgerPath(boardPath: string): string {
  return boardPath === ":memory:" ? ":memory:" : boardPath + ".cost.sqlite";
}
