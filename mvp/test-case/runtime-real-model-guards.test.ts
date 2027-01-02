import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  REAL_MODEL_MAX_CALLS,
  REAL_MODEL_NAME,
  assertDirectoryNoSecret,
  assertNoSecret,
  captureOutput,
  realModelSkipReason,
  safeError,
  startMeteredProxy,
} from "./helpers/real-model";

const FAKE = "offline-fake-credential-24680";
const dirs: string[] = [];
function mkDir(): string {
  const d = mkdtempSync(join(tmpdir(), "nb-i33-guard-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function errorOf(fn: () => unknown): string {
  try {
    fn();
    return "";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

test("#33 real-model guard enables only when NB_REAL_MODEL=1 and MINIMAX_API_KEY is non-empty", () => {
  expect(realModelSkipReason({})).toContain("NB_REAL_MODEL");
  expect(realModelSkipReason({})).toContain("MINIMAX_API_KEY");
  expect(realModelSkipReason({ NB_REAL_MODEL: "1" })).toContain("MINIMAX_API_KEY");
  expect(realModelSkipReason({ NB_REAL_MODEL: "1", MINIMAX_API_KEY: "" })).toContain("MINIMAX_API_KEY");
  expect(realModelSkipReason({ NB_REAL_MODEL: "0", MINIMAX_API_KEY: FAKE })).toBe("NB_REAL_MODEL is not 1");
  expect(realModelSkipReason({ MINIMAX_API_KEY: FAKE })).toBe("NB_REAL_MODEL is not 1");
  expect(realModelSkipReason({ NB_REAL_MODEL: "1", MINIMAX_API_KEY: FAKE })).toBeNull();
});

test("#33 real-model leak assertions detect keys in text, captured output, nested files, and symlinks without echoing them", () => {
  const dir = mkDir();
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "nested", "clean.txt"), "clean output");
  expect(() => assertNoSecret("text", "clean", FAKE)).not.toThrow();
  expect(assertDirectoryNoSecret(dir, FAKE)).toBe(1);

  const textError = errorOf(() => assertNoSecret("board events", "before " + FAKE + " after", FAKE));
  expect(textError).toBe("API key detected in board events");

  const capture = captureOutput();
  let captured = "";
  try {
    console.log("console", FAKE);
    console.error("error");
    process.stdout.write("stdout ");
    process.stderr.write(FAKE);
    captured = capture.text();
  } finally {
    capture.restore();
  }
  expect(captured.includes(FAKE)).toBe(true);
  expect(errorOf(() => assertNoSecret("stdout/stderr", captured, FAKE))).toBe("API key detected in stdout/stderr");

  const leaked = join(dir, "nested", "leak.bin");
  writeFileSync(leaked, Buffer.concat([Buffer.from([0, 1, 255]), Buffer.from(FAKE)]));
  const fileError = errorOf(() => assertDirectoryNoSecret(dir, FAKE));
  expect(fileError).toContain("API key detected");
  expect(fileError.includes(FAKE)).toBe(false);
  rmSync(leaked);

  symlinkSync(FAKE, join(dir, "link"));
  const linkError = errorOf(() => assertDirectoryNoSecret(dir, FAKE));
  expect(linkError).toContain("API key detected");
  expect(linkError.includes(FAKE)).toBe(false);
  expect(safeError(new Error("failed with " + FAKE), FAKE)).toBe("failed with [REDACTED]");
});

test("#33 real-model metering counts tokens for JSON and SSE and blocks calls after 20", async () => {
  let upstreamCalls = 0;
  let authOk = true;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      upstreamCalls++;
      authOk = authOk && req.headers.get("x-api-key") === FAKE;
      const body = (await req.json()) as { stream?: boolean };
      if (body.stream) {
        return new Response(
          [
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":7,"output_tokens":1}}}',
            'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}',
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return Response.json({ usage: { input_tokens: 3, output_tokens: 2 } });
    },
  });
  const proxy = startMeteredProxy({ upstream: "http://127.0.0.1:" + upstream.port, apiKey: FAKE });
  try {
    expect(REAL_MODEL_MAX_CALLS).toBe(20);
    for (let i = 0; i < 20; i++) {
      const res = await fetch(proxy.url + "/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": proxy.localToken },
        body: JSON.stringify({ model: REAL_MODEL_NAME, max_tokens: 256, stream: i === 0 }),
      });
      expect(res.status).toBe(200);
      await res.text();
    }
    const blocked = await fetch(proxy.url + "/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": proxy.localToken },
      body: JSON.stringify({ model: REAL_MODEL_NAME, max_tokens: 256 }),
    });
    expect(blocked.status).toBe(400);
    expect(upstreamCalls).toBe(20);
    expect(authOk).toBe(true);
    expect(proxy.stats.calls).toBe(20);
    expect(proxy.stats.blocked).toBe(1);
    expect(proxy.stats.inputTokens).toBe(7 + 19 * 3);
    expect(proxy.stats.outputTokens).toBe(4 + 19 * 2);
  } finally {
    await proxy.stop();
    upstream.stop(true);
  }
});

