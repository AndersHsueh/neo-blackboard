import { dlopen, FFIType } from "bun:ffi";
import {
  chmodSync,
  closeSync,
  fstatSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { ContractError } from "./contracts-v2";
import {
  type ParentDirIdentity,
  readRegularFileWithParentCheck,
} from "./handover";

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

const MAX_HEARTBEAT_BYTES = 64 * 1024;
export const DEFAULT_HEARTBEAT_MAX_AGE_MS = 15_000;
export const SCHEDULE_LOCK_FILENAME = "schedule.lock";
export const SCHEDULE_HEARTBEAT_FILENAME = "schedule.heartbeat.json";
export const EXEC_LOCK_FILENAME = "exec.lock";
export const EXEC_HEARTBEAT_FILENAME = "exec.heartbeat.json";

export type HostServiceKind = "schedule-host" | "exec-host";

export interface HostHeartbeat {
  service: HostServiceKind;
  pid: number;
  dbPath: string;
  project?: string | null;
  at: number;
  tick?: number;
  mode?: string;
}

export interface HostLivenessResult {
  service: HostServiceKind;
  alive: boolean;
  lockHeld: boolean;
  heartbeatFresh: boolean;
  heartbeat: HostHeartbeat | null;
  reason: string | null;
}

interface LibcSymbols {
  flock: (fd: number, op: number) => number;
}

let libcSymbols: LibcSymbols | null = null;
function libc(): LibcSymbols {
  if (!libcSymbols) {
    libcSymbols = dlopen("libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    }).symbols as unknown as LibcSymbols;
  }
  return libcSymbols;
}

export function scheduleHostDir(dbPath: string): string {
  return resolve(dbPath) + ".schedule";
}

export function execHostDir(dbPath: string): string {
  return resolve(dbPath) + ".exec";
}

/**
 * Ensure lockDir is a real 0700 directory and never a symlink (item #7).
 */
export function ensureSecureHostDir(lockDir: string): string {
  const dir = resolve(lockDir);
  let existed = false;
  try {
    const st = lstatSync(dir);
    existed = true;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ContractError(
        "INVALID_CONTRACT",
        "host lock directory must be a real directory, not a symlink: " + dir,
      );
    }
  } catch (err) {
    if (err instanceof ContractError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") throw err;
  }
  if (!existed) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ContractError(
        "INVALID_CONTRACT",
        "host lock directory must be a real directory, not a symlink: " + dir,
      );
    }
  }
  chmodSync(dir, 0o700);
  return realpathSync(dir);
}

/**
 * Non-blocking exclusive flock helper usable for host daemons and bootstrap concurrency locks.
 * Returns null if the lock is already held by another open file description.
 */
export function tryAcquireFlock(
  lockDir: string,
  lockFilename: string,
): { fd: number; lockPath: string; release: () => void } | null {
  const maxRetries = 3;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const dir = ensureSecureHostDir(lockDir);
    const lockPath = join(dir, lockFilename);
    const fd = openSync(
      lockPath,
      constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      chmodSync(lockPath, 0o600);
    } catch {
      // ignore chmod error on non-owner
    }
    let sameFile: boolean;
    try {
      const rc = libc().flock(fd, LOCK_EX | LOCK_NB);
      if (rc !== 0) {
        closeSync(fd);
        return null;
      }
      const held = fstatSync(fd, { bigint: true });
      try {
        const current = statSync(lockPath, { bigint: true });
        sameFile = held.dev === current.dev && held.ino === current.ino;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
        sameFile = false;
      }
    } catch (err) {
      closeSync(fd);
      throw err;
    }
    if (sameFile) {
      let released = false;
      return {
        fd,
        lockPath,
        release: () => {
          if (released) return;
          released = true;
          try {
            libc().flock(fd, LOCK_UN);
          } finally {
            closeSync(fd);
          }
        },
      };
    }
    closeSync(fd);
  }
  throw new ContractError(
    "STATE_CONFLICT",
    "lock file changed while acquiring flock: " + join(resolve(lockDir), lockFilename),
  );
}

export function acquireHostLock(
  lockDir: string,
  lockFilename: string,
  service: HostServiceKind,
): { fd: number; lockPath: string; release: () => void } {
  const acquired = tryAcquireFlock(lockDir, lockFilename);
  if (!acquired) {
    throw new ContractError(
      "STATE_CONFLICT",
      "another " + service + " instance is already running for " + resolve(lockDir),
    );
  }
  return acquired;
}

