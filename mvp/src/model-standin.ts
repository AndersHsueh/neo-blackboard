import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { normalizeModelPolicy, type ModelPolicy } from "./policy";

export interface StandinToolCall {
  id?: string;
  name: string;
  input: Record<string, unknown>;
}

export interface StandinUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export type StandinStep =
  | {
      type: "text";
      text: string;
      usage?: StandinUsage;
      delayMs?: number;
    }
  | {
      type: "tool_use";
      id?: string;
      name: string;
      input: Record<string, unknown>;
      text?: string;
      usage?: StandinUsage;
      delayMs?: number;
    }
  | {
      type: "tool_calls";
      calls: StandinToolCall[];
      text?: string;
      usage?: StandinUsage;
      delayMs?: number;
    }
  | {
      type: "error";
      status: number;
      errorType?: string;
      message: string;
      delayMs?: number;
    };

export interface StandinRequestRecord {
  index: number;
  method: string;
  path: string;
  model: string;
  stream: boolean;
  system: unknown;
  messages: unknown[];
  tools: Array<{ name: string; description?: string; input_schema?: unknown }>;
  toolNames: string[];
  hasApiKey: boolean;
  rawBody: Record<string, unknown>;
}

export interface ModelStandinOptions {
  /** Provider name written into settings.json and policy JSON (default "standin"). */
  providerName?: string;
  /** Model ID exposed by /v1/models and echoed in messages (default "standin-claude"). */
  model?: string;
  /** Fake API key validated on incoming requests (default "sk-standin-test-key-never-leak"). */
  apiKey?: string;
  /** When true (default), requests without a matching x-api-key or Bearer token receive 401. */
  requireApiKey?: boolean;
  /** Sequential scripted responses for /v1/messages calls. */
  steps?: StandinStep[];
  /** Dynamic responder (takes precedence over steps when provided). */
  respond?: (req: StandinRequestRecord) => StandinStep | Promise<StandinStep>;
  /** Fallback step when steps queue is exhausted (defaults to echoing "standin-ok-<index>"). */
  defaultStep?: StandinStep;
}

export interface ModelStandin {
  readonly url: string;
  readonly port: number;
  readonly providerName: string;
  readonly model: string;
  readonly apiKey: string;
  readonly requests: StandinRequestRecord[];
  pushStep(step: StandinStep): void;
  setScript(steps: StandinStep[]): void;
  reset(): void;
  stop(): void;
}

function sseEvent(event: string, data: Record<string, unknown>): string {
  return "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n";
}

function extractApiKey(req: Request): string | null {
  const xKey = req.headers.get("x-api-key");
  if (xKey) return xKey.trim();
  const auth = req.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return null;
}

