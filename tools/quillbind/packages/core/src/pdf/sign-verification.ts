import fs from "node:fs/promises";
import path from "node:path";
import { fail } from "../errors.js";
import { exists } from "../files.js";
import { sha256 } from "../hash.js";
import { readJson } from "../json.js";
import { isDistinctActor } from "../shard-common.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pageRequiresOcrVerification,
  pdfPageFileSchema,
  pdfRenderManifestSchema,
  pdfShardFileSchema,
  pdfSpecSchema,
  pdfVerificationFileSchema,
  type PdfPageVerificationRecord,
  type PdfRenderManifest,
  type PdfSpecPage,
  type PdfVerificationFile,
} from "../pdf-model.js";
import { formatCompactPageRanges } from "./ledger-store.js";
import { parsePdfPageSelection } from "./render-complexity.js";
import { compilePdfPageMarkdown } from "./shard-md-compile.js";
import {
  extractJsonKind,
  resolveShardInputs,
} from "./shard-workflow-helpers.js";
import { assertNewOutput, computePageContentSha256 } from "./spec-verify.js";

export interface SignPdfVerificationOptions {
  verifierId: string;
  outputPath: string;
  pages?: string;
  renderManifest?: string | PdfRenderManifest;
  tilesReviewed?: string | readonly string[];
  notes?: string;
  mergePaths?: readonly string[];
  force?: boolean;
}

export interface SignPdfVerificationResult {
  status: "pass";
  operation: "pdf-sign-verification";
  outputPath: string;
  sourceSha256: string;
  verifierId: string;
  signedPages: number[];
  mergedPages: number[];
  totalVerifiedPages: number;
  pageRanges: string;
}

interface LoadedSignInput {
  sourceSha256?: string;
  renderManifestPath?: string;
  pages: PdfSpecPage[];
  existingVerification?: PdfVerificationFile;
}

function assertSameSourceSha(
  expected: string | undefined,
  actual: string | undefined,
  label: string,
): string | undefined {
  if (!actual) return expected;
  if (expected && expected !== actual) {
    fail(
      "SOURCE_HASH_MISMATCH",
      `${label} sourceSha256 (${actual}) does not match expected (${expected})`,
    );
  }
  return actual;
}

async function loadSingleJsonTarget(
  resolved: string,
): Promise<LoadedSignInput> {
  const raw = await readJson<unknown>(resolved);
  const kind = extractJsonKind(raw);
  if (kind === "quillbind-pdf-verification") {
    const parsed = pdfVerificationFileSchema.safeParse(raw);
    if (!parsed.success) {
      fail("PDF_VERIFICATION_INVALID", parsed.error.message);
    }
    return {
      sourceSha256: parsed.data.sourceSha256,
      pages: [],
      existingVerification: parsed.data,
    };
  }
  if (kind === "quillbind-pdf-spec") {
    const parsed = pdfSpecSchema.safeParse(raw);
    if (!parsed.success) fail("PDF_SPEC_INVALID", parsed.error.message);
    return {
      sourceSha256: parsed.data.source.sha256,
      renderManifestPath: parsed.data.renderManifestPath,
      pages: parsed.data.pages,
    };
  }
  if (kind === "quillbind-pdf-shard") {
    const parsed = pdfShardFileSchema.safeParse(raw);
    if (!parsed.success) fail("PDF_SHARD_INVALID", parsed.error.message);
    return {
      sourceSha256: parsed.data.sourceSha256,
      pages: parsed.data.pages,
    };
  }
  if (kind === "quillbind-pdf-page") {
    const parsed = pdfPageFileSchema.safeParse(raw);
    if (!parsed.success) fail("PDF_SHARD_INVALID", parsed.error.message);
    return {
      sourceSha256: parsed.data.sourceSha256,
      pages: [parsed.data.page],
    };
  }
  fail(
    "PDF_SHARD_INVALID",
    `Unsupported JSON kind for sign-verification in ${resolved}`,
  );
}

async function loadMarkdownSignFile(file: string): Promise<LoadedSignInput> {
  const text = await fs.readFile(file, "utf8");
  const compiled = compilePdfPageMarkdown(text, file);
  const errors = compiled.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    fail("PDF_SHARD_INVALID", errors.map((e) => e.message).join("; "), errors);
  }
  const page: PdfSpecPage = {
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
  };
  return { sourceSha256: compiled.sourceSha256, pages: [page] };
}

