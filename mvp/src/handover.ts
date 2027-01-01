import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { Board } from "./board";
import { name } from "./contracts";
import { ContractError, type Appointment } from "./contracts-v2";
import {
  propose,
  recordScopedDecision,
  review,
  type KnowledgeScope,
  proposalOrder,
  type Proposal,
} from "./knowledge";
import type { HandoverEntry, Membership } from "./neo/membership";
import type { Project } from "./project";
import {
  BOARD_KNOWLEDGE_SCHEMA_VERSION,
  migrationCommand,
  type Store,
} from "./storage";

/** Hard upper bound on total UTF-8 bytes returned by a single wake/recall call. */
export const RECALL_MAX_BYTES = 16 * 1024;
/** Hard upper bound on total knowledge items returned by a single wake/recall call. */
export const RECALL_MAX_ITEMS = 20;
/** Hard upper bound on UTF-8 bytes per recalled item before truncation with ref. */
export const RECALL_ITEM_MAX_BYTES = 4 * 1024;

export interface KnowledgeBindingRecord {
  proposalId: string;
  project: string;
  org: string;
  kind: "project" | "role";
  role: string | null;
  page: string;
  version: number;
  supersedes: string | null;
  digest: string;
  source: string;
  filePath: string;
  proposedBy: string;
  approvedBy: string;
  approvedAt: number;
  expiresAt: number | null;
}

export interface KnowledgeTraceEntry extends KnowledgeBindingRecord {
  status: "active" | "superseded" | "expired";
  integrity: KnowledgeIntegrity;
}

export interface KnowledgeVersionRef {
  proposalId: string;
  kind: "project" | "role";
  role: string | null;
  page: string;
  version: number;
  digest: string;
  source: string;
}

export interface RecallItem extends KnowledgeVersionRef {
  filePath: string;
  content: string;
  bytes: number;
  truncated: boolean;
  approvedBy: string;
  approvedAt: number;
  expiresAt: number | null;
}

export interface RecallResult {
  employee: string;
  activeRoles: string[];
  items: RecallItem[];
  totalBytes: number;
  maxBytes: number;
  maxItems: number;
  truncated: boolean;
  omittedRefs: KnowledgeVersionRef[];
}

export interface MemorySealRecord {
  project: string;
  org: string;
  employee: string;
  sealed: boolean;
  sealedAt: number | null;
  sealedBy: string | null;
  sealReason: string | null;
  unsealedAt: number | null;
  unsealedBy: string | null;
  unsealReason: string | null;
}

export interface ApproveKnowledgeInput {
  project: Project;
  proposalId: string;
  digest: string;
  scope: KnowledgeScope;
  supersedes?: string;
  expiresAt?: number;
}

export interface ProposeLayeredInput {
  session: string;
  page: string;
  text: string;
  source: string;
  scope: { kind: "project" } | { kind: "role"; role?: string };
}

export interface WakeContext {
  employee: string;
  activeRoles: { role: string; generation: number }[];
  read: string[];
  publish: string[];
  handover: HandoverEntry[];
  recall: RecallResult;
  checkpoint: string | null;
}

export interface KnowledgeHandoverOptions {
  now?: () => number;
  stateDir: string;
}

interface BindingDbRow {
  proposal_id: string;
  project: string;
  org: string;
  kind: "project" | "role";
  role: string | null;
  page: string;
  version: number;
  supersedes: string | null;
  digest: string;
  source: string;
  file_path: string;
  proposed_by: string;
  approved_by: string;
  approved_at: number;
  expires_at: number | null;
  file_sha256: string;
}

interface SealDbRow {
  project: string;
  org: string;
  agent: string;
  sealed_at: number | null;
  sealed_by: string | null;
  seal_reason: string | null;
  unsealed_at: number | null;
  unsealed_by: string | null;
  unseal_reason: string | null;
}

function toBindingRecord(r: BindingDbRow): KnowledgeBindingRecord {
  return {
    proposalId: r.proposal_id,
    project: r.project,
    org: r.org,
    kind: r.kind,
    role: r.role,
    page: r.page,
    version: r.version,
    supersedes: r.supersedes,
    digest: r.digest,
    source: r.source,
    filePath: r.file_path,
    proposedBy: r.proposed_by,
    approvedBy: r.approved_by,
    approvedAt: r.approved_at,
    expiresAt: r.expires_at,
  };
}

function toSealRecord(r: SealDbRow): MemorySealRecord {
  return {
    project: r.project,
    org: r.org,
    employee: r.agent,
    sealed: r.sealed_at !== null,
    sealedAt: r.sealed_at,
    sealedBy: r.sealed_by,
    sealReason: r.seal_reason,
    unsealedAt: r.unsealed_at,
    unsealedBy: r.unsealed_by,
    unsealReason: r.unseal_reason,
  };
}

function normalizeReason(raw: string | undefined, fallback: string): string {
  const s = (raw ?? fallback).trim();
  if (!s || s.length > 200 || s.includes("\0"))
    throw new ContractError("INVALID_CONTRACT", "invalid reason");
  return s;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  if (maxBytes <= 0) return { text: "", truncated: true };
  // Slice by code units until UTF-8 byte length fits.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return { text: text.slice(0, lo), truncated: true };
}

/** Fail closed unless the board database has been explicitly migrated to schema v10. */
export function requireKnowledgeSchema(store: Store) {
  if (store.schemaVersion < BOARD_KNOWLEDGE_SCHEMA_VERSION) {
    throw new ContractError(
      "SCHEMA_UPGRADE_REQUIRED",
      "layered knowledge and handover require board schema v" +
        BOARD_KNOWLEDGE_SCHEMA_VERSION +
        " (current v" +
        store.schemaVersion +
        "); run: " +
        migrationCommand(store.path),
    );
  }
}

/** Select active (non-superseded, non-expired) bindings using the supersedes chain, never approved_at. */
function selectActiveBindings(rows: BindingDbRow[], now: number): BindingDbRow[] {
  const supersededIds = new Set<string>();
  for (const r of rows) {
    if (r.supersedes) supersededIds.add(r.supersedes);
  }
  const active: BindingDbRow[] = [];
  for (const r of rows) {
    if (supersededIds.has(r.proposal_id)) continue;
    if (r.expires_at !== null && r.expires_at <= now) continue;
    active.push(r);
  }
  return active;
}

/** Internal tx helper: seal an employee's personal memory without deleting snapshot files. */
function writeMemorySealInTx(
  store: Store,
  project: string,
  org: string,
  agent: string,
  by: string,
  reason: string,
  now: number,
): void {
  if (store.schemaVersion < BOARD_KNOWLEDGE_SCHEMA_VERSION) return;
  store.run(
    `INSERT INTO memory_seals(
       project,org,agent,sealed_at,sealed_by,seal_reason,unsealed_at,unsealed_by,unseal_reason
     ) VALUES (?,?,?,?,?,?,NULL,NULL,NULL)
     ON CONFLICT(project,org,agent) DO UPDATE SET
       sealed_at=excluded.sealed_at,
       sealed_by=excluded.sealed_by,
       seal_reason=excluded.seal_reason,
       unsealed_at=NULL,
       unsealed_by=NULL,
       unseal_reason=NULL`,
    project,
    org,
    agent,
    now,
    by,
    reason,
  );
  store.record("memory.seal", agent, by, reason);
}

