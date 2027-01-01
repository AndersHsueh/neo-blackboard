import { describe, expect, test } from "bun:test";
import {
  boardView,
  classifyBoardResponse,
  classifyResponse,
  createProject,
  fetchMe,
  showReadOnly,
  type Me,
} from "./src/api";
import { format } from "./src/i18n";
import { messages } from "./src/messages";

const me: Me = {
  memberId: "m1",
  displayName: "Member",
  email: null,
  avatarUrl: "/avatar.png",
  kind: "human",
  role: "member",
  isAdmin: false,
  projects: [],
  csrfToken: "csrf-test",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("409 PROJECT_NUMBER_CONFLICT reads existing only from the top level", async () => {
  const input = { topic: "新主题", projectNumber: "P0001" };
  const top = await createProject(input, "csrf-test", async () =>
    json(409, {
      error: { code: "PROJECT_NUMBER_CONFLICT", message: "冲突" },
      existing: { projectNumber: "P0001", topic: "已有主题" },
    }),
  );
  expect(top).toEqual({
    ok: false,
    kind: "conflict",
    existing: { projectNumber: "P0001", topic: "已有主题" },
  });
  const nested = await createProject(input, "csrf-test", async () =>
    json(409, {
      error: {
        code: "PROJECT_NUMBER_CONFLICT",
        message: "冲突",
        existing: { projectNumber: "P0001", topic: "已有主题" },
      },
    }),
  );
  expect(nested).toEqual({ ok: false, kind: "conflict", existing: null });
});

describe("board empty, loading and forbidden states", () => {
  test("initial state is loading", () => {
    expect(boardView(undefined, [], false, false)).toBe("loading");
    expect(boardView(undefined, [], false, true)).toBe("loading");
  });

  test("200 with {sources: [], data: null} is the no-project empty state, not loading", () => {
    const res = { sources: [], data: null };
    expect(boardView(res.data, res.sources, false, false)).toBe("empty");
  });

  test("legacy server keeps the previous missing-board state", () => {
    expect(boardView(null, [], false, true)).toBe("missing");
  });

  test("board data is ready", () => {
    expect(boardView({ id: "p1" }, [{ id: "p1", project: "p1", label: "p1" }], false, false)).toBe("ready");
  });

  test("403 FORBIDDEN on the board is a separate failure", () => {
    const body = { error: { code: "FORBIDDEN", message: "无权访问" } };
    expect(classifyBoardResponse(403, body)).toEqual({ kind: "forbidden" });
    expect(boardView(undefined, [], true, false)).toBe("forbidden");
    expect(boardView(null, [], true, false)).toBe("forbidden");
    expect(classifyResponse(403, { error: { code: "MEMBER_DISABLED" } })).toEqual({ kind: "disabled" });
    expect(classifyBoardResponse(403, { error: { code: "MEMBER_DISABLED" } })).toEqual({ kind: "disabled" });
    expect(classifyBoardResponse(403, null)).toEqual({ kind: "disconnected" });
    expect(classifyBoardResponse(500, body)).toEqual({ kind: "disconnected" });
    expect(classifyBoardResponse(401, body)).toEqual({ kind: "disconnected" });
    expect(classifyBoardResponse(401, { error: { code: "UNAUTHENTICATED" }, loginUrl: "/auth/login" })).toEqual({
      kind: "unauthenticated",
      loginUrl: "/auth/login",
    });
  });

  test("empty and read-only copy is translated", () => {
    expect(format("zh-CN", "你还没有被授权任何项目，请联系管理员")).toBe("你还没有被授权任何项目，请联系管理员");
    expect(format("en-US", "你还没有被授权任何项目，请联系管理员")).toBe(
      "You haven't been granted access to any projects yet. Please contact an administrator.",
    );
    expect(messages["你还没有被授权任何项目，请联系管理员"][1].length).toBeGreaterThan(0);
    expect(format("zh-CN", "只读")).toBe("只读");
    expect(format("en-US", "只读")).toBe("Read only");
    expect(format("ja-JP", "只读")).toBe("閲覧専用");
    expect(Object.hasOwn(messages, "本地只读")).toBe(false);
  });
});

describe("sidebar read-only label", () => {
  test("not shown before /api/me responds", () => {
    expect(showReadOnly(undefined)).toBe(false);
  });
  test("/api/me 200 does not show read-only", async () => {
    const res = await fetchMe(async () => json(200, me));
    expect(res).toEqual({ ok: true, me });
    expect(showReadOnly(res)).toBe(false);
  });
  test("/api/me 404 shows read-only", async () => {
    const res = await fetchMe(async () => new Response(null, { status: 404 }));
    expect(showReadOnly(res)).toBe(true);
  });
  test("/api/me 401 does not show read-only", async () => {
    const res = await fetchMe(async () =>
      json(401, { error: { code: "UNAUTHENTICATED", message: "请重新登录" }, loginUrl: "/auth/login" }),
    );
    expect(res).toEqual({ ok: false, failure: { kind: "unauthenticated", loginUrl: "/auth/login" } });
    expect(showReadOnly(res)).toBe(false);
    expect(showReadOnly(await fetchMe(async () => new Response("<html>401</html>", { status: 401 })))).toBe(false);
  });
  test("/api/me network error does not show read-only", async () => {
    const res = await fetchMe(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(res).toEqual({ ok: false, failure: { kind: "disconnected" } });
    expect(showReadOnly(res)).toBe(false);
  });
  test("/api/me 5xx and disabled do not show read-only", async () => {
    expect(showReadOnly(await fetchMe(async () => json(500, {})))).toBe(false);
    expect(showReadOnly(await fetchMe(async () => json(503, {})))).toBe(false);
    expect(
      showReadOnly(await fetchMe(async () => json(403, { error: { code: "MEMBER_DISABLED", message: "停用" } }))),
    ).toBe(false);
  });
});
