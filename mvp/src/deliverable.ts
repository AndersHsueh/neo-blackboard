import { DEFAULT_DEPLOY_MAX_TOTAL_BYTES } from "./runtime-config";
import type {
  DeliverableContext,
  DeliverableHandler,
  DeliverableReview,
  DeliverableReviewsProvider,
} from "./runtime-config";
// G4: Host-side deliverable bundle validation, preflight report, reviewer gate,
// atomic site directory replacement, and loopback HTTP verification.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import type { Board } from "./board";
import { MAX_WORKSPACE_FILE_BYTES, VALID_SEGMENT_RE } from "./neo/workspace-tools";

export const DEFAULT_DELIVERABLE_FILENAME = "index.html";
export const MAX_DELIVERABLE_FILE_BYTES = MAX_WORKSPACE_FILE_BYTES; // 256 KiB
/** Defensive fallback only when the total size limit is missing (1 MiB). */
export const MAX_DELIVERABLE_TOTAL_BYTES = DEFAULT_DEPLOY_MAX_TOTAL_BYTES;
export const ALLOWED_EXTRA_EXTENSIONS = [".css", ".js", ".svg", ".png"] as const;
/** Rejects external script URLs (http:, https:, protocol-relative //). */
export const EXTERNAL_SCRIPT_SRC_RE = /<script\b[^>]*\bsrc\s*=\s*(?:["']\s*(?:https?:|\/\/)|(?:https?:|\/\/))/i;

export interface DeliverableFileMeta {
  name: string;
  size: number;
  sha256: string;
}

export interface ValidatedDeliverableFile extends DeliverableFileMeta {
  sourcePath: string;
  bytes: Buffer;
}

export interface DeliverableValidationOptions {
  /** Workspace directory containing the worker's deliverable files. */
  workspaceDir: string;
  /** Maximum size per file in bytes (default: 256 KiB). */
  maxFileBytes?: number;
  /** Maximum total bundle size in bytes (default: 1 MiB). */
  maxTotalBytes?: number;
  /** Optional allowlist of extra extensions besides index.html (default: .css, .js, .svg, .png). */
  allowedExtensions?: readonly string[];
}

export type DeliverableBundleValidationResult =
  | {
      ok: true;
      workspaceDir: string;
      totalBytes: number;
      files: ValidatedDeliverableFile[];
    }
  | {
      ok: false;
      code: string;
      reason: string;
      offendingFile?: string;
    };

export interface PreflightReport {
  workspaceDir: string;
  fileCount: number;
  totalBytes: number;
  files: DeliverableFileMeta[];
}

export interface ReviewGateResult {
  allowed: boolean;
  state: "pending" | "approved" | "rejected" | "terminated";
  rejectionCount: number;
  code?: "REVIEW_PENDING" | "REVIEW_REJECTED" | "REVIEW_TERMINATED";
  reason?: string;
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function isAllowedDeliverableName(
  filename: string,
  allowedExtensions: readonly string[],
): boolean {
  if (!VALID_SEGMENT_RE.test(filename) || filename === "." || filename === "..") return false;
  if (filename === DEFAULT_DELIVERABLE_FILENAME) return true;
  const ext = extname(filename);
  return ext.length > 0 && allowedExtensions.includes(ext);
}

/**
 * Validate a worker's entire deliverable workspace directory on the host side:
 * - workspaceDir exists and is a real directory (not a symlink)
 * - must contain index.html
 * - other files may only have extensions .css, .js, .svg, .png
 * - forbids subdirectories, symlinks, non-regular files, and executable bits (mode & 0111)
 * - single file <= 256 KiB; total size <= configured maxTotalBytes
 * - index.html is non-empty valid UTF-8 and contains no external <script src=...>
 */
export function validateDeliverableBundle(
  options: DeliverableValidationOptions,
): DeliverableBundleValidationResult {
  const maxFileBytes = options.maxFileBytes ?? MAX_DELIVERABLE_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_DELIVERABLE_TOTAL_BYTES;
  const allowedExtensions = options.allowedExtensions ?? ALLOWED_EXTRA_EXTENSIONS;

  let wsRoot: string;
  try {
    const wsAbs = resolve(options.workspaceDir);
    const wst = lstatSync(wsAbs, { throwIfNoEntry: false });
    if (!wst || wst.isSymbolicLink() || !wst.isDirectory()) {
      return {
        ok: false,
        code: "INVALID_WORKSPACE",
        reason: "workspace directory is missing or invalid",
      };
    }
    wsRoot = realpathSync(wsAbs);
  } catch (err) {
    return {
      ok: false,
      code: "INVALID_WORKSPACE",
      reason: "failed to resolve workspace directory: " + String(err),
    };
  }

  const names = readdirSync(wsRoot).sort((a, b) => a.localeCompare(b));
  const files: ValidatedDeliverableFile[] = [];
  let totalBytes = 0;
  let hasIndexHtml = false;

  for (const entryName of names) {
    const fullPath = join(wsRoot, entryName);
    const st = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        code: "SYMLINK_REJECTED",
        offendingFile: entryName,
        reason: "symbolic link is not allowed in deliverable: " + entryName,
      };
    }
    if (st.isDirectory()) {
      return {
        ok: false,
        code: "SUBDIRECTORY_REJECTED",
        offendingFile: entryName,
        reason: "subdirectories are not allowed in deliverable: " + entryName,
      };
    }
    if (!st.isFile()) {
      return {
        ok: false,
        code: "NOT_A_FILE",
        offendingFile: entryName,
        reason: "non-regular file is not allowed in deliverable: " + entryName,
      };
    }
    if (st.nlink > 1) {
      return {
        ok: false,
        code: "HARDLINK_REJECTED",
        offendingFile: entryName,
        reason: "hard link is not allowed in deliverable: " + entryName,
      };
    }
    if ((st.mode & 0o111) !== 0) {
      return {
        ok: false,
        code: "EXECUTABLE_BIT_REJECTED",
        offendingFile: entryName,
        reason: "executable permission bit is not allowed on deliverable file: " + entryName,
      };
    }
    if (!isAllowedDeliverableName(entryName, allowedExtensions)) {
      return {
        ok: false,
        code: "DISALLOWED_EXTENSION",
        offendingFile: entryName,
        reason:
          "disallowed file name or extension (only index.html and " +
          allowedExtensions.join(", ") +
          " allowed): " +
          entryName,
      };
    }
    const realFile = realpathSync(fullPath);
    if (!realFile.startsWith(wsRoot + sep)) {
      return {
        ok: false,
        code: "PATH_ESCAPE",
        offendingFile: entryName,
        reason: "file resolves outside workspace directory: " + entryName,
      };
    }

    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    let fd: number;
    try {
      fd = openSync(fullPath, flags);
    } catch (err) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        offendingFile: entryName,
        reason: "cannot open deliverable file " + entryName + ": " + String(err),
      };
    }
    let raw: Buffer;
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile()) {
        return {
          ok: false,
          code: "NOT_A_FILE",
          offendingFile: entryName,
          reason: "deliverable entry is not a regular file: " + entryName,
        };
      }
      if (fst.nlink > 1) {
        return {
          ok: false,
          code: "HARDLINK_REJECTED",
          offendingFile: entryName,
          reason: "hard link is not allowed in deliverable: " + entryName,
        };
      }
      if ((fst.mode & 0o111) !== 0) {
        return {
          ok: false,
          code: "EXECUTABLE_BIT_REJECTED",
          offendingFile: entryName,
          reason: "executable permission bit is not allowed on deliverable file: " + entryName,
        };
      }
      if (fst.size > maxFileBytes) {
        return {
          ok: false,
          code: "FILE_TOO_LARGE",
          offendingFile: entryName,
          reason:
            "file " +
            entryName +
            " size " +
            fst.size +
            " exceeds limit of " +
            maxFileBytes +
            " bytes",
        };
      }
      raw = readFileSync(fd);
    } finally {
      closeSync(fd);
    }

    if (raw.byteLength > maxFileBytes) {
      return {
        ok: false,
        code: "FILE_TOO_LARGE",
        offendingFile: entryName,
        reason:
          "file " +
          entryName +
          " size " +
          raw.byteLength +
          " exceeds limit of " +
          maxFileBytes +
          " bytes",
      };
    }

    totalBytes += raw.byteLength;
    if (totalBytes > maxTotalBytes) {
      return {
        ok: false,
        code: "TOTAL_SIZE_EXCEEDED",
        offendingFile: entryName,
        reason:
          "total deliverable size " +
          totalBytes +
          " exceeds limit of " +
          maxTotalBytes +
          " bytes",
      };
    }

    if (entryName === DEFAULT_DELIVERABLE_FILENAME) {
      hasIndexHtml = true;
      if (raw.byteLength === 0) {
        return {
          ok: false,
          code: "EMPTY_FILE",
          offendingFile: entryName,
          reason: "index.html must not be empty",
        };
      }
      if (raw.includes(0)) {
        return {
          ok: false,
          code: "INVALID_UTF8",
          offendingFile: entryName,
          reason: "index.html contains NUL bytes",
        };
      }
      let htmlText: string;
      try {
        htmlText = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      } catch {
        return {
          ok: false,
          code: "INVALID_UTF8",
          offendingFile: entryName,
          reason: "index.html is not valid UTF-8 text",
        };
      }
      if (EXTERNAL_SCRIPT_SRC_RE.test(htmlText)) {
        return {
          ok: false,
          code: "EXTERNAL_SCRIPT_REJECTED",
          offendingFile: entryName,
          reason: "index.html must not contain external <script src=...> references",
        };
      }
    }

    files.push({
      name: entryName,
      size: raw.byteLength,
      sha256: sha256Hex(raw),
      sourcePath: realFile,
      bytes: raw,
    });
  }

  if (!hasIndexHtml) {
    return {
      ok: false,
      code: "INDEX_HTML_MISSING",
      offendingFile: DEFAULT_DELIVERABLE_FILENAME,
      reason: "required deliverable file index.html is missing",
    };
  }

  return { ok: true, workspaceDir: wsRoot, totalBytes, files };
}

