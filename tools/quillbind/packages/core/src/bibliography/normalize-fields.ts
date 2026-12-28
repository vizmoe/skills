import { fold, isPlaceholder, space } from "./normalize-credits.js";
import { normalizeSubtitleColon } from "./normalize-subtitle.js";
export {
  cleanDescription,
  isHeading,
  isWatermark,
  type CleanedDescription,
} from "./clean-description.js";

const han = /\p{Script=Han}/u;

const marketingWords = new Set([
  "预售",
  "預售",
  "预购",
  "預購",
  "预订",
  "預訂",
  "现货",
  "現貨",
  "正版",
  "正品",
  "新书",
  "新書",
  "新品",
  "全新",
  "官方",
  "特价",
  "特價",
  "热销",
  "熱銷",
  "畅销",
  "暢銷",
  "电子书",
  "電子書",
  "電子書籍",
  "平装",
  "平裝",
  "精装",
  "精裝",
  "kindle",
  "ebook",
  "e-book",
]);
const marketingPhrase =
  /(包邮|包郵|签名|簽名|限量|赠品|贈品|附赠|附贈|赠送|贈送|促销|促銷|(?:chinese|japanese|english|kindle) edition)/i;
const marketing = (value: string) =>
  marketingWords.has(value.trim().toLowerCase()) || marketingPhrase.test(value);
const storeSuffixTerms = [
  "博客來",
  "博客来",
  "amazon",
  "亚马逊",
  "亞馬遜",
  "当当",
  "噹噹",
  "京东",
  "京東",
  "豆瓣",
  "douban",
  "三民網路書店",
  "誠品",
  "诚品",
  "金石堂",
  "读墨",
  "讀墨",
  "honto",
  "楽天",
  "紀伊國屋",
  "goodreads",
  "google books",
  "网上书店",
  "網路書店",
  "網路書城",
  "官网",
  "官網",
  "官方网站",
  "官方網站",
  "online store",
  "bookstore",
  "book store",
];
const hasStoreSuffix = (value: string) => {
  const lower = value.toLowerCase();
  return storeSuffixTerms.some((term) => lower.includes(term));
};
const openBrackets = "【[［(（〔";
const closeBrackets = "】]］)）〕";
const trailingFormatSuffixes = [
  "kindle版",
  "電子書籍版",
  "電子書籍",
  "电子书版",
  "電子書版",
];

function splitTitleSegments(title: string): string[] {
  return title
    .split(/[|｜_]/u)
    .flatMap((part) => part.trim().split(/ [–—-] /u))
    .map((part) => part.trim());
}

function stripTrailingTitleSeparator(prefixText: string): string {
  const trimmed = prefixText.trimEnd();
  const last = trimmed.at(-1);
  if (!last) return trimmed;
  if (last === "|" || last === "｜" || last === "_")
    return trimmed.slice(0, -1).trimEnd();
  const prev = trimmed.at(-2);
  if ((last === "–" || last === "—" || last === "-") && prev && /\s/.test(prev))
    return trimmed.slice(0, -1).trimEnd();
  return trimmed;
}

function stripTrailingStoreSegment(
  title: string,
  suffixes: string[],
  removed: string[],
): string | undefined {
  const parts = splitTitleSegments(title);
  if (parts.length <= 1) return undefined;
  const last = parts.at(-1)!;
  const key = fold(last);
  const matches =
    Boolean(key) &&
    (hasStoreSuffix(last) ||
      suffixes.some(
        (item) => key === item || ([...item].length >= 4 && key.includes(item)),
      ));
  if (!matches) return undefined;
  const index = title.lastIndexOf(last);
  removed.push(last);
  return stripTrailingTitleSeparator(title.slice(0, index));
}

interface EdgeBracket {
  raw: string;
  inside: string;
  atStart: boolean;
  rest: string;
}

function findLeadingBracket(title: string): EdgeBracket | undefined {
  if (title.length < 3 || !openBrackets.includes(title[0])) return undefined;
  const limit = Math.min(title.length - 1, 25);
  for (let i = 1; i <= limit; i++) {
    if (!closeBrackets.includes(title[i])) continue;
    if (i === 1) return undefined;
    return {
      raw: title.slice(0, i + 1),
      inside: title.slice(1, i),
      atStart: true,
      rest: title.slice(i + 1).trim(),
    };
  }
  return undefined;
}

