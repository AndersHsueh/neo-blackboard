#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { Board } from "./src/board";
import { ClientRegistry, writeSecretFileStrict } from "./src/client-auth";
import { ClientGateway } from "./src/client-gateway";
import { Goals } from "./src/goals";
import { KnowledgeHandover } from "./src/handover";
import { Membership } from "./src/neo/membership";
import { projectById } from "./src/project";
import { BOARD_EXTERNAL_AGENT_SCHEMA_VERSION } from "./src/storage";

const usage = `Neo Blackboard · 外部 Agent 网络网关 (#21)

  bun mvp/client-gateway.ts serve --db FILE --project ID --org ORG --host ID --port N [--goals FILE] [--projects-file FILE] [--allow-loopback-webhook]

说明：
- 只监听 127.0.0.1。TLS 由反向代理终止。
- 白板必须已显式迁移至 schema v${BOARD_EXTERNAL_AGENT_SCHEMA_VERSION}，否则拒绝启动且不创建任何文件。
- --allow-loopback-webhook 仅供测试，允许回调 127.0.0.1；不能也不应从配置文件在生产打开。
`;

function splitCsv(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function main() {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    strict: true,
    options: {
      db: { type: "string" },
      project: { type: "string" },
      org: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      goals: { type: "string" },
      "projects-file": { type: "string" },
      "allow-loopback-webhook": { type: "boolean" },
      "ttl-ms": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  const [command] = positionals;
  if (values.help || !command) {
    console.log(usage);
    return;
  }
  if (!values.db || !values.project || !values.org || !values.host) {
    throw Error("missing required flags: --db, --project, --org, --host");
  }
  if (command !== "serve") throw Error("unknown command: " + command);
  if (!values.port) throw Error("serve requires --port");

  const dbPath = resolve(values.db);
  if (!existsSync(dbPath)) {
    throw Error("board database does not exist: " + dbPath);
  }

  // Open board only after confirming the file exists. Schema gate happens in ClientGateway constructor
  // before listening; if schema is too old, no server socket is created.
  const board = new Board(dbPath, values.project);
  let goals: Goals | undefined;
  let knowledge: KnowledgeHandover | undefined;
  let knowledgeProject: ReturnType<typeof projectById> | undefined;
  try {
    if (board.schemaVersion < BOARD_EXTERNAL_AGENT_SCHEMA_VERSION) {
      throw Error(
        "SCHEMA_UPGRADE_REQUIRED: client gateway requires board schema v" +
          BOARD_EXTERNAL_AGENT_SCHEMA_VERSION +
          " (current v" +
          board.schemaVersion +
          ")",
      );
    }
    const membership = new Membership(board, values.org, values.host);
    const registry = new ClientRegistry(board, membership);
    if (values.goals) {
      goals = new Goals(resolve(values.goals), {
        contracts: { ledger: board.contracts, project: values.project, org: values.org },
      });
    }
    if (values["projects-file"]) {
      knowledgeProject = projectById(values.project, resolve(values["projects-file"]));
      knowledge = new KnowledgeHandover(board, membership, {
        stateDir: knowledgeProject.stateDir,
      });
    }
    const port = Number(values.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw Error("invalid --port");
    }
    const ttlMs = values["ttl-ms"] !== undefined ? Number(values["ttl-ms"]) : undefined;
    const gateway = new ClientGateway({
      board,
      membership,
      registry,
      goals,
      knowledge,
      knowledgeProject,
      port,
      allowLoopbackWebhook: values["allow-loopback-webhook"] === true,
      networkCredentialTtlMs: ttlMs,
      log: (entry) => {
        // Never log tokens or Authorization material.
        console.log(JSON.stringify(entry));
      },
    });
    const addr = await gateway.start();
    console.log(
      JSON.stringify({
        ready: true,
        project: values.project,
        org: values.org,
        listen: addr.host + ":" + addr.port,
      }),
    );
    const { promise, resolve: stop } = Promise.withResolvers<void>();
    const onSignal = () => stop();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      await promise;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      await gateway.close();
    }
  } finally {
    goals?.close();
    board.close();
  }
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}

void splitCsv;
void writeSecretFileStrict;
