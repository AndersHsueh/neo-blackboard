import type { Fact, Filter, Job, Result } from "./types";
import type { Store } from "./storage";
import { append, principal } from "./contracts";
import { isReservedWebPostType } from "./web-post";

interface Row {
  id: string;
  agent: string;
  workflow: string;
  attempt: number;
  inputs: string;
  expires: number;
}
function load(s: Store, row: Row): Fact[] {
  return JSON.parse(row.inputs).map((id: string) =>
    JSON.parse(
      s.one<{ fact: string }>("SELECT fact FROM events WHERE project=? AND id=?", s.project, id)!
        .fact,
    ),
  );
}
// The stored inputs and identity are authoritative even if the caller mutates its Job.
export function owned(s: Store, j: Job) {
  if (j.project !== s.project) return null;
  return s.one<Row>(
    `SELECT * FROM jobs WHERE project=? AND agent=? AND id=? AND token=?
    AND state='running' AND expires>?`,
    s.project,
    j.agent,
    j.id,
    j.token,
    Date.now(),
  );
}
export function reject(s: Store, row: Row, reason: string, terminal = false) {
  const dead = terminal || row.attempt >= s.policy.maxAttempts;
  const delay = Math.min(60000, s.policy.retryMs * 2 ** Math.min(row.attempt - 1, 20));
  s.run(
    "UPDATE jobs SET state=?,due=?,reason=?,token=NULL,expires=NULL WHERE id=?",
    dead ? "dead" : "ready",
    Date.now() + delay,
    reason,
    row.id,
  );
  s.record(dead ? "dead" : "retry", row.agent, row.id, reason);
}
export interface ClaimReservation {
  reserve(info: {
    jobId: string;
    agent: string;
    workflow: string;
    attempt: number;
    kind: "primary" | "retry";
  }): boolean;
}
export function claim(
  s: Store,
  agent: string,
  priorityAuthor?: string,
  onlyPriority = false,
  reservation?: ClaimReservation,
): Job | null {
  const { grant, mode } = principal(s, agent);
  if (mode !== "active") return null;
  const running = s.one<Row>(
    "SELECT * FROM jobs WHERE project=? AND agent=? AND state='running'",
    s.project,
    agent,
  );
  if (running) {
    if (running.expires > Date.now()) return null;
    reject(s, running, "lease expired");
  }
  const systemEvent = `EXISTS(
    SELECT 1 FROM events e WHERE e.id=json_extract(jobs.inputs,'$[0]')
    AND e.author=? AND json_extract(e.fact,'$.type') LIKE 'goal.%'
  )`;
  if (onlyPriority && !priorityAuthor) throw Error("priority author required");
  const filter = onlyPriority ? "AND " + systemEvent : "";
  const order =
    priorityAuthor && !onlyPriority ? "CASE WHEN " + systemEvent + " THEN 0 ELSE 1 END," : "";
  while (true) {
    const row = s.one<Row>(
      `SELECT * FROM jobs WHERE project=? AND agent=? AND state='ready'
      AND due<=? ${filter} ORDER BY CASE WHEN dedup LIKE 'critical:%' OR dedup LIKE 'new-project:%' THEN 2 WHEN dedup LIKE 'digest:%' THEN 0 ELSE 1 END DESC,${order} due,rowid LIMIT 1`,
      s.project,
      agent,
      Date.now(),
      ...(priorityAuthor ? [priorityAuthor] : []),
    );
    if (!row) return null;
    const inputs = load(s, row);
    if (inputs.some((f) => !grant.read.includes(f.topic))) {
      reject(s, row, "read denied", true);
      continue;
    }
    if (grant.runLimit !== undefined) {
      const used = s.one<{ n: number }>(
        "SELECT sum(attempt) n FROM jobs WHERE project=? AND agent=? AND workflow=?",
        s.project,
        agent,
        row.workflow,
      )!.n;
      if (used >= grant.runLimit) {
        reject(s, row, "run budget", true);
        continue;
      }
    }
    // Reserve the conservative model-call upper bound before dispatch. A denial
    // leaves the job ready (paused), never dead, so a human top-up can resume it.
    if (
      reservation &&
      !reservation.reserve({
        jobId: row.id,
        agent,
        workflow: row.workflow,
        attempt: row.attempt + 1,
        kind: row.attempt > 0 ? "retry" : "primary",
      })
    )
      return null;
    const token = crypto.randomUUID(),
      until = Date.now() + s.policy.leaseMs;
    s.run(
      `UPDATE jobs SET state='running',token=?,expires=?,attempt=attempt+1,reason=NULL WHERE id=?`,
      token,
      until,
      row.id,
    );
    s.record("claim", agent, row.id, String(row.attempt + 1));
    return {
      id: row.id,
      project: s.project,
      agent,
      workflow: row.workflow,
      inputs,
      attempt: row.attempt + 1,
      token,
      until,
    };
  }
}
export interface PendingTurn {
  checkpoint?: string;
  // Job ID -> event ID. We retain no mutable copy of the delivered Fact.
  taken: Map<string, string>;
}

