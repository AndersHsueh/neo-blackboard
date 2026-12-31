import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Project } from "./project";

export type KnowledgeScope =
  | { kind: "project" }
  | { kind: "role"; role: string };

export type Proposal = {
  id: string;
  project: string;
  session: string;
  at: string;
  page: string;
  text: string;
  source: string;
  scope?: KnowledgeScope;
};
export type Decision = {
  id: string;
  digest: string;
  status: "approved" | "rejected";
  summary: string;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const roleName = /^[a-zA-Z0-9._-]{1,64}$/;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

function validateScope(scope: unknown): KnowledgeScope | undefined {
  if (scope === undefined) return undefined;
  if (!scope || typeof scope !== "object") throw Error("invalid proposal scope");
  const s = scope as Record<string, unknown>;
  if (s.kind === "project") {
    if (s.role !== undefined) throw Error("project scope must not specify role");
    return { kind: "project" };
  }
  if (s.kind === "role") {
    if (typeof s.role !== "string" || !roleName.test(s.role))
      throw Error("invalid role in proposal scope");
    return { kind: "role", role: s.role };
  }
  throw Error("invalid proposal scope");
}

function root(p: Project) {
  const dir = p.knowledge?.root;
  if (!dir || realpathSync(join(dir, "wiki")) !== join(dir, "wiki"))
    throw Error("unavailable wiki");
  return dir;
}
function read(path: string, optional = false, limit = 2 * 1024 * 1024) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st && optional) return "";
  if (!st?.isFile() || st.size > limit || realpathSync(path) !== path)
    throw Error("invalid knowledge file: " + path);
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(readFileSync(path));
  if (text.includes("\0")) throw Error("binary input");
  return text;
}
function atomic(path: string, text: string) {
  const tmp = path + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  renameSync(tmp, path);
}
function validateProposalFields(r: Proposal, expectedProject: string, expectedId: string) {
  if (
    !r ||
    r.project !== expectedProject ||
    r.id !== expectedId ||
    typeof r.session !== "string" ||
    !r.session ||
    !Number.isFinite(Date.parse(r.at)) ||
    typeof r.page !== "string" ||
    !/^[^./\\\x00-\x1f][^/\\\x00-\x1f]{0,119}$/u.test(r.page) ||
    /[\[\]<>|:#]/.test(r.page) ||
    /^(index|log|agents|claude)$/i.test(r.page) ||
    /\.md$/i.test(r.page) ||
    typeof r.text !== "string" ||
    !r.text.trim() ||
    r.text.length > 12000 ||
    /\0|<!--neo-/i.test(r.text) ||
    typeof r.source !== "string" ||
    r.source.length > 1000
  )
    throw Error("invalid proposal");
  validateScope(r.scope);
}
function proposal(p: Project, id: string) {
  if (!uuid.test(id)) throw Error("invalid proposal id");
  const r = JSON.parse(
    read(join(p.stateDir, "proposals", id + ".json")),
  ) as Proposal;
  validateProposalFields(r, p.id, id);
  return r;
}

function readQuote(p: Project, source: string) {
  const match = /^(raw\/[^#\\\x00-\x1f]+)#L([1-9]\d*)(?:-L([1-9]\d*))?$/u.exec(
    source,
  );
  if (!match || match[1].split("/").some((s) => !s || s === "." || s === ".."))
    throw Error("invalid locator");
  const path = root(p);
  const raw = read(join(path, match[1]), false, 16 * 1024 * 1024);
  const start = Number(match[2]),
    end = Number(match[3] ?? start);
  if (end < start || end - start > 49 || !Number.isSafeInteger(end))
    throw Error("invalid range");
  const lines = raw.split(/\r?\n/);
  const quote = lines.slice(start - 1, end);
  if (
    end > lines.length ||
    !quote.join("").trim() ||
    quote.join("").length > 12000 ||
    quote.some((l) => /<!--neo-/i.test(l))
  )
    throw Error("missing or oversized quote");
  return { path, rawHash: sha(raw), quote };
}

export function propose(
  p: Project,
  input: {
    session: string;
    page: string;
    text: string;
    source: string;
    scope?: KnowledgeScope;
  },
): Proposal {
  const id = randomUUID();
  const scope = validateScope(input.scope);
  const r: Proposal = {
    id,
    project: p.id,
    session: input.session,
    at: new Date().toISOString(),
    page: input.page.trim().replace(/\.md$/i, ""),
    text: input.text.trim(),
    source: input.source.trim(),
    ...(scope ? { scope } : {}),
  };
  validateProposalFields(r, p.id, id);
  readQuote(p, r.source);
  const out = join(p.stateDir, "proposals");
  mkdirSync(out, { recursive: true, mode: 0o700 });
  if (realpathSync(out) !== out) throw Error("invalid proposal directory");
  const tmp = join(out, "." + id + ".tmp");
  writeFileSync(tmp, JSON.stringify(r), { flag: "wx", mode: 0o600 });
  renameSync(tmp, join(out, id + ".json"));
  recordProposalOrder(p, id);
  return r;
}

/**
 * Monotonic insertion sequence for proposals (#11). Proposal timestamps have millisecond
 * resolution, so proposals created in the same millisecond are ordered by this sequence.
 * Stored in the project knowledge ledger; only used by layered knowledge approval.
 */
function recordProposalOrder(p: Project, id: string) {
  const db = open(p);
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS proposal_order(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE)",
    );
    db.run("INSERT OR IGNORE INTO proposal_order(id) VALUES(?)", [id]);
  } finally {
    db.close();
  }
}

