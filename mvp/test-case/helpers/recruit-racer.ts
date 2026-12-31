import { appendFileSync, writeFileSync } from "node:fs";
import { Board } from "../../src/board";
import { Membership } from "../../src/neo/membership";
import { Recruitment } from "../../src/recruitment";

const [dbPath, project, org, host, demandKey, role, employee, capsCsv, spawnLog, ready] = Bun.argv.slice(2);
const board = new Board(dbPath, project);
const ms = new Membership(board, org, host);
const rec = new Recruitment(board, ms, {
  spawner: (req) => {
    appendFileSync(spawnLog, req.employee + "\n");
    return {
      employee: req.employee,
      session: "sess-" + req.employee,
      name: req.employee,
      read: req.read,
      publish: req.publish,
    };
  },
});

// Barrier: wait until every racer process has opened the DB.
writeFileSync(ready, "");
if ((await Bun.stdin.text()) !== "go") throw new Error("barrier cancelled");

try {
  const result = await rec.staffDemand(
    host,
    {
      demandKey,
      role,
      responsibilities: "Handle concurrent demand " + demandKey,
      capabilities: capsCsv.split(","),
      workload: 1,
      budgetMicroUSD: 300,
      estimatedCalls: 1,
      acceptanceCriteria: "Benchmark passes",
    },
    {
      employee,
      read: ["room", "work"],
      publish: ["room", "work"],
    },
  );
  console.log(
    JSON.stringify({
      outcome: result.outcome,
      created: result.created,
      spawned: result.spawned,
      reason: result.reason ?? null,
      postingId: result.posting.id,
      assignedAgent: result.posting.assignedAgent,
    }),
  );
} finally {
  board.close();
}
