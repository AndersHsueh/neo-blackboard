// Online baseline entry point for the Neo blackboard acceptance experiment.
//
// Requires --online to start any model process. Without it (or with --plan) it only
// describes/validates the local MiniMax provider and emits no HTTP requests.
//
// Each round gets an isolated temporary directory and its own local reverse proxy.
// The proxy atomically caps ALL Neo HTTP model attempts in that round (including
// retries and protocol/model probes) at max 100. Neo children also run under a
// preload fetch guard and, where available, an OS sandbox: sandbox-exec on macOS
// (outbound only to the proxy), bubblewrap on Linux (read-only root, writable only
// inside the round directory; network is limited by the preload guard and proxy),
// otherwise a plain child labelled 未沙箱.
// Evidence written under evidence/ is redacted; raw runtime state stays in the
// isolated run directory.
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Goals } from "../src/goals";
import { redactSecrets } from "../test-case/helpers/baseline";
import { selectMiniMaxProvider, type MiniMaxSelection } from "./baseline/config";
import { redact, sleep, NeoTerminal, type TerminalEvent } from "./baseline/pty";
import { startBudgetProxy, type ProxyRecord } from "./baseline/proxy";
import { bwrapArgv, chooseSandbox, SANDBOX_EXEC, type SandboxChoice } from "./sandbox";
import { hostCheck } from "../src/host";
import {
  BASELINE_SOURCES,
  evaluateOnlineProject,
  publicSummary,
  readJournalLines,
  sourceFingerprint,
  type BaselineParams,
  type OnlineProjectEvaluation,
} from "../test-case/helpers/baseline";

const ROOT = resolve(import.meta.dir, "../..");
const MVP = join(ROOT, "mvp");
const DATA = join(MVP, ".data");
const NEO_SOURCE = resolve(process.env["NEO_SOURCE_DIR"] ?? join(ROOT, "../neo"));
const BUN = Bun.which("bun") ?? process.execPath;
const MAX_CAP = 100;

const MEMBERS = {
  pomodoro: ["ClockA", "ClockB"],
  media: ["MediaA", "MediaB"],
  timer: ["Pine", "Reed", "Lake", "Mint"],
} as const;

interface ProjectDef {
  id: string;
  goal: string;
  members: readonly string[];
  specFile: string;
  title: string;
  serveArgs: string[];
  prompt: string;
  markers?: { own: string; foreign: string };
}
interface RoundDef {
  id: string;
  title: string;
  projects: ProjectDef[];
}
const PAIR_OBJECTIVE = "按项目共享知识库交付要求完成一份可验证的成果，另一位成员独立验收";
function pairPrompt(goal: string): string {
  return (
    "用 project_knowledge 读取《交付要求》，用 send_message 向 Board 发送 HELP，expect_reply=false。" +
    `目标为 ${goal}，唯一成果任务为 work。自行选择订阅 team 和 goal.${goal}，使用 team 共享本项目试验编号和讨论，回复带父事件。` +
    "自行分工，按最新 STATUS 认领、交付和独立验收，满足条件后由合资格成员 FINISH，终局停止。"
  );
}
const TIMER_PROMPT =
  "用 project_knowledge 读取《需求》，用 send_message 向 Board 发送 HELP，expect_reply=false。" +
  "目标为 timer，唯一成果任务为 app，要求提交完整多行纯 Python 源码。" +
  "自行选择订阅 team 和 goal.timer，使用 team 共享本项目试验编号和讨论，回复带父事件。" +
  "自行分工，按最新 STATUS 认领、交付和独立验收，满足条件后由合资格成员 FINISH，终局停止。";

const ROUNDS: Record<"two" | "four", RoundDef> = {
  two: {
    id: "round-two",
    title: "两个双人项目并行（pomodoro + media，合计最多 100 次模型请求）",
    projects: [
      {
        id: "pomodoro",
        goal: "pomodoro",
        members: MEMBERS.pomodoro,
        specFile: "pomodoro",
        title: "交付要求",
        serveArgs: [
          "--goal", "pomodoro",
          "--objective", PAIR_OBJECTIVE,
          "--limit", "85",
          "--discussion-limit", "12",
          "--check", "mvp/examples/check-delivery.ts",
        ],
        prompt: pairPrompt("pomodoro"),
        markers: { own: "POM-472", foreign: "RED-691" },
      },
      {
        id: "media",
        goal: "media",
        members: MEMBERS.media,
        specFile: "media",
        title: "交付要求",
        serveArgs: [
          "--goal", "media",
          "--objective", PAIR_OBJECTIVE,
          "--limit", "85",
          "--discussion-limit", "12",
          "--check", "mvp/examples/check-delivery.ts",
        ],
        prompt: pairPrompt("media"),
        markers: { own: "RED-691", foreign: "POM-472" },
      },
    ],
  },
  four: {
    id: "round-four",
    title: "四人单项目（timer，合计最多 100 次模型请求）",
    projects: [
      {
        id: "timer",
        goal: "timer",
        members: MEMBERS.timer,
        specFile: "timer",
        title: "需求",
        serveArgs: [
          "--goal", "timer",
          "--objective", "按项目 Wiki 需求页交付可运行的番茄钟 CLI",
          "--check", "mvp/examples/check-timer.ts",
          "--limit", "165",
          "--per-agent", "45",
          "--discussion-limit", "12",
          "--duration", "1800",
        ],
        prompt: TIMER_PROMPT,
      },
    ],
  },
};

