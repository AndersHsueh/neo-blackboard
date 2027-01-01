import { createConnection, type Socket } from "node:net";
import type { Fact, Filter, Result, Subscription } from "./types";
import {
  CLIENT_PROTOCOL_VERSION,
  readSecretFileStrict,
  resolveSecretFileFromEnv,
  writeSecretFileStrict,
  type BacklogEntry,
  type ClientCapabilities,
  type CredentialRecord,
  type ReadEventsResult,
  type SequencedFact,
} from "./client-auth";
import type { MemberRecord } from "./neo/membership";

export class ClientProtocolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(code + ": " + message);
    this.name = "ClientProtocolError";
  }
}

export interface BlackboardClientOptions {
  socketPath: string;
  /** Path to a 0600 file containing the client credential token. */
  credentialFile?: string;
  /** Environment variable name holding the path to a 0600 credential file. */
  credentialFileEnv?: string;
  timeoutMs?: number;
}

export interface JoinResultPublic {
  member: MemberRecord;
  credential: CredentialRecord;
  cursor: number;
  credentialFile: string;
}

export interface WatchHandle {
  cursor: number;
  close(): void;
}

export class BlackboardClient {
  readonly socketPath: string;
  private readonly credentialFile?: string;
  private readonly credentialFileEnv?: string;
  private readonly timeoutMs: number;

  constructor(options: BlackboardClientOptions) {
    this.socketPath = options.socketPath;
    this.credentialFile = options.credentialFile;
    this.credentialFileEnv = options.credentialFileEnv;
    this.timeoutMs = options.timeoutMs ?? 15000;
  }

  /** Strictly load credential from a 0600 file (or file path referenced by env var). */
  loadCredential(): string {
    if (this.credentialFile) {
      return readSecretFileStrict(this.credentialFile);
    }
    if (this.credentialFileEnv) {
      return resolveSecretFileFromEnv(this.credentialFileEnv);
    }
    throw Error("NO_CREDENTIAL_SOURCE: specify credentialFile or credentialFileEnv");
  }

