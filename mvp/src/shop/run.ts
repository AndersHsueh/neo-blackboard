// Orchestrates one offline, deterministic shop simulation run.
import { createHash } from "node:crypto";
import { ShopClient, type ClientStats, type FaultConfig } from "./client";
import { standardShopScenario } from "./scenario";
import { Shopkeeper, type ShopkeeperReport } from "./shopkeeper";
import { ShopSimulator, type Scenario, type ShopEvent } from "./simulator";

export interface RunOptions {
  scenario?: Scenario;
  faults?: FaultConfig;
}

export interface ShopRunResult {
  events: ShopEvent[];
  agentReport: ShopkeeperReport;
  clientStats: ClientStats;
  worldStats: { idempotentHits: number; actions: number };
  finalClock: number;
  eventCount: number;
  resultHash: string;
}

export function hashEvents(events: ShopEvent[]): string {
  return createHash("sha256").update(JSON.stringify(events)).digest("hex");
}

export function runShopSimulation(options: RunOptions = {}): ShopRunResult {
  const scenario = options.scenario ?? standardShopScenario();
  const world = new ShopSimulator(scenario);
  const client = new ShopClient(world, options.faults ?? {});
  const agent = new Shopkeeper(world, client);
  const start = world.clock.now;
  const horizon = start + scenario.horizonMs;
  for (const view of world.catalog()) {
    world.advance(60_000);
    agent.procure(view);
    agent.sync();
  }
  agent.runUntil(horizon);
  world.finish();
  const events = world.eventsSince(0);
  return {
    events,
    agentReport: agent.report(),
    clientStats: { ...client.stats },
    worldStats: { ...world.stats },
    finalClock: world.clock.now,
    eventCount: events.length,
    resultHash: hashEvents(events),
  };
}

export { standardShopScenario };