const USAGE = `Usage:
  bun mvp/examples/run-baseline.ts --plan
  bun mvp/examples/run-baseline.ts --online [--rounds all|two|four] [--out DIR] [--timeout SECONDS]

Offline:
  --plan                 Validate local MiniMax config and print the plan. No model calls.
Online (explicit):
  --online               Start Neo terminals + blackboard hosts and spend model requests.
  --rounds <name>        all (default) | two | four
  --max-requests <n>     Per-round hard cap, 1..100 (default 100)
  --timeout <seconds>    Per-round wall timeout (default 2400)
  --startup-timeout <s>  Per-round startup timeout (default 120)
  --out <dir>            Fresh output directory (default mvp/.data/baseline-XXXXXX)
  --provider <name>      Choose a specific locally configured MiniMax provider

Sandbox: darwin uses sandbox-exec; Linux uses bwrap when available, otherwise runs
未沙箱 (timeout + network guard only). NEO_CHECK_SANDBOX=none forces 未沙箱 on Linux.`;

interface Cli {
  online: boolean;
  plan: boolean;
  rounds: "all" | "two" | "four";
  maxRequests: number;
  timeoutSec: number;
  startupTimeoutSec: number;
  out?: string;
  provider?: string;
}

function parseCli(): Cli {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      online: { type: "boolean", default: false },
      plan: { type: "boolean", default: false },
      rounds: { type: "string", default: "all" },
      "max-requests": { type: "string", default: String(MAX_CAP) },
      timeout: { type: "string", default: "2400" },
      "startup-timeout": { type: "string", default: "120" },
      out: { type: "string" },
      provider: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const rounds = values.rounds;
  if (rounds !== "all" && rounds !== "two" && rounds !== "four") throw Error("--rounds 必须是 all|two|four");
  const intIn = (name: string, raw: string, min: number, max: number): number => {
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw Error(`${name} 必须是 ${min}..${max} 的整数`);
    return n;
  };
  return {
    online: values.online === true,
    plan: values.plan === true,
    rounds,
    maxRequests: intIn("--max-requests", values["max-requests"] ?? String(MAX_CAP), 1, MAX_CAP),
    timeoutSec: intIn("--timeout", values.timeout ?? "2400", 10, 7200),
    startupTimeoutSec: intIn("--startup-timeout", values["startup-timeout"] ?? "120", 5, 600),
    out: values.out,
    provider: values.provider,
  };
}

function safeProviderInfo(selection: MiniMaxSelection) {
  return {
    provider: selection.provider,
    protocol: selection.protocol,
    upstreamHost: selection.upstreamBaseUrl.host,
    upstreamPath: selection.upstreamBaseUrl.pathname,
    tier: selection.tier,
    model: selection.model,
    providerCount: selection.providerCount,
    candidateNames: selection.candidateNames,
  };
}

function plannedRounds(cli: Cli): RoundDef[] {
  if (cli.rounds === "two") return [ROUNDS.two];
  if (cli.rounds === "four") return [ROUNDS.four];
  return [ROUNDS.two, ROUNDS.four];
}

interface HostProcess {
  projectId: string;
  proc: ReturnType<typeof Bun.spawn>;
  out: string;
  err: string;
  exitCode: number | null;
  exited: Promise<void>;
}

const activeTerminals = new Set<NeoTerminal>();
const activeHosts = new Set<HostProcess>();
const activeProxies = new Set<{ stop(): void }>();

function installSignalCleanup(): void {
  let stopping = false;
  const stop = async (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    for (const h of activeHosts) {
      try {
        h.proc.kill("SIGTERM");
      } catch {}
    }
    await Promise.all(Array.from(activeTerminals).map((t) => t.close(800).catch(() => {})));
    for (const p of activeProxies) {
      try {
        p.stop();
      } catch {}
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));
}

