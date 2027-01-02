import { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  BOARD_EXTERNAL_AGENT_SCHEMA_VERSION,
  migrationCommand,
} from "./storage";
import { openReadOnlyDatabase } from "./sqlite-readonly";
import {
  containsReservedIdentityMarker,
  formatMemberDisplayName,
  validateHumanDisplayName,
} from "./member-labels";
import type { Board } from "./board";
import {
  fail,
  postCandidates,
  type WebPostMemoryLimits,
  type PostInput,
} from "./web-post";
import { readWebPostDb } from "./web-post-db";

export const IDENTITY_MIN_BOARD_SCHEMA_VERSION = BOARD_EXTERNAL_AGENT_SCHEMA_VERSION;
export const IDENTITY_SCHEMA_VERSION = 1;
export const MAX_AVATAR_BYTES = 256 * 1024;
export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type HumanRole = "admin" | "member";
export type HumanStatus = "active" | "disabled" | "deleted";
export type AvatarMimeType = "image/png" | "image/jpeg" | "image/webp";

export interface HumanMember {
  memberId: string;
  logtoSub: string;
  displayName: string;
  email: string | null;
  role: HumanRole;
  status: HumanStatus;
  avatarKind: "default" | "custom";
  avatarRef: string | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface SessionRecord {
  sessionId: string;
  memberId: string;
  csrfToken: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface NewProjectRecord {
  id: string;
  projectNumber: string;
  topic: string;
  createdAt: number;
  createdBy: string;
  factId: string | null;
  deliveryKey: string;
}

export interface IdentityAuditEntry {
  id: number;
  at: number;
  actorId: string | null;
  action: string;
  target: string | null;
  detail: string;
}

export type IdentityErrorCode =
  | "SCHEMA_UPGRADE_REQUIRED"
  | "BOARD_NOT_FOUND"
  | "UNAUTHENTICATED"
  | "MEMBER_DISABLED"
  | "FORBIDDEN"
  | "INVALID_DISPLAY_NAME"
  | "INVALID_AVATAR"
  | "AVATAR_TOO_LARGE"
  | "INVALID_PROJECT"
  | "PROJECT_NUMBER_CONFLICT"
  | "LAST_ADMIN_PROTECTED"
  | "SELF_ACTION_FORBIDDEN"
  | "NOT_FOUND";

export class IdentityError extends Error {
  constructor(
    public readonly code: IdentityErrorCode,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(code + ": " + message);
    this.name = "IdentityError";
  }
}

export function identityStorePath(boardPath: string): string {
  return join(dirname(resolve(boardPath)), "identity.sqlite");
}

/**
 * Verify a board.sqlite meets the minimum schema version without creating or modifying any file.
 */
export function checkBoardSchemaForIdentity(boardPath: string): number {
  const full = resolve(boardPath);
  if (!existsSync(full)) {
    throw new IdentityError("BOARD_NOT_FOUND", "白板数据库不存在: " + full);
  }
  if (lstatSync(full).isSymbolicLink()) {
    throw new IdentityError("BOARD_NOT_FOUND", "拒绝读取符号链接白板数据库");
  }
  const db = openReadOnlyDatabase(full);
  try {
    db.exec("PRAGMA query_only=ON;PRAGMA busy_timeout=300");
    const row = db.query("PRAGMA user_version").get() as { user_version: number } | null;
    const version = row?.user_version ?? 0;
    if (version < IDENTITY_MIN_BOARD_SCHEMA_VERSION) {
      throw new IdentityError(
        "SCHEMA_UPGRADE_REQUIRED",
        "身份功能需要白板 schema v" +
          IDENTITY_MIN_BOARD_SCHEMA_VERSION +
          "（当前 v" +
          version +
          "）；请先显式迁移：" +
          migrationCommand(full),
      );
    }
    return version;
  } finally {
    db.close();
  }
}

/**
 * Sniff image type strictly by file magic bytes. Never trusts extension or Content-Type.
 * Accepts ONLY PNG, JPEG, WebP. Explicitly rejects SVG and everything else.
 */
export function sniffAvatarMimeType(bytes: Uint8Array): AvatarMimeType | null {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function validateAvatarBytes(bytes: Uint8Array): AvatarMimeType {
  if (!bytes || bytes.byteLength === 0) {
    throw new IdentityError("INVALID_AVATAR", "头像文件为空");
  }
  if (bytes.byteLength > MAX_AVATAR_BYTES) {
    throw new IdentityError("AVATAR_TOO_LARGE", "头像大小不能超过 256 KB");
  }
  const mime = sniffAvatarMimeType(bytes);
  if (!mime) {
    throw new IdentityError("INVALID_AVATAR", "仅支持 PNG、JPEG、WebP 格式图片，不接受 SVG 或其他格式");
  }
  return mime;
}

const SAFE_ICON_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(webp|png|jpe?g)$/i;

export function listDefaultAvatars(botIconsDir: string): { id: string; url: string }[] {
  if (!existsSync(botIconsDir)) return [];
  const entries = readdirSync(botIconsDir)
    .filter((name) => !name.startsWith(".") && SAFE_ICON_NAME_RE.test(name))
    .filter((name) => {
      try {
        const st = lstatSync(join(botIconsDir, name));
        return st.isFile() && !st.isSymbolicLink();
      } catch {
        return false;
      }
    })
    .sort();
  return entries.map((id) => ({ id, url: "/api/avatars/defaults/" + encodeURIComponent(id) }));
}

export function pickDefaultAvatarForMember(
  memberId: string,
  defaults: readonly { id: string; url: string }[],
): { id: string; url: string } | null {
  if (!defaults.length) return null;
  const digest = createHash("sha256").update(memberId).digest();
  const num = digest.readUInt32BE(0);
  return defaults[num % defaults.length];
}

// --- #新项目# unified validation (Web, CLI, API) ---

const PROJECT_NUMBER_RE = /^P\d{4,}$/;
export const NEW_PROJECT_TAG = "#新项目#";
const PROJECT_NUMBER_TAG = "#项目编号:";

export interface ValidatedNewProjectInput {
  topic: string;
  projectNumber: string;
}

const NEW_PROJECT_FILLERS = new Set([0x115f, 0x1160, 0x3164, 0xffa0]);

/** Named HTML entities that can spell # or : (plus amp, so double encoding is decoded too). */
const NAMED_ENTITIES: Record<string, string> = {
  num: "#",
  colon: ":",
  Tab: "\t",
  NewLine: "\n",
  nbsp: "\u00a0",
  amp: "&",
};

export function decodeHtmlEntitiesOnce(text: string): string {
  return text.replace(
    /&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});?/g,
    (m, body: string) => {
      if (body[0] === "#") {
        const hex = body[1] === "x" || body[1] === "X";
        const cp = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return m;
        return String.fromCodePoint(cp);
      }
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : m;
    },
  );
}

/** Decode numeric and named entities; repeat so double-encoded forms (&amp;#35;) are decoded too. */
function decodeHtmlEntities(text: string): string {
  let cur = text;
  for (let i = 0; i < 3; i++) {
    const next = decodeHtmlEntitiesOnce(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function mapLookalikes(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (HASH_LOOKALIKES.has(cp)) out += "#";
    else if (COLON_LOOKALIKES.has(cp)) out += ":";
    else out += ch;
  }
  return out;
}

const HASH_LOOKALIKES = new Set([0x266f, 0x22d5, 0xfe5f]);
const COLON_LOOKALIKES = new Set([0x2236, 0xa789, 0xfe30, 0x02d0, 0xfe55]);
/** Traditional -> simplified, only the characters used by the #新项目# markers. */
const TRAD_TO_SIMP: Record<string, string> = {
  項: "项",
  編: "编",
  號: "号",
  採: "采",
  購: "购",
  專: "专",
  數: "数",
};
const IGNORABLE_RE = /[\p{Default_Ignorable_Code_Point}\p{M}\p{Cf}]/u;
/** Whitespace removed between two '#': \s plus blank-looking characters. */
const INNER_SPACE_RE = /[\s\u2800\u{1d159}\u{13441}\u{13442}\u115f\u1160\u3164\uffa0]/u;

/**
 * Shared normalization for #新项目# detection and validation (topic, type, summary, projectNumber):
 * 1. decode HTML entities (numeric and named), then drop Markdown backslash escapes (\X -> X);
 * 2. NFKC (full-width ＃ ： become ASCII);
 * 3. drop \p{Default_Ignorable_Code_Point}, \p{M}, \p{Cf} and Hangul fillers;
 * 4. map look-alike # and : characters;
 * 5. drop whitespace inside each #...# span and between adjacent #...# spans;
 * 6. traditional -> simplified for 項編號採購專數.
 */
export function normalizeNewProjectText(text: string): string {
  let s = decodeHtmlEntities(text);
  s = s.replace(/\\([\p{P}\p{S}])/gu, "$1");
  // Look-alikes are mapped before NFKC as well: NFKC turns U+FE30 into "..", which would lose the colon.
  s = mapLookalikes(s).normalize("NFKC");
  let mapped = "";
  for (const ch of mapLookalikes(s)) {
    const cp = ch.codePointAt(0)!;
    if (IGNORABLE_RE.test(ch) || NEW_PROJECT_FILLERS.has(cp)) continue;
    mapped += ch;
  }
  const dropInner = (inner: string) => [...inner].filter((c) => !INNER_SPACE_RE.test(c)).join("");
  mapped = mapped
    .replace(/#([^#]*)#/gu, (_m, inner: string) => "#" + dropInner(inner) + "#")
    .replace(/#\s+(?=#)/gu, "#");
  let out = "";
  for (const ch of mapped) out += TRAD_TO_SIMP[ch] ?? ch;
  return out;
}

/** Normalized and case-folded form, used for topic and type. */
export function normalizeNewProjectField(text: string): string {
  return normalizeNewProjectText(text).toLowerCase();
}

/**
 * Raw project number may only be P/p/Ｐ/ｐ followed by ASCII or full-width digits.
 * Returns the canonical form: upper-case P, leading zeros stripped, padded to 4 digits.
 * Returns null when the raw input is not allowed.
 */
export function canonicalProjectNumber(text: string): string | null {
  if (typeof text !== "string") return null;
  const raw = text.trim();
  const m = /^[PpＰｐ]([0-9０-９]+)$/u.exec(raw);
  if (!m) return null;
  const digits = m[1].replace(/[０-９]/gu, (d) => String(d.charCodeAt(0) - 0xff10));
  if (digits.length < 4) return null;
  const stripped = digits.replace(/^0+/, "");
  return "P" + stripped.padStart(4, "0");
}

function hasForbiddenTopicChar(text: string): boolean {
  const decoded = decodeHtmlEntities(text).replace(/\\([\p{P}\p{S}])/gu, "$1");
  for (const source of [text, decoded, decoded.normalize("NFKC"), normalizeNewProjectText(text)]) {
    for (const ch of source) {
      const cp = ch.codePointAt(0)!;
      if (ch === "#" || ch === ":" || /\p{Cc}/u.test(ch) || IGNORABLE_RE.test(ch) || NEW_PROJECT_FILLERS.has(cp))
        return true;
      if (HASH_LOOKALIKES.has(cp) || COLON_LOOKALIKES.has(cp)) return true;
    }
  }
  return false;
}

export function validateNewProjectInput(input: {
  topic?: unknown;
  projectNumber?: unknown;
}): ValidatedNewProjectInput {
  const missingTopic =
    typeof input.topic !== "string" || normalizeNewProjectText(input.topic).trim().length === 0;
  const missingNumber =
    typeof input.projectNumber !== "string" || input.projectNumber.trim().length === 0;

  if (missingTopic && missingNumber) {
    throw new IdentityError("INVALID_PROJECT", "缺少项目主题和项目编号");
  }
  if (missingTopic) {
    throw new IdentityError("INVALID_PROJECT", "缺少项目主题");
  }
  if (missingNumber) {
    throw new IdentityError("INVALID_PROJECT", "缺少项目编号");
  }

  const rawTopic = input.topic as string;
  if (hasForbiddenTopicChar(rawTopic)) {
    throw new IdentityError("INVALID_PROJECT", "项目主题不能包含 #、:、控制字符或格式字符");
  }
  const topic = rawTopic.normalize("NFKC").trim();
  const topicLen = [...topic].length;
  if (topicLen < 1 || topicLen > 40) {
    throw new IdentityError("INVALID_PROJECT", "项目主题长度须为 1–40 个字符");
  }

  const projectNumber = canonicalProjectNumber(input.projectNumber as string);
  if (projectNumber === null || !PROJECT_NUMBER_RE.test(projectNumber)) {
    throw new IdentityError(
      "INVALID_PROJECT",
      "项目编号格式须为 P 加至少 4 位数字（仅 ASCII 或全角数字，例如 P0001）",
    );
  }

  return { topic, projectNumber };
}

export function formatNewProjectSummary(topic: string, projectNumber: string): string {
  return NEW_PROJECT_TAG + " #" + topic + "# #项目编号:" + projectNumber + "#";
}

/**
 * Agent-side guard. After normalization, any occurrence of the #新项目# marker or the
 * #项目编号: marker in topic, type or summary is treated as a new-project declaration,
 * whether or not it parses completely. topic/type naming a new project (case-insensitive) also match.
 * Plain text 「新项目」 without # and 【新项目】 are not declarations.
 */
export function isNewProjectPayload(
  topic: string | undefined,
  type: string | undefined,
  summary: string | undefined,
): boolean {
  if (typeof topic === "string") {
    const t = normalizeNewProjectField(topic);
    if (t === "new-project" || t === "project.new" || t.includes(NEW_PROJECT_TAG) || t.includes(PROJECT_NUMBER_TAG))
      return true;
  }
  if (typeof type === "string") {
    const t = normalizeNewProjectField(type);
    if (t === "new-project" || t === "project.new" || t.includes(NEW_PROJECT_TAG) || t.includes(PROJECT_NUMBER_TAG))
      return true;
  }
  if (typeof summary === "string") {
    const t = normalizeNewProjectText(summary);
    if (t.includes(NEW_PROJECT_TAG) || t.includes(PROJECT_NUMBER_TAG)) return true;
  }
  return false;
}

/**
 * Same pipeline as normalizeNewProjectText but WITHOUT NFKC, so compatibility digits
 * (superscripts, circled numbers, ...) stay as written and the raw-number rule can reject them.
 * Full-width ＃ and ： are mapped explicitly because only NFKC would fold them.
 */
function normalizeNewProjectTextNoNfkc(text: string): string {
  let s = decodeHtmlEntities(text).replace(/\\([\p{P}\p{S}])/gu, "$1");
  s = s.replace(/＃/g, "#").replace(/：/g, ":");
  let mapped = "";
  for (const ch of mapLookalikes(s)) {
    const cp = ch.codePointAt(0)!;
    if (IGNORABLE_RE.test(ch) || NEW_PROJECT_FILLERS.has(cp)) continue;
    mapped += ch;
  }
  const dropInner = (inner: string) => [...inner].filter((c) => !INNER_SPACE_RE.test(c)).join("");
  mapped = mapped
    .replace(/#([^#]*)#/gu, (_m, inner: string) => "#" + dropInner(inner) + "#")
    .replace(/#\s+(?=#)/gu, "#");
  let out = "";
  for (const ch of mapped) out += TRAD_TO_SIMP[ch] ?? ch;
  return out;
}

export function parseNewProjectText(text: string): ValidatedNewProjectInput {
  if (typeof text !== "string") {
    throw new IdentityError("INVALID_PROJECT", "缺少 #新项目# 标记");
  }
  const normalized = normalizeNewProjectText(text);
  if (!normalized.includes(NEW_PROJECT_TAG)) {
    throw new IdentityError("INVALID_PROJECT", "缺少 #新项目# 标记");
  }
  const numMatch = /#项目编号:([^#]*)#/u.exec(normalized);
  // Validate the number as written (before NFKC) so superscript digits are rejected.
  const rawNumMatch = /#项目编号:([^#]*)#/u.exec(normalizeNewProjectTextNoNfkc(text));
  const projectNumber = rawNumMatch ? rawNumMatch[1] : numMatch?.[1];
  const rest = normalized.replace(NEW_PROJECT_TAG, "").replace(/#项目编号:[^#]*#/u, "");
  const topicMatch = /#([^#]+)#/u.exec(rest);
  const topic = topicMatch?.[1];
  return validateNewProjectInput({ topic, projectNumber });
}

// Module-private unforgeable Symbol(). Never exported and never registered in Symbol.for.
const NEW_PROJECT_PROOF = Symbol("neo.blackboard.newProjectProof");

export function isValidNewProjectProof(proof: unknown): boolean {
  return proof === NEW_PROJECT_PROOF;
}

// Separate capability for human web posts. Cannot be used to create projects.
const WEB_POST_PROOF = Symbol("neo.blackboard.webPostProof");

export function isValidWebPostProof(proof: unknown): boolean {
  return proof === WEB_POST_PROOF;
}

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function sanitizeInitialDisplayName(rawName: string | null | undefined, email: string | null | undefined): string {
  const candidates = [rawName, email ? email.split("@")[0] : null, "成员"];
  for (const c of candidates) {
    if (!c || typeof c !== "string") continue;
    let cleaned = c
      .normalize("NFKC")
      .replace(/[\p{Cc}\p{Cf}]/gu, "")
      .replace(/\(ext\)|\(人类\)|（ext）|（人类）/gi, "")
      .trim();
    cleaned = [...cleaned].slice(0, 40).join("").trim();
    if (cleaned && !containsReservedIdentityMarker(cleaned)) {
      try {
        return validateHumanDisplayName(cleaned);
      } catch {
        /* try next */
      }
    }
  }
  return "成员";
}

const IDENTITY_DDL = `
  CREATE TABLE IF NOT EXISTS human_members (
    member_id TEXT PRIMARY KEY,
    logto_sub TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    email TEXT,
    role TEXT NOT NULL CHECK(role IN ('admin','member')),
    status TEXT NOT NULL CHECK(status IN ('active','disabled','deleted')),
    avatar_kind TEXT NOT NULL DEFAULT 'default' CHECK(avatar_kind IN ('default','custom')),
    avatar_ref TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS member_project_grants (
    member_id TEXT NOT NULL REFERENCES human_members(member_id),
    project_id TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    granted_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, project_id)
  );
  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES human_members(member_id),
    csrf_token TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_member ON sessions(member_id);
  CREATE TABLE IF NOT EXISTS custom_avatars (
    id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES human_members(member_id),
    mime_type TEXT NOT NULL CHECK(mime_type IN ('image/png','image/jpeg','image/webp')),
    data BLOB NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS new_projects (
    project_number TEXT PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    topic TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    fact_id TEXT,
    delivery_key TEXT NOT NULL UNIQUE
  );
  CREATE TABLE IF NOT EXISTS identity_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    actor_id TEXT,
    action TEXT NOT NULL,
    target TEXT,
    detail TEXT NOT NULL
  );
`;

interface HumanMemberRow {
  member_id: string;
  logto_sub: string;
  display_name: string;
  email: string | null;
  role: HumanRole;
  status: HumanStatus;
  avatar_kind: "default" | "custom";
  avatar_ref: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

function toHumanMember(row: HumanMemberRow): HumanMember {
  return {
    memberId: row.member_id,
    logtoSub: row.logto_sub,
    displayName: row.display_name,
    email: row.email,
    role: row.role,
    status: row.status,
    avatarKind: row.avatar_kind,
    avatarRef: row.avatar_ref,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

export interface OpenIdentityOptions {
  /** One or more board.sqlite paths to verify schema >= v11 before creating identity.sqlite. */
  boardPath?: string;
  boardPaths?: string[];
  adminSubs?: string[];
  adminEmails?: string[];
  now?: () => number;
}

export class IdentityStore {
  private readonly db: Database;
  private readonly adminSubs: Set<string>;
  private readonly adminEmails: Set<string>;
  private readonly nowFn: () => number;
  public readonly path: string;

  private constructor(
    db: Database,
    path: string,
    adminSubs: Set<string>,
    adminEmails: Set<string>,
    nowFn: () => number,
  ) {
    this.db = db;
    this.path = path;
    this.adminSubs = adminSubs;
    this.adminEmails = adminEmails;
    this.nowFn = nowFn;
  }

  /**
   * Open or initialize identity.sqlite.
   * Refuses to enable and DOES NOT create identity.sqlite if board schema < v11.
   */
  static open(identityPath: string, opts: OpenIdentityOptions): IdentityStore {
    const paths = opts.boardPaths ?? (opts.boardPath ? [opts.boardPath] : []);
    if (!paths.length) {
      throw new IdentityError("BOARD_NOT_FOUND", "启用身份库前必须提供至少一个白板数据库路径以校验 schema 版本");
    }
    for (const bp of paths) {
      checkBoardSchemaForIdentity(bp);
    }

    const fullPath = identityPath === ":memory:" ? ":memory:" : resolve(identityPath);
    if (fullPath !== ":memory:") {
      mkdirSync(dirname(fullPath), { recursive: true });
    }
    const db = new Database(fullPath);
    db.exec("PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON;PRAGMA busy_timeout=5000;");
    const current = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (current === 0) {
      db.exec(IDENTITY_DDL);
      db.exec("PRAGMA user_version=" + IDENTITY_SCHEMA_VERSION);
    } else if (current !== IDENTITY_SCHEMA_VERSION) {
      db.close();
      throw new IdentityError(
        "SCHEMA_UPGRADE_REQUIRED",
        "identity.sqlite schema 版本不匹配（期望 v" + IDENTITY_SCHEMA_VERSION + "，实际 v" + current + "）",
      );
    }
    return new IdentityStore(
      db,
      fullPath,
      new Set((opts.adminSubs ?? []).map((s) => s.trim()).filter(Boolean)),
      new Set((opts.adminEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean)),
      opts.now ?? (() => Date.now()),
    );
  }

  close() {
    this.db.close();
  }

  private recordAudit(actorId: string | null, action: string, target: string | null, detail: Record<string, unknown>) {
    this.db
      .query(
        "INSERT INTO identity_audit(at, actor_id, action, target, detail) VALUES (?,?,?,?,?)",
      )
      .run(this.nowFn(), actorId, action, target, JSON.stringify(detail));
  }

  auditLog(limit = 100): IdentityAuditEntry[] {
    return (
      this.db
        .query("SELECT id, at, actor_id, action, target, detail FROM identity_audit ORDER BY id DESC LIMIT ?")
        .all(limit) as {
        id: number;
        at: number;
        actor_id: string | null;
        action: string;
        target: string | null;
        detail: string;
      }[]
    ).map((r) => ({
      id: r.id,
      at: r.at,
      actorId: r.actor_id,
      action: r.action,
      target: r.target,
      detail: r.detail,
    }));
  }

  getMemberById(memberId: string): HumanMember | null {
    const row = this.db
      .query("SELECT * FROM human_members WHERE member_id=?")
      .get(memberId) as HumanMemberRow | null;
    return row ? toHumanMember(row) : null;
  }

  getMemberBySub(sub: string): HumanMember | null {
    const row = this.db
      .query("SELECT * FROM human_members WHERE logto_sub=?")
      .get(sub) as HumanMemberRow | null;
    return row ? toHumanMember(row) : null;
  }

  listActiveMembers(): HumanMember[] {
    return (
      this.db
        .query("SELECT * FROM human_members WHERE status='active' ORDER BY created_at ASC")
        .all() as HumanMemberRow[]
    ).map(toHumanMember);
  }

  /**
   * Bind or update a human member strictly from verified OIDC claims (sub).
   */
  upsertFromOidc(claims: { sub: string; email: string | null; name: string | null }): HumanMember {
    const now = this.nowFn();
    const existing = this.getMemberBySub(claims.sub);
    if (existing) {
      if (existing.status !== "active") {
        this.recordAudit(existing.memberId, "auth.login_rejected", existing.memberId, {
          status: existing.status,
        });
        throw new IdentityError("MEMBER_DISABLED", "账号已停用或已删除");
      }
      // Email is read-only from Logto; displayName is preserved as edited on blackboard.
      if (existing.email !== claims.email) {
        this.db
          .query("UPDATE human_members SET email=?, updated_at=? WHERE member_id=?")
          .run(claims.email, now, existing.memberId);
      }
      this.recordAudit(existing.memberId, "auth.login", existing.memberId, {
        role: existing.role,
      });
      return this.getMemberById(existing.memberId)!;
    }

    const isInitialAdmin =
      this.adminSubs.has(claims.sub) ||
      (claims.email !== null && this.adminEmails.has(claims.email.toLowerCase()));
    const role: HumanRole = isInitialAdmin ? "admin" : "member";
    const memberId = "human-" + randomUUID().slice(0, 12);
    const displayName = sanitizeInitialDisplayName(claims.name, claims.email);

    this.db
      .query(
        `INSERT INTO human_members(
          member_id, logto_sub, display_name, email, role, status,
          avatar_kind, avatar_ref, created_at, updated_at, deleted_at
        ) VALUES (?,?,?,?,?,'active','default',NULL,?,?,NULL)`,
      )
      .run(memberId, claims.sub, displayName, claims.email, role, now, now);

    this.recordAudit(memberId, "member.registered", memberId, { role });
    return this.getMemberById(memberId)!;
  }

  updateDisplayName(memberId: string, rawDisplayName: unknown): HumanMember {
    const member = this.getMemberById(memberId);
    if (!member || member.status !== "active") {
      throw new IdentityError("MEMBER_DISABLED", "账号不可用");
    }
    let validated: string;
    try {
      validated = validateHumanDisplayName(rawDisplayName);
    } catch (err) {
      throw new IdentityError(
        "INVALID_DISPLAY_NAME",
        err instanceof Error ? err.message.replace(/^INVALID_CONTRACT:\s*/, "") : "显示名格式无效",
      );
    }
    const now = this.nowFn();
    this.db
      .query("UPDATE human_members SET display_name=?, updated_at=? WHERE member_id=?")
      .run(validated, now, memberId);
    this.recordAudit(memberId, "member.display_name_updated", memberId, {
      displayName: validated,
    });
    return this.getMemberById(memberId)!;
  }

  private activeAdminCount(): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM human_members WHERE role='admin' AND status='active'")
      .get() as { n: number };
    return row.n;
  }

  setRole(actorId: string, targetMemberId: string, newRole: HumanRole): HumanMember {
    if (actorId === targetMemberId && newRole !== "admin") {
      throw new IdentityError("SELF_ACTION_FORBIDDEN", "管理员不能降级自己");
    }
    const target = this.getMemberById(targetMemberId);
    if (!target || target.status === "deleted") {
      throw new IdentityError("NOT_FOUND", "成员不存在");
    }
    if (target.role === "admin" && newRole !== "admin" && target.status === "active" && this.activeAdminCount() <= 1) {
      throw new IdentityError("LAST_ADMIN_PROTECTED", "不能降级最后一个管理员");
    }
    const now = this.nowFn();
    this.db
      .query("UPDATE human_members SET role=?, updated_at=? WHERE member_id=?")
      .run(newRole, now, targetMemberId);
    this.recordAudit(actorId, "member.role_changed", targetMemberId, {
      from: target.role,
      to: newRole,
    });
    return this.getMemberById(targetMemberId)!;
  }

  disableMember(actorId: string, targetMemberId: string): HumanMember {
    if (actorId === targetMemberId) {
      throw new IdentityError("SELF_ACTION_FORBIDDEN", "管理员不能停用或冻结自己");
    }
    const target = this.getMemberById(targetMemberId);
    if (!target || target.status === "deleted") {
      throw new IdentityError("NOT_FOUND", "成员不存在");
    }
    if (target.role === "admin" && target.status === "active" && this.activeAdminCount() <= 1) {
      throw new IdentityError("LAST_ADMIN_PROTECTED", "不能停用或冻结最后一个管理员");
    }
    const now = this.nowFn();
    this.db.transaction(() => {
      this.db
        .query("UPDATE human_members SET status='disabled', updated_at=? WHERE member_id=?")
        .run(now, targetMemberId);
      this.db
        .query("UPDATE sessions SET revoked_at=? WHERE member_id=? AND revoked_at IS NULL")
        .run(now, targetMemberId);
      this.recordAudit(actorId, "member.disabled", targetMemberId, {});
    })();
    return this.getMemberById(targetMemberId)!;
  }

  enableMember(actorId: string, targetMemberId: string): HumanMember {
    const target = this.getMemberById(targetMemberId);
    if (!target || target.status === "deleted") {
      throw new IdentityError("NOT_FOUND", "成员不存在或已删除");
    }
    const now = this.nowFn();
    this.db
      .query("UPDATE human_members SET status='active', updated_at=? WHERE member_id=?")
      .run(now, targetMemberId);
    this.recordAudit(actorId, "member.enabled", targetMemberId, {});
    return this.getMemberById(targetMemberId)!;
  }

  /** Soft-delete: member cannot login, sessions revoked, project grants removed, record & audit preserved. */
  softDeleteMember(actorId: string, targetMemberId: string): HumanMember {
    if (actorId === targetMemberId) {
      throw new IdentityError("SELF_ACTION_FORBIDDEN", "管理员不能删除自己");
    }
    const target = this.getMemberById(targetMemberId);
    if (!target) {
      throw new IdentityError("NOT_FOUND", "成员不存在");
    }
    if (target.role === "admin" && target.status === "active" && this.activeAdminCount() <= 1) {
      throw new IdentityError("LAST_ADMIN_PROTECTED", "不能删除最后一个管理员");
    }
    const now = this.nowFn();
    this.db.transaction(() => {
      this.db
        .query("UPDATE human_members SET status='deleted', deleted_at=?, updated_at=? WHERE member_id=?")
        .run(now, now, targetMemberId);
      this.db
        .query("UPDATE sessions SET revoked_at=? WHERE member_id=? AND revoked_at IS NULL")
        .run(now, targetMemberId);
      this.db.query("DELETE FROM member_project_grants WHERE member_id=?").run(targetMemberId);
      this.recordAudit(actorId, "member.deleted", targetMemberId, {});
    })();
    return this.getMemberById(targetMemberId)!;
  }

  // --- Project Grants ---

  grantProject(actorId: string, memberId: string, projectId: string) {
    const member = this.getMemberById(memberId);
    if (!member || member.status === "deleted") {
      throw new IdentityError("NOT_FOUND", "成员不存在");
    }
    const now = this.nowFn();
    this.db
      .query(
        "INSERT OR REPLACE INTO member_project_grants(member_id, project_id, granted_by, granted_at) VALUES (?,?,?,?)",
      )
      .run(memberId, projectId, actorId, now);
    this.recordAudit(actorId, "project.granted", memberId, { projectId });
  }

  revokeProject(actorId: string, memberId: string, projectId: string) {
    this.db
      .query("DELETE FROM member_project_grants WHERE member_id=? AND project_id=?")
      .run(memberId, projectId);
    this.recordAudit(actorId, "project.revoked", memberId, { projectId });
  }

  listGrantedProjectIds(memberId: string): string[] {
    return (
      this.db
        .query("SELECT project_id FROM member_project_grants WHERE member_id=? ORDER BY project_id")
        .all(memberId) as { project_id: string }[]
    ).map((r) => r.project_id);
  }

  listHumanMembersForProject(projectId: string, projectName?: string): HumanMember[] {
    const ids = projectName && projectName !== projectId ? [projectId, projectName] : [projectId];
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT DISTINCT hm.* FROM human_members hm
         LEFT JOIN member_project_grants mpg ON mpg.member_id = hm.member_id
         WHERE hm.status = 'active'
           AND (hm.role = 'admin' OR mpg.project_id IN (${placeholders}))
         ORDER BY hm.created_at ASC`,
      )
      .all(...ids) as HumanMemberRow[];
    return rows.map(toHumanMember);
  }

  // --- Sessions ---

  createSession(
    memberId: string,
    ttlMs = DEFAULT_SESSION_TTL_MS,
  ): { rawToken: string; session: SessionRecord } {
    const member = this.getMemberById(memberId);
    if (!member || member.status !== "active") {
      throw new IdentityError("MEMBER_DISABLED", "账号不可用");
    }
    const rawToken = randomBytes(32).toString("base64url");
    const sessionId = hashToken(rawToken);
    const csrfToken = randomBytes(32).toString("base64url");
    const now = this.nowFn();
    const expiresAt = now + ttlMs;
    this.db
      .query(
        "INSERT INTO sessions(session_id, member_id, csrf_token, created_at, expires_at, revoked_at) VALUES (?,?,?,?,?,NULL)",
      )
      .run(sessionId, memberId, csrfToken, now, expiresAt);
    return {
      rawToken,
      session: { sessionId, memberId, csrfToken, createdAt: now, expiresAt, revokedAt: null },
    };
  }

  validateSession(
    rawToken: string | null | undefined,
  ):
    | { ok: true; session: SessionRecord; member: HumanMember }
    | { ok: false; code: "UNAUTHENTICATED" | "MEMBER_DISABLED" } {
    if (!rawToken || typeof rawToken !== "string") {
      return { ok: false, code: "UNAUTHENTICATED" };
    }
    const sessionId = hashToken(rawToken);
    const row = this.db
      .query("SELECT * FROM sessions WHERE session_id=?")
      .get(sessionId) as {
      session_id: string;
      member_id: string;
      csrf_token: string;
      created_at: number;
      expires_at: number;
      revoked_at: number | null;
    } | null;
    if (!row) return { ok: false, code: "UNAUTHENTICATED" };
    const member = this.getMemberById(row.member_id);
    if (!member) return { ok: false, code: "UNAUTHENTICATED" };
    // Check member status even if session was revoked due to disable/delete so frontend gets MEMBER_DISABLED!
    if (member.status === "disabled" || member.status === "deleted") {
      return { ok: false, code: "MEMBER_DISABLED" };
    }
    if (row.revoked_at !== null || row.expires_at <= this.nowFn()) {
      return { ok: false, code: "UNAUTHENTICATED" };
    }
    return {
      ok: true,
      session: {
        sessionId: row.session_id,
        memberId: row.member_id,
        csrfToken: row.csrf_token,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at,
      },
      member,
    };
  }

  revokeSession(rawToken: string) {
    if (!rawToken) return;
    const sessionId = hashToken(rawToken);
    const row = this.db
      .query("SELECT member_id FROM sessions WHERE session_id=?")
      .get(sessionId) as { member_id: string } | null;
    const now = this.nowFn();
    this.db
      .query("UPDATE sessions SET revoked_at=? WHERE session_id=? AND revoked_at IS NULL")
      .run(now, sessionId);
    if (row) {
      this.recordAudit(row.member_id, "auth.logout", row.member_id, {});
    }
  }

  // --- Avatars ---

  resolveAvatarUrl(member: HumanMember, defaults: readonly { id: string; url: string }[]): string {
    if (member.avatarKind === "custom" && member.avatarRef) {
      return "/api/avatars/custom/" + encodeURIComponent(member.avatarRef);
    }
    if (member.avatarKind === "default" && member.avatarRef) {
      const found = defaults.find((d) => d.id === member.avatarRef);
      if (found) return found.url;
    }
    const picked = pickDefaultAvatarForMember(member.memberId, defaults);
    return picked ? picked.url : "";
  }

  setDefaultAvatar(memberId: string, avatarId: string, defaults: readonly { id: string; url: string }[]): HumanMember {
    const member = this.getMemberById(memberId);
    if (!member || member.status !== "active") {
      throw new IdentityError("MEMBER_DISABLED", "账号不可用");
    }
    if (!defaults.some((d) => d.id === avatarId)) {
      throw new IdentityError("INVALID_AVATAR", "无效的默认头像");
    }
    const now = this.nowFn();
    this.db
      .query("UPDATE human_members SET avatar_kind='default', avatar_ref=?, updated_at=? WHERE member_id=?")
      .run(avatarId, now, memberId);
    this.recordAudit(memberId, "member.avatar_default_selected", memberId, { avatarId });
    return this.getMemberById(memberId)!;
  }

  uploadCustomAvatar(memberId: string, bytes: Uint8Array): { member: HumanMember; avatarId: string; mimeType: AvatarMimeType } {
    const member = this.getMemberById(memberId);
    if (!member || member.status !== "active") {
      throw new IdentityError("MEMBER_DISABLED", "账号不可用");
    }
    const mimeType = validateAvatarBytes(bytes);
    const avatarId = "av-" + randomUUID().replace(/-/g, "").slice(0, 16);
    const now = this.nowFn();
    this.db.transaction(() => {
      this.db
        .query("INSERT INTO custom_avatars(id, member_id, mime_type, data, size, created_at) VALUES (?,?,?,?,?,?)")
        .run(avatarId, memberId, mimeType, bytes, bytes.byteLength, now);
      this.db
        .query("UPDATE human_members SET avatar_kind='custom', avatar_ref=?, updated_at=? WHERE member_id=?")
        .run(avatarId, now, memberId);
      this.recordAudit(memberId, "member.avatar_uploaded", memberId, {
        avatarId,
        mimeType,
        size: bytes.byteLength,
      });
    })();
    return { member: this.getMemberById(memberId)!, avatarId, mimeType };
  }

  getCustomAvatar(avatarId: string): { mimeType: AvatarMimeType; data: Uint8Array } | null {
    const row = this.db
      .query("SELECT mime_type, data FROM custom_avatars WHERE id=?")
      .get(avatarId) as { mime_type: AvatarMimeType; data: Uint8Array } | null;
    if (!row) return null;
    return { mimeType: row.mime_type, data: new Uint8Array(row.data) };
  }

  // --- #32 human web posts ---

  listAllHumanMemberIds(): Set<string> {
    const rows = this.db.query("SELECT member_id FROM human_members").all() as {
      member_id: string;
    }[];
    return new Set(rows.map((r) => r.member_id));
  }

  authorizeWebPost(memberId: string, entry: { id: string; project: string }): HumanMember {
    const stored = this.getMemberById(memberId);
    if (!stored) return fail(403, "MEMBER_DISABLED", "账号已停用");
    if (stored.status !== "active") return fail(403, "MEMBER_DISABLED", "账号已停用");
    if (stored.role !== "admin") {
      const grants = this.listGrantedProjectIds(memberId);
      if (!grants.includes(entry.id) && !grants.includes(entry.project))
        return fail(403, "FORBIDDEN", "无权访问该项目");
    }
    return stored;
  }

  webPostContext(memberId: string, entry: { id: string; file: string; project: string }) {
    const author = this.authorizeWebPost(memberId, entry);
    const humans = this.listHumanMembersForProject(entry.id, entry.project);
    const allHumanIds = this.listAllHumanMemberIds();
    return readWebPostDb(entry.file, (q) =>
      postCandidates(q, entry.file, entry.project, author.memberId, humans, allHumanIds),
    );
  }

  publishWebPost(
    memberId: string,
    board: Board,
    entry: { id: string; file: string; project: string },
    args: {
      fingerprintSecret: string | undefined;
      key: string;
      input: PostInput;
      content: string;
      now: () => number;
      memory: WebPostMemoryLimits;
      beforeAudit?: (action: string) => void;
      onRateLimited?: (recipients: string[]) => void;
    },
  ) {
    // Re-read identity, role and project authorization immediately before writing.
    const author = this.authorizeWebPost(memberId, entry);
    if (board.project !== entry.project) return fail(403, "FORBIDDEN", "无权访问该项目");
    const humans = this.listHumanMembersForProject(entry.id, entry.project);
    const humanIds = this.listAllHumanMemberIds();
    const s = board.storeHandle();
    const candidates = postCandidates(
      s,
      entry.file,
      entry.project,
      author.memberId,
      humans,
      humanIds,
    );
    const result = board.publishWebPostAsHuman(
      author.memberId,
      { ...args, projectId: entry.id, ...candidates, humanIds },
      WEB_POST_PROOF,
    );
    if (result.created) args.memory.commit(author.memberId, args.input.kind, result.fact.createdAt);
    return result;
  }

  // --- #新项目# ---

  createOrGetNewProject(
    member: HumanMember,
    input: { topic?: unknown; projectNumber?: unknown },
    board?: Board,
  ): { project: NewProjectRecord; created: boolean } {
    const stored = member && typeof member.memberId === "string" ? this.getMemberById(member.memberId) : null;
    if (!stored || stored.status !== "active") {
      throw new IdentityError("FORBIDDEN", "只有已登记且处于启用状态的人类成员可以发布 #新项目#");
    }
    return this.persistNewProject(stored.memberId, "web", input, board);
  }

  /**
   * Emergency local host operator CLI path for publishing #新项目# (#25).
   * Verifies hostId matches the organization creator on the board and enforces the exact same rules as Web.
   */
  createOrGetNewProjectAsOperator(
    board: Board,
    org: string,
    hostId: string,
    input: { topic?: unknown; projectNumber?: unknown },
  ): { project: NewProjectRecord; created: boolean } {
    const row = board
      .storeHandle()
      .one<{ creator: string }>(
        "SELECT creator FROM contract_orgs WHERE project=? AND org=?",
        board.project,
        org,
      );
    if (!row || row.creator !== hostId) {
      throw new IdentityError(
        "FORBIDDEN",
        "只有本机宿主操作者（operator）可以通过 CLI 发布 #新项目#",
      );
    }
    return this.persistNewProject(hostId, "operator-cli", input, board);
  }

  private persistNewProject(
    actorId: string,
    via: "web" | "operator-cli",
    input: { topic?: unknown; projectNumber?: unknown },
    board?: Board,
  ): { project: NewProjectRecord; created: boolean } {
    const { topic, projectNumber } = validateNewProjectInput(input);
    // Compare canonical forms so rows stored before leading-zero folding (e.g. P00001) still match P0001.
    const rows = this.db.query("SELECT * FROM new_projects").all() as {
      project_number: string;
      id: string;
      topic: string;
      created_by: string;
      created_at: number;
      fact_id: string | null;
      delivery_key: string;
    }[];
    const existing = (rows.find(
      (r) =>
        r.project_number === projectNumber ||
        canonicalProjectNumber(r.project_number) === projectNumber,
    ) ?? null) as {
      project_number: string;
      id: string;
      topic: string;
      created_by: string;
      created_at: number;
      fact_id: string | null;
      delivery_key: string;
    } | null;

    if (existing) {
      if (existing.topic === topic) {
        return {
          created: false,
          project: {
            id: existing.id,
            projectNumber: existing.project_number,
            topic: existing.topic,
            createdAt: existing.created_at,
            createdBy: existing.created_by,
            factId: existing.fact_id,
            deliveryKey: existing.delivery_key,
          },
        };
      }
      throw new IdentityError(
        "PROJECT_NUMBER_CONFLICT",
        `项目编号 ${projectNumber} 已被项目「${existing.topic}」占用`,
        {
          existing: {
            projectNumber: existing.project_number,
            topic: existing.topic,
          },
        },
      );
    }

    const now = this.nowFn();
    const id = "proj-" + projectNumber;
    const deliveryKey = "new-project:" + projectNumber;
    let factId: string | null = null;

    if (board) {
      const summary = formatNewProjectSummary(topic, projectNumber);
      const fact = board.publishNewProjectAsHuman(
        actorId,
        { topic: "room", type: "project.new", summary },
        deliveryKey,
        NEW_PROJECT_PROOF,
      );
      factId = fact.id;
    }

    this.db.transaction(() => {
      this.db
        .query(
          "INSERT INTO new_projects(project_number, id, topic, created_by, created_at, fact_id, delivery_key) VALUES (?,?,?,?,?,?,?)",
        )
        .run(projectNumber, id, topic, actorId, now, factId, deliveryKey);
      this.recordAudit(actorId, "project.created", projectNumber, {
        id,
        topic,
        projectNumber,
        factId,
        deliveryKey,
        via,
      });
    })();

    return {
      created: true,
      project: {
        id,
        projectNumber,
        topic,
        createdAt: now,
        createdBy: actorId,
        factId,
        deliveryKey,
      },
    };
  }

  listNewProjects(): NewProjectRecord[] {
    return (
      this.db
        .query("SELECT * FROM new_projects ORDER BY created_at DESC")
        .all() as {
        project_number: string;
        id: string;
        topic: string;
        created_by: string;
        created_at: number;
        fact_id: string | null;
        delivery_key: string;
      }[]
    ).map((r) => ({
      id: r.id,
      projectNumber: r.project_number,
      topic: r.topic,
      createdAt: r.created_at,
      createdBy: r.created_by,
      factId: r.fact_id,
      deliveryKey: r.delivery_key,
    }));
  }

  /** Format human member display label using the shared #21/#25 server-side helper. */
  static displayLabel(member: Pick<HumanMember, "displayName">): string {
    return formatMemberDisplayName(member.displayName, "human");
  }
}
