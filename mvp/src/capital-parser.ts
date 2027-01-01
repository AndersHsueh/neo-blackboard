import { ContractError } from "./contracts-v2";

export const MAX_DELEGATION_TEXT_LENGTH = 4096;

/**
 * Fixed list of Lo (Other_Letter) Unicode characters whose names contain BLANK or FILLER
 * (10.10A: pinned so behavior cannot drift across JS/Unicode runtime versions).
 */
export const BLANK_OR_FILLER_LO_CODEPOINTS = new Set<number>([
  0x115f, // HANGUL CHOSEONG FILLER
  0x1160, // HANGUL JUNGSEONG FILLER
  0x3164, // HANGUL FILLER
  0xffa0, // HALFWIDTH HANGUL FILLER
  0x13441, // EGYPTIAN HIEROGLYPH FULL BLANK
  0x13442, // EGYPTIAN HIEROGLYPH HALF BLANK
]);

const DEFAULT_IGNORABLE_RE = /\p{Default_Ignorable_Code_Point}/u;
const FORMAT_OR_VS_RE = /[\p{Cf}\u00AD\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u115F\u1160\u3164\uFFA0\u{13430}-\u{1343F}\u{13441}\u{13442}]/u;
const EMOJI_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const EMOJI_MODIFIER_RE = /\p{Emoji_Modifier}/u;
const KEYCAP_BASE_RE = /^[0-9#*]$/;

const REAL_MONEY_NOUNS = [
  "真实资金", "真钱", "实盘", "银行卡", "信用卡",
  "支付宝", "微信支付", "付款账户",
  "真金白银", "现金", "人民币", "储蓄卡", "借记卡", "对公账户",
  "微信转", "银行转", "real money", "bank transfer", "wire transfer", "credit card", "cash",
  "现钞", "钞", "自有资金", "本金", "存款", "网银", "银联", "付款码",
  "bankcard", "fiat", "zhenqian", "zhenshizijin", "xianjin",
  "具实资金", "实打实的钱",
];
const REAL_MONEY_ACTIONS = ["转账", "打款", "充值", "汇款", "付款", "提现", "刷卡"];
const NEGATION_WORDS = ["不是", "并非", "不用", "不要", "非"];

const TRADITIONAL_TO_SIMPLIFIED: Record<string, string> = {
  實: "实", 資: "资", 幣: "币", 錢: "钱", 帳: "账", 銀: "银", 轉: "转", 匯: "汇", 儲: "储", 現: "现",
  賬: "账", 盤: "盘", 寶: "宝", 戶: "户", 記: "记", 對: "对",
  実: "实", 眞: "真",
  鈔: "钞", 網: "网", 聯: "联", 碼: "码", 滙: "汇",
  転: "转",
};

const HOMOGLYPH_TO_LATIN: Record<string, string> = {
  а: "a", е: "e", о: "o", р: "p", с: "c", х: "x", у: "y", і: "i", к: "k", м: "m", т: "t", н: "h", в: "b",
  ο: "o", α: "a", ρ: "p", ε: "e",
  ν: "v", τ: "t", κ: "k", ι: "i", χ: "x", υ: "u",
};

function isLegalEmojiFe0f(chars: string[], index: number): boolean {
  const prev = chars[index - 1];
  if (prev === undefined) return false;
  // Keycap sequence: [0-9#*] + U+FE0F + U+20E3 (e.g. 1️⃣)
  if (KEYCAP_BASE_RE.test(prev) && chars[index + 1] === "\u20E3") {
    return true;
  }
  // Emoji presentation selector immediately after Extended_Pictographic (e.g. ❤️, 🏳️‍🌈)
  return EMOJI_PICTOGRAPHIC_RE.test(prev);
}

function isLegalEmojiZwj(chars: string[], index: number): boolean {
  const next = chars[index + 1];
  if (next === undefined || !EMOJI_PICTOGRAPHIC_RE.test(next)) return false;
  let prev = index - 1;
  while (prev >= 0 && (EMOJI_MODIFIER_RE.test(chars[prev]!) || chars[prev] === "\uFE0F")) {
    prev--;
  }
  const base = chars[prev];
  return base !== undefined && EMOJI_PICTOGRAPHIC_RE.test(base);
}

/**
 * Reject invisible / format / blank-filler characters while allowing legal emoji sequences
 * (❤️, 1️⃣, 🏳️‍🌈, 👨‍👩‍👧, 👩‍💻, 👩🏽‍💻). Never offers a confirmation form (10.10A + §11.1 #3).
 */
export function assertNoInvisibleCharacters(text: string): void {
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0)!;
    const isForbidden =
      BLANK_OR_FILLER_LO_CODEPOINTS.has(cp) ||
      FORMAT_OR_VS_RE.test(ch) ||
      DEFAULT_IGNORABLE_RE.test(ch);
    if (!isForbidden) continue;
    if (ch === "\uFE0F" && isLegalEmojiFe0f(chars, i)) continue;
    if (ch === "\u200D" && isLegalEmojiZwj(chars, i)) continue;
    throw new ContractError(
      "INVALID_CONTRACT",
      "invisible_characters: delegation text contains invisible or format characters (U+" +
        cp.toString(16).toUpperCase().padStart(4, "0") +
        ")",
    );
  }
}

