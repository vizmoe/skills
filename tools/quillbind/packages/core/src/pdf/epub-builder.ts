import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validLanguage } from "../config.js";
import { convertEpub } from "../convert-epub.js";
import { inspectBytes } from "../epub.js";
import { checkAbort, fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { json, readJson } from "../json.js";
import { createMathCompiler } from "../math.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pdfSpecSchema,
  type PdfBlock,
  type PdfDiagnostic,
  type PdfRenderManifest,
  type PdfSpec,
  type PdfVerificationFile,
} from "../pdf-model.js";
import { loadPresetStyles, type BookTheme } from "../styles.js";
import { checkEpubConformance, validateInternal } from "../validate.js";
import { relative } from "../xhtml.js";
import type { ConversionTarget, ZhconvertGlossary } from "../zhconvert.js";
import { pack } from "../zip.js";
import {
  buildPdfQaEvidence,
  buildVerificationEvidence,
  extractFrontmatterSpine,
  loadAndValidatePdfSpecInput,
  registerEpubImage,
  runDirectValidationAndQa,
} from "./epub-builder-helpers.js";
import {
  buildBookNoteRegistry,
  buildChapterBuckets,
  renderChapterBucket,
} from "./epub-chapters.js";
import {
  epubLabelsForLanguage,
  renderFrontmatterDocuments,
  renderTocAndNavDocuments,
  writePackageOpfAndContainer,
  type EpubManifestItem,
  type NavItem,
} from "./epub-render.js";
import { extractPdfRawPages } from "./inspect.js";
import { isPdfPath } from "./parser.js";
import {
  assertPdfSpecVerified,
  extractBlockPlainText,
  guessLanguage,
  resolveOptionalRenderManifest,
  resolveOptionalVerification,
  stitchPdfPagesInPlace,
  stripRunningHeadersAndFooters,
  validateSpecFootnotes,
  validateTableGrid,
} from "./spec-verify.js";

export const PDF_LAYOUT_CSS = [
  "/* Single-column PDF figure containment without viewport-height units. */",
  "html.single-column figure > img,",
  "html.single-column figure > svg {",
  "  width: auto;",
  "  max-height: 34em;",
  "}",
  "/* Prevent wide inline MathML expressions from overflowing narrow viewports. */",
  ".math-inline {",
  "  display: inline-block;",
  "  max-width: 100%;",
  "  overflow-x: auto;",
  "  vertical-align: middle;",
  "  text-indent: 0;",
  "}",
  "",
].join("\n");

