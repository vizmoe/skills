import { validIsbn } from "../config.js";
import { fail } from "../errors.js";
import { sha256 } from "../hash.js";
import type { PdfSpec } from "../pdf-model.js";
import { relative, shell } from "../xhtml.js";
import { escapeXml as e, NS, xml } from "../xml.js";

export interface NavItem {
  title: string;
  href: string;
  children: NavItem[];
}

export interface EpubManifestItem {
  id: string;
  href: string;
  mediaType: string;
  properties?: string[];
}

export interface EpubLabels {
  cover: string;
  titlepage: string;
  colophon: string;
  toc: string;
  notes: string;
  startOfText: string;
}

export function epubLabelsForLanguage(lang: string): {
  isZh: boolean;
  labels: EpubLabels;
} {
  const isZh = lang.toLowerCase().startsWith("zh");
  if (!isZh) {
    return {
      isZh: false,
      labels: {
        cover: "Cover",
        titlepage: "Title Page",
        colophon: "Colophon",
        toc: "Contents",
        notes: "Notes",
        startOfText: "Start of text",
      },
    };
  }
  const isHant = /hant|tw|hk|mo/i.test(lang);
  return {
    isZh: true,
    labels: {
      cover: "封面",
      titlepage: "扉页",
      colophon: isHant ? "版權頁" : "版权信息",
      toc: isHant ? "目錄" : "目录",
      notes: isHant ? "註釋" : "注释",
      startOfText: "正文",
    },
  };
}

export function renderNavList(items: NavItem[], fromDoc: string): string {
  const listItems = items
    .map((item) => {
      const subList = item.children.length
        ? renderNavList(item.children, fromDoc)
        : "";
      return `<li><a href="${e(relative(fromDoc, item.href))}">${e(item.title)}</a>${subList}</li>`;
    })
    .join("");
  return `<ol>${listItems}</ol>`;
}

export function mediaTypeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    default:
      fail("UNSUPPORTED_IMAGE", `Unsupported image extension: ${ext}`);
  }
}

interface FrontmatterRenderArgs {
  spec: PdfSpec;
  lang: string;
  isZh: boolean;
  labels: EpubLabels;
  frontStyles: string[];
  registerImage: (
    srcPath: string,
    isCover?: boolean,
  ) => Promise<{ id: string; href: string; mediaType: string }>;
  set: (p: string, v: string | Uint8Array) => void;
  manifestItems: EpubManifestItem[];
  spineIds: string[];
  spinePaths: string[];
}

async function renderCoverDocument(
  args: FrontmatterRenderArgs,
): Promise<boolean> {
  const {
    spec,
    lang,
    frontStyles,
    registerImage,
    set,
    manifestItems,
    spineIds,
    spinePaths,
  } = args;
  if (!spec.frontmatter.coverImage) return false;
  const coverImg = await registerImage(spec.frontmatter.coverImage, true);
  const coverAlt =
    spec.frontmatter.coverAlt?.trim() ||
    `${spec.metadata.title} — ${spec.metadata.authors.join(", ")}`;
  const coverXhtml = shell(
    spec.metadata.title,
    lang,
    `<main epub:type="cover"><figure><img src="${e(relative("EPUB/cover.xhtml", coverImg.href))}" alt="${e(coverAlt)}"/></figure></main>`,
    frontStyles,
    ' class="cover-document single-column" dir="ltr"',
  );
  xml(coverXhtml, "EPUB/cover.xhtml");
  set("EPUB/cover.xhtml", coverXhtml);
  manifestItems.push({
    id: "cover-page",
    href: "cover.xhtml",
    mediaType: "application/xhtml+xml",
  });
  spineIds.push("cover-page");
  spinePaths.push("EPUB/cover.xhtml");
  return true;
}

