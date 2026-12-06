import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Element as XmlElement, Node as XmlNode } from "@xmldom/xmldom";
import sharp from "sharp";
import { validLanguage } from "../config.js";
import { inspectBytes } from "../epub.js";
import { checkAbort, fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { readJson } from "../json.js";
import { createMathCompiler } from "../math.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pdfSpecSchema,
  type PdfBlock,
  type PdfDiagnostic,
  type PdfSpec,
  type PdfTableCell,
} from "../pdf-model.js";
import { runInspectedQa } from "../qa.js";
import { loadPresetStyles, type BookTheme } from "../styles.js";
import { validateInternal } from "../validate.js";
import { relative } from "../xhtml.js";
import { attr, elements, NS, xml } from "../xml.js";
import { pack } from "../zip.js";
import {
  buildBookNoteRegistry,
  buildChapterBuckets,
  renderChapterBucket,
  type ChapterBucket,
} from "./epub-chapters.js";
import { PDF_LAYOUT_CSS } from "./epub-builder.js";
import {
  epubLabelsForLanguage,
  mediaTypeForExt,
  renderTocAndNavDocuments,
  writePackageOpfAndContainer,
  type EpubManifestItem,
  type NavItem,
} from "./epub-render.js";
import { parsePdfPageSelection } from "./render-complexity.js";
import { checkStitchSymmetry } from "./shard-lint.js";
import { validateTableGrid } from "./spec-verify.js";

