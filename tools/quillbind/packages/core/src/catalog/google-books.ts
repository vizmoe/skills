import {
  cleanDescription,
  cleanText,
  cleanTitle,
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
  str,
} from "./shared.js";

function extractGoogleBooksIsbns(info: Record<string, unknown>): string[] {
  const isbns: string[] = [];
  for (const id of list(info.industryIdentifiers)) {
    const entry = obj(id);
    if (!/^ISBN_1[03]$/i.test(str(entry.type))) continue;
    const normalized = normalizeIsbn(str(entry.identifier));
    if (normalized && !isbns.includes(normalized)) isbns.push(normalized);
  }
  return isbns;
}

function extractGoogleBooksCover(
  info: Record<string, unknown>,
): string | undefined {
  const imageLinks = obj(info.imageLinks);
  const rawCover =
    str(imageLinks.extraLarge) ||
    str(imageLinks.large) ||
    str(imageLinks.medium) ||
    str(imageLinks.small) ||
    str(imageLinks.thumbnail);
  return httpsCoverUrl(
    rawCover,
    /^http:\/\/(?:books\.google\.com|books\.googleusercontent\.com)\//i.test(
      rawCover,
    ),
  );
}

function extractGoogleContributors(
  info: Record<string, unknown>,
): Contributor[] {
  const contributors: Contributor[] = [];
  for (const author of list(info.authors)) {
    for (const person of parseContributors(str(author)).contributors)
      addUniqueContributor(
        contributors,
        cleanCatalogPerson(person.name),
        person.role,
      );
  }
  return contributors;
}

function parseGoogleBooksItem(rawItem: unknown): CatalogEntry | undefined {
  const item = obj(rawItem);
  const info = obj(item.volumeInfo);
  const sale = obj(item.saleInfo);
  const rawTitle = str(info.title);
  if (!rawTitle) return undefined;
  const title = cleanTitle(rawTitle).value;
  if (!title) return undefined;

  const isbns = extractGoogleBooksIsbns(info);
  const electronic = sale.isEbook === true;
  const id = str(item.id) || isbns[0] || title;
  const rawLink = str(info.canonicalVolumeLink) || str(info.infoLink);
  const recordUrl = rawLink
    ? rawLink.replace(/^http:\/\//i, "https://")
    : `https://books.google.com/books?id=${encodeURIComponent(id)}`;
  const rawDescription = str(info.description);

  return buildCatalogEntry(
    {
      provider: "google-books",
      recordId: `google-books:${id}`,
      recordUrl,
      title,
      contributors: extractGoogleContributors(info),
      printIsbns: electronic ? [] : isbns,
      electronicIsbns: electronic ? isbns : [],
    },
    {
      subtitle: cleanText(str(info.subtitle)) || undefined,
      publisher: cleanText(str(info.publisher)) || undefined,
      date: normalizeDate(str(info.publishedDate)),
      language: normalizeLanguage(str(info.language)),
      description: rawDescription
        ? cleanDescription(rawDescription).value || undefined
        : undefined,
      coverUrl: extractGoogleBooksCover(info),
    },
  );
}

export function parseGoogleBooks(payload: unknown): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  for (const rawItem of list(obj(payload).items)) {
    const entry = parseGoogleBooksItem(rawItem);
    if (entry) entries.push(entry);
  }
  return entries;
}
