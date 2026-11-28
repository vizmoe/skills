import {
  cleanDescription,
  cleanText,
  normalizeDate,
  normalizeIsbn,
  normalizeLanguage,
  parseContributors,
  type Contributor,
} from "../bibliography-normalize.js";
import type { CatalogEntry } from "../catalog-model.js";
import {
  addUniqueContributor,
  buildCatalogEntry,
  cleanCatalogPerson,
  httpsCoverUrl,
  list,
  obj,
  splitIsbdTitle,
  splitSeriesLabel,
  str,
} from "./shared.js";

function extractOlText(value: unknown): string {
  if (typeof value === "string") return value;
  return str(obj(value).value);
}

function extractOlBookContributors(
  data: Record<string, unknown>,
  edition: Record<string, unknown>,
): Contributor[] {
  const contributors: Contributor[] = [];
  const byStatement = str(data.by_statement) || str(edition.by_statement);
  if (byStatement) {
    for (const person of parseContributors(byStatement).contributors)
      addUniqueContributor(
        contributors,
        cleanCatalogPerson(person.name),
        person.role,
      );
  }
  for (const author of list(data.authors)) {
    const cleaned = cleanCatalogPerson(str(obj(author).name));
    if (
      cleaned &&
      !contributors.some((c) => c.name.toLowerCase() === cleaned.toLowerCase())
    )
      addUniqueContributor(contributors, cleaned, "aut");
  }
  return contributors;
}

function extractOlBookIsbns(
  isbn: string,
  data: Record<string, unknown>,
  edition: Record<string, unknown>,
): string[] {
  const identifiers = obj(data.identifiers);
  const printIsbns: string[] = [];
  for (const candidate of [
    isbn,
    ...list(identifiers.isbn_13),
    ...list(identifiers.isbn_10),
    ...list(edition.isbn_13),
    ...list(edition.isbn_10),
  ]) {
    const normalized = normalizeIsbn(str(candidate));
    if (normalized && !printIsbns.includes(normalized))
      printIsbns.push(normalized);
  }
  return printIsbns;
}

function extractOlBookSeries(edition: Record<string, unknown>) {
  let series: string | undefined;
  let position: string | undefined;
  for (const s of list(edition.series)) {
    const parsedSeries = splitSeriesLabel(str(s));
    if (parsedSeries.series && !series) series = parsedSeries.series;
    if (parsedSeries.position && !position) position = parsedSeries.position;
  }
  return { series, position };
}

function extractOlBookCover(
  data: Record<string, unknown>,
  edition: Record<string, unknown>,
): string | undefined {
  const coverObj = obj(data.cover);
  const editionCoverId = list(edition.covers).find(
    (id): id is number =>
      typeof id === "number" && Number.isInteger(id) && id > 0,
  );
  return (
    httpsCoverUrl(coverObj.large) ??
    httpsCoverUrl(coverObj.medium) ??
    (editionCoverId !== undefined
      ? `https://covers.openlibrary.org/b/id/${editionCoverId}-L.jpg`
      : undefined)
  );
}

