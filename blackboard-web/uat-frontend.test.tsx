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
  expect(adminHeader).toContain('<span class="admin-badge-text">管理员</span>');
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

test("header: at 390px, zh-CN, en-US and ja-JP show a compact accessible admin badge, a single-line title and the new-project button", async () => {
  const { HeaderUserArea } = await import("./src/main");
  const i18n = await import("./src/i18n");
  const previous = i18n.locale;
  try {
    const cases = [
      ["zh-CN", "管理员", "新项目"],
      ["en-US", "Administrator", "New project"],
      ["ja-JP", "管理者", "新規プロジェクト"],
    ] as const;
    for (const [language, adminLabel, newProject] of cases) {
      i18n.changeLanguage(language);
      const html = renderToStaticMarkup(
        createElement(HeaderUserArea, { me: me("admin"), onOpenNewProject: () => {} }),
      );
      expect(html).toContain(
        '<span class="admin-badge header-admin-badge" title="' + adminLabel + '" aria-label="' + adminLabel + '" role="img">',
      );
      expect(html).toContain('<span class="admin-badge-text">' + adminLabel + "</span>");
      expect(html).toMatch(/<svg[^>]*class="[^"]*admin-badge-icon[^"]*"[^>]*aria-hidden="true"|<svg[^>]*aria-hidden="true"[^>]*class="[^"]*admin-badge-icon/);
      expect(html).toContain('<span>' + newProject + "</span>");
      const member = renderToStaticMarkup(
        createElement(HeaderUserArea, { me: me("member"), onOpenNewProject: () => {} }),
      );
      expect(member).not.toContain("header-admin-badge");
      expect(member).toContain("header-new-project-btn");
    }
  } finally {
    i18n.changeLanguage(previous);
  }

  const css = await Bun.file(new URL("./src/style.css", import.meta.url)).text();
  const mobile = css.slice(css.indexOf("/* #34:"));
  expect(mobile).toContain("@media (max-width: 730px)");
  const rule = (selector: string) => {
    const idx = mobile.indexOf("  " + selector + " {");
    expect(idx).toBeGreaterThan(-1);
    return mobile.slice(idx, mobile.indexOf("}", idx) + 1);
  };
  expect(rule(".wrap > header:has(.header-new-project-btn)")).toContain("flex-wrap: wrap");
  expect(rule(".wrap > header:has(.header-new-project-btn) > .tools")).toContain("flex: 1 0 100%");
  const title = rule(".wrap > header > h1");
  expect(title).toContain("white-space: nowrap");
  expect(title).toContain("text-overflow: ellipsis");
  expect(mobile).toMatch(/@media[\s\S]*\.header-admin-badge \.admin-badge-text \{\s*display: none;/);
  expect(mobile).toMatch(/@media[\s\S]*\.header-admin-badge \.admin-badge-icon \{\s*display: block;/);
  // Desktop keeps the full text and hides the icon.
  expect(mobile.slice(0, mobile.indexOf("@media"))).toMatch(/\.header-admin-badge \.admin-badge-icon \{\s*display: none;/);
  expect(mobile).not.toMatch(/\.header-new-project-btn[^{]*\{[^}]*(display:\s*none|visibility:\s*hidden)/);
});
