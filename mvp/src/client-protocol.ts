import type { Board } from "./board";
import { name } from "./contracts";
import { ContractError } from "./contracts-v2";
import type { Goals } from "./goals";
import type { Membership } from "./neo/membership";
import * as router from "./router";
import { isNewProjectPayload } from "./identity";
import { defaultTier } from "./notify";
import { Recruitment, type PostDemandInput, type RequestSpawnInput } from "./recruitment";
import type { Filter, Result } from "./types";
import {
  CLIENT_PROTOCOL_VERSION,
  ClientRegistry,
  type AuthenticatedClient,
} from "./client-auth";
import type { KnowledgeHandover } from "./handover";
import type { Project } from "./project";

export const MAX_FRAME_BYTES = 64 * 1024;

export const FORBIDDEN_IDENTITY_KEYS = [
  "author",
  "employee",
  "agent",
  "session",
  "role",
  "read",
  "publish",
  "capabilities",
];

export interface WireRequest {
  v?: unknown;
  id?: unknown;
  op?: unknown;
  token?: unknown;
  [key: string]: unknown;
}

export function errorOf(err: unknown): { code: string; message: string } {
  if (err instanceof ContractError) {
    return { code: err.code, message: err.message };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes("SCHEMA_UPGRADE_REQUIRED")) {
    return { code: "SCHEMA_UPGRADE_REQUIRED", message };
  }
  if (message.includes("idempotency conflict")) {
    return { code: "IDEMPOTENCY_CONFLICT", message };
  }
  if (message.includes("denied") || message.includes("FORBIDDEN")) {
    return { code: "FORBIDDEN", message };
  }
  return { code: "ERROR", message };
}

export function assertAllowedKeys(obj: Record<string, unknown>, allowed: string[]) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_IDENTITY_KEYS.includes(key)) {
      throw new ContractError(
        "FORBIDDEN",
        "client request cannot supply identity or privilege field: " + key,
      );
    }
    if (!allowed.includes(key)) {
      throw new ContractError("INVALID_CONTRACT", "unexpected field: " + key);
    }
  }
}

export function requireString(value: unknown, field: string, maxLen = 16384): string {
  if (typeof value !== "string" || !value.length || value.length > maxLen || value.includes("\0")) {
    throw new ContractError("INVALID_CONTRACT", "invalid " + field);
  }
  return value;
}

export function requireKey(value: unknown, field = "key"): string {
  const s = requireString(value, field, 160).trim();
  if (!s) throw new ContractError("INVALID_CONTRACT", "invalid " + field);
  return s;
}

export function parseFilters(req: WireRequest): Filter[] {
  if (Array.isArray(req.all)) {
    if (!req.all.length || req.all.length > 16) {
      throw new ContractError("INVALID_CONTRACT", "invalid subscription filters");
    }
    return req.all.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new ContractError("INVALID_CONTRACT", "invalid filter");
      }
      const f = item as Record<string, unknown>;
      for (const k of Object.keys(f)) {
        if (!["topic", "type", "from"].includes(k)) {
          throw new ContractError("INVALID_CONTRACT", "invalid filter field: " + k);
        }
      }
      const out: Filter = {
        topic: name(requireString(f.topic, "topic", 120)),
        type: name(requireString(f.type, "type", 120)),
      };
      if (f.from !== undefined) out.from = name(requireString(f.from, "from", 120));
      return out;
    });
  }
  if (req.topic !== undefined && req.type !== undefined) {
    const out: Filter = {
      topic: name(requireString(req.topic, "topic", 120)),
      type: name(requireString(req.type, "type", 120)),
    };
    if (req.from !== undefined) out.from = name(requireString(req.from, "from", 120));
    return [out];
  }
  throw new ContractError("INVALID_CONTRACT", "subscription requires all[] or topic+type");
}

export function parseArtifacts(value: unknown): Result["artifacts"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 32) {
    throw new ContractError("INVALID_CONTRACT", "invalid artifacts");
  }
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ContractError("INVALID_CONTRACT", "invalid artifact");
    }
    const a = item as Record<string, unknown>;
    return {
      uri: requireString(a.uri, "artifact.uri", 512),
      version: requireString(a.version, "artifact.version", 120),
    };
  });
}

