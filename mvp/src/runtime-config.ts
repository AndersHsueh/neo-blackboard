import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Board } from "./board";
import { name } from "./contracts";
import { ContractError } from "./contracts-v2";
import { normalizeModelPolicy, type ModelPolicy } from "./policy";
import type { Filter, Input, TurnContext } from "./types";

/** Default periodic scan interval for G1/G2 dynamic employee registration (2 seconds). */
export const DEFAULT_AGENT_SCAN_MS = 2_000;

/** Hard upper bound when reading runtime config or policy JSON files (1 MiB). */
const MAX_CONFIG_BYTES = 1024 * 1024;

/** Phase-1 tool tiers defined by design §2 G4. Shell is intentionally excluded. */
export type RuntimeToolTier = "text" | "workspace";

export interface RuntimeSubscriptionSpec {
  /** Optional explicit rule name; defaults to a deterministic fixed name per role/topic/type. */
  name?: string;
  topic: string;
  type: string;
  from?: string;
}

export interface RuntimeRoleConfig {
  systemPrompt: string;
  subscriptions: RuntimeSubscriptionSpec[];
  toolTier: RuntimeToolTier;
  turnTimeoutMs?: number;
  mode?: "managed" | "resident";
}

export const DEFAULT_DEPLOY_MAX_TOTAL_BYTES = 1_048_576;
export const MAX_DEPLOY_MAX_TOTAL_BYTES = 16_777_216;

export interface RuntimeDeployConfig {
  dir: string;
  allowedFiles: string[];
  maxBytes: number;
  /**
   * Maximum total deployment size in bytes. Must be a positive integer, at most 16 MiB.
   * Defaults to 1 MiB. The per-file limit (maxBytes) must not exceed this total limit;
   * configuration validation and deployment both reject configurations that violate this.
   */
  maxTotalBytes?: number;
  checkUrl?: string;
  expectedText?: string;
}

/** Default timeout for the host's getDeliverableReviews callback: 5 seconds. */
export const DEFAULT_DELIVERABLE_REVIEWS_TIMEOUT_MS = 5_000;
export const DEFAULT_REVIEW_TIMEOUT_MS = DEFAULT_DELIVERABLE_REVIEWS_TIMEOUT_MS;

export interface RuntimeLimitsConfig {
  maxConcurrency?: number;
  workerIdleMs?: number;
  scanIntervalMs?: number;
}

export interface RuntimeReviewConfig {
  /** Timeout in milliseconds for getDeliverableReviews. Default: 5000 ms (5 seconds). */
  timeoutMs?: number;
  /**
   * Optional non-empty list of trusted reviewer agent identities, supplied by the deployment.
   * The exec-host CLI passes this list to createBoardDeliverableReviewsProvider().
   * When omitted, only the active reviewer appointment in the same project and organization is trusted.
   * When configured, only listed identities are trusted, replacing (not adding to) reviewer appointments.
   * Each entry must be a non-empty, trimmed identifier accepted by contracts.name(); duplicates are
   * removed while preserving the first occurrence. Empty arrays and other invalid values refuse startup.
   * A maker still cannot review its own deliverable, and reviews must match the current deliverable hash.
   * Listing a reviewer grants no board permissions to publish or read topics.
   */
  reviewers?: string[];
}

export interface RuntimeConfig {
  org: string;
  neoSource: string;
  settingsDir: string;
  policyFile: string;
  /** Parsed #12 fixed model policy loaded from policyFile. */
  policy: ModelPolicy;
  workspaceRoot: string;
  roles: Record<string, RuntimeRoleConfig>;
  deploy?: RuntimeDeployConfig;
  review?: RuntimeReviewConfig;
  manager?: string;
  limits?: RuntimeLimitsConfig;
}

/** Minimal actor interface satisfied by NeoActor and injectable by OB4 (G4 sandbox) or tests. */
export interface RuntimeActorLike {
  send(
    input: Input,
    signal: AbortSignal,
    context: TurnContext,
    prompt: string,
    listen?: Required<Filter>,
    explicitAdvisor?: boolean,
  ): Promise<string>;
  close(): Promise<void> | void;
}

