import { dlopen, FFIType } from "bun:ffi";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import {
  ActionAdapterRegistry,
  ActionJournal,
  DEFAULT_RECONCILE_TICK_BUDGET_MS,
  DEFAULT_RECONCILE_TICK_BUSY_TIMEOUT_MS,
  DEFAULT_RECONCILE_TICK_MAX_ACTIONS,
} from "./action-journal";
import { Board } from "./board";
import { name, normalizeGrant } from "./contracts";
import { checkCostAlerts } from "./cost-alert";
import { checkRuntimeDeployLimits, isStandardDeliverableHandler } from "./deliverable";
import { createDeliverableQueue, type DeliverableQueue } from "./deliverable-queue";
import { ContractError } from "./contracts-v2";
import { EXEC_HEARTBEAT_FILENAME, removeHostHeartbeat, writeHostHeartbeat } from "./host-liveness";
import * as inbox from "./inbox";
import { NeoActor } from "./neo/actor";
import {
  DEFAULT_AGENT_SCAN_MS,
  loadRuntimeConfig,
  validateRuntimeSettingsDir,
  type DeliverableHandler,
  type DeliverableReviewsProvider,
  type RuntimeActorFactory,
  type RuntimeConfig,
} from "./runtime-config";
import {
  createRuntimeAgentHandler,
  type DeliverableQueuePort,
  ensureEmployeeWorkspace,
  ensureRoleSubscriptions,
} from "./runtime-handler";
import { Membership } from "./neo/membership";
import { Runtime } from "./runtime";
import { openReadOnlyDatabase } from "./sqlite-readonly";
import {
  BOARD_KNOWLEDGE_SCHEMA_VERSION,
  BOARD_MEMBERSHIP_SCHEMA_VERSION,
  migrationCommand,
} from "./storage";
import type { Handler } from "./types";

/** Execution modes defined by #7: external (#5 client), managed (on-demand), resident (long-lived). */
export type ExecutionMode = "external" | "managed" | "resident";

/** Host process lifecycle mode: default on-demand, or optional resident. */
export type HostMode = "on-demand" | "resident";

/** Minimum board schema required by exec-host (Membership + checkpoint). */
export const EXEC_HOST_MIN_SCHEMA_VERSION = BOARD_MEMBERSHIP_SCHEMA_VERSION;
/** Default global concurrency limit for managed/resident workers. */
export const DEFAULT_MAX_CONCURRENCY = 2;
/** Default worker idle reclamation delay (60 seconds). */
export const DEFAULT_WORKER_IDLE_MS = 60_000;
/** Hard upper bound when reading a session snapshot JSON file (16 MiB). */
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

let libcSymbols: {
  flock: (fd: number, op: number) => number;
} | null = null;

/** libc flock(2), loaded on first use (Linux). Shared pattern with #5 ClientHost. */
function libc() {
  if (!libcSymbols) {
    const lib = dlopen("libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    libcSymbols = lib.symbols as unknown as NonNullable<typeof libcSymbols>;
  }
  return libcSymbols;
}

/** Compute the private actor directory matching NeoActor's layout. */
export function actorPrivateDir(root: string, project: string, agent: string): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([project, agent]))
    .digest("hex");
  const dir = resolve(root, hash);
  return existsSync(dir) ? realpathSync(dir) : dir;
}

/** Read-only pre-flight check: DB must exist and meet the minimum schema without creating or migrating. */
export function inspectExecDatabase(dbPath: string): { path: string; schemaVersion: number } {
  const resolved = resolve(dbPath);
  if (!existsSync(resolved)) {
    throw Error("board database does not exist: " + resolved);
  }
  const db = openReadOnlyDatabase(resolved);
  let schemaVersion: number;
  try {
    schemaVersion = (db.query("PRAGMA user_version").get() as { user_version: number })
      .user_version;
  } finally {
    db.close();
  }
  if (schemaVersion < EXEC_HOST_MIN_SCHEMA_VERSION) {
    throw new ContractError(
      "SCHEMA_UPGRADE_REQUIRED",
      "exec-host requires board schema v" +
        EXEC_HOST_MIN_SCHEMA_VERSION +
        " (current v" +
        schemaVersion +
        "); run: " +
        migrationCommand(resolved),
    );
  }
  return { path: resolved, schemaVersion };
}

export interface SnapshotValidationResult {
  ok: boolean;
  reason?: string;
  path?: string;
}

/**
 * Safely read and validate a Neo session snapshot before starting a worker.
 * Uses lstat -> O_RDONLY|O_NOFOLLOW|O_NONBLOCK -> fstat -> bounded read so FIFOs,
 * symlinks, directories and devices never block or escape the private directory.
 */
export function validateSnapshotFile(
  checkpointPath: string,
  actorDir: string,
): SnapshotValidationResult {
  if (!checkpointPath || checkpointPath.includes("\0")) {
    return { ok: false, reason: "invalid_checkpoint_path", path: checkpointPath };
  }
  const resolvedDir = existsSync(actorDir) ? realpathSync(actorDir) : resolve(actorDir);
  const resolvedPath = resolve(checkpointPath);
  if (!resolvedPath.startsWith(resolvedDir + sep)) {
    return { ok: false, reason: "snapshot_outside_actor_dir", path: checkpointPath };
  }
  const st = lstatSync(resolvedPath, { throwIfNoEntry: false });
  if (!st) {
    return { ok: false, reason: "snapshot_missing", path: resolvedPath };
  }
  if (!st.isFile()) {
    return { ok: false, reason: "snapshot_not_regular_file", path: resolvedPath };
  }
  let fd: number | undefined;
  let bytes: Buffer;
  try {
    fd = openSync(resolvedPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      return { ok: false, reason: "snapshot_not_regular_file", path: resolvedPath };
    }
    if (fst.size > MAX_SNAPSHOT_BYTES) {
      return { ok: false, reason: "snapshot_too_large", path: resolvedPath };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(Math.min(65536, Math.max(1024, fst.size + 1)));
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_SNAPSHOT_BYTES) {
        return { ok: false, reason: "snapshot_too_large", path: resolvedPath };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    bytes = Buffer.concat(chunks, total);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      reason: code === "ENOENT" ? "snapshot_missing" : "snapshot_unreadable",
      path: resolvedPath,
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "snapshot_corrupt_json", path: resolvedPath };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, reason: "snapshot_corrupt_json", path: resolvedPath };
  }
  const obj = parsed as { meta?: unknown; messages?: unknown };
  if (!obj.meta || typeof obj.meta !== "object" || !Array.isArray(obj.messages)) {
    return { ok: false, reason: "snapshot_invalid_structure", path: resolvedPath };
  }
  const meta = obj.meta as { id?: unknown; cwd?: unknown };
  const expectedId = basename(resolvedPath, ".json");
  const expectedCwd = resolvedDir;
  const altCwd = resolve(actorDir);
  if (
    typeof meta.id !== "string" ||
    meta.id !== expectedId ||
    typeof meta.cwd !== "string" ||
    (meta.cwd !== expectedCwd && meta.cwd !== altCwd)
  ) {
    return { ok: false, reason: "snapshot_meta_mismatch", path: resolvedPath };
  }
  return { ok: true, path: resolvedPath };
}

