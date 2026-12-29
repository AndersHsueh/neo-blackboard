import { changes } from "./src/knowledge";
import { join, resolve } from "node:path";
import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { projectById, resolveProject, usageSummary } from "./src/project";
import { hostCheck, positive, usageCap } from "./src/host";
import { Goals } from "./src/goals";
import { Board } from "./src/board";
import { neoMailbox, online, Room, protocol } from "./src/neo/room";

const {
  values: v,
  positionals: [command, ...targets],
} = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    quiet: { type: "boolean" },
    "discussion-limit": { type: "string" },
    task: { type: "string" },
    out: { type: "string" },
    project: { type: "string" },
    goal: { type: "string" },
    objective: { type: "string" },
    check: { type: "string" },
    workspace: { type: "string" },
    suite: { type: "string" },
    duration: { type: "string" },
    usd: { type: "string" },
    tokens: { type: "string" },
    "per-agent": { type: "string" },
    bind: { type: "string", multiple: true },
    reviewer: { type: "string", multiple: true },
    room: { type: "string", default: "Board" },
    mailbox: { type: "string" },
    limit: { type: "string", default: "60" },
  },
});
const project = v.project ? projectById(v.project) : resolveProject();
if (project && v.mailbox) throw Error("project selects mailbox");
const m = await neoMailbox(),
  root = resolve(project?.mailbox ?? v.mailbox ?? m.types.mailboxRoot());
const peers = online(m, root);
const alias = v.room;
if (!/^[A-Za-z][a-zA-Z0-9_-]{0,31}$/.test(alias)) throw Error("invalid room name");
const id = "board-" + alias;
const dir = project
  ? join(project.stateDir, "rooms", alias)
  : join(import.meta.dir, ".data", "rooms", alias + "-" + Bun.hash(root).toString(16));
const selected = (command === "serve" ? targets : []).map((t) => {
  const matches = peers.filter((p) => p.session === t || p.name === t);
  if (matches.length !== 1) throw Error("需要唯一、在线的会话名或 ID " + t);
  return matches[0];
});
if (command === "usage" && project) console.log(JSON.stringify(usageSummary(project, targets[0])));
else if (command === "peers")
  console.table(peers.map(({ session, name, mode, pid }) => ({ session, name, mode, pid })));
else if (command === "export") {
  if (!v.goal || !v.task || !v.out) throw Error("export --goal ID --task ID --out FILE");
  const g = JSON.parse(Goals.inspect(join(dir, "goals.sqlite"), v.goal));
  const t = g.tasks.find((t: { id: string }) => t.id === v.task);
  if (g.state !== "SUCCEEDED" || t?.state !== "ACCEPTED")
    throw Error("expected accepted task and successful goal");
  writeFileSync(v.out, t.submission.artifact, { flag: "wx", mode: 0o600 });
  console.log(t.submission.version, v.out);
} else if (command === "status") console.log(Goals.inspect(join(dir, "goals.sqlite"), v.goal));
else if ((command === "serve" && selected.length) || command === "control") {
  const limit = Number(v.limit);
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error("invalid command limit");
  if (command === "serve" && peers.some((p) => p.session === id))
    throw Error("room already active");
  if (command === "serve" && selected.some((p) => p.mode === "auto-all" || p.session === id))
    throw Error("unsafe room member");
  if ((v.tokens !== undefined || v.usd !== undefined) && !project)
    throw Error("usage cap requires project");
  if (v.usd !== undefined && !project?.pricingUSDPerMillion?.length)
    throw Error("--usd requires pricingUSDPerMillion");
  const exhausted = usageCap(() => usageSummary(project!), v.tokens, v.usd);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const checks = hostCheck(v.check, v.workspace, v.suite, project?.id);
  const goals = new Goals(join(dir, "goals.sqlite"), {
    ...checks,
    reviewers: v.reviewer,
    creators: v.objective ? ["operator"] : undefined,
    maxDurationMs: positive(v.duration, 3600) * 1000,
  });
  if (command === "control") {
    console.log(goals.command("operator", targets.join(" "), crypto.randomUUID()));
    goals.close();
    process.exit(0);
  }
  if (v.objective) {
    if (!v.goal) throw Error("--objective needs --goal");
    goals.command("operator", "GOPEN " + v.goal + " " + v.objective, "open:" + v.goal);
  }
  if (v.goal) console.log(goals.status(v.goal));
  const identities = new Map<string, string>();
  for (const item of v.bind ?? []) {
    const [session, actor, ...extra] = item.split("=");
    if (
      !selected.some((p) => p.session === session) ||
      !actor ||
      actor === "operator" ||
      extra.length ||
      identities.has(session)
    )
      throw Error("--bind sessionId=agentId");
    identities.set(session, actor);
  }

  const board = new Board(join(dir, "board.sqlite"), project?.id ?? id);
  function log(...data: string[]) {
    const row = new Date().toISOString() + "  " + data.join("  ").replace(/[\p{Cc}\p{Cf}]/gu, " ");
    console.log(row);
    appendFileSync(join(dir, "events.log"), row + "\n", { mode: 0o600 });
  }
  const room = new Room(m, root, board, alias, id, selected, log, limit, {
    goals,
    identities,
    goal: v.goal,
    quiet: v.quiet,
    discussionLimit:
      v["discussion-limit"] === undefined ? undefined : positive(v["discussion-limit"], 1),
    perAgent: positive(v["per-agent"], limit),
    exhausted,
  });
  log("白板已上线", alias, ...selected.map((p) => p.name + " " + p.session));
  console.log(protocol + "\nCtrl+C 停止。记录目录 " + dir);
  let nextKnowledge = 0;
  const observed = new Set<string>();
  const tick = () => {
    try {
      room.tick();
      if (project?.knowledge && Date.now() >= nextKnowledge) {
        nextKnowledge = Date.now() + 2000;
        try {
          for (const change of changes(project)) {
            if (observed.has(change.id)) continue;
            board.publish(
              id,
              { topic: "room", type: "knowledge.updated", summary: change.summary },
              "wiki:" + change.id,
            );
            observed.add(change.id);
          }
        } catch (e) {
          log("知识库通知异常", String(e));
          nextKnowledge = Date.now() + 30000;
        }
      }
    } catch (e) {
      console.error("白板异常", e);
      shutdown();
      process.exitCode = 1;
    }
  };
  const timer = setInterval(tick, 300);
  function shutdown() {
    clearInterval(timer);
    room.close();
    board.close();
    goals.close();
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  tick();
} else
  console.log(
    "bun mvp/terminal.ts peers\nbun mvp/terminal.ts serve 名称1 名称2 [--room Board] [--mailbox PATH] [--limit 60] [--project ID] [--goal ID --objective TEXT] [--check trusted.ts]\n" +
      protocol,
  );