function extractReadableTextFromXhtml(xhtml: string): string {
  const doc = xml(xhtml, "chapter.xhtml");
  const body = elements(doc, "body", NS.xhtml)[0] ?? doc.documentElement;
  if (!body) return "";
  const chunks: string[] = [];
  const walk = (node: XmlNode) => {
    if (node.nodeType === 3) {
      if (node.nodeValue) chunks.push(node.nodeValue);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as XmlElement;
    const local = el.localName ?? el.nodeName;
    if (local === "style" || local === "script") return;
    if (attr(el, "epub:type").split(/\s+/u).includes("pagebreak")) return;
    for (const child of el.childNodes) {
      walk(child);
    }
  };
  walk(body);
  return chunks.join("").normalize("NFC").replace(/\s+/gu, " ").trim();
}

/**
 * Deterministic check confirming a layout-only XHTML adjustment (e.g. CSS wrapping,
 * table container attributes, pagebreak/style edits) preserved exact readable text.
 */
export function assertReadableTextEquivalent(
  beforeXhtml: string,
  afterXhtml: string,
): {
  equivalent: boolean;
  beforeText: string;
  afterText: string;
  firstDiffIndex?: number;
} {
  const beforeText = extractReadableTextFromXhtml(beforeXhtml);
  const afterText = extractReadableTextFromXhtml(afterXhtml);
  if (beforeText === afterText) {
    return { equivalent: true, beforeText, afterText };
  }
  const minLen = Math.min(beforeText.length, afterText.length);
  let firstDiffIndex = minLen;
  for (let i = 0; i < minLen; i++) {
    if (beforeText[i] !== afterText[i]) {
      firstDiffIndex = i;
      break;
    }
  }
  return { equivalent: false, beforeText, afterText, firstDiffIndex };
}

function effectiveTableColumns(table: Extract<PdfBlock, { kind: "table" }>): {
  maxCols: number;
  maxRowChars: number;
} {
  let maxCols = 0;
  let maxRowChars = 0;
  const rows: PdfTableCell[][] = [
    ...(table.head ?? []),
    ...table.body,
    ...(table.foot ?? []),
  ];
  for (const row of rows) {
    let cols = 0;
    let chars = 0;
    for (const cell of row) {
      cols += cell.colspan ?? 1;
      chars += (cell.text ?? "").trim().length;
    }
    if (cols > maxCols) maxCols = cols;
    if (chars > maxRowChars) maxRowChars = chars;
  }
  return { maxCols, maxRowChars };
}

function checkChapterRenderedLinks(
  chapterXhtml: string,
  bucket: ChapterBucket,
): PdfDiagnostic[] {
  const diagnostics: PdfDiagnostic[] = [];
  const doc = xml(chapterXhtml, bucket.href);
  const ids = new Set<string>();
  for (const el of elements(doc)) {
    const id = attr(el, "id");
    if (id) ids.add(id);
  }
  for (const a of elements(doc, "a")) {
    if (!attr(a, "epub:type").split(/\s+/u).includes("noteref")) continue;
    const href = attr(a, "href");
    const targetId = href.startsWith("#") ? href.slice(1) : "";
    if (!targetId || !ids.has(targetId)) {
      diagnostics.push({
        code: "FOOTNOTE_MISSING",
        severity: "error",
        page: bucket.startPage,
        message: `Chapter "${bucket.id}" noteref "${attr(a, "id")}" points to missing target "${href}"`,
      });
    }
  }
  return diagnostics;
}

export interface PdfChapterCheckSummary {
  id: string;
  title: string;
  startPage: number;
  pageCount: number;
  hasMath: boolean;
  tableCount: number;
  footnoteCount: number;
  xhtmlBytes: number;
  readableTextSha256: string;
}

export interface PdfChapterCheckReport {
  schemaVersion: typeof PDF_SPEC_SCHEMA_VERSION;
  operation: "pdf-check-chapter";
  status: "pass" | "fail";
  chaptersChecked: PdfChapterCheckSummary[];
  diagnostics: PdfDiagnostic[];
  errors: PdfDiagnostic[];
  warnings: PdfDiagnostic[];
  qa?: {
    status: string;
    browser?: string;
    cases: number;
    issues: { resource: string; code: string; message: string }[];
    reason?: string;
  };
}

type CheckImageRecord = {
  id: string;
  href: string;
  mediaType: string;
  bytes?: Buffer;
};

type RenderedCheckedBucket = {
  bucket: ChapterBucket;
  chapterXhtml: string;
  hasMath: boolean;
  navItem: NavItem;
};

async function loadChapterCheckSpec(
  specInput: string | PdfSpec,
): Promise<{ spec: PdfSpec; specBaseDir: string }> {
  if (typeof specInput === "string") {
    const resolved = path.resolve(specInput);
    return {
      specBaseDir: path.dirname(resolved),
      spec: pdfSpecSchema.parse(await readJson<unknown>(resolved)),
    };
  }
  return {
    specBaseDir: path.dirname(path.resolve(specInput.source.path)),
    spec: pdfSpecSchema.parse(specInput),
  };
}

function selectBucketsForCheck(
  spec: PdfSpec,
  options: { chapter?: number; pages?: string },
) {
  const maxPage = Math.max(
    spec.source.pageCount,
    ...spec.pages.map((p) => p.page),
    1,
  );
  const selectedPages = parsePdfPageSelection(options.pages, maxPage);
  const filteredPages = selectedPages
    ? spec.pages.filter((p) => selectedPages.has(p.page))
    : spec.pages;
  if (filteredPages.length === 0) {
    fail(
      "PDF_PAGE_RANGE",
      `No pages matched selection "${options.pages ?? ""}" in spec`,
    );
  }
  const effectiveSpec: PdfSpec = selectedPages
    ? { ...spec, pages: filteredPages }
    : spec;

  const { buckets, warnings: bucketWarnings } =
    buildChapterBuckets(effectiveSpec);
  const fullBookNotes = buildBookNoteRegistry(
    buildChapterBuckets(spec).buckets,
  );
  let selectedBuckets = buckets;
  if (options.chapter !== undefined) {
    const idx = Math.trunc(options.chapter) - 1;
    if (idx < 0 || idx >= buckets.length) {
      fail(
        "PDF_CHAPTER_NOT_FOUND",
        `Chapter ${options.chapter} out of range (1..${buckets.length})`,
      );
    }
    selectedBuckets = [buckets[idx]!];
  }
  return {
    filteredPages,
    effectiveSpec,
    selectedBuckets,
    bucketWarnings,
    fullBookNotes,
  };
}

async function registerChapterCheckImage(
  srcPath: string,
  specBaseDir: string,
  imageMap: Map<string, CheckImageRecord>,
  diagnostics: PdfDiagnostic[],
): Promise<{ id: string; href: string; mediaType: string }> {
  const resolved = path.resolve(specBaseDir, srcPath);
  const existing = imageMap.get(resolved);
  if (existing) return existing;
  const idx = imageMap.size + 1;
  const id = `img-${String(idx).padStart(3, "0")}`;
  if (!(await exists(resolved))) {
    diagnostics.push({
      code: "PDF_FIGURE_ASSET_MISSING",
      severity: "error",
      message: `Referenced figure asset does not exist: ${srcPath}`,
    });
    const placeholder = {
      id,
      href: `EPUB/images/${id}.png`,
      mediaType: "image/png",
    };
    imageMap.set(resolved, placeholder);
    return placeholder;
  }
  const bytes = await readSourceFile(resolved);
  let ext = path.extname(resolved).toLowerCase();
  if (!ext) {
    const meta = await sharp(bytes).metadata();
    ext = meta.format === "jpeg" ? ".jpg" : `.${meta.format ?? "png"}`;
  }
  const mediaType = mediaTypeForExt(ext);
  if (mediaType !== "image/svg+xml") {
    const meta = await sharp(bytes).metadata();
    if (!meta.width || !meta.height) {
      diagnostics.push({
        code: "IMAGE_INVALID",
        severity: "error",
        message: `Corrupt image asset: ${resolved}`,
      });
    }
  }
  const relHref = `images/${id}${ext === ".jpeg" ? ".jpg" : ext}`;
  const rec: CheckImageRecord = {
    id,
    href: `EPUB/${relHref}`,
    mediaType,
    bytes,
  };
  imageMap.set(resolved, rec);
  return rec;
}

function inspectBucketTables(
  bucket: ChapterBucket,
  diagnostics: PdfDiagnostic[],
): { tableCount: number; pageCount: number } {
  let tableCount = 0;
  const pageSet = new Set<number>();
  for (const item of bucket.items) {
    pageSet.add(item.page);
    if (item.kind !== "block" || item.block.kind !== "table") continue;
    tableCount++;
    diagnostics.push(...validateTableGrid(item.block, { page: item.page }));
    const { maxCols, maxRowChars } = effectiveTableColumns(item.block);
    if (maxCols >= 8 || (maxCols >= 6 && maxRowChars >= 120)) {
      diagnostics.push({
        code: "PDF_WIDE_TABLE_OVERFLOW_RISK",
        severity: "warning",
        page: item.page,
        message: `Chapter "${bucket.id}" table "${item.block.caption || "Table"}" has ${maxCols} columns (~${maxRowChars} chars/row), risking overflow on narrow 320px-390px screens`,
      });
    }
  }
  return { tableCount, pageCount: Math.max(1, pageSet.size) };
}

interface ChapterCompileContext {
  lang: string;
  notesLabel: string;
  chapterStyles: string[];
  compileMath: ReturnType<typeof createMathCompiler>;
  registerImage: (
    srcPath: string,
  ) => Promise<{ id: string; href: string; mediaType: string }>;
  figureProvenance: NonNullable<
    Extract<PdfBlock, { kind: "figure" }>["provenance"]
  >[];
  pageListItems: NavItem[];
  bookNotes: ReturnType<typeof buildBookNoteRegistry>;
  diagnostics: PdfDiagnostic[];
  chaptersChecked: PdfChapterCheckSummary[];
  renderedBuckets: RenderedCheckedBucket[];
}

async function compileSingleCheckedBucket(
  bucket: ChapterBucket,
  ctx: ChapterCompileContext,
): Promise<void> {
  const { tableCount, pageCount } = inspectBucketTables(
    bucket,
    ctx.diagnostics,
  );
  try {
    const rendered = await renderChapterBucket({
      bucket,
      lang: ctx.lang,
      notesLabel: ctx.notesLabel,
      chapterStyles: ctx.chapterStyles,
      compileMath: ctx.compileMath,
      registerImage: ctx.registerImage,
      figureProvenance: ctx.figureProvenance,
      pageListItems: ctx.pageListItems,
      bookNotes: ctx.bookNotes,
    });
    ctx.diagnostics.push(
      ...checkChapterRenderedLinks(rendered.chapterXhtml, bucket),
    );
    const readableText = extractReadableTextFromXhtml(rendered.chapterXhtml);
    ctx.chaptersChecked.push({
      id: bucket.id,
      title: bucket.title,
      startPage: bucket.startPage,
      pageCount,
      hasMath: rendered.hasMath,
      tableCount,
      footnoteCount: bucket.footnotes.length,
      xhtmlBytes: Buffer.byteLength(rendered.chapterXhtml, "utf8"),
      readableTextSha256: sha256(readableText),
    });
    ctx.renderedBuckets.push({ bucket, ...rendered });
  } catch (err) {
    const e = err as Error & { code?: string };
    ctx.diagnostics.push({
      code: e.code ?? "PDF_CHAPTER_COMPILE_ERROR",
      severity: "error",
      page: bucket.startPage,
      message: e.message,
    });
  }
}

async function buildChapterCheckEpubBytes(args: {
  theme: BookTheme;
  lang: string;
  labels: ReturnType<typeof epubLabelsForLanguage>["labels"];
  effectiveSpec: PdfSpec;
  imageMap: Map<string, CheckImageRecord>;
  renderedBuckets: RenderedCheckedBucket[];
  pageListItems: NavItem[];
}): Promise<Buffer> {
  const {
    theme,
    lang,
    labels,
    effectiveSpec,
    imageMap,
    renderedBuckets,
    pageListItems,
  } = args;
  const entries = new Map<string, Uint8Array>();
  const set = (p: string, v: string | Uint8Array) =>
    entries.set(p, typeof v === "string" ? Buffer.from(v) : v);
  const presetStyles = await loadPresetStyles(theme);
  for (const style of presetStyles) set(style.href, style.bytes);
  set("EPUB/styles/pdf-layout.css", PDF_LAYOUT_CSS);

  const manifestItems: EpubManifestItem[] = [
    {
      id: "nav",
      href: "nav.xhtml",
      mediaType: "application/xhtml+xml",
      properties: ["nav"],
    },
    ...presetStyles.map((style) => ({
      id: style.id,
      href: `styles/${style.file}`,
      mediaType: style.mediaType,
    })),
    {
      id: "style-pdf-layout",
      href: "styles/pdf-layout.css",
      mediaType: "text/css",
    },
    {
      id: "toc-page",
      href: "toc.xhtml",
      mediaType: "application/xhtml+xml",
    },
  ];
  for (const img of imageMap.values()) {
    if (!img.bytes) continue;
    set(img.href, img.bytes);
    manifestItems.push({
      id: img.id,
      href: relative("EPUB/package.opf", img.href),
      mediaType: img.mediaType,
    });
  }
  const spineIds: string[] = ["toc-page"];
  const chapterNavItems: NavItem[] = [];
  for (const rb of renderedBuckets) {
    set(rb.bucket.href, rb.chapterXhtml);
    manifestItems.push({
      id: rb.bucket.id,
      href: relative("EPUB/package.opf", rb.bucket.href),
      mediaType: "application/xhtml+xml",
      ...(rb.hasMath ? { properties: ["mathml"] } : {}),
    });
    spineIds.push(rb.bucket.id);
    chapterNavItems.push(rb.navItem);
  }
  renderTocAndNavDocuments({
    lang,
    labels,
    frontStyles: ["styles/base.css", "styles/frontmatter.css"],
    hasCover: false,
    includeTitlepage: false,
    firstChapterHref: renderedBuckets[0]!.bucket.href,
    chapterNavItems,
    pageListItems,
    set,
  });
  writePackageOpfAndContainer({
    spec: effectiveSpec,
    lang,
    hasVisual: imageMap.size > 0,
    hasPageList: pageListItems.length > 0,
    manifestItems,
    spineIds,
    set,
  });
  return pack(entries, 946684800);
}

async function runInspectedChapterQa(args: {
  epubBytes: Buffer;
  qaDir: string;
  signal?: AbortSignal;
  diagnostics: PdfDiagnostic[];
}): Promise<NonNullable<PdfChapterCheckReport["qa"]>> {
  const { epubBytes, qaDir, signal, diagnostics } = args;
  const qaReport = await runInspectedQa(
    path.join(qaDir, "chapter-check.epub"),
    inspectBytes(epubBytes, true),
    {
      coverage: "stratified",
      screenshots: "failures-only",
      preserveSourceStyles: true,
      reports: qaDir,
      signal,
    },
  );
  const issues = qaReport.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => ({
      resource: d.source ?? "chapter",
      code: d.code,
      message: d.message,
    }));
  for (const issue of issues) {
    diagnostics.push({
      code: "PDF_CHAPTER_QA_FINDING",
      severity: "error",
      message: `${issue.resource} [${issue.code}]: ${issue.message}`,
    });
  }
  return {
    status: qaReport.status,
    browser:
      typeof qaReport.environment.browser === "string"
        ? qaReport.environment.browser
        : undefined,
    cases: qaReport.cases.length,
    issues,
  };
}