/**
 * Evaluate Reviewer decisions in chronological order:
 * - Requires the latest Reviewer verdict === "pass" to deploy.
 * - First rejection blocks deployment (worker may revise for round 2).
 * - Second rejection terminates the workflow permanently (no further waiting or deployment).
 */
export function evaluateReviewGate(reviews?: readonly DeliverableReview[]): ReviewGateResult {
  if (!reviews || reviews.length === 0) {
    return {
      allowed: false,
      state: "pending",
      rejectionCount: 0,
      code: "REVIEW_PENDING",
      reason: "awaiting Reviewer approval before deployment",
    };
  }
  if (reviews.some((r) => !r || typeof r.at !== "number" || !Number.isFinite(r.at))) {
    return {
      allowed: false,
      state: "pending",
      rejectionCount: 0,
      code: "REVIEW_PENDING",
      reason: "invalid Reviewer decision timestamp",
    };
  }
  // Stable sort: equal timestamps retain their original board order.
  const ordered = [...reviews].sort((a, b) => a.at - b.at);
  let rejectionCount = 0;
  for (const r of ordered) {
    if (r.verdict === "reject") {
      rejectionCount++;
      if (rejectionCount >= 2) {
        return {
          allowed: false,
          state: "terminated",
          rejectionCount,
          code: "REVIEW_TERMINATED",
          reason: "Reviewer rejected deliverable twice (round 2); deployment terminated",
        };
      }
    }
  }
  const latest = ordered[ordered.length - 1]!;
  if (latest.verdict === "pass") {
    return { allowed: true, state: "approved", rejectionCount };
  }
  return {
    allowed: false,
    state: "rejected",
    rejectionCount,
    code: "REVIEW_REJECTED",
    reason: "Reviewer rejected deliverable (round " + rejectionCount + "/1)",
  };
}

