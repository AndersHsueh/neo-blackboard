import http from "node:http";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { postFixture, type PostFixture } from "./posts-fixture";

let f: PostFixture;
const MIN = 60_000;
const HOUR = 60 * MIN;
beforeEach(() => {
  f = postFixture();
});
afterEach(() => {
  f?.close();
});

describe("#32 permissions", () => {
  test("anonymous users, disabled members and outsiders are rejected", async () => {
    const c = await f.context(null);
    expect(c.status).toBe(401);
    const body: any = await c.json();
    expect(body.error.code).toBe("UNAUTHENTICATED");
    expect(body.loginUrl).toBe("/auth/login");
    expect(body.error.loginUrl).toBeUndefined();
    const anon = await f.post(null, { content: "hello" });
    expect(anon.status).toBe(401);
    expect(anon.data.loginUrl).toBe("/auth/login");

    for (const id of [f.ids.gamma, "ffffffffffffffff"]) {
      const ctx = await f.context("alice", id);
      expect(ctx.status).toBe(403);
      expect(((await ctx.json()) as any).error.code).toBe("FORBIDDEN");
      const p = await f.post("alice", { projectId: id, content: "hello" });
      expect(p.status).toBe(403);
      expect(p.data.error.code).toBe("FORBIDDEN");
    }
    expect((await f.context("outsider")).status).toBe(403);
    for (const kind of ["discussion", "task", "approval"]) {
      const r = await f.post("outsider", {
        kind,
        content: "hello",
        mentions: ["worker-1"],
      });
      expect(r.status).toBe(403);
    }

    f.store.disableMember(f.users.admin.memberId, f.users.alice.memberId);
    const disabled = await f.context("alice");
    expect(disabled.status).toBe(403);
    expect(((await disabled.json()) as any).error.code).toBe("MEMBER_DISABLED");
    const dp = await f.post("alice", { content: "hello" });
    expect(dp.status).toBe(403);
    expect(dp.data.error.code).toBe("MEMBER_DISABLED");
    expect(f.events()).toHaveLength(0);
  });

  test("bearer tokens are rejected and observer mode returns JSON 403 without writes", async () => {
    const h = { Authorization: "Bearer agent-test" };
    expect((await f.context(null, f.ids.alpha, h)).status).toBe(403);
    expect((await f.post(null, { content: "x" }, { headers: h })).status).toBe(
      403,
    );
    expect((await f.context("alice", f.ids.alpha, h)).status).toBe(403);
    const both = await f.post("alice", { content: "x" }, { headers: h });
    expect(both.status).toBe(403);
    expect(both.data.error.code).toBe("FORBIDDEN");

    const obs = f.observer();
    for (const [method, path] of [
      ["GET", "/api/posts/context?id=" + f.ids.alpha],
      ["GET", "/api/posts"],
      ["POST", "/api/posts"],
      ["DELETE", "/api/posts"],
    ]) {
      const r = await fetch(obs + path, { method });
      expect(r.status).toBe(403);
      expect(((await r.json()) as any).error.code).toBe("FORBIDDEN");
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
    const legacy = await fetch(obs + "/api/board", { method: "POST" });
    expect(legacy.status).toBe(403);
    expect(await legacy.text()).toBe("");
    expect(f.events()).toHaveLength(0);
    const wrong = await fetch(f.base + "/api/posts", { method: "PUT" });
    expect(wrong.status).toBe(403);
  });

  for (const cookieKind of ["none", "valid", "invalid"] as const) {
    test(
      "bearer is rejected before session validation on both post endpoints: " +
        cookieKind +
        " cookie",
      async () => {
        const user = cookieKind === "valid" ? "alice" : null;
        const headers: Record<string, string> = {
          Authorization: "Bearer agent-test",
        };
        if (cookieKind === "invalid")
          headers.Cookie = "nb_session=invalid-session";
        const original = f.store.validateSession;
        let validations = 0;
        f.store.validateSession = function (
          ...args: Parameters<typeof original>
        ) {
          validations++;
          return original.apply(this, args);
        };
        try {
          const c = await f.context(user, f.ids.alpha, headers);
          expect(c.status).toBe(403);
          expect(c.headers.get("cache-control")).toBe("no-store");
          const cb: any = await c.json();
          expect(cb.error.code).toBe("FORBIDDEN");
          expect(cb.loginUrl).toBeUndefined();

          const p = await f.post(
            user,
            { content: "agent attempt" },
            { headers },
          );
          expect(p.status).toBe(403);
          expect(p.headers.get("cache-control")).toBe("no-store");
          expect(p.data.error.code).toBe("FORBIDDEN");
          expect(p.data.loginUrl).toBeUndefined();
          expect(validations).toBe(0);
        } finally {
          f.store.validateSession = original;
        }
        expect(f.events()).toHaveLength(0);
        expect(f.audits("web_post")).toHaveLength(0);

        // Other endpoints keep their existing session-based behavior.
        const meHeaders: Record<string, string> = { ...headers };
        if (user)
          meHeaders.Cookie =
            "nb_session=" +
            f.store.createSession(f.users.alice.memberId).rawToken;
        for (const path of ["/api/me", "/api/board?id=" + f.ids.alpha]) {
          const r = await fetch(f.base + path, { headers: meHeaders });
          if (user) expect(r.status).toBe(200);
          else {
            expect(r.status).toBe(401);
            expect(((await r.json()) as any).error.code).toBe(
              "UNAUTHENTICATED",
            );
          }
        }
      },
    );
  }

  test("CSRF, Origin and cross-site checks", async () => {
    const bobCsrf = (await f.context("bob")).status;
    expect(bobCsrf).toBe(200);
    const me: any = await (
      await fetch(f.base + "/api/me", {
        headers: {
          Cookie:
            "nb_session=" +
            f.store.createSession(f.users.bob.memberId).rawToken,
        },
      })
    ).json();
    const cases: Record<string, string | null>[] = [
      { "X-CSRF-Token": null },
      { "X-CSRF-Token": "wrong" },
      { "X-CSRF-Token": me.csrfToken },
      { Origin: null },
      { Origin: "https://evil.example" },
      { "Sec-Fetch-Site": "cross-site" },
    ];
    for (const headers of cases) {
      const r = await f.post("alice", { content: "hello" }, { headers });
      expect(r.status).toBe(403);
      expect(r.data.error.code).toBe("CSRF_REJECTED");
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
    const cross = await f.context("alice", f.ids.alpha, {
      "Sec-Fetch-Site": "cross-site",
    });
    expect(cross.status).toBe(403);
    expect(f.events()).toHaveLength(0);
  });

  test("authorized members and admins can publish all three kinds; writes target only the requested project", async () => {
    let n = 0;
    for (const user of ["alice", "admin"] as const) {
      for (const kind of ["discussion", "task", "approval"]) {
        const r = await f.post(user, {
          kind,
          content: "post " + ++n,
          mentions: kind === "task" ? ["worker-1"] : [],
        });
        expect(r.status).toBe(201);
        expect(r.data.created).toBe(true);
        expect(r.data.post.author).toBe(f.users[user].memberId);
        expect(r.data.post.topic).toBe("room");
        expect(r.data.post.routed).toBe(0);
        expect(r.data.post.webPost.kind).toBe(kind);
        expect(r.headers.get("cache-control")).toBe("no-store");
      }
    }
    expect(
      (await f.post("alice", { projectId: f.ids.beta, content: "beta" }))
        .status,
    ).toBe(201);
    expect(
      (await f.post("admin", { projectId: f.ids.gamma, content: "gamma" }))
        .status,
    ).toBe(201);
    expect(f.events("alpha")).toHaveLength(6);
    expect(f.events("beta").map((e) => e.summary)).toEqual(["beta"]);
    expect(f.events("gamma").map((e) => e.summary)).toEqual(["gamma"]);
  });

  test("revocation and demotion take effect immediately, including idempotent replays", async () => {
    const first = await f.post(
      "alice",
      { content: "first" },
      { key: "replay-key-1" },
    );
    expect(first.status).toBe(201);
    f.store.revokeProject(
      f.users.admin.memberId,
      f.users.alice.memberId,
      f.ids.alpha,
    );
    expect((await f.context("alice")).status).toBe(403);
    expect(
      (await f.post("alice", { content: "first" }, { key: "replay-key-1" }))
        .status,
    ).toBe(403);

    f.store.grantProject(
      f.users.admin.memberId,
      f.users.admin2.memberId,
      f.ids.alpha,
    );
    f.store.setRole(f.users.admin.memberId, f.users.admin2.memberId, "member");
    expect(
      (
        await f.post("admin2", {
          kind: "task",
          content: "task",
          mentions: ["worker-1"],
        })
      ).status,
    ).toBe(201);
    expect(
      (await f.post("admin2", { projectId: f.ids.beta, content: "beta" }))
        .status,
    ).toBe(403);
  });
});

describe("#32 context and validation", () => {
  test("context is read-only and lists only eligible project members", async () => {
    const before = f.audits().length;
    const r = await f.context("alice");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const c: any = await r.json();
    expect(c.canPost).toBe(true);
    expect(c.allowedKinds).toEqual(["discussion", "task", "approval"]);
    expect(c.limits).toEqual({
      maxContentLength: 2000,
      maxMentions: 5,
      maxApprovalMentions: 3,
    });
    const ids = c.members.map((m: any) => m.id);
    expect(ids).toContain("worker-1");
    expect(ids).toContain("paused-1");
    expect(ids).toContain("steve");
    expect(ids).toContain(f.users.bob.memberId);
    expect(ids).toContain(f.users.carol.memberId); // granted by project name
    for (const excluded of [
      "stopped-1",
      "blind-1",
      "restricted-ext",
      "worker-beta",
      "worker-gamma",
      f.users.alice.memberId,
      f.users.outsider.memberId,
    ])
      expect(ids).not.toContain(excluded);
    expect(ids.some((id: string) => id.startsWith("board-"))).toBe(false);
    expect(c.members.find((m: any) => m.id === "steve").displayLabel).toBe(
      "Steve (ext) · 采购",
    );
    expect(JSON.stringify(c)).not.toContain("@example.com");
    expect(JSON.stringify(c)).not.toContain("sub-");
    expect(c.defaultApprovalRecipients.map((m: any) => m.id).sort()).toEqual(
      [f.users.admin.memberId, f.users.admin2.memberId].sort(),
    );
    expect(f.audits()).toHaveLength(before);
    expect(
      f.db((db) =>
        db
          .query("SELECT 1 FROM agents WHERE agent=?")
          .get(f.users.alice.memberId),
      ),
    ).toBeNull();

    expect((await f.context("alice", null)).status).toBe(400);
    expect((await f.context("alice", "bad")).status).toBe(400);

    f.db((db) => {
      db.query(
        "INSERT INTO agents(project,agent,mode,config) SELECT project,?, 'active',config FROM agents WHERE project='alpha' AND agent='worker-1'",
      ).run(f.users.bob.memberId);
    });
    f.store.revokeProject(
      f.users.admin.memberId,
      f.users.bob.memberId,
      f.ids.alpha,
    );
    const after: any = await (await f.context("alice")).json();
    expect(after.members.map((m: any) => m.id)).not.toContain(
      f.users.bob.memberId,
    );
  });

  test("unknown fields, author fields, invalid JSON and idempotency keys are rejected", async () => {
    for (const field of ["author", "memberId", "authorId"]) {
      const r = await f.post("alice", { content: "x", [field]: "someone" });
      expect([r.status, r.data.error.code]).toEqual([
        400,
        "AUTHOR_NOT_ALLOWED",
      ]);
    }
    for (const field of [
      "provenance",
      "originalContent",
      "topic",
      "type",
      "tier",
      "artifacts",
      "goal",
      "parents",
      "previousId",
      "roles",
    ]) {
      const r = await f.post("alice", { content: "x", [field]: "x" });
      expect([r.status, r.data.error.code]).toEqual([400, "INVALID_POST"]);
    }
    for (const raw of [
      "{",
      "[]",
      "null",
      '"text"',
      new Uint8Array([0xff, 0xfe]),
    ]) {
      const r = await f.post("alice", {}, { raw });
      expect([r.status, r.data.error.code]).toEqual([400, "INVALID_POST"]);
    }
    for (const key of [null, "short", "x".repeat(65), "bad key!!"]) {
      const r = await f.post("alice", { content: "x" }, { key });
      expect([r.status, r.data.error.code]).toEqual([400, "INVALID_POST"]);
    }
    f.advance(MIN);
    for (const body of [
      { content: 1 },
      { content: "x", kind: "urgent" },
      { content: "x", kind: null },
      { content: "x", mentions: "worker-1" },
      { content: "x", projectId: "ALPHA" },
      { content: "x", confirmation: { confirmed: true, recipients: [] } },
    ]) {
      const r = await f.post("alice", body as any);
      expect([r.status, r.data.error.code]).toEqual([400, "INVALID_POST"]);
    }
    expect(f.events()).toHaveLength(0);
  });

  test("content validation and normalization", async () => {
    const bad = [
      "",
      "   ",
      "\u200b\u2800",
      "中".repeat(2001),
      "a\u0000b",
      "a\u0007b",
      "a\u202eb",
      "a\u2066b",
      "a\ud800b",
      " ".repeat(8000) + "x",
    ];
    for (const content of bad) {
      const r = await f.post("alice", { content });
      expect([r.status, r.data.error.code]).toEqual([400, "INVALID_CONTENT"]);
    }
    const ok = await f.post("alice", {
      content: "  第一行\r\n第二行\r第三行\t结尾  ",
    });
    expect(ok.status).toBe(201);
    expect(ok.data.post.summary).toBe("第一行\n第二行\n第三行\t结尾");
    const max = await f.post("alice", { content: "😀".repeat(2000) });
    expect(max.status).toBe(201);
    const emoji = await f.post("alice", { content: "👨‍👩‍👧‍👦" });
    expect(emoji.status).toBe(201);
    f.advance(MIN);
    const han = await f.post("alice", { content: "中".repeat(2000) });
    expect(han.status).toBe(201);
  });

  test("media types and 32 KiB body limit", async () => {
    const media: Record<string, string | null>[] = [
      { "Content-Type": null },
      { "Content-Type": "text/application/json" },
      { "Content-Type": "text/plain" },
      { "Content-Type": "application/json", "Content-Encoding": "gzip" },
      { "Content-Type": "application/json; charset=latin1" },
    ];
    for (const headers of media) {
      const r = await f.post("alice", { content: "x" }, { headers });
      expect([r.status, r.data.error.code]).toEqual([
        415,
        "UNSUPPORTED_MEDIA_TYPE",
      ]);
    }
    const json = JSON.stringify({ projectId: f.ids.alpha, content: "exact" });
    const exact = json + " ".repeat(32768 - Buffer.byteLength(json));
    const ok = await f.post(
      "alice",
      {},
      {
        raw: exact,
        headers: { "Content-Type": "Application/JSON; charset=utf-8" },
      },
    );
    expect(ok.status).toBe(201);

    const big = await f.post("alice", {}, { raw: exact + " " });
    expect(big.status).toBe(413);
    expect(big.data.error.code).toBe("POST_TOO_LARGE");
    expect(big.headers.get("connection")).toBe("close");

    const session = f.store.createSession(f.users.alice.memberId);
    const me: any = await (
      await fetch(f.base + "/api/me", {
        headers: { Cookie: "nb_session=" + session.rawToken },
      })
    ).json();
    const chunked = await new Promise<{
      status: number;
      connection: string | undefined;
      body: string;
    }>((resolve, reject) => {
      const req = http.request(
        f.base + "/api/posts",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: f.base,
            Cookie: "nb_session=" + session.rawToken,
            "X-CSRF-Token": me.csrfToken,
            "Idempotency-Key": "chunked-key-1",
            "Transfer-Encoding": "chunked",
          },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (d) => (body += d));
          res.on("end", () =>
            resolve({
              status: res.statusCode!,
              connection: res.headers.connection,
              body,
            }),
          );
        },
      );
      req.on("error", reject);
      req.write(exact.slice(0, 16000));
      req.write(exact.slice(16000));
      req.end(" ");
    });
    expect(chunked.status).toBe(413);
    expect(JSON.parse(chunked.body).error.code).toBe("POST_TOO_LARGE");
    expect(chunked.connection).toBe("close");
  });

  test("mention validation rejects roles, duplicates, self and members outside the project", async () => {
    const cases: Record<string, any>[] = [
      { kind: "task" },
      { kind: "task", mentions: [] },
      { mentions: [f.users.alice.memberId] },
      { mentions: ["worker-1", "worker-1"] },
      { mentions: ["worker-beta"] },
      { mentions: ["worker-gamma"] },
      { mentions: ["stopped-1"] },
      { mentions: ["blind-1"] },
      { mentions: ["restricted-ext"] },
      { mentions: ["admins"] },
      { mentions: [{ role: "admin" }] },
      { mentions: ["all"] },
      {
        mentions: [
          "worker-1",
          "worker-2",
          "paused-1",
          "steve",
          f.users.bob.memberId,
          f.users.carol.memberId,
        ],
      },
      {
        kind: "approval",
        mentions: ["worker-1", "worker-2", "paused-1", "steve"],
      },
      { kind: "approval", mentions: ["worker-beta"] },
    ];
    for (const c of cases) {
      const r = await f.post("alice", { content: "mention test", ...c });
      expect([r.status, r.data.error.code]).toEqual([400, "INVALID_MENTION"]);
    }
    expect(f.events()).toHaveLength(0);
  });
});

