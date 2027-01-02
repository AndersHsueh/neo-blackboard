// G4: Bubblewrap (bwrap) process sandbox for Neo workers.
// Fail-closed: refuses to start worker if bwrap or unprivileged user namespaces are unavailable.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export type SandboxErrorCode =
  | "SANDBOX_BWRAP_NOT_FOUND"
  | "SANDBOX_UNAVAILABLE"
  | "SANDBOX_INVALID_CONFIG";

export class SandboxError extends Error {
  readonly code: SandboxErrorCode;
  constructor(code: SandboxErrorCode, message: string) {
    super(message);
    this.name = "SandboxError";
    this.code = code;
  }
}

export interface SandboxMountConfig {
  /** Private per-actor directory (mounted read-write, also used as HOME and cwd). */
  actorDir: string;
  /** Optional per-employee workspace directory (mounted read-write when toolTier is workspace). */
  workspaceDir?: string;
  /** Directory containing settings.json (only settings.json itself is mounted read-only). */
  settingsDir: string;
  /** Neo source directory (mounted read-only). */
  neoSourceDir: string;
  /** neo-blackboard mvp directory containing worker.ts (mounted read-only). */
  workerAdapterDir: string;
  /** Path to the Bun executable. */
  execPath?: string;
  /** Strict whitelist of environment variables exposed inside the sandbox. */
  env: Record<string, string>;
  /** Enable Bun IPC channel passthrough across --clearenv. */
  ipc?: boolean;
  /** Override bwrap binary path (defaults to "bwrap"). */
  bwrapPath?: string;
}

export type SandboxProbeResult =
  | { available: true; bwrapPath: string; version: string }
  | { available: false; code: SandboxErrorCode; reason: string };

const SYSTEM_RO_BINDS = ["/usr", "/lib", "/bin"] as const;
const OPTIONAL_RO_BINDS = [
  "/lib64",
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/ssl",
  "/etc/ca-certificates",
] as const;

function isUnderPath(child: string, parent: string): boolean {
  const c = resolve(child);
  const p = resolve(parent);
  return c === p || c.startsWith(p === sep ? sep : p + sep);
}

/**
 * Probe whether bwrap exists and can create an unprivileged sandbox on this Linux host.
 * Never falls back to unsandboxed execution.
 */
