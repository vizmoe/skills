import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { readJson, stable } from "../json.js";
import { isDistinctActor, resolveShardInputFiles } from "../shard-common.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  ocrTrustSchema,
  pageRequiresOcrVerification,
  pdfClassificationSchema,
  pdfPageFileSchema,
  pdfRenderManifestSchema,
  pdfShardFileSchema,
  pdfSpecSchema,
  pdfVerificationFileSchema,
  type PdfRenderManifest,
  type PdfSpecPage,
} from "../pdf-model.js";
import { parsePdfPageSelection } from "./render-complexity.js";
import { compilePdfPageMarkdown } from "./shard-md-compile.js";
import { assertNewOutput, computePageContentSha256 } from "./spec-verify.js";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const pdfLedgerPageStateSchema = z.enum([
  "pending",
  "transcribed",
  "verified",
  "needs-fix",
  "blocked-filter",
]);
export type PdfLedgerPageState = z.infer<typeof pdfLedgerPageStateSchema>;

export const pdfLedgerPageEntrySchema = z.strictObject({
  page: z.number().int().min(1),
  classification: pdfClassificationSchema,
  ocrTrust: ocrTrustSchema,
  requiresVerification: z.boolean(),
  sourceSha256: sha256Schema,
  renderSha256: sha256Schema.optional(),
  contentSha256: sha256Schema.optional(),
  figureHashes: z.record(z.string(), sha256Schema).optional(),
  tilesReviewed: z.array(z.string().min(1)),
  transcribedBy: z.string().min(1).optional(),
  verifiedBy: z.string().min(1).optional(),
  state: pdfLedgerPageStateSchema,
  unresolvedCount: z.number().int().nonnegative(),
  shardFile: z.string().min(1).optional(),
  notes: z.string().optional(),
  updatedAt: z.string().min(1),
});
export type PdfLedgerPageEntry = z.infer<typeof pdfLedgerPageEntrySchema>;

export const pdfLedgerFileSchema = z.strictObject({
  schemaVersion: z.literal(PDF_SPEC_SCHEMA_VERSION),
  kind: z.literal("quillbind-pdf-ledger"),
  sourcePath: z.string().min(1),
  sourceSha256: sha256Schema,
  specPath: z.string().min(1).optional(),
  renderManifestPath: z.string().min(1).optional(),
  updatedAt: z.string().min(1),
  pages: z.array(pdfLedgerPageEntrySchema),
});
export type PdfLedgerFile = z.infer<typeof pdfLedgerFileSchema>;

export interface PdfLedgerSummary {
  status: "pass";
  operation: "pdf-ledger-init" | "pdf-ledger-sync" | "pdf-ledger-status";
  ledgerPath: string;
  sourceSha256: string;
  totalPages: number;
  requiresVerificationCount: number;
  counts: {
    pending: number;
    transcribed: number;
    verified: number;
    needsFix: number;
    blockedFilter: number;
  };
  pageRanges: {
    pending: string;
    transcribed: string;
    verified: string;
    needsFix: string;
    blockedFilter: string;
  };
  missingPages: number[];
  needsFixPages: number[];
  blockedFilterPages: number[];
  readyToMerge: boolean;
  readyToBuild: boolean;
  reusedVerifiedCount?: number;
  updatedPages?: number[];
}

export function formatCompactPageRanges(pages: readonly number[]): string {
  if (pages.length === 0) return "";
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0]!;
  let prev = start;
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(",");
}

