import { ContractError } from "./contracts-v2";

export type MemberOrigin = "internal" | "external";
export type DisplayMemberOrigin = MemberOrigin | "human" | "system";

export const RESERVED_DISPLAY_SUFFIX_RE = /\(ext\)|\(人类\)|（ext）|（人类）/;

export const RESERVED_INVISIBLE_CODEPOINTS = new Set([
  0x115f, // Hangul choseong filler
  0x1160, // Hangul jungseong filler
  0x3164, // Hangul filler
  0xffa0, // halfwidth Hangul filler
  0x13441, // Egyptian hieroglyph format control
  0x13442,
]);

/**
 * Fold a display name for reserved-marker detection:
 * NFKC -> drop Cf/M and listed fillers -> drop whitespace -> lower case -> unify parens.
 */
export function foldDisplayNameForMarkerCheck(text: string): string {
  const nfkc = text.normalize("NFKC");
  let stripped = "";
  for (const ch of nfkc) {
    const cp = ch.codePointAt(0)!;
    if (RESERVED_INVISIBLE_CODEPOINTS.has(cp)) continue;
    if (/\p{Cf}/u.test(ch) || /\p{M}/u.test(ch)) continue;
    stripped += ch;
  }
  return stripped
    .replace(/\s+/gu, "")
    .replace(/\p{Zs}/gu, "")
    .toLowerCase()
    .replace(/（/g, "(")
    .replace(/）/g, ")");
}

export function containsReservedIdentityMarker(text: string): boolean {
  const folded = foldDisplayNameForMarkerCheck(text);
  return folded.includes("(ext)") || folded.includes("(人类)");
}

/**
 * Validate human display name (#25):
 * NFKC -> trim -> 1..40 chars, no control chars, no zero-width/invisible fillers,
 * no reserved identity markers ((ext), (人类) and variants).
 */
export function validateHumanDisplayName(text: unknown): string {
  if (typeof text !== "string") {
    throw new ContractError("INVALID_CONTRACT", "显示名必须为字符串");
  }
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (RESERVED_INVISIBLE_CODEPOINTS.has(cp) || /\p{Cc}/u.test(ch) || /\p{Cf}/u.test(ch)) {
      throw new ContractError("INVALID_CONTRACT", "显示名不能包含控制字符或零宽字符");
    }
  }
  const normalized = text.normalize("NFKC").trim();
  const len = [...normalized].length;
  if (len < 1 || len > 40) {
    throw new ContractError("INVALID_CONTRACT", "显示名长度须为 1–40 个字符");
  }
  if (containsReservedIdentityMarker(normalized) || RESERVED_DISPLAY_SUFFIX_RE.test(normalized)) {
    throw new ContractError("INVALID_CONTRACT", "显示名不能包含保留后缀 (ext) 或 (人类)");
  }
  return normalized;
}

/** Server-side display label for members: external -> "(ext) · labels", human -> "(人类)". */
export function formatMemberDisplayName(
  nameText: string,
  origin: DisplayMemberOrigin,
  labels: string[] = [],
): string {
  if (origin === "external") {
    const tag = labels.length ? " · " + labels.join(" · ") : "";
    return nameText + " (ext)" + tag;
  }
  if (origin === "human") {
    return nameText + " (人类)";
  }
  return nameText;
}