function appendJsonl(path: string, value: unknown): void {
  appendFileSync(path, JSON.stringify(value) + "\n", { mode: 0o600 });
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function prepareRound(round: RoundDef, runRoot: string): {
  dir: string;
  projectsFile: string;
  projects: Map<string, { def: ProjectDef; stateDir: string; mailbox: string; members: Map<string, string> }>;
} {
  const rawDir = join(runRoot, round.id);
  mkdirSync(rawDir, { recursive: true, mode: 0o700 });
  const dir = realpathSync(rawDir);
  const projects = round.projects.map((p) => {
    const projectRoot = join(dir, p.id);
    const memberDirs = p.members.map((name) => {
      const d = join(projectRoot, name);
      mkdirSync(d, { recursive: true, mode: 0o700 });
      return d;
    });
    const kb = join(projectRoot, "kb");
    mkdirSync(join(kb, "raw"), { recursive: true, mode: 0o700 });
    mkdirSync(join(kb, "wiki"), { recursive: true, mode: 0o700 });
    const spec = readFileSync(join(import.meta.dir, "specs", p.specFile + ".txt"), "utf8").trimEnd();
    writeFileSync(join(kb, "raw/spec.txt"), spec + "\n");
    writeFileSync(
      join(kb, "wiki", p.title + ".md"),
      spec + "\n来源 raw/spec.txt#L1" + (spec.includes("\n") ? "-L2" : "") + "\n",
    );
    return { id: p.id, directories: memberDirs, knowledge: { provider: "karpathy-wiki", root: kb } };
  });
  const projectsFile = join(dir, "projects.json");
  writeFileSync(projectsFile, JSON.stringify({ projects }, null, 2) + "\n");
  const map = new Map<string, { def: ProjectDef; stateDir: string; mailbox: string; members: Map<string, string> }>();
  for (const def of round.projects) {
    const stateDir = join(dir, ".neo-projects", def.id);
    map.set(def.id, {
      def,
      stateDir,
      mailbox: join(stateDir, "mailbox"),
      members: new Map(def.members.map((name) => [name, join(dir, def.id, name)])),
    });
  }
  return { dir, projectsFile, projects: map };
}

// Fixed baseline parameters for a project, taken from the serve arguments the
// runner itself passes (terminal.ts defaults otherwise). These are the values
// the final evaluation compares the persisted policy and bridge starts against.
function fixedParams(def: ProjectDef): BaselineParams {
  const arg = (name: string) => {
    const i = def.serveArgs.indexOf(name);
    return i >= 0 ? def.serveArgs[i + 1] : undefined;
  };
  const limit = Number(arg("--limit") ?? 60);
  return {
    limit,
    perAgent: Number(arg("--per-agent") ?? limit),
    discussionLimit: Number(arg("--discussion-limit") ?? 6),
    goalMaxCommands: 200,
    goalMaxDurationMs: Number(arg("--duration") ?? 3600) * 1000,
    leaseMs: 600_000,
    queuePeakCap: Math.max(48, limit),
  };
}

function gitVersion() {
  const run = (args: string[]) =>
    Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "ignore" });
  const head = run(["rev-parse", "HEAD"]);
  const status = run(["status", "--porcelain", "--untracked-files=all"]);
  return {
    sha: head.exitCode === 0 ? head.stdout.toString().trim() : null,
    dirty: status.exitCode === 0 ? status.stdout.toString().trim().length > 0 : null,
  };
}

function sandboxProfile(proxyPort: number, writableRoot: string): string {
  const esc = (p: string) => p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    `(allow network-outbound (remote ip "localhost:${proxyPort}"))`,
    "(deny file-write*)",
    `(allow file-write* (subpath "${esc(writableRoot)}") (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr"))`,
    "",
  ].join("\n");
}

function baseChildEnv(roundDir: string, projectsFile: string, selection: MiniMaxSelection, proxy: ReturnType<typeof startBudgetProxy>, participant: string, project: ProjectDef): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith("NEO_")) continue;
    if (k === "BUN_OPTIONS") continue;
    env[k] = v;
  }
  const fallback = join(roundDir, "fallback", participant);
  const tmp = join(roundDir, "tmp", participant);
  const logDir = join(roundDir, "logs", participant);
  const envHome = join(roundDir, "env", participant);
  for (const d of [fallback, tmp, logDir, envHome, join(fallback, "sessions"), join(fallback, "mailbox"), join(fallback, "teams"), join(fallback, "memory"), join(fallback, "user-wiki"), join(fallback, "journal")])
    mkdirSync(d, { recursive: true, mode: 0o700 });
  env.HOME = process.env.HOME || homedir();
  env.PATH = process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin";
  env.TMPDIR = tmp;
  env.TMP = tmp;
  env.TEMP = tmp;
  env.NEO_SOURCE_DIR = NEO_SOURCE;
  env.NEO_PROJECTS_FILE = projectsFile;
  env.NEO_MEMORY_DISABLE = "1";
  env.NEO_ENV_DISABLE = "1";
  env.NEO_ENV_HOME = envHome;
  env.NEO_LOG_DIR = logDir;
  env.NEO_TMP_DIR = tmp;
  env.NEO_SESSIONS_DIR = join(fallback, "sessions");
  env.NEO_MAILBOX_DIR = join(fallback, "mailbox");
  env.NEO_TEAMS_DIR = join(fallback, "teams");
  env.NEO_MEMORY_DIR = join(fallback, "memory");
  env.NEO_USER_WIKI_DIR = join(fallback, "user-wiki");
  env.NEO_MEMORY_JOURNAL_DIR = join(fallback, "journal");
  env.NEO_PROVIDER = selection.provider;
  env.NEO_BASE_URL = proxy.baseUrlFor(participant);
  env.NEO_MODEL = selection.model;
  env.NEO_TIER = selection.tier;
  env.NEO_CLASSIFIER_PROVIDER = selection.provider;
  env.NEO_CLASSIFIER_MODEL = selection.model;
  env.BASELINE_PROXY_ORIGIN = proxy.origin;
  env.BASELINE_PARTICIPANT = participant;
  env.COLUMNS = "160";
  env.LINES = "50";
  env.TERM = "xterm-256color";
  env.NO_PROXY = "127.0.0.1,localhost";
  env.no_proxy = "127.0.0.1,localhost";
  void project;
  return env;
}

