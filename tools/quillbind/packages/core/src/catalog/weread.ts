import {
  cleanDescription,
  cleanText,
  cleanTitle,
  containsHan,
  normalizeDate,
  normalizeIsbn,
  normalizeLanguage,
  parseContributors,
  type Contributor,
  type ContributorRole,
} from "../bibliography-normalize.js";
import type { CatalogEntry } from "../catalog-model.js";
import {
  addUniqueContributor,
  buildCatalogEntry,
  cleanCatalogPerson,
  httpsCoverUrl,
  list,
  obj,
  str,
} from "./shared.js";

const detailHashPattern = /^[a-zA-Z0-9_-]{8,64}$/;
const WEREAD_COVER_HOSTS = new Set([
  "cdn.weread.qq.com",
  "rescdn.qqmail.com",
  "wfqqreader-1252317822.image.myqcloud.com",
]);
const WEREAD_COVER_SIZE_RE = /\/(?:s|t[1-9])_([^/]+)$/;

function isWeReadCoverUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return (
    WEREAD_COVER_HOSTS.has(host) ||
    host.endsWith(".weread.qq.com") ||
    (host.endsWith(".qqmail.com") && url.pathname.includes("/weread/cover/")) ||
    (host.endsWith(".image.myqcloud.com") && url.pathname.includes("/cover/"))
  );
}

function rewriteWeReadCoverSize(
  parsed: URL,
  prefix: "t9" | "t6" | "s",
): string {
  const copy = new URL(parsed.href);
  copy.pathname = copy.pathname.replace(WEREAD_COVER_SIZE_RE, `/${prefix}_$1`);
  return copy.href;
}

/** Upgrade WeRead CDN thumbnail URLs (`/s_`, `/t1_`..`/t8_`) to high-resolution `/t9_` covers. */
export function upgradeWeReadCoverUrl(raw: unknown): string | undefined {
  const normalized = httpsCoverUrl(raw, true);
  if (!normalized) return undefined;
  const parsed = new URL(normalized);
  if (!isWeReadCoverUrl(parsed)) return normalized;
  parsed.pathname = parsed.pathname.replace(
    /\/(?:s|t[1-8])_([^/]+)$/,
    "/t9_$1",
  );
  return parsed.href;
}

/** Return prioritized WeRead cover candidates (`/t9_` first, then original, `/t6_`, `/s_` fallbacks). */
export function wereadCoverCandidateUrls(rawUrl: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return [rawUrl];
  }
  if (
    !isWeReadCoverUrl(parsed) ||
    !WEREAD_COVER_SIZE_RE.test(parsed.pathname)
  ) {
    return [rawUrl];
  }
  return [
    ...new Set([
      rewriteWeReadCoverSize(parsed, "t9"),
      parsed.href,
      rewriteWeReadCoverSize(parsed, "t6"),
      rewriteWeReadCoverSize(parsed, "s"),
    ]),
  ];
}

export function extractWeReadDetailHash(
  bookInfo: Record<string, unknown>,
): string | undefined {
  const deepLink = str(bookInfo.deepLink);
  if (deepLink) {
    try {
      const candidate = new URL(deepLink).searchParams.get("v")?.trim() ?? "";
      if (detailHashPattern.test(candidate)) return candidate;
    } catch {
      // Ignore malformed deepLink and fall back to readerLink.
    }
  }
  const readerLink = str(bookInfo.readerLink);
  const match = /\/web\/(?:reader|bookDetail)\/([a-zA-Z0-9_-]{8,64})\b/.exec(
    readerLink,
  );
  return match?.[1];
}

function addWeReadPeople(
  target: Contributor[],
  raw: string,
  defaultRole: ContributorRole,
) {
  if (!raw) return;
  for (const segment of raw.split(/[/、;；]/u)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    for (const person of parseContributors(trimmed, defaultRole).contributors) {
      addUniqueContributor(
        target,
        cleanCatalogPerson(person.name),
        person.role,
      );
    }
  }
}

function normalizeWeReadDate(raw: string): string | undefined {
  if (!raw) return undefined;
  const dateOnly = raw.replace(/\s+\d{2}:\d{2}:\d{2}$/, "");
  if (dateOnly === "1970-01-01") return undefined;
  return normalizeDate(dateOnly);
}

export function parseWeReadBookInfo(
  rawInfo: unknown,
  detailUrl?: string,
): CatalogEntry | undefined {
  const info = obj(rawInfo);
  const bookId = str(info.bookId);
  const title = cleanTitle(str(info.title)).value;
  if (!bookId || !title) return undefined;

  const contributors: Contributor[] = [];
  addWeReadPeople(contributors, str(info.author), "aut");
  addWeReadPeople(contributors, str(info.translator), "trl");

  const isbn = normalizeIsbn(str(info.isbn));
  const detailHash = extractWeReadDetailHash(info);
  const recordUrl =
    detailUrl ||
    (detailHash
      ? `https://weread.qq.com/web/bookDetail/${detailHash}`
      : "https://weread.qq.com/");
  const rawIntro = str(info.intro);
  const language =
    normalizeLanguage(str(info.language)) ??
    (containsHan(title) ? "zh" : undefined);

  return buildCatalogEntry(
    {
      provider: "weread",
      recordId: `weread:${bookId}`,
      recordUrl,
      title,
      contributors,
      printIsbns: isbn ? [isbn] : [],
      electronicIsbns: [],
    },
    {
      publisher: cleanText(str(info.publisher)) || undefined,
      date: normalizeWeReadDate(str(info.publishTime)),
      language,
      description: rawIntro
        ? cleanDescription(rawIntro).value || undefined
        : undefined,
      coverUrl: upgradeWeReadCoverUrl(info.cover),
    },
  );
}

export interface WeReadSearchHit {
  entry: CatalogEntry;
  detailHash?: string;
}

export function parseWeReadSearch(payload: unknown): WeReadSearchHit[] {
  const hits: WeReadSearchHit[] = [];
  for (const rawItem of list(obj(payload).books)) {
    const info = obj(obj(rawItem).bookInfo);
    const entry = parseWeReadBookInfo(info);
    if (!entry) continue;
    const detailHash = extractWeReadDetailHash(info);
    hits.push(detailHash ? { entry, detailHash } : { entry });
  }
  return hits;
}

function extractBalancedJsonObject(
  source: string,
  startIndex: number,
): string | undefined {
  if (source[startIndex] !== "{") return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(startIndex, i + 1);
    }
  }
  return undefined;
}

export function parseWeReadDetailHtml(
  html: string,
  detailUrl: string,
): CatalogEntry | undefined {
  const marker = /window\.__INITIAL_STATE__\s*=\s*\{/.exec(html);
  if (!marker) return undefined;
  const jsonStart = marker.index + marker[0].length - 1;
  const rawJson = extractBalancedJsonObject(html, jsonStart);
  if (!rawJson) return undefined;
  try {
    const state = obj(JSON.parse(rawJson));
    const bookInfo =
      obj(state.reader).bookInfo ?? obj(state.book).bookInfo ?? state.bookInfo;
    return parseWeReadBookInfo(bookInfo, detailUrl);
  } catch {
    return undefined;
  }
}