async function loadSignTarget(targetPath: string): Promise<LoadedSignInput> {
  const resolved = path.resolve(targetPath);
  if (!(await exists(resolved))) {
    fail("FILE_NOT_FOUND", `Input path does not exist: ${resolved}`);
  }
  const stat = await fs.stat(resolved);
  if (stat.isFile()) {
    return resolved.endsWith(".md")
      ? loadMarkdownSignFile(resolved)
      : loadSingleJsonTarget(resolved);
  }
  const files = await resolveShardInputs(resolved);
  let sourceSha256: string | undefined;
  const pages: PdfSpecPage[] = [];
  for (const file of files) {
    const loaded = file.endsWith(".md")
      ? await loadMarkdownSignFile(file)
      : await loadSingleJsonTarget(file);
    sourceSha256 = assertSameSourceSha(sourceSha256, loaded.sourceSha256, file);
    pages.push(...loaded.pages);
  }
  return { sourceSha256, pages };
}

function parseTileOverride(
  raw: string | readonly string[] | undefined,
): "all" | string[] | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.toLowerCase() === "all") return "all";
    return trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (raw.length === 1 && raw[0]?.trim().toLowerCase() === "all") return "all";
  return raw.map((s) => s.trim()).filter(Boolean);
}

function resolveTilesReviewedForPage(
  page: PdfSpecPage,
  manifestPage: PdfRenderManifest["pages"][number] | undefined,
  tileOverride: "all" | string[] | undefined,
): string[] {
  const manifestTiles = manifestPage?.tiles ?? [];
  if (manifestTiles.length === 0) return [];

  const validIds = new Set(manifestTiles.map((t) => t.id));
  let chosen: string[];
  if (tileOverride === "all") {
    chosen = manifestTiles.map((t) => t.id);
  } else if (tileOverride !== undefined) {
    chosen = [...new Set(tileOverride)];
  } else {
    chosen = [...new Set(page.render?.tilesReviewed ?? [])];
  }

  if (chosen.length === 0) {
    fail(
      "PDF_TILES_NOT_REVIEWED",
      `Page ${page.page} has rendered tiles in manifest; pass --tiles-reviewed all or explicit tile IDs after inspecting tiles`,
    );
  }
  for (const id of chosen) {
    if (!validIds.has(id)) {
      fail(
        "PDF_TILE_UNKNOWN",
        `Page ${page.page} tile "${id}" is not present in render manifest`,
      );
    }
  }
  return chosen;
}

function signSinglePageRecord(
  page: PdfSpecPage,
  verifierId: string,
  manifestPage: PdfRenderManifest["pages"][number] | undefined,
  tileOverride: "all" | string[] | undefined,
  notes: string | undefined,
  verifiedAt: string,
): PdfPageVerificationRecord {
  const unresolvedCount = page.transcription?.unresolved.length ?? 0;
  if (unresolvedCount > 0) {
    fail(
      "PDF_UNRESOLVED_ITEMS",
      `Page ${page.page} still has ${unresolvedCount} unresolved transcription item(s)`,
    );
  }
  const transcribedBy = page.transcription?.transcribedBy?.trim();
  if (!transcribedBy) {
    fail(
      "PDF_SELF_APPROVAL_FORBIDDEN",
      `Page ${page.page} is missing transcription.transcribedBy; record transcriber identity before independent verification`,
    );
  }
  if (!isDistinctActor(transcribedBy, verifierId)) {
    fail(
      "PDF_SELF_APPROVAL_FORBIDDEN",
      `Page ${page.page} verification requires verifier ("${verifierId}") to differ from transcribedBy ("${transcribedBy}")`,
    );
  }
  const renderSha256 = manifestPage?.sha256 ?? page.render?.sha256;
  const dpi = manifestPage?.dpi ?? page.render?.dpi;
  if (!renderSha256 || !dpi) {
    fail(
      "PDF_RENDER_MISSING",
      `Page ${page.page} lacks render sha256/dpi; pass --render-manifest or attach page.render metadata`,
    );
  }
  const tilesReviewed = resolveTilesReviewedForPage(
    page,
    manifestPage,
    tileOverride,
  );
  return {
    page: page.page,
    renderSha256,
    dpi,
    tilesReviewed,
    transcribedBy,
    verifiedBy: verifierId,
    contentSha256: computePageContentSha256(page),
    status: "verified",
    unresolved: [],
    verifiedAt,
    ...(notes ? { notes } : {}),
  };
}

function mergeVerificationRecord(
  target: Map<number, PdfPageVerificationRecord>,
  record: PdfPageVerificationRecord,
  sourceLabel: string,
): void {
  const existing = target.get(record.page);
  if (
    existing &&
    (existing.contentSha256 !== record.contentSha256 ||
      existing.renderSha256 !== record.renderSha256 ||
      existing.status !== record.status)
  ) {
    fail(
      "PDF_VERIFICATION_CONFLICT",
      `Conflicting verification record for page ${record.page} in ${sourceLabel}`,
    );
  }
  target.set(record.page, record);
}

