import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
        body: JSON.stringify({ model: REAL_MODEL_NAME, stream: i === 0 }),
      });
      expect(res.status).toBe(200);
      await res.text();
    }
    const blocked = await fetch(proxy.url + "/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model: REAL_MODEL_NAME }),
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
