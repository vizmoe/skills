import type { Document, Element } from "@xmldom/xmldom";
import {
  cleanDescription,
  cleanText,
  cleanTitle,
  containsHan,
  findIsbns,
  normalizeDate,
  normalizeLanguage,
  seriesPosition,
  type Contributor,
  type ContributorRole,
} from "../bibliography-normalize.js";
import type { CatalogEntry } from "../catalog-model.js";
import { attr, elements, NS, textContent, xml } from "../xml.js";
import {
  addUniqueContributor,
  buildCatalogEntry,
  childText,
  cleanCatalogPerson,
  directChildren,
  splitSeriesLabel,
  stripTrailingPunct,
} from "./shared.js";

const modsRoles: [RegExp, ContributorRole][] = [
  [/^(?:aut|cre|author|creator|writer)$/i, "aut"],
  [/^(?:trl|translator)$/i, "trl"],
  [/^(?:edt|editor)$/i, "edt"],
  [/^(?:ill|illustrator)$/i, "ill"],
  [/^(?:pht|photographer)$/i, "pht"],
  [/^(?:art|artist)$/i, "art"],
  [/^(?:ant|bibliographic antecedent)$/i, "ant"],
];

/** Prefer native/non-Latn MARC-880 elements when an `altRepGroup` pairs vernacular CJK with transliteration. */
function preferNativeGroup(nodes: Element[]): Element[] {
  const nativeGroups = new Set<string>();
  for (const node of nodes) {
    const group = attr(node, "altRepGroup");
    const script = attr(node, "script").toLowerCase();
    if (group && (script !== "latn" || containsHan(textContent(node))))
      nativeGroups.add(group);
  }
  return nodes.filter((node) => {
    const group = attr(node, "altRepGroup");
    const script = attr(node, "script").toLowerCase();
    return !(group && script === "latn" && nativeGroups.has(group));
  });
}

function extractModsTitleInfo(mods: Element) {
  const titleInfos = preferNativeGroup(
    directChildren(mods, "titleInfo", NS.mods),
  );
  const primaryTitle = titleInfos.find((node) => !attr(node, "type"));
  if (!primaryTitle) return undefined;
  const rawTitle = stripTrailingPunct(
    childText(primaryTitle, "title", NS.mods),
    "/=:;,",
  );
  const title = cleanTitle(rawTitle).value;
  if (!title) return undefined;
  const rawSub = stripTrailingPunct(
    childText(primaryTitle, "subTitle", NS.mods),
    "/=:;,",
  );
  const subtitle = cleanText(rawSub) || undefined;
  const partNumber = seriesPosition(
    childText(primaryTitle, "partNumber", NS.mods),
  );
  const uniformTitle = titleInfos.find(
    (node) => attr(node, "type") === "uniform",
  );
  const originalTitle = uniformTitle
    ? cleanText(childText(uniformTitle, "title", NS.mods)) || undefined
    : undefined;
  return { title, subtitle, partNumber, originalTitle };
}

function extractModsContributors(mods: Element): Contributor[] {
  const contributors: Contributor[] = [];
  for (const nameNode of preferNativeGroup(
    directChildren(mods, "name", NS.mods),
  )) {
    const type = attr(nameNode, "type");
    const nameParts = directChildren(nameNode, "namePart", NS.mods)
      .filter(
        (part) => !["date", "termsOfAddress"].includes(attr(part, "type")),
      )
      .map((part) => textContent(part).trim())
      .filter(Boolean);
    const cleaned = cleanCatalogPerson(
      nameParts.join(" "),
      type === "personal",
    );
    const roleTerms = elements(nameNode, "roleTerm", NS.mods).map((el) =>
      textContent(el).trim(),
    );
    const role =
      roleTerms
        .map((term) => modsRoles.find(([pattern]) => pattern.test(term))?.[1])
        .find(Boolean) ?? "aut";
    addUniqueContributor(contributors, cleaned, role);
  }
  return contributors;
}