/** Board topic and type from which the host reads Reviewer decisions. */
export const DELIVERABLE_REVIEW_TOPIC = "review";
export const DELIVERABLE_REVIEW_TYPE = "deliverable.review";

export interface BoardDeliverableReviewsOptions {
  /**
   * Host-designated reviewer agent identities.
   * When omitted, only the active `reviewer` appointment in the deliverable's project and org is trusted.
   */
  reviewers?: readonly string[];
}

function mapBoardVerdict(verdict: unknown): DeliverableReview["verdict"] | undefined {
  switch (verdict) {
    case "pass":
    case "approved":
    case "通过":
      return "pass";
    case "reject":
    case "rejected":
    case "打回":
      return "reject";
    default:
      return undefined;
  }
}

/**
 * Host provider for ExecHostOptions.getDeliverableReviews.
 *
 * Each review post: topic "review", type "deliverable.review", summary is JSON:
 *   { "taskId": "<input id or input fact id>", "agent": "<maker>", "verdict": "pass" | "reject", "reason"?: "..." }
 * Legacy verdicts approved/rejected and the Chinese 通过/打回 are mapped to pass/reject.
 * Identity and time always come from the board fact's author and createdAt.
 */
export function createBoardDeliverableReviewsProvider(
  options: BoardDeliverableReviewsOptions = {},
): DeliverableReviewsProvider {
  const designated = options.reviewers ? [...options.reviewers] : undefined;
  return (ctx) => {
    try {
      if (ctx.board.project !== ctx.project) return undefined;
      const appointment = designated
        ? null
        : ctx.board.contracts.activeAppointment(ctx.project, ctx.org, "reviewer");
      if (!designated && !appointment) return undefined;

      const taskIds = new Set<string>([ctx.input.id, ...ctx.input.inputs.map((fact) => fact.id)]);
      const reviews: DeliverableReview[] = [];
      for (const fact of ctx.board.history()) {
        if (
          fact.project !== ctx.project ||
          fact.topic !== DELIVERABLE_REVIEW_TOPIC ||
          fact.type !== DELIVERABLE_REVIEW_TYPE ||
          fact.author === ctx.agent
        ) {
          continue;
        }
        if (designated) {
          if (!designated.includes(fact.author)) continue;
        } else if (
          fact.author !== appointment!.agent ||
          fact.createdAt < appointment!.appointedAt
        ) {
          continue;
        }

        let body: unknown;
        try {
          body = JSON.parse(fact.summary);
        } catch {
          continue;
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) continue;
        const review = body as Record<string, unknown>;
        if (
          typeof review.taskId !== "string" ||
          !taskIds.has(review.taskId) ||
          review.agent !== ctx.agent
        ) {
          continue;
        }
        const verdict = mapBoardVerdict(review.verdict);
        if (!verdict) continue;
        reviews.push({ verdict, reviewer: fact.author, at: fact.createdAt });
      }
      if (reviews.length === 0) return undefined;
      return reviews.sort((a, b) => a.at - b.at);
    } catch {
      // Unreadable board or missing reviewer appointment: fail closed.
      return undefined;
    }
  };
}

