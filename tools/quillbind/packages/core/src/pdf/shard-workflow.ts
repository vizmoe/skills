import fs from "node:fs/promises";
import path from "node:path";
import { fail } from "../errors.js";
import { exists } from "../files.js";
import { json, readJson } from "../json.js";
import { assertNewOutputDir, resolveShardInputFiles } from "../shard-common.js";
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
  const shardOutputs: {
    id: string;
    pageStart: number;
    pageEnd: number;
    files: string[];
  }[] = [];

  for (const shard of spec.shards) {
    const slicePages = spec.pages.filter(
      (p) => p.page >= shard.pageStart && p.page <= shard.pageEnd,
    );
    const files: string[] = [];
    if (format === "md") {
      const shardDir = path.join(resolvedOut, shard.id);
      await fs.mkdir(shardDir, { recursive: true });
      for (const p of slicePages) {
        const mdPath = path.join(
          shardDir,
          `p${String(p.page).padStart(4, "0")}.md`,
        );
        const content = renderPageDraftToMarkdown(
          spec,
          p,
          manifestByPage.get(p.page),
          { includeOcrDraft: options.includeOcrDraft },
        );
        await fs.writeFile(mdPath, content, { flag: "wx" });
        files.push(mdPath);
      }
    } else {
      const shardPath = path.join(resolvedOut, `${shard.id}.json`);
      const shardPayload: PdfShardFile = {
        schemaVersion: PDF_SPEC_SCHEMA_VERSION,
        kind: "quillbind-pdf-shard",
        sourceSha256: spec.source.sha256,
        shard,
        pages: slicePages,
      };
      await fs.writeFile(
        shardPath,
        JSON.stringify(shardPayload, null, 2) + "\n",
        { flag: "wx" },
      );
      files.push(shardPath);
    }
    shardOutputs.push({
      id: shard.id,
      pageStart: shard.pageStart,
      pageEnd: shard.pageEnd,
      files,
    });
  }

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

function findJsonLineForPath(
  sourceText: string,
  jsonPath: (string | number)[],
): number {
  const lines = sourceText.split(/\r?\n/u);
  const keySegments = jsonPath.filter(
    (seg): seg is string => typeof seg === "string",
  );
  let startLine = 0;
  for (const key of keySegments) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`"${escaped}"\\s*:`);
    for (let i = startLine; i < lines.length; i++) {
      if (re.test(lines[i])) {
        startLine = i;
        break;
      }
    }
  }
  return startLine + 1;
}

function lineFromJsonSyntaxError(sourceText: string, message: string): number {
  const posMatch = /position\s+(\d+)/i.exec(message);
  if (posMatch) {
    const offset = Number(posMatch[1]);
    return sourceText.slice(0, offset).split(/\r?\n/u).length;
  }
  const lineMatch = /line\s+(\d+)/i.exec(message);
  return lineMatch ? Number(lineMatch[1]) : 1;
}

