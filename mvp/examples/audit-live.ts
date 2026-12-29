// Read-only audit of dedicated experiment rooms. No model calls, prompts or private transcripts exported.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { readFileSync, readdirSync } from "node:fs";
import { Goals } from "../src/goals";
import { projectById, usageSummary } from "../src/project";
import { strict as assert } from "node:assert";
const [id, own, foreign] = Bun.argv.slice(2);
if (!["pomodoro", "media", "timer"].includes(id)) throw Error("expected demo project id");
const p = projectById(id);
const room = join(p.stateDir, "rooms", "Board");
const goal = JSON.parse(Goals.inspect(join(room, "goals.sqlite"), id));
assert.equal(goal.state, "SUCCEEDED");
const db = new Database(join(room, "board.sqlite"), { readonly: true });
const facts = db
  .query<{ fact: string }, [string]>("SELECT fact FROM events WHERE project=? ORDER BY seq")
  .all(id)
  .map((x) => JSON.parse(x.fact));
const byId = new Map(facts.map((x) => [x.id, x]));
for (const x of facts) {
  assert.equal(x.project, id);
  if (foreign) assert(!x.summary.includes(foreign));
  for (const parent of x.parents) {
    const before = byId.get(parent);
    assert.equal(x.workflow, before.workflow);
    assert.equal(x.depth, before.depth + 1);
  }
}
assert(facts.some((f) => f.type === "team" && (!own || f.summary.includes(own))));
const sessions = join(p.stateDir, "sessions");
const participants = readdirSync(sessions)
  .filter((f) => f.endsWith(".json"))
  .map((file) => {
    const json = readFileSync(join(sessions, file), "utf8");
    const session = file.slice(0, -5);
    const messages = JSON.parse(json).messages;
    const knowledge = messages.filter(
      (m: any) => m.role === "tool" && m.name === "project_knowledge",
    );
    assert(knowledge.length > 0, session + " did not query knowledge");
    if (own) assert(knowledge.some((m: any) => JSON.stringify(m.content).includes(own)));
    if (foreign) assert(!json.includes(foreign), session + " crossed project");
    const received = db
      .query<{ n: number }, [string]>(
        "SELECT count(*) n FROM jobs WHERE agent=? AND state='done' AND json_extract(inputs,'$[0]') IN (SELECT id FROM events WHERE author<>jobs.agent AND json_extract(fact,'$.type')='team')",
      )
      .get(session)!.n;
    assert(received > 0, session + " no peer receipts");
    return {
      session,
      knowledgeCalls: knowledge.length,
      peerTeamReceipts: received,
      noForeignMarker: foreign ? true : undefined,
      usage: usageSummary(p, session),
    };
  });
assert.equal(participants.length, id === "timer" ? 4 : 2);
const team = new Set(participants.map((x) => x.session));
const operatorFinish = goal.result.actor === "operator";
assert(
  (team.has(goal.result.actor) || (id === "timer" && operatorFinish)) &&
    goal.result.verification.includes("PASS"),
);
const tasks = goal.tasks.map((t: any) => {
  assert.equal(t.state, "ACCEPTED");
  assert(team.has(t.submission.author) && team.has(t.review.actor));
  assert.notEqual(t.submission.author, t.review.actor);
  assert.notEqual(t.submission.author, goal.result.actor);
  assert(
    t.review.verification.includes(t.submission.version) && t.review.verification.includes("PASS"),
  );
  assert(goal.result.verification.includes(t.submission.version));
  return {
    id: t.id,
    state: t.state,
    ...t.submission,
    reviewer: t.review.actor,
    verification: t.review.verification,
  };
});
const journal = new Database(join(room, "goals.sqlite"), { readonly: true });
const timeline = journal
  .query(
    "SELECT at,actor,substr(command,1,instr(command,' ')-1) action FROM goal_commands ORDER BY rowid",
  )
  .all();
console.log(
  JSON.stringify(
    {
      project: id,
      goal: goal.state,
      participants,
      usage: usageSummary(p),
      events: facts.length,
      replies: facts.filter((f) => f.depth > 0).length,
      tasks,
      operatorFinish,
      finalVerifier: goal.result.actor,
      finalEvidence: goal.result.verification,
      timeline,
    },
    null,
    2,
  ),
);
db.close();
journal.close();
