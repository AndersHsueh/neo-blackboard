import type { Fact, PostKind } from "./types";

export type PostMember = {
  id: string;
  name: string;
  displayLabel: string;
  kind: "human" | "agent" | "external" | "system";
  mode: string;
};

export type PostContext = {
  projectId: string;
  canPost: boolean;
  unavailableReason: "SCHEMA_UPGRADE_REQUIRED" | "POSTING_DISABLED" | null;
  allowedKinds: PostKind[];
  limits: {
    maxContentLength: number;
    maxMentions: number;
    maxApprovalMentions: number;
  };
  defaultApprovalRecipients: PostMember[];
  members: PostMember[];
};

export type DraftMention = {
  id: string;
  name: string;
  displayLabel: string;
  token: string;
};

export type PostDraft = {
  kind: PostKind;
  content: string;
  mentions: DraftMention[];
  idempotencyKey: string | null;
};

export function emptyDraft(defaultKind: PostKind = "discussion"): PostDraft {
  return { kind: defaultKind, content: "", mentions: [], idempotencyKey: null };
}

export function draftKey(memberId: string, projectId: string): string {
  return memberId + ":" + projectId;
}

export function countCodePoints(text: string): number {
  return [...text].length;
}

export type MentionTrigger = {
  start: number;
  end: number;
  query: string;
};

const TRIGGER_PREV_OK = /[\s\p{P}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export function detectMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const pos = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, pos);
  let at = -1;
  for (let i = before.length - 1; i >= 0; i--) {
    const ch = before[i];
    if (ch === "@" || ch === "＠") {
      at = i;
      break;
    }
    if (/\s/.test(ch)) return null;
  }
  if (at === -1) return null;
  if (at > 0) {
    const prev = before[at - 1];
    if (!TRIGGER_PREV_OK.test(prev)) return null;
  }
  return { start: at, end: pos, query: before.slice(at + 1) };
}

export function filterMentionMembers(
  members: PostMember[],
  query: string,
  alreadySelectedIds: Set<string>,
  limit = 8,
): PostMember[] {
  const q = query.trim().toLowerCase();
  const out: PostMember[] = [];
  for (const m of members) {
    if (alreadySelectedIds.has(m.id)) continue;
    if (
      !q ||
      m.name.toLowerCase().includes(q) ||
      m.displayLabel.toLowerCase().includes(q) ||
      m.id.toLowerCase().includes(q)
    ) {
      out.push(m);
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function insertMention(
  text: string,
  trigger: MentionTrigger | null,
  caret: number,
  member: PostMember,
): { content: string; caret: number; token: string } {
  const token = "@" + member.name;
  const insert = token + " ";
  if (trigger) {
    const next = text.slice(0, trigger.start) + insert + text.slice(trigger.end);
    return { content: next, caret: trigger.start + insert.length, token };
  }
  const pos = Math.max(0, Math.min(caret, text.length));
  const needSpace = pos > 0 && !/\s/.test(text[pos - 1]);
  const prefix = needSpace ? " " : "";
  const next = text.slice(0, pos) + prefix + insert + text.slice(pos);
  return { content: next, caret: pos + prefix.length + insert.length, token };
}

export function syncMentionsWithContent(content: string, mentions: DraftMention[]): DraftMention[] {
  return mentions.filter((m) => content.includes(m.token));
}

export function removeMentionFromContent(content: string, token: string): string {
  const idx = content.indexOf(token);
  if (idx === -1) return content;
  const afterIdx = idx + token.length;
  const dropSpace = content[afterIdx] === " " ? 1 : 0;
  return content.slice(0, idx) + content.slice(afterIdx + dropSpace);
}

export function mergeLocalFacts(
  snapshotFacts: Fact[],
  localFacts: Fact[],
): { merged: Fact[]; remainingLocal: Fact[] } {
  if (!localFacts.length) return { merged: snapshotFacts, remainingLocal: [] };
  const snapshotIds = new Set(snapshotFacts.map((f) => f.id));
  const remainingLocal: Fact[] = [];
  const seen = new Set<string>();
  for (const lf of localFacts) {
    if (!snapshotIds.has(lf.id) && !seen.has(lf.id)) {
      seen.add(lf.id);
      remainingLocal.push(lf);
    }
  }
  return {
    merged: remainingLocal.length ? [...snapshotFacts, ...remainingLocal] : snapshotFacts,
    remainingLocal,
  };
}

export function isMentioningMe(fact: Fact, memberId: string | null): "approval" | "mention" | null {
  if (!memberId || !fact.webPost || fact.webPost.targetSource === "none") return null;
  const hit = (fact.webPost.mentions ?? []).some((m) => m.id === memberId);
  if (!hit) return null;
  return fact.webPost.kind === "approval" ? "approval" : "mention";
}

export function resolveApprovalRecipients(
  draftMentions: DraftMention[],
  defaultAdmins: PostMember[],
): { source: "mentions" | "default_admins"; recipients: { id: string; displayLabel: string }[] } {
  if (draftMentions.length > 0) {
    return {
      source: "mentions",
      recipients: draftMentions.map((m) => ({ id: m.id, displayLabel: m.displayLabel })),
    };
  }
  return {
    source: "default_admins",
    recipients: defaultAdmins.map((m) => ({ id: m.id, displayLabel: m.displayLabel })),
  };
}

export function parseRetryAfter(body: unknown, headers: Headers): number {
  if (typeof body === "object" && body !== null) {
    const v = (body as { retryAfterSeconds?: unknown }).retryAfterSeconds;
    if (typeof v === "number" && Number.isFinite(v) && v >= 1) return Math.ceil(v);
  }
  const raw = headers.get("retry-after");
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1) return Math.ceil(n);
  }
  return 1;
}

export function wouldFilterHideFact(
  f: Fact,
  opts: {
    reply: boolean;
    saved: boolean;
    filter: string;
    author: string;
    date: string;
    query: string;
    authorName: string;
  },
): boolean {
  const factTopic = f.topic === "room" ? f.type : f.topic;
  if (opts.reply && f.parents.length === 0) return true;
  if (opts.saved) return true;
  if (opts.filter && factTopic !== opts.filter) return true;
  if (opts.author && opts.author !== f.author) return true;
  if (opts.date && new Date(f.createdAt).toLocaleDateString("sv-SE") !== opts.date) return true;
  if (
    opts.query &&
    ![f.summary, opts.authorName, factTopic, f.type]
      .join(" ")
      .toLowerCase()
      .includes(opts.query.toLowerCase())
  ) {
    return true;
  }
  return false;
}