export type TransportKind = "socket" | "network";

export interface ClientProtocolOptions {
  board: Board;
  membership: Membership;
  registry: ClientRegistry;
  goals?: Goals;
  knowledge?: KnowledgeHandover;
  knowledgeProject?: Project;
}

export type ProtocolOutcome =
  | { kind: "data"; data: unknown; employee?: string }
  | {
      kind: "watch";
      employee: string;
      credentialId: string;
      cursor: number;
      topic?: string;
      ack: boolean;
      token: string;
    }
  | { kind: "leave"; data: { left: true; employee: string; credentialId: string } };

/**
 * Transport-agnostic client operation dispatcher (D1).
 * Unix socket host and network gateway both call this.
 */
export class ClientProtocol {
  readonly board: Board;
  readonly membership: Membership;
  readonly registry: ClientRegistry;
  readonly goals?: Goals;
  readonly knowledge?: KnowledgeHandover;
  readonly knowledgeProject?: Project;

  constructor(options: ClientProtocolOptions) {
    this.board = options.board;
    this.membership = options.membership;
    this.registry = options.registry;
    this.goals = options.goals;
    this.knowledge = options.knowledge;
    this.knowledgeProject = options.knowledgeProject;
  }

  redeemJoin(
    req: WireRequest,
    options: { channel: TransportKind; ttlMs?: number },
  ): { data: unknown; employee: string } {
    assertAllowedKeys(req, ["v", "id", "op", "invite", "displayName", "initialCursor"]);
    const invite = requireString(req.invite, "invite", 256);
    const displayName =
      req.displayName !== undefined ? requireString(req.displayName, "displayName", 120) : undefined;
    const initialCursor =
      req.initialCursor !== undefined
        ? typeof req.initialCursor === "number"
          ? req.initialCursor
          : (() => {
              throw new ContractError("INVALID_CONTRACT", "invalid initialCursor");
            })()
        : undefined;
    const res = this.registry.redeemInvite(invite, {
      displayName,
      initialCursor,
      channel: options.channel,
      ttlMs: options.ttlMs,
    });
    return { data: res, employee: res.member.employee };
  }


  private recruitmentFor(auth: AuthenticatedClient): Recruitment {
    if (this.membership.org !== auth.org || this.membership.project !== auth.project) {
      throw new ContractError("FORBIDDEN", "credential organization does not match this host");
    }
    return new Recruitment(this.board, this.membership);
  }

  private demandInput(req: WireRequest): PostDemandInput {
    const caps = req.capabilitiesRequired;
    if (!Array.isArray(caps) || caps.some((c) => typeof c !== "string")) {
      throw new ContractError("INVALID_CONTRACT", "capabilitiesRequired must be a string array");
    }
    if (typeof req.workload !== "number" || typeof req.budgetMicroUSD !== "number") {
      throw new ContractError("INVALID_CONTRACT", "workload and budgetMicroUSD must be numbers");
    }
    const input: PostDemandInput = {
      demandKey: requireKey(req.demandKey, "demandKey"),
      role: name(requireString(req.demandRole, "demandRole", 120)),
      responsibilities: requireString(req.responsibilities, "responsibilities", 4096),
      capabilities: caps as string[],
      workload: req.workload,
      budgetMicroUSD: req.budgetMicroUSD,
      acceptanceCriteria: requireString(req.acceptanceCriteria, "acceptanceCriteria", 4096),
    };
    if (req.estimatedCalls !== undefined) {
      if (typeof req.estimatedCalls !== "number") {
        throw new ContractError("INVALID_CONTRACT", "estimatedCalls must be a number");
      }
      input.estimatedCalls = req.estimatedCalls;
    }
    return input;
  }

