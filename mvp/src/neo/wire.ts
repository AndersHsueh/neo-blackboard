import type { ToolTier } from "./workspace-tools";
import type { Filter, Fact, UsageReceipt } from "../types";
export interface Request {
  kind: "turn";
  system: string;
  prompt: string;
  checkpoint: string | null;
  listen?: Required<Filter>;
  /** Set only by an explicit host-approved advisor request. */
  advisor?: boolean;
  toolTier?: ToolTier;
}
export type Command = Request | { kind: "deliver"; fact: Fact };
export type Reply =
  | { kind: "ready" | "waiting" }
  | { kind: "error"; message: string }
  | {
      kind: "start";
      session: string;
      model: string;
      provider: string;
      pid: number;
      state: "restored" | "new" | "idle";
      history: number;
    }
  | { kind: "injected"; event: string; session: string }
  | {
      kind: "done";
      answer: string;
      path: string;
      session: string;
      iterations: number;
      tools: number;
      promptTokens: number;
      completionTokens: number;
      advisorUsage?: UsageReceipt["advisorUsage"];
      advisorUnused?: boolean;
    };