export interface PreflightPublishOptions extends DeliverableValidationOptions {
  board?: Board;
  publisher?: string;
  publishKey?: string;
  previousId?: string;
  goal?: string;
}

export type PreflightResult =
  | { ok: true; report: PreflightReport; factId?: string }
  | { ok: false; code: string; reason: string; offendingFile?: string; factId?: string };

function publishReportFact(
  options: {
    board?: Board;
    publisher?: string;
    publishKey?: string;
    previousId?: string;
    goal?: string;
  },
  type: "preflight" | "deliverable" | "blocked",
  summary: string,
): string | undefined {
  if (!options.board) return undefined;
  const key = options.publishKey ?? type + ":" + randomUUID();
  const fact = options.board.publish(
    options.publisher ?? "host",
    { topic: "reports", type, summary },
    key,
    options.previousId,
    options.goal,
  );
  return fact.id;
}

/**
 * Validate deliverables and publish a preflight report (file list, per-file sha256, sizes)
 * to the board for Reviewer inspection. On validation failure, publishes reports/blocked.
 */
export function generatePreflightReport(options: PreflightPublishOptions): PreflightResult {
  const validation = validateDeliverableBundle(options);
  if (!validation.ok) {
    const summary =
      "交付预检失败 [" +
      validation.code +
      "]" +
      (validation.offendingFile ? " file=" + validation.offendingFile : "") +
      ": " +
      validation.reason;
    const factId = publishReportFact(options, "blocked", summary);
    return {
      ok: false,
      code: validation.code,
      reason: validation.reason,
      offendingFile: validation.offendingFile,
      factId,
    };
  }
  const report: PreflightReport = {
    workspaceDir: validation.workspaceDir,
    fileCount: validation.files.length,
    totalBytes: validation.totalBytes,
    files: validation.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
  };
  const summary =
    "交付预检报告 (" +
    report.fileCount +
    " files, " +
    report.totalBytes +
    " bytes): " +
    JSON.stringify({ fileCount: report.fileCount, totalBytes: report.totalBytes, files: report.files });
  const factId = publishReportFact(options, "preflight", summary);
  return { ok: true, report, factId };
}