export function summarizePdfLedger(
  ledger: PdfLedgerFile,
  ledgerPath: string,
  operation: PdfLedgerSummary["operation"],
  extras: { reusedVerifiedCount?: number; updatedPages?: number[] } = {},
): PdfLedgerSummary {
  const byState: Record<PdfLedgerPageState, number[]> = {
    pending: [],
    transcribed: [],
    verified: [],
    "needs-fix": [],
    "blocked-filter": [],
  };
  let requiresVerificationCount = 0;
  for (const p of ledger.pages) {
    if (p.requiresVerification) requiresVerificationCount++;
    byState[p.state].push(p.page);
  }
  const missingPages = byState.pending;
  const needsFixPages = byState["needs-fix"];
  const blockedFilterPages = byState["blocked-filter"];
  const readyToMerge =
    missingPages.length === 0 &&
    needsFixPages.length === 0 &&
    blockedFilterPages.length === 0;
  const readyToBuild = readyToMerge && byState.transcribed.length === 0;

  return {
    status: "pass",
    operation,
    ledgerPath,
    sourceSha256: ledger.sourceSha256,
    totalPages: ledger.pages.length,
    requiresVerificationCount,
    counts: {
      pending: byState.pending.length,
      transcribed: byState.transcribed.length,
      verified: byState.verified.length,
      needsFix: byState["needs-fix"].length,
      blockedFilter: byState["blocked-filter"].length,
    },
    pageRanges: {
      pending: formatCompactPageRanges(byState.pending),
      transcribed: formatCompactPageRanges(byState.transcribed),
      verified: formatCompactPageRanges(byState.verified),
      needsFix: formatCompactPageRanges(byState["needs-fix"]),
      blockedFilter: formatCompactPageRanges(byState["blocked-filter"]),
    },
    missingPages,
    needsFixPages,
    blockedFilterPages,
    readyToMerge,
    readyToBuild,
    ...(extras.reusedVerifiedCount !== undefined
      ? { reusedVerifiedCount: extras.reusedVerifiedCount }
      : {}),
    ...(extras.updatedPages !== undefined
      ? { updatedPages: extras.updatedPages }
      : {}),
  };
}

async function hashFigureAssets(
  page: Pick<PdfSpecPage, "blocks">,
  baseDir: string,
): Promise<Record<string, string> | undefined> {
  const hashes: Record<string, string> = {};
  for (const b of page.blocks) {
    if (b.kind !== "figure") continue;
    const candidate = path.isAbsolute(b.src)
      ? b.src
      : path.resolve(baseDir, b.src);
    if (await exists(candidate)) {
      hashes[b.src] = sha256(await readSourceFile(candidate));
    }
  }
  return Object.keys(hashes).length > 0 ? hashes : undefined;
}

function sameFigureHashes(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  return stable(a ?? {}) === stable(b ?? {});
}

async function withLedgerLock<T>(
  ledgerPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = `${ledgerPath}.lock`;
  await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
  let handle: fs.FileHandle | undefined;
  const maxAttempts = 60;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      handle = await fs.open(lockPath, "wx");
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n",
      );
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Clear stale lockfiles left by crashed workers older than 5 minutes.
      const st = await fs.stat(lockPath).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 5 * 60 * 1000) {
        await fs.unlink(lockPath).catch(() => {});
        continue;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(250, 15 * (attempt + 1))),
      );
    }
  }
  if (!handle) {
    fail("LEDGER_BUSY", `Timed out waiting for PDF ledger lock: ${lockPath}`);
  }
  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await fs.unlink(lockPath).catch(() => {});
  }
}

