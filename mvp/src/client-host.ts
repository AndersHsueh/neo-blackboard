import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { dlopen, FFIType } from "bun:ffi";
import { randomBytes } from "node:crypto";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import type { Board } from "./board";
import { name } from "./contracts";
import { ContractError } from "./contracts-v2";
import type { Goals } from "./goals";
import type { Membership } from "./neo/membership";
import * as router from "./router";
import type { Filter, Result } from "./types";
import {
  CLIENT_PROTOCOL_VERSION,
  ClientRegistry,
  type AuthenticatedClient,
} from "./client-auth";

const MAX_LINE_BYTES = 64 * 1024;
const FORBIDDEN_IDENTITY_KEYS = [
  "author",
  "employee",
  "agent",
  "session",
  "role",
  "read",
  "publish",
  "capabilities",
];

export interface ClientHostOptions {
  board: Board;
  membership: Membership;
  registry?: ClientRegistry;
  goals?: Goals;
  socketPath: string;
  pollIntervalMs?: number;
  /** Optional sanitized logger. Never receives tokens, invites, or raw request lines. */
  log?: (entry: { op: string; employee?: string; ok: boolean; code?: string }) => void;
}

/**
 * @internal Test-only constructor options.
 * Never read from CLI arguments, environment variables, configuration files, or client requests.
 */
export interface ClientHostInternalOptions extends ClientHostOptions {
  /** Replaces the connect used by the startup probe. Resolves on connect; rejects on connection error. */
  testProbeConnect?: (path: string) => Promise<void>;
}

interface Watcher {
  socket: Socket;
  token: string;
  employee: string;
  credentialId: string;
  cursor: number;
  topic?: string;
  ack: boolean;
}

interface WireRequest {
  v?: unknown;
  id?: unknown;
  op?: unknown;
  token?: unknown;
  [key: string]: unknown;
}