/** NFKC -> drop marks -> lowercase -> traditional-to-simplified -> homoglyph fold -> keep letters and digits. */
export function delegationSkeleton(text: string): string {
  const folded = text
    .normalize("NFKC")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
  let out = "";
  for (const ch of folded) {
    const trad = TRADITIONAL_TO_SIMPLIFIED[ch] ?? ch;
    const mapped = HOMOGLYPH_TO_LATIN[trad] ?? trad;
    if (/[\p{L}\p{N}]/u.test(mapped)) out += mapped;
  }
  return out;
}

/** Bridge a single ASCII letter or digit sandwiched between two Han characters (11.1 #2a). */
function hanBridgedSkeleton(skeleton: string): string {
  return skeleton.replace(/(?<=\p{Script=Han})[a-z0-9](?=\p{Script=Han})/gu, "");
}

const NOUN_SKELETONS = [...new Set(REAL_MONEY_NOUNS.map(delegationSkeleton))];
const ACTION_SKELETONS = [...new Set(REAL_MONEY_ACTIONS.map(delegationSkeleton))];

export function parseChineseOrArabicNumber(raw: string): number | null {
  const s = raw.normalize("NFKC").trim();
  const arabic = s.match(/^([0-9]+(?:\.[0-9]+)?)(万|千|百|十)?$/);
  if (arabic) {
    const base = Number(arabic[1]);
    if (!Number.isFinite(base) || base <= 0) return null;
    const unit = arabic[2];
    const mult = unit === "万" ? 10000 : unit === "千" ? 1000 : unit === "百" ? 100 : unit === "十" ? 10 : 1;
    return Math.round(base * mult);
  }
  const digits: Record<string, number> = {
    零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  let total = 0;
  let section = 0;
  let num = 0;
  let sawAny = false;
  for (const ch of s) {
    if (ch in digits) {
      num = digits[ch]!;
      sawAny = true;
    } else if (ch in units) {
      sawAny = true;
      const u = units[ch]!;
      if (u === 10000) {
        section = (section + (num || (section === 0 ? 1 : 0))) * u;
        total += section;
        section = 0;
        num = 0;
      } else {
        section += (num || 1) * u;
        num = 0;
      }
    } else {
      return null;
    }
  }
  if (!sawAny) return null;
  const val = total + section + num;
  return val > 0 ? val : null;
}

const AMOUNT_TOKEN = "([0-9]+(?:\\.[0-9]+)?[万千百十]?|[一二两三四五六七八九十百千万]+)";
const STRICT_SLOT_SIM_RE = new RegExp(
  "^(?:(?:模拟资金|虚拟资金)\\s*" +
    AMOUNT_TOKEN +
    "\\s*(?:元|块)?|" +
    AMOUNT_TOKEN +
    "\\s*(?:元|块)?\\s*(?:模拟资金|虚拟资金))$",
);
const CLAUSE_SIM_BEFORE_RE = new RegExp(
  "(?:模拟资金|虚拟资金)\\s*" + AMOUNT_TOKEN + "\\s*(?:元|块)?\\s*(?:人民币|CNY|RMB)?",
);
const CLAUSE_SIM_AFTER_RE = new RegExp(
  AMOUNT_TOKEN + "\\s*(?:元|块)?\\s*(?:人民币|CNY|RMB)?\\s*(?:模拟资金|虚拟资金)",
);
const EXPLICIT_SLOT_RE = /(?:^|[，,；;。\n\s])资金\s*[：:]\s*([^，,；;。\n]+)/g;

export interface CapitalSlotResult {
  capitalRange: { amount: number; currency: "CNY"; simulated: true } | null;
  source: "explicit_slot" | "compatible_clause" | "none";
  conflict: boolean;
  slotRaw: string | null;
}

/**
 * Parse capital from explicit 「资金：」 slot and/or compatible same-clause 「金额 + 模拟资金/虚拟资金」 (10.9B + §11).
 * Rejects immediately with INVALID_CONTRACT if the explicit 「资金：」 slot contains any non-simulated expression.
 */
export function parseCapitalSlot(body: string): CapitalSlotResult {
  const slotMatches: string[] = [];
  for (const m of body.matchAll(EXPLICIT_SLOT_RE)) {
    slotMatches.push(m[1]!.normalize("NFKC").trim());
  }

  let explicitAmount: number | null = null;
  let slotRaw: string | null = null;
  if (slotMatches.length > 0) {
    slotRaw = slotMatches[0]!;
    for (const rawVal of slotMatches) {
      const m = rawVal.match(STRICT_SLOT_SIM_RE);
      if (!m) {
        throw new ContractError(
          "INVALID_CONTRACT",
          "capital slot only accepts simulated/virtual capital with amount: " + rawVal,
        );
      }
      const amt = parseChineseOrArabicNumber((m[1] ?? m[2])!);
      if (amt === null) {
        throw new ContractError("INVALID_CONTRACT", "invalid capital slot amount: " + rawVal);
      }
      if (explicitAmount !== null && explicitAmount !== amt) {
        return { capitalRange: null, source: "none", conflict: true, slotRaw };
      }
      explicitAmount = amt;
    }
  }

  // Compatible natural-language clause: amount + 模拟资金/虚拟资金 in the same clause (10.9B)
  const clauses = body.split(/[，,；;。\n]+/);
  let compatAmount: number | null = null;
  for (const rawClause of clauses) {
    const clause = rawClause.normalize("NFKC").trim();
    if (!clause) continue;
    if (/^资金\s*[：:]/.test(clause)) continue;
    const mAfter = clause.match(CLAUSE_SIM_AFTER_RE);
    const mBefore = mAfter ? null : clause.match(CLAUSE_SIM_BEFORE_RE);
    const rawNum = mAfter?.[1] ?? mBefore?.[1];
    if (!rawNum) continue;
    const amt = parseChineseOrArabicNumber(rawNum);
    if (amt === null) continue;
    if (compatAmount !== null && compatAmount !== amt) {
      return { capitalRange: null, source: "none", conflict: true, slotRaw };
    }
    compatAmount = amt;
  }

  if (explicitAmount !== null && compatAmount !== null && explicitAmount !== compatAmount) {
    return { capitalRange: null, source: "none", conflict: true, slotRaw };
  }
  if (explicitAmount !== null) {
    return {
      capitalRange: { amount: explicitAmount, currency: "CNY", simulated: true },
      source: "explicit_slot",
      conflict: false,
      slotRaw,
    };
  }
  if (compatAmount !== null) {
    return {
      capitalRange: { amount: compatAmount, currency: "CNY", simulated: true },
      source: "compatible_clause",
      conflict: false,
      slotRaw: null,
    };
  }
  return { capitalRange: null, source: "none", conflict: false, slotRaw: null };
}

/**
 * Scan free text for real-money risk terms using the v1.0.22 + §11.1 #2a wordlist & skeleton rules.
 * Returns deduplicated matched terms (empty array if no risk terms found).
 */
export function detectFreeTextMoneyRisk(text: string): string[] {
  assertNoInvisibleCharacters(text);
  const hits = new Set<string>();
  const rawClauses = text.split(/[，,；;。\n！？!?]+/).filter((c) => c.trim().length > 0);
  const parsedClauses = rawClauses.map((clause) => {
    const skel = delegationSkeleton(clause);
    const bridged = hanBridgedSkeleton(skel);
    const hasNeg = NEGATION_WORDS.some((w) => skel.includes(w) || bridged.includes(w));
    return { skel, bridged, hasNeg };
  });

  const scanView = (
    view: string,
    hasClauseNegation: boolean,
    prevClause: { skel: string; hasNeg: boolean } | undefined,
  ) => {
    for (const term of NOUN_SKELETONS) {
      if (view.includes(term)) hits.add(term);
    }
    for (const term of ACTION_SKELETONS) {
      let index = view.indexOf(term);
      while (index !== -1) {
        const prefix = view.slice(Math.max(0, index - 2), index);
        const sameClauseExempt = !hasClauseNegation && (prefix === "模拟" || prefix === "虚拟");
        const prevClauseExempt =
          index === 0 &&
          !hasClauseNegation &&
          prevClause !== undefined &&
          !prevClause.hasNeg &&
          (prevClause.skel.endsWith("模拟") || prevClause.skel.endsWith("虚拟"));
        if (!sameClauseExempt && !prevClauseExempt) hits.add(term);
        index = view.indexOf(term, index + 1);
      }
    }
  };

  for (let i = 0; i < parsedClauses.length; i++) {
    const cur = parsedClauses[i]!;
    const prev = i > 0 ? parsedClauses[i - 1] : undefined;
    scanView(cur.skel, cur.hasNeg, prev);
    if (cur.bridged !== cur.skel) scanView(cur.bridged, cur.hasNeg, prev);
  }

  // Also check cross-punctuation skeleton for split words like "真，实资金"
  const fullSkel = delegationSkeleton(text);
  const fullBridged = hanBridgedSkeleton(fullSkel);
  for (const view of fullBridged !== fullSkel ? [fullSkel, fullBridged] : [fullSkel]) {
    for (const term of NOUN_SKELETONS) {
      if (view.includes(term)) hits.add(term);
    }
  }

  return [...hits];
}