test("#33 real-model standalone suite skips and prints the reason when not enabled", async () => {
  const entry = resolve(import.meta.dir, "runtime-real-model");
  for (const overrides of [
    { NB_REAL_MODEL: "", MINIMAX_API_KEY: "" },
    { NB_REAL_MODEL: "1", MINIMAX_API_KEY: "" },
    { NB_REAL_MODEL: "", MINIMAX_API_KEY: FAKE },
  ]) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    Object.assign(env, overrides);
    const p = Bun.spawn([entry], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const combined = out + err;
    expect(code).toBe(0);
    expect(combined).toContain("SKIP runtime-real-model:");
    expect(combined.includes(FAKE)).toBe(false);
  }
});

type Proxy = ReturnType<typeof startMeteredProxy>;
type Handler = (req: Request) => Response | Promise<Response>;

async function withProxy(handler: Handler, fn: (proxy: Proxy, state: { calls: number }) => Promise<void>) {
  const state = { calls: 0 };
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      state.calls++;
      return handler(req);
    },
  });
  const proxy = startMeteredProxy({ upstream: "http://127.0.0.1:" + upstream.port, apiKey: FAKE });
  try {
    await fn(proxy, state);
  } finally {
    await proxy.stop();
    upstream.stop(true);
  }
}

function localHeaders(proxy: Proxy, overrides: Record<string, string | null> = {}): Record<string, string> {
  const values: Record<string, string | null> = {
    "content-type": "application/json",
    "x-api-key": proxy.localToken,
    ...overrides,
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) if (v !== null) out[k] = v;
  return out;
}

async function post(proxy: Proxy, overrides: Record<string, string | null> = {}, body?: string): Promise<number> {
  const res = await fetch(proxy.url + "/v1/messages", {
    method: "POST",
    headers: localHeaders(proxy, overrides),
    body: body ?? JSON.stringify({ model: REAL_MODEL_NAME, max_tokens: 256 }),
  });
  await res.text();
  return res.status;
}

function rawRequest(
  proxy: Proxy,
  headers: Record<string, string>,
  body: string | string[] = JSON.stringify({ model: REAL_MODEL_NAME, max_tokens: 256 }),
  method = "POST",
  path = "/v1/messages",
): Promise<number> {
  const port = Number(new URL(proxy.url).port);
  return new Promise((resolvePromise, reject) => {
    const chunked = Array.isArray(body);
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...headers,
          ...(method === "POST"
            ? chunked
              ? { "transfer-encoding": "chunked" }
              : { "content-length": String(Buffer.byteLength(body)) }
            : {}),
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolvePromise(res.statusCode ?? 0));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (method === "POST") {
      if (Array.isArray(body)) for (const part of body) req.write(part);
      else req.write(body);
    }
    req.end();
  });
}

const okHandler: Handler = () => Response.json({ usage: { input_tokens: 1, output_tokens: 1 } });

