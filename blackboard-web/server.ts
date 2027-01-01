import { Database } from "bun:sqlite";
import { openReadOnlyDatabase } from "../mvp/src/sqlite-readonly";
import { readFileSync, existsSync, lstatSync, openSync, readSync, closeSync, constants } from "node:fs";
import { join, dirname, resolve, basename } from "node:path";
import type { Data, Source, Usage, Goal, Revision } from "./src/types";
type Entry = Source & { file: string; last: number; solo: boolean };
function read<T>(file: string, fn: (db: Database) => T) {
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
      const rows = read(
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
export function snapshot({ file, id, label, project, solo }: Entry): Data {
  const dir = dirname(file),
    names = new Map<string, string>();
  if (solo)
    for (const line of lines(join(dir, "events.log")))
      if (line.includes("白板已上线"))
        for (const m of line.matchAll(/(\S+) (\d{8}-\d{6}-[\w-]+)/g)) names.set(m[2], m[1]);
  const path = join(dir, "goals.sqlite");
  const revisions: Revision[] = [];
  const goals =
    solo && existsSync(path)
      ? read(path, (db) => {
          // Never forward commands themselves: submissions contain private lease tokens.
          const rows = db
            .query(
              "select actor,at,command,result from goal_commands where upper(substr(command,1,6)) in ('SUBMIT','ACCEPT','REJECT') order by rowid",
            )
            .all() as { actor: string; at: number; command: string; result: string }[];
          for (const { actor, at, command, result } of rows) {
            const m = command.match(/^(SUBMIT|ACCEPT|REJECT)\s+(\S+)\s+(\S+)\s+(\S+)\s+([\s\S]+)$/i);
            if (!m) continue;
            const [, op, goal, task, key, body] = m;
            if (op.toUpperCase() === "SUBMIT") {
              const v = result.match(/ SUBMITTED version=(\S+)/);
              if (v) revisions.push({ goal, task, version: v[1], author: actor, at, artifact: body });
            } else {
              const prior = revisions.find(
                (r) => r.version === key && r.goal === goal && r.task === task,
              );
              if (prior) prior.review = { actor, state: result.split(" ")[2], reason: body };
            }
          }
          return db
            .query("select data from goals")
            .all()
            .map((row: any) => goalView(JSON.parse(row.data)));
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
  return read(file, (db) => {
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
          .query(
            "SELECT agent, display_name FROM member_bindings WHERE project=?",
          )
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
    return {
      id,
      label,
      project,
      usage,
      goals,
      revisions,
      facts: all("select fact,routed from events where project=? order by seq").map(
        ({ fact, routed }) => ({ version: 1, ...JSON.parse(fact), routed }),
      ),
      agents: all("select agent,mode from agents where project=? order by rowid").map((a) => {
        const meta = memberMeta.get(a.agent);
        const baseName = names.get(a.agent) ?? meta?.displayName ?? a.agent;
        return {
          ...a,
          system: a.agent === "board-" + basename(dir),
          name: baseName,
          origin: meta?.origin ?? "internal",
          capabilityLabels: meta?.labels ?? [],
        };
      }),
      jobs: all(
        "select id,agent,workflow,inputs,attempt,state,reason,due,expires from jobs where project=? order by rowid",
      ).map((j) => ({ ...j, inputs: JSON.parse(j.inputs) })),
      rules: all("select id,spec from rules where project=? and through_seq is null").map((r) => ({
        ...JSON.parse(r.spec),
        id: r.id,
      })),
      arrivals: all(
        "select a.* from arrivals a join rules r on r.id=a.rule where r.project=? and r.through_seq is null",
      ),
      audit: all("select at,action,agent,ref,detail from audit_log where project=? order by rowid"),
    };
  });
}
// Deployed release tag (#30). Written into the release directory at packaging time as
// VERSION next to this file (<release>/board/blackboard-web/VERSION); never committed.
// Read on every request from this server's own directory, so switching the service to
// another release directory (upgrade or rollback) changes what is shown, and a release
// without the file shows nothing.
export const VERSION_FILE = "VERSION";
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
if (import.meta.main) {
  const port = Number(process.env.PORT || 4317);
  let entries = discover(),
    checked = Date.now();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      if (
        !["127.0.0.1:" + port, "localhost:" + port].includes(req.headers.get("host") || "") ||
        req.method !== "GET" ||
        req.headers.get("sec-fetch-site") === "cross-site"
      )
        return new Response(null, { status: 403 });
      if (pathname === "/favicon.ico") return new Response(null, { status: 204 });
      if (pathname === "/api/version")
        return Response.json(
          { version: readDeployedVersion() },
          { headers: { "Cache-Control": "no-store" } },
        );
      if (pathname === "/api/board")
        try {
          if (Date.now() - checked > 5000) {
            entries = discover();
            checked = Date.now();
          }
          const sources = entries.map(({ id, label, project }) => ({ id, label, project }));
          const selected = searchParams.get("id");
          const entry = selected ? entries.find((e) => e.id === selected) : entries[0];
          const body = JSON.stringify({ sources, data: entry ? snapshot(entry) : null });
          const etag = '"' + Bun.hash(body) + '"';
          return req.headers.get("if-none-match") === etag
            ? new Response(null, { status: 304 })
            : new Response(body, {
                headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", etag },
              });
        } catch {
          return new Response("读取白板失败", { status: 503 });
        }
      if (pathname !== "/" && !/^\/[\w.-]+\.(css|js|svg|html)$/.test(pathname))
        return new Response(null, { status: 404 });
      return new Response(
        Bun.file(join(import.meta.dir, "dist", pathname === "/" ? "index.html" : pathname)),
        {
          headers: {
            "Content-Security-Policy":
              "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
          },
        },
      );
    },
  });
  console.log("Blackboard", server.url.href);
}
