import fs from "node:fs/promises";
import path from "node:path";
import { fail } from "../errors.js";
import { exists } from "../files.js";
import { json, readJson } from "../json.js";
import { assertNewOutputDir } from "../shard-common.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pageRequiresOcrVerification,
  pdfPageFileSchema,
  pdfRenderManifestSchema,
  pdfShardFileSchema,
  pdfSpecSchema,
  type PdfDiagnostic,
  type PdfPageFile,
  type PdfPreviewFormat,
  type PdfRenderManifest,
  type PdfShardFile,
  type PdfSpec,
  type PdfSpecPage,
  type PdfTileMode,
} from "../pdf-model.js";
import type { BookTheme } from "../styles.js";
import { extractPdfRawPages } from "./inspect.js";
import { lintPdfShardPages } from "./shard-lint.js";
import { compilePdfPageMarkdown } from "./shard-md-compile.js";
import { renderPageDraftToMarkdown } from "./shard-md-render.js";
import {
  extractJsonKind,
  resolveShardInputs,
  validateSingleShardFile,
} from "./shard-workflow-helpers.js";
import {
  assertNewOutput,
  extractBlockPlainText,
  guessLanguage,
  stitchPdfPagesInPlace,
  stripRunningHeadersAndFooters,
  validateSpecFootnotes,
  validateTableGrid,
} from "./spec-verify.js";

export async function initPdfSpec(
  pdfFile: string,
  outputSpecFile: string,
  options: {
    theme?: BookTheme;
    pages?: string;
    shardSize?: number;
    tokenBudget?: number;
    renderDir?: string;
    dpi?: number;
    tiles?: boolean;
    tileMode?: PdfTileMode;
    previewFormat?: PdfPreviewFormat;
    jobs?: number;
    forceRender?: boolean;
    assetsDir?: string;
    signal?: AbortSignal;
  } = {},
): Promise<{
  status: "pass";
  operation: "pdf-init-spec";
  specPath: string;
  theme: BookTheme;
  classification: PdfSpec["source"]["classification"];
  pageCount: number;
  shards: PdfSpec["shards"];
  unverifiedPages: number[];
  renderManifestPath?: string;
}> {
  const outPath = await assertNewOutput(outputSpecFile);
  const { inspection, pages } = await extractPdfRawPages(pdfFile, options);
  stripRunningHeadersAndFooters(pages);
  stitchPdfPagesInPlace(pages);

  const sampleText = pages
    .slice(0, 5)
    .flatMap((p) => p.blocks.map(extractBlockPlainText))
    .join(" ");
  const inferredTitle =
    inspection.info.Title?.trim() ||
    path.basename(pdfFile, path.extname(pdfFile));
  const rawAuthor = inspection.info.Author?.trim();
  const authors = rawAuthor
    ? rawAuthor
        .split(/[;,；、]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : ["Unknown"];
  const lang = guessLanguage(`${inferredTitle} ${sampleText}`);

  const spec: PdfSpec = {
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
      title: inferredTitle,
      authors,
      language: lang,
      description: inspection.info.Subject?.trim() ?? "",
      tags: [],
      modified: "2000-01-01T00:00:00Z",
    },
    frontmatter: {
      titlepage: { title: inferredTitle, authors },
      includeTitlepage: true,
      includeColophon: false,
    },
    outline: inspection.outline,
    shards: inspection.shards,
    ...(inspection.renderManifestPath
      ? {
          renderManifestPath: inspection.renderManifestPath,
          renderManifestSha256: inspection.renderManifestSha256,
        }
      : {}),
    pages,
  };

  const validated = pdfSpecSchema.parse(spec);
  await fs.writeFile(outPath, JSON.stringify(validated, null, 2) + "\n", {
    flag: "wx",
  });
  const unverifiedPages = validated.pages
    .filter((p) => pageRequiresOcrVerification(p))
    .map((p) => p.page);
  return {
    status: "pass",
    operation: "pdf-init-spec",
    specPath: outPath,
    theme: validated.theme ?? "literature",
    classification: validated.source.classification,
    pageCount: validated.pages.length,
    shards: validated.shards,
    unverifiedPages,
    ...(validated.renderManifestPath
      ? { renderManifestPath: validated.renderManifestPath }
      : {}),
  };
}

interface WriteShardOptions {
  spec: PdfSpec;
  resolvedOut: string;
  format: "md" | "json";
  manifestByPage: ReadonlyMap<number, PdfRenderManifest["pages"][number]>;
  includeOcrDraft?: boolean;
}