function buildAnthropicResponse(
  step: Exclude<StandinStep, { type: "error" }>,
  model: string,
  stream: boolean,
  reqIndex: number,
): Response {
  const msgId = "msg_standin_" + reqIndex;
  const inputTokens = step.usage?.inputTokens ?? 24;
  const outputTokens = step.usage?.outputTokens ?? 16;

  const contentBlocks: Array<
    | { type: "text"; text: string }
    | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  > = [];

  if (step.type === "text") {
    contentBlocks.push({ type: "text", text: step.text });
  } else if (step.type === "tool_use") {
    if (step.text) contentBlocks.push({ type: "text", text: step.text });
    contentBlocks.push({
      type: "tool_use",
      id: step.id ?? "toolu_standin_" + reqIndex + "_0",
      name: step.name,
      input: step.input,
    });
  } else {
    if (step.text) contentBlocks.push({ type: "text", text: step.text });
    for (let i = 0; i < step.calls.length; i++) {
      const c = step.calls[i]!;
      contentBlocks.push({
        type: "tool_use",
        id: c.id ?? "toolu_standin_" + reqIndex + "_" + i,
        name: c.name,
        input: c.input,
      });
    }
  }

  const hasTools = contentBlocks.some((b) => b.type === "tool_use");
  const stopReason = hasTools ? "tool_use" : "end_turn";

  if (!stream) {
    return Response.json({
      id: msgId,
      type: "message",
      role: "assistant",
      model,
      content: contentBlocks,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    });
  }

  const chunks: string[] = [];
  chunks.push(
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: msgId,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    }),
  );

  for (let idx = 0; idx < contentBlocks.length; idx++) {
    const block = contentBlocks[idx]!;
    if (block.type === "text") {
      chunks.push(
        sseEvent("content_block_start", {
          type: "content_block_start",
          index: idx,
          content_block: { type: "text", text: "" },
        }),
      );
      if (block.text.length > 0) {
        chunks.push(
          sseEvent("content_block_delta", {
            type: "content_block_delta",
            index: idx,
            delta: { type: "text_delta", text: block.text },
          }),
        );
      }
      chunks.push(sseEvent("content_block_stop", { type: "content_block_stop", index: idx }));
    } else {
      chunks.push(
        sseEvent("content_block_start", {
          type: "content_block_start",
          index: idx,
          content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
        }),
      );
      chunks.push(
        sseEvent("content_block_delta", {
          type: "content_block_delta",
          index: idx,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
        }),
      );
      chunks.push(sseEvent("content_block_stop", { type: "content_block_stop", index: idx }));
    }
  }

  chunks.push(
    sseEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    }),
  );
  chunks.push(sseEvent("message_stop", { type: "message_stop" }));

  return new Response(chunks.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

/**
 * Start a local HTTP Anthropic-compatible model stand-in on 127.0.0.1.
 * Returns scripted text or tool_use responses without calling any real model API.
 */
export function startModelStandin(options: ModelStandinOptions = {}): ModelStandin {
  const providerName = options.providerName ?? "standin";
  const model = options.model ?? "standin-claude";
  const apiKey = options.apiKey ?? "sk-standin-test-key-never-leak";
  const requireApiKey = options.requireApiKey ?? true;
  const requests: StandinRequestRecord[] = [];
  let script: StandinStep[] = [...(options.steps ?? [])];
  let cursor = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const providedKey = extractApiKey(req);
      const keyOk = providedKey === apiKey;

      if (requireApiKey && !keyOk) {
        return Response.json(
          {
            type: "error",
            error: { type: "authentication_error", message: "invalid api key" },
          },
          { status: 401 },
        );
      }

      if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
        return Response.json({
          data: [{ id: model, type: "model", display_name: model }],
        });
      }

      if (req.method === "POST" && (path === "/v1/messages" || path === "/messages")) {
        let rawBody: Record<string, unknown>;
        try {
          rawBody = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { type: "error", error: { type: "invalid_request_error", message: "invalid JSON body" } },
            { status: 400 },
          );
        }
        const tools = Array.isArray(rawBody.tools)
          ? (rawBody.tools as Array<{ name: string; description?: string; input_schema?: unknown }>)
          : [];
        const record: StandinRequestRecord = {
          index: requests.length,
          method: req.method,
          path,
          model: typeof rawBody.model === "string" ? rawBody.model : model,
          stream: rawBody.stream === true,
          system: rawBody.system,
          messages: Array.isArray(rawBody.messages) ? (rawBody.messages as unknown[]) : [],
          tools,
          toolNames: tools.map((t) => t.name).filter((n): n is string => typeof n === "string"),
          hasApiKey: providedKey !== null && providedKey.length > 0,
          rawBody,
        };
        requests.push(record);

        let step: StandinStep;
        if (options.respond) {
          step = await options.respond(record);
        } else if (cursor < script.length) {
          step = script[cursor++]!;
        } else if (options.defaultStep) {
          step = options.defaultStep;
        } else {
          step = { type: "text", text: "standin-ok-" + requests.length };
        }

        if (step.delayMs && step.delayMs > 0) {
          await Bun.sleep(step.delayMs);
        }

        if (step.type === "error") {
          return Response.json(
            {
              type: "error",
              error: { type: step.errorType ?? "api_error", message: step.message },
            },
            { status: step.status },
          );
        }

        return buildAnthropicResponse(step, record.model || model, record.stream, record.index);
      }

      return Response.json(
        { type: "error", error: { type: "not_found_error", message: "not found: " + path } },
        { status: 404 },
      );
    },
  });

  const port = server.port!;
  return {
    url: "http://127.0.0.1:" + port,
    port,
    providerName,
    model,
    apiKey,
    requests,
    pushStep(step: StandinStep) {
      script.push(step);
    },
    setScript(steps: StandinStep[]) {
      script = [...steps];
      cursor = 0;
    },
    reset() {
      requests.length = 0;
      cursor = 0;
    },
    stop() {
      server.stop(true);
    },
  };
}

/** Write a Neo settings.json (0600) pointing to the local Anthropic-compatible model stand-in. */
export function writeStandinSettings(
  settingsDir: string,
  standin: Pick<ModelStandin, "url" | "apiKey" | "model" | "providerName">,
  opts: { maxTokens?: number } = {},
): string {
  mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
  chmodSync(settingsDir, 0o700);
  const filePath = join(settingsDir, "settings.json");
  writeFileSync(
    filePath,
    JSON.stringify(
      {
        default_provider: standin.providerName,
        default_model_tier: "default",
        classifier_provider: standin.providerName,
        classifier_model_name: standin.model,
        providers: [
          {
            provider_name: standin.providerName,
            api_type: "anthropic",
            provider_type: "anthropic",
            base_url: standin.url + "/v1",
            api_key: standin.apiKey,
            default_model_name: standin.model,
            deep_reasoning_model_name: standin.model,
            balanced_model_name: standin.model,
            fast_model_name: standin.model,
            max_tokens: opts.maxTokens ?? 256,
            temperature: 0,
            context_window: 100_000,
          },
        ],
        retry: { max_attempts: 1 },
        memory: { enabled: false },
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  chmodSync(filePath, 0o600);
  return filePath;
}

/** Write a #12 fixed ModelPolicy JSON file (0600) matching the model stand-in. */
export function writeStandinPolicy(
  policyFile: string,
  standin: Pick<ModelStandin, "model" | "providerName">,
  overrides: Partial<ModelPolicy> = {},
): ModelPolicy {
  const policy = normalizeModelPolicy({
    provider: standin.providerName,
    model: standin.model,
    autoModel: false,
    fallback: false,
    advisor: "off",
    maxCalls: 100,
    maxCallMicroUSD: 100_000,
    feeLimitMicroUSD: 5_000_000,
    principalCents: 10_000,
    pricing: [{ provider: standin.providerName, model: standin.model, input: 1, output: 1 }],
    ...overrides,
  });
  mkdirSync(dirname(policyFile), { recursive: true, mode: 0o700 });
  writeFileSync(policyFile, JSON.stringify(policy, null, 2) + "\n", { mode: 0o600 });
  chmodSync(policyFile, 0o600);
  return policy;
}