export interface QuarantineRecord {
  project: string;
  agent: string;
  reason: string;
  checkpointPath: string | null;
  owner: string;
  detectedAt: number;
}

export interface ExecAgentConfig {
  agent: string;
  /** Default "managed" (on-demand spawn + idle reclaim). "resident" keeps worker alive until stop(). */
  mode?: "managed" | "resident";
  /** Handler executed when Runtime claims a job for this agent. */
  handler: Handler;
  /** Optional NeoActor instance; its close() is invoked on idle reclaim and host stop(). */
  actor?: NeoActor;
  /** Optional custom worker cleanup hook (overrides actor.close() if provided). */
  closeWorker?: () => Promise<void> | void;
  /** Optional explicit actor private directory; defaults to actorPrivateDir(actorRoot, project, agent). */
  actorDir?: string;
}

export interface ExecHostOptions {
  /** Path to the SQLite board database. */
  dbPath: string;
  /** Project ID on the board. */
  project: string;
  /** Host principal ID (uniform owner for dead jobs and quarantine resolution). */
  host: string;
  /** Root directory containing per-actor private snapshot directories. */
  actorRoot: string;
  /** Managed/resident agents served by this exec-host. */
  agents?: ExecAgentConfig[];
  /** Host lifecycle mode: default "on-demand", or optional "resident". */
  mode?: HostMode;
  /** Global concurrent worker limit (default 2; configurable to 1). */
  maxConcurrency?: number;
  /** Handler execution timeout passed to Runtime (default 60_000 ms). */
  timeoutMs?: number;
  /** Runtime polling scan interval (default 1_000 ms). */
  scanMs?: number;
  /** Optional topic used to publish host notifications (e.g. sealed employee wake). */
  hostEventTopic?: string;
  /** Optional structured log callback. */
  log?: (entry: Record<string, unknown>) => void;
  /** Optional #14 actions.sqlite path for startup read-only reconciliation. */
  actionsDbPath?: string;
  /** Optional host-registered ActionAdapterRegistry for startup read-only reconciliation. */
  actionRegistry?: ActionAdapterRegistry;
  /** Optional G1/G2 runtime config for dynamic employee registration. Omitted = legacy behavior. */
  runtimeConfig?: RuntimeConfig;
  /** Optional path to --runtime-config FILE (loaded and validated via loadRuntimeConfig). */
  runtimeConfigPath?: string;
  /** Optional worker actor factory hook (extension point for OB4 G4 sandbox/tools and tests). */
  actorFactory?: RuntimeActorFactory;
  /** Optional deliverable handler hook invoked after each dynamic worker turn (OB4 G4). */
  onDeliverable?: DeliverableHandler;
  /** Optional host-injected reviews forwarded to the deliverable handler. */
  getDeliverableReviews?: DeliverableReviewsProvider;
  /**
   * Optional shared deliverable queue. When injected, it owns reviews, deployment, and retries.
   * The caller owns the queue's lifecycle and stops it after this host stops.
   */
  deliverableQueue?: DeliverableQueuePort;
}

/** @internal Test-only knobs; never exposed on the public CLI. */
export interface ExecHostInternalOptions extends ExecHostOptions {
  /** @internal Test-only override for worker idle reclamation delay (default 60_000 ms). */
  workerIdleMs?: number;
  /** @internal Test-only override for on-demand host idle exit delay (default matches workerIdleMs). */
  hostIdleMs?: number;
  /** @internal Test-only override for G1/G2 dynamic employee scan interval (default 2_000 ms). */
  agentScanMs?: number;
}

export interface RecoveryReport {
  reclaimedRunning: number;
  retriedJobs: string[];
  deadJobs: string[];
  quarantinedAgents: string[];
  sealedBlockedAgents: string[];
  dispatchedEvents: number;
  alerts: string[];
}

export class ExecHost {
  readonly dbPath: string;
  readonly execDir: string;
  readonly lockPath: string;
  readonly quarantineDir: string;
  readonly project: string;
  readonly host: string;
  readonly actorRoot: string;
  readonly mode: HostMode;
  readonly maxConcurrency: number;
  private readonly workerIdleMs: number;
  private readonly hostIdleMs: number;
  private readonly timeoutMs: number;
  private readonly scanMs: number;
  private readonly hostEventTopic?: string;
  private readonly log?: (entry: Record<string, unknown>) => void;
  private readonly actionsDbPath?: string;
  private readonly actionRegistry?: ActionAdapterRegistry;
  private readonly runtimeConfig?: RuntimeConfig;
  private readonly actorFactory?: RuntimeActorFactory;
  private readonly onDeliverable?: DeliverableHandler;
  private readonly getDeliverableReviews?: DeliverableReviewsProvider;
  private readonly deliverableQueue?: DeliverableQueuePort;
  private readonly reviewAlerts = new Set<string>();
  private readonly agentScanMs: number;
  private readonly staticAgents = new Set<string>();
  private readonly dynamicAgents = new Map<
    string,
    { role: string; workspaceDir: string; closeWorker: () => Promise<void> | void }
  >();
  private readonly pendingDeregisterCloses = new Map<string, () => Promise<void> | void>();
  private readonly reportedStartFailures = new Set<string>();
  private readonly agentConfigs = new Map<string, ExecAgentConfig>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeAgents = new Set<string>();
  private readonly workerCloses = new Set<Promise<void>>();
  private agentScanTimer: ReturnType<typeof setInterval> | null = null;
  private hostIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lockFd: number | null = null;
  private deliveryQueue: DeliverableQueue | null = null;
  private board: Board | null = null;
  private runtime: Runtime | null = null;
  private running = false;
  private stopResolvers: (() => void)[] = [];

