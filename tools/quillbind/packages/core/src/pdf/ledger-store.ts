import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { stable } from "../json.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  ocrTrustSchema,
  pdfClassificationSchema,
  type PdfSpecPage,
} from "../pdf-model.js";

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

export async function hashFigureAssets(
  page: Pick<PdfSpecPage, "blocks">,
  baseDir: string,
): Promise<Record<string, string> | undefined> {
  const figures = page.blocks.filter(
    (b): b is Extract<PdfSpecPage["blocks"][number], { kind: "figure" }> =>
      b.kind === "figure",
  );
  const entries = await Promise.all(
    figures.map(async (b): Promise<[string, string] | null> => {
      const candidate = path.isAbsolute(b.src)
        ? b.src
        : path.resolve(baseDir, b.src);
      if (!(await exists(candidate))) return null;
      return [b.src, sha256(await readSourceFile(candidate))];
    }),
  );
  const hashes: Record<string, string> = {};
  for (const entry of entries) {
    if (entry) hashes[entry[0]] = entry[1];
  }
  return Object.keys(hashes).length > 0 ? hashes : undefined;
}

export function sameFigureHashes(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  return stable(a ?? {}) === stable(b ?? {});
}

export async function runSequential<T>(
  items: readonly T[],
  fn: (item: T) => Promise<void>,
): Promise<void> {
  await items.reduce<Promise<void>>(
    (chain, item) => chain.then(() => fn(item)),
    Promise.resolve(),
  );
}

async function acquireLedgerLock(
  lockPath: string,
  attempt: number,
  maxAttempts: number,
): Promise<fs.FileHandle> {
  if (attempt >= maxAttempts) {
    fail("LEDGER_BUSY", `Timed out waiting for PDF ledger lock: ${lockPath}`);
  }
  try {
    const handle = await fs.open(lockPath, "wx");
    await handle.writeFile(
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n",
    );
    return handle;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Clear stale lockfiles left by crashed workers older than 5 minutes.
    const st = await fs.stat(lockPath).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 5 * 60 * 1000) {
      await fs.unlink(lockPath).catch(() => {});
      return acquireLedgerLock(lockPath, attempt + 1, maxAttempts);
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(250, 15 * (attempt + 1))),
    );
    return acquireLedgerLock(lockPath, attempt + 1, maxAttempts);
  }
}

export async function withLedgerLock<T>(
  ledgerPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = `${ledgerPath}.lock`;
  await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
  const handle = await acquireLedgerLock(lockPath, 0, 60);
  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await fs.unlink(lockPath).catch(() => {});
  }
}

export async function writeLedgerAtomic(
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