  /** Raw single request/response over the local Unix domain socket. */
  async request<T = unknown>(payload: Record<string, unknown>): Promise<T> {
    const id = crypto.randomUUID();
    const frame = JSON.stringify({ v: CLIENT_PROTOCOL_VERSION, id, ...payload }) + "\n";

    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      let buf = "";
      const socket = createConnection(this.socketPath);
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new ClientProtocolError("TIMEOUT", "request timed out"));
        }
      }, this.timeoutMs);

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.end();
        fn();
      };

      socket.setEncoding("utf8");
      socket.on("connect", () => {
        socket.write(frame);
      });
      socket.on("data", (chunk: string) => {
        buf += chunk;
        const idx = buf.indexOf("\n");
        if (idx === -1) return;
        const line = buf.slice(0, idx).replace(/\r$/, "");
        try {
          const res = JSON.parse(line) as {
            ok?: boolean;
            data?: T;
            error?: { code?: string; message?: string };
          };
          if (res.ok) {
            finish(() => resolve(res.data as T));
          } else {
            finish(() =>
              reject(
                new ClientProtocolError(
                  res.error?.code ?? "ERROR",
                  res.error?.message ?? "request failed",
                ),
              ),
            );
          }
        } catch (err) {
          finish(() => reject(err));
        }
      });
      socket.on("error", (err) => {
        finish(() => reject(err));
      });
      socket.on("close", () => {
        if (!settled) {
          finish(() => reject(new ClientProtocolError("CLOSED", "connection closed before response")));
        }
      });
    });
  }

  /**
   * Redeem an invite loaded strictly from a 0600 file (or raw string from stdin)
   * and save the issued credential strictly to credentialOutPath with 0600 permissions.
   * Never returns the plaintext credential token to callers or stdout.
   */
  async joinFromInviteFile(
    inviteFilePath: string,
    credentialOutPath: string,
    options?: { displayName?: string; initialCursor?: number },
  ): Promise<JoinResultPublic> {
    const invite = readSecretFileStrict(inviteFilePath);
    return await this.joinWithInviteSecret(invite, credentialOutPath, options);
  }

  async joinWithInviteSecret(
    invite: string,
    credentialOutPath: string,
    options?: { displayName?: string; initialCursor?: number },
  ): Promise<JoinResultPublic> {
    const res = await this.request<{
      member: MemberRecord;
      credential: CredentialRecord;
      token: string;
      cursor: number;
    }>({
      op: "join",
      invite,
      ...(options?.displayName !== undefined ? { displayName: options.displayName } : {}),
      ...(options?.initialCursor !== undefined ? { initialCursor: options.initialCursor } : {}),
    });
    writeSecretFileStrict(credentialOutPath, res.token);
    return {
      member: res.member,
      credential: res.credential,
      cursor: res.cursor,
      credentialFile: credentialOutPath,
    };
  }

  async login() {
    const token = this.loadCredential();
    return await this.request<{
      project: string;
      org: string;
      employee: string;
      role: string;
      generation: number;
      name: string;
      read: string[];
      publish: string[];
      cursor: number;
      latestSeq: number;
    }>({ op: "login", token });
  }

  async capabilities(): Promise<ClientCapabilities> {
    const token = this.loadCredential();
    return await this.request<ClientCapabilities>({ op: "capabilities", token });
  }

  async subscribe(name: string, all: Filter[]) {
    const token = this.loadCredential();
    return await this.request<{ subscribed: string; all: Filter[] }>({
      op: "subscribe",
      token,
      name,
      all,
    });
  }

  async unsubscribe(name: string) {
    const token = this.loadCredential();
    return await this.request<{ unsubscribed: string }>({ op: "unsubscribe", token, name });
  }

  async list(): Promise<{ subscriptions: Subscription[] }> {
    const token = this.loadCredential();
    return await this.request<{ subscriptions: Subscription[] }>({ op: "list", token });
  }

  async read(options?: {
    cursor?: number;
    limit?: number;
    topic?: string;
    ack?: boolean;
  }): Promise<ReadEventsResult> {
    const token = this.loadCredential();
    return await this.request<ReadEventsResult>({
      op: "read",
      token,
      ...(options ?? {}),
    });
  }

  async poll(options?: {
    cursor?: number;
    limit?: number;
    topic?: string;
    ack?: boolean;
  }): Promise<ReadEventsResult & { backlog: BacklogEntry | null }> {
    const token = this.loadCredential();
    return await this.request<ReadEventsResult & { backlog: BacklogEntry | null }>({
      op: "poll",
      token,
      ...(options ?? {}),
    });
  }

  async ack(cursor: number): Promise<{ cursor: number }> {
    const token = this.loadCredential();
    return await this.request<{ cursor: number }>({ op: "ack", token, cursor });
  }

  async publish(input: {
    topic: string;
    type: string;
    summary: string;
    key: string;
    previousId?: string;
    goal?: string;
    artifacts?: Result["artifacts"];
  }): Promise<{ fact: Fact; seq: number }> {
    const token = this.loadCredential();
    return await this.request<{ fact: Fact; seq: number }>({ op: "publish", token, ...input });
  }

  async reply(input: {
    parent: string;
    summary: string;
    key: string;
    topic?: string;
    type?: string;
    artifacts?: Result["artifacts"];
  }): Promise<{ fact: Fact; seq: number }> {
    const token = this.loadCredential();
    return await this.request<{ fact: Fact; seq: number }>({ op: "reply", token, ...input });
  }

  async claim(goal: string, task: string, key?: string): Promise<{ result: string; leaseToken: string | null }> {
    const token = this.loadCredential();
    return await this.request<{ result: string; leaseToken: string | null }>({
      op: "claim",
      token,
      goal,
      task,
      ...(key !== undefined ? { key } : {}),
    });
  }

  async start(goal: string, task: string, leaseToken: string, key?: string) {
    const token = this.loadCredential();
    return await this.request<{ result: string }>({
      op: "start",
      token,
      goal,
      task,
      leaseToken,
      ...(key !== undefined ? { key } : {}),
    });
  }

  async renew(goal: string, task: string, leaseToken: string, key?: string) {
    const token = this.loadCredential();
    return await this.request<{ result: string }>({
      op: "renew",
      token,
      goal,
      task,
      leaseToken,
      ...(key !== undefined ? { key } : {}),
    });
  }

  async release(goal: string, task: string, leaseToken: string, key?: string) {
    const token = this.loadCredential();
    return await this.request<{ result: string }>({
      op: "release",
      token,
      goal,
      task,
      leaseToken,
      ...(key !== undefined ? { key } : {}),
    });
  }

  async submit(goal: string, task: string, leaseToken: string, artifact: string, key: string) {
    const token = this.loadCredential();
    return await this.request<{ result: string }>({
      op: "submit",
      token,
      goal,
      task,
      leaseToken,
      artifact,
      key,
    });
  }

  async status(goal?: string, task?: string): Promise<{ status: string }> {
    const token = this.loadCredential();
    return await this.request<{ status: string }>({
      op: "status",
      token,
      ...(goal !== undefined ? { goal } : {}),
      ...(task !== undefined ? { task } : {}),
    });
  }

  async backlog(): Promise<{ backlog: BacklogEntry[] }> {
    const token = this.loadCredential();
    return await this.request<{ backlog: BacklogEntry[] }>({ op: "backlog", token });
  }

  async leave(): Promise<{ left: boolean; employee: string; credentialId: string }> {
    const token = this.loadCredential();
    return await this.request<{ left: boolean; employee: string; credentialId: string }>({
      op: "leave",
      token,
    });
  }

  /**
   * Long-lived push subscription over the same Unix domain socket.
   * Replays missed events strictly after cursor and streams new events in seq order.
   */
  async watch(
    options: {
      cursor?: number;
      topic?: string;
      ack?: boolean;
      onEvent: (item: SequencedFact) => void;
      onRevoked?: (info: { code: string; message: string }) => void;
      onError?: (err: Error) => void;
    },
  ): Promise<WatchHandle> {
    const token = this.loadCredential();
    const id = crypto.randomUUID();
    const req = {
      v: CLIENT_PROTOCOL_VERSION,
      id,
      op: "watch",
      token,
      ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
      ...(options.topic !== undefined ? { topic: options.topic } : {}),
      ...(options.ack !== undefined ? { ack: options.ack } : {}),
    };

    return await new Promise<WatchHandle>((resolve, reject) => {
      let opened = false;
      let buf = "";
      let currentCursor = options.cursor ?? 0;
      const socket: Socket = createConnection(this.socketPath);

      const handle: WatchHandle = {
        get cursor() {
          return currentCursor;
        },
        close() {
          if (!socket.destroyed) socket.end();
        },
      };

      socket.setEncoding("utf8");
      socket.on("connect", () => {
        socket.write(JSON.stringify(req) + "\n");
      });
      socket.on("data", (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (!opened && frame.id === id) {
            if (frame.ok === true) {
              opened = true;
              const data = frame.data as { cursor?: number } | undefined;
              if (typeof data?.cursor === "number") currentCursor = data.cursor;
              resolve(handle);
            } else {
              const err = frame.error as { code?: string; message?: string } | undefined;
              socket.end();
              reject(
                new ClientProtocolError(
                  err?.code ?? "ERROR",
                  err?.message ?? "watch failed",
                ),
              );
              return;
            }
            continue;
          }
          if (frame.push === "event" && typeof frame.seq === "number" && frame.fact) {
            currentCursor = frame.seq;
            options.onEvent({ seq: frame.seq, fact: frame.fact as Fact });
          } else if (frame.push === "revoked") {
            options.onRevoked?.({
              code: String(frame.code ?? "FORBIDDEN"),
              message: String(frame.message ?? "revoked"),
            });
            socket.end();
          } else if (frame.push === "error") {
            options.onError?.(
              new ClientProtocolError(
                String(frame.code ?? "ERROR"),
                String(frame.message ?? "watch error"),
              ),
            );
          }
        }
      });
      socket.on("error", (err) => {
        if (!opened) reject(err);
        else options.onError?.(err);
      });
      socket.on("close", () => {
        if (!opened) {
          reject(new ClientProtocolError("CLOSED", "watch socket closed before ready"));
        }
      });
    });
  }
}