  /** G3: recruitment ops. Authorization is entirely #4 Recruitment; identity comes from the credential. */
  private dispatchRecruit(auth: AuthenticatedClient, op: string, req: WireRequest): unknown {
    const actor = auth.employee;
    const demandKeys = [
      "demandKey",
      "demandRole",
      "responsibilities",
      "capabilitiesRequired",
      "workload",
      "budgetMicroUSD",
      "estimatedCalls",
      "acceptanceCriteria",
    ];
    if (op === "recruit.post") {
      assertAllowedKeys(req, ["v", "id", "op", "token", ...demandKeys]);
      const rec = this.recruitmentFor(auth);
      return rec.postDemand(actor, this.demandInput(req));
    }
    if (op === "recruit.staff") {
      assertAllowedKeys(req, ["v", "id", "op", "token", ...demandKeys, "spawn", "offerTtlMs"]);
      const rec = this.recruitmentFor(auth);
      const input = this.demandInput(req);
      let spawn: RequestSpawnInput | undefined;
      if (req.spawn !== undefined) {
        if (!req.spawn || typeof req.spawn !== "object" || Array.isArray(req.spawn)) {
          throw new ContractError("INVALID_CONTRACT", "invalid spawn");
        }
        const sp = req.spawn as Record<string, unknown>;
        for (const k of Object.keys(sp)) {
          if (!["employee", "name", "read", "publish"].includes(k)) {
            throw new ContractError("INVALID_CONTRACT", "unexpected spawn field: " + k);
          }
        }
        spawn = { employee: name(requireString(sp.employee, "spawn.employee", 120)) };
        if (sp.name !== undefined) spawn.name = requireString(sp.name, "spawn.name", 120);
        for (const f of ["read", "publish"] as const) {
          if (sp[f] !== undefined) {
            if (!Array.isArray(sp[f]) || (sp[f] as unknown[]).some((x) => typeof x !== "string")) {
              throw new ContractError("INVALID_CONTRACT", "spawn." + f + " must be a string array");
            }
            spawn[f] = sp[f] as string[];
          }
        }
      }
      const options = this.offerOptions(req);
      const { posting, created } = rec.postDemand(actor, input);
      const terminal = (st: string) => st === "filled" || st === "spawning" || st === "pending_approval";
      if (terminal(posting.status)) {
        return {
          outcome: posting.status,
          created,
          spawned: false,
          reason: posting.approvalReason ?? undefined,
          posting,
        };
      }
      const matched = rec.matchAndOffer(actor, posting.id, options);
      if (terminal(matched.posting.status)) {
        return {
          outcome: matched.posting.status,
          created,
          spawned: false,
          reason: matched.posting.approvalReason ?? undefined,
          posting: matched.posting,
        };
      }
      if (matched.matched) {
        return { outcome: "offered", created, spawned: false, offer: matched.offer, posting: matched.posting };
      }
      if (!spawn) {
        return { outcome: "open", created, spawned: false, posting: matched.posting };
      }
      // No host spawner is configured on the gateway, so requestSpawn finishes before its promise settles.
      const spawned = this.settleSync(rec.requestSpawn(actor, posting.id, spawn));
      if (spawned.status === "idle_available") {
        const retry = rec.matchAndOffer(actor, posting.id, options);
        if (terminal(retry.posting.status)) {
          return {
            outcome: retry.posting.status,
            created,
            spawned: false,
            reason: retry.posting.approvalReason ?? undefined,
            posting: retry.posting,
          };
        }
        return {
          outcome: retry.matched ? "offered" : "open",
          created,
          spawned: false,
          offer: retry.matched ? retry.offer : undefined,
          posting: retry.posting,
        };
      }
      return {
        outcome: spawned.status,
        created,
        spawned: spawned.spawned,
        reason: spawned.reason,
        member: spawned.member,
        posting: spawned.posting,
      };
    }
    if (op === "recruit.offer") {
      assertAllowedKeys(req, ["v", "id", "op", "token", "postingId", "offerTtlMs"]);
      const rec = this.recruitmentFor(auth);
      const postingId = requireString(req.postingId, "postingId", 128);
      return rec.matchAndOffer(actor, postingId, this.offerOptions(req));
    }
    // recruit.list
    assertAllowedKeys(req, ["v", "id", "op", "token", "status", "postingId"]);
    const rec = this.recruitmentFor(auth);
    rec.assertAuthorizedPoster(actor);
    const status = req.status !== undefined ? requireString(req.status, "status", 40) : undefined;
    const postings = rec.listPostings(status as Parameters<Recruitment["listPostings"]>[0]);
    const postingId = req.postingId !== undefined ? requireString(req.postingId, "postingId", 128) : undefined;
    const selected = postingId ? postings.filter((x) => x.id === postingId) : postings;
    return {
      postings: selected.map((posting) => ({ posting, applications: rec.listApplications(posting.id) })),
    };
  }