describe("#32 approvals and idempotency", () => {
  test("approval confirmation, default admins and changed recipients", async () => {
    const missing = await f.post("alice", {
      kind: "approval",
      content: "a",
      confirmation: null,
    });
    expect(missing.status).toBe(400);
    const none = await f.post(
      "alice",
      {},
      {
        raw: JSON.stringify({
          projectId: f.ids.alpha,
          kind: "approval",
          content: "a",
        }),
      },
    );
    expect([none.status, none.data.error.code]).toEqual([
      400,
      "CONFIRMATION_REQUIRED",
    ]);
    const no = await f.post("alice", {
      kind: "approval",
      content: "a",
      confirmation: { confirmed: false, recipients: [] },
    });
    expect([no.status, no.data.error.code]).toEqual([
      400,
      "CONFIRMATION_REQUIRED",
    ]);

    f.store.setRole(f.users.admin.memberId, f.users.admin2.memberId, "member");
    const changed = await f.post("alice", {
      kind: "approval",
      content: "a",
      confirmation: {
        confirmed: true,
        recipients: [f.users.admin.memberId, f.users.admin2.memberId],
      },
    });
    expect([changed.status, changed.data.error.code]).toEqual([
      409,
      "APPROVAL_TARGETS_CHANGED",
    ]);

    const ok = await f.post("alice", {
      kind: "approval",
      content: "approve this",
    });
    expect(ok.status).toBe(201);
    expect(ok.data.post.webPost).toEqual({
      kind: "approval",
      targetSource: "default_admins",
      mentions: [
        {
          id: f.users.admin.memberId,
          kind: "human",
          displayLabel: "Admin (人类)",
          delivery: "web",
        },
      ],
    });
    expect(f.audits("web_approval_requested")).toHaveLength(1);

    const selfAdmin = await f.post("admin", {
      kind: "approval",
      content: "no other admin",
    });
    expect([selfAdmin.status, selfAdmin.data.error.code]).toEqual([
      409,
      "APPROVAL_RECIPIENT_REQUIRED",
    ]);

    const direct = await f.post("admin", {
      kind: "approval",
      content: "ask worker",
      mentions: ["worker-1"],
    });
    expect(direct.status).toBe(201);
    expect(direct.data.post.webPost).toEqual({
      kind: "approval",
      targetSource: "mentions",
      mentions: [
        {
          id: "worker-1",
          kind: "agent",
          displayLabel: "worker-1",
          delivery: "critical",
        },
      ],
    });

    f.store.setRole(f.users.admin.memberId, f.users.admin2.memberId, "admin");
    const snap = await f.boardData("alice");
    for (const r of [ok, direct])
      expect(
        snap.facts.find((x: any) => x.id === r.data.post.id).webPost,
      ).toEqual(r.data.post.webPost);
  });

  test("idempotent replay, conflicting reuse and duplicate detection", async () => {
    const key = "same-key-123";
    const a = await f.post(
      "alice",
      { content: "hello", mentions: ["worker-1", "worker-2"] },
      { key },
    );
    expect(a.status).toBe(201);
    const audits = f.audits().length;
    const b = await f.post(
      "alice",
      { content: "  hello ", mentions: ["worker-2", "worker-1"] },
      { key },
    );
    expect(b.status).toBe(200);
    expect(b.data.created).toBe(false);
    expect(b.data.post.id).toBe(a.data.post.id);
    expect(f.audits()).toHaveLength(audits);

    const conflict = await f.post("alice", { content: "different" }, { key });
    expect([conflict.status, conflict.data.error.code]).toEqual([
      409,
      "IDEMPOTENCY_CONFLICT",
    ]);
    const dup = await f.post("alice", {
      content: "hello",
      mentions: ["worker-1", "worker-2"],
    });
    expect([dup.status, dup.data.error.code]).toEqual([409, "DUPLICATE_POST"]);

    const t1 = await f.post(
      "alice",
      { content: "#新项目#" },
      { key: "tagged-key-1" },
    );
    expect(t1.status).toBe(201);
    const t2 = await f.post(
      "alice",
      { content: "&#35;新项目#" },
      { key: "tagged-key-1" },
    );
    expect([t2.status, t2.data.error.code]).toEqual([
      409,
      "IDEMPOTENCY_CONFLICT",
    ]);

    f.advance(60_000);
    expect(
      (
        await f.post("alice", {
          content: "hello",
          mentions: ["worker-1", "worker-2"],
        })
      ).status,
    ).toBe(201);
    f.dispatch();
    expect(
      f.jobs().filter((j) => j.inputs.includes(a.data.post.id)),
    ).toHaveLength(2);
  });
});

