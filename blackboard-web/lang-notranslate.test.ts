import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

function runLanguageScenario(saved: string | null) {
  const entry = resolve(import.meta.dir, "src/i18n.tsx");
  const script = `
    const store = new Map();
    const saved = ${JSON.stringify(saved)};
    if (saved !== null) store.set("blackboard.locale", saved);
    let browserReads = 0;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        get language() { browserReads++; return "en-US"; },
        get languages() { browserReads++; return ["en-US", "en"]; },
      },
    });
    globalThis.localStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => void store.set(k, v),
    };
    globalThis.document = { documentElement: { lang: "zh-CN" }, title: "" };
    const i18n = await import(${JSON.stringify(entry)});
    const snap = () => ({ locale: i18n.locale, lang: document.documentElement.lang, title: document.title, text: i18n.tr("新项目") });
    const initial = snap();
    const switched = [];
    for (const language of ["en-US", "ja-JP", "zh-CN"]) {
      i18n.changeLanguage(language);
      switched.push({ ...snap(), saved: store.get("blackboard.locale") });
    }
    console.log(JSON.stringify({ initial, switched, browserReads }));
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return JSON.parse(result.stdout.toString());
}

test("lang #37: en-US browser without a saved choice defaults to Chinese and zh-CN", () => {
  const r = runLanguageScenario(null);
  expect(r.initial).toEqual({ locale: "zh-CN", lang: "zh-CN", title: "Blackboard · 协作观察台", text: "新项目" });
  expect(r.browserReads).toBe(0);
  const invalid = runLanguageScenario("invalid");
  expect(invalid.initial.locale).toBe("zh-CN");
  expect(invalid.initial.lang).toBe("zh-CN");
  expect(invalid.browserReads).toBe(0);
});

test("lang #37: switching between English, Japanese and Chinese sets en, ja-JP and zh-CN", () => {
  const r = runLanguageScenario(null);
  expect(r.switched.map((s: any) => [s.locale, s.lang, s.saved])).toEqual([
    ["en-US", "en", "en-US"],
    ["ja-JP", "ja-JP", "ja-JP"],
    ["zh-CN", "zh-CN", "zh-CN"],
  ]);
  expect(r.switched.map((s: any) => s.text)).toEqual(["New project", "新規プロジェクト", "新项目"]);
  expect(r.browserReads).toBe(0);
});

test("lang #37: saved choices are restored on load regardless of browser language", () => {
  for (const [saved, lang] of [["zh-CN", "zh-CN"], ["en-US", "en"], ["ja-JP", "ja-JP"]]) {
    const r = runLanguageScenario(saved);
    expect(r.initial.locale).toBe(saved);
    expect(r.initial.lang).toBe(lang);
    expect(r.browserReads).toBe(0);
  }
});

test("lang #37: index.html declares zh-CN and disables automatic translation", async () => {
  const html = await Bun.file(resolve(import.meta.dir, "src/index.html")).text();
  expect(html).toMatch(/<html\s+lang="zh-CN"\s+translate="no"\s*>/);
  const head = html.match(/<head>([\s\S]*?)<\/head>/)?.[1] ?? "";
  expect(head).toMatch(/<meta\s+name="google"\s+content="notranslate"\s*\/?>/);
});

test("lang #37: frontend source does not read browser languages and only i18n sets document lang", () => {
  const dir = resolve(import.meta.dir, "src");
  const setters: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!/\.(tsx?|html)$/.test(name)) continue;
    const src = readFileSync(join(dir, name), "utf8");
    expect(src).not.toMatch(/navigator\s*(?:\?*\.\s*(?:languages?|userLanguage)|\[)|languagechange/);
    if (/documentElement\.lang\s*=/.test(src)) setters.push(name);
  }
  expect(setters).toEqual(["i18n.tsx"]);
});
