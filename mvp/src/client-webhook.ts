import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import type { Board } from "./board";
import { ContractError } from "./contracts-v2";
import { name } from "./contracts";
import {
  resolveSecretRef,
  validateSecretRef,
} from "./external";
import type { ClientRegistry } from "./client-auth";
import {
  BOARD_EXTERNAL_AGENT_SCHEMA_VERSION,
  migrationCommand,
  type Store,
} from "./storage";
import type { Fact } from "./types";
import * as router from "./router";

export const WEBHOOK_MAX_ATTEMPTS = 5;
export const WEBHOOK_BACKOFF_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000] as const;
export const WEBHOOK_TIMESTAMP_SKEW_MS = 5 * 60 * 1000;

export function requireExternalAgentSchema(store: Store) {
  if (store.schemaVersion < BOARD_EXTERNAL_AGENT_SCHEMA_VERSION) {
    throw new ContractError(
      "SCHEMA_UPGRADE_REQUIRED",
      "external agent gateway requires board schema v" +
        BOARD_EXTERNAL_AGENT_SCHEMA_VERSION +
        " (current v" +
        store.schemaVersion +
        "); stop writers and run: " +
        migrationCommand(store.path),
    );
  }
}

function secretOk(secret: unknown): secret is string {
  return typeof secret === "string" && secret.length >= 16 && secret.length <= 256 && !secret.includes("\0");
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new ContractError("INVALID_CONTRACT", "invalid IPv4 address");
  }
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!;
}

function inCidrV4(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

/** Returns true when the IP must not be used as a webhook target. */
/** Expand IPv4-mapped IPv6 (::ffff:d.d.d.d or ::ffff:7f00:1) to dotted IPv4, or null. */
export function ipv4MappedToV4(ip: string): string | null {
  const normalized = ip.toLowerCase();
  if (!normalized.startsWith("::ffff:")) return null;
  const rest = normalized.slice("::ffff:".length);
  if (isIP(rest) === 4) return rest;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
  if (!hex) return null;
  const hi = Number.parseInt(hex[1]!, 16);
  const lo = Number.parseInt(hex[2]!, 16);
  if (!Number.isInteger(hi) || !Number.isInteger(lo) || hi < 0 || hi > 0xffff || lo < 0 || lo > 0xffff) {
    return null;
  }
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isBlockedIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    if (inCidrV4(ip, "0.0.0.0", 8)) return true;
    if (inCidrV4(ip, "10.0.0.0", 8)) return true;
    if (inCidrV4(ip, "127.0.0.0", 8)) return true;
    if (inCidrV4(ip, "169.254.0.0", 16)) return true;
    if (inCidrV4(ip, "172.16.0.0", 12)) return true;
    if (inCidrV4(ip, "192.168.0.0", 16)) return true;
    if (inCidrV4(ip, "100.64.0.0", 10)) return true;
    if (inCidrV4(ip, "198.18.0.0", 15)) return true;
    if (inCidrV4(ip, "224.0.0.0", 4)) return true;
    if (ip === "255.255.255.255") return true;
    return false;
  }
  if (version === 6) {
    const normalized = ip.toLowerCase();
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // ULA
    if (
      normalized.startsWith("fe8") ||
      normalized.startsWith("fe9") ||
      normalized.startsWith("fea") ||
      normalized.startsWith("feb")
    ) {
      return true; // link-local fe80::/10
    }
    const mapped = ipv4MappedToV4(normalized);
    if (mapped) return isBlockedIp(mapped);
    return false;
  }
  // Some stacks hand us IPv4-mapped forms that isIP() does not classify as 6.
  const mapped = ipv4MappedToV4(ip.toLowerCase());
  if (mapped) return isBlockedIp(mapped);
  return true;
}

export interface WebhookUrlCheckOptions {
  /** Test-only: allow https://127.0.0.1/ (and resolved loopback). Never loaded from config files. */
  allowLoopback?: boolean;
  /** Test-only: override DNS resolution used by assertSafeWebhookUrl. */
  lookupImpl?: (hostname: string) => Promise<{ address: string; family: number }[]>;
}

/**
 * Validate webhook URL policy before registration or delivery.
 * Requires https, rejects credentials in URL, and blocks private/loopback/link-local/metadata addresses.
 */
