import type { Board } from "./board";
import { Runtime } from "./runtime";
import type { Handler } from "./types";
import type { ScheduleFire } from "./schedule";

export interface ScheduleHostOptions {
  /** How often persisted schedules are checked. Default 1000ms. */
  scheduleScanMs?: number;
  /** Injectable clock for tests or controlled hosts. Default Date.now. */
  now?: () => number;
  onError?: (error: unknown) => void;
  runtime?: {
    timeoutMs?: number;
    scanMs?: number;
    onError?: (error: unknown) => void;
  };
}

function interval(ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)
    throw new RangeError("ScheduleHost interval must be a positive 32-bit integer");
  return ms;
}

/**
 * Resident host driver: runs Runtime for subscribed work and periodically
 * fires due persistent schedules through the same board queue. The schedule
 * state and fire receipts live in SQLite, so restarting the host catches up
 * instead of losing triggers; clients are not required to stay connected.
 */
export class ScheduleHost {
  private readonly runtime: Runtime;
  private readonly scanMs: number;
  private readonly now: () => number;
  private readonly onError: (error: unknown) => void;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly board: Board,
    handlers: Record<string, Handler>,
    options: ScheduleHostOptions = {},
  ) {
    this.runtime = new Runtime(board, handlers, options.runtime);
    this.scanMs = interval(options.scheduleScanMs ?? 1_000);
    this.now = options.now ?? Date.now;
    this.onError = options.onError ?? ((error) => console.error(error));
  }

  start(): void {
    if (this.timer) return;
    this.runtime.start();
    this.timer = setInterval(() => this.safeTick(), this.scanMs);
    this.safeTick();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.runtime.stop();
  }

  /** Fire due schedules at the current clock; publishing wakes Runtime. */
  tick(now = this.now()): ScheduleFire[] {
    return this.board.tickSchedules(now);
  }

  /** One schedule tick followed by draining runnable work. */
  async drain(now = this.now()): Promise<ScheduleFire[]> {
    const fired = this.tick(now);
    await this.runtime.drain();
    return fired;
  }

  private safeTick() {
    try {
      this.tick();
    } catch (error) {
      this.onError(error);
    }
  }
}
