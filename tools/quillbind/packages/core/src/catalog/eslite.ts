import { load } from "cheerio";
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

const ESLITE_SN_RE = /^[a-zA-Z0-9_-]{4,40}$/;
const ESLITE_US_DATE_RE =
  /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+\d{2}:\d{2}:\d{2})?$/;
const ESLITE_SLASH_ROLE_RE =
  /\s*[/／]\s*(著|編|编|譯|译|繪|绘|編著|编著|主編|主编|圖|图|文)$/u;
const ESLITE_PROMO_RE = /【[^】]*迷誠品[^】]*】|meet\.eslite\.com/iu;
const TW_HK_ISBN_RE = /^(?:978957|978986|978626|978962|978988)/;
const CN_ISBN_RE = /^9787/;
const JAPANESE_KANA_RE = /[\u3040-\u309f\u30a0-\u30ff]/u;

export interface EsliteSearchHit {
  esliteSn: string;
  entry: CatalogEntry;
  isEbook: boolean;
}

function addEslitePeople(
  target: Contributor[],
  rawValues: unknown,
  defaultRole: ContributorRole,
) {
  for (const item of list(rawValues)) {
    const raw = str(item);
    if (!raw) continue;
    const normalized = raw.replace(ESLITE_SLASH_ROLE_RE, " $1");
    for (const person of parseContributors(normalized, defaultRole)
      .contributors) {
      addUniqueContributor(
        target,
        cleanCatalogPerson(person.name),
        person.role,
      );
    }
  }
}

function normalizeEsliteDate(raw: string): string | undefined {
  if (!raw) return undefined;
  const us = ESLITE_US_DATE_RE.exec(raw);
  if (us) {
    const isoCandidate = `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
    return normalizeDate(isoCandidate);
  }
  return normalizeDate(raw);
}

function collectEsliteIsbns(candidates: unknown[]): string[] {
  const isbns: string[] = [];
  for (const candidate of candidates) {
    const normalized = normalizeIsbn(str(candidate));
    if (normalized && !isbns.includes(normalized)) isbns.push(normalized);
  }
  return isbns;
}

function splitEsliteIsbns(
  isbnCandidates: unknown[],
  eanCandidate: unknown,
  isEbook: boolean,
): { printIsbns: string[]; electronicIsbns: string[]; allIsbns: string[] } {
  const primary = collectEsliteIsbns(isbnCandidates);
  const eanIsbn = normalizeIsbn(str(eanCandidate));
  const allIsbns =
    eanIsbn && !primary.includes(eanIsbn) ? [...primary, eanIsbn] : primary;
  if (!isEbook) {
    return { printIsbns: allIsbns, electronicIsbns: [], allIsbns };
  }
  if (eanIsbn && primary.length > 0 && !primary.includes(eanIsbn)) {
    return { printIsbns: primary, electronicIsbns: [eanIsbn], allIsbns };
  }
  return { printIsbns: [], electronicIsbns: allIsbns, allIsbns };
}

function parseEsliteSpecLanguage(
  specs: unknown,
  isbns: string[],
  title: string,
): string | undefined {
  for (const rawSpec of list(specs)) {
    const spec = obj(rawSpec);
    const tag = str(spec.tag).toLowerCase();
    const tagName = str(spec.tag_name);
    if (tag !== "language" && tagName !== "語言") continue;
    const cleaned = str(spec.name)
      .replace(/^\d+\s*[:：]\s*/, "")
      .trim();
    if (/繁體|繁体|繁中/u.test(cleaned)) return "zh-Hant";
    if (/簡體|简体|簡中/u.test(cleaned)) return "zh-Hans";
    if (/中文/u.test(cleaned)) return "zh";
    if (/日文|日語|日本語/u.test(cleaned)) return "ja";
    if (/英文|英語/u.test(cleaned)) return "en";
    const normalized = normalizeLanguage(cleaned);
    if (normalized) return normalized;
  }
  if (isbns.some((isbn) => TW_HK_ISBN_RE.test(isbn))) return "zh-Hant";
  if (
    isbns.some((isbn) => CN_ISBN_RE.test(isbn)) ||
    (containsHan(title) && !JAPANESE_KANA_RE.test(title))
  )
    return "zh";
  return undefined;
}

function extractEsliteCoverFromPhotos(photos: unknown): string | undefined {
  const candidates = list(photos)
    .map(obj)
    .filter((photo) => photo.is_active !== false)
    .sort((a, b) => Number(a.position ?? 999) - Number(b.position ?? 999));
  for (const photo of candidates) {
    for (const field of [
      photo.original_path,
      photo.large_path,
      photo.medium_path,
    ]) {
      const url = httpsCoverUrl(field);
      if (url) return url;
    }
  }
  return undefined;
}

function resolveEsliteSearchCover(raw: unknown): string | undefined {
  const pathOrUrl = str(raw);
  if (!pathOrUrl) return undefined;
  if (pathOrUrl.startsWith("/")) {
    return httpsCoverUrl(`https://s.eslite.com${pathOrUrl}`);
  }
  return httpsCoverUrl(pathOrUrl, true);
}

