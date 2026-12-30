// Cross-platform sandbox launcher for the trusted host checkers and the online
// baseline entry. darwin keeps /usr/bin/sandbox-exec; Linux uses bubblewrap when
// it is installed and usable; otherwise the command runs as a plain child with a
// timeout and the result is explicitly labelled 未沙箱.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

export type SandboxKind = "sandbox-exec" | "bwrap" | "none";
export type SandboxChoice = {
  kind: SandboxKind;
  /** Human readable label recorded in evidence. */
  label: string;
  sandboxed: boolean;
  reason: string;
};

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
export const UNSANDBOXED_LABEL = "未沙箱";

export type SandboxRequest = {
  platform?: NodeJS.Platform;
  /** auto (default) | none: force the unsandboxed fallback (Linux only). */
  mode?: string;
  bwrapPath?: string | null;
  sandboxExecExists?: boolean;
  probeBwrap?: (path: string) => boolean;
};

const probes = new Map<string, boolean>();
export function probeBwrap(path: string) {
  const cached = probes.get(path);
  if (cached !== undefined) return cached;
  const run = spawnSync(
    path,
    ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "true"],
    { timeout: 5000, stdio: "ignore", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  const ok = run.status === 0;
  probes.set(path, ok);
  return ok;
}

export function chooseSandbox(request: SandboxRequest = {}): SandboxChoice {
  const platform = request.platform ?? process.platform;
  const mode = (request.mode ?? process.env.NEO_CHECK_SANDBOX ?? "auto").trim().toLowerCase();
  if (platform === "darwin") {
    const exists = request.sandboxExecExists ?? existsSync(SANDBOX_EXEC);
    if (!exists) throw Error("缺少 /usr/bin/sandbox-exec，拒绝运行");
    return { kind: "sandbox-exec", label: "sandbox-exec", sandboxed: true, reason: "darwin" };
  }
  if (platform !== "linux")
    throw Error("不支持的平台 " + platform + "：仅支持 darwin 与 linux");
  if (mode === "none" || mode === "off" || mode === "unsandboxed")
    return { kind: "none", label: UNSANDBOXED_LABEL, sandboxed: false, reason: "forced by NEO_CHECK_SANDBOX=" + mode };
  if (mode !== "auto" && mode !== "bwrap")
    throw Error("NEO_CHECK_SANDBOX 只能是 auto、bwrap 或 none");
  const bwrap = request.bwrapPath === undefined ? Bun.which("bwrap") : request.bwrapPath;
  if (bwrap && (request.probeBwrap ?? probeBwrap)(bwrap))
    return { kind: "bwrap", label: "bwrap", sandboxed: true, reason: "linux bwrap" };
  if (mode === "bwrap") throw Error("要求使用 bwrap，但 bwrap 不可用");
  return {
    kind: "none",
    label: UNSANDBOXED_LABEL,
    sandboxed: false,
    reason: bwrap ? "bwrap present but unusable" : "bwrap not found",
  };
}

export type BwrapOptions = {
  /** Directories the child may write (created beforehand). */
  writable?: string[];
  /** Isolate the network namespace (no network at all). */
  unshareNet?: boolean;
  cwd?: string;
  env?: Record<string, string>;
};

/** Wrap argv in bubblewrap: read-only root, private /dev and /proc, no new privileges. */
export function bwrapArgv(bwrap: string, argv: string[], options: BwrapOptions = {}) {
  const args = [
    bwrap,
    "--die-with-parent",
    "--new-session",
    "--unshare-user",
    "--unshare-ipc",
    "--unshare-pid",
    "--unshare-uts",
    "--unshare-cgroup-try",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
  ];
  if (options.unshareNet !== false) args.push("--unshare-net");
  for (const dir of options.writable ?? []) args.push("--bind", dir, dir);
  if (options.cwd) args.push("--chdir", options.cwd);
  if (options.env) {
    args.push("--clearenv");
    for (const [key, value] of Object.entries(options.env)) args.push("--setenv", key, value);
  }
  args.push("--", ...argv);
  return args;
}

export function findPython() {
  const python = Bun.which("python3") ?? Bun.which("python");
  if (!python) throw Error("python3 unavailable");
  return python;
}

/** Suffix appended to checker evidence so the sandbox actually used is recorded. */
export function sandboxNote(choice: SandboxChoice) {
  return choice.sandboxed ? " [sandbox=" + choice.label + "]" : " [" + UNSANDBOXED_LABEL + ": timeout-only child process]";
}
