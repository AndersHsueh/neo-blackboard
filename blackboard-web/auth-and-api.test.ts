import { describe, expect, test } from "bun:test";
import {
  agentLabel,
  classifyFetchError,
  classifyResponse,
  createProject,
  fetchMe,
  logout,
  patchDisplayName,
  type Me,
} from "./src/api";
import { resolveRoute } from "./src/route";

const sampleMe: Me = {
  memberId: "m-anders",
  displayName: "Anders Hsueh",
  email: "anders@example.com",
  avatarUrl: "/avatars/anders.png",
  kind: "human",
  role: "admin",
  isAdmin: true,
  projects: [{ id: "p1", label: "P0001 · 采购" }],
  csrfToken: "csrf-abc-123",
};

function jsonRes(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("classifyResponse & classifyFetchError", () => {
  test("401 with error.code === UNAUTHENTICATED is unauthenticated with loginUrl", () => {
    expect(
      classifyResponse(401, {
        error: { code: "UNAUTHENTICATED", message: "请重新登录" },
        loginUrl: "/auth/login?next=%2F",
      }),
    ).toEqual({ kind: "unauthenticated", loginUrl: "/auth/login?next=%2F" });
  });

  test("401 UNAUTHENTICATED without loginUrl falls back to /auth/login", () => {
    expect(classifyResponse(401, { error: { code: "UNAUTHENTICATED", message: "请重新登录" } })).toEqual({
      kind: "unauthenticated",
      loginUrl: "/auth/login",
    });
  });

  test("HTML 401 (null/non-JSON body) is disconnected, not unauthenticated", () => {
    expect(classifyResponse(401, null)).toEqual({ kind: "disconnected" });
    expect(classifyResponse(401, "<html>401 Authorization Required</html>")).toEqual({
      kind: "disconnected",
    });
  });

  test("JSON 401 with another error code is disconnected", () => {
    expect(classifyResponse(401, { error: { code: "OTHER_ERROR", message: "nope" } })).toEqual({
      kind: "disconnected",
    });
    expect(classifyResponse(401, {})).toEqual({ kind: "disconnected" });
  });

  test("403 with MEMBER_DISABLED is disabled", () => {
    expect(classifyResponse(403, { error: { code: "MEMBER_DISABLED", message: "账号已停用" } })).toEqual({
      kind: "disabled",
    });
  });

  test("403 with other codes and 5xx are disconnected", () => {
    expect(classifyResponse(403, { error: { code: "FORBIDDEN", message: "denied" } })).toEqual({
      kind: "disconnected",
    });
    expect(classifyResponse(500, { error: { code: "INTERNAL", message: "err" } })).toEqual({
      kind: "disconnected",
    });
    expect(classifyResponse(502, null)).toEqual({ kind: "disconnected" });
  });

  test("network / timeout errors are disconnected", () => {
    expect(classifyFetchError(new TypeError("Failed to fetch"))).toEqual({ kind: "disconnected" });
    expect(classifyFetchError(new DOMException("Aborted", "AbortError"))).toEqual({
      kind: "disconnected",
    });
  });
});

describe("resolveRoute", () => {
  test("maps /settings and /settings/ to settings, everything else to board", () => {
    expect(resolveRoute("/")).toBe("board");
    expect(resolveRoute("/settings")).toBe("settings");
    expect(resolveRoute("/settings/")).toBe("settings");
    expect(resolveRoute("/unknown")).toBe("board");
    expect(resolveRoute("/settings/avatar")).toBe("board");
  });
});

describe("agentLabel", () => {
  test("uses displayLabel when provided without appending any suffix", () => {
    expect(
      agentLabel({
        name: "Steve",
        origin: "external",
        kind: "external",
        capabilityLabels: ["采购"],
        displayLabel: "Steve (ext) · 采购",
      }),
    ).toBe("Steve (ext) · 采购");
    expect(
      agentLabel({
        name: "Anders Hsueh",
        kind: "human",
        displayLabel: "Anders Hsueh (人类)",
      }),
    ).toBe("Anders Hsueh (人类)");
  });

  test("falls back to raw name when displayLabel is absent and never appends (ext) or (人类)", () => {
    expect(
      agentLabel({
        name: "Steve",
        origin: "external",
        capabilityLabels: ["采购"],
      }),
    ).toBe("Steve");
    expect(
      agentLabel({
        name: "Anders Hsueh",
        kind: "human",
      }),
    ).toBe("Anders Hsueh");
  });
});

describe("API client requests", () => {
  test("fetchMe returns ok on 200 and classifies 401/403/HTML 401", async () => {
    const ok = await fetchMe(async () => jsonRes(200, sampleMe));
    expect(ok).toEqual({ ok: true, me: sampleMe });

    const unauth = await fetchMe(async () =>
      jsonRes(401, { error: { code: "UNAUTHENTICATED", message: "请重新登录" }, loginUrl: "/auth/login" }),
    );
    expect(unauth).toEqual({ ok: false, failure: { kind: "unauthenticated", loginUrl: "/auth/login" } });

    const html401 = await fetchMe(
      async () =>
        new Response("<html><body>401 Authorization Required</body></html>", {
          status: 401,
          headers: { "content-type": "text/html" },
        }),
    );
    expect(html401).toEqual({ ok: false, failure: { kind: "disconnected" } });

    const disabled = await fetchMe(async () =>
      jsonRes(403, { error: { code: "MEMBER_DISABLED", message: "账号已停用" } }),
    );
    expect(disabled).toEqual({ ok: false, failure: { kind: "disabled" } });
  });

  test("patchDisplayName sends PATCH /api/me with CSRF token and handles all codes", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const updated: Me = { ...sampleMe, displayName: "Anders" };
    const res = await patchDisplayName("Anders", "tok-1", async (input, init) => {
      seenUrl = String(input);
      seenInit = init;
      return jsonRes(200, updated);
    });
    expect(seenUrl).toBe("/api/me");
    expect(seenInit?.method).toBe("PATCH");
    expect(seenInit?.credentials).toBe("same-origin");
    expect((seenInit?.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-1");
    expect(JSON.parse(String(seenInit?.body))).toEqual({ displayName: "Anders" });
    expect(res).toEqual({ ok: true, me: updated });

    expect(
      await patchDisplayName("bad (ext)", "tok-1", async () =>
        jsonRes(400, { error: { code: "INVALID_DISPLAY_NAME", message: "含保留后缀" } }),
      ),
    ).toEqual({ ok: false, kind: "invalid_display_name" });

    expect(
      await patchDisplayName("Anders", "bad", async () =>
        jsonRes(403, { error: { code: "CSRF_REJECTED", message: "csrf" } }),
      ),
    ).toEqual({ ok: false, kind: "csrf_rejected" });

    expect(
      await patchDisplayName("Anders", "tok-1", async () =>
        jsonRes(401, { error: { code: "UNAUTHENTICATED", message: "unauth" }, loginUrl: "/auth/login" }),
      ),
    ).toEqual({ ok: false, kind: "unauthenticated", loginUrl: "/auth/login" });

    expect(
      await patchDisplayName("Anders", "tok-1", async () =>
        jsonRes(403, { error: { code: "MEMBER_DISABLED", message: "disabled" } }),
      ),
    ).toEqual({ ok: false, kind: "disabled" });
  });

  test("createProject sends POST /api/projects with CSRF token and handles 201/200/409/400/403/401", async () => {
    let seenInit: RequestInit | undefined;
    const project = {
      id: "p-0001",
      projectNumber: "P0001",
      topic: "核电巡检",
      createdAt: 1700000000000,
      createdBy: "m-anders",
    };

    const created = await createProject({ topic: "核电巡检", projectNumber: "P0001" }, "tok-2", async (_, init) => {
      seenInit = init;
      return jsonRes(201, { project, created: true });
    });
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.credentials).toBe("same-origin");
    expect((seenInit?.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-2");
    expect(JSON.parse(String(seenInit?.body))).toEqual({ topic: "核电巡检", projectNumber: "P0001" });
    expect(created).toEqual({ ok: true, created: true, project });

    const duplicate = await createProject({ topic: "核电巡检", projectNumber: "P0001" }, "tok-2", async () =>
      jsonRes(200, { project, created: false }),
    );
    expect(duplicate).toEqual({ ok: true, created: false, project });

    const conflict = await createProject({ topic: "另一项目", projectNumber: "P0001" }, "tok-2", async () =>
      jsonRes(409, {
        error: { code: "PROJECT_NUMBER_CONFLICT", message: "编号冲突" },
        existing: { projectNumber: "P0001", topic: "核电巡检" },
      }),
    );
    expect(conflict).toEqual({
      ok: false,
      kind: "conflict",
      existing: { projectNumber: "P0001", topic: "核电巡检" },
    });

    const invalid = await createProject({ topic: "", projectNumber: "bad" }, "tok-2", async () =>
      jsonRes(400, { error: { code: "INVALID_PROJECT", message: "项目编号需为 P 加 4 位数字" } }),
    );
    expect(invalid).toEqual({
      ok: false,
      kind: "invalid_project",
      message: "项目编号需为 P 加 4 位数字",
    });

    const forbidden = await createProject({ topic: "核电巡检", projectNumber: "P0002" }, "tok-2", async () =>
      jsonRes(403, { error: { code: "FORBIDDEN", message: "无权限" } }),
    );
    expect(forbidden).toEqual({ ok: false, kind: "forbidden" });

    const csrf = await createProject({ topic: "核电巡检", projectNumber: "P0002" }, "bad", async () =>
      jsonRes(403, { error: { code: "CSRF_REJECTED", message: "csrf" } }),
    );
    expect(csrf).toEqual({ ok: false, kind: "csrf_rejected" });
  });

  test("logout sends POST /auth/logout with CSRF token and same-origin credentials", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const res = await logout("tok-3", async (input, init) => {
      seenUrl = String(input);
      seenInit = init;
      return new Response(null, { status: 204 });
    });
    expect(seenUrl).toBe("/auth/logout");
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.credentials).toBe("same-origin");
    expect((seenInit?.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-3");
    expect(res).toEqual({ ok: true, redirectTo: "/auth/login" });
  });
});