function renderTitlepageDocument(args: FrontmatterRenderArgs): boolean {
  const {
    spec,
    lang,
    isZh,
    frontStyles,
    set,
    manifestItems,
    spineIds,
    spinePaths,
  } = args;
  const includeTitlepage = spec.frontmatter.includeTitlepage !== false;
  if (!includeTitlepage) return false;
  const tp = spec.frontmatter.titlepage ?? {
    title: spec.metadata.title,
    authors: spec.metadata.authors,
    translators: spec.metadata.translators,
    publisher: spec.metadata.publisher,
  };
  const tpLines: string[] = [`<h1>${e(tp.title)}</h1>`];
  if (tp.subtitle?.trim()) {
    tpLines.push(`<p class="chapter-subtitle">${e(tp.subtitle.trim())}</p>`);
  }
  if (tp.authors.length) {
    tpLines.push(`<p class="chapter-byline">${e(tp.authors.join(" · "))}</p>`);
  }
  if (tp.translators?.length) {
    const trLabel = isZh
      ? `${tp.translators.join("、")} 译`
      : `Translated by ${tp.translators.join(", ")}`;
    tpLines.push(`<p>${e(trLabel)}</p>`);
  }
  for (const extra of tp.extraLines ?? []) {
    if (extra.trim()) tpLines.push(`<p>${e(extra.trim())}</p>`);
  }
  const pubLine = [tp.publisher, tp.imprint].filter(Boolean).join(" · ");
  if (pubLine) tpLines.push(`<p>${e(pubLine)}</p>`);

  const titlepageXhtml = shell(
    tp.title,
    lang,
    `<main epub:type="frontmatter"><section epub:type="titlepage" class="titlepage-box">${tpLines.join("")}</section></main>`,
    frontStyles,
    ' class="single-column" dir="ltr"',
  );
  xml(titlepageXhtml, "EPUB/titlepage.xhtml");
  set("EPUB/titlepage.xhtml", titlepageXhtml);
  manifestItems.push({
    id: "titlepage",
    href: "titlepage.xhtml",
    mediaType: "application/xhtml+xml",
  });
  spineIds.push("titlepage");
  spinePaths.push("EPUB/titlepage.xhtml");
  return true;
}

function shouldEmitColophonDocument(spec: PdfSpec): boolean {
  if (spec.frontmatter.includeColophon === true) return true;
  if (spec.frontmatter.includeColophon === false) return false;
  return Boolean(
    spec.frontmatter.colophon ||
    spec.metadata.publisher ||
    (spec.metadata.isbn && validIsbn(spec.metadata.isbn)),
  );
}

function appendUniqueColophonLine(
  raw: string | undefined,
  seen: Set<string>,
  lines: string[],
): void {
  const trimmed = raw?.trim();
  if (!trimmed) return;
  const key = trimmed.replace(/\s+/gu, " ").toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  lines.push(`<p>${e(trimmed)}</p>`);
}

function buildColophonLines(spec: PdfSpec, colophonLabel: string): string[] {
  const col = spec.frontmatter.colophon;
  const colLines: string[] = [`<h1>${e(colophonLabel)}</h1>`];
  const seen = new Set<string>();
  appendUniqueColophonLine(spec.metadata.title, seen, colLines);
  appendUniqueColophonLine(col?.copyright, seen, colLines);
  appendUniqueColophonLine(
    col?.publisher?.trim() ?? spec.metadata.publisher?.trim(),
    seen,
    colLines,
  );
  appendUniqueColophonLine(col?.edition, seen, colLines);
  const isbnVal = col?.isbn?.trim() ?? spec.metadata.isbn?.trim();
  if (isbnVal) {
    const formattedIsbn = /^isbn\b/iu.test(isbnVal)
      ? isbnVal
      : `ISBN ${isbnVal}`;
    appendUniqueColophonLine(formattedIsbn, seen, colLines);
  }
  for (const line of col?.lines ?? []) {
    appendUniqueColophonLine(line, seen, colLines);
  }
  return colLines;
}