/** Context passed to RuntimeActorFactory when ExecHost instantiates an employee worker. */
export interface RuntimeActorContext {
  board: Board;
  project: string;
  org: string;
  agent: string;
  role: string;
  roleConfig: RuntimeRoleConfig;
  actorRoot: string;
  actorDir: string;
  workspaceDir: string;
  runtimeConfig: RuntimeConfig;
}

/** Extension point for OB4 (G4 bwrap sandbox & workspace tools) and tests. */
export type RuntimeActorFactory = (ctx: RuntimeActorContext) => RuntimeActorLike;

/** Review conclusion for one deliverable. Injected by the host or OB4. */
export interface DeliverableReview {
  verdict: "pass" | "reject";
  reviewer: string;
  /** Review time in milliseconds since the Unix epoch. */
  at: number;
  /**
   * SHA-256 of the reviewed deliverable bundle (see hashDeliverableFiles).
   * The deployment handler requires this to match the current bundle.
   */
  deliverableHash?: string;
}

/** Context passed to DeliverableHandler after a worker produces a turn answer. */
export interface DeliverableContext {
  board: Board;
  project: string;
  org: string;
  agent: string;
  role: string;
  roleConfig: RuntimeRoleConfig;
  workspaceDir: string;
  input: Input;
  answer: string;
  deploy?: RuntimeDeployConfig;
  reviews?: DeliverableReview[];
}

/** Optional host-injected review provider for the current deliverable. */
export type DeliverableReviewsProvider = (
  context: Readonly<Omit<DeliverableContext, "reviews">>,
) => DeliverableReview[] | undefined | Promise<DeliverableReview[] | undefined>;

/** Extension point for OB4 (G4 deliverable validation & host deployment). */
export type DeliverableHandler = (ctx: DeliverableContext) => Promise<void> | void;

const ALLOWED_TOP_KEYS = new Set([
  "org",
  "neoSource",
  "settingsDir",
  "policyFile",
  "workspaceRoot",
  "roles",
  "deploy",
  "review",
  "manager",
  "limits",
]);

const ALLOWED_ROLE_KEYS = new Set([
  "systemPrompt",
  "subscriptions",
  "toolTier",
  "turnTimeoutMs",
  "mode",
]);

const ALLOWED_SUB_KEYS = new Set(["name", "topic", "type", "from"]);

const ALLOWED_DEPLOY_KEYS = new Set(["dir", "allowedFiles", "maxBytes", "maxTotalBytes", "checkUrl", "expectedText"]);

const ALLOWED_LIMIT_KEYS = new Set(["maxConcurrency", "workerIdleMs", "scanIntervalMs"]);

const FORBIDDEN_SECRET_KEYS = new Set([
  "apikey",
  "api_key",
  "secret",
  "secretkey",
  "secret_key",
  "token",
  "accesstoken",
  "access_token",
  "password",
  "passwd",
  "credentials",
  "privatekey",
  "private_key",
]);

const SAFE_FILENAME = /^[A-Za-z0-9._-]+$/;

function assertNoSecretKeys(value: unknown, path: string): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertNoSecretKeys(value[i], path + "[" + i + "]");
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_SECRET_KEYS.has(k.toLowerCase())) {
      throw new ContractError(
        "INVALID_CONTRACT",
        "runtime config must not contain secret field: " + path + "." + k,
      );
    }
    assertNoSecretKeys(v, path + "." + k);
  }
}

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  // Short prefixes must start a token so ordinary words such as "task-1" or "risk-free" stay valid.
  /(?<![A-Za-z0-9])sk-/,
  /ghp_/,
  /(?<![A-Za-z0-9])xai-/,
  /Bearer /,
  /password=/i,
  /AKIA/,
];

function looksLikeSecret(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some((p) => p.test(value));
}

function assertNoSecretValues(value: unknown, path: string): void {
  if (typeof value === "string") {
    if (looksLikeSecret(value)) {
      throw new ContractError(
        "INVALID_CONTRACT",
        "runtime config must not contain secret-like value in field: " + path,
      );
    }
    return;
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertNoSecretValues(value[i], path + "[" + i + "]");
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (looksLikeSecret(k)) {
      throw new ContractError(
        "INVALID_CONTRACT",
        "runtime config must not contain secret-like value in field: " + path + ".<redacted>",
      );
    }
    assertNoSecretValues(v, path + "." + k);
  }
}