/** Insertion sequence of a proposal, or null when it was not recorded (e.g. hand-written file). */
export function proposalOrder(p: Project, id: string): number | null {
  if (!lstatSync(ledger(p), { throwIfNoEntry: false })) return null;
  const db = open(p);
  try {
    const has = db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='proposal_order'",
      )
      .get();
    if (!has || has.n === 0) return null;
    const row = db.query<{ seq: number }, [string]>("SELECT seq FROM proposal_order WHERE id=?").get(id);
    return row ? row.seq : null;
  } finally {
    db.close();
  }
}

export function review(p: Project, id: string) {
  const r = proposal(p, id);
  const { path, rawHash, quote } = readQuote(p, r.source);
  const digest = sha(JSON.stringify([path, r, rawHash]));
  return { proposal: r, digest, rawHash, quote };
}
const ledger = (p: Project) => join(p.stateDir, "knowledge.sqlite");
function open(p: Project) {
  if (realpathSync(p.stateDir) !== p.stateDir)
    throw Error("invalid state path");
  const path = ledger(p);
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw Error("invalid ledger");
  const db = new Database(path, { strict: true, create: true });
  db.exec(
    "PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS decisions(id TEXT PRIMARY KEY,digest TEXT NOT NULL,status TEXT NOT NULL,summary TEXT NOT NULL,review TEXT NOT NULL,at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS intents(id TEXT PRIMARY KEY,digest TEXT NOT NULL,at TEXT NOT NULL)",
  );
  return db;
}
export function changes(p: Project): { id: string; summary: string }[] {
  if (!p.knowledge || !lstatSync(ledger(p), { throwIfNoEntry: false }))
    return [];
  const db = open(p);
  try {
    return db
      .query<{ id: string; summary: string }, []>(
        "SELECT id,summary FROM decisions WHERE status='approved' ORDER BY rowid",
      )
      .all();
  } finally {
    db.close();
  }
}
export function proposals(p: Project) {
  const dir = join(p.stateDir, "proposals");
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  if (realpathSync(dir) !== dir) throw Error("invalid proposal directory");
  const db = open(p);
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json") && uuid.test(f.slice(0, -5)))
      .map((f) => {
        const id = f.slice(0, -5);
        const row = db
          .query<{ status: string; digest: string }, [string]>(
            "SELECT status,digest FROM decisions WHERE id=?",
          )
          .get(id);
        const intent = db
          .query<{ digest: string }, [string]>(
            "SELECT digest FROM intents WHERE id=?",
          )
          .get(id);
        let scope: KnowledgeScope | undefined;
        try {
          const parsed = JSON.parse(read(join(dir, f))) as { scope?: unknown };
          scope = validateScope(parsed.scope);
        } catch {
          // keep list resilient to malformed files
        }
        return {
          id,
          ...(scope ? { scope } : {}),
          ...(row ??
            (intent
              ? { status: "publishing", digest: intent.digest }
              : { status: "pending" })),
        };
      });
  } finally {
    db.close();
  }
}

