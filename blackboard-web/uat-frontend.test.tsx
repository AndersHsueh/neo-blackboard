import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

// Minimal browser globals for module-load language detection.
const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
};
const fakeDoc = { documentElement: { lang: "zh-CN" }, title: "", getElementById: () => null };
(globalThis as any).document = fakeDoc;

test("lang: default html lang is zh-CN when no preference is stored", async () => {
  const i18n = await import("./src/i18n");
  expect(i18n.DEFAULT_LOCALE).toBe("zh-CN");
  expect(i18n.locale).toBe("zh-CN");
  expect(fakeDoc.documentElement.lang).toBe("zh-CN");
  // Another test file may have loaded the module before this fake document existed;
  // re-apply the current locale, then check what the page shows by default.
  i18n.changeLanguage(i18n.locale);
  expect(fakeDoc.title).toBe("Blackboard · 协作观察台");
  expect(i18n.htmlLang("zh-CN")).toBe("zh-CN");
  expect(i18n.htmlLang("en-US")).toBe("en");
});

test("lang: switching to English sets en, switching back to Chinese sets zh-CN, Japanese sets ja-JP", async () => {
  const i18n = await import("./src/i18n");
  i18n.changeLanguage("en-US");
  expect(fakeDoc.documentElement.lang).toBe("en");
  expect(fakeDoc.title).toBe("Blackboard · Collaboration dashboard");
  expect(store.get("blackboard.locale")).toBe("en-US");
  i18n.changeLanguage("zh-CN");
  expect(fakeDoc.documentElement.lang).toBe("zh-CN");
  i18n.changeLanguage("ja-JP");
  expect(fakeDoc.documentElement.lang).toBe("ja-JP");
  i18n.changeLanguage("zh-CN");
  expect(fakeDoc.documentElement.lang).toBe("zh-CN");
});

test("lang: a stored English preference is applied on load", async () => {
  store.set("blackboard.locale", "en-US");
  fakeDoc.documentElement.lang = "zh-CN";
  const i18n = await import("./src/i18n?stored-en");
  expect(i18n.locale).toBe("en-US");
  expect(fakeDoc.documentElement.lang).toBe("en");
  store.delete("blackboard.locale");
});

const me = (role: "admin" | "member") => ({
  memberId: "human-1",
  displayName: "Anders 老板",
  email: null,
  avatarUrl: "/api/me-avatar.png",
  kind: "human" as const,
  role,
  isAdmin: role === "admin",
  projects: [],
  csrfToken: "c",
});

test("header: signed-in human sees the + 新项目 button and user area (desktop and 390px share the same markup; CSS hides neither)", async () => {
  const { HeaderUserArea } = await import("./src/main");
  const html = renderToStaticMarkup(createElement(HeaderUserArea, { me: me("member"), onOpenNewProject: () => {} }));
  expect(html).toContain("header-new-project-btn");
  expect(html).toContain("新项目");
  expect(html).toContain("header-user");
  const css = await Bun.file(new URL("./src/style.css", import.meta.url)).text();
  // no rule hides the header button at any width
  const rules = css.match(/[^{}]*\.header-new-project-btn[^{}]*\{[^}]*\}/g) ?? [];
  expect(rules.length).toBeGreaterThan(0);
  for (const r of rules) expect(r).not.toMatch(/display:\s*none|visibility:\s*hidden/);
  const main = await Bun.file(new URL("./src/main.tsx", import.meta.url)).text();
  expect(main).toContain("<HeaderUserArea me={me} onOpenNewProject={onOpenNewProject} />");
  // sidebar entry kept
  expect(main).toContain('className="new-project-btn"');
});

test("header: signed-out or observer mode (me = null) shows no + 新项目 button", async () => {
  const { HeaderUserArea } = await import("./src/main");
  const html = renderToStaticMarkup(createElement(HeaderUserArea, { me: null, onOpenNewProject: () => {} }));
  expect(html).toBe("");
});

test("admin badge: admin sees 管理员 in the header user area and user card, member does not", async () => {
  const { HeaderUserArea } = await import("./src/main");
  const { UserMenu } = await import("./src/UserMenu");
  const noop = () => {};
  const adminHeader = renderToStaticMarkup(createElement(HeaderUserArea, { me: me("admin"), onOpenNewProject: noop }));
  const memberHeader = renderToStaticMarkup(createElement(HeaderUserArea, { me: me("member"), onOpenNewProject: noop }));
  expect(adminHeader).toContain('<span class="admin-badge">管理员</span>');
  expect(memberHeader).not.toContain("admin-badge");
  const card = (role: "admin" | "member") =>
    renderToStaticMarkup(
      createElement(UserMenu, { me: me(role), onSettings: noop, onLogout: noop, logoutBusy: false, logoutError: "" }),
    );
  expect(card("admin")).toContain('<span class="admin-badge">管理员</span>');
  expect(card("member")).not.toContain("admin-badge");
});

test("member avatars: human with avatarUrl renders the identity image, others keep the default icon", async () => {
  const { MemberAvatar } = await import("./src/Art");
  const withUrl = renderToStaticMarkup(
    createElement(MemberAvatar, { index: 1, src: "/api/members/human-1/avatar?v=5" }),
  );
  expect(withUrl).toContain("<img");
  expect(withUrl).toContain('src="/api/members/human-1/avatar?v=5"');
  const noUrl = renderToStaticMarkup(createElement(MemberAvatar, { index: 1 }));
  expect(noUrl).toContain("<svg");
  expect(noUrl).not.toContain("<img");
  const main = await Bun.file(new URL("./src/main.tsx", import.meta.url)).text();
  // latest entries (feed), member contribution and member list all go through avatar()
  expect(main.match(/\{avatar\((f\.author|a\.agent)\)\}/g)?.length).toBe(3);
  expect(main).toContain('src={found?.kind === "human" ? found.avatarUrl : undefined}');
});

test("new project dialog: 409 conflict shows the existing project number and topic", async () => {
  const { createProject } = await import("./src/api");
  const result = await createProject({ topic: "别的主题", projectNumber: "P0001" }, "csrf", async () =>
    Response.json(
      {
        error: { code: "PROJECT_NUMBER_CONFLICT", message: "项目编号已被其他项目使用" },
        existing: { projectNumber: "P0001", topic: "闲鱼倒卖" },
      },
      { status: 409 },
    ),
  );
  expect(result).toEqual({ ok: false, kind: "conflict", existing: { projectNumber: "P0001", topic: "闲鱼倒卖" } });
  const { format } = await import("./src/i18n");
  expect(format("zh-CN", "已有项目：{0} · {1}", "P0001", "闲鱼倒卖")).toBe("已有项目：P0001 · 闲鱼倒卖");
  const dialog = await Bun.file(new URL("./src/NewProjectDialog.tsx", import.meta.url)).text();
  expect(dialog).toContain('feedback.kind === "conflict"');
  expect(dialog).toContain('tr("已有项目：{0} · {1}", feedback.existing.projectNumber, feedback.existing.topic)');
});
