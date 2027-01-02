import { append, normalizeGrant } from "./contracts";
import type { Store } from "./storage";
import type { Fact } from "./types";
import {
  PERSISTENT_LIMITS,
  WEB_POST_TYPES,
  fail,
  fingerprintOf,
  hasTable,
  prepareWebPostContent,
  raiseRate,
  sameSet,
  trustedWebPost,
  windowWait,
  type PostMember,
  type PostRecipient,
  type TargetSource,
  type WebPostAudit,
  type WebPostWrite,
  type Window,
} from "./web-post";

/** Must be called by Board only after verifying the dedicated web-post proof. */
export function writeWebPost(
  s: Store,
  author: string,
  w: WebPostWrite,
  proof: symbol,
): { created: boolean; fact: Fact; meta: WebPostAudit; routed: number } {
  return s.write(() => {
    const { input, content } = w;
    const kind = input.kind;
    const now = w.now();
    const fingerprint = fingerprintOf(
      kind,
      content,
      input.mentions,
      w.fingerprintSecret,
    );
    const request = "webpost:" + w.key;

    const existing = s.one<{ fact: string; routed: number }>(
      "SELECT fact,routed FROM events WHERE project=? AND author=? AND request=?",
      s.project,
      author,
      request,
    );
    if (existing) {
      const fact: Fact = JSON.parse(existing.fact);
      const meta = trustedWebPost(s, fact);
      if (!meta || meta.fingerprint !== fingerprint)
        return fail(409, "IDEMPOTENCY_CONFLICT", "该幂等键已用于不同内容");
      return { created: false, fact, meta, routed: existing.routed };
    }

    const byId = new Map(w.members.map((m) => [m.id, m]));
    const seen = new Set<string>();
    const max = kind === "approval" ? 3 : 5;
    if (
      input.mentions.length > max ||
      (kind === "task" && input.mentions.length === 0)
    )
      return fail(400, "INVALID_MENTION", "接收者数量不符合要求");
    for (const id of input.mentions) {
      if (id === author || seen.has(id) || !byId.has(id))
        return fail(400, "INVALID_MENTION", "包含不可 @ 的成员或重复成员");
      seen.add(id);
    }

    let targets: PostMember[] = input.mentions.map((id) => byId.get(id)!);
    let targetSource: TargetSource = input.mentions.length
      ? "mentions"
      : "none";
    if (kind === "approval") {
      if (!input.mentions.length) {
        targets = w.defaultApprovalRecipients;
        targetSource = "default_admins";
        if (!targets.length)
          return fail(
            409,
            "APPROVAL_RECIPIENT_REQUIRED",
            "没有默认审批管理员，请 @ 一位成员",
          );
      }
      if (
        input.confirmation?.confirmed !== true ||
        !Array.isArray(input.confirmation.recipients)
      )
        return fail(400, "CONFIRMATION_REQUIRED", "发送审批请求前需要二次确认");
      if (
        !sameSet(
          input.confirmation.recipients,
          targets.map((t) => t.id),
        )
      )
        return fail(
          409,
          "APPROVAL_TARGETS_CHANGED",
          "接收者已变化，请重新确认",
        );
    }

    const day = 24 * 60 * 60 * 1000;
    const rows = s.all<{
      at: number;
      agent: string;
      action: string;
      detail: string;
    }>(
      "SELECT at,agent,action,detail FROM audit_log WHERE project=? AND action IN ('web_post','web_approval_requested') AND at>?",
      s.project,
      now - day,
    );
    const posts = rows.filter((r) => r.action === "web_post");
    const approvals = rows.filter((r) => r.action === "web_approval_requested");
    const mine = posts.filter((r) => r.agent === author);
    const parsed = new Map(
      mine.map((r) => [r, JSON.parse(r.detail) as WebPostAudit]),
    );

    let wait = 0;
    const check = (list: { at: number }[], windows: Window[]) => {
      const times = list.map((r) => r.at);
      for (const win of windows)
        wait = Math.max(wait, windowWait(times, now, win));
    };
    check(mine, PERSISTENT_LIMITS.user);
    check(posts, PERSISTENT_LIMITS.project);
    if (kind === "task")
      check(
        mine.filter((r) => parsed.get(r)!.kind === "task"),
        PERSISTENT_LIMITS.task,
      );
    if (kind === "approval") {
      check(
        approvals.filter((r) => r.agent === author),
        PERSISTENT_LIMITS.approval,
      );
      check(approvals, PERSISTENT_LIMITS.projectApproval);
    }
    try {
      raiseRate(wait);
      w.memory.check(author, kind, now);
    } catch (e) {
      w.onRateLimited?.(targets.map((t) => t.id));
      throw e;
    }

    for (const r of mine) {
      if (r.at > now - 60_000 && parsed.get(r)!.fingerprint === fingerprint)
        return fail(409, "DUPLICATE_POST", "60 秒内已发送过相同内容");
    }

    const audit = (action: string, ref: string | null, detail: string) => {
      w.beforeAudit?.(action);
      s.record(action, author, ref, detail, now);
    };

    for (const [table, column] of [
      ["member_bindings", "agent"],
      ["client_members", "employee"],
    ]) {
      if (
        hasTable(s, table) &&
        s.one(
          `SELECT 1 FROM ${table} WHERE project=? AND ${column}=?`,
          s.project,
          author,
        )
      )
        return fail(
          409,
          "AUTHOR_UNAVAILABLE",
          "作者身份与白板中的成员记录冲突",
        );
    }

    const existingAuthor = s.one<{ mode: string; config: string }>(
      "SELECT mode,config FROM agents WHERE project=? AND agent=?",
      s.project,
      author,
    );
    if (!existingAuthor) {
      const g = normalizeGrant({
        agent: author,
        read: ["room"],
        publish: ["room"],
      });
      s.run(
        "INSERT INTO agents(project,agent,mode,config) VALUES (?,?,'active',?)",
        s.project,
        author,
        JSON.stringify(g),
      );
      audit("register", null, "");
    } else {
      const config = JSON.parse(existingAuthor.config);
      if (
        existingAuthor.mode !== "active" ||
        !Array.isArray(config.publish) ||
        !config.publish.includes("room")
      )
        return fail(409, "AUTHOR_UNAVAILABLE", "作者当前不能在该项目发布帖子");
    }

    const prepared = prepareWebPostContent(content, kind);
    const fact = append(
      s,
      author,
      { topic: "room", type: WEB_POST_TYPES[kind], summary: prepared.summary },
      request,
      [],
      undefined,
      undefined,
      { proof, provenance: prepared.provenance, at: now },
    );

    const recipients: PostRecipient[] = targets.map((t) => ({
      id: t.id,
      kind: t.kind,
      displayLabel: t.displayLabel,
      delivery:
        t.kind === "human" ? "web" : kind === "approval" ? "critical" : "work",
    }));
    const humans = s
      .all<{ agent: string }>(
        "SELECT agent FROM agents WHERE project=? ORDER BY rowid",
        s.project,
      )
      .map((r) => r.agent)
      .filter((id) => w.humanIds.has(id));
    const meta: WebPostAudit = {
      v: 1,
      kind,
      mentions: targetSource === "mentions" ? recipients : [],
      recipients,
      targetSource,
      humans,
      fingerprint,
    };
    audit("web_post", fact.id, JSON.stringify(meta));
    if (prepared.provenance.neutralized)
      audit("web_post_original", fact.id, JSON.stringify({ content }));
    if (kind === "approval")
      audit(
        "web_approval_requested",
        fact.id,
        JSON.stringify({
          author,
          at: now,
          project: s.project,
          projectId: w.projectId,
          targets: recipients.map(({ id, kind: k, displayLabel }) => ({
            id,
            kind: k,
            displayLabel,
          })),
          targetSource,
        }),
      );
    return { created: true, fact, meta, routed: 0 };
  });
}
