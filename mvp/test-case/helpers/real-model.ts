import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";

export const REAL_MODEL_PROVIDER = "minimax";
export const REAL_MODEL_NAME = "DeepSeek-Flash";
export const REAL_MODEL_BASE_URL = "https://api.minimaxi.com/anthropic";
export const REAL_MODEL_MAX_CALLS = 20;

export function realModelSkipReason(env: Record<string, string | undefined>): string | null {
  const reasons: string[] = [];
  if (env.NB_REAL_MODEL !== "1") reasons.push("NB_REAL_MODEL is not 1");
  if (!env.MINIMAX_API_KEY) reasons.push("MINIMAX_API_KEY is unset or empty");
  return reasons.length ? reasons.join("; ") : null;
}

/** Fail without including either the secret or the inspected content in the error. */
export function assertNoSecret(label: string, content: string | Uint8Array, secret: string): void {
  if (!secret) throw new Error("cannot check for an empty secret");
  const buf = typeof content === "string" ? Buffer.from(content) : Buffer.from(content);
  const variants = new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]);
  for (const v of variants) {
    if (buf.includes(Buffer.from(v))) throw new Error("API key detected in " + label);
  }
}

export function assertDirectoryNoSecret(root: string, secret: string, label = "directory"): number {
  let count = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const st = lstatSync(path);
      if (st.isSymbolicLink()) {
        assertNoSecret(label + " symlink", readlinkSync(path), secret);
      } else if (st.isDirectory()) {
        walk(path);
      } else if (st.isFile()) {
        assertNoSecret(label + " file " + path.slice(root.length), readFileSync(path), secret);
        count++;
      }
    }
  };
  walk(root);
  return count;
}

export function safeError(err: unknown, secret: string): string {
  const message = err instanceof Error ? err.message : String(err);
  return secret ? message.split(secret).join("[REDACTED]") : message;
}

/** Capture this process's console and stdout/stderr until restore() is called. */
export function captureOutput(): { text(): string; restore(): void } {
  const chunks: Buffer[] = [];
  const outWrite = process.stdout.write;
  const errWrite = process.stderr.write;
  const methods = ["log", "error", "warn", "info", "debug", "trace"] as const;
  const originals = methods.map((m) => console[m]);
  const collect = (chunk: unknown, encoding?: unknown): boolean => {
    if (typeof chunk === "string") {
      const enc = typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8";
      chunks.push(Buffer.from(chunk, enc));
    } else if (chunk instanceof Uint8Array) {
      chunks.push(Buffer.from(chunk));
    }
    return true;
  };
  const writer = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
    collect(chunk, encoding);
    const done = typeof encoding === "function" ? encoding : cb;
    if (typeof done === "function") (done as () => void)();
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = writer;
  process.stderr.write = writer;
  for (const m of methods) {
    console[m] = (...args: unknown[]) => {
      chunks.push(Buffer.from(format(...args) + "\n"));
    };
  }
  let restored = false;
  return {
    text: () => Buffer.concat(chunks).toString("utf8"),
    restore() {
      if (restored) return;
      restored = true;
      process.stdout.write = outWrite;
      process.stderr.write = errWrite;
      methods.forEach((m, i) => {
        console[m] = originals[i]!;
      });
    },
  };
}

export interface MeteredProxyStats {
  calls: number;
  blocked: number;
  inputTokens: number;
  outputTokens: number;
  models: string[];
  statuses: number[];
}

function responseUsage(body: string): { input: number; output: number } {
  let input = 0;
  let cacheCreate = 0;
  let cacheRead = 0;
  let output = 0;
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const obj = value as Record<string, unknown>;
    const usage = obj.usage;
    if (usage && typeof usage === "object") {
      const u = usage as Record<string, unknown>;
      if (typeof u.input_tokens === "number") input = Math.max(input, u.input_tokens);
      if (typeof u.cache_creation_input_tokens === "number")
        cacheCreate = Math.max(cacheCreate, u.cache_creation_input_tokens);
      if (typeof u.cache_read_input_tokens === "number")
        cacheRead = Math.max(cacheRead, u.cache_read_input_tokens);
      if (typeof u.output_tokens === "number") output = Math.max(output, u.output_tokens);
    }
    if (obj.message) visit(obj.message);
  };
  try {
    visit(JSON.parse(body));
  } catch {
    for (const line of body.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try {
        visit(JSON.parse(line.slice(5).trim()));
      } catch {
        // Ignore non-JSON SSE lines such as [DONE].
      }
    }
  }
  return { input: input + cacheCreate + cacheRead, output };
}

/**
 * Local forwarding proxy that enforces a hard limit before sending any request upstream.
 * The real key stays in this process's memory and is injected only into upstream requests.
 */
export function startMeteredProxy(options: {
  upstream: string;
  apiKey: string;
  maxCalls?: number;
  stats?: MeteredProxyStats;
}) {
  const maxCalls = options.maxCalls ?? REAL_MODEL_MAX_CALLS;
  const stats: MeteredProxyStats = options.stats ?? {
    calls: 0,
    blocked: 0,
    inputTokens: 0,
    outputTokens: 0,
    models: [],
    statuses: [],
  };
  const upstream = options.upstream.replace(/\/+$/, "");
  let upstreamLeakedKey = false;
  const pending = new Set<Promise<unknown>>();

  const handle = async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/v1/models") {
      return Response.json({ data: [{ id: REAL_MODEL_NAME, type: "model", display_name: REAL_MODEL_NAME }] });
    }
    if (req.method !== "POST" || path !== "/v1/messages") {
      return Response.json({ type: "error", error: { type: "not_found_error", message: "unsupported path" } }, { status: 404 });
    }
    const body = await req.text();
    let model: unknown;
    try {
      model = (JSON.parse(body) as { model?: unknown }).model;
    } catch {
      return Response.json({ type: "error", error: { type: "invalid_request_error", message: "invalid JSON" } }, { status: 400 });
    }
    if (model !== REAL_MODEL_NAME) {
      return Response.json({ type: "error", error: { type: "invalid_request_error", message: "unexpected model" } }, { status: 400 });
    }
    if (stats.calls >= maxCalls) {
      stats.blocked++;
      return Response.json(
        { type: "error", error: { type: "invalid_request_error", message: "real model call limit exceeded" } },
        { status: 400 },
      );
    }
    stats.calls++;
    stats.models.push(model);
    try {
      const res = await fetch(upstream + "/v1/messages", {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "anthropic-version": req.headers.get("anthropic-version") ?? "2023-06-01",
          "x-api-key": options.apiKey,
        },
        body,
        signal: AbortSignal.timeout(90_000),
      });
      const text = await res.text();
      stats.statuses.push(res.status);
      const usage = responseUsage(text);
      stats.inputTokens += usage.input;
      stats.outputTokens += usage.output;
      try {
        assertNoSecret("upstream response", text, options.apiKey);
      } catch {
        upstreamLeakedKey = true;
      }
      return new Response(text, {
        status: res.status,
        headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
      });
    } catch {
      stats.statuses.push(502);
      return Response.json(
        { type: "error", error: { type: "api_error", message: "upstream model request failed" } },
        { status: 502 },
      );
    }
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    fetch(req) {
      const p = handle(req);
      pending.add(p);
      void p.finally(() => pending.delete(p)).catch(() => undefined);
      return p;
    },
  });
  return {
    url: "http://127.0.0.1:" + server.port,
    stats,
    leakedUpstream: () => upstreamLeakedKey,
    async stop() {
      await Promise.allSettled([...pending]);
      server.stop(true);
    },
  };
}
