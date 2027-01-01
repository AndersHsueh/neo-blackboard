// G8: Informational cost alert publisher (alerts / urgent.cost).
// Alerts never pause workers, block tasks, or prevent deployment.
import type { Board } from "./board";

export interface CostAlertCheckOptions {
  /** Publisher identity on the board (default: "host"). */
  host?: string;
  /** Prepare the host's alert publishing grant immediately before publishing. */
  beforePublish?: () => void;
}

export interface CostAlertEmitResult {
  emitted: boolean;
  reason?: "exhausted" | "overrun";
  dedupKey?: string;
  factId?: string;
  emittedCount?: number;
}

/**
 * Inspect the project's cost ledger (read-only) and emit a critical 'urgent.cost'
 * fact whenever actual spending or call count reaches a reporting threshold.
 * Independent of whether the ledger is paused. Each threshold emits once per cycle;
 * a new cycle starts after an operator top-up or resume.
 */
export function checkCostAlerts(
  board: Board,
  options: CostAlertCheckOptions = {},
): CostAlertEmitResult {
  if (!board.hasCostLedger()) return { emitted: false };
  const summary = board.costSummary();
  const lastCycle = [...summary.decisions]
    .reverse()
    .find((d) => d.action === "topup" || d.action === "resume");
  const cycle = lastCycle ? String(lastCycle.id) : "0";

  const thresholds: {
    name: "fee-exhausted" | "fee-overrun" | "call-limit" | "call-overrun";
    reason: "exhausted" | "overrun";
    threshold: number;
    cycle: string;
  }[] = [];

  if (summary.spentMicroUSD >= summary.feeLimitMicroUSD) {
    thresholds.push({
      name: "fee-exhausted",
      reason: "exhausted",
      threshold: summary.feeLimitMicroUSD,
      cycle,
    });
  }
  if (summary.spentMicroUSD > summary.feeLimitMicroUSD) {
    thresholds.push({
      name: "fee-overrun",
      reason: "overrun",
      threshold: summary.feeLimitMicroUSD,
      cycle,
    });
  }
  if (summary.callsUsed >= summary.callLimit) {
    thresholds.push({
      name: "call-limit",
      reason: "exhausted",
      threshold: summary.callLimit,
      cycle,
    });
  }

  // Preserve single-call reservation overrun alerts recorded by the existing ledger.
  const latestCallOverrun = [...summary.alerts]
    .reverse()
    .find((a) => a.kind === "overrun" && a.detail === "settled cost exceeded its reservation");
  if (latestCallOverrun && (!lastCycle || latestCallOverrun.at >= lastCycle.at)) {
    thresholds.push({
      name: "call-overrun",
      reason: "overrun",
      // Use the cycle rather than each ledger alert so repeated overruns are deduplicated.
      threshold: summary.policy.maxCallMicroUSD,
      cycle,
    });
  }

  const publisher = options.host ?? "host";
  let result: CostAlertEmitResult = { emitted: false };
  let emittedCount = 0;
  let prepared = false;

  for (const item of thresholds) {
    const dedupKey = "cost-threshold:" + item.name + ":" + item.cycle;
    if (!board.noticeOnce(dedupKey)) {
      if (!result.emitted) result = { emitted: false, reason: item.reason, dedupKey };
      continue;
    }
    if (!prepared) {
      options.beforePublish?.();
      prepared = true;
    }
    const payload = {
      project: summary.project,
      reason: item.reason,
      threshold: item.name,
      thresholdValue: item.threshold,
      spentMicroUSD: summary.spentMicroUSD,
      feeLimitMicroUSD: summary.feeLimitMicroUSD,
      callsUsed: summary.callsUsed,
      callLimit: summary.callLimit,
      informational: true,
    };
    const summaryText =
      "费用告警 [" +
      item.reason +
      "] threshold=" +
      item.name +
      " project=" +
      summary.project +
      " spent=" +
      summary.spentMicroUSD +
      "/" +
      summary.feeLimitMicroUSD +
      " microUSD calls=" +
      summary.callsUsed +
      "/" +
      summary.callLimit +
      " " +
      JSON.stringify(payload);

    const fact = board.publish(
      publisher,
      { topic: "alerts", type: "urgent.cost", summary: summaryText },
      dedupKey,
    );
    emittedCount++;
    result = { emitted: true, reason: item.reason, dedupKey, factId: fact.id };
  }
  return emittedCount ? { ...result, emittedCount } : result;
}