test("#33 proxy rejects missing and wrong local tokens with 401 and accepts x-api-key or Bearer", async () => {
  await withProxy(async (req) => {
    expect(req.headers.get("x-api-key")).toBe(FAKE);
    expect(req.headers.get("authorization")).toBeNull();
    return okHandler(req);
  }, async (proxy, state) => {
    expect(proxy.localToken).toMatch(/^[a-f0-9]{64}$/);
    expect(proxy.localToken).not.toBe(FAKE);
    const other = startMeteredProxy({ upstream: "http://127.0.0.1:1", apiKey: FAKE });
    try {
      expect(other.localToken).not.toBe(proxy.localToken);
    } finally {
      await other.stop();
    }
    const bad: Record<string, string | null>[] = [
      { "x-api-key": null },
      { "x-api-key": "wrong" },
      { "x-api-key": "local-metering-proxy-placeholder" },
      { "x-api-key": FAKE },
      { "x-api-key": null, authorization: "Bearer wrong" },
      { "x-api-key": null, authorization: "Basic " + proxy.localToken },
      { "x-api-key": proxy.localToken, authorization: "Bearer wrong" },
      { "x-api-key": "wrong", authorization: "Bearer " + proxy.localToken },
    ];
    for (const headers of bad) expect(await post(proxy, headers)).toBe(401);
    expect(await rawRequest(proxy, { "content-type": "application/json" }, "", "GET", "/v1/models")).toBe(401);
    expect(state.calls).toBe(0);
    expect(proxy.stats.calls).toBe(0);

    expect(await post(proxy)).toBe(200);
    expect(await post(proxy, { "x-api-key": null, authorization: "Bearer " + proxy.localToken })).toBe(200);
    expect(await post(proxy, { authorization: "Bearer " + proxy.localToken })).toBe(200);
    expect(state.calls).toBe(3);
    const realTest = readFileSync(join(import.meta.dir, "runtime-real-model.test.ts"), "utf8");
    expect(realTest).toContain("api_key: proxy.localToken");
    expect(realTest).not.toContain("local-metering-proxy-placeholder");
  });
});

test("#33 proxy rejects unexpected Host and external Origin headers", async () => {
  await withProxy(okHandler, async (proxy, state) => {
    const port = new URL(proxy.url).port;
    for (const host of ["evil.example:" + port, "evil.example", "127.0.0.1", "localhost:1", "127.0.0.1.evil.example:" + port]) {
      expect(await rawRequest(proxy, { ...localHeaders(proxy), host })).toBe(403);
    }
    for (const origin of ["https://evil.example", "http://evil.example:" + port, "null", "http://localhost:1", "https://localhost:" + port]) {
      expect(await post(proxy, { origin })).toBe(403);
    }
    expect(state.calls).toBe(0);
    for (const host of ["127.0.0.1:" + port, "localhost:" + port]) {
      expect(await rawRequest(proxy, { ...localHeaders(proxy), host })).toBe(200);
      expect(await post(proxy, { origin: "http://" + host })).toBe(200);
    }
    expect(state.calls).toBe(4);
  });
});

test("#33 proxy rejects text/plain, missing, and other non-JSON content types with 415", async () => {
  await withProxy(okHandler, async (proxy, state) => {
    for (const contentType of ["text/plain", "application/x-www-form-urlencoded", "application/jsonp", "multipart/form-data", null]) {
      expect(await post(proxy, { "content-type": contentType })).toBe(415);
      const headers = localHeaders(proxy, { "content-type": contentType });
      expect(await rawRequest(proxy, headers, "", "GET", "/v1/models")).toBe(415);
    }
    expect(state.calls).toBe(0);
    expect(await post(proxy, { "content-type": "application/json; charset=utf-8" })).toBe(200);
    expect(state.calls).toBe(1);
  });
});

function sse(event: unknown): string {
  return "data: " + JSON.stringify(event) + "\n\n";
}

async function expectBlocked(handler: Handler): Promise<void> {
  await withProxy(handler, async (proxy, state) => {
    expect(proxy.leakedUpstream()).toBe(false);
    // Represents a test waiting on something else; it must fail without waiting for its own work.
    let guardedError = "";
    const guarded = proxy.guard(new Promise<never>(() => {})).catch((err: unknown) => {
      guardedError = err instanceof Error ? err.message : String(err);
      return guardedError;
    });
    const res = await fetch(proxy.url + "/v1/messages", {
      method: "POST",
      headers: localHeaders(proxy),
      body: JSON.stringify({ model: REAL_MODEL_NAME, max_tokens: 256 }),
    });
    const text = await res.text();
    expect(res.status).toBe(502);
    expect(text.includes(FAKE)).toBe(false);
    expect([...res.headers.entries()].some(([k, v]) => k.includes(FAKE) || v.includes(FAKE))).toBe(false);
    expect(text).not.toContain("upstream private marker");
    expect(proxy.leakedUpstream()).toBe(true);
    const outcome = await Promise.race([guarded, Bun.sleep(1000).then(() => "timeout")]);
    expect(outcome).toBe("API key detected in upstream response");
    expect(await post(proxy)).toBe(502);
    expect(state.calls).toBe(1);
  });
}

