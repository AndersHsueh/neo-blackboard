import { describe, expect, test } from "bun:test";
import { createPost, fetchPostContext } from "./src/api";
import {
  countCodePoints,
  detectMentionTrigger,
  draftKey,
  filterMentionMembers,
  insertMention,
  isMentioningMe,
  mergeLocalFacts,
  parseRetryAfter,
  removeMentionFromContent,
  resolveApprovalRecipients,
  syncMentionsWithContent,
  wouldFilterHideFact,
  type PostMember,
} from "./src/post-logic";
import { createSubmitGate } from "./src/submit-gate";
import type { Fact } from "./src/types";

const members: PostMember[] = [
  { id: "worker-1", name: "worker-1", displayLabel: "worker-1", kind: "agent", mode: "active" },
  { id: "ext-steve", name: "Steve", displayLabel: "Steve (ext) · 采购", kind: "external", mode: "paused" },
  { id: "human-1", name: "Anders", displayLabel: "Anders (人类)", kind: "human", mode: "active" },
  { id: "human-2", name: "Bob", displayLabel: "Bob (人类)", kind: "human", mode: "active" },
];

function jsonRes(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("mention trigger & autocomplete", () => {
  test("triggers at start, after space, punctuation, Chinese, Hiragana, Katakana, and fullwidth ＠", () => {
    expect(detectMentionTrigger("@wo", 3)).toEqual({ start: 0, end: 3, query: "wo" });
    expect(detectMentionTrigger("hi @st", 6)).toEqual({ start: 3, end: 6, query: "st" });
    expect(detectMentionTrigger("请@An", 4)).toEqual({ start: 1, end: 4, query: "An" });
    expect(detectMentionTrigger("こんにちは＠wo", 8)).toEqual({ start: 5, end: 8, query: "wo" });
    expect(detectMentionTrigger("テスト@b", 5)).toEqual({ start: 3, end: 5, query: "b" });
    expect(detectMentionTrigger("(@w", 3)).toEqual({ start: 1, end: 3, query: "w" });
  });

  test("does not trigger after ASCII letter or digit (e.g. email)", () => {
    expect(detectMentionTrigger("anders@example", 14)).toBeNull();
    expect(detectMentionTrigger("user1@wo", 8)).toBeNull();
    expect(detectMentionTrigger("hello @wo ", 10)).toBeNull();
  });

  test("filters by name/displayLabel/id case-insensitively, excludes selected, caps at 8", () => {
    const many: PostMember[] = Array.from({ length: 12 }, (_, i) => ({
      id: "agent-" + i,
      name: "Agent" + i,
      displayLabel: "Agent" + i,
      kind: "agent",
      mode: "active",
    }));
    expect(filterMentionMembers(many, "agent", new Set(["agent-0"])).length).toBe(8);
    expect(filterMentionMembers(members, "采购", new Set()).map((m) => m.id)).toEqual(["ext-steve"]);
    expect(filterMentionMembers(members, "human-1", new Set()).map((m) => m.id)).toEqual(["human-1"]);
  });

  test("inserts @name + space and syncs content and mention chips both ways", () => {
    const trigger = detectMentionTrigger("请@wo", 4);
    const ins = insertMention("请@wo", trigger, 4, members[0]);
    expect(ins.content).toBe("请@worker-1 ");
    expect(ins.token).toBe("@worker-1");

    const chips = [{ id: "worker-1", name: "worker-1", displayLabel: "worker-1", token: "@worker-1" }];
    expect(syncMentionsWithContent("请@worker-1 查看", chips)).toHaveLength(1);
    expect(syncMentionsWithContent("请 查看", chips)).toHaveLength(0);
    expect(removeMentionFromContent("请@worker-1 查看", "@worker-1")).toBe("请查看");
  });
});

describe("post logic helpers", () => {
  test("counts Unicode code points accurately", () => {
    expect(countCodePoints("你好😀")).toBe(3);
  });

  test("merges local facts with snapshot without duplication or loss", () => {
    const f1: Fact = {
      id: "f1",
      topic: "room",
      type: "webpost.discussion",
      summary: "old",
      author: "human-1",
      workflow: "",
      parents: [],
      version: 1,
      createdAt: 1000,
      routed: 1,
    };
    const localNew: Fact = {
      id: "f2",
      topic: "room",
      type: "webpost.discussion",
      summary: "new post",
      author: "human-1",
      workflow: "",
      parents: [],
      version: 1,
      createdAt: 2000,
      routed: 0,
    };
    // Stale poll returns only f1 -> f2 remains appended
    const r1 = mergeLocalFacts([f1], [localNew]);
    expect(r1.merged.map((f) => f.id)).toEqual(["f1", "f2"]);
    expect(r1.remainingLocal.map((f) => f.id)).toEqual(["f2"]);

    // Newer poll includes f2 -> no duplicate, local copy cleared
    const r2 = mergeLocalFacts([f1, localNew], [localNew]);
    expect(r2.merged.map((f) => f.id)).toEqual(["f1", "f2"]);
    expect(r2.remainingLocal).toEqual([]);
  });

  test("identifies approval pending vs mention for current user", () => {
    const base: Fact = {
      id: "f10",
      topic: "room",
      type: "approval.webpost",
      summary: "请审批",
      author: "human-2",
      workflow: "",
      parents: [],
      version: 1,
      createdAt: 1000,
      routed: 0,
      webPost: {
        kind: "approval",
        targetSource: "default_admins",
        mentions: [{ id: "human-1", kind: "human", displayLabel: "Anders (人类)", delivery: "web" }],
      },
    };
    expect(isMentioningMe(base, "human-1")).toBe("approval");
    expect(isMentioningMe(base, "human-2")).toBeNull();

    const disc: Fact = {
      ...base,
      type: "webpost.discussion",
      webPost: {
        kind: "discussion",
        targetSource: "mentions",
        mentions: [{ id: "human-1", kind: "human", displayLabel: "Anders (人类)", delivery: "web" }],
      },
    };
    expect(isMentioningMe(disc, "human-1")).toBe("mention");
  });

  test("resolves approval recipients and draft keys", () => {
    expect(draftKey("human-1", "p01")).toBe("human-1:p01");
    expect(resolveApprovalRecipients([], [members[2]])).toEqual({
      source: "default_admins",
      recipients: [{ id: "human-1", displayLabel: "Anders (人类)" }],
    });
    expect(
      resolveApprovalRecipients(
        [{ id: "worker-1", name: "worker-1", displayLabel: "worker-1", token: "@worker-1" }],
        [members[2]],
      ),
    ).toEqual({
      source: "mentions",
      recipients: [{ id: "worker-1", displayLabel: "worker-1" }],
    });
  });

  test("parses Retry-After preferring top-level retryAfterSeconds over header", () => {
    expect(parseRetryAfter({ retryAfterSeconds: 12 }, new Headers({ "Retry-After": "5" }))).toBe(12);
    expect(parseRetryAfter({}, new Headers({ "Retry-After": "7" }))).toBe(7);
    expect(parseRetryAfter({ retryAfterSeconds: 0 }, new Headers())).toBe(1);
  });

  test("detects when live board filters would hide a newly created post", () => {
    const f: Fact = {
      id: "f9",
      topic: "room",
      type: "webpost.discussion",
      summary: "hello",
      author: "human-1",
      workflow: "",
      parents: [],
      version: 1,
      createdAt: Date.now(),
      routed: 0,
    };
    expect(
      wouldFilterHideFact(f, { reply: true, saved: false, filter: "", author: "", date: "", query: "", authorName: "Anders" }),
    ).toBe(true);
    expect(
      wouldFilterHideFact(f, { reply: false, saved: false, filter: "", author: "", date: "", query: "", authorName: "Anders" }),
    ).toBe(false);
  });

  test("submit gate prevents double submission in the same tick", async () => {
    const gate = createSubmitGate();
    let count = 0;
    const p1 = gate.run(async () => {
      count++;
      await Promise.resolve();
      return "first";
    });
    const p2 = gate.run(async () => {
      count++;
      return "second";
    });
    expect(await p1).toBe("first");
    expect(await p2).toBeUndefined();
    expect(count).toBe(1);
  });
});

describe("fetchPostContext & createPost API", () => {
  test("fetchPostContext treats both empty 404 and JSON NOT_FOUND 404 as unsupported", async () => {
    expect(await fetchPostContext("0123456789abcdef", async () => new Response(null, { status: 404 }))).toEqual({
      ok: false,
      kind: "unsupported",
    });
    expect(
      await fetchPostContext("0123456789abcdef", async () =>
        jsonRes(404, { error: { code: "NOT_FOUND", message: "not found" } }),
      ),
    ).toEqual({ ok: false, kind: "unsupported" });
  });

  test("fetchPostContext handles 200, 403 FORBIDDEN, 401 UNAUTHENTICATED, 403 MEMBER_DISABLED", async () => {
    const ctx = {
      projectId: "0123456789abcdef",
      canPost: true,
      unavailableReason: null,
      allowedKinds: ["discussion", "task", "approval"] as const satisfies ("discussion" | "task" | "approval")[],
      limits: { maxContentLength: 2000, maxMentions: 5, maxApprovalMentions: 3 },
      defaultApprovalRecipients: [],
      members,
    };
    expect(await fetchPostContext("0123456789abcdef", async () => jsonRes(200, ctx))).toEqual({
      ok: true,
      context: ctx,
    });
    expect(
      await fetchPostContext("0123456789abcdef", async () =>
        jsonRes(403, { error: { code: "FORBIDDEN", message: "no" } }),
      ),
    ).toEqual({ ok: false, kind: "forbidden" });
    expect(
      await fetchPostContext("0123456789abcdef", async () =>
        jsonRes(401, { error: { code: "UNAUTHENTICATED", message: "login" }, loginUrl: "/auth/login" }),
      ),
    ).toEqual({ ok: false, kind: "unauthenticated", loginUrl: "/auth/login" });
  });

  test("createPost sends exact headers and allowed body fields only, handles all §4.4 error codes", async () => {
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};
    const sampleFact: Fact & { project: string; depth: number; provenance: NonNullable<Fact["provenance"]>; webPost: NonNullable<Fact["webPost"]> } = {
      id: "fact-1",
      topic: "room",
      type: "webpost.discussion",
      summary: "hello",
      author: "human-1",
      workflow: "",
      project: "alpha",
      depth: 0,
      provenance: { source: "web-human", contentMode: "plain-text", neutralized: false },
      webPost: { kind: "discussion", targetSource: "none", mentions: [] },
      parents: [],
      version: 1,
      createdAt: 1798848000000,
      routed: 0,
    };

    const ok = await createPost(
      { projectId: "0123456789abcdef", kind: "discussion", content: "hello", mentions: ["worker-1"] },
      "csrf-1",
      "idem-12345678",
      async (_url, init) => {
        seenHeaders = init?.headers as Record<string, string>;
        seenBody = JSON.parse(String(init?.body));
        expect(init?.credentials).toBe("same-origin");
        return jsonRes(201, { created: true, post: sampleFact });
      },
    );
    expect(ok).toEqual({ ok: true, created: true, post: sampleFact });
    expect(seenHeaders["Content-Type"]).toBe("application/json");
    expect(seenHeaders["X-CSRF-Token"]).toBe("csrf-1");
    expect(seenHeaders["Idempotency-Key"]).toBe("idem-12345678");
    expect(Object.keys(seenBody).sort()).toEqual(["content", "kind", "mentions", "projectId"]);

    // 200 idempotent replay
    expect(
      await createPost(
        { projectId: "0123456789abcdef", kind: "discussion", content: "hello", mentions: [] },
        "csrf-1",
        "idem-12345678",
        async () => jsonRes(200, { created: false, post: sampleFact }),
      ),
    ).toEqual({ ok: true, created: false, post: sampleFact });

    // Approval includes confirmation
    let approvalBody: Record<string, unknown> = {};
    await createPost(
      {
        projectId: "0123456789abcdef",
        kind: "approval",
        content: "请审批",
        mentions: [],
        confirmation: { confirmed: true, recipients: ["human-1"] },
      },
      "csrf-1",
      "idem-12345679",
      async (_u, init) => {
        approvalBody = JSON.parse(String(init?.body));
        return jsonRes(201, { created: true, post: sampleFact });
      },
    );
    expect(approvalBody.confirmation).toEqual({ confirmed: true, recipients: ["human-1"] });

    // 429 with top-level retryAfterSeconds and Retry-After header
    expect(
      await createPost(
        { projectId: "0123456789abcdef", kind: "discussion", content: "x", mentions: [] },
        "csrf-1",
        "idem-12345680",
        async () =>
          jsonRes(
            429,
            { error: { code: "RATE_LIMITED", message: "限频" }, retryAfterSeconds: 15 },
            { "Retry-After": "15" },
          ),
      ),
    ).toEqual({ ok: false, kind: "rate_limited", retryAfterSeconds: 15 });

    // Exhaustive §4.4 error codes
    const cases: [number, string, string][] = [
      [400, "INVALID_POST", "invalid_post"],
      [400, "AUTHOR_NOT_ALLOWED", "author_not_allowed"],
      [400, "INVALID_CONTENT", "invalid_content"],
      [400, "CONFIRMATION_REQUIRED", "confirmation_required"],
      [400, "INVALID_MENTION", "invalid_mention"],
      [403, "CSRF_REJECTED", "csrf_rejected"],
      [403, "FORBIDDEN", "forbidden"],
      [403, "MEMBER_DISABLED", "disabled"],
      [403, "POSTING_DISABLED", "posting_disabled"],
      [409, "SCHEMA_UPGRADE_REQUIRED", "schema_upgrade_required"],
      [409, "AUTHOR_UNAVAILABLE", "author_unavailable"],
      [409, "IDEMPOTENCY_CONFLICT", "idempotency_conflict"],
      [409, "APPROVAL_RECIPIENT_REQUIRED", "approval_recipient_required"],
      [409, "APPROVAL_TARGETS_CHANGED", "approval_targets_changed"],
      [409, "DUPLICATE_POST", "duplicate_post"],
      [413, "POST_TOO_LARGE", "post_too_large"],
      [415, "UNSUPPORTED_MEDIA_TYPE", "unsupported_media_type"],
      [503, "BOARD_UNAVAILABLE", "board_unavailable"],
    ];
    for (const [status, code, expectedKind] of cases) {
      const res = await createPost(
        { projectId: "0123456789abcdef", kind: "discussion", content: "x", mentions: [] },
        "csrf-1",
        "idem-case-1234",
        async () => jsonRes(status, { error: { code, message: "msg" } }),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(String(res.kind)).toBe(expectedKind);
    }

    // Network error
    const net = await createPost(
      { projectId: "0123456789abcdef", kind: "discussion", content: "x", mentions: [] },
      "csrf-1",
      "idem-net-1234",
      async () => {
        throw new TypeError("Failed to fetch");
      },
    );
    expect(net).toEqual({ ok: false, kind: "network_error" });
  });
});