/** Verify an inbound blackboard webhook using the shared HMAC rules (D5). */
export {
  verifyWebhookSignature,
  signWebhookBody,
  WEBHOOK_TIMESTAMP_SKEW_MS,
} from "./client-webhook";

export interface BlackboardGatewayClientOptions {
  baseUrl: string;
  credentialFile?: string;
  credentialFileEnv?: string;
  timeoutMs?: number;
}

/** Reference HTTP client for the network gateway (POST /v1/client). */
export class BlackboardGatewayClient {
  private readonly baseUrl: string;
  private readonly credentialFile?: string;
  private readonly credentialFileEnv?: string;
  private readonly timeoutMs: number;

  constructor(options: BlackboardGatewayClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.credentialFile = options.credentialFile;
    this.credentialFileEnv = options.credentialFileEnv;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  loadCredential(): string {
    if (this.credentialFile) return readSecretFileStrict(this.credentialFile);
    if (this.credentialFileEnv) return resolveSecretFileFromEnv(this.credentialFileEnv);
    throw new ClientProtocolError("INVALID_CONTRACT", "credential file is required");
  }

  private async request<T>(
    body: Record<string, unknown>,
    options: { token?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (options.token) headers.authorization = "Bearer " + options.token;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.baseUrl + "/v1/client", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const json = (await res.json()) as {
        ok?: boolean;
        data?: T;
        error?: { code?: string; message?: string };
      };
      if (!json.ok) {
        throw new ClientProtocolError(
          json.error?.code ?? "ERROR",
          json.error?.message ?? "gateway request failed",
        );
      }
      return json.data as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async joinWithInviteSecret(
    invite: string,
    credentialOutPath: string,
    options?: { displayName?: string; initialCursor?: number },
  ): Promise<JoinResultPublic> {
    const res = await this.request<{
      member: import("./neo/membership").MemberRecord;
      credential: CredentialRecord;
      token: string;
      cursor: number;
    }>(
      {
        v: CLIENT_PROTOCOL_VERSION,
        id: crypto.randomUUID(),
        op: "join",
        invite,
        ...(options?.displayName !== undefined ? { displayName: options.displayName } : {}),
        ...(options?.initialCursor !== undefined ? { initialCursor: options.initialCursor } : {}),
      },
    );
    writeSecretFileStrict(credentialOutPath, res.token);
    return {
      member: res.member,
      credential: res.credential,
      cursor: res.cursor,
      credentialFile: credentialOutPath,
    };
  }

  async call<T>(op: string, fields: Record<string, unknown> = {}): Promise<T> {
    const token = this.loadCredential();
    return await this.request<T>(
      {
        v: CLIENT_PROTOCOL_VERSION,
        id: crypto.randomUUID(),
        op,
        ...fields,
      },
      { token },
    );
  }
}
