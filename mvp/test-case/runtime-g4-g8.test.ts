import { createDeliverableQueue } from "../src/deliverable-queue";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Board } from "../src/board";
import { CostLedger, costLedgerPath } from "../src/cost";
import { checkCostAlerts } from "../src/cost-alert";
import {
  MAX_DELIVERABLE_FILE_BYTES,
  MAX_DELIVERABLE_TOTAL_BYTES,
  DELIVERABLE_REVIEW_TOPIC,
  DELIVERABLE_REVIEW_TYPE,
  computeDeliverableHash,
  getDeliverableReviewFailure,
  hashDeliverableFiles,
  createBoardDeliverableReviewsProvider,
  createDeliverableHandler,
  deployDeliverableSite,
  type DeployDeliverableResult,
  evaluateReviewGate,
  generatePreflightReport,
  startLocalStaticServer,
  validateDeliverableBundle,
} from "../src/deliverable";
import { startModelStandin, writeStandinPolicy, writeStandinSettings } from "../src/model-standin";
import { ExecHost } from "../src/exec-host";
import { defaultTier } from "../src/notify";
import { NeoActor, createSandboxedActorFactory } from "../src/neo/actor";
import {
  SandboxError,
  probeBwrapSandbox,
  spawnSandboxedWorker,
} from "../src/neo/sandbox";
import {
  MAX_WORKSPACE_FILE_BYTES,
  MAX_WORKSPACE_TOTAL_BYTES,
  WorkspaceToolError,
  wsList,
  wsRead,
  wsWrite,
} from "../src/neo/workspace-tools";
import { normalizeModelPolicy } from "../src/policy";
import type { Fact, Input, TurnContext } from "../src/types";
import { DEFAULT_DELIVERABLE_REVIEWS_TIMEOUT_MS, loadRuntimeConfig, normalizeRuntimeConfig, type RuntimeDeployConfig, type DeliverableContext, type DeliverableReview, type DeliverableReviewsProvider, type RuntimeConfig } from "../src/runtime-config";
import { createRuntimeAgentHandler } from "../src/runtime-handler";

const neoSource = resolve(
  process.env.NEO_SOURCE_DIR ?? join(import.meta.dir, "../../../../neo"),
);

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function makePolicy(overrides: Record<string, unknown> = {}) {
  return normalizeModelPolicy({
    provider: "minimax",
    model: "DeepSeek-Flash",
    advisor: "off",
    principalCents: 1_000_000,
    maxCalls: 8,
    maxCallMicroUSD: 10_000,
    feeLimitMicroUSD: 50_000,
    pricing: [
      { provider: "minimax", model: "DeepSeek-Flash", input: 1, output: 2 },
    ],
    ...overrides,
  });
}

function makeTurnContext(checkpoint: string | null = null): TurnContext {
  let saved = checkpoint;
  return {
    checkpoint: () => saved,
    saveCheckpoint: (path: string) => {
      saved = path;
    },
    take: () => null,
  };
}

function makeSettingsDir(dir: string, port: number, apiKey = "sk-dummy-leak-check-99999"): string {
  const settingsDir = join(dir, "settings");
  mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
  const settingsJson = JSON.stringify({
    default_provider: "minimax",
    default_model_tier: "default",
    providers: [
      {
        provider_name: "minimax",
        provider_type: "openai",
        base_url: `http://127.0.0.1:${port}/v1`,
        api_key: apiKey,
        default_model_name: "DeepSeek-Flash",
        deep_reasoning_model_name: "DeepSeek-Flash",
        balanced_model_name: "DeepSeek-Flash",
        fast_model_name: "DeepSeek-Flash",
        max_tokens: 256,
        temperature: 0,
        context_window: 100_000,
      },
    ],
    retry: { max_attempts: 1 },
    memory: { enabled: false },
  });
  writeFileSync(join(settingsDir, "settings.json"), settingsJson, { mode: 0o600 });
  // Sibling secret file that must NEVER be mounted or visible inside bwrap.
  writeFileSync(join(settingsDir, ".env"), "SIBLING_SECRET=must-not-be-visible\n", { mode: 0o600 });
  return settingsDir;
}

