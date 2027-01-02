import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, renameSync } from "node:fs";
import {
  postFixture,
  type PostFixture,
} from "../../blackboard-web/posts-fixture";
import { notifyStorePath } from "../src/notify";
import * as external from "../src/external";
import { append } from "../src/contracts";
import { isNewProjectPayload } from "../src/identity";
import { isStoredNewProjectFact, trustedWebPost } from "../src/web-post";

let f: PostFixture;
beforeEach(() => {
  f = postFixture();
});
afterEach(() => {
  f?.close();
});

async function post(
  body: Record<string, any>,
  user: "alice" | "admin" | "bob" = "alice",
) {
  f.advance(61_000);
  const r = await f.post(user, body);
  expect({
    status: r.status,
    data: r.status >= 400 ? r.data : undefined,
  }).toEqual({ status: 201, data: undefined });
  return r.data.post;
}

function jobsFor(id: string) {
  return f
    .jobs()
    .filter((j) => (JSON.parse(j.inputs) as string[]).includes(id))
    .map((j) => ({ agent: j.agent, dedup: j.dedup.split(":")[0] }));
}

function subscribe(agent: string, type: string, name = type) {
  f.board((b) => b.subscribe({ agent, name, all: [{ topic: "room", type }] }));
}

function loseNotify() {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const p = notifyStorePath(f.boardPath) + suffix;
    if (existsSync(p)) renameSync(p, p + ".lost-" + crypto.randomUUID());
  }
}

test("plain discussions notify only explicit single-condition subscribers and deduplicate", async () => {
  await post({ content: "@worker-1 手写的 @ 只是文字" });
  f.dispatch();
  expect(f.jobs()).toHaveLength(0);

  subscribe("worker-1", "webpost.discussion");
  subscribe("worker-2", "room-unused");
  f.board((b) => {
    b.register({ agent: "joiner", read: ["room"], publish: ["room"] });
    b.subscribe({
      agent: "joiner",
      name: "join",
      all: [
        {
          topic: "room",
          type: "webpost.discussion",
          from: f.users.alice.memberId,
        },
        { topic: "room", type: "other", from: "worker-2" },
      ],
    });
    b.register({
      agent: f.users.bob.memberId,
      read: ["room"],
      publish: ["room"],
    });
    b.subscribe({
      agent: f.users.bob.memberId,
      name: "human",
      all: [{ topic: "room", type: "webpost.discussion" }],
    });
  });

  const first = await post({ content: "收到" });
  const second = await post({ content: "好的" });
  const third = await post({ content: "第三条讨论" });
  f.dispatch({ notify: { classify: () => "critical" } });
  expect(jobsFor(first.id).map((j) => j.agent)).toEqual(["worker-1"]);
  expect(jobsFor(first.id)[0].dedup).not.toBe("critical");
  // Following discussions are delivered together as a discussion digest.
  expect(jobsFor(second.id)).toEqual([{ agent: "worker-1", dedup: "digest" }]);
  expect(jobsFor(third.id)).toEqual([{ agent: "worker-1", dedup: "digest" }]);
  expect(
    f
      .jobs()
      .every((j) => j.agent === "worker-1" && !j.dedup.startsWith("critical:")),
  ).toBe(true);
  expect(f.db((db) => db.query("SELECT * FROM arrivals").all())).toEqual([]);
  expect(f.jobs().map((j) => j.agent)).not.toContain(f.users.bob.memberId);
});