export function probeBwrapSandbox(bwrapPath = "bwrap"): SandboxProbeResult {
  if (process.platform !== "linux") {
    return {
      available: false,
      code: "SANDBOX_UNAVAILABLE",
      reason: "bwrap sandbox requires Linux (current platform: " + process.platform + ")",
    };
  }
  const resolvedBin =
    bwrapPath.includes("/") ? (existsSync(bwrapPath) ? bwrapPath : null) : Bun.which(bwrapPath);
  if (!resolvedBin) {
    return {
      available: false,
      code: "SANDBOX_BWRAP_NOT_FOUND",
      reason: "bwrap binary not found: " + bwrapPath,
    };
  }
  let version = "unknown";
  try {
    const ver = Bun.spawnSync([resolvedBin, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (ver.exitCode !== 0) {
      return {
        available: false,
        code: "SANDBOX_UNAVAILABLE",
        reason: "bwrap --version failed: " + ver.stderr.toString("utf8").trim(),
      };
    }
    version = ver.stdout.toString("utf8").trim() || "unknown";
  } catch (err) {
    return {
      available: false,
      code: "SANDBOX_UNAVAILABLE",
      reason: "failed to execute bwrap --version: " + String(err),
    };
  }

  const probeArgs = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    "--ro-bind",
    "/bin",
    "/bin",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--",
    "/bin/true",
  ];
  try {
    const smoke = Bun.spawnSync([resolvedBin, ...probeArgs], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (smoke.exitCode !== 0) {
      const detail = smoke.stderr.toString("utf8").trim() || "exit " + smoke.exitCode;
      return {
        available: false,
        code: "SANDBOX_UNAVAILABLE",
        reason: "bwrap namespace probe failed: " + detail,
      };
    }
  } catch (err) {
    return {
      available: false,
      code: "SANDBOX_UNAVAILABLE",
      reason: "bwrap namespace probe threw: " + String(err),
    };
  }
  return { available: true, bwrapPath: resolvedBin, version };
}

/**
 * Build the exact bwrap argument list for launching a Neo worker.
 * Only mounts system runtime libs, bun, neo source, worker adapter, settings.json (ro),
 * actorDir (rw), and optional workspaceDir (rw).
 */
export function buildBwrapArgs(config: SandboxMountConfig, command: string[]): string[] {
  if (!config.actorDir || !existsSync(config.actorDir)) {
    throw new SandboxError("SANDBOX_INVALID_CONFIG", "actorDir does not exist: " + config.actorDir);
  }
  const actorDir = realpathSync(config.actorDir);
  const settingsDir = resolve(config.settingsDir);
  const settingsFile = join(settingsDir, "settings.json");
  if (!existsSync(settingsFile)) {
    throw new SandboxError("SANDBOX_INVALID_CONFIG", "settings.json does not exist: " + settingsFile);
  }
  const realSettingsFile = realpathSync(settingsFile);
  if (!config.neoSourceDir || !existsSync(config.neoSourceDir)) {
    throw new SandboxError(
      "SANDBOX_INVALID_CONFIG",
      "neoSourceDir does not exist: " + config.neoSourceDir,
    );
  }
  const neoSourceDir = realpathSync(config.neoSourceDir);
  if (!config.workerAdapterDir || !existsSync(config.workerAdapterDir)) {
    throw new SandboxError(
      "SANDBOX_INVALID_CONFIG",
      "workerAdapterDir does not exist: " + config.workerAdapterDir,
    );
  }
  const workerAdapterDir = realpathSync(config.workerAdapterDir);

  let workspaceDir: string | undefined;
  if (config.workspaceDir) {
    if (!existsSync(config.workspaceDir)) {
      throw new SandboxError(
        "SANDBOX_INVALID_CONFIG",
        "workspaceDir does not exist: " + config.workspaceDir,
      );
    }
    const wst = lstatSync(config.workspaceDir);
    if (wst.isSymbolicLink() || !wst.isDirectory()) {
      throw new SandboxError(
        "SANDBOX_INVALID_CONFIG",
        "workspaceDir must be a real directory: " + config.workspaceDir,
      );
    }
    workspaceDir = realpathSync(config.workspaceDir);
  }

  const args: string[] = [
    "--unshare-all",
    "--share-net",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
  ];

  // Base read-only system mounts.
  for (const sysPath of SYSTEM_RO_BINDS) {
    if (existsSync(sysPath)) {
      args.push("--ro-bind", sysPath, sysPath);
    }
  }
  for (const optPath of OPTIONAL_RO_BINDS) {
    args.push("--ro-bind-try", optPath, optPath);
  }
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");

  const mountedRo = new Set<string>(SYSTEM_RO_BINDS);
  const addRoBind = (srcPath: string, destPath = srcPath) => {
    const src = resolve(srcPath);
    const dest = resolve(destPath);
    if (src === dest && [...mountedRo].some((m) => isUnderPath(src, m))) return;
    if (mountedRo.has(src + "->" + dest)) return;
    args.push("--ro-bind", src, dest);
    if (src === dest) mountedRo.add(src);
    else mountedRo.add(src + "->" + dest);
  };

  // Bun executable directory if outside /usr, /lib, /bin.
  const execPath = config.execPath ?? process.execPath;
  if (existsSync(execPath)) {
    addRoBind(dirname(execPath));
    const realExec = realpathSync(execPath);
    addRoBind(dirname(realExec));
  }

  // Neo source + worker adapter (and node_modules symlink target if outside workerAdapterDir).
  addRoBind(neoSourceDir);
  if (resolve(config.neoSourceDir) !== neoSourceDir) {
    addRoBind(neoSourceDir, resolve(config.neoSourceDir));
  }
  addRoBind(workerAdapterDir);
  if (resolve(config.workerAdapterDir) !== workerAdapterDir) {
    addRoBind(workerAdapterDir, resolve(config.workerAdapterDir));
  }
  const nmPath = join(workerAdapterDir, "node_modules");
  if (existsSync(nmPath)) {
    const realNm = realpathSync(nmPath);
    if (!isUnderPath(realNm, workerAdapterDir)) {
      addRoBind(realNm);
    }
  }
  const neoNmPath = join(neoSourceDir, "node_modules");
  if (existsSync(neoNmPath)) {
    const realNeoNm = realpathSync(neoNmPath);
    if (!isUnderPath(realNeoNm, neoSourceDir)) {
      addRoBind(realNeoNm);
    }
  }

  // Mount ONLY settings.json read-only (never expose sibling files in settingsDir).
  args.push("--ro-bind", realSettingsFile, settingsFile);

  // Read-write mounts: actorDir and optional workspaceDir.
  args.push("--bind", actorDir, actorDir);
  if (workspaceDir) {
    args.push("--bind", workspaceDir, workspaceDir);
  }

  args.push("--chdir", actorDir);

  // Strict whitelisted environment variables.
  for (const [k, v] of Object.entries(config.env)) {
    args.push("--setenv", k, v);
  }
  if (config.ipc) {
    // Bun passes its IPC socket on fd 3; restore only the channel env vars cleared by --clearenv.
    args.push(
      "--setenv",
      "NODE_CHANNEL_FD",
      "3",
      "--setenv",
      "NODE_CHANNEL_SERIALIZATION_MODE",
      "advanced",
    );
  }

  args.push("--", ...command);
  return args;
}

export interface SandboxedSpawnOptions {
  stdout?: "ignore" | "pipe" | "inherit";
  stderr?: "ignore" | "pipe" | "inherit";
  stdin?: "ignore" | "pipe" | "inherit";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ipc?: (message: any) => void;
}

/**
 * Spawn a worker process inside a bwrap sandbox.
 * Probes bwrap first and throws SandboxError if unavailable (never degrades to unsandboxed).
 */
export function spawnSandboxedWorker(
  config: SandboxMountConfig,
  command: string[],
  spawnOpts: SandboxedSpawnOptions = {},
): Bun.Subprocess {
  const probe = probeBwrapSandbox(config.bwrapPath);
  if (!probe.available) {
    throw new SandboxError(probe.code, probe.reason);
  }
  const args = buildBwrapArgs(
    { ...config, ipc: config.ipc ?? Boolean(spawnOpts.ipc) },
    command,
  );
  return Bun.spawn([probe.bwrapPath, ...args], {
    cwd: realpathSync(config.actorDir),
    stdout: spawnOpts.stdout ?? "ignore",
    stderr: spawnOpts.stderr ?? "ignore",
    stdin: spawnOpts.stdin ?? "ignore",
    // Pass minimal empty env to bwrap itself; --clearenv + --setenv controls child env.
    env: {},
    ...(spawnOpts.ipc ? { ipc: spawnOpts.ipc } : {}),
  });
}
