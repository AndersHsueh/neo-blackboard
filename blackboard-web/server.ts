import { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import {
  readFileSync,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  closeSync,
  constants,
} from "node:fs";
import { join, dirname, resolve, basename } from "node:path";
import { openReadOnlyDatabase } from "../mvp/src/sqlite-readonly";
import { formatMemberDisplayName } from "../mvp/src/member-labels";
import { Board } from "../mvp/src/board";
import {
  bearerRejected,
  createWebPostHandler,
  postError,
  type WebPostServerOptions,
} from "./posts-api";
import { webSnapshotFacts } from "../mvp/src/web-post";
import {
  IdentityError,
  IdentityStore,
  MAX_AVATAR_BYTES,
  listDefaultAvatars,
  sniffAvatarMimeType,
  type HumanMember,
} from "../mvp/src/identity";
import { OidcClient, OidcError, sanitizeReturnTo } from "../mvp/src/oidc";
import type { Data, Source, Usage, Goal, Revision, Agent } from "./src/types";

export type Entry = Source & { file: string; last: number; solo: boolean };
export type MemberKind = "human" | "agent" | "external" | "system";
export type ServerAgent = Agent & {
  kind: MemberKind;
  displayLabel: string;
  /** kind=human only, when an identity store is configured: current identity display name. */
  displayName?: string;
  /** kind=human only, when an identity store is configured: avatar served by GET /api/members/:memberId/avatar. */
  avatarUrl?: string;
};
export type ServerData = Omit<Data, "agents"> & { agents: ServerAgent[] };

const SESSION_COOKIE = "nb_session";
const OIDC_STATE_COOKIE = "nb_oidc_state";
const CSP_HEADER =
  "default-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'";

function readDb<T>(file: string, fn: (db: Database) => T) {
  if (lstatSync(file).isSymbolicLink()) throw Error("symlink");
  const db = openReadOnlyDatabase(file);
  try {
    db.exec("PRAGMA query_only=ON;PRAGMA busy_timeout=300");
    return db.transaction(() => fn(db)).deferred();
  } finally {
    db.close();
  }
}

export function discover(
  root = resolve(process.env.BLACKBOARD_DATA || join(import.meta.dir, "../mvp/.data")),
  config = process.env.NEO_PROJECTS_FILE,
) {
  const files = new Set<string>();
  function scan(dir: string, pattern: string) {
    if (existsSync(dir))
      for (const file of new Bun.Glob(pattern).scanSync({
        cwd: dir,
        absolute: true,
        dot: true,
        followSymlinks: false,
      }))
        files.add(file);
  }
  for (const pattern of [
    "board.sqlite",
    "*/board.sqlite",
    "rooms/*/board.sqlite",
    ".neo-projects/*/rooms/*/board.sqlite",
    "*/.neo-projects/*/rooms/*/board.sqlite",
  ])
    scan(root, pattern);
  if (config) {
    const dir = dirname(resolve(config));
    for (const { id } of JSON.parse(readFileSync(config, "utf8")).projects) {
      if (typeof id === "string" && /^[\w.-]+$/.test(id) && !id.startsWith("."))
        scan(join(dir, ".neo-projects", id, "rooms"), "*/board.sqlite");
    }
  }
  const entries: Entry[] = [];
  for (const file of files)
    try {
      const rows = readDb(
        file,
        (db) =>
          db
            .query(
              "select project, max(at) last from projects left join audit_log using(project) group by project",
            )
            .all() as { project: string; last: number }[],
      );
      for (const { project, last } of rows) {
        const id = new Bun.CryptoHasher("sha256")
          .update(JSON.stringify([file, project]))
          .digest("hex")
          .slice(0, 16);
        const room = basename(dirname(dirname(file))) === "rooms" ? basename(dirname(file)) : "";
        entries.push({
          file,
          project,
          id,
          last,
          solo: rows.length === 1,
          label: project + (room ? " / " + room : ""),
        });
      }
    } catch {
      console.warn("跳过无法读取的白板", basename(dirname(file)));
    }
  return entries.sort((a, b) => b.last - a.last);
}

function lines(file: string) {
  if (!existsSync(file) || lstatSync(file).isSymbolicLink()) return [];
  return readFileSync(file, "utf8").split("\n");
}

function goalView({ id, objective, state, progressAt, deadline, block, result, tasks }: Goal) {
  return {
    id,
    objective,
    state,
    progressAt,
    deadline,
    block: block && { reason: block.reason },
    result: result && {
      actor: result.actor,
      evidence: result.evidence,
      verification: result.verification,
    },
    tasks: tasks.map(({ id, description, state, lease, submission, review }) => ({
      id,
      description,
      state,
      lease: lease && { owner: lease.owner, expires: lease.expires },
      submission: submission && {
        author: submission.author,
        artifact: submission.artifact,
        version: submission.version,
      },
      review: review && {
        actor: review.actor,
        evidence: review.evidence,
        verification: review.verification,
      },
    })),
  };
}

export interface SnapshotOptions {
  humanMembers?: HumanMember[];
  /** Resolves the avatar URL of a human member from the identity store (read fresh on every snapshot). */
  avatarUrlFor?: (member: HumanMember) => string;
}

export function snapshot(
  { file, id, label, project, solo }: Entry,
  options?: SnapshotOptions,
): ServerData {
  const dir = dirname(file),
    names = new Map<string, string>();
  if (solo)
    for (const line of lines(join(dir, "events.log")))
      if (line.includes("白板已上线"))
        for (const [, name, agent] of line.matchAll(/([^、\s]+)\(([^)]+)\)/g))
          names.set(agent, name);
  const goalsFile = join(dir, "goals.sqlite");
  const goals =
    solo && existsSync(goalsFile)
      ? readDb(goalsFile, (db) =>
          (db.query("select data from goals").all() as { data: string }[]).map((r) =>
            goalView(JSON.parse(r.data)),
          ),
        )
      : [];
  const revisions: Revision[] =
    solo && existsSync(goalsFile)
      ? readDb(goalsFile, (db) => {
          const rows = db
            .query("select actor,at,command,result from goal_commands order by rowid")
            .all() as {
            actor: string;
            at: number;
            command: string;
            result: string;
          }[];
          const items: Revision[] = [];
          for (const r of rows) {
            const sub = r.command.match(/^SUBMIT\s+(\S+)\s+(\S+)\s+\S+\s+([\s\S]+)$/);
            const ver = r.result.match(/SUBMITTED\s+version=(\S+)/);
            if (sub && ver)
              items.push({
                goal: sub[1],
                task: sub[2],
                version: ver[1],
                author: r.actor,
                at: r.at,
                artifact: sub[3],
              });
            const rev = r.command.match(/^REVIEW\s+(\S+)\s+(\S+)\s+(\S+)\s+(ACCEPT|REJECT)\s+([\s\S]+)$/);
            if (rev && r.result.includes("ACCEPTED") !== r.result.includes("REJECTED")) {
              const hit = items.find(
                (i) => i.goal === rev[1] && i.task === rev[2] && i.version === rev[3],
              );
              if (hit) hit.review = { actor: r.actor, state: rev[4], reason: rev[5] };
            }
          }
          return items;
        })
      : [];
  const usage: Usage[] = [];
  const ledger = join(dir, "../../usage.jsonl");
  const hasLedger =
    basename(dirname(dir)) === "rooms" &&
    basename(resolve(dir, "../..")) === project &&
    existsSync(ledger);
  const sessions = new Map(),
    seen = new Set();
  for (const line of hasLedger ? lines(ledger) : solo ? lines(join(dir, "trace.jsonl")) : []) {
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const { at, session, model, prompt, completion, cacheRead, estimatedUSD, costUSD } = row;
    if (hasLedger) {
      if (row.project !== project || seen.has(row.id)) continue;
      seen.add(row.id);
      usage.push({
        at: Date.parse(at),
        session,
        model,
        prompt,
        completion,
        cacheRead,
        estimatedUSD,
        costUSD,
      });
    } else if (row.kind === "start") sessions.set(session, row);
    else if (row.kind === "done")
      usage.push({
        at: Date.parse(at),
        session: sessions.get(session)?.agent ?? session,
        model: sessions.get(session)?.model ?? "未知",
        prompt: row.promptTokens,
        completion: row.completionTokens,
      });
  }
  const humansById = new Map<string, HumanMember>();
  for (const hm of options?.humanMembers ?? []) {
    humansById.set(hm.memberId, hm);
  }

  return readDb(file, (db) => {
    const all = (sql: string): any[] => db.query(sql).all(project);
    const memberMeta = new Map<
      string,
      { origin: "external" | "internal"; labels: string[]; displayName?: string }
    >();
    try {
      const version = (
        db.query("PRAGMA user_version").get() as { user_version: number }
      ).user_version;
      if (version >= 6) {
        for (const row of db
          .query("SELECT agent, display_name FROM member_bindings WHERE project=?")
          .all(project) as { agent: string; display_name: string }[]) {
          memberMeta.set(row.agent, {
            origin: "internal",
            labels: [],
            displayName: row.display_name,
          });
        }
      }
      if (version >= 11) {
        const has = db
          .query(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='client_members'",
          )
          .get() as { n: number };
        if (has?.n) {
          for (const row of db
            .query(
              "SELECT employee, origin, capability_labels FROM client_members WHERE project=?",
            )
            .all(project) as {
            employee: string;
            origin: "external" | "internal";
            capability_labels: string;
          }[]) {
            const prev = memberMeta.get(row.employee);
            let labels: string[] = [];
            try {
              labels = JSON.parse(row.capability_labels) as string[];
            } catch {
              labels = [];
            }
            memberMeta.set(row.employee, {
              origin: row.origin,
              labels,
              displayName: prev?.displayName,
            });
          }
        }
      }
    } catch {
      /* older schemas or missing tables */
    }

    const humanIdentityFields = (human: HumanMember): { displayName?: string; avatarUrl?: string } =>
      options?.avatarUrlFor
        ? { displayName: human.displayName, avatarUrl: options.avatarUrlFor(human) }
        : {};

    const seenHumans = new Set<string>();
    const agents: ServerAgent[] = all(
      "select agent,mode from agents where project=? order by rowid",
    ).map((a) => {
      const human = humansById.get(a.agent);
      if (human) {
        seenHumans.add(human.memberId);
        return {
          ...a,
          system: false,
          name: human.displayName,
          origin: "internal" as const,
          capabilityLabels: [],
          kind: "human" as const,
          displayLabel: formatMemberDisplayName(human.displayName, "human"),
          ...humanIdentityFields(human),
        };
      }
      const meta = memberMeta.get(a.agent);
      const baseName = names.get(a.agent) ?? meta?.displayName ?? a.agent;
      const isSystem = a.agent === "board-" + basename(dir);
      const origin = meta?.origin ?? "internal";
      const labels = meta?.labels ?? [];
      const kind: MemberKind = isSystem
        ? "system"
        : origin === "external"
          ? "external"
          : "agent";
      const displayLabel =
        kind === "external"
          ? formatMemberDisplayName(baseName, "external", labels)
          : formatMemberDisplayName(baseName, kind === "system" ? "system" : "internal");
      return {
        ...a,
        system: isSystem,
        name: baseName,
        origin,
        capabilityLabels: labels,
        kind,
        displayLabel,
      };
    });

    for (const human of humansById.values()) {
      if (seenHumans.has(human.memberId)) continue;
      agents.push({
        agent: human.memberId,
        mode: "active",
        system: false,
        name: human.displayName,
        origin: "internal",
        capabilityLabels: [],
        kind: "human",
        displayLabel: formatMemberDisplayName(human.displayName, "human"),
        ...humanIdentityFields(human),
      });
    }

    return {
      id,
      label,
      project,
      usage,
      goals,
      revisions,
      facts: webSnapshotFacts(
        {
          all: <T>(sql: string, ...args: any[]) => db.query(sql).all(...args) as T[],
          one: <T>(sql: string, ...args: any[]) => (db.query(sql).get(...args) as T | null) ?? null,
        },
        project,
      ).facts,
      agents,
      jobs: all(
        "select id,agent,workflow,inputs,attempt,state,reason,due,expires from jobs where project=? order by due,id",
      ).map((j) => ({ ...j, inputs: JSON.parse(j.inputs) })),
      rules: all("select id,spec from rules where project=? and through_seq is null order by id").map(
        (r) => ({ ...JSON.parse(r.spec), id: r.id }),
      ),
      arrivals: all(
        "select a.* from arrivals a join rules r on r.id=a.rule where r.project=? and r.through_seq is null",
      ),
      audit: all(
        "select at,action,agent,ref,detail from audit_log where project=? and action<>'web_post_original' order by rowid",
      ),
    };
  });
}

