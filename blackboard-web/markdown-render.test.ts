import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { changeLanguage } from "./src/i18n";
import type { Fact } from "./src/types";

const ORIGIN = "http://board.test";

function fact(summary: string, extra: Partial<Fact> = {}): Fact {
  return {
    id: "p1",
    topic: "room",
    type: "note",
    summary,
    author: "worker-1",
    workflow: "",
    parents: [],
    version: 1,
    createdAt: 1,
    routed: 0,
    ...extra,
  };
}

const human = (summary: string, kind: "discussion" | "task" | "approval" = "discussion") =>
  fact(summary, {
    author: "human-a",
    provenance: { source: "web-human", contentMode: "plain-text", neutralized: true },
    webPost: { kind, targetSource: "none", mentions: [] },
  });

async function render(f: Fact) {
  const { PostBody } = await import("./src/markdown");
  return renderToStaticMarkup(createElement(PostBody, { f, origin: ORIGIN }));
}

function norm(html: string) {
  return html
    .replace(/<\/?(div)[^>]*>/g, "")
    .replace(/\/>/g, ">")
    .replace(/<br>\n/g, "<br>")
    .replace(/>\s+</g, "><")
    .trim();
}

afterEach(() => changeLanguage("zh-CN"));

test("AC-PR-01 human, agent and system posts all render Markdown in the shared body", async () => {
  const md = "# 标题\n\n**加粗**\n\n- 一项\n\n> 引用";
  const samples = [
    human(md),
    human(md, "task"),
    human(md, "approval"),
    fact(md),
    fact(md, { author: "system", provenance: { source: "system", contentMode: "markdown", neutralized: false } }),
  ];
  for (const f of samples) {
    const html = await render(f);
    expect(html).toContain("<h1>标题</h1>");
    expect(html).toContain("<strong>加粗</strong>");
    expect(html).toContain("<li>一项</li>");
    expect(html).toContain("<blockquote>");
    expect(html).not.toContain("body-plain");
  }
  const { Body } = await import("./src/main");
  const board = renderToStaticMarkup(createElement(Body, { f: human(md) }));
  expect(board).toContain("<h1>标题</h1>");
});

test("AC-PR-02 YAML front matter follows CommonMark/GFM, single newlines break, tasks stay read-only", async () => {
  const yaml1 = await render(fact("---\ntitle: 完工汇报\n---\n\n正文\n"));
  expect(norm(yaml1)).toBe("<hr><h2>title: 完工汇报</h2><p>正文</p>");
  const yaml2 = await render(human("---\ntitle: 完工汇报\n...\n"));
  expect(norm(yaml2)).toBe("<hr><p>title: 完工汇报<br>...</p>");
  const breaks = await render(fact("第一行\n第二行"));
  expect(norm(breaks)).toBe("<p>第一行<br>第二行</p>");
  const task = await render(fact("- [x] 完成\n- [ ] 未完成"));
  expect(task).toContain('type="checkbox"');
  expect(task).toContain("disabled");
});

test("AC-PR-02 legal JSON is a formatted code block for people and agents; invalid JSON stays Markdown", async () => {
  const obj = await render(fact('{"a":1}'));
  expect(obj).toContain("<pre>");
  expect(obj).toContain('&quot;a&quot;: 1');
  expect(await render(human('{"a":1}'))).toContain("<pre>");
  expect(await render(fact("[1,2]"))).toContain("<pre>");
  const bad = await render(fact("{不是 json"));
  expect(bad).not.toContain("<pre>");
  expect(bad).toContain("不是 json");
});

test("AC-PR-02 F-02 sample matches the expected DOM", async () => {
  const fence = "```";
  const src = [
    "## 结果",
    "",
    "**完成**，见 [文档](https://example.com/doc)。",
    "",
    "- 第一项",
    "- 第二项",
    "",
    "| 项目 | 数量 |",
    "| --- | --- |",
    "| 甲 | 2 |",
    "",
    fence,
    "  code",
    fence,
    "",
    "第一行",
    "第二行",
    "",
    "![外部图](http://img.test/a.png)",
    "",
  ].join("\n");
  const html = norm(await render(fact(src)));
  expect(html).toContain("<h2>结果</h2>");
  expect(html).toContain('<a href="https://example.com/doc" target="_blank" rel="noopener noreferrer">文档</a>');
  expect(html).toContain("<p>第一行<br>第二行</p>");
  expect(html).toContain("[图片未加载：外部图]");
  expect(html).toContain('<a href="http://img.test/a.png" target="_blank" rel="noopener noreferrer">http://img.test/a.png</a>');
  expect(html).not.toContain("<img");
  expect(html).not.toContain("preload");
});

