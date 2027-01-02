import type { RuntimeActorContext, RuntimeActorFactory } from "../runtime-config";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { resolve, join, sep } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import type { Board } from "../board";
import type { Filter, Input, TurnContext } from "../types";
import type { Reply, Request } from "./wire";
import { requestRecord, type ModelPolicy } from "../policy";
import { normalizeToolTier, type ToolTier } from "./workspace-tools";
import { SandboxError, spawnSandboxedWorker } from "./sandbox";

export interface NeoActorOptions {
  board: Board;
  agent: string;
  root: string;
  system: string;
  source?: string;
  settings?: string;
  provider?: string;
  /** Fixed host model policy. Serialized to the worker to constrain its config. */
  policy?: ModelPolicy;
  /** G4 tool tier ("text" | "workspace"). Defaults to "text". */
  toolTier?: ToolTier;
  /** Per-employee workspace directory (required when toolTier === "workspace"). */
  workspaceDir?: string;
  /** G4 bwrap sandbox configuration (always enforced; fail-closed if unavailable). */
  sandbox?: { bwrapPath?: string };
  /** Optional sink for redacted actual worker request parameters. */
  onRequest?: (record: Record<string, unknown>) => void;
  trace?: (event: Reply) => void;
}
interface Active {
  request: Request;
  context: TurnContext;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  injected?: string;
  delivered?: string;
  waiting?: boolean;
  provider?: string;
  model?: string;
}
const contextCost = (context: TurnContext) => typeof context.reserveAdvisor === "function";
const SANDBOX_SAFE_PATH = "/usr/local/bin:/usr/bin:/bin";

// A single resident Neo process. A different committed pointer invalidates in-memory state.
export class NeoActor {
  private child?: Bun.Subprocess;
  private active?: Active;
  private ready = false;
  private dir: string;
  private workspaceDir?: string;
  private toolTier: ToolTier;

  constructor(private opts: NeoActorOptions) {
    this.toolTier = normalizeToolTier(opts.toolTier);
    const hash = createHash("sha256")
      .update(JSON.stringify([opts.board.project, opts.agent]))
      .digest("hex");
    this.dir = resolve(opts.root, hash);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.dir = realpathSync(this.dir);
    if (this.toolTier === "workspace") {
      if (!opts.workspaceDir) {
        throw Error("workspaceDir is required when toolTier is workspace");
      }
      const wsAbs = resolve(opts.workspaceDir);
      mkdirSync(wsAbs, { recursive: true, mode: 0o700 });
      const wst = lstatSync(wsAbs);
      if (wst.isSymbolicLink() || !wst.isDirectory()) {
        throw Error("workspaceDir must be a real directory");
      }
      this.workspaceDir = realpathSync(wsAbs);
    }
  }

  private emitSandboxAlert(err: SandboxError) {
    try {
      const store = this.opts.board.storeHandle();
      store.write(() => {
        store.record(
          "runtime.sandbox_unavailable",
          this.opts.agent,
          err.code,
          JSON.stringify({ agent: this.opts.agent, code: err.code, reason: err.message }),
        );
      });
      const alertKey = "sandbox-unavailable:" + this.opts.agent + ":" + err.code;
      if (this.opts.board.noticeOnce(alertKey)) {
        this.opts.board.publish(
          "host",
          {
            topic: "alerts",
            type: "urgent.sandbox",
            summary:
              "沙箱不可用，拒绝启动 worker (" +
              this.opts.agent +
              "): [" +
              err.code +
              "] " +
              err.message,
          },
          alertKey,
        );
      }
    } catch {
      // Best-effort audit & alert; never mask the SandboxError itself.
    }
  }