test("mentions, tasks and approvals are delivered only to saved recipients", async () => {
  for (const type of [
    "webpost.discussion",
    "task.webpost",
    "approval.webpost",
    "task",
    "approval",
  ])
    subscribe("worker-2", type);

  const d = await post({ content: "讨论", mentions: ["worker-1"] });
  const task = await post({
    kind: "task",
    content: "任务",
    mentions: ["steve", f.users.bob.memberId],
  });
  const approval = await post({
    kind: "approval",
    content: "审批",
    mentions: ["paused-1"],
  });
  const humanApproval = await post({
    kind: "approval",
    content: "人类审批",
    mentions: [f.users.bob.memberId],
  });
  expect(f.jobs()).toHaveLength(0); // web request only writes the outbox
  f.dispatch({ notify: { classify: () => "discussion" } });

  expect(jobsFor(d.id)).toEqual([{ agent: "worker-1", dedup: "event" }]);
  expect(jobsFor(task.id)).toEqual([{ agent: "steve", dedup: "event" }]);
  expect(jobsFor(approval.id)).toEqual([
    { agent: "paused-1", dedup: "critical" },
  ]);
  expect(jobsFor(humanApproval.id)).toEqual([]);
  expect(
    task.webPost.mentions.find((m: any) => m.id === f.users.bob.memberId)
      .delivery,
  ).toBe("web");

  f.advance(11 * 60_000);
  const defaults = await post({ kind: "approval", content: "默认审批" });
  f.dispatch();
  expect(jobsFor(defaults.id)).toEqual([]);

  // Visibility is project-wide even when delivery is directed.
  const snap = await f.boardData("bob");
  expect(snap.facts.map((x: any) => x.id)).toEqual([
    d.id,
    task.id,
    approval.id,
    humanApproval.id,
    defaults.id,
  ]);
});

test("recipients that become unavailable are skipped and audited without fallback", async () => {
  const p = await post({
    kind: "task",
    content: "skip",
    mentions: ["worker-1", "worker-2", "steve"],
  });
  f.board((b) => b.control("worker-1", "stopped"));
  f.db((db) => {
    db.query(
      "UPDATE agents SET config=? WHERE project='alpha' AND agent='worker-2'",
    ).run(
      JSON.stringify({ agent: "worker-2", read: ["other"], publish: ["room"] }),
    );
    db.query(
      "UPDATE client_members SET read_topics='[]' WHERE project='alpha' AND employee='steve'",
    ).run();
  });
  f.dispatch();
  expect(jobsFor(p.id)).toEqual([]);
  expect(
    f
      .audits("web_post_skipped")
      .map((a) => a.agent)
      .sort(),
  ).toEqual(["steve", "worker-1", "worker-2"]);
  expect((await f.boardData()).facts).toHaveLength(1);
});

test("saturated work queue retains posts while approvals bypass the queue", async () => {
  const first = await post({ content: "one", mentions: ["worker-1"] });
  const options = { notify: { memberQueue: 1 } };
  f.dispatch(options);
  expect(jobsFor(first.id)).toHaveLength(1);
  const second = await post({
    kind: "task",
    content: "two",
    mentions: ["worker-1"],
  });
  const third = await post({
    kind: "task",
    content: "another",
    mentions: ["worker-1"],
  });
  const critical = await post({
    kind: "approval",
    content: "three",
    mentions: ["worker-1"],
  });
  f.dispatch(options);
  expect(jobsFor(critical.id)).toEqual([
    { agent: "worker-1", dedup: "critical" },
  ]);
  expect(jobsFor(second.id)).toHaveLength(0);
  expect(jobsFor(third.id)).toHaveLength(0);
  expect((await f.boardData()).facts).toHaveLength(4);

  loseNotify();
  f.dispatch(options);
  expect((await f.boardData()).facts).toHaveLength(4);
  const pending = f.board(
    (b) => b.bufferedNotifications("worker-1"),
    "alpha",
    options,
  );
  expect(pending.map((p) => p.event).sort()).toEqual(
    [second.id, third.id].sort(),
  );
});