test("AC-PR-17 raw HTML is visible text and creates no elements or handlers", async () => {
  const samples = [
    "前文 <b>加粗文字</b> 后文",
    "<script>window.__xss=1</script>",
    '<img src=x onerror="window.__xss=1">',
    '<svg onload="window.__xss=1"></svg>',
    '<iframe src="https://example.invalid"></iframe>',
    '<object data="x"></object>',
    '<embed src="x">',
    "<style>body{display:none}</style>",
    '<form action="x"><input></form>',
    "<div>\n\n**粗**\n\n</div>",
  ];
  for (const src of samples) {
    for (const f of [fact(src), human(src)]) {
      const html = await render(f);
      expect(html).not.toMatch(/<(script|iframe|object|embed|style|form|input|svg|b|img)\b/i);
      expect(html).not.toMatch(/<[a-z][^>]*\son\w+=/i);
      expect(html).toContain("&lt;");
    }
  }
  const inline = await render(fact("前文 <b>加粗文字</b> 后文"));
  expect(inline).toContain("&lt;b&gt;加粗文字&lt;/b&gt;");
  const fence = "```";
  const code = await render(fact("`" + "<iframe src=x></iframe>" + "`" + "\n\n" + fence + "\n<script>x</script>\n" + fence));
  expect(code).toContain("&lt;iframe src=x&gt;&lt;/iframe&gt;");
  expect(code).toContain("&lt;script&gt;x&lt;/script&gt;");
  expect(code).not.toContain("<iframe");
  expect(code).not.toContain("<script");
});

/** 链接白名单断言集中在这里。依据 PRD r3.4。 */
const LINK_WHITELIST_CASES: { src: string; clickable: boolean; inPage?: boolean; note: string }[] = [
  { src: "[点我](https://example.com/a)", clickable: true, note: "https" },
  { src: "[点我](http://example.com/a)", clickable: true, note: "http" },
  { src: "[点我](mailto:a@b.c)", clickable: true, note: "mailto" },
  { src: "[点我](../x)", clickable: true, note: "相对路径 ../x" },
  { src: "[点我](#anchor)", clickable: true, inPage: true, note: "#anchor 当前页跳转" },
  { src: "[点我](/relative)", clickable: true, note: "站内绝对路径" },
  { src: "[点我](//example.com)", clickable: false, note: "协议相对地址" },
  { src: "[点我](/\\example.com)", clickable: false, note: "反斜杠形式的协议相对地址，Markdown 编码后仍拒绝" },
  { src: "[点我](javascript:window.__xss=1)", clickable: false, note: "javascript" },
  { src: "[点我](JaVaScRiPt:window.__xss=1)", clickable: false, note: "大小写混写 JaVaScRiPt" },
  { src: "[点我](&#106;avascript:window.__xss=1)", clickable: false, note: "实体编码 javascript" },
  { src: "[点我]( javascript:window.__xss=1)", clickable: false, note: "协议前空白" },
  { src: "[点我](\u0001javascript:window.__xss=1)", clickable: false, note: "协议前控制字符" },
  { src: "[点我](data:text/html,<b>x</b>)", clickable: false, note: "data" },
  { src: "[点我](vbscript:msgbox(1))", clickable: false, note: "vbscript" },
  { src: "[点我](file:///tmp/a)", clickable: false, note: "file" },
  { src: "[点我][r]\n\n[r]: javascript:window.__xss=1", clickable: false, note: "引用式 javascript" },
];

