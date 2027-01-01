import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createPost, fetchPostContext } from "./src/api";
import { emptyDraft, isMentioningMe, mergeLocalFacts, resolveApprovalRecipients } from "./src/post-logic";
import { PostComposer } from "./src/PostComposer";
import type { Fact, PostKind, WebPost } from "./src/types";
import { format } from "./src/i18n";

const original = '**原文** &amp; <b>标签</b> #新项目#\n第二行\t结束 https://example.com';
function fact(kind: PostKind = "discussion", webPost?: WebPost): Fact {
  return {
    id: "f1", topic: "room", project: "alpha", workflow: "", depth: 0,
    type: kind === "approval" ? "approval.webpost" : kind === "task" ? "task.webpost" : "webpost.discussion",
    summary: original, author: "human-a", parents: [], version: 1, createdAt: 1, routed: 0,
    provenance: { source: "web-human", contentMode: "plain-text", neutralized: true },
    webPost: webPost ?? { kind, targetSource: "none", mentions: [] },
  };
}
const input = { projectId: "0123456789abcdef", kind: "discussion" as const, content: original, mentions: [] };
const err = (status: number, code: string) => async () => Response.json({ error: { code, message: "server message" } }, { status });
async function ui() {
  return await import("./src/main");
}

test("decision 1: agent Bearer 403 FORBIDDEN is forbidden on both posting endpoints, never unauthenticated", async () => {
  expect(await createPost(input, "", "key-123456", err(403, "FORBIDDEN"))).toEqual({ ok: false, kind: "forbidden" });
  expect(await fetchPostContext(input.projectId, err(403, "FORBIDDEN"))).toEqual({ ok: false, kind: "forbidden" });
  const composer = await Bun.file(new URL("./src/PostComposer.tsx", import.meta.url)).text();
  const branch = composer.slice(composer.indexOf('case "forbidden":'), composer.indexOf('case "csrf_rejected":'));
  expect(branch).toContain("onForbidden()");
  expect(branch).toContain('setErrorText(tr("没有发帖权限，草稿已保留。"))');
  expect(branch).not.toContain("onAuthFailure");
  for (const lang of ["en-US", "ja-JP"] as const) {
    expect(format(lang, "没有发帖权限，草稿已保留。")).not.toBe("没有发帖权限，草稿已保留。");
  }
  const main = await Bun.file(new URL("./src/main.tsx", import.meta.url)).text();
  expect(main).toContain("onPostForbidden={() => setReload((n) => n + 1)}");
  const load = main.slice(main.indexOf("const loadPostContext"), main.indexOf("useEffect(() => {", main.indexOf("const loadPostContext")));
  expect(load).toContain('res.kind === "forbidden"');
  expect(load).toContain("setReload");
});

test("decision 3: unmentioned discussion with targetSource none and empty mentions renders no directed recipients", async () => {
  const { WebPostBody, WebPostRecipients } = await ui();
  const f = fact();
  expect(isMentioningMe(f, "human-admin")).toBeNull();
  expect(isMentioningMe(f, null)).toBeNull();
  const html = renderToStaticMarkup(createElement(WebPostRecipients, { f }));
  expect(html).toContain("未定向 @ 成员");
  expect(html).not.toContain("默认管理员");
  expect(renderToStaticMarkup(createElement(WebPostBody, { f }))).toContain("第二行");
  const sent: any[] = [];
  const result = await createPost(input, "csrf", "key-123456", async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ created: true, post: f }, { status: 201 });
  });
  expect(sent[0].mentions).toEqual([]);
  expect("confirmation" in sent[0]).toBe(false);
  expect(result.ok && result.post.webPost).toEqual({ kind: "discussion", targetSource: "none", mentions: [] });
});

test("decision 3: only an approval without mentions displays default administrators", async () => {
  const { WebPostRecipients } = await ui();
  const admins = [{ id: "human-admin", kind: "human" as const, displayLabel: "SecondAdmin", delivery: "web" as const }];
  const approval = fact("approval", { kind: "approval", targetSource: "default_admins", mentions: admins });
  expect(renderToStaticMarkup(createElement(WebPostRecipients, { f: approval }))).toContain("默认管理员：SecondAdmin");
  expect(isMentioningMe(approval, "human-admin")).toBe("approval");
  const mentioned = fact("task", { kind: "task", targetSource: "mentions", mentions: [{ id: "worker-1", kind: "agent", displayLabel: "worker-1", delivery: "work" }] });
  const html = renderToStaticMarkup(createElement(WebPostRecipients, { f: mentioned }));
  expect(html).toContain("定向接收者：worker-1");
  expect(html).not.toContain("默认管理员");
  const inconsistent = fact("discussion", { kind: "discussion", targetSource: "none", mentions: admins });
  expect(isMentioningMe(inconsistent, "human-admin")).toBeNull();
  const none = renderToStaticMarkup(createElement(WebPostRecipients, { f: inconsistent }));
  expect(none).not.toContain("默认管理员");
});