async function writePdfShardOutput(
  shard: PdfSpec["shards"][number],
  opts: WriteShardOptions,
): Promise<{
  id: string;
  pageStart: number;
  pageEnd: number;
  files: string[];
}> {
  const slicePages = opts.spec.pages.filter(
    (p) => p.page >= shard.pageStart && p.page <= shard.pageEnd,
  );
  if (opts.format === "md") {
    const shardDir = path.join(opts.resolvedOut, shard.id);
    await fs.mkdir(shardDir, { recursive: true });
    const files = await Promise.all(
      slicePages.map(async (p) => {
        const mdPath = path.join(
          shardDir,
          `p${String(p.page).padStart(4, "0")}.md`,
        );
        const content = renderPageDraftToMarkdown(
          opts.spec,
          p,
          opts.manifestByPage.get(p.page),
          { includeOcrDraft: opts.includeOcrDraft },
        );
        await fs.writeFile(mdPath, content, { flag: "wx" });
        return mdPath;
      }),
    );
    return {
      id: shard.id,
      pageStart: shard.pageStart,
      pageEnd: shard.pageEnd,
      files,
    };
  }
  const shardPath = path.join(opts.resolvedOut, `${shard.id}.json`);
  const shardPayload: PdfShardFile = {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-shard",
    sourceSha256: opts.spec.source.sha256,
    shard,
    pages: slicePages,
  };
  await fs.writeFile(shardPath, JSON.stringify(shardPayload, null, 2) + "\n", {
    flag: "wx",
  });
  return {
    id: shard.id,
    pageStart: shard.pageStart,
    pageEnd: shard.pageEnd,
    files: [shardPath],
  };
}

/** Generate per-shard or per-page editable Markdown/JSON drafts for parallel LLM workers. */
export async function initPdfShards(
  baseSpecFile: string,
  outputDir: string,
  options: {
    format?: "md" | "json";
    renderManifest?: string;
    includeOcrDraft?: boolean;
  } = {},
): Promise<{
  status: "pass";
  operation: "pdf-shard-init";
  outputDir: string;
  format: "md" | "json";
  shards: { id: string; pageStart: number; pageEnd: number; files: string[] }[];
  indexPath: string;
}> {
  const format = options.format ?? "md";
  const resolvedOut = await assertNewOutputDir(
    outputDir,
    `Refusing to overwrite existing shard directory: ${path.resolve(outputDir)}`,
  );
  const baseRaw = await readJson<unknown>(path.resolve(baseSpecFile));
  const parsed = pdfSpecSchema.safeParse(baseRaw);
  if (!parsed.success) fail("PDF_SPEC_INVALID", parsed.error.message);
  const spec = parsed.data;

  const manifestPath = options.renderManifest ?? spec.renderManifestPath;
  let manifest: PdfRenderManifest | undefined;
  if (manifestPath && (await exists(path.resolve(manifestPath)))) {
    const mRaw = await readJson<unknown>(path.resolve(manifestPath));
    manifest = pdfRenderManifestSchema.parse(mRaw);
  }
  const manifestByPage = new Map(
    (manifest?.pages ?? []).map((p) => [p.page, p]),
  );

  await fs.mkdir(resolvedOut, { recursive: true });
  const shardOutputs = await Promise.all(
    spec.shards.map((shard) =>
      writePdfShardOutput(shard, {
        spec,
        resolvedOut,
        format,
        manifestByPage,
        includeOcrDraft: options.includeOcrDraft,
      }),
    ),
  );

  const indexPath = path.join(resolvedOut, "shards-index.json");
  await json(indexPath, {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-shards-index",
    sourceSha256: spec.source.sha256,
    format,
    shards: shardOutputs,
  });

  return {
    status: "pass",
    operation: "pdf-shard-init",
    outputDir: resolvedOut,
    format,
    shards: shardOutputs,
    indexPath,
  };
}

/** Validate shard JSON, per-page JSON, or per-page Markdown files with line-numbered diagnostics. */
export async function validatePdfShard(inputPath: string): Promise<{
  status: "pass" | "fail";
  operation: "pdf-validate-shard";
  filesChecked: number;
  pageCount: number;
  diagnostics: PdfDiagnostic[];
}> {
  const files = await resolveShardInputs(inputPath);
  const fileResults = await Promise.all(files.map(validateSingleShardFile));
  const diagnostics: PdfDiagnostic[] = [];
  const collectedPages: PdfSpecPage[] = [];
  const fileByPage = new Map<number, string>();

  for (const result of fileResults) {
    diagnostics.push(...result.diagnostics);
    for (const p of result.pages) {
      fileByPage.set(p.page, result.file);
      collectedPages.push(p);
    }
  }

  const tableDiagnostics = collectedPages.flatMap((p) =>
    p.blocks.flatMap((b) =>
      b.kind === "table" ? validateTableGrid(b, { page: p.page }) : [],
    ),
  );
  const sortedCollected = [...collectedPages].sort((a, b) => a.page - b.page);
  diagnostics.push(
    ...tableDiagnostics,
    ...validateSpecFootnotes(sortedCollected, {
      checkPairing: true,
      allowUnmatchedGlobalIds: true,
    }),
    ...(await lintPdfShardPages(sortedCollected, { fileByPage })),
  );

  const hasError = diagnostics.some((d) => d.severity === "error");
  return {
    status: hasError ? "fail" : "pass",
    operation: "pdf-validate-shard",
    filesChecked: files.length,
    pageCount: collectedPages.length,
    diagnostics,
  };
}

