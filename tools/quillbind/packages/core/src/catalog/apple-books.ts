import {
  cleanDescription,
  cleanTitle,
  containsHan,
  normalizeDate,
  normalizeIsbn,
  normalizeLanguage,
  parseContributors,
  type Contributor,
} from "../bibliography-normalize.js";
import type { CatalogEntry, CatalogQuery } from "../catalog-model.js";
import {
  addUniqueContributor,
  buildCatalogEntry,
  cleanCatalogPerson,
  httpsCoverUrl,
  list,
  obj,
  str,
} from "./shared.js";

export type AppleBooksCountry = "us" | "jp" | "gb" | "tw" | "hk";

const JAPANESE_KANA_RE = /[\u3040-\u309f\u30a0-\u30ff]/u;
const TW_ISBN_RE = /^(?:978957|978986|978626)/;
const HK_ISBN_RE = /^(?:978962|978988)/;
const APPLE_COVER_SIZE_RE = /\/\d+x\d+bb(\.[a-z0-9]+)$/i;

export function selectAppleBooksCountry(
  query: CatalogQuery,
): AppleBooksCountry {
  const isbn = query.isbn ? normalizeIsbn(query.isbn) : undefined;
  const language = query.language
    ? normalizeLanguage(query.language)
    : undefined;
  const textSample = `${query.title ?? ""} ${query.author ?? ""}`;
  if (
    isbn?.startsWith("9784") ||
    language === "ja" ||
    language?.startsWith("ja-") ||
    JAPANESE_KANA_RE.test(textSample)
  )
    return "jp";
  if (language === "en-GB") return "gb";
  if (
    (isbn && TW_ISBN_RE.test(isbn)) ||
    language === "zh-TW" ||
    language === "zh-Hant-TW"
  )
    return "tw";
  if (
    (isbn && HK_ISBN_RE.test(isbn)) ||
    language === "zh-HK" ||
    language === "zh-Hant-HK"
  )
    return "hk";
  return "us";
}

/** Upgrade Apple Books artwork thumbnails (`60x60bb` / `100x100bb`) to `1200x1200bb`. */
export function upgradeAppleBooksCoverUrl(raw: unknown): string | undefined {
  const normalized = httpsCoverUrl(raw, true);
  if (!normalized) return undefined;
  const parsed = new URL(normalized);
  if (
    parsed.hostname.toLowerCase().endsWith(".mzstatic.com") &&
    APPLE_COVER_SIZE_RE.test(parsed.pathname)
  ) {
    parsed.pathname = parsed.pathname.replace(
      APPLE_COVER_SIZE_RE,
      "/1200x1200bb$1",
    );
    return parsed.href;
  }
  return normalized;
}

function inferAppleBooksLanguage(
  title: string,
  description: string | undefined,
  country: AppleBooksCountry,
): string | undefined {
  const sample = `${title} ${description ?? ""}`;
  if (JAPANESE_KANA_RE.test(sample)) return "ja";
  if (containsHan(title)) {
    return country === "tw" || country === "hk" ? "zh-Hant" : "zh";
  }
  if (country === "us" || country === "gb") return "en";
  return undefined;
}

function extractAppleBooksContributors(rawArtist: string): Contributor[] {
  const contributors: Contributor[] = [];
  if (!rawArtist) return contributors;
  for (const person of parseContributors(rawArtist, "aut").contributors) {
    addUniqueContributor(
      contributors,
      cleanCatalogPerson(person.name),
      person.role,
    );
  }
  return contributors;
}

function parseAppleBooksItem(
  rawItem: unknown,
  options: { country?: AppleBooksCountry; lookupIsbn?: string },
): CatalogEntry | undefined {
  const item = obj(rawItem);
  const kind = str(item.kind).toLowerCase();
  if (kind && kind !== "ebook") return undefined;

  const trackId = str(item.trackId);
  const title = cleanTitle(
    str(item.trackName) || str(item.trackCensoredName),
  ).value;
  if (!trackId || !title) return undefined;

  const country = options.country ?? "us";
  const recordUrl =
    httpsCoverUrl(item.trackViewUrl, true) ||
    `https://books.apple.com/${country}/book/id${trackId}`;
  const rawDesc = str(item.description);
  const description = rawDesc
    ? cleanDescription(rawDesc).value || undefined
    : undefined;
  const lookupIsbn = options.lookupIsbn
    ? normalizeIsbn(options.lookupIsbn)
    : undefined;

  return buildCatalogEntry(
    {
      provider: "apple-books",
      recordId: `apple-books:${trackId}`,
      recordUrl,
      title,
      contributors: extractAppleBooksContributors(str(item.artistName)),
      printIsbns: lookupIsbn ? [lookupIsbn] : [],
      electronicIsbns: [],
    },
    {
      date: normalizeDate(str(item.releaseDate)),
      language: inferAppleBooksLanguage(title, description, country),
      description,
      coverUrl: upgradeAppleBooksCoverUrl(
        item.artworkUrl100 || item.artworkUrl60,
      ),
    },
  );
}

export function parseAppleBooks(
  payload: unknown,
  options: { country?: AppleBooksCountry; lookupIsbn?: string } = {},
): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  for (const rawItem of list(obj(payload).results)) {
    const entry = parseAppleBooksItem(rawItem, options);
    if (entry) entries.push(entry);
  }
  return entries;
}