/**
 * Single sealing entry point for every path on which an employee may lose the last post:
 * Membership.transfer, Membership.deactivate, Recruitment.downsize (revoke) and ClientRegistry.leave.
 * Seals when the employee has no live appointment left, or when every remaining live appointment is
 * paused because the last unpaused role was revoked. A pause never seals (design section 4), so
 * callers on the pause path do not call this function.
 */
export function sealMemoryInTx(
  store: Store,
  project: string,
  org: string,
  agent: string,
  by: string,
  reason: string,
  now: number,
  options: { force?: boolean } = {},
): boolean {
  if (store.schemaVersion < BOARD_KNOWLEDGE_SCHEMA_VERSION) return false;
  const live = store.all<{ role: string }>(
    "SELECT role FROM contract_appointments WHERE project=? AND org=? AND agent=? AND revoked_at IS NULL",
    project,
    org,
    agent,
  );
  if (live.length > 0) {
    const paused = new Set(
      store
        .all<{ role: string }>(
          "SELECT role FROM recruitment_role_states WHERE project=? AND org=? AND agent=? AND paused_at IS NOT NULL",
          project,
          org,
          agent,
        )
        .map((r) => r.role),
    );
    // force: the employee left (ClientRegistry.leave), which ends every post regardless of appointments.
    if (!options.force && live.some((a) => !paused.has(a.role))) return false;
  }
  writeMemorySealInTx(store, project, org, agent, by, reason, now);
  return true;
}

/** Internal tx helper: active role knowledge version references (never copies content). */
export function activeRoleKnowledgeRefsInTx(
  store: Store,
  project: string,
  org: string,
  role: string,
  now: number,
): KnowledgeVersionRef[] {
  if (store.schemaVersion < BOARD_KNOWLEDGE_SCHEMA_VERSION) return [];
  const rows = store.all<BindingDbRow>(
    `SELECT * FROM knowledge_bindings
     WHERE project=? AND org=? AND kind='role' AND role=?
     ORDER BY page ASC, version ASC`,
    project,
    org,
    role,
  );
  return selectActiveBindings(rows, now).map((r) => ({
    proposalId: r.proposal_id,
    kind: r.kind,
    role: r.role,
    page: r.page,
    version: r.version,
    digest: r.digest,
    source: r.source,
  }));
}

/**
 * Attribute each moved job to a target role for the handover checklist.
 * A single target role owns every job moved by that downsize (including jobs marked
 * jobDisposition="handover"). With several target roles, use the linked contract task first,
 * then exclusive per-role read scope. Jobs that still cannot be attributed stay listed for
 * every target role, as before, so that no moved job disappears from the checklists.
 */
export function handoverJobsByRole(
  store: Store,
  input: {
    project: string;
    org: string;
    targetRoles: string[];
    jobs: { id: string; topics: string[] }[];
    roleRead: Record<string, string[]>;
  },
): Map<string, { id: string; topics: string[] }[]> {
  const result = new Map<string, { id: string; topics: string[] }[]>(
    input.targetRoles.map((r) => [r, []]),
  );
  for (const job of input.jobs) {
    let owner: string | null = null;
    if (input.targetRoles.length === 1) {
      owner = input.targetRoles[0]!;
    } else if (store.schemaVersion >= BOARD_KNOWLEDGE_SCHEMA_VERSION) {
      const row = store.one<{ inputs: string; workflow: string }>(
        "SELECT inputs,workflow FROM jobs WHERE project=? AND id=?",
        input.project,
        job.id,
      );
      const contractRoles = new Set<string>();
      if (row) {
        for (const eid of JSON.parse(row.inputs) as string[]) {
          for (const t of store.all<{ role: string }>(
            "SELECT role FROM contract_tasks WHERE project=? AND org=? AND event=?",
            input.project,
            input.org,
            eid,
          ))
            contractRoles.add(t.role);
        }
        if (contractRoles.size === 0 && row.workflow) {
          for (const t of store.all<{ role: string }>(
            "SELECT role FROM contract_tasks WHERE project=? AND org=? AND workflow=?",
            input.project,
            input.org,
            row.workflow,
          ))
            contractRoles.add(t.role);
        }
      }
      const linked = input.targetRoles.filter((r) => contractRoles.has(r));
      if (linked.length === 1) {
        owner = linked[0]!;
      } else if (linked.length === 0 && job.topics.length > 0) {
        const scoped = input.targetRoles.filter((r) => {
          const read = input.roleRead[r] ?? [];
          return job.topics.every((t) => read.includes(t));
        });
        if (scoped.length === 1) owner = scoped[0]!;
      }
    }
    const entry = { id: job.id, topics: job.topics };
    if (owner !== null) result.get(owner)!.push(entry);
    else for (const list of result.values()) list.push(entry);
  }
  return result;
}

/**
 * Internal tx helper: append a structured handover checklist into member_handovers.
 * Role knowledge is referenced by page@version + proposalId only (never copied).
 * Personal memory is never included.
 */