function registerMergedPage(
  incoming: PdfSpecPage,
  baseByPage: ReadonlyMap<number, PdfSpecPage>,
  byPage: Map<number, PdfSpecPage>,
): void {
  if (byPage.has(incoming.page)) {
    fail(
      "PDF_SHARD_OVERLAP",
      `Duplicate page ${incoming.page} across shard/page inputs`,
    );
  }
  const basePage = baseByPage.get(incoming.page);
  const geometry = incoming.geometry ?? basePage?.geometry;
  const inkStats = incoming.inkStats ?? basePage?.inkStats;
  const rawOcrDraft = incoming.rawOcrDraft || basePage?.rawOcrDraft;
  const render = incoming.render ?? basePage?.render;
  byPage.set(incoming.page, {
    ...incoming,
    // Preserve deterministic base geometry, raw OCR draft, and render metadata if worker omitted them.
    ...(geometry ? { geometry } : {}),
    ...(inkStats ? { inkStats } : {}),
    ...(rawOcrDraft ? { rawOcrDraft } : {}),
    ...(render ? { render } : {}),
  });
}

function mergeMarkdownShardInput(
  sf: string,
  mdText: string,
  base: PdfSpec,
  baseByPage: ReadonlyMap<number, PdfSpecPage>,
  byPage: Map<number, PdfSpecPage>,
): void {
  const compiled = compilePdfPageMarkdown(mdText, sf);
  const mdErrors = compiled.diagnostics.filter((d) => d.severity === "error");
  if (mdErrors.length > 0) {
    fail(
      mdErrors[0].code,
      `${sf}:${mdErrors[0].line ?? 1}: ${mdErrors[0].message}`,
      mdErrors,
    );
  }
  if (compiled.sourceSha256 && compiled.sourceSha256 !== base.source.sha256) {
    fail(
      "SOURCE_HASH_MISMATCH",
      `Page Markdown ${sf} sourceSha256 (${compiled.sourceSha256}) does not match base spec (${base.source.sha256})`,
    );
  }
  const basePage = baseByPage.get(compiled.pageNumber);
  if (!basePage) {
    fail(
      "PDF_SHARD_RANGE",
      `Page Markdown ${sf} declares page ${compiled.pageNumber} not found in base spec`,
    );
  }
  registerMergedPage(
    {
      ...basePage,
      ...(compiled.sectionId ? { sectionId: compiled.sectionId } : {}),
      blocks: compiled.blocks,
      footnotes: compiled.footnotes,
      ...(compiled.transcription
        ? { transcription: compiled.transcription }
        : {}),
      ...(compiled.render ? { render: compiled.render } : {}),
    },
    baseByPage,
    byPage,
  );
}

function mergePageJsonInput(
  sf: string,
  raw: unknown,
  base: PdfSpec,
  baseByPage: ReadonlyMap<number, PdfSpecPage>,
  byPage: Map<number, PdfSpecPage>,
): void {
  const parsed = pdfPageFileSchema.safeParse(raw);
  if (!parsed.success) {
    fail("PDF_SHARD_INVALID", `${sf}: ${parsed.error.message}`);
  }
  const pageFile: PdfPageFile = parsed.data;
  if (pageFile.sourceSha256 !== base.source.sha256) {
    fail(
      "SOURCE_HASH_MISMATCH",
      `Page file ${sf} sourceSha256 (${pageFile.sourceSha256}) does not match base spec (${base.source.sha256})`,
    );
  }
  registerMergedPage(pageFile.page, baseByPage, byPage);
}