export interface DeployDeliverableOptions extends DeliverableValidationOptions {
  /** Target site directory on the host (configured per environment, e.g. /home/pi/neo-uat/sites/hello-world/). */
  siteDir: string;
  /** Reviewer decisions governing whether deployment may proceed. Missing decisions block deployment. */
  reviews?: readonly DeliverableReview[];
  /** Optional local HTTP URL (must be 127.0.0.1 / localhost) to verify HTTP 200 after deployment. */
  checkUrl?: string;
  /** Optional substring expected in the HTTP response body (e.g. "Hello, world"). */
  expectedText?: string;
  /** Timeout for the HTTP check in ms (default: 5000). */
  checkTimeoutMs?: number;
  /** Optional Board to publish preflight / deliverable / blocked facts on reports topic. */
  board?: Board;
  /** Publisher identity on the board (default: "host"). */
  publisher?: string;
  /** Idempotency key for the final deployment/blocked fact. */
  publishKey?: string;
  /** Optional idempotency key for the preflight report fact (published before deploy if set or auto-derived). */
  preflightPublishKey?: string;
  /** Optional previousId to link on the board. */
  previousId?: string;
  /** Optional goal id. */
  goal?: string;
  /** Optional test hook invoked after staging files into temp dir and before atomic swap. */
  beforeSwap?: (stageDir: string) => void;
}

export interface DeployDeliverableResult {
  ok: boolean;
  siteDir: string;
  code?: string;
  reason?: string;
  offendingFile?: string;
  reviewState?: ReviewGateResult["state"];
  rejectionCount?: number;
  terminated?: boolean;
  preflight?: PreflightReport;
  preflightFactId?: string;
  deployedFiles?: DeliverableFileMeta[];
  checkStatus?: number;
  bodySnippet?: string;
  factId?: string;
}

function assertLoopbackUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== "http:") {
    throw Error("checkUrl must use http:// on loopback");
  }
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost" && url.hostname !== "[::1]") {
    throw Error("checkUrl must target loopback (127.0.0.1), got: " + url.hostname);
  }
  return url;
}

function hashDirectoryFiles(dir: string): DeliverableFileMeta[] {
  const entries = readdirSync(dir).sort((a, b) => a.localeCompare(b));
  const out: DeliverableFileMeta[] = [];
  for (const name of entries) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) continue;
    const raw = readFileSync(full);
    out.push({ name, size: raw.byteLength, sha256: sha256Hex(raw) });
  }
  return out;
}