export async function assertSafeWebhookUrl(
  rawUrl: string,
  options: WebhookUrlCheckOptions = {},
): Promise<URL> {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.length > 2048) {
    throw new ContractError("INVALID_CONTRACT", "invalid webhook url");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ContractError("INVALID_CONTRACT", "invalid webhook url");
  }
  if (url.protocol !== "https:") {
    throw new ContractError("INVALID_CONTRACT", "webhook url must use https");
  }
  if (url.username || url.password) {
    throw new ContractError("INVALID_CONTRACT", "webhook url must not include credentials");
  }
  const host = url.hostname;
  if (!host) throw new ContractError("INVALID_CONTRACT", "invalid webhook url");
  if (host.toLowerCase() === "metadata.google.internal" || host.toLowerCase().endsWith(".metadata.google.internal")) {
    throw new ContractError("INVALID_CONTRACT", "webhook url target is blocked");
  }

  const addresses: string[] = [];
  if (isIP(host)) {
    addresses.push(host);
  } else {
    let records: { address: string; family: number }[];
    try {
      records = options.lookupImpl
        ? await options.lookupImpl(host)
        : await lookup(host, { all: true, verbatim: true });
    } catch {
      throw new ContractError("INVALID_CONTRACT", "webhook url host could not be resolved");
    }
    if (!records.length) {
      throw new ContractError("INVALID_CONTRACT", "webhook url host could not be resolved");
    }
    for (const r of records) addresses.push(r.address);
  }

  for (const addr of addresses) {
    if (isBlockedIp(addr)) {
      if (options.allowLoopback && isAllowedLoopbackAddr(addr)) {
        continue;
      }
      throw new ContractError("INVALID_CONTRACT", "webhook url target is blocked");
    }
  }
  return url;
}

function isAllowedLoopbackAddr(addr: string): boolean {
  if (addr === "127.0.0.1" || addr === "::1") return true;
  if (inCidrV4Safe(addr, "127.0.0.0", 8)) return true;
  const mapped = ipv4MappedToV4(addr.toLowerCase());
  return mapped != null && inCidrV4Safe(mapped, "127.0.0.0", 8);
}

function inCidrV4Safe(ip: string, base: string, bits: number): boolean {
  try {
    return isIP(ip) === 4 && inCidrV4(ip, base, bits);
  } catch {
    return false;
  }
}

export function signWebhookBody(
  secret: string,
  timestamp: number,
  deliveryId: string,
  rawBody: string,
): string {
  if (!secretOk(secret)) throw new ContractError("INVALID_CONTRACT", "invalid webhook secret");
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new ContractError("INVALID_CONTRACT", "invalid webhook timestamp");
  }
  if (typeof deliveryId !== "string" || !deliveryId || deliveryId.length > 128) {
    throw new ContractError("INVALID_CONTRACT", "invalid delivery id");
  }
  const material = String(timestamp) + "." + deliveryId + "." + rawBody;
  return createHmac("sha256", secret).update(material, "utf8").digest("hex");
}

export function verifyWebhookSignature(
  secret: string,
  timestamp: number,
  deliveryId: string,
  rawBody: string,
  signature: string,
  now = Date.now(),
  skewMs = WEBHOOK_TIMESTAMP_SKEW_MS,
): void {
  if (!secretOk(secret)) throw new ContractError("FORBIDDEN", "invalid webhook secret");
  if (typeof signature !== "string" || !/^[0-9a-f]{64}$/i.test(signature)) {
    throw new ContractError("FORBIDDEN", "invalid webhook signature");
  }
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new ContractError("FORBIDDEN", "invalid webhook timestamp");
  }
  if (Math.abs(now - timestamp) > skewMs) {
    throw new ContractError("FORBIDDEN", "webhook timestamp skew too large");
  }
  const expected = signWebhookBody(secret, timestamp, deliveryId, rawBody);
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(signature, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new ContractError("FORBIDDEN", "invalid webhook signature");
  }
}

export interface WebhookMemberRow {
  employee: string;
  webhook_url: string;
  webhook_secret_ref: string;
  read_topics: string;
}

