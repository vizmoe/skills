import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { validLanguage } from "../config.js";
import { inspectBytes } from "../epub.js";
import { checkAbort, fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256, sha256File } from "../hash.js";
import { json } from "../json.js";
import { runInspectedQa } from "../qa.js";
import { readingCss } from "../repair-reflow.js";
import { loadPresetStylesSync, type BookTheme } from "../styles.js";
import { checkEpubConformance, validateInternal } from "../validate.js";
import { escapeXml, NS } from "../xml.js";
import { pack } from "../zip.js";
import {
  createChapterHrefResolver,
  extractKf8Chapters,
  extractKindleImages,
  extractMobi6Chapters,
  selectActiveChapterIndices,
  serializeCleanXhtml,
  type KindleImageRecord,
} from "./html.js";
import {
  decompressKindleText,
  findImageStartIndex,
  isKindlePath,
  parsePdb,
  selectKindleHeader,
  type KindleFormat,
  type MobiHeader,
} from "./pdb.js";

interface KindleChapterFile {
  id: string;
  file: string;
  path: string;
  title: string;
}

function normalizeBcp47(lang?: string): string {
  const raw = (lang ?? "").trim().replaceAll("_", "-");
  if (/^zh(?:-(?:cn|sg|hans))?$/i.test(raw)) return "zh-Hans";
  if (/^zh-(?:tw|hk|mo|hant)$/i.test(raw)) return "zh-Hant";
  if (raw && validLanguage(raw)) return raw;
  return "en";
}

function normalizeDate(value?: string): string | undefined {
  if (!value) return undefined;
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(value.trim());
  if (!m) return undefined;
  return m[0];
}

const KINDLE_STYLE_IDS = new Map<string, string>([
  ["styles/reading.css", "reading-css"],
  ["styles/base.css", "base-css"],
  ["styles/theme.css", "theme-css"],
  ["styles/frontmatter.css", "frontmatter-css"],
]);

