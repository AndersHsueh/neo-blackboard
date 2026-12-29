import { test, expect, afterEach } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { Board } from "../src/board";
import { neoMailbox, online, Room } from "../src/neo/room";
const run = test.skipIf(!process.env.NEO_SOURCE_DIR);
let cleanup = () => {};
afterEach(() => cleanup());
async function setup(limit = 60, discussionLimit?: number) {
  const modules = await neoMailbox();
  const root = mkdtempSync(join(tmpdir(), "room-"));
  const board = new Board(join(root, "state.db"), "test");
  function peer(sessionId: string) {
    modules.identity.createIdentity({ root, sessionId, name: sessionId, cwd: root });
    const mailbox = new modules.Mailbox({ root, sessionId });
    return {
      send: (text: string) => mailbox.send("TestRoom", text, { expect_reply: false }),
      mailbox,
    };
  }
  const a = peer("a"),
    b = peer("b"),
    other = peer("outside");
  const room = new Room(
    modules,
    root,
    board,
    "TestRoom",
    "bridge",
    online(modules, root).filter((p) => p.name !== "outside"),
    () => {},
    limit,
    { discussionLimit },
  );
  cleanup = () => {
    room.close();
    board.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { a, b, other, board, room };
}
run("hot attach: Neo mailboxes choose topics; only native receipt completes delivery", async () => {
  const { a, b, board, room } = await setup();
  b.send("SUB 编译");
  room.tick();
  a.send("LIST");
  room.tick();
  expect(a.mailbox.poll()[0].body).toContain("b=编译");
  a.send("PUB 编译 result 1");
  room.tick();
  expect(board.status().jobs[0].state).toBe("running");
  expect(b.mailbox.poll()[0].body).toContain("result 1");
  room.tick();
  expect(board.status().jobs[0].state).toBe("done");
  b.send("UNSUB 编译");
  room.tick();
  a.send("PUB 编译 result 2");
  room.tick();
  expect(b.mailbox.poll()).toHaveLength(0);
  b.send("READ 编译");
  room.tick();
  expect(b.mailbox.poll()[0].body).toContain("result 2");
});
run(
  "outside identities, invalid commands, echoes and unrelated subscriptions do not wake a terminal",
  async () => {
    const { a, b, other, board, room } = await setup();
    other.send("SUB design");
    other.send("PUB design fake");
    b.send("SUB finance");
    a.send("SUB design");
    room.tick();
    a.send("PUB design real");
    b.send("PUB design");
    room.tick();
    expect(board.history().map((f) => f.summary)).toEqual(["real"]);
    for (const peer of [a, b, other]) expect(peer.mailbox.poll()).toHaveLength(0);
    expect(board.status().subscriptions).toHaveLength(2);
  },
);
run(
  "REPLY inherits topic and ancestry, room cap rejects further roots and warns once",
  async () => {
    const { a, b, room, board } = await setup(2);
    a.send("PUB subject origin");
    room.tick();
    const parent = board.history()[0];
    b.send("REPLY " + parent.id + " follow-up");
    room.tick();
    expect(board.history()[1]).toMatchObject({
      parents: [parent.id],
      depth: 1,
      type: "subject",
      workflow: parent.workflow,
    });
    a.send("PUB other root");
    room.tick();
    expect(a.mailbox.poll()[0].body).toContain("预算耗尽");
    a.send("PUB other repeat");
    room.tick();
    expect(a.mailbox.poll()).toHaveLength(0);
    expect(board.history()).toHaveLength(2);
  },
);

run("agents can discover the protocol without being assigned a role", async () => {
  const { a, b, room } = await setup();
  a.send("HELP");
  room.tick();
  const result = a.mailbox.poll()[0].body;
  expect(result).toContain("CLAIM");
  expect(result).toContain("REPLY");
  expect(b.mailbox.poll()).toHaveLength(0);
});

run("a separate cap for PUB/REPLY preserves the last commands for review", async () => {
  const { a, b, room, board } = await setup(2, 1);
  a.send("PUB team first");
  room.tick();
  b.send("PUB team repeat");
  room.tick();
  expect(b.mailbox.poll()[0].body).toContain("暂不接受新讨论");
  b.send("READ team");
  room.tick();
  expect(b.mailbox.poll()[0].body).toContain("first");
  expect(board.history()).toHaveLength(1);
});