interface OutboxRow {
  delivery_id: string;
  project: string;
  org: string;
  employee: string;
  seq: number;
  fact_id: string;
  body: string;
  attempts: number;
  next_attempt_at: number;
  status: string;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface WebhookDispatcherOptions {
  board: Board;
  registry: ClientRegistry;
  /** Test-only loopback allow switch; never read from configuration files. */
  allowLoopbackWebhook?: boolean;
  now?: () => number;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  log?: (entry: { op: string; employee?: string; ok: boolean; code?: string }) => void;
}

/**
 * Outbound webhook delivery loop. Lives in the gateway process only.
 * delivered_seq is independent from client_credentials.cursor_seq.
 */
export class WebhookDispatcher {
  private readonly board: Board;
  private readonly registry: ClientRegistry;
  private readonly store: Store;
  private readonly allowLoopback: boolean;
  private readonly clock: () => number;
  private readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  private readonly log?: WebhookDispatcherOptions["log"];
  private timer: ReturnType<typeof setInterval> | null = null;
  private unwatch: (() => void) | null = null;
  private running = false;
  private pendingTick = false;

  constructor(options: WebhookDispatcherOptions) {
    this.board = options.board;
    this.registry = options.registry;
    this.store = options.board.storeHandle();
    requireExternalAgentSchema(this.store);
    this.allowLoopback = options.allowLoopbackWebhook === true;
    this.clock = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.log = options.log;
  }

  start(intervalMs = 1000) {
    if (this.timer) return;
    this.unwatch = this.board.onWake(() => {
      void this.tick();
    });
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.unwatch) {
      this.unwatch();
      this.unwatch = null;
    }
  }