function publish(
  p: Project,
  reviewed: ReturnType<typeof review>,
  date: string,
) {
  const { proposal: r, digest, quote } = reviewed;
  const dir = join(root(p), "wiki");
  const entry = join(dir, r.page + ".md"),
    index = join(dir, "INDEX.md"),
    log = join(dir, "log.md");
  // Inspect all paths before replacing any file. A retry completes partially
  // applied writes; publishing the outbox row is always last.
  const previous = [entry, index, log].map((f) => read(f, true));
  const prefix = "<!--neo-" + r.id + ":",
    mark = prefix + digest + "-->";
  for (const s of previous)
    if (s.includes(prefix) && !s.includes(mark))
      throw Error("partial publication conflict");
  const citation = quote
    .map((line, i) =>
      line.trim()
        ? "- " +
          r.source.split("#")[0] +
          "#L" +
          (Number(r.source.split("#L")[1].split("-")[0]) + i) +
          " | quote: " +
          line.trim()
        : "",
    )
    .filter(Boolean)
    .join("\n");
  const stamp = "> 最后更新:" + date;
  const page = previous[0]
    ? previous[0].replace(/^> 最后更新:.*$/m, stamp) +
      "\n\n## 已审核补充 " +
      date
    : "# " + r.page + "\n\n" + stamp + "\n\n## 摘要";
  const link = "[[" + r.page + "]]";
  const updates = [
    page + "\n\n" + r.text + "\n\n## 来源\n\n" + citation + "\n" + mark + "\n",
    (previous[1] || "# 索引\n") +
      (previous[1].includes(link) ? "" : "\n- " + link + "\n") +
      "\n" +
      mark +
      "\n",
    (previous[2] || "# 日志\n") +
      "\n## [" +
      date +
      "] wiki | " +
      link +
      "\n\n已审核提议 " +
      r.id +
      "\n" +
      mark +
      "\n",
  ];
  if (
    updates.some(
      (s, i) =>
        !previous[i].includes(mark) && Buffer.byteLength(s) > 2 * 1024 * 1024,
    )
  )
    throw Error("page too large");
  for (const [i, path] of [entry, index, log].entries())
    if (!previous[i].includes(mark)) atomic(path, updates[i]);
}

export function recordScopedDecision(
  p: Project,
  id: string,
  digest: string,
  approved: boolean,
  options: { skipWikiPublish?: boolean } = {},
): { decision: Decision; reviewed: ReturnType<typeof review> } {
  const status = approved ? "approved" : "rejected";
  const db = open(p);
  try {
    // An approved decision cannot be replaced by a rejection after a crash
    // between page renames. Persist the intent before touching the filesystem.
    if (approved) {
      db.transaction(() => {
        if (db.query("SELECT 1 FROM decisions WHERE id=?").get(id)) return;
        const reviewed = review(p, id);
        if (reviewed.digest !== digest)
          throw Error("proposal or source changed; review again");
        db.run("INSERT OR IGNORE INTO intents VALUES(?,?,?)", [
          id,
          digest,
          new Date().toISOString(),
        ]);
      }).immediate();
    }
    return db
      .transaction((): { decision: Decision; reviewed: ReturnType<typeof review> } => {
        const reviewed = review(p, id);
        const row = db
          .query<Decision, [string]>(
            "SELECT id,digest,status,summary FROM decisions WHERE id=?",
          )
          .get(id);
        if (row) {
          if (row.digest !== digest || row.status !== status)
            throw Error("decision conflict");
          return { decision: row, reviewed };
        }
        if (reviewed.digest !== digest)
          throw Error("proposal or source changed; review again");
        const intent = db
          .query<{ digest: string; at: string }, [string]>(
            "SELECT digest,at FROM intents WHERE id=?",
          )
          .get(id);
        if (intent && (!approved || intent.digest !== digest))
          throw Error("publication in progress; reconcile first");
        const at = intent?.at ?? new Date().toISOString();
        if (approved && !options.skipWikiPublish) publish(p, reviewed, at.slice(0, 10));
        const summary = reviewed.proposal.page + " " + id;
        db.run("INSERT INTO decisions VALUES(?,?,?,?,?,?)", [
          id,
          digest,
          status,
          summary,
          JSON.stringify(reviewed),
          at,
        ]);
        db.run("DELETE FROM intents WHERE id=?", [id]);
        return { decision: { id, digest, status, summary }, reviewed };
      })
      .immediate();
  } finally {
    db.close();
  }
}

export function decide(
  p: Project,
  id: string,
  digest: string,
  approved: boolean,
): Decision {
  return recordScopedDecision(p, id, digest, approved).decision;
}