  private spawn() {
    const settings = resolve(this.opts.settings ?? join(homedir(), ".neo"));
    const source = resolve(
      this.opts.source ?? process.env.NEO_SOURCE_DIR ?? join(import.meta.dir, "../../../../neo"),
    );
    if (!existsSync(join(settings, "settings.json"))) throw Error("Missing Neo settings.json");
    if (!existsSync(join(source, "src", "agent", "loop.ts")))
      throw Error("Set NEO_SOURCE_DIR to the Neo checkout");
    const env: Record<string, string> = {
      PATH: SANDBOX_SAFE_PATH,
      HOME: this.dir,
      NEO_ENV_HOME: this.dir,
      NEO_MEMORY_DISABLE: "1",
      NEO_SOURCE_DIR: source,
      BOARD_SETTINGS_DIR: settings,
      BOARD_TOOL_TIER: this.toolTier,
    };
    if (this.workspaceDir) {
      env.BOARD_WORKSPACE_DIR = this.workspaceDir;
    }
    if (this.opts.policy) {
      env.BOARD_MODEL_POLICY = JSON.stringify(this.opts.policy);
      env.BOARD_PROVIDER = this.opts.policy.provider;
    } else if (this.opts.provider) {
      env.BOARD_PROVIDER = this.opts.provider;
    }

    const workerAdapterDir = resolve(import.meta.dir, "../..");
    const workerScript = join(import.meta.dir, "worker.ts");

    let child: Bun.Subprocess;
    try {
      child = spawnSandboxedWorker(
        {
          actorDir: this.dir,
          workspaceDir: this.workspaceDir,
          settingsDir: settings,
          neoSourceDir: source,
          workerAdapterDir,
          execPath: process.execPath,
          env,
          ipc: true,
          bwrapPath: this.opts.sandbox?.bwrapPath,
        },
        [process.execPath, workerScript],
        {
          stdout: "ignore",
          stderr: "ignore",
          stdin: "ignore",
          ipc: (message: Reply) => {
            if (this.child !== child) return;
            try {
              this.receive(message);
            } catch (error) {
              this.active?.reject(error as Error);
            }
          },
        },
      );
    } catch (err) {
      if (err instanceof SandboxError) {
        this.emitSandboxAlert(err);
      }
      throw err;
    }
    this.child = child;
    void child.exited.then((code) => {
      if (this.child === child) {
        this.child = undefined;
        this.ready = false;
        this.active?.reject(Error("Neo process exited: " + code));
      }
    });
  }
  private receive(message: Reply) {
    const turn = this.active;
    // Inside bwrap's isolated PID namespace, worker process.pid is always 2;
    // report the real host-side child PID to trace/observability.
    const traced =
      message.kind === "start" && this.child?.pid
        ? { ...message, pid: this.child.pid }
        : message;
    this.opts.trace?.(traced);
    if (message.kind === "ready") {
      this.ready = true;
      if (turn) this.child!.send(turn.request);
      return;
    }
    if (!turn) return;
    if (message.kind === "error") turn.reject(Error(message.message));
    if (message.kind === "waiting") {
      turn.waiting = true;
      this.deliver();
    }
    if (message.kind === "injected") {
      if (message.event !== turn.delivered) throw Error("unexpected inbox event");
      turn.injected = message.event;
    }
    if (message.kind === "start") {
      turn.provider = message.provider;
      turn.model = message.model;
    }
    if (message.kind === "done") {
      if (turn.request.listen && !turn.injected)
        throw Error("Neo did not consume the required mid-turn event");
      if (!resolve(message.path).startsWith(this.dir + sep))
        throw Error("snapshot outside actor directory");
      turn.context.saveCheckpoint(message.path);
      turn.context.reportUsage?.({
        promptTokens: message.promptTokens,
        completionTokens: message.completionTokens,
        ...(turn.provider !== undefined ? { provider: turn.provider } : {}),
        ...(turn.model !== undefined ? { model: turn.model } : {}),
        ...(turn.request.advisor && contextCost(turn.context) && message.advisorUsage ? { advisorUsage: message.advisorUsage } : {}),
        ...(turn.request.advisor && contextCost(turn.context) && message.advisorUnused ? { advisorUnused: true } : {}),
      });
      turn.resolve(message.answer);
    }
  }
  private deliver() {
    const turn = this.active;
    if (!turn?.waiting || !turn.request.listen || turn.delivered) return;
    const fact = turn.context.take(turn.request.listen);
    if (fact) {
      turn.delivered = fact.id;
      this.child!.send({ kind: "deliver", fact });
    }
  }
  async send(
    input: Input,
    signal: AbortSignal,
    context: TurnContext,
    prompt: string,
    listen?: Required<Filter>,
    explicitAdvisor = false,
  ) {
    if (this.active || input.project !== this.opts.board.project || input.agent !== this.opts.agent)
      throw Error("busy or mismatched actor");
    if (explicitAdvisor && (!this.opts.policy || this.opts.policy.advisor !== "explicit"))
      throw Error("advisor requires explicit call and host policy");
    signal.throwIfAborted();
    const checkpoint = context.checkpoint();
    if (checkpoint && !resolve(checkpoint).startsWith(this.dir + sep))
      throw Error("wrong session directory");
    if (explicitAdvisor)
      context.reserveAdvisor?.({
        provider: this.opts.policy!.advisorProvider,
        model: this.opts.policy!.advisorModel,
      });
    if (this.opts.policy) {
      this.opts.onRequest?.(
        requestRecord(this.opts.policy, explicitAdvisor ? "advisor" : "primary", {
          entry: "worker",
          agent: this.opts.agent,
          checkpoint,
        }),
      );
    }
    const { promise, resolve: done, reject } = Promise.withResolvers<string>();
    const request: Request = {
      kind: "turn",
      system: this.opts.system,
      checkpoint,
      prompt,
      listen,
      toolTier: this.toolTier,
      ...(explicitAdvisor ? { advisor: true } : {}),
    };
    this.active = { request, context, resolve: done, reject };
    const abort = () => reject(Error("turn cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    // Notify after dispatch; the timer also covers commits from another scheduler.
    const pump = () => {
      try {
        this.deliver();
      } catch (e) {
        reject(e);
      }
    };
    const off = this.opts.board.onWake(pump);
    const timer = listen ? setInterval(pump, 500) : undefined;
    try {
      if (!this.child) this.spawn();
      else if (this.ready) this.child.send(request);
      return await promise;
    } catch (error) {
      this.active = undefined;
      await this.close();
      throw error;
    } finally {
      this.active = undefined;
      off();
      clearInterval(timer);
      signal.removeEventListener("abort", abort);
    }
  }
  async close() {
    const proc = this.child;
    this.child = undefined;
    this.ready = false;
    this.active?.reject(Error("actor closed"));
    if (proc) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  }
}


/**
 * OB4 G4 adapter for OB2's ExecHostOptions.actorFactory (RuntimeActorFactory).
 * Creates a bwrap-sandboxed NeoActor bound to the employee's workspaceDir and role toolTier.
 */
export function createSandboxedActorFactory(
  sandbox?: { bwrapPath?: string },
): RuntimeActorFactory {
  return (ctx: RuntimeActorContext) =>
    new NeoActor({
      board: ctx.board,
      agent: ctx.agent,
      root: ctx.actorRoot,
      system: ctx.roleConfig.systemPrompt,
      source: ctx.runtimeConfig.neoSource,
      settings: ctx.runtimeConfig.settingsDir,
      policy: ctx.runtimeConfig.policy,
      toolTier: ctx.roleConfig.toolTier,
      workspaceDir: ctx.workspaceDir,
      ...(sandbox ? { sandbox } : {}),
    });
}
