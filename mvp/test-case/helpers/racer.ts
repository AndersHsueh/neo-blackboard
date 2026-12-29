import { writeFileSync } from "node:fs";
import { Board } from "../../src/board";

const [path, operation, ready] = Bun.argv.slice(2);
const board = new Board(path, "race");

if (operation === "crash") {
  const job = board.claim("worker");
  if (!job) throw new Error("no committed delivery to claim");
  // Preserve the stale lease outside SQLite to simulate a late response on restart.
  writeFileSync(ready, JSON.stringify(job));
  process.kill(process.pid, "SIGKILL");
  throw new Error("crash injection did not terminate the process");
}

// Hold independent connections at a barrier until every racer has opened the DB.
writeFileSync(ready, "");
if ((await Bun.stdin.text()) !== "go") throw new Error("barrier cancelled");

try {
  switch (operation) {
    case "publish":
      console.log(
        JSON.stringify(
          board.publish(
            "source",
            {
              topic: "build",
              type: "schema.ready",
              summary: "v1",
            },
            "same-key",
          ).id,
        ),
      );
      break;
    case "dispatch":
      console.log(JSON.stringify(board.dispatch()));
      break;
    case "claim":
      console.log(JSON.stringify(board.claim("worker")));
      break;
    default:
      throw new Error("unknown operation");
  }
} finally {
  board.close();
}
