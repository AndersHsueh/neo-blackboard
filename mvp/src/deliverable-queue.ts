import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Board } from "./board";
import {
  createDeliverableHandler,
  getDeliverableReviewFailure,
  recordReviewResolutionError,
  inspectPendingDeliverable,
  isReviewCallbackError,
  registerDeliverableReportingHandler,
  resolveDeliverableReviews,
  setReviewAlertState,
  trackDelivery,
  type ReviewAlertState,
} from "./deliverable";
import type {
  DeliverableContext,
  DeliverableHandler,
  DeliverableReviewsProvider,
  RuntimeConfig,
} from "./runtime-config";
import { DEFAULT_DEPLOY_MAX_TOTAL_BYTES } from "./runtime-config";

type SavedContext = Omit<DeliverableContext, "board" | "reviews">;

interface PendingDelivery {
  id: string;
  context: SavedContext;
  signature: string;
  /** waiting: poll for review; retry: retry a failed callback once; exhausted: remain pending. */
  mode: "waiting" | "retry" | "exhausted";
  alert: ReviewAlertState;
}

export interface DeliverableQueueOptions {
  board: Board;
  project: string;
  host: string;
  statePath: string;
  config: RuntimeConfig;
  /** Deployment handler created by createDeliverableHandler(). Defaults to that handler. */
  handler?: DeliverableHandler;
  provider?: DeliverableReviewsProvider;
  /** Return false while the agent is working or unavailable. Default: always available. */
  isAvailable?: (agent: string) => boolean;
  log?: (entry: Record<string, unknown>) => void;
}

type ResolvedDeliverableQueueOptions = DeliverableQueueOptions & {
  handler: DeliverableHandler;
  isAvailable: (agent: string) => boolean;
};

/** Create the shared review and deferred-deployment queue. Use one instance per host and state file. */
export function createDeliverableQueue(options: DeliverableQueueOptions): DeliverableQueue {
  return new DeliverableQueue(options);
}

const PENDING_REVIEW_CODES = new Set([
  "REVIEW_PENDING",
  "REVIEW_REJECTED",
  "REVIEW_INVALID",
  "REVIEW_CALLBACK_ERROR",
  "REVIEW_TIMEOUT",
  "REVIEW_STALE",
]);

/** Host-owned queue for deferred review retries and automatic deployment after approval. */
export class DeliverableQueue {
  private readonly options: ResolvedDeliverableQueueOptions;
  private readonly pending = new Map<string, PendingDelivery>();
  private lock: Promise<void> = Promise.resolve();
  private scanning: Promise<void> | null = null;
  private stopped = false;

  /** Adapter for callers that have already resolved reviews with resolveDeliverableReviews(). */
  readonly initialHandler: DeliverableHandler;
  private readonly submissions = new Set<Promise<void>>();

  constructor(options: DeliverableQueueOptions) {
    this.options = {
      ...options,
      handler: options.handler ?? createDeliverableHandler({ host: options.host }),
      isAvailable: options.isAvailable ?? (() => true),
    };
    this.load();
    this.initialHandler = async (ctx) => {
      if (!ctx.deploy) {
        await this.options.handler(ctx);
        return;
      }
      await this.exclusive(async () => {
        // A newer delivery from the same employee replaces its older pending delivery.
        for (const [id, entry] of this.pending) {
          if (entry.context.agent === ctx.agent) this.pending.delete(id);
        }
        const failure = getDeliverableReviewFailure(ctx);
        const callbackError = isReviewCallbackError(failure);
        const { board: _board, reviews: _reviews, ...saved } = ctx;
        const entry: PendingDelivery = {
          id: randomUUID(),
          context: saved,
          signature: this.signature(ctx),
          mode: callbackError ? "retry" : "waiting",
          alert: { alerted: callbackError },
        };
        if (callbackError) {
          // Persist before invoking the handler so a reporting error cannot lose the delivery.
          this.pending.set(entry.id, entry);
          this.save();
        }
        const tracking = trackDelivery(ctx, { canDeploy: () => !this.stopped });
        try {
          await this.options.handler(ctx);
          const result = tracking.result;
          this.pending.delete(entry.id);
          if (
            result &&
            !result.ok &&
            !result.terminated &&
            (callbackError || (result.code !== undefined && PENDING_REVIEW_CODES.has(result.code)))
          ) {
            this.pending.set(entry.id, entry);
          }
        } catch (err) {
          if (!callbackError) throw err;
          this.report(entry, err);
        } finally {
          this.save();
        }
      });
    };
    registerDeliverableReportingHandler(this.initialHandler);
  }

