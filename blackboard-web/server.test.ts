import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Board } from "../mvp/src/board";
import { discover, snapshot } from "./server";

const dirs: string[] = [],
  boards: Board[] = [];
function temp() {
  const path = mkdtempSync(join(tmpdir(), "board-web-"));
  dirs.push(path);
  return path;
}
function create(path: string, project = "one") {
  const b = new Board(join(path, "board.sqlite"), project);
  boards.push(b);
  b.register({ agent: "A", read: ["room"], publish: ["room"] });
  b.register({ agent: "B", read: ["room"], publish: [] });
  b.subscribe({ agent: "B", name: "news", all: [{ topic: "room", type: "news" }] });
  return b;
}
const post = { topic: "room", type: "news", summary: "hello" };
afterEach(() => {
  for (const b of boards.splice(0)) b.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true });
});
test("same database, isolated projects, committed events and no lease or command secrets", () => {
  const root = temp(),
    a = create(root),
    b = create(root, "two");
  b.publish("A", { ...post, summary: "PRIVATE" }, "other");
  const [e] = discover(root, "").filter((s) => s.project === "one");
  expect(snapshot(e).facts).toHaveLength(0);
  const f = a.publish("A", post, "key");
  a.dispatch();
  const j = a.claim("B")!;
  const before = a.audit();
  const d = snapshot(e);
  expect(d.facts[0].id).toBe(f.id);
  expect(d.jobs[0].inputs).toEqual([f.id]);
  expect(JSON.stringify(d)).not.toContain(j.token);
  expect(JSON.stringify(d)).not.toContain("PRIVATE");
  expect(a.audit()).toEqual(before);
  expect(a.complete(j)).toBeTruthy();
  expect(snapshot(e).jobs[0].state).toBe("done");
});
test("project ledger, incomplete append and submission lease filtering", () => {
  const root = temp(),
    project = join(root, ".neo-projects", "one"),
    room = join(project, "rooms", "Board");
  mkdirSync(room, { recursive: true });
  create(room);
  const row = {
    id: "id",
    project: "one",
    at: new Date().toISOString(),
    model: "test",
    session: "A",
    prompt: 10,
    completion: 2,
    cacheRead: 8,
  };
  writeFileSync(
    join(project, "usage.jsonl"),
    [row, row, { ...row, id: "other", project: "two" }].map((v) => JSON.stringify(v)).join("\n") + "\n{",
  );
  const db = new Database(join(room, "goals.sqlite"));
  db.exec(
    "create table goals(data);create table goal_commands(actor,at,command,result);insert into goal_commands values ('A',12,'SUBMIT one app SECRET hello','one app SUBMITTED version=v1')",
  );
  db.query("insert into goals values (?)").run(
    JSON.stringify({
      id: "one",
      state: "ACTIVE",
      tasks: [{ lease: { owner: "A", token: "SECRET", expires: 10 } }],
    }),
  );
  db.close();
  const d = snapshot(discover(root, "")[0]);
  expect(d.usage).toHaveLength(1);
  expect(d.revisions[0].artifact).toBe("hello");
  expect(JSON.stringify(d)).not.toContain("SECRET");
});
test("does not create missing databases", () => {
  expect(discover(temp(), "")).toEqual([]);
});
