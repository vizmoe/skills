import {
  cleanDescription,
  cleanText,
  cleanTitle,
  normalizeDate,
  normalizeIsbn,
  normalizeLanguage,
  seriesPosition,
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
  splitIsbdTitle,
  str,
} from "./shared.js";

const onixRoles: Record<string, ContributorRole> = {
  A01: "aut",
  A03: "ant",
  A06: "ant",
  A07: "art",
  A12: "ill",
  A13: "pht",
  A35: "art",
  B01: "edt",
  B06: "trl",
  B09: "edt",
  B13: "edt",
};

function extractOpenBdIsbns(
  summary: Record<string, unknown>,
  onix: Record<string, unknown>,
): string[] {
  const isbns: string[] = [];
  for (const candidate of [
    summary.isbn,
    onix.RecordReference,
    ...list(onix.ProductIdentifier).map((id) => obj(id).IDValue),
  ]) {
    const normalized = normalizeIsbn(str(candidate));
    if (normalized && !isbns.includes(normalized)) isbns.push(normalized);
  }
  return isbns;
}

function readOnixTitleElements(
  titleDetails: unknown,
  onElement: (el: Record<string, unknown>) => void,
  onlyType01: boolean,
) {
  for (const detail of list(titleDetails)) {
    const d = obj(detail);
    if (onlyType01 && str(d.TitleType) && str(d.TitleType) !== "01") continue;
    for (const el of list(d.TitleElement)) onElement(obj(el));
  }
}

interface OpenBdTitles {
  title: string;
  subtitle?: string;
  series?: string;
  position?: string;
}

function applyOpenBdTitleElement(
  e: Record<string, unknown>,
  acc: OpenBdTitles,
) {
  const level = str(e.TitleElementLevel);
  const text = str(obj(e.TitleText).content) || str(e.TitleText);
  if (level === "01" && text && !acc.title) {
    acc.title = cleanTitle(text).value;
    const sub = str(obj(e.Subtitle).content) || str(e.Subtitle);
    if (sub) acc.subtitle = cleanText(sub) || undefined;
    acc.position = seriesPosition(str(e.PartNumber)) ?? acc.position;
    return;
  }
  if (level === "02" && text && !acc.series) {
    acc.series = cleanTitle(text, { suffixes: [] }).value || undefined;
    acc.position ??= seriesPosition(str(e.PartNumber));
  }
}

function applyOpenBdCollectionElement(
  e: Record<string, unknown>,
  acc: OpenBdTitles,
) {
  const text = str(obj(e.TitleText).content) || str(e.TitleText);
  if (text && !acc.series)
    acc.series = cleanTitle(text, { suffixes: [] }).value || undefined;
  acc.position ??= seriesPosition(str(e.PartNumber));
}

function extractOpenBdTitles(
  desc: Record<string, unknown>,
  summary: Record<string, unknown>,
): OpenBdTitles {
  const acc: OpenBdTitles = { title: "" };
  readOnixTitleElements(
    desc.TitleDetail,
    (e) => applyOpenBdTitleElement(e, acc),
    true,
  );
  for (const col of list(desc.Collection)) {
    readOnixTitleElements(
      obj(col).TitleDetail,
      (e) => applyOpenBdCollectionElement(e, acc),
      false,
    );
  }
  if (!acc.title && str(summary.title)) {
    const parsedTitle = splitIsbdTitle(str(summary.title));
    acc.title = parsedTitle.title;
    acc.subtitle ??= parsedTitle.subtitle;
  }
  if (!acc.series && str(summary.series))
    acc.series =
      cleanTitle(str(summary.series), { suffixes: [] }).value || undefined;
  if (!acc.position && str(summary.volume))
    acc.position = seriesPosition(str(summary.volume));
  return acc;
}

function extractOpenBdContributors(
  desc: Record<string, unknown>,
  summary: Record<string, unknown>,
): Contributor[] {
  const contributors: Contributor[] = [];
  for (const c of list(desc.Contributor)) {
    const node = obj(c);
    const role =
      list(node.ContributorRole)
        .map((code) => onixRoles[str(code)])
        .find(Boolean) ?? "aut";
    const person =
      str(obj(node.PersonName).content) ||
      str(node.PersonName) ||
      str(obj(node.PersonNameInverted).content) ||
      str(node.PersonNameInverted) ||
      str(obj(node.CorporateName).content) ||
      str(node.CorporateName);
    addUniqueContributor(contributors, cleanCatalogPerson(person, true), role);
  }
  if (!contributors.length && str(summary.author)) {
    for (const token of str(summary.author).split(/\s+/))
      addUniqueContributor(
        contributors,
        cleanCatalogPerson(token, true),
        "aut",
      );
  }
  return contributors;
}