  /**
   * Submit a new deliverable. This method reads the reviews itself using review.timeoutMs,
   * deploys approved content, or retains the deliverable for scan().
   * Review callback errors and timeouts are recorded and do not reject this promise.
   * Other validation/deployment or reporting errors may still reject.
   */
  submit(ctx: DeliverableContext): Promise<void> {
    if (this.stopped) return Promise.reject(new Error("deliverable queue is stopped"));
    const promise = this.submitDelivery(ctx);
    this.submissions.add(promise);
    void promise.finally(() => this.submissions.delete(promise)).catch(() => {});
    return promise;
  }

  private async submitDelivery(input: DeliverableContext): Promise<void> {
    const config = this.options.config;
    const ctx: DeliverableContext = { ...input };
    delete ctx.reviews;
    if (ctx.deploy === undefined && config.deploy !== undefined) ctx.deploy = { ...config.deploy };
    if (ctx.deploy === undefined) {
      await this.initialHandler(ctx);
      return;
    }
    ctx.deploy = {
      ...ctx.deploy,
      maxTotalBytes:
        ctx.deploy.maxTotalBytes === undefined
          ? DEFAULT_DEPLOY_MAX_TOTAL_BYTES
          : ctx.deploy.maxTotalBytes,
    };
    let resolveError: { error: unknown } | undefined;
    try {
      await resolveDeliverableReviews(
        ctx,
        this.initialHandler,
        this.options.provider,
        config.review?.timeoutMs,
        this.options.host,
      );
    } catch (error) {
      resolveError = { error };
    }
    await this.initialHandler(ctx);
    if (resolveError && !isReviewCallbackError(getDeliverableReviewFailure(ctx))) {
      throw resolveError.error;
    }
  }

  pendingCount(): number {
    return this.pending.size;
  }

