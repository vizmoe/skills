import { object } from "./tag-vocabulary.ts";
import type { BibliographyRules } from "./rules.ts";
import {
  formatUnknownValue,
  readEvidenceJson,
  type AuditIssue,
} from "./audit-shared.ts";
import type { EpubOpfSummary } from "./audit-epub-opf.ts";

const CJK_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LATIN_SCRIPT_RE = /\p{Script=Latin}/u;
const PROTECTED_SPAN_RE = /(?:https?|ftp):\/\/\S+|mailto:\S+|urn:\S+|::/giu;
const COLON_RUN_RE = /([ \t]*)([:：])([ \t]*)/gu;
const DIGIT_RE = /\d/u;
const ASCII_ALNUM_RE = /[A-Za-z0-9]/u;
const SUBTITLE_LOCK_ORIGINS = new Set(["catalog-lock", "edition-lock"]);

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
 * double colons, times, ratios, or numeral ranges.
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

function normalizeSpacing(value: string): string {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

export function auditSubtitleDisposition(
  item: Record<string, unknown>,
  label: string,
  bibRules: BibliographyRules,
): { issues: AuditIssue[]; hasValidDisposition: boolean } {
  const raw = item.subtitleDisposition;
  if (raw === undefined) return { issues: [], hasValidDisposition: false };

  if (typeof raw === "string") {
    const rule = Object.hasOwn(bibRules.subtitleDispositions, raw)
      ? bibRules.subtitleDispositions[raw]
      : undefined;
    if (!rule) {
      return {
        issues: [
          {
            code: "UNKNOWN_SUBTITLE_DISPOSITION",
            item: label,
            disposition: raw,
          },
        ],
        hasValidDisposition: false,
      };
    }
    return {
      issues: rule.requiresReason
        ? [
            {
              code: "MISSING_SUBTITLE_DISPOSITION_REASON",
              item: label,
              disposition: raw,
            },
          ]
        : [],
      hasValidDisposition: !rule.requiresReason,
    };
  }

  if (!object(raw) || typeof raw.disposition !== "string") {
    return {
      issues: [
        {
          code: "UNKNOWN_SUBTITLE_DISPOSITION",
          item: label,
          disposition: object(raw)
            ? formatUnknownValue(raw.disposition)
            : formatUnknownValue(raw),
        },
      ],
      hasValidDisposition: false,
    };
  }

  const disp = raw.disposition;
  const rule = Object.hasOwn(bibRules.subtitleDispositions, disp)
    ? bibRules.subtitleDispositions[disp]
    : undefined;
  if (!rule) {
    return {
      issues: [
        {
          code: "UNKNOWN_SUBTITLE_DISPOSITION",
          item: label,
          disposition: disp,
        },
      ],
      hasValidDisposition: false,
    };
  }

  const issues: AuditIssue[] = [];
  if (
    rule.requiresReason &&
    (typeof raw.reason !== "string" || !raw.reason.trim())
  ) {
    issues.push({
      code: "MISSING_SUBTITLE_DISPOSITION_REASON",
      item: label,
      disposition: disp,
    });
  }
  return { issues, hasValidDisposition: issues.length === 0 };
}

function collectSubtitleLockPaths(item: Record<string, unknown>): string[] {
  const seen = new Set<string>();
  const addPath = (raw: unknown) => {
    if (typeof raw === "string" && raw.trim()) seen.add(raw.trim());
  };
  addPath(item.catalogLock);
  addPath(item.editionLock);
  if (
    object(item.synopsis) &&
    typeof item.synopsis.origin === "string" &&
    SUBTITLE_LOCK_ORIGINS.has(item.synopsis.origin)
  ) {
    addPath(item.synopsis.lockPath);
  }
  return [...seen];
}

export interface LockSubtitle {
  subtitle: string;
  lockPath: string;
}

export async function extractLockSubtitles(
  item: Record<string, unknown>,
): Promise<LockSubtitle[]> {
  const lockPaths = collectSubtitleLockPaths(item);
  if (lockPaths.length === 0) return [];
  const results: LockSubtitle[] = [];
  const seenSubtitles = new Set<string>();
  for (const lockPath of lockPaths) {
    const loaded = await readEvidenceJson(lockPath);
    if (!loaded.ok) continue;
    const meta = object(loaded.value.metadata) ? loaded.value.metadata : null;
    const rawSub =
      meta && typeof meta.subtitle === "string" ? meta.subtitle : "";
    const subtitle = normalizeSpacing(rawSub);
    if (!subtitle) continue;
    const key = subtitle.toLowerCase();
    if (seenSubtitles.has(key)) continue;
    seenSubtitles.add(key);
    results.push({ subtitle, lockPath });
  }
  return results;
}

async function resolveSubtitleCandidatesViaZhconvert(
  item: Record<string, unknown>,
  lockSubtitle: string,
): Promise<string[]> {
  const candidates = [lockSubtitle];
  if (typeof item.zhconvertLock !== "string" || !item.zhconvertLock.trim()) {
    return candidates;
  }
  const loaded = await readEvidenceJson(item.zhconvertLock);
  if (!loaded.ok) return candidates;
  const sourceFields = object(loaded.value.sourceFields)
    ? loaded.value.sourceFields
    : null;
  const fields = object(loaded.value.fields) ? loaded.value.fields : null;
  if (!sourceFields || !fields) return candidates;

  const normSub = normalizeSpacing(lockSubtitle);
  if (
    typeof sourceFields.subtitle === "string" &&
    typeof fields.subtitle === "string" &&
    normalizeSpacing(sourceFields.subtitle) === normSub
  ) {
    candidates.push(normalizeSpacing(fields.subtitle));
  }
  if (
    typeof sourceFields.title === "string" &&
    typeof fields.title === "string" &&
    normalizeSpacing(sourceFields.title).includes(normSub)
  ) {
    const convertedTitle = normalizeSubtitleColon(
      normalizeSpacing(fields.title),
    );
    const sep = CJK_SCRIPT_RE.test(convertedTitle) ? "：" : ": ";
    const idx = convertedTitle.indexOf(sep);
    if (idx !== -1) {
      const convertedSub = convertedTitle.slice(idx + sep.length).trim();
      if (convertedSub) candidates.push(convertedSub);
    }
  }
  return candidates;
}

function titleHasSubtitleAfterColon(
  opfTitle: string,
  subtitle: string,
): boolean {
  const normalizedTitle = normalizeSubtitleColon(normalizeSpacing(opfTitle));
  const normalizedSub = normalizeSubtitleColon(normalizeSpacing(subtitle));
  if (!normalizedSub) return true;
  const isCjk = CJK_SCRIPT_RE.test(normalizedTitle);
  const sep = isCjk ? "：" : ": ";
  const needle = `${sep}${normalizedSub}`;
  if (isCjk) return normalizedTitle.includes(needle);
  return normalizedTitle.toLowerCase().includes(needle.toLowerCase());
}

export async function auditStandaloneOpfSubtitles(options: {
  opf: EpubOpfSummary;
  outputPath: string;
  lockSubtitles: LockSubtitle[];
  hasValidDisposition: boolean;
  item: Record<string, unknown>;
  label: string;
}): Promise<AuditIssue[]> {
  const { opf, outputPath, lockSubtitles, hasValidDisposition, item, label } =
    options;
  const issues: AuditIssue[] = [];
  const opfTitle = (opf.titles[0] ?? "").normalize("NFC").trim();

  if (opfTitle) {
    const normalizedTitle = normalizeSubtitleColon(opfTitle);
    if (normalizedTitle !== opfTitle) {
      issues.push({
        code: "TITLE_SUBTITLE_COLON_FORMAT",
        item: label,
        path: outputPath,
        actual: opfTitle,
        expected: normalizedTitle,
      });
    }
  }

  if (lockSubtitles.length === 0 || hasValidDisposition) return issues;

  for (const entry of lockSubtitles) {
    const candidates = await resolveSubtitleCandidatesViaZhconvert(
      item,
      entry.subtitle,
    );
    const matched = candidates.some((candidate) =>
      titleHasSubtitleAfterColon(opfTitle, candidate),
    );
    if (!matched) {
      issues.push({
        code: "SUBTITLE_MISSING_FROM_TITLE",
        item: label,
        path: outputPath,
        lockPath: entry.lockPath,
        expectedSubtitle: entry.subtitle,
        actual: opfTitle,
      });
    }
  }
  return issues;
}
