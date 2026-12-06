import fs from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import { fail } from "../errors.js";
import { exists } from "../files.js";
import { readJson } from "../json.js";
import { isDistinctActor, resolveShardInputFiles } from "../shard-common.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pageRequiresOcrVerification,
  pdfPageFileSchema,
  pdfRenderManifestSchema,
  pdfShardFileSchema,
  pdfSpecSchema,
  pdfVerificationFileSchema,
  type PdfRenderManifest,
  type PdfSpecPage,
} from "../pdf-model.js";
import {
  formatCompactPageRanges,
  hashFigureAssets,
  pdfLedgerFileSchema,
  pdfLedgerPageEntrySchema,
  pdfLedgerPageStateSchema,
  runSequential,
  sameFigureHashes,
  summarizePdfLedger,
  withLedgerLock,
  writeLedgerAtomic,
  type PdfLedgerFile,
  type PdfLedgerPageEntry,
  type PdfLedgerPageState,
  type PdfLedgerSummary,
} from "./ledger-store.js";
import { parsePdfPageSelection } from "./render-complexity.js";
import { compilePdfPageMarkdown } from "./shard-md-compile.js";
import { assertNewOutput, computePageContentSha256 } from "./spec-verify.js";

export {
  formatCompactPageRanges,
  pdfLedgerFileSchema,
  pdfLedgerPageEntrySchema,
  pdfLedgerPageStateSchema,
  summarizePdfLedger,
  type PdfLedgerFile,
  type PdfLedgerPageEntry,
  type PdfLedgerPageState,
  type PdfLedgerSummary,
};

async function buildInitialLedgerPageEntry(
  p: PdfSpecPage,
  sourceSha256: string,
  manifestByPage: ReadonlyMap<number, PdfRenderManifest["pages"][number]>,
  specDir: string,
  now: string,
): Promise<PdfLedgerPageEntry> {
  const req = pageRequiresOcrVerification(p);
  const mPage = manifestByPage.get(p.page);
  const renderSha = p.render?.sha256 ?? mPage?.sha256;
  const figureHashes = await hashFigureAssets(p, specDir);
  return {
    page: p.page,
    classification: p.classification,
    ocrTrust: p.ocrTrust,
    requiresVerification: req,
    sourceSha256,
    ...(renderSha ? { renderSha256: renderSha } : {}),
    ...(!req ? { contentSha256: computePageContentSha256(p) } : {}),
    ...(figureHashes ? { figureHashes } : {}),
    tilesReviewed: [...new Set(p.render?.tilesReviewed ?? [])],
    ...(p.transcription?.transcribedBy
      ? { transcribedBy: p.transcription.transcribedBy }
      : {}),
    state: req ? "pending" : "verified",
    unresolvedCount: p.transcription?.unresolved.length ?? 0,
    updatedAt: now,
  };
}

/** Initialize a deterministic per-page PDF transcription/verification ledger from a base spec. */
export async function initPdfLedger(
  baseSpecFile: string,
  outputLedgerFile: string,
  options: { renderManifest?: string } = {},
): Promise<PdfLedgerSummary> {
  const outPath = await assertNewOutput(outputLedgerFile);
  const resolvedSpec = path.resolve(baseSpecFile);
  const specParsed = pdfSpecSchema.safeParse(
    await readJson<unknown>(resolvedSpec),
  );
  if (!specParsed.success) fail("PDF_SPEC_INVALID", specParsed.error.message);
  const spec = specParsed.data;

  const manifestPath = options.renderManifest ?? spec.renderManifestPath;
  let manifest: PdfRenderManifest | undefined;
  if (manifestPath && (await exists(path.resolve(manifestPath)))) {
    manifest = pdfRenderManifestSchema.parse(
      await readJson<unknown>(path.resolve(manifestPath)),
    );
  }
  const manifestByPage = new Map(
    (manifest?.pages ?? []).map((p) => [p.page, p]),
  );

  const now = new Date().toISOString();
  const sortedPages = [...spec.pages].sort((a, b) => a.page - b.page);
  const specDir = path.dirname(resolvedSpec);
  const pages = await Promise.all(
    sortedPages.map((p) =>
      buildInitialLedgerPageEntry(
        p,
        spec.source.sha256,
        manifestByPage,
        specDir,
        now,
      ),
    ),
  );

  const ledger: PdfLedgerFile = {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-ledger",
    sourcePath: spec.source.path,
    sourceSha256: spec.source.sha256,
    specPath: resolvedSpec,
    ...(manifestPath ? { renderManifestPath: path.resolve(manifestPath) } : {}),
    updatedAt: now,
    pages,
  };
  await writeLedgerAtomic(outPath, ledger, true);
  return summarizePdfLedger(ledger, outPath, "pdf-ledger-init");
}