describe("#32 rate limits", () => {
  function limited(
    r: { status: number; data: any; headers: Headers },
    seconds: number,
  ) {
    expect(r.status).toBe(429);
    expect(r.data.error.code).toBe("RATE_LIMITED");
    expect(r.data.retryAfterSeconds).toBe(seconds);
    expect(r.headers.get("retry-after")).toBe(String(seconds));
    expect(r.headers.get("cache-control")).toBe("no-store");
  }

  test("approval limits for 10 minutes, 1 hour and 24 hours use a controlled clock", async () => {
    let n = 0;
    const start = f.state.time;
    const send = () =>
      f.post("alice", { kind: "approval", content: "approval " + ++n });
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(201);
    f.advance(1500);
    limited(await send(), 599);
    expect(f.state.logs.at(-1)).toMatchObject({
      author: f.users.alice.memberId,
      code: "RATE_LIMITED",
    });
    expect(JSON.stringify(f.state.logs)).not.toContain("approval ");

    f.state.time = start + 10 * MIN;
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(201);
    f.state.time = start + 20 * MIN;
    expect((await send()).status).toBe(201);
    // Five approvals within the first hour.
    f.state.time = start + 30 * MIN;
    limited(await send(), 30 * 60);

    f.state.time = start + HOUR;
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(201);
    f.state.time = start + 2 * HOUR;
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(201);
    f.state.time = start + 3 * HOUR;
    expect((await send()).status).toBe(201);
    // Ten in 24 hours; the count survives a server restart.
    f.restart();
    f.state.time = start + 4 * HOUR;
    limited(await send(), 20 * 60 * 60);
    expect(
      (
        await f.post("alice", {
          kind: "task",
          content: "task still allowed",
          mentions: ["worker-1"],
        })
      ).status,
    ).toBe(201);

    f.state.time = start + 24 * HOUR - 1;
    limited(await send(), 1);
    f.state.time = start + 24 * HOUR;
    expect((await send()).status).toBe(201);
  });

  test("task limit, per-user totals and idempotent replays", async () => {
    let n = 0;
    const task = () =>
      f.post("alice", {
        kind: "task",
        content: "task " + ++n,
        mentions: ["worker-1"],
      });
    for (let batch = 0; batch < 2; batch++) {
      for (let i = 0; i < 5; i++) expect((await task()).status).toBe(201);
      if (batch === 0) {
        limited(await task(), 60); // five successful posts per 60 seconds
        f.advance(MIN);
      }
    }
    f.advance(MIN);
    limited(await task(), 8 * 60);
    expect(
      (
        await f.post(
          "alice",
          { content: "discussion does not use task quota" },
          { key: "quota-replay-1" },
        )
      ).status,
    ).toBe(201);

    f.advance(8 * MIN);
    expect((await task()).status).toBe(201);

    // Replays remain available even after the success quota is exhausted.
    for (let i = 0; i < 4; i++)
      expect((await f.post("alice", { content: "fill " + i })).status).toBe(
        201,
      );
    limited(await f.post("alice", { content: "over" }), 60);
    const replay = await f.post(
      "alice",
      { content: "discussion does not use task quota" },
      { key: "quota-replay-1" },
    );
    expect(replay.status).toBe(200);
  });

  test("request attempts, including invalid ones, are limited to 30 per minute", async () => {
    for (let i = 0; i < 30; i++) {
      const r = await f.post("alice", { content: "" });
      expect(r.status).toBe(400);
    }
    limited(await f.post("alice", { content: "valid" }), 60);
    expect((await f.context("alice")).status).toBe(200);
    f.advance(MIN);
    expect((await f.post("alice", { content: "valid" })).status).toBe(201);
  });

  test("cross-project limits for all posts and approvals", async () => {
    const projects = [f.ids.alpha, f.ids.beta, f.ids.gamma];
    for (let i = 0; i < 10; i++) {
      const r = await f.post("admin", {
        projectId: projects[i % 3],
        content: "cross " + i,
      });
      expect(r.status).toBe(201);
    }
    limited(
      await f.post("admin", { projectId: f.ids.alpha, content: "cross over" }),
      60,
    );

    f.advance(MIN);
    let n = 0;
    for (const p of [
      f.ids.alpha,
      f.ids.alpha,
      f.ids.beta,
      f.ids.beta,
      f.ids.gamma,
    ]) {
      const r = await f.post("admin", {
        projectId: p,
        kind: "approval",
        content: "cross approval " + ++n,
      });
      expect(r.status).toBe(201);
    }
    limited(
      await f.post("admin", {
        projectId: f.ids.gamma,
        kind: "approval",
        content: "cross approval over",
      }),
      600,
    );

    f.restart(); // cross-project counters are process memory
    expect(
      (
        await f.post("admin", {
          projectId: f.ids.gamma,
          kind: "approval",
          content: "after restart",
        })
      ).status,
    ).toBe(201);
  });

  test("project-wide approval limits and daily approval total", async () => {
    const start = f.state.time;
    const authors: string[] = [];
    for (let i = 0; i < 25; i++) {
      const u = f.store.upsertFromOidc({
        sub: "sub-extra-" + i,
        email: null,
        name: "Extra" + i,
      });
      f.store.grantProject(f.users.admin.memberId, u.memberId, f.ids.alpha);
      authors.push(u.memberId);
    }
    let count = 0;
    async function sendAs(memberId: string) {
      const s = f.store.createSession(memberId, 3 * 24 * HOUR);
      const cookie = "nb_session=" + s.rawToken;
      const me: any = await (
        await fetch(f.base + "/api/me", { headers: { Cookie: cookie } })
      ).json();
      const res = await fetch(f.base + "/api/posts", {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: f.base,
          "Content-Type": "application/json",
          "X-CSRF-Token": me.csrfToken,
          "Idempotency-Key": "project-limit-" + ++count,
        },
        body: JSON.stringify({
          projectId: f.ids.alpha,
          kind: "approval",
          content: "project approval " + count,
          confirmation: {
            confirmed: true,
            recipients: [f.users.admin.memberId, f.users.admin2.memberId],
          },
        }),
      });
      return {
        status: res.status,
        data: (await res.json()) as any,
        headers: res.headers,
      };
    }
    for (let round = 0; round < 5; round++) {
      f.state.time = start + round * 10 * MIN;
      for (let i = 0; i < 10; i++) {
        const author = authors[round * 5 + Math.floor(i / 2)];
        expect((await sendAs(author)).status).toBe(201);
      }
      const over = await sendAs(f.users.alice.memberId);
      if (round < 4) limited(over, 600);
      else expect(over.status).toBe(429);
    }
    // 50 approvals in the day; wait would extend until the first ones expire after 24h.
    f.state.time = start + 2 * HOUR;
    limited(await sendAs(f.users.alice.memberId), 22 * 60 * 60);
    f.state.time = start + 24 * HOUR;
    expect((await sendAs(f.users.alice.memberId)).status).toBe(201);
  }, 30000);

  test("hourly and daily totals per user and project-wide total posts", async () => {
    const start = f.state.time;
    // Seed historical audit records based on a real post to exercise larger windows quickly.
    const first = await f.post("alice", { content: "seed" });
    expect(first.status).toBe(201);
    const seedRow = f.audits("web_post")[0];
    const insert = (agent: string, count: number, at: number) =>
      f.db((db) => {
        const detail = JSON.stringify({
          ...JSON.parse(seedRow.detail),
          fingerprint: "historical",
        });
        for (let i = 0; i < count; i++)
          db.query(
            "INSERT INTO audit_log(project,at,action,agent,ref,detail) VALUES ('alpha',?,'web_post',?,?,?)",
          ).run(at, agent, "history-" + crypto.randomUUID(), detail);
      });

    insert(f.users.admin.memberId, 59, start);
    limited(await f.post("bob", { content: "project total" }), 600);
    f.state.time = start + 10 * MIN;
    insert(f.users.bob.memberId, 60, start);
    limited(await f.post("bob", { content: "hourly" }), 50 * 60);
    f.state.time = start + HOUR;
    expect((await f.post("bob", { content: "hourly recovered" })).status).toBe(
      201,
    );

    // Carol: 200 posts over the last day, spread so shorter windows are not exhausted.
    const now = f.state.time;
    for (let i = 0; i < 200; i++)
      insert(f.users.carol.memberId, 1, now - 23 * HOUR + i * 60 * 1000);
    // The newest is about 19.7 hours before now; place nothing in recent windows.
    // 200 records exceed or equal the daily maximum.
    const r = await f.post("carol", { content: "daily" });
    limited(r, 60 * 60);
    f.state.time = now + HOUR;
    expect((await f.post("carol", { content: "daily recovered" })).status).toBe(
      201,
    );
  });
});