describe("G4: workspace tools (ws_list, ws_read, ws_write) & abuse prevention", () => {
  test("1. normal list/read/write inside workspace succeeds and isolates files", () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g4-ws-"));
    try {
      const ws = join(dir, "maker");
      mkdirSync(ws, { mode: 0o700 });
      const w = wsWrite(ws, "index.html", "<h1>Hello, world</h1>");
      expect(w.path).toBe("index.html");
      expect(w.bytes).toBe(21);
      expect(wsRead(ws, "index.html")).toBe("<h1>Hello, world</h1>");

      wsWrite(ws, "assets/style.css", "body { color: black; }");
      const rootEntries = wsList(ws);
      expect(rootEntries).toEqual([
        { name: "assets", type: "dir" },
        { name: "index.html", type: "file", size: 21 },
      ]);
      expect(wsList(ws, "assets")).toEqual([
        { name: "style.css", type: "file", size: 22 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2. rejects path traversal (../), absolute paths, backslashes, and disallowed filenames", () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g4-trav-"));
    try {
      const ws = join(dir, "maker");
      mkdirSync(ws, { mode: 0o700 });
      writeFileSync(join(dir, "outside.txt"), "secret-outside");

      const badPaths = [
        "../outside.txt",
        "sub/../../outside.txt",
        "..",
        "/etc/passwd",
        join(dir, "outside.txt"),
        "a\\b.txt",
        "bad name.txt",
        "evil;id.html",
        "evil$HOME.txt",
        "a\0b.txt",
      ];
      for (const p of badPaths) {
        expect(() => wsRead(ws, p)).toThrow(WorkspaceToolError);
        expect(() => wsWrite(ws, p, "pwn")).toThrow(WorkspaceToolError);
      }
      expect(() => wsList(ws, "..")).toThrow(WorkspaceToolError);
      expect(() => wsList(ws, "/etc")).toThrow(WorkspaceToolError);
      expect(readFileSync(join(dir, "outside.txt"), "utf8")).toBe("secret-outside");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("3. rejects symlinks pointing outside workspace, symlinked directories, and internal symlinks", () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g4-sym-"));
    try {
      const ws = join(dir, "maker");
      const other = join(dir, "other");
      mkdirSync(ws, { mode: 0o700 });
      mkdirSync(other, { mode: 0o700 });
      writeFileSync(join(other, "secret.txt"), "TOP-SECRET");
      writeFileSync(join(ws, "legit.txt"), "ok");

      symlinkSync(join(other, "secret.txt"), join(ws, "escape-file.txt"));
      symlinkSync(other, join(ws, "escape-dir"));
      symlinkSync(join(ws, "legit.txt"), join(ws, "internal-link.txt"));

      expect(() => wsRead(ws, "escape-file.txt")).toThrow(WorkspaceToolError);
      expect(() => wsWrite(ws, "escape-file.txt", "overwrite")).toThrow(WorkspaceToolError);
      expect(() => wsList(ws, "escape-dir")).toThrow(WorkspaceToolError);
      expect(() => wsRead(ws, "escape-dir/secret.txt")).toThrow(WorkspaceToolError);
      expect(() => wsWrite(ws, "escape-dir/pwn.txt", "overwrite")).toThrow(WorkspaceToolError);
      expect(() => wsRead(ws, "internal-link.txt")).toThrow(WorkspaceToolError);
      expect(() => wsWrite(ws, "internal-link.txt", "overwrite")).toThrow(WorkspaceToolError);

      // Hard link pointing to a file outside workspace must also be rejected (nlink > 1).
      linkSync(join(other, "secret.txt"), join(ws, "hardlink-escape.txt"));
      expect(() => wsRead(ws, "hardlink-escape.txt")).toThrow(WorkspaceToolError);
      expect(() => wsWrite(ws, "hardlink-escape.txt", "overwrite-hardlink")).toThrow(WorkspaceToolError);

      expect(wsList(ws)).toEqual([{ name: "legit.txt", type: "file", size: 2 }]);
      expect(readFileSync(join(other, "secret.txt"), "utf8")).toBe("TOP-SECRET");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("4. enforces 256 KiB single-file limit and 2 MiB workspace total quota", () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g4-size-"));
    try {
      const ws = join(dir, "maker");
      mkdirSync(ws, { mode: 0o700 });

      const tooBig = "a".repeat(MAX_WORKSPACE_FILE_BYTES + 1);
      expect(() => wsWrite(ws, "big.txt", tooBig)).toThrow(WorkspaceToolError);
      expect(existsSync(join(ws, "big.txt"))).toBe(false);

      writeFileSync(join(ws, "preexisting-big.txt"), tooBig);
      expect(() => wsRead(ws, "preexisting-big.txt")).toThrow(WorkspaceToolError);
      rmSync(join(ws, "preexisting-big.txt"));

      const exactChunk = "b".repeat(MAX_WORKSPACE_FILE_BYTES);
      const maxFiles = Math.floor(MAX_WORKSPACE_TOTAL_BYTES / MAX_WORKSPACE_FILE_BYTES); // 8
      for (let i = 0; i < maxFiles; i++) {
        wsWrite(ws, `chunk-${i}.txt`, exactChunk);
      }
      expect(() => wsWrite(ws, "overflow.txt", "x")).toThrow(WorkspaceToolError);
      expect(existsSync(join(ws, "overflow.txt"))).toBe(false);

      expect(wsWrite(ws, "chunk-0.txt", "replaced").bytes).toBe(8);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("G4: bwrap sandbox isolation, env stripping, and fail-closed refusal", () => {
  test("5. sandbox hides host env secrets, sibling config files, other workspaces, and blocks settings write & sudo", async () => {
    const probe = probeBwrapSandbox();
    expect(probe.available).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "nb-g4-bwrap-"));
    const prevSecret = process.env.HOST_SUPER_SECRET;
    process.env.HOST_SUPER_SECRET = "host-secret-must-not-leak-777";
    try {
      const actorDir = join(dir, "actor");
      const wsMaker = join(dir, "ws-maker");
      const wsOther = join(dir, "ws-other");
      const otherProject = join(dir, "other-project");
      mkdirSync(actorDir, { mode: 0o700 });
      mkdirSync(wsMaker, { mode: 0o700 });
      mkdirSync(wsOther, { mode: 0o700 });
      mkdirSync(otherProject, { mode: 0o700 });
      writeFileSync(join(wsOther, "secret.txt"), "other-employee-secret");
      writeFileSync(join(otherProject, "board.sqlite"), "other-project-db");
      const settingsDir = makeSettingsDir(dir, 1);

      const inspectScript = `
        import { existsSync, writeFileSync } from "node:fs";
        const out = {
          envKeys: Object.keys(process.env).sort(),
          hostSecret: process.env.HOST_SUPER_SECRET ?? null,
          siblingEnvVisible: existsSync(${JSON.stringify(join(settingsDir, ".env"))}),
          settingsVisible: existsSync(${JSON.stringify(join(settingsDir, "settings.json"))}),
          otherWsVisible: existsSync(${JSON.stringify(join(wsOther, "secret.txt"))}),
          otherProjectVisible: existsSync(${JSON.stringify(join(otherProject, "board.sqlite"))}),
          ownWsVisible: existsSync(${JSON.stringify(wsMaker)}),
          settingsWriteBlocked: false,
          sudoAvailable: false,
        };
        try {
          writeFileSync(${JSON.stringify(join(settingsDir, "settings.json"))}, "tampered");
        } catch {
          out.settingsWriteBlocked = true;
        }
        try {
          const r = Bun.spawnSync(["sudo", "-n", "true"], { stdout: "ignore", stderr: "ignore" });
          out.sudoAvailable = r.exitCode === 0;
        } catch {
          out.sudoAvailable = false;
        }
        console.log(JSON.stringify(out));
      `;

      const child = spawnSandboxedWorker(
        {
          actorDir,
          workspaceDir: wsMaker,
          settingsDir,
          neoSourceDir: neoSource,
          workerAdapterDir: resolve(import.meta.dir, ".."),
          execPath: process.execPath,
          env: {
            PATH: "/usr/local/bin:/usr/bin:/bin",
            HOME: actorDir,
            NEO_SOURCE_DIR: neoSource,
            BOARD_SETTINGS_DIR: settingsDir,
            BOARD_TOOL_TIER: "workspace",
            BOARD_WORKSPACE_DIR: wsMaker,
          },
          ipc: false,
        },
        [process.execPath, "-e", inspectScript],
        { stdout: "pipe", stderr: "pipe" },
      );

      const code = await child.exited;
      const stdout = await new Response(child.stdout as ReadableStream).text();
      const stderr = await new Response(child.stderr as ReadableStream).text();
      expect(code).toBe(0);
      expect(stderr).toBe("");
      const parsed = JSON.parse(stdout.trim());
      expect(parsed.hostSecret).toBeNull();
      expect(parsed.envKeys).not.toContain("HOST_SUPER_SECRET");
      expect(parsed.siblingEnvVisible).toBe(false);
      expect(parsed.settingsVisible).toBe(true);
      expect(parsed.settingsWriteBlocked).toBe(true);
      expect(parsed.otherWsVisible).toBe(false);
      expect(parsed.otherProjectVisible).toBe(false);
      expect(parsed.ownWsVisible).toBe(true);
      expect(parsed.sudoAvailable).toBe(false);
    } finally {
      if (prevSecret === undefined) delete process.env.HOST_SUPER_SECRET;
      else process.env.HOST_SUPER_SECRET = prevSecret;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6. sandbox unavailable (missing or failing bwrap) refuses to start worker, never degrades, and emits alert", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g4-nobwrap-"));
    const standin = startModelStandin({
      steps: [{ type: "text", text: "should not be called" }],
    });
    const board = new Board(join(dir, "board.sqlite"), "proj-nobwrap");
    board.register({ agent: "host", read: ["alerts", "reports", "room"], publish: ["alerts", "reports", "room"] });
    try {
      const settingsDir = join(dir, "settings");
      writeStandinSettings(settingsDir, standin);
      const policy = writeStandinPolicy(join(dir, "policy.json"), standin);
      const actorRoot = join(dir, "actors");
      const ws = join(dir, "ws-maker");
      mkdirSync(ws, { mode: 0o700 });

      const pMissing = probeBwrapSandbox("/nonexistent/bwrap-missing");
      expect(pMissing.available).toBe(false);
      if (!pMissing.available) expect(pMissing.code).toBe("SANDBOX_BWRAP_NOT_FOUND");

      const actorA = new NeoActor({
        board,
        agent: "maker",
        root: actorRoot,
        system: "test",
        source: neoSource,
        settings: settingsDir,
        policy,
        toolTier: "workspace",
        workspaceDir: ws,
        sandbox: { bwrapPath: "/nonexistent/bwrap-missing" },
      });
      await expect(
        actorA.send(
          { id: "j1", project: "proj-nobwrap", agent: "maker", workflow: "wf", inputs: [], attempt: 1 },
          new AbortController().signal,
          makeTurnContext(),
          "hello",
        ),
      ).rejects.toThrow(SandboxError);
      expect(standin.requests.length).toBe(0);

      const alertFacts = board.facts("host").filter((f) => f.topic === "alerts");
      expect(alertFacts.some((f) => f.type === "urgent.sandbox")).toBe(true);
      const audits = board.audit().filter((a) => a.action === "runtime.sandbox_unavailable");
      expect(audits.length).toBeGreaterThanOrEqual(1);

      const fakeBwrap = join(dir, "fake-bwrap.sh");
      writeFileSync(
        fakeBwrap,
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo "bubblewrap 0.12.0"; exit 0; fi
echo "bwrap: setting up uid map: Permission denied" >&2
exit 1
`,
        { mode: 0o755 },
      );
      const pBroken = probeBwrapSandbox(fakeBwrap);
      expect(pBroken.available).toBe(false);
      if (!pBroken.available) expect(pBroken.code).toBe("SANDBOX_UNAVAILABLE");

      const actorB = new NeoActor({
        board,
        agent: "maker2",
        root: actorRoot,
        system: "test",
        source: neoSource,
        settings: settingsDir,
        policy,
        toolTier: "workspace",
        workspaceDir: ws,
        sandbox: { bwrapPath: fakeBwrap },
      });
      await expect(
        actorB.send(
          { id: "j2", project: "proj-nobwrap", agent: "maker2", workflow: "wf", inputs: [], attempt: 1 },
          new AbortController().signal,
          makeTurnContext(),
          "hello",
        ),
      ).rejects.toThrow(SandboxError);
      expect(standin.requests.length).toBe(0);
    } finally {
      board.close();
      standin.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("G4: NeoActor workspace tier + tool allowlist + host deployment + preflight + review gate + atomic swap", () => {
  test("7. worker only exposes ws_list/ws_read/ws_write via model stand-in, blocks shell/traversal, writes index.html+style.css, host deploys and checks 200, zero secret leak", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g4-e2e-"));
    const dummyKey = "sk-standin-leak-check-99999";
    const standin = startModelStandin({
      apiKey: dummyKey,
      steps: [
        {
          type: "tool_calls",
          calls: [
            { id: "call_shell", name: "shell", input: { command: "id" } },
            { id: "call_trav", name: "ws_write", input: { path: "../pwn.html", content: "bad" } },
          ],
        },
        {
          type: "tool_calls",
          calls: [
            {
              id: "call_write_html",
              name: "ws_write",
              input: {
                path: "index.html",
                content:
                  '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>Hello, world</h1></body></html>',
              },
            },
            {
              id: "call_write_css",
              name: "ws_write",
              input: {
                path: "style.css",
                content: "body { font-family: sans-serif; }",
              },
            },
          ],
        },
        { type: "text", text: "已完成 index.html 与 style.css 交付文件。" },
      ],
    });

    const board = new Board(join(dir, "board.sqlite"), "proj-g4");
    board.register({ agent: "host", read: ["alerts", "reports", "room"], publish: ["alerts", "reports", "room"] });
    const siteDir = join(dir, "sites", "hello-world");
    const staticServer = startLocalStaticServer(siteDir, 0);
    const ws = join(dir, "ws-maker");
    mkdirSync(ws, { mode: 0o700 });
    const actorRoot = join(dir, "actors");
    const settingsDir = join(dir, "settings");
    writeStandinSettings(settingsDir, standin);
    const policy = writeStandinPolicy(join(dir, "policy.json"), standin);

    const actor = new NeoActor({
      board,
      agent: "maker",
      root: actorRoot,
      system: "你是前端工程师，只在工作目录内写出 index.html。",
      source: neoSource,
      settings: settingsDir,
      policy,
      toolTier: "workspace",
      workspaceDir: ws,
    });

    try {
      const answer = await actor.send(
        { id: "j3", project: "proj-g4", agent: "maker", workflow: "wf1", inputs: [], attempt: 1 },
        new AbortController().signal,
        makeTurnContext(),
        "请生成 hello world 页面 index.html",
      );
      expect(answer).toContain("index.html");

      // Assert via OB2 standin.requests[].toolNames that out-of-allowlist tools are invisible to the model.
      expect(standin.requests.length).toBeGreaterThanOrEqual(2);
      for (const req of standin.requests) {
        expect([...req.toolNames].sort()).toEqual(["ws_list", "ws_read", "ws_write"]);
        expect(req.toolNames).not.toContain("shell");
        expect(req.toolNames).not.toContain("read_file");
        expect(req.toolNames).not.toContain("write_file");
        expect(req.toolNames).not.toContain("web_fetch");
      }

      expect(existsSync(join(dir, "pwn.html"))).toBe(false);
      const expectedHtml = readFileSync(join(ws, "index.html"), "utf8");
      const expectedCss = readFileSync(join(ws, "style.css"), "utf8");
      expect(expectedHtml).toContain("Hello, world");

      const deployed = await deployDeliverableSite({
        workspaceDir: ws,
        siteDir,
        reviews: [{ reviewer: "reviewer", verdict: "pass", at: 1800000000000 }],
        checkUrl: `${staticServer.url}/index.html`,
        expectedText: "Hello, world",
        board,
        publisher: "host",
        publishKey: "deploy:wf1:site",
      });
      expect(deployed.ok).toBe(true);
      expect(deployed.checkStatus).toBe(200);
      expect(deployed.bodySnippet).toContain("Hello, world");
      expect(statSync(join(siteDir, "index.html")).mode & 0o777).toBe(0o644);
      expect(statSync(join(siteDir, "style.css")).mode & 0o777).toBe(0o644);

      expect(deployed.preflight?.files).toEqual([
        { name: "index.html", size: Buffer.byteLength(expectedHtml), sha256: sha256(expectedHtml) },
        { name: "style.css", size: Buffer.byteLength(expectedCss), sha256: sha256(expectedCss) },
      ]);
      expect(deployed.deployedFiles).toEqual(deployed.preflight?.files);

      const reportFacts = board.facts("host").filter((f) => f.topic === "reports");
      const preflightFact = reportFacts.find((f) => f.type === "preflight");
      const deployFact = reportFacts.find((f) => f.type === "deliverable");
      expect(preflightFact).toBeDefined();
      expect(preflightFact!.summary).toContain(sha256(expectedHtml));
      expect(preflightFact!.summary).toContain(String(Buffer.byteLength(expectedHtml)));
      expect(deployFact).toBeDefined();
      expect(deployFact!.summary).toContain(sha256(expectedHtml));
      expect(deployFact!.summary).toContain('"httpStatus":200');
      expect(deployFact!.summary).toContain("Hello, world");

      const allFactsText = JSON.stringify(board.facts("host"));
      const allAuditText = JSON.stringify(board.audit());
      const deployHtml = readFileSync(join(siteDir, "index.html"), "utf8");
      for (const blob of [answer, allFactsText, allAuditText, expectedHtml, deployHtml]) {
        expect(blob).not.toContain(dummyKey);
      }
    } finally {
      await actor.close();
      staticServer.stop();
      board.close();
      standin.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("8. deliverable bundle validation rejects missing index.html, disallowed ext, subdirectory, symlink, executable bit, >256KB file, >1MB total, external script — each posts blocked without deploying", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g4-val-"));
    const board = new Board(join(dir, "board.sqlite"), "proj-val");
    board.register({ agent: "host", read: ["alerts", "reports", "room"], publish: ["alerts", "reports", "room"] });
    const siteDir = join(dir, "site");
    const approved = [{ reviewer: "reviewer", verdict: "pass" as const, at: 1800000000000 }];

    const makeFreshWs = (name: string) => {
      const ws = join(dir, name);
      mkdirSync(ws, { recursive: true, mode: 0o700 });
      return ws;
    };

    try {
      // A. Missing index.html
      const wsNoIdx = makeFreshWs("ws-no-index");
      writeFileSync(join(wsNoIdx, "style.css"), "body{}");
      const rNoIdx = await deployDeliverableSite({
        workspaceDir: wsNoIdx,
        siteDir,
        reviews: approved,
        board,
        publishKey: "k-no-index",
      });
      expect(rNoIdx.ok).toBe(false);
      expect(rNoIdx.code).toBe("INDEX_HTML_MISSING");
      expect(existsSync(siteDir)).toBe(false);

      // B. Disallowed extension (.php / .txt / .sh / extra .html)
      const wsBadExt = makeFreshWs("ws-bad-ext");
      writeFileSync(join(wsBadExt, "index.html"), "<h1>Hello, world</h1>");
      writeFileSync(join(wsBadExt, "shell.sh"), "#!/bin/sh\nid");
      const rBadExt = await deployDeliverableSite({
        workspaceDir: wsBadExt,
        siteDir,
        reviews: approved,
        board,
        publishKey: "k-bad-ext",
      });
      expect(rBadExt.ok).toBe(false);
      expect(rBadExt.code).toBe("DISALLOWED_EXTENSION");
      expect(rBadExt.offendingFile).toBe("shell.sh");
      expect(existsSync(siteDir)).toBe(false);

      // C. Subdirectory
      const wsSubdir = makeFreshWs("ws-subdir");
      writeFileSync(join(wsSubdir, "index.html"), "<h1>Hello, world</h1>");
      mkdirSync(join(wsSubdir, "assets"));
      const rSubdir = await deployDeliverableSite({
        workspaceDir: wsSubdir,
        siteDir,
        reviews: approved,
        board,
        publishKey: "k-subdir",
      });
      expect(rSubdir.ok).toBe(false);
      expect(rSubdir.code).toBe("SUBDIRECTORY_REJECTED");
      expect(rSubdir.offendingFile).toBe("assets");
      expect(existsSync(siteDir)).toBe(false);

      // D. Symlink
      const wsSym = makeFreshWs("ws-sym");
      writeFileSync(join(wsSym, "index.html"), "<h1>Hello, world</h1>");
      writeFileSync(join(dir, "outside.css"), "body{}");
      symlinkSync(join(dir, "outside.css"), join(wsSym, "link.css"));
      const rSym = await deployDeliverableSite({
        workspaceDir: wsSym,
        siteDir,
        reviews: approved,
        board,
        publishKey: "k-sym",
      });
      expect(rSym.ok).toBe(false);
      expect(rSym.code).toBe("SYMLINK_REJECTED");
      expect(rSym.offendingFile).toBe("link.css");
      expect(existsSync(siteDir)).toBe(false);

      // D2. Hard link (nlink > 1)
      const wsHard = makeFreshWs("ws-hardlink");
      writeFileSync(join(wsHard, "index.html"), "<h1>Hello, world</h1>");
      writeFileSync(join(dir, "outside-hard.css"), "body { color: blue; }");
      linkSync(join(dir, "outside-hard.css"), join(wsHard, "hard.css"));
      const rHard = await deployDeliverableSite({
        workspaceDir: wsHard,
        siteDir,
        reviews: approved,
        board,
        publishKey: "k-hardlink",
      });
      expect(rHard.ok).toBe(false);
      expect(rHard.code).toBe("HARDLINK_REJECTED");
      expect(rHard.offendingFile).toBe("hard.css");
      expect(existsSync(siteDir)).toBe(false);

      // E. Executable bit (+x)
      const wsExec = makeFreshWs("ws-exec");
      writeFileSync(join(wsExec, "index.html"), "<h1>Hello, world</h1>");
      writeFileSync(join(wsExec, "app.js"), "console.log(1);");
      chmodSync(join(wsExec, "app.js"), 0o755);
      const rExec = await deployDeliverableSite({
        workspaceDir: wsExec,
        siteDir,
        reviews: approved,
        board,
        publishKey: "k-exec",
      });
      expect(rExec.ok).toBe(false);
      expect(rExec.code).toBe("EXECUTABLE_BIT_REJECTED");
      expect(rExec.offendingFile).toBe("app.js");
      expect(existsSync(siteDir)).toBe(false);

      // F. Single file > 256 KiB
      const wsBigFile = makeFreshWs("ws-big-file");
      writeFileSync(join(wsBigFile, "index.html"), "<h1>Hello, world</h1>");
      writeFileSync(join(wsBigFile, "huge.css"), "a".repeat(MAX_DELIVERABLE_FILE_BYTES + 1));
      const rBigFile = await deployDeliverableSite({
        workspaceDir: wsBigFile,
        siteDir,
        reviews: approved,
        board,
        publishKey: "k-big-file",
      });
      expect(rBigFile.ok).toBe(false);
      expect(rBigFile.code).toBe("FILE_TOO_LARGE");
      expect(rBigFile.offendingFile).toBe("huge.css");
      expect(existsSync(siteDir)).toBe(false);

      // G. Total size > 1 MiB (each file <= 256 KiB, but 5 * 220 KiB > 1 MiB)
      const wsBigTotal = makeFreshWs("ws-big-total");
      writeFileSync(join(wsBigTotal, "index.html"), "<h1>Hello, world</h1>");
      const chunk = "c".repeat(220 * 1024);
      for (let i = 0; i < 5; i++) {
        writeFileSync(join(wsBigTotal, `part${i}.css`), chunk);
      }
      expect(5 * 220 * 1024).toBeGreaterThan(MAX_DELIVERABLE_TOTAL_BYTES);
      const rBigTotal = await deployDeliverableSite({
        workspaceDir: wsBigTotal,
        siteDir,
        reviews: approved,
        board,
        publishKey: "k-big-total",
      });
      expect(rBigTotal.ok).toBe(false);
      expect(rBigTotal.code).toBe("TOTAL_SIZE_EXCEEDED");
      expect(existsSync(siteDir)).toBe(false);

      // H. External <script src="https://..."> rejected, while allowed extensions (.css, .js, .svg, .png) pass
      const wsExtScript = makeFreshWs("ws-ext-script");
      writeFileSync(
        join(wsExtScript, "index.html"),
        '<html><head><script src="https://evil.example/x.js"></script></head><body>Hello, world</body></html>',
      );
      const rExtScript = validateDeliverableBundle({ workspaceDir: wsExtScript });
      expect(rExtScript.ok).toBe(false);
      if (!rExtScript.ok) expect(rExtScript.code).toBe("EXTERNAL_SCRIPT_REJECTED");

      const wsAllAllowed = makeFreshWs("ws-all-allowed");
      writeFileSync(
        join(wsAllAllowed, "index.html"),
        '<!doctype html><html><head><script src="app.js"></script></head><body>Hello, world</body></html>',
      );
      writeFileSync(join(wsAllAllowed, "style.css"), "body{}");
      writeFileSync(join(wsAllAllowed, "app.js"), "console.log('hi');");
      writeFileSync(join(wsAllAllowed, "logo.svg"), "<svg></svg>");
      writeFileSync(join(wsAllAllowed, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const rAllowed = generatePreflightReport({
        workspaceDir: wsAllAllowed,
        board,
        publishKey: "k-preflight-allowed",
      });
      expect(rAllowed.ok).toBe(true);
      if (rAllowed.ok) expect(rAllowed.report.fileCount).toBe(5);

      // Every rejected deployment posted a blocked fact on reports topic (8 rejections A..G including hardlink).
      const blockedFacts = board.facts("host").filter((f) => f.topic === "reports" && f.type === "blocked");
      expect(blockedFacts.length).toBe(8);
      for (const code of [
        "INDEX_HTML_MISSING",
        "DISALLOWED_EXTENSION",
        "SUBDIRECTORY_REJECTED",
        "SYMLINK_REJECTED",
        "HARDLINK_REJECTED",
        "EXECUTABLE_BIT_REJECTED",
        "FILE_TOO_LARGE",
        "TOTAL_SIZE_EXCEEDED",
      ]) {
        expect(blockedFacts.some((f) => f.summary.includes(code))).toBe(true);
      }
    } finally {
      board.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("9. reviewer gate: deploys only on approved, blocks on 1st rejection, allows approval after 1st rejection, terminates on 2nd rejection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g4-review-"));
    const board = new Board(join(dir, "board.sqlite"), "proj-review");
    board.register({ agent: "host", read: ["alerts", "reports", "room"], publish: ["alerts", "reports", "room"] });
    const ws = join(dir, "ws");
    const siteDir = join(dir, "site");
    mkdirSync(ws, { mode: 0o700 });
    writeFileSync(join(ws, "index.html"), "<h1>Hello, world</h1>");

    try {
      // Pending (no review yet) -> blocked, does not deploy
      const rPending = await deployDeliverableSite({
        workspaceDir: ws,
        siteDir,
        reviews: [],
        board,
        publishKey: "k-rev-pending",
      });
      expect(rPending.ok).toBe(false);
      expect(rPending.code).toBe("REVIEW_PENDING");
      expect(rPending.terminated).toBe(false);
      expect(existsSync(siteDir)).toBe(false);

      // 1st rejection -> blocked, NOT terminated, does not deploy
      const rRej1 = await deployDeliverableSite({
        workspaceDir: ws,
        siteDir,
        reviews: [{ reviewer: "reviewer", verdict: "reject", at: 1800000001000 }],
        board,
        publishKey: "k-rev-rej1",
      });
      expect(rRej1.ok).toBe(false);
      expect(rRej1.code).toBe("REVIEW_REJECTED");
      expect(rRej1.rejectionCount).toBe(1);
      expect(rRej1.terminated).toBe(false);
      expect(existsSync(siteDir)).toBe(false);

      // 2nd rejection -> terminated permanently, does not deploy
      const rRej2 = await deployDeliverableSite({
        workspaceDir: ws,
        siteDir,
        reviews: [
          { reviewer: "reviewer", verdict: "reject", at: 1800000001000 },
          { reviewer: "reviewer", verdict: "reject", at: 1800000002000 },
        ],
        board,
        publishKey: "k-rev-rej2",
      });
      expect(rRej2.ok).toBe(false);
      expect(rRej2.code).toBe("REVIEW_TERMINATED");
      expect(rRej2.rejectionCount).toBe(2);
      expect(rRej2.terminated).toBe(true);
      expect(existsSync(siteDir)).toBe(false);

      // Once rejected twice, a later approved entry cannot revive the terminated workflow.
      const gAfterTerm = evaluateReviewGate([
        { reviewer: "reviewer", verdict: "reject", at: 1800000001000 },
        { reviewer: "reviewer", verdict: "reject", at: 1800000002000 },
        { reviewer: "reviewer", verdict: "pass", at: 1800000003000 },
      ]);
      expect(gAfterTerm.allowed).toBe(false);
      expect(gAfterTerm.state).toBe("terminated");

      // 1st rejection followed by round-2 approval -> deploys!
      const rPassAfter1 = await deployDeliverableSite({
        workspaceDir: ws,
        siteDir,
        reviews: [
          { reviewer: "reviewer", verdict: "reject", at: 1800000001000 },
          { reviewer: "reviewer", verdict: "pass", at: 1800000002000 },
        ],
        board,
        publishKey: "k-rev-pass",
      });
      expect(rPassAfter1.ok).toBe(true);
      expect(rPassAfter1.reviewState).toBe("approved");
      expect(rPassAfter1.rejectionCount).toBe(1);
      expect(readFileSync(join(siteDir, "index.html"), "utf8")).toBe("<h1>Hello, world</h1>");
    } finally {
      board.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("10. atomic site replacement: old site stays intact with zero leftover temp dirs on failure; clean full swap on success", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g4-atomic-"));
    const board = new Board(join(dir, "board.sqlite"), "proj-atomic");
    board.register({ agent: "host", read: ["alerts", "reports", "room"], publish: ["alerts", "reports", "room"] });
    const sitesParent = join(dir, "sites");
    const siteDir = join(sitesParent, "hello-world");
    const ws = join(dir, "ws");
    mkdirSync(siteDir, { recursive: true, mode: 0o755 });
    mkdirSync(ws, { mode: 0o700 });

    // Existing v1 site
    writeFileSync(join(siteDir, "index.html"), "<h1>Old v1</h1>");
    writeFileSync(join(siteDir, "old.css"), "body { color: red; }");

    // New v2 bundle
    writeFileSync(join(ws, "index.html"), "<h1>Hello, world v2</h1>");
    writeFileSync(join(ws, "new.css"), "body { color: green; }");

    const staticServer = startLocalStaticServer(siteDir, 0);
    try {
      // Simulate failure right before swap -> old v1 site must remain 100% intact, no leftover temp dirs.
      const rFail = await deployDeliverableSite({
        workspaceDir: ws,
        siteDir,
        reviews: [{ reviewer: "reviewer", verdict: "pass", at: 1800000000000 }],
        board,
        publishKey: "k-atomic-fail",
        beforeSwap: () => {
          throw Error("simulated disk/swap failure");
        },
      });
      expect(rFail.ok).toBe(false);
      expect(rFail.code).toBe("ATOMIC_DEPLOY_FAILED");
      expect(readFileSync(join(siteDir, "index.html"), "utf8")).toBe("<h1>Old v1</h1>");
      expect(readFileSync(join(siteDir, "old.css"), "utf8")).toBe("body { color: red; }");
      expect(existsSync(join(siteDir, "new.css"))).toBe(false);
      expect(readdirSync(sitesParent)).toEqual(["hello-world"]);

      // Now run successful atomic swap -> v2 replaces v1 completely, old.css removed, no leftover temp dirs, HTTP 200 serves v2.
      const rOk = await deployDeliverableSite({
        workspaceDir: ws,
        siteDir,
        reviews: [{ reviewer: "reviewer", verdict: "pass", at: 1800000000000 }],
        checkUrl: `${staticServer.url}/index.html`,
        expectedText: "Hello, world v2",
        board,
        publishKey: "k-atomic-ok",
      });
      expect(rOk.ok).toBe(true);
      expect(rOk.checkStatus).toBe(200);
      expect(rOk.bodySnippet).toContain("Hello, world v2");
      expect(readdirSync(siteDir).sort()).toEqual(["index.html", "new.css"]);
      expect(existsSync(join(siteDir, "old.css"))).toBe(false);
      expect(readdirSync(sitesParent)).toEqual(["hello-world"]);
    } finally {
      staticServer.stop();
      board.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("G8: cost exhausted & overrun critical urgent.cost alerts", () => {
  test("11. exhausted and overrun each emit one critical urgent.cost alert without duplicating in the same pause cycle", () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g8-cost-"));
    const dbPath = join(dir, "board.sqlite");
    const board = new Board(dbPath, "proj-cost");
    board.register({ agent: "host", read: ["alerts", "reports", "room"], publish: ["alerts", "reports", "room"] });
    const ledger = CostLedger.create(costLedgerPath(dbPath), "proj-cost");
    try {
      ledger.configure(
        makePolicy({
          maxCalls: 2,
          maxCallMicroUSD: 10_000,
          feeLimitMicroUSD: 10_000,
          pricing: [{ provider: "minimax", model: "DeepSeek-Flash", input: 100, output: 100 }],
        }),
      );
      board.attachCost(ledger);

      expect(checkCostAlerts(board).emitted).toBe(false);

      const r1 = ledger.reserve({ agent: "maker", kind: "primary" });
      expect(r1.ok).toBe(true);
      if (!r1.ok) throw Error("unexpected reserve failure");
      ledger.settle(r1.id, { promptTokens: 50, completionTokens: 50 });
      expect(board.costSummary().paused).toBe(true);
      expect(board.costSummary().pauseReason).toBe("exhausted");

      const emit1 = checkCostAlerts(board, { host: "host" });
      expect(emit1.emitted).toBe(true);
      expect(emit1.reason).toBe("exhausted");

      expect(checkCostAlerts(board, { host: "host" }).emitted).toBe(false);
      expect(checkCostAlerts(board, { host: "host" }).emitted).toBe(false);

      const alertsAfterExhausted = board
        .facts("host")
        .filter((f) => f.topic === "alerts" && f.type === "urgent.cost");
      expect(alertsAfterExhausted.length).toBe(1);
      expect(defaultTier(alertsAfterExhausted[0]!)).toBe("critical");
      expect(alertsAfterExhausted[0]!.summary).toContain("exhausted");
      expect(alertsAfterExhausted[0]!.summary).toContain("proj-cost");

      board.costDecision("operator", "topup", { addFeeMicroUSD: 50_000, addCalls: 5 });
      expect(board.costSummary().paused).toBe(false);

      const r2 = ledger.reserve({ agent: "maker", kind: "primary" });
      expect(r2.ok).toBe(true);
      if (!r2.ok) throw Error("unexpected reserve failure");
      ledger.settle(r2.id, { promptTokens: 100, completionTokens: 100 });
      expect(board.costSummary().paused).toBe(true);
      expect(board.costSummary().pauseReason).toBe("overrun");

      const emit2 = checkCostAlerts(board, { host: "host" });
      expect(emit2.emitted).toBe(true);
      expect(emit2.reason).toBe("overrun");

      expect(checkCostAlerts(board, { host: "host" }).emitted).toBe(false);

      const alertsAfterOverrun = board
        .facts("host")
        .filter((f) => f.topic === "alerts" && f.type === "urgent.cost");
      expect(alertsAfterOverrun.length).toBe(2);
      expect(alertsAfterOverrun[1]!.summary).toContain("overrun");
      expect(defaultTier(alertsAfterOverrun[1]!)).toBe("critical");
    } finally {
      board.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("12. ExecHost periodic scan emits urgent.cost critical alert automatically when cost reaches threshold", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g8-exechost-"));
    const dbPath = join(dir, "board.sqlite");
    const actorRoot = join(dir, "actors");
    const initBoard = new Board(dbPath, "proj-eh-cost");
    initBoard.close();
    Board.migrate(dbPath, { to: 6 });
    const setupBoard = new Board(dbPath, "proj-eh-cost");
    setupBoard.register({ agent: "host", read: ["alerts", "reports", "room"], publish: ["alerts", "reports", "room"] });
    setupBoard.register({ agent: "manager", read: ["alerts", "reports", "room"], publish: ["alerts", "reports", "room"] });
    const ledger = CostLedger.create(costLedgerPath(dbPath), "proj-eh-cost");
    try {
      ledger.configure(
        makePolicy({
          maxCalls: 2,
          maxCallMicroUSD: 10_000,
          feeLimitMicroUSD: 10_000,
          pricing: [{ provider: "minimax", model: "DeepSeek-Flash", input: 100, output: 100 }],
        }),
      );
      setupBoard.attachCost(ledger);
      setupBoard.subscribe({ agent: "manager", name: "sub-alerts", all: [{ topic: "alerts", type: "urgent.cost" }] });

      const r1 = ledger.reserve({ agent: "maker", kind: "primary" });
      if (!r1.ok) throw Error("reserve failed");
      ledger.settle(r1.id, { promptTokens: 50, completionTokens: 50 });
    } finally {
      setupBoard.close();
    }

    const eh = new ExecHost({
      dbPath,
      project: "proj-eh-cost",
      host: "host",
      actorRoot,
      mode: "resident",
      scanMs: 100,
    });
    eh.start();
    try {
      await Bun.sleep(250);
    } finally {
      await eh.stop();
    }

    const verifyBoard = new Board(dbPath, "proj-eh-cost");
    try {
      const alerts = verifyBoard
        .facts("host")
        .filter((f) => f.topic === "alerts" && f.type === "urgent.cost");
      expect(alerts.length).toBe(1);
      expect(alerts[0]!.summary).toContain("exhausted");
      expect(defaultTier(alerts[0]!)).toBe("critical");
    } finally {
      verifyBoard.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("28. cost alerts fire independently of pause state once for each crossed threshold", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g8-threshold-"));
    const dbPath = join(dir, "board.sqlite");
    const board = new Board(dbPath, "proj-cost-threshold");
    board.register({ agent: "host", read: ["alerts", "reports", "room"], publish: ["alerts", "reports", "room"] });
    const ledger = CostLedger.create(costLedgerPath(dbPath), "proj-cost-threshold");
    try {
      ledger.configure(makePolicy({
        maxCalls: 10,
        maxCallMicroUSD: 10_000,
        feeLimitMicroUSD: 20_000,
        pricing: [{ provider: "minimax", model: "DeepSeek-Flash", input: 100, output: 100 }],
      }));
      board.attachCost(ledger);

      // A manual pause below the threshold is not a cost-threshold alert.
      board.costDecision("operator", "pause", { reason: "manual" });
      expect(checkCostAlerts(board).emitted).toBe(false);
      board.costDecision("operator", "resume", {});

      const r1 = ledger.reserve({ agent: "maker", kind: "primary" });
      if (!r1.ok) throw Error("reserve failed");
      ledger.settle(r1.id, { promptTokens: 50, completionTokens: 50 });
      expect(checkCostAlerts(board).emitted).toBe(false);

      const r2 = ledger.reserve({ agent: "maker", kind: "primary" });
      if (!r2.ok) throw Error("reserve failed");
      ledger.settle(r2.id, { promptTokens: 50, completionTokens: 50 });
      const clearLegacyPause = () => {
        const db = new Database(costLedgerPath(dbPath));
        try {
          db.query("UPDATE cost_account SET paused=0,pause_reason=NULL WHERE project=?").run("proj-cost-threshold");
        } finally {
          db.close();
        }
      };
      clearLegacyPause();
      expect(board.costSummary().paused).toBe(false);
      expect(board.costSummary().spentMicroUSD).toBe(20_000);

      const first = checkCostAlerts(board);
      expect(first.emitted).toBe(true);
      expect(first.reason).toBe("exhausted");
      expect(first.emittedCount).toBe(1);
      expect(checkCostAlerts(board).emitted).toBe(false);

      // Record additional usage as an informational ledger would, without relying on paused state.
      const db = new Database(costLedgerPath(dbPath));
      try {
        db.query("UPDATE cost_entries SET actual_micro=actual_micro+5000 WHERE id=?").run(r2.id);
        db.query("UPDATE cost_account SET call_limit=2 WHERE project=?").run("proj-cost-threshold");
      } finally {
        db.close();
      }
      const further = checkCostAlerts(board);
      expect(further.emittedCount).toBe(2);
      expect(checkCostAlerts(board).emitted).toBe(false);
      expect(board.costSummary().paused).toBe(false);

      const alerts = board.facts("host").filter((f) => f.topic === "alerts" && f.type === "urgent.cost");
      expect(alerts).toHaveLength(3);
      for (const name of ["fee-exhausted", "fee-overrun", "call-limit"]) {
        expect(alerts.filter((f) => f.summary.includes("threshold=" + name + " "))).toHaveLength(1);
      }
      for (const alert of alerts) expect(defaultTier(alert)).toBe("critical");
    } finally {
      board.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("29. exceeding cost threshold does not stop a running worker or prevent deployment, and emits an alert", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g8-continue-"));
    chmodSync(dir, 0o700);
    const project = "proj-cost-continue";
    const dbPath = join(dir, "board.sqlite");
    new Board(dbPath, project).close();
    Board.migrate(dbPath, { to: 11 });
    const board = new Board(dbPath, project);
    const policy = makePolicy({
      maxCalls: 10,
      maxCallMicroUSD: 10_000,
      feeLimitMicroUSD: 20_000,
      pricing: [{ provider: "minimax", model: "DeepSeek-Flash", input: 100, output: 100 }],
    });
    const ledger = CostLedger.create(costLedgerPath(dbPath), project);
    ledger.configure(policy);
    board.attachCost(ledger);
    board.register({ agent: "host", read: ["alerts", "reports", "room"], publish: ["alerts", "reports", "room"] });
    board.register({ agent: "maker", read: ["alerts", "reports", "room"], publish: ["reports"] });
    board.contracts.createOrganization({
      v: 2, project, org: "org1", by: "host", roles: { maker: ["submit"] },
    });
    board.contracts.appoint({ v: 2, project, org: "org1", role: "maker", agent: "maker", by: "host" });

    const siteDir = join(dir, "site");
    const ws = join(dir, "ws");
    mkdirSync(ws, { mode: 0o700 });
    writeFileSync(join(ws, "index.html"), "<h1>Hello, world</h1>");
    const standin = startModelStandin();
    const settingsDir = join(dir, "settings");
    writeStandinSettings(settingsDir, standin);
    const policyFile = join(dir, "policy.json");
    writeStandinPolicy(policyFile, standin);

    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((r) => { releaseWorker = r; });
    let started = 0;
    let completed = 0;
    let closed = 0;
    const deployments: DeployDeliverableResult[] = [];
    const roleConfig = {
      systemPrompt: "maker",
      subscriptions: [{ topic: "room", type: "task" }],
      toolTier: "workspace" as const,
      mode: "resident" as const,
    };
    const runtimeConfig: RuntimeConfig = {
      org: "org1",
      neoSource,
      settingsDir,
      policyFile,
      policy,
      workspaceRoot: join(dir, "workspaces"),
      roles: { maker: roleConfig },
      deploy: { dir: siteDir, allowedFiles: ["index.html"], maxBytes: MAX_DELIVERABLE_FILE_BYTES },
      limits: { scanIntervalMs: 50 },
    };
    const reviewProvider: DeliverableReviewsProvider = (ctx) => [{
      verdict: "pass",
      reviewer: "reviewer",
      at: Date.now(),
      deliverableHash: computeDeliverableHash(ctx.workspaceDir),
    }];
    const handler = createDeliverableHandler({ onResult: (r) => deployments.push(r) });
    const eh = new ExecHost({
      dbPath,
      project,
      host: "host",
      actorRoot: join(dir, "actors"),
      mode: "resident",
      scanMs: 50,
      runtimeConfig,
      actorFactory: (ctx) => ({
        async send() {
          started++;
          writeFileSync(join(ctx.workspaceDir, "index.html"), "<h1>Hello, world</h1>");
          await workerGate;
          completed++;
          return "done";
        },
        close() {
          closed++;
        },
      }),
      onDeliverable: handler,
      getDeliverableReviews: reviewProvider,
    });

    const waitFor = async (condition: () => boolean) => {
      const deadline = Date.now() + 10_000;
      while (!condition()) {
        if (Date.now() > deadline) throw Error("timed out waiting for cost integration state");
        await Bun.sleep(30);
      }
    };
    const alerts = () => board.history().filter((f) => f.topic === "alerts" && f.type === "urgent.cost");

    try {
      eh.start();
      board.publish("host", { topic: "room", type: "task", summary: "first task" }, "first-task");
      await waitFor(() => started === 1);
      expect(alerts()).toHaveLength(0);

      const reservation = ledger.reserve({ agent: "maker", kind: "primary" });
      if (!reservation.ok) throw Error("reserve failed");
      ledger.settle(reservation.id, { promptTokens: 100, completionTokens: 100 });
      expect(board.costSummary().spentMicroUSD).toBeGreaterThanOrEqual(20_000);

      await waitFor(() => alerts().length >= 2);
      expect(alerts().some((f) => f.summary.includes("threshold=fee-exhausted"))).toBe(true);
      expect(alerts().some((f) => f.summary.includes("threshold=call-overrun"))).toBe(true);
      expect(closed).toBe(0);
      expect(eh.registeredDynamicAgents()).toEqual(["maker"]);

      releaseWorker();
      await waitFor(() => deployments.length === 1);
      expect(completed).toBe(1);
      expect(deployments[0]!.ok).toBe(true);
      expect(readFileSync(join(siteDir, "index.html"), "utf8")).toBe("<h1>Hello, world</h1>");
      expect(closed).toBe(0);

      // The task handler itself continues to execute and deploy after the threshold.
      // Legacy ledger restrictions on claiming new jobs remain outside OB4's alert module.
      let subsequentTasks = 0;
      const runtime = createRuntimeAgentHandler({
        board, project, org: "org1", agent: "maker", role: "maker", roleConfig,
        workspaceDir: ws, runtimeConfig, host: "host",
        actor: {
          async send() {
            subsequentTasks++;
            return "done again";
          },
          close() {},
        },
        onDeliverable: handler,
        getDeliverableReviews: reviewProvider,
      });
      const task = board.history().find((f) => f.topic === "room" && f.type === "task")!;
      const result = await runtime(
        { id: "subsequent-task", project, agent: "maker", workflow: task.workflow, inputs: [task], attempt: 1 },
        new AbortController().signal,
        makeTurnContext(),
      );
      expect(result?.type).toBe("result");
      expect(subsequentTasks).toBe(1);
      expect(deployments).toHaveLength(2);
      expect(deployments[1]!.ok).toBe(true);
      expect(alerts()).toHaveLength(2);
    } finally {
      releaseWorker();
      await eh.stop();
      standin.stop();
      board.close();
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });


});

describe("G4+OB2 integration: ExecHostOptions.actorFactory + onDeliverable + startModelStandin", () => {
  test("13. ExecHost wires createSandboxedActorFactory and createDeliverableHandler end-to-end with OB2 runtimeConfig", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-g4-ob2-int-"));
    const dbPath = join(dir, "board.sqlite");
    const actorRoot = join(dir, "actors");
    const workspaceRoot = join(dir, "workspaces");
    const siteDir = join(dir, "sites", "hello-world");
    const settingsDir = join(dir, "settings");
    const policyFile = join(dir, "policy.json");
    const dummyKey = "sk-standin-ob2-int-88888";

    const standin = startModelStandin({
      apiKey: dummyKey,
      steps: [
        {
          type: "tool_use",
          id: "call_ws_write",
          name: "ws_write",
          input: {
            path: "index.html",
            content: "<!doctype html><html><body><h1>Hello, world</h1></body></html>",
          },
        },
        { type: "text", text: "index.html 已交付。" },
      ],
    });
    writeStandinSettings(settingsDir, standin);
    const policy = writeStandinPolicy(policyFile, standin);
    const staticServer = startLocalStaticServer(siteDir, 0);

    const initBoard = new Board(dbPath, "proj-ob2-int");
    initBoard.close();
    Board.migrate(dbPath, { to: 11 });

    const setup = new Board(dbPath, "proj-ob2-int");
    try {
      setup.register({ agent: "host", read: ["room", "reports", "alerts"], publish: ["room", "reports", "alerts"] });
      setup.contracts.createOrganization({
        v: 2,
        project: "proj-ob2-int",
        org: "org1",
        by: "host",
        roles: { maker: ["submit"], reviewer: ["accept"] },
      });
      setup.register({ agent: "reviewer", read: ["room", "reports", "review"], publish: ["review"] });
      setup.contracts.appoint({ v: 2, project: "proj-ob2-int", org: "org1", role: "reviewer", agent: "reviewer", by: "host" });
      setup.register({ agent: "maker", read: ["room", "reports"], publish: ["room", "reports"] });
      setup.contracts.appoint({ v: 2, project: "proj-ob2-int", org: "org1", role: "maker", agent: "maker", by: "host" });
    } finally {
      setup.close();
    }

    let deployDone = false;
    let injectedReviews: DeliverableReview[] | undefined;
    const eh = new ExecHost({
      dbPath,
      project: "proj-ob2-int",
      host: "host",
      actorRoot,
      mode: "resident",
      scanMs: 100,
      runtimeConfig: {
        org: "org1",
        neoSource,
        settingsDir,
        policyFile,
        policy,
        workspaceRoot,
        roles: {
          maker: {
            systemPrompt: "你是 maker，只在工作目录内写 index.html。",
            subscriptions: [{ topic: "room", type: "task" }],
            toolTier: "workspace",
          },
        },
        deploy: {
          dir: siteDir,
          allowedFiles: ["index.html", "style.css", "app.js", "logo.svg", "icon.png"],
          maxBytes: MAX_DELIVERABLE_FILE_BYTES,
          checkUrl: `${staticServer.url}/index.html`,
          expectedText: "Hello, world",
        },
      },
      actorFactory: (ctx) => {
        const actor = createSandboxedActorFactory()(ctx);
        return {
          async send(input, ...rest) {
            const answer = await actor.send(input, ...rest);
            ctx.board.publish(
              "reviewer",
              {
                topic: DELIVERABLE_REVIEW_TOPIC,
                type: DELIVERABLE_REVIEW_TYPE,
                summary: JSON.stringify({
                  taskId: input.inputs[0]!.id,
                  agent: ctx.agent,
                  verdict: "approved",
                  deliverableHash: computeDeliverableHash(ctx.workspaceDir),
                }),
              },
              "review-int-1",
            );
            return answer;
          },
          close() {
            return actor.close();
          },
        };
      },
      onDeliverable: createDeliverableHandler({
        host: "host",
        onResult: (r) => {
          if (r.ok) deployDone = true;
        },
      }),
      getDeliverableReviews: async (ctx) => {
        const reviews = await createBoardDeliverableReviewsProvider()(ctx);
        injectedReviews = reviews;
        return reviews;
      },
    });

    eh.start();
    const pubBoard = new Board(dbPath, "proj-ob2-int");
    try {
      pubBoard.publish(
        "host",
        { topic: "room", type: "task", summary: "制作 Hello, world 静态页" },
        "task-int-1",
      );
    } finally {
      pubBoard.close();
    }
    try {
      const deadline = Date.now() + 10_000;
      while (!deployDone && Date.now() < deadline) {
        await Bun.sleep(100);
      }
    } finally {
      await eh.stop();
      staticServer.stop();
      standin.stop();
    }

    expect(deployDone).toBe(true);
    expect(injectedReviews).toHaveLength(1);
    expect(injectedReviews?.[0]?.verdict).toBe("pass");
    expect(injectedReviews?.[0]?.reviewer).toBe("reviewer");
    expect(standin.requests.length).toBeGreaterThanOrEqual(2);
    for (const req of standin.requests) {
      expect([...req.toolNames].sort()).toEqual(["ws_list", "ws_read", "ws_write"]);
    }
    const deployedHtml = readFileSync(join(siteDir, "index.html"), "utf8");
    expect(deployedHtml).toContain("Hello, world");

    const verify = new Board(dbPath, "proj-ob2-int");
    try {
      const reports = verify.facts("host").filter((f) => f.topic === "reports");
      expect(reports.some((f) => f.type === "preflight" && f.summary.includes(sha256(deployedHtml)))).toBe(true);
      expect(reports.some((f) => f.type === "deliverable" && f.summary.includes('"httpStatus":200'))).toBe(true);
      expect(JSON.stringify(verify.facts("host"))).not.toContain(dummyKey);
      expect(JSON.stringify(verify.audit())).not.toContain(dummyKey);
    } finally {
      verify.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("G4+OB2 integration: DeliverableContext.reviews and deploy.maxTotalBytes", () => {
  const roleConfig = {
    systemPrompt: "maker",
    subscriptions: [{ topic: "room", type: "task" }],
    toolTier: "workspace" as const,
  };

  async function withAdapter(
    fn: (f: {
      dir: string;
      board: Board;
      ws: string;
      siteDir: string;
      taskId: string;
      input: Input;
      post: (verdict: string, overrides?: Record<string, unknown>, author?: string) => Fact;
      run: (options?: {
        provider?: DeliverableReviewsProvider;
        deploy?: RuntimeDeployConfig;
        raw?: boolean;
        timeoutMs?: number;
        customHandler?: (ctx: DeliverableContext) => void;
      }) => Promise<{ ctx: DeliverableContext; result: DeployDeliverableResult }>;
      loadDeploy: (maxTotalBytes?: number) => RuntimeDeployConfig;
      direct: (reviews?: DeliverableReview[]) => Promise<DeployDeliverableResult>;
    }) => Promise<void>,
  ) {
    const parent = resolve(import.meta.dir, "../.data");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(parent, "nb-g4-adapter-"));
    chmodSync(dir, 0o700);
    const dbPath = join(dir, "board.sqlite");
    new Board(dbPath, "proj-adapter").close();
    Board.migrate(dbPath, { to: 11 });
    const board = new Board(dbPath, "proj-adapter");
    try {
      board.register({ agent: "host", read: ["room", "reports", "review"], publish: ["room", "reports"] });
      board.register({ agent: "maker", read: ["room", "reports"], publish: ["room", "review"] });
      board.register({ agent: "reviewer", read: ["reports", "review"], publish: ["review", "reports"] });
      board.register({ agent: "outsider", read: ["reports", "review"], publish: ["review"] });
      board.contracts.createOrganization({
        v: 2, project: "proj-adapter", org: "org1", by: "host",
        roles: { maker: ["submit"], reviewer: ["accept"] },
      });
      board.contracts.appoint({ v: 2, project: "proj-adapter", org: "org1", role: "maker", agent: "maker", by: "host" });
      board.contracts.appoint({ v: 2, project: "proj-adapter", org: "org1", role: "reviewer", agent: "reviewer", by: "host" });

      const ws = join(dir, "ws");
      const siteDir = join(dir, "site");
      mkdirSync(ws, { mode: 0o700 });
      writeFileSync(join(ws, "index.html"), "<h1>Hello, world</h1>");
      const task = board.publish("host", { topic: "room", type: "task", summary: "make page" }, "task");
      const input: Input = {
        id: "job-adapter", project: "proj-adapter", agent: "maker",
        workflow: task.workflow, inputs: [task], attempt: 1,
      };
      let seq = 0;
      let turn = 0;
      const policyFile = join(dir, "policy.json");

      const loadDeploy = (maxTotalBytes?: number): RuntimeDeployConfig => {
        const standin = startModelStandin();
        try {
          writeStandinPolicy(policyFile, standin);
          const file = join(dir, "runtime.json");
          writeFileSync(file, JSON.stringify({
            org: "org1",
            neoSource,
            settingsDir: makeSettingsDir(dir, Number(new URL(standin.url).port)),
            policyFile,
            workspaceRoot: join(dir, "workspaces"),
            roles: { maker: roleConfig },
            deploy: {
              dir: siteDir,
              allowedFiles: ["index.html"],
              maxBytes: MAX_DELIVERABLE_FILE_BYTES,
              ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
            },
          }), { mode: 0o600 });
          return loadRuntimeConfig(file).deploy!;
        } finally {
          standin.stop();
        }
      };

      const currentHash = () => {
        try {
          return computeDeliverableHash(ws);
        } catch {
          return undefined;
        }
      };
      // Existing adapter tests use fixture reviews for the current bundle unless raw mode is requested.
      const bind = <T,>(reviews: T): T => {
        if (!Array.isArray(reviews)) return reviews;
        const hash = currentHash();
        return reviews.map((review) =>
          review && typeof review === "object" && hash && review.deliverableHash === undefined
            ? { ...review, deliverableHash: hash }
            : review,
        ) as T;
      };

      const run = async (options: {
        provider?: DeliverableReviewsProvider;
        deploy?: RuntimeDeployConfig;
        raw?: boolean;
        timeoutMs?: number;
        customHandler?: (ctx: DeliverableContext) => void;
      } = {}) => {
        let captured: DeliverableContext | undefined;
        let result: DeployDeliverableResult | undefined;
        const handler = createDeliverableHandler({
          host: "host",
          onResult: (r, ctx) => {
            result = r;
            captured = ctx;
          },
        });
        const runtimeConfig: RuntimeConfig = {
          org: "org1",
          neoSource,
          settingsDir: join(dir, "settings"),
          policyFile,
          policy: makePolicy(),
          workspaceRoot: join(dir, "workspaces"),
          roles: { maker: roleConfig },
          ...(options.timeoutMs !== undefined
            ? { review: { timeoutMs: options.timeoutMs } }
            : {}),
          deploy: options.deploy ?? {
            dir: siteDir,
            allowedFiles: ["index.html"],
            maxBytes: MAX_DELIVERABLE_FILE_BYTES,
            maxTotalBytes: 1024 * 1024,
          },
        };
        const runtime = createRuntimeAgentHandler({
          board, project: "proj-adapter", org: "org1", agent: "maker", role: "maker",
          roleConfig, workspaceDir: ws, runtimeConfig,
          actor: { async send() { return "done"; }, close() {} },
          onDeliverable: options.customHandler ?? handler,
          ...(options.provider
            ? {
                getDeliverableReviews: options.raw
                  ? options.provider
                  : async (ctx: Parameters<DeliverableReviewsProvider>[0]) => bind(await options.provider!(ctx)),
              }
            : {}),
        });
        // Each delivery is a new worker turn for the same task fact.
        const turnInput: Input = { ...input, id: input.id + "-" + ++turn };
        await runtime(turnInput, new AbortController().signal, makeTurnContext());
        if (options.customHandler) {
          return { ctx: undefined as unknown as DeliverableContext, result: undefined as unknown as DeployDeliverableResult };
        }
        if (!captured || !result) throw Error("deliverable handler did not return a result");
        return { ctx: captured, result };
      };

      await fn({
        dir, board, ws, siteDir, taskId: task.id, input,
        post: (verdict, overrides = {}, author = "reviewer") =>
          board.publish(
            author,
            {
              topic: DELIVERABLE_REVIEW_TOPIC,
              type: DELIVERABLE_REVIEW_TYPE,
              summary: JSON.stringify({
                taskId: task.id,
                agent: "maker",
                verdict,
                deliverableHash: currentHash(),
                ...overrides,
              }),
            },
            "review-" + ++seq,
          ),
        run,
        loadDeploy,
        direct: async (reviews) => {
          let result: DeployDeliverableResult | undefined;
          await createDeliverableHandler({ onResult: (r) => { result = r; } })({
            board, project: "proj-adapter", org: "org1", agent: "maker", role: "maker",
            roleConfig, workspaceDir: ws, input: { ...input, id: input.id + "-" + ++turn }, answer: "done",
            deploy: { dir: siteDir, allowedFiles: ["index.html"], maxBytes: MAX_DELIVERABLE_FILE_BYTES },
            ...(reviews !== undefined ? { reviews: bind(reviews) } : {}),
          });
          if (!result) throw Error("deliverable handler did not return a result");
          return result;
        },
      });
    } finally {
      board.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const at = (n: number) => 1_800_000_000_000 + n * 1000;
  const pass = (n: number): DeliverableReview => ({ reviewer: "reviewer", verdict: "pass", at: at(n) });
  const reject = (n: number): DeliverableReview => ({ reviewer: "reviewer", verdict: "reject", at: at(n) });

  test("14. adapter fails closed when reviews are undefined or empty", async () => {
    await withAdapter(async (f) => {
      const absentHost = await f.run();
      expect(absentHost.ctx.reviews).toBeUndefined();
      expect(absentHost.result.code).toBe("REVIEW_PENDING");

      const undefinedReviews = await f.run({ provider: () => undefined });
      expect(undefinedReviews.ctx.reviews).toBeUndefined();
      expect(undefinedReviews.result.ok).toBe(false);
      expect(undefinedReviews.result.code).toBe("REVIEW_PENDING");

      const empty = await f.run({ provider: () => [] });
      expect(empty.ctx.reviews).toEqual([]);
      expect(empty.result.ok).toBe(false);
      expect(empty.result.code).toBe("REVIEW_PENDING");

      expect((await f.direct()).code).toBe("REVIEW_PENDING");
      expect((await f.direct([])).code).toBe("REVIEW_PENDING");
      expect(existsSync(f.siteDir)).toBe(false);
    });
  });

  test("15. adapter blocks a single rejection", async () => {
    await withAdapter(async (f) => {
      const { result } = await f.run({ provider: () => [reject(1)] });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("REVIEW_REJECTED");
      expect(result.rejectionCount).toBe(1);
      expect(result.terminated).toBe(false);
      expect(existsSync(f.siteDir)).toBe(false);
    });
  });

  test("16. adapter deploys after rejection then pass, using chronological order", async () => {
    await withAdapter(async (f) => {
      const { ctx, result } = await f.run({ provider: () => [pass(2), reject(1)] });
      const deliverableHash = computeDeliverableHash(f.ws);
      expect(ctx.reviews).toEqual([
        { ...pass(2), deliverableHash },
        { ...reject(1), deliverableHash },
      ]);
      expect(result.ok).toBe(true);
      expect(result.reviewState).toBe("approved");
      expect(result.rejectionCount).toBe(1);
      expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toBe("<h1>Hello, world</h1>");

      // The latest decision by timestamp wins even if the array is out of order.
      expect(evaluateReviewGate([reject(4), pass(3)]).state).toBe("rejected");
    });
  });

  test("17. adapter terminates permanently after two rejections", async () => {
    await withAdapter(async (f) => {
      const twice = await f.run({ provider: () => [reject(2), reject(1)] });
      expect(twice.result.ok).toBe(false);
      expect(twice.result.code).toBe("REVIEW_TERMINATED");
      expect(twice.result.terminated).toBe(true);
      expect(twice.result.rejectionCount).toBe(2);

      const laterPass = await f.run({ provider: () => [pass(3), reject(1), reject(2)] });
      expect(laterPass.result.code).toBe("REVIEW_TERMINATED");
      expect(existsSync(f.siteDir)).toBe(false);
    });
  });

  test("18. deployment total limit comes from loaded RuntimeDeployConfig.maxTotalBytes", async () => {
    await withAdapter(async (f) => {
      // Exactly 1.5 MiB across six files, each within the per-file limit.
      writeFileSync(join(f.ws, "index.html"), "<h1>" + "a".repeat(256 * 1024 - 9) + "</h1>");
      for (let i = 0; i < 5; i++) writeFileSync(join(f.ws, "part" + i + ".css"), "c".repeat(256 * 1024));
      const total = readdirSync(f.ws).reduce((sum, n) => sum + statSync(join(f.ws, n)).size, 0);
      expect(total).toBe(1.5 * 1024 * 1024);

      const allowedFiles = ["index.html", ...Array.from({ length: 5 }, (_, i) => "part" + i + ".css")];
      const one = { ...f.loadDeploy(1024 * 1024), allowedFiles };
      const rejected = await f.run({ provider: () => [pass(1)], deploy: one });
      expect(one.maxTotalBytes).toBe(1024 * 1024);
      expect(rejected.result.ok).toBe(false);
      expect(rejected.result.code).toBe("TOTAL_SIZE_EXCEEDED");
      expect(existsSync(f.siteDir)).toBe(false);

      const defaulted = f.loadDeploy();
      expect(defaulted.maxTotalBytes).toBe(1024 * 1024);
      expect((await f.run({ provider: () => [pass(1)], deploy: { ...defaulted, allowedFiles } })).result.code).toBe("TOTAL_SIZE_EXCEEDED");

      // Direct callers that omit the field still get the defensive 1 MiB fallback.
      const missing = { ...one };
      delete missing.maxTotalBytes;
      expect((await f.run({ provider: () => [pass(1)], deploy: missing })).result.code).toBe("TOTAL_SIZE_EXCEEDED");
      expect(existsSync(f.siteDir)).toBe(false);

      const two = { ...f.loadDeploy(2 * 1024 * 1024), allowedFiles };
      const accepted = await f.run({ provider: () => [pass(1)], deploy: two });
      expect(accepted.ctx.deploy?.maxTotalBytes).toBe(2 * 1024 * 1024);
      expect(accepted.result.ok).toBe(true);
      expect(accepted.result.preflight?.totalBytes).toBe(total);
      expect(existsSync(join(f.siteDir, "part4.css"))).toBe(true);
    });
  });

  test("19. board Reviewer posts flow through the host provider into DeliverableContext and the deployment gate", async () => {
    await withAdapter(async (f) => {
      const provider = createBoardDeliverableReviewsProvider();
      const none = await f.run({ provider });
      expect(none.ctx.reviews).toBeUndefined();
      expect(none.result.code).toBe("REVIEW_PENDING");

      // Ignore self-review, unauthorized authors, unrelated tasks/agents, and malformed posts.
      f.post("pass", {}, "maker");
      f.post("pass", { reviewer: "reviewer" }, "outsider");
      f.post("pass", { taskId: "another-task" });
      f.post("pass", { agent: "another-maker" });
      f.post("unknown");
      f.board.publish("reviewer", {
        topic: DELIVERABLE_REVIEW_TOPIC, type: DELIVERABLE_REVIEW_TYPE, summary: "not json",
      }, "malformed");
      f.board.publish("reviewer", {
        topic: "reports", type: DELIVERABLE_REVIEW_TYPE,
        summary: JSON.stringify({ taskId: f.taskId, agent: "maker", verdict: "pass" }),
      }, "wrong-topic");
      const ignored = await f.run({ provider });
      expect(ignored.ctx.reviews).toBeUndefined();
      expect(ignored.result.code).toBe("REVIEW_PENDING");

      const first = f.post("rejected", { reason: "missing footer" });
      const blocked = await f.run({ provider });
      expect(blocked.ctx.reviews).toEqual([{ verdict: "reject", reviewer: "reviewer", at: first.createdAt, deliverableHash: computeDeliverableHash(f.ws) }]);
      expect(blocked.result.code).toBe("REVIEW_REJECTED");
      expect(existsSync(f.siteDir)).toBe(false);

      // Turn numbers for this test: 1 = no reviews, 2 = ignored posts, 3 = first rejection, 4 = approval.
      const second = f.post("approved", { taskId: f.input.id + "-4", reviewer: "forged", at: 1 });
      const deployed = await f.run({ provider });
      expect(deployed.ctx.reviews).toEqual([
        { verdict: "reject", reviewer: "reviewer", at: first.createdAt, deliverableHash: computeDeliverableHash(f.ws) },
        { verdict: "pass", reviewer: "reviewer", at: second.createdAt, deliverableHash: computeDeliverableHash(f.ws) },
      ]);
      expect(deployed.result.ok).toBe(true);
      expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toBe("<h1>Hello, world</h1>");

      // A revoked reviewer no longer provides valid decisions.
      f.board.contracts.revoke({ v: 2, project: "proj-adapter", org: "org1", role: "reviewer", by: "host" });
      rmSync(f.siteDir, { recursive: true, force: true });
      const revoked = await f.run({ provider });
      expect(revoked.ctx.reviews).toBeUndefined();
      expect(revoked.result.code).toBe("REVIEW_PENDING");
      expect(existsSync(f.siteDir)).toBe(false);

      // A newly appointed reviewer can reject; two rejections terminate deployment.
      f.board.register({ agent: "reviewer2", read: ["reports", "review"], publish: ["review"] });
      f.board.contracts.appoint({ v: 2, project: "proj-adapter", org: "org1", role: "reviewer", agent: "reviewer2", by: "host" });
      f.post("打回", {}, "reviewer2");
      const explicit = await f.run({ provider: createBoardDeliverableReviewsProvider({ reviewers: ["reviewer2"] }) });
      expect(explicit.ctx.reviews?.map((r) => [r.reviewer, r.verdict])).toEqual([["reviewer2", "reject"]]);
      expect(explicit.result.code).toBe("REVIEW_REJECTED");

      f.post("reject", {}, "reviewer2");
      const terminated = await f.run({ provider });
      expect(terminated.ctx.reviews?.map((r) => r.verdict)).toEqual(["reject", "reject"]);
      expect(terminated.result.code).toBe("REVIEW_TERMINATED");
      expect(existsSync(f.siteDir)).toBe(false);
    });
  });

  const assertVisibleBlock = (
    f: { board: Board; siteDir: string },
    code: string,
  ) => {
    expect(existsSync(f.siteDir)).toBe(false);
    expect(
      f.board.history().some(
        (fact) => fact.topic === "reports" && fact.type === "blocked" && fact.summary.includes("[" + code + "]"),
      ),
    ).toBe(true);
    expect(
      f.board.audit().some(
        (entry) =>
          entry.action === "runtime.deliverable_review_blocked" &&
          String(entry.detail).includes(code),
      ),
    ).toBe(true);
  };

  test("21. review callback structure validation rejects non-arrays and invalid entries", async () => {
    const invalid: unknown[] = [
      null,
      "pass",
      { verdict: "pass", reviewer: "reviewer", at: 1 },
      [null],
      ["pass"],
      [{ verdict: "approved", reviewer: "reviewer", at: 1 }],
      [{ verdict: "unknown", reviewer: "reviewer", at: 1 }],
      [{ reviewer: "reviewer", at: 1 }],
      [{ verdict: "pass", reviewer: "", at: 1 }],
      [{ verdict: "pass", reviewer: "   ", at: 1 }],
      [{ verdict: "pass", reviewer: 3, at: 1 }],
      [{ verdict: "pass", at: 1 }],
      [{ verdict: "pass", reviewer: "reviewer", at: Number.NaN }],
      [{ verdict: "pass", reviewer: "reviewer", at: Number.POSITIVE_INFINITY }],
      [{ verdict: "pass", reviewer: "reviewer", at: "1" }],
      [{ verdict: "pass", reviewer: "reviewer" }],
      new Array(1),
    ];
    await withAdapter(async (f) => {
      for (const value of invalid) {
        const previousAudits = f.board.audit().filter((e) => e.action === "runtime.deliverable_review_blocked").length;
        const { result } = await f.run({
          raw: true,
          provider: () => value as DeliverableReview[],
        });
        expect(result.ok).toBe(false);
        expect(result.code).toBe("REVIEW_INVALID");
        assertVisibleBlock(f, "REVIEW_INVALID");
        expect(f.board.audit().filter((e) => e.action === "runtime.deliverable_review_blocked").length)
          .toBe(previousAudits + 1);
      }
      const mixed = await f.run({
        raw: true,
        provider: () => [
          { ...pass(1), deliverableHash: computeDeliverableHash(f.ws) },
          { verdict: "invalid", reviewer: "reviewer", at: 2 } as unknown as DeliverableReview,
        ],
      });
      expect(mixed.result.code).toBe("REVIEW_INVALID");
      expect(existsSync(f.siteDir)).toBe(false);
    });
  });

  test("22. review callback sync and async errors are audited, blocked, and still reach the handler", async () => {
    const providers: DeliverableReviewsProvider[] = [
      () => {
        throw Error("callback failed");
      },
      async () => {
        throw Error("async callback failed");
      },
    ];
    for (const provider of providers) {
      await withAdapter(async (f) => {
        let called = 0;
        const wrapped: DeliverableReviewsProvider = (ctx) => {
          called++;
          return provider(ctx);
        };
        const { ctx, result } = await f.run({ raw: true, provider: wrapped });
        expect(called).toBe(1);
        expect(result.ok).toBe(false);
        expect(result.code).toBe("REVIEW_CALLBACK_ERROR");
        expect(getDeliverableReviewFailure(ctx)?.code).toBe("REVIEW_CALLBACK_ERROR");
        assertVisibleBlock(f, "REVIEW_CALLBACK_ERROR");

        let customCalls = 0;
        await f.run({
          raw: true,
          provider,
          customHandler: (customCtx) => {
            customCalls++;
            expect(getDeliverableReviewFailure(customCtx)?.code).toBe("REVIEW_CALLBACK_ERROR");
            expect(customCtx.reviews).toBeUndefined();
          },
        });
        expect(customCalls).toBe(1);
      });
    }
  });

  test("23. review callback timeout is configurable and blocks late approval", async () => {
    expect(DEFAULT_DELIVERABLE_REVIEWS_TIMEOUT_MS).toBe(5000);
    await withAdapter(async (f) => {
      let release: ((reviews: DeliverableReview[]) => void) | undefined;
      const started = Date.now();
      const timed = await f.run({
        raw: true,
        timeoutMs: 30,
        provider: () => new Promise<DeliverableReview[]>((resolveReviews) => {
          release = resolveReviews;
        }),
      });
      expect(Date.now() - started).toBeLessThan(3000);
      expect(timed.result.ok).toBe(false);
      expect(timed.result.code).toBe("REVIEW_TIMEOUT");
      expect(timed.result.reason).toContain("30 ms");
      assertVisibleBlock(f, "REVIEW_TIMEOUT");

      release!([{ ...pass(1), deliverableHash: computeDeliverableHash(f.ws) }]);
      await Bun.sleep(20);
      expect(existsSync(f.siteDir)).toBe(false);
      expect(timed.ctx.reviews).toBeUndefined();

      const quick = await f.run({
        timeoutMs: 1000,
        provider: async () => {
          await Bun.sleep(40);
          return [pass(1)];
        },
      });
      expect(quick.result.ok).toBe(true);

      // The timeout is accepted by the runtime config loader.
      f.loadDeploy();
      const configPath = join(f.dir, "runtime.json");
      const raw = JSON.parse(readFileSync(configPath, "utf8"));
      expect(normalizeRuntimeConfig({ ...raw, review: { timeoutMs: 250 } }, f.dir)
        .review?.timeoutMs).toBe(250);
      for (const bad of [0, -1, 1.5, "100", 2_147_483_648]) {
        expect(() => normalizeRuntimeConfig({ ...raw, review: { timeoutMs: bad } }, f.dir))
          .toThrow();
      }

      rmSync(f.siteDir, { recursive: true, force: true });
      const invalidTimeout = await f.run({ timeoutMs: 0, provider: () => [pass(1)] });
      expect(invalidTimeout.result.code).toBe("REVIEW_TIMEOUT");
      expect(existsSync(f.siteDir)).toBe(false);
    });
  });

  test("24. missing reviews are audited and posted as blocked, including when no provider is supplied", async () => {
    for (const provider of [undefined, () => undefined, () => []] as (DeliverableReviewsProvider | undefined)[]) {
      await withAdapter(async (f) => {
        let handlerCalls = 0;
        const options = {
          raw: true,
          ...(provider ? { provider } : {}),
        };
        const { result } = await f.run(options);
        expect(result.code).toBe("REVIEW_PENDING");
        assertVisibleBlock(f, "REVIEW_PENDING");
        await f.run({ ...options, customHandler: () => { handlerCalls++; } });
        expect(handlerCalls).toBe(1);
      });
    }
  });

  test("25. reviews are bound to the deliverable content hash; stale and unversioned board reviews do not deploy", async () => {
    await withAdapter(async (f) => {
      const provider = createBoardDeliverableReviewsProvider();
      const oldHash = computeDeliverableHash(f.ws);

      f.post("pass", { deliverableHash: undefined });
      const unversioned = await f.run({ raw: true, provider });
      expect(unversioned.result.code).toBe("REVIEW_STALE");
      assertVisibleBlock(f, "REVIEW_STALE");

      f.post("pass", { deliverableHash: oldHash });
      writeFileSync(join(f.ws, "index.html"), "<h1>Hello, changed world</h1>");
      const newHash = computeDeliverableHash(f.ws);
      expect(newHash).not.toBe(oldHash);

      const stale = await f.run({ raw: true, provider });
      expect(stale.result.ok).toBe(false);
      expect(stale.result.code).toBe("REVIEW_STALE");
      expect(stale.result.preflight?.deliverableHash).toBe(newHash);
      expect(stale.result.preflight?.deliverableHash).toBe(hashDeliverableFiles(stale.result.preflight!.files));
      expect(
        f.board.history().some(
          (fact) => fact.type === "preflight" && fact.summary.includes(newHash),
        ),
      ).toBe(true);
      assertVisibleBlock(f, "REVIEW_STALE");

      const directStale = await f.run({
        raw: true,
        provider: () => [{ ...pass(1), deliverableHash: oldHash }],
      });
      expect(directStale.result.code).toBe("REVIEW_STALE");
      expect(existsSync(f.siteDir)).toBe(false);

      // Content changed after the callback returned is also rejected.
      const changedDuringCallback = await f.run({
        raw: true,
        deploy: {
          dir: f.siteDir,
          allowedFiles: ["index.html", "extra.css"],
          maxBytes: MAX_DELIVERABLE_FILE_BYTES,
        },
        provider: () => {
          writeFileSync(join(f.ws, "extra.css"), "body{}");
          return [{ ...pass(1), deliverableHash: newHash }];
        },
      });
      expect(changedDuringCallback.result.code).toBe("REVIEW_STALE");
      expect(existsSync(f.siteDir)).toBe(false);

      const allowedFiles = ["index.html", "extra.css"];
      f.post("pass", { deliverableHash: computeDeliverableHash(f.ws, allowedFiles) });
      const current = await f.run({
        raw: true,
        provider,
        deploy: { dir: f.siteDir, allowedFiles, maxBytes: MAX_DELIVERABLE_FILE_BYTES },
      });
      expect(current.result.ok).toBe(true);
      expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toBe("<h1>Hello, changed world</h1>");
    });
  });

  test("26. deployment rejects invalid maxTotalBytes from programmatic configuration", async () => {
    await withAdapter(async (f) => {
      const invalid: unknown[] = [0, -1, 1.5, 16 * 1024 * 1024 + 1, Number.NaN, Number.POSITIVE_INFINITY, null, "1048576"];
      for (const value of invalid) {
        const deploy = {
          dir: f.siteDir,
          allowedFiles: ["index.html"],
          maxBytes: 1024,
          maxTotalBytes: value,
        } as unknown as RuntimeDeployConfig;
        const { result } = await f.run({ provider: () => [pass(1)], deploy });
        expect(result.ok).toBe(false);
        expect(result.code).toBe("INVALID_MAX_TOTAL_BYTES");
        expect(existsSync(f.siteDir)).toBe(false);
        expect(
          f.board.history().some(
            (fact) => fact.type === "blocked" && fact.summary.includes("[INVALID_MAX_TOTAL_BYTES]"),
          ),
        ).toBe(true);
      }

      const max = await f.run({
        provider: () => [pass(1)],
        deploy: {
          dir: f.siteDir,
          allowedFiles: ["index.html"],
          maxBytes: MAX_DELIVERABLE_FILE_BYTES,
          maxTotalBytes: 16 * 1024 * 1024,
        },
      });
      expect(max.result.ok).toBe(true);
    });
  });

  test("27. configuration and deployment reject a per-file limit greater than the total limit", async () => {
    await withAdapter(async (f) => {
      f.loadDeploy();
      const raw = JSON.parse(readFileSync(join(f.dir, "runtime.json"), "utf8"));
      const invalid = {
        ...raw,
        deploy: { ...raw.deploy, maxBytes: 2048, maxTotalBytes: 1024 },
      };
      expect(() => normalizeRuntimeConfig(invalid, f.dir)).toThrow("deploy.maxBytes must not exceed deploy.maxTotalBytes");
      const configPath = join(f.dir, "invalid-runtime.json");
      writeFileSync(configPath, JSON.stringify(invalid), { mode: 0o600 });
      expect(() => loadRuntimeConfig(configPath)).toThrow("deploy.maxBytes must not exceed deploy.maxTotalBytes");
      expect(() =>
        normalizeRuntimeConfig(
          { ...raw, deploy: { dir: f.siteDir, allowedFiles: ["index.html"], maxBytes: 1024 * 1024 + 1 } },
          f.dir,
        ),
      ).toThrow("deploy.maxBytes must not exceed deploy.maxTotalBytes");

      const equal = normalizeRuntimeConfig(
        { ...raw, deploy: { ...raw.deploy, maxBytes: 1024, maxTotalBytes: 1024 } },
        f.dir,
      );
      expect(equal.deploy?.maxBytes).toBe(1024);

      const deploy: RuntimeDeployConfig = {
        dir: f.siteDir,
        allowedFiles: ["index.html"],
        maxBytes: 2048,
        maxTotalBytes: 1024,
      };
      const { result } = await f.run({ provider: () => [pass(1)], deploy });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("FILE_LIMIT_EXCEEDS_TOTAL");
      expect(existsSync(f.siteDir)).toBe(false);

      const makeHost = (value: RuntimeDeployConfig) =>
        new ExecHost({
          dbPath: join(f.dir, "board.sqlite"),
          project: "proj-adapter",
          host: "host",
          actorRoot: join(f.dir, "actors"),
          runtimeConfig: { ...equal, deploy: value },
        });
      expect(() => makeHost(deploy)).toThrow("deploy.maxBytes must not exceed deploy.maxTotalBytes");
      expect(() => makeHost({ ...deploy, maxBytes: 100, maxTotalBytes: 0 }))
        .toThrow("deploy.maxTotalBytes must be a positive integer");

      const accepted = await f.run({ provider: () => [pass(1)], deploy: equal.deploy! });
      expect(accepted.result.ok).toBe(true);
    });
  });


  const loadReviewFixture = (
    f: { dir: string; loadDeploy: () => RuntimeDeployConfig },
    review?: Record<string, unknown>,
  ): RuntimeConfig => {
    f.loadDeploy();
    const file = join(f.dir, "runtime.json");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    delete raw.review;
    if (review !== undefined) raw.review = review;
    writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });
    return loadRuntimeConfig(file);
  };
  const fixtureProvider = (config: RuntimeConfig): DeliverableReviewsProvider =>
    config.review?.reviewers !== undefined
      ? createBoardDeliverableReviewsProvider({ reviewers: config.review.reviewers })
      : createBoardDeliverableReviewsProvider();

  test("43. configured review.reviewers replaces appointments and deploys only for listed reviewers", async () => {
    await withAdapter(async (f) => {
      const config = loadReviewFixture(f, { timeoutMs: 1000, reviewers: ["outsider", "outsider", "maker"] });
      expect(config.review).toEqual({ timeoutMs: 1000, reviewers: ["outsider", "maker"] });
      const provider = fixtureProvider(config);
      const run = () => f.run({ provider, raw: true });

      // The appointed reviewer is outside the configured list.
      f.post("pass", {}, "reviewer");
      f.post("pass", { reviewer: "outsider" }, "reviewer");
      const ignored = await run();
      expect(ignored.ctx.reviews).toBeUndefined();
      expect(ignored.result.ok).toBe(false);
      expect(ignored.result.code).toBe("REVIEW_PENDING");
      expect(existsSync(f.siteDir)).toBe(false);

      // A listed reviewer works even when the organization has no reviewer appointment.
      f.board.contracts.revoke({ v: 2, project: "proj-adapter", org: "org1", role: "reviewer", by: "host" });
      f.post("pass", {}, "outsider");
      const approved = await run();
      expect(approved.ctx.reviews?.map((r) => r.reviewer)).toEqual(["outsider"]);
      expect(approved.result.ok).toBe(true);
      expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toBe("<h1>Hello, world</h1>");
    });
  });

  test("44. omitted review.reviewers keeps trusting only the current reviewer appointment", async () => {
    for (const review of [undefined, {}, { timeoutMs: 1000 }]) {
      await withAdapter(async (f) => {
        const config = loadReviewFixture(f, review);
        expect(config.review).toEqual(review);
        const provider = fixtureProvider(config);
        f.post("pass", {}, "outsider");
        const ignored = await f.run({ provider, raw: true });
        expect(ignored.result.code).toBe("REVIEW_PENDING");
        expect(existsSync(f.siteDir)).toBe(false);

        f.post("pass", {}, "reviewer");
        expect((await f.run({ provider, raw: true })).result.ok).toBe(true);

        rmSync(f.siteDir, { recursive: true, force: true });
        f.board.contracts.revoke({ v: 2, project: "proj-adapter", org: "org1", role: "reviewer", by: "host" });
        const revoked = await f.run({ provider, raw: true });
        expect(revoked.ctx.reviews).toBeUndefined();
        expect(revoked.result.code).toBe("REVIEW_PENDING");
        expect(existsSync(f.siteDir)).toBe(false);
      });
    }
  });

  test("45. configured reviewers cannot approve a mismatched or missing deliverable hash", async () => {
    await withAdapter(async (f) => {
      const provider = fixtureProvider(loadReviewFixture(f, { reviewers: ["outsider"] }));
      f.post("pass", { deliverableHash: "0".repeat(64) }, "outsider");
      f.post("pass", { deliverableHash: null }, "outsider");
      const stale = await f.run({ provider, raw: true });
      expect(stale.result.ok).toBe(false);
      expect(stale.result.code).toBe("REVIEW_STALE");
      expect(existsSync(f.siteDir)).toBe(false);

      f.post("pass", {}, "outsider");
      writeFileSync(join(f.ws, "index.html"), "<h1>Changed after review</h1>");
      const changed = await f.run({ provider, raw: true });
      expect(changed.result.ok).toBe(false);
      expect(changed.result.code).toBe("REVIEW_STALE");
      expect(existsSync(f.siteDir)).toBe(false);

      f.post("pass", {}, "outsider");
      expect((await f.run({ provider, raw: true })).result.ok).toBe(true);
    });
  });

  test("46. empty or invalid review.reviewers fail configuration loading and host startup", async () => {
    await withAdapter(async (f) => {
      const config = loadReviewFixture(f);
      const file = join(f.dir, "runtime.json");
      const raw = JSON.parse(readFileSync(file, "utf8"));
      const makeHost = (runtimeConfig: RuntimeConfig) =>
        new ExecHost({
          dbPath: join(f.dir, "board.sqlite"),
          project: "proj-adapter",
          host: "host",
          actorRoot: join(f.dir, "actors"),
          runtimeConfig,
        });

      const emptyMessage = "review.reviewers: must not be empty";
      writeFileSync(file, JSON.stringify({ ...raw, review: { reviewers: [] } }), { mode: 0o600 });
      expect(() => loadRuntimeConfig(file)).toThrow(emptyMessage);
      expect(() => normalizeRuntimeConfig({ ...raw, review: { reviewers: [] } }, f.dir)).toThrow(emptyMessage);
      expect(() => makeHost({ ...config, review: { reviewers: [] } })).toThrow(emptyMessage);

      const invalid: unknown[] = [
        null, "reviewer", {}, 1, [""], [" "], [" reviewer"], ["reviewer "],
        ["two reviewers"], [1], [null], ["*"], ["a".repeat(161)],
      ];
      for (const reviewers of invalid) {
        writeFileSync(file, JSON.stringify({ ...raw, review: { reviewers } }), { mode: 0o600 });
        expect(() => loadRuntimeConfig(file)).toThrow("invalid runtime config review.reviewers");
        expect(() =>
          makeHost({ ...config, review: { reviewers } } as RuntimeConfig),
        ).toThrow("invalid runtime config review.reviewers");
      }

      const secretLike = "ghp_" + "dummy";
      writeFileSync(file, JSON.stringify({ ...raw, review: { reviewers: [secretLike] } }), { mode: 0o600 });
      expect(() => loadRuntimeConfig(file)).toThrow("must not contain secret-like value in field: runtimeConfig.review.reviewers[0]");
      expect(() => makeHost({ ...config, review: { reviewers: [secretLike] } })).toThrow("must not contain secret-like value");
      writeFileSync(file, JSON.stringify({ ...raw, review: { reviewers: ["outsider"], password: "x" } }), { mode: 0o600 });
      expect(() => loadRuntimeConfig(file)).toThrow("must not contain secret field");
    });
  });

  test("47. a maker listed in review.reviewers still cannot review its own deliverable", async () => {
    await withAdapter(async (f) => {
      const provider = fixtureProvider(loadReviewFixture(f, { reviewers: ["maker", "outsider"] }));
      f.post("pass", {}, "maker");
      f.post("pass", { reviewer: "outsider" }, "maker");
      const self = await f.run({ provider, raw: true });
      expect(self.ctx.reviews).toBeUndefined();
      expect(self.result.ok).toBe(false);
      expect(self.result.code).toBe("REVIEW_PENDING");
      expect(existsSync(f.siteDir)).toBe(false);

      f.post("pass", {}, "outsider");
      const other = await f.run({ provider, raw: true });
      expect(other.ctx.reviews?.map((r) => r.reviewer)).toEqual(["outsider"]);
      expect(other.result.ok).toBe(true);
    });
  });

});

describe("G4 entry: mvp/exec-host.ts CLI review provider wiring", () => {
  test("20. real exec-host CLI blocks deployment without Reviewer pass and deploys with a board Reviewer pass", async () => {
    const parent = resolve(import.meta.dir, "../.data");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(parent, "nb-g4-cli-"));
    chmodSync(dir, 0o700);
    const project = "proj-cli";
    const dbPath = join(dir, "board.sqlite");
    const siteDir = join(dir, "sites", "hello-world");
    const standin = startModelStandin();
    let board: Board | undefined;
    let child: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined;
    let output = "";
    let readers: Promise<void>[] = [];

    const collect = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) output += decoder.decode(chunk, { stream: true });
    };
    const stopCli = async () => {
      if (!child) return;
      const p = child;
      child = undefined;
      if (p.exitCode === null) p.kill("SIGTERM");
      const timer = setTimeout(() => {
        if (p.exitCode === null) p.kill("SIGKILL");
      }, 3000);
      await p.exited;
      clearTimeout(timer);
      await Promise.all(readers);
      readers = [];
    };

    try {
      new Board(dbPath, project).close();
      Board.migrate(dbPath, { to: 11 });
      board = new Board(dbPath, project);
      const b = board;
      b.register({ agent: "host", read: ["room", "reports", "alerts"], publish: ["room", "reports", "alerts"] });
      b.register({ agent: "maker", read: ["room", "reports"], publish: ["room", "reports"] });
      b.register({ agent: "reviewer", read: ["reports", "review"], publish: ["review"] });
      b.contracts.createOrganization({
        v: 2, project, org: "org1", by: "host",
        roles: { maker: ["submit"], reviewer: ["accept"] },
      });
      b.contracts.appoint({ v: 2, project, org: "org1", role: "maker", agent: "maker", by: "host" });
      b.contracts.appoint({ v: 2, project, org: "org1", role: "reviewer", agent: "reviewer", by: "host" });

      const settingsDir = join(dir, "settings");
      writeStandinSettings(settingsDir, standin);
      const policyFile = join(dir, "policy.json");
      writeStandinPolicy(policyFile, standin);
      const configFile = join(dir, "runtime.json");
      writeFileSync(configFile, JSON.stringify({
        org: "org1",
        neoSource,
        settingsDir,
        policyFile,
        workspaceRoot: join(dir, "workspaces"),
        roles: {
          maker: {
            systemPrompt: "maker",
            subscriptions: [{ topic: "room", type: "task" }],
            toolTier: "workspace",
            mode: "resident",
          },
        },
        deploy: { dir: siteDir, allowedFiles: ["index.html"], maxBytes: MAX_DELIVERABLE_FILE_BYTES },
        limits: { scanIntervalMs: 100 },
      }), { mode: 0o600 });

      const recordFile = join(dir, "entry-records.jsonl");
      const preload = join(dir, "preload.ts");
      // Preserve CLI deployment hooks and create the CLI's sandboxed actor; control only test turns.
      writeFileSync(preload, [
        'import { mock } from "bun:test";',
        'import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const hostPath = ' + JSON.stringify(resolve(import.meta.dir, "../src/exec-host.ts")) + ';',
        'const mod = await import(hostPath);',
        'const actorModule = await import(' + JSON.stringify(resolve(import.meta.dir, "../src/neo/actor.ts")) + ');',
        'const record = (value: unknown) => appendFileSync(' + JSON.stringify(recordFile) + ', JSON.stringify(value) + String.fromCharCode(10));',
        'const Original = mod.ExecHost;',
        'class TestHost extends Original {',
        '  constructor(options: any) {',
        '    record({ event: "constructed", provider: typeof options.getDeliverableReviews, cliOnDeliverable: typeof options.onDeliverable, cliActorFactory: typeof options.actorFactory });',
        '    const provider = options.getDeliverableReviews;',
        '    super({',
        '      ...options,',
        '      scanMs: 50,',
        '      getDeliverableReviews: provider ? async (ctx: any) => {',
        '        const reviews = await provider(ctx);',
        '        record({ event: "reviews", reviews: reviews ?? null });',
        '        return reviews;',
        '      } : undefined,',
        '      actorFactory: (ctx: any) => {',
        '        if (typeof options.actorFactory !== "function") throw Error("CLI did not inject a sandboxed actorFactory");',
        '        const actual = options.actorFactory(ctx);',
        '        record({ event: "actor", sandboxed: actual instanceof actorModule.NeoActor });',
        '        return {',
        '        async send() {',
        '          writeFileSync(join(ctx.workspaceDir, "index.html"), "<h1>Hello, world</h1>");',
        '          const permit = ' + JSON.stringify(join(dir, "permit")) + ';',
        '          while (!existsSync(permit)) await Bun.sleep(20);',
        '          rmSync(permit);',
        '          return "done";',
        '        },',
        '        close() { return actual.close(); },',
        '        };',
        '      },',
        '    });',
        '  }',
        '}',
        'mock.module(hostPath, () => ({ ...mod, ExecHost: TestHost }));',
      ].join(String.fromCharCode(10)));

      const startCli = () => {
        const p = Bun.spawn([
          process.execPath,
          "--preload", preload,
          resolve(import.meta.dir, "../exec-host.ts"),
          "serve",
          "--db", dbPath,
          "--project", project,
          "--host", "host",
          "--mode", "resident",
          "--actor-root", join(dir, "actors"),
          "--runtime-config", configFile,
        ], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        child = p;
        readers = [collect(p.stdout), collect(p.stderr)];
      };
      const waitFor = async (condition: () => boolean) => {
        const deadline = Date.now() + 12_000;
        while (!condition()) {
          if (!child || child.exitCode !== null || Date.now() > deadline) {
            throw Error("CLI did not reach expected state. Output:\n" + output + "\nBoard:\n" + JSON.stringify(b.history()));
          }
          await Bun.sleep(50);
        }
      };
      const records = (): any[] => existsSync(recordFile)
        ? readFileSync(recordFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
        : [];
      const reports = (type: string) => b.history().filter((f) => f.topic === "reports" && f.type === type);
      const publishTask = (key: string) =>
        b.publish("host", { topic: "room", type: "task", summary: "make page " + key }, key);
      const postReview = (task: Fact, verdict: string, key: string) =>
        b.publish("reviewer", {
          topic: DELIVERABLE_REVIEW_TOPIC,
          type: DELIVERABLE_REVIEW_TYPE,
          summary: JSON.stringify({
            taskId: task.id,
            agent: "maker",
            verdict,
            deliverableHash: computeDeliverableHash(join(dir, "workspaces", "maker")),
          }),
        }, key);
      const completed = (n: number) => reports("result").length >= n;

      startCli();
      await waitFor(() => output.includes('"event":"started"'));

      const deliverTask = (key: string, verdict?: string) => {
        const task = publishTask(key);
        if (verdict) postReview(task, verdict, "review-" + key);
        writeFileSync(join(dir, "permit"), key);
        return task;
      };

      // No review on the board.
      deliverTask("task-none");
      await waitFor(() => completed(1));
      expect(records()[0]?.event).toBe("constructed");
      expect(records()[0]?.provider).toBe("function");
      expect(records()[0]?.cliOnDeliverable).toBe("function");
      expect(records()[0]?.cliActorFactory).toBe("function");
      expect(records().some((r) => r.event === "actor" && r.sandboxed)).toBe(true);
      expect(records().some((r) => r.event === "reviews" && r.reviews === null)).toBe(true);
      expect(reports("blocked").some((f) => f.summary.includes("REVIEW_PENDING"))).toBe(true);
      expect(existsSync(siteDir)).toBe(false);

      // Reviewer rejects.
      deliverTask("task-reject", "reject");
      await waitFor(() => completed(2));
      expect(reports("blocked").some((f) => f.summary.includes("REVIEW_REJECTED"))).toBe(true);
      expect(existsSync(siteDir)).toBe(false);
      expect(reports("deliverable")).toHaveLength(0);

      // Reviewer passes.
      const approvedTask = publishTask("task-pass");
      const approval = postReview(approvedTask, "pass", "review-pass");
      writeFileSync(join(dir, "permit"), "task-pass");
      await waitFor(() => completed(3));
      expect(reports("deliverable")).toHaveLength(1);
      expect(readFileSync(join(siteDir, "index.html"), "utf8")).toBe("<h1>Hello, world</h1>");
      expect(records().some((r) =>
        r.event === "reviews" &&
        JSON.stringify(r.reviews) === JSON.stringify([{
                verdict: "pass",
                reviewer: "reviewer",
                at: approval.createdAt,
                deliverableHash: computeDeliverableHash(join(dir, "workspaces", "maker")),
              }]),
      )).toBe(true);
    } finally {
      await stopCli();
      board?.close();
      standin.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("48. real exec-host CLI forwards runtime review.reviewers and refuses to start with an empty list", async () => {
    const parent = resolve(import.meta.dir, "../.data");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(parent, "nb-g4-cli-"));
    chmodSync(dir, 0o700);
    const project = "proj-cli";
    const dbPath = join(dir, "board.sqlite");
    const siteDir = join(dir, "sites", "hello-world");
    const standin = startModelStandin();
    let board: Board | undefined;
    let child: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined;
    let output = "";
    let readers: Promise<void>[] = [];

    const collect = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) output += decoder.decode(chunk, { stream: true });
    };
    const stopCli = async () => {
      if (!child) return;
      const p = child;
      child = undefined;
      if (p.exitCode === null) p.kill("SIGTERM");
      const timer = setTimeout(() => {
        if (p.exitCode === null) p.kill("SIGKILL");
      }, 3000);
      await p.exited;
      clearTimeout(timer);
      await Promise.all(readers);
      readers = [];
    };

    try {
      new Board(dbPath, project).close();
      Board.migrate(dbPath, { to: 11 });
      board = new Board(dbPath, project);
      const b = board;
      b.register({ agent: "host", read: ["room", "reports", "alerts"], publish: ["room", "reports", "alerts"] });
      b.register({ agent: "maker", read: ["room", "reports"], publish: ["room", "reports", "review"] });
      b.register({ agent: "reviewer", read: ["reports", "review"], publish: ["review"] });
      b.contracts.createOrganization({
        v: 2, project, org: "org1", by: "host",
        roles: { maker: ["submit"], reviewer: ["accept"] },
      });
      b.contracts.appoint({ v: 2, project, org: "org1", role: "maker", agent: "maker", by: "host" });
      b.register({ agent: "outsider", read: ["reports", "review"], publish: ["review"] });
      b.contracts.appoint({ v: 2, project, org: "org1", role: "reviewer", agent: "reviewer", by: "host" });

      const settingsDir = join(dir, "settings");
      writeStandinSettings(settingsDir, standin);
      const policyFile = join(dir, "policy.json");
      writeStandinPolicy(policyFile, standin);
      const configFile = join(dir, "runtime.json");
      writeFileSync(configFile, JSON.stringify({
        org: "org1",
        neoSource,
        settingsDir,
        policyFile,
        workspaceRoot: join(dir, "workspaces"),
        roles: {
          maker: {
            systemPrompt: "maker",
            subscriptions: [{ topic: "room", type: "task" }],
            toolTier: "workspace",
            mode: "resident",
          },
        },
        deploy: { dir: siteDir, allowedFiles: ["index.html"], maxBytes: MAX_DELIVERABLE_FILE_BYTES },
        review: { timeoutMs: 5000, reviewers: [] },
        limits: { scanIntervalMs: 100 },
      }), { mode: 0o600 });

      const recordFile = join(dir, "entry-records.jsonl");
      const preload = join(dir, "preload.ts");
      // Preserve CLI deployment hooks and create the CLI's sandboxed actor; control only test turns.
      writeFileSync(preload, [
        'import { mock } from "bun:test";',
        'import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const hostPath = ' + JSON.stringify(resolve(import.meta.dir, "../src/exec-host.ts")) + ';',
        'const mod = await import(hostPath);',
        'const actorModule = await import(' + JSON.stringify(resolve(import.meta.dir, "../src/neo/actor.ts")) + ');',
        'const record = (value: unknown) => appendFileSync(' + JSON.stringify(recordFile) + ', JSON.stringify(value) + String.fromCharCode(10));',
        'const Original = mod.ExecHost;',
        'class TestHost extends Original {',
        '  constructor(options: any) {',
        '    record({ event: "constructed", provider: typeof options.getDeliverableReviews, cliOnDeliverable: typeof options.onDeliverable, cliActorFactory: typeof options.actorFactory });',
        '    const provider = options.getDeliverableReviews;',
        '    super({',
        '      ...options,',
        '      scanMs: 50,',
        '      getDeliverableReviews: provider ? async (ctx: any) => {',
        '        const reviews = await provider(ctx);',
        '        record({ event: "reviews", reviews: reviews ?? null });',
        '        return reviews;',
        '      } : undefined,',
        '      actorFactory: (ctx: any) => {',
        '        if (typeof options.actorFactory !== "function") throw Error("CLI did not inject a sandboxed actorFactory");',
        '        const actual = options.actorFactory(ctx);',
        '        record({ event: "actor", sandboxed: actual instanceof actorModule.NeoActor });',
        '        return {',
        '        async send() {',
        '          writeFileSync(join(ctx.workspaceDir, "index.html"), "<h1>Hello, world</h1>");',
        '          const permit = ' + JSON.stringify(join(dir, "permit")) + ';',
        '          while (!existsSync(permit)) await Bun.sleep(20);',
        '          rmSync(permit);',
        '          return "done";',
        '        },',
        '        close() { return actual.close(); },',
        '        };',
        '      },',
        '    });',
        '  }',
        '}',
        'mock.module(hostPath, () => ({ ...mod, ExecHost: TestHost }));',
      ].join(String.fromCharCode(10)));

      const startCli = () => {
        const p = Bun.spawn([
          process.execPath,
          "--preload", preload,
          resolve(import.meta.dir, "../exec-host.ts"),
          "serve",
          "--db", dbPath,
          "--project", project,
          "--host", "host",
          "--mode", "resident",
          "--actor-root", join(dir, "actors"),
          "--runtime-config", configFile,
        ], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        child = p;
        readers = [collect(p.stdout), collect(p.stderr)];
      };
      const waitFor = async (condition: () => boolean) => {
        const deadline = Date.now() + 12_000;
        while (!condition()) {
          if (!child || child.exitCode !== null || Date.now() > deadline) {
            throw Error("CLI did not reach expected state. Output:\n" + output + "\nBoard:\n" + JSON.stringify(b.history()));
          }
          await Bun.sleep(50);
        }
      };
      const records = (): any[] => existsSync(recordFile)
        ? readFileSync(recordFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
        : [];
      const reports = (type: string) => b.history().filter((f) => f.topic === "reports" && f.type === type);
      const publishTask = (key: string) =>
        b.publish("host", { topic: "room", type: "task", summary: "make page " + key }, key);
      const completed = (n: number) => reports("result").length >= n;

      // An empty list refuses startup before the host is constructed.
      startCli();
      const refused: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> = child!;
      const refusedCode = await Promise.race([
        refused.exited,
        Bun.sleep(8000).then(() => "timeout" as const),
      ]);
      expect(refusedCode).toBe(1);
      await stopCli();
      expect(output).toContain("review.reviewers: must not be empty");
      expect(output).not.toContain('"event":"started"');
      expect(records()).toHaveLength(0);

      const config = JSON.parse(readFileSync(configFile, "utf8"));
      const reviewTask = (key: string, author: string, hashOverride?: string) => {
        const task = publishTask(key);
        b.publish(author, {
          topic: DELIVERABLE_REVIEW_TOPIC,
          type: DELIVERABLE_REVIEW_TYPE,
          summary: JSON.stringify({
            taskId: task.id,
            agent: "maker",
            verdict: "pass",
            deliverableHash: hashOverride ?? computeHashForCli(),
          }),
        }, "review-" + key);
        writeFileSync(join(dir, "permit"), key);
        return task;
      };
      const computeHashForCli = () => {
        const probe = join(dir, "expected");
        mkdirSync(probe, { recursive: true, mode: 0o700 });
        writeFileSync(join(probe, "index.html"), "<h1>Hello, world</h1>");
        return computeDeliverableHash(probe);
      };
      const reviewsForLast = () => records().filter((r) => r.event === "reviews").at(-1)?.reviews;

      config.review.reviewers = ["outsider", "maker", "outsider"];
      writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
      output = "";
      startCli();
      await waitFor(() => output.includes('"event":"started"'));

      // The appointed reviewer is not listed.
      reviewTask("appointed", "reviewer");
      await waitFor(() => completed(1));
      expect(reviewsForLast()).toBeNull();
      expect(existsSync(siteDir)).toBe(false);

      // The listed maker cannot approve its own work.
      reviewTask("self", "maker");
      await waitFor(() => completed(2));
      expect(reviewsForLast()).toBeNull();
      expect(existsSync(siteDir)).toBe(false);

      // A listed reviewer must still approve the current content hash.
      reviewTask("stale", "outsider", "0".repeat(64));
      await waitFor(() => completed(3));
      expect(reports("blocked").some((f) => f.summary.includes("REVIEW_STALE"))).toBe(true);
      expect(existsSync(siteDir)).toBe(false);

      b.contracts.revoke({ v: 2, project, org: "org1", role: "reviewer", by: "host" });
      reviewTask("listed", "outsider");
      await waitFor(() => completed(4));
      expect(reports("deliverable")).toHaveLength(1);
      expect(readFileSync(join(siteDir, "index.html"), "utf8")).toBe("<h1>Hello, world</h1>");
      expect(reviewsForLast()?.map((r: DeliverableReview) => r.reviewer)).toEqual(["outsider"]);
      await stopCli();

    } finally {
      await stopCli();
      board?.close();
      standin.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});


describe("G4: TL0 decision on review errors, CLI deployment, and allowedFiles", () => {
  const role = (agent = "maker") => ({
    systemPrompt: agent,
    subscriptions: [{ topic: "room", type: agent === "maker" ? "task" : "task-" + agent }],
    toolTier: "workspace" as const,
    mode: "resident" as const,
  });

  function fixture(agents = ["maker"], allowedFiles = ["index.html", "style.css"]) {
    const parent = resolve(import.meta.dir, "../.data");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(parent, "nb-g4-decision-"));
    chmodSync(dir, 0o700);
    const project = "proj-decision";
    const dbPath = join(dir, "board.sqlite");
    new Board(dbPath, project).close();
    Board.migrate(dbPath, { to: 11 });
    const board = new Board(dbPath, project);
    board.register({ agent: "host", read: ["room", "reports", "alerts"], publish: ["room", "reports", "alerts"] });
    board.register({ agent: "reviewer", read: ["reports", "review"], publish: ["review"] });
    const roles: Record<string, string[]> = { reviewer: ["accept"] };
    for (const agent of agents) {
      board.register({ agent, read: ["room", "reports"], publish: ["room", "reports"] });
      roles[agent] = ["submit"];
    }
    board.contracts.createOrganization({ v: 2, project, org: "org1", by: "host", roles: { ...Object.fromEntries(Object.keys(roles).map((r) => [r, r === "reviewer" ? ["accept"] : ["submit"]])) } });
    board.contracts.appoint({ v: 2, project, org: "org1", role: "reviewer", agent: "reviewer", by: "host" });
    for (const agent of agents) {
      board.contracts.appoint({ v: 2, project, org: "org1", role: agent, agent, by: "host" });
    }

    const standin = startModelStandin();
    const settingsDir = makeSettingsDir(dir, Number(new URL(standin.url).port));
    const policyFile = join(dir, "policy.json");
    writeStandinPolicy(policyFile, standin);
    const siteDir = join(dir, "sites", "hello-world");
    const configFile = join(dir, "runtime.json");
    const rawConfig = {
      org: "org1",
      neoSource,
      settingsDir,
      policyFile,
      workspaceRoot: join(dir, "workspaces"),
      roles: Object.fromEntries(agents.map((a) => [a, role(a)])),
      deploy: { dir: siteDir, allowedFiles, maxBytes: MAX_DELIVERABLE_FILE_BYTES },
      limits: { scanIntervalMs: 80 },
      review: { timeoutMs: 500 },
    };
    writeFileSync(configFile, JSON.stringify(rawConfig), { mode: 0o600 });
    const config = loadRuntimeConfig(configFile);
    let seq = 0;
    const logs: Record<string, unknown>[] = [];
    const results: { agent: string; result: DeployDeliverableResult }[] = [];
    let host: ExecHost | undefined;
    let child: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined;
    let output = "";
    let readers: Promise<void>[] = [];

    const workspace = (agent = "maker") => join(dir, "workspaces", agent);
    const currentHash = (agent = "maker") => computeDeliverableHash(workspace(agent), config.deploy!.allowedFiles);
    const reports = (type: string) => board.history().filter((f) => f.topic === "reports" && f.type === type);
    const alerts = () => {
      const facts = board.history().filter((f) => f.topic === "alerts" && f.type === "urgent.review_error");
      for (const fact of facts) expect(defaultTier(fact)).toBe("critical");
      expect(board.history().some((f) => f.topic === "alerts" && f.type === "review_error")).toBe(false);
      return facts;
    };

    const waitFor = async (condition: () => boolean, timeout = 8000) => {
      const deadline = Date.now() + timeout;
      while (!condition()) {
        if (Date.now() > deadline) {
          throw Error(
            "timed out\nCLI:\n" + output +
            "\nLogs:\n" + JSON.stringify(logs) +
            "\nBoard:\n" + JSON.stringify(board.history()),
          );
        }
        await Bun.sleep(20);
      }
    };

    const startHost = (provider?: DeliverableReviewsProvider, interval = 60_000) => {
      host = new ExecHost({
        dbPath, project, host: "host", actorRoot: join(dir, "actors"), mode: "resident",
        scanMs: 30, runtimeConfig: { ...config, limits: { ...config.limits, scanIntervalMs: interval } },
        actorFactory: (ctx) => ({
          async send() {
            writeFileSync(join(ctx.workspaceDir, "index.html"), "<h1>Hello, world from " + ctx.agent + "</h1>");
            writeFileSync(join(ctx.workspaceDir, "notes.txt"), "internal notes");
            return "done";
          },
          close() {},
        }),
        onDeliverable: createDeliverableHandler({
          host: "host",
          onResult: (result, ctx) => { results.push({ agent: ctx.agent, result }); },
        }),
        ...(provider ? { getDeliverableReviews: provider } : {}),
        log: (entry) => { logs.push(entry); },
      });
      host.start();
      return host;
    };

    const task = (agent = "maker") =>
      board.publish(
        "host",
        { topic: "room", type: agent === "maker" ? "task" : "task-" + agent, summary: "make page" },
        "task-" + ++seq,
      );

    const approve = (ctxTask: Fact, agent = "maker", hash?: string) =>
      board.publish( "reviewer", {
        topic: DELIVERABLE_REVIEW_TOPIC,
        type: DELIVERABLE_REVIEW_TYPE,
        summary: JSON.stringify({
          taskId: ctxTask.id,
          agent,
          verdict: "pass",
          deliverableHash: hash ?? currentHash(agent),
        }),
      }, "approval-" + ++seq);

    const approvalFor = (ctx: Pick<DeliverableContext, "workspaceDir" | "deploy">): DeliverableReview[] => [{
      verdict: "pass",
      reviewer: "reviewer",
      at: Date.now(),
      deliverableHash: computeDeliverableHash(ctx.workspaceDir, ctx.deploy?.allowedFiles),
    }];

    const sandboxRecordFile = join(dir, "sandbox-records.jsonl");
    const startCli = (
      missing?: "review" | "deploy" | "both",
      noDeploy = false,
      sandboxTest?: { bwrap: string },
    ) => {
      if (noDeploy) {
        const { deploy: _deploy, ...rest } = rawConfig;
        writeFileSync(configFile, JSON.stringify(rest), { mode: 0o600 });
      }
      const preload = join(dir, "preload-" + ++seq + ".ts");
      const lines = [
        'import { mock } from "bun:test";',
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const hostPath = ' + JSON.stringify(resolve(import.meta.dir, "../src/exec-host.ts")) + ';',
        'const deliveryPath = ' + JSON.stringify(resolve(import.meta.dir, "../src/deliverable.ts")) + ';',
        'const hostModule = { ...(await import(hostPath)) };',
        'const deliveryModule = { ...(await import(deliveryPath)) };',
        'const Original = hostModule.ExecHost;',
        'class TestHost extends Original {',
        ' constructor(options: any) {',
        ...(sandboxTest
          ? ['  super({ ...options, scanMs: 30 });']
          : [
              '  if (typeof options.actorFactory !== "function") throw Error("CLI did not inject a sandboxed actorFactory");',
              '  super({ ...options, scanMs: 30, actorFactory: (ctx: any) => {',
              '   const actual = options.actorFactory(ctx);',
              '   return {',
              '   async send() { writeFileSync(join(ctx.workspaceDir, "index.html"), "<h1>Hello, world</h1>"); return "done"; },',
              '   close() { return actual.close(); },',
              '   };',
              '  } });',
            ]),
        ' }',
        '}',
        'mock.module(hostPath, () => ({ ...hostModule, ExecHost: TestHost }));',
      ];
      if (sandboxTest) {
        lines.push(
          'const actorPath = ' + JSON.stringify(resolve(import.meta.dir, "../src/neo/actor.ts")) + ';',
          'const actorModule = { ...(await import(actorPath)) };',
          'const { appendFileSync: appendSandbox } = await import("node:fs");',
          'const sandboxRecord = (v: any) => appendSandbox(' + JSON.stringify(sandboxRecordFile) + ', JSON.stringify(v) + String.fromCharCode(10));',
          'const OriginalActor = actorModule.NeoActor;',
          'class ObservedActor extends OriginalActor {',
          ' constructor(opts: any) {',
          '  sandboxRecord({ event: "actor", sandbox: opts.sandbox ?? null, workspaceDir: opts.workspaceDir ?? null, toolTier: opts.toolTier ?? null });',
          '  super(opts);',
          ' }',
          '}',
          'mock.module(actorPath, () => ({ ...actorModule, NeoActor: ObservedActor,',
          ' createSandboxedActorFactory: (sandbox: any) => {',
          '  sandboxRecord({ event: "factory", sandbox });',
          '  const factory = actorModule.createSandboxedActorFactory(sandbox);',
          '  return (ctx: any) => { sandboxRecord({ event: "factory-call", agent: ctx.agent }); return factory(ctx); };',
          ' },',
          '}));',
        );
      }
      if (missing) {
        lines.push(
          'mock.module(deliveryPath, () => ({ ...deliveryModule,' +
          (missing === "review" || missing === "both" ? ' createBoardDeliverableReviewsProvider: () => undefined,' : '') +
          (missing === "deploy" || missing === "both" ? ' createDeliverableHandler: () => undefined,' : '') +
          ' }));',
        );
      }
      writeFileSync(preload, lines.join("\n"));
      const p = Bun.spawn([
        process.execPath, "--preload", preload,
        resolve(import.meta.dir, "../exec-host.ts"), "serve",
        "--db", dbPath, "--project", project, "--host", "host",
        "--mode", "resident", "--actor-root", join(dir, "actors"),
        "--runtime-config", configFile,
        ...(sandboxTest ? ["--bwrap", sandboxTest.bwrap] : []),
      ], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      child = p;
      const collect = async (stream: ReadableStream<Uint8Array>) => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) output += decoder.decode(chunk, { stream: true });
      };
      readers = [collect(p.stdout), collect(p.stderr)];
      return p;
    };

    const cleanup = async () => {
      if (child) {
        const p = child;
        child = undefined;
        if (p.exitCode === null) p.kill("SIGTERM");
        const timer = setTimeout(() => { if (p.exitCode === null) p.kill("SIGKILL"); }, 3000);
        await p.exited;
        clearTimeout(timer);
        await Promise.all(readers);
      }
      if (host) await host.stop();
      host = undefined;
      board.close();
      standin.stop();
      rmSync(dir, { recursive: true, force: true });
    };

    return {
      dir, board, dbPath, project, siteDir, configFile, rawConfig, config, logs, results,
      workspace, currentHash, reports, alerts, waitFor, startHost, task, approve,
      approvalFor, startCli, cleanup,
      sandboxRecords: (): any[] => existsSync(sandboxRecordFile)
        ? readFileSync(sandboxRecordFile, "utf8").trim().split(String.fromCharCode(10)).filter(Boolean).map((line) => JSON.parse(line))
        : [],
      output: () => output,
      stopHost: async () => { if (host) await host.stop(); host = undefined; },
    };
  }

  type Fixture = ReturnType<typeof fixture>;
  async function using(agents: string[], fn: (f: Fixture) => Promise<void>, allowedFiles?: string[]) {
    const f = fixture(agents, allowedFiles);
    try {
      await fn(f);
    } finally {
      await f.cleanup();
    }
  }

  test("30. review callback errors and timeouts affect only one delivery and retry once on the next scan", async () => {
    for (const mode of ["error", "timeout"] as const) {
      await using(["maker", "maker2"], async (f) => {
        const calls: Record<string, number> = { maker: 0, maker2: 0 };
        const host = f.startHost(async (ctx) => {
          calls[ctx.agent] = (calls[ctx.agent] ?? 0) + 1;
          if (ctx.agent === "maker" && (mode === "error" || calls.maker === 1)) {
            if (mode === "error") throw Error("review service unavailable");
            return await new Promise<DeliverableReview[]>(() => {});
          }
          return f.approvalFor(ctx);
        });

        f.task("maker");
        await f.waitFor(() => (calls.maker ?? 0) >= 1);
        f.task("maker2");
        await f.waitFor(() => f.results.some((r) => r.agent === "maker2" && r.result.ok));
        if (mode === "timeout") {
          // The other delivery completed before the hanging callback timed out.
          expect(f.results.some((r) => r.agent === "maker")).toBe(false);
        }
        await f.waitFor(() => f.results.some((r) => r.agent === "maker"));
        await f.waitFor(() => f.reports("result").length >= 2);

        expect(f.results.find((r) => r.agent === "maker")!.result.ok).toBe(false);
        const errors = () => f.board.audit().filter((e) => e.action === "review_error");
        expect(errors()).toHaveLength(1);
        expect(f.alerts()).toHaveLength(1);
        expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toContain("maker2");
        expect(existsSync(join(f.dbPath + ".exec", "pending-deliverables-" + f.project + ".json"))).toBe(true);

        await host.scanDeliverablesNow();
        expect(calls.maker).toBe(2);
        if (mode === "timeout") {
          expect(f.results.filter((r) => r.agent === "maker").at(-1)!.result.ok).toBe(true);
          expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toContain("maker</h1>");
        } else {
          expect(errors()).toHaveLength(2);
          expect(f.alerts()).toHaveLength(1);
          expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toContain("maker2");
          expect(existsSync(join(f.dbPath + ".exec", "pending-deliverables-" + f.project + ".json"))).toBe(true);
        }
        await host.scanDeliverablesNow();
        await host.scanDeliverablesNow();
        expect(calls.maker).toBe(2);
      });
    }
  }, 20_000);

  test("31. pending review error retries automatically during the next host scan cycle", async () => {
    await using(["maker"], async (f) => {
      let calls = 0;
      f.startHost((ctx) => {
        calls++;
        if (calls === 1) throw Error("temporary failure");
        return f.approvalFor(ctx);
      }, 80);
      f.task();
      await f.waitFor(() => f.reports("deliverable").length === 1);
      expect(calls).toBe(2);
      expect(f.alerts()).toHaveLength(1);
      expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toContain("Hello, world");
    });
  });

  test("32. exec-host CLI refuses to start when deploy is missing either required injection", async () => {
    await using(["maker"], async (f) => {
      const p = f.startCli("review");
      const code = await Promise.race([p.exited, Bun.sleep(8000).then(() => "timeout")]);
      expect(code).toBe(1);
      await f.waitFor(() => f.output().includes("拒绝启动"));
      expect(f.output()).toContain("getDeliverableReviews");
      expect(f.output()).not.toContain('"event":"started"');
    });
    for (const missing of ["deploy", "both"] as const) {
      await using(["maker"], async (f) => {
        const p = f.startCli(missing);
        const code = await Promise.race([p.exited, Bun.sleep(8000).then(() => "timeout")]);
        expect(code).toBe(1);
        await f.waitFor(() => f.output().includes("拒绝启动"));
        expect(f.output()).toContain("onDeliverable");
        if (missing === "both") expect(f.output()).toContain("getDeliverableReviews");
        expect(f.output()).not.toContain('"event":"started"');
      });
    }
    await using(["maker"], async (f) => {
      f.startCli("both", true);
      await f.waitFor(() => f.output().includes('"event":"started"'));
    });
  }, 30_000);

  test("33. CLI automatically deploys a pending delivery after reviewer approval without another task", async () => {
    await using(["maker"], async (f) => {
      f.startCli();
      await f.waitFor(() => f.output().includes('"event":"started"'));
      const task = f.task();
      await f.waitFor(() => f.reports("result").length === 1);
      expect(existsSync(f.siteDir)).toBe(false);
      await Bun.sleep(200);
      const count = f.board.history().length;
      await Bun.sleep(200);
      expect(f.board.history().length).toBe(count);

      f.approve(task);
      await f.waitFor(() => f.reports("deliverable").length === 1);
      expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toBe("<h1>Hello, world</h1>");
      expect(f.reports("result")).toHaveLength(1);
      await Bun.sleep(200);
      expect(f.reports("deliverable")).toHaveLength(1);
    });
  }, 20_000);

  test("34. changed content is not deployed with an old review and deploys after a new review", async () => {
    await using(["maker"], async (f) => {
      f.startCli();
      await f.waitFor(() => f.output().includes('"event":"started"'));
      const task = f.task();
      await f.waitFor(() => f.reports("result").length === 1);
      const oldHash = f.currentHash();
      writeFileSync(join(f.workspace(), "index.html"), "<h1>Hello, changed world</h1>");
      const newHash = f.currentHash();
      expect(newHash).not.toBe(oldHash);

      f.approve(task, "maker", oldHash);
      await f.waitFor(() => f.reports("blocked").some((r) => r.summary.includes("REVIEW_STALE")));
      await Bun.sleep(200);
      expect(existsSync(f.siteDir)).toBe(false);
      expect(f.reports("deliverable")).toHaveLength(0);
      expect(f.reports("preflight").some((r) => r.summary.includes(newHash))).toBe(true);

      f.approve(task, "maker", newHash);
      await f.waitFor(() => f.reports("deliverable").length === 1);
      expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toBe("<h1>Hello, changed world</h1>");
    });
  }, 20_000);

  test("35. deployment rechecks content before swapping and restores pending deliveries after host restart", async () => {
    await using(["maker"], async (f) => {
      f.startHost(createBoardDeliverableReviewsProvider());
      const task = f.task();
      await f.waitFor(() => f.reports("result").length === 1);
      await f.stopHost();

      const restarted = f.startHost(createBoardDeliverableReviewsProvider());
      f.approve(task);
      await restarted.scanDeliverablesNow();
      expect(f.reports("deliverable")).toHaveLength(1);

      const ws = f.workspace();
      const approved = f.currentHash();
      const before = readFileSync(join(f.siteDir, "index.html"), "utf8");
      const result = await deployDeliverableSite({
        workspaceDir: ws,
        siteDir: f.siteDir,
        allowedFiles: ["index.html", "style.css"],
        bindReviewsToContent: true,
        reviews: [{ verdict: "pass", reviewer: "reviewer", at: Date.now(), deliverableHash: approved }],
        beforeSwap: () => writeFileSync(join(ws, "index.html"), "<h1>changed during staging</h1>"),
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("REVIEW_STALE");
      expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toBe(before);
      expect(readdirSync(resolve(f.siteDir, "..")).sort()).toEqual(["hello-world"]);
    });
  });

  test("36. deployment publishes only deploy.allowedFiles and records filtered files", async () => {
    await using(["maker"], async (f) => {
      f.startHost((ctx) => f.approvalFor(ctx));
      f.task();
      await f.waitFor(() => f.reports("deliverable").length === 1);
      expect(readdirSync(f.siteDir)).toEqual(["index.html"]);
      const preflight = f.results[0]!.result.preflight!;
      expect(preflight.filteredFiles).toEqual(["notes.txt"]);
      expect(preflight.files.map((file) => file.name)).toEqual(["index.html"]);
      expect(preflight.deliverableHash).toBe(f.currentHash());
      expect(f.reports("preflight")[0]!.summary).toContain('"filteredFiles":["notes.txt"]');
      expect(
        f.board.audit().some(
          (e) => e.action === "runtime.deliverable_files_filtered" && String(e.detail).includes("notes.txt"),
        ),
      ).toBe(true);
      expect(existsSync(join(f.workspace(), "notes.txt"))).toBe(true);
    });
  });

  test("37. deployment visibly rejects missing index.html permission and invalid allowedFiles", async () => {
    await using(["maker"], async (f) => {
      const ws = f.workspace();
      mkdirSync(ws, { recursive: true, mode: 0o700 });
      writeFileSync(join(ws, "index.html"), "<h1>Hello, world</h1>");
      writeFileSync(join(ws, "style.css"), "body{}");
      const task = f.task();
      let seq = 0;
      const invalid: { value: unknown; code: string }[] = [
        { value: ["style.css"], code: "INDEX_HTML_NOT_ALLOWED" },
        { value: undefined, code: "INVALID_ALLOWED_FILES" },
        { value: null, code: "INVALID_ALLOWED_FILES" },
        { value: [], code: "INVALID_ALLOWED_FILES" },
        { value: "index.html", code: "INVALID_ALLOWED_FILES" },
        { value: ["index.html", "../secret.css"], code: "INVALID_ALLOWED_FILES" },
        { value: ["index.html", "dir/style.css"], code: "INVALID_ALLOWED_FILES" },
        { value: ["index.html", "*.css"], code: "INVALID_ALLOWED_FILES" },
        { value: ["index.html", "."], code: "INVALID_ALLOWED_FILES" },
        { value: ["index.html", 1], code: "INVALID_ALLOWED_FILES" },
      ];
      for (const item of invalid) {
        let result: DeployDeliverableResult | undefined;
        const handler = createDeliverableHandler({ onResult: (r) => { result = r; } });
        await handler({
          board: f.board,
          project: f.project,
          org: "org1",
          agent: "maker",
          role: "maker",
          roleConfig: role(),
          workspaceDir: ws,
          input: { id: "invalid-" + ++seq, project: f.project, agent: "maker", workflow: task.workflow, inputs: [task], attempt: 1 },
          answer: "done",
          deploy: {
            ...f.config.deploy!,
            allowedFiles: item.value as string[],
          },
          reviews: [{ verdict: "pass", reviewer: "reviewer", at: Date.now(), deliverableHash: computeDeliverableHash(ws) }],
        });
        expect(result?.ok).toBe(false);
        expect(result?.code).toBe(item.code);
        expect(existsSync(f.siteDir)).toBe(false);
        expect(f.reports("blocked").some((r) => r.summary.includes("[" + item.code + "]"))).toBe(true);
      }
    });
  });

  test("38. systemd exec-host example includes the required --host flag", async () => {
    const unit = readFileSync(
      resolve(import.meta.dir, "../../deploy/systemd/neo-blackboard-exec-host.service.example"),
      "utf8",
    ).replace(/\\\n\s*/g, " ");
    const line = unit.split("\n").find((l) => l.startsWith("ExecStart="));
    expect(line).toBeDefined();
    const args = line!.slice("ExecStart=".length).trim().split(/\s+/);
    const hostIndex = args.indexOf("--host");
    expect(hostIndex).toBeGreaterThan(0);
    expect(args[hostIndex + 1]).toBeTruthy();
    expect(args[hostIndex + 1]!.startsWith("--")).toBe(false);

    const missing = Bun.spawn([
      process.execPath, resolve(import.meta.dir, "../exec-host.ts"), "serve",
      "--db", "/nonexistent/board.sqlite", "--project", "project",
    ], { stdout: "pipe", stderr: "pipe" });
    expect(await missing.exited).toBe(1);
    expect(await new Response(missing.stderr).text()).toContain("--host");
  });


  test("40. CLI refuses to start when bwrap is missing and neither creates NeoActor nor starts the host", async () => {
    for (const canAlert of [true, false]) {
      await using(["maker"], async (f) => {
        if (!canAlert) {
          const store = f.board.storeHandle();
          store.write(() => {
            const row = store.one<{ config: string }>(
              "SELECT config FROM agents WHERE project=? AND agent=?",
              f.project,
              "host",
            )!;
            const grant = JSON.parse(row.config);
            grant.publish = grant.publish.filter((topic: string) => topic !== "alerts");
            store.run(
              "UPDATE agents SET config=? WHERE project=? AND agent=?",
              JSON.stringify(grant),
              f.project,
              "host",
            );
          });
        }
        const p = f.startCli(undefined, false, { bwrap: join(f.dir, "missing-bwrap") });
        expect(await Promise.race([p.exited, Bun.sleep(8000).then(() => "timeout")])).toBe(1);
        await f.waitFor(() => f.output().includes("SANDBOX_BWRAP_NOT_FOUND"));
        expect(f.output()).toContain("拒绝启动");
        expect(f.output()).not.toContain('"event":"started"');
        expect(f.sandboxRecords()).toEqual([]);
        expect(
          f.board.audit().some(
            (e) => e.action === "runtime.sandbox_unavailable" && String(e.detail).includes("SANDBOX_BWRAP_NOT_FOUND"),
          ),
        ).toBe(true);
        const alerts = f.board.history().filter((e) => e.topic === "alerts" && e.type === "urgent.sandbox");
        expect(alerts).toHaveLength(canAlert ? 1 : 0);
        if (canAlert) expect(defaultTier(alerts[0]!)).toBe("critical");
      });
    }
  }, 30_000);

  test("41. CLI refuses to start when bwrap cannot create user namespaces", async () => {
    await using(["maker"], async (f) => {
      const fake = join(f.dir, "broken-bwrap");
      writeFileSync(
        fake,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then echo "bubblewrap 0.12.0"; exit 0; fi',
          'echo "bwrap: setting up uid map: Permission denied" >&2',
          "exit 1",
          "",
        ].join(String.fromCharCode(10)),
        { mode: 0o755 },
      );
      const p = f.startCli(undefined, false, { bwrap: fake });
      expect(await Promise.race([p.exited, Bun.sleep(8000).then(() => "timeout")])).toBe(1);
      await f.waitFor(() => f.output().includes("SANDBOX_UNAVAILABLE"));
      expect(f.output()).toContain("Permission denied");
      expect(f.output()).not.toContain('"event":"started"');
      expect(f.sandboxRecords()).toEqual([]);
      const alerts = f.board.history().filter((e) => e.topic === "alerts" && e.type === "urgent.sandbox");
      expect(alerts).toHaveLength(1);
      expect(defaultTier(alerts[0]!)).toBe("critical");
      expect(
        f.board.audit().some(
          (e) => e.action === "runtime.sandbox_unavailable" && String(e.detail).includes("SANDBOX_UNAVAILABLE"),
        ),
      ).toBe(true);
    });
  }, 30_000);

  test("42. CLI starts with available bwrap and launches employees through the sandboxed actor factory", async () => {
    await using(["maker"], async (f) => {
      const real = probeBwrapSandbox();
      expect(real.available).toBe(true);
      if (!real.available) throw Error(real.reason);
      const wrapper = join(f.dir, "observed-bwrap");
      const calls = join(f.dir, "bwrap-calls");
      const quote = (value: string) => "'" + value + "'";
      // Paths are generated test paths under the repository and contain no shell quotes.
      writeFileSync(
        wrapper,
        [
          "#!/bin/sh",
          'printf "%s\\n" "$*" >> ' + quote(calls),
          "exec " + quote(real.bwrapPath) + ' "$@"',
          "",
        ].join(String.fromCharCode(10)),
        { mode: 0o755 },
      );
      f.startCli(undefined, false, { bwrap: wrapper });
      await f.waitFor(() => f.output().includes('"event":"started"'));
      await f.waitFor(() => f.sandboxRecords().some((r) => r.event === "actor"));

      const records = f.sandboxRecords();
      expect(records.some((r) => r.event === "factory" && r.sandbox?.bwrapPath === wrapper)).toBe(true);
      expect(records.some((r) => r.event === "factory-call" && r.agent === "maker")).toBe(true);
      const actors = records.filter((r) => r.event === "actor");
      expect(actors.length).toBeGreaterThan(0);
      for (const actor of actors) {
        expect(actor.sandbox).toEqual({ bwrapPath: wrapper });
        expect(actor.workspaceDir).toBe(f.workspace());
        expect(actor.toolTier).toBe("workspace");
      }

      f.task();
      await f.waitFor(() => existsSync(calls) && readFileSync(calls, "utf8").includes("worker.ts"));
      const invocations = readFileSync(calls, "utf8");
      expect(invocations).toContain("--unshare-all");
      expect(invocations).toContain("--setenv BOARD_WORKSPACE_DIR " + f.workspace());
      expect(invocations).toContain("--bind " + f.workspace() + " " + f.workspace());
    });
  }, 30_000);

  test("39. exported queue submits deliveries, resolves reviews, and retries through the public entry", async () => {
    await using(["maker", "maker2"], async (f) => {
      const calls: Record<string, number> = {};
      const queue = createDeliverableQueue({
        board: f.board,
        project: f.project,
        host: "host",
        statePath: join(f.dir, "public-queue.json"),
        config: f.config,
        provider: (ctx) => {
          calls[ctx.agent] = (calls[ctx.agent] ?? 0) + 1;
          if (ctx.agent === "maker" && calls[ctx.agent] === 1) throw Error("temporary");
          return f.approvalFor(ctx);
        },
      });
      try {
        for (const agent of ["maker", "maker2"]) {
          const ws = f.workspace(agent);
          mkdirSync(ws, { recursive: true, mode: 0o700 });
          writeFileSync(join(ws, "index.html"), "<h1>Hello, world from " + agent + "</h1>");
          const task = f.task(agent);
          await queue.submit({
            board: f.board, project: f.project, org: "org1", agent, role: agent,
            roleConfig: role(agent), workspaceDir: ws,
            input: {
              id: "public-" + agent, project: f.project, agent,
              workflow: task.workflow, inputs: [task], attempt: 1,
            },
            answer: "done",
            deploy: f.config.deploy,
          });
        }
        expect(queue.pendingCount()).toBe(1);
        expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toContain("maker2");
        expect(f.alerts()).toHaveLength(1);
        expect(defaultTier(f.alerts()[0]!)).toBe("critical");
        expect(f.board.audit().filter((e) => e.action === "review_error")).toHaveLength(1);

        await queue.scan();
        expect(calls).toEqual({ maker: 2, maker2: 1 });
        expect(queue.pendingCount()).toBe(0);
        expect(readFileSync(join(f.siteDir, "index.html"), "utf8")).toContain("from maker</h1>");
        expect(f.alerts()).toHaveLength(1);
      } finally {
        await queue.stop();
      }
    });
  });
});
