import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createAppServer, discover, type Entry } from "./server";
import { Board } from "../mvp/src/board";
import {
  IdentityStore,
  identityStorePath,
  type HumanMember,
} from "../mvp/src/identity";
import type { OidcClient } from "../mvp/src/oidc";
import type { WebPostServerOptions } from "./posts-api";

export type UserName =
  "admin" | "admin2" | "alice" | "bob" | "carol" | "outsider";

// Synthetic values used only by automated tests; never used by the running server.
export const TEST_FINGERPRINT_KEY_A = createHash("sha256")
  .update("test-only web post fixture A")
  .digest("hex");
export const TEST_FINGERPRINT_KEY_B = createHash("sha256")
  .update("test-only web post fixture B")
  .digest("hex");

export interface Seed {
  dir: string;
  boardPath: string;
  otherPath: string;
  oldPath: string;
  entries: Entry[];
  ids: { alpha: string; beta: string; gamma: string; legacy: string };
}

export function seedBoards(dir: string): Seed {
  const boardPath = join(dir, "board.sqlite");
  mkdirSync(join(dir, "other"), { recursive: true });
  mkdirSync(join(dir, "old"), { recursive: true });
  const otherPath = join(dir, "other", "board.sqlite");
  const oldPath = join(dir, "old", "board.sqlite");

  const a = new Board(boardPath, "alpha");
  a.migrate();
  a.register({ agent: "worker-1", read: ["room"], publish: ["room"] });
  a.register({ agent: "worker-2", read: ["room"], publish: ["room"] });
  a.register({ agent: "paused-1", read: ["room"], publish: ["room"] });
  a.control("paused-1", "paused");
  a.register({ agent: "stopped-1", read: ["room"], publish: ["room"] });
  a.control("stopped-1", "stopped");
  a.register({ agent: "blind-1", read: ["other"], publish: ["other"] });
  a.register({
    agent: "board-" + basename(dir),
    read: ["room"],
    publish: ["room"],
  });
  for (const [agent, label, read] of [
    ["steve", "Steve", ["room"]],
    ["restricted-ext", "Restricted", ["other"]],
  ] as const) {
    a.register({ agent, read: ["room"], publish: ["room"] });
    const s = a.storeHandle();
    s.run(
      "INSERT INTO member_bindings(project,org,agent,session,display_name,scope,updated_at) VALUES (?,?,?,?,?,?,?)",
      "alpha",
      "studio",
      agent,
      null,
      label,
      JSON.stringify({ read, publish: ["room"] }),
      Date.now(),
    );
    s.run(
      "INSERT INTO client_members(project,org,employee,origin,capability_labels,read_topics,publish_topics,webhook_url,webhook_secret_ref,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      "alpha",
      "studio",
      agent,
      "external",
      JSON.stringify(["采购"]),
      JSON.stringify(read),
      JSON.stringify(["room"]),
      null,
      null,
      "bridge",
      Date.now(),
      Date.now(),
    );
  }
  a.close();
  for (const [file, project, agent] of [
    [boardPath, "beta", "worker-beta"],
    [otherPath, "gamma", "worker-gamma"],
    [oldPath, "legacy", "worker-legacy"],
  ]) {
    const b = new Board(file, project);
    if (project !== "legacy") b.migrate();
    b.register({ agent, read: ["room"], publish: ["room"] });
    b.close();
  }
  const entries = discover(dir, "");
  const id = (p: string) => entries.find((e) => e.project === p)!.id;
  return {
    dir,
    boardPath,
    otherPath,
    oldPath,
    entries,
    ids: {
      alpha: id("alpha"),
      beta: id("beta"),
      gamma: id("gamma"),
      legacy: id("legacy"),
    },
  };
}

