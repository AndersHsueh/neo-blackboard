// G4: Worker workspace-scoped file tools (ws_list, ws_read, ws_write).
// Enforces relative paths, strict filename charset, no symlinks, realpath containment, and size limits.
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";

export type ToolTier = "text" | "workspace";

export const WORKSPACE_TOOL_NAMES = ["ws_list", "ws_read", "ws_write"] as const;
export const MAX_WORKSPACE_FILE_BYTES = 256 * 1024; // 256 KiB
export const MAX_WORKSPACE_TOTAL_BYTES = 2 * 1024 * 1024; // 2 MiB
export const VALID_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export class WorkspaceToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkspaceToolError";
    this.code = code;
  }
}

export function normalizeToolTier(raw?: string): ToolTier {
  if (!raw || raw === "text") return "text";
  if (raw === "workspace") return "workspace";
  throw new WorkspaceToolError("INVALID_TOOL_TIER", "unsupported tool tier: " + raw);
}

/** Validate workspace root exists, is a real directory (not symlink), and return its canonical path. */
export function resolveWorkspaceRoot(workspaceDir: string): string {
  if (!workspaceDir || typeof workspaceDir !== "string") {
    throw new WorkspaceToolError("INVALID_WORKSPACE", "workspace directory is required");
  }
  const abs = resolve(workspaceDir);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st) {
    throw new WorkspaceToolError("INVALID_WORKSPACE", "workspace directory does not exist");
  }
  if (st.isSymbolicLink()) {
    throw new WorkspaceToolError("SYMLINK_REJECTED", "workspace root must not be a symlink");
  }
  if (!st.isDirectory()) {
    throw new WorkspaceToolError("INVALID_WORKSPACE", "workspace root is not a directory");
  }
  return realpathSync(abs);
}

/**
 * Validate a relative path inside the workspace.
 * - Rejects absolute paths, backslashes, NUL bytes, '..' segments, invalid filename characters.
 * - Walks every path component with lstatSync to reject symlinks at any level.
 * - Verifies resolved canonical path stays inside workspaceRoot.
 */
export function validateWorkspacePath(
  workspaceRoot: string,
  relPath: string,
  options: { allowRoot?: boolean; createParents?: boolean } = {},
): { root: string; segments: string[]; targetPath: string } {
  const root = resolveWorkspaceRoot(workspaceRoot);
  if (typeof relPath !== "string") {
    throw new WorkspaceToolError("INVALID_PATH", "path must be a string");
  }
  if (relPath.includes("\0")) {
    throw new WorkspaceToolError("INVALID_PATH", "path contains NUL byte");
  }
  if (relPath.includes("\\")) {
    throw new WorkspaceToolError("INVALID_PATH", "backslashes are not allowed in workspace paths");
  }
  const trimmed = relPath.trim();
  if (trimmed === "" || trimmed === ".") {
    if (options.allowRoot) {
      return { root, segments: [], targetPath: root };
    }
    throw new WorkspaceToolError("INVALID_PATH", "file path must be non-empty");
  }
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    throw new WorkspaceToolError("ABSOLUTE_PATH_REJECTED", "absolute paths are not allowed");
  }
  const rawSegments = trimmed.split("/");
  const segments: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    if (seg === "") {
      // Allow a single trailing slash for directories only when allowRoot is true.
      if (i === rawSegments.length - 1 && options.allowRoot && segments.length > 0) continue;
      throw new WorkspaceToolError("INVALID_PATH", "empty path segment is not allowed");
    }
    if (seg === "." || seg === "..") {
      throw new WorkspaceToolError("PATH_TRAVERSAL_REJECTED", "relative traversal segment is not allowed: " + seg);
    }
    if (!VALID_SEGMENT_RE.test(seg)) {
      throw new WorkspaceToolError(
        "INVALID_FILENAME",
        "path segment contains disallowed characters (allowed: A-Z a-z 0-9 . _ -): " + seg,
      );
    }
    segments.push(seg);
  }
  if (segments.length === 0) {
    if (options.allowRoot) return { root, segments: [], targetPath: root };
    throw new WorkspaceToolError("INVALID_PATH", "file path must be non-empty");
  }

  // Walk every component from root down, rejecting symlinks at every level.
  let cur = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const isLast = i === segments.length - 1;
    cur = join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink()) {
        throw new WorkspaceToolError("SYMLINK_REJECTED", "symbolic links are not allowed: " + seg);
      }
      if (!isLast && !st.isDirectory()) {
        throw new WorkspaceToolError("NOT_A_DIRECTORY", "parent component is not a directory: " + seg);
      }
      const real = realpathSync(cur);
      if (real !== root && !real.startsWith(root + sep)) {
        throw new WorkspaceToolError("PATH_ESCAPE_REJECTED", "resolved path escapes workspace root");
      }
    } else if (!isLast && options.createParents) {
      mkdirSync(cur, { mode: 0o700 });
      const real = realpathSync(cur);
      if (real !== root && !real.startsWith(root + sep)) {
        throw new WorkspaceToolError("PATH_ESCAPE_REJECTED", "created directory escapes workspace root");
      }
    }
  }

  const resolvedTarget = resolve(root, ...segments);
  if (resolvedTarget !== root && !resolvedTarget.startsWith(root + sep)) {
    throw new WorkspaceToolError("PATH_ESCAPE_REJECTED", "target path escapes workspace root");
  }
  return { root, segments, targetPath: resolvedTarget };
}