function renderColophonDocument(args: FrontmatterRenderArgs): void {
  const {
    spec,
    lang,
    labels,
    frontStyles,
    set,
    manifestItems,
    spineIds,
    spinePaths,
  } = args;
  if (!shouldEmitColophonDocument(spec)) return;
  const colLines = buildColophonLines(spec, labels.colophon);
  const colophonXhtml = shell(
    labels.colophon,
    lang,
    `<main epub:type="frontmatter"><section epub:type="colophon" role="doc-colophon" class="colophon-box">${colLines.join("")}</section></main>`,
    frontStyles,
    ' class="single-column" dir="ltr"',
  );
  xml(colophonXhtml, "EPUB/colophon.xhtml");
  set("EPUB/colophon.xhtml", colophonXhtml);
  manifestItems.push({
    id: "colophon",
    href: "colophon.xhtml",
    mediaType: "application/xhtml+xml",
  });
  spineIds.push("colophon");
  spinePaths.push("EPUB/colophon.xhtml");
}

export async function renderFrontmatterDocuments(
  args: FrontmatterRenderArgs,
): Promise<{ hasCover: boolean; includeTitlepage: boolean }> {
  // ① Cover (EPUB/cover.xhtml)
  const hasCover = await renderCoverDocument(args);
  // ② Titlepage (EPUB/titlepage.xhtml)
  const includeTitlepage = renderTitlepageDocument(args);
  // ③ Colophon (EPUB/colophon.xhtml) — strictly right after titlepage, never in TOC
  renderColophonDocument(args);
  // ④ Reserve TOC (EPUB/toc.xhtml) slot in spine before body chapters
  args.manifestItems.push({
    id: "toc-page",
    href: "toc.xhtml",
    mediaType: "application/xhtml+xml",
  });
  args.spineIds.push("toc-page");
  args.spinePaths.push("EPUB/toc.xhtml");

  return { hasCover, includeTitlepage };
}

export function renderTocAndNavDocuments(args: {
  lang: string;
  labels: EpubLabels;
  frontStyles: string[];
  hasCover: boolean;
  includeTitlepage: boolean;
  firstChapterHref: string;
  chapterNavItems: NavItem[];
  pageListItems: NavItem[];
  set: (p: string, v: string | Uint8Array) => void;
}): string[] {
  const {
    lang,
    labels,
    frontStyles,
    hasCover,
    includeTitlepage,
    firstChapterHref,
    chapterNavItems,
    pageListItems,
    set,
  } = args;

  const visibleTocTree: NavItem[] = [...chapterNavItems];
  const navDocTree: NavItem[] = [
    ...(hasCover
      ? [{ title: labels.cover, href: "EPUB/cover.xhtml", children: [] }]
      : []),
    ...(includeTitlepage
      ? [
          {
            title: labels.titlepage,
            href: "EPUB/titlepage.xhtml",
            children: [],
          },
        ]
      : []),
    ...chapterNavItems,
  ];

  const tocPageXhtml = shell(
    labels.toc,
    lang,
    `<main epub:type="frontmatter"><nav epub:type="toc" role="doc-toc" aria-labelledby="toc-heading"><h1 id="toc-heading">${e(labels.toc)}</h1>${renderNavList(visibleTocTree, "EPUB/toc.xhtml")}</nav></main>`,
    frontStyles,
    ' class="single-column" dir="ltr"',
  );
  xml(tocPageXhtml, "EPUB/toc.xhtml");
  set("EPUB/toc.xhtml", tocPageXhtml);

  const landmarks: string[] = [];
  if (hasCover) {
    landmarks.push(
      `<li><a epub:type="cover" href="cover.xhtml">${e(labels.cover)}</a></li>`,
    );
  }
  if (includeTitlepage) {
    landmarks.push(
      `<li><a epub:type="titlepage" href="titlepage.xhtml">${e(labels.titlepage)}</a></li>`,
    );
  }
  landmarks.push(
    `<li><a epub:type="toc" href="toc.xhtml">${e(labels.toc)}</a></li>`,
    `<li><a epub:type="bodymatter" href="${e(relative("EPUB/nav.xhtml", firstChapterHref))}">${e(labels.startOfText)}</a></li>`,
  );

  const pageListNav = pageListItems.length
    ? `<nav epub:type="page-list" role="doc-pagelist"><h2>Pages</h2>${renderNavList(pageListItems, "EPUB/nav.xhtml")}</nav>`
    : "";
  const navXhtml = shell(
    labels.toc,
    lang,
    `<nav epub:type="toc" role="doc-toc"><h1>${e(labels.toc)}</h1>${renderNavList(navDocTree, "EPUB/nav.xhtml")}</nav><nav epub:type="landmarks"><h2>Landmarks</h2><ol>${landmarks.join("")}</ol></nav>${pageListNav}`,
    frontStyles,
    ' class="single-column" dir="ltr"',
  );
  xml(navXhtml, "EPUB/nav.xhtml");
  set("EPUB/nav.xhtml", navXhtml);

  const collectHrefs = (nodes: NavItem[]): string[] =>
    nodes.flatMap((n) => [n.href, ...collectHrefs(n.children)]);
  return [
    ...new Set([...collectHrefs(visibleTocTree), ...collectHrefs(navDocTree)]),
  ];
}

