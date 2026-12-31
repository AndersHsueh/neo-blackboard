import { append, name, principal } from "./contracts";
import type { Store } from "./storage";
import type { Fact, Result } from "./types";

// Reserve before executing an external command. Retry the SAME envelope after a
// crash without charging it twice. Goal and event stores deduplicate independently.
export function reserve(
  s: Store,
  session: string,
  request: string,
  body: string,
  limit: number,
  perActor: number,
  actor: string,
) {
  return s.write(() => {
    if (principal(s, session).mode !== "active") throw Error("inactive actor");
    const existing = s.one<{ body: string }>(
      "SELECT body FROM commands WHERE project=? AND actor=? AND request=?",
      s.project,
      actor,
      request,
    );
    if (existing) {
      if (existing.body !== body) throw Error("command replay mismatch");
      return true;
    }
    const n = s.one<{ total: number; mine: number }>(
      "SELECT count(*) total,coalesce(sum(actor=?),0) mine FROM commands WHERE project=?",
      actor,
      s.project,
    )!;
    if (n.total >= limit || n.mine >= perActor) return false;
    s.run("INSERT INTO commands VALUES (?,?,?,?)", s.project, actor, request, body);
    return true;
  });
}

export function respond(s: Store, actor: string, parentId: string, result: Result, key: string) {
  return s.write(() => {
    const { grant, mode } = principal(s, actor);
    const row = s.one<{ fact: string }>(
      "SELECT fact FROM events WHERE project=? AND id=?",
      s.project,
      name(parentId),
    );
    if (!row || mode !== "active") throw Error("parent denied");
    const parent: Fact = JSON.parse(row.fact);
    if (!grant.read.includes(parent.topic) || result.topic !== parent.topic)
      throw Error("parent denied");
    const request = "reply:" + key;
    if (
      !s.one(
        "SELECT 1 FROM events WHERE project=? AND author=? AND request=?",
        s.project,
        actor,
        request,
      )
    ) {
      if (parent.depth >= s.policy.maxDepth) throw Error("depth budget");
      const n = s.one<{ n: number }>(
        "SELECT count(*) n FROM events WHERE project=? AND workflow=?",
        s.project,
        parent.workflow,
      )!.n;
      if (n >= s.policy.maxEvents) throw Error("event budget");
    }
    return append(s, actor, result, request, [parent]);
  });
}

export function mark(s: Store, key: string) {
  return !!s.run("INSERT OR IGNORE INTO notices VALUES (?,?)", s.project, key);
}

// Only alert. Missing dependencies must never be fabricated to make a join runnable.
export function alerts(s: Store, waitMs: number, now: number, deadOwner = "host") {
  return s.write(() => {
    const messages: string[] = [];
    const emit = (id: string, text: string) => {
      if (mark(s, id)) {
        s.record("alert", null, id, text);
        messages.push(text);
      }
    };
    for (const j of s.all<{ id: string; agent: string; reason: string }>(
      `SELECT id,agent,reason FROM jobs WHERE project=? AND state='dead'`,
      s.project,
    ))
      emit("dead:" + j.id, `死信 ${j.id} ${j.agent} owner=${deadOwner} ${j.reason}`);
    for (const j of s.all<{
      id: number;
      workflow: string;
      agent: string;
      name: string;
      n: number;
      total: number;
    }>(
      `
   SELECT r.id,r.name,r.agent,a.workflow,count(*) n,json_array_length(r.spec,'$.all') total
   FROM arrivals a JOIN rules r ON r.id=a.rule JOIN events e ON e.id=a.event
   WHERE r.project=? AND r.through_seq IS NULL GROUP BY r.id,a.workflow
   HAVING count(*) < json_array_length(r.spec,'$.all') AND max(json_extract(e.fact,'$.createdAt'))<=?`,
      s.project,
      now - waitMs,
    ))
      emit(
        `join:${j.id}:${j.workflow}`,
        `依赖等待超时 ${j.agent} ${j.name} ${j.workflow} ${j.n}/${j.total}`,
      );
    return messages;
  });
}
