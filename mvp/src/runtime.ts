import type { Board } from "./board";
import type { Handler, Job } from "./types";

interface Options {
  timeoutMs?: number;
  scanMs?: number;
  /** Optional global cap on concurrent running handlers. Unlimited when omitted. */
  maxConcurrency?: number;
  /** Optional gate checked before claiming a job for an agent (e.g. quarantine/seal). */
  canClaim?: (agent: string) => boolean;
  /** When true, stop() aborts handlers without failing the job so its lease expires naturally. */
  preserveLeaseOnStop?: boolean;
  onError?: (error: unknown) => void;
}

interface Run {
  id: string;
  controller: AbortController;
  done: Promise<void>;
}

function interval(ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) {
    throw new RangeError("Runtime interval must be a positive 32-bit integer");
  }
  return ms;
}

/** Only the scheduler sees lease tokens. Handlers get detached, public input. */
export class Runtime {
  private readonly running = new Map<string, Run>();
  private readonly handlers: Map<string, Handler>;
  private readonly timeoutMs: number;
  private readonly scanMs: number;
  private readonly maxConcurrency?: number;
  private readonly canClaim?: (agent: string) => boolean;
  private readonly preserveLeaseOnStop: boolean;
  private unsubscribe?: () => void;
  private scan?: ReturnType<typeof setInterval>;
  private scheduled?: ReturnType<typeof setImmediate>;
  private idle?: { resolve: () => void; reject: (error: unknown) => void };

  constructor(
    private readonly board: Board,
    handlers: Record<string, Handler>,
    private readonly options: Options = {},
  ) {
    this.handlers = new Map(Object.entries(handlers));
    this.timeoutMs = interval(options.timeoutMs ?? 60_000);
    this.scanMs = interval(options.scanMs ?? 1_000);
    if (options.maxConcurrency !== undefined) {
      if (!Number.isSafeInteger(options.maxConcurrency) || options.maxConcurrency < 1) {
        throw new RangeError("Runtime maxConcurrency must be a positive integer");
      }
      this.maxConcurrency = options.maxConcurrency;
    }
    this.canClaim = options.canClaim;
    this.preserveLeaseOnStop = options.preserveLeaseOnStop ?? false;
  }

  /** Register or replace an agent handler at runtime. Affects only future claims. */
  addHandler(agent: string, handler: Handler): void {
    this.handlers.set(agent, handler);
    if (this.unsubscribe) this.wake();
  }

  /** Remove an agent handler at runtime without interrupting any currently running job. */
  removeHandler(agent: string): boolean {
    const removed = this.handlers.delete(agent);
    if (removed && this.unsubscribe) this.wake();
    return removed;
  }

  /** Whether an agent currently has a registered handler. */
  hasHandler(agent: string): boolean {
    return this.handlers.has(agent);
  }

  /** Whether this runtime currently has an in-flight handler execution for the agent. */
  isRunning(agent: string): boolean {
    return this.running.has(agent);
  }

  /** List agents currently registered with handlers. */
  registeredAgents(): string[] {
    return [...this.handlers.keys()];
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.board.onWake(this.wake);
    // Recovery for another process's commits, expired leases and delayed retries.
    this.scan = setInterval(this.wake, this.scanMs);
    this.wake();
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearInterval(this.scan);
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    this.idle?.reject(new Error("Runtime stopped while draining"));
    this.idle = undefined;
    const runs = [...this.running.values()];
    for (const run of runs) run.controller.abort("runtime stopped");
    await Promise.all(runs.map((run) => run.done));
  }

  /** Wait for this runtime's runnable queues. Paused or unbound work stays durable. */
  async drain(): Promise<void> {
    if (this.idle) throw new Error("Runtime is already draining");
    const temporary = !this.unsubscribe;
    this.start();
    try {
      await new Promise<void>((resolve, reject) => {
        this.idle = { resolve, reject };
        this.wake();
      });
    } finally {
      this.idle = undefined;
      if (temporary) await this.stop();
    }
  }

  // Coalesce synchronous post-commit notifications and yield to I/O between batches.
  private wake = () => {
    if (!this.unsubscribe || this.scheduled) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      try {
        this.pump();
      } catch (error) {
        this.report(error);
      }
    });
  };

  private report(error: unknown) {
    if (this.idle) this.idle.reject(error);
    else (this.options.onError ?? console.error)(error);
  }

  private pump() {
    if (this.board.dispatch(64) === 64) this.wake();
    const { agents, jobs, pending } = this.board.liveStatus();
    const modes = new Map(agents.map((a) => [a.agent, a.mode]));
    const live = new Set(jobs.filter((j) => j.state === "running").map((j) => j.id));
    for (const run of this.running.values()) {
      if (!live.has(run.id)) run.controller.abort("job cancelled or lease lost");
    }
    // No write transactions for agents without pending work. claim() rechecks
    // eligibility inside the transaction, including lease expiry and retry due time.
    const candidates = new Set(jobs.map((j) => j.agent));
    for (const agent of candidates) {
      if (this.board.inferencePaused()) break;
      if (this.maxConcurrency !== undefined && this.running.size >= this.maxConcurrency) break;
      const handler = this.handlers.get(agent);
      if (!handler || this.running.has(agent) || modes.get(agent) !== "active") continue;
      if (this.canClaim && !this.canClaim(agent)) continue;
      const job = this.board.claim(agent);
      if (!job) continue;
      const controller = new AbortController();
      const done = this.run(job, handler, controller)
        .catch((error) => this.report(error))
        .finally(() => {
          this.running.delete(agent);
          this.wake();
        });
      this.running.set(agent, { id: job.id, controller, done });
    }
    if (!this.idle || this.running.size || pending) return;
    // A claim can exhaust a budget and move the last ready job to dead.
    if (jobs.length) {
      const current = this.board.liveStatus();
      if (current.pending) return this.wake();
      if (this.board.inferencePaused()) return this.idle.resolve();
      const active = new Set(current.agents.filter((a) => a.mode === "active").map((a) => a.agent));
      if (
        current.jobs.some(
          (j) =>
            this.handlers.has(j.agent) &&
            active.has(j.agent) &&
            (!this.canClaim || this.canClaim(j.agent)),
        )
      )
        return;
    }
    this.idle.resolve();
  }

  private async run(job: Job, handler: Handler, controller: AbortController) {
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort("handler timeout"), this.timeoutMs);
    const heartbeat = setInterval(
      () => {
        try {
          if (!this.board.renew(job)) controller.abort("lease lost");
        } catch (error) {
          controller.abort("lease renewal failed");
          this.report(error);
        }
      },
      Math.max(1, Math.floor(this.board.leaseMs / 3)),
    );
    try {
      const { id, project, workflow, agent, attempt, inputs } = job;
      const input = structuredClone({ id, project, workflow, agent, attempt, inputs });
      // Cancellation fences late board results. An in-process handler must cooperate
      // to stop its own I/O; external side effects also need an idempotency key (id).
      const cancelled = new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
      const output = await Promise.race([
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return handler(input, signal, this.board.turn(job));
        }),
        cancelled,
      ]);
      signal.throwIfAborted();
      this.board.complete(job, output);
    } catch {
      if (this.preserveLeaseOnStop && signal.aborted && signal.reason === "runtime stopped") {
        // Keep the original lease intact so the next exec-host takes over with backoff after expiry.
      } else {
        // Never persist arbitrary handler diagnostics, prompts or process stderr.
        this.board.fail(job, signal.aborted ? String(signal.reason) : "handler or output failed");
      }
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timeout);
    }
  }
}
