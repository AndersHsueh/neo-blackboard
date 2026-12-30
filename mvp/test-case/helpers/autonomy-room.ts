// Test-only bridge: production Room, Board and Goals, with two precise crash points.
// Never launches a model, a user's Neo session, or external tools other than the pinned checker.
import { join } from "node:path";
import { Board } from "../../src/board";
import { Goals } from "../../src/goals";
import { hostCheck } from "../../src/host";
import { neoMailbox, online, Room } from "../../src/neo/room";

const [root, fault] = Bun.argv.slice(2);
if (!root || !["publish", "delivery", "none"].includes(fault))
  throw Error("test arguments");
const modules = await neoMailbox();
const goal = "media";
const host = "board-TestRoom";
const board = new Board(join(root, "board.sqlite"), "autonomy", {
  leaseMs: 800,
});
const goals = new Goals(join(root, "goals.sqlite"), {
  ...hostCheck(join(import.meta.dir, "../../examples/check-delivery.ts")),
  creators: ["operator"],
  maxCommands: 30,
  maxDurationMs: 60_000,
});
goals.command("operator", "GOPEN media verify budget", "open:media");

const terminal = (body: string) =>
  body.includes("Goal media SUCCEEDED STATUS media");
const ack = goals.ackNotice.bind(goals);
if (fault === "publish") {
  goals.ackNotice = (id: string) => {
    // Room publishes in its own DB BEFORE calling this function. Abrupt
    // exit leaves the goal notice unacknowledged in the other DB.
    if (goals.pendingNotices().some((n) => n.id === id && terminal(n.body)))
      process.exit(86);
    ack(id);
  };
}
const room = new Room(
  modules,
  root,
  board,
  "TestRoom",
  host,
  online(modules, root),
  (...args: string[]) => {
    if (
      fault === "delivery" &&
      args[0] === "投递" &&
      args[1] === "goal.media"
    ) {
      const [, , recipient, mid] = args;
      const env = modules.state.readJsonOrNull(
        modules.types.messagePath(root, recipient, mid),
      );
      // At this point the real Neo mailbox file AND delivery record exist,
      // but the bridge has not yet seen a receiver receipt.
      if (env && terminal(env.body)) process.exit(87);
    }
  },
  32,
  { goals, goal, perAgent: 18, discussionLimit: 6 },
);
const timer = setInterval(() => room.tick(), 20);
process.once("SIGTERM", () => {
  clearInterval(timer);
  room.close();
  board.close();
  goals.close();
});
room.tick();