  private offerOptions(req: WireRequest): { offerTtlMs?: number } {
    if (req.offerTtlMs === undefined) return {};
    if (typeof req.offerTtlMs !== "number") {
      throw new ContractError("INVALID_CONTRACT", "offerTtlMs must be a number");
    }
    return { offerTtlMs: req.offerTtlMs };
  }

  /**
   * Read a promise whose work finished synchronously (requestSpawn without a host spawner
   * never awaits). Bun.peek returns the value of a fulfilled promise without waiting.
   */
  private settleSync<T>(promise: Promise<T>): T {
    const peek = (Bun as unknown as { peek?: { (p: Promise<T>): unknown; status?: (p: Promise<unknown>) => string } }).peek;
    if (!peek) throw new ContractError("STATE_CONFLICT", "recruitment spawn result unavailable");
    const status = peek.status ? peek.status(promise) : undefined;
    let value: unknown;
    try {
      value = peek(promise);
    } catch (error) {
      if (status === "rejected" || status === undefined) throw error;
      throw error;
    }
    if (status !== undefined && status !== "fulfilled") {
      throw new ContractError("STATE_CONFLICT", "recruitment spawn did not complete synchronously");
    }
    if (value instanceof Promise) {
      throw new ContractError("STATE_CONFLICT", "recruitment spawn did not complete synchronously");
    }
    return value as T;
  }