export async function renderPdfSpecToEpub(
  specInput: PdfSpec,
  specBaseDir: string,
  options: {
    theme?: BookTheme;
    verification?: PdfVerificationFile;
    renderManifest?: PdfRenderManifest;
  } = {},
): Promise<{
  bytes: Buffer;
  theme: BookTheme;
  spinePaths: string[];
  tocHrefs: string[];
  figureProvenance: NonNullable<
    Extract<PdfBlock, { kind: "figure" }>["provenance"]
  >[];
  warnings: PdfDiagnostic[];
}> {
  const parsed = pdfSpecSchema.safeParse(specInput);
  if (!parsed.success) fail("PDF_SPEC_INVALID", parsed.error.message);
  const spec = parsed.data;
  const theme: BookTheme = options.theme ?? spec.theme ?? "literature";

  assertPdfSpecVerified(spec, options);

  const fnCollisionIssues = validateSpecFootnotes(spec.pages, {
    checkPairing: false,
  }).filter((d) => d.severity === "error");
  if (fnCollisionIssues.length > 0) {
    fail(
      fnCollisionIssues[0].code,
      fnCollisionIssues.map((i) => i.message).join("; "),
      fnCollisionIssues,
    );
  }
  const tableIssues = spec.pages.flatMap((p) =>
    p.blocks.flatMap((b) =>
      b.kind === "table" ? validateTableGrid(b, { page: p.page }) : [],
    ),
  );
  if (tableIssues.length > 0) {
    fail(
      tableIssues[0].code,
      tableIssues.map((i) => i.message).join("; "),
      tableIssues,
    );
  }

  const lang = validLanguage(spec.metadata.language)
    ? spec.metadata.language
    : "zh-Hans";
  const { isZh, labels } = epubLabelsForLanguage(lang);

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
  ];

  const imageMap = new Map<
    string,
    { id: string; href: string; mediaType: string }
  >();
  const figureProvenance: NonNullable<
    Extract<PdfBlock, { kind: "figure" }>["provenance"]
  >[] = [];

  const registerImage = (srcPath: string, isCover = false) =>
    registerEpubImage({
      srcPath,
      isCover,
      specBaseDir,
      imageMap,
      manifestItems,
      set,
    });

  const spineIds: string[] = [];
  const spinePaths: string[] = [];
  const frontStyles = ["styles/base.css", "styles/frontmatter.css"];
  const chapterStyles = [
    "../styles/base.css",
    "../styles/theme.css",
    "../styles/pdf-layout.css",
  ];

  const { hasCover, includeTitlepage } = await renderFrontmatterDocuments({
    spec,
    lang,
    isZh,
    labels,
    frontStyles,
    registerImage,
    set,
    manifestItems,
    spineIds,
    spinePaths,
  });

  const compileMath = createMathCompiler();
  const { buckets, warnings } = buildChapterBuckets(spec);
  const bookNotes = buildBookNoteRegistry(buckets);
  const chapterNavItems: NavItem[] = [];
  const pageListItems: NavItem[] = [];

  await buckets.reduce<Promise<void>>(async (prev, bucket) => {
    await prev;
    const rendered = await renderChapterBucket({
      bucket,
      lang,
      notesLabel: labels.notes,
      chapterStyles,
      compileMath,
      registerImage,
      figureProvenance,
      pageListItems,
      bookNotes,
    });
    set(bucket.href, rendered.chapterXhtml);
    manifestItems.push({
      id: bucket.id,
      href: relative("EPUB/package.opf", bucket.href),
      mediaType: "application/xhtml+xml",
      ...(rendered.hasMath ? { properties: ["mathml"] } : {}),
    });
    spineIds.push(bucket.id);
    spinePaths.push(bucket.href);
    chapterNavItems.push(rendered.navItem);
  }, Promise.resolve());

  const tocHrefs = renderTocAndNavDocuments({
    lang,
    labels,
    frontStyles,
    hasCover,
    includeTitlepage,
    firstChapterHref: buckets[0].href,
    chapterNavItems,
    pageListItems,
    set,
  });

  writePackageOpfAndContainer({
    spec,
    lang,
    hasVisual: imageMap.size > 0,
    hasPageList: pageListItems.length > 0,
    manifestItems,
    spineIds,
    set,
  });

  return {
    bytes: pack(entries, 946684800),
    theme,
    spinePaths,
    tocHrefs,
    figureProvenance,
    warnings,
  };
}

async function finalizeConvertedEpubBuild(args: {
  candidate: string;
  output: string;
  reports: string;
  spec: PdfSpec;
  firstBuild: Awaited<ReturnType<typeof renderPdfSpecToEpub>>;
  frontmatterSpine: string[];
  verificationEvidence: ReturnType<typeof buildVerificationEvidence>;
  target: ConversionTarget;
  glossary?: ZhconvertGlossary;
  online?: boolean;
  signal?: AbortSignal;
}) {
  const {
    candidate,
    output,
    reports,
    spec,
    firstBuild,
    frontmatterSpine,
    verificationEvidence,
    target,
    glossary,
    online,
    signal,
  } = args;
  const validation = await checkEpubConformance(candidate, { reports, signal });
  if (validation.status !== "pass") {
    fail(
      "PDF_EPUB_VALIDATION",
      "Generated EPUB failed EPUBCheck 3.4 conformance",
      validation,
    );
  }
  const converted = await convertEpub(candidate, {
    target,
    glossary,
    output,
    online,
    signal,
  });
  const convEpubcheckVersion =
    converted.gates.validation.epubcheck?.version ??
    validation.epubcheck.version;
  const qaEvidence = buildPdfQaEvidence({
    outputSha256: converted.artifact.sha256,
    qaReport: converted.gates.qa,
    epubcheckVersion: convEpubcheckVersion,
    validationPassed: converted.gates.validation.status === "pass",
    reportPath: path.join(`${output}.reports`, "qa", "report.json"),
  });
  const result = {
    status: "pass" as const,
    operation: "pdf-to-epub" as const,
    targetStandard: "EPUB 3.4",
    theme: firstBuild.theme,
    classification: spec.source.classification,
    source: spec.source.path,
    sourceSha256: spec.source.sha256,
    output,
    outputSha256: converted.artifact.sha256,
    frontmatterSpine,
    tocHrefs: firstBuild.tocHrefs,
    colophonExcludedFromToc: true as const,
    figureProvenance: firstBuild.figureProvenance,
    verification: verificationEvidence,
    warnings: firstBuild.warnings,
    metadata: spec.metadata,
    validation: converted.gates.validation,
    qa: converted.gates.qa,
    qaEvidence,
    ace: converted.gates.ace,
    platformLint: {
      appleBooks: converted.gates.apple,
      kindle: converted.gates.kindle,
    },
    chineseConversion: converted,
    reproducible:
      converted.reproducibility.firstSha256 ===
      converted.reproducibility.secondSha256,
    reports,
  };
  await json(path.join(reports, "pdf-import.json"), result);
  return result;
}