interface LedgerSyncContext {
  ledger: PdfLedgerFile;
  byPage: Map<number, PdfLedgerPageEntry>;
  now: string;
  reusedVerifiedCount: number;
  updatedSet: Set<number>;
}

function applyRenderPageHash(
  ctx: LedgerSyncContext,
  page: number,
  sha: string,
): void {
  const entry = ctx.byPage.get(page);
  if (!entry) return;
  if (entry.renderSha256 === sha) return;
  const hadDifferentHash = Boolean(entry.renderSha256);
  entry.renderSha256 = sha;
  if (
    hadDifferentHash &&
    entry.state === "verified" &&
    entry.requiresVerification
  ) {
    entry.state = "needs-fix";
    entry.notes = "Render image hash changed; re-verification required";
  }
  entry.updatedAt = ctx.now;
  ctx.updatedSet.add(page);
}

async function applyRenderManifestToLedger(
  ctx: LedgerSyncContext,
  manifestPath: string,
): Promise<void> {
  const mPath = path.resolve(manifestPath);
  const manifest = pdfRenderManifestSchema.parse(
    await readJson<unknown>(mPath),
  );
  if (manifest.sourceSha256 !== ctx.ledger.sourceSha256) {
    fail(
      "SOURCE_HASH_MISMATCH",
      `Render manifest sourceSha256 (${manifest.sourceSha256}) does not match ledger (${ctx.ledger.sourceSha256})`,
    );
  }
  ctx.ledger.renderManifestPath = mPath;
  for (const mp of manifest.pages) {
    applyRenderPageHash(ctx, mp.page, mp.sha256);
  }
}

function isUnchangedVerifiedEntry(
  entry: PdfLedgerPageEntry,
  contentSha: string,
  figureHashes: Record<string, string> | undefined,
  nextRenderSha: string | undefined,
  unresolvedCount: number,
): boolean {
  const renderUnchanged =
    !nextRenderSha ||
    !entry.renderSha256 ||
    entry.renderSha256 === nextRenderSha;
  return (
    entry.state === "verified" &&
    entry.contentSha256 === contentSha &&
    sameFigureHashes(entry.figureHashes, figureHashes) &&
    renderUnchanged &&
    unresolvedCount === 0
  );
}

function updateEntryVerificationState(
  entry: PdfLedgerPageEntry,
  unresolvedCount: number,
): void {
  if (!entry.requiresVerification) return;
  if (unresolvedCount > 0) {
    entry.state = "needs-fix";
    entry.notes = `${unresolvedCount} unresolved transcription item(s)`;
  } else {
    entry.state = "transcribed";
    delete entry.notes;
  }
}

function writeUpdatedEntrySnapshot(
  ctx: LedgerSyncContext,
  entry: PdfLedgerPageEntry,
  update: {
    contentSha: string;
    figureHashes: Record<string, string> | undefined;
    nextRenderSha: string | undefined;
    nextTiles: string[];
    transcribedBy: string | undefined;
    unresolvedCount: number;
    shardFile: string | undefined;
  },
): void {
  entry.contentSha256 = update.contentSha;
  if (update.figureHashes) entry.figureHashes = update.figureHashes;
  else delete entry.figureHashes;
  if (update.nextRenderSha) entry.renderSha256 = update.nextRenderSha;
  entry.tilesReviewed = update.nextTiles;
  if (update.transcribedBy) entry.transcribedBy = update.transcribedBy;
  entry.unresolvedCount = update.unresolvedCount;
  if (update.shardFile) entry.shardFile = update.shardFile;
  updateEntryVerificationState(entry, update.unresolvedCount);
  entry.updatedAt = ctx.now;
  ctx.updatedSet.add(entry.page);
}