/**
 * Host deployment pipeline (G4 + TL0 supplement):
 * 1. Validate all deliverables in workspaceDir (index.html required, allowed extensions,
 *    no subdirs/symlinks/exec bits, <= 256 KiB/file, <= configured maxTotalBytes total).
 *    On failure: refuse deployment and publish reports/blocked.
 * 2. Generate and publish preflight report (file list, hashes, sizes) for Reviewer.
 * 3. Check Reviewer gate: only deploy on "pass"; block on 1st rejection; terminate on 2nd rejection.
 * 4. Atomic replacement of siteDir via sibling temp dir on the same filesystem + rename
 *    (preserves old site completely on any failure, leaving no half-baked files).
 * 5. Hash deployed files in siteDir, run loopback 127.0.0.1 HTTP GET check, and publish
 *    deployment record (deployed file hashes, HTTP status, body snippet) on reports topic.
 */
export async function deployDeliverableSite(
  options: DeployDeliverableOptions,
): Promise<DeployDeliverableResult> {
  const siteAbs = resolve(options.siteDir);

  // 1. Validate deliverable bundle.
  const validation = validateDeliverableBundle(options);
  if (!validation.ok) {
    const summary =
      "交付校验失败，拒绝部署 [" +
      validation.code +
      "]" +
      (validation.offendingFile ? " file=" + validation.offendingFile : "") +
      ": " +
      validation.reason;
    const factId = publishReportFact(options, "blocked", summary);
    return {
      ok: false,
      siteDir: siteAbs,
      code: validation.code,
      reason: validation.reason,
      offendingFile: validation.offendingFile,
      factId,
    };
  }

  // 2. Build (and optionally publish) preflight report.
  const preflight: PreflightReport = {
    workspaceDir: validation.workspaceDir,
    fileCount: validation.files.length,
    totalBytes: validation.totalBytes,
    files: validation.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
  };
  const preflightFactId = publishReportFact(
    {
      ...options,
      publishKey:
        options.preflightPublishKey ??
        (options.publishKey ? "preflight:" + options.publishKey : undefined),
    },
    "preflight",
    "交付预检报告 (" +
      preflight.fileCount +
      " files, " +
      preflight.totalBytes +
      " bytes): " +
      JSON.stringify({
        fileCount: preflight.fileCount,
        totalBytes: preflight.totalBytes,
        files: preflight.files,
      }),
  );

  // 3. Enforce Reviewer gate.
  const gate = evaluateReviewGate(options.reviews);
  if (!gate.allowed) {
    const summary =
      "复核未通过，拒绝部署 [" +
      gate.code +
      "] state=" +
      gate.state +
      " rejections=" +
      gate.rejectionCount +
      ": " +
      (gate.reason ?? "");
    const factId = publishReportFact(options, "blocked", summary);
    return {
      ok: false,
      siteDir: siteAbs,
      code: gate.code,
      reason: gate.reason,
      reviewState: gate.state,
      rejectionCount: gate.rejectionCount,
      terminated: gate.state === "terminated",
      preflight,
      preflightFactId,
      factId,
    };
  }

  // 4. Atomic directory replacement on the same filesystem.
  const parentDir = dirname(siteAbs);
  const siteBase = basename(siteAbs);
  mkdirSync(parentDir, { recursive: true, mode: 0o755 });
  const existingSiteStat = lstatSync(siteAbs, { throwIfNoEntry: false });
  if (existingSiteStat && (existingSiteStat.isSymbolicLink() || !existingSiteStat.isDirectory())) {
    const reason = "siteDir target must be a real directory (not a symlink or file)";
    const factId = publishReportFact(options, "blocked", "交付部署失败: " + reason);
    return {
      ok: false,
      siteDir: siteAbs,
      code: "INVALID_SITE_DIR",
      reason,
      reviewState: gate.state,
      rejectionCount: gate.rejectionCount,
      preflight,
      preflightFactId,
      factId,
    };
  }

  const stageDir = join(parentDir, "." + siteBase + ".stage." + randomUUID());
  const backupDir = join(parentDir, "." + siteBase + ".prev." + randomUUID());
  let movedOldToBackup = false;
  let swappedStageIn = false;

  try {
    mkdirSync(stageDir, { mode: 0o755 });
    for (const file of validation.files) {
      const dst = join(stageDir, file.name);
      writeFileSync(dst, file.bytes, { mode: 0o644 });
      chmodSync(dst, 0o644);
    }
    options.beforeSwap?.(stageDir);

    if (existsSync(siteAbs)) {
      renameSync(siteAbs, backupDir);
      movedOldToBackup = true;
    }
    renameSync(stageDir, siteAbs);
    swappedStageIn = true;

    if (movedOldToBackup) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of old backup dir after successful swap.
      }
    }
  } catch (err) {
    // Roll back cleanly so old site remains intact and no half-baked staging files remain.
    if (movedOldToBackup && !swappedStageIn && existsSync(backupDir) && !existsSync(siteAbs)) {
      try {
        renameSync(backupDir, siteAbs);
      } catch {
        // Best-effort rollback.
      }
    }
    try {
      rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    const reason = "atomic site deployment failed: " + String(err);
    const factId = publishReportFact(options, "blocked", "交付部署失败 [ATOMIC_DEPLOY_FAILED]: " + reason);
    return {
      ok: false,
      siteDir: siteAbs,
      code: "ATOMIC_DEPLOY_FAILED",
      reason,
      reviewState: gate.state,
      rejectionCount: gate.rejectionCount,
      preflight,
      preflightFactId,
      factId,
    };
  }

  // 5. Hash deployed files in siteDir & verify HTTP GET on loopback.
  const deployedFiles = hashDirectoryFiles(siteAbs);
  let checkStatus: number | undefined;
  let bodySnippet: string | undefined;

  if (options.checkUrl) {
    try {
      const url = assertLoopbackUrl(options.checkUrl);
      const res = await fetch(url.toString(), {
        redirect: "manual",
        signal: AbortSignal.timeout(options.checkTimeoutMs ?? 5_000),
      });
      checkStatus = res.status;
      const body = await res.text();
      bodySnippet = body.replace(/\s+/g, " ").trim().slice(0, 200);
      if (res.status !== 200) {
        const reason = "static check returned HTTP " + res.status;
        const factId = publishReportFact(
          options,
          "blocked",
          "部署后 HTTP 检查失败 [CHECK_HTTP_STATUS]: " +
            reason +
            " " +
            JSON.stringify({ deployedFiles, checkStatus, bodySnippet }),
        );
        return {
          ok: false,
          siteDir: siteAbs,
          code: "CHECK_HTTP_STATUS",
          reason,
          reviewState: gate.state,
          rejectionCount: gate.rejectionCount,
          preflight,
          preflightFactId,
          deployedFiles,
          checkStatus,
          bodySnippet,
          factId,
        };
      }
      if (options.expectedText && !body.includes(options.expectedText)) {
        const reason = "static check response missing expected text";
        const factId = publishReportFact(
          options,
          "blocked",
          "部署后 HTTP 检查失败 [CHECK_TEXT_MISMATCH]: " +
            reason +
            " " +
            JSON.stringify({ deployedFiles, checkStatus, bodySnippet }),
        );
        return {
          ok: false,
          siteDir: siteAbs,
          code: "CHECK_TEXT_MISMATCH",
          reason,
          reviewState: gate.state,
          rejectionCount: gate.rejectionCount,
          preflight,
          preflightFactId,
          deployedFiles,
          checkStatus,
          bodySnippet,
          factId,
        };
      }
    } catch (err) {
      const reason = "static check request failed: " + String(err);
      const factId = publishReportFact(
        options,
        "blocked",
        "部署后 HTTP 检查失败 [CHECK_FAILED]: " +
          reason +
          " " +
          JSON.stringify({ deployedFiles }),
      );
      return {
        ok: false,
        siteDir: siteAbs,
        code: "CHECK_FAILED",
        reason,
        reviewState: gate.state,
        rejectionCount: gate.rejectionCount,
        preflight,
        preflightFactId,
        deployedFiles,
        factId,
      };
    }
  }

  const recordPayload = {
    siteDir: basename(siteAbs),
    files: deployedFiles,
    ...(checkStatus !== undefined ? { httpStatus: checkStatus } : {}),
    ...(bodySnippet !== undefined ? { bodySnippet } : {}),
  };
  const summary =
    "部署记录 (" +
    deployedFiles.length +
    " files" +
    (checkStatus !== undefined ? ", http=" + checkStatus : "") +
    "): " +
    JSON.stringify(recordPayload);
  const factId = publishReportFact(options, "deliverable", summary);

  return {
    ok: true,
    siteDir: siteAbs,
    reviewState: gate.state,
    rejectionCount: gate.rejectionCount,
    preflight,
    preflightFactId,
    deployedFiles,
    checkStatus,
    bodySnippet,
    factId,
  };
}

