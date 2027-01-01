import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import type { Board } from "./board";
import { sealMemoryInTx } from "./handover";
import { name } from "./contracts";
import { ContractError, type Appointment, type Capability } from "./contracts-v2";
import type { ActivePeer, MemberRecord, MemberScope, Membership } from "./neo/membership";
import * as router from "./router";
import {
  BOARD_CLIENT_SCHEMA_VERSION,
  BOARD_EXTERNAL_AGENT_SCHEMA_VERSION,
  migrationCommand,
  type Store,
} from "./storage";
import type { Fact, Subscription } from "./types";
import { assertSafeWebhookUrl } from "./client-webhook";
import { validateSecretRef } from "./external";

export const INVITE_DEFAULT_TTL_MS = 15 * 60 * 1000;
export const CLIENT_PROTOCOL_VERSION = 1 as const;
export const NETWORK_CREDENTIAL_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const NETWORK_CREDENTIAL_MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const RESERVED_DISPLAY_SUFFIX_RE = /\(ext\)|\(人类\)|（ext）|（人类）/;

const TOKEN_RE = /^(nb[ic])_([0-9a-f]{24})_([A-Za-z0-9_-]{43,})$/;

export interface CreateInviteInput {
  employee: string;
  role: string;
  name?: string;
  read?: string[];
  publish?: string[];
  ttlMs?: number;
}

export interface InviteRecord {
  id: string;
  project: string;
  org: string;
  employee: string;
  role: string;
  name: string;
  read: string[];
  publish: string[];
  state: "pending" | "used" | "revoked";
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  revokedAt: number | null;
}

export interface CredentialRecord {
  id: string;
  project: string;
  org: string;
  employee: string;
  session: string;
  cursorSeq: number;
  createdBy: string;
  createdAt: number;
  revokedAt: number | null;
  revokedReason: string | null;
  channel: "socket" | "network";
  expiresAt: number | null;
}

export type MemberOrigin = "external" | "internal";