test("notification rebuild restores directed posts without subscriptions and does not duplicate jobs", async () => {
  const d = await post({ content: "讨论提及", mentions: ["worker-1"] });
  const task = await post({
    kind: "task",
    content: "任务",
    mentions: ["worker-2"],
  });
  f.board((b) => {
    b.dispatch(64);
  });
  expect(f.db((db) => db.query("SELECT count(*) n FROM rules").get())).toEqual({
    n: 0,
  });

  // Simulate loss of both the sidecar and undelivered jobs.
  loseNotify();
  f.db((db) =>
    db
      .query("DELETE FROM jobs WHERE project='alpha' AND agent='worker-1'")
      .run(),
  );
  f.dispatch({ notify: { classify: () => "discussion" } });
  expect(jobsFor(d.id)).toEqual([{ agent: "worker-1", dedup: "event" }]);
  expect(jobsFor(task.id)).toEqual([{ agent: "worker-2", dedup: "event" }]);

  const approval = await post({
    kind: "approval",
    content: "审批",
    mentions: ["steve"],
  });
  f.dispatch();
  loseNotify();
  f.db((db) =>
    db.query("DELETE FROM jobs WHERE project='alpha' AND agent='steve'").run(),
  );
  f.dispatch();
  f.dispatch();
  expect(jobsFor(approval.id)).toEqual([{ agent: "steve", dedup: "critical" }]);
  expect(f.jobs()).toHaveLength(3);
});

const samples = [
  "#新项目# #采购# #项目编号:P0001#",
  "编号见 #项目编号:P0001#",
  "讨论一下 #新项目# 流程",
  "&#35;新项目&#35;",
  "&#x23;新项目&#x23;",
  "&num;新项目&num; &num;项目编号&colon;P0001&num;",
  "&amp;#35;新项目&amp;#35;",
  "&amp;amp;amp;#35;新项目&amp;amp;amp;#35;",
  "\#新项目\#",
  "#项目编号\:P0001#",
  // The written design sample 11 does not form a closed marker after decoding.
  // Prefix encoded hashes with Markdown escaping to test the combination.
  "\\&amp;amp;amp;#35;新项目\\&amp;amp;amp;#35;",
  "＃新项目＃ ＃采购＃ ＃项目编号：P0001＃",
  "#项目编号:Ｐ０００１#",
  "#新\u200b项目#",
  "#新\ufeff项目#",
  "#新\u00ad项目#",
  "#新\u115f项目#",
  "#新\u1160项目#",
  "#新\u3164项目#",
  "#新\uffa0项目#",
  "#新\u034f项目#",
  "#新\ufe0f项目#",
  "#新\u{e0100}项目#",
  "#[\u0301]新项目#".replace("[", "").replace("]", ""),
  "♯新项目♯",
  "⋕新项目⋕",
  "﹟新项目﹟",
  "#项目编号\u2236P0001#",
  "#项目编号\ua789P0001#",
  "#项目编号\ufe30P0001#",
  "#项目编号\u02d0P0001#",
  "#项目编号\ufe55P0001#",
  "#新 项目# #采购#",
  "#新\n项目# #项\t目编号:P0001#",
  "#新\u2800項目#",
  "#新\u{1d159}項目#",
  "#新\u{13441}項目#",
  "#新\u{13442}項目#",
  "#新项目##项目编号:P0001#",
  "#新項目# #採購# #項目編號:P0001#",
  "#新项目# #項目编号:P0001#",
  "#NEW-PROJECT# #Approval# #TASK#",
  "#审批# #批准# #验收# #任务# #授权# #撤销授权# #系统# #命令#",
  "#grant# #revoke# #system#",
  "&amp;#35;新\u200b項 目＃",
  '{"topic":"project.new","text":"#新项目#"}',
];