function buildKindleOpf(options: {
  bytes: Uint8Array;
  header: MobiHeader;
  primary: MobiHeader;
  metadata: {
    lang: string;
    title: string;
    authors: string[];
    contributors: string[];
    publisher?: string;
    description?: string;
    isbn?: string;
    date?: string;
    subjects: string[];
    coverOffset?: number;
  };
  entries: Map<string, Buffer>;
  chapterFiles: KindleChapterFile[];
  images: Map<number, KindleImageRecord>;
}): string {
  const { bytes, header, primary, metadata, entries, chapterFiles, images } =
    options;
  const coverImageEntry =
    metadata.coverOffset !== undefined
      ? images.get(metadata.coverOffset + 1)
      : undefined;
  const digest = sha256(bytes);
  const fallbackUuid = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  const rawUuid = header.exth.uuid ?? primary.exth.uuid;
  const primaryId =
    rawUuid &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      rawUuid,
    )
      ? `urn:uuid:${rawUuid.toLowerCase()}`
      : `urn:uuid:${fallbackUuid}`;
  const metaParts: string[] = [
    `<dc:identifier id="uid">${escapeXml(primaryId)}</dc:identifier>`,
    ...(metadata.isbn
      ? [
          `<dc:identifier id="isbn">${escapeXml(metadata.isbn)}</dc:identifier>`,
          `<meta refines="#isbn" property="identifier-type" scheme="onix:codelist5">15</meta>`,
        ]
      : []),
    `<dc:title>${escapeXml(metadata.title)}</dc:title>`,
    `<dc:language>${escapeXml(metadata.lang)}</dc:language>`,
    ...(metadata.authors.length ? metadata.authors : ["Unknown"]).map(
      (a) => `<dc:creator>${escapeXml(a)}</dc:creator>`,
    ),
    ...metadata.contributors.map(
      (c) => `<dc:contributor>${escapeXml(c)}</dc:contributor>`,
    ),
    ...(metadata.publisher
      ? [`<dc:publisher>${escapeXml(metadata.publisher)}</dc:publisher>`]
      : []),
    ...(metadata.description
      ? [`<dc:description>${escapeXml(metadata.description)}</dc:description>`]
      : []),
    ...metadata.subjects.map((s) => `<dc:subject>${escapeXml(s)}</dc:subject>`),
    ...(metadata.date
      ? [`<dc:date>${escapeXml(metadata.date)}</dc:date>`]
      : []),
    ...(coverImageEntry
      ? [`<meta name="cover" content="img-${coverImageEntry.index}"/>`]
      : []),
    `<meta property="dcterms:modified">2000-01-01T00:00:00Z</meta>`,
    `<meta property="schema:accessMode">textual</meta>`,
    `<meta property="schema:accessModeSufficient">textual</meta>`,
    `<meta property="schema:accessibilityFeature">tableOfContents</meta>`,
    `<meta property="schema:accessibilityHazard">none</meta>`,
    `<meta property="schema:accessibilitySummary">Converted from Kindle format with preserved text and navigation; accessibility has not been certified.</meta>`,
  ];
  const manifestParts: string[] = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    ...[...entries.keys()]
      .filter((k) => k.startsWith("OEBPS/styles/") && k.endsWith(".css"))
      .map((k, i) => {
        const rel = k.slice("OEBPS/".length);
        const id = KINDLE_STYLE_IDS.get(rel) ?? `css-${i + 1}`;
        return `<item id="${id}" href="${escapeXml(rel)}" media-type="text/css"/>`;
      }),
    ...chapterFiles.map(
      (ch) =>
        `<item id="${ch.id}" href="text/${escapeXml(ch.file)}" media-type="application/xhtml+xml"/>`,
    ),
    ...[...images.values()].map(
      (img) =>
        `<item id="img-${img.index}" href="images/${escapeXml(img.file)}" media-type="${img.mediaType}"${coverImageEntry?.index === img.index ? ' properties="cover-image"' : ""}/>`,
    ),
  ];
  const spineParts = chapterFiles.map((ch) => `<itemref idref="${ch.id}"/>`);
  return `<?xml version="1.0" encoding="utf-8"?><package xmlns="${NS.opf}" xmlns:dc="${NS.dc}" version="3.0" unique-identifier="uid" xml:lang="${escapeXml(metadata.lang)}"><metadata>${metaParts.join("")}</metadata><manifest>${manifestParts.join("")}</manifest><spine>${spineParts.join("")}</spine></package>`;
}