export interface ClientMemberRecord {
  project: string;
  org: string;
  employee: string;
  origin: MemberOrigin;
  capabilityLabels: string[];
  read: string[];
  publish: string[];
  webhookUrl: string | null;
  webhookSecretRef: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface RegisterExternalMemberInput {
  employee: string;
  labels: string[];
  read?: string[];
  publish?: string[];
  webhookUrl?: string;
  webhookSecretRef?: string;
}

export interface RedeemInviteOptions {
  displayName?: string;
  initialCursor?: number;
  /** socket (default) credentials never expire; network credentials require TTL. */
  channel?: "socket" | "network";
  /** Network credential lifetime; default 30d, max 90d. Ignored for socket. */
  ttlMs?: number;
}

export interface RedeemInviteResult {
  member: MemberRecord;
  credential: CredentialRecord;
  /** Plaintext credential token returned ONCE at issuance time. Never stored in SQLite. */
  token: string;
  cursor: number;
}

export interface AuthenticatedClient {
  credentialId: string;
  project: string;
  org: string;
  employee: string;
  role: string;
  generation: number;
  session: string;
  name: string;
  read: string[];
  publish: string[];
  cursorSeq: number;
  peer: ActivePeer;
}

export interface ClientCapabilities {
  project: string;
  org: string;
  employee: string;
  role: string;
  generation: number;
  read: string[];
  publish: string[];
  contractCapabilities: Capability[];
  profileCapabilities: string[];
}

export interface SequencedFact {
  seq: number;
  fact: Fact;
}

export interface ReadEventsOptions {
  cursor?: number;
  limit?: number;
  topic?: string;
  ack?: boolean;
}

export interface ReadEventsResult {
  events: SequencedFact[];
  cursor: number;
  latestSeq: number;
}

export interface BacklogEntry {
  employee: string;
  credentialId: string;
  cursorSeq: number;
  unreadCount: number;
  earliestSeq: number | null;
  latestSeq: number | null;
}

export interface ClientRegistryOptions {
  now?: () => number;
}

interface InviteRow {
  id: string;
  project: string;
  org: string;
  employee: string;
  role: string;
  display_name: string;
  scope: string;
  token_hash: string;
  state: "pending" | "used" | "revoked";
  created_by: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  revoked_at: number | null;
}

interface CredentialRow {
  id: string;
  project: string;
  org: string;
  employee: string;
  session: string;
  token_hash: string;
  cursor_seq: number;
  created_by: string;
  created_at: number;
  revoked_at: number | null;
  revoked_reason: string | null;
  expires_at?: number | null;
  channel?: string | null;
}

interface ClientMemberRow {
  project: string;
  org: string;
  employee: string;
  origin: MemberOrigin;
  capability_labels: string;
  read_topics: string;
  publish_topics: string;
  webhook_url: string | null;
  webhook_secret_ref: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export function requireClientSchema(store: Store) {
  const version = store.schemaVersion;
  if (version < BOARD_CLIENT_SCHEMA_VERSION) {
    throw new ContractError(
      "SCHEMA_UPGRADE_REQUIRED",
      "client access requires board schema v" +
        BOARD_CLIENT_SCHEMA_VERSION +
        " (current v" +
        version +
        "); stop writers and run: " +
        migrationCommand(store.path),
    );
  }
}

export function requireExternalAgentSchema(store: Store) {
  const version = store.schemaVersion;
  if (version < BOARD_EXTERNAL_AGENT_SCHEMA_VERSION) {
    throw new ContractError(
      "SCHEMA_UPGRADE_REQUIRED",
      "external agent gateway requires board schema v" +
        BOARD_EXTERNAL_AGENT_SCHEMA_VERSION +
        " (current v" +
        version +
        "); stop writers and run: " +
        migrationCommand(store.path),
    );
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function generateToken(prefix: "nbi" | "nbc"): { id: string; token: string; hash: string } {
  const id = randomBytes(12).toString("hex");
  // 32 random bytes = 256 bits of CSPRNG entropy.
  const secret = randomBytes(32).toString("base64url");
  const token = prefix + "_" + id + "_" + secret;
  return { id, token, hash: sha256Hex(token) };
}

function parseToken(
  token: unknown,
  expectedPrefix: "nbi" | "nbc",
): { id: string; raw: string } | null {
  if (typeof token !== "string" || token.length < 60 || token.length > 256) return null;
  const match = TOKEN_RE.exec(token);
  if (!match || match[1] !== expectedPrefix) return null;
  return { id: match[2], raw: token };
}

function verifyTokenHash(token: string, storedHex: string | null): boolean {
  const actual = createHash("sha256").update(token, "utf8").digest();
  const hasStored = typeof storedHex === "string" && /^[0-9a-f]{64}$/.test(storedHex);
  const expected = hasStored ? Buffer.from(storedHex!, "hex") : Buffer.alloc(32);
  const equal = timingSafeEqual(actual, expected);
  return hasStored && equal;
}

/**
 * Load a secret (invite or credential) from a local file.
 * Refuses symlinks, non-regular files, and any file with permissions looser than 0600.
 */
export function readSecretFileStrict(filePath: string): string {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw Error("INVALID_SECRET_PATH: secret file path is required");
  }
  if (!existsSync(filePath)) {
    throw Error("SECRET_FILE_NOT_FOUND: " + filePath);
  }
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw Error("INSECURE_FILE_TYPE: secret file must be a regular non-symlink file");
  }
  if ((st.mode & 0o077) !== 0) {
    throw Error(
      "INSECURE_FILE_PERMISSIONS: secret file " +
        filePath +
        " must have mode 0600 or stricter (got 0" +
        (st.mode & 0o777).toString(8) +
        ")",
    );
  }
  const value = readFileSync(filePath, "utf8").replace(/\r?\n$/, "");
  if (!value || value.includes("\0") || value.includes("\n") || value.includes("\r")) {
    throw Error("INVALID_SECRET_CONTENT: secret file is empty or malformed");
  }
  return value;
}

/** Write a secret to a local file with 0700 parent dir and 0600 file permissions. */
export function writeSecretFileStrict(filePath: string, secret: string) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw Error("INVALID_SECRET_PATH: output file path is required");
  }
  const dir = dirname(filePath);
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    dirStat = lstatSync(dir);
  }
  if (!dirStat.isDirectory()) {
    throw Error("INSECURE_FILE_TYPE: secret parent path is not a directory: " + dir);
  }
  // An existing parent directory wider than 0700 is refused; its mode is never changed for the user.
  if ((dirStat.mode & 0o077) !== 0) {
    throw Error(
      "INSECURE_FILE_PERMISSIONS: parent directory " +
        dir +
        " must not be accessible by group or others (0700)",
    );
  }
  if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink()) {
    throw Error("INSECURE_FILE_TYPE: refusing to write secret through symlink");
  }
  // Write a fresh 0600 file in the same directory, fsync it, then atomically rename it over the target,
  // so the secret is never written into a pre-existing file with wider permissions.
  const tmpPath =
    dir +
    "/." +
    filePath.slice(dir.length).replace(/^\/+/, "") +
    "." +
    process.pid +
    "." +
    randomBytes(8).toString("hex") +
    ".tmp";
  const fd = openSync(
    tmpPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      const data = Buffer.from(secret + "\n", "utf8");
      let offset = 0;
      while (offset < data.length) {
        offset += writeSync(fd, data, offset, data.length - offset);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  const dirFd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

/** Resolve a secret file path stored in an environment variable and load it strictly. */
export function resolveSecretFileFromEnv(
  envVar: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar)) {
    throw Error("INVALID_ENV_VAR: " + envVar);
  }
  const filePath = env[envVar];
  if (!filePath || !filePath.trim()) {
    throw Error("MISSING_ENV_SECRET_PATH: environment variable " + envVar + " is not set");
  }
  return readSecretFileStrict(filePath.trim());
}

function normalizeTopics(input: string[] | undefined, fallback: string[]): string[] {
  const list = input === undefined ? fallback : input;
  if (!Array.isArray(list) || !list.length || list.length > 32) {
    throw new ContractError("INVALID_CONTRACT", "scope topics must be a non-empty list");
  }
  return [...new Set(list.map((t) => name(t)))];
}

const RESERVED_INVISIBLE_CODEPOINTS = new Set([
  0x115f, // Hangul choseong filler
  0x1160, // Hangul jungseong filler
  0x3164, // Hangul filler
  0xffa0, // halfwidth Hangul filler
  0x13441, // Egyptian hieroglyph format control
  0x13442,
]);

/**
 * Fold a display name for reserved-marker detection:
 * NFKC → drop Cf/M and listed fillers → drop whitespace → lower case → unify parens.
 */
export function foldDisplayNameForMarkerCheck(text: string): string {
  const nfkc = text.normalize("NFKC");
  let stripped = "";
  for (const ch of nfkc) {
    const cp = ch.codePointAt(0)!;
    if (RESERVED_INVISIBLE_CODEPOINTS.has(cp)) continue;
    if (/\p{Cf}/u.test(ch) || /\p{M}/u.test(ch)) continue;
    stripped += ch;
  }
  return stripped
    .replace(/\s+/gu, "")
    .replace(/\p{Zs}/gu, "")
    .toLowerCase()
    .replace(/（/g, "(")
    .replace(/）/g, ")");
}

