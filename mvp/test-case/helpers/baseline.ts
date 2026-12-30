// Unattended four-member delivery baseline: evidence journal, intervention
import { Goals } from "../../src/goals";
// detection and redacted public summary. No model calls and no network.
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type BaselineParams = {
  limit: number;
  perAgent: number;
  discussionLimit: number;
  goalMaxCommands: number;
  goalMaxDurationMs: number;
  leaseMs: number;
  queuePeakCap: number;
};
export type ObservedBudget = {
  goalMaxCommands: number;
  goalMaxDurationMs: number;
  leaseMs: number;
};
export type BridgeStart = {
  at: number;
  initial: boolean;
  params?: Pick<BaselineParams, "limit" | "perAgent" | "discussionLimit">;
};
export type FailureCode =
  | "budget-changed"
  | "restart-rescue"
  | "proxy-sign"
  | "code-changed"
  | "goal-not-succeeded"
  | "review-not-independent"
  | "artifact-mismatch"
  | "terminal-read-missing"
  | "terminal-notice-missing"
  | "queue-peak-exceeded"
  | "no-participants";
export type BaselineFailure = { code: FailureCode; detail: string };
export type BaselineFacts = {
  goal: string;
  participants: string[];
  params: BaselineParams;
  observedBudget: ObservedBudget | null;
  startedAt: number;
  endedAt: number;
  codeFingerprint: string;
  codeFingerprintAtEnd: string;
  queuePeak: number;
  retries: number;
  usage: { calls: number; prompt: number; completion: number; reasoning: number; cacheRead: number };
  operatorActions: { actor: string; op: string; at: number }[];
  bridgeStarts: BridgeStart[];
  recordedFailures: BaselineFailure[];
  goalState: string;
  task?: { id: string; state: string; author?: string; reviewer?: string; version?: string };
  result?: { actor: string; verification: string };
  reads: { participant: string; sawTerminal: boolean; sawVersion: boolean }[];
  export?: { version: string; sha256: string; acceptedSha256: string; verifierPassed: boolean };
};
export type BaselineEvaluation = {
  ok: boolean;
  failures: BaselineFailure[];
  checks: {
    goalState: string;
    acceptedVersion?: string;
    participants: number;
    queuePeak: number;
    retries: number;
    operatorSetup: number;
    operatorInterventions: number;
    bridgeStarts: number;
  };
};

// Trusted files whose mid-run change must fail the baseline (relative to mvp/).
export const BASELINE_SOURCES = [
  "src/board.ts",
  "src/goals.ts",
  "src/host.ts",
  "src/neo/room.ts",
  "test-case/helpers/baseline.ts",
  "terminal.ts",
  "examples/check-timer.ts",
  "examples/check-delivery.ts",
  "examples/sandbox.ts",
  "examples/run-baseline.ts",
  "examples/baseline/config.ts",
  "examples/baseline/network-guard.ts",
  "examples/baseline/proxy.ts",
  "examples/baseline/pty.ts",
  "examples/audit-live.ts",
  "src/neo/actor.ts",
  "src/neo/worker.ts",
];

export function sourceFingerprint(root: string, files: readonly string[] = BASELINE_SOURCES) {
  const hash = new Bun.CryptoHasher("sha256");
  for (const file of [...files].sort()) {
    const path = resolve(root, file);
    const body = existsSync(path) ? readFileSync(path) : Buffer.from("<missing>");
    hash.update(file + "\0" + new Bun.CryptoHasher("sha256").update(body).digest("hex") + "\n");
  }
  return hash.digest("hex");
}

// Append-only JSONL journal written next to the raw SQLite evidence.
export class BaselineJournal {
  readonly file: string;
  constructor(readonly dir: string) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.file = join(this.dir, "evidence.jsonl");
  }
  append(event: Record<string, unknown>) {
    appendFileSync(this.file, JSON.stringify({ at: Date.now(), ...event }) + "\n", { mode: 0o600 });
  }
  read(): Record<string, any>[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, any>);
  }
}

