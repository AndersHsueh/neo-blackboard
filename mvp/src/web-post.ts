import { createHmac, hkdfSync } from "node:crypto";
import { basename, dirname } from "node:path";
import type { Fact } from "./types";
import type { Store } from "./storage";
import {
  decodeHtmlEntitiesOnce,
  isNewProjectPayload,
  normalizeNewProjectField,
  type HumanMember,
} from "./identity";
import { formatMemberDisplayName } from "./member-labels";

export type WebPostKind = "discussion" | "task" | "approval";
export const WEB_POST_TYPES: Record<WebPostKind, string> = {
  discussion: "webpost.discussion",
  task: "task.webpost",
  approval: "approval.webpost",
};
export const WEB_POST_LIMITS = {
  maxContentLength: 2000,
  maxMentions: 5,
  maxApprovalMentions: 3,
};

export class WebPostError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "WebPostError";
  }
}
export function fail(status: number, code: string, message: string): never {
  throw new WebPostError(status, code, message);
}

export interface PostMember {
  id: string;
  name: string;
  displayLabel: string;
  kind: "human" | "agent" | "external";
  mode: string;
}
export interface PostRecipient {
  id: string;
  kind: "human" | "agent" | "external";
  displayLabel: string;
  delivery: "work" | "critical" | "web";
}
export type TargetSource = "mentions" | "default_admins" | "none";
export interface WebPostMeta {
  kind: WebPostKind;
  targetSource: TargetSource;
  mentions: PostRecipient[];
}
export interface WebPostAudit extends WebPostMeta {
  v: 1;
  recipients: PostRecipient[];
  humans: string[];
  fingerprint: string;
}
export interface WebProvenance {
  source: "web-human";
  contentMode: "plain-text";
  neutralized: boolean;
}

export function isReservedWebPostType(type: unknown): boolean {
  if (typeof type !== "string") return false;
  const t = type.toLowerCase();
  return (
    t.startsWith("webpost.") || t === "task.webpost" || t === "approval.webpost"
  );
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export interface PostInput {
  projectId: string;
  kind: WebPostKind;
  content: string;
  mentions: string[];
  confirmation?: { confirmed: boolean; recipients: string[] };
}

/** Validate request shape. Content and confirmation values are checked after authorization. */
export function parsePostShape(body: unknown): PostInput {
  if (!isObject(body)) fail(400, "INVALID_POST", "请求体必须是 JSON 对象");
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) {
    if (["author", "memberId", "authorId"].includes(k))
      fail(400, "AUTHOR_NOT_ALLOWED", "作者由登录会话确定，不能自行指定");
  }
  const allowed = ["projectId", "kind", "content", "mentions", "confirmation"];
  for (const k of Object.keys(b))
    if (!allowed.includes(k)) fail(400, "INVALID_POST", "请求包含不支持的字段");
  if (typeof b.projectId !== "string" || !/^[0-9a-f]{16}$/.test(b.projectId))
    fail(400, "INVALID_POST", "项目 id 格式错误");
  const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);
  const kind = has("kind") ? b.kind : "discussion";
  if (kind !== "discussion" && kind !== "task" && kind !== "approval")
    fail(400, "INVALID_POST", "帖子类型无效");
  if (typeof b.content !== "string") {
    if (!has("content")) fail(400, "INVALID_POST", "缺少正文");
    fail(400, "INVALID_POST", "正文必须是字符串");
  }
  const mentions = has("mentions") ? b.mentions : undefined;
  if (has("mentions")) {
    if (!Array.isArray(mentions))
      fail(400, "INVALID_POST", "mentions 必须是数组");
    if ((mentions as unknown[]).some((m) => typeof m !== "string"))
      fail(400, "INVALID_MENTION", "只能 @ 具体成员");
  }
  if (kind === "task" && !has("mentions"))
    fail(400, "INVALID_MENTION", "任务帖必须 @ 至少一位成员");
  if (has("confirmation")) {
    if (kind !== "approval")
      fail(400, "INVALID_POST", "只有审批请求可以带确认信息");
    const c = b.confirmation;
    if (!isObject(c)) fail(400, "INVALID_POST", "确认信息格式错误");
    const cc = c as Record<string, unknown>;
    if (Object.keys(cc).some((k) => k !== "confirmed" && k !== "recipients"))
      fail(400, "INVALID_POST", "确认信息包含不支持的字段");
    if (cc.confirmed === true) {
      if (
        !Array.isArray(cc.recipients) ||
        (cc.recipients as unknown[]).some((x) => typeof x !== "string")
      )
        fail(400, "INVALID_POST", "确认的接收者格式错误");
    }
  }
  return {
    projectId: b.projectId as string,
    kind: kind as WebPostKind,
    content: b.content as string,
    mentions: [...((mentions as string[] | undefined) ?? [])],
    ...(has("confirmation")
      ? {
          confirmation: b.confirmation as {
            confirmed: boolean;
            recipients: string[];
          },
        }
      : {}),
  };
}