test("AC-PR-18 link protocol whitelist is enforced in one table", async () => {
  const { allowedLink } = await import("./src/markdown");
  for (const c of LINK_WHITELIST_CASES) {
    const html = await render(fact(c.src));
    expect(html).toContain("点我");
    const anchors = html.match(/<a\b[^>]*>/g) ?? [];
    if (c.clickable) {
      expect(anchors.length).toBeGreaterThan(0);
      for (const a of anchors) {
        if (c.inPage) {
          expect(a).not.toContain("target=");
        } else {
          expect(a).toContain('target="_blank"');
          expect(a).toContain('rel="noopener noreferrer"');
        }
      }
    } else {
      expect(anchors.length).toBe(0);
      expect(html).not.toMatch(/href="(?:javascript|vbscript|data):/i);
    }
  }
  // Direct checks on the resolver, including destinations Markdown may rewrite before render.
  expect(allowedLink("//example.com", ORIGIN + "/")).toBeNull();
  expect(allowedLink("//board.test/settings", ORIGIN + "/")).toBe("//board.test/settings");
  const sameProto = await render(fact("[协议相对本站](//board.test/settings)"));
  expect(sameProto).toContain('href="//board.test/settings"');
  expect(sameProto).toContain('target="_blank"');
  expect(sameProto).toContain('rel="noopener noreferrer"');
  expect(allowedLink("/\\example.com", ORIGIN + "/")).toBeNull();
  const encoded = await render(fact("[点我](/\\example.com)"));
  expect(encoded).not.toContain("<a ");
  const cn = await render(fact("[本站页面](/settings) [相邻页面](./help) [上级页面](../wiki) [发邮件](mailto:team@example.com)"));
  for (const href of ["/settings", "./help", "../wiki", "mailto:team@example.com"]) {
    expect(cn).toContain('href="' + href + '"');
  }
  const rejected = await render(fact("[外](//外部主机/page) [斜](/\\外部主机/page)"));
  expect(rejected).not.toContain("<a ");

  expect(allowedLink("../x", ORIGIN + "/")).toBe("../x");
  expect(allowedLink("#anchor", ORIGIN + "/board")).toBe("#anchor");
  expect(allowedLink("JaVaScRiPt:window.__xss=1", ORIGIN + "/")).toBeNull();
  expect(allowedLink(" javascript:window.__xss=1", ORIGIN + "/")).toBeNull();
  expect(allowedLink("\u0001javascript:window.__xss=1", ORIGIN + "/")).toBeNull();
  expect(allowedLink("mailto:a@b.c", ORIGIN + "/")).toBe("mailto:a@b.c");
});

test("AC-PR-20 safe http and https links open in a new window with noopener noreferrer", async () => {
  const html = await render(
    fact("[行内](https://example.com/a) [引用][r] https://example.com/bare\n\n[r]: http://example.com/b"),
  );
  const anchors = html.match(/<a\b[^>]*>/g) ?? [];
  expect(anchors.length).toBe(3);
  for (const a of anchors) {
    expect(a).toContain('target="_blank"');
    expect(a).toContain('rel="noopener noreferrer"');
  }
});

test("AC-PR-02 footnote links keep the existing in-page behavior", async () => {
  const html = await render(fact("正文[^1]\n\n[^1]: 脚注"));
  const foot = html.match(/<a\b[^>]*href="#user-content-fn-1"[^>]*>/);
  expect(foot?.[0] ?? "").toContain('href="#user-content-fn-1"');
  expect(foot?.[0] ?? "").not.toContain("target=");
});

test("AC-PR-19 same-origin relative images render; external and blocked images do not", async () => {
  for (const src of ["/local.png", "./local.png", "../local.png", "local.png"]) {
    const html = await render(fact("![本站](" + src + ")"));
    expect(html).toContain("<img");
    expect(html).toContain('src="' + src + '"');
    expect(html).not.toContain("图片未加载");
  }
  const sameAbs = await render(fact("![本站](" + ORIGIN + "/same.png)"));
  expect(sameAbs).toContain("<img");
  expect(sameAbs).toContain('src="' + ORIGIN + '/same.png"');

  const external = await render(fact("![外部图](https://evil.test/a.png)"));
  expect(external).toContain("[图片未加载：外部图]");
  expect(external).toContain('href="https://evil.test/a.png"');
  expect(external).toContain('rel="noopener noreferrer"');
  expect(external).not.toContain("<img");
  expect(external).not.toContain("preload");

  const emptyAlt = await render(fact("![](https://evil.test/empty.png)"));
  expect(emptyAlt).toContain("[图片未加载]");
  expect(emptyAlt).not.toContain("<img");

  const proto = await render(fact("![协议相对](//evil.test/p.png) ![本站协议相对](//board.test/p.png)"));
  expect(proto).toContain("[图片未加载：协议相对]");
  expect(proto).toContain('href="http://evil.test/p.png"');
  expect(proto).toContain('src="//board.test/p.png"');
  expect(proto).not.toContain('href="http://board.test/p.png"');
  expect(proto).not.toContain('href="//evil.test');
  expect(proto).not.toMatch(/rel="preload"[^>]*evil\.test/);

  for (const src of ["data:image/png;base64,iVBORw0KGgo=", "blob:http://board.test/uuid", "javascript:window.__xss=1"]) {
    const html = await render(fact("![拦截](" + src + ")"));
    expect(html).toContain("[图片未加载：拦截]");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("preload");
  }

  const ref = await render(fact("![引用图][r]\n\n[r]: https://evil.test/ref.png"));
  expect(ref).toContain("[图片未加载：引用图]");
  expect(ref).not.toContain("<img");

  const linked = await render(fact("[![外部图](https://evil.test/in-link.png)](https://example.com)"));
  expect(linked).not.toContain("<img");
  expect(linked).toContain("[图片未加载：外部图]");
});

test("AC-PR-33 image placeholders follow the interface language", async () => {
  changeLanguage("en-US");
  expect(await render(fact("![外部图](https://evil.test/a.png)"))).toContain("[Image not loaded: 外部图]");
  expect(await render(fact("![](https://evil.test/a.png)"))).toContain("[Image not loaded]");
  changeLanguage("ja-JP");
  expect(await render(fact("![外部图](https://evil.test/a.png)"))).toContain("[画像は読み込まれていません：外部图]");
  expect(await render(fact("![](https://evil.test/a.png)"))).toContain("[画像は読み込まれていません]");
});

test("AC-PR-30 a render failure falls back to escaped plain text with a notice", async () => {
  const { MarkdownFallback } = await import("./src/markdown");
  const html = renderToStaticMarkup(createElement(MarkdownFallback, { text: "<script>x</script>\n原文" }));
  expect(html).toContain("格式显示失败，已显示原文");
  expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
  expect(html).not.toContain("<script");
});