async function applyPageSnapshot(
  ctx: LedgerSyncContext,
  pageData: Pick<
    PdfSpecPage,
    "page" | "blocks" | "footnotes" | "render" | "transcription"
  >,
  baseDir: string,
  shardFile?: string,
): Promise<void> {
  const entry = ctx.byPage.get(pageData.page);
  if (!entry) return;
  const contentSha = computePageContentSha256(pageData);
  const figureHashes = await hashFigureAssets(pageData, baseDir);
  const unresolvedCount = pageData.transcription?.unresolved.length ?? 0;
  const nextRenderSha = pageData.render?.sha256 ?? entry.renderSha256;
  const nextTiles = pageData.render?.tilesReviewed?.length
    ? [...new Set(pageData.render.tilesReviewed)]
    : entry.tilesReviewed;

  if (
    isUnchangedVerifiedEntry(
      entry,
      contentSha,
      figureHashes,
      nextRenderSha,
      unresolvedCount,
    )
  ) {
    ctx.reusedVerifiedCount++;
    if (shardFile) entry.shardFile = shardFile;
    return;
  }

  writeUpdatedEntrySnapshot(ctx, entry, {
    contentSha,
    figureHashes,
    nextRenderSha,
    nextTiles,
    transcribedBy: pageData.transcription?.transcribedBy,
    unresolvedCount,
    shardFile,
  });
}

async function applyMarkdownShardToLedger(
  ctx: LedgerSyncContext,
  file: string,
  text: string,
): Promise<void> {
  const compiled = compilePdfPageMarkdown(text, file);
  if (
    compiled.sourceSha256 &&
    compiled.sourceSha256 !== ctx.ledger.sourceSha256
  ) {
    fail(
      "SOURCE_HASH_MISMATCH",
      `Shard ${file} sourceSha256 does not match ledger`,
    );
  }
  const entry = ctx.byPage.get(compiled.pageNumber);
  if (!entry) return;
  const errors = compiled.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    entry.state = "needs-fix";
    entry.shardFile = file;
    entry.notes = `${errors[0]!.code}: ${errors[0]!.message}`;
    entry.updatedAt = ctx.now;
    ctx.updatedSet.add(entry.page);
    return;
  }
  await applyPageSnapshot(
    ctx,
    {
      page: compiled.pageNumber,
      blocks: compiled.blocks,
      footnotes: compiled.footnotes,
      ...(compiled.render ? { render: compiled.render } : {}),
      ...(compiled.transcription
        ? { transcription: compiled.transcription }
        : {}),
    },
    path.dirname(file),
    file,
  );
}

async function applyJsonShardToLedger(
  ctx: LedgerSyncContext,
  file: string,
  text: string,
): Promise<void> {
  const raw = JSON.parse(text) as { kind?: unknown };
  const fileDir = path.dirname(file);
  if (raw.kind === "quillbind-pdf-page") {
    const pf = pdfPageFileSchema.parse(raw);
    if (pf.sourceSha256 !== ctx.ledger.sourceSha256) {
      fail(
        "SOURCE_HASH_MISMATCH",
        `Page file ${file} sourceSha256 does not match ledger`,
      );
    }
    await applyPageSnapshot(ctx, pf.page, fileDir, file);
    return;
  }
  const sf = pdfShardFileSchema.parse(raw);
  if (sf.sourceSha256 !== ctx.ledger.sourceSha256) {
    fail(
      "SOURCE_HASH_MISMATCH",
      `Shard file ${file} sourceSha256 does not match ledger`,
    );
  }
  await runSequential(sf.pages, (p) =>
    applyPageSnapshot(ctx, p, fileDir, file),
  );
}