export function validatePostContent(input: PostInput): string {
  const raw = input.content;
  if (raw.length > 8000) fail(400, "INVALID_CONTENT", "正文过长");
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff)
      fail(400, "INVALID_CONTENT", "正文包含非法字符");
  }
  const text = raw.replace(/\r\n|\r/g, "\n").trim();
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (
      (/\p{Cc}/u.test(ch) && ch !== "\n" && ch !== "\t") ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069)
    )
      fail(400, "INVALID_CONTENT", "正文包含禁用字符");
  }
  const len = [...text].length;
  if (len < 1 || len > WEB_POST_LIMITS.maxContentLength)
    fail(400, "INVALID_CONTENT", "正文须为 1–2000 个字符");
  const visible = [...text].filter(
    (ch) =>
      !/[\s\p{Default_Ignorable_Code_Point}\p{M}\p{Cf}\u2800\u{1d159}\u{13441}\u{13442}\u115f\u1160\u3164\uffa0]/u.test(
        ch,
      ),
  );
  if (!visible.length) fail(400, "INVALID_CONTENT", "正文不能为空");
  if (input.kind === "approval" && input.confirmation?.confirmed !== true)
    fail(400, "CONFIRMATION_REQUIRED", "发送审批请求前需要二次确认");
  return text;
}

const STRUCTURED_TAGS = [
  "#审批#",
  "#批准#",
  "#验收#",
  "#任务#",
  "#授权#",
  "#撤销授权#",
  "#系统#",
  "#命令#",
  "#new-project#",
  "#approval#",
  "#task#",
  "#grant#",
  "#revoke#",
  "#system#",
];

function fullyDecode(text: string): string {
  let cur = text;
  for (;;) {
    const next = decodeHtmlEntitiesOnce(cur).replace(
      /\\([\p{P}\p{S}])/gu,
      "$1",
    );
    if (next === cur) return cur;
    cur = next;
  }
}

function containsStructured(text: string, type: string): boolean {
  if (isNewProjectPayload("room", type, text)) return true;
  const n = normalizeNewProjectField(text);
  return STRUCTURED_TAGS.some((t) => n.includes(t));
}

export function prepareWebPostContent(
  original: string,
  kind: WebPostKind,
): { summary: string; provenance: WebProvenance } {
  const type = WEB_POST_TYPES[kind];
  const decoded = fullyDecode(original);
  const neutralized =
    containsStructured(original, type) || containsStructured(decoded, type);
  let summary = original;
  if (neutralized) {
    summary = [...decoded]
      .map((ch) => {
        const n = ch.normalize("NFKC");
        const cp = ch.codePointAt(0)!;
        if (
          ch.includes("#") ||
          n.includes("#") ||
          [0x266f, 0x22d5, 0xfe5f].includes(cp)
        )
          return "〔井号〕";
        if (ch.includes("&") || n.includes("&")) return "〔与号〕";
        return ch;
      })
      .join("");
    if (
      summary.length > 16384 ||
      normalizeNewProjectField(summary).includes("#") ||
      isNewProjectPayload("room", type, summary) ||
      containsStructured(summary, type)
    )
      summary = "（此帖含结构化标签，原文请在网页查看）";
  }
  return {
    summary,
    provenance: { source: "web-human", contentMode: "plain-text", neutralized },
  };
}

export interface Queryable {
  all<T>(sql: string, ...args: any[]): T[];
  one<T>(sql: string, ...args: any[]): T | null;
}

export function hasTable(q: Queryable, table: string): boolean {
  return !!q.one(
    "SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=?",
    table,
  );
}