  /** Call once per host scan cycle. Retries callback errors once and deploys newly approved deliveries. */
  scan(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.scanning) return this.scanning;
    this.scanning = this.runScan().finally(() => {
      this.scanning = null;
    });
    return this.scanning;
  }

  /** Stop this queue before closing its Board. Persisted pending deliveries remain for restart. */
  async stop(): Promise<void> {
    this.stopped = true;
    // Submissions waiting on review callbacks must finish before the Board is closed.
    await Promise.allSettled([...this.submissions]);
    await this.scanning;
    await this.lock;
  }

  private async runScan(): Promise<void> {
    // Start callback checks independently so one failed or slow delivery cannot block another.
    // Deployment itself remains serialized by exclusive().
    await Promise.all(
      [...this.pending.values()].map(async (entry) => {
        try {
          await this.check(entry);
        } catch (err) {
          this.report(entry, err);
        }
      }),
    );
  }

  private available(entry: PendingDelivery): boolean {
    return (
      !this.stopped &&
      this.pending.get(entry.id) === entry &&
      this.options.isAvailable(entry.context.agent)
    );
  }

  private async check(entry: PendingDelivery): Promise<void> {
    if (entry.mode === "exhausted" || !this.available(entry)) return;
    const config = this.options.config;
    if (!config.deploy) return;
    const ctx: DeliverableContext = {
      ...entry.context,
      board: this.options.board,
      deploy: {
        ...config.deploy,
        maxTotalBytes:
          config.deploy.maxTotalBytes === undefined
            ? DEFAULT_DEPLOY_MAX_TOTAL_BYTES
            : config.deploy.maxTotalBytes,
      },
    };
    setReviewAlertState(ctx, entry.alert);
    const wasRetry = entry.mode === "retry";

    let callbackReportingError: unknown;
    try {
      await resolveDeliverableReviews(
        ctx,
        this.options.handler,
        this.options.provider,
        config.review?.timeoutMs,
        this.options.host,
      );
    } catch {
      callbackReportingError = new Error("resolveDeliverableReviews failed");
      // A resolver exception on retry is also a review error and consumes that retry.
      recordReviewResolutionError(ctx, this.options.host);
    }

    if (!this.available(entry)) {
      // The worker started or the host stopped while reviews were being read.
      // Keep the delivery pending and recheck when the worker is available.
      return;
    }

    await this.exclusive(async () => {
      if (!this.available(entry)) return;
      const failure = getDeliverableReviewFailure(ctx);
      const callbackError = isReviewCallbackError(failure);
      const state = inspectPendingDeliverable(ctx);

      if (callbackError) {
        entry.mode = wasRetry ? "exhausted" : "retry";
      } else {
        entry.mode = "waiting";
        entry.alert.alerted = false;
      }

      if (!state.approved && !callbackError && state.signature === entry.signature) {
        this.save();
        return;
      }

      const tracking = trackDelivery(ctx, { retry: true, canDeploy: () => this.available(entry) });
      entry.signature = state.signature;
      this.save();
      try {
        await this.options.handler(ctx);
      } catch (err) {
        if (!callbackError) throw err;
        this.report(entry, err);
        return;
      }
      if (callbackReportingError !== undefined) this.report(entry, callbackReportingError);

      const result = tracking.result;
      if (!result) {
        this.pending.delete(entry.id);
      } else if (
        result.ok ||
        result.deployedFiles !== undefined ||
        result.terminated ||
        !(
          callbackError ||
          (result.code !== undefined &&
            (PENDING_REVIEW_CODES.has(result.code) || result.code === "DEPLOYMENT_CANCELLED"))
        )
      ) {
        this.pending.delete(entry.id);
      }
      this.save();
    });
  }

  private signature(ctx: DeliverableContext): string {
    try {
      return inspectPendingDeliverable(ctx).signature;
    } catch {
      return "";
    }
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private load(): void {
    if (!existsSync(this.options.statePath)) return;
    try {
      const data = JSON.parse(readFileSync(this.options.statePath, "utf8")) as {
        project?: string;
        pending?: PendingDelivery[];
      };
      if (data.project !== this.options.project || !Array.isArray(data.pending)) return;
      for (const entry of data.pending) {
        if (
          entry &&
          typeof entry.id === "string" &&
          entry.context &&
          entry.context.project === this.options.project &&
          typeof entry.context.agent === "string" &&
          (entry.mode === "waiting" || entry.mode === "retry" || entry.mode === "exhausted")
        ) {
          entry.alert = { alerted: !!entry.alert?.alerted };
          this.pending.set(entry.id, entry);
        }
      }
    } catch (err) {
      this.options.log?.({ event: "deliverable_queue_load_error", error: String(err) });
    }
  }

  private save(): void {
    const path = this.options.statePath;
    const tmp = path + "." + randomUUID() + ".tmp";
    try {
      if (this.pending.size === 0) {
        rmSync(path, { force: true });
        return;
      }
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(
        tmp,
        JSON.stringify({ project: this.options.project, pending: [...this.pending.values()] }),
        { mode: 0o600 },
      );
      renameSync(tmp, path);
    } catch (err) {
      rmSync(tmp, { force: true });
      this.options.log?.({ event: "deliverable_queue_save_error", error: String(err) });
    }
  }

  private report(entry: PendingDelivery, err: unknown): void {
    this.options.log?.({
      event: "deliverable_error",
      agent: entry.context.agent,
      task: entry.context.input.id,
      error: String(err),
    });
  }
}
