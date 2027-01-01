import type { Board } from "./board";
import { ContractError } from "./contracts-v2";
import type { Goals } from "./goals";
import type { KnowledgeHandover } from "./handover";
import type { Membership } from "./neo/membership";
import type { Project } from "./project";
import {
  ClientRegistry,
  requireExternalAgentSchema,
} from "./client-auth";
import {
  CLIENT_PROTOCOL_VERSION,
  ClientProtocol,
  MAX_FRAME_BYTES,
  errorOf,
  type WireRequest,
} from "./client-protocol";
import { WebhookDispatcher } from "./client-webhook";

export interface ClientGatewayOptions {
  board: Board;
  membership: Membership;
  registry?: ClientRegistry;
  goals?: Goals;
  knowledge?: KnowledgeHandover;
  knowledgeProject?: Project;
  host?: string;
  port: number;
  /** Test-only: allow https://127.0.0.1 webhook targets. Never loaded from config files. */
  allowLoopbackWebhook?: boolean;
  networkCredentialTtlMs?: number;
  log?: (entry: { op: string; employee?: string; ok: boolean; code?: string; ip?: string }) => void;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  /** When true, webhook loop is not auto-started; tests call webhook.tick() manually. */
  manualWebhook?: boolean;
}

interface RateBucket {
  resetAt: number;
  count: number;
}

/**
 * Network gateway for external agents (D2/D5). Listens only on 127.0.0.1.
 * Schema must already be v11; start() refuses to create any files when schema is lower.
 */
export class ClientGateway {
  readonly board: Board;
  readonly membership: Membership;
  readonly registry: ClientRegistry;
  readonly protocol: ClientProtocol;
  readonly webhook: WebhookDispatcher;
  private readonly host: string;
  private readonly port: number;
  private readonly allowLoopback: boolean;
  private readonly networkTtlMs?: number;
  private readonly manualWebhook: boolean;
  private readonly log?: ClientGatewayOptions["log"];
  private server: ReturnType<typeof Bun.serve> | null = null;
  private readonly credBuckets = new Map<string, RateBucket>();
  private readonly ipBuckets = new Map<string, RateBucket>();
  private activeConnections = 0;
  private readonly maxConnections = 64;
  private readonly credLimit = 120;
  private readonly ipLimit = 300;
  private readonly windowMs = 60_000;

  constructor(options: ClientGatewayOptions) {
    this.board = options.board;
    this.membership = options.membership;
    // Fail closed on schema before any side effects.
    requireExternalAgentSchema(options.board.storeHandle());
    this.registry = options.registry ?? new ClientRegistry(options.board, options.membership);
    this.protocol = new ClientProtocol({
      board: options.board,
      membership: options.membership,
      registry: this.registry,
      goals: options.goals,
      knowledge: options.knowledge,
      knowledgeProject: options.knowledgeProject,
    });
    // Always bind IPv4 loopback. "localhost" is accepted as an alias but never passed
    // through to the listener, so it cannot resolve to [::1].
    const requested = options.host ?? "127.0.0.1";
    if (requested !== "127.0.0.1" && requested !== "localhost") {
      throw new ContractError("INVALID_CONTRACT", "client gateway must bind 127.0.0.1");
    }
    this.host = "127.0.0.1";
    this.port = options.port;
    this.allowLoopback = options.allowLoopbackWebhook === true;
    this.networkTtlMs = options.networkCredentialTtlMs;
    this.manualWebhook = options.manualWebhook === true;
    this.log = options.log;
    this.webhook = new WebhookDispatcher({
      board: options.board,
      registry: this.registry,
      allowLoopbackWebhook: this.allowLoopback,
      fetchImpl: options.fetchImpl,
      now: options.now,
      log: options.log
        ? (e) => options.log!({ ...e })
        : undefined,
    });
  }

  async start(): Promise<{ host: string; port: number }> {
    requireExternalAgentSchema(this.board.storeHandle());
    if (this.server) {
      const port = this.server.port;
      if (typeof port !== "number") throw new Error("gateway server port unavailable");
      return { host: this.host, port };
    }
    const self = this;
    this.server = Bun.serve({
      hostname: this.host,
      port: this.port,
      maxRequestBodySize: MAX_FRAME_BYTES,
      async fetch(req, server) {
        return await self.handleRequest(req, server.requestIP(req)?.address ?? "0.0.0.0");
      },
    });
    if (!this.manualWebhook) this.webhook.start(500);
    const port = this.server.port;
    if (typeof port !== "number") throw new Error("gateway server port unavailable");
    return { host: this.host, port };
  }

