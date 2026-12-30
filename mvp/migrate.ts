import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { Store } from "./src/storage";

const usage = `用法：
  bun mvp/migrate.ts status <dbPath>
  bun mvp/migrate.ts upgrade <dbPath> [--backup <file>]
  bun mvp/migrate.ts rollback <dbPath> --backup <file>
升级和回退前请停止所有写入进程并关闭数据库连接。`;

try {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    strict: true,
    options: {
      backup: { type: "string" },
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
    if (command === "upgrade") {
      console.log(
        JSON.stringify(
          Store.migrate(path, values.backup === undefined ? {} : { backupFile: values.backup }),
          null,
          2,
        ),
      );
    } else if (command === "rollback") {
      if (!values.backup) throw Error("rollback requires --backup <file>\n" + usage);
      Store.rollback(path, values.backup);
      console.log(JSON.stringify({ rolledBack: true, path, backup: values.backup }, null, 2));
    } else {
      if (values.backup !== undefined) throw Error("status does not accept --backup");
      if (!existsSync(path)) throw Error("board database does not exist: " + path);
      const db = new Database(path, { readonly: true, strict: true });
      try {
        const row = db.query("PRAGMA user_version").get() as {
          user_version: number;
        };
        console.log(JSON.stringify({ path, schemaVersion: row.user_version }, null, 2));
      } finally {
        db.close();
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