export function appendHandoverChecklistInTx(
  store: Store,
  input: {
    project: string;
    org: string;
    role: string;
    knowledgeRole?: string;
    fromAgent: string;
    toAgent: string;
    toGeneration: number;
    authorizedBy: string;
    reason: string;
    now: number;
    jobs?: { id: string; topics: string[] }[];
    attempts?: { attemptId: string; action: string; leaseUntil?: number }[];
  },
): boolean {
  if (store.schemaVersion < BOARD_KNOWLEDGE_SCHEMA_VERSION) return false;
  const kRole = input.knowledgeRole ?? input.role;
  const refs = activeRoleKnowledgeRefsInTx(
    store,
    input.project,
    input.org,
    kRole,
    input.now,
  );
  const jobs = input.jobs ?? [];
  const attempts = input.attempts ?? [];
  if (!refs.length && !jobs.length && !attempts.length) return false;

  const schedules = store.all<{ id: string; next_at: number }>(
    `SELECT id,next_at FROM schedules
     WHERE project=? AND enabled=1 AND next_at IS NOT NULL
     ORDER BY next_at ASC LIMIT 5`,
    input.project,
  );

  const parts: string[] = [
    "owner=" + input.toAgent + " (from=" + input.fromAgent + ", authorizedBy=" + input.authorizedBy + ")",
  ];
  if (jobs.length) {
    parts.push("jobs=" + jobs.map((j) => j.id + "(" + j.topics.join(",") + ")").join(", "));
  }
  if (attempts.length) {
    parts.push(
      "attempts=" +
        attempts
          .map(
            (a) =>
              a.attemptId +
              ":" +
              a.action +
              (a.leaseUntil ? "@due=" + a.leaseUntil : ""),
          )
          .join(", "),
    );
  }
  if (schedules.length) {
    parts.push("deadlines=" + schedules.map((s) => s.id + "@" + s.next_at).join(", "));
  }
  if (refs.length) {
    parts.push(
      "knowledge=" +
        refs.map((r) => r.page + "@v" + r.version + "(" + r.proposalId + ")").join(", "),
    );
  }

  const summary = parts.join("; ").slice(0, 4096);
  const artifact = JSON.stringify({
    role: input.role,
    from: input.fromAgent,
    to: input.toAgent,
    authorizedBy: input.authorizedBy,
    reason: input.reason,
    jobs: jobs.map((j) => ({ id: j.id, topics: j.topics })),
    attempts: attempts.map((a) => ({
      attemptId: a.attemptId,
      action: a.action,
      ...(a.leaseUntil !== undefined ? { leaseUntil: a.leaseUntil } : {}),
    })),
    deadlines: schedules.map((s) => ({ schedule: s.id, nextAt: s.next_at })),
    knowledgeRefs: refs.map((r) => ({
      page: r.page,
      version: r.version,
      proposalId: r.proposalId,
      digest: r.digest,
      source: r.source,
    })),
  });

  store.run(
    `INSERT INTO member_handovers(
       project,org,role,from_agent,to_agent,to_generation,title,summary,artifact,authorized_by,at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    input.project,
    input.org,
    input.role,
    input.fromAgent,
    input.toAgent,
    input.toGeneration,
    "Role handover checklist (" + kRole + ")",
    summary,
    artifact.slice(0, 2048),
    input.authorizedBy,
    input.now,
  );
  return true;
}

/** Concise budgeted wake-up summary for Room when an employee comes online on a v10 board. */
export function formatWakeSummary(
  store: Store,
  project: string,
  org: string,
  employee: string,
  now = Date.now(),
): string | null {
  if (store.schemaVersion < BOARD_KNOWLEDGE_SCHEMA_VERSION) return null;
  const live = store.all<{ role: string; generation: number }>(
    `SELECT role,generation FROM contract_appointments
     WHERE project=? AND org=? AND agent=? AND revoked_at IS NULL
     ORDER BY role ASC`,
    project,
    org,
    employee,
  );
  if (!live.length) return null;
  const paused = new Set(
    store
      .all<{ role: string }>(
        `SELECT role FROM recruitment_role_states
         WHERE project=? AND org=? AND agent=? AND paused_at IS NOT NULL`,
        project,
        org,
        employee,
      )
      .map((r) => r.role),
  );
  const activeRoles = live.filter((a) => !paused.has(a.role));
  if (!activeRoles.length) return null;
  const roleSet = new Set(activeRoles.map((a) => a.role));

  const rows = store
    .all<BindingDbRow>(
      `SELECT * FROM knowledge_bindings WHERE project=? AND org=? ORDER BY kind DESC, page ASC, version ASC`,
      project,
      org,
    )
    .filter((r) => r.kind === "project" || (r.role !== null && roleSet.has(r.role)));
  const active = selectActiveBindings(rows, now).slice(0, RECALL_MAX_ITEMS);
  if (!active.length) return null;

  const header =
    "当前职责：" +
    activeRoles.map((a) => a.role + "#" + a.generation).join(", ") +
    "；可用知识版本：";
  const lines = active.map(
    (r) =>
      "- [" +
      (r.kind === "role" ? "role:" + r.role : "project") +
      "] " +
      r.page +
      "@v" +
      r.version +
      " (" +
      r.proposal_id +
      ")",
  );
  const full = header + "\n" + lines.join("\n");
  const clipped = truncateUtf8(full, RECALL_ITEM_MAX_BYTES);
  return clipped.truncated ? clipped.text + "\n[truncated]" : clipped.text;
}

function writeImmutableVersionFile(
  project: Project,
  scope: KnowledgeScope,
  page: string,
  digest: string,
  reviewed: ReturnType<typeof review>,
): { filePath: string; fileSha256: string } {
  const baseDir =
    scope.kind === "role"
      ? join(project.stateDir, "knowledge-scopes", "role", scope.role)
      : join(project.stateDir, "knowledge-scopes", "project");
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const realBase = realpathSync(baseDir);
  if (realBase !== resolve(baseDir)) {
    throw new ContractError("FORBIDDEN", "knowledge scope directory must not be a symlink");
  }
  // Guard: role knowledge must never be placed under project wiki/
  if (scope.kind === "role" && project.knowledge?.root) {
    const wikiDir = resolve(project.knowledge.root, "wiki");
    if (realBase === wikiDir || realBase.startsWith(wikiDir + sep)) {
      throw new ContractError("FORBIDDEN", "role knowledge must not reside inside project wiki/");
    }
  }
  // Name by digest only: versions are assigned at approval and may change after a rollback.
  const fileName = page + "." + digest + ".md";
  const filePath = join(realBase, fileName);
  const body = renderVersionFileBody(scope, page, digest, reviewed);
  const fileSha256 = sha256Hex(body);
  // lstat also detects a dangling symlink at the target path.
  const existing = lstatSync(filePath, { throwIfNoEntry: false });
  if (existing) {
    // Immutable: never overwrite or delete an existing versioned file. Reuse it only if it is
    // byte-identical to the content this approval would write.
    let actual: Buffer | null = null;
    if (existing.isFile()) {
      const readRes = readRegularFileLimited(filePath, MAX_VERSION_FILE_BYTES);
      actual = readRes.kind === "ok" ? readRes.bytes : null;
    }
    if (actual !== null && actual.equals(Buffer.from(body, "utf8"))) {
      return { filePath, fileSha256 };
    }
    throw new ExistingVersionFileConflict(
      reviewed.proposal.id,
      fileSha256,
      actual === null ? null : createHash("sha256").update(actual).digest("hex"),
    );
  }
  writeFileSync(filePath, body, { flag: "wx", mode: 0o600 });
  return { filePath, fileSha256 };
}

class ExistingVersionFileConflict extends ContractError {
  constructor(
    readonly proposalId: string,
    readonly expectedDigest: string,
    readonly actualDigest: string | null,
  ) {
    super(
      "STATE_CONFLICT",
      "existing version file for proposal " + proposalId + " differs from the approved content",
    );
  }
}

/** Deterministic content of an immutable version file, containing only fields fixed at proposal time.
 * Approval metadata (version, approved_by, approved_at, expires_at, supersedes) lives in knowledge_bindings. */
function renderVersionFileBody(
  scope: KnowledgeScope,
  page: string,
  digest: string,
  reviewed: ReturnType<typeof review>,
): string {
  const citation = reviewed.quote
    .map((line, i) =>
      line.trim()
        ? "- " +
          reviewed.proposal.source.split("#")[0] +
          "#L" +
          (Number(reviewed.proposal.source.split("#L")[1].split("-")[0]) + i) +
          " | quote: " +
          line.trim()
        : "",
    )
    .filter(Boolean)
    .join("\n");
  const scopeLabel = scope.kind === "role" ? "role:" + scope.role : "project";
  const body =
    "# " +
    page +
    "\n\n" +
    "> scope: " +
    scopeLabel +
    " | proposal: " +
    reviewed.proposal.id +
    " | digest: " +
    digest +
    " | source: " +
    reviewed.proposal.source +
    "\n\n" +
    reviewed.proposal.text +
    "\n\n## 来源\n\n" +
    citation +
    "\n";
  return body;
}

export type KnowledgeIntegrity = "ok" | "missing" | "mismatch";

const sha256Hex = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");

/** Hard upper bound when reading an immutable version file (2 MiB, matching knowledge.ts). */
const MAX_VERSION_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Safely read a regular file without blocking on FIFOs or following symlinks:
 * 1. lstatSync to reject non-regular entries before opening.
 * 2. openSync with O_RDONLY | O_NOFOLLOW | O_NONBLOCK.
 * 3. fstatSync on the opened fd to re-confirm it is the same regular file (dev/ino) within size limit.
 * 4. Read all bytes from the fd once and close it.
 */
export interface ParentDirIdentity {
  realpath: string;
  dev: number;
  ino: number;
}

/**
 * Capture the realpath and (dev, ino) of a file's parent directory.
 * Rejects symlinked parent directories or non-directory parents.
 */
export function captureParentDirIdentity(filePath: string): ParentDirIdentity {
  const parent = dirname(resolve(filePath));
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(parent);
  } catch {
    throw new ContractError("FORBIDDEN", "parent directory does not exist: " + parent);
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new ContractError("FORBIDDEN", "parent directory must be a real directory, not a symlink: " + parent);
  }
  const real = realpathSync(parent);
  const rst = lstatSync(real);
  if (!rst.isDirectory()) {
    throw new ContractError("FORBIDDEN", "parent directory realpath is not a directory: " + real);
  }
  return { realpath: real, dev: Number(rst.dev), ino: Number(rst.ino) };
}

function verifyParentDirIdentity(
  parentPath: string,
  expected: ParentDirIdentity,
): { ok: true } | { ok: false; reason: string } {
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(parentPath);
  } catch {
    return { ok: false, reason: "parent_dir_missing" };
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return { ok: false, reason: "parent_dir_symlink" };
  }
  let real: string;
  try {
    real = realpathSync(parentPath);
  } catch {
    return { ok: false, reason: "parent_dir_realpath_failed" };
  }
  if (real !== expected.realpath || Number(lst.dev) !== expected.dev || Number(lst.ino) !== expected.ino) {
    return { ok: false, reason: "parent_dir_mismatch" };
  }
  return { ok: true };
}

/**
 * Safely read a regular file with parent-directory realpath + (dev, ino) verification
 * both before opening and after opening the file descriptor (TL0 #13 decision #7).
 * Note: the narrow TOCTOU window between the two parent checks and openSync is documented
 * in the threat model (requires write access to the 0700 parent directory).
 */
export function readRegularFileWithParentCheck(
  filePath: string,
  expectedParent: ParentDirIdentity,
  maxBytes = MAX_VERSION_FILE_BYTES,
): { kind: "ok"; bytes: Buffer } | { kind: "missing" } | { kind: "invalid"; reason: string } {
  const resolved = resolve(filePath);
  const parent = dirname(resolved);
  const before = verifyParentDirIdentity(parent, expectedParent);
  if (!before.ok) {
    return { kind: "invalid", reason: before.reason };
  }
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" ? { kind: "missing" } : { kind: "invalid", reason: "lstat_failed" };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { kind: "invalid", reason: "not_regular_file" };
  }
  if (lst.size > maxBytes) {
    return { kind: "invalid", reason: "file_too_large" };
  }
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(resolved, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" ? { kind: "missing" } : { kind: "invalid", reason: "open_failed" };
  }
  try {
    const after = verifyParentDirIdentity(parent, expectedParent);
    if (!after.ok) {
      return { kind: "invalid", reason: after.reason === "parent_dir_mismatch" ? "parent_dir_changed" : after.reason };
    }
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      return { kind: "invalid", reason: "not_regular_file" };
    }
    if (fst.size > maxBytes) {
      return { kind: "invalid", reason: "file_too_large" };
    }
    if (fst.dev !== lst.dev || fst.ino !== lst.ino) {
      return { kind: "invalid", reason: "file_changed" };
    }
    const bytes = readFileSync(fd);
    if (bytes.length > maxBytes) {
      return { kind: "invalid", reason: "file_too_large" };
    }
    return { kind: "ok", bytes };
  } catch {
    return { kind: "invalid", reason: "read_failed" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

export function readRegularFileLimited(
  filePath: string,
  maxBytes = MAX_VERSION_FILE_BYTES,
): { kind: "ok"; bytes: Buffer } | { kind: "missing" } | { kind: "invalid"; reason: string } {
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" ? { kind: "missing" } : { kind: "invalid", reason: "lstat_failed" };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { kind: "invalid", reason: "not_regular_file" };
  }
  if (lst.size > maxBytes) {
    return { kind: "invalid", reason: "file_too_large" };
  }
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" ? { kind: "missing" } : { kind: "invalid", reason: "open_failed" };
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      return { kind: "invalid", reason: "not_regular_file" };
    }
    if (fst.size > maxBytes) {
      return { kind: "invalid", reason: "file_too_large" };
    }
    if (fst.dev !== lst.dev || fst.ino !== lst.ino) {
      return { kind: "invalid", reason: "file_changed" };
    }
    const bytes = readFileSync(fd);
    if (bytes.length > maxBytes) {
      return { kind: "invalid", reason: "file_too_large" };
    }
    return { kind: "ok", bytes };
  } catch {
    return { kind: "invalid", reason: "read_failed" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

/**
 * Verify an approved version file against knowledge_bindings.file_sha256, the sha256 of the file
 * bytes recorded when the immutable version file was written. knowledge_bindings.digest stays the
 * review digest used for approval and is not used here.
 */
function verifyKnowledgeParentDir(
  row: BindingDbRow,
  stateDir: string,
): { ok: true; parent: ParentDirIdentity } | { ok: false } {
  const fileDir = dirname(resolve(row.file_path));
  const suffix =
    row.kind === "role"
      ? ["knowledge-scopes", "role", row.role ?? ""]
      : ["knowledge-scopes", "project"];
  if (row.kind === "role" && !row.role) return { ok: false };

  let baseStateDir: string;
  try {
    baseStateDir = realpathSync(resolve(stateDir));
  } catch {
    return { ok: false };
  }

  // Every segment under stateDir (knowledge-scopes, role/project, <role>) must be a real directory, never a symlink.
  let walk = baseStateDir;
  for (const seg of suffix) {
    walk = join(walk, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(walk);
    } catch {
      return { ok: false };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false };
  }

  let actualParentReal: string;
  let actualParentStat: ReturnType<typeof lstatSync>;
  try {
    actualParentStat = lstatSync(fileDir);
    if (actualParentStat.isSymbolicLink() || !actualParentStat.isDirectory()) return { ok: false };
    actualParentReal = realpathSync(fileDir);
  } catch {
    return { ok: false };
  }
  if (actualParentReal !== walk) return { ok: false };
  return {
    ok: true,
    parent: {
      realpath: walk,
      dev: Number(actualParentStat.dev),
      ino: Number(actualParentStat.ino),
    },
  };
}

function checkBindingIntegrity(
  row: BindingDbRow,
  stateDir: string,
): {
  status: KnowledgeIntegrity;
  expectedDigest: string | null;
  actualDigest: string | null;
  bytes: Buffer | null;
} {
  const parentCheck = verifyKnowledgeParentDir(row, stateDir);
  if (!parentCheck.ok) {
    return { status: "mismatch", expectedDigest: row.file_sha256, actualDigest: null, bytes: null };
  }
  // Read once via parent-dir realpath/dev/ino + O_NOFOLLOW|O_NONBLOCK regular-file check.
  const res = readRegularFileWithParentCheck(row.file_path, parentCheck.parent, MAX_VERSION_FILE_BYTES);
  if (res.kind === "missing") {
    return { status: "missing", expectedDigest: row.file_sha256, actualDigest: null, bytes: null };
  }
  if (res.kind === "invalid") {
    return { status: "mismatch", expectedDigest: row.file_sha256, actualDigest: null, bytes: null };
  }
  const actualDigest = createHash("sha256").update(res.bytes).digest("hex");
  return {
    status: actualDigest === row.file_sha256 ? "ok" : "mismatch",
    expectedDigest: row.file_sha256,
    actualDigest,
    bytes: res.bytes,
  };
}

/** Read a proposal record without re-reading its raw source (used for supersedes validation). */
function readProposalRecord(project: Project, id: string): Proposal | null {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return null;
  const path = join(project.stateDir, "proposals", id + ".json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Proposal;
  } catch {
    return null;
  }
}

export class KnowledgeHandover {
  private readonly store: Store;
  private readonly project: string;
  private readonly org: string;
  private readonly host: string;
  private readonly clock: () => number;
  private readonly stateDir: string;

  constructor(
    private readonly board: Board,
    private readonly membership: Membership,
    options: KnowledgeHandoverOptions,
  ) {
    this.store = board.storeHandle();
    requireKnowledgeSchema(this.store);
    this.project = membership.project;
    this.org = membership.org;
    this.host = membership.host;
    if (typeof options?.stateDir !== "string" || !options.stateDir.trim()) {
      throw new ContractError("INVALID_CONTRACT", "KnowledgeHandover requires stateDir");
    }
    this.stateDir = resolve(options.stateDir);
    this.clock = options.now ?? (() => Date.now());
  }

  private requireHost(actor: string) {
    if (name(actor) !== this.host) {
      throw new ContractError("FORBIDDEN", "only host " + this.host + " can perform this operation");
    }
  }

  private activeUnpausedRolesFor(employee: string): Appointment[] {
    const live = this.board.contracts
      .listAppointments(this.project, this.org)
      .filter((a) => a.agent === employee && a.revokedAt === null);
    if (!live.length) return [];
    const paused = new Set(
      this.store
        .all<{ role: string }>(
          `SELECT role FROM recruitment_role_states
           WHERE project=? AND org=? AND agent=? AND paused_at IS NOT NULL`,
          this.project,
          this.org,
          employee,
        )
        .map((r) => r.role),
    );
    return live.filter((a) => !paused.has(a.role));
  }

  /**
   * Submit a knowledge proposal through the existing proposals/<uuid>.json flow.
   * For role scope, multi-role employees must specify role explicitly (STATE_CONFLICT if omitted).
   */
  proposeKnowledge(project: Project, input: ProposeLayeredInput): Proposal {
    if (project.id !== this.project) {
      throw new ContractError("FORBIDDEN", "cross-project proposal denied");
    }
    const session = name(input.session);
    let resolvedScope: KnowledgeScope;
    if (input.scope.kind === "project") {
      resolvedScope = { kind: "project" };
    } else {
      const explicitRole =
        input.scope.role !== undefined && input.scope.role.trim() !== ""
          ? name(input.scope.role)
          : undefined;
      if (session === this.host) {
        if (!explicitRole) {
          throw new ContractError("INVALID_CONTRACT", "host role knowledge proposal must specify role");
        }
        resolvedScope = { kind: "role", role: explicitRole };
      } else {
        const binding = this.store.one<{ agent: string }>(
          "SELECT agent FROM member_bindings WHERE project=? AND org=? AND session=?",
          this.project,
          this.org,
          session,
        );
        if (!binding) {
          throw new ContractError("FORBIDDEN", "session " + session + " is not bound to an employee");
        }
        const activeRoles = this.activeUnpausedRolesFor(binding.agent);
        if (!activeRoles.length) {
          throw new ContractError("FORBIDDEN", "employee " + binding.agent + " has no active unpaused role");
        }
        if (explicitRole) {
          if (!activeRoles.some((a) => a.role === explicitRole)) {
            throw new ContractError(
              "FORBIDDEN",
              "employee " + binding.agent + " does not hold active unpaused role " + explicitRole,
            );
          }
          resolvedScope = { kind: "role", role: explicitRole };
        } else if (activeRoles.length === 1) {
          resolvedScope = { kind: "role", role: activeRoles[0]!.role };
        } else {
          throw new ContractError(
            "STATE_CONFLICT",
            "multi-role employee " +
              binding.agent +
              " must specify role for role knowledge; active roles: " +
              activeRoles.map((a) => a.role).join(", "),
          );
        }
      }
    }
    return propose(project, {
      session,
      page: input.page,
      text: input.text,
      source: input.source,
      scope: resolvedScope,
    });
  }

  /**
   * Host-only approval of a reviewed proposal into v10 knowledge_bindings.
   * - Role knowledge requires explicit role and verifies proposal session -> employee -> active unpaused role.
   * - Project policy proposals are not blocked by role appointment checks.
   * - Supersedes chain governs conflict resolution (never approved_at).
   * - Writes immutable versioned files; role knowledge never enters project wiki/.
   */
  approveKnowledge(actor: string, input: ApproveKnowledgeInput): KnowledgeBindingRecord {
    this.requireHost(actor);
    if (input.project.id !== this.project) {
      throw new ContractError("FORBIDDEN", "cross-project knowledge approval denied");
    }
    const scope = input.scope;
    let role: string | null = null;
    if (scope.kind === "role") {
      if (!scope.role || !scope.role.trim()) {
        throw new ContractError("INVALID_CONTRACT", "role scope requires explicit role");
      }
      role = name(scope.role);
    } else if (scope.kind !== "project") {
      throw new ContractError("INVALID_CONTRACT", "invalid knowledge scope");
    }
    if (
      input.expiresAt !== undefined &&
      (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= 0)
    ) {
      throw new ContractError("INVALID_CONTRACT", "invalid expiresAt");
    }

    const reviewed = review(input.project, input.proposalId);
    if (reviewed.digest !== input.digest) {
      throw new ContractError("STATE_CONFLICT", "proposal or source changed; review again");
    }

    // The approval scope follows the proposal. The host may only verify it, never rewrite it;
    // to change scope the proposal must be rejected and resubmitted.
    const proposalScope: KnowledgeScope = reviewed.proposal.scope ?? { kind: "project" };
    const proposalRole = proposalScope.kind === "role" ? proposalScope.role : null;
    if (
      reviewed.proposal.project !== this.project ||
      proposalScope.kind !== scope.kind ||
      proposalRole !== role
    ) {
      throw new ContractError(
        "SCOPE_MISMATCH",
        "approval scope " +
          (scope.kind === "role" ? "role:" + role : "project") +
          " does not match proposal scope " +
          (proposalRole !== null ? "role:" + proposalRole : "project"),
      );
    }

    const now = this.clock();

    try {
      return this.store.write(() => {
        // Idempotency check
        const existingSelf = this.store.one<BindingDbRow>(
          "SELECT * FROM knowledge_bindings WHERE proposal_id=?",
          input.proposalId,
        );
        if (existingSelf) {
          if (
            existingSelf.digest !== input.digest ||
            existingSelf.kind !== scope.kind ||
            existingSelf.role !== role
          ) {
            throw new ContractError("STATE_CONFLICT", "proposal already approved with different parameters");
          }
          return toBindingRecord(existingSelf);
        }

        // Resolve proposer identity from proposal.session
        const propSession = reviewed.proposal.session;
        let proposedBy: string;
        if (propSession === this.host) {
          proposedBy = this.host;
        } else {
          const binding = this.store.one<{ agent: string }>(
            "SELECT agent FROM member_bindings WHERE project=? AND org=? AND session=?",
            this.project,
            this.org,
            propSession,
          );
          if (scope.kind === "role") {
            if (!binding) {
              throw new ContractError(
                "FORBIDDEN",
                "proposal session " + propSession + " is not bound to any employee",
              );
            }
            const activeAppt = this.board.contracts.activeAppointment(this.project, this.org, role!);
            if (!activeAppt || activeAppt.agent !== binding.agent) {
              throw new ContractError(
                "FORBIDDEN",
                "employee " + binding.agent + " does not hold an active appointment for role " + role,
              );
            }
            const roleState = this.store.one<{ paused_at: number | null }>(
              "SELECT paused_at FROM recruitment_role_states WHERE project=? AND org=? AND agent=? AND role=?",
              this.project,
              this.org,
              binding.agent,
              role!,
            );
            if (roleState && roleState.paused_at !== null) {
              throw new ContractError(
                "FORBIDDEN",
                "employee " + binding.agent + " is paused on role " + role,
              );
            }
            proposedBy = binding.agent;
          } else {
            // Project policy proposals are not restricted by role appointment.
            proposedBy = binding ? binding.agent : propSession;
          }
        }

        // Check supersedes chain for this (project, org, kind, role, page)
        const page = reviewed.proposal.page;
        const existing = this.store.all<BindingDbRow>(
          `SELECT * FROM knowledge_bindings
         WHERE project=? AND org=? AND kind=? AND COALESCE(role, '')=? AND page=?
         ORDER BY version ASC`,
          this.project,
          this.org,
          scope.kind,
          role ?? "",
          page,
        );
        const supersededIds = new Set<string>();
        let maxVersion = 0;
        for (const row of existing) {
          if (row.supersedes) supersededIds.add(row.supersedes);
          if (row.version > maxVersion) maxVersion = row.version;
        }
        const heads = existing.filter((r) => !supersededIds.has(r.proposal_id));
        const alreadySupersededByNewer = supersededIds.has(input.proposalId);

        if (input.supersedes !== undefined) {
          this.validateSupersedes(
            input.project,
            input.proposalId,
            input.supersedes,
            scope.kind,
            role,
            page,
            reviewed.proposal.at,
          );
        }

        if (existing.length > 0 && !alreadySupersededByNewer) {
          if (!input.supersedes) {
            throw new ContractError(
              "STATE_CONFLICT",
              "page " +
                page +
                " already has active approved version " +
                heads.map((h) => h.proposal_id).join(",") +
                "; specify supersedes to update",
            );
          }
          if (supersededIds.has(input.supersedes)) {
            throw new ContractError(
              "STATE_CONFLICT",
              "version " +
                input.supersedes +
                " is already superseded; active version is " +
                heads.map((h) => h.proposal_id).join(","),
            );
          }
          if (!heads.some((h) => h.proposal_id === input.supersedes)) {
            throw new ContractError(
              "STATE_CONFLICT",
              "supersedes target " + input.supersedes + " is not an active version of " + page,
            );
          }
        }

        const version = maxVersion + 1;
        const resolvedScope: KnowledgeScope =
          scope.kind === "role" ? { kind: "role", role: role! } : { kind: "project" };

        const { filePath, fileSha256 } = writeImmutableVersionFile(
          input.project,
          resolvedScope,
          page,
          input.digest,
          reviewed,
        );

        // Record decision in existing knowledge.sqlite ledger; never publish role knowledge or
        // out-of-order already-superseded proposals into project wiki/.
        recordScopedDecision(input.project, input.proposalId, input.digest, true, {
          skipWikiPublish: scope.kind === "role" || alreadySupersededByNewer,
        });

        this.store.run(
          `INSERT INTO knowledge_bindings(
           proposal_id,project,org,kind,role,page,version,supersedes,
           digest,source,file_path,proposed_by,approved_by,approved_at,expires_at,file_sha256
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          input.proposalId,
          this.project,
          this.org,
          scope.kind,
          role,
          page,
          version,
          input.supersedes ?? null,
          input.digest,
          reviewed.proposal.source,
          filePath,
          proposedBy,
          actor,
          now,
          input.expiresAt ?? null,
          fileSha256,
        );
        this.store.record(
          "knowledge.approve",
          proposedBy,
          input.proposalId,
          (scope.kind === "role" ? "role:" + role : "project") +
            " " +
            page +
            "@v" +
            version +
            (alreadySupersededByNewer ? " (historical/superseded)" : ""),
        );

        const saved = this.store.one<BindingDbRow>(
          "SELECT * FROM knowledge_bindings WHERE proposal_id=?",
          input.proposalId,
        )!;
        return toBindingRecord(saved);
      });
    } catch (e) {
      // The approval transaction has rolled back; persist the audit in its own transaction.
      if (e instanceof ExistingVersionFileConflict) {
        this.store.write(() => {
          this.store.record(
            "knowledge.integrity_failed",
            actor,
            input.proposalId,
            JSON.stringify({
              proposal_id: input.proposalId,
              expected_digest: e.expectedDigest,
              actual_digest: e.actualDigest,
            }),
          );
        });
      }
      throw e;
    }
  }

  /**
   * supersedes must form an acyclic chain. The target must be a proposal of the same project, org,
   * kind, role and page that is older than this proposal (proposal creation time; proposals created in the same millisecond are ordered by insertion sequence), and
   * following stored supersedes links from the target must never reach this proposal.
   * A newer proposal may be approved before the older one it supersedes (out-of-order approval);
   * the older one is then stored as superseded history. Runs for every approval that names
   * supersedes, including older proposals approved late.
   */
  private validateSupersedes(
    project: Project,
    proposalId: string,
    target: string,
    kind: string,
    role: string | null,
    page: string,
    proposalAt: string,
  ): void {
    if (target === proposalId) {
      throw new ContractError("INVALID_CONTRACT", "proposal cannot supersede itself");
    }
    const targetProposal = readProposalRecord(project, target);
    if (!targetProposal) {
      throw new ContractError("STATE_CONFLICT", "supersedes target " + target + " does not exist");
    }
    const targetScope: KnowledgeScope = targetProposal.scope ?? { kind: "project" };
    const targetRole = targetScope.kind === "role" ? targetScope.role : null;
    const targetRow = this.store.one<BindingDbRow>(
      "SELECT * FROM knowledge_bindings WHERE proposal_id=?",
      target,
    );
    if (
      targetProposal.project !== this.project ||
      (targetRow && (targetRow.project !== this.project || targetRow.org !== this.org)) ||
      targetScope.kind !== kind ||
      targetRole !== role ||
      targetProposal.page !== page
    ) {
      throw new ContractError(
        "STATE_CONFLICT",
        "supersedes target " + target + " is not in the same project, org, kind, role and page",
      );
    }
    const targetAt = Date.parse(targetProposal.at);
    const selfAt = Date.parse(proposalAt);
    let targetIsOlder = targetAt < selfAt;
    if (targetAt === selfAt) {
      // Same millisecond: insertion sequence decides, so the order is deterministic.
      const targetSeq = proposalOrder(project, target);
      const selfSeq = proposalOrder(project, proposalId);
      if (targetSeq === null || selfSeq === null) {
        throw new ContractError(
          "STATE_CONFLICT",
          "supersedes target " + target + " has the same creation time and no insertion order",
        );
      }
      targetIsOlder = targetSeq < selfSeq;
    }
    if (!targetIsOlder) {
      throw new ContractError(
        "STATE_CONFLICT",
        "supersedes target " + target + " is not older than proposal " + proposalId,
      );
    }
    // Walk the stored chain from the target; reaching this proposal means a cycle.
    const seen = new Set<string>();
    let cursor: string | null = target;
    while (cursor) {
      if (cursor === proposalId) {
        throw new ContractError("STATE_CONFLICT", "supersedes would create a cycle at " + proposalId);
      }
      if (seen.has(cursor)) {
        throw new ContractError("STATE_CONFLICT", "existing supersedes chain contains a cycle at " + cursor);
      }
      seen.add(cursor);
      const link: { supersedes: string | null } | null = this.store.one<{ supersedes: string | null }>(
        "SELECT supersedes FROM knowledge_bindings WHERE proposal_id=?",
        cursor,
      );
      cursor = link?.supersedes ?? null;
    }
  }

  /** Host-only rejection through the existing review/decision ledger. */
  rejectKnowledge(actor: string, project: Project, proposalId: string, digest: string) {
    this.requireHost(actor);
    if (project.id !== this.project) {
      throw new ContractError("FORBIDDEN", "cross-project knowledge rejection denied");
    }
    const { decision } = recordScopedDecision(project, proposalId, digest, false, {
      skipWikiPublish: true,
    });
    this.store.write(() => {
      this.store.record("knowledge.reject", actor, proposalId, decision.summary);
    });
    return decision;
  }

  /**
   * Budgeted recall of active role knowledge (union of active unpaused roles) + project policy.
   * Excludes superseded versions, expired entries, paused roles, and cross-project materials.
   */
  recallFor(
    employeeInput: string,
    options: { maxBytes?: number; maxItems?: number; itemMaxBytes?: number; now?: number } = {},
  ): RecallResult {
    const employee = name(employeeInput);
    const activeAppts = this.activeUnpausedRolesFor(employee);
    if (!activeAppts.length) {
      throw new ContractError(
        "FORBIDDEN",
        "employee " + employee + " has no active unpaused role",
      );
    }
    const activeRoles = activeAppts.map((a) => a.role).sort();
    const roleSet = new Set(activeRoles);
    const now = options.now ?? this.clock();

    const maxBytes = Math.min(options.maxBytes ?? RECALL_MAX_BYTES, RECALL_MAX_BYTES);
    const maxItems = Math.min(options.maxItems ?? RECALL_MAX_ITEMS, RECALL_MAX_ITEMS);
    const itemMaxBytes = Math.min(
      options.itemMaxBytes ?? RECALL_ITEM_MAX_BYTES,
      RECALL_ITEM_MAX_BYTES,
    );
    if (maxBytes < 1 || maxItems < 1 || itemMaxBytes < 1) {
      throw new ContractError("INVALID_CONTRACT", "recall budget must be positive");
    }

    const rows = this.store
      .all<BindingDbRow>(
        "SELECT * FROM knowledge_bindings WHERE project=? AND org=? ORDER BY kind DESC, page ASC, version ASC",
        this.project,
        this.org,
      )
      .filter((r) => r.kind === "project" || (r.role !== null && roleSet.has(r.role)));

    // Group by (kind, role, page) so supersedes chains are evaluated per topic scope
    const byKey = new Map<string, BindingDbRow[]>();
    for (const r of rows) {
      const k = r.kind + "|" + (r.role ?? "") + "|" + r.page;
      const list = byKey.get(k) ?? [];
      list.push(r);
      byKey.set(k, list);
    }

    const activeRows: BindingDbRow[] = [];
    for (const group of byKey.values()) {
      for (const a of selectActiveBindings(group, now)) activeRows.push(a);
    }
    // Role knowledge first, then project policy; deterministic ordering
    activeRows.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "role" ? -1 : 1;
      if ((a.role ?? "") !== (b.role ?? "")) return (a.role ?? "").localeCompare(b.role ?? "");
      return a.page.localeCompare(b.page);
    });

    const items: RecallItem[] = [];
    const omittedRefs: KnowledgeVersionRef[] = [];
    let totalBytes = 0;
    let truncated = false;

    for (const row of activeRows) {
      const ref: KnowledgeVersionRef = {
        proposalId: row.proposal_id,
        kind: row.kind,
        role: row.role,
        page: row.page,
        version: row.version,
        digest: row.digest,
        source: row.source,
      };
      if (items.length >= maxItems || totalBytes >= maxBytes) {
        truncated = true;
        omittedRefs.push(ref);
        continue;
      }
      const integrity = checkBindingIntegrity(row, this.stateDir);
      if (integrity.status !== "ok") {
        // Skip the tampered or missing item; never fall back to an older version.
        this.store.write(() => {
          this.store.record(
            "knowledge.integrity_failed",
            employee,
            row.proposal_id,
            JSON.stringify({
              proposal_id: row.proposal_id,
              expected_digest: integrity.expectedDigest,
              actual_digest: integrity.actualDigest,
            }),
          );
        });
        omittedRefs.push(ref);
        continue;
      }
      const raw = integrity.bytes!.toString("utf8");
      const remaining = maxBytes - totalBytes;
      const cap = Math.min(itemMaxBytes, remaining);
      const suffix = "\n[truncated; ref: " + row.page + "@v" + row.version + " " + row.proposal_id + "]";
      let content = raw;
      let itemTruncated = false;
      if (Buffer.byteLength(raw, "utf8") > cap) {
        const suffixBytes = Buffer.byteLength(suffix, "utf8");
        if (cap <= suffixBytes) {
          truncated = true;
          omittedRefs.push(ref);
          continue;
        }
        const clipped = truncateUtf8(raw, cap - suffixBytes);
        content = clipped.text + suffix;
        itemTruncated = true;
        truncated = true;
      }
      const bytes = Buffer.byteLength(content, "utf8");
      totalBytes += bytes;
      items.push({
        ...ref,
        filePath: row.file_path,
        content,
        bytes,
        truncated: itemTruncated,
        approvedBy: row.approved_by,
        approvedAt: row.approved_at,
        expiresAt: row.expires_at,
      });
    }

    return {
      employee,
      activeRoles,
      items,
      totalBytes,
      maxBytes,
      maxItems,
      truncated,
      omittedRefs,
    };
  }

  /** Trace full version history including superseded and expired records for decision auditability. */
  traceKnowledge(
    filter: { kind?: "project" | "role"; role?: string; page?: string; now?: number } = {},
  ): KnowledgeTraceEntry[] {
    const now = filter.now ?? this.clock();
    const rows = this.store.all<BindingDbRow>(
      "SELECT * FROM knowledge_bindings WHERE project=? AND org=? ORDER BY kind ASC, COALESCE(role,'') ASC, page ASC, version ASC",
      this.project,
      this.org,
    );
    const supersededIds = new Set<string>();
    for (const r of rows) {
      if (r.supersedes) supersededIds.add(r.supersedes);
    }
    return rows
      .filter((r) => {
        if (filter.kind && r.kind !== filter.kind) return false;
        if (filter.role !== undefined && r.role !== filter.role) return false;
        if (filter.page !== undefined && r.page !== filter.page) return false;
        return true;
      })
      .map((r) => {
        let status: "active" | "superseded" | "expired" = "active";
        if (supersededIds.has(r.proposal_id)) status = "superseded";
        else if (r.expires_at !== null && r.expires_at <= now) status = "expired";
        return { ...toBindingRecord(r), status, integrity: checkBindingIntegrity(r, this.stateDir).status };
      });
  }

  /** Build wake-up context: active roles, permissions, authorized handovers, budgeted knowledge, and unsealed checkpoint. */
  buildWakeContext(
    employeeInput: string,
    options: { maxBytes?: number; maxItems?: number; now?: number } = {},
  ): WakeContext {
    const employee = name(employeeInput);
    const activeAppts = this.activeUnpausedRolesFor(employee);
    if (!activeAppts.length) {
      throw new ContractError(
        "FORBIDDEN",
        "employee " + employee + " has no active unpaused role",
      );
    }
    const binding = this.store.one<{ scope: string }>(
      "SELECT scope FROM member_bindings WHERE project=? AND org=? AND agent=?",
      this.project,
      this.org,
      employee,
    );
    const parsedScope = binding
      ? (JSON.parse(binding.scope) as { read?: string[]; publish?: string[] })
      : { read: [], publish: [] };
    return {
      employee,
      activeRoles: activeAppts.map((a) => ({ role: a.role, generation: a.generation })),
      read: [...(parsedScope.read ?? [])],
      publish: [...(parsedScope.publish ?? [])],
      handover: this.membership.handoverFor(employee),
      recall: this.recallFor(employee, options),
      checkpoint: this.board.checkpoint(employee),
    };
  }

  /** Read personal memory checkpoint with strict ownership & seal enforcement. */
  readPersonalMemory(
    requesterInput: string,
    targetEmployeeInput: string,
  ): { path: string | null; sealed: boolean; seal: MemorySealRecord | null } {
    const requester = name(requesterInput);
    const target = name(targetEmployeeInput);
    if (requester !== target && requester !== this.host) {
      throw new ContractError(
        "FORBIDDEN",
        "employee " + requester + " cannot read personal memory of " + target,
      );
    }
    const sealRow = this.store.one<SealDbRow>(
      "SELECT * FROM memory_seals WHERE project=? AND org=? AND agent=?",
      this.project,
      this.org,
      target,
    );
    const seal = sealRow ? toSealRecord(sealRow) : null;
    const sealed = seal?.sealed ?? false;
    const rawCk =
      this.store.one<{ path: string }>(
        "SELECT path FROM checkpoints WHERE project=? AND agent=?",
        this.project,
        target,
      )?.path ?? null;

    if (requester === this.host) {
      return { path: rawCk, sealed, seal };
    }
    // Employee requesting their own memory: must be active and unsealed
    const active = this.activeUnpausedRolesFor(target);
    if (!active.length) {
      throw new ContractError("FORBIDDEN", "employee " + target + " has no active unpaused role");
    }
    return { path: sealed ? null : rawCk, sealed, seal };
  }

  /** Host-only: seal an employee's personal memory (preserves snapshot files on disk). */
  sealPersonalMemory(actor: string, employeeInput: string, reason?: string): MemorySealRecord {
    this.requireHost(actor);
    const employee = name(employeeInput);
    const r = normalizeReason(reason, "sealed");
    const now = this.clock();
    return this.store.write(() => {
      writeMemorySealInTx(this.store, this.project, this.org, employee, actor, r, now);
      return toSealRecord(
        this.store.one<SealDbRow>(
          "SELECT * FROM memory_seals WHERE project=? AND org=? AND agent=?",
          this.project,
          this.org,
          employee,
        )!,
      );
    });
  }

  /** Host-only: explicitly unseal a re-appointed employee's personal memory and record an audit entry. */
  unsealPersonalMemory(actor: string, employeeInput: string, reason?: string): MemorySealRecord {
    this.requireHost(actor);
    const employee = name(employeeInput);
    const r = normalizeReason(reason, "host_unseal");
    const now = this.clock();
    return this.store.write(() => {
      const existing = this.store.one<SealDbRow>(
        "SELECT * FROM memory_seals WHERE project=? AND org=? AND agent=?",
        this.project,
        this.org,
        employee,
      );
      if (!existing || existing.sealed_at === null) {
        throw new ContractError("STATE_CONFLICT", "personal memory for " + employee + " is not sealed");
      }
      this.store.run(
        `UPDATE memory_seals
         SET sealed_at=NULL, unsealed_at=?, unsealed_by=?, unseal_reason=?
         WHERE project=? AND org=? AND agent=?`,
        now,
        actor,
        r,
        this.project,
        this.org,
        employee,
      );
      this.store.record("memory.unseal", employee, actor, r);
      return toSealRecord(
        this.store.one<SealDbRow>(
          "SELECT * FROM memory_seals WHERE project=? AND org=? AND agent=?",
          this.project,
          this.org,
          employee,
        )!,
      );
    });
  }

  memorySealStatus(employeeInput: string): MemorySealRecord | null {
    const employee = name(employeeInput);
    const row = this.store.one<SealDbRow>(
      "SELECT * FROM memory_seals WHERE project=? AND org=? AND agent=?",
      this.project,
      this.org,
      employee,
    );
    return row ? toSealRecord(row) : null;
  }
}