describe("#32 data, audit and availability", () => {
  test("audit failures roll back the post and first-time author registration", async () => {
    for (const action of [
      "register",
      "web_post",
      "web_post_original",
      "web_approval_requested",
    ]) {
      f.state.failAudit = action;
      const before = f.audits();
      const r = await f.post(
        "alice",
        { kind: "approval", content: "#新项目# rollback" },
        { key: "rollback-key-1" },
      );
      expect([r.status, r.data.error.code]).toEqual([503, "BOARD_UNAVAILABLE"]);
      expect(JSON.stringify(r.data)).not.toContain("injected");
      expect(f.events()).toHaveLength(0);
      expect(f.audits()).toEqual(before);
      expect(
        f.db((db) =>
          db
            .query("SELECT 1 FROM agents WHERE agent=?")
            .get(f.users.alice.memberId),
        ),
      ).toBeNull();
    }
    f.state.failAudit = null;

    // Also fail at the database itself.
    f.db((db) =>
      db.exec(
        "CREATE TRIGGER fail_web_audit BEFORE INSERT ON audit_log WHEN NEW.action='web_approval_requested' BEGIN SELECT RAISE(ABORT, 'db audit failure'); END",
      ),
    );
    const dbFail = await f.post("alice", {
      kind: "approval",
      content: "db failure",
    });
    expect(dbFail.status).toBe(503);
    expect(f.events()).toHaveLength(0);
    f.db((db) => db.exec("DROP TRIGGER fail_web_audit"));

    const ok = await f.post(
      "alice",
      { kind: "approval", content: "#新项目# rollback" },
      { key: "rollback-key-1" },
    );
    expect(ok.status).toBe(201);
    expect(
      (await f.post("alice", { kind: "approval", content: "second" })).status,
    ).toBe(201);
    expect(
      f.audits("register").filter((a) => a.agent === f.users.alice.memberId),
    ).toHaveLength(1);
  });

  test("existing author without publish permission or conflicting identity is rejected", async () => {
    f.board((b) =>
      b.register({
        agent: f.users.alice.memberId,
        read: ["room"],
        publish: [],
      }),
    );
    const r = await f.post("alice", { content: "no permission" });
    expect([r.status, r.data.error.code]).toEqual([409, "AUTHOR_UNAVAILABLE"]);
    const config = f.db(
      (db) =>
        db
          .query("SELECT config FROM agents WHERE project='alpha' AND agent=?")
          .get(f.users.alice.memberId) as any,
    );
    expect(JSON.parse(config.config).publish).toEqual([]);

    expect((await f.post("bob", { content: "bob first" })).status).toBe(201);
    f.board((b) => b.control(f.users.bob.memberId, "paused"));
    const paused = await f.post("bob", { content: "bob paused" });
    expect([paused.status, paused.data.error.code]).toEqual([
      409,
      "AUTHOR_UNAVAILABLE",
    ]);

    f.db((db) =>
      db
        .query(
          "INSERT INTO member_bindings(project,org,agent,session,display_name,scope,updated_at) SELECT project,org,?,null,display_name,scope,updated_at FROM member_bindings WHERE agent='steve'",
        )
        .run(f.users.carol.memberId),
    );
    const conflict = await f.post("carol", { content: "conflict" });
    expect([conflict.status, conflict.data.error.code]).toEqual([
      409,
      "AUTHOR_UNAVAILABLE",
    ]);
  });

  test("legacy schemas, feature switch and missing or symlinked files", async () => {
    const schema = () =>
      [f.boardPath, f.otherPath, f.oldPath, join(f.dir, "identity.sqlite")].map(
        (file) =>
          f.db(
            (db) => ({
              version: db.query("PRAGMA user_version").get(),
              tables: db
                .query("SELECT type,name,sql FROM sqlite_master ORDER BY name")
                .all(),
            }),
            file,
          ),
      );
    const before = schema();
    const legacy: any = await (await f.context("alice", f.ids.legacy)).json();
    expect(legacy).toMatchObject({
      canPost: false,
      unavailableReason: "SCHEMA_UPGRADE_REQUIRED",
      allowedKinds: [],
      members: [],
    });
    const lp = await f.post("alice", {
      projectId: f.ids.legacy,
      content: "legacy",
    });
    expect([lp.status, lp.data.error.code]).toEqual([
      409,
      "SCHEMA_UPGRADE_REQUIRED",
    ]);

    const created = await f.post("alice", { content: "before disabling" });
    expect(created.status).toBe(201);
    expect(schema()).toEqual(before);

    const previous = process.env.BLACKBOARD_WEB_POSTS;
    try {
      process.env.BLACKBOARD_WEB_POSTS = "off";
      const off: any = await (await f.context("alice")).json();
      expect(off).toMatchObject({
        canPost: false,
        unavailableReason: "POSTING_DISABLED",
      });
      const r = await f.post("alice", { content: "disabled" });
      expect([r.status, r.data.error.code]).toEqual([403, "POSTING_DISABLED"]);
      const snap = await f.boardData();
      expect(snap.facts.some((x: any) => x.id === created.data.post.id)).toBe(
        true,
      );
    } finally {
      if (previous === undefined) delete process.env.BLACKBOARD_WEB_POSTS;
      else process.env.BLACKBOARD_WEB_POSTS = previous;
    }

    const moved = join(f.dir, "moved.sqlite");
    renameSync(f.otherPath, moved);
    const missing = await f.post("admin", {
      projectId: f.ids.gamma,
      content: "missing",
    });
    expect([missing.status, missing.data.error.code]).toEqual([
      503,
      "BOARD_UNAVAILABLE",
    ]);
    expect(existsSync(f.otherPath)).toBe(false);
    expect(JSON.stringify(missing.data)).not.toContain(f.dir);

    symlinkSync(moved, f.otherPath);
    const linked = await f.post("admin", {
      projectId: f.ids.gamma,
      content: "symlink",
    });
    expect([linked.status, linked.data.error.code]).toEqual([
      503,
      "BOARD_UNAVAILABLE",
    ]);
  });
});