function isTrustedAudit(
  fact: Fact,
  request: string,
  agent: string | null,
  detail: any,
): boolean {
  return (
    request.startsWith("webpost:") &&
    !!fact.provenance &&
    fact.provenance.source === "web-human" &&
    fact.provenance.contentMode === "plain-text" &&
    agent === fact.author &&
    isObject(detail) &&
    detail.v === 1 &&
    ["discussion", "task", "approval"].includes(String(detail.kind)) &&
    WEB_POST_TYPES[detail.kind as WebPostKind] === fact.type &&
    fact.topic === "room" &&
    Array.isArray(detail.recipients) &&
    Array.isArray(detail.mentions) &&
    Array.isArray(detail.humans)
  );
}

function safeJson(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

export function trustedWebPost(s: Store, fact: Fact): WebPostAudit | null {
  if (!fact || !fact.provenance) return null;
  const row = s.one<{ request: string; agent: string | null; detail: string }>(
    "SELECT e.request, a.agent, a.detail FROM events e JOIN audit_log a ON a.project=e.project AND a.ref=e.id AND a.action='web_post' WHERE e.project=? AND e.id=?",
    s.project,
    fact.id,
  );
  if (!row) return null;
  const detail = safeJson(row.detail);
  return isTrustedAudit(fact, row.request, row.agent, detail)
    ? (detail as WebPostAudit)
    : null;
}

/** Only trusted stored facts can identify a new-project declaration; web posts never do. */
export function isStoredNewProjectFact(s: Store, fact: Fact): boolean {
  if (trustedWebPost(s, fact)) return false;
  return isNewProjectPayload(fact.topic, fact.type, fact.summary);
}

/** Single serializer shared by POST responses and board snapshots. */
export function serializeWebPost(meta: WebPostAudit): WebPostMeta {
  return {
    kind: meta.kind,
    targetSource: meta.targetSource,
    mentions: meta.recipients.map((m) => ({
      id: m.id,
      kind: m.kind,
      displayLabel: m.displayLabel,
      delivery: m.delivery,
    })),
  };
}

/** Snapshot contract: the database event sequence, alongside each fact's id. */
export const SNAPSHOT_SEQ_FIELD = "seq";

export function webSnapshotFacts(
  q: Queryable,
  project: string,
): { facts: any[]; isWeb: Set<string> } {
  const rows = q.all<{
    seq: number;
    fact: string;
    routed: number;
    request: string;
  }>(
    "select seq,fact,routed,request from events where project=? order by seq",
    project,
  );
  const audits = new Map<string, { agent: string | null; detail: string }>();
  const originals = new Map<string, { agent: string | null; detail: string }>();
  if (rows.some((r) => r.request.startsWith("webpost:"))) {
    for (const a of q.all<{
      action: string;
      agent: string | null;
      ref: string;
      detail: string;
    }>(
      "select action,agent,ref,detail from audit_log where project=? and action in ('web_post','web_post_original') order by rowid",
      project,
    )) {
      (a.action === "web_post" ? audits : originals).set(a.ref, a);
    }
  }
  const isWeb = new Set<string>();
  // Each fact, including each revision, is stored in its own events row.
  const facts = rows.map(({ seq, fact, routed, request }) => {
    const f: Fact = JSON.parse(fact);
    const out: any = {
      version: 1,
      ...f,
      routed,
      [SNAPSHOT_SEQ_FIELD]: seq,
    };
    const a = audits.get(f.id);
    if (a) {
      const detail = safeJson(a.detail);
      if (isTrustedAudit(f, request, a.agent, detail)) {
        isWeb.add(f.id);
        out.webPost = serializeWebPost(detail);
        if (f.provenance?.neutralized) {
          const o = originals.get(f.id);
          const od = o && o.agent === f.author ? safeJson(o.detail) : null;
          if (od && typeof od.content === "string") out.summary = od.content;
          else console.error("web post original content missing", f.id);
        }
      }
    }
    return out;
  });
  return { facts, isWeb };
}

function strings(raw: string): string[] {
  const v = safeJson(raw);
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : [];
}

/** Read access of an agent, including membership scopes recorded for clients. */
export function agentCanReadRoom(
  q: Queryable,
  project: string,
  agent: string,
): boolean {
  const row = q.one<{ config: string }>(
    "SELECT config FROM agents WHERE project=? AND agent=?",
    project,
    agent,
  );
  if (!row) return false;
  const config = safeJson(row.config);
  if (!config || !Array.isArray(config.read) || !config.read.includes("room"))
    return false;
  if (hasTable(q, "client_members")) {
    const clients = q.all<{ origin: string; read_topics: string }>(
      "SELECT origin,read_topics FROM client_members WHERE project=? AND employee=?",
      project,
      agent,
    );
    if (
      clients.length &&
      !clients.some((c) => strings(c.read_topics).includes("room"))
    )
      return false;
  }
  if (hasTable(q, "member_bindings")) {
    const bindings = q.all<{ scope: string }>(
      "SELECT scope FROM member_bindings WHERE project=? AND agent=?",
      project,
      agent,
    );
    if (
      bindings.length &&
      !bindings.some((b) => {
        const scope = safeJson(b.scope);
        return (
          !!scope && Array.isArray(scope.read) && scope.read.includes("room")
        );
      })
    )
      return false;
  }
  return true;
}

export function humanCandidate(h: HumanMember): PostMember {
  return {
    id: h.memberId,
    name: h.displayName,
    displayLabel: formatMemberDisplayName(h.displayName, "human"),
    kind: "human",
    mode: "active",
  };
}

export function postCandidates(
  q: Queryable,
  file: string,
  project: string,
  self: string,
  projectHumans: HumanMember[],
  allHumanIds: Set<string>,
): { members: PostMember[]; defaultApprovalRecipients: PostMember[] } {
  const members: PostMember[] = [];
  const bindings = hasTable(q, "member_bindings")
    ? q.all<{ agent: string; display_name: string }>(
        "SELECT agent,display_name FROM member_bindings WHERE project=?",
        project,
      )
    : [];
  const clients = hasTable(q, "client_members")
    ? q.all<{ employee: string; origin: string; capability_labels: string }>(
        "SELECT employee,origin,capability_labels FROM client_members WHERE project=?",
        project,
      )
    : [];
  const system = "board-" + basename(dirname(file));
  const agents = q.all<{ agent: string; mode: string }>(
    "SELECT agent,mode FROM agents WHERE project=? ORDER BY rowid",
    project,
  );
  for (const a of agents) {
    if (a.agent === self || a.agent === system || allHumanIds.has(a.agent))
      continue;
    if (a.mode === "stopped" || !agentCanReadRoom(q, project, a.agent))
      continue;
    const binding = bindings.find((b) => b.agent === a.agent);
    const clientRows = clients.filter((c) => c.employee === a.agent);
    const client =
      clientRows.find((c) => c.origin === "external") ?? clientRows[0];
    const name = binding?.display_name ?? a.agent;
    const external = client?.origin === "external";
    members.push({
      id: a.agent,
      name,
      displayLabel: external
        ? formatMemberDisplayName(
            name,
            "external",
            strings(client!.capability_labels),
          )
        : formatMemberDisplayName(name, "internal"),
      kind: external ? "external" : "agent",
      mode: a.mode,
    });
  }
  for (const h of projectHumans) {
    if (h.memberId !== self && h.status === "active")
      members.push(humanCandidate(h));
  }
  const defaultApprovalRecipients = projectHumans
    .filter(
      (h) => h.memberId !== self && h.status === "active" && h.role === "admin",
    )
    .map(humanCandidate);
  return { members, defaultApprovalRecipients };
}

export const WEB_POST_HMAC_ENV = "BLACKBOARD_WEB_POST_HMAC_KEY";

/** Derive a domain-separated key from the persistent server secret. Fail closed. */
export function deriveWebPostFingerprintKey(
  secret: string | undefined,
): Buffer {
  if (typeof secret !== "string" || !/^[0-9a-fA-F]{64}$/.test(secret))
    return fail(503, "BOARD_UNAVAILABLE", "发帖服务暂不可用，请联系管理员");
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(secret, "hex"),
      Buffer.alloc(0),
      "neo-blackboard/web-post/fingerprint/v1",
      32,
    ),
  );
}