/** Reject untrusted directories anywhere from / to the directory containing the runtime config. */
function assertSafeRuntimeConfigDirectories(filePath: string, label = "runtime config", baseDir = process.cwd()): void {
  const absolute = isAbsolute(filePath) ? filePath : baseDir + "/" + filePath;
  const parts = absolute.split("/").filter((p) => p.length > 0);
  // The last component is the config file itself; readBoundedRegularFile checks that it is a regular file.
  const dirParts = parts.slice(0, -1);
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;

  const check = (dir: string): void => {
    let st;
    try {
      st = lstatSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      throw new ContractError(
        "INVALID_CONTRACT",
        "cannot inspect " + label + " directory" + (code ? " (" + code + ")" : "") + ": " + dir,
      );
    }
    if (st.isSymbolicLink()) {
      throw new ContractError("INVALID_CONTRACT", label + " directory must not be a symlink: " + dir);
    }
    if (!st.isDirectory()) {
      throw new ContractError("INVALID_CONTRACT", label + " path component is not a directory: " + dir);
    }
    if ((st.mode & 0o002) !== 0) {
      throw new ContractError("INVALID_CONTRACT", label + " directory must not be world-writable: " + dir);
    }
    if (uid !== undefined && st.uid === uid) return;
    if (st.uid === 0 && (st.mode & 0o022) === 0) return;
    throw new ContractError(
      "INVALID_CONTRACT",
      label + " directory has an untrusted owner or permissions: " + dir,
    );
  };

  // Walk the supplied path before normalizing "..", so a symlinked component cannot be hidden by it.
  check("/");
  const walked: string[] = [];
  for (const part of dirParts) {
    if (part === ".") continue;
    if (part === "..") walked.pop();
    else walked.push(part);
    check("/" + walked.join("/"));
  }
}

function readBoundedRegularFile(
  filePath: string,
  allowedModes?: readonly number[],
  label = "file",
): string {
  const resolved = resolve(filePath);
  const st = lstatSync(resolved, { throwIfNoEntry: false });
  if (!st) {
    throw new ContractError("INVALID_CONTRACT", label + " does not exist: " + resolved);
  }
  if (!st.isFile()) {
    throw new ContractError("INVALID_CONTRACT", label + " must be a regular file: " + resolved);
  }
  let fd: number | undefined;
  try {
    fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new ContractError("INVALID_CONTRACT", label + " must be a regular file: " + resolved);
    }
    if (label === "runtime config") {
      if ((fst.mode & 0o7000) !== 0) {
        throw new ContractError(
          "INVALID_CONTRACT",
          "runtime config must not have setuid, setgid, or sticky bits: " + resolved,
        );
      }
      if (fst.nlink > 1) {
        throw new ContractError("INVALID_CONTRACT", "runtime config must not be a hard link: " + resolved);
      }
    }
    if (allowedModes && process.platform !== "win32") {
      const perm = fst.mode & 0o777;
      if (!allowedModes.includes(perm)) {
        const expected = allowedModes.map((m) => "0" + m.toString(8)).join(" or ");
        throw new ContractError(
          "INVALID_CONTRACT",
          label + " permissions must be " + expected + " (got 0" + perm.toString(8) + "): " + resolved,
        );
      }
    }
    if (fst.size > MAX_CONFIG_BYTES) {
      throw new ContractError("INVALID_CONTRACT", label + " exceeds size limit: " + resolved);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(Math.min(65536, Math.max(1024, fst.size + 1)));
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_CONFIG_BYTES) {
        throw new ContractError("INVALID_CONTRACT", label + " exceeds size limit: " + resolved);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total));
  } catch (err) {
    if (err instanceof ContractError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new ContractError(
      "INVALID_CONTRACT",
      "cannot read " + label + (code ? " (" + code + ")" : "") + ": " + resolved,
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new ContractError("INVALID_CONTRACT", "invalid runtime config " + field);
  }
  return value.trim();
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new ContractError("INVALID_CONTRACT", "invalid runtime config " + field);
  }
  return value;
}

function resolvePathField(value: unknown, field: string, baseDir: string): string {
  const raw = nonEmptyString(value, field);
  return isAbsolute(raw) ? resolve(raw) : resolve(baseDir, raw);
}