  async close(): Promise<void> {
    this.webhook.stop();
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
  }

  private takeRate(map: Map<string, RateBucket>, key: string, limit: number): boolean {
    const now = Date.now();
    let bucket = map.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { resetAt: now + this.windowMs, count: 0 };
      map.set(key, bucket);
    }
    if (bucket.count >= limit) return false;
    bucket.count += 1;
    return true;
  }

  private async handleRequest(req: Request, ip: string): Promise<Response> {
    if (this.activeConnections >= this.maxConnections) {
      return jsonError(429, "RATE_LIMITED", "too many concurrent connections");
    }
    this.activeConnections += 1;
    try {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== "/v1/client") {
        return jsonError(404, "NOT_FOUND", "not found");
      }
      if ([...url.searchParams.keys()].some((k) => /token|invite|credential|secret/i.test(k))) {
        return jsonError(400, "FORBIDDEN", "credentials must not appear in the URL");
      }
      if (!this.takeRate(this.ipBuckets, ip, this.ipLimit)) {
        return jsonError(429, "RATE_LIMITED", "ip rate limit exceeded");
      }

      const raw = await req.text();
      if (Buffer.byteLength(raw, "utf8") > MAX_FRAME_BYTES) {
        return jsonError(413, "INVALID_CONTRACT", "frame too large");
      }
      let reqBody: WireRequest;
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("invalid");
        }
        reqBody = parsed as WireRequest;
      } catch {
        return jsonError(400, "INVALID_CONTRACT", "invalid JSON");
      }

      if (reqBody.v !== CLIENT_PROTOCOL_VERSION) {
        return jsonError(400, "INVALID_CONTRACT", "unsupported protocol version");
      }
      const op = typeof reqBody.op === "string" ? reqBody.op : "";
      if (!op) return jsonError(400, "INVALID_CONTRACT", "missing op");
      if ("token" in reqBody) {
        return jsonError(400, "FORBIDDEN", "credentials must not appear in the request body");
      }

      const id = typeof reqBody.id === "string" && reqBody.id.length <= 128 ? reqBody.id : null;
      let employee: string | undefined;

      try {
        if (op === "join") {
          const res = this.protocol.redeemJoin(reqBody, {
            channel: "network",
            ttlMs: this.networkTtlMs,
          });
          employee = res.employee;
          this.log?.({ op, employee, ok: true, ip });
          // Never log the plaintext credential from redeem response.
          return Response.json(
            { v: CLIENT_PROTOCOL_VERSION, id, ok: true, data: res.data },
            { status: 200 },
          );
        }

        const authHeader = req.headers.get("authorization") ?? "";
        const match = /^Bearer\s+(\S+)$/i.exec(authHeader);
        if (!match) {
          throw new ContractError("FORBIDDEN", "missing bearer token");
        }
        const token = match[1]!;
        if (!this.takeRate(this.credBuckets, token.slice(0, 48), this.credLimit)) {
          return jsonError(429, "RATE_LIMITED", "credential rate limit exceeded");
        }
        const auth = this.registry.authenticate(token);
        employee = auth.employee;
        const outcome = this.protocol.dispatchAuthenticated(auth, token, op, reqBody, "network");
        this.log?.({ op, employee, ok: true, ip });
        if (outcome.kind === "watch") {
          throw new ContractError("INVALID_CONTRACT", "watch is only available on unix socket transport");
        }
        if (outcome.kind === "leave") {
          return Response.json(
            { v: CLIENT_PROTOCOL_VERSION, id, ok: true, data: outcome.data },
            { status: 200 },
          );
        }
        return Response.json(
          { v: CLIENT_PROTOCOL_VERSION, id, ok: true, data: outcome.data },
          { status: 200 },
        );
      } catch (err) {
        const info = errorOf(err);
        this.log?.({ op: op || "unknown", employee, ok: false, code: info.code, ip });
        const status =
          info.code === "FORBIDDEN"
            ? 403
            : info.code === "SCHEMA_UPGRADE_REQUIRED"
              ? 503
              : info.code === "RATE_LIMITED"
                ? 429
                : 400;
        return Response.json(
          { v: CLIENT_PROTOCOL_VERSION, id, ok: false, error: info },
          { status },
        );
      }
    } finally {
      this.activeConnections -= 1;
    }
  }
}

function jsonError(status: number, code: string, message: string): Response {
  return Response.json(
    {
      v: CLIENT_PROTOCOL_VERSION,
      id: null,
      ok: false,
      error: { code, message },
    },
    { status },
  );
}
