import { openReadOnlyDatabase } from "./src/sqlite-readonly";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { BOARD_SCHEMA_VERSION, Store } from "./src/storage";

const usage = [
  "用法：",
  "  bun mvp/migrate.ts status <dbPath>",
  "  bun mvp/migrate.ts upgrade <dbPath> [--to <version>] [--backup <file>]",
  "  bun mvp/migrate.ts rollback <dbPath> (--backup <file> | --to <version>)",
  "upgrade 默认按步升级到最新 schema v" + BOARD_SCHEMA_VERSION + "（v4 -> v5 -> v6 -> v7 -> v8 -> v9 -> v10 -> v11），每一步迁移前生成 <dbPath>.v<当前版本>.bak 快照。",
  "--to 指定目标版本，例如 --to 5 只升级到 v5；--backup 指定起始版本那一步的快照文件。",
  "rollback 用 --backup 指定的快照恢复；或用 --to <version> 恢复 <dbPath>.v<version>.bak（例如 v7 --to 6 退到 v6，v7 --to 4 退到 v4）。",
  "若存在 <dbPath>.cost.sqlite，备份会同时保存为 <备份文件>.cost，回退时一并恢复。",
  "升级和回退前请停止所有写入进程并关闭数据库连接。",
].join("\n");

function version(value: string | undefined, flag: string) {
  if (value === undefined) return undefined;
  if (!/^[0-9]+$/.test(value)) throw Error(flag + " requires an integer schema version\n" + usage);
  return Number(value);
}

try {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    strict: true,
    options: {
      backup: { type: "string" },
      to: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
  } else {
    const [command, path] = positionals;
    if (
      positionals.length !== 2 ||
      !path ||
      !["status", "upgrade", "rollback"].includes(command ?? "") ||
      values.backup === ""
    )
      throw Error(usage);
    const to = version(values.to, "--to");
    if (command === "upgrade") {
      const options: { backupFile?: string; to?: number } = {};
      if (values.backup !== undefined) options.backupFile = values.backup;
      if (to !== undefined) options.to = to;
      console.log(JSON.stringify(Store.migrate(path, options), null, 2));
    } else if (command === "rollback") {
      if (!values.backup && to === undefined)
        throw Error("rollback requires --backup <file> or --to <version>\n" + usage);
      if (to === undefined) {
        Store.rollback(path, values.backup!);
        console.log(JSON.stringify({ rolledBack: true, path, backup: values.backup }, null, 2));
      } else {
        const info = Store.rollbackTo(path, to, values.backup);
        console.log(JSON.stringify({ rolledBack: true, path, ...info }, null, 2));
      }
    } else {
      if (values.backup !== undefined || to !== undefined)
        throw Error("status does not accept --backup or --to");
      if (!existsSync(path)) throw Error("board database does not exist: " + path);
      const db = openReadOnlyDatabase(path, { strict: true });
      try {
        const row = db.query("PRAGMA user_version").get() as {
          user_version: number;
        };
        console.log(
          JSON.stringify(
            { path, schemaVersion: row.user_version, latestSchemaVersion: BOARD_SCHEMA_VERSION },
            null,
            2,
          ),
        );
      } finally {
        db.close();
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
