import { expect, test } from "bun:test";
import { openReadOnlyDatabase } from "../src/sqlite-readonly";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { neoMailbox, online } from "../src/neo/room";
import { Goals } from "../src/goals";

test("independent FINISH, fixed budget, terminal outbox and real Neo receipt recovery", async () => {
  const m = await neoMailbox();
  const root = mkdtempSync(join(tmpdir(), "autonomy-"));
  const members = ["author", "reviewer", "peer1", "peer2"];
  const ids = [...members, "observer"];
  const peers = new Map(
    ids.map((id) => {
      m.identity.createIdentity({
        root,
        sessionId: id,
        name: id,
        cwd: root,
        mode: "ask",
      });
      return [id, new m.Mailbox({ root, sessionId: id })];
    }),
  );
  type Received = { id: string; body: string };
  const received = new Map(ids.map((id) => [id, [] as Received[]]));
  const goalDb = join(root, "goals.sqlite");
  const boardDb = join(root, "board.sqlite");
  const terminal = (msg: Received) =>
    msg.body.includes("[白板 goal.media]") &&
    msg.body.includes("Goal media SUCCEEDED STATUS media");
  const poll = () => {
    for (const [id, box] of peers) received.get(id)!.push(...box.poll());
  };
  const send = (id: string, body: string) =>
    peers.get(id)!.send("TestRoom", body, { expect_reply: false });
  function select(path: string, sql: string, ...params: string[]) {
    const db = openReadOnlyDatabase(path);
    try {
      return db.query(sql).all(...params) as Record<string, any>[];
    } finally {
      db.close();
    }
  }
  const count = (path: string, table: "commands" | "goal_notices") =>
    select(path, "SELECT count(*) AS n FROM " + table)[0].n as number;
  const facts = () =>
    select(boardDb, "SELECT id,author,fact FROM events ORDER BY seq").map(
      (row) => JSON.parse(row.fact),
    );
  const finals = () =>
    facts().filter(
      (f) =>
        f.type === "goal.media" &&
        f.summary === "Goal media SUCCEEDED STATUS media",
    );
  const jobs = (eventId: string) =>
    select(
      boardDb,
      "SELECT agent,state,attempt FROM jobs WHERE json_extract(inputs,'$[0]')=? ORDER BY agent",
      eventId,
    );
  let child: ReturnType<typeof start> | undefined;
  function start(fault: string) {
    return Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "helpers/autonomy-room.ts"),
        root,
        fault,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          NEO_SOURCE_DIR: resolve(process.env.NEO_SOURCE_DIR!),
          NEO_MEMORY_DISABLE: "1",
        },
        stdout: "ignore",
        stderr: "inherit",
      },
    );
  }
  async function wait(label: string, predicate: () => boolean, consume = true) {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (consume) poll();
      if (predicate()) return;
      if (child?.exitCode !== null)
        throw Error(label + ": bridge exited " + child?.exitCode);
      await Bun.sleep(20);
    }
    throw Error("timed out: " + label);
  }
  async function ready() {
    await wait("bridge identity", () =>
      online(m, root).some(
        (p) => p.session === "board-TestRoom" && p.pid === child?.pid,
      ),
    );
  }
  async function reply(id: string, body: string, expected: string) {
    const request = send(id, body).id;
    let answer: Received | undefined;
    await wait(body.split(" ")[0], () => {
      answer = received
        .get(id)!
        .find(
          (msg) =>
            msg.body.includes(expected) && msg.body.includes("请求 " + request),
        );
      return !!answer;
    });
    return answer!.body;
  }
  function drained() {
    return (
      count(goalDb, "goal_notices") === 0 &&
      select(boardDb, "SELECT id FROM events WHERE routed=0").length === 0 &&
      select(boardDb, "SELECT id FROM jobs WHERE state IN ('running','ready')")
        .length === 0
    );
  }
  async function exitCode(expected: number) {
    const code = await Promise.race([
      child!.exited,
      Bun.sleep(12_000).then(() => -1),
    ]);
    expect(code).toBe(expected);
    child = undefined;
  }

  try {
    child = start("publish");
    await ready();
    for (const id of members) send(id, "SUB goal.media");
    for (const id of ids) send(id, "SUB team");
    await wait(
      "subscriptions",
      () =>
        select(boardDb, "SELECT id FROM rules WHERE through_seq IS NULL")
          .length === 9,
    );

    // Scripted peers, not model calls. Only the operator opens the goal.
    await reply("author", "TASK media work calculate", "OPEN");
    const claim = await reply("author", "CLAIM media work", "token=");
    const token = claim.match(/token=([\w-]+)/)![1];
    await reply("author", "START media work " + token, "WORKING");
    const submitted = await reply(
      "author",
      "SUBMIT media work " + token + ' {"posts":7,"balance":140}',
      "version=",
    );
    const version = submitted.match(/version=([\w-]+)/)![1];
    await reply(
      "reviewer",
      "ACCEPT media work " + version + " checked",
      "ACCEPTED",
    );
    await wait("earlier notices drained", drained);
    const accepted = JSON.parse(Goals.inspect(goalDb, "media"));
    expect(accepted.tasks[0]).toMatchObject({
      state: "ACCEPTED",
      submission: {
        author: "author",
        version,
        artifact: '{"posts":7,"balance":140}',
      },
      review: {
        actor: "reviewer",
        verification: version + " PASS 7 posts, balance 140",
      },
    });

    // Deliberately stop consuming mail to leave a real dispatch backlog.
    for (let i = 0; i < 6; i++) send("peer1", "PUB team noise-" + i);
    await wait(
      "discussion backlog",
      () =>
        facts().filter((f) => f.type === "team").length === 6 &&
        select(boardDb, "SELECT id FROM jobs WHERE state='ready'").length > 0,
      false,
    );
    const spent = count(boardDb, "commands");
    send("peer1", "PUB team overflow");
    // Wait for the cap notice to be recorded without draining subscribers.
    await wait(
      "discussion cap",
      () =>
        select(boardDb, "SELECT key FROM notices WHERE key LIKE 'quiet:%'")
          .length > 0,
      false,
    );
    expect(count(boardDb, "commands")).toBe(spent);
    send("reviewer", "FINISH media " + version);
    await exitCode(86);

    // Fault 1: the goal and board are committed but the goal outbox ACK is lost.
    expect(JSON.parse(Goals.inspect(goalDb, "media"))).toMatchObject({
      state: "SUCCEEDED",
      result: {
        actor: "reviewer",
        verification: version + " PASS 7 posts, balance 140",
      },
    });
    expect(finals()).toHaveLength(1);
    const eventId = finals()[0].id;
    expect(count(goalDb, "goal_notices")).toBe(1);
    expect(jobs(eventId)).toEqual([]);
    const queuedDiscussion = select(
      boardDb,
      "SELECT j.id FROM jobs j JOIN events e ON e.id=json_extract(j.inputs,'$[0]') " +
        "WHERE j.state='ready' AND json_extract(e.fact,'$.type')='team'",
    ).map((row) => row.id);
    expect(queuedDiscussion.length).toBeGreaterThan(0);
    expect(
      select(
        goalDb,
        "SELECT actor FROM goal_commands WHERE command LIKE 'FINISH %'",
      ),
    ).toEqual([{ actor: "reviewer" }]);

    child = start("delivery");
    // Do NOT poll yet: ensure the second crash happens before a terminal receipt.
    await exitCode(87);
    expect(finals().map((f) => f.id)).toEqual([eventId]);
    expect(count(goalDb, "goal_notices")).toBe(0);
    const inFlight = jobs(eventId).filter((j) => j.state === "running");
    expect(inFlight).toHaveLength(1);
    const deliveredTo = inFlight[0].agent as string;
    const delivery = select(
      boardDb,
      "SELECT id FROM jobs WHERE agent=? AND json_extract(inputs,'$[0]')=?",
      deliveredTo,
      eventId,
    )[0];
    const record = m.state.readJsonOrNull(
      join(root, "board-TestRoom", "delivery-" + delivery.id + ".json"),
    );
    expect(typeof record.mid).toBe("string");
    expect(
      m.state.readJsonOrNull(
        m.types.messagePath(root, deliveredTo, record.mid),
      ),
    ).not.toBeNull();
    expect(m.state.findReceipt(root, deliveredTo, record.mid)).toBeNull();

    // Fault 2: restart after the native mailbox write, before receipt/ACK.
    // The original message ID must still be used and all subscribers must ACK.
    child = start("none");
    await ready();
    await wait(
      "all terminal receipts and durable job completion",
      () =>
        members.every((id) => received.get(id)!.some(terminal)) &&
        jobs(eventId).length === members.length &&
        jobs(eventId).every((j) => j.state === "done"),
    );
    expect(finals().map((f) => f.id)).toEqual([eventId]);
    expect(jobs(eventId).map((j) => j.agent)).toEqual([...members].sort());
    for (const id of members) {
      const messages = received.get(id)!.filter(terminal);
      expect(messages).toHaveLength(1);
      expect(messages[0].body).toContain("事件 " + eventId);
      expect(m.state.findReceipt(root, id, messages[0].id)).not.toBeNull();
    }
    expect(received.get(deliveredTo)!.find(terminal)!.id).toBe(record.mid);
    expect(received.get("observer")!.filter(terminal)).toEqual([]);
    const cancelled = new Set(
      select(
        boardDb,
        "SELECT id FROM jobs WHERE state='cancelled' AND reason='goal ended'",
      ).map((row) => row.id),
    );
    expect(queuedDiscussion.every((id) => cancelled.has(id))).toBeTrue();
    const before = facts().length;
    await reply("author", "TASK media late ignored", "inactive goal");
    expect(facts()).toHaveLength(before);
    expect(JSON.parse(Goals.inspect(goalDb, "media")).tasks).toHaveLength(1);
    const spentAtEnd = count(boardDb, "commands");
    send("author", "PUB team post-terminal");
    await wait(
      "post-terminal publication rejected",
      () =>
        select(
          boardDb,
          "SELECT key FROM notices WHERE key LIKE 'quiet:%:author:%'",
        ).length > 0,
    );
    expect(count(boardDb, "commands")).toBe(spentAtEnd);
    await wait("settled", drained);
    expect(facts()).toHaveLength(before);
    expect(spentAtEnd).toBe(22);
    expect(spentAtEnd).toBeLessThanOrEqual(32);
    for (const id of members)
      expect(received.get(id)!.filter(terminal)).toHaveLength(1);
    expect(facts().filter((f) => f.type === "team")).toHaveLength(6);
    expect(
      select(
        goalDb,
        "SELECT actor FROM goal_commands WHERE actor='operator' AND command NOT LIKE 'GOPEN %'",
      ),
    ).toEqual([]);
    console.log(
      "AUTONOMY: host artifact check PASS; reviewer FINISH; 2 abrupt restarts; " +
        members.length +
        "/" +
        members.length +
        " native receipts; 1 logical terminal event; " +
        "0 observer receipts; " +
        spentAtEnd +
        "/32 commands; 6/6 discussion; " +
        queuedDiscussion.length +
        " queued discussions cancelled; 0 operator FINISH",
    );
  } finally {
    if (child && child.exitCode === null) child.kill("SIGTERM");
    if (child) await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