  constructor(options: ExecHostOptions) {
    const internal = options as ExecHostInternalOptions;
    this.dbPath = resolve(options.dbPath);
    this.execDir = this.dbPath + ".exec";
    this.lockPath = join(this.execDir, "exec.lock");
    this.quarantineDir = join(this.execDir, "quarantine");
    this.project = name(options.project);
    this.host = name(options.host);
    this.actorRoot = resolve(options.actorRoot);
    this.mode = options.mode ?? "on-demand";
    this.runtimeConfig =
      options.runtimeConfig ??
      (options.runtimeConfigPath ? loadRuntimeConfig(options.runtimeConfigPath) : undefined);
    // Also validate programmatic configs that did not pass through loadRuntimeConfig.
    if (this.runtimeConfig?.deploy) {
      const limitError = checkRuntimeDeployLimits(this.runtimeConfig.deploy);
      if (limitError) throw new ContractError("INVALID_CONTRACT", limitError.reason);
    }
    this.actorFactory = options.actorFactory;
    this.onDeliverable = options.onDeliverable;
    this.getDeliverableReviews = options.getDeliverableReviews;
    this.deliverableQueue = options.deliverableQueue;
    const conc =
      options.maxConcurrency ??
      this.runtimeConfig?.limits?.maxConcurrency ??
      DEFAULT_MAX_CONCURRENCY;
    if (!Number.isSafeInteger(conc) || conc < 1) {
      throw new RangeError("ExecHost maxConcurrency must be a positive integer");
    }
    this.maxConcurrency = conc;
    const workerIdle =
      internal.workerIdleMs ??
      this.runtimeConfig?.limits?.workerIdleMs ??
      DEFAULT_WORKER_IDLE_MS;
    if (!Number.isSafeInteger(workerIdle) || workerIdle < 1) {
      throw new RangeError("ExecHost workerIdleMs must be a positive integer");
    }
    this.workerIdleMs = workerIdle;
    const hostIdle = internal.hostIdleMs ?? workerIdle;
    if (!Number.isSafeInteger(hostIdle) || hostIdle < 1) {
      throw new RangeError("ExecHost hostIdleMs must be a positive integer");
    }
    this.hostIdleMs = hostIdle;
    const agentScan =
      internal.agentScanMs ??
      this.runtimeConfig?.limits?.scanIntervalMs ??
      DEFAULT_AGENT_SCAN_MS;
    if (!Number.isSafeInteger(agentScan) || agentScan < 1) {
      throw new RangeError("ExecHost agentScanMs must be a positive integer");
    }
    this.agentScanMs = agentScan;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.scanMs = options.scanMs ?? 1_000;
    this.hostEventTopic = options.hostEventTopic;
    this.log = options.log;
    this.actionsDbPath = options.actionsDbPath ? resolve(options.actionsDbPath) : undefined;
    this.actionRegistry = options.actionRegistry;
    for (const cfg of options.agents ?? []) {
      const a = name(cfg.agent);
      this.staticAgents.add(a);
      this.agentConfigs.set(a, { ...cfg, agent: a, mode: cfg.mode ?? "managed" });
    }
  }

  /**
   * #14 startup action reconciliation: scans actions.sqlite (if present) for sending/unknown
   * and triggers read-only lookup reconciliation (never blind resend).
   */
  async reconcilePendingActionsOnStartup(): Promise<{
    reconciled: number;
    skippedBusy: boolean;
    budgetExhausted: boolean;
    outboxDelivered: number;
  }> {
    if (!this.actionsDbPath || !existsSync(this.actionsDbPath)) {
      return { reconciled: 0, skippedBusy: false, budgetExhausted: false, outboxDelivered: 0 };
    }
    const ownBoard = !this.board;
    const board = this.board ?? this.openValidatedBoard();
    let journal: ActionJournal | undefined;
    try {
      journal = new ActionJournal(board, this.actionsDbPath, {
        busyTimeoutMs: DEFAULT_RECONCILE_TICK_BUSY_TIMEOUT_MS,
      });
      if (this.actionRegistry) {
        return await journal.reconcilePendingTick(this.actionRegistry, {
          maxActions: DEFAULT_RECONCILE_TICK_MAX_ACTIONS,
          budgetMs: DEFAULT_RECONCILE_TICK_BUDGET_MS,
        });
      }
      const ob = journal.flushOutbox();
      return { reconciled: 0, skippedBusy: false, budgetExhausted: false, outboxDelivered: ob.delivered };
    } finally {
      journal?.close();
      if (ownBoard) board.close();
    }
  }

  /** Expose the open Board while started (for inspection in tests/callers). */
  boardHandle(): Board {
    if (!this.board) throw new ContractError("STATE_CONFLICT", "exec-host is not started");
    return this.board;
  }

  private ensureDirs(): void {
    mkdirSync(this.execDir, { recursive: true, mode: 0o700 });
    chmodSync(this.execDir, 0o700);
    mkdirSync(this.quarantineDir, { recursive: true, mode: 0o700 });
    chmodSync(this.quarantineDir, 0o700);
  }

  /**
   * Acquire exclusive non-blocking flock on <db>.exec/exec.lock.
   * Independent of client-host's host.lock; never unlinked.
   */
  private acquireLock(): void {
    if (this.lockFd !== null) return;
    this.ensureDirs();
    const fd = openSync(
      this.lockPath,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    let rc: number;
    try {
      rc = libc().flock(fd, LOCK_EX | LOCK_NB);
    } catch (err) {
      closeSync(fd);
      throw err;
    }
    if (rc !== 0) {
      closeSync(fd);
      throw new ContractError(
        "STATE_CONFLICT",
        "another exec-host instance is already running for " + this.dbPath,
      );
    }
    this.lockFd = fd;
  }

  private releaseLock(): void {
    const fd = this.lockFd;
    if (fd === null) return;
    this.lockFd = null;
    try {
      libc().flock(fd, LOCK_UN);
    } finally {
      closeSync(fd);
    }
  }

  private quarantineFilePath(agent: string): string {
    const key = createHash("sha256")
      .update(JSON.stringify([this.project, agent]))
      .digest("hex");
    return join(this.quarantineDir, key + ".json");
  }

  /** Read quarantine status for an agent from <db>.exec/quarantine/ (survives DB rollback). */
  getQuarantine(agentInput: string): QuarantineRecord | null {
    const agent = name(agentInput);
    const file = this.quarantineFilePath(agent);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return null;
    try {
      return JSON.parse(readFileSync(file, "utf8")) as QuarantineRecord;
    } catch {
      return {
        project: this.project,
        agent,
        reason: "quarantine_record_unreadable",
        checkpointPath: null,
        owner: "",
        detectedAt: Date.now(),
      };
    }
  }

  /** List all quarantined agents for this project. */
  listQuarantines(): QuarantineRecord[] {
    if (!existsSync(this.quarantineDir)) return [];
    const results: QuarantineRecord[] = [];
    for (const entry of readdirSync(this.quarantineDir)) {
      if (!entry.endsWith(".json")) continue;
      const full = join(this.quarantineDir, entry);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st?.isFile()) continue;
      try {
        const rec = JSON.parse(readFileSync(full, "utf8")) as QuarantineRecord;
        if (rec.project === this.project) results.push(rec);
      } catch {
        // skip unreadable foreign files
      }
    }
    return results.sort((a, b) => a.agent.localeCompare(b.agent));
  }