export function readOperatorActions(goalsDb: string) {
  const db = new Database(goalsDb, { readonly: true });
  try {
    return db
      .query<{ actor: string; op: string; at: number }, []>(
        "SELECT actor, upper(substr(command,1,instr(command,' ')-1)) AS op, at FROM goal_commands WHERE actor='operator' ORDER BY rowid",
      )
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

export function readObservedBudget(goalsDb: string): ObservedBudget | null {
  const db = new Database(goalsDb, { readonly: true });
  try {
    const row = db
      .query<{ value: string }, []>("SELECT value FROM goal_policy WHERE id=1")
      .get();
    if (!row) return null;
    const policy = JSON.parse(row.value);
    return {
      goalMaxCommands: policy.maxCommands,
      goalMaxDurationMs: policy.maxDurationMs,
      leaseMs: policy.leaseMs,
    };
  } finally {
    db.close();
  }
}

// Recorded policy-mismatch attempts (e.g. restarting a bridge with a higher
// budget) are captured here without continuing the run.
function sameFields(a: Record<string, unknown>, b: Record<string, unknown>) {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  return (
    keysA.length === keysB.length &&
    keysA.every((key, index) => key === keysB[index] && Object.is(a[key], b[key]))
  );
}

export function tryBudgetChange(
  goalsDb: string,
  params: BaselineParams,
  changed: Partial<ObservedBudget>,
  journal: BaselineJournal,
) {
  const fixed = {
    goalMaxCommands: params.goalMaxCommands,
    goalMaxDurationMs: params.goalMaxDurationMs,
    leaseMs: params.leaseMs,
  };
  const next = { ...fixed, ...changed };
  const failure: BaselineFailure = {
    code: "budget-changed",
    detail: "operator attempted budget " + JSON.stringify(fixed) + " -> " + JSON.stringify(next),
  };
  if (sameFields(fixed, next)) return { changed: false, failure };
  journal.append({ kind: "violation", ...failure });
  return { changed: true, failure };
}

export function evaluateBaseline(facts: BaselineFacts): BaselineEvaluation {
  const failures: BaselineFailure[] = [...facts.recordedFailures];
  const params = facts.params;
  const budget = facts.observedBudget;
  if (!budget) {
    failures.push({ code: "budget-changed", detail: "observed budget missing" });
  } else {
    const fixed: ObservedBudget = {
      goalMaxCommands: params.goalMaxCommands,
      goalMaxDurationMs: params.goalMaxDurationMs,
      leaseMs: params.leaseMs,
    };
    if (!sameFields(fixed, budget))
      failures.push({
        code: "budget-changed",
        detail: "fixed " + JSON.stringify(fixed) + " observed " + JSON.stringify(budget),
      });
  }
  const operatorInterventions = facts.operatorActions.filter((a) => a.op !== "GOPEN");
  for (const action of operatorInterventions)
    failures.push({
      code: "proxy-sign",
      detail: "operator issued " + action.op + " at " + action.at,
    });
  if (!facts.result)
    failures.push({ code: "goal-not-succeeded", detail: "final result missing" });
  else {
    if (!facts.result.actor || !facts.result.verification)
      failures.push({ code: "goal-not-succeeded", detail: "final result incomplete" });
    if (facts.result.actor === "operator")
      failures.push({ code: "proxy-sign", detail: "goal result actor is operator" });
    else if (facts.result.actor && !facts.participants.includes(facts.result.actor))
      failures.push({
        code: "proxy-sign",
        detail: "final verifier " + facts.result.actor + " is not a participant",
      });
  }
  if (facts.bridgeStarts.length === 0)
    failures.push({ code: "restart-rescue", detail: "bridge start not recorded" });
  for (const start of facts.bridgeStarts.filter((b) => !b.initial))
    failures.push({ code: "restart-rescue", detail: "bridge restarted at " + start.at });
  if (facts.bridgeStarts.length > 1)
    failures.push({
      code: "restart-rescue",
      detail: facts.bridgeStarts.length + " bridge starts in one baseline run",
    });
  for (const start of facts.bridgeStarts) {
    if (!start.params) {
      failures.push({ code: "budget-changed", detail: "bridge start parameters missing" });
      continue;
    }
    const fixed = { limit: params.limit, perAgent: params.perAgent, discussionLimit: params.discussionLimit };
    if (!sameFields(fixed, start.params))
      failures.push({
        code: "budget-changed",
        detail: "room parameters changed to " + JSON.stringify(start.params),
      });
  }
  if (!facts.codeFingerprint?.trim() || !facts.codeFingerprintAtEnd?.trim())
    failures.push({ code: "code-changed", detail: "code fingerprint missing" });
  else if (facts.codeFingerprint !== facts.codeFingerprintAtEnd)
    failures.push({
      code: "code-changed",
      detail: facts.codeFingerprint + " -> " + facts.codeFingerprintAtEnd,
    });
  if (!Number.isFinite(facts.queuePeak) || facts.queuePeak > params.queuePeakCap)
    failures.push({
      code: "queue-peak-exceeded",
      detail: "queue peak " + facts.queuePeak + " > cap " + params.queuePeakCap,
    });
  if (facts.goalState !== "SUCCEEDED")
    failures.push({ code: "goal-not-succeeded", detail: "state " + facts.goalState });
  const task = facts.task;
  if (!task)
    failures.push({ code: "goal-not-succeeded", detail: "no accepted task recorded" });
  else {
    if (task.state !== "ACCEPTED")
      failures.push({ code: "goal-not-succeeded", detail: "task " + task.id + " state " + task.state });
    if (!task.author || !task.reviewer || task.author === task.reviewer)
      failures.push({
        code: "review-not-independent",
        detail: "author " + task.author + " reviewer " + task.reviewer,
      });
    if (!task.version)
      failures.push({ code: "artifact-mismatch", detail: "accepted version missing" });
    if (task.version && facts.result && !facts.result.verification.includes(task.version))
      failures.push({
        code: "artifact-mismatch",
        detail: "final evidence does not mention " + task.version,
      });
    if (task.author && facts.result?.actor === task.author)
      failures.push({ code: "review-not-independent", detail: "author performed final verification" });
  }
  const exported = facts.export;
  if (!exported)
    failures.push({ code: "artifact-mismatch", detail: "export not recorded" });
  else {
    if (!task?.version || exported.version !== task.version)
      failures.push({
        code: "artifact-mismatch",
        detail: "export version " + exported.version + " != accepted " + task?.version,
      });
    if (!exported.sha256?.trim() || !exported.acceptedSha256?.trim())
      failures.push({ code: "artifact-mismatch", detail: "export sha256 missing" });
    else if (exported.sha256 !== exported.acceptedSha256)
      failures.push({ code: "artifact-mismatch", detail: "export sha256 differs from accepted artifact" });
    if (!exported.verifierPassed)
      failures.push({ code: "artifact-mismatch", detail: "independent verifier did not PASS the export" });
  }
  if (facts.participants.length === 0)
    failures.push({ code: "no-participants", detail: "no participants listed" });
  const seenParticipants = new Set<string>();
  for (const participant of facts.participants) {
    if (seenParticipants.has(participant))
      failures.push({ code: "no-participants", detail: "duplicate participant " + participant });
    seenParticipants.add(participant);
  }
  for (const participant of facts.participants) {
    const read = facts.reads.find((r) => r.participant === participant);
    if (!read) {
      failures.push({ code: "terminal-read-missing", detail: participant + " did not re-read terminal state" });
      failures.push({ code: "terminal-notice-missing", detail: participant + " receipt not checked" });
      continue;
    }
    if (!read.sawTerminal)
      failures.push({ code: "terminal-notice-missing", detail: participant + " never received terminal notice" });
    if (!read.sawVersion)
      failures.push({ code: "terminal-read-missing", detail: participant + " STATUS missing terminal version" });
  }
  return {
    ok: failures.length === 0,
    failures,
    checks: {
      goalState: facts.goalState,
      acceptedVersion: task?.version,
      participants: facts.participants.length,
      queuePeak: facts.queuePeak,
      retries: facts.retries,
      operatorSetup: facts.operatorActions.filter((a) => a.op === "GOPEN").length,
      operatorInterventions: operatorInterventions.length,
      bridgeStarts: facts.bridgeStarts.length,
    },
  };
}

export function redactSecrets(text: string) {
  return text
    .replace(/token=\S+/gi, "token=<redacted>")
    .replace(/Bearer\s+\S+/gi, "Bearer <redacted>")
    .replace(/\bsk-[A-Za-z0-9_-]+/g, "<redacted>")
    .replace(/(password|secret|api[_-]?key)\s*[=:]\s*\S+/gi, "$1=<redacted>");
}

// Public record for online verification: version, params, counts and operator
// verbs only. No artifact text, command bodies, credentials or session IDs.
export function publicSummary(facts: BaselineFacts, evaluation: BaselineEvaluation) {
  return {
    goal: facts.goal,
    state: facts.goalState,
    ok: evaluation.ok,
    params: facts.params,
    quota: {
      roomCommands: facts.params.limit,
      perAgent: facts.params.perAgent,
      goalCommands: facts.params.goalMaxCommands,
    },
    participants: facts.participants.map((_, index) => "member-" + (index + 1)),
    queuePeak: facts.queuePeak,
    retries: facts.retries,
    usage: facts.usage,
    codeVersion: facts.codeFingerprint,
    codeVersionAtEnd: facts.codeFingerprintAtEnd,
    acceptedVersion: evaluation.checks.acceptedVersion,
    operatorActions: facts.operatorActions.map((action) => ({ op: action.op, at: action.at })),
    failures: evaluation.failures.map((failure) => ({
      code: failure.code,
      detail: redactSecrets(failure.detail),
    })),
  };
}

// Writes the evaluation next to the untouched raw evidence (sqlite, journal).
export function writeReport(dir: string, facts: BaselineFacts, evaluation: BaselineEvaluation) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const evidence = join(dir, "evidence.json");
  const report = join(dir, "report.json");
  writeFileSync(evidence, JSON.stringify(facts, null, 2) + "\n", { mode: 0o600 });
  writeFileSync(
    report,
    JSON.stringify({ evaluation, public: publicSummary(facts, evaluation) }, null, 2) + "\n",
    { mode: 0o600 },
  );
  return { evidence, report };
}

// ---------------------------------------------------------------------------
// Online baseline: build BaselineFacts from the persisted state of one live
// project so the online summary is judged by the same evaluateBaseline rules as
// the offline suite (no operator exemption for any goal, timer included).

export type OnlineJournalEvent = Record<string, any>;

export type OnlineCollectInput = {
  goal: string;
  roomDir: string;
  /** Neo session ids of the members of this project. */
  participants: string[];
  /** Neo sessions directory (stateDir/sessions); STATUS replies land in the member transcripts. */
  sessionsDir?: string;
  params: BaselineParams;
  startedAt: number;
  endedAt: number;
  codeFingerprint: string;
  codeFingerprintAtEnd: string;
  queuePeak: number;
  usage?: BaselineFacts["usage"];
  /** Runner journal (events.jsonl of the round): bridge.start and violation events. */
  journal: OnlineJournalEvent[];
  /** Directory where the accepted artifact is exported for comparison. */
  exportDir: string;
  /** Independent re-check of the exported artifact by the trusted host checker. */
  recheck?: (artifact: string, version: string) => boolean;
};

const sha256Hex = (data: string | Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");

export function readJournalLines(file: string) {
  if (!existsSync(file)) return [] as Record<string, any>[];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

export function collectOnlineFacts(input: OnlineCollectInput): BaselineFacts {
  const goalsDb = join(input.roomDir, "goals.sqlite");
  const boardDb = join(input.roomDir, "board.sqlite");
  const recordedFailures: BaselineFailure[] = input.journal
    .filter((e) => e.kind === "violation" && typeof e.code === "string")
    .map((e) => ({ code: e.code as FailureCode, detail: String(e.detail ?? "") }));
  const bridgeStarts: BridgeStart[] = input.journal
    .filter((e) => e.kind === "bridge.start")
    .map((e) => ({ at: Number(e.at), initial: e.initial === true, params: e.params }));

  let snapshot: any = null;
  if (existsSync(goalsDb)) {
    try {
      snapshot = JSON.parse(Goals.inspect(goalsDb, input.goal));
    } catch {
      snapshot = null;
    }
  } else {
    recordedFailures.push({ code: "goal-not-succeeded", detail: "goals database missing" });
  }
  const tasks: any[] = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const task = tasks.find((t) => t.state === "ACCEPTED") ?? tasks[0];
  const version: string | undefined = task?.submission?.version;

  // Terminal notice delivery: goal notices are published by the bridge as board
  // events and delivered to members as jobs.
  const terminalBody = "Goal " + input.goal + " SUCCEEDED";
  const delivered = new Map<string, string[]>();
  let retries = 0;
  if (existsSync(boardDb)) {
    const db = new Database(boardDb, { readonly: true });
    try {
      const rows = db
        .query<{ agent: string; fact: string }, []>(
          "SELECT j.agent AS agent, e.fact AS fact FROM jobs j JOIN events e ON e.id = json_extract(j.inputs,'$[0]') WHERE j.state='done'",
        )
        .all();
      for (const row of rows) {
        let summary = "";
        try {
          summary = String(JSON.parse(row.fact).summary ?? "");
        } catch {}
        const list = delivered.get(row.agent) ?? [];
        list.push(summary);
        delivered.set(row.agent, list);
      }
      retries =
        db.query<{ n: number }, []>("SELECT count(*) n FROM jobs WHERE attempt > 1").get()?.n ?? 0;
    } catch (error) {
      recordedFailures.push({ code: "terminal-notice-missing", detail: "board unreadable: " + String(error) });
    } finally {
      db.close();
    }
  }
  // Terminal time: when the FINISH that ended the goal was journaled.
  let terminalAt: number | undefined;
  if (existsSync(goalsDb)) {
    const db = new Database(goalsDb, { readonly: true });
    try {
      const rows = db
        .query<{ command: string; result: string; at: number }, []>(
          "SELECT command, result, at FROM goal_commands ORDER BY rowid",
        )
        .all();
      terminalAt = rows
        .filter((r) => /^FINISH\b/i.test(r.command.trim()) && /SUCCEEDED/.test(r.result))
        .map((r) => r.at)
        .pop();
    } finally {
      db.close();
    }
  }
  const reads = input.participants.map((participant) => ({
    participant,
    sawTerminal: (delivered.get(participant) ?? []).some((body) => body.includes(terminalBody)),
    sawVersion:
      !!version &&
      terminalAt !== undefined &&
      statusRereadAfter(input.sessionsDir, participant, input.goal, version, terminalAt),
  }));

  let exported: BaselineFacts["export"];
  if (task?.submission && version) {
    mkdirSync(input.exportDir, { recursive: true, mode: 0o700 });
    const exportPath = join(input.exportDir, input.goal + ".artifact");
    writeFileSync(exportPath, task.submission.artifact, { mode: 0o600 });
    const bytes = readFileSync(exportPath);
    const rechecked = input.recheck ? input.recheck(task.submission.artifact, version) : false;
    exported = {
      version,
      sha256: sha256Hex(bytes),
      acceptedSha256: sha256Hex(task.submission.artifact),
      verifierPassed:
        rechecked &&
        String(task.review?.verification ?? "").includes(version + " PASS") &&
        String(snapshot?.result?.verification ?? "").includes(version + " PASS"),
    };
  }

  return {
    goal: input.goal,
    participants: input.participants,
    params: input.params,
    observedBudget: existsSync(goalsDb) ? readObservedBudget(goalsDb) : null,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    codeFingerprint: input.codeFingerprint,
    codeFingerprintAtEnd: input.codeFingerprintAtEnd,
    queuePeak: input.queuePeak,
    retries,
    usage: input.usage ?? { calls: 0, prompt: 0, completion: 0, reasoning: 0, cacheRead: 0 },
    operatorActions: existsSync(goalsDb) ? readOperatorActions(goalsDb) : [],
    bridgeStarts,
    recordedFailures,
    goalState: snapshot?.state ?? "MISSING",
    task: task
      ? {
          id: task.id,
          state: task.state,
          author: task.submission?.author,
          reviewer: task.review?.actor,
          version,
        }
      : undefined,
    result: snapshot?.result
      ? { actor: snapshot.result.actor, verification: String(snapshot.result.verification ?? "") }
      : undefined,
    reads,
    export: exported,
  };
}

export type OnlineProjectEvaluation = {
  project: string;
  ok: boolean;
  failures: BaselineFailure[];
  evaluation: BaselineEvaluation;
  facts: BaselineFacts;
};

/** Judge one online project with the shared baseline rules. */
export function evaluateOnlineProject(project: string, input: OnlineCollectInput): OnlineProjectEvaluation {
  const facts = collectOnlineFacts(input);
  const evaluation = evaluateBaseline(facts);
  return { project, ok: evaluation.ok, failures: evaluation.failures, evaluation, facts };
}

// ---------------------------------------------------------------------------
// STATUS re-read detection from a member's Neo session transcript.
//
// Depends on neo 0535b20 (/workspace/nb-eval/base/neo). Session file format
// (neo src/session.ts, SessionFile): { version: 1, meta: {...}, messages: Message[] },
// stored at <stateDir>/sessions/<session id>.json. Message (neo src/llm/types.ts):
//   assistant tool call: messages[i].role === "assistant",
//     messages[i].tool_calls[k] = { id, type: "function", function: { name, arguments } }
//     where arguments is a JSON string.
//   tool result: messages[j].role === "tool", messages[j].tool_call_id === id,
//     messages[j].name, messages[j].content.
// Messages carry no timestamps.
//
// A member asks the board for STATUS by calling send_message (neo
// src/tools/mailbox.ts) with arguments { target: "Board", body: "STATUS ..." }.
// The tool result only confirms delivery: "已投递到 ..., 消息 id=<env.id>。".
// The board answers with a mailbox message "白板 STATUS <result>\n请求 <env.id>"
// (blackboard src/neo/room.ts), injected as a user message framed by
// formatIncomingFrame (neo src/mailbox/inbound.ts):
//   <跨会话消息 id="..." from="..." session="..." mode="..." sent_at="<ISO>">\n<body>\n</跨会话消息>
// So the "corresponding tool result" is tied to the call through env.id, and
// its sent_at gives the time used to require the re-read after the terminal time.
//
// Board identity: terminal.ts defaults the room to "Board" and sets the host id
// to "board-" + room. Room registers that identity with name = room (neo
// src/mailbox/identity.ts createIdentity). neo Mailbox.resolvePeer accepts the
// exact session id or the name, so the target must be "Board" or "board-Board".
// The reply frame's session is the sender profile's session ("board-Board") and
// from is "@" + sender name ("@Board") (neo src/mailbox/inbound.ts senderLabel).
const BOARD_NAME = "Board";
const BOARD_SESSION = "board-" + BOARD_NAME;

// Attributes of the outer frame, in the order formatIncomingFrame writes them.
const FRAME_HEADER =
  /^id="([^"]*)" from="([^"]*)" session="([^"]*)" mode="([^"]*)" sent_at="([^"]*)"(?: reply_to="[^"]*")?(?: exec="[^"]*")?$/;

// The board returns one task (STATUS goal task) or the whole goal with tasks[]
// (STATUS goal). Only the accepted task's own submission.version counts.
function statusHasAcceptedVersion(result: unknown, goal: string, version: string): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const obj = result as Record<string, any>;
  const accepted = (task: any) =>
    !!task &&
    typeof task === "object" &&
    task.state === "ACCEPTED" &&
    !!task.submission &&
    typeof task.submission === "object" &&
    task.submission.version === version;
  if (Array.isArray(obj.tasks)) return obj.id === goal && obj.tasks.some(accepted);
  return accepted(obj);
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part) => (part && typeof part === "object" && (part as any).type === "text" ? String((part as any).text ?? "") : ""))
      .join("");
  return "";
}