async function runChapterCheckQa(args: {
  theme: BookTheme;
  lang: string;
  labels: ReturnType<typeof epubLabelsForLanguage>["labels"];
  effectiveSpec: PdfSpec;
  imageMap: Map<string, CheckImageRecord>;
  renderedBuckets: RenderedCheckedBucket[];
  pageListItems: NavItem[];
  reports?: string;
  signal?: AbortSignal;
  diagnostics: PdfDiagnostic[];
}): Promise<PdfChapterCheckReport["qa"]> {
  const epubBytes = await buildChapterCheckEpubBytes(args);
  const internal = validateInternal(epubBytes);
  if (internal.status !== "pass") {
    for (const diag of internal.diagnostics) {
      args.diagnostics.push({
        code: diag.code,
        severity: "error",
        message: diag.message,
      });
    }
    return undefined;
  }
  const ownedTmp = !args.reports;
  const qaDir = args.reports
    ? path.resolve(args.reports)
    : await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-chapter-qa-"));
  try {
    return await runInspectedChapterQa({
      epubBytes,
      qaDir,
      signal: args.signal,
      diagnostics: args.diagnostics,
    });
  } catch (err) {
    if ((err as { code?: string }).code === "ENVIRONMENT_ERROR") {
      return {
        status: "not-run",
        cases: 0,
        issues: [],
        reason: (err as Error).message,
      };
    }
    throw err;
  } finally {
    if (ownedTmp) await fs.rm(qaDir, { recursive: true, force: true });
  }
}