function cleanEsliteDescriptionHtml(rawHtml: string): string | undefined {
  if (!rawHtml.trim()) return undefined;
  const $ = load(rawHtml, undefined, false);
  $("iframe, script, style").remove();
  let seenPromo = false;
  let hasContentBeforePromo = false;
  $("p, div").each((_, el) => {
    const node = $(el);
    if (node.find("p, div").length > 0) return;
    const text = node.text().trim();
    const isPromo =
      ESLITE_PROMO_RE.test(text) ||
      node
        .find("a[href]")
        .toArray()
        .some((a) => ESLITE_PROMO_RE.test($(a).attr("href") ?? ""));
    if (isPromo) {
      seenPromo = true;
      node.remove();
      return;
    }
    if (seenPromo && hasContentBeforePromo) {
      node.remove();
      return;
    }
    if (text) hasContentBeforePromo = true;
  });
  const html = $.root().html() ?? "";
  return cleanDescription(html).value || undefined;
}

function extractEsliteProductDescription(
  product: Record<string, unknown>,
): string | undefined {
  const sections = list(product.descriptions).map(obj);
  const intro = sections.find(
    (section) =>
      Number(section.product_description_type_id) === 2 ||
      str(section.name) === "內容簡介",
  );
  const rawHtml = str(intro?.description) || str(product.short_description);
  return rawHtml ? cleanEsliteDescriptionHtml(rawHtml) : undefined;
}

function isEsliteEbook(value: unknown): boolean {
  return value === true || str(value).toLowerCase() === "true";
}

function parseEsliteSearchItem(rawHit: unknown): EsliteSearchHit | undefined {
  const hit = obj(rawHit);
  const fields = obj(hit.fields);
  const esliteSn = str(fields.eslite_sn) || str(hit.eslite_sn);
  const title = cleanTitle(str(fields.name), { suffixes: ["誠品"] }).value;
  if (!esliteSn || !ESLITE_SN_RE.test(esliteSn) || !title) return undefined;

  const contributors: Contributor[] = [];
  addEslitePeople(contributors, fields.author, "aut");
  addEslitePeople(contributors, fields.translator, "trl");
  addEslitePeople(contributors, fields.editor, "edt");
  addEslitePeople(contributors, fields.illustrator, "ill");

  const isEbook = isEsliteEbook(fields.is_ebook);
  const { printIsbns, electronicIsbns, allIsbns } = splitEsliteIsbns(
    [fields.isbn, fields.isbn10],
    fields.ean,
    isEbook,
  );
  const guid = str(hit.id);
  const recordUrl =
    httpsCoverUrl(fields.url) ||
    `https://www.eslite.com/product/${guid || esliteSn}`;
  const publisher =
    list(fields.manufacturer)
      .map((item) => cleanText(str(item)))
      .find(Boolean) || undefined;
  const rawDesc = str(fields.description);

  const entry = buildCatalogEntry(
    {
      provider: "eslite",
      recordId: `eslite:${esliteSn}`,
      recordUrl,
      title,
      contributors,
      printIsbns,
      electronicIsbns,
    },
    {
      subtitle:
        cleanText(str(fields.sub_title) || str(fields.subtitle)) || undefined,
      originalTitle: cleanText(str(fields.original_name)) || undefined,
      publisher,
      date: normalizeEsliteDate(str(fields.manufacturer_date)),
      language: parseEsliteSpecLanguage([], allIsbns, title),
      description: rawDesc
        ? cleanDescription(rawDesc).value || undefined
        : undefined,
      coverUrl: resolveEsliteSearchCover(fields.product_photo_url),
    },
  );
  return { esliteSn, entry, isEbook };
}

export function parseEsliteSearch(payload: unknown): EsliteSearchHit[] {
  const hitsNode = obj(obj(payload).hits);
  const hits: EsliteSearchHit[] = [];
  for (const rawHit of list(hitsNode.hit)) {
    const parsed = parseEsliteSearchItem(rawHit);
    if (parsed) hits.push(parsed);
  }
  return hits;
}

export function parseEsliteProduct(
  payload: unknown,
  fallbackUrl?: string,
): CatalogEntry | undefined {
  const product = obj(payload);
  const esliteSn = str(product.eslite_sn);
  const title = cleanTitle(str(product.name), { suffixes: ["誠品"] }).value;
  if (!esliteSn || !title) return undefined;

  const contributors: Contributor[] = [];
  addEslitePeople(contributors, product.author, "aut");
  addEslitePeople(contributors, product.translator, "trl");
  addEslitePeople(contributors, product.compiler, "edt");
  addEslitePeople(contributors, product.painter, "ill");

  const isEbook = isEsliteEbook(product.is_ebook);
  const { printIsbns, electronicIsbns, allIsbns } = splitEsliteIsbns(
    [product.isbn13, product.isbn10],
    product.ean,
    isEbook,
  );
  const guid = str(product.product_guid);
  const recordUrl = guid
    ? `https://www.eslite.com/product/${guid}`
    : (fallbackUrl ?? `https://www.eslite.com/product/${esliteSn}`);

  return buildCatalogEntry(
    {
      provider: "eslite",
      recordId: `eslite:${esliteSn}`,
      recordUrl,
      title,
      contributors,
      printIsbns,
      electronicIsbns,
    },
    {
      subtitle:
        cleanText(str(product.sub_title) || str(product.subtitle)) || undefined,
      originalTitle: cleanText(str(product.original_name)) || undefined,
      publisher: cleanText(str(product.supplier)) || undefined,
      date: normalizeEsliteDate(str(product.manufacturer_date)),
      language: parseEsliteSpecLanguage(
        product.product_specifications,
        allIsbns,
        title,
      ),
      description: extractEsliteProductDescription(product),
      coverUrl: extractEsliteCoverFromPhotos(product.photos),
    },
  );
}
