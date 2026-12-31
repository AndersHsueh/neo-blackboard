#!/usr/bin/env bun
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { readSecretFileStrict, resolveSecretFileFromEnv } from "./src/client-auth";
import { BlackboardClient } from "./src/client";

const usage = `Neo Blackboard · 跨客户端参考 CLI (#5)

  bun mvp/client.ts join --socket FILE (--invite-file FILE | --invite-file-env VAR | --invite-stdin) --credential-out FILE [--name NAME] [--cursor N]
  bun mvp/client.ts login --socket FILE (--credential-file FILE | --credential-file-env VAR)
  bun mvp/client.ts capabilities --socket FILE (--credential-file FILE | --credential-file-env VAR)
  bun mvp/client.ts subscribe --socket FILE (--credential-file FILE | --credential-file-env VAR) --name RULE --topic TOPIC --type TYPE [--from AGENT]
  bun mvp/client.ts unsubscribe --socket FILE (--credential-file FILE | --credential-file-env VAR) --name RULE
  bun mvp/client.ts list --socket FILE (--credential-file FILE | --credential-file-env VAR)
  bun mvp/client.ts read --socket FILE (--credential-file FILE | --credential-file-env VAR) [--cursor N] [--limit N] [--topic TOPIC] [--ack]
  bun mvp/client.ts poll --socket FILE (--credential-file FILE | --credential-file-env VAR) [--cursor N] [--limit N] [--topic TOPIC] [--no-ack]
  bun mvp/client.ts watch --socket FILE (--credential-file FILE | --credential-file-env VAR) [--cursor N] [--topic TOPIC] [--no-ack]
  bun mvp/client.ts publish --socket FILE (--credential-file FILE | --credential-file-env VAR) --topic TOPIC --type TYPE --summary TEXT --key KEY [--goal ID]
  bun mvp/client.ts reply --socket FILE (--credential-file FILE | --credential-file-env VAR) --parent EVENT_ID --summary TEXT --key KEY [--topic TOPIC] [--type TYPE]
  bun mvp/client.ts claim --socket FILE (--credential-file FILE | --credential-file-env VAR) --goal ID --task ID [--key KEY]
  bun mvp/client.ts submit --socket FILE (--credential-file FILE | --credential-file-env VAR) --goal ID --task ID --lease-token TOKEN --artifact TEXT --key KEY
  bun mvp/client.ts status --socket FILE (--credential-file FILE | --credential-file-env VAR) [--goal ID] [--task ID]
  bun mvp/client.ts backlog --socket FILE (--credential-file FILE | --credential-file-env VAR) [--json]
  bun mvp/client.ts leave --socket FILE (--credential-file FILE | --credential-file-env VAR)

安全约束：
- 邀请码与凭证只能通过 0600 文件路径、环境变量中的文件路径或 stdin 传入，禁止通过命令行参数传入明文令牌。
- 凭证文件权限若宽于 0600，客户端将拒绝加载。`;

async function readStdinSecret(): Promise<string> {
  const text = await new Response(Bun.stdin.stream()).text();
  const value = text.replace(/\r?\n$/, "");
  if (!value) throw Error("empty invite on stdin");
  return value;
}

