#!/usr/bin/env bun
import { dirname, join, resolve } from "node:path";
import { createBuiltinSimulatedRegistry } from "./src/action-journal";
import { parseArgs } from "node:util";
import {
  DEFAULT_MAX_CONCURRENCY,
  ExecHost,
  type HostMode,
} from "./src/exec-host";
import { loadRuntimeConfig } from "./src/runtime-config";
import {
  assertCliDeploymentInjection,
  createBoardDeliverableReviewsProvider,
  createDeliverableHandler,
} from "./src/deliverable";

const usage = `Neo Blackboard · 托管执行服务 CLI (#7)

  bun mvp/exec-host.ts serve --db FILE --project ID --host ID [--actor-root DIR] [--mode on-demand|resident] [--max-concurrency N] [--runtime-config FILE]
  bun mvp/exec-host.ts recover --db FILE --project ID --host ID [--actor-root DIR] [--json]
  bun mvp/exec-host.ts quarantine-list --db FILE --project ID --host ID [--actor-root DIR] [--json]
  bun mvp/exec-host.ts quarantine-clear --db FILE --project ID --host ID --agent ID [--actor-root DIR] [--reason TEXT]
  bun mvp/exec-host.ts quarantine-abandon --db FILE --project ID --host ID --agent ID [--actor-root DIR] [--reason TEXT]

说明：
- 仅在白板已显式迁移至 schema >= v6 时启动，不创建数据库，不隐式升级。
- 使用独立文件锁 <db>.exec/exec.lock（flock），与 client-host 互不排斥。
- 默认按需启动（--mode on-demand），可选常驻模式（--mode resident）。并发上限默认 2。`;

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      db: { type: "string" },
      project: { type: "string" },
      host: { type: "string" },
      "actor-root": { type: "string" },
      mode: { type: "string" },
      "max-concurrency": { type: "string" },
      "runtime-config": { type: "string" },
      agent: { type: "string" },
      reason: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  const [command] = positionals;
  if (values.help || !command) {
    console.log(usage);
    return;
  }
  if (!values.db || !values.project || !values.host) {
    throw Error("missing required flags: --db, --project, --host");
  }

  const dbPath = resolve(values.db);
  const actorRoot = resolve(values["actor-root"] ?? dbPath + ".actors");
  const mode = (values.mode ?? "on-demand") as HostMode;
  if (mode !== "on-demand" && mode !== "resident") {
    throw Error("--mode must be on-demand or resident");
  }
  const maxConcurrency =
    values["max-concurrency"] !== undefined
      ? Number(values["max-concurrency"])
      : DEFAULT_MAX_CONCURRENCY;
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
    throw Error("--max-concurrency must be a positive integer");
  }

  const resolving = command === "quarantine-clear" || command === "quarantine-abandon";
  const runtimeConfig =
    values["runtime-config"] !== undefined
      ? loadRuntimeConfig(values["runtime-config"])
      : undefined;
  const effectiveMaxConcurrency =
    values["max-concurrency"] !== undefined
      ? maxConcurrency
      : (runtimeConfig?.limits?.maxConcurrency ?? maxConcurrency);
  const deployment = runtimeConfig?.deploy !== undefined
    ? {
        getDeliverableReviews: createBoardDeliverableReviewsProvider(),
        onDeliverable: createDeliverableHandler({ host: values.host }),
      }
    : { getDeliverableReviews: createBoardDeliverableReviewsProvider() };
  if (command === "serve") {
    assertCliDeploymentInjection(runtimeConfig?.deploy, deployment);
  }
  const execHost = new ExecHost({
    dbPath,
    project: values.project,
    // Resolution commands treat --host only as a claim; authorization uses the persisted project host.
    host: resolving ? "unverified-cli-caller" : values.host,
    actorRoot,
    mode,
    maxConcurrency: effectiveMaxConcurrency,
    runtimeConfig,
    ...deployment,
    log: (entry) => console.log(JSON.stringify(entry)),
    // §11.2 #3/#4: built-in simulated adapters; the registry opens simulated-external.sqlite lazily,
    // and startup reconciliation only runs when actions.sqlite exists.
    actionsDbPath: join(dirname(dbPath), "actions.sqlite"),
    actionRegistry: createBuiltinSimulatedRegistry(dirname(dbPath)),
  });

  if (command === "quarantine-list") {
    const list = execHost.listQuarantines();
    if (values.json) console.log(JSON.stringify(list, null, 2));
    else if (!list.length) console.log("no quarantined agents");
    else for (const q of list) console.log(q.agent + " " + q.reason + " owner=" + q.owner);
    return;
  }

  if (command === "quarantine-clear") {
    if (!values.agent) throw Error("missing required flag: --agent");
    execHost.clearQuarantine(values.host, values.agent, values.reason);
    console.log(JSON.stringify({ status: "cleared", agent: values.agent }));
    return;
  }

  if (command === "quarantine-abandon") {
    if (!values.agent) throw Error("missing required flag: --agent");
    execHost.abandonSnapshotHistory(values.host, values.agent, values.reason);
    console.log(JSON.stringify({ status: "abandoned", agent: values.agent }));
    return;
  }

  if (command === "recover") {
    const report = execHost.start();
    try {
      if (values.json) console.log(JSON.stringify(report, null, 2));
    } finally {
      await execHost.stop();
    }
    return;
  }

  if (command === "serve") {
    const onSignal = (sig: NodeJS.Signals) => {
      console.log(JSON.stringify({ event: "signal", signal: sig }));
      void execHost.stop();
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    try {
      execHost.start();
      await execHost.waitUntilStopped();
    } finally {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
    }
    return;
  }

  throw Error("unknown command: " + command);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
    process.exitCode = 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