function normalizeSubscription(raw: unknown, field: string): RuntimeSubscriptionSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ContractError("INVALID_CONTRACT", "invalid runtime config " + field);
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_SUB_KEYS.has(k)) {
      throw new ContractError("INVALID_CONTRACT", "unknown field " + field + "." + k);
    }
  }
  const topic = name(nonEmptyString(obj.topic, field + ".topic"));
  const type = name(nonEmptyString(obj.type, field + ".type"));
  const sub: RuntimeSubscriptionSpec = { topic, type };
  if (obj.name !== undefined) sub.name = name(nonEmptyString(obj.name, field + ".name"));
  if (obj.from !== undefined) sub.from = name(nonEmptyString(obj.from, field + ".from"));
  return sub;
}

function normalizeRole(roleName: string, raw: unknown): RuntimeRoleConfig {
  name(roleName);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ContractError("INVALID_CONTRACT", "invalid runtime config roles." + roleName);
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_ROLE_KEYS.has(k)) {
      throw new ContractError("INVALID_CONTRACT", "unknown field roles." + roleName + "." + k);
    }
  }
  const systemPrompt = nonEmptyString(obj.systemPrompt, "roles." + roleName + ".systemPrompt");
  if (!Array.isArray(obj.subscriptions)) {
    throw new ContractError("INVALID_CONTRACT", "roles." + roleName + ".subscriptions must be an array");
  }
  const subscriptions = obj.subscriptions.map((s, i) =>
    normalizeSubscription(s, "roles." + roleName + ".subscriptions[" + i + "]"),
  );
  const toolTier = obj.toolTier;
  if (toolTier !== "text" && toolTier !== "workspace") {
    throw new ContractError(
      "INVALID_CONTRACT",
      "roles." + roleName + ".toolTier must be 'text' or 'workspace'",
    );
  }
  const role: RuntimeRoleConfig = { systemPrompt, subscriptions, toolTier };
  if (obj.turnTimeoutMs !== undefined) {
    role.turnTimeoutMs = positiveInt(obj.turnTimeoutMs, "roles." + roleName + ".turnTimeoutMs");
  }
  if (obj.mode !== undefined) {
    if (obj.mode !== "managed" && obj.mode !== "resident") {
      throw new ContractError(
        "INVALID_CONTRACT",
        "roles." + roleName + ".mode must be 'managed' or 'resident'",
      );
    }
    role.mode = obj.mode;
  }
  return role;
}

function normalizeDeploy(raw: unknown, baseDir: string): RuntimeDeployConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ContractError("INVALID_CONTRACT", "invalid runtime config deploy");
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_DEPLOY_KEYS.has(k)) {
      throw new ContractError("INVALID_CONTRACT", "unknown field deploy." + k);
    }
  }
  const dir = resolvePathField(obj.dir, "deploy.dir", baseDir);
  if (!Array.isArray(obj.allowedFiles) || obj.allowedFiles.length === 0) {
    throw new ContractError("INVALID_CONTRACT", "deploy.allowedFiles must be a non-empty array");
  }
  const allowedFiles = obj.allowedFiles.map((f, i) => {
    const fn = nonEmptyString(f, "deploy.allowedFiles[" + i + "]");
    if (!SAFE_FILENAME.test(fn) || fn === "." || fn === ".." || fn.includes("..")) {
      throw new ContractError("INVALID_CONTRACT", "invalid filename in deploy.allowedFiles: " + fn);
    }
    return fn;
  });
  const maxBytes = positiveInt(obj.maxBytes, "deploy.maxBytes");
  const maxTotalBytes = obj.maxTotalBytes === undefined ? DEFAULT_DEPLOY_MAX_TOTAL_BYTES : obj.maxTotalBytes;
  if (
    typeof maxTotalBytes !== "number" ||
    !Number.isSafeInteger(maxTotalBytes) ||
    maxTotalBytes < 1 ||
    maxTotalBytes > MAX_DEPLOY_MAX_TOTAL_BYTES
  ) {
    throw new ContractError(
      "INVALID_CONTRACT",
      "deploy.maxTotalBytes must be a positive integer no greater than 16777216",
    );
  }
  // A per-file limit larger than the whole bundle limit is an inconsistent configuration.
  if (maxBytes > maxTotalBytes) {
    throw new ContractError("INVALID_CONTRACT", "deploy.maxBytes must not exceed deploy.maxTotalBytes");
  }
  const deploy: RuntimeDeployConfig = { dir, allowedFiles, maxBytes, maxTotalBytes };
  if (obj.checkUrl !== undefined) {
    const u = nonEmptyString(obj.checkUrl, "deploy.checkUrl");
    let parsed: URL;
    try {
      parsed = new URL(u);
    } catch {
      throw new ContractError("INVALID_CONTRACT", "invalid deploy.checkUrl");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ContractError("INVALID_CONTRACT", "deploy.checkUrl must use http or https");
    }
    deploy.checkUrl = u;
  }
  if (obj.expectedText !== undefined) {
    deploy.expectedText = nonEmptyString(obj.expectedText, "deploy.expectedText");
  }
  return deploy;
}

