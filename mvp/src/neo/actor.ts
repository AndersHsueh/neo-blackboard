import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { resolve, join, sep } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import type { Board } from "../board";
import type { Filter, Input, TurnContext } from "../types";
import type { Reply, Request } from "./wire";
import { requestRecord, type ModelPolicy } from "../policy";

interface Options {
  board: Board;
  agent: string;
  root: string;
  system: string;
  source?: string;
  settings?: string;
  provider?: string;
  /** Fixed host model policy. Serialized to the worker to constrain its config. */
  policy?: ModelPolicy;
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

// A single resident Neo process. A different committed pointer invalidates in-memory state.
export class NeoActor {
  private child?: Bun.Subprocess;
  private active?: Active;
  private ready = false;
  private dir: string;
  constructor(private opts: Options) {
    const hash = createHash("sha256")
      .update(JSON.stringify([opts.board.project, opts.agent]))
      .digest("hex");
    this.dir = resolve(opts.root, hash);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.dir = realpathSync(this.dir);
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
      PATH: process.env.PATH ?? "",
      HOME: this.dir,
      NEO_ENV_HOME: this.dir,
      NEO_MEMORY_DISABLE: "1",
      NEO_SOURCE_DIR: source,
      BOARD_SETTINGS_DIR: settings,
    };
    if (this.opts.policy) {
      env.BOARD_MODEL_POLICY = JSON.stringify(this.opts.policy);
      env.BOARD_PROVIDER = this.opts.policy.provider;
    } else if (this.opts.provider) {
      env.BOARD_PROVIDER = this.opts.provider;
    }
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "worker.ts")], {
      cwd: this.dir,
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
      env,
      ipc: (message: Reply) => {
        if (this.child !== child) return;
        try {
          this.receive(message);
        } catch (error) {
          this.active?.reject(error as Error);
        }
      },
    });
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
    this.opts.trace?.(message);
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