function errorOf(err: unknown): { code: string; message: string } {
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

function assertAllowedKeys(obj: Record<string, unknown>, allowed: string[]) {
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

function requireString(value: unknown, field: string, maxLen = 16384): string {
  if (typeof value !== "string" || !value.length || value.length > maxLen || value.includes("\0")) {
    throw new ContractError("INVALID_CONTRACT", "invalid " + field);
  }
  return value;
}

function requireKey(value: unknown, field = "key"): string {
  const s = requireString(value, field, 160).trim();
  if (!s) throw new ContractError("INVALID_CONTRACT", "invalid " + field);
  return s;
}

function parseFilters(req: WireRequest): Filter[] {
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

function parseArtifacts(value: unknown): Result["artifacts"] {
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

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
const PROBE_TIMEOUT_MS = 500;

let libcSymbols: {
  flock: (fd: number, op: number) => number;
} | null = null;

/** libc flock(2), loaded on first use. Linux only. */
function libc() {
  if (!libcSymbols) {
    const lib = dlopen("libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    libcSymbols = lib.symbols as unknown as NonNullable<typeof libcSymbols>;
  }
  return libcSymbols;
}

function sendFrame(socket: Socket, frame: Record<string, unknown>) {
  if (!socket.destroyed && socket.writable) {
    socket.write(JSON.stringify(frame) + "\n");
  }
}

export class ClientHost {
  readonly board: Board;
  readonly membership: Membership;
  readonly registry: ClientRegistry;
  readonly goals?: Goals;
  readonly socketPath: string;
  private readonly pollIntervalMs: number;
  private readonly log?: ClientHostOptions["log"];
  private server: Server | null = null;
  private sockets = new Set<Socket>();
  private watchers = new Set<Watcher>();
  private unwatchBoard: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lockFd: number | null = null;
  private boundIno: number | null = null;
  private selfProbeToken: string | null = null;
  private onSelfProbe: (() => void) | null = null;
  private readonly testProbeConnect?: ClientHostInternalOptions["testProbeConnect"];

  constructor(options: ClientHostOptions) {
    this.board = options.board;
    this.membership = options.membership;
    this.registry = options.registry ?? new ClientRegistry(options.board, options.membership);
    this.goals = options.goals;
    this.socketPath = options.socketPath;
    this.pollIntervalMs = options.pollIntervalMs ?? 100;
    this.log = options.log;
    this.testProbeConnect = (options as ClientHostInternalOptions).testProbeConnect;
  }

  private lstatOrNull(path: string): Stats | null {
    try {
      return lstatSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  /** Try to connect to an existing socket path. Only ECONNREFUSED marks it as a dead leftover. */
  private probeSocket(path: string): Promise<"live" | "refused" | "other" | "timeout"> {
    const injected = this.testProbeConnect;
    if (injected) {
      return new Promise((resolve) => {
        let settled = false;
        const done = (result: "live" | "refused" | "other" | "timeout") => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        const timer = setTimeout(() => done("timeout"), PROBE_TIMEOUT_MS);
        Promise.resolve()
          .then(() => injected(path))
          .then(
            () => done("live"),
            (err: NodeJS.ErrnoException) => done(err?.code === "ECONNREFUSED" ? "refused" : "other"),
          );
      });
    }
    return new Promise((resolve) => {
      const probe = createConnection(path);
      let settled = false;
      const done = (result: "live" | "refused" | "other" | "timeout") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        probe.removeAllListeners();
        probe.destroy();
        resolve(result);
      };
      const timer = setTimeout(() => done("timeout"), PROBE_TIMEOUT_MS);
      probe.once("connect", () => done("live"));
      probe.once("error", (err: NodeJS.ErrnoException) =>
        done(err.code === "ECONNREFUSED" ? "refused" : "other"),
      );
    });
  }

  /**
   * Take the exclusive, non-blocking flock on <socket dir>/host.lock.
   * The lock file is never deleted; the kernel releases the lock if the process dies.
   */
  private acquireLock(dir: string): void {
    if (this.lockFd !== null) return;
    const lockPath = join(dir, "host.lock");
    const fd = openSync(
      lockPath,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    let rc: number;
    try {
      rc = libc().flock(fd, LOCK_EX | LOCK_NB);
    } catch (err) {
      closeSync(fd);
      throw err;
    }
    if (rc !== 0) {
      closeSync(fd);
      throw Error("another client host instance is already running on " + this.socketPath);
    }
    this.lockFd = fd;
  }

  private releaseLock(): void {
    const fd = this.lockFd;
    if (fd === null) return;
    this.lockFd = null;
    try {
      libc().flock(fd, LOCK_UN);
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Only called while holding the directory lock.
   * Before listening: a live socket means another instance is running (refuse);
   * a dead socket (ECONNREFUSED) is removed; anything that is not a socket,
   * including dangling symlinks, is refused and left untouched.
   */
  private async clearStaleSocket(): Promise<void> {
    const st = this.lstatOrNull(this.socketPath);
    if (!st) return;
    if (!st.isSocket()) {
      throw Error("refusing to replace non-socket path at " + this.socketPath);
    }
    const state = await this.probeSocket(this.socketPath);
    if (state === "live") {
      throw Error("another client host instance is already running on " + this.socketPath);
    }
    if (state !== "refused") {
      throw Error("cannot determine whether socket " + this.socketPath + " is stale; refusing to replace it");
    }
    const again = this.lstatOrNull(this.socketPath);
    if (!again) return;
    if (!again.isSocket() || again.ino !== st.ino) {
      throw Error("socket path " + this.socketPath + " changed while checking it; refusing to replace it");
    }
    unlinkSync(this.socketPath);
  }

  /**
   * After listen: the path must still be the socket this server just created.
   * The probe sends a one-time token; only this server can receive it.
   */
  private async verifyBoundSocket(): Promise<void> {
    const st = this.lstatOrNull(this.socketPath);
    if (!st || !st.isSocket()) {
      throw Error("socket path " + this.socketPath + " is not the socket this host created; refusing to serve");
    }
    const ino = st.ino;
    // 128-bit token from the OS CSPRNG, valid once and only during this verification.
    const token = "nb-self-probe " + randomBytes(16).toString("hex");
    this.selfProbeToken = token;
    const reachedSelf = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.onSelfProbe = null;
        this.selfProbeToken = null;
        probe.removeAllListeners();
        probe.destroy();
        resolve(ok);
      };
      this.onSelfProbe = () => finish(true);
      const probe = createConnection(this.socketPath);
      const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
      probe.once("error", () => finish(false));
      probe.once("connect", () => {
        probe.write(token + "\n");
      });
    });
    this.selfProbeToken = null;
    const again = this.lstatOrNull(this.socketPath);
    if (!reachedSelf || !again || !again.isSocket() || again.ino !== ino) {
      throw Error("socket path " + this.socketPath + " is not the socket this host created; refusing to serve");
    }
    this.boundIno = ino;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const dir = dirname(this.socketPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    this.acquireLock(dir);
    try {
      await this.startLocked(dir);
    } catch (err) {
      this.releaseLock();
      throw err;
    }
  }

  /** Probe, unlink and listen while holding the directory lock. */
  private async startLocked(_dir: string): Promise<void> {
    await this.clearStaleSocket();

    const server = createServer((socket) => this.handleConnection(socket));
    this.server = server;

    // Create the socket private from the first instant; restore the process umask afterwards.
    const previousUmask = process.umask(0o077);
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListen);
          reject(err);
        };
        const onListen = () => {
          server.off("error", onError);
          try {
            chmodSync(this.socketPath, 0o600);
            resolve();
          } catch (err) {
            reject(err);
          }
        };
        server.once("error", onError);
        server.once("listening", onListen);
        server.listen(this.socketPath);
      });
    } catch (err) {
      this.server = null;
      throw err;
    } finally {
      process.umask(previousUmask);
    }

    try {
      await this.verifyBoundSocket();
    } catch (err) {
      this.server = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw err;
    }

    this.unwatchBoard = this.board.onWake(() => this.flushWatchers());
    this.timer = setInterval(() => this.flushWatchers(), this.pollIntervalMs);
  }

  async close(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.unwatchBoard) {
      this.unwatchBoard();
      this.unwatchBoard = null;
    }
    this.watchers.clear();
    for (const s of this.sockets) {
      s.destroy();
    }
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const ownedIno = this.boundIno;
    this.boundIno = null;
    if (ownedIno !== null && existsSync(this.socketPath)) {
      try {
        const st = lstatSync(this.socketPath);
        if (st.isSocket() && st.ino === ownedIno) unlinkSync(this.socketPath);
      } catch {
        /* already removed */
      }
    }
    this.releaseLock();
  }

  /** Push any newly available events to active watchers, re-authenticating each watcher first. */
  flushWatchers() {
    for (const watcher of [...this.watchers]) {
      if (watcher.socket.destroyed || !watcher.socket.writable) {
        this.watchers.delete(watcher);
        continue;
      }
      let auth: AuthenticatedClient;
      try {
        auth = this.registry.authenticate(watcher.token);
      } catch (err) {
        const info = errorOf(err);
        sendFrame(watcher.socket, {
          v: CLIENT_PROTOCOL_VERSION,
          push: "revoked",
          code: info.code,
          message: info.message,
        });
        this.watchers.delete(watcher);
        watcher.socket.end();
        continue;
      }
      try {
        const res = this.registry.readEvents(auth, {
          cursor: watcher.cursor,
          limit: 100,
          topic: watcher.topic,
          ack: watcher.ack,
        });
        for (const item of res.events) {
          sendFrame(watcher.socket, {
            v: CLIENT_PROTOCOL_VERSION,
            push: "event",
            seq: item.seq,
            fact: item.fact,
            cursor: item.seq,
          });
          watcher.cursor = item.seq;
        }
      } catch (err) {
        const info = errorOf(err);
        sendFrame(watcher.socket, {
          v: CLIENT_PROTOCOL_VERSION,
          push: "error",
          code: info.code,
          message: info.message,
        });
        if (info.code === "FORBIDDEN") {
          // The watched topic is no longer readable: stop this watcher instead of repeating the error.
          this.watchers.delete(watcher);
          watcher.socket.end();
        }
      }
    }
  }

  private handleConnection(socket: Socket) {
    this.sockets.add(socket);
    let buffer = "";
    let checkedSelfProbe = false;

    const cleanup = () => {
      this.sockets.delete(socket);
      for (const w of [...this.watchers]) {
        if (w.socket === socket) this.watchers.delete(w);
      }
    };

    socket.on("close", cleanup);
    socket.on("error", cleanup);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (!checkedSelfProbe && this.selfProbeToken !== null) {
        buffer += chunk;
        if (!buffer.includes("\n")) return;
        checkedSelfProbe = true;
        if (buffer === this.selfProbeToken + "\n") {
          // Consume the token immediately; any later copy is an ordinary invalid request.
          this.selfProbeToken = null;
          this.onSelfProbe?.();
          socket.destroy();
          return;
        }
      } else {
        buffer += chunk;
      }
      if (buffer.length > MAX_LINE_BYTES * 2) {
        sendFrame(socket, {
          v: CLIENT_PROTOCOL_VERSION,
          id: null,
          ok: false,
          error: { code: "INVALID_CONTRACT", message: "frame too large" },
        });
        socket.destroy();
        return;
      }
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        this.handleLine(socket, line);
      }
    });
  }

  private handleLine(socket: Socket, line: string) {
    let req: WireRequest;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ContractError("INVALID_CONTRACT", "request must be a JSON object");
      }
      req = parsed as WireRequest;
    } catch {
      sendFrame(socket, {
        v: CLIENT_PROTOCOL_VERSION,
        id: null,
        ok: false,
        error: { code: "INVALID_CONTRACT", message: "invalid JSON" },
      });
      return;
    }

    const id = typeof req.id === "string" && req.id.length <= 128 ? req.id : null;
    const op = typeof req.op === "string" ? req.op : "";
    let employee: string | undefined;

    try {
      if (req.v !== CLIENT_PROTOCOL_VERSION) {
        throw new ContractError("INVALID_CONTRACT", "unsupported protocol version");
      }
      if (!op) {
        throw new ContractError("INVALID_CONTRACT", "missing op");
      }

      if (op === "join") {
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
        const res = this.registry.redeemInvite(invite, { displayName, initialCursor });
        employee = res.member.employee;
        this.log?.({ op, employee, ok: true });
        sendFrame(socket, { v: CLIENT_PROTOCOL_VERSION, id, ok: true, data: res });
        return;
      }

      const token = requireString(req.token, "token", 256);
      const auth = this.registry.authenticate(token);
      employee = auth.employee;
      const data = this.dispatchAuthenticated(socket, auth, token, op, req, id);
      this.log?.({ op, employee, ok: true });
      if (op !== "watch") {
        sendFrame(socket, { v: CLIENT_PROTOCOL_VERSION, id, ok: true, data });
      }
    } catch (err) {
      const info = errorOf(err);
      this.log?.({ op: op || "unknown", employee, ok: false, code: info.code });
      sendFrame(socket, { v: CLIENT_PROTOCOL_VERSION, id, ok: false, error: info });
    }
  }

  private dispatchAuthenticated(
    socket: Socket,
    auth: AuthenticatedClient,
    token: string,
    op: string,
    req: WireRequest,
    id: string | null,
  ): unknown {
    switch (op) {
      case "login": {
        assertAllowedKeys(req, ["v", "id", "op", "token"]);
        return {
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
        };
      }
      case "capabilities": {
        assertAllowedKeys(req, ["v", "id", "op", "token"]);
        return this.registry.capabilities(auth);
      }
      case "subscribe": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "name", "all", "topic", "type", "from"]);
        const ruleName = name(requireString(req.name, "name", 120));
        const all = parseFilters(req);
        this.membership.assertRead(auth.peer, all.map((f) => f.topic));
        this.board.subscribe({ agent: auth.employee, name: ruleName, all });
        return { subscribed: ruleName, all };
      }
      case "unsubscribe": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "name"]);
        const ruleName = name(requireString(req.name, "name", 120));
        this.board.unsubscribe(auth.employee, ruleName);
        return { unsubscribed: ruleName };
      }
      case "list": {
        assertAllowedKeys(req, ["v", "id", "op", "token"]);
        return { subscriptions: this.registry.listSubscriptions(auth) };
      }
      case "read": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "cursor", "limit", "topic", "ack"]);
        const cursor = req.cursor !== undefined ? Number(req.cursor) : undefined;
        const limit = req.limit !== undefined ? Number(req.limit) : undefined;
        const topic = req.topic !== undefined ? requireString(req.topic, "topic", 120) : undefined;
        const ack = req.ack === true;
        return this.registry.readEvents(auth, { cursor, limit, topic, ack });
      }
      case "poll": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "cursor", "limit", "topic", "ack"]);
        const cursor = req.cursor !== undefined ? Number(req.cursor) : undefined;
        const limit = req.limit !== undefined ? Number(req.limit) : undefined;
        const topic = req.topic !== undefined ? requireString(req.topic, "topic", 120) : undefined;
        const ack = req.ack !== false;
        const result = this.registry.readEvents(auth, { cursor, limit, topic, ack });
        const backlog = this.registry.backlog(auth.employee)[0] ?? null;
        return { ...result, backlog };
      }
      case "ack": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "cursor"]);
        if (typeof req.cursor !== "number") {
          throw new ContractError("INVALID_CONTRACT", "cursor must be a number");
        }
        return { cursor: this.registry.ackCursor(auth, req.cursor) };
      }
      case "watch": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "cursor", "topic", "ack"]);
        const cursor =
          req.cursor !== undefined
            ? typeof req.cursor === "number" && Number.isSafeInteger(req.cursor) && req.cursor >= 0
              ? req.cursor
              : (() => {
                  throw new ContractError("INVALID_CONTRACT", "invalid cursor");
                })()
            : auth.cursorSeq;
        const topic = req.topic !== undefined ? name(requireString(req.topic, "topic", 120)) : undefined;
        if (topic !== undefined) this.membership.assertRead(auth.peer, [topic]);
        const watcher: Watcher = {
          socket,
          token,
          employee: auth.employee,
          credentialId: auth.credentialId,
          cursor,
          topic,
          ack: req.ack !== false,
        };
        this.watchers.add(watcher);
        sendFrame(socket, {
          v: CLIENT_PROTOCOL_VERSION,
          id,
          ok: true,
          data: { watching: true, cursor },
        });
        this.flushWatchers();
        return null;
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
          .one<{ seq: number }>("SELECT seq FROM events WHERE project=? AND id=?", auth.project, fact.id);
        this.flushWatchers();
        return { fact, seq: seqRow?.seq ?? router.cursor(this.board.storeHandle()) };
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
          throw new ContractError("FORBIDDEN", "parent event is not accessible in project " + auth.project);
        }
        const topic =
          req.topic !== undefined ? name(requireString(req.topic, "topic", 120)) : parent.topic;
        const type =
          req.type !== undefined ? name(requireString(req.type, "type", 120)) : parent.type;
        const summary = requireString(req.summary, "summary", 16384);
        const key = requireKey(req.key);
        const artifacts = parseArtifacts(req.artifacts);
        this.membership.assertPublish(auth.peer, topic);
        const fact = this.board.reply(
          auth.employee,
          parent.id,
          { topic, type, summary, ...(artifacts ? { artifacts } : {}) },
          key,
        );
        const seqRow = this.board
          .storeHandle()
          .one<{ seq: number }>("SELECT seq FROM events WHERE project=? AND id=?", auth.project, fact.id);
        this.flushWatchers();
        return { fact, seq: seqRow?.seq ?? router.cursor(this.board.storeHandle()) };
      }
      case "claim": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "goal", "task", "key"]);
        if (!this.goals) throw new ContractError("INVALID_CONTRACT", "goals not attached to host");
        const goal = name(requireString(req.goal, "goal", 120));
        const task = name(requireString(req.task, "task", 120));
        const key = requireKey(req.key ?? crypto.randomUUID());
        const result = this.goals.command(auth.employee, `CLAIM ${goal} ${task}`, key);
        const leaseToken = /token=(\S+)/.exec(result)?.[1] ?? null;
        return { result, leaseToken };
      }
      case "start":
      case "renew":
      case "release": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "goal", "task", "leaseToken", "key"]);
        if (!this.goals) throw new ContractError("INVALID_CONTRACT", "goals not attached to host");
        const goal = name(requireString(req.goal, "goal", 120));
        const task = name(requireString(req.task, "task", 120));
        const leaseToken = requireString(req.leaseToken, "leaseToken", 160);
        const key = requireKey(req.key ?? crypto.randomUUID());
        const verb = op.toUpperCase();
        const result = this.goals.command(
          auth.employee,
          `${verb} ${goal} ${task} ${leaseToken}`,
          key,
        );
        return { result };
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
        const leaseToken = requireString(req.leaseToken, "leaseToken", 160);
        const artifact = requireString(req.artifact, "artifact", 16384);
        const key = requireKey(req.key);
        const result = this.goals.command(
          auth.employee,
          `SUBMIT ${goal} ${task} ${leaseToken} ${artifact}`,
          key,
        );
        return { result };
      }
      case "status": {
        assertAllowedKeys(req, ["v", "id", "op", "token", "goal", "task"]);
        if (!this.goals) throw new ContractError("INVALID_CONTRACT", "goals not attached to host");
        const goal = req.goal !== undefined ? name(requireString(req.goal, "goal", 120)) : undefined;
        const task = req.task !== undefined ? name(requireString(req.task, "task", 120)) : undefined;
        return { status: this.goals.status(goal, task) };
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
        return { history: result };
      }
      case "backlog": {
        assertAllowedKeys(req, ["v", "id", "op", "token"]);
        return { backlog: this.registry.backlog(auth.employee) };
      }
      case "leave": {
        assertAllowedKeys(req, ["v", "id", "op", "token"]);
        const res = this.registry.leave(token);
        for (const w of [...this.watchers]) {
          if (w.credentialId === auth.credentialId) {
            this.watchers.delete(w);
            if (w.socket !== socket) w.socket.end();
          }
        }
        return { left: true, ...res };
      }
      default:
        throw new ContractError("INVALID_CONTRACT", "unknown op: " + op);
    }
  }
}