export function writeHostHeartbeat(
  lockDir: string,
  filename: string,
  payload: HostHeartbeat,
): void {
  const dir = ensureSecureHostDir(lockDir);
  const target = join(dir, filename);
  const tmp = target + ".tmp." + process.pid + "." + crypto.randomUUID().slice(0, 8);
  writeFileSync(tmp, JSON.stringify(payload) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, target);
}

export function removeHostHeartbeat(lockDir: string, filename: string): void {
  try {
    rmSync(join(resolve(lockDir), filename), { force: true });
  } catch {
    // ignore on shutdown
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

/**
 * On Linux, verify via /proc/locks that the given PID holds a FLOCK on (dev, ino).
 * Returns true if confirmed, false if /proc/locks does not show this PID holding an exclusive lock,
 * "unreadable" if Linux /proc/locks cannot be read, or null on non-Linux platforms.
 */
function linuxFlockHeldByPid(
  dev: number | bigint,
  ino: number | bigint,
  pid: number,
): boolean | null | "unreadable" {
  if (process.platform !== "linux") return null;
  let content: string;
  try {
    content = readFileSync("/proc/locks", "utf8");
  } catch {
    return "unreadable";
  }
  const d = BigInt(dev);
  const expectedMaj = Number(((d >> 8n) & 0xfffn) | ((d >> 32n) & ~0xfffn));
  const expectedMin = Number((d & 0xffn) | ((d >> 12n) & ~0xffn));
  const expectedIno = BigInt(ino);

  for (const line of content.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    if (parts[1] !== "FLOCK" || parts[3] !== "WRITE") continue;
    const lockPid = Number(parts[4]);
    if (lockPid !== pid) continue;
    const targetParts = parts[5]!.split(":");
    if (targetParts.length !== 3) continue;
    const maj = parseInt(targetParts[0]!, 16);
    const min = parseInt(targetParts[1]!, 16);
    let lockIno: bigint;
    try {
      lockIno = BigInt(targetParts[2]!);
    } catch {
      continue;
    }
    if (maj === expectedMaj && min === expectedMin && lockIno === expectedIno) {
      return true;
    }
  }
  return false;
}

/**
 * Probe whether a background host daemon (schedule-host or exec-host) is actually alive
 * by verifying:
 *   1. exclusive flock is held on lock file;
 *   2. hardened heartbeat file (0600 in 0700 dir, parent realpath + dev/ino) is fresh;
 *   3. heartbeat PID is alive via kill(pid, 0);
 *   4. on Linux, /proc/locks confirms that PID actually holds the FLOCK on the lock file.
 */
export function probeHostService(options: {
  service: HostServiceKind;
  dbPath: string;
  project?: string;
  now?: number;
  maxHeartbeatAgeMs?: number;
}): HostLivenessResult {
  const { service, project } = options;
  const dbPath = resolve(options.dbPath);
  const now = options.now ?? Date.now();
  const maxAge = options.maxHeartbeatAgeMs ?? DEFAULT_HEARTBEAT_MAX_AGE_MS;
  const dir = service === "schedule-host" ? scheduleHostDir(dbPath) : execHostDir(dbPath);
  const lockFile = service === "schedule-host" ? SCHEDULE_LOCK_FILENAME : EXEC_LOCK_FILENAME;
  const hbFile = service === "schedule-host" ? SCHEDULE_HEARTBEAT_FILENAME : EXEC_HEARTBEAT_FILENAME;

  let dirStat: ReturnType<typeof lstatSync>;
  let dirReal: string;
  try {
    dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { service, alive: false, lockHeld: false, heartbeatFresh: false, heartbeat: null, reason: service + "_dir_invalid" };
    }
    if ((dirStat.mode & 0o077) !== 0) {
      return { service, alive: false, lockHeld: false, heartbeatFresh: false, heartbeat: null, reason: service + "_dir_insecure_mode" };
    }
    dirReal = realpathSync(dir);
  } catch {
    return { service, alive: false, lockHeld: false, heartbeatFresh: false, heartbeat: null, reason: service + "_not_running" };
  }

  const parentIdentity: ParentDirIdentity = {
    realpath: dirReal,
    dev: Number(dirStat.dev),
    ino: Number(dirStat.ino),
  };

  // 1. Probe exclusive flock on lock file (O_NOFOLLOW | O_NONBLOCK, never creates lock).
  const lockPath = join(dirReal, lockFile);
  let lockHeld = false;
  let lockStat: ReturnType<typeof lstatSync>;
  try {
    lockStat = lstatSync(lockPath);
    if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
      return { service, alive: false, lockHeld: false, heartbeatFresh: false, heartbeat: null, reason: service + "_lock_invalid" };
    }
    const fd = openSync(
      lockPath,
      constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const rc = libc().flock(fd, LOCK_EX | LOCK_NB);
      if (rc !== 0) {
        lockHeld = true;
      } else {
        libc().flock(fd, LOCK_UN);
        lockHeld = false;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return { service, alive: false, lockHeld: false, heartbeatFresh: false, heartbeat: null, reason: service + "_lock_missing" };
  }

  if (!lockHeld) {
    return { service, alive: false, lockHeld: false, heartbeatFresh: false, heartbeat: null, reason: service + "_lock_not_held" };
  }

  // 2. Read heartbeat with parent-dir realpath + dev/ino + O_NOFOLLOW + 0600 check.
  const hbPath = join(dirReal, hbFile);
  try {
    const hst = lstatSync(hbPath);
    if (hst.isSymbolicLink() || !hst.isFile()) {
      return { service, alive: false, lockHeld: true, heartbeatFresh: false, heartbeat: null, reason: service + "_heartbeat_invalid" };
    }
    if ((hst.mode & 0o077) !== 0) {
      return { service, alive: false, lockHeld: true, heartbeatFresh: false, heartbeat: null, reason: service + "_heartbeat_insecure_mode" };
    }
  } catch {
    return { service, alive: false, lockHeld: true, heartbeatFresh: false, heartbeat: null, reason: service + "_heartbeat_missing" };
  }

  const readRes = readRegularFileWithParentCheck(hbPath, parentIdentity, MAX_HEARTBEAT_BYTES);
  if (readRes.kind !== "ok") {
    return { service, alive: false, lockHeld: true, heartbeatFresh: false, heartbeat: null, reason: service + "_heartbeat_unreadable" };
  }

  let parsed: HostHeartbeat;
  try {
    const raw = JSON.parse(readRes.bytes.toString("utf8")) as Record<string, unknown>;
    if (
      raw.service !== service ||
      typeof raw.pid !== "number" ||
      !Number.isSafeInteger(raw.pid) ||
      raw.pid <= 0 ||
      typeof raw.dbPath !== "string" ||
      typeof raw.at !== "number" ||
      !Number.isFinite(raw.at)
    ) {
      return { service, alive: false, lockHeld: true, heartbeatFresh: false, heartbeat: null, reason: service + "_heartbeat_malformed" };
    }
    parsed = {
      service,
      pid: raw.pid,
      dbPath: raw.dbPath,
      project: typeof raw.project === "string" ? raw.project : null,
      at: raw.at,
      tick: typeof raw.tick === "number" ? raw.tick : undefined,
      mode: typeof raw.mode === "string" ? raw.mode : undefined,
    };
  } catch {
    return { service, alive: false, lockHeld: true, heartbeatFresh: false, heartbeat: null, reason: service + "_heartbeat_malformed" };
  }

  if (resolve(parsed.dbPath) !== dbPath) {
    return { service, alive: false, lockHeld: true, heartbeatFresh: false, heartbeat: parsed, reason: service + "_heartbeat_db_mismatch" };
  }
  if (project && parsed.project && parsed.project !== project) {
    return { service, alive: false, lockHeld: true, heartbeatFresh: false, heartbeat: parsed, reason: service + "_heartbeat_project_mismatch" };
  }
  const age = now - parsed.at;
  if (age > maxAge || parsed.at > now + 60_000) {
    return { service, alive: false, lockHeld: true, heartbeatFresh: false, heartbeat: parsed, reason: service + "_heartbeat_stale" };
  }

  // 3. Verify PID is alive via kill(pid, 0).
  if (!isPidAlive(parsed.pid)) {
    return { service, alive: false, lockHeld: true, heartbeatFresh: true, heartbeat: parsed, reason: service + "_pid_dead" };
  }

  // 4. On Linux, verify via /proc/locks that the heartbeat PID is the actual FLOCK holder.
  const ownerOk = linuxFlockHeldByPid(lockStat.dev, lockStat.ino, parsed.pid);
  if (ownerOk === "unreadable") {
    return { service, alive: false, lockHeld: true, heartbeatFresh: true, heartbeat: parsed, reason: service + "_proc_locks_unreadable" };
  }
  if (ownerOk === false) {
    return { service, alive: false, lockHeld: true, heartbeatFresh: true, heartbeat: parsed, reason: service + "_lock_owner_mismatch" };
  }

  return {
    service,
    alive: true,
    lockHeld: true,
    heartbeatFresh: true,
    heartbeat: parsed,
    reason: null,
  };
}
