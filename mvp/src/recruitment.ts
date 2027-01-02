import { name } from "./contracts";
import { ContractError, type Actor, type Appointment, type Capability, type DispatchResult } from "./contracts-v2";
import type { Board } from "./board";
import type { HandoverEntry, HandoverItemInput, MemberRecord, Membership } from "./neo/membership";
import {
  BOARD_RECRUITMENT_SCHEMA_VERSION,
  migrationCommand,
  type Store,
} from "./storage";
import type { Fact, Mode } from "./types";
import { appendHandoverChecklistInTx, handoverJobsByRole, sealMemoryInTx } from "./handover";

export type PostingStatus =
  | "open"
  | "offered"
  | "pending_approval"
  | "spawning"
  | "filled"
  | "rejected"
  | "cancelled";

export type ApplicationKind = "offer" | "application";
export type ApplicationStatus = "pending" | "accepted" | "rejected" | "timed_out" | "withdrawn";

export type ApprovalBlockReason =
  | "headcount_limit"
  | "cost_limit"
  | "cost_paused"
  | "budget_approval_required";

export interface RecruitmentPolicy {
  project: string;
  org: string;
  maxHeadcount: number;
  autoApproveBudgetMicroUSD: number;
  offerTtlMs: number;
  authorizedPosters: string[];
  updatedAt: number;
}

export interface RecruitmentPolicyInput {
  maxHeadcount: number;
  autoApproveBudgetMicroUSD: number;
  offerTtlMs?: number;
  authorizedPosters?: string[];
}

export interface ProfileInput {
  employee: string;
  capabilities: string[];
  maxWorkload?: number;
}

export interface EmployeeProfile {
  project: string;
  org: string;
  employee: string;
  roles: string[];
  capabilities: string[];
  maxWorkload: number;
  activeJobs: number;
  pendingOffers: number;
  mode: Mode;
  pausedAt: number | null;
  idle: boolean;
}

export interface PostDemandInput {
  demandKey: string;
  role: string;
  responsibilities: string;
  capabilities: string[];
  workload: number;
  budgetMicroUSD: number;
  estimatedCalls?: number;
  acceptanceCriteria: string;
}

export interface RecruitmentPosting {
  id: string;
  project: string;
  org: string;
  demandKey: string;
  postedBy: string;
  role: string;
  responsibilities: string;
  capabilities: string[];
  workload: number;
  budgetMicroUSD: number;
  estimatedCalls: number;
  acceptanceCriteria: string;
  status: PostingStatus;
  assignedAgent: string | null;
  spawnEmployee: string | null;
  approvalReason: ApprovalBlockReason | null;
  approvedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RecruitmentApplication {
  id: string;
  postingId: string;
  project: string;
  org: string;
  agent: string;
  kind: ApplicationKind;
  status: ApplicationStatus;
  note: string | null;
  expiresAt: number | null;
  createdAt: number;
  respondedAt: number | null;
}

export interface SpawnRequest {
  posting: RecruitmentPosting;
  employee: string;
  role: string;
  read: string[];
  publish: string[];
  capabilities: string[];
}

export interface SpawnedEmployee {
  employee: string;
  session?: string;
  name?: string;
  read?: string[];
  publish?: string[];
}

export type EmployeeSpawner = (req: SpawnRequest) => SpawnedEmployee | Promise<SpawnedEmployee>;

export interface RequestSpawnInput {
  employee: string;
  name?: string;
  session?: string;
  read?: string[];
  publish?: string[];
}

export interface SpawnOutcome {
  status: "filled" | "pending_approval" | "spawning" | "idle_available";
  spawned: boolean;
  reused?: boolean;
  reason?: ApprovalBlockReason;
  member?: MemberRecord;
  posting: RecruitmentPosting;
}

export interface StaffDemandOutcome {
  outcome: "offered" | "filled" | "pending_approval" | "spawning" | "open";
  created: boolean;
  spawned: boolean;
  reason?: ApprovalBlockReason;
  offer?: RecruitmentApplication | null;
  member?: MemberRecord;
  posting: RecruitmentPosting;
}

export interface DownsizeInput {
  employee: string;
  role?: string;
  action: "pause" | "revoke";
  handoverTo?: string;
  /** Required when revoking a role with leased contract_attempts so they can be re-dispatched via ContractsV2. */
  dispatcher?: Actor;
  handover?: HandoverItemInput[];
  /** Explicit per-job disposition when downsizing one role of a multi-role employee with ambiguous jobs. */
  jobDisposition?: Record<string, "handover" | "keep">;
  reason?: string;
}

export interface DownsizeResult {
  employee: string;
  action: "pause" | "revoke";
  handoverTo: string | null;
  movedJobs: number;
  movedAttempts: number;
  reassignedAttempts: DispatchResult[];
  handover: HandoverEntry[];
  revoked: Appointment[];
  pausedAt: number | null;
}

export interface ResumeInput {
  employee: string;
  role?: string;
  session?: string;
  name?: string;
  read?: string[];
  publish?: string[];
}

export interface RecruitmentOptions {
  now?: () => number;
  spawner?: EmployeeSpawner;
}

interface PolicyRow {
  project: string;
  org: string;
  max_headcount: number;
  auto_approve_budget_micro: number;
  offer_ttl_ms: number;
  authorized_posters: string;
  updated_at: number;
}

interface ProfileRow {
  project: string;
  org: string;
  agent: string;
  capabilities: string;
  max_workload: number;
  paused_at: number | null;
  updated_at: number;
}

interface PostingRow {
  id: string;
  project: string;
  org: string;
  demand_key: string;
  posted_by: string;
  role: string;
  responsibilities: string;
  capabilities: string;
  workload: number;
  budget_micro: number;
  estimated_calls: number;
  acceptance_criteria: string;
  status: PostingStatus;
  assigned_agent: string | null;
  spawn_employee: string | null;
  approval_reason: ApprovalBlockReason | null;
  approved_by: string | null;
  created_at: number;
  updated_at: number;
}

interface ApplicationRow {
  id: string;
  posting_id: string;
  project: string;
  org: string;
  agent: string;
  kind: ApplicationKind;
  status: ApplicationStatus;
  note: string | null;
  expires_at: number | null;
  created_at: number;
  responded_at: number | null;
}

interface OrgRow {
  creator: string;
  roles: string;
}

function normalizeText(value: string, max: number, label: string): string {
  if (typeof value !== "string")
    throw new ContractError("INVALID_CONTRACT", label + " must be a string");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || trimmed.includes("\0"))
    throw new ContractError("INVALID_CONTRACT", "invalid " + label);
  return trimmed;
}

function normalizeCapabilities(list: string[]): string[] {
  if (!Array.isArray(list) || !list.length || list.length > 32)
    throw new ContractError("INVALID_CONTRACT", "capabilities must be a non-empty list");
  return [...new Set(list.map((c) => name(c)))].sort();
}

function normalizeTopics(list: string[] | undefined, fallback: string[]): string[] {
  const src = list ?? fallback;
  return [...new Set(src.map((t) => name(t)))].sort();
}

function intAtLeast(value: number, min: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min)
    throw new ContractError("INVALID_CONTRACT", "invalid " + label);
  return value;
}

function toPolicy(r: PolicyRow): RecruitmentPolicy {
  return {
    project: r.project,
    org: r.org,
    maxHeadcount: r.max_headcount,
    autoApproveBudgetMicroUSD: r.auto_approve_budget_micro,
    offerTtlMs: r.offer_ttl_ms,
    authorizedPosters: JSON.parse(r.authorized_posters) as string[],
    updatedAt: r.updated_at,
  };
}