async function main() {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    strict: true,
    options: {
      socket: { type: "string" },
      "invite-file": { type: "string" },
      "invite-file-env": { type: "string" },
      "invite-stdin": { type: "boolean" },
      "credential-file": { type: "string" },
      "credential-file-env": { type: "string" },
      "credential-out": { type: "string" },
      name: { type: "string" },
      topic: { type: "string" },
      type: { type: "string" },
      from: { type: "string" },
      cursor: { type: "string" },
      limit: { type: "string" },
      ack: { type: "boolean" },
      "no-ack": { type: "boolean" },
      summary: { type: "string" },
      key: { type: "string" },
      parent: { type: "string" },
      goal: { type: "string" },
      task: { type: "string" },
      "lease-token": { type: "string" },
      artifact: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  const [command] = positionals;
  if (values.help || !command) {
    console.log(usage);
    return;
  }
  if (!values.socket) {
    throw Error("missing required flag: --socket");
  }
  const socketPath = resolve(values.socket);

  if (command === "join") {
    if (!values["credential-out"]) {
      throw Error("join requires --credential-out <0600 file>");
    }
    let invite: string;
    if (values["invite-file"]) {
      invite = readSecretFileStrict(resolve(values["invite-file"]));
    } else if (values["invite-file-env"]) {
      invite = resolveSecretFileFromEnv(values["invite-file-env"]);
    } else if (values["invite-stdin"]) {
      invite = await readStdinSecret();
    } else {
      throw Error("join requires --invite-file, --invite-file-env, or --invite-stdin");
    }
    const client = new BlackboardClient({ socketPath });
    const res = await client.joinWithInviteSecret(invite, resolve(values["credential-out"]), {
      displayName: values.name,
      initialCursor: values.cursor !== undefined ? Number(values.cursor) : undefined,
    });
    console.log(JSON.stringify(res));
    return;
  }

  const client = new BlackboardClient({
    socketPath,
    credentialFile: values["credential-file"] ? resolve(values["credential-file"]) : undefined,
    credentialFileEnv: values["credential-file-env"],
  });

  switch (command) {
    case "login":
      console.log(JSON.stringify(await client.login()));
      return;
    case "capabilities":
      console.log(JSON.stringify(await client.capabilities()));
      return;
    case "subscribe":
      if (!values.name || !values.topic || !values.type) {
        throw Error("subscribe requires --name, --topic, --type");
      }
      console.log(
        JSON.stringify(
          await client.subscribe(values.name, [
            {
              topic: values.topic,
              type: values.type,
              ...(values.from ? { from: values.from } : {}),
            },
          ]),
        ),
      );
      return;
    case "unsubscribe":
      if (!values.name) throw Error("unsubscribe requires --name");
      console.log(JSON.stringify(await client.unsubscribe(values.name)));
      return;
    case "list":
      console.log(JSON.stringify(await client.list()));
      return;
    case "read":
      console.log(
        JSON.stringify(
          await client.read({
            cursor: values.cursor !== undefined ? Number(values.cursor) : undefined,
            limit: values.limit !== undefined ? Number(values.limit) : undefined,
            topic: values.topic,
            ack: values.ack === true,
          }),
        ),
      );
      return;
    case "poll":
      console.log(
        JSON.stringify(
          await client.poll({
            cursor: values.cursor !== undefined ? Number(values.cursor) : undefined,
            limit: values.limit !== undefined ? Number(values.limit) : undefined,
            topic: values.topic,
            ack: values["no-ack"] ? false : true,
          }),
        ),
      );
      return;
    case "watch": {
      const { promise, resolve: done } = Promise.withResolvers<void>();
      const handle = await client.watch({
        cursor: values.cursor !== undefined ? Number(values.cursor) : undefined,
        topic: values.topic,
        ack: values["no-ack"] ? false : true,
        onEvent(item) {
          console.log(JSON.stringify(item));
        },
        onRevoked(info) {
          console.error("revoked: " + info.code + " " + info.message);
          done();
        },
        onError(err) {
          console.error(err.message);
          done();
        },
      });
      const stop = () => {
        handle.close();
        done();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      try {
        await promise;
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
      return;
    }
    case "publish":
      if (!values.topic || !values.type || !values.summary || !values.key) {
        throw Error("publish requires --topic, --type, --summary, --key");
      }
      console.log(
        JSON.stringify(
          await client.publish({
            topic: values.topic,
            type: values.type,
            summary: values.summary,
            key: values.key,
            goal: values.goal,
          }),
        ),
      );
      return;
    case "reply":
      if (!values.parent || !values.summary || !values.key) {
        throw Error("reply requires --parent, --summary, --key");
      }
      console.log(
        JSON.stringify(
          await client.reply({
            parent: values.parent,
            summary: values.summary,
            key: values.key,
            topic: values.topic,
            type: values.type,
          }),
        ),
      );
      return;
    case "claim":
      if (!values.goal || !values.task) throw Error("claim requires --goal, --task");
      console.log(JSON.stringify(await client.claim(values.goal, values.task, values.key)));
      return;
    case "submit":
      if (!values.goal || !values.task || !values["lease-token"] || !values.artifact || !values.key) {
        throw Error("submit requires --goal, --task, --lease-token, --artifact, --key");
      }
      console.log(
        JSON.stringify(
          await client.submit(
            values.goal,
            values.task,
            values["lease-token"],
            values.artifact,
            values.key,
          ),
        ),
      );
      return;
    case "status":
      console.log(JSON.stringify(await client.status(values.goal, values.task)));
      return;
    case "backlog": {
      const res = await client.backlog();
      if (values.json) {
        console.log(JSON.stringify(res));
      } else {
        for (const e of res.backlog) {
          console.log(
            `${e.employee}  unread=${e.unreadCount}  earliest_seq=${e.earliestSeq ?? "-"}  cursor=${e.cursorSeq}`,
          );
        }
      }
      return;
    }
    case "leave":
      console.log(JSON.stringify(await client.leave()));
      return;
    default:
      throw Error("unknown command: " + command);
  }
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