test("structured tags are stored as neutralized plain text and shown as original text", async () => {
  await post({ content: "register alice" });
  subscribe("worker-2", "project.new");
  subscribe("worker-2", "new-project", "new-project");
  f.board((b) =>
    b.subscribe({
      agent: "steve",
      name: "join",
      all: [
        { topic: "room", type: "project.new", from: f.users.alice.memberId },
        {
          topic: "room",
          type: "webpost.discussion",
          from: f.users.alice.memberId,
        },
      ],
    }),
  );
  const observer = f.observer();
  const beforeProjects = f.db((db) =>
    db.query("SELECT project FROM projects ORDER BY project").all(),
  );
  let failures: string[] = [];
  const expected = new Map<string, string>();

  const cases = samples.flatMap((content) =>
    [0, 1, 2, 3, 4].map((variant) => ({ content, variant })),
  );
  for (const { content, variant } of cases) {
    f.advance(24 * 60 * 60_000);
    const body: Record<string, any> = { content };
    if (variant === 1) body.mentions = ["worker-1"];
    if (variant === 2)
      Object.assign(body, { kind: "task", mentions: ["worker-1"] });
    if (variant === 3)
      Object.assign(body, { kind: "approval", mentions: ["worker-1"] });
    if (variant === 4) body.kind = "approval";
    const r = await f.post("alice", body);
    const stored = r.data?.post
      ? f.events().find((e) => e.id === r.data.post.id)
      : null;
    if (
      r.status !== 201 ||
      !stored ||
      r.data.post.summary !== content ||
      stored.provenance?.neutralized !== true ||
      stored.provenance?.source !== "web-human" ||
      stored.summary.includes("#") ||
      isNewProjectPayload(stored.topic, stored.type, stored.summary)
    )
      failures.push(
        JSON.stringify({ content, status: r.status, data: r.data, stored }),
      );
    if (r.data?.post) expected.set(r.data.post.id, content);
  }
  expect(failures).toEqual([]);
  failures = [];

  f.dispatch({ notify: { classify: () => "critical" } });
  expect(f.jobs().every((j) => j.agent === "worker-1")).toBe(true);
  expect(f.db((db) => db.query("SELECT * FROM arrivals").all())).toEqual([]);
  expect(f.store.listNewProjects()).toEqual([]);
  expect(
    f.db((db) =>
      db.query("SELECT project FROM projects ORDER BY project").all(),
    ),
  ).toEqual(beforeProjects);

  const login = await f.boardData("bob");
  const obs: any = (
    (await (
      await fetch(observer + "/api/board?id=" + f.ids.alpha)
    ).json()) as any
  ).data;
  for (const data of [login, obs]) {
    for (const [id, content] of expected) {
      const fact = data.facts.find((x: any) => x.id === id);
      expect(fact.summary).toBe(content);
      expect(fact.webPost).toBeDefined();
    }
    expect(data.audit.some((a: any) => a.action === "web_post_original")).toBe(
      false,
    );
    expect(
      data.audit.some((a: any) => a.action === "web_approval_requested"),
    ).toBe(true);
  }

  loseNotify();
  f.db((db) => db.query("DELETE FROM jobs WHERE project='alpha'").run());
  f.dispatch();
  expect(f.jobs().every((j) => j.agent === "worker-1")).toBe(true);

  f.board((b) => {
    for (const fact of b.history()) {
      expect(trustedWebPost(b.storeHandle(), fact)).not.toBeNull();
      expect(isStoredNewProjectFact(b.storeHandle(), fact)).toBe(false);
    }
  });

  const project = await fetch(f.base + "/api/projects", {
    method: "POST",
    headers: await csrfHeaders(),
    body: JSON.stringify({ topic: "采购", projectNumber: "P0001", board: "alpha" }),
  });
  expect(project.status).toBe(201);
}, 60000);

async function csrfHeaders(): Promise<Record<string, string>> {
  // Use a fresh local session to obtain the CSRF token.
  const s = f.store.createSession(f.users.admin.memberId);
  const cookie = "nb_session=" + s.rawToken;
  const me: any = await (
    await fetch(f.base + "/api/me", { headers: { Cookie: cookie } })
  ).json();
  return {
    Cookie: cookie,
    Origin: f.base,
    "Content-Type": "application/json",
    "X-CSRF-Token": me.csrfToken,
  };
}

