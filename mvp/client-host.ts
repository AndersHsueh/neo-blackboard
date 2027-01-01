#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Board } from "./src/board";
import { ClientRegistry, writeSecretFileStrict } from "./src/client-auth";
import { ClientHost } from "./src/client-host";
import { Goals } from "./src/goals";
import { Membership } from "./src/neo/membership";
import { IdentityStore, identityStorePath } from "./src/identity";

const usage = `Neo Blackboard · 跨客户端宿主 CLI (#5)

  bun mvp/client-host.ts serve --db FILE --project ID --org ORG --host ID [--goals FILE] [--socket FILE]
  bun mvp/client-host.ts invite-create --db FILE --project ID --org ORG --host ID --employee ID --role ROLE --out FILE [--name NAME] [--read T1,T2] [--publish T1,T2] [--ttl-ms MS]
  bun mvp/client-host.ts invite-revoke --db FILE --project ID --org ORG --host ID --id INVITE_ID
  bun mvp/client-host.ts credential-revoke --db FILE --project ID --org ORG --host ID --id CRED_ID [--reason TEXT]
  bun mvp/client-host.ts credential-rotate --db FILE --project ID --org ORG --host ID --employee ID --out FILE [--reason TEXT]
  bun mvp/client-host.ts member-revoke --db FILE --project ID --org ORG --host ID --employee ID [--reason TEXT]
  bun mvp/client-host.ts backlog --db FILE --project ID --org ORG --host ID [--employee ID] [--json]
  bun mvp/client-host.ts member-register --db FILE --project ID --org ORG --host ID --employee ID --labels L1,L2 [--read T1,T2] [--publish T1,T2] [--webhook-url URL] [--webhook-secret-ref REF] [--allow-loopback-webhook]
  bun mvp/client-host.ts project-create --db FILE --project ID --org ORG --host ID --topic TOPIC --number P0001 [--identity-db FILE]

说明：
- 白板必须已显式迁移至 schema v9，否则返回 SCHEMA_UPGRADE_REQUIRED。
- invite-create / credential-rotate 生成的明文令牌只写入 --out（0600 文件），绝不输出到 stdout/stderr。
- serve 只监听本机 Unix domain socket（目录 0700，socket 0600）。`;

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
      goals: { type: "string" },
      socket: { type: "string" },
      employee: { type: "string" },
      role: { type: "string" },
      name: { type: "string" },
      read: { type: "string" },
      publish: { type: "string" },
      "ttl-ms": { type: "string" },
      id: { type: "string" },
      out: { type: "string" },
      reason: { type: "string" },
      json: { type: "boolean" },
      labels: { type: "string" },
      "webhook-url": { type: "string" },
      "webhook-secret-ref": { type: "string" },
      "allow-loopback-webhook": { type: "boolean" },
      topic: { type: "string" },
      number: { type: "string" },
      "identity-db": { type: "string" },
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

  const dbPath = resolve(values.db);
  if (!existsSync(dbPath)) {
    throw Error("board database does not exist: " + dbPath);
  }

  const board = new Board(dbPath, values.project);
  let goals: Goals | undefined;
  try {
    const membership = new Membership(board, values.org, values.host);
    const registry = new ClientRegistry(board, membership);

    if (command === "invite-create") {
      if (!values.employee || !values.role || !values.out) {
        throw Error("invite-create requires --employee, --role, --out");
      }
      const ttlMs = values["ttl-ms"] !== undefined ? Number(values["ttl-ms"]) : undefined;
      const { invite, token } = registry.createInvite(values.host, {
        employee: values.employee,
        role: values.role,
        name: values.name,
        read: splitCsv(values.read),
        publish: splitCsv(values.publish),
        ttlMs,
      });
      const outPath = resolve(values.out);
      writeSecretFileStrict(outPath, token);
      console.log(JSON.stringify({ invite, out: outPath }));
      return;
    }

    if (command === "invite-revoke") {
      if (!values.id) throw Error("invite-revoke requires --id");
      console.log(JSON.stringify({ invite: registry.revokeInvite(values.host, values.id) }));
      return;
    }

    if (command === "credential-revoke") {
      if (!values.id) throw Error("credential-revoke requires --id");
      console.log(
        JSON.stringify({
          credential: registry.revokeCredential(values.host, values.id, values.reason ?? "revoked"),
        }),
      );
      return;
    }

    if (command === "credential-rotate") {
      if (!values.employee || !values.out) {
        throw Error("credential-rotate requires --employee and --out");
      }
      const { credential, token } = registry.rotateCredential(
        values.host,
        values.employee,
        values.reason ?? "rotated",
      );
      const outPath = resolve(values.out);
      writeSecretFileStrict(outPath, token);
      console.log(JSON.stringify({ credential, out: outPath }));
      return;
    }

    if (command === "member-revoke") {
      if (!values.employee) throw Error("member-revoke requires --employee");
      const revoked = registry.revokeMember(
        values.host,
        values.employee,
        values.reason ?? "revoked",
      );
      console.log(JSON.stringify({ revoked }));
      return;
    }

    if (command === "member-register") {
      if (!values.employee || !values.labels) {
        throw Error("member-register requires --employee and --labels");
      }
      const member = await registry.registerExternalMember(
        values.host,
        {
          employee: values.employee,
          labels: splitCsv(values.labels) ?? [],
          read: splitCsv(values.read),
          publish: splitCsv(values.publish),
          webhookUrl: values["webhook-url"],
          webhookSecretRef: values["webhook-secret-ref"],
        },
        { allowLoopbackWebhook: values["allow-loopback-webhook"] === true },
      );
      console.log(JSON.stringify({ member }));
      return;
    }

    if (command === "project-create") {
      const idPath = values["identity-db"] ? resolve(values["identity-db"]) : identityStorePath(dbPath);
      const idStore = IdentityStore.open(idPath, { boardPath: dbPath });
      try {
        const res = idStore.createOrGetNewProjectAsOperator(board, values.org, values.host, {
          topic: values.topic,
          projectNumber: values.number,
        });
        console.log(JSON.stringify(res));
      } finally {
        idStore.close();
      }
      return;
    }

    if (command === "backlog") {
      const entries = registry.backlog(values.employee);
      if (values.json) {
        console.log(JSON.stringify({ project: values.project, org: values.org, backlog: entries }));
      } else if (!entries.length) {
        console.log("无活跃外部客户端积压");
      } else {
        for (const e of entries) {
          console.log(
            `${e.employee}  unread=${e.unreadCount}  earliest_seq=${e.earliestSeq ?? "-"}  cursor=${e.cursorSeq}`,
          );
        }
      }
      return;
    }

    if (command === "serve") {
      const socketPath = values.socket
        ? resolve(values.socket)
        : join(dirname(dbPath), "clients", "host.sock");
      if (values.goals) {
        goals = new Goals(resolve(values.goals), {
          contracts: { ledger: board.contracts, project: values.project, org: values.org },
        });
      }
      const host = new ClientHost({
        board,
        membership,
        registry,
        goals,
        socketPath,
      });
      await host.start();
      console.log(
        JSON.stringify({
          ready: true,
          project: values.project,
          org: values.org,
          socket: socketPath,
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
        await host.close();
      }
      return;
    }

    throw Error("unknown command: " + command);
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