function containsReservedIdentityMarker(text: string): boolean {
  const folded = foldDisplayNameForMarkerCheck(text);
  return folded.includes("(ext)") || folded.includes("(人类)");
}

function normalizeDisplayName(text: string, label: string): string {
  if (typeof text !== "string" || !text.trim() || text.length > 120 || /[\0\r\n]/.test(text)) {
    throw new ContractError("INVALID_CONTRACT", "invalid " + label);
  }
  const trimmed = text.trim();
  if (containsReservedIdentityMarker(trimmed) || RESERVED_DISPLAY_SUFFIX_RE.test(trimmed)) {
    throw new ContractError(
      "INVALID_CONTRACT",
      label + " must not contain reserved identity markers",
    );
  }
  return trimmed;
}

function normalizeLabels(input: string[]): string[] {
  if (!Array.isArray(input) || !input.length || input.length > 16) {
    throw new ContractError("INVALID_CONTRACT", "capability labels must be a non-empty list");
  }
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string" || !raw.trim() || raw.length > 40 || /[\0\r\n]/.test(raw)) {
      throw new ContractError("INVALID_CONTRACT", "invalid capability label");
    }
    if (containsReservedIdentityMarker(raw) || RESERVED_DISPLAY_SUFFIX_RE.test(raw)) {
      throw new ContractError("INVALID_CONTRACT", "capability label must not contain reserved markers");
    }
    out.push(raw.trim());
  }
  return [...new Set(out)];
}

function toCredentialChannel(raw: string | null | undefined): "socket" | "network" {
  return raw === "network" ? "network" : "socket";
}