async function resolveManifest(
  input: string | PdfRenderManifest | undefined,
  fallbackPath: string | undefined,
): Promise<{ manifest?: PdfRenderManifest; manifestSha256?: string }> {
  if (!input && !fallbackPath) return {};
  if (input && typeof input !== "string") {
    return { manifest: pdfRenderManifestSchema.parse(input) };
  }
  const manifestPath = path.resolve(
    typeof input === "string" ? input : fallbackPath!,
  );
  if (!(await exists(manifestPath))) {
    if (typeof input === "string") {
      fail("FILE_NOT_FOUND", `Render manifest does not exist: ${manifestPath}`);
    }
    return {};
  }
  const raw = await fs.readFile(manifestPath);
  return {
    manifest: pdfRenderManifestSchema.parse(JSON.parse(raw.toString("utf8"))),
    manifestSha256: sha256(raw),
  };
}

/**
 * Deterministically compute canonical page content/render SHA-256 verification records
 * for independently inspected PDF pages, and/or merge shard verification files.
 */
export async function signPdfVerification(
  targetPath: string,
  options: SignPdfVerificationOptions,
): Promise<SignPdfVerificationResult> {
  const verifierId = options.verifierId.trim();
  if (!verifierId) {
    fail("ARGUMENT_REQUIRED", "Missing non-empty --verifier identity");
  }
  const outPath = options.force
    ? path.resolve(options.outputPath)
    : await assertNewOutput(options.outputPath);

  const loaded = await loadSignTarget(targetPath);
  const { manifest, manifestSha256 } = await resolveManifest(
    options.renderManifest,
    loaded.renderManifestPath,
  );

  let sourceSha256 = assertSameSourceSha(
    loaded.sourceSha256,
    manifest?.sourceSha256,
    "Render manifest",
  );
  const mergedByPage = new Map<number, PdfPageVerificationRecord>();
  const mergedPages: number[] = [];

  if (loaded.existingVerification) {
    for (const rec of loaded.existingVerification.pages) {
      mergeVerificationRecord(mergedByPage, rec, targetPath);
      mergedPages.push(rec.page);
    }
  }
  for (const mergePath of options.mergePaths ?? []) {
    const resolvedMerge = path.resolve(mergePath);
    const parsed = pdfVerificationFileSchema.safeParse(
      await readJson<unknown>(resolvedMerge),
    );
    if (!parsed.success) {
      fail("PDF_VERIFICATION_INVALID", parsed.error.message);
    }
    sourceSha256 = assertSameSourceSha(
      sourceSha256,
      parsed.data.sourceSha256,
      resolvedMerge,
    );
    for (const rec of parsed.data.pages) {
      mergeVerificationRecord(mergedByPage, rec, resolvedMerge);
      mergedPages.push(rec.page);
    }
  }

  if (!sourceSha256) {
    fail(
      "PDF_SPEC_INVALID",
      "Unable to determine sourceSha256; pass a PDF spec/shard or --render-manifest",
    );
  }

  const maxPage = Math.max(
    1,
    ...loaded.pages.map((p) => p.page),
    ...(manifest?.pages.map((p) => p.page) ?? []),
  );
  const selected = parsePdfPageSelection(options.pages, maxPage);
  const manifestByPage = new Map(
    (manifest?.pages ?? []).map((p) => [p.page, p]),
  );
  const tileOverride = parseTileOverride(options.tilesReviewed);
  const verifiedAt = new Date().toISOString();
  const signedPages: number[] = [];

  const sortedPages = [...loaded.pages].sort((a, b) => a.page - b.page);
  for (const page of sortedPages) {
    if (selected && !selected.has(page.page)) continue;
    if (!pageRequiresOcrVerification(page)) continue;
    const record = signSinglePageRecord(
      page,
      verifierId,
      manifestByPage.get(page.page),
      tileOverride,
      options.notes,
      verifiedAt,
    );
    mergedByPage.set(page.page, record);
    signedPages.push(page.page);
  }

  const finalPages = [...mergedByPage.values()].sort((a, b) => a.page - b.page);
  const payload: PdfVerificationFile = pdfVerificationFileSchema.parse({
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-verification",
    sourceSha256,
    ...(manifestSha256 ? { renderManifestSha256: manifestSha256 } : {}),
    verifierId,
    verifiedAt,
    pages: finalPages,
  });

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

  return {
    status: "pass",
    operation: "pdf-sign-verification",
    outputPath: outPath,
    sourceSha256,
    verifierId,
    signedPages,
    mergedPages: [...new Set(mergedPages)].sort((a, b) => a - b),
    totalVerifiedPages: finalPages.length,
    pageRanges: formatCompactPageRanges(finalPages.map((p) => p.page)),
  };
}
