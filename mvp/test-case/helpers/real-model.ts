import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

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
export const PROXY_MAX_TOKENS = 4096;
export const PROXY_MAX_BODY_BYTES = 256 * 1024;

function proxyError(status: number, type: string, message: string): Response {
  return Response.json({ type: "error", error: { type, message } }, { status });
}

function constantTimeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function containsSecret(content: string | Uint8Array, secret: string): boolean {
  try {
    assertNoSecret("proxy data", content, secret);
    return false;
  } catch {
    return true;
  }
}

/** Scan raw content and decoded JSON/SSE values, including text split across SSE events. */
function responseContainsSecret(body: Buffer, secret: string): boolean {
  if (containsSecret(body, secret)) return true;
  const text = body.toString("utf8");
  let found = false;
  const deltas: Record<string, string> = { text: "", partial_json: "", thinking: "" };
  const visit = (value: unknown): void => {
    if (found) return;
    if (typeof value === "string") {
      if (containsSecret(value, secret)) found = true;
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        visit(k);
        visit(v);
      }
    }
  };
  try {
    visit(JSON.parse(text));
    return found;
  } catch {
    // Not a single JSON document; inspect SSE events below.
  }
  const dataLines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    dataLines.push(data);
    try {
      const event = JSON.parse(data) as { delta?: Record<string, unknown> };
      visit(event);
      const d = event && typeof event === "object" ? event.delta : undefined;
      if (d && typeof d === "object") {
        for (const field of Object.keys(deltas)) {
          if (typeof d[field] === "string") deltas[field] += d[field] as string;
        }
      }
    } catch {
      // Ignore non-JSON SSE lines.
    }
  }
  if (containsSecret(dataLines.join(""), secret)) found = true;
  for (const value of Object.values(deltas)) {
    if (containsSecret(value, secret)) found = true;
  }
  return found;
}

class BodyTooLarge extends Error {}