function normalizeLimits(raw: unknown): RuntimeLimitsConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ContractError("INVALID_CONTRACT", "invalid runtime config limits");
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_LIMIT_KEYS.has(k)) {
      throw new ContractError("INVALID_CONTRACT", "unknown field limits." + k);
    }
  }
  const limits: RuntimeLimitsConfig = {};
  if (obj.maxConcurrency !== undefined) {
    limits.maxConcurrency = positiveInt(obj.maxConcurrency, "limits.maxConcurrency");
  }
  if (obj.workerIdleMs !== undefined) {
    limits.workerIdleMs = positiveInt(obj.workerIdleMs, "limits.workerIdleMs");
  }
  if (obj.scanIntervalMs !== undefined) {
    limits.scanIntervalMs = positiveInt(obj.scanIntervalMs, "limits.scanIntervalMs");
  }
  return limits;
}

export function reviewTimeoutMs(value: unknown): number {
  if (value === undefined) return DEFAULT_REVIEW_TIMEOUT_MS;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > 2_147_483_647
  ) {
    throw new ContractError(
      "INVALID_CONTRACT",
      "invalid runtime config review.timeoutMs",
    );
  }
  return value;
}

/** Validate and deduplicate an explicitly configured reviewer list. */
export function normalizeReviewers(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new ContractError(
      "INVALID_CONTRACT",
      "invalid runtime config review.reviewers: expected a non-empty array of agent identities",
    );
  }
  if (value.length === 0) {
    throw new ContractError(
      "INVALID_CONTRACT",
      "invalid runtime config review.reviewers: must not be empty; provide at least one agent identity or omit review.reviewers to use reviewer appointments",
    );
  }
  assertNoSecretValues(value, "runtimeConfig.review.reviewers");
  assertNoSecretKeys(value, "runtimeConfig.review.reviewers");
  const reviewers: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const reviewer: unknown = value[i];
    const invalid = () =>
      new ContractError(
        "INVALID_CONTRACT",
        "invalid runtime config review.reviewers[" + i +
          "]: expected a non-empty, trimmed agent identity (1-160 letters, numbers, or _ . : @ / -)",
      );
    if (typeof reviewer !== "string" || reviewer.length === 0 || reviewer !== reviewer.trim()) {
      throw invalid();
    }
    try {
      reviewers.push(name(reviewer));
    } catch {
      throw invalid();
    }
  }
  return [...new Set(reviewers)];
}

function normalizeReview(raw: unknown): RuntimeReviewConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ContractError("INVALID_CONTRACT", "invalid runtime config review");
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== "timeoutMs" && k !== "reviewers") {
      throw new ContractError("INVALID_CONTRACT", "unknown field review." + k);
    }
  }
  const result: RuntimeReviewConfig = {};
  if (obj.timeoutMs !== undefined) {
    const timeoutMs = positiveInt(obj.timeoutMs, "review.timeoutMs");
    if (timeoutMs > 2_147_483_647) {
      throw new ContractError("INVALID_CONTRACT", "invalid runtime config review.timeoutMs");
    }
    result.timeoutMs = timeoutMs;
  }
  if (obj.reviewers !== undefined) result.reviewers = normalizeReviewers(obj.reviewers);
  return result;
}