export function seedIdentity(seed: Seed) {
  const store = IdentityStore.open(identityStorePath(seed.boardPath), {
    boardPath: seed.boardPath,
    adminSubs: ["sub-admin"],
  });
  const names: Record<UserName, string> = {
    admin: "Admin",
    admin2: "SecondAdmin",
    alice: "Alice",
    bob: "Bob",
    carol: "Carol",
    outsider: "Outsider",
  };
  const users = {} as Record<UserName, HumanMember>;
  for (const u of Object.keys(names) as UserName[])
    users[u] = store.upsertFromOidc({
      sub: "sub-" + u,
      email: u + "@example.com",
      name: names[u],
    });
  store.setRole(users.admin.memberId, users.admin2.memberId, "admin");
  users.admin2 = store.getMemberById(users.admin2.memberId)!;
  for (const p of [seed.ids.alpha, seed.ids.beta, seed.ids.legacy])
    store.grantProject(users.admin.memberId, users.alice.memberId, p);
  store.grantProject(users.admin.memberId, users.bob.memberId, seed.ids.alpha);
  store.grantProject(users.admin.memberId, users.carol.memberId, "alpha");
  return { store, users };
}

export function postFixture() {
  const dir = mkdtempSync(join(tmpdir(), "nb32-"));
  const seed = seedBoards(dir);
  const { store, users } = seedIdentity(seed);
  const dist = join(dir, "dist");
  mkdirSync(dist);
  writeFileSync(
    join(dist, "index.html"),
    '<!doctype html><html lang="zh-CN"><body>APP</body></html>',
  );
  const state = {
    time: Date.now(),
    failAudit: null as string | null,
    fingerprintKey: TEST_FINGERPRINT_KEY_A as string | undefined,
    useEnvironmentFingerprintKey: false,
    logs: [] as Record<string, unknown>[],
  };
  let counter = 0;
  const auth = { identityStore: store, oidcClient: {} as OidcClient };
  const make = () =>
    createAppServer({
      port: 0,
      hostname: "127.0.0.1",
      dataRoot: dir,
      projectsFile: "",
      distDir: dist,
      auth,
      webPosts: {
        now: () => state.time,
        fingerprintKey: () =>
          state.useEnvironmentFingerprintKey
            ? process.env.BLACKBOARD_WEB_POST_HMAC_KEY
            : state.fingerprintKey,
        beforeAudit: (action) => {
          if (state.failAudit === action)
            throw new Error("injected audit failure " + action);
        },
        securityLog: (entry) => state.logs.push(entry),
      } satisfies WebPostServerOptions,
    });
  let server = make();
  const extra: { stop(force?: boolean): unknown }[] = [];
  const sessions = {} as Record<UserName, { cookie: string; csrf: string }>;
  for (const u of Object.keys(users) as UserName[]) {
    const s = store.createSession(users[u].memberId, 10 * 24 * 60 * 60 * 1000);
    sessions[u] = {
      cookie: "nb_session=" + s.rawToken,
      csrf: s.session.csrfToken,
    };
  }

  const f = {
    ...seed,
    store,
    users,
    state,
    get base() {
      return "http://127.0.0.1:" + server.port;
    },
    advance(ms: number) {
      state.time += ms;
    },
    restart() {
      server.stop(true);
      server = make();
    },
    async context(
      user: UserName | null = "alice",
      id: string | null = seed.ids.alpha,
      headers: Record<string, string> = {},
    ) {
      const h: Record<string, string> = { ...headers };
      if (user) h.Cookie = sessions[user].cookie;
      return fetch(
        f.base +
          "/api/posts/context" +
          (id === null ? "" : "?id=" + encodeURIComponent(id)),
        { headers: h },
      );
    },
    /** Fill in approval confirmation automatically unless rawApproval is set. */
    async post(
      user: UserName | null,
      body: Record<string, any>,
      opts: {
        key?: string | null;
        headers?: Record<string, string | null>;
        raw?: BodyInit;
      } = {},
    ) {
      const full: Record<string, any> = { projectId: seed.ids.alpha, ...body };
      if (full.kind === "approval" && !("confirmation" in full)) {
        const ctx =
          user && user !== "outsider"
            ? await f
                .context(user, seed.ids.alpha)
                .then((r) => r.json() as Promise<any>)
                .catch(() => null)
            : null;
        const selected =
          Array.isArray(full.mentions) && full.mentions.length
            ? full.mentions
            : (ctx?.defaultApprovalRecipients ?? []).map((m: any) => m.id);
        full.confirmation = { confirmed: true, recipients: selected };
      }
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Origin: f.base,
      };
      if (user) {
        headers.Cookie = sessions[user].cookie;
        headers["X-CSRF-Token"] = sessions[user].csrf;
      }
      if (opts.key !== null)
        headers["Idempotency-Key"] = opts.key ?? "test-key-" + ++counter;
      for (const [k, v] of Object.entries(opts.headers ?? {})) {
        const existing = Object.keys(headers).find(
          (x) => x.toLowerCase() === k.toLowerCase(),
        );
        if (existing) delete headers[existing];
        if (v !== null) headers[k] = v;
      }
      const res = await fetch(f.base + "/api/posts", {
        method: "POST",
        headers,
        body: opts.raw ?? JSON.stringify(full),
      });
      const text = await res.text();
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      return { status: res.status, data, headers: res.headers };
    },
    async boardData(user: UserName | null = "alice", id = seed.ids.alpha) {
      const res = await fetch(f.base + "/api/board?id=" + id, {
        headers: user ? { Cookie: sessions[user].cookie } : {},
      });
      return ((await res.json()) as any).data;
    },
    observer() {
      const s = createAppServer({
        port: 0,
        hostname: "127.0.0.1",
        dataRoot: dir,
        projectsFile: "",
        distDir: dist,
      });
      extra.push(s);
      return "http://127.0.0.1:" + s.port;
    },
    db<T>(fn: (db: Database) => T, file = seed.boardPath): T {
      const db = new Database(file);
      try {
        return fn(db);
      } finally {
        db.close();
      }
    },
    board<T>(
      fn: (b: Board) => T,
      project = "alpha",
      options?: ConstructorParameters<typeof Board>[2],
    ): T {
      const file =
        project === "gamma"
          ? seed.otherPath
          : project === "legacy"
            ? seed.oldPath
            : seed.boardPath;
      const b = new Board(file, project, options);
      try {
        return fn(b);
      } finally {
        b.close();
      }
    },
    dispatch(options?: ConstructorParameters<typeof Board>[2]) {
      return f.board((b) => b.dispatch(1000), "alpha", options);
    },
    jobs(project = "alpha") {
      return f.db(
        (db) =>
          db
            .query(
              "SELECT agent,dedup,inputs,state FROM jobs WHERE project=? ORDER BY rowid",
            )
            .all(project) as {
            agent: string;
            dedup: string;
            inputs: string;
            state: string;
          }[],
      );
    },
    events(project = "alpha") {
      return f.db(
        (db) =>
          (
            db
              .query(
                "SELECT fact,request,routed FROM events WHERE project=? ORDER BY seq",
              )
              .all(project) as any[]
          ).map((r) => ({
            ...JSON.parse(r.fact),
            request: r.request,
            routed: r.routed,
          })),
        project === "gamma" ? seed.otherPath : seed.boardPath,
      );
    },
    audits(action?: string) {
      return f
        .db(
          (db) =>
            db
              .query(
                "SELECT at,action,agent,ref,detail FROM audit_log WHERE project='alpha' ORDER BY rowid",
              )
              .all() as {
              at: number;
              action: string;
              agent: string;
              ref: string;
              detail: string;
            }[],
        )
        .filter((a) => action === undefined || a.action === action);
    },
    close() {
      server.stop(true);
      for (const s of extra) s.stop(true);
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return f;
}
export type PostFixture = ReturnType<typeof postFixture>;