function extractOpenBdLanguage(
  desc: Record<string, unknown>,
): string | undefined {
  for (const lang of list(desc.Language)) {
    const l = obj(lang);
    if (str(l.LanguageRole) && str(l.LanguageRole) !== "01") continue;
    const normalized = normalizeLanguage(str(l.LanguageCode));
    if (normalized) return normalized;
  }
  return undefined;
}

function extractOpenBdCover(
  collateral: Record<string, unknown>,
  summary: Record<string, unknown>,
): string | undefined {
  for (const resource of list(collateral.SupportingResource)) {
    const r = obj(resource);
    if (str(r.ResourceContentType) && str(r.ResourceContentType) !== "01")
      continue;
    for (const version of list(r.ResourceVersion)) {
      const candidate = httpsCoverUrl(obj(version).ResourceLink);
      if (candidate) return candidate;
    }
  }
  return httpsCoverUrl(summary.cover);
}

function extractOpenBdPublisher(
  pubDetail: Record<string, unknown>,
  summary: Record<string, unknown>,
) {
  const firstPub = list(pubDetail.Publisher)
    .map((p) => cleanText(str(obj(p).PublisherName)))
    .find(Boolean);
  const firstImprint = list(pubDetail.Imprint)
    .map((i) => cleanText(str(obj(i).ImprintName)))
    .find(Boolean);
  const publisher =
    firstPub || cleanText(str(summary.publisher)) || firstImprint || undefined;
  const imprint =
    firstImprint && firstImprint !== publisher ? firstImprint : undefined;
  return { publisher, imprint };
}

function extractOpenBdDate(
  pubDetail: Record<string, unknown>,
  summary: Record<string, unknown>,
) {
  const dates = list(pubDetail.PublishingDate).map(obj);
  const preferredDate =
    dates.find((d) => str(d.PublishingDateRole) === "01")?.Date ??
    dates.find((d) => str(d.PublishingDateRole) === "11")?.Date ??
    dates[0]?.Date ??
    summary.pubdate;
  return normalizeDate(str(preferredDate));
}

function extractOpenBdDescription(collateral: Record<string, unknown>) {
  const texts = list(collateral.TextContent).map(obj);
  const rawSynopsis =
    texts.find((t) => str(t.TextType) === "03")?.Text ??
    texts.find((t) => str(t.TextType) === "02")?.Text;
  return rawSynopsis
    ? cleanDescription(str(rawSynopsis)).value || undefined
    : undefined;
}

function parseOpenBdItem(rawItem: unknown): CatalogEntry | undefined {
  if (!rawItem || typeof rawItem !== "object") return undefined;
  const item = obj(rawItem);
  const summary = obj(item.summary);
  const onix = obj(item.onix);
  const desc = obj(onix.DescriptiveDetail);
  const pubDetail = obj(onix.PublishingDetail);
  const collateral = obj(onix.CollateralDetail);

  const { title, subtitle, series, position } = extractOpenBdTitles(
    desc,
    summary,
  );
  if (!title) return undefined;

  const isbns = extractOpenBdIsbns(summary, onix);
  const electronic = /^E[A-Z]$/i.test(str(desc.ProductForm));
  const { publisher, imprint } = extractOpenBdPublisher(pubDetail, summary);
  const recordKey = isbns[0] ?? title;

  return buildCatalogEntry(
    {
      provider: "openbd",
      recordId: `openbd:${recordKey}`,
      recordUrl: isbns[0]
        ? `https://api.openbd.jp/v1/get?isbn=${isbns[0]}`
        : "https://openbd.jp/",
      title,
      contributors: extractOpenBdContributors(desc, summary),
      printIsbns: electronic ? [] : isbns,
      electronicIsbns: electronic ? isbns : [],
    },
    {
      subtitle,
      publisher,
      imprint,
      date: extractOpenBdDate(pubDetail, summary),
      series,
      position,
      language: extractOpenBdLanguage(desc),
      description: extractOpenBdDescription(collateral),
      coverUrl: extractOpenBdCover(collateral, summary),
    },
  );
}

export function parseOpenBd(payload: unknown): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  for (const rawItem of list(payload)) {
    const entry = parseOpenBdItem(rawItem);
    if (entry) entries.push(entry);
  }
  return entries;
}
