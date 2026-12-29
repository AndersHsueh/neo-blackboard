import { test, afterEach, expect } from "bun:test";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../src/board";
import { Goals } from "../src/goals";
import { Room, online, neoMailbox } from "../src/neo/room";
import { resolveProject } from "../src/project";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

async function parallel() {
  const m = await neoMailbox();
  const base = realpathSync(mkdtempSync(join(tmpdir(), "parallel-projects-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const registry = join(base, "projects.json");
  const projects = ["pomodoro", "xhs"].map((id) => ({
    id,
    directories: ["Desk1", "Desk2"].map((name) => {
      const dir = join(base, id, name);
      mkdirSync(dir, { recursive: true });
      return dir;
    }),
  }));
  writeFileSync(registry, JSON.stringify({ projects }));
  return projects.map(({ id, directories }) => {
    const p = resolveProject(directories[0], registry)!;
    const root = p.mailbox;
    function peer(index: number) {
      const cwd = directories[index];
      expect(resolveProject(cwd, registry)?.mailbox).toBe(root);
      const name = "Desk" + (index + 1),
        sessionId = id + "-" + name;
      m.identity.createIdentity({ root, sessionId, name, cwd, mode: "ask" });
      const box = new m.Mailbox({ root, sessionId });
      return {
        sessionId,
        send: (body: string, target = "Board") =>
          box.send(target, body, { expect_reply: false }),
        poll: () =>
          box
            .poll()
            .map((e: { body: string }) => e.body)
            .join("\n") as string,
      };
    }
    const a = peer(0),
      b = peer(1);
    const peers = online(m, root);
    expect(peers.map((x) => x.name).sort()).toEqual(["Desk1", "Desk2"]);
    const dir = join(p.stateDir, "rooms", "Board");
    mkdirSync(dir, { recursive: true });
    const board = new Board(join(dir, "board.sqlite"), p.id);
    const goals = new Goals(join(dir, "goals.sqlite"));
    const room = new Room(
      m,
      root,
      board,
      "Board",
      "board-Board",
      peers,
      () => {},
      60,
      {
        goals,
        goal: "delivery",
        identities: new Map([
          [a.sessionId, "worker"],
          [b.sessionId, "reviewer"],
        ]),
      },
    );
    cleanup.push(() => {
      room.close();
      board.close();
      goals.close();
    });
    function command(actor: typeof a, text: string) {
      actor.send(text);
      room.tick();
      return actor.poll();
    }
    return { a, b, board, goals, room, command, id };
  });
}

test("same room, member names, goal, task and topic in concurrent projects cannot exchange events or leases", async () => {
  const [timer, xhs] = await parallel();
  for (const p of [timer, xhs]) {
    expect(p.command(p.a, "GOPEN delivery " + p.id + " objective")).toContain(
      "ACTIVE",
    );
    expect(p.command(p.a, "TASK delivery code " + p.id + " details")).toContain(
      "OPEN",
    );
    p.command(p.b, "SUB updates");
  }
  expect(() => timer.a.send("direct", xhs.b.sessionId)).toThrow();
  expect(() => xhs.a.send("direct", timer.b.sessionId)).toThrow();
  timer.a.send("PUB updates timer-private");
  xhs.a.send("PUB updates media-private");
  timer.room.tick();
  expect(xhs.b.poll()).toBe("");
  xhs.room.tick();
  const left = timer.b.poll(),
    right = xhs.b.poll();
  expect(left).toContain("timer-private");
  expect(left).not.toContain("media-private");
  expect(right).toContain("media-private");
  expect(right).not.toContain("timer-private");
  timer.room.tick();
  xhs.room.tick();
  const foreign = timer.board.history().find((f) => f.type === "updates")!;
  expect(xhs.command(xhs.b, "REPLY " + foreign.id + " invalid")).toContain(
    "invalid parent",
  );
  expect(xhs.board.history().some((f) => f.summary.includes("invalid"))).toBe(
    false,
  );
  const token = (s: string) => s.match(/token=([\w-]+)/)![1];
  const a = token(timer.command(timer.a, "CLAIM delivery code"));
  const b = token(xhs.command(xhs.a, "CLAIM delivery code"));
  expect(a).not.toBe(b);
  expect(xhs.command(xhs.a, "START delivery code " + a)).toContain("lease");
  expect(timer.command(timer.a, "START delivery code " + a)).toContain(
    "WORKING",
  );
  const ack = timer.command(
    timer.a,
    "SUBMIT delivery code " + a + " timer-artifact",
  );
  const v = ack.match(/version=([\w-]+)/)![1];
  expect(
    timer.command(timer.b, "ACCEPT delivery code " + v + " tested"),
  ).toContain("ACCEPTED");
  expect(timer.command(timer.b, "FINISH delivery timer-release")).toContain(
    "SUCCEEDED",
  );
  expect(timer.goals.active("delivery")).toBe(false);
  expect(xhs.goals.active("delivery")).toBe(true);
  expect(xhs.command(xhs.a, "START delivery code " + b)).toContain("WORKING");
  const status = xhs.command(xhs.b, "STATUS delivery");
  expect(status).toContain("WORKING");
  expect(status).not.toContain("timer-artifact");
  expect(status).not.toContain(a);
  expect(xhs.board.history().every((e) => e.project === "xhs")).toBe(true);
});