/** Calculate total bytes of all regular files inside workspaceRoot (never following symlinks). */
export function calculateWorkspaceTotalBytes(workspaceRoot: string, excludePath?: string): number {
  const root = resolveWorkspaceRoot(workspaceRoot);
  let total = 0;
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        if (excludePath && full === excludePath) continue;
        total += st.size;
      }
    }
  };
  walk(root);
  return total;
}

export interface WorkspaceListEntry {
  name: string;
  type: "file" | "dir";
  size?: number;
}

export function wsList(workspaceRoot: string, relPath = ""): WorkspaceListEntry[] {
  const { targetPath } = validateWorkspacePath(workspaceRoot, relPath, { allowRoot: true });
  const st = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!st) {
    throw new WorkspaceToolError("NOT_FOUND", "directory does not exist");
  }
  if (st.isSymbolicLink()) {
    throw new WorkspaceToolError("SYMLINK_REJECTED", "symbolic links are not allowed");
  }
  if (!st.isDirectory()) {
    throw new WorkspaceToolError("NOT_A_DIRECTORY", "target is not a directory");
  }
  const entries = readdirSync(targetPath, { withFileTypes: true });
  const out: WorkspaceListEntry[] = [];
  for (const entry of entries) {
    const full = join(targetPath, entry.name);
    const est = lstatSync(full, { throwIfNoEntry: false });
    if (!est || est.isSymbolicLink()) continue;
    if (est.isDirectory()) {
      out.push({ name: entry.name, type: "dir" });
    } else if (est.isFile()) {
      if (est.nlink > 1) continue;
      out.push({ name: entry.name, type: "file", size: est.size });
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

export function wsRead(workspaceRoot: string, relPath: string): string {
  const { targetPath } = validateWorkspacePath(workspaceRoot, relPath, { allowRoot: false });
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(targetPath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new WorkspaceToolError("SYMLINK_REJECTED", "symbolic links are not allowed");
    }
    if (code === "ENOENT") {
      throw new WorkspaceToolError("NOT_FOUND", "file does not exist: " + relPath);
    }
    throw new WorkspaceToolError("READ_FAILED", "failed to open file: " + (code ?? String(err)));
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new WorkspaceToolError("NOT_A_FILE", "target is not a regular file");
    }
    if (st.nlink > 1) {
      throw new WorkspaceToolError("HARDLINK_REJECTED", "hard links are not allowed");
    }
    if (st.size > MAX_WORKSPACE_FILE_BYTES) {
      throw new WorkspaceToolError(
        "FILE_TOO_LARGE",
        "file exceeds maximum size of " + MAX_WORKSPACE_FILE_BYTES + " bytes",
      );
    }
    const buf = readFileSync(fd);
    if (buf.byteLength > MAX_WORKSPACE_FILE_BYTES) {
      throw new WorkspaceToolError(
        "FILE_TOO_LARGE",
        "file exceeds maximum size of " + MAX_WORKSPACE_FILE_BYTES + " bytes",
      );
    }
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function wsWrite(
  workspaceRoot: string,
  relPath: string,
  content: string,
): { path: string; bytes: number } {
  if (typeof content !== "string") {
    throw new WorkspaceToolError("INVALID_CONTENT", "content must be a string");
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_WORKSPACE_FILE_BYTES) {
    throw new WorkspaceToolError(
      "FILE_TOO_LARGE",
      "file size " + bytes + " exceeds limit of " + MAX_WORKSPACE_FILE_BYTES + " bytes",
    );
  }
  const { root, segments, targetPath } = validateWorkspacePath(workspaceRoot, relPath, {
    allowRoot: false,
    createParents: true,
  });
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new WorkspaceToolError("SYMLINK_REJECTED", "cannot write through a symbolic link");
    }
    if (!existing.isFile()) {
      throw new WorkspaceToolError("NOT_A_FILE", "target exists and is not a regular file");
    }
    if (existing.nlink > 1) {
      throw new WorkspaceToolError("HARDLINK_REJECTED", "cannot write through a hard link");
    }
  }
  const otherBytes = calculateWorkspaceTotalBytes(root, targetPath);
  if (otherBytes + bytes > MAX_WORKSPACE_TOTAL_BYTES) {
    throw new WorkspaceToolError(
      "WORKSPACE_QUOTA_EXCEEDED",
      "workspace total size " +
        (otherBytes + bytes) +
        " exceeds limit of " +
        MAX_WORKSPACE_TOTAL_BYTES +
        " bytes",
    );
  }
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(targetPath, flags, 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new WorkspaceToolError("SYMLINK_REJECTED", "cannot write through a symbolic link");
    }
    throw new WorkspaceToolError("WRITE_FAILED", "failed to open file for writing: " + (code ?? String(err)));
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new WorkspaceToolError("NOT_A_FILE", "target is not a regular file");
    }
    if (fst.nlink > 1) {
      throw new WorkspaceToolError("HARDLINK_REJECTED", "cannot write through a hard link");
    }
    ftruncateSync(fd, 0);
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
  return { path: segments.join("/"), bytes };
}

