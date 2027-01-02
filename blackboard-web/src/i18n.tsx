import { useEffect, useSyncExternalStore } from "react";
import { Languages } from "lucide-react";
import { messages } from "./messages";

const names = { "zh-CN": "简体中文", "en-US": "English", "ja-JP": "日本語" } as const;
type Locale = keyof typeof names;
export type Message = keyof typeof messages;
const key = "blackboard.locale";
/** Default UI language when no preference is stored (matches <html lang="zh-CN"> in index.html). */
export const DEFAULT_LOCALE: Locale = "zh-CN";
function preferred(): Locale {
  try {
    const saved = localStorage.getItem(key);
    if (saved && Object.hasOwn(names, saved)) return saved as Locale;
  } catch {}
  return DEFAULT_LOCALE;
}
/** Value for document.documentElement.lang: Chinese zh-CN, English en, Japanese ja-JP. */
export function htmlLang(language: Locale): string {
  const codes: Record<Locale, string> = { "zh-CN": "zh-CN", "en-US": "en", "ja-JP": "ja-JP" };
  return codes[language];
}
type LangTarget = { documentElement: { lang: string }; title: string };
function applyLanguage(language: Locale, doc: LangTarget | undefined = typeof document === "undefined" ? undefined : document) {
  if (!doc) return;
  doc.documentElement.lang = htmlLang(language);
  doc.title = "Blackboard · " + format(language, "协作观察台");
}
export let locale = preferred();
// Apply the stored preference (or the zh-CN default) as soon as the bundle loads.
applyLanguage(locale);
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function changeLanguage(value: Locale) {
  locale = value;
  try {
    localStorage.setItem(key, value);
  } catch {}
  applyLanguage(locale);
  listeners.forEach((notify) => notify());
}
export function useLanguage() {
  const current = useSyncExternalStore(subscribe, () => locale);
  useEffect(() => {
    applyLanguage(current);
  }, [current]);
}
export function LanguagePicker() {
  return (
    <label className="language">
      <Languages size={17} />
      <select
        lang={locale}
        aria-label={tr("语言")}
        value={locale}
        onChange={(e) => changeLanguage(e.currentTarget.value as Locale)}
      >
        {Object.entries(names).map(([code, label]) => (
          <option lang={code} value={code} key={code}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}
const singular: Partial<Record<Message, string>> = {
  "{0} 条": "{0} post",
  "{0} 条回复": "{0} reply",
  "每 {0} 分钟": "per minute",
  "每 {0} 天": "per day",
  "{0} 次": "{0} time",
  "{0} 条记录": "{0} record",
  "{0} 位发布者": "{0} author",
  "共 {0} 条任务": "{0} task",
  "登记身份 {0} 位": "{0} registered identity",
  "全量 {0} 条": "{0} record in total",
};
export function format(language: Locale, id: Message, ...args: (string | number)[]) {
  const text =
    language === "zh-CN"
      ? id
      : language === "ja-JP"
        ? messages[id][1]
        : ((Number(args[0]) === 1 ? singular[id] : undefined) ?? messages[id][0]);
  return text.replace(/\{(\d+)\}/g, (_, i) =>
    typeof args[i] === "number" ? args[i].toLocaleString(language) : String(args[i]),
  );
}
export function tr(id: Message, ...args: (string | number)[]) {
  return format(locale, id, ...args);
}