function renderManifestItemXml(m: EpubManifestItem): string {
  const propsAttr = m.properties?.length
    ? ` properties="${m.properties.join(" ")}"`
    : "";
  return `<item id="${e(m.id)}" href="${e(m.href)}" media-type="${e(m.mediaType)}"${propsAttr}/>`;
}

function buildAccessibilityMetaEntries(
  hasVisual: boolean,
  hasPageList: boolean,
  hasMathGlobal: boolean,
): string[] {
  return [
    `<meta property="schema:accessMode">textual</meta>`,
    ...(hasVisual ? [`<meta property="schema:accessMode">visual</meta>`] : []),
    `<meta property="schema:accessModeSufficient">textual</meta>`,
    `<meta property="schema:accessibilityFeature">structuralNavigation</meta>`,
    `<meta property="schema:accessibilityFeature">tableOfContents</meta>`,
    ...(hasPageList
      ? [`<meta property="schema:accessibilityFeature">pageNavigation</meta>`]
      : []),
    ...(hasMathGlobal
      ? [`<meta property="schema:accessibilityFeature">MathML</meta>`]
      : []),
    ...(hasVisual
      ? [`<meta property="schema:accessibilityFeature">alternativeText</meta>`]
      : []),
    `<meta property="schema:accessibilityHazard">none</meta>`,
    `<meta property="schema:accessibilitySummary">Reflowable single-column horizontal EPUB 3.3 reconstructed from PDF with semantic structure, navigation, and non-certified automated checks.</meta>`,
  ];
}