/** Build Neo-compatible ToolImpl definitions for ws_list, ws_read, ws_write bound to workspaceDir. */
export function createWorkspaceToolDefs(workspaceDir: string) {
  return [
    {
      sensitive: false,
      spec: {
        type: "function",
        function: {
          name: "ws_list",
          description:
            "列出当前工作目录（或其子目录）内的文件和目录。只允许相对路径，不允许符号链接或越界。",
          parameters: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "工作目录内的相对路径，省略或留空表示工作目录根。",
              },
            },
            additionalProperties: false,
          },
        },
      },
      async execute(args: Record<string, unknown>) {
        const rel = typeof args?.path === "string" ? args.path : "";
        const entries = wsList(workspaceDir, rel);
        return JSON.stringify(entries);
      },
    },
    {
      sensitive: false,
      spec: {
        type: "function",
        function: {
          name: "ws_read",
          description:
            "读取当前工作目录内的 UTF-8 文本文件。只允许相对路径，单文件上限 256 KiB。",
          parameters: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "工作目录内的相对文件路径。",
              },
            },
            required: ["path"],
            additionalProperties: false,
          },
        },
      },
      async execute(args: Record<string, unknown>) {
        const rel = typeof args?.path === "string" ? args.path : "";
        return wsRead(workspaceDir, rel);
      },
    },
    {
      sensitive: false,
      spec: {
        type: "function",
        function: {
          name: "ws_write",
          description:
            "在当前工作目录内写入 UTF-8 文本文件。只允许相对路径和 [A-Za-z0-9._-] 文件名，单文件上限 256 KiB，工作目录总上限 2 MiB。",
          parameters: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "工作目录内的相对文件路径。",
              },
              content: {
                type: "string",
                description: "要写入的 UTF-8 文本内容。",
              },
            },
            required: ["path", "content"],
            additionalProperties: false,
          },
        },
      },
      async execute(args: Record<string, unknown>) {
        const rel = typeof args?.path === "string" ? args.path : "";
        const content = typeof args?.content === "string" ? args.content : "";
        const res = wsWrite(workspaceDir, rel, content);
        return JSON.stringify(res);
      },
    },
  ];
}
