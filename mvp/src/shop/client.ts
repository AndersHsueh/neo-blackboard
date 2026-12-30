// Fault-injecting client wrapper: simulates lost and delayed responses around
// the deterministic world. The world stays idempotent; the client only decides
// what the caller gets to observe.
import { Mulberry32 } from "./rng";
import type { ShopSimulator } from "./simulator";

export interface FaultConfig {
  /** Idempotency keys whose first response is lost. */
  lost?: string[];
  /** Idempotency keys whose first response is delayed by the given virtual ms. */
  delayed?: Record<string, number>;
  /** Seeded probabilistic faults for keys not listed explicitly. */
  lostRate?: number;
  delayedRate?: number;
  delayMinMs?: number;
  delayMaxMs?: number;
}

export type CallOutcome<T> =
  | { status: "ok"; value: T }
  | { status: "lost" }
  | { status: "pending"; key: string };

export interface ClientStats {
  calls: number;
  lost: number;
  delayed: number;
  waitedMs: number;
}

interface PendingEntry {
  value: unknown;
  visibleAt: number;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class ShopClient {
  readonly stats: ClientStats = { calls: 0, lost: 0, delayed: 0, waitedMs: 0 };
  private pending = new Map<string, PendingEntry>();
  private faultConsumed = new Set<string>();
  private rng: Mulberry32;

  constructor(
    private world: ShopSimulator,
    private faults: FaultConfig = {},
  ) {
    this.rng = new Mulberry32((world.seed ^ 0x5bd1e995) >>> 0);
  }

  invoke<T>(key: string, call: () => T): CallOutcome<T> {
    this.stats.calls++;
    const held = this.pending.get(key);
    if (held) return this.release(key, held);
    if (this.faultConsumed.has(key)) return { status: "ok", value: clone(call()) };
    const fault = this.chooseFault(key);
    this.faultConsumed.add(key);
    // The world always commits the effect even when the response is lost/delayed.
    const value = call();
    if (fault?.mode === "lost") {
      this.stats.lost++;
      return { status: "lost" };
    }
    if (fault?.mode === "delayed") {
      this.stats.delayed++;
      this.pending.set(key, {
        value: clone(value),
        visibleAt: this.world.clock.now + fault.delayMs,
      });
      return { status: "pending", key };
    }
    return { status: "ok", value: clone(value) };
  }

  poll<T>(key: string): CallOutcome<T> {
    const held = this.pending.get(key);
    if (!held) return { status: "lost" };
    return this.release(key, held);
  }

  isPending(key: string): boolean {
    return this.pending.has(key);
  }

  /** Advance virtual time until a delayed response becomes observable. */
  wait<T>(key: string): T {
    const held = this.pending.get(key);
    if (!held) throw Error("no pending response for " + key);
    if (this.world.clock.now < held.visibleAt) {
      const delta = held.visibleAt - this.world.clock.now;
      this.world.advance(delta);
      this.stats.waitedMs += delta;
    }
    const outcome = this.release(key, held);
    if (outcome.status !== "ok")
      throw Error("delayed response did not become visible for " + key);
    return outcome.value as T;
  }

  private release<T>(key: string, held: PendingEntry): CallOutcome<T> {
    if (this.world.clock.now < held.visibleAt) return { status: "pending", key };
    this.pending.delete(key);
    return { status: "ok", value: clone(held.value as T) };
  }

  private chooseFault(key: string): { mode: "lost" | "delayed"; delayMs: number } | undefined {
    if (this.faults.lost?.includes(key)) return { mode: "lost", delayMs: 0 };
    const explicit = this.faults.delayed?.[key];
    if (explicit !== undefined) {
      if (!Number.isFinite(explicit) || explicit <= 0) throw Error("invalid delay for " + key);
      return { mode: "delayed", delayMs: explicit };
    }
    const lostRate = this.faults.lostRate ?? 0;
    const delayedRate = this.faults.delayedRate ?? 0;
    if (lostRate <= 0 && delayedRate <= 0) return undefined;
    if (lostRate + delayedRate > 1) throw Error("fault rates exceed 1");
    const roll = this.rng.next();
    if (roll < lostRate) return { mode: "lost", delayMs: 0 };
    if (roll < lostRate + delayedRate) {
      const min = this.faults.delayMinMs ?? 500;
      const max = this.faults.delayMaxMs ?? 2000;
      return { mode: "delayed", delayMs: this.rng.int(min, max) };
    }
    return undefined;
  }
}
