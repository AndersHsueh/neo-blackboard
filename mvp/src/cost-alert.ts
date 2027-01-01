// G8: Cost exhaustion / overrun critical alert publisher (alerts / urgent.cost).
import type { Board } from "./board";

export interface CostAlertCheckOptions {
  /** Publisher identity on the board (default: "host"). */
  host?: string;
}

export interface CostAlertEmitResult {
  emitted: boolean;
  reason?: "exhausted" | "overrun";
  dedupKey?: string;
  factId?: string;
}

/**
 * Inspect the project's cost ledger (read-only) and emit a critical 'urgent.cost'
 * fact on the 'alerts' topic when paused due to 'exhausted' or 'overrun'.
 * Deduplicates once per pause cycle so repeated scans or rejected claims never spam.
 */
export function checkCostAlerts(
  board: Board,
  options: CostAlertCheckOptions = {},
): CostAlertEmitResult {
  if (!board.hasCostLedger()) return { emitted: false };
  const summary = board.costSummary();
  if (!summary.paused) return { emitted: false };

  // Determine pause reason: prefer account.pause_reason, fall back to latest exhausted/overrun alert.
  const latestAlert = [...summary.alerts]
    .reverse()
    .find((a) => a.kind === "exhausted" || a.kind === "overrun");
  const rawReason = summary.pauseReason ?? latestAlert?.kind ?? null;
  if (rawReason !== "exhausted" && rawReason !== "overrun") {
    return { emitted: false };
  }
  const reason: "exhausted" | "overrun" = rawReason;

  // Match the alert row that initiated this pause cycle for a stable per-cycle dedup key.
  const matchingAlert =
    [...summary.alerts].reverse().find((a) => a.kind === reason) ?? latestAlert;
  const pausedAt = matchingAlert?.at ?? 0;
  const cycleToken = matchingAlert ? matchingAlert.id + ":" + matchingAlert.at : "0";
  const dedupKey = "cost-paused:" + reason + ":" + cycleToken;

  if (!board.noticeOnce(dedupKey)) {
    return { emitted: false, reason, dedupKey };
  }

  const publisher = options.host ?? "host";
  const payload = {
    project: summary.project,
    reason,
    spentMicroUSD: summary.spentMicroUSD,
    feeLimitMicroUSD: summary.feeLimitMicroUSD,
    callsUsed: summary.callsUsed,
    callLimit: summary.callLimit,
    pausedAt,
  };
  const summaryText =
    "费用告警 [" +
    reason +
    "] project=" +
    summary.project +
    " spent=" +
    summary.spentMicroUSD +
    "/" +
    summary.feeLimitMicroUSD +
    " microUSD calls=" +
    summary.callsUsed +
    "/" +
    summary.callLimit +
    " pausedAt=" +
    pausedAt +
    " " +
    JSON.stringify(payload);

  const fact = board.publish(
    publisher,
    {
      topic: "alerts",
      type: "urgent.cost",
      summary: summaryText,
    },
    dedupKey,
  );
  return { emitted: true, reason, dedupKey, factId: fact.id };
}