  async tick(): Promise<void> {
    if (this.running) {
      this.pendingTick = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.pendingTick = false;
        this.enqueueNewEvents();
        await this.deliverDue();
      } while (this.pendingTick);
    } finally {
      this.running = false;
    }
  }

  /** Visible backlog of failed/pending webhook deliveries for an employee. */
  backlog(employee: string): {
    employee: string;
    deliveredSeq: number;
    pending: number;
    failed: number;
  } {
    requireExternalAgentSchema(this.store);
    const who = name(employee);
    const state = this.store.one<{ delivered_seq: number }>(
      "SELECT delivered_seq FROM client_webhook_state WHERE project=? AND org=? AND employee=?",
      this.registry.project,
      this.registry.org,
      who,
    );
    const pending = this.store.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM client_webhook_outbox WHERE project=? AND org=? AND employee=? AND status='pending'",
      this.registry.project,
      this.registry.org,
      who,
    );
    const failed = this.store.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM client_webhook_outbox WHERE project=? AND org=? AND employee=? AND status='failed'",
      this.registry.project,
      this.registry.org,
      who,
    );
    return {
      employee: who,
      deliveredSeq: state?.delivered_seq ?? 0,
      pending: pending?.n ?? 0,
      failed: failed?.n ?? 0,
    };
  }

  private listWebhookMembers(): WebhookMemberRow[] {
    return this.store.all<WebhookMemberRow>(
      `SELECT employee, webhook_url, webhook_secret_ref, read_topics
       FROM client_members
       WHERE project=? AND org=? AND origin='external'
         AND webhook_url IS NOT NULL AND webhook_secret_ref IS NOT NULL`,
      this.registry.project,
      this.registry.org,
    );
  }

  private enqueueNewEvents() {
    const members = this.listWebhookMembers();
    if (!members.length) return;
    const latestSeq = router.cursor(this.store);
    const now = this.clock();
    this.store.write(() => {
      for (const member of members) {
        // Always enqueue for configured members; deliverOne cancels if ineligible
        // so the outbox row is marked cancelled (revoked|expired|disabled) without retry.
        let state = this.store.one<{ delivered_seq: number }>(
          "SELECT delivered_seq FROM client_webhook_state WHERE project=? AND org=? AND employee=?",
          this.registry.project,
          this.registry.org,
          member.employee,
        );
        if (!state) {
          this.store.run(
            "INSERT INTO client_webhook_state(project, org, employee, delivered_seq) VALUES (?,?,?,0)",
            this.registry.project,
            this.registry.org,
            member.employee,
          );
          state = { delivered_seq: 0 };
        }
        const readTopics = JSON.parse(member.read_topics) as string[];
        const rows = this.store.all<{ seq: number; fact: string }>(
          "SELECT seq, fact FROM events WHERE project=? AND seq>? ORDER BY seq ASC LIMIT 200",
          this.registry.project,
          state.delivered_seq,
        );
        let maxQueued = state.delivered_seq;
        for (const row of rows) {
          const fact = JSON.parse(row.fact) as Fact;
          if (fact.author === member.employee) {
            maxQueued = Math.max(maxQueued, row.seq);
            continue;
          }
          if (!readTopics.includes(fact.topic)) {
            maxQueued = Math.max(maxQueued, row.seq);
            continue;
          }
          const existing = this.store.one<{ delivery_id: string }>(
            "SELECT delivery_id FROM client_webhook_outbox WHERE project=? AND org=? AND employee=? AND seq=?",
            this.registry.project,
            this.registry.org,
            member.employee,
            row.seq,
          );
          if (existing) {
            maxQueued = Math.max(maxQueued, row.seq);
            continue;
          }
          const deliveryId = randomBytes(16).toString("hex");
          const payload = {
            delivery_id: deliveryId,
            seq: row.seq,
            fact: fact,
            timestamp: now,
          };
          const body = JSON.stringify(payload);
          this.store.run(
            `INSERT INTO client_webhook_outbox(
              delivery_id, project, org, employee, seq, fact_id, body,
              attempts, next_attempt_at, status, last_error, created_at, updated_at
            ) VALUES (?,?,?,?,?,?,?,0,?,'pending',NULL,?,?)`,
            deliveryId,
            this.registry.project,
            this.registry.org,
            member.employee,
            row.seq,
            fact.id,
            body,
            now,
            now,
            now,
          );
          maxQueued = Math.max(maxQueued, row.seq);
        }
        if (maxQueued > state.delivered_seq) {
          // Advance the enqueue watermark only; client cursor is untouched.
          // delivered_seq here means "queued through seq", final success tracked per outbox row.
          this.store.run(
            "UPDATE client_webhook_state SET delivered_seq=? WHERE project=? AND org=? AND employee=? AND delivered_seq<?",
            maxQueued,
            this.registry.project,
            this.registry.org,
            member.employee,
            maxQueued,
          );
        }
        void latestSeq;
      }
    });
  }

  private async deliverDue() {
    const now = this.clock();
    const due = this.store.all<OutboxRow>(
      `SELECT * FROM client_webhook_outbox
       WHERE project=? AND org=? AND status='pending' AND next_attempt_at<=?
       ORDER BY seq ASC LIMIT 50`,
      this.registry.project,
      this.registry.org,
      now,
    );
    for (const item of due) {
      await this.deliverOne(item);
    }
  }

  /**
   * Before each delivery: require a live, enabled member with at least one
   * unrevoked, unexpired network credential. Reasons are revoked | expired | disabled.
   */
  webhookRecipientStatus(employee: string): { ok: true } | { ok: false; reason: "revoked" | "expired" | "disabled" } {
    requireExternalAgentSchema(this.store);
    const who = name(employee);
    const now = this.clock();
    const live = this.store.one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM contract_appointments
       WHERE project=? AND org=? AND agent=? AND revoked_at IS NULL`,
      this.registry.project,
      this.registry.org,
      who,
    );
    if (!live || live.n < 1) return { ok: false, reason: "revoked" };

    const agentRow = this.store.one<{ mode: string }>(
      "SELECT mode FROM agents WHERE project=? AND agent=?",
      this.registry.project,
      who,
    );
    if (!agentRow || agentRow.mode !== "active") return { ok: false, reason: "disabled" };

    if (this.store.schemaVersion >= 8) {
      const profileRow = this.store.one<{ paused_at: number | null }>(
        "SELECT paused_at FROM recruitment_profiles WHERE project=? AND org=? AND agent=?",
        this.registry.project,
        this.registry.org,
        who,
      );
      if (profileRow && profileRow.paused_at !== null) return { ok: false, reason: "disabled" };
    }

    const networkCreds = this.store.all<{ revoked_at: number | null; expires_at: number | null }>(
      `SELECT revoked_at, expires_at FROM client_credentials
       WHERE project=? AND org=? AND employee=? AND channel='network'`,
      this.registry.project,
      this.registry.org,
      who,
    );
    if (!networkCreds.length) return { ok: false, reason: "revoked" };
    const open = networkCreds.filter((c) => c.revoked_at === null);
    if (!open.length) return { ok: false, reason: "revoked" };
    const valid = open.some((c) => c.expires_at == null || c.expires_at > now);
    if (!valid) return { ok: false, reason: "expired" };
    return { ok: true };
  }

  private cancelDelivery(item: OutboxRow, reason: "revoked" | "expired" | "disabled") {
    const now = this.clock();
    this.store.write(() => {
      this.store.run(
        `UPDATE client_webhook_outbox
         SET status='cancelled', last_error=?, updated_at=?
         WHERE delivery_id=? AND status='pending'`,
        reason,
        now,
        item.delivery_id,
      );
    });
    this.log?.({ op: "webhook", employee: item.employee, ok: false, code: "CANCELLED_" + reason.toUpperCase() });
  }

  private async deliverOne(item: OutboxRow) {
    const eligibility = this.webhookRecipientStatus(item.employee);
    if (!eligibility.ok) {
      this.cancelDelivery(item, eligibility.reason);
      return;
    }
    const member = this.store.one<WebhookMemberRow>(
      `SELECT employee, webhook_url, webhook_secret_ref, read_topics
       FROM client_members WHERE project=? AND org=? AND employee=?`,
      item.project,
      item.org,
      item.employee,
    );
    if (!member?.webhook_url || !member.webhook_secret_ref) {
      this.markAttempt(item, false, "webhook not configured");
      return;
    }
    try {
      await assertSafeWebhookUrl(member.webhook_url, { allowLoopback: this.allowLoopback });
      validateSecretRef(member.webhook_secret_ref);
      const secret = resolveSecretRef(member.webhook_secret_ref);
      if (!secretOk(secret)) throw new ContractError("INVALID_CONTRACT", "unresolved webhook secret");
      const timestamp = this.clock();
      const signature = signWebhookBody(secret, timestamp, item.delivery_id, item.body);
      const response = await this.fetchImpl(member.webhook_url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-NB-Timestamp": String(timestamp),
          "X-NB-Delivery": item.delivery_id,
          "X-NB-Signature": signature,
        },
        body: item.body,
        redirect: "manual",
      });
      if (response.status >= 300 && response.status < 400) {
        this.markAttempt(item, false, "redirect refused");
        this.log?.({ op: "webhook", employee: item.employee, ok: false, code: "REDIRECT" });
        return;
      }
      if (!response.ok) {
        this.markAttempt(item, false, "http " + response.status);
        this.log?.({ op: "webhook", employee: item.employee, ok: false, code: "HTTP_" + response.status });
        return;
      }
      this.markAttempt(item, true);
      this.log?.({ op: "webhook", employee: item.employee, ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.markAttempt(item, false, message.slice(0, 300));
      this.log?.({ op: "webhook", employee: item.employee, ok: false, code: "ERROR" });
    }
  }

  private markAttempt(item: OutboxRow, ok: boolean, error?: string) {
    const now = this.clock();
    this.store.write(() => {
      if (ok) {
        this.store.run(
          "UPDATE client_webhook_outbox SET status='delivered', attempts=attempts+1, updated_at=?, last_error=NULL WHERE delivery_id=?",
          now,
          item.delivery_id,
        );
        return;
      }
      const attempts = item.attempts + 1;
      if (attempts >= WEBHOOK_MAX_ATTEMPTS) {
        this.store.run(
          "UPDATE client_webhook_outbox SET status='failed', attempts=?, last_error=?, updated_at=? WHERE delivery_id=?",
          attempts,
          error ?? "failed",
          now,
          item.delivery_id,
        );
        return;
      }
      const delay = WEBHOOK_BACKOFF_MS[Math.min(attempts - 1, WEBHOOK_BACKOFF_MS.length - 1)]!;
      this.store.run(
        "UPDATE client_webhook_outbox SET attempts=?, next_attempt_at=?, last_error=?, updated_at=? WHERE delivery_id=?",
        attempts,
        now + delay,
        error ?? "failed",
        now,
        item.delivery_id,
      );
    });
  }
}

/** Stable hash helper exported for tests. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