export function fingerprintOf(
  kind: WebPostKind,
  content: string,
  mentions: string[],
  secret: string | undefined,
): string {
  return createHmac("sha256", deriveWebPostFingerprintKey(secret))
    .update(JSON.stringify([kind, content, [...mentions].sort()]))
    .digest("hex");
}

export function sameSet(a: string[], b: string[]): boolean {
  const x = new Set(a),
    y = new Set(b);
  return (
    x.size === a.length && x.size === y.size && [...x].every((v) => y.has(v))
  );
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export interface Window {
  ms: number;
  max: number;
}

/** Milliseconds until another entry fits in the sliding window; 0 if allowed. */
export function windowWait(times: number[], now: number, w: Window): number {
  const active = times.filter((t) => t > now - w.ms).sort((a, b) => a - b);
  if (active.length < w.max) return 0;
  return Math.max(1, active[active.length - w.max] + w.ms - now);
}

export function raiseRate(waitMs: number): void {
  if (waitMs > 0)
    throw new WebPostError(
      429,
      "RATE_LIMITED",
      "发帖过于频繁，请稍后再试",
      Math.max(1, Math.ceil(waitMs / 1000)),
    );
}

export const PERSISTENT_LIMITS = {
  user: [
    { ms: MIN, max: 5 },
    { ms: HOUR, max: 60 },
    { ms: DAY, max: 200 },
  ],
  task: [{ ms: 10 * MIN, max: 10 }],
  approval: [
    { ms: 10 * MIN, max: 2 },
    { ms: HOUR, max: 5 },
    { ms: DAY, max: 10 },
  ],
  projectApproval: [
    { ms: 10 * MIN, max: 10 },
    { ms: DAY, max: 50 },
  ],
  project: [{ ms: 10 * MIN, max: 60 }],
} satisfies Record<string, Window[]>;

/** Single-process counters for cross-project limits. */
export class WebPostMemoryLimits {
  private buckets = new Map<string, number[]>();
  private lastSweep = 0;

  private sweep(now: number) {
    if (now - this.lastSweep < MIN && now >= this.lastSweep) return;
    this.lastSweep = now;
    for (const [k, times] of this.buckets) {
      const kept = times.filter((t) => t > now - 10 * MIN);
      if (kept.length) this.buckets.set(k, kept);
      else this.buckets.delete(k);
    }
  }
  private wait(key: string, now: number, w: Window): number {
    return windowWait(this.buckets.get(key) ?? [], now, w);
  }
  private add(key: string, now: number) {
    const kept = (this.buckets.get(key) ?? []).filter(
      (t) => t > now - 10 * MIN,
    );
    kept.push(now);
    this.buckets.set(key, kept);
  }
  takeRequest(user: string, now: number) {
    this.sweep(now);
    const key = "req:" + user;
    raiseRate(this.wait(key, now, { ms: MIN, max: 30 }));
    this.add(key, now);
  }
  check(user: string, kind: WebPostKind, now: number) {
    let wait = this.wait("post:" + user, now, { ms: MIN, max: 10 });
    if (kind === "approval")
      wait = Math.max(
        wait,
        this.wait("approval:" + user, now, { ms: 10 * MIN, max: 5 }),
      );
    raiseRate(wait);
  }
  commit(user: string, kind: WebPostKind, now: number) {
    this.add("post:" + user, now);
    if (kind === "approval") this.add("approval:" + user, now);
  }
}

export interface WebPostWrite {
  fingerprintSecret: string | undefined;
  projectId: string;
  key: string;
  input: PostInput;
  content: string;
  now: () => number;
  members: PostMember[];
  defaultApprovalRecipients: PostMember[];
  humanIds: Set<string>;
  memory: WebPostMemoryLimits;
  beforeAudit?: (action: string) => void;
  onRateLimited?: (recipients: string[]) => void;
}

export function webPostTier(
  meta: WebPostAudit,
): "critical" | "work" | "discussion" {
  if (meta.kind === "approval") return "critical";
  if (meta.kind === "task" || meta.targetSource === "mentions") return "work";
  return "discussion";
}

/** Shared by live routing and notification rebuild. */
export function webPostDelivery(
  s: Store,
  seq: number,
  meta: WebPostAudit,
): { agents: string[]; skipped: { id: string; reason: string }[] } {
  const agents: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  for (const r of meta.recipients) {
    if (
      r.kind === "human" ||
      r.delivery === "web" ||
      meta.humans.includes(r.id)
    )
      continue;
    const a = s.one<{ mode: string; discard_through: number }>(
      "SELECT mode,discard_through FROM agents WHERE project=? AND agent=?",
      s.project,
      r.id,
    );
    let reason: string | null = null;
    if (!a) reason = "not_in_project";
    else if (a.mode === "stopped") reason = "stopped";
    else if (!(a.discard_through < seq)) reason = "discarded";
    else if (!agentCanReadRoom(s, s.project, r.id)) reason = "read_denied";
    if (reason) skipped.push({ id: r.id, reason });
    else if (!agents.includes(r.id)) agents.push(r.id);
  }
  return { agents, skipped };
}