/** Validate that settingsDir/settings.json exists, is a regular file, and has mode 0600 on POSIX. */
export function validateRuntimeSettingsDir(settingsDir: string): string {
  const resolvedDir = resolve(settingsDir);
  const settingsPath = join(resolvedDir, "settings.json");
  const unnormalized = settingsDir + "/settings.json";
  assertSafeRuntimeConfigDirectories(unnormalized, "settingsDir");
  readBoundedRegularFile(settingsPath, [0o600], "settings.json");
  assertSafeRuntimeConfigDirectories(unnormalized, "settingsDir");
  return settingsPath;
}

/** Validate and normalize a runtime config object, loading policyFile from disk. */
export function normalizeRuntimeConfig(input: unknown, baseDir = process.cwd()): RuntimeConfig {
  assertNoSecretValues(input, "runtimeConfig");
  assertNoSecretKeys(input, "runtimeConfig");
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ContractError("INVALID_CONTRACT", "runtime config must be a JSON object");
  }
  const raw = input as Record<string, unknown>;
  for (const k of Object.keys(raw)) {
    if (!ALLOWED_TOP_KEYS.has(k)) {
      throw new ContractError("INVALID_CONTRACT", "unknown runtime config field: " + k);
    }
  }
  const org = name(nonEmptyString(raw.org, "org"));
  const neoSource = resolvePathField(raw.neoSource, "neoSource", baseDir);
  const settingsDir = resolvePathField(raw.settingsDir, "settingsDir", baseDir);
  const policyFile = resolvePathField(raw.policyFile, "policyFile", baseDir);
  const rawPolicyFile = (raw.policyFile as string).trim();
  assertSafeRuntimeConfigDirectories((raw.settingsDir as string).trim() + "/settings.json", "settingsDir", baseDir);
  const workspaceRoot = resolvePathField(raw.workspaceRoot, "workspaceRoot", baseDir);

  if (!raw.roles || typeof raw.roles !== "object" || Array.isArray(raw.roles)) {
    throw new ContractError("INVALID_CONTRACT", "runtime config roles must be an object");
  }
  const roleEntries = Object.entries(raw.roles as Record<string, unknown>);
  if (roleEntries.length === 0) {
    throw new ContractError("INVALID_CONTRACT", "runtime config roles must not be empty");
  }
  const roles: Record<string, RuntimeRoleConfig> = {};
  for (const [roleName, roleRaw] of roleEntries) {
    roles[roleName] = normalizeRole(roleName, roleRaw);
  }

  let policy: ModelPolicy;
  try {
    assertSafeRuntimeConfigDirectories(rawPolicyFile, "policyFile", baseDir);
    const policyText = readBoundedRegularFile(policyFile, undefined, "policyFile");
    assertSafeRuntimeConfigDirectories(rawPolicyFile, "policyFile", baseDir);
    let parsedPolicy: unknown;
    try {
      parsedPolicy = JSON.parse(policyText);
    } catch {
      throw new ContractError("INVALID_CONTRACT", "policyFile is not valid JSON");
    }
    assertNoSecretValues(parsedPolicy, "policyFile");
    policy = normalizeModelPolicy(parsedPolicy);
  } catch (err) {
    if (err instanceof ContractError) throw err;
    throw new ContractError(
      "INVALID_CONTRACT",
      "invalid policyFile: " + (err instanceof Error ? err.message : String(err)),
    );
  }

  const config: RuntimeConfig = {
    org,
    neoSource,
    settingsDir,
    policyFile,
    policy,
    workspaceRoot,
    roles,
  };
  if (raw.deploy !== undefined) config.deploy = normalizeDeploy(raw.deploy, baseDir);
  if (raw.manager !== undefined) config.manager = name(nonEmptyString(raw.manager, "manager"));
  if (raw.limits !== undefined) config.limits = normalizeLimits(raw.limits);
  if (raw.review !== undefined) config.review = normalizeReview(raw.review);
  return config;
}

/**
 * Load and validate --runtime-config FILE.
 * File must be a regular file (not symlink) with permissions 0600 or 0640 and must not contain secret keys.
 */
export function loadRuntimeConfig(filePath: string): RuntimeConfig {
  const resolved = resolve(filePath);
  assertSafeRuntimeConfigDirectories(filePath);
  const text = readBoundedRegularFile(resolved, [0o600, 0o640], "runtime config");
  assertSafeRuntimeConfigDirectories(filePath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ContractError("INVALID_CONTRACT", "runtime config is not valid JSON");
  }
  return normalizeRuntimeConfig(parsed, dirname(resolved));
}
