import { existsSync, lstatSync } from "node:fs";
import { openReadOnlyDatabase } from "./sqlite-readonly";
import { fail, type Queryable } from "./web-post";

export function readWebPostDb<T>(file: string, fn: (q: Queryable) => T): T {
  if (
    !existsSync(file) ||
    lstatSync(file).isSymbolicLink() ||
    !lstatSync(file).isFile()
  )
    return fail(503, "BOARD_UNAVAILABLE", "白板暂不可用");
  const db = openReadOnlyDatabase(file);
  try {
    db.exec("PRAGMA query_only=ON;PRAGMA busy_timeout=300");
    const q: Queryable = {
      all<R>(sql: string, ...args: any[]): R[] {
        return db.query(sql).all(...args) as R[];
      },
      one<R>(sql: string, ...args: any[]): R | null {
        return (db.query(sql).get(...args) as R | null) ?? null;
      },
    };
    return db.transaction(() => fn(q)).deferred();
  } finally {
    db.close();
  }
}
