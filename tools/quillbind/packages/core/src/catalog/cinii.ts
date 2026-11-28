import {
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
  list,
  obj,
  splitIsbdTitle,
  splitSeriesLabel,
  str,
} from "./shared.js";

function extractCiniiSeries(item: Record<string, unknown>) {
  let series: string | undefined;
  let position: string | undefined;
  for (const partOf of list(item["dcterms:isPartOf"])) {
    const label = str(obj(partOf)["dc:title"] ?? partOf);
    const parsedSeries = splitSeriesLabel(label);
    if (parsedSeries.series && !series) series = parsedSeries.series;
    if (parsedSeries.position && !position) position = parsedSeries.position;
  }
  return { series, position };
}

function extractCiniiContributors(
  item: Record<string, unknown>,
): Contributor[] {
  const contributors: Contributor[] = [];
  for (const creator of list(item["dc:creator"])) {
    for (const person of parseContributors(str(creator)).contributors)
      addUniqueContributor(
        contributors,
        cleanCatalogPerson(person.name),
        person.role,
      );
  }
  return contributors;
}

function extractCiniiIsbns(item: Record<string, unknown>): string[] {
  const printIsbns: string[] = [];
  for (const part of list(item["dcterms:hasPart"])) {
    const normalized = normalizeIsbn(str(obj(part)["@id"] ?? part));
    if (normalized && !printIsbns.includes(normalized))
      printIsbns.push(normalized);
  }
  return printIsbns;
}

function parseCiniiItem(rawItem: unknown): CatalogEntry | undefined {
  const item = obj(rawItem);
  const rawTitle = str(item.title);
  if (!rawTitle) return undefined;
  const parsedTitle = splitIsbdTitle(rawTitle);
  if (!parsedTitle.title) return undefined;

  const rawPublishers = list(item["dc:publisher"])
    .map((p) => cleanText(str(p)))
    .filter(Boolean);
  const publisher =
    rawPublishers.find(
      (p) => !/[(（]\s*(?:总经销|總經銷|発売)\s*[)）]$/u.test(p),
    ) ?? rawPublishers[0];
  const date =
    normalizeDate(str(item["prism:publicationDate"])) ??
    normalizeDate(str(item["dc:date"]));
  const { series, position } = extractCiniiSeries(item);
  const idUrl =
    str(item["@id"]) ||
    str(obj(item.link)["@id"]) ||
    "https://ci.nii.ac.jp/books/";

  return buildCatalogEntry(
    {
      provider: "cinii",
      recordId: idUrl,
      recordUrl: idUrl,
      title: parsedTitle.title,
      contributors: extractCiniiContributors(item),
      printIsbns: extractCiniiIsbns(item),
      electronicIsbns: [],
    },
    {
      subtitle: parsedTitle.subtitle,
      publisher,
      date,
      series,
      position,
      language: normalizeLanguage(str(item["dc:language"])),
    },
  );
}

export function parseCiniiJson(payload: unknown): CatalogEntry[] {
  const graph = list(obj(payload)["@graph"]);
  const channel = obj(graph[0]);
  const entries: CatalogEntry[] = [];
  for (const rawItem of list(channel.items)) {
    const entry = parseCiniiItem(rawItem);
    if (entry) entries.push(entry);
  }
  return entries;
}
