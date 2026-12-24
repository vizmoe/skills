import { load, type CheerioAPI } from "cheerio";
import {
  cleanDescription,
  cleanText,
  cleanTitle,
  containsHan,
  findIsbns,
  normalizeDate,
  normalizeIsbn,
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

const isChineseIsbn = (isbn: string) =>
  /^(?:9787|978957|978986|978626|978962|978988)/.test(isbn);

function subjectIdFromUrl(url: string): string | undefined {
  return /\/subject\/(\d+)\b/.exec(url)?.[1];
}

function addDoubanPeople(
  target: Contributor[],
  raw: string,
  defaultRole: ContributorRole,
) {
  for (const segment of raw.split("/")) {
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

interface DoubanJsonLd {
  title?: string;
  authors: string[];
  isbn?: string;
  url?: string;
}

function extractDoubanJsonLd($: CheerioAPI): DoubanJsonLd {
  const result: DoubanJsonLd = { authors: [] };
  $("script[type='application/ld+json']").each((_, node) => {
    try {
      const data = obj(JSON.parse($(node).text()));
      const type = str(data["@type"]).replace(/^.*[/#]/, "");
      if (type !== "Book") return;
      result.title ||= str(data.name) || undefined;
      result.isbn ||= normalizeIsbn(str(data.isbn));
      result.url ||= str(data.url) || undefined;
      for (const item of list(data.author)) {
        const name = typeof item === "object" ? str(obj(item).name) : str(item);
        if (name) result.authors.push(name);
      }
    } catch {
      // Ignore malformed JSON-LD and fall back to HTML fields.
    }
  });
  return result;
}

function extractDoubanInfoMap($: CheerioAPI): Map<string, string> {
  const info = $("#info").first();
  const map = new Map<string, string>();
  if (!info.length) return map;
  const copy = load($.html(info), undefined, false);
  copy
    .root()
    .find("*")
    .addBack()
    .contents()
    .each((_, node) => {
      if (node.type === "text") node.data = node.data.replace(/\s+/g, " ");
    });
  copy("br").replaceWith("\n");
  for (const rawLine of copy.root().text().split("\n")) {
    const line = rawLine.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const colon = Math.min(
      ...[line.indexOf(":"), line.indexOf("：")].filter((i) => i > 0),
    );
    if (!Number.isFinite(colon)) continue;
    const label = line.slice(0, colon).replace(/\s+/g, "");
    const value = line.slice(colon + 1).trim();
    if (label && value && !map.has(label)) map.set(label, value);
  }
  return map;
}

function extractDoubanIntro($: CheerioAPI): string | undefined {
  const full = $("#link-report .all .intro").first();
  const target = full.length ? full : $("#link-report .intro").first();
  if (!target.length) return undefined;
  const copy = load($.html(target), undefined, false);
  copy("style, script, a.a_show_full").remove();
  const rawHtml = copy.root().html() ?? "";
  return cleanDescription(rawHtml).value || undefined;
}

export function parseDoubanHtml(html: string, pageUrl: string): CatalogEntry[] {
  const $ = load(html);
  const ld = extractDoubanJsonLd($);
  const info = extractDoubanInfoMap($);

  const headingTitle = str(
    $("h1 span[property='v:itemreviewed']").first().text(),
  );
  const rawTitle = ld.title || headingTitle;
  const title = cleanTitle(rawTitle, { suffixes: ["豆瓣"] }).value;
  if (!title) return [];

  const contributors: Contributor[] = [];
  const rawAuthor = info.get("作者");
  if (rawAuthor) addDoubanPeople(contributors, rawAuthor, "aut");
  else {
    for (const name of ld.authors) addDoubanPeople(contributors, name, "aut");
  }
  const rawTranslator = info.get("译者");
  if (rawTranslator) addDoubanPeople(contributors, rawTranslator, "trl");

  const isbns: string[] = [];
  if (ld.isbn) isbns.push(ld.isbn);
  const rawInfoIsbn = info.get("ISBN") ?? info.get("isbn");
  if (rawInfoIsbn) {
    for (const found of findIsbns(rawInfoIsbn).valid) {
      if (!isbns.includes(found)) isbns.push(found);
    }
  }

  const subjectId =
    subjectIdFromUrl(pageUrl) ??
    (ld.url ? subjectIdFromUrl(ld.url) : undefined);
  const recordUrl = subjectId
    ? `https://book.douban.com/subject/${subjectId}/`
    : pageUrl;
  const recordId = subjectId
    ? `douban:${subjectId}`
    : `douban:${isbns[0] ?? title}`;

  const publisher = cleanText(info.get("出版社") ?? "") || undefined;
  const rawImprint = cleanText(info.get("出品方") ?? "") || undefined;
  const imprint =
    rawImprint && rawImprint !== publisher ? rawImprint : undefined;
  const rawSeries = info.get("丛书");
  const series = rawSeries
    ? cleanTitle(rawSeries, { suffixes: [] }).value || undefined
    : undefined;
  const rawDate = info.get("出版年") ?? info.get("出版时间") ?? "";
  const rawCover =
    str($("#mainpic img").first().attr("src")) ||
    str($("meta[property='og:image']").attr("content"));
  const language =
    isbns.some(isChineseIsbn) || containsHan(title) ? "zh" : undefined;

  return [
    buildCatalogEntry(
      {
        provider: "douban",
        recordId,
        recordUrl,
        title,
        contributors,
        printIsbns: isbns,
        electronicIsbns: [],
      },
      {
        subtitle: cleanText(info.get("副标题") ?? "") || undefined,
        originalTitle: cleanText(info.get("原作名") ?? "") || undefined,
        publisher,
        imprint,
        date: normalizeDate(rawDate),
        series,
        language,
        description: extractDoubanIntro($),
        coverUrl: httpsCoverUrl(rawCover),
      },
    ),
  ];
}

export interface DoubanSearchHit {
  id: string;
  title: string;
  cardSubtitle: string;
  url: string;
}

export function parseDoubanRexxarSearch(payload: unknown): DoubanSearchHit[] {
  const items = list(obj(obj(payload).subjects).items);
  const hits: DoubanSearchHit[] = [];
  for (const rawItem of items) {
    const target = obj(obj(rawItem).target);
    const id = str(target.id);
    const title = cleanTitle(str(target.title), { suffixes: ["豆瓣"] }).value;
    if (!id || !/^\d+$/.test(id) || !title) continue;
    hits.push({
      id,
      title,
      cardSubtitle: str(target.card_subtitle),
      url: `https://book.douban.com/subject/${id}/`,
    });
  }
  return hits;
}

export function parseDoubanRexxarBook(
  payload: unknown,
): CatalogEntry | undefined {
  const data = obj(payload);
  const id = str(data.id);
  const title = cleanTitle(str(data.title), { suffixes: ["豆瓣"] }).value;
  if (!id || !title) return undefined;

  const contributors: Contributor[] = [];
  for (const author of list(data.author))
    addDoubanPeople(contributors, str(author), "aut");
  for (const translator of list(data.translator))
    addDoubanPeople(contributors, str(translator), "trl");

  const isbns: string[] = [];
  for (const candidate of [data.isbn13, data.isbn, data.isbn10]) {
    const normalized = normalizeIsbn(str(candidate));
    if (normalized && !isbns.includes(normalized)) isbns.push(normalized);
  }

  const publisher =
    list(data.press)
      .map((item) => cleanText(str(item)))
      .find(Boolean) || undefined;
  const date = list(data.pubdate)
    .map((item) => normalizeDate(str(item)))
    .find(Boolean);
  const subtitle =
    cleanText(
      str(data.book_subtitle) ||
        list(data.subtitle)
          .map((item) => str(item))
          .find(Boolean) ||
        "",
    ) || undefined;
  const rawSeries = str(obj(data.book_series).title);
  const series = rawSeries
    ? cleanTitle(rawSeries, { suffixes: [] }).value || undefined
    : undefined;
  const rawCover = str(obj(data.pic).large) || str(data.cover_url);
  const rawIntro = str(data.intro);
  const language =
    isbns.some(isChineseIsbn) || containsHan(title) ? "zh" : undefined;

  return buildCatalogEntry(
    {
      provider: "douban",
      recordId: `douban:${id}`,
      recordUrl: `https://book.douban.com/subject/${id}/`,
      title,
      contributors,
      printIsbns: isbns,
      electronicIsbns: [],
    },
    {
      subtitle,
      originalTitle: cleanText(str(data.origin_title)) || undefined,
      publisher,
      date,
      series,
      language,
      description: rawIntro
        ? cleanDescription(rawIntro).value || undefined
        : undefined,
      coverUrl: httpsCoverUrl(rawCover),
    },
  );
}