export function statusRereadAfter(
  sessionsDir: string | undefined,
  participant: string,
  goal: string,
  version: string,
  terminalAt: number,
): boolean {
  if (!sessionsDir) return false;
  const file = join(sessionsDir, participant + ".json");
  if (!existsSync(file)) return false;
  let messages: any[];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed?.messages)) return false;
    messages = parsed.messages;
  } catch {
    return false;
  }
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    for (const call of m.tool_calls) {
      if (call?.type !== "function" || call?.function?.name !== "send_message") continue;
      let args: any;
      try {
        args = JSON.parse(String(call.function.arguments ?? ""));
      } catch {
        continue;
      }
      const target = typeof args?.target === "string" ? args.target.trim() : "";
      if (target !== BOARD_NAME && target !== BOARD_SESSION) continue;
      const body = typeof args?.body === "string" ? args.body.trim() : "";
      const statusCmd = /^STATUS(?:\s+(\S+))?(?:\s+(\S+))?$/i.exec(body);
      if (!statusCmd) continue;
      if (statusCmd[1] && statusCmd[1] !== goal) continue;
      // Corresponding tool result: delivery confirmation carrying the message id.
      const toolResult = messages
        .slice(i + 1)
        .find((x) => x?.role === "tool" && x.tool_call_id === call.id && x.name === "send_message");
      if (!toolResult) continue;
      const idMatch = /消息 id=([^\s。]+)。/.exec(messageText(toolResult.content));
      if (!idMatch) continue;
      const requestId = idMatch[1]!;
      // Board reply to exactly this request, delivered as an incoming message.
      for (let j = i + 1; j < messages.length; j++) {
        const reply = messages[j];
        if (reply?.role !== "user") continue;
        const text = messageText(reply.content);
        const frame = /<跨会话消息 ([^>]*)>\n([\s\S]*?)\n<\/跨会话消息>/.exec(text);
        if (!frame) continue;
        const header = FRAME_HEADER.exec(frame[1]!);
        if (!header) continue;
        if (header[2] !== "@" + BOARD_NAME || header[3] !== BOARD_SESSION) continue;
        const replyBody = frame[2]!;
        const prefix = "白板 STATUS ";
        if (!replyBody.startsWith(prefix)) continue;
        const trailer = "\n请求 " + requestId;
        if (!replyBody.endsWith(trailer)) continue;
        const at = Date.parse(header[5]!);
        if (!Number.isFinite(at) || at < terminalAt) continue;
        let result: unknown;
        try {
          result = JSON.parse(replyBody.slice(prefix.length, replyBody.length - trailer.length));
        } catch {
          continue;
        }
        if (!statusHasAcceptedVersion(result, goal, version)) continue;
        return true;
      }
    }
  }
  return false;
}
