export type Mode = "active" | "paused" | "offline" | "awaiting_approval" | "stopped";
export interface Grant {
  agent: string;
  read: string[];
  publish: string[];
  runLimit?: number;
}
export interface Filter {
  topic: string;
  type: string;
  from?: string;
}
export interface Subscription {
  agent: string;
  name: string;
  all: Filter[];
}
export interface Result {
  topic: string;
  type: string;
  summary: string;
  artifacts?: { uri: string; version: string }[];
}
export interface Fact extends Result {
  provenance?: { source: "web-human"; contentMode: "plain-text"; neutralized: boolean };
  /** Older v1 databases and external fixtures may omit this (initial revision). */
  version?: number;
  previousId?: string;
  goal?: string;
  id: string;
  project: string;
  author: string;
  workflow: string;
  parents: string[];
  depth: number;
  createdAt: number;
}
export interface Job {
  id: string;
  project: string;
  agent: string;
  workflow: string;
  inputs: Fact[];
  attempt: number;
  token: string;
  until: number;
}
export type Input = Omit<Job, "token" | "until">;
export interface UsageReceipt {
  promptTokens: number;
  completionTokens: number;
  provider?: string;
  model?: string;
  /** Separate advisor usage for a turn that explicitly enabled the advisor. */
  advisorUsage?: {
    promptTokens: number;
    completionTokens: number;
    provider?: string;
    model?: string;
  };
  /** True only when the host knows that the enabled advisor was never called. */
  advisorUnused?: boolean;
}
/** Host-only capabilities. Never serialize this object to a model or a child process. */
export interface TurnContext {
  checkpoint(): string | null;
  saveCheckpoint(path: string): void;
  take(filter: Required<Filter>): Fact | null;
  /** Report the provider's actual usage so the host can settle its fee reservation. */
  reportUsage?(receipt: UsageReceipt): void;
  /** Reserve a separate advisor allowance before enabling the advisor for this turn. */
  reserveAdvisor?(expected?: { provider?: string; model?: string }): void;
}
export type Handler = (
  input: Input,
  signal: AbortSignal,
  context?: TurnContext,
) => Promise<Result | void>;