function mergeShardJsonInput(
  sf: string,
  raw: unknown,
  base: PdfSpec,
  baseByPage: ReadonlyMap<number, PdfSpecPage>,
  byPage: Map<number, PdfSpecPage>,
): void {
  const parsed = pdfShardFileSchema.safeParse(raw);
  if (!parsed.success) {
    fail("PDF_SHARD_INVALID", `${sf}: ${parsed.error.message}`);
  }
  const shardData = parsed.data;
  if (shardData.sourceSha256 !== base.source.sha256) {
    fail(
      "SOURCE_HASH_MISMATCH",
      `Shard ${sf} sourceSha256 (${shardData.sourceSha256}) does not match base spec (${base.source.sha256})`,
    );
  }
  for (const p of shardData.pages) {
    if (
      p.page < shardData.shard.pageStart ||
      p.page > shardData.shard.pageEnd
    ) {
      fail(
        "PDF_SHARD_RANGE",
        `Shard ${shardData.shard.id} contains out-of-slice page ${p.page} (expected ${shardData.shard.pageStart}..${shardData.shard.pageEnd})`,
      );
    }
    registerMergedPage(p, baseByPage, byPage);
  }
}

function mergeJsonShardInput(
  sf: string,
  raw: unknown,
  base: PdfSpec,
  baseByPage: ReadonlyMap<number, PdfSpecPage>,
  byPage: Map<number, PdfSpecPage>,
): void {
  if (extractJsonKind(raw) === "quillbind-pdf-page") {
    mergePageJsonInput(sf, raw, base, baseByPage, byPage);
    return;
  }
  mergeShardJsonInput(sf, raw, base, baseByPage, byPage);
}

async function mergeSingleShardInput(
  sf: string,
  base: PdfSpec,
  baseByPage: ReadonlyMap<number, PdfSpecPage>,
  byPage: Map<number, PdfSpecPage>,
): Promise<void> {
  if (sf.endsWith(".md")) {
    const mdText = await fs.readFile(sf, "utf8");
    mergeMarkdownShardInput(sf, mdText, base, baseByPage, byPage);
    return;
  }
  const raw = await readJson<unknown>(sf);
  mergeJsonShardInput(sf, raw, base, baseByPage, byPage);
}

function assertMergedPagesValid(
  basePages: readonly PdfSpecPage[],
  byPage: ReadonlyMap<number, PdfSpecPage>,
): PdfSpecPage[] {
  for (const expectedPage of basePages) {
    if (!byPage.has(expectedPage.page)) {
      fail(
        "PDF_SHARD_GAP",
        `Missing page ${expectedPage.page} in merged shards`,
      );
    }
  }
  const mergedPages = [...byPage.values()].sort((a, b) => a.page - b.page);
  stitchPdfPagesInPlace(mergedPages);

  // Enforce global footnote ID uniqueness and valid table grids before emitting merged spec.
  const fnIssues = validateSpecFootnotes(mergedPages, {
    checkPairing: false,
  }).filter((d) => d.severity === "error");
  if (fnIssues.length > 0) {
    fail(fnIssues[0].code, fnIssues.map((i) => i.message).join("; "), fnIssues);
  }
  const tableIssues = mergedPages.flatMap((p) =>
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
  return mergedPages;
}

export async function mergePdfShards(
  baseSpecFile: string,
  shardInput: string,
  outputSpecFile: string,
): Promise<{
  status: "pass";
  operation: "pdf-merge-shards";
  output: string;
  mergedInputs: number;
  pageCount: number;
  unverifiedPages: number[];
}> {
  const outPath = await assertNewOutput(outputSpecFile);
  const baseRaw = await readJson<unknown>(path.resolve(baseSpecFile));
  const baseParsed = pdfSpecSchema.safeParse(baseRaw);
  if (!baseParsed.success) fail("PDF_SPEC_INVALID", baseParsed.error.message);
  const base = baseParsed.data;
  const baseByPage = new Map(base.pages.map((p) => [p.page, p]));

  const inputFiles = await resolveShardInputs(shardInput);
  const byPage = new Map<number, PdfSpecPage>();
  await inputFiles.reduce<Promise<void>>(
    (chain, sf) =>
      chain.then(() => mergeSingleShardInput(sf, base, baseByPage, byPage)),
    Promise.resolve(),
  );

  const mergedPages = assertMergedPagesValid(base.pages, byPage);
  const mergedSpec: PdfSpec = pdfSpecSchema.parse({
    ...base,
    pages: mergedPages,
  });
  await fs.writeFile(outPath, JSON.stringify(mergedSpec, null, 2) + "\n", {
    flag: "wx",
  });
  const unverifiedPages = mergedSpec.pages
    .filter((p) => pageRequiresOcrVerification(p) && !p.verification)
    .map((p) => p.page);
  return {
    status: "pass",
    operation: "pdf-merge-shards",
    output: outPath,
    mergedInputs: inputFiles.length,
    pageCount: mergedSpec.pages.length,
    unverifiedPages,
  };
}