describe("#32 BLACKBOARD_WEB_POSTS environment switch", () => {
  const cases: { value: string | undefined; enabled: boolean }[] = [
    { value: undefined, enabled: true },
    { value: "on", enabled: true },
    { value: "off", enabled: false },
    { value: "true", enabled: false },
    { value: "1", enabled: false },
    { value: "ON", enabled: false },
    { value: "", enabled: false },
    { value: " on ", enabled: false },
  ];

  for (const c of cases) {
    const label = c.value === undefined ? "unset" : JSON.stringify(c.value);
    test(
      label + (c.enabled ? " enables posting" : " disables posting"),
      async () => {
        const hadPrevious = Object.prototype.hasOwnProperty.call(
          process.env,
          "BLACKBOARD_WEB_POSTS",
        );
        const previous = process.env.BLACKBOARD_WEB_POSTS;
        try {
          if (c.value === undefined) delete process.env.BLACKBOARD_WEB_POSTS;
          else process.env.BLACKBOARD_WEB_POSTS = c.value;

          const context = await f.context("alice");
          expect(context.status).toBe(200);
          const data: any = await context.json();
          const post = await f.post("alice", { content: "environment switch" });

          if (c.enabled) {
            expect(data.canPost).toBe(true);
            expect(data.unavailableReason).toBeNull();
            expect(post.status).toBe(201);
            expect(post.data.created).toBe(true);
            expect(f.events()).toHaveLength(1);
          } else {
            expect(data).toMatchObject({
              canPost: false,
              unavailableReason: "POSTING_DISABLED",
              allowedKinds: [],
              members: [],
            });
            expect([post.status, post.data.error.code]).toEqual([
              403,
              "POSTING_DISABLED",
            ]);
            expect(f.events()).toHaveLength(0);
            expect(f.audits("web_post")).toHaveLength(0);
          }
        } finally {
          if (hadPrevious && previous !== undefined)
            process.env.BLACKBOARD_WEB_POSTS = previous;
          else delete process.env.BLACKBOARD_WEB_POSTS;
        }
      },
    );
  }
});