export function writePackageOpfAndContainer(args: {
  spec: PdfSpec;
  lang: string;
  hasVisual: boolean;
  hasPageList: boolean;
  manifestItems: EpubManifestItem[];
  spineIds: string[];
  set: (p: string, v: string | Uint8Array) => void;
}): void {
  const { spec, lang, hasVisual, hasPageList, manifestItems, spineIds, set } =
    args;
  const cleanIsbn =
    spec.metadata.isbn && validIsbn(spec.metadata.isbn)
      ? spec.metadata.isbn.replace(/[-\s]/g, "")
      : undefined;
  const primaryId = cleanIsbn
    ? `urn:isbn:${cleanIsbn}`
    : `urn:uuid:${sha256(spec.source.sha256).slice(0, 8)}-${sha256(spec.source.sha256).slice(8, 12)}-4${sha256(spec.source.sha256).slice(13, 16)}-8${sha256(spec.source.sha256).slice(17, 20)}-${sha256(spec.source.sha256).slice(20, 32)}`;
  const modified =
    spec.metadata.modified &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(spec.metadata.modified)
      ? spec.metadata.modified
      : "2000-01-01T00:00:00Z";
  const hasMathGlobal = manifestItems.some((m) =>
    m.properties?.includes("mathml"),
  );

  const pageSourceId = cleanIsbn
    ? `urn:isbn:${cleanIsbn}`
    : `urn:sha256:${spec.source.sha256}`;

  const coverManifestItem = manifestItems.find((m) =>
    m.properties?.includes("cover-image"),
  );
  const metaXml = [
    `<dc:identifier id="publication-id">${e(primaryId)}</dc:identifier>`,
    ...(cleanIsbn
      ? [
          `<dc:identifier id="isbn-id">${e(cleanIsbn)}</dc:identifier>`,
          `<meta refines="#isbn-id" property="identifier-type" scheme="onix:codelist5">15</meta>`,
        ]
      : []),
    ...(hasPageList
      ? [
          `<dc:source id="pagebreak-source">${e(pageSourceId)}</dc:source>`,
          `<meta refines="#pagebreak-source" property="source-of">pagination</meta>`,
        ]
      : []),
    `<dc:title>${e(spec.metadata.title)}</dc:title>`,
    `<dc:language>${e(lang)}</dc:language>`,
    ...(spec.metadata.authors.length ? spec.metadata.authors : ["Unknown"]).map(
      (a) => `<dc:creator>${e(a)}</dc:creator>`,
    ),
    ...(spec.metadata.translators ?? []).map(
      (t, i) =>
        `<dc:contributor id="trl-${i + 1}">${e(t)}</dc:contributor><meta refines="#trl-${i + 1}" property="role" scheme="marc:relators">trl</meta>`,
    ),
    ...(spec.metadata.publisher
      ? [`<dc:publisher>${e(spec.metadata.publisher)}</dc:publisher>`]
      : []),
    ...(spec.metadata.date?.trim()
      ? [`<dc:date>${e(spec.metadata.date.trim())}</dc:date>`]
      : []),
    ...(spec.metadata.description.trim()
      ? [
          `<dc:description>${e(spec.metadata.description.trim())}</dc:description>`,
        ]
      : []),
    ...spec.metadata.tags.map((t) => `<dc:subject>${e(t)}</dc:subject>`),
    ...(coverManifestItem
      ? [`<meta name="cover" content="${e(coverManifestItem.id)}"/>`]
      : []),
    `<meta property="dcterms:modified">${modified}</meta>`,
    `<meta property="rendition:layout">reflowable</meta>`,
    `<meta property="rendition:spread">none</meta>`,
    `<meta property="rendition:orientation">auto</meta>`,
    ...buildAccessibilityMetaEntries(hasVisual, hasPageList, hasMathGlobal),
  ].join("");

  const manifestXml = manifestItems.map(renderManifestItemXml).join("");
  const spineXml = spineIds
    .map(
      (id) => `<itemref idref="${e(id)}" properties="rendition:spread-none"/>`,
    )
    .join("");

  const opf = `<?xml version="1.0" encoding="utf-8"?>\n<package xmlns="${NS.opf}" xmlns:dc="${NS.dc}" version="3.0" unique-identifier="publication-id" dir="ltr" xml:lang="${e(lang)}" prefix="rendition: http://www.idpf.org/vocab/rendition/# schema: http://schema.org/"><metadata>${metaXml}</metadata><manifest>${manifestXml}</manifest><spine page-progression-direction="ltr">${spineXml}</spine></package>\n`;
  xml(opf, "EPUB/package.opf");
  set("EPUB/package.opf", opf);
  set(
    "META-INF/container.xml",
    `<?xml version="1.0" encoding="utf-8"?>\n<container version="1.0" xmlns="${NS.container}"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>\n`,
  );
  set("mimetype", "application/epub+zip");
}