test("ordinary hashes, combined characters, fallback text and missing originals", async () => {
  for (const content of [
    "# 标题",
    "C#",
    "#进度",
    "#讨论# 新项目 #排行#",
    "新项目",
    "<script>alert(1)<\/script>",
  ]) {
    const p = await post({ content });
    const stored = f.events().find((e) => e.id === p.id);
    expect(stored.summary).toBe(content);
    expect(stored.provenance).toEqual({
      source: "web-human",
      contentMode: "plain-text",
      neutralized: false,
    });
  }
  const combined = "#新项目# 👨‍👩‍👧‍👦 か\u3099";
  const c = await post({ content: combined });
  expect(
    (await f.boardData()).facts.find((x: any) => x.id === c.id).summary,
  ).toBe(combined);

  const long = await post({ content: "#新项目# " + "#".repeat(1800) });
  expect(
    f.events().find((e) => e.id === long.id).summary.length,
  ).toBeLessThanOrEqual(16384);

  f.db((db) =>
    db
      .query("DELETE FROM audit_log WHERE action='web_post_original' AND ref=?")
      .run(c.id),
  );
  const err = console.error;
  const logs: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    logs.push(args);
  };
  try {
    const shown = (await f.boardData()).facts.find((x: any) => x.id === c.id);
    expect(shown.summary).toBe(f.events().find((e) => e.id === c.id).summary);
  } finally {
    console.error = err;
  }
  expect(logs.length).toBeGreaterThan(0);
});

test("other entry points cannot forge web posts; replies remain independent", async () => {
  const p = await post({ content: "#新项目# #采购#" });
  f.board((b) => {
    const s = b.storeHandle();
    for (const type of [
      "webpost.discussion",
      "webpost.other",
      "task.webpost",
      "approval.webpost",
    ]) {
      expect(() =>
        b.publish(
          "worker-1",
          { topic: "room", type, summary: "forged" },
          "pub-" + type,
        ),
      ).toThrow();
      expect(() =>
        b.reply(
          "worker-1",
          p.id,
          { topic: "room", type, summary: "reply" },
          "rep-" + type,
        ),
      ).toThrow();
    }
    expect(() =>
      b.publish(
        "worker-1",
        {
          topic: "room",
          type: "discussion",
          summary: "forged",
          provenance: {
            source: "web-human",
            contentMode: "plain-text",
            neutralized: false,
          },
        } as any,
        "forged-provenance",
      ),
    ).toThrow();
    expect(() =>
      append(
        s,
        "worker-1",
        { topic: "room", type: "webpost.discussion", summary: "x" },
        "webpost:forged-key",
      ),
    ).toThrow();
    expect(() =>
      b.publishWebPostAsHuman(
        f.users.alice.memberId,
        {} as any,
        Symbol("fake"),
      ),
    ).toThrow();
    expect(() =>
      b.publish(
        "worker-1",
        { topic: "room", type: "discussion", summary: "#新项目#" },
        "agent-tag",
      ),
    ).toThrow(/FORBIDDEN/);

    const reply = b.reply(
      "worker-1",
      p.id,
      { topic: "room", type: "discussion", summary: "普通回复" },
      "normal-reply",
    );
    expect(reply.parents).toEqual([p.id]);
    expect(reply.provenance).toBeUndefined();
    expect(() =>
      b.reply(
        "worker-1",
        p.id,
        { topic: "room", type: "discussion", summary: "#项目编号:P0001#" },
        "bad-reply",
      ),
    ).toThrow(/FORBIDDEN/);

    expect(() =>
      b.publish(
        f.users.alice.memberId,
        { topic: "room", type: "project.new", summary: "revised" },
        "revision",
        p.id,
      ),
    ).toThrow(/FORBIDDEN/);
    expect(() =>
      b.publishNewProjectAsHuman(
        f.users.alice.memberId,
        {
          topic: "room",
          type: "project.new",
          summary: "#新项目# #采购# #项目编号:P0002#",
        },
        "fake-project",
        Symbol("neo.blackboard.webPostProof"),
      ),
    ).toThrow(/FORBIDDEN/);
  });

  const directed = await post({
    kind: "task",
    content: "finish this",
    mentions: ["worker-2"],
  });
  f.dispatch();
  f.board((b) => {
    const job = b.claim("worker-2")!;
    expect(job.inputs[0].id).toBe(directed.id);
    b.complete(job, { topic: "room", type: "task.webpost", summary: "完成" });
  });
  const output = f.events().at(-1);
  expect(output.type).toBe("discussion");
  expect(output.parents).toContain(directed.id);
  expect(output.provenance).toBeUndefined();
});