/**
 * Minimal loopback-only (127.0.0.1) static file server for serving a siteDir.
 * Resolves siteDir on each request so atomic directory swaps take effect immediately.
 */
export function startLocalStaticServer(siteDir: string, port = 0) {
  const siteAbs = resolve(siteDir);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      const url = new URL(req.url);
      const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      if (!rel || rel.includes("/") || rel.includes("\\") || !VALID_SEGMENT_RE.test(rel)) {
        return new Response("Not Found", { status: 404 });
      }
      const rootSt = lstatSync(siteAbs, { throwIfNoEntry: false });
      if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
        return new Response("Not Found", { status: 404 });
      }
      const full = join(siteAbs, rel);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        return new Response("Not Found", { status: 404 });
      }
      const body = readFileSync(full);
      const contentType = rel.endsWith(".html")
        ? "text/html; charset=utf-8"
        : rel.endsWith(".css")
          ? "text/css; charset=utf-8"
          : rel.endsWith(".js")
            ? "application/javascript; charset=utf-8"
            : rel.endsWith(".svg")
              ? "image/svg+xml"
              : rel.endsWith(".png")
                ? "image/png"
                : "application/octet-stream";
      return new Response(req.method === "HEAD" ? null : body, {
        status: 200,
        headers: { "content-type": contentType },
      });
    },
  });
  return {
    url: "http://127.0.0.1:" + server.port,
    port: server.port,
    stop: () => server.stop(true),
  };
}