async function applyShardsToLedger(
  ctx: LedgerSyncContext,
  shardsPath: string,
): Promise<void> {
  const files = await resolveShardInputFiles(shardsPath, {
    missingMessage: (resolved) => `Shard input does not exist: ${resolved}`,
    emptyMessage: "No shard JSON or per-page Markdown files found",
    filenameFilter: /^(?:p\d+\.(?:md|json)|shard-[^/\\]+\.(?:md|json))$/iu,
  });
  await runSequential(files, async (file) => {
    const text = await fs.readFile(file, "utf8");
    if (file.endsWith(".md")) {
      await applyMarkdownShardToLedger(ctx, file, text);
    } else {
      await applyJsonShardToLedger(ctx, file, text);
    }
  });
}

async function applySpecToLedger(
  ctx: LedgerSyncContext,
  specPath: string,
): Promise<void> {
  const resolvedSpec = path.resolve(specPath);
  const spec = pdfSpecSchema.parse(await readJson<unknown>(resolvedSpec));
  if (spec.source.sha256 !== ctx.ledger.sourceSha256) {
    fail(
      "SOURCE_HASH_MISMATCH",
      `Spec ${resolvedSpec} sourceSha256 does not match ledger`,
    );
  }
  ctx.ledger.specPath = resolvedSpec;
  const specDir = path.dirname(resolvedSpec);
  await runSequential(spec.pages, (p) => applyPageSnapshot(ctx, p, specDir));
}

function markEntryNeedsFix(
  ctx: LedgerSyncContext,
  entry: PdfLedgerPageEntry,
  notes: string,
): void {
  entry.state = "needs-fix";
  entry.notes = notes;
  entry.updatedAt = ctx.now;
  ctx.updatedSet.add(entry.page);
}

function applyVerificationRecord(
  ctx: LedgerSyncContext,
  rec: z.infer<typeof pdfVerificationFileSchema>["pages"][number],
): void {
  const entry = ctx.byPage.get(rec.page);
  if (!entry) return;
  entry.tilesReviewed = [
    ...new Set([...entry.tilesReviewed, ...rec.tilesReviewed]),
  ];
  if (!isDistinctActor(rec.transcribedBy, rec.verifiedBy)) {
    markEntryNeedsFix(
      ctx,
      entry,
      `PDF_SELF_APPROVAL_FORBIDDEN: verifiedBy "${rec.verifiedBy}" equals transcribedBy`,
    );
    return;
  }
  if (rec.status === "rejected" || rec.unresolved.length > 0) {
    entry.verifiedBy = rec.verifiedBy;
    entry.unresolvedCount = rec.unresolved.length;
    const fallbackNote =
      rec.status === "rejected"
        ? "Rejected by independent verifier"
        : `${rec.unresolved.length} unresolved verification item(s)`;
    markEntryNeedsFix(ctx, entry, rec.notes ?? fallbackNote);
    return;
  }
  if (entry.contentSha256 && entry.contentSha256 !== rec.contentSha256) {
    markEntryNeedsFix(
      ctx,
      entry,
      "PDF_VERIFICATION_STALE: page content changed since verification",
    );
    return;
  }
  if (entry.renderSha256 && entry.renderSha256 !== rec.renderSha256) {
    markEntryNeedsFix(
      ctx,
      entry,
      "PDF_RENDER_HASH_MISMATCH: render hash differs from verification",
    );
    return;
  }
  entry.transcribedBy = rec.transcribedBy;
  entry.verifiedBy = rec.verifiedBy;
  entry.contentSha256 = rec.contentSha256;
  entry.renderSha256 = rec.renderSha256;
  entry.unresolvedCount = 0;
  entry.state = "verified";
  delete entry.notes;
  entry.updatedAt = ctx.now;
  ctx.updatedSet.add(rec.page);
}