test("decision 6: 201 and 200 responses preserve project, workflow, depth and original summary", async () => {
  for (const status of [201, 200]) {
    const f = fact();
    f.workflow = "wf-1";
    f.depth = 0;
    const result = await createPost(input, "csrf", "key-123456", async () => Response.json({ created: status === 201, post: f }, { status }));
    if (!result.ok) throw new Error("expected success");
    expect(result.created).toBe(status === 201);
    const { merged } = mergeLocalFacts([], [result.post]);
    expect(merged[0]).toMatchObject({ project: "alpha", workflow: "wf-1", depth: 0, summary: original });
    expect(mergeLocalFacts([f], merged).merged).toEqual([f]);
  }
  const text = await Bun.file(new URL("./src/types.ts", import.meta.url)).text();
  expect(text).toContain("project?: string;");
  expect(text).toContain("depth?: number;");
  expect(text).toContain("workflow: string;");
});

test("decision 6: logged-in and observer snapshots render original summary as literal plain text", async () => {
  const { WebPostBody, WebPostRecipients } = await ui();
  for (const summary of [original, '{"a":1}', '# 标题 [链接](https://example.com)', 'Goal G1 Task T1 DONE by worker-1. STATUS']) {
    const f = { ...fact(), summary };
    delete (f as Partial<Fact>).provenance;
    const html = renderToStaticMarkup(createElement(WebPostBody, { f }));
    const escaped = summary.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("'", "&#x27;").replaceAll('"', "&quot;");
    expect(html).toBe('<div class="body body-plain">' + escaped + "</div>");
    expect(isMentioningMe(f, null)).toBeNull();
    expect(renderToStaticMarkup(createElement(WebPostRecipients, { f }))).toContain("未定向 @ 成员");
  }
  const main = await Bun.file(new URL("./src/main.tsx", import.meta.url)).text();
  expect(main).toContain('className={f.webPost || f.provenance?.contentMode === "plain-text" ? "excerpt excerpt-plain" : "excerpt"}');
  const css = await Bun.file(new URL("./src/style.css", import.meta.url)).text();
  expect(css).toMatch(/\.excerpt-plain \{\s*white-space: pre-wrap;/);
});

test("decision 2: invalid project context and empty recipient lists do not create approval recipients", async () => {
  expect((await fetchPostContext("bad", err(400, "INVALID_POST"))).ok).toBe(false);
  expect(resolveApprovalRecipients([], [])).toEqual({ source: "default_admins", recipients: [] });
  expect(await createPost(input, "csrf", "key-123456", err(409, "AUTHOR_UNAVAILABLE"))).toEqual({ ok: false, kind: "author_unavailable" });
});

test("decisions 4, 5, 8, 9, 10: closed posting, validation, longest rate limit and audit rollback keep existing error classes", async () => {
  const cases: [number, string, string][] = [
    [403, "POSTING_DISABLED", "posting_disabled"],
    [400, "AUTHOR_NOT_ALLOWED", "author_not_allowed"],
    [400, "INVALID_POST", "invalid_post"],
    [400, "INVALID_MENTION", "invalid_mention"],
    [503, "BOARD_UNAVAILABLE", "board_unavailable"],
  ];
  for (const [status, code, kind] of cases) {
    expect<unknown>(await createPost(input, "csrf", "key-123456", err(status, code))).toEqual({ ok: false, kind });
  }
  const limited = await createPost(input, "csrf", "key-123456", async () =>
    Response.json({ error: { code: "RATE_LIMITED", message: "" }, retryAfterSeconds: 3600 }, { status: 429, headers: { "Retry-After": "3600" } }));
  expect(limited).toEqual({ ok: false, kind: "rate_limited", retryAfterSeconds: 3600 });
});

test("decision 11: confirmation is sent only for approval requests", async () => {
  for (const kind of ["discussion", "task", "approval"] as const) {
    let sent: any;
    const confirmation = { confirmed: true as const, recipients: ["worker-1"] };
    await createPost({ ...input, kind, mentions: ["worker-1"], confirmation }, "csrf", "key-123456", async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return Response.json({ created: true, post: fact(kind) }, { status: 201 });
    });
    expect("confirmation" in sent).toBe(kind === "approval");
  }
});

test("decision 8: disabled context renders the read-only composer notice", () => {
  const noop = () => {};
  const html = renderToStaticMarkup(createElement(PostComposer, {
    projectId: input.projectId,
    me: { memberId: "human-a", csrfToken: "csrf" } as any,
    contextResult: { ok: true, context: {
      projectId: input.projectId, canPost: false, unavailableReason: "POSTING_DISABLED", allowedKinds: [],
      limits: { maxContentLength: 2000, maxMentions: 5, maxApprovalMentions: 3 },
      defaultApprovalRecipients: [], members: [],
    } },
    draft: emptyDraft(), onDraftChange: noop,
    onRefreshContext: async () => ({ ok: false as const, kind: "unsupported" as const }),
    onPosted: noop, onAuthFailure: noop, onForbidden: noop, onCsrfRejected: async () => {},
  }));
  expect(html).toContain("当前已关闭网页发帖，页面为只读模式。");
  expect(html).not.toContain("<textarea");
});