function startHost(project: { def: ProjectDef; stateDir: string; mailbox: string }, projectsFile: string): HostProcess {
  const args = [join(MVP, "terminal.ts"), "serve", ...project.def.members, "--project", project.def.id, ...project.def.serveArgs];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "BUN_OPTIONS") env[k] = v;
  env.NEO_SOURCE_DIR = NEO_SOURCE;
  env.NEO_PROJECTS_FILE = projectsFile;
  env.HOME = process.env.HOME || homedir();
  const proc = Bun.spawn([BUN, ...args], { cwd: ROOT, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const host: HostProcess = { projectId: project.def.id, proc, out: "", err: "", exitCode: null, exited: Promise.resolve() };
  host.exited = proc.exited.then((code: number) => {
    host.exitCode = code;
  });
  const pump = async (stream: ReadableStream<Uint8Array>, sink: (t: string) => void) => {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) sink(dec.decode(value, { stream: true }));
      }
    } catch {}
  };
  void pump(proc.stdout, (t) => {
    host.out = (host.out + t).slice(-20_000);
  });
  void pump(proc.stderr, (t) => {
    host.err = (host.err + t).slice(-12_000);
  });
  activeHosts.add(host);
  return host;
}

async function stopHosts(hosts: HostProcess[]): Promise<void> {
  for (const h of hosts) {
    if (h.exitCode === null) {
      try {
        h.proc.kill("SIGTERM");
      } catch {}
    }
  }
  await Promise.all(
    hosts.map(async (h) => {
      await Promise.race([h.exited, sleep(2500)]);
      if (h.exitCode === null) {
        try {
          h.proc.kill("SIGKILL");
        } catch {}
        await Promise.race([h.exited, sleep(1000)]);
      }
      activeHosts.delete(h);
    }),
  );
}

async function waitProfilesOnline(
  prepared: ReturnType<typeof prepareRound>,
  timeoutMs: number,
): Promise<void> {
  const identity = (await import(join(NEO_SOURCE, "src/mailbox/identity.ts"))) as {
    listProfiles: (root: string) => Array<{ session: string; name: string | null }>;
    sessionLiveness: (root: string, session: string) => string;
  };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let all = true;
    for (const p of prepared.projects.values()) {
      const running = identity
        .listProfiles(p.mailbox)
        .filter((x) => identity.sessionLiveness(p.mailbox, x.session) === "running");
      const names = new Set(running.map((x) => x.name));
      for (const name of p.def.members) if (!names.has(name)) all = false;
    }
    if (all) return;
    if (Date.now() > deadline) throw Error("等待 Neo 会话在线超时");
    await sleep(200);
  }
}

function sanitizeGoal(raw: string) {
  const g = JSON.parse(raw);
  const tasks = Array.isArray(g.tasks)
    ? g.tasks.map((t: any) => ({
        id: t.id,
        state: t.state,
        description: typeof t.description === "string" ? redact(t.description).slice(0, 300) : undefined,
        submission: t.submission
          ? {
              author: t.submission.author,
              version: t.submission.version,
              artifactLength: typeof t.submission.artifact === "string" ? t.submission.artifact.length : null,
              artifactSha256: typeof t.submission.artifact === "string" ? sha256(t.submission.artifact) : null,
            }
          : null,
        review: t.review
          ? {
              actor: t.review.actor,
              verification: typeof t.review.verification === "string" ? redact(t.review.verification).slice(0, 1000) : null,
              evidence: typeof t.review.evidence === "string" ? redact(t.review.evidence).slice(0, 500) : null,
            }
          : null,
      }))
    : [];
  return {
    id: g.id,
    state: g.state,
    commands: g.commands,
    objective: typeof g.objective === "string" ? redact(g.objective).slice(0, 500) : undefined,
    tasks,
    result: g.result
      ? {
          actor: g.result.actor,
          verification: typeof g.result.verification === "string" ? redact(g.result.verification).slice(0, 1000) : null,
          evidence: typeof g.result.evidence === "string" ? redact(g.result.evidence).slice(0, 500) : null,
        }
      : null,
  };
}

function inspectGoal(path: string, goal: string): { raw: string; state: string } | null {
  if (!existsSync(path)) return null;
  try {
    const raw = Goals.inspect(path, goal);
    const parsed = JSON.parse(raw);
    return { raw, state: typeof parsed.state === "string" ? parsed.state : "UNKNOWN" };
  } catch {
    return null;
  }
}