function findTrailingBracket(title: string): EdgeBracket | undefined {
  const closing = title.at(-1);
  if (title.length < 3 || !closing || !closeBrackets.includes(closing))
    return undefined;
  const minOpen = Math.max(0, title.length - 26);
  let openIdx = -1;
  for (let i = title.length - 2; i >= minOpen; i--) {
    if (closeBrackets.includes(title[i])) break;
    if (i < title.length - 2 && openBrackets.includes(title[i])) openIdx = i;
  }
  if (openIdx === -1) return undefined;
  return {
    raw: title.slice(openIdx),
    inside: title.slice(openIdx + 1, -1),
    atStart: false,
    rest: title.slice(0, openIdx).trim(),
  };
}

function findEdgeBracket(title: string): EdgeBracket | undefined {
  return findLeadingBracket(title) ?? findTrailingBracket(title);
}

function stripEdgeBracket(
  title: string,
  removed: string[],
): string | undefined {
  const bracket = findEdgeBracket(title);
  if (!bracket) return undefined;
  if (
    !marketing(bracket.inside) &&
    (bracket.atStart || !hasStoreSuffix(bracket.inside))
  )
    return undefined;
  removed.push(bracket.raw.trim());
  return bracket.rest;
}

function stripTrailingFormat(
  title: string,
  removed: string[],
): string | undefined {
  const lower = title.toLowerCase();
  for (const suffix of trailingFormatSuffixes) {
    if (!lower.endsWith(suffix)) continue;
    const base = title.slice(0, -suffix.length).trimEnd();
    if (!base) return undefined;
    removed.push(title.slice(base.length).trim());
    return base;
  }
  return undefined;
}

export interface CleanedTitle {
  value: string;
  removed: string[];
}

/** Remove storefront and marketing residue while keeping real title and subtitle text. */
export function cleanTitle(
  value: string,
  options: { suffixes?: string[] } = {},
): CleanedTitle {
  const removed: string[] = [];
  let title = space(value);
  const suffixes = (options.suffixes ?? [])
    .map(fold)
    .filter((item) => [...item].length >= 2);
  for (let changed = true; changed;) {
    changed = false;
    const next =
      stripTrailingStoreSegment(title, suffixes, removed) ??
      stripEdgeBracket(title, removed) ??
      stripTrailingFormat(title, removed);
    if (next !== undefined) {
      title = next;
      changed = true;
    }
  }
  const quoted = /^《([^《》]+)》$/u.exec(title);
  if (quoted) {
    removed.push("《》");
    title = quoted[1].trim();
  }
  title = normalizeSubtitleColon(title);
  return { value: title, removed };
}

const isbn10 = (digits: string) =>
  /^\d{9}[\dX]$/.test(digits) &&
  [...digits].reduce(
    (sum, d, i) => sum + (d === "X" ? 10 : Number(d)) * (10 - i),
    0,
  ) %
    11 ===
    0;
const isbn13 = (digits: string) =>
  /^97[89]\d{10}$/.test(digits) &&
  [...digits].reduce((sum, d, i) => sum + Number(d) * (i % 2 ? 3 : 1), 0) %
    10 ===
    0;

/** Validate ISBN-10 or ISBN-13 syntax and checksum; return normalized ISBN-13 digits. */
export function normalizeIsbn(value: string): string | undefined {
  const digits = value
    .normalize("NFKC")
    .toUpperCase()
    .replace(/^\s*(?:URN:)?ISBN(?:-1[03])?[:：]?\s*/, "")
    .replace(/[\s‐-―-]/g, "");
  if (isbn13(digits)) return digits;
  if (!isbn10(digits)) return undefined;
  const body = "978" + digits.slice(0, 9);
  const check =
    (10 -
      ([...body].reduce((sum, d, i) => sum + Number(d) * (i % 2 ? 3 : 1), 0) %
        10)) %
    10;
  return body + check;
}