export function unpackKindle(
  bytes: Uint8Array,
  options: { theme?: BookTheme } = {},
): {
  bytes: Buffer;
  format: KindleFormat;
  presetTheme?: BookTheme;
  metadata: {
    title: string;
    language: string;
    authors: string[];
    publisher?: string;
    description?: string;
    isbn?: string;
    date?: string;
    chapters: number;
    images: number;
  };
} {
  const records = parsePdb(bytes);
  const { primary, header, recordOffset, format } = selectKindleHeader(records);
  const rawText = decompressKindleText(records, header, recordOffset);
  const imgStart = findImageStartIndex(
    header,
    primary,
    recordOffset,
    records.length,
  );
  const images = extractKindleImages(records, imgStart);
  const lang = normalizeBcp47(header.exth.language ?? primary.exth.language);
  const title = header.title || primary.title || "Untitled";
  const authors = header.exth.authors.length
    ? header.exth.authors
    : primary.exth.authors;
  const contributors = header.exth.contributors.length
    ? header.exth.contributors
    : primary.exth.contributors;
  const publisher = header.exth.publisher ?? primary.exth.publisher;
  const description = header.exth.description ?? primary.exth.description;
  const isbn = header.exth.isbn ?? primary.exth.isbn;
  const date = normalizeDate(header.exth.date ?? primary.exth.date);
  const subjects = header.exth.subjects.length
    ? header.exth.subjects
    : primary.exth.subjects;
  const coverOffset = header.exth.coverOffset ?? primary.exth.coverOffset;
  const encoding: BufferEncoding = header.encoding === 1252 ? "latin1" : "utf8";

  const entries = new Map<string, Buffer>();
  entries.set("mimetype", Buffer.from("application/epub+zip"));
  entries.set(
    "META-INF/container.xml",
    Buffer.from(
      `<container xmlns="${NS.container}" version="1.0"><rootfiles><rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    ),
  );
  const stylesheets: string[] = [];
  const fidTargets = new Map<string, { chapterIdx: number; id?: string }>();
  const fileposTargets = new Map<number, { chapterIdx: number; id: string }>();
  const rawChapters =
    header.version >= 8
      ? extractKf8Chapters(records, header, recordOffset, rawText, encoding, {
          images,
          entries,
          stylesheets,
          fidTargets,
        })
      : extractMobi6Chapters(rawText, encoding, fileposTargets);

  const hasSourceStyles = stylesheets.length > 0;
  let presetTheme: BookTheme | undefined;
  const navStyles: string[] = [];
  if (hasSourceStyles) {
    entries.set("OEBPS/styles/reading.css", Buffer.from(readingCss));
    stylesheets.unshift("../styles/reading.css");
    navStyles.push("styles/reading.css");
  } else {
    presetTheme = options.theme ?? "literature";
    for (const style of loadPresetStylesSync(presetTheme, "OEBPS")) {
      entries.set(style.href, style.bytes);
    }
    entries.set("OEBPS/styles/reading.css", Buffer.from(readingCss));
    stylesheets.push(
      "../styles/base.css",
      "../styles/theme.css",
      "../styles/reading.css",
    );
    navStyles.push(
      "styles/base.css",
      "styles/frontmatter.css",
      "styles/reading.css",
    );
  }

  const activeIndices = selectActiveChapterIndices(rawChapters);
  const rawToFinalIdx = new Map<number, number>(
    activeIndices.map((rawIdx, finalIdx) => [rawIdx, finalIdx]),
  );
  const chapterFiles: KindleChapterFile[] = [];
  for (const [finalIdx, rawIdx] of activeIndices.entries()) {
    const file = `c${String(finalIdx + 1).padStart(4, "0")}.xhtml`;
    const rendered = serializeCleanXhtml(rawChapters[rawIdx], {
      lang,
      defaultTitle: `${title} - ${finalIdx + 1}`,
      stylesheets,
      images,
      markOpeningParagraphs: !hasSourceStyles,
      resolveHref: createChapterHrefResolver(
        finalIdx,
        rawToFinalIdx,
        fileposTargets,
        fidTargets,
      ),
    });
    if (!rendered) continue;
    const id = `c${String(finalIdx + 1).padStart(4, "0")}`;
    const fullPath = `OEBPS/text/${file}`;
    entries.set(fullPath, Buffer.from(rendered.xhtml));
    chapterFiles.push({ id, file, path: fullPath, title: rendered.title });
  }
  if (!chapterFiles.length)
    fail("MOBI_EMPTY", "Kindle file contains no readable chapters");

  for (const img of images.values()) entries.set(img.path, img.bytes);
  const navItems = chapterFiles
    .map(
      (ch) =>
        `<li><a href="text/${escapeXml(ch.file)}">${escapeXml(ch.title)}</a></li>`,
    )
    .join("");
  const navStyleLinks = navStyles
    .map(
      (href) =>
        `<link rel="stylesheet" type="text/css" href="${escapeXml(href)}"/>`,
    )
    .join("");
  const navXhtml = `<?xml version="1.0" encoding="utf-8"?><html xmlns="${NS.xhtml}" xmlns:epub="${NS.epub}" lang="${escapeXml(lang)}" xml:lang="${escapeXml(lang)}"><head><title>${escapeXml(title)}</title>${navStyleLinks}</head><body><nav epub:type="toc" role="doc-toc"><h1>Contents</h1><ol>${navItems}</ol></nav><nav epub:type="landmarks"><h2>Landmarks</h2><ol><li><a epub:type="bodymatter" href="text/${escapeXml(chapterFiles[0].file)}">Start of text</a></li></ol></nav></body></html>`;
  entries.set("OEBPS/nav.xhtml", Buffer.from(navXhtml));
  const opf = buildKindleOpf({
    bytes,
    header,
    primary,
    metadata: {
      lang,
      title,
      authors,
      contributors,
      publisher,
      description,
      isbn,
      date,
      subjects,
      coverOffset,
    },
    entries,
    chapterFiles,
    images,
  });
  entries.set("OEBPS/package.opf", Buffer.from(opf));

  return {
    bytes: pack(entries, 946684800),
    format,
    ...(presetTheme ? { presetTheme } : {}),
    metadata: {
      title,
      language: lang,
      authors,
      publisher,
      description,
      isbn,
      date,
      chapters: chapterFiles.length,
      images: images.size,
    },
  };
}

export async function convertKindleToEpub(
  file: string,
  options: {
    output: string;
    theme?: BookTheme;
    reports?: string;
    signal?: AbortSignal;
  },
) {
  checkAbort(options.signal);
  if (!isKindlePath(file))
    fail("UNSUPPORTED_FORMAT", "Choose a .mobi or .azw3 source file");
  const output = path.resolve(options.output);
  if (path.extname(output).toLowerCase() !== ".epub")
    fail("UNSUPPORTED_FORMAT", "Output path must use the .epub extension");
  if (path.resolve(file) === output || (await exists(output)))
    fail(
      "OUTPUT_EXISTS",
      "Conversion output must be a new path; original file is protected",
    );
  const sourceBytes = await readSourceFile(file);
  const sourceSha256 = sha256(sourceBytes);
  const unpacked = unpackKindle(sourceBytes, { theme: options.theme });
  const repeated = unpackKindle(sourceBytes, { theme: options.theme });
  if (!unpacked.bytes.equals(repeated.bytes))
    fail(
      "NONDETERMINISTIC_BUILD",
      "Repeated Kindle-to-EPUB unpacking produced different bytes",
    );

  const reports = path.resolve(options.reports ?? output + ".reports");
  await fs.mkdir(reports, { recursive: true });
  const runId = randomUUID();
  const candidate = output + `.${runId}.candidate.epub`;
  try {
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(candidate, unpacked.bytes, { flag: "wx" });
    const unpackedInfo = inspectBytes(unpacked.bytes, true);
    const internal = validateInternal(unpackedInfo);
    if (internal.status !== "pass")
      fail(
        "KINDLE_VALIDATION",
        "Converted EPUB failed internal EPUB 3.4 policy checks",
        internal,
      );
    const [validation, qa] = await Promise.all([
      checkEpubConformance(candidate, {
        reports,
        signal: options.signal,
      }),
      runInspectedQa(candidate, unpackedInfo, {
        coverage: "stratified",
        screenshots: "failures-only",
        preserveSourceStyles: true,
        reports: path.join(reports, "qa"),
        signal: options.signal,
      }),
    ]);
    if (validation.status !== "pass")
      fail(
        "KINDLE_VALIDATION",
        "Converted EPUB failed EPUB 3.4 validation",
        validation,
      );
    if (qa.status !== "pass")
      fail(
        "KINDLE_QA",
        "Converted EPUB failed browser QA verification",
        qa.diagnostics,
      );
    checkAbort(options.signal);
    if ((await sha256File(file)) !== sourceSha256)
      fail("SOURCE_CHANGED", "Source file changed during conversion");
    await fs.link(candidate, output);
    const outputSha256 = unpackedInfo.sha256;
    const result = {
      status: "pass" as const,
      operation: "kindle-to-epub",
      targetStandard: "EPUB 3.4",
      format: unpacked.format,
      ...(unpacked.presetTheme ? { theme: unpacked.presetTheme } : {}),
      source: path.resolve(file),
      sourceSha256,
      output,
      outputSha256,
      metadata: unpacked.metadata,
      validation,
      qa: { status: qa.status, cases: qa.cases.length },
      reproducible: true,
      reports,
    };
    await json(path.join(reports, "import.json"), result);
    return result;
  } finally {
    await fs.rm(candidate, { force: true });
  }
}