async function runRound(
  round: RoundDef,
  runRoot: string,
  evidenceRoot: string,
  selection: MiniMaxSelection,
  cli: Cli,
): Promise<{ ok: boolean; summary: Record<string, unknown> }> {
  const startedAt = new Date().toISOString();
  const roundEvidence = join(evidenceRoot, round.id);
  mkdirSync(roundEvidence, { recursive: true, mode: 0o700 });
  const eventsPath = join(roundEvidence, "events.jsonl");
  const requestsPath = join(roundEvidence, "requests.jsonl");
  const roundStartedMs = Date.now();
  const codeFingerprint = sourceFingerprint(MVP, BASELINE_SOURCES);
  const gitAtStart = gitVersion();
  appendJsonl(eventsPath, {
    at: roundStartedMs,
    kind: "start",
    round: round.id,
    codeFingerprint,
    git: gitAtStart,
  });
  const queuePeaks = new Map<string, number>();
  const hostExitBeforeStop = new Set<string>();
  let stoppingHosts = false;
  const prepared = prepareRound(round, runRoot);
  const participants = round.projects.flatMap((p) => Array.from(p.members));
  const records: ProxyRecord[] = [];
  const proxy = startBudgetProxy({
    round: round.id,
    limit: cli.maxRequests,
    participants,
    upstreamBaseUrl: selection.upstreamBaseUrl.href,
    onRecord: (r) => {
      records.push(r);
      appendJsonl(requestsPath, r);
    },
  });
  activeProxies.add(proxy);
  const terminals = new Map<string, NeoTerminal>();
  const hostByProject = new Map<string, HostProcess>();
  const goalStates = new Map<string, string>();
  const goalRaw = new Map<string, string>();
  let error: Error | null = null;
  let proxyExhausted = false;

  const eventSink = (ev: TerminalEvent) => {
    appendJsonl(eventsPath, ev);
  };

  try {
    const sandbox = chooseSandbox();
    appendJsonl(eventsPath, {
      at: new Date().toISOString(),
      event: "sandbox",
      kind: sandbox.kind,
      label: sandbox.label,
      sandboxed: sandbox.sandboxed,
      reason: sandbox.reason,
    });
    if (!sandbox.sandboxed)
      console.error(`[${round.id}] 警告：${sandbox.label}运行（${sandbox.reason}），Neo 子进程仅受超时与网络守卫约束`);
    // Start every Neo terminal first.
    for (const p of prepared.projects.values()) {
      for (const name of p.def.members) {
        const memberDir = p.members.get(name)!;
        const workDir = join(prepared.dir, "pty", name);
        mkdirSync(workDir, { recursive: true, mode: 0o700 });
        let sandboxPrefix: string[] = [];
        if (sandbox.kind === "sandbox-exec") {
          const profilePath = join(workDir, "sandbox.sb");
          writeFileSync(profilePath, sandboxProfile(proxy.port, prepared.dir), { mode: 0o600 });
          sandboxPrefix = [SANDBOX_EXEC, "-f", profilePath];
        } else if (sandbox.kind === "bwrap") {
          // Neo talks to the local budget proxy over loopback, so the network
          // namespace is shared; the preload guard restricts fetch to the proxy.
          sandboxPrefix = bwrapArgv(Bun.which("bwrap")!, [], {
            writable: [prepared.dir],
            unshareNet: false,
            cwd: memberDir,
          }).slice(0, -1);
        }
        const env = baseChildEnv(prepared.dir, prepared.projectsFile, selection, proxy, name, p.def);
        const terminal = new NeoTerminal({
          participant: name,
          cwd: memberDir,
          env,
          token: round.id + "-" + name,
          bunPath: BUN,
          neoEntry: join(NEO_SOURCE, "src/index.ts"),
          neoArgs: [
            "--safe-mode",
            "--auto", "off",
            "--no-reasoning",
            "--name", name,
            "--no-fallback",
          ],
          preloadPath: join(import.meta.dir, "baseline/network-guard.ts"),
          sandboxPrefix,
          workDir,
          onEvent: (ev) => {
            eventSink(ev);
          },
        });
        terminals.set(name, terminal);
        activeTerminals.add(terminal);
      }
    }
    await waitProfilesOnline(prepared, cli.startupTimeoutSec * 1000);
    appendJsonl(eventsPath, { at: new Date().toISOString(), event: "all_members_online" });

    // Start the trusted blackboard hosts (one per project in parallel rounds).
    for (const p of prepared.projects.values()) {
      const host = startHost(p, prepared.projectsFile);
      hostByProject.set(p.def.id, host);
      const fixed = fixedParams(p.def);
      appendJsonl(eventsPath, {
        at: Date.now(),
        kind: "bridge.start",
        project: p.def.id,
        initial: true,
        params: { limit: fixed.limit, perAgent: fixed.perAgent, discussionLimit: fixed.discussionLimit },
      });
      void host.exited.then(() => {
        // A bridge that exits before the runner stops it was restarted or lost:
        // record it as a rescue restart instead of silently continuing.
        if (!stoppingHosts) {
          hostExitBeforeStop.add(p.def.id);
          appendJsonl(eventsPath, {
            at: Date.now(),
            kind: "bridge.start",
            project: p.def.id,
            initial: false,
            exitCode: host.exitCode,
            detail: "bridge exited before the runner stopped it",
          });
        }
      });
    }
    const hostDeadline = Date.now() + cli.startupTimeoutSec * 1000;
    for (;;) {
      let ready = true;
      for (const [id, host] of hostByProject) {
        if (host.exitCode !== null) throw Error(`白板宿主提前退出（${id}, code ${host.exitCode}）`);
        if (!host.out.includes("白板已上线")) ready = false;
      }
      if (ready) break;
      if (Date.now() > hostDeadline) throw Error("等待白板宿主上线超时");
      await sleep(150);
    }
    appendJsonl(eventsPath, { at: new Date().toISOString(), event: "all_hosts_ready" });

    // Wait for TUI prompt and deliver each member's prompt once.
    await Promise.all(Array.from(terminals.values()).map((t) => t.waitPromptReady(cli.startupTimeoutSec * 1000)));
    for (const p of prepared.projects.values()) {
      for (const name of p.def.members) {
        await terminals.get(name)!.sendPrompt(p.def.prompt);
      }
    }
    appendJsonl(eventsPath, { at: new Date().toISOString(), event: "prompts_delivered" });

    // Poll until every goal is terminal, budget exhaustion is confirmed, or timeout.
    const deadline = Date.now() + cli.timeoutSec * 1000;
    let ok = false;
    let graceUntil: number | null = null;
    for (;;) {
      for (const p of prepared.projects.values()) sampleQueuePeak(p, queuePeaks);
      for (const [name, t] of terminals) {
        if (t.exitCode !== null) throw Error(`Neo 成员提前退出：${name}（code ${t.exitCode}）`);
      }
      for (const [id, h] of hostByProject) {
        if (h.exitCode !== null) throw Error(`白板宿主提前退出（${id}, code ${h.exitCode}）`);
      }
      let allTerminal = true;
      let allSucceeded = true;
      for (const p of prepared.projects.values()) {
        const goalsPath = join(p.stateDir, "rooms", "Board", "goals.sqlite");
        const inspected = inspectGoal(goalsPath, p.def.goal);
        if (!inspected) {
          allTerminal = false;
          allSucceeded = false;
          continue;
        }
        goalStates.set(p.def.id, inspected.state);
        goalRaw.set(p.def.id, inspected.raw);
        if (inspected.state === "ACTIVE" || inspected.state === "BLOCKED") {
          allTerminal = false;
          allSucceeded = false;
        } else if (inspected.state !== "SUCCEEDED") {
          allSucceeded = false;
        }
      }
      if (allTerminal) {
        if (allSucceeded) {
          // small grace period so final notices can render, then terminate.
          await sleep(800);
          ok = true;
          break;
        }
        throw Error("目标以非 SUCCEEDED 状态结束：" + JSON.stringify(Object.fromEntries(goalStates)));
      }
      if (proxy.state.exhausted) {
        proxyExhausted = true;
        if (proxy.state.active === 0) {
          if (graceUntil === null) graceUntil = Date.now() + 300;
          if (Date.now() >= graceUntil) throw Error("本轮模型请求预算耗尽，目标尚未 SUCCEEDED");
        }
      }
      if (Date.now() > deadline) throw Error("轮次超时，目标尚未 SUCCEEDED");
      await sleep(400);
    }
    // ok is used only for control; final verification below decides round.ok.
    void ok;
  } catch (err) {
    error = err instanceof Error ? err : Error(String(err));
  } finally {
    await Promise.all(Array.from(terminals.values()).map((t) => t.close().catch(() => ({ exitCode: null, signal: null }))));
    for (const t of terminals.values()) activeTerminals.delete(t);
    stoppingHosts = true;
    await stopHosts(Array.from(hostByProject.values()));
    proxy.stop();
    activeProxies.delete(proxy);
  }

  // Snapshot final goal states (even after failure).
  const goals: Record<string, unknown> = {};
  for (const p of prepared.projects.values()) {
    const goalsPath = join(p.stateDir, "rooms", "Board", "goals.sqlite");
    const inspected = inspectGoal(goalsPath, p.def.goal);
    if (inspected) {
      goalStates.set(p.def.id, inspected.state);
      goalRaw.set(p.def.id, inspected.raw);
      goals[p.def.id] = sanitizeGoal(inspected.raw);
    } else {
      goals[p.def.id] = null;
    }
  }

  // Participant identity map (session UUID -> display name), no transcripts.
  let profiles: Array<{ session: string; name: string | null; mode?: string }> = [];
  try {
    const identity = (await import(join(NEO_SOURCE, "src/mailbox/identity.ts"))) as {
      listProfiles: (root: string) => Array<{ session: string; name: string | null; mode?: string }>;
    };
    for (const p of prepared.projects.values()) profiles.push(...identity.listProfiles(p.mailbox));
  } catch {}
  const profileList = profiles.map((p) => ({ session: p.session, name: p.name, mode: p.mode }));
  const sessionToName = new Map(profiles.map((p) => [p.session, p.name]));

  const byParticipant: Record<string, { forwarded: number; denied: number; rejected: number; statuses: Record<string, number> }> = {};
  for (const name of participants) byParticipant[name] = { forwarded: 0, denied: 0, rejected: 0, statuses: {} };
  for (const r of records) {
    const key = r.participant ?? "(none)";
    const slot = (byParticipant[key] ??= { forwarded: 0, denied: 0, rejected: 0, statuses: {} });
    if (r.outcome === "forwarded" || r.outcome === "upstream_error") slot.forwarded += 1;
    else if (r.outcome === "denied_budget") slot.denied += 1;
    else slot.rejected += 1;
    const statusKey = String(r.status ?? "none");
    slot.statuses[statusKey] = (slot.statuses[statusKey] ?? 0) + 1;
  }

  // Run the repository's read-only independent audit for every SUCCEEDED project.
  const audits: Array<{ project: string; exitCode: number | null; file?: string }> = [];
  const allGoalsSucceeded =
    Object.keys(goals).length === round.projects.length &&
    Object.values(goals).every((g: any) => g?.state === "SUCCEEDED");
  if (allGoalsSucceeded) {
    for (const p of prepared.projects.values()) {
      const args = [join(MVP, "examples/audit-live.ts"), p.def.id];
      if (p.def.markers) args.push(p.def.markers.own, p.def.markers.foreign);
      const run = Bun.spawnSync([BUN, ...args], {
        cwd: ROOT,
        env: { ...process.env, NEO_SOURCE_DIR: NEO_SOURCE, NEO_PROJECTS_FILE: prepared.projectsFile },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      });
      const out = redact(run.stdout.toString() + (run.stderr.toString() ? "\n" + run.stderr.toString() : ""));
      const file = join(roundEvidence, `audit-${p.def.id}.json`);
      writeFileSync(file, out.slice(0, 200_000), { mode: 0o600 });
      audits.push({ project: p.def.id, exitCode: run.exitCode, file });
    }
  }
  const auditsOk = audits.every((a) => a.exitCode === 0);

  const hostExits: Record<string, number | null> = {};
  for (const [id, h] of hostByProject) hostExits[id] = h.exitCode;
  const memberExits: Record<string, number | null> = {};
  for (const [name, t] of terminals) memberExits[name] = t.exitCode;

  // Shared baseline judgement (same evaluateBaseline rules as the offline suite).
  const codeFingerprintAtEnd = sourceFingerprint(MVP, BASELINE_SOURCES);
  const gitAtEnd = gitVersion();
  const journal = readJournalLines(eventsPath);
  const sessionByName = new Map<string, string>();
  for (const p of profileList) if (p.name) sessionByName.set(p.name, p.session);
  const baselineProjects: OnlineProjectEvaluation[] = [];
  for (const p of prepared.projects.values()) {
    const roomDir = join(p.stateDir, "rooms", "Board");
    const checkArg = p.def.serveArgs[p.def.serveArgs.indexOf("--check") + 1];
    const checker = hostCheck(join(ROOT, checkArg));
    const projectJournal = journal.filter((e) => e.project === undefined || e.project === p.def.id);
    if (gitAtStart.sha !== gitAtEnd.sha || gitAtStart.dirty !== gitAtEnd.dirty)
      projectJournal.push({
        kind: "violation",
        code: "code-changed",
        detail: "git version changed " + JSON.stringify(gitAtStart) + " -> " + JSON.stringify(gitAtEnd),
      });
    const usageRecords = records.filter((r) => r.participant && p.def.members.includes(r.participant));
    baselineProjects.push(
      evaluateOnlineProject(p.def.id, {
        goal: p.def.goal,
        roomDir,
        sessionsDir: join(p.stateDir, "sessions"),
        participants: p.def.members.map((name) => sessionByName.get(name) ?? "missing:" + name),
        params: fixedParams(p.def),
        startedAt: roundStartedMs,
        endedAt: Date.now(),
        codeFingerprint,
        codeFingerprintAtEnd,
        queuePeak: queuePeaks.get(p.def.id) ?? 0,
        usage: {
          calls: usageRecords.length,
          prompt: 0,
          completion: 0,
          reasoning: 0,
          cacheRead: 0,
        },
        journal: projectJournal,
        exportDir: join(roundEvidence, "export-" + p.def.id),
        recheck: (artifact, version) => {
          try {
            const result = checker.verify!({
              goal: p.def.goal,
              task: null,
              submissions: [{ artifact, version }],
            } as any);
            return result.ok === true && result.evidence.includes(version + " PASS");
          } catch {
            return false;
          }
        },
      }),
    );
  }
  const baselineOk =
    baselineProjects.length === round.projects.length && baselineProjects.every((b) => b.ok);

  const summary = {
    round: round.id,
    title: round.title,
    ok: error === null && allGoalsSucceeded && auditsOk && baselineOk && Object.keys(goals).length > 0,
    startedAt,
    endedAt: new Date().toISOString(),
    error: error ? redact(error.message) : null,
    maxRequestsPerRound: cli.maxRequests,
    sandbox: sandboxRecord(),
    git: { start: gitAtStart, end: gitAtEnd },
    codeFingerprint,
    codeFingerprintAtEnd,
    baseline: {
      ok: baselineOk,
      rule: "evaluateBaseline (shared with mvp/test-case/baseline)",
      projects: baselineProjects.map((b) => ({
        project: b.project,
        ok: b.ok,
        failures: b.failures.map((f) => ({ code: f.code, detail: redactSecrets(f.detail) })),
        checks: b.evaluation.checks,
        public: publicSummary(b.facts, b.evaluation),
      })),
    },
    requests: {
      forwarded: proxy.state.forwarded,
      denied: proxy.state.denied,
      rejected: proxy.state.rejected,
      exhausted: proxy.state.exhausted,
      byParticipant,
    },
    proxyExhausted,
    goals,
    profiles: profileList,
    sessionToName: Object.fromEntries(sessionToName),
    hostExitCodes: hostExits,
    memberExitCodes: memberExits,
    audits,
    prompts: round.projects.map((p) => ({ project: p.id, promptSha256: sha256(p.prompt), prompt: p.prompt })),
    evidence: {
      requestsLedger: requestsPath,
      eventsLedger: eventsPath,
    },
    rawStateDirectory: prepared.dir,
    note: "Evidence files are redacted. Raw Neo sessions/mailboxes remain only in this isolated run directory; do not share them with credentials or databases.",
  };
  writeFileSync(join(roundEvidence, "summary.json"), JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });
  return { ok: summary.ok, summary };
}