  dispatchAuthenticated(
    auth: AuthenticatedClient,
    token: string,
    op: string,
    req: WireRequest,
    transport: TransportKind,
  ): ProtocolOutcome {
    switch (op) {
      case "login": {
        assertAllowedKeys(req, ["v", "id", "op", "token"]);
        return {
          kind: "data",
          employee: auth.employee,
          data: {
            project: auth.project,
            org: auth.org,
            employee: auth.employee,
            role: auth.role,
            generation: auth.generation,
            name: auth.name,
            read: auth.read,
            publish: auth.publish,
            cursor: auth.cursorSeq,
            latestSeq: router.cursor(this.board.storeHandle()),
          },
        };
      }
      case "capabilities": {
        assertAllowedKeys(req, ["v", "id", "op", "token"]);
        return { kind: "data", employee: auth.employee, data: this.registry.capabilities(auth) };
      }
      case "subscribe": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "name", "all", "topic", "type", "from"]);
        const ruleName = name(requireString(req.name, "name", 120));
        const all = parseFilters(req);
        this.membership.assertRead(
          auth.peer,
          all.map((f) => f.topic),
        );
        this.board.subscribe({ agent: auth.employee, name: ruleName, all });
        return { kind: "data", employee: auth.employee, data: { subscribed: ruleName, all } };
      }
      case "unsubscribe": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "name"]);
        const ruleName = name(requireString(req.name, "name", 120));
        this.board.unsubscribe(auth.employee, ruleName);
        return { kind: "data", employee: auth.employee, data: { unsubscribed: ruleName } };
      }
      case "list": {
        assertAllowedKeys(req, ["v", "id", "op", "token"]);
        return {
          kind: "data",
          employee: auth.employee,
          data: { subscriptions: this.registry.listSubscriptions(auth) },
        };
      }
      case "read": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "cursor", "limit", "topic", "ack"]);
        const cursor = req.cursor !== undefined ? Number(req.cursor) : undefined;
        const limit = req.limit !== undefined ? Number(req.limit) : undefined;
        const topic = req.topic !== undefined ? requireString(req.topic, "topic", 120) : undefined;
        const ack = req.ack === true;
        return {
          kind: "data",
          employee: auth.employee,
          data: this.registry.readEvents(auth, { cursor, limit, topic, ack }),
        };
      }
      case "poll": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "cursor", "limit", "topic", "ack"]);
        const cursor = req.cursor !== undefined ? Number(req.cursor) : undefined;
        const limit = req.limit !== undefined ? Number(req.limit) : undefined;
        const topic = req.topic !== undefined ? requireString(req.topic, "topic", 120) : undefined;
        const ack = req.ack !== false;
        const result = this.registry.readEvents(auth, { cursor, limit, topic, ack });
        const backlog = this.registry.backlog(auth.employee)[0] ?? null;
        return { kind: "data", employee: auth.employee, data: { ...result, backlog } };
      }
      case "ack": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "cursor"]);
        if (typeof req.cursor !== "number") {
          throw new ContractError("INVALID_CONTRACT", "cursor must be a number");
        }
        return {
          kind: "data",
          employee: auth.employee,
          data: { cursor: this.registry.ackCursor(auth, req.cursor) },
        };
      }
      case "watch": {
        if (transport !== "socket") {
          throw new ContractError("INVALID_CONTRACT", "watch is only available on unix socket transport");
        }
        assertAllowedKeys(req, ["v", "id", "op", "token", "cursor", "topic", "ack"]);
        const cursor =
          req.cursor !== undefined
            ? typeof req.cursor === "number" && Number.isSafeInteger(req.cursor) && req.cursor >= 0
              ? req.cursor
              : (() => {
                  throw new ContractError("INVALID_CONTRACT", "invalid cursor");
                })()
            : auth.cursorSeq;
        const topic =
          req.topic !== undefined ? name(requireString(req.topic, "topic", 120)) : undefined;
        if (topic !== undefined) this.membership.assertRead(auth.peer, [topic]);
        return {
          kind: "watch",
          employee: auth.employee,
          credentialId: auth.credentialId,
          cursor,
          topic,
          ack: req.ack !== false,
          token,
        };
      }
      case "publish": {
        assertAllowedKeys(req, [
          "v",
          "id",
          "op",
          "token",
          "topic",
          "type",
          "summary",
          "key",
          "previousId",
          "goal",
          "artifacts",
        ]);
        const topic = name(requireString(req.topic, "topic", 120));
        const type = name(requireString(req.type, "type", 120));
        const summary = requireString(req.summary, "summary", 16384);
        const key = requireKey(req.key);
        const previousId =
          req.previousId !== undefined ? requireString(req.previousId, "previousId", 128) : undefined;
        const goal = req.goal !== undefined ? requireString(req.goal, "goal", 128) : undefined;
        const artifacts = parseArtifacts(req.artifacts);
        if (isNewProjectPayload(topic, type, summary)) {
          throw new ContractError("FORBIDDEN", "只有已认证的人类成员可以发布 #新项目#");
        }
        this.membership.assertPublish(auth.peer, topic);
        const fact = this.board.publish(
          auth.employee,
          { topic, type, summary, ...(artifacts ? { artifacts } : {}) },
          key,
          previousId,
          goal,
        );
        const seqRow = this.board
          .storeHandle()
          .one<{ seq: number }>(
            "SELECT seq FROM events WHERE project=? AND id=?",
            auth.project,
            fact.id,
          );
        return {
          kind: "data",
          employee: auth.employee,
          data: { fact, seq: seqRow?.seq ?? router.cursor(this.board.storeHandle()) },
        };
      }
      case "reply": {
        assertAllowedKeys(req, [
          "v",
          "id",
          "op",
          "token",
          "parent",
          "topic",
          "type",
          "summary",
          "key",
          "artifacts",
        ]);
        const parentId = requireString(req.parent, "parent", 128);
        const parent = this.board.facts(auth.employee).find((f) => f.id === parentId);
        if (!parent) {
          throw new ContractError(
            "FORBIDDEN",
            "parent event is not accessible in project " + auth.project,
          );
        }
        const topic =
          req.topic !== undefined ? name(requireString(req.topic, "topic", 120)) : parent.topic;
        const type =
          req.type !== undefined ? name(requireString(req.type, "type", 120)) : "discussion";
        const summary = requireString(req.summary, "summary", 16384);
        const key = requireKey(req.key);
        const artifacts = parseArtifacts(req.artifacts);
        if (isNewProjectPayload(topic, type, summary)) {
          throw new ContractError("FORBIDDEN", "只有已认证的人类成员可以发布 #新项目#");
        }
        this.membership.assertPublish(auth.peer, topic);
        // Reply permissions depend only on the type (and goal terminal summary), not the topic.
        // Stored replies are routed by the same type rules unless a custom classifier is configured.
        const tier = defaultTier({ topic: "room", type, summary });
        if (tier === "critical") {
          throw new ContractError(
            "FORBIDDEN",
            "reply_critical_forbidden: critical type " + type +
              " cannot be sent as a reply; publish approval and decision events as top-level events",
          );
        }
        if (tier === "work") {
          const store = this.board.storeHandle();
          const hasClientMembers = !!store.one(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='client_members'",
          );
          const external =
            hasClientMembers &&
            !!store.one(
              "SELECT 1 FROM client_members WHERE project=? AND org=? AND employee=? AND origin='external' LIMIT 1",
              auth.project,
              auth.org,
              auth.employee,
            );
          if (external) {
            throw new ContractError(
              "FORBIDDEN",
              "reply_external_work_forbidden: external members can only reply with discussion-level types; " +
                type + " is work-level",
            );
          }
        }
        const fact = this.board.reply(
          auth.employee,
          parent.id,
          { topic, type, summary, ...(artifacts ? { artifacts } : {}) },
          key,
        );
        const seqRow = this.board
          .storeHandle()
          .one<{ seq: number }>(
            "SELECT seq FROM events WHERE project=? AND id=?",
            auth.project,
            fact.id,
          );
        return {
          kind: "data",
          employee: auth.employee,
          data: { fact, seq: seqRow?.seq ?? router.cursor(this.board.storeHandle()) },
        };
      }
      case "claim": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "goal", "task", "key"]);
        if (!this.goals) throw new ContractError("INVALID_CONTRACT", "goals not attached to host");
        const goal = name(requireString(req.goal, "goal", 120));
        const task = name(requireString(req.task, "task", 120));
        const key = requireKey(req.key ?? crypto.randomUUID());
        const result = this.goals.command(auth.employee, `CLAIM ${goal} ${task}`, key);
        const leaseToken = /token=(\S+)/.exec(result)?.[1] ?? null;
        return { kind: "data", employee: auth.employee, data: { result, leaseToken } };
      }
      case "start":
      case "renew":
      case "release": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "goal", "task", "leaseToken", "key"]);
        if (!this.goals) throw new ContractError("INVALID_CONTRACT", "goals not attached to host");
        const goal = name(requireString(req.goal, "goal", 120));
        const task = name(requireString(req.task, "task", 120));
        const leaseToken = requireString(req.leaseToken, "leaseToken", 200);
        const key = requireKey(req.key ?? crypto.randomUUID());
        const verb = op.toUpperCase();
        const result = this.goals.command(
          auth.employee,
          `${verb} ${goal} ${task} ${leaseToken}`,
          key,
        );
        return { kind: "data", employee: auth.employee, data: { result } };
      }
      case "submit": {
        assertAllowedKeys(req, [
          "v",
          "id",
          "op",
          "token",
          "goal",
          "task",
          "leaseToken",
          "artifact",
          "key",
        ]);
        if (!this.goals) throw new ContractError("INVALID_CONTRACT", "goals not attached to host");
        const goal = name(requireString(req.goal, "goal", 120));
        const task = name(requireString(req.task, "task", 120));
        const leaseToken = requireString(req.leaseToken, "leaseToken", 200);
        const artifact = requireString(req.artifact, "artifact", 16384);
        const key = requireKey(req.key);
        const result = this.goals.command(
          auth.employee,
          `SUBMIT ${goal} ${task} ${leaseToken} ${artifact}`,
          key,
        );
        return { kind: "data", employee: auth.employee, data: { result } };
      }
      case "status": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "goal", "task"]);
        if (!this.goals) throw new ContractError("INVALID_CONTRACT", "goals not attached to host");
        const goal = req.goal !== undefined ? name(requireString(req.goal, "goal", 120)) : undefined;
        const task = req.task !== undefined ? name(requireString(req.task, "task", 120)) : undefined;
        return {
          kind: "data",
          employee: auth.employee,
          data: { status: this.goals.status(goal, task) },
        };
      }
      case "history": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "goal", "task", "version"]);
        if (!this.goals) throw new ContractError("INVALID_CONTRACT", "goals not attached to host");
        const goal = name(requireString(req.goal, "goal", 120));
        const task = name(requireString(req.task, "task", 120));
        const version =
          req.version !== undefined ? " " + name(requireString(req.version, "version", 120)) : "";
        const result = this.goals.command(
          auth.employee,
          `HISTORY ${goal} ${task}${version}`,
          crypto.randomUUID(),
        );
        return { kind: "data", employee: auth.employee, data: { history: result } };
      }
      case "backlog": {
        assertAllowedKeys(req, ["v", "id", "op", "token"]);
        return {
          kind: "data",
          employee: auth.employee,
          data: { backlog: this.registry.backlog(auth.employee) },
        };
      }
      case "leave": {
        assertAllowedKeys(req, ["v", "id", "op", "token"]);
        const res = this.registry.leave(token);
        return { kind: "leave", data: { left: true, ...res } };
      }
      case "knowledge.read": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "maxBytes", "maxItems", "itemMaxBytes"]);
        if (!this.knowledge) {
          throw new ContractError("INVALID_CONTRACT", "knowledge not attached to host");
        }
        const maxBytes = req.maxBytes !== undefined ? Number(req.maxBytes) : undefined;
        const maxItems = req.maxItems !== undefined ? Number(req.maxItems) : undefined;
        const itemMaxBytes = req.itemMaxBytes !== undefined ? Number(req.itemMaxBytes) : undefined;
        const recall = this.knowledge.recallFor(auth.employee, {
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(maxItems !== undefined ? { maxItems } : {}),
          ...(itemMaxBytes !== undefined ? { itemMaxBytes } : {}),
        });
        return { kind: "data", employee: auth.employee, data: { recall } };
      }
      case "knowledge.propose": {
        assertAllowedKeys(req, [
          "v",
          "id",
          "op",
          "token",
          "page",
          "text",
          "source",
          "scope",
          "role",
        ]);
        if (!this.knowledge || !this.knowledgeProject) {
          throw new ContractError("INVALID_CONTRACT", "knowledge not attached to host");
        }
        const page = requireString(req.page, "page", 200);
        const proposalText = requireString(req.text, "text", 12000);
        const source = requireString(req.source, "source", 512);
        let scope: { kind: "project" } | { kind: "role"; role?: string };
        if (req.scope === "project") {
          scope = { kind: "project" };
        } else if (req.scope === "role" || req.scope === undefined) {
          const role =
            req.role !== undefined ? name(requireString(req.role, "role", 120)) : undefined;
          scope = { kind: "role", ...(role ? { role } : {}) };
        } else {
          throw new ContractError("INVALID_CONTRACT", "invalid knowledge scope");
        }
        const proposal = this.knowledge.proposeKnowledge(this.knowledgeProject, {
          session: auth.session,
          page,
          text: proposalText,
          source,
          scope,
        });
        return {
          kind: "data",
          employee: auth.employee,
          data: { proposal: { id: proposal.id, page: proposal.page, status: "pending" } },
        };
      }
      case "recruit.post":
      case "recruit.staff":
      case "recruit.offer":
      case "recruit.list":
        return { kind: "data", employee: auth.employee, data: this.dispatchRecruit(auth, op, req) };
      case "recruit.approve":
      case "recruit.decide":
      case "recruit.reject":
      case "recruit.approval":
        throw new ContractError(
          "FORBIDDEN",
          "recruitment approval is only available to the local host operator",
        );
      default:
        throw new ContractError("INVALID_CONTRACT", "unknown op: " + op);
    }
  }
}

export { CLIENT_PROTOCOL_VERSION };
