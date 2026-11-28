import type { Element } from "@xmldom/xmldom";
import {
  cleanText,
  normalizeDate,
  normalizeIsbn,
  normalizeLanguage,
  parseContributors,
  seriesPosition,
  type Contributor,
} from "../bibliography-normalize.js";
import type { CatalogEntry } from "../catalog-model.js";
import { plainText } from "../plain-text.js";
import { attr, elements, NS, textContent, xml } from "../xml.js";
import {
  addUniqueContributor,
  buildCatalogEntry,
  childText,
  cleanCatalogPerson,
  directChildren,
  splitIsbdTitle,
  splitSeriesLabel,
} from "./shared.js";

function extractNdlResponsibility(htmlSummary: string): string | undefined {
  const lower = htmlSummary.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const open = lower.indexOf("<li>", pos);
    if (open === -1) return undefined;
    const close = lower.indexOf("</li>", open + 4);
    if (close === -1) return undefined;
    const trimmed = htmlSummary.slice(open + 4, close).trimStart();
    if (trimmed.startsWith("責任表示")) {
      const afterLabel = trimmed.slice(4).trimStart();
      if (afterLabel.startsWith(":") || afterLabel.startsWith("："))
        return afterLabel.slice(1).trimStart();
    }
    pos = close + 5;
  }
  return undefined;
}

function extractNdlContributors(item: Element): Contributor[] {
  const contributors: Contributor[] = [];
  const responsibility = extractNdlResponsibility(
    childText(item, "description"),
  );
  if (responsibility) {
    for (const person of parseContributors(plainText(responsibility))
      .contributors)
      addUniqueContributor(contributors, person.name, person.role);
  }
  if (!contributors.length) {
    for (const creator of directChildren(item, "creator", NS.dc))
      addUniqueContributor(
        contributors,
        cleanCatalogPerson(textContent(creator), true),
        "aut",
      );
  }
  return contributors;
}

function extractNdlIdentifiers(item: Element) {
  const printIsbns: string[] = [];
  let bibId = "";
  for (const idNode of directChildren(item, "identifier", NS.dc)) {
    const kind = attr(idNode, "xsi:type");
    const val = textContent(idNode).trim();
    if (/ISBN$/i.test(kind)) {
      const normalized = normalizeIsbn(val);
      if (normalized && !printIsbns.includes(normalized))
        printIsbns.push(normalized);
    } else if (/NDLBibID$/i.test(kind) && val) {
      bibId = val;
    }
  }
  return { printIsbns, bibId };
}

function parseNdlItem(item: Element): CatalogEntry | undefined {
  const dcTitle =
    directChildren(item, "title", NS.dc)[0] ?? directChildren(item, "title")[0];
  if (!dcTitle) return undefined;
  const parsedTitle = splitIsbdTitle(textContent(dcTitle));
  if (!parsedTitle.title) return undefined;

  const volumeText = childText(item, "volume", NS.dcndl).trim();
  const volumePosition = volumeText ? seriesPosition(volumeText) : undefined;
  const contributors = extractNdlContributors(item);
  const publisher = cleanText(childText(item, "publisher", NS.dc)) || undefined;
  const date =
    normalizeDate(childText(item, "issued", NS.dcterms)) ??
    normalizeDate(childText(item, "date", NS.dc));
  const seriesRaw = childText(item, "seriesTitle", NS.dcndl);
  const seriesParsed = seriesRaw ? splitSeriesLabel(seriesRaw) : {};
  const position = volumePosition ?? seriesParsed.position;
  const language = normalizeLanguage(
    childText(item, "language", NS.dcterms) ||
      childText(item, "language", NS.dc),
  );
  const { printIsbns, bibId } = extractNdlIdentifiers(item);
  const link =
    (childText(item, "guid") || childText(item, "link")).trim() ||
    "https://ndlsearch.ndl.go.jp/";

  return buildCatalogEntry(
    {
      provider: "ndl",
      recordId: bibId ? `ndl:${bibId}` : link,
      recordUrl: link,
      title: parsedTitle.title,
      contributors,
      printIsbns,
      electronicIsbns: [],
    },
    {
      subtitle: parsedTitle.subtitle,
      publisher,
      date,
      series: seriesParsed.series,
      position,
      language,
    },
  );
}

export function parseNdlOpenSearch(xmlText: string): CatalogEntry[] {
  const document = xml(xmlText, "NDL OpenSearch");
  const entries: CatalogEntry[] = [];
  for (const item of elements(document, "item")) {
    const entry = parseNdlItem(item);
    if (entry) entries.push(entry);
  }
  return entries;
}