const VERSION_FILE = "VERSION";
const VERSION_PATTERN = /^v\d+\.\d+\.\d+$/;

export function readDeployedVersion(dir = import.meta.dir): string | null {
  let fd: number | undefined;
  try {
    const file = join(dir, VERSION_FILE);
    if (!lstatSync(file).isFile()) return null;
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const buf = Buffer.alloc(65);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n > 64) return null;
    const text = buf.subarray(0, n).toString("utf8").replace(/\r?\n$/, "");
    return VERSION_PATTERN.test(text) ? text : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Stream the request body and stop as soon as it exceeds limit. Returns null when too large. */
async function readBodyLimited(req: Request, limit: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** 413 for avatar uploads: ask the client to close so an oversized body is not kept streaming. */
function avatarTooLarge(message = "头像大小不能超过 256 KB"): Response {
  // Stream the JSON and end the response shortly afterwards. If the connection is closed
  // while the client is still sending the oversized body, the close becomes a TCP reset
  // and the 413 is lost. Ending the response after a short grace period lets the 413
  // reach the client first; Connection: close then closes the connection.
  const payload = new TextEncoder().encode(JSON.stringify({ error: { code: "AVATAR_TOO_LARGE", message } }));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload);
      setTimeout(() => {
        try {
          controller.close();
        } catch {
          // client already gone
        }
      }, 250);
    },
  });
  return new Response(stream, {
    status: 413,
    headers: {
      "Content-Type": "application/json;charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "close",
    },
  });
}

