import {
  DEFAULT_DEPLOY_MAX_TOTAL_BYTES,
  DEFAULT_DELIVERABLE_REVIEWS_TIMEOUT_MS,
  MAX_DEPLOY_MAX_TOTAL_BYTES,
} from "./runtime-config";
import type {
  DeliverableContext,
  DeliverableHandler,
  RuntimeDeployConfig,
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
import { normalizeGrant } from "./contracts";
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
  /** Exact top-level file names to publish. Other regular files are filtered out. */
  allowedFiles?: readonly string[];
}

export type DeliverableBundleValidationResult =
  | {
      ok: true;
      workspaceDir: string;
      totalBytes: number;
      files: ValidatedDeliverableFile[];
      filteredFiles?: string[];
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
  /** Content version that reviewers must include in review posts. */
  deliverableHash: string;
  files: DeliverableFileMeta[];
  /** Workspace files excluded because they are not listed in deploy.allowedFiles. */
  filteredFiles?: string[];
}

/**
 * Canonical bundle hash: SHA-256 of JSON [[name, size, fileSha256], ...],
 * sorted by file name using code-unit order.
 */
export function hashDeliverableFiles(files: readonly DeliverableFileMeta[]): string {
  const canonical = files
    .map((f) => [f.name, f.size, f.sha256] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256Hex(Buffer.from(JSON.stringify(canonical), "utf8"));
}

/** Compute the current bundle version using safe file reads. Returns an error if the bundle is unsafe. */
export function computeDeliverableHash(
  workspaceDir: string,
  allowedFiles?: readonly string[],
): string {
  const result = validateDeliverableBundle({
    workspaceDir,
    maxFileBytes: MAX_DELIVERABLE_FILE_BYTES,
    maxTotalBytes: MAX_DEPLOY_MAX_TOTAL_BYTES,
    ...(allowedFiles !== undefined ? { allowedFiles } : {}),
  });
  if (!result.ok) throw Error("cannot hash deliverable: " + result.code);
  return hashDeliverableFiles(result.files);
}

/** Validate deployment size limits, including configurations supplied programmatically. */
export function checkDeploySizeLimits(
  maxFileBytes: unknown,
  maxTotalBytes: unknown,
): { code: string; reason: string } | undefined {
  if (
    typeof maxTotalBytes !== "number" ||
    !Number.isSafeInteger(maxTotalBytes) ||
    maxTotalBytes < 1 ||
    maxTotalBytes > MAX_DEPLOY_MAX_TOTAL_BYTES
  ) {
    return {
      code: "INVALID_MAX_TOTAL_BYTES",
      reason: "deploy.maxTotalBytes must be a positive integer no greater than 16777216",
    };
  }
  if (typeof maxFileBytes !== "number" || !Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
    return {
      code: "INVALID_MAX_FILE_BYTES",
      reason: "deploy.maxBytes must be a positive integer",
    };
  }
  if (maxFileBytes > maxTotalBytes) {
    return {
      code: "FILE_LIMIT_EXCEEDS_TOTAL",
      reason: "deploy.maxBytes must not exceed deploy.maxTotalBytes",
    };
  }
  return undefined;
}

/** Validate a runtime deploy configuration without relying on the config loader. */
export function checkRuntimeDeployLimits(
  deploy: RuntimeDeployConfig,
): { code: string; reason: string } | undefined {
  return checkDeploySizeLimits(
    deploy.maxBytes === undefined ? MAX_DELIVERABLE_FILE_BYTES : deploy.maxBytes,
    deploy.maxTotalBytes === undefined ? DEFAULT_DEPLOY_MAX_TOTAL_BYTES : deploy.maxTotalBytes,
  );
}

/** Validate deploy.allowedFiles using the same single-level file name rules as the config loader. */
export function checkDeployAllowedFiles(
  allowedFiles: unknown,
): { code: string; reason: string; offendingFile?: string } | undefined {
  if (!Array.isArray(allowedFiles) || allowedFiles.length === 0) {
    return { code: "INVALID_ALLOWED_FILES", reason: "deploy.allowedFiles must be a non-empty array" };
  }
  for (let i = 0; i < allowedFiles.length; i++) {
    const fn: unknown = allowedFiles[i];
    if (
      typeof fn !== "string" ||
      !fn.trim() ||
      !/^[A-Za-z0-9._-]+$/.test(fn) ||
      fn === "." ||
      fn === ".." ||
      fn.includes("..")
    ) {
      return {
        code: "INVALID_ALLOWED_FILES",
        reason: "invalid filename in deploy.allowedFiles[" + i + "]: expected a single-level file name",
      };
    }
  }
  if (!allowedFiles.includes(DEFAULT_DELIVERABLE_FILENAME)) {
    return {
      code: "INDEX_HTML_NOT_ALLOWED",
      offendingFile: DEFAULT_DELIVERABLE_FILENAME,
      reason: "deploy.allowedFiles must include index.html",
    };
  }
  return undefined;
}

export interface ReviewGateResult {
  allowed: boolean;
  state: "pending" | "approved" | "rejected" | "terminated";
  rejectionCount: number;
  code?: ReviewFailureCode;
  reason?: string;
}

export type ReviewFailureCode =
  | "REVIEW_PENDING"
  | "REVIEW_REJECTED"
  | "REVIEW_TERMINATED"
  | "REVIEW_INVALID"
  | "REVIEW_CALLBACK_ERROR"
  | "REVIEW_TIMEOUT"
  | "REVIEW_STALE";

export interface ReviewFailure {
  code: ReviewFailureCode;
  reason: string;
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
  const maxFileBytes = options.maxFileBytes === undefined ? MAX_DELIVERABLE_FILE_BYTES : options.maxFileBytes;
  const maxTotalBytes = options.maxTotalBytes === undefined ? MAX_DELIVERABLE_TOTAL_BYTES : options.maxTotalBytes;
  const allowedExtensions = options.allowedExtensions ?? ALLOWED_EXTRA_EXTENSIONS;

  const limitError = checkDeploySizeLimits(maxFileBytes, maxTotalBytes);
  if (limitError) return { ok: false, ...limitError };
  if (options.allowedFiles !== undefined) {
    const allowedError = checkDeployAllowedFiles(options.allowedFiles);
    if (allowedError) return { ok: false, ...allowedError };
  }
  const selectedFiles = options.allowedFiles === undefined ? undefined : new Set(options.allowedFiles);
  const filteredFiles: string[] = [];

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
    if (selectedFiles && !selectedFiles.has(entryName)) {
      // Never read or publish files outside the allowlist.
      filteredFiles.push(entryName);
      continue;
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

  return {
    ok: true,
    workspaceDir: wsRoot,
    totalBytes,
    files,
    ...(filteredFiles.length ? { filteredFiles } : {}),
  };
}

/**
 * Evaluate Reviewer decisions in chronological order:
 * - Requires the latest Reviewer verdict === "pass" to deploy.
 * - First rejection blocks deployment (worker may revise for round 2).
 * - Second rejection terminates the workflow permanently (no further waiting or deployment).
 */
export function isValidDeliverableReviews(value: unknown): value is DeliverableReview[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const r = value[i];
    if (!r || typeof r !== "object" || Array.isArray(r)) return false;
    if (r.verdict !== "pass" && r.verdict !== "reject") return false;
    if (typeof r.reviewer !== "string" || r.reviewer.trim().length === 0) return false;
    if (typeof r.at !== "number" || !Number.isFinite(r.at)) return false;
  }
  return true;
}

export function evaluateReviewGate(reviews?: readonly DeliverableReview[]): ReviewGateResult {
  if (reviews === undefined || (Array.isArray(reviews) && reviews.length === 0)) {
    return {
      allowed: false,
      state: "pending",
      rejectionCount: 0,
      code: "REVIEW_PENDING",
      reason: "awaiting Reviewer approval before deployment",
    };
  }
  if (!isValidDeliverableReviews(reviews)) {
    return {
      allowed: false,
      state: "pending",
      rejectionCount: 0,
      code: "REVIEW_INVALID",
      reason: "invalid Reviewer decisions: expected an array of pass/reject verdicts with reviewer and timestamp",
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

/** Only reviews of the current content can approve it; rejections across versions still count toward termination. */
function evaluateVersionedReviewGate(
  reviews: readonly DeliverableReview[] | undefined,
  deliverableHash: string,
): ReviewGateResult {
  if (reviews === undefined || (Array.isArray(reviews) && reviews.length === 0)) {
    return evaluateReviewGate(undefined);
  }
  if (!isValidDeliverableReviews(reviews)) return evaluateReviewGate(reviews);
  const rejectionCount = reviews.filter((r) => r.verdict === "reject").length;
  if (rejectionCount >= 2) return evaluateReviewGate(reviews);
  const current = reviews.filter((r) => r.deliverableHash === deliverableHash);
  if (current.length === 0) {
    return {
      allowed: false,
      state: "pending",
      rejectionCount,
      code: "REVIEW_STALE",
      reason: "no Reviewer decision matches the current deliverable hash " + deliverableHash,
    };
  }
  return { ...evaluateReviewGate(current), rejectionCount };
}

const reviewFailures = new WeakMap<object, ReviewFailure>();
const reviewReportingHandlers = new WeakSet<DeliverableHandler>();

function writeReviewAudit(
  board: Board,
  agent: string,
  ref: string | null,
  failure: ReviewFailure,
): void {
  const store = board.storeHandle();
  store.write(() =>
    store.record(
      "runtime.deliverable_review_blocked",
      agent,
      ref,
      JSON.stringify({ code: failure.code, reason: failure.reason }),
    ),
  );
}

function publishReviewFailure(
  ctx: DeliverableContext,
  publisher: string,
  failure: ReviewFailure,
): string | undefined {
  writeReviewAudit(ctx.board, publisher, ctx.input.id, failure);
  return publishReportFact(
    { board: ctx.board, publisher, publishKey: "review-blocked:" + randomUUID() },
    "blocked",
    "复核未通过，拒绝部署 [" + failure.code + "]: " + failure.reason,
  );
}

function validTimeout(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647;
}

/**
 * Obtain and validate host reviews without skipping the deliverable handler.
 * The callback has its own timeout; default is DEFAULT_DELIVERABLE_REVIEWS_TIMEOUT_MS (5000 ms).
 */
export async function resolveDeliverableReviews(
  ctx: DeliverableContext,
  handler: DeliverableHandler,
  provider: DeliverableReviewsProvider | undefined,
  timeoutMs: number | undefined,
  publisher = "host",
): Promise<void> {
  let failure: ReviewFailure | undefined;
  let result: unknown;
  const timeout = timeoutMs === undefined ? DEFAULT_DELIVERABLE_REVIEWS_TIMEOUT_MS : timeoutMs;

  if (!validTimeout(timeout)) {
    failure = {
      code: "REVIEW_TIMEOUT",
      reason: "invalid review.timeoutMs; expected a positive integer",
    };
  } else if (provider) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = Symbol("review timeout");
      const timeoutPromise = new Promise<typeof timedOut>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(timedOut), timeout);
      });
      const callbackResult = Promise.resolve().then(() => provider(ctx));
      const value = await Promise.race([callbackResult, timeoutPromise]);
      if (value === timedOut) {
        failure = {
          code: "REVIEW_TIMEOUT",
          reason: "getDeliverableReviews timed out after " + timeout + " ms",
        };
      } else {
        result = value;
      }
    } catch {
      // Do not copy arbitrary callback error text to the board; it may contain secrets.
      failure = { code: "REVIEW_CALLBACK_ERROR", reason: "getDeliverableReviews failed" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  if (!failure) {
    if (result === undefined || (Array.isArray(result) && result.length === 0)) {
      if (result !== undefined) ctx.reviews = result as DeliverableReview[];
      failure = { code: "REVIEW_PENDING", reason: "awaiting Reviewer approval before deployment" };
    } else if (!isValidDeliverableReviews(result)) {
      failure = {
        code: "REVIEW_INVALID",
        reason: "getDeliverableReviews returned invalid review data",
      };
    } else {
      ctx.reviews = result;
      const versions = ctx.reviews;
      // Generic handlers also need version enforcement when a deployment is configured.
      if (!reviewReportingHandlers.has(handler) && ctx.deploy) {
        let hash: string | undefined;
        try {
          hash = computeDeliverableHash(ctx.workspaceDir, ctx.deploy.allowedFiles);
        } catch {
          hash = undefined;
        }
        const gate = hash
          ? evaluateVersionedReviewGate(versions, hash)
          : {
              allowed: false as const,
              state: "pending" as const,
              rejectionCount: 0,
              code: "REVIEW_STALE" as const,
              reason: "cannot compute current deliverable hash",
            };
        if (!gate.allowed) {
          failure = { code: gate.code ?? "REVIEW_INVALID", reason: gate.reason ?? "review blocked deployment" };
        }
      }
    }
  }

  if (failure) {
    reviewFailures.set(ctx, failure);
    let reviewError: unknown;
    let reviewErrorFailed = false;
    if (failure.code === "REVIEW_CALLBACK_ERROR" || failure.code === "REVIEW_TIMEOUT") {
      try {
        recordReviewError(ctx, publisher, failure);
      } catch (err) {
        reviewErrorFailed = true;
        reviewError = err;
      }
    }
    if (!reviewReportingHandlers.has(handler)) {
      // Record before invoking custom handlers, and still invoke them.
      publishReviewFailure(ctx, publisher, failure);
    }
    if (reviewErrorFailed) throw reviewError;
  }
}

export interface ReviewAlertState {
  alerted: boolean;
}
const reviewAlertStates = new WeakMap<object, ReviewAlertState>();

export function setReviewAlertState(ctx: DeliverableContext, state: ReviewAlertState): void {
  reviewAlertStates.set(ctx, state);
}

const reviewErrorReports = new WeakMap<object, { audited: boolean; alerted: boolean }>();

function recordReviewError(
  ctx: DeliverableContext,
  publisher: string,
  failure: ReviewFailure,
  resume = false,
): void {
  const store = ctx.board.storeHandle();
  const progress = (resume ? reviewErrorReports.get(ctx) : undefined) ?? { audited: false, alerted: false };
  reviewErrorReports.set(ctx, progress);
  if (!progress.audited) {
    store.write(() =>
      store.record(
        "review_error",
        ctx.agent,
        ctx.input.id,
        JSON.stringify({ code: failure.code, reason: failure.reason, state: "pending" }),
      ),
    );
    progress.audited = true;
  }
  const state = reviewAlertStates.get(ctx);
  if (progress.alerted || state?.alerted) return;
  store.write(() => {
    const row = store.one<{ config: string }>(
      "SELECT config FROM agents WHERE project=? AND agent=?",
      ctx.board.project,
      publisher,
    );
    if (!row) return;
    const grant = JSON.parse(row.config) as { agent: string; read: string[]; publish: string[]; runLimit?: number };
    if (!grant.publish.includes("alerts")) {
      store.run(
        "UPDATE agents SET config=? WHERE project=? AND agent=?",
        JSON.stringify(normalizeGrant({ ...grant, publish: [...grant.publish, "alerts"] })),
        ctx.board.project,
        publisher,
      );
    }
  });
  ctx.board.publish(
    publisher,
    {
      topic: "alerts",
      type: "urgent.review_error",
      summary:
        "复核回调异常，交付未部署 [" +
        failure.code +
        "] agent=" +
        ctx.agent +
        " task=" +
        ctx.input.id +
        ": " +
        failure.reason,
    },
    "review-error:" + randomUUID(),
  );
  progress.alerted = true;
  if (state) state.alerted = true;
}

/** Convert an unexpected resolver exception into an existing, retryable review error. */
export function recordReviewResolutionError(ctx: DeliverableContext, publisher = "host"): void {
  const existing = reviewFailures.get(ctx);
  const failure: ReviewFailure =
    existing && (existing.code === "REVIEW_CALLBACK_ERROR" || existing.code === "REVIEW_TIMEOUT")
      ? existing
      : { code: "REVIEW_CALLBACK_ERROR", reason: "resolveDeliverableReviews failed" };
  reviewFailures.set(ctx, failure);
  delete ctx.reviews;
  try {
    recordReviewError(ctx, publisher, failure, true);
  } catch {
    // Keep the blocked decision so the context is still handed to the queue once.
  }
}

/** Register a host wrapper around the standard deployment handler. */
export function registerDeliverableReportingHandler(handler: DeliverableHandler): void {
  reviewReportingHandlers.add(handler);
}

interface DeliveryTracking {
  result?: DeployDeliverableResult;
  retry: boolean;
  canDeploy?: () => boolean;
}
const deliveryTracking = new WeakMap<object, DeliveryTracking>();

export function trackDelivery(
  ctx: DeliverableContext,
  options: { retry?: boolean; canDeploy?: () => boolean } = {},
): DeliveryTracking {
  const tracking: DeliveryTracking = {
    retry: options.retry ?? false,
    ...(options.canDeploy ? { canDeploy: options.canDeploy } : {}),
  };
  deliveryTracking.set(ctx, tracking);
  return tracking;
}

export function isStandardDeliverableHandler(handler: DeliverableHandler | undefined): handler is DeliverableHandler {
  return !!handler && reviewReportingHandlers.has(handler);
}

/** Returns the review failure recorded for this delivery, if any. */
export function getDeliverableReviewFailure(ctx: DeliverableContext): ReviewFailure | undefined {
  return reviewFailures.get(ctx);
}

/** Board topic and type from which the host reads Reviewer decisions. */
export const DELIVERABLE_REVIEW_TOPIC = "review";
export const DELIVERABLE_REVIEW_TYPE = "deliverable.review";

export interface BoardDeliverableReviewsOptions {
  /**
   * Host-designated reviewer agent identities, configured through runtime config `review.reviewers`.
   * When provided, replaces reviewer appointments: only listed identities are trusted.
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
 *   { "taskId": "<input id or input fact id>", "agent": "<maker>", "verdict": "pass" | "reject",
 *     "deliverableHash": "<sha256 from the preflight report>", "reason"?: "..." }
 * deliverableHash is required to authorize deployment; posts without it or for another version are stale.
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
        reviews.push({
          verdict,
          reviewer: fact.author,
          at: fact.createdAt,
          ...(typeof review.deliverableHash === "string"
            ? { deliverableHash: review.deliverableHash }
            : {}),
        });
      }
      if (reviews.length === 0) return undefined;
      return reviews.sort((a, b) => a.at - b.at);
    } catch {
      // Unreadable board: the runtime records REVIEW_CALLBACK_ERROR and does not deploy.
      throw Error("failed to read Reviewer decisions from the board");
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

function recordFilteredFiles(
  options: { board?: Board; publisher?: string; publishKey?: string; preflightPublishKey?: string },
  filteredFiles: string[] | undefined,
): void {
  if (!options.board || !filteredFiles?.length) return;
  const store = options.board.storeHandle();
  store.write(() =>
    store.record(
      "runtime.deliverable_files_filtered",
      options.publisher ?? "host",
      options.publishKey ?? null,
      JSON.stringify({ filteredFiles }),
    ),
  );
}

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
    deliverableHash: hashDeliverableFiles(validation.files),
    files: validation.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
    ...(validation.filteredFiles ? { filteredFiles: validation.filteredFiles } : {}),
  };
  recordFilteredFiles(options, validation.filteredFiles);
  const summary =
    "交付预检报告 (" +
    report.fileCount +
    " files, " +
    report.totalBytes +
    " bytes): " +
    JSON.stringify({
      fileCount: report.fileCount,
      totalBytes: report.totalBytes,
      deliverableHash: report.deliverableHash,
      files: report.files,
      ...(report.filteredFiles ? { filteredFiles: report.filteredFiles } : {}),
    });
  const factId = publishReportFact(options, "preflight", summary);
  return { ok: true, report, factId };
}

export interface DeployDeliverableOptions extends DeliverableValidationOptions {
  /** Require reviews to match the current bundle content hash. */
  bindReviewsToContent?: boolean;
  /** Failure recorded while obtaining reviews; always blocks deployment. */
  reviewFailure?: ReviewFailure;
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
  /** Final host check before replacing the site; return false to abort deployment. */
  canDeploy?: () => boolean;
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
    deliverableHash: hashDeliverableFiles(validation.files),
    files: validation.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
    ...(validation.filteredFiles ? { filteredFiles: validation.filteredFiles } : {}),
  };
  recordFilteredFiles(options, validation.filteredFiles);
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
        deliverableHash: preflight.deliverableHash,
        files: preflight.files,
        ...(preflight.filteredFiles ? { filteredFiles: preflight.filteredFiles } : {}),
      }),
  );

  // 3. Enforce Reviewer gate against the exact bytes that will be deployed.
  let gate = options.bindReviewsToContent
    ? evaluateVersionedReviewGate(options.reviews, preflight.deliverableHash)
    : evaluateReviewGate(options.reviews);
  if (options.reviewFailure) {
    gate = {
      allowed: false,
      state: gate.state === "terminated" ? "terminated" : "pending",
      rejectionCount: gate.rejectionCount,
      code: options.reviewFailure.code,
      reason: options.reviewFailure.reason,
    };
  }
  if (!gate.allowed) {
    if (options.board) {
      writeReviewAudit(options.board, options.publisher ?? "host", options.publishKey ?? null, {
        code: gate.code ?? "REVIEW_INVALID",
        reason: gate.reason ?? "review blocked deployment",
      });
    }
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
  let contentChanged: { code: string; reason: string } | undefined;

  try {
    mkdirSync(stageDir, { mode: 0o755 });
    for (const file of validation.files) {
      const dst = join(stageDir, file.name);
      writeFileSync(dst, file.bytes, { mode: 0o644 });
      chmodSync(dst, 0o644);
    }
    options.beforeSwap?.(stageDir);

    if (options.bindReviewsToContent) {
      const current = validateDeliverableBundle(options);
      if (!current.ok || hashDeliverableFiles(current.files) !== preflight.deliverableHash) {
        contentChanged = {
          code: current.ok ? "REVIEW_STALE" : current.code,
          reason: current.ok
            ? "deliverable content changed after review; a new Reviewer decision is required"
            : current.reason,
        };
        throw new Error(contentChanged.reason);
      }
    }
    if (options.canDeploy && !options.canDeploy()) {
      contentChanged = { code: "DEPLOYMENT_CANCELLED", reason: "host stopped or worker unavailable before deployment" };
      throw new Error(contentChanged.reason);
    }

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
    if (contentChanged) {
      if (options.board) {
        writeReviewAudit(options.board, options.publisher ?? "host", options.publishKey ?? null, {
          code: "REVIEW_STALE",
          reason: contentChanged.reason,
        });
      }
      const factId = publishReportFact(
        options,
        "blocked",
        "交付未部署 [" + contentChanged.code + "]: " + contentChanged.reason,
      );
      return {
        ok: false,
        siteDir: siteAbs,
        code: contentChanged.code,
        reason: contentChanged.reason,
        reviewState: "pending",
        rejectionCount: gate.rejectionCount,
        preflight,
        preflightFactId,
        factId,
      };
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
  const handler: DeliverableHandler = async (ctx: DeliverableContext) => {
    const siteDir = options.siteDir ?? ctx.deploy?.dir;
    if (!siteDir) return;
    const publisher = options.host ?? "host";
    const failure = reviewFailures.get(ctx);
    const tracking = deliveryTracking.get(ctx);
    const retryKey = tracking?.retry ? ":" + randomUUID() : "";
    let result: DeployDeliverableResult;
    try {
      result = await deployDeliverableSite({
        workspaceDir: ctx.workspaceDir,
        siteDir,
        reviews: ctx.reviews,
        bindReviewsToContent: true,
        ...(failure ? { reviewFailure: failure } : {}),
        ...(ctx.deploy !== undefined
          ? { allowedFiles: ctx.deploy.allowedFiles === undefined ? [] : ctx.deploy.allowedFiles }
          : {}),
        ...(tracking?.canDeploy ? { canDeploy: tracking.canDeploy } : {}),
        maxFileBytes:
          ctx.deploy?.maxBytes === undefined ? MAX_DELIVERABLE_FILE_BYTES : ctx.deploy.maxBytes,
        maxTotalBytes:
          ctx.deploy?.maxTotalBytes === undefined
            ? DEFAULT_DEPLOY_MAX_TOTAL_BYTES
            : ctx.deploy.maxTotalBytes,
        checkUrl: ctx.deploy?.checkUrl,
        expectedText: ctx.deploy?.expectedText,
        board: ctx.board,
        publisher,
        publishKey: "deliverable:" + ctx.input.id + ":" + ctx.agent + retryKey,
        preflightPublishKey: "preflight:" + ctx.input.id + ":" + ctx.agent + retryKey,
      });
    } catch (err) {
      if (failure) {
        // Preserve a visible review failure even if the original report could not be published.
        publishReviewFailure(ctx, publisher, failure);
      }
      throw err;
    }
    // If bundle validation failed, still record the review callback failure visibly.
    if (
      failure &&
      !result.ok &&
      result.code !== failure.code
    ) {
      publishReviewFailure(ctx, publisher, failure);
    }
    if (tracking) tracking.result = result;
    options.onResult?.(result, ctx);
  };
  reviewReportingHandlers.add(handler);
  return handler;
}

/** Read-only snapshot used by the pending queue to avoid republishing unchanged blocked reports. */
export function inspectPendingDeliverable(ctx: DeliverableContext): {
  signature: string;
  approved: boolean;
  terminated: boolean;
} {
  const deploy = ctx.deploy;
  const validation = deploy
    ? validateDeliverableBundle({
        workspaceDir: ctx.workspaceDir,
        maxFileBytes: deploy.maxBytes === undefined ? MAX_DELIVERABLE_FILE_BYTES : deploy.maxBytes,
        maxTotalBytes: deploy.maxTotalBytes === undefined ? DEFAULT_DEPLOY_MAX_TOTAL_BYTES : deploy.maxTotalBytes,
        allowedFiles: deploy.allowedFiles === undefined ? [] : deploy.allowedFiles,
      })
    : undefined;
  const content = validation
    ? validation.ok
      ? { hash: hashDeliverableFiles(validation.files), filteredFiles: validation.filteredFiles ?? [] }
      : { code: validation.code, reason: validation.reason }
    : { code: "NO_DEPLOY_CONFIG" };
  const failure = reviewFailures.get(ctx);
  const gate = validation?.ok
    ? evaluateVersionedReviewGate(ctx.reviews, hashDeliverableFiles(validation.files))
    : undefined;
  return {
    signature: JSON.stringify({
      content,
      reviews: ctx.reviews ?? null,
      failure: failure ?? null,
    }),
    approved: !failure && !!gate?.allowed,
    terminated: gate?.state === "terminated",
  };
}

export function isReviewCallbackError(failure: ReviewFailure | undefined): boolean {
  return failure?.code === "REVIEW_CALLBACK_ERROR" || failure?.code === "REVIEW_TIMEOUT";
}

/** Refuse to start a deploying CLI unless both required deployment hooks are injected. */
export function assertCliDeploymentInjection(
  deploy: unknown,
  options: {
    getDeliverableReviews?: DeliverableReviewsProvider;
    onDeliverable?: DeliverableHandler;
  },
): void {
  if (deploy === undefined) return;
  const missing: string[] = [];
  if (typeof options.getDeliverableReviews !== "function") missing.push("getDeliverableReviews（复核回调）");
  if (typeof options.onDeliverable !== "function") missing.push("onDeliverable（部署处理器）");
  if (missing.length) {
    throw new Error("exec-host 拒绝启动：已配置 deploy，但缺少 " + missing.join("、"));
  }
}
