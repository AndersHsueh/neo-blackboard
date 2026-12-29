import { test, expect } from "bun:test";
import { messages } from "./src/messages";
import { format, type Message } from "./src/i18n";
test("all translations preserve placeholders and contain only interface copy", () => {
  const args = (s: string) => s.match(/\{\d+\}/g)?.sort() ?? [];
  const errors: string[] = [];
  for (const [key, translations] of Object.entries(messages)) {
    for (const text of translations) {
      if (!text.trim() || text.includes("[system message]") || args(key).join() !== args(text).join())
        errors.push(key);
    }
  }
  expect(errors).toEqual([]);
});
test("English singular and plural, local numbers, Japanese and Chinese word order", () => {
  expect(format("en-US", "{0} 条", 1)).toBe("1 post");
  expect(format("en-US", "{0} 条", 2000)).toBe("2,000 posts");
  expect(format("ja-JP", "{0} 回复了 {1}", "A", "B")).toBe("A から B への返信");
  expect(format("zh-CN", "{0} 回复了 {1}", "A", "B")).toBe("A 回复了 B");
});
test("message variables remain literal data", () => {
  for (const language of ["zh-CN", "en-US", "ja-JP"] as const) {
    expect(format(language, "回复 {0}", "{1} $& 语言")).toContain("{1} $& 语言");
    for (const id of Object.keys(messages) as Message[]) {
      expect(format(language, id, 2, 3)).not.toMatch(/\{\d+\}/);
    }
  }
});