async function readLimitedBody(req: Request): Promise<Buffer> {
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > PROXY_MAX_BODY_BYTES) throw new BodyTooLarge();
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PROXY_MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new BodyTooLarge();
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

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
  const localToken = randomBytes(32).toString("hex");
  let upstreamLeakedKey = false;
  let signalViolation!: (err: Error) => void;
  const violation = new Promise<never>((_, reject) => {
    signalViolation = reject;
  });
  // The test may attach later; avoid an unhandled rejection in the meantime.
  void violation.catch(() => undefined);
  const pending = new Set<Promise<unknown>>();
  let port = 0;

  const markViolation = (): Response => {
    if (!upstreamLeakedKey) {
      upstreamLeakedKey = true;
      signalViolation(new Error("API key detected in upstream response"));
    }
    stats.statuses.push(502);
    return proxyError(502, "api_error", "upstream response blocked");
  };

  const handle = async (req: Request): Promise<Response> => {
    const host = req.headers.get("host");
    const allowedHosts = ["127.0.0.1:" + port, "localhost:" + port];
    if (host === null || !allowedHosts.includes(host)) {
      return proxyError(403, "permission_error", "unexpected Host");
    }
    const origin = req.headers.get("origin");
    if (origin !== null && !allowedHosts.some((h) => origin === "http://" + h)) {
      return proxyError(403, "permission_error", "external Origin rejected");
    }

    const xKey = req.headers.get("x-api-key");
    const authorization = req.headers.get("authorization");
    let authenticated = false;
    if (xKey !== null || authorization !== null) {
      authenticated = true;
      if (xKey !== null) authenticated = constantTimeEqual(xKey, localToken) && authenticated;
      if (authorization !== null) {
        const match = /^Bearer (.+)$/i.exec(authorization);
        authenticated = (match !== null && constantTimeEqual(match[1]!, localToken)) && authenticated;
      }
    }
    if (!authenticated) return proxyError(401, "authentication_error", "invalid local token");

    const path = new URL(req.url).pathname;
    const contentType = req.headers.get("content-type");
    const isJson = contentType !== null && /^\s*application\/json\s*(?:;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*)?$/i.test(contentType);

    if (!isJson) return proxyError(415, "invalid_request_error", "content-type must be application/json");
    if (req.method === "GET" && path === "/v1/models") {
      return Response.json({ data: [{ id: REAL_MODEL_NAME, type: "model", display_name: REAL_MODEL_NAME }] });
    }
    if (req.method !== "POST" || path !== "/v1/messages") {
      return proxyError(404, "not_found_error", "unsupported path");
    }
    if (upstreamLeakedKey) return proxyError(502, "api_error", "upstream response blocked");

    let body: Buffer;
    try {
      body = await readLimitedBody(req);
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        return proxyError(413, "invalid_request_error", "request body exceeds 256KB");
      }
      return proxyError(400, "invalid_request_error", "cannot read request body");
    }
    let parsed: { model?: unknown; max_tokens?: unknown };
    try {
      const value: unknown = JSON.parse(body.toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
      parsed = value as { model?: unknown; max_tokens?: unknown };
    } catch {
      return proxyError(400, "invalid_request_error", "invalid JSON");
    }
    if (parsed.model !== REAL_MODEL_NAME) {
      return proxyError(400, "invalid_request_error", "unexpected model");
    }
    const maxTokens = parsed.max_tokens;
    if (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > PROXY_MAX_TOKENS) {
      return proxyError(400, "invalid_request_error", "max_tokens must be an integer between 1 and 4096");
    }
    if (upstreamLeakedKey) return proxyError(502, "api_error", "upstream response blocked");
    if (stats.calls >= maxCalls) {
      stats.blocked++;
      return proxyError(400, "invalid_request_error", "real model call limit exceeded");
    }
    stats.calls++;
    stats.models.push(REAL_MODEL_NAME);
    try {
      const res = await fetch(upstream + "/v1/messages", {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "anthropic-version": req.headers.get("anthropic-version") ?? "2023-06-01",
          "x-api-key": options.apiKey,
        },
        body: body.toString("utf8"),
        signal: AbortSignal.timeout(90_000),
      });
      const headers = {
        "content-type": res.headers.get("content-type") ?? "application/json",
      };
      const headerLeak = Object.entries(headers).some(
        ([k, v]) => containsSecret(k, options.apiKey) || containsSecret(v, options.apiKey),
      );
      const chunks: Buffer[] = [];
      let leaked = headerLeak;
      const overlap = Math.max(
        ...[options.apiKey, JSON.stringify(options.apiKey).slice(1, -1), encodeURIComponent(options.apiKey)].map(
          (v) => Buffer.byteLength(v),
        ),
      ) - 1;
      let tail = Buffer.alloc(0);
      if (res.body) {
        const reader = res.body.getReader();
        try {
          if (headerLeak) {
            if (!upstreamLeakedKey) {
              upstreamLeakedKey = true;
              signalViolation(new Error("API key detected in upstream response"));
            }
            await reader.cancel().catch(() => undefined);
          } else {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              const chunk = Buffer.from(value);
              chunks.push(chunk);
              const window = Buffer.concat([tail, chunk]);
              if (containsSecret(window, options.apiKey)) {
                leaked = true;
                if (!upstreamLeakedKey) {
                  upstreamLeakedKey = true;
                  signalViolation(new Error("API key detected in upstream response"));
                }
                await reader.cancel().catch(() => undefined);
                break;
              }
              tail = overlap > 0 ? Buffer.from(window.subarray(Math.max(0, window.length - overlap))) : Buffer.alloc(0);
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      const responseBody = Buffer.concat(chunks);
      if (!leaked) leaked = responseContainsSecret(responseBody, options.apiKey);
      // Notify the test before returning; never forward any part of a leaking response.
      if (leaked) return markViolation();
      if (upstreamLeakedKey) {
        stats.statuses.push(502);
        return proxyError(502, "api_error", "upstream response blocked");
      }
      stats.statuses.push(res.status);
      const usage = responseUsage(responseBody.toString("utf8"));
      stats.inputTokens += usage.input;
      stats.outputTokens += usage.output;
      return new Response(responseBody, { status: res.status, headers });
    } catch {
      stats.statuses.push(502);
      return proxyError(502, "api_error", "upstream model request failed");
    }
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    maxRequestBodySize: 1024 * 1024,
    fetch(req) {
      const p = handle(req);
      pending.add(p);
      void p.finally(() => pending.delete(p)).catch(() => undefined);
      return p;
    },
  });
  port = server.port!;
  return {
    url: "http://127.0.0.1:" + server.port,
    localToken,
    stats,
    leakedUpstream: () => upstreamLeakedKey,
    /** Reject as soon as the proxy detects the real key in an upstream response. */
    guard<T>(work: Promise<T>): Promise<T> {
      if (upstreamLeakedKey) {
        void work.catch(() => undefined);
        return Promise.reject(new Error("API key detected in upstream response"));
      }
      return Promise.race([work, violation]);
    },
    async stop() {
      await Promise.allSettled([...pending]);
      server.stop(true);
    },
  };
}