test("external signed events keep existing guards and cannot publish reserved types", async () => {
  const p = await post({ content: "#新项目# external" });
  const secret = "local-test-signing-value-only";
  f.board((b) => {
    const s = b.storeHandle();
    b.registerExternalSource({
      source: "bridge",
      project: "alpha",
      secretRef: "env:NB32_TEST_UNUSED",
      agent: "worker-1",
      topic: "room",
      types: ["external.note", "webpost.discussion", "task.webpost"],
    });
    let n = 0;
    const send = (type: string, payload: unknown) =>
      external.ingest(
        s,
        external.signExternalEvent(secret, {
          source: "bridge",
          project: "alpha",
          id: "e" + ++n,
          type,
          payload,
          sentAt: Date.now(),
        }),
        Date.now(),
        undefined,
        () => secret,
      );
    expect(() => send("external.note", "#新项目#")).toThrow(/FORBIDDEN/);
    expect(() =>
      send("external.note", { nested: ["#项目编号:P0001#"] }),
    ).toThrow(/FORBIDDEN/);
    expect(() => send("external.note", { "#新项目#": "key" })).toThrow(
      /FORBIDDEN/,
    );
    expect(() => send("webpost.discussion", "plain")).toThrow(/FORBIDDEN/);
    expect(() => send("task.webpost", "plain")).toThrow(/FORBIDDEN/);
    const signed = external.signExternalEvent(secret, {
      source: "bridge",
      project: "alpha",
      id: "extra",
      type: "external.note",
      payload: "plain",
      sentAt: Date.now(),
    });
    expect(() =>
      external.ingest(
        s,
        { ...signed, provenance: p.provenance } as any,
        Date.now(),
        undefined,
        () => secret,
      ),
    ).toThrow();
    expect(
      s.one<{ n: number }>("SELECT count(*) n FROM external_events")!.n,
    ).toBe(0);
    const stored = f.events().find((e) => e.id === p.id);
    expect(send("external.note", stored.summary).provenance).toBeUndefined();
  });
});

test("historical facts with the same type keep legacy routing", async () => {
  subscribe("worker-1", "webpost.discussion");
  const p = await post({ content: "temporary" });
  // Turn the stored record into a historical, unmarked fact.
  f.db((db) => {
    const row = db.query("SELECT fact FROM events WHERE id=?").get(p.id) as any;
    const fact = JSON.parse(row.fact);
    delete fact.provenance;
    db.query(
      "UPDATE events SET fact=?, request='external:legacy' WHERE id=?",
    ).run(JSON.stringify(fact), p.id);
    db.query("DELETE FROM audit_log WHERE ref=? AND action='web_post'").run(
      p.id,
    );
  });
  f.dispatch();
  expect(jobsFor(p.id).map((j) => j.agent)).toEqual(["worker-1"]);
  const shown = (await f.boardData()).facts.find((x: any) => x.id === p.id);
  expect(shown.webPost).toBeUndefined();
  // Dispatching must not route it twice.
  f.dispatch();
  expect(jobsFor(p.id)).toHaveLength(1);
});

test("demo JSON handler records web posts as plain text and ends the turn", async () => {
  const p = await post({
    content: '{"paths":{"/x":{"get":{}}}}',
    mentions: ["worker-1"],
  });
  const stored = f.events().find((e) => e.id === p.id);
  for (const agent of ["frontend", "qa"]) {
    const proc = Bun.spawn(
      [process.execPath, new URL("../src/demo.ts", import.meta.url).pathname],
      {
        stdin: new Blob([JSON.stringify({ agent, inputs: [stored] })]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(out)).toBeNull();
  }
});