/** Stop consuming the request body (used when the declared size is already over the limit). */
async function stopReadingBody(req: Request): Promise<void> {
  try {
    await req.body?.cancel();
  } catch {
    // already closed or cancelled
  }
}

function jsonError(
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return Response.json(
    { error: { code, message }, ...(extra ?? {}) },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

function unauthenticatedJson(): Response {
  return jsonError(401, "UNAUTHENTICATED", "请重新登录", { loginUrl: "/auth/login" });
}

function parseCookies(header: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) map.set(k, decodeURIComponent(v));
  }
  return map;
}

function buildCookie(
  name: string,
  value: string,
  opts: { path?: string; maxAge?: number } = {},
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    `Path=${opts.path ?? "/"}`,
  ];
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${opts.maxAge}`);
  return parts.join("; ");
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function isSpaRoute(pathname: string): boolean {
  if (pathname === "/") return true;
  if (pathname.startsWith("/api/") || pathname.startsWith("/auth/")) return false;
  if (/^\/[\w.-]+\.[a-z0-9]{1,8}$/i.test(pathname)) return false;
  return /^\/[A-Za-z0-9/_-]+$/.test(pathname);
}

export interface AuthServerConfig {
  identityStore: IdentityStore;
  oidcClient: OidcClient;
  botIconsDir?: string;
  /** Optional board to publish #新项目# facts into. If omitted, uses first discovered board. */
  projectBoard?: Board;
}

export interface CreateServerOptions {
  port?: number;
  hostname?: string;
  dataRoot?: string;
  projectsFile?: string;
  distDir?: string;
  versionDir?: string;
  publicOrigin?: string;
  allowedHosts?: string[];
  auth?: AuthServerConfig;
  webPosts?: WebPostServerOptions;
}

export function createAppServer(options: CreateServerOptions = {}) {
  const hostname = options.hostname ?? "127.0.0.1";
  const distDir = options.distDir ?? join(import.meta.dir, "dist");
  const versionDir = options.versionDir ?? import.meta.dir;
  const botIconsDir =
    options.auth?.botIconsDir ?? resolve(import.meta.dir, "../bot-icons");

  let entries = discover(options.dataRoot, options.projectsFile);
  let checked = Date.now();
  const refreshEntries = () => {
    if (Date.now() - checked > 5000) {
      entries = discover(options.dataRoot, options.projectsFile);
      checked = Date.now();
    }
    return entries;
  };

  let boundPort = options.port ?? Number(process.env.PORT || 4317);

  function allowedHostSet(): Set<string> {
    const set = new Set<string>([
      "127.0.0.1:" + boundPort,
      "localhost:" + boundPort,
    ]);
    if (options.publicOrigin) {
      try {
        set.add(new URL(options.publicOrigin).host);
      } catch {
        /* ignore */
      }
    }
    for (const h of options.allowedHosts ?? []) {
      if (h.trim()) set.add(h.trim());
    }
    return set;
  }

  function isSameOrigin(req: Request): boolean {
    const origin = req.headers.get("origin");
    if (!origin) return false;
    const host = req.headers.get("host");
    if (!host) return false;
    if (options.publicOrigin && origin === options.publicOrigin) return true;
    try {
      const parsed = new URL(origin);
      return parsed.host === host && (parsed.protocol === "http:" || parsed.protocol === "https:");
    } catch {
      return false;
    }
  }

  function authorizedEntriesFor(member: HumanMember, all: Entry[]): Entry[] {
    if (member.role === "admin") return all;
    const granted = new Set(options.auth!.identityStore.listGrantedProjectIds(member.memberId));
    return all.filter((e) => granted.has(e.id) || granted.has(e.project));
  }

  function buildMePayload(member: HumanMember, csrfToken: string) {
    const defaults = listDefaultAvatars(botIconsDir);
    const avatarUrl = options.auth!.identityStore.resolveAvatarUrl(member, defaults);
    const visible = authorizedEntriesFor(member, refreshEntries());
    return {
      memberId: member.memberId,
      displayName: member.displayName,
      email: member.email,
      avatarUrl,
      kind: "human" as const,
      role: member.role,
      isAdmin: member.role === "admin",
      projects: visible.map(({ id, label }) => ({ id, label })),
      csrfToken,
    };
  }

  /** Avatar URL for a human member on the board; versioned by updatedAt so a changed avatar bypasses caches. */
  function memberAvatarUrl(target: HumanMember): string {
    return (
      "/api/members/" +
      encodeURIComponent(target.memberId) +
      "/avatar?v=" +
      encodeURIComponent(String(target.updatedAt))
    );
  }

  /** Projects (entry ids and project names) a member can see. */
  function projectKeysFor(target: HumanMember, all: Entry[]): Set<string> {
    const keys = new Set<string>();
    for (const e of authorizedEntriesFor(target, all)) {
      keys.add(e.id);
      keys.add(e.project);
    }
    return keys;
  }

  /** Viewer may see target's avatar when it is themself, or both can see at least one common project. */
  function sharesProject(viewer: HumanMember, target: HumanMember): boolean {
    if (viewer.memberId === target.memberId) return true;
    const all = refreshEntries();
    const mine = projectKeysFor(viewer, all);
    for (const k of projectKeysFor(target, all)) if (mine.has(k)) return true;
    return false;
  }

  function serveMemberAvatar(targetId: string): Response {
    const identityStore = options.auth!.identityStore;
    const target = identityStore.getMemberById(targetId);
    if (!target || target.status !== "active") return jsonError(404, "NOT_FOUND", "成员不存在");
    if (target.avatarKind === "custom" && target.avatarRef) {
      const avatar = identityStore.getCustomAvatar(target.avatarRef);
      if (avatar) {
        return new Response(Buffer.from(avatar.data), {
          headers: {
            "Content-Type": avatar.mimeType,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, max-age=3600",
          },
        });
      }
    }
    const defaults = listDefaultAvatars(botIconsDir);
    const url = identityStore.resolveAvatarUrl(target, defaults);
    const id = url.startsWith("/api/avatars/defaults/")
      ? decodeURIComponent(url.slice("/api/avatars/defaults/".length))
      : "";
    if (!id || !defaults.some((d) => d.id === id)) return jsonError(404, "NOT_FOUND", "头像不存在");
    const filePath = join(botIconsDir, id);
    if (!existsSync(filePath) || lstatSync(filePath).isSymbolicLink()) {
      return jsonError(404, "NOT_FOUND", "头像不存在");
    }
    const bytes = new Uint8Array(readFileSync(filePath));
    return new Response(bytes, {
      headers: {
        "Content-Type": sniffAvatarMimeType(bytes) ?? "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=3600",
      },
    });
  }

  // #42 D4: PDF-export CJK font subset and charset, served as same-origin static assets.
  // Only the exact hashed names (and the stable manifest) are allowed; anything else under
  // /assets/fonts/ is 404. Hashed files are immutable; the manifest is revalidated.
  const POST_FONT_PATH =
    /^\/assets\/fonts\/(?:post-cjk-subset\.[0-9a-f]{10}\.ttf|post-cjk-charset\.[0-9a-f]{10}\.json|post-cjk-manifest\.json)$/;

  function servePostFontAsset(distDir: string, pathname: string): Response | null {
    if (!pathname.startsWith("/assets/")) return null;
    const notFound = () =>
      new Response(null, { status: 404, headers: { "Content-Security-Policy": CSP_HEADER } });
    if (!POST_FONT_PATH.test(pathname)) return notFound();
    const fontsDir = resolve(distDir, "assets", "fonts");
    const file = resolve(distDir, "." + pathname);
    if (!file.startsWith(fontsDir + "/")) return notFound();
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) return notFound();
    } catch {
      return notFound();
    }
    const manifest = pathname.endsWith("/post-cjk-manifest.json");
    return new Response(Bun.file(file), {
      headers: {
        "Content-Type": pathname.endsWith(".ttf") ? "font/ttf" : "application/json",
        "Cache-Control": manifest ? "no-cache" : "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": CSP_HEADER,
      },
    });
  }

  function serveIndexHtml(): Response {
    const file = join(distDir, "index.html");
    if (!existsSync(file)) {
      return new Response("<!doctype html><html lang=\"zh-CN\"><body>Blackboard</body></html>", {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": CSP_HEADER,
          "Cache-Control": "no-store",
        },
      });
    }
    return new Response(Bun.file(file), {
      headers: {
        "Content-Security-Policy": CSP_HEADER,
        "Cache-Control": "no-store",
      },
    });
  }

  const webPostHandler = options.auth
    ? createWebPostHandler({
        identityStore: options.auth.identityStore,
        entries: (member) => authorizedEntriesFor(member, refreshEntries()),
        readBody: readBodyLimited,
        stopReading: stopReadingBody,
        options: options.webPosts,
      })
    : null;

  const server = Bun.serve({
    hostname,
    port: options.port ?? boundPort,
    async fetch(req) {
      boundPort = server.port ?? boundPort;
      const url = new URL(req.url);
      const { pathname, searchParams } = url;
      const host = req.headers.get("host") || "";

      if (!allowedHostSet().has(host)) {
        return new Response(null, { status: 403 });
      }

      const isAuthCallback = pathname === "/auth/callback" || pathname === "/auth/login";
      if (!isAuthCallback && req.headers.get("sec-fetch-site") === "cross-site") {
        return jsonError(403, "CSRF_REJECTED", "禁止跨站请求");
      }

      if (pathname === "/favicon.ico") return new Response(null, { status: 204 });
      if (pathname === "/api/version" && req.method === "GET") {
        return Response.json(
          { version: readDeployedVersion(versionDir) },
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      const isPostEndpoint =
        pathname === "/api/posts" || pathname === "/api/posts/context";

      // Reject agent credentials on human posting endpoints before reading any session.
      if (
        ((pathname === "/api/posts/context" && req.method === "GET") ||
          (pathname === "/api/posts" && req.method === "POST")) &&
        bearerRejected(req)
      )
        return postError(403, "FORBIDDEN", "发帖接口只接受人类登录会话");

      // --- Legacy read-only mode (no auth configured) ---
      if (!options.auth) {
        if (isPostEndpoint) return postError(403, "FORBIDDEN", "只读模式不支持发帖");
        if (req.method !== "GET") return new Response(null, { status: 403 });
        if (pathname === "/api/me") return new Response(null, { status: 404 });
        if (pathname === "/api/board") {
          try {
            const list = refreshEntries();
            const sources = list.map(({ id, label, project }) => ({ id, label, project }));
            const selected = searchParams.get("id");
            const entry = selected ? list.find((e) => e.id === selected) : list[0];
            const body = JSON.stringify({ sources, data: entry ? snapshot(entry) : null });
            const etag = '"' + Bun.hash(body) + '"';
            return req.headers.get("if-none-match") === etag
              ? new Response(null, { status: 304 })
              : new Response(body, {
                  headers: {
                    "Content-Type": "application/json",
                    "Cache-Control": "no-cache",
                    etag,
                  },
                });
          } catch {
            return new Response("读取白板失败", { status: 503 });
          }
        }
        const fontAsset = servePostFontAsset(distDir, pathname);
        if (fontAsset) return fontAsset;
        if (pathname !== "/" && !/^\/[\w.-]+\.(css|js|svg|html)$/.test(pathname)) {
          return new Response(null, { status: 404 });
        }
        return new Response(
          Bun.file(join(distDir, pathname === "/" ? "index.html" : pathname)),
          { headers: { "Content-Security-Policy": CSP_HEADER } },
        );
      }

      // --- Auth mode (#25) ---
      const { identityStore, oidcClient } = options.auth;

      // 1. OIDC Login
      if (pathname === "/auth/login") {
        if (req.method !== "GET") return jsonError(403, "FORBIDDEN", "方法不允许");
        try {
          const returnTo = sanitizeReturnTo(searchParams.get("returnTo"));
          const { authorizationUrl, state } = await oidcClient.createAuthorizationRequest(returnTo);
          return new Response(null, {
            status: 302,
            headers: {
              Location: authorizationUrl,
              "Set-Cookie": buildCookie(OIDC_STATE_COOKIE, state, {
                path: "/auth",
                maxAge: 600,
              }),
              "Cache-Control": "no-store",
            },
          });
        } catch (err) {
          if (err instanceof OidcError) {
            return jsonError(503, "AUTH_UNAVAILABLE", "认证服务暂不可用，请稍后重试");
          }
          return jsonError(503, "AUTH_UNAVAILABLE", "认证服务异常");
        }
      }

      // 2. OIDC Callback
      if (pathname === "/auth/callback") {
        if (req.method !== "GET") return jsonError(403, "FORBIDDEN", "方法不允许");
        const cookies = parseCookies(req.headers.get("cookie"));
        const code = searchParams.get("code") ?? "";
        const state = searchParams.get("state") ?? "";
        const cookieState = cookies.get(OIDC_STATE_COOKIE) ?? null;
        try {
          const { claims, returnTo } = await oidcClient.handleCallback({
            code,
            state,
            cookieState,
          });
          const member = identityStore.upsertFromOidc({
            sub: claims.sub,
            email: claims.email,
            name: claims.name,
          });
          const { rawToken } = identityStore.createSession(member.memberId);
          const headers = new Headers({
            Location: sanitizeReturnTo(returnTo),
            "Cache-Control": "no-store",
          });
          headers.append("Set-Cookie", buildCookie(SESSION_COOKIE, rawToken, { maxAge: 7 * 24 * 3600 }));
          headers.append("Set-Cookie", buildCookie(OIDC_STATE_COOKIE, "", { path: "/auth", maxAge: 0 }));
          return new Response(null, { status: 302, headers });
        } catch (err) {
          if (err instanceof IdentityError && err.code === "MEMBER_DISABLED") {
            return jsonError(403, "MEMBER_DISABLED", "账号已停用");
          }
          if (err instanceof OidcError && err.code === "AUTH_UNAVAILABLE") {
            return jsonError(503, "AUTH_UNAVAILABLE", "认证服务暂不可用");
          }
          return unauthenticatedJson();
        }
      }

      // Enforce write-endpoint allowlist before anything else
      const isWrite = req.method !== "GET";
      const allowedWrite =
        (req.method === "POST" && pathname === "/auth/logout") ||
        (req.method === "PATCH" && pathname === "/api/me") ||
        (req.method === "PUT" && pathname === "/api/me/avatar") ||
        (req.method === "POST" && pathname === "/api/projects") ||
        (req.method === "POST" && pathname === "/api/posts") ||
        pathname.startsWith("/api/admin/");
      if (isWrite && !allowedWrite) {
        return jsonError(403, "FORBIDDEN", "不允许的写操作");
      }

      // #42 D4 font assets (same-origin, available before login like other static assets)
      if (req.method === "GET") {
        const fontAsset = servePostFontAsset(distDir, pathname);
        if (fontAsset) return fontAsset;
      }

      // Allow static assets from dist/ without breaking login page resources
      if (
        req.method === "GET" &&
        pathname !== "/" &&
        /^\/[\w.-]+\.(css|js|svg|html|webp|png|jpe?g)$/i.test(pathname) &&
        !pathname.startsWith("/api/")
      ) {
        const assetPath = join(distDir, pathname);
        if (existsSync(assetPath) && !lstatSync(assetPath).isSymbolicLink()) {
          return new Response(Bun.file(assetPath), {
            headers: { "Content-Security-Policy": CSP_HEADER },
          });
        }
        return new Response(null, { status: 404 });
      }

      // Authenticate session for all protected APIs and pages
      const cookies = parseCookies(req.headers.get("cookie"));
      const rawSession = cookies.get(SESSION_COOKIE) ?? null;
      const authResult = identityStore.validateSession(rawSession);

      const isApi = pathname.startsWith("/api/") || pathname === "/auth/logout";
      if (!authResult.ok) {
        if (authResult.code === "MEMBER_DISABLED") {
          return jsonError(403, "MEMBER_DISABLED", "账号已停用");
        }
        if (isApi) return unauthenticatedJson();
        const loginTarget = "/auth/login?returnTo=" + encodeURIComponent(pathname + url.search);
        return new Response(null, {
          status: 302,
          headers: { Location: loginTarget, "Cache-Control": "no-store" },
        });
      }

      const { member, session } = authResult;

      // CSRF + Origin verification on ALL write operations
      if (isWrite) {
        const csrfHeader = req.headers.get("x-csrf-token") ?? "";
        if (!isSameOrigin(req) || !csrfHeader || !safeEqual(csrfHeader, session.csrfToken)) {
          return jsonError(403, "CSRF_REJECTED", "CSRF 或 Origin 校验失败");
        }
      }

      // #32 human web posts
      if (
        webPostHandler &&
        ((pathname === "/api/posts" && req.method === "POST") ||
          (pathname === "/api/posts/context" && req.method === "GET"))
      ) {
        return webPostHandler(req, url, member);
      }

      // 3. Logout
      if (pathname === "/auth/logout" && req.method === "POST") {
        if (rawSession) identityStore.revokeSession(rawSession);
        return new Response(null, {
          status: 204,
          headers: {
            "Set-Cookie": buildCookie(SESSION_COOKIE, "", { maxAge: 0 }),
            "Cache-Control": "no-store",
          },
        });
      }

      // 4. Admin route & API guard (non-admin -> 403)
      if (pathname === "/admin" || pathname.startsWith("/admin/")) {
        if (member.role !== "admin") {
          return jsonError(403, "FORBIDDEN", "需要管理员权限");
        }
        return serveIndexHtml();
      }
      if (pathname.startsWith("/api/admin/")) {
        if (member.role !== "admin") {
          return jsonError(403, "FORBIDDEN", "需要管理员权限");
        }
        return jsonError(501, "NOT_IMPLEMENTED", "管理员接口将在 #29 实现");
      }

      // 5. GET /api/me & PATCH /api/me
      if (pathname === "/api/me" && req.method === "GET") {
        return Response.json(buildMePayload(member, session.csrfToken), {
          headers: { "Cache-Control": "no-store" },
        });
      }
      if (pathname === "/api/me" && req.method === "PATCH") {
        const ct = (req.headers.get("content-type") ?? "").toLowerCase();
        if (!ct.includes("application/json")) {
          return jsonError(400, "INVALID_DISPLAY_NAME", "请求体须为 application/json");
        }
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return jsonError(400, "INVALID_DISPLAY_NAME", "JSON 解析失败");
        }
        try {
          const updated = identityStore.updateDisplayName(member.memberId, body?.displayName);
          return Response.json(buildMePayload(updated, session.csrfToken), {
            headers: { "Cache-Control": "no-store" },
          });
        } catch (err) {
          if (err instanceof IdentityError && err.code === "INVALID_DISPLAY_NAME") {
            return jsonError(
              400,
              "INVALID_DISPLAY_NAME",
              err.message.replace(/^INVALID_DISPLAY_NAME:\s*/, ""),
            );
          }
          throw err;
        }
      }

      // 6. GET /api/me/password-url
      if (pathname === "/api/me/password-url" && req.method === "GET") {
        return Response.json(
          { url: oidcClient.getAccountUrl() },
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      // 7. Avatars: GET /api/avatars/defaults, GET /api/avatars/defaults/:id, GET /api/avatars/custom/:id, PUT /api/me/avatar
      if (pathname === "/api/avatars/defaults" && req.method === "GET") {
        return Response.json(
          { avatars: listDefaultAvatars(botIconsDir) },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      if (pathname.startsWith("/api/avatars/defaults/") && req.method === "GET") {
        const id = decodeURIComponent(pathname.slice("/api/avatars/defaults/".length));
        const defaults = listDefaultAvatars(botIconsDir);
        if (!defaults.some((d) => d.id === id)) {
          return jsonError(404, "NOT_FOUND", "默认头像不存在");
        }
        const filePath = join(botIconsDir, id);
        const bytes = new Uint8Array(readFileSync(filePath));
        const mime = sniffAvatarMimeType(bytes) ?? "application/octet-stream";
        return new Response(bytes, {
          headers: {
            "Content-Type": mime,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, max-age=3600",
          },
        });
      }
      if (pathname.startsWith("/api/avatars/custom/") && req.method === "GET") {
        const id = decodeURIComponent(pathname.slice("/api/avatars/custom/".length));
        const avatar = identityStore.getCustomAvatar(id);
        if (!avatar) return jsonError(404, "NOT_FOUND", "头像不存在");
        return new Response(Buffer.from(avatar.data), {
          headers: {
            "Content-Type": avatar.mimeType,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, max-age=3600",
          },
        });
      }
      if (pathname === "/api/me/avatar" && req.method === "PUT") {
        const mediaType = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        try {
          if (mediaType === "application/json") {
            const body = (await req.json()) as { defaultAvatar?: unknown };
            if (typeof body?.defaultAvatar !== "string" || !body.defaultAvatar) {
              return jsonError(400, "INVALID_AVATAR", "缺少 defaultAvatar");
            }
            const defaults = listDefaultAvatars(botIconsDir);
            const updated = identityStore.setDefaultAvatar(
              member.memberId,
              body.defaultAvatar,
              defaults,
            );
            return Response.json(buildMePayload(updated, session.csrfToken), {
              headers: { "Cache-Control": "no-store" },
            });
          }
          if (mediaType !== "image/png" && mediaType !== "image/jpeg" && mediaType !== "image/webp") {
            return jsonError(
              400,
              "INVALID_AVATAR",
              "仅支持 application/json 或 image/png、image/jpeg、image/webp 二进制上传",
            );
          }
          const declared = req.headers.get("content-length");
          if (declared !== null && Number(declared) > MAX_AVATAR_BYTES) {
            await stopReadingBody(req);
            return avatarTooLarge();
          }
          const bytes = await readBodyLimited(req, MAX_AVATAR_BYTES);
          if (bytes === null) {
            return avatarTooLarge();
          }
          const { member: updated } = identityStore.uploadCustomAvatar(member.memberId, bytes);
          return Response.json(buildMePayload(updated, session.csrfToken), {
            headers: { "Cache-Control": "no-store" },
          });
        } catch (err) {
          if (err instanceof IdentityError && err.code === "AVATAR_TOO_LARGE") {
            return avatarTooLarge(err.message.replace(/^AVATAR_TOO_LARGE:\s*/, ""));
          }
          if (err instanceof IdentityError && err.code === "INVALID_AVATAR") {
            return jsonError(
              400,
              "INVALID_AVATAR",
              err.message.replace(/^INVALID_AVATAR:\s*/, ""),
            );
          }
          return jsonError(400, "INVALID_AVATAR", "头像处理失败");
        }
      }

      // 8. POST /api/projects (#新项目#)
      if (pathname === "/api/projects" && req.method === "POST") {
        const ct = (req.headers.get("content-type") ?? "").toLowerCase();
        if (!ct.includes("application/json")) {
          return jsonError(400, "INVALID_PROJECT", "请求体须为 application/json");
        }
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return jsonError(400, "INVALID_PROJECT", "JSON 解析失败");
        }
        let ownedBoard: Board | undefined;
        try {
          const all = refreshEntries();
          const visible = authorizedEntriesFor(member, all);
          const requested = body?.board;
          let targetBoard: Board | undefined;
          if (requested !== undefined && requested !== null) {
            if (typeof requested !== "string" || !requested.trim()) {
              return jsonError(400, "INVALID_PROJECT", "board 须为目标白板的项目名或 id");
            }
            const key = requested.trim();
            const byId = all.filter((e) => e.id === key);
            const matches = byId.length ? byId : all.filter((e) => e.project === key);
            if (matches.length === 0) {
              return jsonError(400, "BOARD_NOT_FOUND", "目标白板不存在");
            }
            if (matches.length > 1) {
              return jsonError(400, "BOARD_AMBIGUOUS", "目标白板不唯一，请使用白板 id", {
                boards: matches
                  .filter((e) => visible.some((v) => v.id === e.id))
                  .map(({ id, project, label }) => ({ id, project, label })),
              });
            }
            const entry = matches[0]!;
            if (!visible.some((e) => e.id === entry.id)) {
              return jsonError(403, "FORBIDDEN", "无权在该白板发布新项目");
            }
            ownedBoard = new Board(entry.file, entry.project);
            targetBoard = ownedBoard;
          } else if (visible.length === 1) {
            const entry = visible[0]!;
            ownedBoard = new Board(entry.file, entry.project);
            targetBoard = ownedBoard;
          } else if (visible.length > 1) {
            return jsonError(400, "TARGET_BOARD_REQUIRED", "存在多个白板，请选择目标白板", {
              boards: visible.map(({ id, project, label }) => ({ id, project, label })),
            });
          } else if (all.length > 0) {
            return jsonError(403, "FORBIDDEN", "无权在该白板发布新项目");
          }
          const { project, created } = identityStore.createOrGetNewProject(
            member,
            { topic: body?.topic, projectNumber: body?.projectNumber },
            targetBoard,
          );
          return Response.json(
            {
              project: {
                id: project.id,
                projectNumber: project.projectNumber,
                topic: project.topic,
                createdAt: project.createdAt,
                createdBy: project.createdBy,
              },
              created,
            },
            { status: created ? 201 : 200, headers: { "Cache-Control": "no-store" } },
          );
        } catch (err) {
          if (err instanceof IdentityError) {
            if (err.code === "INVALID_PROJECT") {
              return jsonError(
                400,
                "INVALID_PROJECT",
                err.message.replace(/^INVALID_PROJECT:\s*/, ""),
              );
            }
            if (err.code === "PROJECT_NUMBER_CONFLICT") {
              return jsonError(
                409,
                "PROJECT_NUMBER_CONFLICT",
                err.message.replace(/^PROJECT_NUMBER_CONFLICT:\s*/, ""),
                err.extra,
              );
            }
            if (err.code === "FORBIDDEN") {
              return jsonError(403, "FORBIDDEN", err.message.replace(/^FORBIDDEN:\s*/, ""));
            }
            if (err.code === "MEMBER_DISABLED") {
              return jsonError(403, "MEMBER_DISABLED", "账号已停用");
            }
          }
          throw err;
        } finally {
          ownedBoard?.close();
        }
      }

      // 8b. GET /api/members/:memberId/avatar (read-only, same-project members only)
      const memberAvatarMatch = pathname.match(/^\/api\/members\/([^/]+)\/avatar$/);
      if (memberAvatarMatch) {
        if (req.method !== "GET") return jsonError(403, "FORBIDDEN", "方法不允许");
        let targetId: string;
        try {
          targetId = decodeURIComponent(memberAvatarMatch[1]);
        } catch {
          return jsonError(404, "NOT_FOUND", "成员不存在");
        }
        const target = identityStore.getMemberById(targetId);
        if (!target || target.status !== "active") return jsonError(404, "NOT_FOUND", "成员不存在");
        if (!sharesProject(member, target)) return jsonError(403, "FORBIDDEN", "无权查看该成员头像");
        return serveMemberAvatar(targetId);
      }

      // 9. GET /api/board (scoped by authorized projects + human members)
      if (pathname === "/api/board" && req.method === "GET") {
        try {
          const all = refreshEntries();
          const visible = authorizedEntriesFor(member, all);
          const selected = searchParams.get("id");
          if (selected) {
            const entry = visible.find((e) => e.id === selected);
            if (!entry) {
              return jsonError(403, "FORBIDDEN", "无权访问该项目");
            }
            const humanMembers = identityStore.listHumanMembersForProject(entry.id, entry.project);
            const sources = visible.map(({ id, label, project }) => ({ id, label, project }));
            const body = JSON.stringify({
              sources,
              data: snapshot(entry, { humanMembers, avatarUrlFor: memberAvatarUrl }),
            });
            const etag = '"' + Bun.hash(body) + '"';
            return req.headers.get("if-none-match") === etag
              ? new Response(null, { status: 304 })
              : new Response(body, {
                  headers: {
                    "Content-Type": "application/json",
                    "Cache-Control": "no-cache",
                    etag,
                  },
                });
          }
          if (!visible.length) {
            return Response.json(
              { sources: [], data: null },
              { headers: { "Cache-Control": "no-cache" } },
            );
          }
          const entry = visible[0];
          const humanMembers = identityStore.listHumanMembersForProject(entry.id, entry.project);
          const sources = visible.map(({ id, label, project }) => ({ id, label, project }));
          const body = JSON.stringify({
            sources,
            data: snapshot(entry, { humanMembers, avatarUrlFor: memberAvatarUrl }),
          });
          const etag = '"' + Bun.hash(body) + '"';
          return req.headers.get("if-none-match") === etag
            ? new Response(null, { status: 304 })
            : new Response(body, {
                headers: {
                  "Content-Type": "application/json",
                  "Cache-Control": "no-cache",
                  etag,
                },
              });
        } catch {
          return jsonError(503, "BOARD_UNAVAILABLE", "读取白板失败");
        }
      }

      // 10. SPA path routing fallback (/settings, /settings/avatar, etc.)
      if (req.method === "GET" && isSpaRoute(pathname)) {
        return serveIndexHtml();
      }

      return jsonError(404, "NOT_FOUND", "路径不存在");
    },
  });

  boundPort = server.port ?? boundPort;
  return server;
}

if (import.meta.main) {
  const port = Number(process.env.PORT || 4317);
  let auth: AuthServerConfig | undefined;
  if (process.env.LOGTO_ISSUER) {
    const dataRoot = resolve(process.env.BLACKBOARD_DATA || join(import.meta.dir, "../mvp/.data"));
    const entries = discover(dataRoot, process.env.NEO_PROJECTS_FILE);
    const boardPaths = [...new Set(entries.map((e) => e.file))];
    const identityPath = resolve(
      process.env.BLACKBOARD_IDENTITY_DB || join(dataRoot, "identity.sqlite"),
    );
    const identityStore = IdentityStore.open(identityPath, {
      boardPaths,
      adminSubs: (process.env.BLACKBOARD_ADMIN_SUBS || "").split(",").filter(Boolean),
      adminEmails: (process.env.BLACKBOARD_ADMIN_EMAILS || "").split(",").filter(Boolean),
    });
    const publicOrigin = process.env.PUBLIC_ORIGIN || `http://127.0.0.1:${port}`;
    const oidcClient = new OidcClient({
      issuer: process.env.LOGTO_ISSUER,
      clientId: process.env.LOGTO_CLIENT_ID || "",
      clientSecret: process.env.LOGTO_CLIENT_SECRET,
      redirectUri: process.env.LOGTO_REDIRECT_URI || publicOrigin + "/auth/callback",
      accountUrl: process.env.LOGTO_ACCOUNT_URL,
    });
    auth = { identityStore, oidcClient };
  }
  const server = createAppServer({
    port,
    publicOrigin: process.env.PUBLIC_ORIGIN,
    allowedHosts: (process.env.ALLOWED_HOSTS || "").split(",").filter(Boolean),
    auth,
  });
  console.log("Blackboard", server.url.href);
}
