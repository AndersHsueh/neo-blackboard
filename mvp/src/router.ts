import { checkRule, name, principal } from "./contracts";
import * as notify from "./notify";
import type { Fact, Subscription } from "./types";
import type { Store } from "./storage";
import {
  agentCanReadRoom,
  trustedWebPost,
  webPostDelivery,
  webPostTier,
} from "./web-post";

export function cursor(s: Store) {
  return s.one<{ n: number }>("SELECT coalesce(max(seq),0) n FROM events")!.n;
}

// Rules take effect at publication boundaries, even when the router is behind.
export function subscribe(s: Store, sub: Subscription) {
  const rule = checkRule(s, sub),
    spec = JSON.stringify(rule);
  const current = s.one<{ spec: string }>(
    "SELECT spec FROM rules WHERE project=? AND agent=? AND name=? AND through_seq IS NULL",
    s.project,
    rule.agent,
    rule.name,
  );
  if (current) {
    if (current.spec !== spec) throw Error("subscription conflict");
    return;
  }
  s.run(
    "INSERT INTO rules(project,agent,name,spec,after_seq) VALUES (?,?,?,?,?)",
    s.project,
    rule.agent,
    rule.name,
    spec,
    cursor(s),
  );
  s.record("subscribe", rule.agent, rule.name);
}
export function unsubscribe(s: Store, agent: string, rule: string) {
  principal(s, agent);
  if (
    s.run(
      "UPDATE rules SET through_seq=? WHERE project=? AND agent=? AND name=? AND through_seq IS NULL",
      cursor(s),
      s.project,
      agent,
      name(rule),
    )
  )
    s.record("unsubscribe", agent, rule);
}

function route(s: Store, seq: number, event: Fact) {
  const web = event.provenance ? trustedWebPost(s, event) : null;
  if (web) {
    if (web.kind === "discussion" && web.targetSource === "none") {
      const rules = s.all<{ spec: string }>(
        `SELECT r.spec FROM rules r JOIN agents a ON r.project=a.project AND r.agent=a.agent
         WHERE r.project=? AND r.after_seq<? AND (r.through_seq IS NULL OR r.through_seq>=?)
           AND a.mode!='stopped' AND a.discard_through<?`,
        s.project,
        seq,
        seq,
        seq,
      );
      const subscribers = new Set<string>();
      for (const { spec } of rules) {
        const sub = JSON.parse(spec) as Subscription;
        // Web posts never participate in multi-condition join subscriptions.
        if (sub.all.length !== 1) continue;
        const f = sub.all[0];
        if (
          f.topic === event.topic &&
          f.type === event.type &&
          (!f.from || f.from === event.author) &&
          !web.humans.includes(sub.agent) &&
          agentCanReadRoom(s, s.project, sub.agent)
        )
          subscribers.add(sub.agent);
      }
      if (subscribers.size)
        notify.routeEvent(s, event, [...subscribers], "discussion");
      return;
    }
    const delivery = webPostDelivery(s, seq, web);
    for (const skipped of delivery.skipped)
      s.record("web_post_skipped", skipped.id, event.id, skipped.reason);
    if (delivery.agents.length)
      notify.routeEvent(s, event, delivery.agents, webPostTier(web));
    return;
  }
  const rules = s.all<{ id: number; spec: string }>(
    `
    SELECT r.id,r.spec FROM rules r JOIN agents a ON r.project=a.project AND r.agent=a.agent
    WHERE r.project=? AND r.after_seq<? AND (r.through_seq IS NULL OR r.through_seq>=?)
      AND a.mode!='stopped' AND a.discard_through<?`,
    s.project,
    seq,
    seq,
    seq,
  );
  const single: string[] = [];
  for (const { id, spec } of rules) {
    const { agent, all, name }: Subscription = JSON.parse(spec);
    const slot = all.findIndex(
      (f) => f.topic === event.topic && f.type === event.type && (!f.from || f.from === event.author),
    );
    if (slot < 0) continue;
    if (all.length === 1) {
      single.push(agent);
      continue;
    }
    const key = [id, event.workflow] as const;
    if (!s.run("INSERT OR IGNORE INTO arrivals VALUES (?,?,?,?)", ...key, slot, event.id)) continue;
    s.record("arrive", agent, event.id, name + "[" + slot + "]");
    const inputs = s
      .all<{ event: string }>(
        "SELECT event FROM arrivals WHERE rule=? AND workflow=? ORDER BY slot",
        ...key,
      )
      .map((r) => r.event);
    if (inputs.length !== all.length) continue;
    const dedup = "join:" + id + ":" + event.workflow;
    const job = crypto.randomUUID();
    if (
      s.run(
        `INSERT INTO jobs(id,project,agent,workflow,dedup,inputs,state,due)
      VALUES (?,?,?,?,?,?,'ready',?) ON CONFLICT(project,agent,dedup) DO NOTHING`,
        job,
        s.project,
        agent,
        event.workflow,
        dedup,
        JSON.stringify(inputs),
        Date.now(),
      )
    )
      s.record("enqueue", agent, job, JSON.stringify(inputs));
  }
  if (single.length) notify.routeEvent(s, event, [...new Set(single)]);
}
export function dispatch(s: Store, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error("invalid batch size");
  const rows = s.all<{ seq: number; fact: string }>(
    "SELECT seq,fact FROM events WHERE project=? AND routed=0 ORDER BY seq LIMIT ?",
    s.project,
    limit,
  );
  for (const { seq, fact } of rows) {
    route(s, seq, JSON.parse(fact));
    s.run("UPDATE events SET routed=1 WHERE seq=?", seq);
  }
  notify.flush(s);
  notify.observe(s);
  return rows.length;
}