function toPosting(r: PostingRow): RecruitmentPosting {
  return {
    id: r.id,
    project: r.project,
    org: r.org,
    demandKey: r.demand_key,
    postedBy: r.posted_by,
    role: r.role,
    responsibilities: r.responsibilities,
    capabilities: JSON.parse(r.capabilities) as string[],
    workload: r.workload,
    budgetMicroUSD: r.budget_micro,
    estimatedCalls: r.estimated_calls,
    acceptanceCriteria: r.acceptance_criteria,
    status: r.status,
    assignedAgent: r.assigned_agent,
    spawnEmployee: r.spawn_employee,
    approvalReason: r.approval_reason,
    approvedBy: r.approved_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toApplication(r: ApplicationRow): RecruitmentApplication {
  return {
    id: r.id,
    postingId: r.posting_id,
    project: r.project,
    org: r.org,
    agent: r.agent,
    kind: r.kind,
    status: r.status,
    note: r.note,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
    respondedAt: r.responded_at,
  };
}

/**
 * Capability-based recruitment, application/offer matching, on-demand employee creation,
 * and handover-enforced downsizing (#4).
 *
 * Identity and appointments live exclusively in contract_appointments via Membership (#3).
 * Inference cost limits are read directly from CostLedger via Board (#12).
 */
export class Recruitment {
  readonly project: string;
  readonly org: string;
  readonly host: string;
  private readonly store: Store;
  private readonly clock: () => number;
  private readonly spawner?: EmployeeSpawner;

  constructor(
    readonly board: Board,
    readonly membership: Membership,
    options: RecruitmentOptions = {},
  ) {
    if (membership.board !== board)
      throw new ContractError("PROJECT_MISMATCH", "membership belongs to another board");
    void board.contracts;
    if (board.schemaVersion < BOARD_RECRUITMENT_SCHEMA_VERSION)
      throw new ContractError(
        "SCHEMA_UPGRADE_REQUIRED",
        "recruitment requires board schema v" +
          BOARD_RECRUITMENT_SCHEMA_VERSION +
          " (current v" +
          board.schemaVersion +
          "); stop writers and run: " +
          migrationCommand(board.storeHandle().path),
      );
    this.project = board.project;
    this.org = membership.org;
    this.host = membership.host;
    this.store = board.storeHandle();
    this.clock = options.now ?? Date.now;
    this.spawner = options.spawner;
  }

  private requireHost(actor: string) {
    if (actor !== this.host)
      throw new ContractError("FORBIDDEN", "only host " + this.host + " may perform this action");
  }

  private orgRow(): { creator: string; roles: Record<string, Capability[]> } {
    const row = this.store.one<OrgRow>(
      "SELECT creator,roles FROM contract_orgs WHERE project=? AND org=?",
      this.project,
      this.org,
    );
    if (!row) throw new ContractError("UNKNOWN_ORG", "organization " + this.org + " does not exist");
    return { creator: row.creator, roles: JSON.parse(row.roles) as Record<string, Capability[]> };
  }

  private liveAppointments(): Appointment[] {
    return this.board.contracts
      .listAppointments(this.project, this.org)
      .filter((a) => a.revokedAt === null);
  }

  /**
   * Same authorization as posting a demand (#4 requireAuthorizedPoster): host, org creator,
   * live appointment whose role has dispatch, or policy authorized poster. Used by the client gateway.
   */
  assertAuthorizedPoster(actor: string): void {
    this.requireAuthorizedPoster(name(actor));
  }

  private requireAuthorizedPoster(actor: string) {
    const who = name(actor);
    if (who === this.host) return;
    const org = this.orgRow();
    if (who === org.creator) return;
    const live = this.liveAppointments().filter((a) => a.agent === who);
    if (!live.length) {
      if (this.board.contracts.hasRevokedOnly(this.project, this.org, who))
        throw new ContractError("STALE_GENERATION", "actor " + who + " appointment has been revoked");
      throw new ContractError("FORBIDDEN", "actor " + who + " is not authorized to post demands");
    }
    const profile = this.store.one<ProfileRow>(
      "SELECT * FROM recruitment_profiles WHERE project=? AND org=? AND agent=?",
      this.project,
      this.org,
      who,
    );
    if (profile?.paused_at !== null && profile?.paused_at !== undefined)
      throw new ContractError("FORBIDDEN", "paused employee " + who + " cannot post demands");
    const hasDispatch = live.some((a) => (org.roles[a.role] ?? []).includes("dispatch"));
    if (hasDispatch) return;
    const pol = this.policyRow();
    const allowed = pol ? (JSON.parse(pol.authorized_posters) as string[]) : [];
    if (allowed.includes(who)) return;
    throw new ContractError("FORBIDDEN", "actor " + who + " is not authorized to post demands");
  }

  private policyRow(): PolicyRow | null {
    return this.store.one<PolicyRow>(
      "SELECT * FROM recruitment_policies WHERE project=? AND org=?",
      this.project,
      this.org,
    );
  }

  policy(): RecruitmentPolicy {
    const row = this.policyRow();
    if (!row)
      return {
        project: this.project,
        org: this.org,
        maxHeadcount: 8,
        autoApproveBudgetMicroUSD: 0,
        offerTtlMs: 60_000,
        authorizedPosters: [],
        updatedAt: 0,
      };
    return toPolicy(row);
  }

  /** Host-only: configure headcount cap, auto-hire budget threshold, offer TTL and authorized posters. */
  configurePolicy(host: string, input: RecruitmentPolicyInput): RecruitmentPolicy {
    this.requireHost(host);
    const maxHeadcount = intAtLeast(input.maxHeadcount, 1, "maxHeadcount");
    const autoApproveBudgetMicroUSD = intAtLeast(
      input.autoApproveBudgetMicroUSD,
      0,
      "autoApproveBudgetMicroUSD",
    );
    const offerTtlMs = intAtLeast(input.offerTtlMs ?? 60_000, 1, "offerTtlMs");
    const authorizedPosters = [
      ...new Set((input.authorizedPosters ?? []).map((a) => name(a))),
    ].sort();
    const now = this.clock();
    this.store.write(() => {
      this.orgRow();
      this.store.run(
        `INSERT INTO recruitment_policies(
           project,org,max_headcount,auto_approve_budget_micro,offer_ttl_ms,authorized_posters,updated_at
         ) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(project,org) DO UPDATE SET
           max_headcount=excluded.max_headcount,
           auto_approve_budget_micro=excluded.auto_approve_budget_micro,
           offer_ttl_ms=excluded.offer_ttl_ms,
           authorized_posters=excluded.authorized_posters,
           updated_at=excluded.updated_at`,
        this.project,
        this.org,
        maxHeadcount,
        autoApproveBudgetMicroUSD,
        offerTtlMs,
        JSON.stringify(authorizedPosters),
        now,
      );
      this.store.record(
        "recruitment.policy",
        host,
        this.org,
        "headcount=" + maxHeadcount + ",autoBudget=" + autoApproveBudgetMicroUSD,
      );
    });
    return this.policy();
  }

  /** Host-only: declare capability tags and workload capacity for an already-appointed employee. */
  setProfile(host: string, input: ProfileInput): EmployeeProfile {
    this.requireHost(host);
    const employee = name(input.employee);
    const capabilities = normalizeCapabilities(input.capabilities);
    const maxWorkload = intAtLeast(input.maxWorkload ?? 1, 1, "maxWorkload");
    const now = this.clock();
    this.store.write(() => {
      const live = this.board.contracts.activeAppointmentForAgent(this.project, this.org, employee);
      if (!live) {
        if (this.board.contracts.hasRevokedOnly(this.project, this.org, employee))
          throw new ContractError(
            "STALE_GENERATION",
            "employee " + employee + " appointment has been revoked",
          );
        throw new ContractError(
          "UNKNOWN_AGENT",
          "employee " + employee + " has no active appointment",
        );
      }
      this.store.run(
        `INSERT INTO recruitment_profiles(project,org,agent,capabilities,max_workload,paused_at,updated_at)
         VALUES (?,?,?,?,?,NULL,?)
         ON CONFLICT(project,org,agent) DO UPDATE SET
           capabilities=excluded.capabilities,
           max_workload=excluded.max_workload,
           updated_at=excluded.updated_at`,
        this.project,
        this.org,
        employee,
        JSON.stringify(capabilities),
        maxWorkload,
        now,
      );
      this.store.record("recruitment.profile", employee, this.org, capabilities.join(","));
    });
    return this.listProfiles().find((p) => p.employee === employee)!;
  }

  /** List live appointed employees with their capability profiles and current idle status. */
  listProfiles(): EmployeeProfile[] {
    const live = this.liveAppointments();
    const byAgent = new Map<string, string[]>();
    for (const appt of live) {
      const roles = byAgent.get(appt.agent) ?? [];
      roles.push(appt.role);
      byAgent.set(appt.agent, roles);
    }
    const now = this.clock();
    const out: EmployeeProfile[] = [];
    for (const [employee, roles] of [...byAgent.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      const prof = this.store.one<ProfileRow>(
        "SELECT * FROM recruitment_profiles WHERE project=? AND org=? AND agent=?",
        this.project,
        this.org,
        employee,
      );
      const agentRow = this.store.one<{ mode: Mode }>(
        "SELECT mode FROM agents WHERE project=? AND agent=?",
        this.project,
        employee,
      );
      const mode: Mode = agentRow?.mode ?? "offline";
      const activeJobs =
        this.store.one<{ n: number }>(
          "SELECT COUNT(*) n FROM jobs WHERE project=? AND agent=? AND state IN ('ready','running')",
          this.project,
          employee,
        )?.n ?? 0;
      const pendingOffers =
        this.store.one<{ n: number }>(
          `SELECT COUNT(*) n FROM recruitment_applications
           WHERE project=? AND org=? AND agent=? AND kind='offer' AND status='pending'
           AND (expires_at IS NULL OR expires_at > ?)`,
          this.project,
          this.org,
          employee,
          now,
        )?.n ?? 0;
      const capabilities = prof ? (JSON.parse(prof.capabilities) as string[]) : [];
      const maxWorkload = prof?.max_workload ?? 1;
      const pausedAt = prof?.paused_at ?? null;
      const idle = mode === "active" && pausedAt === null && activeJobs + pendingOffers < maxWorkload;
      out.push({
        project: this.project,
        org: this.org,
        employee,
        roles: roles.sort(),
        capabilities,
        maxWorkload,
        activeJobs,
        pendingOffers,
        mode,
        pausedAt,
        idle,
      });
    }
    return out;
  }

  /** Publish a capability demand. Deduplicated atomically by (project, org, demandKey). */
  postDemand(actor: string, input: PostDemandInput): { posting: RecruitmentPosting; created: boolean } {
    const poster = name(actor);
    const demandKey = normalizeText(input.demandKey, 160, "demandKey");
    const role = name(input.role);
    const responsibilities = normalizeText(input.responsibilities, 4096, "responsibilities");
    const capabilities = normalizeCapabilities(input.capabilities);
    const workload = intAtLeast(input.workload, 1, "workload");
    const budgetMicroUSD = intAtLeast(input.budgetMicroUSD, 0, "budgetMicroUSD");
    const estimatedCalls = intAtLeast(input.estimatedCalls ?? 1, 1, "estimatedCalls");
    const acceptanceCriteria = normalizeText(input.acceptanceCriteria, 4096, "acceptanceCriteria");
    const capJson = JSON.stringify(capabilities);

    return this.store.write(() => {
      this.requireAuthorizedPoster(poster);
      const org = this.orgRow();
      if (!org.roles[role])
        throw new ContractError("UNKNOWN_ROLE", "role " + role + " is not declared in " + this.org);

      const existing = this.store.one<PostingRow>(
        "SELECT * FROM recruitment_postings WHERE project=? AND org=? AND demand_key=?",
        this.project,
        this.org,
        demandKey,
      );
      if (existing) {
        if (
          existing.role === role &&
          existing.responsibilities === responsibilities &&
          existing.capabilities === capJson &&
          existing.workload === workload &&
          existing.budget_micro === budgetMicroUSD &&
          existing.estimated_calls === estimatedCalls &&
          existing.acceptance_criteria === acceptanceCriteria
        ) {
          return { posting: toPosting(existing), created: false };
        }
        throw new ContractError(
          "STATE_CONFLICT",
          "demandKey " + demandKey + " already exists with a different specification",
        );
      }

      const id = crypto.randomUUID();
      const now = this.clock();
      this.store.run(
        `INSERT INTO recruitment_postings(
           id,project,org,demand_key,posted_by,role,responsibilities,capabilities,
           workload,budget_micro,estimated_calls,acceptance_criteria,status,
           assigned_agent,spawn_employee,approval_reason,approved_by,created_at,updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'open',NULL,NULL,NULL,NULL,?,?)`,
        id,
        this.project,
        this.org,
        demandKey,
        poster,
        role,
        responsibilities,
        capJson,
        workload,
        budgetMicroUSD,
        estimatedCalls,
        acceptanceCriteria,
        now,
        now,
      );
      this.store.record("recruitment.post", poster, id, demandKey);
      const row = this.store.one<PostingRow>("SELECT * FROM recruitment_postings WHERE id=?", id)!;
      return { posting: toPosting(row), created: true };
    });
  }

  private expireOffersInTx(postingId?: string): RecruitmentApplication[] {
    const now = this.clock();
    const rows = postingId
      ? this.store.all<ApplicationRow>(
          `SELECT * FROM recruitment_applications
           WHERE project=? AND org=? AND posting_id=? AND kind='offer' AND status='pending'
           AND expires_at IS NOT NULL AND expires_at <= ?`,
          this.project,
          this.org,
          postingId,
          now,
        )
      : this.store.all<ApplicationRow>(
          `SELECT * FROM recruitment_applications
           WHERE project=? AND org=? AND kind='offer' AND status='pending'
           AND expires_at IS NOT NULL AND expires_at <= ?`,
          this.project,
          this.org,
          now,
        );
    const expired: RecruitmentApplication[] = [];
    for (const row of rows) {
      this.store.run(
        "UPDATE recruitment_applications SET status='timed_out',responded_at=? WHERE id=?",
        now,
        row.id,
      );
      this.store.run(
        "UPDATE recruitment_postings SET status='open',updated_at=? WHERE id=? AND status='offered'",
        now,
        row.posting_id,
      );
      this.store.record("recruitment.offer_timeout", row.agent, row.posting_id, row.id);
      expired.push(toApplication({ ...row, status: "timed_out", responded_at: now }));
    }
    return expired;
  }

  /** Expire any pending offers whose deadline has passed. */
  expireOffers(postingId?: string): RecruitmentApplication[] {
    return this.store.write(() => this.expireOffersInTx(postingId));
  }

  private eligibleIdleCandidatesInTx(posting: PostingRow): EmployeeProfile[] {
    const required = JSON.parse(posting.capabilities) as string[];
    const tried = new Set(
      this.store
        .all<{ agent: string }>(
          "SELECT agent FROM recruitment_applications WHERE posting_id=? AND status IN ('pending','rejected','timed_out')",
          posting.id,
        )
        .map((r) => r.agent),
    );
    return this.listProfiles()
      .filter(
        (p) =>
          p.idle &&
          !tried.has(p.employee) &&
          required.every((cap) => p.capabilities.includes(cap)),
      )
      .sort(
        (a, b) =>
          a.activeJobs + a.pendingOffers - (b.activeJobs + b.pendingOffers) ||
          a.employee.localeCompare(b.employee),
      );
  }

  /** Match a qualified idle employee and issue a timed offer. */
  matchAndOffer(
    actor: string,
    postingId: string,
    options: { offerTtlMs?: number } = {},
  ): { matched: boolean; offer: RecruitmentApplication | null; posting: RecruitmentPosting } {
    const who = name(actor);
    return this.store.write(() => {
      this.requireAuthorizedPoster(who);
      this.expireOffersInTx(postingId);
      const row = this.store.one<PostingRow>(
        "SELECT * FROM recruitment_postings WHERE project=? AND org=? AND id=?",
        this.project,
        this.org,
        postingId,
      );
      if (!row) throw new ContractError("UNKNOWN_TASK", "posting " + postingId + " not found");
      // Concurrent callers may observe filled/spawning/pending_approval after postDemand.
      // Never match, issue offers, or overwrite status while spawning or awaiting approval.
      if (row.status === "filled" || row.status === "spawning" || row.status === "pending_approval")
        return { matched: false, offer: null, posting: toPosting(row) };
      if (row.status === "rejected" || row.status === "cancelled")
        throw new ContractError("STATE_CONFLICT", "posting " + postingId + " is " + row.status);
      if (row.status === "offered") {
        const existingOffer = this.store.one<ApplicationRow>(
          "SELECT * FROM recruitment_applications WHERE posting_id=? AND kind='offer' AND status='pending'",
          postingId,
        );
        if (existingOffer)
          return { matched: true, offer: toApplication(existingOffer), posting: toPosting(row) };
      }

      const candidates = this.eligibleIdleCandidatesInTx(row);
      if (!candidates.length) {
        return { matched: false, offer: null, posting: toPosting(row) };
      }

      const candidate = candidates[0]!;
      const pol = this.policy();
      const ttl = intAtLeast(options.offerTtlMs ?? pol.offerTtlMs, 1, "offerTtlMs");
      const now = this.clock();
      const appId = crypto.randomUUID();
      this.store.run(
        `INSERT INTO recruitment_applications(
           id,posting_id,project,org,agent,kind,status,note,expires_at,created_at,responded_at
         ) VALUES (?,?,?,?,?,'offer','pending',NULL,?,?,NULL)`,
        appId,
        postingId,
        this.project,
        this.org,
        candidate.employee,
        now + ttl,
        now,
      );
      this.store.run(
        "UPDATE recruitment_postings SET status='offered',updated_at=? WHERE id=?",
        now,
        postingId,
      );
      this.store.record("recruitment.offer", candidate.employee, postingId, appId);
      // Employees created on demand by the host are already appointed. The host accepts
      // their later offers; phase 1 has no recruit.respond for them to answer.
      const spawned = this.store.one(
        "SELECT 1 FROM audit_log WHERE project=? AND action='recruitment.hired' AND agent=? LIMIT 1",
        this.project,
        candidate.employee,
      );
      if (spawned) {
        this.store.run(
          "UPDATE recruitment_applications SET status='accepted',responded_at=? WHERE id=?",
          now,
          appId,
        );
        this.store.run(
          "UPDATE recruitment_applications SET status='withdrawn',responded_at=? WHERE posting_id=? AND id<>? AND status='pending'",
          now,
          postingId,
          appId,
        );
        this.store.run(
          "UPDATE recruitment_postings SET status='filled',assigned_agent=?,updated_at=? WHERE id=?",
          candidate.employee,
          now,
          postingId,
        );
        this.store.record("recruitment.auto_accept", this.host, postingId, appId);
      }
      const updated = this.store.one<PostingRow>(
        "SELECT * FROM recruitment_postings WHERE id=?",
        postingId,
      )!;
      const appRow = this.store.one<ApplicationRow>(
        "SELECT * FROM recruitment_applications WHERE id=?",
        appId,
      )!;
      return { matched: true, offer: toApplication(appRow), posting: toPosting(updated) };
    });
  }

  /** Voluntary application by a live qualified employee for an open posting. */
  apply(employee: string, postingId: string, note?: string): RecruitmentApplication {
    const who = name(employee);
    const cleanNote = note !== undefined ? normalizeText(note, 1024, "note") : null;
    return this.store.write(() => {
      const live = this.board.contracts.activeAppointmentForAgent(this.project, this.org, who);
      if (!live) {
        if (this.board.contracts.hasRevokedOnly(this.project, this.org, who))
          throw new ContractError(
            "STALE_GENERATION",
            "employee " + who + " appointment has been revoked",
          );
        throw new ContractError("FORBIDDEN", "employee " + who + " has no active appointment");
      }
      const profile = this.listProfiles().find((p) => p.employee === who);
      if (!profile || profile.mode !== "active" || profile.pausedAt !== null)
        throw new ContractError("FORBIDDEN", "employee " + who + " is not active");
      const posting = this.store.one<PostingRow>(
        "SELECT * FROM recruitment_postings WHERE project=? AND org=? AND id=?",
        this.project,
        this.org,
        postingId,
      );
      if (!posting) throw new ContractError("UNKNOWN_TASK", "posting " + postingId + " not found");
      if (posting.status !== "open" && posting.status !== "offered")
        throw new ContractError("STATE_CONFLICT", "posting " + postingId + " is " + posting.status);
      const required = JSON.parse(posting.capabilities) as string[];
      if (!required.every((cap) => profile.capabilities.includes(cap)))
        throw new ContractError(
          "FORBIDDEN",
          "employee " + who + " lacks required capabilities for posting " + postingId,
        );
      const existing = this.store.one<ApplicationRow>(
        "SELECT * FROM recruitment_applications WHERE posting_id=? AND agent=?",
        postingId,
        who,
      );
      if (existing) {
        if (existing.kind === "application" && existing.status === "pending")
          return toApplication(existing);
        throw new ContractError(
          "STATE_CONFLICT",
          "employee " + who + " already has an application/offer on posting " + postingId,
        );
      }
      const id = crypto.randomUUID();
      const now = this.clock();
      this.store.run(
        `INSERT INTO recruitment_applications(
           id,posting_id,project,org,agent,kind,status,note,expires_at,created_at,responded_at
         ) VALUES (?,?,?,?,?,'application','pending',?,NULL,?,NULL)`,
        id,
        postingId,
        this.project,
        this.org,
        who,
        cleanNote,
        now,
      );
      this.store.record("recruitment.apply", who, postingId, id);
      const row = this.store.one<ApplicationRow>(
        "SELECT * FROM recruitment_applications WHERE id=?",
        id,
      )!;
      return toApplication(row);
    });
  }

  /** Accept or reject a pending offer. Expired offers are marked timed_out and rejected. */
  respondOffer(
    employee: string,
    applicationId: string,
    decision: "accept" | "reject",
    note?: string,
  ): { application: RecruitmentApplication; posting: RecruitmentPosting } {
    const who = name(employee);
    const cleanNote = note !== undefined ? normalizeText(note, 1024, "note") : null;
    return this.store.write(() => {
      const app = this.store.one<ApplicationRow>(
        "SELECT * FROM recruitment_applications WHERE project=? AND org=? AND id=?",
        this.project,
        this.org,
        applicationId,
      );
      if (!app)
        throw new ContractError("UNKNOWN_TASK", "application " + applicationId + " not found");
      if (app.agent !== who)
        throw new ContractError("FORBIDDEN", "offer belongs to " + app.agent + ", not " + who);
      if (app.kind !== "offer")
        throw new ContractError("INVALID_CONTRACT", "only offers can be accepted/rejected by candidate");
      if (app.status !== "pending")
        throw new ContractError("STATE_CONFLICT", "offer is already " + app.status);
      const now = this.clock();
      if (app.expires_at !== null && now >= app.expires_at) {
        this.store.run(
          "UPDATE recruitment_applications SET status='timed_out',responded_at=? WHERE id=?",
          now,
          app.id,
        );
        this.store.run(
          "UPDATE recruitment_postings SET status='open',updated_at=? WHERE id=? AND status='offered'",
          now,
          app.posting_id,
        );
        this.store.record("recruitment.offer_timeout", who, app.posting_id, app.id);
        throw new ContractError("STATE_CONFLICT", "offer " + applicationId + " has timed out");
      }

      if (decision === "accept") {
        this.store.run(
          "UPDATE recruitment_applications SET status='accepted',note=COALESCE(?,note),responded_at=? WHERE id=?",
          cleanNote,
          now,
          app.id,
        );
        this.store.run(
          "UPDATE recruitment_applications SET status='withdrawn',responded_at=? WHERE posting_id=? AND id<>? AND status='pending'",
          now,
          app.posting_id,
          app.id,
        );
        this.store.run(
          "UPDATE recruitment_postings SET status='filled',assigned_agent=?,updated_at=? WHERE id=?",
          who,
          now,
          app.posting_id,
        );
        this.store.record("recruitment.accept", who, app.posting_id, app.id);
      } else {
        this.store.run(
          "UPDATE recruitment_applications SET status='rejected',note=COALESCE(?,note),responded_at=? WHERE id=?",
          cleanNote,
          now,
          app.id,
        );
        this.store.run(
          "UPDATE recruitment_postings SET status='open',updated_at=? WHERE id=? AND status='offered'",
          now,
          app.posting_id,
        );
        this.store.record("recruitment.reject", who, app.posting_id, app.id);
      }

      const updatedApp = this.store.one<ApplicationRow>(
        "SELECT * FROM recruitment_applications WHERE id=?",
        app.id,
      )!;
      const updatedPosting = this.store.one<PostingRow>(
        "SELECT * FROM recruitment_postings WHERE id=?",
        app.posting_id,
      )!;
      return { application: toApplication(updatedApp), posting: toPosting(updatedPosting) };
    });
  }

  /** Authorized poster selects a voluntary applicant to fill the posting. */
  selectApplicant(
    actor: string,
    applicationId: string,
  ): { application: RecruitmentApplication; posting: RecruitmentPosting } {
    const who = name(actor);
    return this.store.write(() => {
      this.requireAuthorizedPoster(who);
      const app = this.store.one<ApplicationRow>(
        "SELECT * FROM recruitment_applications WHERE project=? AND org=? AND id=?",
        this.project,
        this.org,
        applicationId,
      );
      if (!app)
        throw new ContractError("UNKNOWN_TASK", "application " + applicationId + " not found");
      if (app.kind !== "application" || app.status !== "pending")
        throw new ContractError("STATE_CONFLICT", "application is not pending");
      const posting = this.store.one<PostingRow>(
        "SELECT * FROM recruitment_postings WHERE id=?",
        app.posting_id,
      )!;
      if (posting.status !== "open" && posting.status !== "offered")
        throw new ContractError("STATE_CONFLICT", "posting is already " + posting.status);
      const now = this.clock();
      this.store.run(
        "UPDATE recruitment_applications SET status='accepted',responded_at=? WHERE id=?",
        now,
        app.id,
      );
      this.store.run(
        "UPDATE recruitment_applications SET status='withdrawn',responded_at=? WHERE posting_id=? AND id<>? AND status='pending'",
        now,
        app.posting_id,
        app.id,
      );
      this.store.run(
        "UPDATE recruitment_postings SET status='filled',assigned_agent=?,updated_at=? WHERE id=?",
        app.agent,
        now,
        app.posting_id,
      );
      this.store.record("recruitment.select", who, app.posting_id, app.agent);
      return {
        application: toApplication(
          this.store.one<ApplicationRow>(
            "SELECT * FROM recruitment_applications WHERE id=?",
            app.id,
          )!,
        ),
        posting: toPosting(
          this.store.one<PostingRow>(
            "SELECT * FROM recruitment_postings WHERE id=?",
            app.posting_id,
          )!,
        ),
      };
    });
  }

  /** Expire timed-out offers and reassign the posting to the next eligible idle employee. */
  reassign(
    actor: string,
    postingId: string,
    options: { offerTtlMs?: number } = {},
  ): { matched: boolean; offer: RecruitmentApplication | null; posting: RecruitmentPosting } {
    return this.matchAndOffer(actor, postingId, options);
  }

  /**
   * Request on-demand creation of a new employee when no eligible idle employee is available.
   * Atomically enforces deduplication, headcount cap, #12 CostLedger limits, and auto-hire threshold.
   */
  async requestSpawn(
    actor: string,
    postingId: string,
    input: RequestSpawnInput,
  ): Promise<SpawnOutcome> {
    const who = name(actor);
    const employee = name(input.employee);
    if (employee === this.host || employee === "operator")
      throw new ContractError("FORBIDDEN", "reserved employee id: " + employee);
    const readTopics = normalizeTopics(input.read, ["room"]);
    const publishTopics = normalizeTopics(input.publish, ["room"]);

    // Step 1: Atomic reservation & limit checks inside SQLite IMMEDIATE transaction.
    const gate = this.store.write(() => {
      this.requireAuthorizedPoster(who);
      this.expireOffersInTx(postingId);

      const row = this.store.one<PostingRow>(
        "SELECT * FROM recruitment_postings WHERE project=? AND org=? AND id=?",
        this.project,
        this.org,
        postingId,
      );
      if (!row) throw new ContractError("UNKNOWN_TASK", "posting " + postingId + " not found");
      if (row.status === "filled")
        return { kind: "done" as const, outcome: { status: "filled" as const, spawned: false, reused: true, posting: toPosting(row) } };
      if (row.status === "spawning")
        return { kind: "done" as const, outcome: { status: "spawning" as const, spawned: false, posting: toPosting(row) } };
      if (row.status === "pending_approval")
        return {
          kind: "done" as const,
          outcome: {
            status: "pending_approval" as const,
            spawned: false,
            reason: row.approval_reason ?? undefined,
            posting: toPosting(row),
          },
        };
      if (row.status === "rejected" || row.status === "cancelled")
        throw new ContractError("STATE_CONFLICT", "posting " + postingId + " is " + row.status);
      if (row.status === "offered")
        throw new ContractError("STATE_CONFLICT", "posting " + postingId + " has a pending offer");

      // Never spawn if an eligible idle employee is available for reuse.
      if (this.eligibleIdleCandidatesInTx(row).length > 0) {
        return {
          kind: "done" as const,
          outcome: {
            status: "idle_available" as const,
            spawned: false,
            posting: toPosting(row),
          },
        };
      }

      // Role must exist and be vacant in contract_appointments.
      const org = this.orgRow();
      if (!org.roles[row.role])
        throw new ContractError("UNKNOWN_ROLE", "role " + row.role + " is not declared");
      const occupied = this.board.contracts.activeAppointment(this.project, this.org, row.role);
      if (occupied)
        throw new ContractError(
          "STATE_CONFLICT",
          "role " + row.role + " is already held by " + occupied.agent,
        );

      const pol = this.policy();
      const now = this.clock();

      // 1. Headcount limit check (distinct live agents in contract_appointments + in-flight spawns).
      const activeAgents = new Set(this.liveAppointments().map((a) => a.agent)).size;
      const inFlightRows = this.store.all<{ budget_micro: number; estimated_calls: number }>(
        "SELECT budget_micro,estimated_calls FROM recruitment_postings WHERE project=? AND org=? AND status='spawning'",
        this.project,
        this.org,
      );
      if (activeAgents + inFlightRows.length >= pol.maxHeadcount) {
        this.store.run(
          "UPDATE recruitment_postings SET status='pending_approval',approval_reason='headcount_limit',spawn_employee=?,updated_at=? WHERE id=?",
          employee,
          now,
          row.id,
        );
        this.store.record("recruitment.blocked", who, row.id, "headcount_limit");
        const updated = this.store.one<PostingRow>(
          "SELECT * FROM recruitment_postings WHERE id=?",
          row.id,
        )!;
        return {
          kind: "done" as const,
          outcome: {
            status: "pending_approval" as const,
            spawned: false,
            reason: "headcount_limit" as const,
            posting: toPosting(updated),
          },
        };
      }

      // 2. Cost limit check directly against #12 CostLedger (no separate cost ledger).
      if (this.board.hasCostLedger()) {
        const paused = this.board.inferencePaused();
        const summary = this.board.costSummary();
        const inFlightBudget = inFlightRows.reduce((acc, r) => acc + r.budget_micro, 0);
        const inFlightCalls = inFlightRows.reduce((acc, r) => acc + r.estimated_calls, 0);
        const costExceeded =
          paused ||
          summary.paused ||
          summary.remainingMicroUSD < summary.policy.maxCallMicroUSD ||
          inFlightBudget + row.budget_micro > summary.remainingMicroUSD ||
          inFlightCalls + row.estimated_calls > summary.callsRemaining;
        if (costExceeded) {
          const reason: ApprovalBlockReason = paused || summary.paused ? "cost_paused" : "cost_limit";
          this.store.run(
            "UPDATE recruitment_postings SET status='pending_approval',approval_reason=?,spawn_employee=?,updated_at=? WHERE id=?",
            reason,
            employee,
            now,
            row.id,
          );
          this.store.record("recruitment.blocked", who, row.id, reason);
          const updated = this.store.one<PostingRow>(
            "SELECT * FROM recruitment_postings WHERE id=?",
            row.id,
          )!;
          return {
            kind: "done" as const,
            outcome: {
              status: "pending_approval" as const,
              spawned: false,
              reason,
              posting: toPosting(updated),
            },
          };
        }
      }

      // 3. Delegated auto-approval budget check (within threshold -> auto-hire; above -> human approval).
      if (row.budget_micro > pol.autoApproveBudgetMicroUSD && row.approved_by !== "operator") {
        this.store.run(
          "UPDATE recruitment_postings SET status='pending_approval',approval_reason='budget_approval_required',spawn_employee=?,updated_at=? WHERE id=?",
          employee,
          now,
          row.id,
        );
        this.store.record("recruitment.approval_requested", who, row.id, "budget_approval_required");
        const updated = this.store.one<PostingRow>(
          "SELECT * FROM recruitment_postings WHERE id=?",
          row.id,
        )!;
        return {
          kind: "done" as const,
          outcome: {
            status: "pending_approval" as const,
            spawned: false,
            reason: "budget_approval_required" as const,
            posting: toPosting(updated),
          },
        };
      }

      // Claim the spawn slot atomically so concurrent callers cannot double-spawn.
      this.store.run(
        "UPDATE recruitment_postings SET status='spawning',spawn_employee=?,approval_reason=NULL,updated_at=? WHERE id=?",
        employee,
        now,
        row.id,
      );
      this.store.record("recruitment.spawning", who, row.id, employee);
      const updated = this.store.one<PostingRow>(
        "SELECT * FROM recruitment_postings WHERE id=?",
        row.id,
      )!;
      return { kind: "spawn" as const, posting: toPosting(updated) };
    });

    if (gate.kind === "done") return gate.outcome;

    // Step 2: Invoke host spawner (if configured) and appoint via Membership (#3).
    try {
      const spawned = this.spawner
        ? await this.spawner({
            posting: gate.posting,
            employee,
            role: gate.posting.role,
            read: readTopics,
            publish: publishTopics,
            capabilities: gate.posting.capabilities,
          })
        : {
            employee,
            session: input.session,
            name: input.name,
            read: readTopics,
            publish: publishTopics,
          };

      // Fast-path check before admitting the newly spawned employee.
      const preSuperseded = this.store.write(() => {
        const cur = this.store.one<PostingRow>(
          "SELECT * FROM recruitment_postings WHERE id=?",
          gate.posting.id,
        );
        if (!cur || cur.status !== "spawning") {
          this.store.record(
            "recruitment.spawn_superseded",
            spawned.employee,
            gate.posting.id,
            "status=" + (cur?.status ?? "missing"),
          );
          return cur ? toPosting(cur) : null;
        }
        return null;
      });
      if (preSuperseded) {
        const status =
          preSuperseded.status === "pending_approval" || preSuperseded.status === "spawning"
            ? preSuperseded.status
            : "filled";
        return {
          status,
          spawned: false,
          reason: preSuperseded.approvalReason ?? undefined,
          posting: preSuperseded,
        };
      }

      const member = this.membership.join(this.host, {
        employee: spawned.employee,
        role: gate.posting.role,
        session: spawned.session ?? input.session,
        name: spawned.name ?? input.name ?? spawned.employee,
        read: spawned.read ?? readTopics,
        publish: spawned.publish ?? publishTopics,
      });

      this.setProfile(this.host, {
        employee: member.employee,
        capabilities: gate.posting.capabilities,
        maxWorkload: Math.max(1, gate.posting.workload),
      });

      const now = this.clock();
      const committed = this.store.write(() => {
        const changed = this.store.run(
          "UPDATE recruitment_postings SET status='filled',assigned_agent=?,spawn_employee=?,updated_at=? WHERE id=? AND status='spawning'",
          member.employee,
          member.employee,
          now,
          gate.posting.id,
        );
        const cur = this.store.one<PostingRow>(
          "SELECT * FROM recruitment_postings WHERE id=?",
          gate.posting.id,
        )!;
        if (changed === 0) {
          this.store.record(
            "recruitment.spawn_superseded",
            member.employee,
            gate.posting.id,
            "status=" + cur.status,
          );
          return { ok: false as const, posting: toPosting(cur) };
        }
        this.store.record("recruitment.hired", member.employee, gate.posting.id, gate.posting.role);
        return { ok: true as const, posting: toPosting(cur) };
      });

      if (!committed.ok) {
        try {
          this.membership.deactivate(this.host, {
            employee: member.employee,
            role: gate.posting.role,
            reason: "spawn superseded",
          });
        } catch {
          // Best-effort cleanup if already revoked.
        }
        if (!this.liveAppointments().some((a) => a.agent === member.employee)) {
          this.store.write(() => {
            this.store.run(
              "UPDATE member_bindings SET session=NULL,scope=?,updated_at=? WHERE project=? AND org=? AND agent=?",
              JSON.stringify({ read: [], publish: [] }),
              this.clock(),
              this.project,
              this.org,
              member.employee,
            );
          });
          this.board.setGrant({ agent: member.employee, read: [], publish: [] });
          this.board.control(member.employee, "offline");
        }
        const status =
          committed.posting.status === "pending_approval" || committed.posting.status === "spawning"
            ? committed.posting.status
            : "filled";
        return {
          status,
          spawned: false,
          reason: committed.posting.approvalReason ?? undefined,
          posting: committed.posting,
        };
      }

      return { status: "filled", spawned: true, member, posting: committed.posting };
    } catch (error) {
      // Roll back spawning slot on failure so the posting does not get stuck.
      this.store.write(() => {
        this.store.run(
          "UPDATE recruitment_postings SET status='open',spawn_employee=NULL,updated_at=? WHERE id=? AND status='spawning'",
          this.clock(),
          gate.posting.id,
        );
        this.store.record("recruitment.spawn_failed", employee, gate.posting.id, String(error).slice(0, 200));
      });
      throw error;
    }
  }

  /**
   * End-to-end staffing helper: deduplicates demand by demandKey, reuses a qualified idle
   * employee if available, and otherwise requests on-demand creation.
   */
  async staffDemand(
    actor: string,
    postInput: PostDemandInput,
    spawnInput?: RequestSpawnInput,
    options: { offerTtlMs?: number } = {},
  ): Promise<StaffDemandOutcome> {
    const { posting, created } = this.postDemand(actor, postInput);
    if (
      posting.status === "filled" ||
      posting.status === "spawning" ||
      posting.status === "pending_approval"
    ) {
      return {
        outcome: posting.status,
        created,
        spawned: false,
        reason: posting.approvalReason ?? undefined,
        posting,
      };
    }
    const matched = this.matchAndOffer(actor, posting.id, options);
    // Another racer may have filled between postDemand and matchAndOffer.
    if (
      matched.posting.status === "filled" ||
      matched.posting.status === "spawning" ||
      matched.posting.status === "pending_approval"
    ) {
      return {
        outcome: matched.posting.status,
        created,
        spawned: false,
        reason: matched.posting.approvalReason ?? undefined,
        posting: matched.posting,
      };
    }
    if (matched.matched) {
      return {
        outcome: "offered",
        created,
        spawned: false,
        offer: matched.offer,
        posting: matched.posting,
      };
    }
    if (!spawnInput) {
      return { outcome: "open", created, spawned: false, posting: matched.posting };
    }
    const spawned = await this.requestSpawn(actor, posting.id, spawnInput);
    if (spawned.status === "idle_available") {
      const retryMatch = this.matchAndOffer(actor, posting.id, options);
      if (
        retryMatch.posting.status === "filled" ||
        retryMatch.posting.status === "spawning" ||
        retryMatch.posting.status === "pending_approval"
      ) {
        return {
          outcome: retryMatch.posting.status,
          created,
          spawned: false,
          reason: retryMatch.posting.approvalReason ?? undefined,
          posting: retryMatch.posting,
        };
      }
      return {
        outcome: retryMatch.matched ? "offered" : "open",
        created,
        spawned: false,
        offer: retryMatch.offer,
        posting: retryMatch.posting,
      };
    }
    return {
      outcome: spawned.status,
      created,
      spawned: spawned.spawned,
      reason: spawned.reason,
      member: spawned.member,
      posting: spawned.posting,
    };
  }

  /** Human operator approves or rejects a pending_approval expansion request. */
  decideApproval(
    actor: string,
    postingId: string,
    decision: "approve" | "reject",
    options: { raiseHeadcountTo?: number } = {},
  ): RecruitmentPosting {
    if (actor !== "operator")
      throw new ContractError("FORBIDDEN", "human operator approval required");
    return this.store.write(() => {
      const row = this.store.one<PostingRow>(
        "SELECT * FROM recruitment_postings WHERE project=? AND org=? AND id=?",
        this.project,
        this.org,
        postingId,
      );
      if (!row) throw new ContractError("UNKNOWN_TASK", "posting " + postingId + " not found");
      if (row.status !== "pending_approval")
        throw new ContractError("STATE_CONFLICT", "posting is not pending_approval");
      const now = this.clock();
      if (decision === "reject") {
        this.store.run(
          "UPDATE recruitment_postings SET status='rejected',approved_by='operator',updated_at=? WHERE id=?",
          now,
          row.id,
        );
        this.store.record("recruitment.approval_rejected", actor, row.id, row.approval_reason ?? "");
      } else {
        if (options.raiseHeadcountTo !== undefined) {
          const nextCap = intAtLeast(options.raiseHeadcountTo, 1, "raiseHeadcountTo");
          const pol = this.policy();
          if (nextCap > pol.maxHeadcount) {
            this.store.run(
              `INSERT INTO recruitment_policies(
                 project,org,max_headcount,auto_approve_budget_micro,offer_ttl_ms,authorized_posters,updated_at
               ) VALUES (?,?,?,?,?,?,?)
               ON CONFLICT(project,org) DO UPDATE SET
                 max_headcount=excluded.max_headcount,
                 updated_at=excluded.updated_at`,
              this.project,
              this.org,
              nextCap,
              pol.autoApproveBudgetMicroUSD,
              pol.offerTtlMs,
              JSON.stringify(pol.authorizedPosters),
              now,
            );
          }
        }
        this.store.run(
          "UPDATE recruitment_postings SET status='open',approved_by='operator',approval_reason=NULL,updated_at=? WHERE id=?",
          now,
          row.id,
        );
        this.store.record("recruitment.approval_granted", actor, row.id, row.approval_reason ?? "");
      }
      return toPosting(
        this.store.one<PostingRow>("SELECT * FROM recruitment_postings WHERE id=?", row.id)!,
      );
    });
  }

  /**
   * Downsize an employee by pausing or revoking their appointment after handing over
   * all unfinished work to an active successor and invalidating the original permissions.
   */
  private roleStatesFor(employee: string) {
    return this.store.all<{
      role: string;
      read_topics: string;
      publish_topics: string;
      paused_at: number | null;
    }>(
      "SELECT role,read_topics,publish_topics,paused_at FROM recruitment_role_states WHERE project=? AND org=? AND agent=?",
      this.project,
      this.org,
      employee,
    );
  }

  private unionScopeForRoles(
    employee: string,
    live: Appointment[],
  ): { activeRoles: Appointment[]; read: string[]; publish: string[] } {
    const byRole = new Map(this.roleStatesFor(employee).map((r) => [r.role, r]));
    const binding = this.store.one<{ scope: string }>(
      "SELECT scope FROM member_bindings WHERE project=? AND org=? AND agent=?",
      this.project,
      this.org,
      employee,
    );
    const fallback = binding
      ? (JSON.parse(binding.scope) as { read?: string[]; publish?: string[] })
      : null;
    const activeRoles: Appointment[] = [];
    const readSet = new Set<string>();
    const pubSet = new Set<string>();
    for (const appt of live) {
      const st = byRole.get(appt.role);
      if (st && st.paused_at !== null) continue;
      activeRoles.push(appt);
      if (st) {
        for (const t of JSON.parse(st.read_topics) as string[]) readSet.add(t);
        for (const t of JSON.parse(st.publish_topics) as string[]) pubSet.add(t);
      } else if (fallback) {
        // Fallback to shared binding scope when a live role lacks a role_states row.
        for (const t of fallback.read ?? ["room"]) readSet.add(t);
        for (const t of fallback.publish ?? ["room"]) pubSet.add(t);
      }
    }
    return { activeRoles, read: [...readSet].sort(), publish: [...pubSet].sort() };
  }

  downsize(host: string, input: DownsizeInput): DownsizeResult {
    this.requireHost(host);
    const employee = name(input.employee);
    const roleFilter = input.role !== undefined ? name(input.role) : undefined;
    const handoverTo = input.handoverTo !== undefined ? name(input.handoverTo) : null;
    const reason = input.reason ? normalizeText(input.reason, 200, "reason") : "downsized";
    const disposition = input.jobDisposition ?? {};
    const handoverItems = (input.handover ?? []).map((item) => ({
      title: normalizeText(item.title, 200, "handover title"),
      summary: normalizeText(item.summary, 4096, "handover summary"),
      artifact:
        item.artifact !== undefined
          ? normalizeText(item.artifact, 2048, "handover artifact")
          : null,
    }));

    const now = this.clock();
    const txResult = this.store.write(() => {
      const allLive = this.liveAppointments().filter((a) => a.agent === employee);
      const liveTargets = allLive.filter(
        (a) => roleFilter === undefined || a.role === roleFilter,
      );
      if (!liveTargets.length) {
        if (this.board.contracts.hasRevokedOnly(this.project, this.org, employee))
          throw new ContractError(
            "STALE_GENERATION",
            "employee " + employee + " is already revoked",
          );
        throw new ContractError(
          "UNKNOWN_AGENT",
          "employee " + employee + " has no active appointment",
        );
      }

      const targetRoleSet = new Set(liveTargets.map((a) => a.role));
      const roleStateRows = this.roleStatesFor(employee);
      const stateByRole = new Map(roleStateRows.map((r) => [r.role, r]));
      const isPausedRole = (role: string) => {
        const st = stateByRole.get(role);
        return st !== undefined && st.paused_at !== null;
      };
      // Remaining appointments in ContractsV2 (for scope/session bookkeeping after revoke)
      const remainingAllLive = allLive.filter((a) => !targetRoleSet.has(a.role));
      // Only unpaused remaining roles can retain unfinished work (paused roles cannot claim/execute jobs).
      const remainingActiveLive = remainingAllLive.filter((a) => !isPausedRole(a.role));
      const remainingActiveRoleSet = new Set(remainingActiveLive.map((a) => a.role));

      const empBinding = this.store.one<{ scope: string }>(
        "SELECT scope FROM member_bindings WHERE project=? AND org=? AND agent=?",
        this.project,
        this.org,
        employee,
      );
      const empFallbackRead = empBinding
        ? ((JSON.parse(empBinding.scope) as { read?: string[] }).read ?? ["room"])
        : ["room"];

      const targetRead = new Set<string>();
      const remainingRead = new Set<string>();
      for (const a of liveTargets) {
        const st = stateByRole.get(a.role);
        for (const t of st ? (JSON.parse(st.read_topics) as string[]) : empFallbackRead)
          targetRead.add(t);
      }
      for (const a of remainingActiveLive) {
        const st = stateByRole.get(a.role);
        for (const t of st ? (JSON.parse(st.read_topics) as string[]) : empFallbackRead)
          remainingRead.add(t);
      }

      const unfinishedJobs = this.store.all<{
        id: string;
        workflow: string;
        dedup: string;
        inputs: string;
      }>(
        "SELECT id,workflow,dedup,inputs FROM jobs WHERE project=? AND agent=? AND state IN ('ready','running') ORDER BY rowid",
        this.project,
        employee,
      );

      // Validate that every key in jobDisposition belongs to this employee's unfinished jobs.
      const ownJobIds = new Set(unfinishedJobs.map((j) => j.id));
      const foreignDisp = Object.keys(disposition).filter((id) => !ownJobIds.has(id));
      if (foreignDisp.length > 0) {
        throw new ContractError(
          "INVALID_CONTRACT",
          "jobDisposition references job(s) not belonging to employee " +
            employee +
            ": " +
            foreignDisp.join(", "),
        );
      }

      const jobsToMove: { id: string; dedup: string; topics: string[] }[] = [];
      const ambiguousJobs: { id: string; topics: string[] }[] = [];

      for (const job of unfinishedJobs) {
        const eventIds = JSON.parse(job.inputs) as string[];
        const topics: string[] = [];
        for (const id of eventIds) {
          const ev = this.store.one<{ fact: string }>(
            "SELECT fact FROM events WHERE project=? AND id=?",
            this.project,
            id,
          );
          if (!ev) continue;
          const fact = JSON.parse(ev.fact) as Fact;
          if (!topics.includes(fact.topic)) topics.push(fact.topic);
        }

        if (remainingActiveLive.length === 0) {
          if (disposition[job.id] === "keep") {
            throw new ContractError(
              "STATE_CONFLICT",
              "cannot keep unfinished job " +
                job.id +
                " when employee " +
                employee +
                " has no remaining active role",
            );
          }
          jobsToMove.push({ id: job.id, dedup: job.dedup, topics });
          continue;
        }

        // Determine role ownership for multi-role partial downsize:
        // 1. Check contract_tasks linked to event or workflow.
        const matchedRoles = new Set<string>();
        for (const eid of eventIds) {
          for (const t of this.store.all<{ role: string }>(
            "SELECT role FROM contract_tasks WHERE project=? AND org=? AND event=?",
            this.project,
            this.org,
            eid,
          )) {
            matchedRoles.add(t.role);
          }
        }
        if (matchedRoles.size === 0 && job.workflow) {
          for (const t of this.store.all<{ role: string }>(
            "SELECT role FROM contract_tasks WHERE project=? AND org=? AND workflow=?",
            this.project,
            this.org,
            job.workflow,
          )) {
            matchedRoles.add(t.role);
          }
        }

        const inTargetContract = [...matchedRoles].some((r) => targetRoleSet.has(r));
        const inRemainingContract = [...matchedRoles].some((r) => remainingActiveRoleSet.has(r));
        if (inTargetContract && !inRemainingContract) {
          jobsToMove.push({ id: job.id, dedup: job.dedup, topics });
          continue;
        }
        if (inRemainingContract && !inTargetContract) {
          continue;
        }

        // 2. Fall back to exclusive per-role topic ownership.
        const allInTarget = topics.length > 0 && topics.every((t) => targetRead.has(t));
        const anyInRemaining = topics.some((t) => remainingRead.has(t));
        const allInRemaining = topics.length > 0 && topics.every((t) => remainingRead.has(t));
        const anyInTarget = topics.some((t) => targetRead.has(t));

        if (allInTarget && !anyInRemaining) {
          jobsToMove.push({ id: job.id, dedup: job.dedup, topics });
        } else if (allInRemaining && !anyInTarget) {
          continue;
        } else {
          // Ambiguous ownership: require explicit caller disposition.
          const explicit = disposition[job.id];
          if (explicit === "handover") {
            jobsToMove.push({ id: job.id, dedup: job.dedup, topics });
          } else if (explicit === "keep") {
            continue;
          } else {
            ambiguousJobs.push({ id: job.id, topics });
          }
        }
      }

      if (ambiguousJobs.length > 0) {
        const list = ambiguousJobs.map((j) => j.id + "(" + j.topics.join(",") + ")").join(", ");
        throw new ContractError(
          "STATE_CONFLICT",
          "ambiguous unfinished jobs for role " +
            [...targetRoleSet].join(",") +
            ": " +
            list +
            "; specify jobDisposition for each job",
        );
      }

      const leasedAttempts = this.store
        .all<{ attempt_id: string; action: string; role: string; generation: number }>(
          "SELECT attempt_id,action,role,generation FROM contract_attempts WHERE project=? AND org=? AND agent=? AND state='leased'",
          this.project,
          this.org,
          employee,
        )
        .filter((a) => targetRoleSet.has(a.role));

      // Pause cannot hand over leased contract attempts because ContractsV2 allows only one live
      // appointment per role; require completing the work first or using revoke/transfer.
      if (input.action === "pause" && leasedAttempts.length > 0) {
        throw new ContractError(
          "STATE_CONFLICT",
          "cannot pause role " +
            [...targetRoleSet].join(",") +
            " with leased contract attempt(s): " +
            leasedAttempts.map((a) => a.attempt_id).join(", ") +
            "; complete the work first or use revoke/transfer",
        );
      }

      const needsSuccessor =
        jobsToMove.length > 0 || leasedAttempts.length > 0 || handoverItems.length > 0;

      let successorAppt: Appointment | null = null;
      let successorGrant: { read: string[]; publish: string[] } | null = null;
      if (handoverTo !== null) {
        if (handoverTo === employee)
          throw new ContractError("INVALID_CONTRACT", "handover successor must be another employee");
        successorAppt = this.board.contracts.activeAppointmentForAgent(
          this.project,
          this.org,
          handoverTo,
        );
        if (!successorAppt)
          throw new ContractError(
            "STATE_CONFLICT",
            "handover successor " + handoverTo + " has no active appointment",
          );
        const succAgent = this.store.one<{ mode: Mode; config: string }>(
          "SELECT mode,config FROM agents WHERE project=? AND agent=?",
          this.project,
          handoverTo,
        );
        if (!succAgent || succAgent.mode !== "active")
          throw new ContractError(
            "STATE_CONFLICT",
            "handover successor " + handoverTo + " is not active",
          );
        const succProf = this.store.one<ProfileRow>(
          "SELECT * FROM recruitment_profiles WHERE project=? AND org=? AND agent=?",
          this.project,
          this.org,
          handoverTo,
        );
        if (succProf?.paused_at !== null && succProf?.paused_at !== undefined)
          throw new ContractError(
            "STATE_CONFLICT",
            "handover successor " + handoverTo + " is paused",
          );
        const succGrant = JSON.parse(succAgent.config) as { read: string[]; publish: string[] };
        successorGrant = {
          read: Array.isArray(succGrant.read) ? succGrant.read : ["room"],
          publish: Array.isArray(succGrant.publish) ? succGrant.publish : ["room"],
        };
        for (const job of jobsToMove) {
          for (const topic of job.topics) {
            if (!successorGrant.read.includes(topic))
              throw new ContractError(
                "FORBIDDEN",
                "handover successor " + handoverTo + " lacks read scope for topic " + topic,
              );
          }
        }
      } else if (needsSuccessor) {
        throw new ContractError(
          "STATE_CONFLICT",
          "unfinished work requires an active handover successor before downsizing",
        );
      }

      // Validate requirements for revoking with leased contract attempts before mutating.
      if (input.action === "revoke" && leasedAttempts.length > 0) {
        if (!input.dispatcher) {
          throw new ContractError(
            "INVALID_CONTRACT",
            "handover of leased contract attempts requires dispatcher",
          );
        }
        const succProf = this.store.one<ProfileRow>(
          "SELECT * FROM recruitment_profiles WHERE project=? AND org=? AND agent=?",
          this.project,
          this.org,
          handoverTo!,
        );
        const succCaps = new Set<string>(
          succProf ? (JSON.parse(succProf.capabilities) as string[]) : [],
        );
        const attemptRoles = new Set(leasedAttempts.map((a) => a.role));
        for (const role of attemptRoles) {
          const posting = this.store.one<{ capabilities: string }>(
            "SELECT capabilities FROM recruitment_postings WHERE project=? AND org=? AND role=? AND status='filled' ORDER BY updated_at DESC, rowid DESC LIMIT 1",
            this.project,
            this.org,
            role,
          );
          if (posting) {
            const reqCaps = JSON.parse(posting.capabilities) as string[];
            const missing = reqCaps.filter((c) => !succCaps.has(c));
            if (missing.length > 0) {
              throw new ContractError(
                "FORBIDDEN",
                "handover successor " +
                  handoverTo +
                  " lacks required capabilities for role " +
                  role +
                  ": " +
                  missing.join(", "),
              );
            }
          }
        }
      }

      // Transfer selected unfinished Board jobs atomically.
      let movedJobs = 0;
      const detail = reason.slice(0, 200);
      if (handoverTo !== null) {
        for (const job of jobsToMove) {
          const duplicate = this.store.one<{ id: string }>(
            "SELECT id FROM jobs WHERE project=? AND agent=? AND dedup=?",
            this.project,
            handoverTo,
            job.dedup,
          );
          if (duplicate) {
            this.store.run(
              "UPDATE jobs SET state='cancelled',token=NULL,expires=NULL,reason=? WHERE id=?",
              detail + " duplicate",
              job.id,
            );
            continue;
          }
          this.store.run(
            "UPDATE jobs SET agent=?,state='ready',token=NULL,expires=NULL,due=?,reason=? WHERE id=?",
            handoverTo,
            now,
            detail,
            job.id,
          );
          this.store.record("handover", handoverTo, job.id, employee);
          movedJobs++;
        }
      }

      const revoked: Appointment[] = [];
      const reassignedAttempts: DispatchResult[] = [];
      let movedAttempts = 0;
      let pausedAt: number | null = null;
      let nextGrant: { read: string[]; publish: string[] } = { read: [], publish: [] };
      let nextMode: Mode = "active";
      let successorNextGrant: { read: string[]; publish: string[] } | null = null;

      if (input.action === "revoke") {
        const creator = this.orgRow().creator;
        const rolesWithLeased = new Set(leasedAttempts.map((a) => a.role));

        for (const appt of liveTargets) {
          revoked.push(
            this.board.contracts.revoke({
              v: 2,
              project: this.project,
              org: this.org,
              by: creator,
              role: appt.role,
              generation: appt.generation,
            }),
          );
          this.store.run(
            "DELETE FROM recruitment_role_states WHERE project=? AND org=? AND agent=? AND role=?",
            this.project,
            this.org,
            employee,
            appt.role,
          );

          // If this revoked role has leased contract_attempts, appoint handoverTo to the role,
          // sync Membership role state, and re-dispatch via ContractsV2.dispatch() in this same tx.
          if (rolesWithLeased.has(appt.role) && handoverTo !== null && input.dispatcher) {
            this.board.contracts.appoint({
              v: 2,
              project: this.project,
              org: this.org,
              by: creator,
              role: appt.role,
              agent: handoverTo,
            });
            const succScope = successorGrant ?? { read: ["room"], publish: ["room"] };
            this.store.run(
              `INSERT INTO recruitment_role_states(project,org,agent,role,read_topics,publish_topics,paused_at,updated_at)
               VALUES (?,?,?,?,?,?,NULL,?)
               ON CONFLICT(project,org,agent,role) DO UPDATE SET
                 read_topics=excluded.read_topics,
                 publish_topics=excluded.publish_topics,
                 paused_at=NULL,
                 updated_at=excluded.updated_at`,
              this.project,
              this.org,
              handoverTo,
              appt.role,
              JSON.stringify(succScope.read),
              JSON.stringify(succScope.publish),
              now,
            );
            const succLive = this.liveAppointments().filter((a) => a.agent === handoverTo);
            const succUnion = this.unionScopeForRoles(handoverTo, succLive);
            this.store.run(
              "UPDATE member_bindings SET scope=?,updated_at=? WHERE project=? AND org=? AND agent=?",
              JSON.stringify({ read: succUnion.read, publish: succUnion.publish }),
              now,
              this.project,
              this.org,
              handoverTo,
            );
            successorNextGrant = { read: succUnion.read, publish: succUnion.publish };

            for (const att of leasedAttempts.filter((a) => a.role === appt.role)) {
              const taskRow = this.store.one<{
                task: string;
                title: string;
                role: string;
                workflow: string | null;
                event: string | null;
              }>(
                "SELECT task,title,role,workflow,event FROM contract_tasks WHERE project=? AND org=? AND action=?",
                this.project,
                this.org,
                att.action,
              );
              if (!taskRow)
                throw new ContractError("UNKNOWN_TASK", "task for action " + att.action + " not found");
              const reassigned = this.board.contracts.dispatch({
                v: 2,
                project: this.project,
                org: this.org,
                actor: input.dispatcher,
                action: att.action,
                task: taskRow.task,
                title: taskRow.title,
                role: taskRow.role,
                workflow: taskRow.workflow ?? undefined,
                event: taskRow.event ?? undefined,
              });
              reassignedAttempts.push(reassigned);
              movedAttempts++;
              this.store.record(
                "recruitment.attempt_handover",
                handoverTo,
                reassigned.attemptId,
                employee + "->" + handoverTo + " action=" + att.action + " attempt=" + reassigned.attempt,
              );
            }
          }
        }

        const union = this.unionScopeForRoles(employee, remainingAllLive);
        if (remainingAllLive.length === 0) {
          this.store.run(
            "UPDATE member_bindings SET session=NULL,scope=?,updated_at=? WHERE project=? AND org=? AND agent=?",
            JSON.stringify({ read: [], publish: [] }),
            now,
            this.project,
            this.org,
            employee,
          );
          nextGrant = { read: [], publish: [] };
          nextMode = "offline";
          sealMemoryInTx(this.store, this.project, this.org, employee, host, reason, now);
        } else if (union.activeRoles.length === 0) {
          this.store.run(
            "UPDATE member_bindings SET session=NULL,scope=?,updated_at=? WHERE project=? AND org=? AND agent=?",
            JSON.stringify({ read: [], publish: [] }),
            now,
            this.project,
            this.org,
            employee,
          );
          nextGrant = { read: [], publish: [] };
          nextMode = "paused";
        } else {
          this.store.run(
            "UPDATE member_bindings SET scope=?,updated_at=? WHERE project=? AND org=? AND agent=?",
            JSON.stringify({ read: union.read, publish: union.publish }),
            now,
            this.project,
            this.org,
            employee,
          );
          nextGrant = { read: union.read, publish: union.publish };
          nextMode = "active";
        }
        this.store.record(
          "recruitment.downsize_revoke",
          employee,
          handoverTo ?? "*",
          reason,
        );
      } else {
        pausedAt = now;
        const binding = this.store.one<{ scope: string }>(
          "SELECT scope FROM member_bindings WHERE project=? AND org=? AND agent=?",
          this.project,
          this.org,
          employee,
        );
        const fallbackScope = binding
          ? (JSON.parse(binding.scope) as { read?: string[]; publish?: string[] })
          : { read: ["room"], publish: ["room"] };
        for (const appt of liveTargets) {
          const existing = stateByRole.get(appt.role);
          const rTopics = existing ? existing.read_topics : JSON.stringify(fallbackScope.read ?? ["room"]);
          const pTopics = existing ? existing.publish_topics : JSON.stringify(fallbackScope.publish ?? ["room"]);
          this.store.run(
            `INSERT INTO recruitment_role_states(project,org,agent,role,read_topics,publish_topics,paused_at,updated_at)
             VALUES (?,?,?,?,?,?,?,?)
             ON CONFLICT(project,org,agent,role) DO UPDATE SET
               paused_at=excluded.paused_at,
               updated_at=excluded.updated_at`,
            this.project,
            this.org,
            employee,
            appt.role,
            rTopics,
            pTopics,
            now,
            now,
          );
        }
        const union = this.unionScopeForRoles(employee, allLive);
        if (union.activeRoles.length === 0) {
          this.store.run(
            "UPDATE member_bindings SET session=NULL,scope=?,updated_at=? WHERE project=? AND org=? AND agent=?",
            JSON.stringify({ read: [], publish: [] }),
            now,
            this.project,
            this.org,
            employee,
          );
          this.store.run(
            `INSERT INTO recruitment_profiles(project,org,agent,capabilities,max_workload,paused_at,updated_at)
             VALUES (?,?,?,'[]',1,?,?)
             ON CONFLICT(project,org,agent) DO UPDATE SET
               paused_at=excluded.paused_at,
               updated_at=excluded.updated_at`,
            this.project,
            this.org,
            employee,
            now,
            now,
          );
          nextGrant = { read: [], publish: [] };
          nextMode = "paused";
        } else {
          this.store.run(
            "UPDATE member_bindings SET scope=?,updated_at=? WHERE project=? AND org=? AND agent=?",
            JSON.stringify({ read: union.read, publish: union.publish }),
            now,
            this.project,
            this.org,
            employee,
          );
          nextGrant = { read: union.read, publish: union.publish };
          nextMode = "active";
        }
        this.store.record("recruitment.downsize_pause", employee, handoverTo ?? "*", reason);
      }

      // Record host-authorized handover notes in #3's member_handovers table.
      if (handoverTo !== null && successorAppt) {
        const notes =
          handoverItems.length > 0
            ? handoverItems
            : movedJobs > 0 || movedAttempts > 0
              ? [
                  {
                    title: "Downsize handover from " + employee,
                    summary:
                      "Transferred " +
                      movedJobs +
                      " unfinished job(s) and " +
                      movedAttempts +
                      " leased attempt(s) during " +
                      input.action +
                      ": " +
                      reason,
                    artifact: null,
                  },
                ]
              : [];
        for (const h of notes) {
          this.store.run(
            `INSERT INTO member_handovers(
               project,org,role,from_agent,to_agent,to_generation,title,summary,artifact,authorized_by,at
             ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
            this.project,
            this.org,
            successorAppt.role,
            employee,
            handoverTo,
            successorAppt.generation,
            h.title,
            h.summary,
            h.artifact,
            host,
            now,
          );
        }
        const succLiveNow = this.liveAppointments().filter((a) => a.agent === handoverTo);
        const jobsByRole = handoverJobsByRole(this.store, {
          project: this.project,
          org: this.org,
          targetRoles: liveTargets.map((t) => t.role),
          jobs: jobsToMove,
          roleRead: Object.fromEntries(
            liveTargets.map((t) => {
              const st = stateByRole.get(t.role);
              return [t.role, st ? (JSON.parse(st.read_topics) as string[]) : empFallbackRead];
            }),
          ),
        });
        for (const t of liveTargets) {
          const targetAppt = succLiveNow.find((a) => a.role === t.role) ?? successorAppt;
          const roleAttempts = reassignedAttempts
            .filter((a) => a.role === t.role)
            .map((a) => ({ attemptId: a.attemptId, action: a.action, leaseUntil: a.leaseUntil }));
          appendHandoverChecklistInTx(this.store, {
            project: this.project,
            org: this.org,
            role: targetAppt.role,
            knowledgeRole: t.role,
            fromAgent: employee,
            toAgent: handoverTo,
            toGeneration: targetAppt.generation,
            authorizedBy: host,
            reason,
            now,
            jobs: jobsByRole.get(t.role) ?? [],
            attempts: roleAttempts,
          });
        }
      }

      return {
        movedJobs,
        movedAttempts,
        reassignedAttempts,
        revoked,
        pausedAt,
        nextGrant,
        nextMode,
        successorNextGrant,
      };
    });

    this.board.setGrant({
      agent: employee,
      read: txResult.nextGrant.read,
      publish: txResult.nextGrant.publish,
    });
    this.board.control(employee, txResult.nextMode);
    if (handoverTo !== null && txResult.successorNextGrant !== null) {
      this.board.setGrant({
        agent: handoverTo,
        read: txResult.successorNextGrant.read,
        publish: txResult.successorNextGrant.publish,
      });
    }

    return {
      employee,
      action: input.action,
      handoverTo,
      movedJobs: txResult.movedJobs,
      movedAttempts: txResult.movedAttempts,
      reassignedAttempts: txResult.reassignedAttempts,
      handover: handoverTo ? this.membership.handoverFor(handoverTo) : [],
      revoked: txResult.revoked,
      pausedAt: txResult.pausedAt,
    };
  }

  /** Host-only: resume a previously paused employee (or specific role) whose appointment is still live. */
  resume(host: string, input: ResumeInput): MemberRecord {
    this.requireHost(host);
    const employee = name(input.employee);
    const roleFilter = input.role !== undefined ? name(input.role) : undefined;
    const allLive = this.liveAppointments().filter((a) => a.agent === employee);
    const targets = allLive.filter((a) => roleFilter === undefined || a.role === roleFilter);
    if (!targets.length) {
      if (this.board.contracts.hasRevokedOnly(this.project, this.org, employee))
        throw new ContractError(
          "STALE_GENERATION",
          "employee " + employee + " appointment has been revoked",
        );
      throw new ContractError("UNKNOWN_AGENT", "employee " + employee + " has no active appointment");
    }
    const readTopics = input.read !== undefined ? normalizeTopics(input.read, ["room"]) : undefined;
    const publishTopics = input.publish !== undefined ? normalizeTopics(input.publish, ["room"]) : undefined;
    const now = this.clock();
    const { primary, union } = this.store.write(() => {
      const existingByRole = new Map(this.roleStatesFor(employee).map((r) => [r.role, r]));
      for (const appt of targets) {
        const prev = existingByRole.get(appt.role);
        const rList = readTopics ?? (prev ? (JSON.parse(prev.read_topics) as string[]) : ["room"]);
        const pList = publishTopics ?? (prev ? (JSON.parse(prev.publish_topics) as string[]) : ["room"]);
        this.store.run(
          `INSERT INTO recruitment_role_states(project,org,agent,role,read_topics,publish_topics,paused_at,updated_at)
           VALUES (?,?,?,?,?,?,NULL,?)
           ON CONFLICT(project,org,agent,role) DO UPDATE SET
             read_topics=excluded.read_topics,
             publish_topics=excluded.publish_topics,
             paused_at=NULL,
             updated_at=excluded.updated_at`,
          this.project,
          this.org,
          employee,
          appt.role,
          JSON.stringify(rList),
          JSON.stringify(pList),
          now,
        );
      }
      this.store.run(
        "UPDATE recruitment_profiles SET paused_at=NULL,updated_at=? WHERE project=? AND org=? AND agent=?",
        now,
        this.project,
        this.org,
        employee,
      );
      const nextUnion = this.unionScopeForRoles(employee, allLive);
      this.store.run(
        "UPDATE member_bindings SET scope=?,updated_at=? WHERE project=? AND org=? AND agent=?",
        JSON.stringify({ read: nextUnion.read, publish: nextUnion.publish }),
        now,
        this.project,
        this.org,
        employee,
      );
      this.store.record("recruitment.resume", employee, targets[0]!.role, "gen=" + targets[0]!.generation);
      return { primary: targets[0]!, union: nextUnion };
    });
    this.board.setGrant({ agent: employee, read: union.read, publish: union.publish });
    this.board.control(employee, "active");
    if (input.session !== undefined) {
      return this.membership.reconnect(host, {
        employee,
        session: input.session,
        name: input.name,
      });
    }
    return {
      project: this.project,
      org: this.org,
      employee,
      role: primary.role,
      generation: primary.generation,
      session: null,
      name: input.name ?? employee,
      read: union.read,
      publish: union.publish,
      status: "active",
    };
  }

  getPosting(postingId: string): RecruitmentPosting | null {
    const row = this.store.one<PostingRow>(
      "SELECT * FROM recruitment_postings WHERE project=? AND org=? AND id=?",
      this.project,
      this.org,
      postingId,
    );
    return row ? toPosting(row) : null;
  }

  listPostings(status?: PostingStatus): RecruitmentPosting[] {
    const rows = status
      ? this.store.all<PostingRow>(
          "SELECT * FROM recruitment_postings WHERE project=? AND org=? AND status=? ORDER BY created_at,rowid",
          this.project,
          this.org,
          status,
        )
      : this.store.all<PostingRow>(
          "SELECT * FROM recruitment_postings WHERE project=? AND org=? ORDER BY created_at,rowid",
          this.project,
          this.org,
        );
    return rows.map(toPosting);
  }

  listApplications(postingId: string): RecruitmentApplication[] {
    return this.store
      .all<ApplicationRow>(
        "SELECT * FROM recruitment_applications WHERE project=? AND org=? AND posting_id=? ORDER BY created_at,rowid",
        this.project,
        this.org,
        postingId,
      )
      .map(toApplication);
  }
}