async function writeLedgerAtomic(
  targetPath: string,
  ledger: PdfLedgerFile,
  exclusive: boolean,
): Promise<void> {
  const payload =
    JSON.stringify(pdfLedgerFileSchema.parse(ledger), null, 2) + "\n";
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  if (exclusive) {
    await fs.writeFile(targetPath, payload, { flag: "wx" });
    return;
  }
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, payload, "utf8");
  await fs.rename(tmpPath, targetPath);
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
  const pages: PdfLedgerPageEntry[] = [];
  for (const p of [...spec.pages].sort((a, b) => a.page - b.page)) {
    const req = pageRequiresOcrVerification(p);
    const mPage = manifestByPage.get(p.page);
    const renderSha = p.render?.sha256 ?? mPage?.sha256;
    const figureHashes = await hashFigureAssets(p, path.dirname(resolvedSpec));
    pages.push({
      page: p.page,
      classification: p.classification,
      ocrTrust: p.ocrTrust,
      requiresVerification: req,
      sourceSha256: spec.source.sha256,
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
    });
  }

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
  const byPage = new Map(ledger.pages.map((p) => [p.page, p]));
  const now = new Date().toISOString();
  let reusedVerifiedCount = 0;
  const updatedSet = new Set<number>();

  if (options.renderManifest) {
    const mPath = path.resolve(options.renderManifest);
    const manifest = pdfRenderManifestSchema.parse(
      await readJson<unknown>(mPath),
    );
    if (manifest.sourceSha256 !== ledger.sourceSha256) {
      fail(
        "SOURCE_HASH_MISMATCH",
        `Render manifest sourceSha256 (${manifest.sourceSha256}) does not match ledger (${ledger.sourceSha256})`,
      );
    }
    ledger.renderManifestPath = mPath;
    for (const mp of manifest.pages) {
      const entry = byPage.get(mp.page);
      if (!entry) continue;
      if (entry.renderSha256 && entry.renderSha256 !== mp.sha256) {
        entry.renderSha256 = mp.sha256;
        if (entry.state === "verified" && entry.requiresVerification) {
          entry.state = "needs-fix";
          entry.notes = "Render image hash changed; re-verification required";
        }
        entry.updatedAt = now;
        updatedSet.add(mp.page);
      } else if (!entry.renderSha256) {
        entry.renderSha256 = mp.sha256;
        entry.updatedAt = now;
        updatedSet.add(mp.page);
      }
    }
  }

  const applyPageSnapshot = async (
    pageData: Pick<
      PdfSpecPage,
      "page" | "blocks" | "footnotes" | "render" | "transcription"
    >,
    baseDir: string,
    shardFile?: string,
  ): Promise<void> => {
    const entry = byPage.get(pageData.page);
    if (!entry) return;
    const contentSha = computePageContentSha256(pageData);
    const figureHashes = await hashFigureAssets(pageData, baseDir);
    const unresolvedCount = pageData.transcription?.unresolved.length ?? 0;
    const nextRenderSha = pageData.render?.sha256 ?? entry.renderSha256;
    const nextTiles = pageData.render?.tilesReviewed?.length
      ? [...new Set(pageData.render.tilesReviewed)]
      : entry.tilesReviewed;

    const unchangedVerified =
      entry.state === "verified" &&
      entry.contentSha256 === contentSha &&
      sameFigureHashes(entry.figureHashes, figureHashes) &&
      (!nextRenderSha ||
        !entry.renderSha256 ||
        entry.renderSha256 === nextRenderSha) &&
      unresolvedCount === 0;

    if (unchangedVerified) {
      reusedVerifiedCount++;
      if (shardFile) entry.shardFile = shardFile;
      return;
    }

    entry.contentSha256 = contentSha;
    if (figureHashes) entry.figureHashes = figureHashes;
    else delete entry.figureHashes;
    if (nextRenderSha) entry.renderSha256 = nextRenderSha;
    entry.tilesReviewed = nextTiles;
    if (pageData.transcription?.transcribedBy) {
      entry.transcribedBy = pageData.transcription.transcribedBy;
    }
    entry.unresolvedCount = unresolvedCount;
    if (shardFile) entry.shardFile = shardFile;
    if (entry.requiresVerification) {
      if (unresolvedCount > 0) {
        entry.state = "needs-fix";
        entry.notes = `${unresolvedCount} unresolved transcription item(s)`;
      } else {
        entry.state = "transcribed";
        delete entry.notes;
      }
    }
    entry.updatedAt = now;
    updatedSet.add(pageData.page);
  };

  if (options.shards) {
    const files = await resolveShardInputFiles(options.shards, {
      missingMessage: (resolved) => `Shard input does not exist: ${resolved}`,
      emptyMessage: "No shard JSON or per-page Markdown files found",
      filenameFilter: /^(?:p\d+\.(?:md|json)|shard-[^/\\]+\.(?:md|json))$/iu,
    });
    for (const file of files) {
      const text = await fs.readFile(file, "utf8");
      if (file.endsWith(".md")) {
        const compiled = compilePdfPageMarkdown(text, file);
        if (
          compiled.sourceSha256 &&
          compiled.sourceSha256 !== ledger.sourceSha256
        ) {
          fail(
            "SOURCE_HASH_MISMATCH",
            `Shard ${file} sourceSha256 does not match ledger`,
          );
        }
        const entry = byPage.get(compiled.pageNumber);
        if (!entry) continue;
        const errors = compiled.diagnostics.filter(
          (d) => d.severity === "error",
        );
        if (errors.length > 0) {
          entry.state = "needs-fix";
          entry.shardFile = file;
          entry.notes = `${errors[0]!.code}: ${errors[0]!.message}`;
          entry.updatedAt = now;
          updatedSet.add(entry.page);
          continue;
        }
        await applyPageSnapshot(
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
      } else {
        const raw = JSON.parse(text) as { kind?: unknown };
        if (raw.kind === "quillbind-pdf-page") {
          const pf = pdfPageFileSchema.parse(raw);
          if (pf.sourceSha256 !== ledger.sourceSha256) {
            fail(
              "SOURCE_HASH_MISMATCH",
              `Page file ${file} sourceSha256 does not match ledger`,
            );
          }
          await applyPageSnapshot(pf.page, path.dirname(file), file);
        } else {
          const sf = pdfShardFileSchema.parse(raw);
          if (sf.sourceSha256 !== ledger.sourceSha256) {
            fail(
              "SOURCE_HASH_MISMATCH",
              `Shard file ${file} sourceSha256 does not match ledger`,
            );
          }
          for (const p of sf.pages) {
            await applyPageSnapshot(p, path.dirname(file), file);
          }
        }
      }
    }
  }

  if (options.spec) {
    const resolvedSpec = path.resolve(options.spec);
    const spec = pdfSpecSchema.parse(await readJson<unknown>(resolvedSpec));
    if (spec.source.sha256 !== ledger.sourceSha256) {
      fail(
        "SOURCE_HASH_MISMATCH",
        `Spec ${resolvedSpec} sourceSha256 does not match ledger`,
      );
    }
    ledger.specPath = resolvedSpec;
    for (const p of spec.pages) {
      await applyPageSnapshot(p, path.dirname(resolvedSpec));
    }
  }

  if (options.verification) {
    const verPath = path.resolve(options.verification);
    const ver = pdfVerificationFileSchema.parse(
      await readJson<unknown>(verPath),
    );
    if (ver.sourceSha256 !== ledger.sourceSha256) {
      fail(
        "SOURCE_HASH_MISMATCH",
        `Verification ${verPath} sourceSha256 does not match ledger`,
      );
    }
    for (const rec of ver.pages) {
      const entry = byPage.get(rec.page);
      if (!entry) continue;
      entry.tilesReviewed = [
        ...new Set([...entry.tilesReviewed, ...rec.tilesReviewed]),
      ];
      if (!isDistinctActor(rec.transcribedBy, rec.verifiedBy)) {
        entry.state = "needs-fix";
        entry.notes = `PDF_SELF_APPROVAL_FORBIDDEN: verifiedBy "${rec.verifiedBy}" equals transcribedBy`;
        entry.updatedAt = now;
        updatedSet.add(rec.page);
        continue;
      }
      if (rec.status === "rejected" || rec.unresolved.length > 0) {
        entry.state = "needs-fix";
        entry.verifiedBy = rec.verifiedBy;
        entry.unresolvedCount = rec.unresolved.length;
        entry.notes =
          rec.notes ??
          (rec.status === "rejected"
            ? "Rejected by independent verifier"
            : `${rec.unresolved.length} unresolved verification item(s)`);
        entry.updatedAt = now;
        updatedSet.add(rec.page);
        continue;
      }
      if (entry.contentSha256 && entry.contentSha256 !== rec.contentSha256) {
        entry.state = "needs-fix";
        entry.notes =
          "PDF_VERIFICATION_STALE: page content changed since verification";
        entry.updatedAt = now;
        updatedSet.add(rec.page);
        continue;
      }
      if (entry.renderSha256 && entry.renderSha256 !== rec.renderSha256) {
        entry.state = "needs-fix";
        entry.notes =
          "PDF_RENDER_HASH_MISMATCH: render hash differs from verification";
        entry.updatedAt = now;
        updatedSet.add(rec.page);
        continue;
      }
      entry.transcribedBy = rec.transcribedBy;
      entry.verifiedBy = rec.verifiedBy;
      entry.contentSha256 = rec.contentSha256;
      entry.renderSha256 = rec.renderSha256;
      entry.unresolvedCount = 0;
      entry.state = "verified";
      delete entry.notes;
      entry.updatedAt = now;
      updatedSet.add(rec.page);
    }
  }

  if (options.blockedPages) {
    const selected = parsePdfPageSelection(
      options.blockedPages,
      Math.max(...ledger.pages.map((p) => p.page), 1),
    );
    for (const pNum of selected ?? []) {
      const entry = byPage.get(pNum);
      if (!entry) continue;
      entry.state = "blocked-filter";
      entry.notes = "Blocked by 2-strike content-filter circuit breaker";
      entry.updatedAt = now;
      updatedSet.add(pNum);
    }
  }

  ledger.updatedAt = now;
  const outPath = options.output
    ? await assertNewOutput(options.output)
    : resolvedLedger;
  await writeLedgerAtomic(outPath, ledger, Boolean(options.output));
  return summarizePdfLedger(ledger, outPath, "pdf-ledger-sync", {
    reusedVerifiedCount,
    updatedPages: [...updatedSet].sort((a, b) => a - b),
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