async function applyVerificationToLedger(
  ctx: LedgerSyncContext,
  verificationPath: string,
): Promise<void> {
  const verPath = path.resolve(verificationPath);
  const ver = pdfVerificationFileSchema.parse(await readJson<unknown>(verPath));
  if (ver.sourceSha256 !== ctx.ledger.sourceSha256) {
    fail(
      "SOURCE_HASH_MISMATCH",
      `Verification ${verPath} sourceSha256 does not match ledger`,
    );
  }
  for (const rec of ver.pages) {
    applyVerificationRecord(ctx, rec);
  }
}

function applyBlockedPagesToLedger(
  ctx: LedgerSyncContext,
  blockedPages: string,
): void {
  const selected = parsePdfPageSelection(
    blockedPages,
    Math.max(...ctx.ledger.pages.map((p) => p.page), 1),
  );
  for (const pNum of selected ?? []) {
    const entry = ctx.byPage.get(pNum);
    if (!entry) continue;
    entry.state = "blocked-filter";
    entry.notes = "Blocked by 2-strike content-filter circuit breaker";
    entry.updatedAt = ctx.now;
    ctx.updatedSet.add(pNum);
  }
}

/** Deterministically sync shards, specs, render manifests, verification files, or filter blocks into a ledger. */
export async function syncPdfLedger(
  ledgerFile: string,
  options: {
    shards?: string;
    spec?: string;
    verification?: string;
    renderManifest?: string;
    blockedPages?: string;
    output?: string;
  } = {},
): Promise<PdfLedgerSummary> {
  const resolvedLedger = path.resolve(ledgerFile);
  return withLedgerLock(resolvedLedger, async () =>
    syncPdfLedgerLocked(resolvedLedger, options),
  );
}

async function syncPdfLedgerLocked(
  resolvedLedger: string,
  options: {
    shards?: string;
    spec?: string;
    verification?: string;
    renderManifest?: string;
    blockedPages?: string;
    output?: string;
  },
): Promise<PdfLedgerSummary> {
  const parsed = pdfLedgerFileSchema.safeParse(
    await readJson<unknown>(resolvedLedger),
  );
  if (!parsed.success) {
    fail("PDF_LEDGER_INVALID", parsed.error.message);
  }
  const ledger: PdfLedgerFile = structuredClone(parsed.data);
  const ctx: LedgerSyncContext = {
    ledger,
    byPage: new Map(ledger.pages.map((p) => [p.page, p])),
    now: new Date().toISOString(),
    reusedVerifiedCount: 0,
    updatedSet: new Set<number>(),
  };

  if (options.renderManifest) {
    await applyRenderManifestToLedger(ctx, options.renderManifest);
  }
  if (options.shards) {
    await applyShardsToLedger(ctx, options.shards);
  }
  if (options.spec) {
    await applySpecToLedger(ctx, options.spec);
  }
  if (options.verification) {
    await applyVerificationToLedger(ctx, options.verification);
  }
  if (options.blockedPages) {
    applyBlockedPagesToLedger(ctx, options.blockedPages);
  }

  ledger.updatedAt = ctx.now;
  const outPath = options.output
    ? await assertNewOutput(options.output)
    : resolvedLedger;
  await writeLedgerAtomic(outPath, ledger, Boolean(options.output));
  return summarizePdfLedger(ledger, outPath, "pdf-ledger-sync", {
    reusedVerifiedCount: ctx.reusedVerifiedCount,
    updatedPages: [...ctx.updatedSet].sort((a, b) => a - b),
  });
}

/** Return a compact coordinator summary for an existing PDF page ledger. */
export async function getPdfLedgerStatus(
  ledgerFile: string,
): Promise<PdfLedgerSummary> {
  const resolved = path.resolve(ledgerFile);
  const parsed = pdfLedgerFileSchema.safeParse(
    await readJson<unknown>(resolved),
  );
  if (!parsed.success) {
    fail("PDF_LEDGER_INVALID", parsed.error.message);
  }
  return summarizePdfLedger(parsed.data, resolved, "pdf-ledger-status");
}