export async function buildEpubFromPdfSpec(
  specFileOrObject: string | PdfSpec,
  outputEpubFile: string,
  options: {
    theme?: BookTheme;
    verification?: string | PdfVerificationFile;
    renderManifest?: string | PdfRenderManifest;
    release?: boolean;
    to?: ConversionTarget;
    glossary?: ZhconvertGlossary;
    online?: boolean;
    reports?: string;
    signal?: AbortSignal;
  } = {},
) {
  checkAbort(options.signal);
  const output = path.resolve(outputEpubFile);
  if (path.extname(output).toLowerCase() !== ".epub") {
    fail("UNSUPPORTED_FORMAT", "Output path must use the .epub extension");
  }
  if (await exists(output)) {
    fail("OUTPUT_EXISTS", `Refusing to overwrite existing output: ${output}`);
  }

  const { spec, specBaseDir } =
    await loadAndValidatePdfSpecInput(specFileOrObject);

  const [{ verification, verificationFileSha256 }, renderManifest] =
    await Promise.all([
      resolveOptionalVerification(options.verification),
      resolveOptionalRenderManifest(
        options.renderManifest,
        spec.renderManifestPath,
      ),
    ]);

  const buildOpts = { theme: options.theme, verification, renderManifest };
  const firstBuild = await renderPdfSpecToEpub(spec, specBaseDir, buildOpts);
  const secondBuild = await renderPdfSpecToEpub(spec, specBaseDir, buildOpts);
  if (!firstBuild.bytes.equals(secondBuild.bytes)) {
    fail(
      "NONDETERMINISTIC_BUILD",
      "Repeated PDF-to-EPUB builds produced different bytes",
    );
  }
  if (firstBuild.tocHrefs.some((h) => h.includes("colophon.xhtml"))) {
    fail(
      "COLOPHON_IN_TOC",
      "Colophon must never be included in TOC navigation",
    );
  }

  const reports = path.resolve(options.reports ?? `${output}.reports`);
  await fs.mkdir(reports, { recursive: true });
  const runId = randomUUID();
  const candidate = `${output}.${runId}.candidate.epub`;
  const verificationEvidence = buildVerificationEvidence(
    spec,
    verification,
    verificationFileSha256,
  );

  try {
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(candidate, firstBuild.bytes, { flag: "wx" });

    const inspected = inspectBytes(firstBuild.bytes, true);
    const internal = validateInternal(inspected);
    if (internal.status !== "pass") {
      fail(
        "PDF_EPUB_VALIDATION",
        "Generated EPUB failed internal EPUB 3.4 policy checks",
        internal,
      );
    }

    const frontmatterSpine = extractFrontmatterSpine(firstBuild.spinePaths);
    if (options.to) {
      return await finalizeConvertedEpubBuild({
        candidate,
        output,
        reports,
        spec,
        firstBuild,
        frontmatterSpine,
        verificationEvidence,
        target: options.to,
        glossary: options.glossary,
        online: options.online,
        signal: options.signal,
      });
    }

    const { validation, ace, qaStatus, qaReport, qaReportPath, platformLint } =
      await runDirectValidationAndQa({
        candidate,
        inspected,
        reports,
        release: Boolean(options.release),
        signal: options.signal,
      });

    checkAbort(options.signal);
    await fs.link(candidate, output);
    const outputSha256 = inspected.sha256;
    const qaEvidence = buildPdfQaEvidence({
      outputSha256,
      qaReport,
      epubcheckVersion: validation.epubcheck.version,
      validationPassed: validation.status === "pass",
      reportPath: qaReportPath,
    });
    const result = {
      status: "pass" as const,
      operation: "pdf-to-epub" as const,
      targetStandard: "EPUB 3.4",
      theme: firstBuild.theme,
      classification: spec.source.classification,
      source: spec.source.path,
      sourceSha256: spec.source.sha256,
      output,
      outputSha256,
      frontmatterSpine,
      tocHrefs: firstBuild.tocHrefs,
      colophonExcludedFromToc: true as const,
      figureProvenance: firstBuild.figureProvenance,
      verification: verificationEvidence,
      warnings: firstBuild.warnings,
      metadata: spec.metadata,
      validation,
      ...(ace ? { ace } : {}),
      qa: qaReport ?? qaStatus,
      qaEvidence,
      ...(platformLint ? { platformLint } : {}),
      reproducible: true,
      reports,
    };
    await json(path.join(reports, "pdf-import.json"), result);
    return result;
  } finally {
    await fs.rm(candidate, { force: true });
  }
}