/** ISBN-like tokens in free text, split into valid normalized values and rejected originals. */
export function findIsbns(value: string) {
  const valid: string[] = [];
  const invalid: string[] = [];
  const text = value.normalize("NFKC");
  for (const match of text.matchAll(
    /(?<![\dXx])(?:97[89][\s‐-]?)?(?:\d[\s‐-]?){9}[\dXx](?![\dXx])/g,
  )) {
    const raw = match[0].trim();
    const digits = raw.replace(/[\s‐-]/g, "");
    if (digits.length !== 10 && digits.length !== 13) continue;
    const isbn = normalizeIsbn(raw);
    if (isbn) {
      if (!valid.includes(isbn)) valid.push(isbn);
    } else if (!invalid.includes(raw)) invalid.push(raw);
  }
  return { valid, invalid };
}

const months: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

function datePart(
  year: string,
  month?: string | number,
  day?: string | number,
) {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 1000 || y > 2999) return undefined;
  if (month === undefined) return year;
  const m = Number(month);
  if (!Number.isInteger(m) || m < 1 || m > 12) return undefined;
  const ym = `${year}-${String(m).padStart(2, "0")}`;
  if (day === undefined) return ym;
  const iso = `${ym}-${String(Number(day)).padStart(2, "0")}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === iso
    ? iso
    : undefined;
}

const dateSuffixes = [
  "出版",
  "発売",
  "發行",
  "发行",
  "発行",
  "初版",
  "刊行",
  "上市",
  "published",
  "released",
];

function stripDateSuffix(text: string): string {
  const trimmed = text.trimEnd();
  const lower = trimmed.toLowerCase();
  for (const suffix of dateSuffixes) {
    if (lower.endsWith(suffix))
      return trimmed.slice(0, -suffix.length).trimEnd();
  }
  return text;
}

function isValidIsoTimeTail(tail: string): boolean {
  let rest = tail;
  if (rest.endsWith("Z")) {
    rest = rest.slice(0, -1);
  } else if (/[+-]\d{2}:?\d{2}$/.test(rest)) {
    const offsetIdx = Math.max(rest.lastIndexOf("+"), rest.lastIndexOf("-"));
    rest = rest.slice(0, offsetIdx);
  }
  return /^\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(rest);
}

function parseIsoDateTime(text: string): string | undefined {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](.+))?$/.exec(text);
  if (!match) return undefined;
  if (match[4] !== undefined && !isValidIsoTimeTail(match[4])) return undefined;
  return datePart(match[1], match[2], match[3]);
}

function parseNamedMonthDate(text: string): string | undefined {
  const dayFirst = /^(\d{1,2}) ([A-Za-z]{3,9})\.? (\d{4})$/.exec(text);
  if (dayFirst) {
    const month =
      months[dayFirst[2].toLowerCase().slice(0, 4)] ??
      months[dayFirst[2].toLowerCase().slice(0, 3)];
    return month ? datePart(dayFirst[3], month, dayFirst[1]) : undefined;
  }
  const monthFirst =
    /^([A-Za-z]{3,9})\.? (?:(\d{1,2})(?:st|nd|rd|th)?,? )?(\d{4})$/.exec(text);
  if (!monthFirst) return undefined;
  const month =
    months[monthFirst[1].toLowerCase().slice(0, 4)] ??
    months[monthFirst[1].toLowerCase().slice(0, 3)];
  return month ? datePart(monthFirst[3], month, monthFirst[2]) : undefined;
}

/** A publication date as YYYY, YYYY-MM or YYYY-MM-DD, keeping the precision the source states. */
export function normalizeDate(value: string): string | undefined {
  const cleaned = space(value.normalize("NFKC"))
    .replace(/^\[(.+)\]$/, "$1")
    .trim()
    .replace(/^(?:©\s*|c(?=\d{4}\b))/iu, "");
  const text = stripDateSuffix(cleaned).replace(
    /^(?:published|released|出版|発売)\s*[:：]?\s*/iu,
    "",
  );
  const iso = parseIsoDateTime(text);
  if (iso) return iso;
  let match = /^(\d{4})\s*[/.年]\s*(\d{1,2})\s*[/.月]\s*(\d{1,2})\s*日?$/.exec(
    text,
  );
  if (match) return datePart(match[1], match[2], match[3]);
  match = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (match) return datePart(match[1], match[2], match[3]);
  match = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*月?$/.exec(text);
  if (match) return datePart(match[1], match[2]);
  match = /^(\d{4})(\d{2})$/.exec(text);
  if (match) return datePart(match[1], match[2]);
  match = /^(\d{4})\s*年?$/.exec(text);
  if (match) return datePart(match[1]);
  return parseNamedMonthDate(text);
}

const digits: Record<string, number> = {
  〇: 0,
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  兩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/** Chinese numerals up to 999. */
export function chineseNumber(value: string): number | undefined {
  if (!/^[〇零一二两兩三四五六七八九十百]+$/u.test(value)) return undefined;
  let total = 0;
  let current = 0;
  for (const char of value) {
    if (char === "百") {
      total += (current || 1) * 100;
      current = 0;
    } else if (char === "十") {
      total += (current || 1) * 10;
      current = 0;
    } else current = current * 10 + digits[char];
  }
  return total + current;
}

/** Series position as Arabic digits, independent of the numeral form printed in the title. */
export function seriesPosition(value: string): string | undefined {
  const text = space(value.normalize("NFKC"));
  const arabic =
    /^(?:第\s*)?(\d+(?:\.\d+)?)\s*[卷巻册冊集部辑輯篇]?$/u.exec(text) ??
    /^(?:vol(?:ume)?\.?|book|no\.?|#)\s*(\d+(?:\.\d+)?)$/i.exec(text);
  if (arabic) return String(Number(arabic[1]));
  const chinese =
    /^(?:第)?([〇零一二两兩三四五六七八九十百]+)[卷巻册冊集部辑輯篇]$/u.exec(
      text,
    ) ?? /^[卷巻]([〇零一二两兩三四五六七八九十百]+)$/u.exec(text);
  const number = chinese ? chineseNumber(chinese[1]) : undefined;
  return number ? String(number) : undefined;
}

const languageNames: [RegExp, string][] = [
  [
    /^(简体中文|簡體中文|中文简体|中文（简体）|中文\(简体\)|简体|簡體|simplified chinese)$/iu,
    "zh-Hans",
  ],
  [
    /^(繁體中文|繁体中文|中文繁體|中文（繁體）|中文\(繁體\)|繁體|繁体|traditional chinese)$/iu,
    "zh-Hant",
  ],
  [/^(中文|汉语|漢語|chinese)$/iu, "zh"],
  [/^(日文|日语|日語|日本語|japanese)$/iu, "ja"],
  [/^(英文|英语|英語|english)$/iu, "en"],
  [/^(韩文|韓文|韩语|韓語|韓国語|korean)$/iu, "ko"],
];
/** BCP 47 uses the ISO 639-1 code when one exists. */
const shortLanguage: Record<string, string> = {
  zho: "zh",
  chi: "zh",
  jpn: "ja",
  eng: "en",
  kor: "ko",
  fra: "fr",
  fre: "fr",
  deu: "de",
  ger: "de",
  spa: "es",
  rus: "ru",
};

function formatLanguageSubtag(part: string): string {
  if (part.length === 4)
    return part[0].toUpperCase() + part.slice(1).toLowerCase();
  if (part.length === 2) return part.toUpperCase();
  return part.toLowerCase();
}

/** A BCP 47 tag from a tag or a common language name; unknown names stay unresolved. */
export function normalizeLanguage(value: string): string | undefined {
  const text = space(value);
  const named = languageNames.find(([pattern]) => pattern.test(text));
  if (named) return named[1];
  if (!/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/.test(text)) return undefined;
  const [primary, ...rest] = text.replaceAll("_", "-").split("-");
  if (["und", "mul", "zxx"].includes(primary.toLowerCase())) return undefined;
  return [
    shortLanguage[primary.toLowerCase()] ?? primary.toLowerCase(),
    ...rest.map(formatLanguageSubtag),
  ].join("-");
}

/** Whitespace-normalized single-line value with a leading field label removed. */
export function cleanText(value: string, label?: RegExp): string {
  let text = space(value);
  if (label) text = text.replace(label, "").trim();
  return isPlaceholder(text) ? "" : text;
}

export { fold as comparable } from "./normalize-credits.js";
export { normalizeSubtitleColon } from "./normalize-subtitle.js";
export const containsHan = (value: string) => han.test(value);
