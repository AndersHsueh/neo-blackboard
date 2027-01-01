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
import { ContractError } from "./contracts-v2";
import type { Goals } from "./goals";
import type { KnowledgeHandover } from "./handover";
import type { Membership } from "./neo/membership";
import type { Project } from "./project";
import { ClientRegistry, type AuthenticatedClient } from "./client-auth";
import {
  CLIENT_PROTOCOL_VERSION,
  ClientProtocol,
  MAX_FRAME_BYTES,
  errorOf,
  requireString,
  type WireRequest,
} from "./client-protocol";

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
const PROBE_TIMEOUT_MS = 500;

export interface ClientHostOptions {
  board: Board;
  membership: Membership;
  registry?: ClientRegistry;
  goals?: Goals;
  knowledge?: KnowledgeHandover;
  knowledgeProject?: Project;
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
  readonly protocol: ClientProtocol;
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
    this.protocol = new ClientProtocol({
      board: options.board,
      membership: options.membership,
      registry: this.registry,
      goals: options.goals,
      knowledge: options.knowledge,
      knowledgeProject: options.knowledgeProject,
    });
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
          this.selfProbeToken = null;
          this.onSelfProbe?.();
          socket.destroy();
          return;
        }
      } else {
        buffer += chunk;
      }
      if (buffer.length > MAX_FRAME_BYTES * 2) {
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
    } catch (err) {
      if (err instanceof ContractError) {
        sendFrame(socket, {
          v: CLIENT_PROTOCOL_VERSION,
          id: null,
          ok: false,
          error: { code: err.code, message: err.message },
        });
        return;
      }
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
        const res = this.protocol.redeemJoin(req, { channel: "socket" });
        employee = res.employee;
        this.log?.({ op, employee, ok: true });
        sendFrame(socket, { v: CLIENT_PROTOCOL_VERSION, id, ok: true, data: res.data });
        return;
      }

      const token = requireString(req.token, "token", 256);
      const auth = this.registry.authenticate(token);
      employee = auth.employee;
      const outcome = this.protocol.dispatchAuthenticated(auth, token, op, req, "socket");
      this.log?.({ op, employee, ok: true });
      if (outcome.kind === "watch") {
        const watcher: Watcher = {
          socket,
          token: outcome.token,
          employee: outcome.employee,
          credentialId: outcome.credentialId,
          cursor: outcome.cursor,
          topic: outcome.topic,
          ack: outcome.ack,
        };
        this.watchers.add(watcher);
        sendFrame(socket, {
          v: CLIENT_PROTOCOL_VERSION,
          id,
          ok: true,
          data: { watching: true, cursor: outcome.cursor },
        });
        this.flushWatchers();
        return;
      }
      if (outcome.kind === "leave") {
        for (const w of [...this.watchers]) {
          if (w.credentialId === outcome.data.credentialId) {
            this.watchers.delete(w);
            if (w.socket !== socket) w.socket.end();
          }
        }
        sendFrame(socket, { v: CLIENT_PROTOCOL_VERSION, id, ok: true, data: outcome.data });
        return;
      }
      if (op === "publish" || op === "reply") this.flushWatchers();
      sendFrame(socket, { v: CLIENT_PROTOCOL_VERSION, id, ok: true, data: outcome.data });
    } catch (err) {
      const info = errorOf(err);
      this.log?.({ op: op || "unknown", employee, ok: false, code: info.code });
      sendFrame(socket, { v: CLIENT_PROTOCOL_VERSION, id, ok: false, error: info });
    }
  }
}