function toClientMemberRecord(row: ClientMemberRow): ClientMemberRecord {
  return {
    project: row.project,
    org: row.org,
    employee: row.employee,
    origin: row.origin,
    capabilityLabels: JSON.parse(row.capability_labels) as string[],
    read: JSON.parse(row.read_topics) as string[],
    publish: JSON.parse(row.publish_topics) as string[],
    webhookUrl: row.webhook_url,
    webhookSecretRef: row.webhook_secret_ref,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Server-side display label for members. External members get "(ext) · labels". */
export function formatMemberDisplayName(
  nameText: string,
  origin: MemberOrigin,
  labels: string[] = [],
): string {
  if (origin !== "external") return nameText;
  const tag = labels.length ? " · " + labels.join(" · ") : "";
  return nameText + " (ext)" + tag;
}

function parseScope(raw: string): MemberScope {
  const parsed = JSON.parse(raw) as MemberScope;
  return { read: [...parsed.read], publish: [...parsed.publish] };
}

function toInviteRecord(row: InviteRow): InviteRecord {
  const scope = parseScope(row.scope);
  return {
    id: row.id,
    project: row.project,
    org: row.org,
    employee: row.employee,
    role: row.role,
    name: row.display_name,
    read: scope.read,
    publish: scope.publish,
    state: row.state,
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    revokedAt: row.revoked_at,
  };
}

function toCredentialRecord(row: CredentialRow): CredentialRecord {
  return {
    id: row.id,
    project: row.project,
    org: row.org,
    employee: row.employee,
    session: row.session,
    cursorSeq: row.cursor_seq,
    createdBy: row.created_by,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
    channel: toCredentialChannel(row.channel),
    expiresAt: row.expires_at ?? null,
  };
}

export class ClientRegistry {
  readonly project: string;
  readonly org: string;
  readonly host: string;
  private readonly store: Store;
  private readonly clock: () => number;

  constructor(
    readonly board: Board,
    readonly membership: Membership,
    options: ClientRegistryOptions = {},
  ) {
    this.store = board.storeHandle();
    requireClientSchema(this.store);
    if (membership.project !== board.project) {
      throw new ContractError("INVALID_CONTRACT", "membership project mismatch");
    }
    this.project = board.project;
    this.org = membership.org;
    this.host = membership.host;
    this.clock = options.now ?? Date.now;
  }

  private requireHost(actor: string) {
    if (actor !== this.host) {
      throw new ContractError("FORBIDDEN", "only host " + this.host + " may manage client credentials");
    }
  }

  /**
   * Host-only: issue a single-use, project-scoped invite.
   * Only the SHA-256 hash is stored in SQLite. Plaintext token is returned ONCE.
   */
  createInvite(
    host: string,
    input: CreateInviteInput,
  ): { invite: InviteRecord; token: string } {
    this.requireHost(host);
    requireClientSchema(this.store);
    const employee = name(input.employee);
    if (employee === this.host || employee === "operator") {
      throw new ContractError("FORBIDDEN", "reserved employee id: " + employee);
    }
    const role = name(input.role);
    const displayName = normalizeDisplayName(input.name ?? employee, "name");
    const scope: MemberScope = {
      read: normalizeTopics(input.read, ["room"]),
      publish: normalizeTopics(input.publish, ["room"]),
    };
    const ttlMs = input.ttlMs ?? INVITE_DEFAULT_TTL_MS;
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 24 * 60 * 60 * 1000) {
      throw new ContractError("INVALID_CONTRACT", "invalid invite ttlMs");
    }

    // Validate org/role existence before creating invite.
    const orgRow = this.store.one<{ roles: string }>(
      "SELECT roles FROM contract_orgs WHERE project=? AND org=?",
      this.project,
      this.org,
    );
    if (!orgRow) {
      throw new ContractError("UNKNOWN_ORG", "organization " + this.org + " does not exist");
    }
    const roles = JSON.parse(orgRow.roles) as Record<string, Capability[]>;
    if (!roles[role]) {
      throw new ContractError("UNKNOWN_ROLE", "role " + role + " is not declared in org " + this.org);
    }

    const { id, token, hash } = generateToken("nbi");
    const now = this.clock();
    const expiresAt = now + ttlMs;

    const row = this.store.write(() => {
      this.store.run(
        `INSERT INTO client_invites(
          id, project, org, employee, role, display_name, scope,
          token_hash, state, created_by, created_at, expires_at, used_at, revoked_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)`,
        id,
        this.project,
        this.org,
        employee,
        role,
        displayName,
        JSON.stringify(scope),
        hash,
        "pending",
        this.host,
        now,
        expiresAt,
      );
      this.store.record("client.invite_create", employee, id, "role=" + role);
      return this.store.one<InviteRow>("SELECT * FROM client_invites WHERE id=?", id)!;
    });

    return { invite: toInviteRecord(row), token };
  }

  /** Host-only: revoke an unused invite. */
  revokeInvite(host: string, inviteId: string): InviteRecord {
    this.requireHost(host);
    requireClientSchema(this.store);
    const id = name(inviteId);
    const now = this.clock();
    const row = this.store.write(() => {
      const existing = this.store.one<InviteRow>(
        "SELECT * FROM client_invites WHERE id=? AND project=? AND org=?",
        id,
        this.project,
        this.org,
      );
      if (!existing) {
        throw new ContractError("UNKNOWN_ACTION", "invite " + id + " not found");
      }
      if (existing.state === "used") {
        throw new ContractError("STATE_CONFLICT", "invite " + id + " has already been used");
      }
      if (existing.state !== "revoked") {
        this.store.run(
          "UPDATE client_invites SET state='revoked', revoked_at=? WHERE id=? AND state='pending'",
          now,
          id,
        );
        this.store.record("client.invite_revoke", existing.employee, id);
      }
      return this.store.one<InviteRow>("SELECT * FROM client_invites WHERE id=?", id)!;
    });
    return toInviteRecord(row);
  }

  /** Host-only: list invites for this project and org (never exposes token hashes). */
  listInvites(host: string): InviteRecord[] {
    this.requireHost(host);
    requireClientSchema(this.store);
    return this.store
      .all<InviteRow>(
        "SELECT * FROM client_invites WHERE project=? AND org=? ORDER BY created_at ASC, id ASC",
        this.project,
        this.org,
      )
      .map(toInviteRecord);
  }

  /**
   * Redeem a one-time invite atomically in a single SQLite transaction together with Membership.join:
   * marks invite used, binds a new session via Membership.join, and stores the credential SHA-256 hash.
   * Plaintext credential token is returned ONCE.
   */
  redeemInvite(token: string, options: RedeemInviteOptions = {}): RedeemInviteResult {
    requireClientSchema(this.store);
    const parsed = parseToken(token, "nbi");
    if (!parsed) {
      verifyTokenHash(typeof token === "string" ? token : "", null);
      throw new ContractError("FORBIDDEN", "invalid invite");
    }
    const now = this.clock();

    return this.store.write(() => {
      const row = this.store.one<InviteRow>(
        "SELECT * FROM client_invites WHERE id=?",
        parsed.id,
      );
      const valid = verifyTokenHash(parsed.raw, row?.token_hash ?? null);
      if (!row || !valid) {
        throw new ContractError("FORBIDDEN", "invalid invite");
      }
      if (row.project !== this.project || row.org !== this.org) {
        throw new ContractError("FORBIDDEN", "invite is not valid for project " + this.project);
      }
      if (row.state === "revoked") {
        throw new ContractError("FORBIDDEN", "invite has been revoked");
      }
      if (row.state === "used") {
        throw new ContractError("FORBIDDEN", "invite has already been used");
      }
      if (now >= row.expires_at) {
        throw new ContractError("FORBIDDEN", "invite has expired");
      }

      const updated = this.store.run(
        "UPDATE client_invites SET state='used', used_at=? WHERE id=? AND state='pending'",
        now,
        row.id,
      );
      if (updated !== 1) {
        throw new ContractError("FORBIDDEN", "invite has already been used");
      }

      const scope = parseScope(row.scope);
      const session = "cli_" + randomBytes(12).toString("hex");
      const displayName =
        options.displayName !== undefined
          ? normalizeDisplayName(options.displayName, "displayName")
          : row.display_name;

      // Runs inside the same BEGIN IMMEDIATE transaction (nested SAVEPOINTs in bun:sqlite).
      const member = this.membership.join(this.host, {
        employee: row.employee,
        role: row.role,
        session,
        name: displayName,
        read: scope.read,
        publish: scope.publish,
      });

      const currentSeq = router.cursor(this.store);
      const cursorSeq =
        options.initialCursor !== undefined
          ? Math.max(0, Math.min(currentSeq, Math.trunc(options.initialCursor)))
          : currentSeq;

      const channel = options.channel === "network" ? "network" : "socket";
      let expiresAt: number | null = null;
      if (channel === "network") {
        requireExternalAgentSchema(this.store);
        const ttlMs = options.ttlMs ?? NETWORK_CREDENTIAL_DEFAULT_TTL_MS;
        if (
          !Number.isSafeInteger(ttlMs) ||
          ttlMs <= 0 ||
          ttlMs > NETWORK_CREDENTIAL_MAX_TTL_MS
        ) {
          throw new ContractError("INVALID_CONTRACT", "invalid network credential ttlMs");
        }
        expiresAt = now + ttlMs;
      }

      const cred = generateToken("nbc");
      if (this.store.schemaVersion >= BOARD_EXTERNAL_AGENT_SCHEMA_VERSION) {
        this.store.run(
          `INSERT INTO client_credentials(
            id, project, org, employee, session, token_hash, cursor_seq,
            created_by, created_at, revoked_at, revoked_reason, expires_at, channel
          ) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?,?)`,
          cred.id,
          this.project,
          this.org,
          row.employee,
          session,
          cred.hash,
          cursorSeq,
          this.host,
          now,
          expiresAt,
          channel,
        );
        const existingMember = this.store.one<ClientMemberRow>(
          "SELECT * FROM client_members WHERE project=? AND org=? AND employee=?",
          this.project,
          this.org,
          row.employee,
        );
        if (!existingMember) {
          const scope = parseScope(row.scope);
          this.store.run(
            `INSERT INTO client_members(
              project, org, employee, origin, capability_labels, read_topics, publish_topics,
              webhook_url, webhook_secret_ref, created_by, created_at, updated_at
            ) VALUES (?,?,?,'internal',?,?,?,NULL,NULL,?,?,?)`,
            this.project,
            this.org,
            row.employee,
            JSON.stringify([]),
            JSON.stringify(scope.read),
            JSON.stringify(scope.publish),
            this.host,
            now,
            now,
          );
        }
      } else {
        this.store.run(
          `INSERT INTO client_credentials(
            id, project, org, employee, session, token_hash, cursor_seq,
            created_by, created_at, revoked_at, revoked_reason
          ) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL)`,
          cred.id,
          this.project,
          this.org,
          row.employee,
          session,
          cred.hash,
          cursorSeq,
          this.host,
          now,
        );
      }
      this.store.record("client.join", row.employee, cred.id, "invite=" + row.id);

      const credRow = this.store.one<CredentialRow>(
        "SELECT * FROM client_credentials WHERE id=?",
        cred.id,
      )!;

      return {
        member,
        credential: toCredentialRecord(credRow),
        token: cred.token,
        cursor: cursorSeq,
      };
    });
  }

  /**
   * Authenticate every client request:
   * 1. Constant-time SHA-256 verification against client_credentials.
   * 2. Verify credential belongs to this project/org and is not revoked.
   * 3. Verify live session binding & appointment via Membership.authenticate(session).
   * 4. Verify member is active and not paused (catches #4 downsizing pause/revoke immediately).
   */
  authenticate(token: string): AuthenticatedClient {
    requireClientSchema(this.store);
    const parsed = parseToken(token, "nbc");
    if (!parsed) {
      verifyTokenHash(typeof token === "string" ? token : "", null);
      throw new ContractError("FORBIDDEN", "invalid credential");
    }

    const row = this.store.one<CredentialRow>(
      "SELECT * FROM client_credentials WHERE id=?",
      parsed.id,
    );
    const valid = verifyTokenHash(parsed.raw, row?.token_hash ?? null);
    if (!row || !valid) {
      throw new ContractError("FORBIDDEN", "invalid credential");
    }
    if (row.project !== this.project || row.org !== this.org) {
      throw new ContractError("FORBIDDEN", "credential does not belong to project " + this.project);
    }
    if (row.revoked_at !== null) {
      throw new ContractError("FORBIDDEN", "credential has been revoked");
    }

    // Strict Membership.authenticate check: enforces live binding + live contract appointment.
    const peer = this.membership.authenticate(row.session);
    if (peer.employee !== row.employee) {
      throw new ContractError("FORBIDDEN", "credential employee mismatch");
    }

    // Enforce active agent mode (blocks paused/stopped/offline immediately).
    const agentRow = this.store.one<{ mode: string }>(
      "SELECT mode FROM agents WHERE project=? AND agent=?",
      this.project,
      peer.employee,
    );
    if (!agentRow || agentRow.mode !== "active") {
      throw new ContractError(
        "FORBIDDEN",
        "employee " + peer.employee + " is not active (" + (agentRow?.mode ?? "unknown") + ")",
      );
    }

    // Enforce #4 recruitment pause state immediately.
    const profileRow = this.store.one<{ paused_at: number | null }>(
      "SELECT paused_at FROM recruitment_profiles WHERE project=? AND org=? AND agent=?",
      this.project,
      this.org,
      peer.employee,
    );
    if (profileRow && profileRow.paused_at !== null) {
      throw new ContractError("FORBIDDEN", "employee " + peer.employee + " is paused");
    }

    if (
      this.store.schemaVersion >= BOARD_EXTERNAL_AGENT_SCHEMA_VERSION &&
      row.expires_at != null &&
      this.clock() >= row.expires_at
    ) {
      throw new ContractError("FORBIDDEN", "credential has expired");
    }

    return {
      credentialId: row.id,
      project: this.project,
      org: this.org,
      employee: peer.employee,
      role: peer.role,
      generation: peer.generation,
      session: peer.session,
      name: peer.name,
      read: [...peer.read],
      publish: [...peer.publish],
      cursorSeq: row.cursor_seq,
      peer,
    };
  }

  /** Read-only host-granted capabilities for an authenticated client. */
  capabilities(auth: AuthenticatedClient): ClientCapabilities {
    const orgRow = this.store.one<{ roles: string }>(
      "SELECT roles FROM contract_orgs WHERE project=? AND org=?",
      this.project,
      this.org,
    );
    const roles = orgRow ? (JSON.parse(orgRow.roles) as Record<string, Capability[]>) : {};
    // Merge contract capabilities of every live, unpaused role the employee holds,
    // matching the role union that Membership.authenticate uses for read/publish scope.
    const merged = new Set<Capability>();
    const liveRoles = this.board.contracts
      .listAppointments(this.project, this.org)
      .filter((a) => a.agent === auth.employee && a.revokedAt === null);
    const paused = new Set<string>();
    if (this.store.schemaVersion >= 8) {
      for (const row of this.store.all<{ role: string; paused_at: number | null }>(
        "SELECT role,paused_at FROM recruitment_role_states WHERE project=? AND org=? AND agent=?",
        this.project,
        this.org,
        auth.employee,
      )) {
        if (row.paused_at !== null) paused.add(row.role);
      }
    }
    const activeRoles = liveRoles.filter((appt) => !paused.has(appt.role));
    if (activeRoles.length === 0) {
      throw new ContractError(
        "FORBIDDEN",
        "employee " + auth.employee + " has no active roles",
      );
    }
    for (const appt of activeRoles) {
      for (const cap of roles[appt.role] ?? []) merged.add(cap);
    }
    const contractCapabilities = [...merged];

    const profileRow = this.store.one<{ capabilities: string }>(
      "SELECT capabilities FROM recruitment_profiles WHERE project=? AND org=? AND agent=?",
      this.project,
      this.org,
      auth.employee,
    );
    const profileCapabilities = profileRow
      ? (JSON.parse(profileRow.capabilities) as string[])
      : [];

    return {
      project: this.project,
      org: this.org,
      employee: auth.employee,
      role: auth.role,
      generation: auth.generation,
      read: [...auth.read],
      publish: [...auth.publish],
      contractCapabilities,
      profileCapabilities,
    };
  }

  /** Host-only: revoke a specific credential. */
  revokeCredential(host: string, credentialId: string, reason = "revoked"): CredentialRecord {
    this.requireHost(host);
    requireClientSchema(this.store);
    const id = name(credentialId);
    const now = this.clock();
    const row = this.store.write(() => {
      const existing = this.store.one<CredentialRow>(
        "SELECT * FROM client_credentials WHERE id=? AND project=? AND org=?",
        id,
        this.project,
        this.org,
      );
      if (!existing) {
        throw new ContractError("UNKNOWN_ACTION", "credential " + id + " not found");
      }
      if (existing.revoked_at === null) {
        this.store.run(
          "UPDATE client_credentials SET revoked_at=?, revoked_reason=? WHERE id=?",
          now,
          reason,
          id,
        );
        this.store.run(
          "UPDATE member_bindings SET session=NULL, updated_at=? WHERE project=? AND org=? AND agent=? AND session=?",
          now,
          this.project,
          this.org,
          existing.employee,
          existing.session,
        );
        this.store.record("client.credential_revoke", existing.employee, id, reason);
      }
      return this.store.one<CredentialRow>("SELECT * FROM client_credentials WHERE id=?", id)!;
    });
    return toCredentialRecord(row);
  }

  /**
   * Host-only: rotate credentials for an active employee.
   * Atomically revokes old credentials, reconnects with a fresh session, and stores a new credential hash.
   * Plaintext token is returned ONCE.
   */
  rotateCredential(
    host: string,
    employeeInput: string,
    reason = "rotated",
  ): { credential: CredentialRecord; token: string } {
    this.requireHost(host);
    requireClientSchema(this.store);
    const employee = name(employeeInput);
    const now = this.clock();

    return this.store.write(() => {
      const agentRow = this.store.one<{ mode: string }>(
        "SELECT mode FROM agents WHERE project=? AND agent=?",
        this.project,
        employee,
      );
      if (!agentRow || agentRow.mode !== "active") {
        throw new ContractError(
          "FORBIDDEN",
          "employee " + employee + " is not active (" + (agentRow?.mode ?? "unknown") + ")",
        );
      }
      const profileRow = this.store.one<{ paused_at: number | null }>(
        "SELECT paused_at FROM recruitment_profiles WHERE project=? AND org=? AND agent=?",
        this.project,
        this.org,
        employee,
      );
      if (profileRow && profileRow.paused_at !== null) {
        throw new ContractError("FORBIDDEN", "employee " + employee + " is paused");
      }

      const prevCursorRow = this.store.one<{ c: number | null }>(
        "SELECT MAX(cursor_seq) c FROM client_credentials WHERE project=? AND org=? AND employee=?",
        this.project,
        this.org,
        employee,
      );
      const cursorSeq = prevCursorRow?.c ?? router.cursor(this.store);

      this.store.run(
        "UPDATE client_credentials SET revoked_at=?, revoked_reason=? WHERE project=? AND org=? AND employee=? AND revoked_at IS NULL",
        now,
        reason,
        this.project,
        this.org,
        employee,
      );

      const session = "cli_" + randomBytes(12).toString("hex");
      this.membership.reconnect(this.host, { employee, session });

      let channel: "socket" | "network" = "socket";
      let expiresAt: number | null = null;
      if (this.store.schemaVersion >= BOARD_EXTERNAL_AGENT_SCHEMA_VERSION) {
        const prevChannelRow = this.store.one<{ channel: string | null; expires_at: number | null }>(
          "SELECT channel, expires_at FROM client_credentials WHERE project=? AND org=? AND employee=? ORDER BY created_at DESC LIMIT 1",
          this.project,
          this.org,
          employee,
        );
        channel = toCredentialChannel(prevChannelRow?.channel);
        if (channel === "network") {
          expiresAt = now + NETWORK_CREDENTIAL_DEFAULT_TTL_MS;
        }
      }
      const cred = generateToken("nbc");
      if (this.store.schemaVersion >= BOARD_EXTERNAL_AGENT_SCHEMA_VERSION) {
        this.store.run(
          `INSERT INTO client_credentials(
            id, project, org, employee, session, token_hash, cursor_seq,
            created_by, created_at, revoked_at, revoked_reason, expires_at, channel
          ) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?,?)`,
          cred.id,
          this.project,
          this.org,
          employee,
          session,
          cred.hash,
          cursorSeq,
          this.host,
          now,
          expiresAt,
          channel,
        );
      } else {
        this.store.run(
          `INSERT INTO client_credentials(
            id, project, org, employee, session, token_hash, cursor_seq,
            created_by, created_at, revoked_at, revoked_reason
          ) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL)`,
          cred.id,
          this.project,
          this.org,
          employee,
          session,
          cred.hash,
          cursorSeq,
          this.host,
          now,
        );
      }
      this.store.record("client.credential_rotate", employee, cred.id, reason);

      const credRow = this.store.one<CredentialRow>(
        "SELECT * FROM client_credentials WHERE id=?",
        cred.id,
      )!;
      return { credential: toCredentialRecord(credRow), token: cred.token };
    });
  }

  /** Host-only: revoke all credentials of an employee and deactivate their membership. */
  revokeMember(host: string, employeeInput: string, reason = "revoked"): Appointment[] {
    this.requireHost(host);
    requireClientSchema(this.store);
    const employee = name(employeeInput);
    const now = this.clock();
    this.store.write(() => {
      this.store.run(
        "UPDATE client_credentials SET revoked_at=?, revoked_reason=? WHERE project=? AND org=? AND employee=? AND revoked_at IS NULL",
        now,
        reason,
        this.project,
        this.org,
        employee,
      );
      this.store.record("client.member_revoke", employee, null, reason);
    });
    return this.membership.deactivate(host, { employee, reason });
  }

  /** Client-initiated clean exit: revokes the credential and detaches its session binding. */
  leave(token: string): { employee: string; credentialId: string } {
    const auth = this.authenticate(token);
    const now = this.clock();
    this.store.write(() => {
      this.store.run(
        "UPDATE client_credentials SET revoked_at=?, revoked_reason='left' WHERE id=? AND revoked_at IS NULL",
        now,
        auth.credentialId,
      );
      this.store.run(
        "UPDATE member_bindings SET session=NULL, updated_at=? WHERE project=? AND org=? AND agent=? AND session=?",
        now,
        this.project,
        this.org,
        auth.employee,
        auth.session,
      );
      sealMemoryInTx(this.store, this.project, this.org, auth.employee, auth.employee, "client.leave", now, { force: true });
      this.store.record("client.leave", auth.employee, auth.credentialId);
    });
    return { employee: auth.employee, credentialId: auth.credentialId };
  }

  /** Read historical or live events strictly after cursor within the member's read scope. */
  readEvents(auth: AuthenticatedClient, options: ReadEventsOptions = {}): ReadEventsResult {
    const topicFilter = options.topic !== undefined ? name(options.topic) : undefined;
    if (topicFilter !== undefined) {
      this.membership.assertRead(auth.peer, [topicFilter]);
    }
    const rawCursor = options.cursor ?? auth.cursorSeq;
    if (!Number.isSafeInteger(rawCursor) || rawCursor < 0) {
      throw new ContractError("INVALID_CONTRACT", "invalid cursor");
    }
    const limit = options.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new ContractError("INVALID_CONTRACT", "invalid limit (1..500)");
    }

    const latestSeq = router.cursor(this.store);
    const rows = this.store.all<{ seq: number; fact: string }>(
      "SELECT seq, fact FROM events WHERE project=? AND seq>? ORDER BY seq ASC",
      this.project,
      rawCursor,
    );

    const events: SequencedFact[] = [];
    for (const row of rows) {
      const fact = JSON.parse(row.fact) as Fact;
      if (!auth.read.includes(fact.topic)) continue;
      if (topicFilter !== undefined && fact.topic !== topicFilter) continue;
      events.push({ seq: row.seq, fact });
      if (events.length >= limit) break;
    }

    const nextCursor = events.length ? events[events.length - 1].seq : rawCursor;
    if (options.ack === true && nextCursor > auth.cursorSeq) {
      this.ackCursor(auth, nextCursor);
    }

    return { events, cursor: nextCursor, latestSeq };
  }

  /** Monotonically advance the member's acknowledged event cursor. */
  ackCursor(auth: AuthenticatedClient, cursor: number): number {
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      throw new ContractError("INVALID_CONTRACT", "invalid cursor");
    }
    const latestSeq = router.cursor(this.store);
    const clamped = Math.min(cursor, latestSeq);
    this.store.write(() => {
      this.store.run(
        "UPDATE client_credentials SET cursor_seq = MAX(cursor_seq, ?) WHERE id=? AND revoked_at IS NULL",
        clamped,
        auth.credentialId,
      );
    });
    const updated = this.store.one<{ cursor_seq: number }>(
      "SELECT cursor_seq FROM client_credentials WHERE id=?",
      auth.credentialId,
    );
    return updated?.cursor_seq ?? clamped;
  }

  /** List active subscriptions for the authenticated member. */
  listSubscriptions(auth: AuthenticatedClient): Subscription[] {
    return this.store
      .all<{ spec: string }>(
        "SELECT spec FROM rules WHERE project=? AND agent=? AND through_seq IS NULL ORDER BY id ASC",
        this.project,
        auth.employee,
      )
      .map((r) => JSON.parse(r.spec) as Subscription);
  }

  /** Host-only: register an external member identity before inviting them. */
  async registerExternalMember(
    host: string,
    input: RegisterExternalMemberInput,
    options: { allowLoopbackWebhook?: boolean } = {},
  ): Promise<ClientMemberRecord> {
    this.requireHost(host);
    requireExternalAgentSchema(this.store);
    const employee = name(input.employee);
    if (employee === this.host || employee === "operator") {
      throw new ContractError("FORBIDDEN", "reserved employee id: " + employee);
    }
    const labels = normalizeLabels(input.labels);
    const read = normalizeTopics(input.read, ["room"]);
    const publish = normalizeTopics(input.publish, ["room"]);
    let webhookUrl: string | null = null;
    let webhookSecretRef: string | null = null;
    if (input.webhookUrl !== undefined || input.webhookSecretRef !== undefined) {
      if (!input.webhookUrl || !input.webhookSecretRef) {
        throw new ContractError(
          "INVALID_CONTRACT",
          "webhook url and secretRef must be provided together",
        );
      }
      const url = await assertSafeWebhookUrl(input.webhookUrl, {
        allowLoopback: options.allowLoopbackWebhook === true,
      });
      webhookUrl = url.toString();
      webhookSecretRef = validateSecretRef(input.webhookSecretRef);
    }
    const now = this.clock();
    const row = this.store.write(() => {
      const existing = this.store.one<ClientMemberRow>(
        "SELECT * FROM client_members WHERE project=? AND org=? AND employee=?",
        this.project,
        this.org,
        employee,
      );
      if (existing && existing.origin === "internal") {
        throw new ContractError(
          "STATE_CONFLICT",
          "employee " + employee + " is already registered as internal",
        );
      }
      if (existing) {
        this.store.run(
          `UPDATE client_members
           SET origin='external', capability_labels=?, read_topics=?, publish_topics=?,
               webhook_url=?, webhook_secret_ref=?, updated_at=?
           WHERE project=? AND org=? AND employee=`,
          JSON.stringify(labels),
          JSON.stringify(read),
          JSON.stringify(publish),
          webhookUrl,
          webhookSecretRef,
          now,
          this.project,
          this.org,
          employee,
        );
      } else {
        this.store.run(
          `INSERT INTO client_members(
            project, org, employee, origin, capability_labels, read_topics, publish_topics,
            webhook_url, webhook_secret_ref, created_by, created_at, updated_at
          ) VALUES (?,?,?,'external',?,?,?,?,?,?,?,?)`,
          this.project,
          this.org,
          employee,
          JSON.stringify(labels),
          JSON.stringify(read),
          JSON.stringify(publish),
          webhookUrl,
          webhookSecretRef,
          this.host,
          now,
          now,
        );
      }
      this.store.record("client.member_register", employee, null, "external");
      return this.store.one<ClientMemberRow>(
        "SELECT * FROM client_members WHERE project=? AND org=? AND employee=?",
        this.project,
        this.org,
        employee,
      )!;
    });
    return toClientMemberRecord(row);
  }

  getMember(employeeInput: string): ClientMemberRecord | null {
    if (this.store.schemaVersion < BOARD_EXTERNAL_AGENT_SCHEMA_VERSION) return null;
    const employee = name(employeeInput);
    const row = this.store.one<ClientMemberRow>(
      "SELECT * FROM client_members WHERE project=? AND org=? AND employee=?",
      this.project,
      this.org,
      employee,
    );
    return row ? toClientMemberRecord(row) : null;
  }

  listMembers(): ClientMemberRecord[] {
    if (this.store.schemaVersion < BOARD_EXTERNAL_AGENT_SCHEMA_VERSION) return [];
    return this.store
      .all<ClientMemberRow>(
        "SELECT * FROM client_members WHERE project=? AND org=? ORDER BY employee ASC",
        this.project,
        this.org,
      )
      .map(toClientMemberRecord);
  }

  /**
   * Inspect per-member unread event backlog (count + earliest unread event seq).
   * Counts events in the member's read scope with seq > cursor_seq authored by others.
   */
  backlog(employeeFilter?: string): BacklogEntry[] {
    requireClientSchema(this.store);
    const target = employeeFilter !== undefined ? name(employeeFilter) : undefined;
    const creds = target
      ? this.store.all<CredentialRow>(
          "SELECT * FROM client_credentials WHERE project=? AND org=? AND employee=? AND revoked_at IS NULL ORDER BY created_at DESC",
          this.project,
          this.org,
          target,
        )
      : this.store.all<CredentialRow>(
          "SELECT * FROM client_credentials WHERE project=? AND org=? AND revoked_at IS NULL ORDER BY employee ASC, created_at DESC",
          this.project,
          this.org,
        );

    const out: BacklogEntry[] = [];
    for (const cred of creds) {
      const binding = this.store.one<{ scope: string }>(
        "SELECT scope FROM member_bindings WHERE project=? AND org=? AND agent=?",
        this.project,
        this.org,
        cred.employee,
      );
      const readTopics = binding ? parseScope(binding.scope).read : [];
      const rows = this.store.all<{ seq: number; fact: string }>(
        "SELECT seq, fact FROM events WHERE project=? AND seq>? ORDER BY seq ASC",
        this.project,
        cred.cursor_seq,
      );
      let unreadCount = 0;
      let earliestSeq: number | null = null;
      let latestSeq: number | null = null;
      for (const r of rows) {
        const fact = JSON.parse(r.fact) as Fact;
        if (fact.author === cred.employee) continue;
        if (!readTopics.includes(fact.topic)) continue;
        unreadCount++;
        if (earliestSeq === null) earliestSeq = r.seq;
        latestSeq = r.seq;
      }
      out.push({
        employee: cred.employee,
        credentialId: cred.id,
        cursorSeq: cred.cursor_seq,
        unreadCount,
        earliestSeq,
        latestSeq,
      });
    }
    return out;
  }
}