function extractModsOrigin(mods: Element) {
  let publisher: string | undefined;
  let date: string | undefined;
  for (const origin of preferNativeGroup(
    directChildren(mods, "originInfo", NS.mods),
  )) {
    if (!publisher) {
      const rawPub = stripTrailingPunct(
        childText(origin, "publisher", NS.mods),
        ",;:",
      );
      publisher = cleanText(rawPub) || undefined;
    }
    if (!date) {
      date = directChildren(origin, "dateIssued", NS.mods)
        .filter((node) => attr(node, "point") !== "end")
        .map((node) => normalizeDate(textContent(node)))
        .find(Boolean);
    }
  }
  return { publisher, date };
}

function extractModsSeries(mods: Element, initialPosition: string | undefined) {
  let series: string | undefined;
  let position = initialPosition;
  for (const related of directChildren(mods, "relatedItem", NS.mods)) {
    if (attr(related, "type") !== "series") continue;
    const st = preferNativeGroup(
      directChildren(related, "titleInfo", NS.mods),
    )[0];
    if (!st) continue;
    const rawSeries = stripTrailingPunct(childText(st, "title", NS.mods), ";,");
    const parsedSeries = splitSeriesLabel(rawSeries);
    series ??= parsedSeries.series;
    position ??=
      seriesPosition(childText(st, "partNumber", NS.mods)) ??
      parsedSeries.position;
  }
  return { series, position };
}

function extractModsIsbns(mods: Element) {
  const printIsbns: string[] = [];
  const electronicIsbns: string[] = [];
  for (const idNode of directChildren(mods, "identifier", NS.mods)) {
    if (attr(idNode, "type").toLowerCase() !== "isbn") continue;
    if (attr(idNode, "invalid") === "yes") continue;
    const raw = `${textContent(idNode)} ${attr(idNode, "qualifier")}`;
    const isEbook = /\b(e-?book|electronic|online|epub|pdf|kindle)\b/i.test(
      raw,
    );
    const target = isEbook ? electronicIsbns : printIsbns;
    for (const isbn of findIsbns(raw).valid) {
      if (!target.includes(isbn)) target.push(isbn);
    }
  }
  return { printIsbns, electronicIsbns };
}

function parseLocModsItem(
  document: Document,
  mods: Element,
): CatalogEntry | undefined {
  const titleInfo = extractModsTitleInfo(mods);
  if (!titleInfo) return undefined;
  const { title, subtitle, partNumber, originalTitle } = titleInfo;
  const contributors = extractModsContributors(mods);
  const { publisher, date } = extractModsOrigin(mods);
  const language = elements(mods, "languageTerm", NS.mods)
    .map((el) => normalizeLanguage(textContent(el)))
    .find(Boolean);
  const abstractText = directChildren(mods, "abstract", NS.mods)
    .map((el) => cleanDescription(textContent(el)).value)
    .find(Boolean);
  const { series, position } = extractModsSeries(mods, partNumber);
  const { printIsbns, electronicIsbns } = extractModsIsbns(mods);

  const recordInfo = directChildren(mods, "recordInfo", NS.mods)[0];
  const lccn = recordInfo
    ? childText(recordInfo, "recordIdentifier", NS.mods).trim()
    : "";
  const recordPosition = elements(document, "recordPosition", NS.srw)[0];
  const id =
    lccn || (recordPosition ? textContent(recordPosition).trim() : "1");

  return buildCatalogEntry(
    {
      provider: "loc",
      recordId: `loc:${id}`,
      recordUrl: lccn
        ? `https://lccn.loc.gov/${encodeURIComponent(lccn)}`
        : "https://catalog.loc.gov/",
      title,
      contributors,
      printIsbns,
      electronicIsbns,
    },
    {
      subtitle,
      originalTitle: originalTitle !== title ? originalTitle : undefined,
      publisher,
      date,
      series,
      position,
      language,
      description: abstractText,
    },
  );
}

export function parseLocSruMods(xmlText: string): CatalogEntry[] {
  const document = xml(xmlText, "LoC SRU MODS");
  const entries: CatalogEntry[] = [];
  for (const mods of elements(document, "mods", NS.mods)) {
    const entry = parseLocModsItem(document, mods);
    if (entry) entries.push(entry);
  }
  return entries;
}
