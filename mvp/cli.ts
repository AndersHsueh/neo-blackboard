#!/usr/bin/env bun
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Board } from "./src/board";
import { configureDemo, demoRuntime, startDemo } from "./src/demo";
import type { Fact, Mode } from "./src/types";

const usage = `Neo Blackboard · 本地多 Agent 演示

  bun cli.ts demo [--key KEY]    发布 OpenAPI 示例并处理待运行工作，同一 KEY 可安全重放
  bun cli.ts serve              常驻处理演示项目，按 Ctrl+C 退出
  bun cli.ts publish [--key KEY] 仅发布示例，交给 serve 或 run 处理
  bun cli.ts run                处理已入队的演示任务，直至没有可运行工作
  bun cli.ts status             查看 Agent、订阅、投递和工作成果
  bun cli.ts audit              查看项目审计记录
  bun cli.ts pause AGENT        暂停领取新工作
  bun cli.ts offline AGENT      模拟离线，保留待办
  bun cli.ts resume AGENT       恢复领取资格，交给 serve 或 run 处理待办
  bun cli.ts stop AGENT         取消存量工作，停止接收新工作

  --db FILE       数据库路径（默认 mvp/.data/board.sqlite）
  --project ID    演示项目（默认 demo）
  --json          输出机器可读的 JSON

  演示角色     architect / frontend / backend / qa / observer`;

const modes = new Map<string, Mode>([
  ["pause", "paused"],
  ["offline", "offline"],
  ["resume", "active"],
  ["stop", "stopped"],
]);

// Worker output and failure descriptions are data, including in a terminal.
const plain = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ");

function preview(fact: Fact) {
  try {
    const data = JSON.parse(fact.summary);
    if (fact.type === "schema.ready" && data.openapi) {
      return `OpenAPI ${data.openapi}  ·  ${Object.keys(data.paths).join(", ")}`;
    }
    if (fact.type === "implementation.ready" && data.path) {
      const body = data.required ? "必填 " + data.required.join(", ") : JSON.stringify(data.body);
      return `${data.method} ${data.path}  HTTP ${data.status}  ${body}`;
    }
  } catch {
    /* Summaries may be plain text. */
  }
  return fact.summary;
}

function display(status: ReturnType<Board["status"]>, history: Fact[]) {
  console.log(`\nAgent  ·  ${status.agents.map((a) => `${a.agent} [${a.mode}]`).join("   ")}`);
  console.log(`\n订阅  ·  ${status.subscriptions.length} 条  ·  待路由 ${status.pending}`);
  for (const sub of status.subscriptions) {
    const filters = sub.all.map((f) => `${f.from ?? "*"}/${f.topic}/${f.type}`);
    console.log(`  ${sub.agent.padEnd(10)} ${filters.join(" AND ")}`);
  }
  console.log(`\n成果  ·  ${history.length} 条`);
  for (const fact of history) {
    const source = fact.parents.map((id) => id.slice(0, 8)).join(" + ");
    console.log(
      `  ${fact.id.slice(0, 8)}  ${fact.author.padEnd(10)} ${fact.type}  ${source ? "依赖 " + source : "起点"}`,
    );
    console.log(`            ${plain(preview(fact))}`);
  }
  console.log(`\n投递  ·  ${status.jobs.length} 项`);
  for (const job of status.jobs) {
    console.log(
      `  ${job.id.slice(0, 8)}  ${job.agent.padEnd(10)} ${job.state}  尝试 ${job.attempt} 次  ${plain(job.reason ?? "")}`,
    );
  }
}

async function serve(board: Board, path: string, json = false) {
  configureDemo(board);
  const { promise, resolve: shutdown, reject } = Promise.withResolvers<void>();
  const runtime = demoRuntime(board, reject);
  const stop = () => shutdown();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    runtime.start();
    if (json) console.log(JSON.stringify({ ready: true, project: board.project, path }));
    else
      console.log(
        `Neo Blackboard  ·  ${board.project}  ·  ${path}\n已就绪，等待 publish。按 Ctrl+C 停止调度。`,
      );
    await promise;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await runtime.stop();
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    strict: true,
    options: {
      db: { type: "string" },
      project: { type: "string", default: "demo" },
      key: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, agent] = positionals;
  if (values.help || !command) return console.log(usage);
  const mode = modes.get(command);
  const publish = command === "demo" || command === "publish";
  if (
    (!mode && !publish && !["serve", "run", "status", "audit"].includes(command)) ||
    positionals.length !== (mode ? 2 : 1) ||
    (values.key !== undefined && !publish)
  ) {
    throw new Error("命令或参数无效，请查看 --help");
  }
  const project = values.project;
  const path = values.db ? resolve(values.db) : resolve(import.meta.dir, ".data/board.sqlite");
  if (publish || command === "serve") mkdirSync(dirname(path), { recursive: true });
  else if (!existsSync(path)) throw new Error("找不到数据库，请先运行 demo");
  const board = new Board(path, project);
  try {
    if (command === "serve") return await serve(board, path, values.json);
    if (!publish && !board.status().agents.length) throw new Error("该项目尚未初始化");
    if (mode) board.control(agent, mode);
    const workflow = publish ? startDemo(board, values.key ?? crypto.randomUUID()).workflow : undefined;
    if (command === "publish") {
      if (values.json) return console.log(JSON.stringify({ project, workflow }));
      console.log(`已发布 schema.ready  ·  ${project}  ·  ${workflow}`);
      return;
    }
    if (command === "demo" || command === "run") await demoRuntime(board).drain();
    if (!values.json) console.log(`Neo Blackboard  ·  ${project}  ·  ${path}`);
    if (command === "audit") {
      const audit = board.audit();
      if (values.json) return console.log(JSON.stringify({ project, audit }));
      for (const row of audit) {
        console.log(
          new Date(row.at).toISOString(),
          row.action,
          row.agent ?? "-",
          row.ref ?? "-",
          plain(row.detail),
        );
      }
      return;
    }
    const status = board.status();
    const history = board.history().filter((f) => !workflow || f.workflow === workflow);
    if (workflow) status.jobs = status.jobs.filter((j) => j.workflow === workflow);
    if (values.json) console.log(JSON.stringify({ project, workflow, status, history }));
    else {
      if (workflow) console.log("本次工作流", workflow);
      display(status, history);
    }
    if (command === "demo" || command === "run") {
      const failed =
        status.jobs.some((job) => job.state === "dead" || job.state === "cancelled") ||
        history.some((f) => f.type === "test.failed");
      const passed = new Set(history.filter((f) => f.type === "test.passed").map((f) => f.workflow));
      const waiting = history.some((f) => f.type === "schema.ready" && !passed.has(f.workflow));
      if (failed || waiting) {
        process.exitCode = failed ? 1 : 2;
        if (!values.json)
          console.error(
            failed ? "存在失败或取消的任务，请查看 audit" : "工作流未完成，请检查 Agent 状态和依赖",
          );
      }
    }
  } finally {
    board.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
