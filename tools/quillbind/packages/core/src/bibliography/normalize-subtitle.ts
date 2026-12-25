const CJK_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LATIN_SCRIPT_RE = /\p{Script=Latin}/u;
const PROTECTED_SPAN_RE = /(?:https?|ftp):\/\/\S+|mailto:\S+|urn:\S+|::/giu;
const COLON_RUN_RE = /([ \t]*)([:：])([ \t]*)/gu;
const DIGIT_RE = /\d/u;
const ASCII_ALNUM_RE = /[A-Za-z0-9]/u;

function findProtectedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const match of text.matchAll(PROTECTED_SPAN_RE)) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

function overlapsProtectedRange(
  start: number,
  end: number,
  ranges: Array<[number, number]>,
): boolean {
  return ranges.some(([rStart, rEnd]) => start < rEnd && end > rStart);
}

/**
 * Normalize subtitle colons according to title script without modifying URLs,
 * double colons, times, ratios, or numeral ranges:
 * - CJK titles: fullwidth `：` with no surrounding spaces.
 * - Pure-Latin titles: ASCII `: ` (fixing fullwidth `：`, space-before-colon, or
 *   multiple trailing spaces).
 */
export function normalizeSubtitleColon(value: string): string {
  const hasCjk = CJK_SCRIPT_RE.test(value);
  const isPureLatin = !hasCjk && LATIN_SCRIPT_RE.test(value);
  if (!hasCjk && !isPureLatin) return value;

  const protectedRanges = findProtectedRanges(value);
  let result = "";
  let cursor = 0;

  for (const match of value.matchAll(COLON_RUN_RE)) {
    const start = match.index;
    const raw = match[0];
    const end = start + raw.length;
    const lead = match[1]!;
    const colon = match[2]!;
    const trail = match[3]!;

    if (overlapsProtectedRange(start, end, protectedRanges)) continue;

    const beforeChar = start > 0 ? value[start - 1]! : "";
    const afterChar = end < value.length ? value[end]! : "";
    const isUnspaced = lead === "" && trail === "";

    if (isUnspaced && DIGIT_RE.test(beforeChar) && DIGIT_RE.test(afterChar)) {
      continue;
    }

    let replacement: string | undefined;
    if (hasCjk) {
      const isUnspacedAsciiToken =
        colon === ":" &&
        isUnspaced &&
        ASCII_ALNUM_RE.test(beforeChar) &&
        ASCII_ALNUM_RE.test(afterChar);
      if (!isUnspacedAsciiToken) {
        replacement = "：";
      }
    } else if (colon === "：" || lead.length > 0 || trail.length > 1) {
      replacement = afterChar ? ": " : ":";
    }

    if (replacement !== undefined && replacement !== raw) {
      result += value.slice(cursor, start) + replacement;
      cursor = end;
    }
  }

  return cursor === 0 ? value : result + value.slice(cursor);
}
