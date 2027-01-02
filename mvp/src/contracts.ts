import type { Fact, Grant, Mode, Result, Subscription } from "./types";
import type { Store } from "./storage";
import { isValidWebPostProof } from "./identity";
import { isReservedWebPostType, trustedWebPost, type WebProvenance } from "./web-post";

export function name(s: string) {
  if (typeof s !== "string" || !/^[\p{L}\p{N}_.:@/-]{1,160}$/u.test(s))
    throw Error("invalid identifier");
  return s;
}
function string(s: string, max: number) {
  if (typeof s !== "string" || !s.trim() || s.length > max || s.includes("\0"))
    throw Error("invalid text");
  return s;
}
function keys(obj: object, allowed: string[]) {
  if (
    !obj ||
    typeof obj !== "object" ||
    Array.isArray(obj) ||
    Object.keys(obj).some((k) => !allowed.includes(k))
  )
    throw Error("invalid fields");
}
export function normalizeGrant(g: Grant): Grant {
  if (g.runLimit !== undefined && (!Number.isSafeInteger(g.runLimit) || g.runLimit < 1))
    throw Error("invalid run limit");
  const list = (xs: string[]) => [...new Set(xs.map(name))].sort();
  return {
    agent: name(g.agent),
    read: list(g.read),
    publish: list(g.publish),
    runLimit: g.runLimit,
  };
}
export function principal(s: Store, agent: string) {
  const row = s.one<{ mode: Mode; config: string }>(
    "SELECT mode,config FROM agents WHERE project=? AND agent=?",
    s.project,
    name(agent),
  );
  if (!row) throw Error("unknown agent");
  return { mode: row.mode, grant: JSON.parse(row.config) as Grant };
}
export function checkRule(s: Store, sub: Subscription): Subscription {
  const { grant } = principal(s, sub.agent);
  if (!Array.isArray(sub.all) || !sub.all.length || sub.all.length > 32)
    throw Error("invalid dependency count");
  const all = sub.all.map((f) => {
    keys(f, ["topic", "type", "from"]);
    if (!grant.read.includes(f.topic)) throw Error("read denied");
    if (f.from !== undefined) principal(s, f.from);
    else if (sub.all.length > 1) throw Error("join requires explicit producers");
    return { topic: name(f.topic), type: name(f.type), from: f.from };
  });
  if (new Set(all.map((x) => JSON.stringify(x))).size !== all.length)
    throw Error("duplicate dependency");
  return { agent: sub.agent, name: name(sub.name), all };
}
export function normalizeResult(g: Grant, r: Result): Result {
  keys(r, ["topic", "type", "summary", "artifacts"]);
  if (!g.publish.includes(r.topic)) throw Error("publish denied");
  const result: Result = {
    topic: name(r.topic),
    type: name(r.type),
    summary: string(r.summary, 16384),
  };
  if (r.artifacts !== undefined) {
    if (!Array.isArray(r.artifacts) || r.artifacts.length > 32) throw Error("invalid artifacts");
    result.artifacts = r.artifacts.map((a) => {
      keys(a, ["uri", "version"]);
      return { uri: string(a.uri, 2048), version: string(a.version, 256) };
    });
  }
  return result;
}
export interface WebAppendOptions {
  proof: symbol;
  provenance: WebProvenance;
  at: number;
}

export function append(
  s: Store,
  agent: string,
  r: Result,
  key: string,
  parents: Fact[] = [],
  previousId?: string,
  goal = parents[0]?.goal,
  web?: WebAppendOptions,
): Fact {
  if (web && !isValidWebPostProof(web.proof))
    throw Error("FORBIDDEN: 不能伪造网页帖子来源");
  if (!web && typeof key === "string" && key.startsWith("webpost:"))
    throw Error("FORBIDDEN: 保留的网页帖子请求");
  const { grant, mode } = principal(s, agent);
  const body = normalizeResult(grant, r);
  if (!web) {
    if (previousId !== undefined) {
      const priorRow = s.one<{ fact: string }>(
        "SELECT fact FROM events WHERE project=? AND id=?",
        s.project,
        name(previousId),
      );
      if (priorRow && trustedWebPost(s, JSON.parse(priorRow.fact) as Fact))
        throw Error("FORBIDDEN: 不能修订网页帖子");
    }
    if (isReservedWebPostType(body.type)) {
      const historical = s.one<{ fact: string }>(
        "SELECT fact FROM events WHERE project=? AND author=? AND request=?",
        s.project,
        agent,
        string(key, 512),
      );
      // Historical facts written before these types were reserved remain idempotently readable.
      if (!historical || trustedWebPost(s, JSON.parse(historical.fact) as Fact))
        throw Error("FORBIDDEN: 保留的网页帖子类型");
    }
  }
  const existing = s.one<{ fact: string }>(
    "SELECT fact FROM events WHERE project=? AND author=? AND request=?",
    s.project,
    agent,
    string(key, 512),
  );
  if (existing) {
    const fact: Fact = JSON.parse(existing.fact);
    const { topic, type, summary, artifacts } = fact;
    if (
      fact.previousId !== previousId ||
      fact.goal !== goal ||
      JSON.stringify(fact.parents) !== JSON.stringify(parents.map((x) => x.id)) ||
      JSON.stringify({ topic, type, summary, artifacts }) !== JSON.stringify(body)
    )
      throw Error("idempotency conflict");
    return fact;
  }
  if (mode === "stopped" || (!parents.length && mode !== "active")) throw Error("agent inactive");
  let version = 1;
  if (previousId !== undefined) {
    const prev = s.one<{ fact: string }>(
      "SELECT fact FROM events WHERE project=? AND author=? AND id=?",
      s.project,
      agent,
      name(previousId),
    );
    if (!prev) throw Error("revision denied");
    const prior: Fact = JSON.parse(prev.fact);
    if (prior.topic !== body.topic) throw Error("revision topic mismatch");
    if (s.one("SELECT 1 FROM revisions WHERE previous=?", previousId))
      throw Error("stale revision");
    version = (prior.version ?? 1) + 1;
  }
  const id = crypto.randomUUID();
  const fact: Fact = {
    ...body,
    ...(goal ? { goal: name(goal) } : {}),
    id,
    version,
    ...(previousId ? { previousId } : {}),
    author: agent,
    project: s.project,
    workflow: parents[0]?.workflow ?? id,
    parents: parents.map((x) => x.id),
    depth: Math.max(-1, ...parents.map((x) => x.depth)) + 1,
    createdAt: web ? web.at : Date.now(),
    ...(web ? { provenance: { ...web.provenance } } : {}),
  };
  s.run(
    "INSERT INTO events(project,id,author,workflow,request,fact) VALUES (?,?,?,?,?,?)",
    s.project,
    id,
    agent,
    fact.workflow,
    key,
    JSON.stringify(fact),
  );
  if (previousId) s.run("INSERT INTO revisions VALUES (?,?)", previousId, id);
  if (web) s.record("publish", agent, id, fact.type, web.at);
  else s.record("publish", agent, id, fact.type);
  return fact;
}