/**
 * Compile one chapter (or page range) through production buildChapterBuckets +
 * renderChapterBucket + createMathCompiler to catch layout, stitch, wide-table,
 * MathML, footnote, and optional Chromium narrow-screen pagination bugs early.
 */
export async function checkPdfChapter(
  specInput: string | PdfSpec,
  options: {
    chapter?: number;
    pages?: string;
    qa?: boolean;
    theme?: BookTheme;
    reports?: string;
    signal?: AbortSignal;
  } = {},
): Promise<PdfChapterCheckReport> {
  checkAbort(options.signal);
  const { spec, specBaseDir } = await loadChapterCheckSpec(specInput);
  const {
    filteredPages,
    effectiveSpec,
    selectedBuckets,
    bucketWarnings,
    fullBookNotes,
  } = selectBucketsForCheck(spec, options);

  const diagnostics: PdfDiagnostic[] = [
    ...bucketWarnings,
    ...checkStitchSymmetry(filteredPages),
  ];

  const lang = validLanguage(spec.metadata.language)
    ? spec.metadata.language
    : "zh-Hans";
  const { labels } = epubLabelsForLanguage(lang);
  const theme: BookTheme = options.theme ?? spec.theme ?? "literature";
  const imageMap = new Map<string, CheckImageRecord>();
  const chaptersChecked: PdfChapterCheckSummary[] = [];
  const renderedBuckets: RenderedCheckedBucket[] = [];
  const pageListItems: NavItem[] = [];
  const figureProvenance: NonNullable<
    Extract<PdfBlock, { kind: "figure" }>["provenance"]
  >[] = [];

  const compileCtx: ChapterCompileContext = {
    lang,
    notesLabel: labels.notes,
    chapterStyles: [
      "../styles/base.css",
      "../styles/theme.css",
      "../styles/pdf-layout.css",
    ],
    compileMath: createMathCompiler(),
    registerImage: (srcPath) =>
      registerChapterCheckImage(srcPath, specBaseDir, imageMap, diagnostics),
    figureProvenance,
    pageListItems,
    bookNotes: fullBookNotes,
    diagnostics,
    chaptersChecked,
    renderedBuckets,
  };

  await selectedBuckets.reduce<Promise<void>>(async (prev, bucket) => {
    await prev;
    await compileSingleCheckedBucket(bucket, compileCtx);
  }, Promise.resolve());

  let qaResult: PdfChapterCheckReport["qa"];
  const preQaErrors = diagnostics.filter((d) => d.severity === "error");
  if (options.qa && preQaErrors.length === 0 && renderedBuckets.length > 0) {
    qaResult = await runChapterCheckQa({
      theme,
      lang,
      labels,
      effectiveSpec,
      imageMap,
      renderedBuckets,
      pageListItems,
      reports: options.reports,
      signal: options.signal,
      diagnostics,
    });
  }

  const errors = diagnostics.filter((d) => d.severity === "error");
  const warnings = diagnostics.filter((d) => d.severity === "warning");

  return {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    operation: "pdf-check-chapter",
    status: errors.length === 0 ? "pass" : "fail",
    chaptersChecked,
    diagnostics,
    errors,
    warnings,
    ...(qaResult ? { qa: qaResult } : {}),
  };
}