export function parseOpenLibraryBooks(
  isbn: string,
  booksPayload: unknown,
  editionPayload?: unknown,
  workPayload?: unknown,
): CatalogEntry[] {
  const data = obj(obj(booksPayload)[`ISBN:${isbn}`]);
  const edition = obj(editionPayload);
  const work = obj(workPayload);
  const rawTitle = str(data.title) || str(edition.title);
  if (!rawTitle) return [];
  const parsedTitle = splitIsbdTitle(rawTitle);
  const subtitle =
    cleanText(str(data.subtitle) || str(edition.subtitle)) ||
    parsedTitle.subtitle;
  if (!parsedTitle.title) return [];

  const contributors = extractOlBookContributors(data, edition);
  const publisher =
    cleanText(str(obj(list(data.publishers)[0]).name)) ||
    cleanText(str(list(edition.publishers)[0])) ||
    undefined;
  const date = normalizeDate(
    str(data.publish_date) || str(edition.publish_date),
  );
  const printIsbns = extractOlBookIsbns(isbn, data, edition);
  const electronic = /\b(e-?book|electronic|epub|kindle)\b/i.test(
    str(edition.physical_format),
  );
  const language = list(edition.languages)
    .map((lang) =>
      normalizeLanguage(str(obj(lang).key).replace(/^\/languages\//, "")),
    )
    .find(Boolean);
  const { series, position } = extractOlBookSeries(edition);
  const rawSynopsis =
    extractOlText(edition.description) || extractOlText(work.description);
  const description = rawSynopsis
    ? cleanDescription(rawSynopsis).value || undefined
    : undefined;
  const coverUrl = extractOlBookCover(data, edition);

  const key = str(data.key) || str(edition.key) || `/isbn/${isbn}`;
  const rawUrl = str(data.url).replace(/^http:\/\//i, "https://");
  const recordUrl = rawUrl || `https://openlibrary.org${key}`;

  return [
    buildCatalogEntry(
      {
        provider: "openlibrary",
        recordId: `openlibrary:${key}`,
        recordUrl,
        title: parsedTitle.title,
        contributors,
        printIsbns: electronic ? [] : printIsbns,
        electronicIsbns: electronic ? printIsbns : [],
      },
      {
        subtitle,
        publisher,
        date,
        series,
        position,
        language,
        description,
        coverUrl,
      },
    ),
  ];
}

function extractOlDocIsbns(doc: Record<string, unknown>): string[] {
  const printIsbns: string[] = [];
  for (const candidate of list(doc.isbn)) {
    const normalized = normalizeIsbn(str(candidate));
    if (normalized && !printIsbns.includes(normalized))
      printIsbns.push(normalized);
  }
  return printIsbns;
}

function parseOpenLibrarySearchDoc(rawDoc: unknown): CatalogEntry | undefined {
  const doc = obj(rawDoc);
  const rawTitle = str(doc.title);
  if (!rawTitle) return undefined;
  const parsedTitle = splitIsbdTitle(rawTitle);
  if (!parsedTitle.title) return undefined;
  const subtitle = cleanText(str(doc.subtitle)) || parsedTitle.subtitle;

  const contributors: Contributor[] = [];
  for (const author of list(doc.author_name))
    addUniqueContributor(contributors, cleanCatalogPerson(str(author)), "aut");

  const publisher = cleanText(str(list(doc.publisher)[0])) || undefined;
  const date =
    list(doc.publish_date)
      .map((d) => normalizeDate(str(d)))
      .find(Boolean) ?? normalizeDate(str(doc.first_publish_year));
  const language = list(doc.language)
    .map((l) => normalizeLanguage(str(l)))
    .find(Boolean);
  const coverId =
    typeof doc.cover_i === "number" &&
    Number.isInteger(doc.cover_i) &&
    doc.cover_i > 0
      ? doc.cover_i
      : undefined;
  const coverUrl =
    coverId !== undefined
      ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg`
      : undefined;
  const key =
    str(doc.key) || `/search/${encodeURIComponent(parsedTitle.title)}`;
  const recordPath = key.startsWith("/") ? key : `/${key}`;

  return buildCatalogEntry(
    {
      provider: "openlibrary",
      recordId: `openlibrary:${key}`,
      recordUrl: `https://openlibrary.org${recordPath}`,
      title: parsedTitle.title,
      contributors,
      printIsbns: extractOlDocIsbns(doc),
      electronicIsbns: [],
    },
    { subtitle, publisher, date, language, coverUrl },
  );
}

export function parseOpenLibrarySearch(payload: unknown): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  for (const rawDoc of list(obj(payload).docs)) {
    const entry = parseOpenLibrarySearchDoc(rawDoc);
    if (entry) entries.push(entry);
  }
  return entries;
}
