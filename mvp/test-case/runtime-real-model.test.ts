import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { Board } from "../src/board";
import { CostLedger } from "../src/cost";
import { ExecHost } from "../src/exec-host";
import { NeoActor } from "../src/neo/actor";
import { normalizeModelPolicy } from "../src/policy";
import { loadRuntimeConfig } from "../src/runtime-config";
import { BOARD_SCHEMA_VERSION } from "../src/storage";
import {
  REAL_MODEL_BASE_URL,
  REAL_MODEL_MAX_CALLS,
  REAL_MODEL_NAME,
  REAL_MODEL_PROVIDER,
  assertDirectoryNoSecret,
  assertNoSecret,
  captureOutput,
  realModelSkipReason,
  safeError,
  startMeteredProxy,
} from "./helpers/real-model";

const skipReason = realModelSkipReason(process.env);
const testName = "#33 real model: dynamically hired employee completes a task through NeoActor and MiniMax";

async function waitFor(fn: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(50);
  }
  throw new Error("timed out waiting for real-model runtime condition");
}

function writePrivate(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
}

if (skipReason) {
  console.log("SKIP runtime-real-model: " + skipReason);
  test.skip(testName + " (skipped: " + skipReason + ")", () => {});
} else {
  test(
    testName,
    async () => {
      const key = process.env.MINIMAX_API_KEY!;
      const source = resolve(process.env.NEO_SOURCE_DIR ?? join(import.meta.dir, "../../../neo"));
      const parent = resolve(import.meta.dir, "../.data");
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      const dir = mkdtempSync(join(parent, "nb-i33-real-"));
      chmodSync(dir, 0o700);

      const proxy = startMeteredProxy({ upstream: REAL_MODEL_BASE_URL, apiKey: key });
      const logs: Record<string, unknown>[] = [];
      const traces: Record<string, unknown>[] = [];
      let host: ExecHost | undefined;
      let failure: string | null = null;
      let captured = "";
      const waitForResult = (fn: () => boolean, timeoutMs: number): Promise<void> =>
        waitFor(() => {
          if (proxy.leakedUpstream()) throw new Error("API key detected in upstream response");
          return fn();
        }, timeoutMs);
      const capture = captureOutput();
      try {
        await proxy.guard((async () => {
          const dbPath = join(dir, "demo.sqlite");
          const init = new Board(dbPath, "demo");
          init.close();
          Board.migrate(dbPath, { to: BOARD_SCHEMA_VERSION });

          const settingsDir = join(dir, "settings");
          mkdirSync(settingsDir, { mode: 0o700 });
          // The worker receives only a random per-run local token. The metering proxy adds the real key in memory.
          const settingsFile = join(settingsDir, "settings.json");
          writePrivate(settingsFile, {
            default_provider: REAL_MODEL_PROVIDER,
            default_model_tier: "default",
            classifier_provider: REAL_MODEL_PROVIDER,
            classifier_model_name: REAL_MODEL_NAME,
            providers: [
              {
                provider_name: REAL_MODEL_PROVIDER,
                api_type: "anthropic",
                provider_type: "anthropic",
                base_url: proxy.url + "/v1",
                api_key: proxy.localToken,
                default_model_name: REAL_MODEL_NAME,
                deep_reasoning_model_name: REAL_MODEL_NAME,
                balanced_model_name: REAL_MODEL_NAME,
                fast_model_name: REAL_MODEL_NAME,
                max_tokens: 256,
                temperature: 0,
                context_window: 100_000,
              },
            ],
            retry: { max_attempts: 1 },
            memory: { enabled: false },
          });
          expect(lstatSync(dir).mode & 0o777).toBe(0o700);
          expect(lstatSync(settingsDir).mode & 0o777).toBe(0o700);
          expect(lstatSync(settingsFile).mode & 0o777).toBe(0o600);

          const policy = normalizeModelPolicy({
            provider: REAL_MODEL_PROVIDER,
            model: REAL_MODEL_NAME,
            autoModel: false,
            fallback: false,
            advisor: "off",
            maxCalls: REAL_MODEL_MAX_CALLS,
            maxCallMicroUSD: 500_000,
            feeLimitMicroUSD: 2_000_000,
            principalCents: 10_000,
            pricing: [{ provider: REAL_MODEL_PROVIDER, model: REAL_MODEL_NAME, input: 2, output: 8 }],
          });
          const policyFile = join(dir, "policy.json");
          writePrivate(policyFile, policy);
          const ledger = CostLedger.create(dbPath + ".cost.sqlite", "demo");
          try {
            ledger.configure(policy);
          } finally {
            ledger.close();
          }

          const board = new Board(dbPath, "demo");
          try {
            board.contracts.createOrganization({
              v: 2,
              project: "demo",
              org: "acme",
              by: "boss",
              roles: { maker: ["submit"] },
            });
            board.register({
              agent: "boss",
              read: ["room", "reports", "alerts"],
              publish: ["room", "reports", "alerts"],
            });
          } finally {
            board.close();
          }

          const configFile = join(dir, "runtime.json");
          writePrivate(configFile, {
            org: "acme",
            neoSource: source,
            settingsDir,
            policyFile,
            workspaceRoot: join(dir, "workspaces"),
            manager: "boss",
            roles: {
              maker: {
                systemPrompt: "You are a maker. Follow the task and reply with a short answer.",
                subscriptions: [{ topic: "room", type: "task" }],
                toolTier: "text",
                turnTimeoutMs: 90_000,
              },
            },
            limits: { maxConcurrency: 1, scanIntervalMs: 200 },
          });

          host = new ExecHost({
            dbPath,
            project: "demo",
            host: "boss",
            actorRoot: join(dir, "actors"),
            mode: "resident",
            scanMs: 100,
            timeoutMs: 100_000,
            runtimeConfig: loadRuntimeConfig(configFile),
            actorFactory: (ctx) =>
              new NeoActor({
                board: ctx.board,
                agent: ctx.agent,
                root: ctx.actorRoot,
                system: ctx.roleConfig.systemPrompt,
                source: ctx.runtimeConfig.neoSource,
                settings: ctx.runtimeConfig.settingsDir,
                policy: ctx.runtimeConfig.policy,
                trace: (event) => {
                  if (event.kind === "start") traces.push({ kind: event.kind, provider: event.provider, model: event.model });
                  else if (event.kind === "done")
                    traces.push({
                      kind: event.kind,
                      promptTokens: event.promptTokens,
                      completionTokens: event.completionTokens,
                    });
                },
              }),
            log: (entry) => logs.push(entry),
          });
          host.start();
          expect(host.registeredDynamicAgents()).toEqual([]);

          const hiring = new Board(dbPath, "demo");
          try {
            hiring.register({ agent: "maker-real", read: ["room", "reports"], publish: ["room", "reports"] });
            hiring.contracts.appoint({
              v: 2,
              project: "demo",
              org: "acme",
              role: "maker",
              agent: "maker-real",
              by: "boss",
            });
          } finally {
            hiring.close();
          }
          const h = host;
          await waitForResult(() => h.registeredDynamicAgents().includes("maker-real"), 5_000);

          const b = h.boardHandle();
          const task = b.publish(
            "boss",
            { topic: "room", type: "task", summary: "Reply with exactly this text and nothing else: NB33-REAL-OK" },
            "real-task-1",
          );
          await waitForResult(() => {
            if (proxy.stats.blocked > 0) return true;
            if (b.audit().some((a) => a.action === "runtime.worker_start_failed")) return true;
            return b
              .history()
              .some((e) => e.topic === "reports" && e.type === "result" && e.author === "maker-real");
          }, 105_000);

          if (proxy.stats.blocked > 0) throw new Error("real model call limit exceeded");
          const result = b
            .history()
            .find((e) => e.topic === "reports" && e.type === "result" && e.author === "maker-real");
          if (!result) throw new Error("real model worker did not publish a result; upstream statuses: " + proxy.stats.statuses.join(","));
          expect(result.parents).toContain(task.id);
          assertNoSecret("result", result.summary, key);
          expect(result.summary).toContain("NB33-REAL-OK");
          expect(proxy.stats.calls).toBeGreaterThanOrEqual(1);
          expect(proxy.stats.calls).toBeLessThanOrEqual(REAL_MODEL_MAX_CALLS);
          expect(proxy.stats.statuses.every((s) => s >= 200 && s < 300)).toBe(true);
          expect(proxy.stats.inputTokens).toBeGreaterThan(0);
          expect(proxy.stats.outputTokens).toBeGreaterThan(0);
          expect(traces.some((t) => t.kind === "start" && t.provider === REAL_MODEL_PROVIDER && t.model === REAL_MODEL_NAME)).toBe(true);

          assertNoSecret("board events", JSON.stringify(b.history()), key);
          assertNoSecret("audit log", JSON.stringify(b.audit()), key);
        })());
      } catch (err) {
        failure = safeError(err, key);
      } finally {
        try {
          await host?.stop();
        } catch (err) {
          failure ??= safeError(err, key);
        }
        await proxy.stop();
        if (proxy.leakedUpstream()) failure = "API key detected in upstream response";
        capture.restore();
        captured = capture.text();
        try {
          assertNoSecret("stdout/stderr", captured, key);
          assertNoSecret("host logs", JSON.stringify(logs), key);
          assertNoSecret("actor traces", JSON.stringify(traces), key);
          if (proxy.leakedUpstream()) throw new Error("API key detected in upstream response");
          // Includes the employee workspaces, actor snapshots, settings, and board database.
          assertDirectoryNoSecret(dir, key, "test output");
          const dbPath = join(dir, "demo.sqlite");
          if (existsSync(dbPath)) {
            const db = new Database(dbPath, { readonly: true });
            try {
              const tables = db
                .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
                .all();
              for (const t of tables) {
                const rows = db.query('SELECT * FROM "' + t.name.replace(/"/g, '""') + '"').all();
                assertNoSecret(
                  "board table " + t.name,
                  JSON.stringify(rows, (_k, v) => {
                    if (v instanceof Uint8Array) return Buffer.from(v).toString("utf8");
                    if (typeof v === "bigint") return String(v);
                    return v;
                  }),
                  key,
                );
              }
            } finally {
              db.close();
            }
          }
          if (proxy.stats.blocked > 0) throw new Error("real model call limit exceeded");
        } catch (err) {
          failure = safeError(err, key);
        }
        rmSync(dir, { recursive: true, force: true });
        console.log(
          "runtime-real-model calls=" +
            proxy.stats.calls +
            " input_tokens=" +
            proxy.stats.inputTokens +
            " output_tokens=" +
            proxy.stats.outputTokens +
            (proxy.stats.blocked ? " blocked=" + proxy.stats.blocked : ""),
        );
      }
      expect(existsSync(dir)).toBe(false);
      if (failure) throw new Error(failure);
    },
    120_000,
  );
}