function sampleQueuePeak(
  p: { def: ProjectDef; stateDir: string },
  peaks: Map<string, number>,
) {
  const boardDb = join(p.stateDir, "rooms", "Board", "board.sqlite");
  if (!existsSync(boardDb)) return;
  try {
    const db = openReadOnlyDatabase(boardDb);
    try {
      const n =
        db
          .query<{ n: number }, []>("SELECT count(*) n FROM jobs WHERE state IN ('ready','running')")
          .get()?.n ?? 0;
      if (n > (peaks.get(p.def.id) ?? 0)) peaks.set(p.def.id, n);
    } finally {
      db.close();
    }
  } catch {
    // Board may still be creating its tables.
  }
}

function sandboxRecord() {
  const choice: SandboxChoice = chooseSandbox();
  return { kind: choice.kind, label: choice.label, sandboxed: choice.sandboxed, reason: choice.reason };
}

async function main(): Promise<void> {
  const cli = parseCli();
  if (!cli.online && !cli.plan) {
    console.error("需要 --online 才会启动在线模型进程；离线检查请用 --plan。\n");
    console.error(USAGE);
    process.exit(2);
  }
  if (!existsSync(join(NEO_SOURCE, "src/index.ts"))) throw Error("找不到 Neo 源码，请设置 NEO_SOURCE_DIR");
  const selection = await selectMiniMaxProvider(NEO_SOURCE, join(import.meta.dir, "specs"), cli.provider);
  const plan = {
    mode: cli.plan ? "plan" : "online",
    provider: safeProviderInfo(selection),
    maxRequestsPerRound: cli.maxRequests,
    timeoutSec: cli.timeoutSec,
    rounds: plannedRounds(cli).map((r) => ({
      id: r.id,
      title: r.title,
      projects: r.projects.map((p) => ({ id: p.id, goal: p.goal, members: p.members })),
      sharedCap: cli.maxRequests,
    })),
  };
  if (cli.plan) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  const sandbox = chooseSandbox();
  console.error(`sandbox: ${sandbox.label} (${sandbox.reason})`);
  installSignalCleanup();

  let runRoot: string;
  if (cli.out) {
    const dir = resolve(cli.out);
    if (existsSync(dir)) throw Error("--out 目录已存在，请指定全新的隔离目录");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    runRoot = realpathSync(dir);
  } else {
    mkdirSync(DATA, { recursive: true, mode: 0o700 });
    runRoot = realpathSync(mkdtempSync(join(DATA, "baseline-")));
  }
  const evidenceRoot = join(runRoot, "evidence");
  mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });

  const summaries: Array<{ ok: boolean; summary: Record<string, unknown> }> = [];
  const runStarted = new Date().toISOString();
  for (const round of plannedRounds(cli)) {
    const result = await runRound(round, runRoot, evidenceRoot, selection, cli);
    summaries.push(result);
    console.log(
      `[${round.id}] ${result.ok ? "PASS" : "FAIL"} requests=${(result.summary as any).requests.forwarded}/${cli.maxRequests} denied=${(result.summary as any).requests.denied} goals=${JSON.stringify(Object.fromEntries(Object.entries((result.summary as any).goals).map(([k, v]: any) => [k, v?.state ?? null])))}`,
    );
    if ((result.summary as any).error) console.log(`[${round.id}] error: ${(result.summary as any).error}`);
  }
  const overall = {
    at: runStarted,
    finishedAt: new Date().toISOString(),
    worktree: ROOT,
    neoSource: NEO_SOURCE,
    provider: safeProviderInfo(selection),
    maxRequestsPerRound: cli.maxRequests,
    runRoot,
    evidenceRoot,
    redacted: true,
    sandbox: sandboxRecord(),
    ok: summaries.every((s) => s.ok),
    rounds: summaries.map((s) => s.summary),
  };
  const summaryFile = join(evidenceRoot, "run-summary.json");
  writeFileSync(summaryFile, JSON.stringify(overall, null, 2) + "\n", { mode: 0o600 });
  console.log("runRoot: " + runRoot);
  console.log("evidence: " + summaryFile);
  console.log("overall: " + (overall.ok ? "PASS" : "FAIL"));
  if (!overall.ok) process.exitCode = 1;
}

await main();