  private writeQuarantine(record: QuarantineRecord): void {
    this.ensureDirs();
    const target = this.quarantineFilePath(record.agent);
    const tmp = target + ".tmp." + process.pid;
    writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, target);
  }

  private removeQuarantineFile(agent: string): void {
    const target = this.quarantineFilePath(agent);
    if (lstatSync(target, { throwIfNoEntry: false })) {
      rmSync(target, { force: true });
    }
  }

  private actorDirFor(agent: string): string {
    const cfg = this.agentConfigs.get(agent);
    if (cfg?.actorDir) return resolve(cfg.actorDir);
    return actorPrivateDir(this.actorRoot, this.project, agent);
  }

  /** Raw checkpoint path in DB, bypassing memory_seals (used to distinguish seal vs corrupt). */
  private rawCheckpointPath(board: Board, agent: string): string | null {
    return (
      board
        .storeHandle()
        .one<{ path: string }>(
          "SELECT path FROM checkpoints WHERE project=? AND agent=?",
          this.project,
          agent,
        )?.path ?? null
    );
  }

  /** Check whether an employee's personal memory is sealed (#11). */
  isSealed(board: Board, agent: string): { sealed: boolean; sealedAt: number | null } {
    const store = board.storeHandle();
    if (store.schemaVersion < BOARD_KNOWLEDGE_SCHEMA_VERSION) {
      return { sealed: false, sealedAt: null };
    }
    const row = store.one<{ sealed_at: number | null }>(
      "SELECT sealed_at FROM memory_seals WHERE project=? AND agent=? AND sealed_at IS NOT NULL LIMIT 1",
      this.project,
      agent,
    );
    return row && row.sealed_at !== null
      ? { sealed: true, sealedAt: row.sealed_at }
      : { sealed: false, sealedAt: null };
  }

  /** Notify host once per seal epoch when a sealed employee has pending work. */
  private notifySealedBlocked(board: Board, agent: string, sealedAt: number): void {
    const key = "sealed_wake:" + agent + ":" + sealedAt;
    if (!board.noticeOnce(key)) return;
    const store = board.storeHandle();
    const detail = JSON.stringify({ agent, owner: this.host, sealedAt });
    store.write(() => {
      store.record("exec.sealed_blocked", agent, this.host, detail);
    });
    // Also emit a board event if hostEventTopic is configured and the host can publish to it.
    if (this.hostEventTopic) {
      try {
        board.publish(
          this.host,
          {
            topic: this.hostEventTopic,
            type: "exec.sealed_blocked",
            summary: "sealed employee " + agent + " has pending work; host unseal required",
          },
          key,
        );
      } catch {
        // Best-effort event publication; audit record is already persisted.
      }
    }
    this.log?.({ event: "sealed_blocked", agent, owner: this.host, sealedAt });
  }

  /** Emit dead-job alerts and owner audits (IDs only, never job body). */
  private emitDeadAlerts(board: Board, now = Date.now()): string[] {
    const emitted = board.alerts(300_000, now, this.host);
    const store = board.storeHandle();
    const deadRows = store.all<{ id: string; agent: string }>(
      "SELECT id, agent FROM jobs WHERE project=? AND state='dead'",
      this.project,
    );
    for (const row of deadRows) {
      const ownerKey = "dead_owner:" + row.id;
      if (board.noticeOnce(ownerKey)) {
        store.write(() => {
          store.record(
            "exec.dead_owner",
            row.agent,
            row.id,
            JSON.stringify({ job_id: row.id, agent: row.agent, owner: this.host }),
          );
        });
      }
    }
    try {
      if (board.hasCostLedger()) {
        checkCostAlerts(board, {
          host: this.host,
          beforePublish: () => this.ensureHostAlertsGrant(board),
        });
      }
    } catch {
      // Best-effort cost alert check; never interrupt exec-host loop.
    }
    return emitted;
  }

  /**
   * Check whether a managed/resident agent is eligible to claim a job right now:
   * - Blocked if sealed (not quarantined, emits host event).
   * - Blocked if already quarantined.
   * - If a checkpoint row exists, validates it safely; on corruption, quarantines + audits + alerts.
   */
  checkAgentEligibility(board: Board, agentInput: string): boolean {
    const agent = name(agentInput);
    // 1. Sealed employee check (#11) — kept strictly distinct from snapshot corruption.
    const seal = this.isSealed(board, agent);
    if (seal.sealed) {
      this.notifySealedBlocked(board, agent, seal.sealedAt!);
      return false;
    }
    // 2. Existing quarantine file (persists across DB rollbacks).
    if (this.getQuarantine(agent)) {
      return false;
    }
    // 3. Snapshot validation before spawning any worker.
    const ckpt = this.rawCheckpointPath(board, agent);
    if (ckpt === null) return true;
    const validation = validateSnapshotFile(ckpt, this.actorDirFor(agent));
    if (validation.ok) return true;

    const reason = validation.reason ?? "snapshot_corrupt";
    const owner = this.projectHost(board).host ?? "unresolved";
    const record: QuarantineRecord = {
      project: this.project,
      agent,
      reason,
      checkpointPath: ckpt,
      owner,
      detectedAt: Date.now(),
    };
    this.writeQuarantine(record);
    const store = board.storeHandle();
    const auditDetail = JSON.stringify({
      agent,
      reason,
      owner,
    });
    store.write(() => {
      store.record("memory.snapshot_corrupt", agent, this.host, auditDetail);
    });
    const alertKey = "corrupt:" + agent + ":" + reason;
    if (board.noticeOnce(alertKey)) {
      store.write(() => {
        store.record(
          "alert",
          agent,
          alertKey,
          "快照损坏 " + agent + " owner=" + owner + " " + reason,
        );
      });
    }
    this.log?.({ event: "snapshot_corrupt", agent, reason, owner: this.host });
    return false;
  }

  /** Resolve the authoritative project host independently of the caller or CLI arguments. */
  private projectHost(board: Board): { host: string | null; reason: string } {
    const orgs = board.contracts.projectHosts();
    if (orgs.length > 0) {
      const hosts = new Set(orgs.map((o) => o.host));
      if (hosts.size !== 1) return { host: null, reason: "project_host_ambiguous" };
      const first = orgs[0]!;
      const membership = new Membership(board, first.org, first.host);
      return { host: membership.host, reason: "" };
    }
    return { host: null, reason: "no_project_host" };
  }

  /** Authorize a resolution and return the quarantine record, rejecting and auditing any mismatch. */
  private authorizeQuarantineResolution(board: Board, actorInput: string, agentInput: string): QuarantineRecord | null {
    let agent: string | null = null;
    let actor: string | null = null;
    try { agent = name(agentInput); } catch { /* audited below */ }
    try { actor = name(actorInput); } catch { /* audited below */ }

    const resolved = this.projectHost(board);
    let denied = resolved.host === null ? resolved.reason : "";
    let record: QuarantineRecord | null = null;
    let unreadable = false;
    if (agent !== null) {
      const file = this.quarantineFilePath(agent);
      try {
        const st = lstatSync(file, { throwIfNoEntry: false });
        if (st) {
          if (!st.isFile()) throw Error("quarantine record is not a regular file");
          const parsed = JSON.parse(readFileSync(file, "utf8")) as QuarantineRecord | null;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            throw Error("invalid quarantine record");
          record = parsed;
        }
      } catch {
        unreadable = true;
      }
    }
    if (!denied) {
      if (actor === null || actor !== resolved.host) denied = "actor_not_project_host";
      else if (agent === null) denied = "invalid_agent";
      else if (unreadable) denied = "quarantine_record_unreadable";
      else if (
        record !== null &&
        ((record.owner !== resolved.host && record.owner !== "unresolved") || record.project !== this.project || record.agent !== agent)
      )
        denied = "quarantine_owner_mismatch";
    }
    if (denied) {
      const store = board.storeHandle();
      store.write(() => {
        store.record(
          "memory.quarantine_denied",
          agent,
          actor,
          JSON.stringify({ agent, claimedActor: actor, reason: denied }),
        );
      });
      throw new ContractError(
        "FORBIDDEN",
        "quarantine resolution denied (" + denied + ")" +
          (denied === "no_project_host"
            ? "; 请先创建组织、确定宿主，再解除隔离"
            : ""),
      );
    }
    return record;
  }

  /**
   * Host-only: clear quarantine after the host repaired/restored the snapshot.
   * Re-validates the snapshot so a still-corrupt file cannot silently run.
   */
  clearQuarantine(actorInput: string, agentInput: string, reason = "snapshot_repaired"): void {
    const ownBoard = !this.board;
    const board = this.board ?? this.openValidatedBoard();
    try {
      const existing = this.authorizeQuarantineResolution(board, actorInput, agentInput);
      const actor = actorInput;
      const agent = agentInput;
      if (!existing) {
        throw new ContractError("STATE_CONFLICT", "agent " + agent + " is not quarantined");
      }
      const ckpt = this.rawCheckpointPath(board, agent);
      if (ckpt !== null) {
        const check = validateSnapshotFile(ckpt, this.actorDirFor(agent));
        if (!check.ok) {
          throw new ContractError(
            "STATE_CONFLICT",
            "snapshot for " + agent + " is still invalid (" + check.reason + ")",
          );
        }
      }
      this.removeQuarantineFile(agent);
      board.storeHandle().write(() => {
        board.storeHandle().record("memory.quarantine_cleared", agent, actor, reason);
      });
      this.log?.({ event: "quarantine_cleared", agent, by: actor, reason });
    } finally {
      if (ownBoard) board.close();
    }
  }

  /**
   * Host-only: explicitly abandon corrupted snapshot history and allow a fresh session.
   * Removes the DB checkpoint pointer and quarantine file while leaving the original file on disk.
   */
  abandonSnapshotHistory(actorInput: string, agentInput: string, reason = "host_abandoned_history"): void {
    const ownBoard = !this.board;
    const board = this.board ?? this.openValidatedBoard();
    try {
      const existing = this.authorizeQuarantineResolution(board, actorInput, agentInput);
      const actor = actorInput;
      const agent = agentInput;
      const store = board.storeHandle();
      if (!existing) {
        store.write(() => {
          store.record(
            "memory.snapshot_abandon_denied",
            agent,
            actor,
            JSON.stringify({ agent, actor, reason: "not_quarantined" }),
          );
        });
        throw new ContractError("STATE_CONFLICT", "agent " + agent + " is not quarantined");
      }
      store.write(() => {
        store.run(
          "DELETE FROM checkpoints WHERE project=? AND agent=?",
          this.project,
          agent,
        );
        store.record("memory.snapshot_abandoned", agent, actor, reason);
      });
      this.removeQuarantineFile(agent);
      this.log?.({ event: "snapshot_abandoned", agent, by: actor, reason });
    } finally {
      if (ownBoard) board.close();
    }
  }

  private openValidatedBoard(): Board {
    inspectExecDatabase(this.dbPath);
    return new Board(this.dbPath, this.project);
  }

  /**
   * Startup recovery (runs immediately after acquiring exec.lock):
   * 1. Reconcile running leases: unexpired leases are left untouched; expired leases use inbox.reject().
   * 2. Emit dead-job alerts with uniform host owner.
   * 3. Dispatch pending events into the queue.
   * 4. Pre-check checkpoints & seals for agents with queued work.
   * Never reassigns expired contract attempts to another employee (TL0 decision #9).
   */
  recover(now = Date.now()): RecoveryReport {
    const ownBoard = !this.board;
    const board = this.board ?? this.openValidatedBoard();
    try {
      const store = board.storeHandle();
      const retriedJobs: string[] = [];
      const deadJobs: string[] = [];
      let reclaimedRunning = 0;

      store.write(() => {
        const runningRows = store.all<{
          id: string;
          agent: string;
          workflow: string;
          attempt: number;
          inputs: string;
          expires: number;
        }>("SELECT id,agent,workflow,attempt,inputs,expires FROM jobs WHERE project=? AND state='running'", this.project);
        for (const row of runningRows) {
          if (row.expires > now) continue;
          reclaimedRunning++;
          inbox.reject(store, row, "lease expired");
          const after = store.one<{ state: string }>("SELECT state FROM jobs WHERE id=?", row.id);
          if (after?.state === "dead") deadJobs.push(row.id);
          else retriedJobs.push(row.id);
        }
      });

      let dispatchedEvents = 0;
      while (true) {
        const n = board.dispatch(64);
        dispatchedEvents += n;
        if (n < 64) break;
      }

      const alerts = this.emitDeadAlerts(board, now);

      const quarantinedAgents: string[] = [];
      const sealedBlockedAgents: string[] = [];
      const live = board.liveStatus();
      const queuedAgents = new Set(live.jobs.map((j) => j.agent));
      for (const agent of queuedAgents) {
        if (!this.agentConfigs.has(agent)) continue;
        if (this.isSealed(board, agent).sealed) {
          this.notifySealedBlocked(board, agent, this.isSealed(board, agent).sealedAt!);
          sealedBlockedAgents.push(agent);
          continue;
        }
        if (!this.checkAgentEligibility(board, agent)) {
          quarantinedAgents.push(agent);
        }
      }

      const report: RecoveryReport = {
        reclaimedRunning,
        retriedJobs,
        deadJobs,
        quarantinedAgents,
        sealedBlockedAgents,
        dispatchedEvents,
        alerts,
      };
      this.log?.({ event: "recovery", ...report });
      return report;
    } finally {
      if (ownBoard) board.close();
    }
  }

  private cancelWorkerIdle(agent: string): void {
    const t = this.idleTimers.get(agent);
    if (t) {
      clearTimeout(t);
      this.idleTimers.delete(agent);
    }
  }

  private closeAgentWorker(agent: string): Promise<void> {
    const cfg = this.agentConfigs.get(agent);
    const closer = cfg?.closeWorker ?? (cfg?.actor ? () => cfg.actor!.close() : undefined);
    if (!closer) return Promise.resolve();
    const p = Promise.resolve()
      .then(() => closer())
      .catch(() => undefined);
    this.workerCloses.add(p);
    void p.finally(() => this.workerCloses.delete(p));
    return p;
  }

  private scheduleWorkerIdle(agent: string): void {
    const cfg = this.agentConfigs.get(agent);
    if (!cfg || cfg.mode === "resident") return;
    this.cancelWorkerIdle(agent);
    const timer = setTimeout(() => {
      this.idleTimers.delete(agent);
      if (this.activeAgents.has(agent)) return;
      this.log?.({ event: "worker_reclaim", agent });
      void this.closeAgentWorker(agent).finally(() => {
        if (this.board) this.emitDeadAlerts(this.board);
        this.refreshHostIdleTimer();
      });
    }, this.workerIdleMs);
    this.idleTimers.set(agent, timer);
  }

  private hasRunnableWork(): boolean {
    if (!this.board) return false;
    if (this.activeAgents.size > 0) return true;
    const { agents, jobs, pending } = this.board.liveStatus();
    if (pending > 0) return true;
    const activeModes = new Set(agents.filter((a) => a.mode === "active").map((a) => a.agent));
    for (const j of jobs) {
      if (j.state !== "ready" && j.state !== "running") continue;
      if (!this.agentConfigs.has(j.agent)) continue;
      if (!activeModes.has(j.agent)) continue;
      if (this.isSealed(this.board, j.agent).sealed) continue;
      if (this.getQuarantine(j.agent)) continue;
      return true;
    }
    return false;
  }

  private refreshHostIdleTimer(): void {
    if (this.mode !== "on-demand" || !this.running) return;
    if (this.hasRunnableWork()) {
      if (this.hostIdleTimer) {
        clearTimeout(this.hostIdleTimer);
        this.hostIdleTimer = null;
      }
      return;
    }
    if (this.hostIdleTimer) return;
    this.hostIdleTimer = setTimeout(() => {
      this.hostIdleTimer = null;
      if (!this.running || this.hasRunnableWork()) return;
      this.log?.({ event: "host_idle_exit" });
      void this.stop();
    }, this.hostIdleMs);
  }

  /** List dynamically registered agents currently managed via runtimeConfig. */
  registeredDynamicAgents(): string[] {
    return [...this.dynamicAgents.keys()].sort();
  }

  private wrapAgentHandler(agent: string, cfg: ExecAgentConfig): Handler {
    return async (input, signal, context) => {
      this.cancelWorkerIdle(agent);
      if (this.hostIdleTimer) {
        clearTimeout(this.hostIdleTimer);
        this.hostIdleTimer = null;
      }
      this.activeAgents.add(agent);
      try {
        return await cfg.handler(input, signal, context);
      } finally {
        this.activeAgents.delete(agent);
        const pendingClose = this.pendingDeregisterCloses.get(agent);
        if (pendingClose) {
          this.pendingDeregisterCloses.delete(agent);
          const p = Promise.resolve()
            .then(() => pendingClose())
            .catch(() => undefined);
          this.workerCloses.add(p);
          void p.finally(() => this.workerCloses.delete(p));
        }
        if (this.board) this.emitDeadAlerts(this.board);
        if (this.running) {
          if (this.agentConfigs.has(agent)) this.scheduleWorkerIdle(agent);
          this.refreshHostIdleTimer();
        }
      }
    };
  }

  private ensureHostAlertsGrant(board: Board): void {
    const store = board.storeHandle();
    store.write(() => {
      const row = store.one<{ config: string }>(
        "SELECT config FROM agents WHERE project=? AND agent=?",
        this.project,
        this.host,
      );
      if (!row) {
        const g = normalizeGrant({
          agent: this.host,
          read: ["alerts"],
          publish: ["alerts"],
        });
        store.run(
          "INSERT INTO agents(project,agent,mode,config) VALUES (?,?,'active',?)",
          this.project,
          g.agent,
          JSON.stringify(g),
        );
        store.record("register", g.agent, null);
        return;
      }
      const parsed = JSON.parse(row.config) as {
        agent: string;
        read: string[];
        publish: string[];
        runLimit?: number;
      };
      if (!parsed.publish.includes("alerts")) {
        const updated = normalizeGrant({
          ...parsed,
          publish: [...parsed.publish, "alerts"],
        });
        store.run(
          "UPDATE agents SET config=? WHERE project=? AND agent=?",
          JSON.stringify(updated),
          this.project,
          this.host,
        );
      }
    });
  }

  private reportWorkerStartFailure(board: Board, agent: string, role: string, err: unknown): void {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const reason = rawMsg.replace(/[\r\n]+/g, " ").slice(0, 300) || "worker_start_failed";
    const dedupKey = "worker-start-failed:" + agent + ":" + role + ":" + reason;
    if (this.reportedStartFailures.has(dedupKey)) return;
    this.reportedStartFailures.add(dedupKey);
    const store = board.storeHandle();
    const detail = JSON.stringify({ agent, role, reason });
    store.write(() => {
      store.record("runtime.worker_start_failed", agent, role, detail);
    });
    try {
      this.ensureHostAlertsGrant(board);
      const mgr = this.runtimeConfig?.manager;
      board.publish(
        this.host,
        {
          topic: "alerts",
          type: "urgent.worker_start_failed",
          summary:
            "project=" +
            this.project +
            " agent=" +
            agent +
            " role=" +
            role +
            (mgr ? " manager=" + mgr : "") +
            " reason=" +
            reason,
        },
        dedupKey,
      );
    } catch {
      // Audit record is already persisted even if alert publication fails.
    }
    this.log?.({ event: "worker_start_failed", agent, role, reason });
  }

  private unregisterDynamicAgent(agent: string): void {
    const dyn = this.dynamicAgents.get(agent);
    if (!dyn) return;
    this.dynamicAgents.delete(agent);
    this.agentConfigs.delete(agent);
    this.runtime?.removeHandler(agent);
    this.cancelWorkerIdle(agent);
    const runningNow = this.activeAgents.has(agent) || (this.runtime?.isRunning(agent) ?? false);
    if (runningNow) {
      this.pendingDeregisterCloses.set(agent, dyn.closeWorker);
    } else {
      const p = Promise.resolve()
        .then(() => dyn.closeWorker())
        .catch(() => undefined);
      this.workerCloses.add(p);
      void p.finally(() => this.workerCloses.delete(p));
    }
    this.log?.({ event: "agent_unregistered", agent, role: dyn.role });
  }

  /**
   * G1/G2 periodic scan: discover eligible internal employees from contract_appointments,
   * agents, recruitment_role_states, client_members, seals, and quarantines.
   * Registers newly eligible employees and unregisters revoked/paused/inactive ones.
   */
  scanAgentsNow(): void {
    const rc = this.runtimeConfig;
    const board = this.board;
    const runtime = this.runtime;
    if (!rc || !board || !runtime || !this.running) return;

    const store = board.storeHandle();
    const { appointments, activeAgents, pausedKeys, externalEmployees } = store.read(() => {
      const appts = store.all<{ role: string; agent: string }>(
        "SELECT role, agent FROM contract_appointments WHERE project=? AND org=? AND revoked_at IS NULL ORDER BY appointed_at ASC, role ASC",
        this.project,
        rc.org,
      );
      const agentRows = store.all<{ agent: string; mode: string }>(
        "SELECT agent, mode FROM agents WHERE project=?",
        this.project,
      );
      const active = new Set(agentRows.filter((r) => r.mode === "active").map((r) => r.agent));
      const hasRoleStates = !!store.one<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='recruitment_role_states'",
      );
      const paused = new Set<string>();
      if (hasRoleStates) {
        const rsRows = store.all<{ agent: string; role: string }>(
          "SELECT agent, role FROM recruitment_role_states WHERE project=? AND org=? AND paused_at IS NOT NULL",
          this.project,
          rc.org,
        );
        for (const r of rsRows) paused.add(r.agent + "\0" + r.role);
      }
      const hasClientMembers = !!store.one<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='client_members'",
      );
      const external = new Set<string>();
      if (hasClientMembers) {
        const cmRows = store.all<{ employee: string }>(
          "SELECT employee FROM client_members WHERE project=? AND org=? AND origin='external'",
          this.project,
          rc.org,
        );
        for (const r of cmRows) external.add(r.employee);
      }
      return {
        appointments: appts,
        activeAgents: active,
        pausedKeys: paused,
        externalEmployees: external,
      };
    });

    const eligible = new Map<string, string>();
    for (const appt of appointments) {
      if (this.staticAgents.has(appt.agent)) continue;
      if (eligible.has(appt.agent)) continue;
      if (!Object.prototype.hasOwnProperty.call(rc.roles, appt.role)) continue;
      if (externalEmployees.has(appt.agent)) continue;
      if (!activeAgents.has(appt.agent)) continue;
      if (pausedKeys.has(appt.agent + "\0" + appt.role)) continue;
      if (this.isSealed(board, appt.agent).sealed) continue;
      if (this.getQuarantine(appt.agent)) continue;
      eligible.set(appt.agent, appt.role);
    }

    // 1. Unregister dynamic agents that are no longer eligible or changed role.
    for (const [agent, dyn] of [...this.dynamicAgents.entries()]) {
      const nextRole = eligible.get(agent);
      if (!nextRole || nextRole !== dyn.role) {
        this.unregisterDynamicAgent(agent);
      }
    }

    // 2. Register newly eligible internal employees, isolating failures per employee.
    for (const [agent, role] of eligible.entries()) {
      if (this.dynamicAgents.has(agent)) continue;
      const roleConfig = rc.roles[role]!;
      try {
        const workspaceDir = ensureEmployeeWorkspace(rc.workspaceRoot, agent);
        ensureRoleSubscriptions(board, agent, role, roleConfig);
        const actorDir = actorPrivateDir(this.actorRoot, this.project, agent);
        let actor;
        if (this.actorFactory) {
          actor = this.actorFactory({
            board,
            project: this.project,
            org: rc.org,
            agent,
            role,
            roleConfig,
            actorRoot: this.actorRoot,
            actorDir,
            workspaceDir,
            runtimeConfig: rc,
          });
        } else {
          validateRuntimeSettingsDir(rc.settingsDir);
          if (!existsSync(join(rc.neoSource, "src", "agent", "loop.ts"))) {
            throw new ContractError("INVALID_CONTRACT", "neoSource missing src/agent/loop.ts");
          }
          actor = new NeoActor({
            board,
            agent,
            root: this.actorRoot,
            system: roleConfig.systemPrompt,
            source: rc.neoSource,
            settings: rc.settingsDir,
            policy: rc.policy,
          });
        }
        const closeWorker = () => actor.close();
        const handler = createRuntimeAgentHandler({
          board,
          project: this.project,
          org: rc.org,
          agent,
          role,
          roleConfig,
          workspaceDir,
          runtimeConfig: rc,
          actor,
          onDeliverable: this.deliveryQueue?.initialHandler ?? this.onDeliverable,
          getDeliverableReviews: this.getDeliverableReviews,
          host: this.host,
          onWorkerStartError: (err) => this.reportWorkerStartFailure(board, agent, role, err),
          deliverableQueue: this.deliverableQueue,
          onDeliverableReviewAlert: (alert) => {
            if (this.reviewAlerts.has(alert.key) || this.board !== board)
              return;
            const existing = board
              .history()
              .some(
                (f) =>
                  f.topic === "alerts" &&
                  f.type === "urgent.review_error" &&
                  f.summary === alert.summary,
              );
            if (!existing) {
              this.ensureHostAlertsGrant(board);
              board.publish(
                this.host,
                {
                  topic: "alerts",
                  type: "urgent.review_error",
                  summary: alert.summary,
                },
                alert.key,
              );
            }
            this.reviewAlerts.add(alert.key);
          },
        });
        const cfg: ExecAgentConfig = {
          agent,
          mode: roleConfig.mode ?? "managed",
          handler,
          closeWorker,
          actorDir,
        };
        this.agentConfigs.set(agent, cfg);
        this.dynamicAgents.set(agent, { role, workspaceDir, closeWorker });
        for (const k of [...this.reportedStartFailures]) {
          if (k.startsWith("worker-start-failed:" + agent + ":")) {
            this.reportedStartFailures.delete(k);
          }
        }
        runtime.addHandler(agent, this.wrapAgentHandler(agent, cfg));
        this.log?.({ event: "agent_registered", agent, role, toolTier: roleConfig.toolTier });
      } catch (err) {
        this.reportWorkerStartFailure(board, agent, role, err);
      }
    }
    if (this.deliverableQueue) {
      const queue = this.deliverableQueue;
      void Promise.resolve()
        .then(() => (this.running ? queue.scan() : undefined))
        .catch(() => this.log?.({ event: "deliverable_scan_error", error: "deliverable queue scan failed" }));
    }
  }

  /** Start exec-host: validate DB, acquire exec.lock, run startup recovery, and start Runtime. */
  start(): RecoveryReport {
    if (this.running) {
      throw new ContractError("STATE_CONFLICT", "exec-host is already running");
    }
    // 1. Read-only DB & schema check (never creates or migrates).
    inspectExecDatabase(this.dbPath);
    // 2. Exclusive non-blocking flock on <db>.exec/exec.lock.
    this.acquireLock();
    try {
      this.board = new Board(this.dbPath, this.project);
      if (
        this.runtimeConfig?.deploy &&
        isStandardDeliverableHandler(this.onDeliverable)
      ) {
        const board = this.board;
        this.deliveryQueue = createDeliverableQueue({
          board,
          project: this.project,
          host: this.host,
          statePath: join(this.execDir, "pending-deliverables-" + this.project + ".json"),
          config: this.runtimeConfig,
          handler: this.onDeliverable,
          provider: this.getDeliverableReviews,
          isAvailable: (agent) =>
            this.running &&
            this.board === board &&
            this.dynamicAgents.has(agent) &&
            !this.activeAgents.has(agent) &&
            !this.isSealed(board, agent).sealed &&
            !this.getQuarantine(agent),
          log: this.log,
        });
      }
      // 3. Startup recovery before launching Runtime.
      const report = this.recover();
      if (this.actionsDbPath && existsSync(this.actionsDbPath)) {
        void this.reconcilePendingActionsOnStartup().catch((err) =>
          this.log?.({ event: "action_reconcile_error", error: String(err) }),
        );
      }
      // 4. Build wrapped handlers that manage per-agent idle timers and dead alerts.
      const handlers: Record<string, Handler> = {};
      for (const [agent, cfg] of this.agentConfigs.entries()) {
        handlers[agent] = this.wrapAgentHandler(agent, cfg);
      }
      this.runtime = new Runtime(this.board, handlers, {
        timeoutMs: this.timeoutMs,
        scanMs: this.scanMs,
        maxConcurrency: this.maxConcurrency,
        preserveLeaseOnStop: true,
        canClaim: (agent) => {
          if (!this.board) return false;
          this.emitDeadAlerts(this.board);
          const ok = this.checkAgentEligibility(this.board, agent);
          this.refreshHostIdleTimer();
          return ok;
        },
        onError: (err) => this.log?.({ event: "runtime_error", error: String(err) }),
      });
      const writeHeartbeat = () => {
        if (this.board) {
          try {
            const board = this.board;
            if (board.hasCostLedger()) {
              checkCostAlerts(board, {
                host: this.host,
                beforePublish: () => this.ensureHostAlertsGrant(board),
              });
            }
          } catch {
            // Best-effort periodic G8 cost alert check.
          }
        }
        writeHostHeartbeat(this.execDir, EXEC_HEARTBEAT_FILENAME, {
          service: "exec-host",
          pid: process.pid,
          dbPath: this.dbPath,
          project: this.project,
          at: Date.now(),
          mode: this.mode,
        });
      };
      writeHeartbeat();
      this.heartbeatTimer = setInterval(writeHeartbeat, Math.max(100, Math.min(this.scanMs * 2, 2_000)));
      this.heartbeatTimer.unref?.();
      this.reviewAlerts.clear();
      this.running = true;
      this.runtime.start();
      if (this.runtimeConfig) {
        this.scanAgentsNow();
        this.agentScanTimer = setInterval(() => {
          try {
            this.scanAgentsNow();
          } catch (err) {
            this.log?.({ event: "agent_scan_error", error: String(err) });
          }
          void this.deliveryQueue?.scan().catch((err) =>
            this.log?.({ event: "deliverable_scan_error", error: String(err) }),
          );
        }, this.agentScanMs);
        this.agentScanTimer.unref?.();
      }
      this.refreshHostIdleTimer();
      this.log?.({
        event: "started",
        mode: this.mode,
        maxConcurrency: this.maxConcurrency,
        lockPath: this.lockPath,
      });
      return report;
    } catch (err) {
      this.deliveryQueue = null;
      this.board?.close();
      this.board = null;
      this.releaseLock();
      throw err;
    }
  }

  /** Process pending deliverables now; also runs automatically on each agent scan cycle. */
  async scanDeliverablesNow(): Promise<void> {
    await this.deliveryQueue?.scan();
  }

  /** Wait until this exec-host stops (either via on-demand idle exit or explicit stop()). */
  waitUntilStopped(): Promise<void> {
    if (!this.running) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.stopResolvers.push(resolve);
    });
  }

  /** Stop exec-host: stop claiming, abort running tasks preserving their leases, close workers, release lock. */
  async stop(): Promise<void> {
    if (!this.running && this.lockFd === null && !this.board) return;
    this.running = false;
    if (this.agentScanTimer) {
      clearInterval(this.agentScanTimer);
      this.agentScanTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.hostIdleTimer) {
      clearTimeout(this.hostIdleTimer);
      this.hostIdleTimer = null;
    }
    for (const t of this.idleTimers.values()) clearTimeout(t);
    this.idleTimers.clear();
    try {
      await this.runtime?.stop();
    } finally {
      await this.deliveryQueue?.stop();
      this.deliveryQueue = null;
      this.runtime = null;
      const closePromises = [...this.agentConfigs.keys()].map((a) => this.closeAgentWorker(a));
      for (const closer of this.pendingDeregisterCloses.values()) {
        closePromises.push(Promise.resolve().then(() => closer()).catch(() => undefined));
      }
      this.pendingDeregisterCloses.clear();
      await Promise.all([...closePromises, ...this.workerCloses]);
      for (const agent of [...this.dynamicAgents.keys()]) {
        this.agentConfigs.delete(agent);
      }
      this.dynamicAgents.clear();
      this.reportedStartFailures.clear();
      if (this.board) {
        try {
          this.emitDeadAlerts(this.board);
        } catch {
          // ignore on shutdown
        }
        this.board.close();
        this.board = null;
      }
      removeHostHeartbeat(this.execDir, EXEC_HEARTBEAT_FILENAME);
      this.releaseLock();
      const resolvers = this.stopResolvers.splice(0);
      for (const r of resolvers) r();
      this.log?.({ event: "stopped" });
    }
  }
}