test("#33 proxy blocks a response body containing the API key with 502 and fails immediately", async () => {
  await expectBlocked(() => Response.json({ content: [{ type: "text", text: "upstream private marker " + FAKE }] }));
  const escaped = [...FAKE].map((c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  await expectBlocked(
    () => new Response('{"marker":"upstream private marker","text":"' + escaped + '"}', {
      headers: { "content-type": "application/json" },
    }),
  );
});

test("#33 proxy blocks forwarded response headers containing the API key with 502 and fails immediately", async () => {
  await expectBlocked(
    () =>
      new Response('{"marker":"upstream private marker"}', {
        headers: { "content-type": "application/json; note=" + FAKE },
      }),
  );
});

test("#33 proxy detects API keys split across SSE chunks and SSE events", async () => {
  for (const split of [1, 7, FAKE.length - 1]) {
    await expectBlocked(() => {
      const first = Buffer.from("data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"upstream private marker " + FAKE.slice(0, split));
      const second = Buffer.from(FAKE.slice(split) + "\"}}\n\n");
      let step = 0;
      return new Response(
        new ReadableStream({
          async pull(controller) {
            if (step === 0) controller.enqueue(first);
            else if (step === 1) {
              await Bun.sleep(10);
              controller.enqueue(second);
              controller.close();
            }
            step++;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
  }
  await expectBlocked(
    () =>
      new Response(
        sse({ type: "content_block_delta", delta: { type: "text_delta", text: "upstream private marker " + FAKE.slice(0, 10) } }) +
          sse({ type: "content_block_delta", delta: { type: "text_delta", text: FAKE.slice(10) } }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );

  const clean =
    sse({ type: "content_block_delta", delta: { type: "text_delta", text: "clean " + FAKE.slice(0, 5) } }) +
    sse({ type: "content_block_delta", delta: { type: "text_delta", text: " response" } });
  await withProxy(
    () =>
      new Response(clean, {
        headers: { "content-type": "text/event-stream", "x-upstream-key": FAKE },
      }),
    async (proxy) => {
      const res = await proxy.guard(
        fetch(proxy.url + "/v1/messages", {
          method: "POST",
          headers: localHeaders(proxy),
          body: JSON.stringify({ model: REAL_MODEL_NAME, max_tokens: 256 }),
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(clean);
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      expect(res.headers.get("x-upstream-key")).toBeNull();
      expect(proxy.leakedUpstream()).toBe(false);
    },
  );
});

test("#33 proxy enforces max_tokens <= 4096 without forwarding rejected requests", async () => {
  await withProxy(okHandler, async (proxy, state) => {
    const invalid: unknown[] = [4097, 100000, 0, -1, 1.5, "4096", null];
    for (const max_tokens of invalid) {
      expect(await post(proxy, {}, JSON.stringify({ model: REAL_MODEL_NAME, max_tokens }))).toBe(400);
    }
    expect(await post(proxy, {}, JSON.stringify({ model: REAL_MODEL_NAME }))).toBe(400);
    expect(state.calls).toBe(0);
    expect(proxy.stats.calls).toBe(0);
    expect(await post(proxy, {}, JSON.stringify({ model: REAL_MODEL_NAME, max_tokens: 4096 }))).toBe(200);
    expect(state.calls).toBe(1);
  });
});

test("#33 proxy enforces the 256KB request body limit for fixed and chunked requests", async () => {
  await withProxy(okHandler, async (proxy, state) => {
    const base = JSON.stringify({ model: REAL_MODEL_NAME, max_tokens: 256 });
    const exact = base + " ".repeat(256 * 1024 - Buffer.byteLength(base));
    const over = exact + " ";
    expect(Buffer.byteLength(exact)).toBe(262144);
    expect(await post(proxy, {}, over)).toBe(413);
    expect(await rawRequest(proxy, localHeaders(proxy), [over.slice(0, 100000), over.slice(100000, 200000), over.slice(200000)])).toBe(413);
    // The limit is measured in bytes, not characters.
    const multibyte = JSON.stringify({ model: REAL_MODEL_NAME, max_tokens: 256, text: "汉".repeat(90000) });
    expect(multibyte.length).toBeLessThan(262144);
    expect(await post(proxy, {}, multibyte)).toBe(413);
    expect(state.calls).toBe(0);
    expect(proxy.stats.calls).toBe(0);
    expect(await post(proxy, {}, exact)).toBe(200);
    expect(state.calls).toBe(1);
  });
});

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "MINIMAX_API_KEY" && k !== "NB_REAL_MODEL") env[k] = v;
  }
  return env;
}

test("#33 full-test unsets MINIMAX_API_KEY and NB_REAL_MODEL before running any suite", async () => {
  const dir = mkDir();
  const source = readFileSync(join(import.meta.dir, "full-test"), "utf8");
  const commands = source.split("\n").filter((line) => line.trim() && !line.startsWith("#"));
  expect(commands[0]).toBe("set -euo pipefail");
  expect(commands[1]).toBe("unset MINIMAX_API_KEY NB_REAL_MODEL");

  const neo = join(dir, "neo");
  const tests = join(dir, "test-case");
  mkdirSync(join(neo, "src"), { recursive: true });
  mkdirSync(join(neo, "node_modules"), { recursive: true });
  mkdirSync(tests, { recursive: true });
  writeFileSync(join(neo, "src", "project.ts"), "");
  const script = join(tests, "full-test");
  writeFileSync(script, source, { mode: 0o700 });
  writeFileSync(join(tests, "probe.test.ts"), "");
  writeFileSync(
    join(tests, "probe"),
    '#!/usr/bin/env bash\n' +
      'if [[ -v MINIMAX_API_KEY || -v NB_REAL_MODEL ]]; then echo " 1 fail"; exit 1; fi\n' +
      'echo "credentials and opt-in are unset"\necho " 1 pass"\n',
    { mode: 0o700 },
  );
  const env = { ...childEnv(), NEO_SOURCE_DIR: neo, MINIMAX_API_KEY: FAKE, NB_REAL_MODEL: "1" };
  const p = Bun.spawn(["bash", script], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  expect(err).toBe("");
  expect(code).toBe(0);
  expect(out).toContain("credentials and opt-in are unset");
  expect((out + err).includes(FAKE)).toBe(false);
});

test("#33 real-model test itself fails immediately when an offline upstream leaks the key", async () => {
  const parent = resolve(import.meta.dir, "../.data");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, "nb-i33-offline-leak-"));
  chmodSync(dir, 0o700);
  let mode: "body" | "header" = "body";
  let calls = 0;
  let localKeyUsed = false;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      calls++;
      const body = (await req.json()) as { stream?: boolean };
      localKeyUsed = localKeyUsed || req.headers.get("x-api-key") !== FAKE;
      if (mode === "header") {
        return new Response("{}", { headers: { "content-type": "application/json; note=" + FAKE } });
      }
      if (body.stream) {
        return new Response(
          sse({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: REAL_MODEL_NAME, content: [], usage: { input_tokens: 1, output_tokens: 1 } } }) +
            sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: FAKE } }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return Response.json({ type: "message", role: "assistant", content: [{ type: "text", text: FAKE }], usage: { input_tokens: 1, output_tokens: 1 } });
    },
  });
  try {
    const preload = join(dir, "preload.ts");
    const upstreamUrl = "http://127.0.0.1:" + upstream.port;
    writeFileSync(
      preload,
      [
        "const original = globalThis.fetch;",
        "globalThis.fetch = (async (input: any, init?: any) => {",
        "  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;",
        "  if (url.startsWith('https://api.minimaxi.com/anthropic')) {",
        "    return original(" + JSON.stringify(upstreamUrl) + " + url.slice('https://api.minimaxi.com/anthropic'.length), init);",
        "  }",
        "  const parsed = new URL(url);",
        "  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') throw new Error('offline test blocked network');",
        "  return original(input, init);",
        "}) as typeof fetch;",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    for (const m of ["body", "header"] as const) {
      mode = m;
      const before = calls;
      const env = {
        ...childEnv(),
        NB_REAL_MODEL: "1",
        MINIMAX_API_KEY: FAKE,
        NEO_SOURCE_DIR: process.env.NEO_SOURCE_DIR ?? "/workspace/nb-eval/base/neo",
      };
      const p = Bun.spawn(
        [process.execPath, "test", "--preload", preload, join(import.meta.dir, "runtime-real-model.test.ts")],
        { env, cwd: resolve(import.meta.dir, ".."), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      );
      const timer = setTimeout(() => p.kill(), 15_000);
      let code: number;
      let out: string;
      let err: string;
      try {
        [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      } finally {
        clearTimeout(timer);
      }
      const combined = out + err;
      expect(combined.includes(FAKE)).toBe(false);
      expect(code).not.toBe(0);
      expect(calls).toBeGreaterThan(before);
      expect(combined).toContain("error: API key detected in upstream response");
      expect(combined).toMatch(/runtime-real-model calls=\d+ input_tokens=0 output_tokens=0/);
    }
    expect(localKeyUsed).toBe(false);
  } finally {
    upstream.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);