// While the primary lease is live the single_runner index excludes other
// consumers of this inbox. No secondary lock survives a crash or failed turn.
function candidates(s: Store, row: Row) {
  const { grant, mode } = principal(s, row.agent);
  if (mode !== "active") return [];
  const jobs = s.all<Row>(
    `SELECT * FROM jobs WHERE project=? AND agent=? AND workflow=?
      AND state='ready' AND attempt=0 AND due<=? AND dedup LIKE 'event:%'
      ORDER BY due,rowid`,
    s.project,
    row.agent,
    row.workflow,
    Date.now(),
  );
  return jobs.flatMap((job) => {
    const inputs = load(s, job);
    if (inputs.length !== 1) return [];
    const fact = inputs[0];
    return grant.read.includes(fact.topic) &&
      fact.workflow === row.workflow &&
      fact.project === s.project
      ? [{ id: job.id, fact }]
      : [];
  });
}

export function take(s: Store, j: Job, pending: PendingTurn, filter: Required<Filter>) {
  const row = owned(s, j);
  if (!row) return null;
  const hit = candidates(s, row).find(
    ({ id, fact }) =>
      !pending.taken.has(id) &&
      fact.author === filter.from &&
      fact.topic === filter.topic &&
      fact.type === filter.type,
  );
  if (!hit) return null;
  pending.taken.set(hit.id, hit.fact.id);
  return hit.fact;
}

export function finish(s: Store, j: Job, output?: Result | void, pending?: PendingTurn) {
  const row = owned(s, j);
  if (!row) return false;
  const extra: Fact[] = [];
  if (pending?.taken.size) {
    const ready = new Map(candidates(s, row).map(({ id, fact }) => [id, fact]));
    for (const [jobId, eventId] of pending.taken) {
      const fact = ready.get(jobId);
      if (!fact || fact.id !== eventId) throw Error("in-turn delivery no longer eligible");
      extra.push(fact);
    }
  }
  let id = "";
  if (output !== undefined) {
    const inputs = [...load(s, row), ...extra];
    const count = s.one<{ n: number }>(
      "SELECT count(*) n FROM events WHERE project=? AND workflow=?",
      s.project,
      row.workflow,
    )!.n;
    if (count >= s.policy.maxEvents || inputs.some((x) => x.depth >= s.policy.maxDepth)) {
      reject(s, row, count >= s.policy.maxEvents ? "event budget" : "depth budget", true);
      return false;
    }
    const replyOutput =
      output && isReservedWebPostType(output.type) ? { ...output, type: "discussion" } : output;
    id = append(s, row.agent, replyOutput, "job:" + row.id, inputs).id;
  }
  if (pending?.checkpoint) {
    s.run(
      `INSERT INTO checkpoints(project,agent,path) VALUES (?,?,?)
      ON CONFLICT(project,agent) DO UPDATE SET path=excluded.path`,
      s.project,
      row.agent,
      pending.checkpoint,
    );
    s.record("checkpoint", row.agent, row.id);
  }
  if (pending)
    for (const [jobId, eventId] of pending.taken) {
      if (!s.run("UPDATE jobs SET state='done' WHERE id=? AND state='ready' AND attempt=0", jobId))
        throw Error("in-turn ACK conflict");
      s.record("in_turn", row.agent, row.id, eventId);
      s.record("ack", row.agent, jobId, id);
    }
  s.run("UPDATE jobs SET state='done',token=NULL,expires=NULL WHERE id=?", row.id);
  s.record("ack", row.agent, row.id, id);
  return true;
}