async function resolveShardInputs(shardInput: string): Promise<string[]> {
  return resolveShardInputFiles(shardInput, {
    missingMessage: (resolved) => `Shard input does not exist: ${resolved}`,
    emptyMessage: "No shard JSON or per-page Markdown files found",
    filenameFilter: /^(?:p\d+\.(?:md|json)|shard-[^/\\]+\.(?:md|json))$/iu,
  });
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
  const diagnostics: PdfDiagnostic[] = [];
  const collectedPages: PdfSpecPage[] = [];
  const fileByPage = new Map<number, string>();

  for (const file of files) {
    const text = await fs.readFile(file, "utf8");
    if (file.endsWith(".md")) {
      const compiled = compilePdfPageMarkdown(text, file);
      diagnostics.push(...compiled.diagnostics);
      if (compiled.pageNumber >= 1) {
        fileByPage.set(compiled.pageNumber, file);
        collectedPages.push({
          page: compiled.pageNumber,
          widthPt: 595,
          heightPt: 842,
          rotate: 0,
          classification: "scanned",
          ocrTrust: "unverified-embedded",
          ...(compiled.sectionId ? { sectionId: compiled.sectionId } : {}),
          blocks: compiled.blocks,
          footnotes: compiled.footnotes,
          ...(compiled.transcription
            ? { transcription: compiled.transcription }
            : {}),
          ...(compiled.render ? { render: compiled.render } : {}),
        });
      }
      continue;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      diagnostics.push({
        code: "PDF_SHARD_JSON_SYNTAX",
        severity: "error",
        file,
        line: lineFromJsonSyntaxError(text, String(err)),
        message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const kind =
      raw && typeof raw === "object" && "kind" in raw
        ? (raw as { kind?: unknown }).kind
        : undefined;
    if (kind === "quillbind-pdf-page") {
      const parsed = pdfPageFileSchema.safeParse(raw);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const pathParts = issue.path.filter(
            (s): s is string | number =>
              typeof s === "string" || typeof s === "number",
          );
          diagnostics.push({
            code: "PDF_SHARD_SCHEMA",
            severity: "error",
            file,
            line: findJsonLineForPath(text, pathParts),
            path: pathParts.join("."),
            message: issue.message,
          });
        }
      } else {
        fileByPage.set(parsed.data.page.page, file);
        collectedPages.push(parsed.data.page);
      }
    } else {
      const parsed = pdfShardFileSchema.safeParse(raw);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const pathParts = issue.path.filter(
            (s): s is string | number =>
              typeof s === "string" || typeof s === "number",
          );
          diagnostics.push({
            code: "PDF_SHARD_SCHEMA",
            severity: "error",
            file,
            line: findJsonLineForPath(text, pathParts),
            path: pathParts.join("."),
            message: issue.message,
          });
        }
      } else {
        for (const p of parsed.data.pages) {
          if (
            p.page < parsed.data.shard.pageStart ||
            p.page > parsed.data.shard.pageEnd
          ) {
            diagnostics.push({
              code: "PDF_SHARD_RANGE",
              severity: "error",
              file,
              page: p.page,
              message: `Page ${p.page} outside shard range ${parsed.data.shard.pageStart}..${parsed.data.shard.pageEnd}`,
            });
          }
          fileByPage.set(p.page, file);
          collectedPages.push(p);
        }
      }
    }
  }

  for (const p of collectedPages) {
    for (const b of p.blocks) {
      if (b.kind === "table") {
        diagnostics.push(...validateTableGrid(b, { page: p.page }));
      }
    }
  }
  const sortedCollected = [...collectedPages].sort((a, b) => a.page - b.page);
  diagnostics.push(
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

  const registerMergedPage = (incoming: PdfSpecPage) => {
    if (byPage.has(incoming.page)) {
      fail(
        "PDF_SHARD_OVERLAP",
        `Duplicate page ${incoming.page} across shard/page inputs`,
      );
    }
    const basePage = baseByPage.get(incoming.page);
    byPage.set(incoming.page, {
      ...incoming,
      // Preserve deterministic base geometry, raw OCR draft, and render metadata if worker omitted them.
      ...(incoming.geometry
        ? { geometry: incoming.geometry }
        : basePage?.geometry
          ? { geometry: basePage.geometry }
          : {}),
      ...(incoming.inkStats
        ? { inkStats: incoming.inkStats }
        : basePage?.inkStats
          ? { inkStats: basePage.inkStats }
          : {}),
      ...(incoming.rawOcrDraft
        ? { rawOcrDraft: incoming.rawOcrDraft }
        : basePage?.rawOcrDraft
          ? { rawOcrDraft: basePage.rawOcrDraft }
          : {}),
      ...(incoming.render
        ? { render: incoming.render }
        : basePage?.render
          ? { render: basePage.render }
          : {}),
    });
  };

  for (const sf of inputFiles) {
    if (sf.endsWith(".md")) {
      const mdText = await fs.readFile(sf, "utf8");
      const compiled = compilePdfPageMarkdown(mdText, sf);
      const mdErrors = compiled.diagnostics.filter(
        (d) => d.severity === "error",
      );
      if (mdErrors.length > 0) {
        fail(
          mdErrors[0].code,
          `${sf}:${mdErrors[0].line ?? 1}: ${mdErrors[0].message}`,
          mdErrors,
        );
      }
      if (
        compiled.sourceSha256 &&
        compiled.sourceSha256 !== base.source.sha256
      ) {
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
      registerMergedPage({
        ...basePage,
        ...(compiled.sectionId ? { sectionId: compiled.sectionId } : {}),
        blocks: compiled.blocks,
        footnotes: compiled.footnotes,
        ...(compiled.transcription
          ? { transcription: compiled.transcription }
          : {}),
        ...(compiled.render ? { render: compiled.render } : {}),
      });
      continue;
    }

    const raw = await readJson<unknown>(sf);
    const kind =
      raw && typeof raw === "object" && "kind" in raw
        ? (raw as { kind?: unknown }).kind
        : undefined;
    if (kind === "quillbind-pdf-page") {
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
      registerMergedPage(pageFile.page);
    } else {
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
        registerMergedPage(p);
      }
    }
  }

  for (const expectedPage of base.pages) {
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