export interface DeliverableHandlerAdapterOptions {
  /** Publisher identity on the board (default: "host"). */
  host?: string;
  /** Override siteDir when not set in runtimeConfig.deploy.dir. */
  siteDir?: string;
  /** Optional callback receiving the DeployDeliverableResult for observability/testing. */
  onResult?: (result: DeployDeliverableResult, ctx: DeliverableContext) => void;
}

/**
 * OB4 G4 adapter for OB2's ExecHostOptions.onDeliverable (DeliverableHandler).
 * Runs full bundle validation, preflight report, Reviewer gate, atomic siteDir swap,
 * and loopback HTTP verification.
 */
export function createDeliverableHandler(
  options: DeliverableHandlerAdapterOptions = {},
): DeliverableHandler {
  return async (ctx: DeliverableContext) => {
    const siteDir = options.siteDir ?? ctx.deploy?.dir;
    if (!siteDir) return;
    const result = await deployDeliverableSite({
      workspaceDir: ctx.workspaceDir,
      siteDir,
      reviews: ctx.reviews,
      maxFileBytes: ctx.deploy?.maxBytes ?? MAX_DELIVERABLE_FILE_BYTES,
      maxTotalBytes: ctx.deploy?.maxTotalBytes ?? DEFAULT_DEPLOY_MAX_TOTAL_BYTES,
      checkUrl: ctx.deploy?.checkUrl,
      expectedText: ctx.deploy?.expectedText,
      board: ctx.board,
      publisher: options.host ?? "host",
      publishKey: "deliverable:" + ctx.input.id + ":" + ctx.agent,
      preflightPublishKey: "preflight:" + ctx.input.id + ":" + ctx.agent,
    });
    options.onResult?.(result, ctx);
  };
}