export async function convertPdfToEpub(
  pdfFile: string,
  outputEpubFile: string,
  options: {
    theme?: BookTheme;
    spec?: string;
    verification?: string;
    renderManifest?: string;
    release?: boolean;
    to?: ConversionTarget;
    glossary?: ZhconvertGlossary;
    online?: boolean;
    reports?: string;
    signal?: AbortSignal;
  } = {},
) {
  checkAbort(options.signal);
  if (!isPdfPath(pdfFile)) {
    fail("UNSUPPORTED_FORMAT", "Choose a .pdf source file");
  }
  const resolvedPdf = path.resolve(pdfFile);
  const sourceBytes = await readSourceFile(resolvedPdf);
  const sourceSha256 = sha256(sourceBytes);

  if (options.spec) {
    const specObj = await readJson<unknown>(path.resolve(options.spec));
    const parsed = pdfSpecSchema.safeParse(specObj);
    if (!parsed.success) fail("PDF_SPEC_INVALID", parsed.error.message);
    if (parsed.data.source.sha256 !== sourceSha256) {
      fail(
        "SOURCE_HASH_MISMATCH",
        `Source PDF SHA-256 (${sourceSha256}) does not match --spec (${parsed.data.source.sha256})`,
      );
    }
    const built = await buildEpubFromPdfSpec(options.spec, outputEpubFile, {
      theme: options.theme,
      verification: options.verification,
      renderManifest: options.renderManifest,
      release: options.release,
      to: options.to,
      glossary: options.glossary,
      online: options.online,
      reports: options.reports,
      signal: options.signal,
    });
    if (sha256(await readSourceFile(resolvedPdf)) !== sourceSha256) {
      fail("SOURCE_CHANGED", "Source PDF changed during conversion");
    }
    return built;
  }

  const tmpAssets = await fs.mkdtemp(
    path.join(os.tmpdir(), "quillbind-pdf-assets-"),
  );
  try {
    const { inspection, pages } = await extractPdfRawPages(resolvedPdf, {
      assetsDir: tmpAssets,
      signal: options.signal,
    });
    stripRunningHeadersAndFooters(pages);
    stitchPdfPagesInPlace(pages);

    const sampleText = pages
      .slice(0, 5)
      .flatMap((p) => p.blocks.map(extractBlockPlainText))
      .join(" ");
    const title =
      inspection.info.Title?.trim() ||
      path.basename(resolvedPdf, path.extname(resolvedPdf));
    const rawAuthor = inspection.info.Author?.trim();
    const authors = rawAuthor
      ? rawAuthor
          .split(/[;,；、]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : ["Unknown"];
    const lang = guessLanguage(`${title} ${sampleText}`);

    const autoSpec: PdfSpec = {
      schemaVersion: PDF_SPEC_SCHEMA_VERSION,
      kind: "quillbind-pdf-spec",
      ...(options.theme ? { theme: options.theme } : {}),
      source: {
        path: inspection.path,
        sha256: inspection.sha256,
        pdfVersion: inspection.pdfVersion,
        pageCount: inspection.pageCount,
        classification: inspection.classification,
      },
      metadata: {
        title,
        authors,
        language: lang,
        description: inspection.info.Subject?.trim() ?? "",
        tags: [],
        modified: "2000-01-01T00:00:00Z",
      },
      frontmatter: {
        titlepage: { title, authors },
        includeTitlepage: true,
        includeColophon: false,
      },
      outline: inspection.outline,
      shards: inspection.shards,
      pages,
    };

    const built = await buildEpubFromPdfSpec(autoSpec, outputEpubFile, {
      theme: options.theme,
      verification: options.verification,
      renderManifest: options.renderManifest,
      release: options.release,
      to: options.to,
      glossary: options.glossary,
      online: options.online,
      reports: options.reports,
      signal: options.signal,
    });
    if (sha256(await readSourceFile(resolvedPdf)) !== sourceSha256) {
      fail("SOURCE_CHANGED", "Source PDF changed during conversion");
    }
    return built;
  } finally {
    await fs.rm(tmpAssets, { recursive: true, force: true });
  }
}
