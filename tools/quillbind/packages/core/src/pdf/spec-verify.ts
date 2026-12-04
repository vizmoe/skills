import path from "node:path";
import { fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { readJson, stable } from "../json.js";
import { assertNewOutputPath, isDistinctActor } from "../shard-common.js";
import {
  pageRequiresOcrVerification,
  pdfRenderManifestSchema,
  pdfVerificationFileSchema,
  type PdfBlock,
  type PdfDiagnostic,
  type PdfInlineRun,
  type PdfPageVerificationRecord,
  type PdfRenderManifest,
  type PdfSpec,
  type PdfSpecPage,
  type PdfTableCell,
  type PdfVerificationFile,
} from "../pdf-model.js";
import { isGlobalNoteId } from "./shard-md-inlines.js";

const SENTENCE_END_RE = /[。！？；.!?:：”"’'」』）)】》\]]$/u;

/** Canonical content hash of a page's transcribed blocks and footnotes for verification binding. */
export function computePageContentSha256(
  page: Pick<PdfSpecPage, "page" | "blocks" | "footnotes">,
): string {
  return sha256(
    stable({
      page: page.page,
      blocks: page.blocks,
      footnotes: page.footnotes,
    }),
  );
}

export function extractBlockPlainText(block: PdfBlock): string {
  switch (block.kind) {
    case "heading":
    case "paragraph": {
      if (block.inlines && block.inlines.length > 0) {
        return block.inlines
          .map((r) => {
            if (r.kind === "text") return r.text;
            if (r.kind === "ruby") return r.base;
            if (r.kind === "math-inline") return r.alt || r.tex || "";
            return r.label;
          })
          .join("");
      }
      return block.text;
    }
    case "math-block":
      return block.alt || block.tex || "";
    case "table": {
      const lines: string[] = [];
      if (block.caption.trim()) lines.push(block.caption.trim());
      for (const row of [
        ...(block.head ?? []),
        ...block.body,
        ...(block.foot ?? []),
      ]) {
        const text = row
          .map((c) =>
            c.inlines?.length
              ? c.inlines
                  .map((r) =>
                    r.kind === "text"
                      ? r.text
                      : r.kind === "ruby"
                        ? r.base
                        : "",
                  )
                  .join("")
              : (c.text ?? ""),
          )
          .join(" ")
          .trim();
        if (text) lines.push(text);
      }
      return lines.join("\n");
    }
    case "figure":
      return block.caption?.trim() ?? "";
    case "list":
      return block.items
        .map((item) => (typeof item === "string" ? item : item.text))
        .filter(Boolean)
        .join("\n");
    case "hr":
      return "";
  }
}

export function collectPageTranscribedLines(page: PdfSpecPage): string[] {
  const lines: string[] = [];
  for (const b of page.blocks) {
    const t = extractBlockPlainText(b);
    for (const part of t.split(/\r?\n/u)) {
      const trimmed = part.trim();
      if (trimmed) lines.push(trimmed);
    }
  }
  for (const fn of page.footnotes) {
    const fnText = fn.inlines?.length
      ? fn.inlines
          .map((r) =>
            r.kind === "text" ? r.text : r.kind === "ruby" ? r.base : "",
          )
          .join("")
          .trim()
      : fn.text.trim();
    if (fnText) lines.push(`${fn.label} ${fnText}`);
  }
  return lines;
}

/** Validate 2D table grid occupancy accounting for rowspan and colspan across head/body/foot. */
export function validateTableGrid(
  table: Extract<PdfBlock, { kind: "table" }>,
  context: { page?: number; file?: string; line?: number } = {},
): PdfDiagnostic[] {
  const issues: PdfDiagnostic[] = [];
  const sections: { name: "head" | "body" | "foot"; rows: PdfTableCell[][] }[] =
    [];
  if (table.head?.length) sections.push({ name: "head", rows: table.head });
  sections.push({ name: "body", rows: table.body });
  if (table.foot?.length) sections.push({ name: "foot", rows: table.foot });

  const sectionCols: { name: string; cols: number }[] = [];
  for (const sec of sections) {
    if (sec.rows.length === 0) continue;
    const grid: boolean[][] = Array.from({ length: sec.rows.length }, () => []);
    const rowWidths: number[] = [];

    for (let r = 0; r < sec.rows.length; r++) {
      let c = 0;
      for (const cell of sec.rows[r]) {
        while (grid[r][c]) c++;
        const rs = cell.rowspan ?? 1;
        const cs = cell.colspan ?? 1;
        if (r + rs > sec.rows.length) {
          issues.push({
            code: "PDF_TABLE_GRID_INVALID",
            severity: "error",
            ...context,
            message: `Table "${table.caption}" ${sec.name} row ${r + 1} has rowspan=${rs} overflowing ${sec.rows.length} rows`,
          });
        }
        for (let dr = 0; dr < rs && r + dr < sec.rows.length; dr++) {
          for (let dc = 0; dc < cs; dc++) {
            if (grid[r + dr][c + dc]) {
              issues.push({
                code: "PDF_TABLE_GRID_INVALID",
                severity: "error",
                ...context,
                message: `Table "${table.caption}" ${sec.name} row ${r + 1} col ${c + dc + 1} overlaps a previous rowspan/colspan`,
              });
            }
            grid[r + dr][c + dc] = true;
          }
        }
        c += cs;
      }
      rowWidths.push(grid[r].length);
    }

    const expectedCols = rowWidths[0] ?? 0;
    for (let r = 1; r < rowWidths.length; r++) {
      if (rowWidths[r] !== expectedCols) {
        issues.push({
          code: "PDF_TABLE_GRID_INVALID",
          severity: "error",
          ...context,
          message: `Table "${table.caption}" ${sec.name} row ${r + 1} has ${rowWidths[r]} effective columns, expected ${expectedCols}`,
        });
      }
    }
    sectionCols.push({ name: sec.name, cols: expectedCols });
  }

  if (sectionCols.length > 1) {
    const expected = sectionCols[0].cols;
    for (let i = 1; i < sectionCols.length; i++) {
      if (sectionCols[i].cols !== expected) {
        issues.push({
          code: "PDF_TABLE_GRID_INVALID",
          severity: "error",
          ...context,
          message: `Table "${table.caption}" ${sectionCols[i].name} has ${sectionCols[i].cols} columns, mismatching ${sectionCols[0].name} (${expected})`,
        });
      }
    }
  }
  return issues;
}

function collectNoteRefsInRuns(
  runs: PdfInlineRun[] | undefined,
  target: string[],
): void {
  if (!runs) return;
  for (const r of runs) {
    if (r.kind === "noteref") target.push(r.id);
  }
}

export function collectNoteRefsInPage(page: PdfSpecPage): string[] {
  const ids: string[] = [];
  for (const b of page.blocks) {
    if (b.kind === "heading" || b.kind === "paragraph") {
      collectNoteRefsInRuns(b.inlines, ids);
    } else if (b.kind === "table") {
      for (const row of [...(b.head ?? []), ...b.body, ...(b.foot ?? [])]) {
        for (const cell of row) collectNoteRefsInRuns(cell.inlines, ids);
      }
    } else if (b.kind === "list") {
      for (const item of b.items) {
        if (typeof item !== "string") collectNoteRefsInRuns(item.inlines, ids);
      }
    }
  }
  return ids;
}

/** Validate global footnote ID uniqueness and 1-to-1 noteref <-> footnote pairing across pages. */
export function validateSpecFootnotes(
  pages: PdfSpecPage[],
  options: { checkPairing?: boolean; allowUnmatchedGlobalIds?: boolean } = {},
): PdfDiagnostic[] {
  const issues: PdfDiagnostic[] = [];
  const seenPrimaryIds = new Map<string, number>();
  const allDefinedIds = new Set<string>();
  const allRefPages = new Map<string, number>();
  let prevPageHadFootnote = false;

  for (const p of pages) {
    for (const refId of collectNoteRefsInPage(p)) {
      if (!allRefPages.has(refId)) allRefPages.set(refId, p.page);
    }
    for (const fn of p.footnotes) {
      if (fn.continueFromPrevPage) {
        if (!prevPageHadFootnote) {
          issues.push({
            code: "FOOTNOTE_ORPHAN_CONTINUATION",
            severity: "warning",
            page: p.page,
            message: `Footnote "${fn.id}" on page ${p.page} sets continueFromPrevPage=true with no preceding footnote`,
          });
        }
        allDefinedIds.add(fn.id);
      } else {
        const firstPage = seenPrimaryIds.get(fn.id);
        if (firstPage !== undefined) {
          issues.push({
            code: "FOOTNOTE_ID_COLLISION",
            severity: "error",
            page: p.page,
            message: `Duplicate footnote id "${fn.id}" on page ${p.page} (already defined on page ${firstPage}); namespace IDs by page (e.g. p${p.page}-1) or mark continueFromPrevPage: true for cross-page continuation`,
          });
        } else {
          seenPrimaryIds.set(fn.id, p.page);
          allDefinedIds.add(fn.id);
        }
      }
    }
    prevPageHadFootnote = p.footnotes.length > 0;
  }

  if (options.checkPairing !== false) {
    for (const [id, pageNum] of seenPrimaryIds.entries()) {
      if (!allRefPages.has(id)) {
        if (options.allowUnmatchedGlobalIds && isGlobalNoteId(id)) continue;
        issues.push({
          code: "FOOTNOTE_UNREFERENCED",
          severity: "error",
          page: pageNum,
          message: `Footnote "${id}" on page ${pageNum} has no matching noteref in body text`,
        });
      }
    }
    for (const [refId, pageNum] of allRefPages.entries()) {
      if (!allDefinedIds.has(refId)) {
        if (options.allowUnmatchedGlobalIds && isGlobalNoteId(refId)) continue;
        issues.push({
          code: "FOOTNOTE_MISSING",
          severity: "error",
          page: pageNum,
          message: `Inline noteref "${refId}" on page ${pageNum} has no matching footnote definition`,
        });
      }
    }
  }
  return issues;
}

/**
 * Verify independent verifier records for every page whose ocrTrust requires proofreading.
 * Checks: distinct verifier !== transcriber, render SHA-256 match, content SHA-256 match,
 * zero unresolved items, and reviewed tiles when a tiled render manifest is provided.
 */
export function verifyPdfSpecPages(
  spec: PdfSpec,
  options: {
    verification?: PdfVerificationFile;
    renderManifest?: PdfRenderManifest;
  } = {},
): PdfDiagnostic[] {
  const issues: PdfDiagnostic[] = [];
  if (
    options.verification &&
    options.verification.sourceSha256 !== spec.source.sha256
  ) {
    issues.push({
      code: "SOURCE_HASH_MISMATCH",
      severity: "error",
      message: `Verification file sourceSha256 (${options.verification.sourceSha256}) does not match spec (${spec.source.sha256})`,
    });
  }
  if (
    options.renderManifest &&
    options.renderManifest.sourceSha256 !== spec.source.sha256
  ) {
    issues.push({
      code: "SOURCE_HASH_MISMATCH",
      severity: "error",
      message: `Render manifest sourceSha256 (${options.renderManifest.sourceSha256}) does not match spec (${spec.source.sha256})`,
    });
  }

  const verByPage = new Map<number, PdfPageVerificationRecord>();
  for (const rec of options.verification?.pages ?? []) {
    verByPage.set(rec.page, rec);
  }
  const manifestByPage = new Map(
    (options.renderManifest?.pages ?? []).map((p) => [p.page, p]),
  );

  for (const page of spec.pages) {
    if (!pageRequiresOcrVerification(page)) continue;

    if ((page.transcription?.unresolved.length ?? 0) > 0) {
      issues.push({
        code: "PDF_UNRESOLVED_ITEMS",
        severity: "error",
        page: page.page,
        message: `Page ${page.page} still has ${page.transcription!.unresolved.length} unresolved transcription item(s)`,
      });
    }

    const record = verByPage.get(page.page) ?? page.verification;
    if (!record) {
      issues.push({
        code: "PDF_OCR_VERIFICATION_REQUIRED",
        severity: "error",
        page: page.page,
        message: `Page ${page.page} (ocrTrust=${page.ocrTrust}) requires an independent verifier record before build or PDF repair`,
      });
      continue;
    }

    if (record.status !== "verified") {
      issues.push({
        code: "PDF_OCR_VERIFICATION_REQUIRED",
        severity: "error",
        page: page.page,
        message: `Page ${page.page} verification status is "${record.status}" (expected "verified")`,
      });
    }

    const transcriberRaw =
      page.transcription?.transcribedBy ?? record.transcribedBy;
    if (!isDistinctActor(transcriberRaw, record.verifiedBy)) {
      issues.push({
        code: "PDF_SELF_APPROVAL_FORBIDDEN",
        severity: "error",
        page: page.page,
        message: `Page ${page.page} verification requires verifiedBy ("${record.verifiedBy}") to differ from transcribedBy ("${transcriberRaw}")`,
      });
    }

    if (record.unresolved.length > 0) {
      issues.push({
        code: "PDF_UNRESOLVED_ITEMS",
        severity: "error",
        page: page.page,
        message: `Page ${page.page} verification record still lists ${record.unresolved.length} unresolved item(s)`,
      });
    }

    const actualContentHash = computePageContentSha256(page);
    if (record.contentSha256 !== actualContentHash) {
      issues.push({
        code: "PDF_VERIFICATION_STALE",
        severity: "error",
        page: page.page,
        message: `Page ${page.page} content hash (${actualContentHash}) changed after verification (${record.contentSha256})`,
      });
    }

    const manifestPage = manifestByPage.get(page.page);
    const expectedRenderSha = manifestPage?.sha256 ?? page.render?.sha256;
    if (expectedRenderSha && record.renderSha256 !== expectedRenderSha) {
      issues.push({
        code: "PDF_RENDER_HASH_MISMATCH",
        severity: "error",
        page: page.page,
        message: `Page ${page.page} verified renderSha256 (${record.renderSha256}) does not match inspect render (${expectedRenderSha})`,
      });
    }
    if (manifestPage?.tiles && manifestPage.tiles.length > 0) {
      const validTileIds = new Set(manifestPage.tiles.map((t) => t.id));
      if (record.tilesReviewed.length === 0) {
        issues.push({
          code: "PDF_TILES_NOT_REVIEWED",
          severity: "error",
          page: page.page,
          message: `Page ${page.page} has rendered tiles in manifest but verification record lists zero tilesReviewed`,
        });
      } else {
        for (const tileId of record.tilesReviewed) {
          if (!validTileIds.has(tileId)) {
            issues.push({
              code: "PDF_TILE_UNKNOWN",
              severity: "error",
              page: page.page,
              message: `Page ${page.page} lists unknown tile "${tileId}" in tilesReviewed`,
            });
          }
        }
      }
    }
  }
  return issues;
}

export function assertPdfSpecVerified(
  spec: PdfSpec,
  options: {
    verification?: PdfVerificationFile;
    renderManifest?: PdfRenderManifest;
  } = {},
): void {
  const issues = verifyPdfSpecPages(spec, options).filter(
    (d) => d.severity === "error",
  );
  if (issues.length > 0) {
    fail(issues[0].code, issues.map((i) => i.message).join("; "), issues);
  }
}

export function stripRunningHeadersAndFooters(pages: PdfSpecPage[]): void {
  if (pages.length < 3) return;
  const edgeCounts = new Map<string, number>();
  for (const p of pages) {
    const first = p.blocks[0];
    const last = p.blocks[p.blocks.length - 1];
    for (const candidate of [first, last]) {
      if (
        candidate &&
        candidate.kind === "paragraph" &&
        candidate.text.length > 0 &&
        candidate.text.length <= 50
      ) {
        const norm = candidate.text.replace(/\d+/g, "#").trim();
        edgeCounts.set(norm, (edgeCounts.get(norm) ?? 0) + 1);
      }
    }
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.4));
  for (const p of pages) {
    const firstBlock = p.blocks[0];
    if (p.blocks.length > 1 && firstBlock?.kind === "paragraph") {
      const norm = firstBlock.text.replace(/\d+/g, "#").trim();
      if ((edgeCounts.get(norm) ?? 0) >= threshold) p.blocks.shift();
    }
    const lastBlock = p.blocks[p.blocks.length - 1];
    if (p.blocks.length > 1 && lastBlock?.kind === "paragraph") {
      const norm = lastBlock.text.replace(/\d+/g, "#").trim();
      if ((edgeCounts.get(norm) ?? 0) >= threshold) p.blocks.pop();
    }
  }
}

/**
 * Heuristically fill undefined cross-page stitch flags only; never overwrite
 * explicit `false` decisions made by the LLM, and require explicit
 * `continueFromPrevPage: true` for cross-page footnote continuations.
 */
export function stitchPdfPagesInPlace(pages: PdfSpecPage[]): void {
  for (let i = 0; i + 1 < pages.length; i++) {
    const cur = pages[i];
    const next = pages[i + 1];
    if (next.page !== cur.page + 1) continue;

    const findLastStitchablePara = (blocks: PdfBlock[]) => {
      for (let idx = blocks.length - 1; idx >= 0; idx--) {
        const b = blocks[idx];
        if (b.kind === "paragraph") return b;
        if (b.kind !== "figure" && b.kind !== "table") return undefined;
      }
      return undefined;
    };
    const findFirstStitchablePara = (blocks: PdfBlock[]) => {
      for (let idx = 0; idx < blocks.length; idx++) {
        const b = blocks[idx];
        if (b.kind === "paragraph") return b;
        if (b.kind !== "figure" && b.kind !== "table") return undefined;
      }
      return undefined;
    };

    const lastBlock = cur.blocks[cur.blocks.length - 1];
    const firstBlock = next.blocks[0];
    const lastPara = findLastStitchablePara(cur.blocks);
    const firstPara = findFirstStitchablePara(next.blocks);
    const directPair =
      lastBlock?.kind === "paragraph" && firstBlock?.kind === "paragraph";
    if (lastPara && firstPara) {
      const explicitlyBlocked =
        lastPara.stitchWithNextPage === false ||
        firstPara.continueFromPrevPage === false;
      if (!explicitlyBlocked) {
        const explicitPair =
          lastPara.stitchWithNextPage === true ||
          firstPara.continueFromPrevPage === true;
        const heuristicMatch =
          directPair &&
          lastPara.stitchWithNextPage === undefined &&
          firstPara.continueFromPrevPage === undefined &&
          (lastPara.voice ?? "body") === (firstPara.voice ?? "body") &&
          lastPara.text.trim().length > 0 &&
          !SENTENCE_END_RE.test(lastPara.text.trim());
        if (explicitPair || heuristicMatch) {
          if (lastPara.stitchWithNextPage === undefined) {
            lastPara.stitchWithNextPage = true;
          }
          if (firstPara.continueFromPrevPage === undefined) {
            firstPara.continueFromPrevPage = true;
          }
        }
      }
    }

    if (lastBlock?.kind === "table" && firstBlock?.kind === "table") {
      const explicitlyBlocked =
        lastBlock.stitchWithNextPage === false ||
        firstBlock.continueFromPrevPage === false;
      if (!explicitlyBlocked) {
        const explicitPair =
          lastBlock.stitchWithNextPage === true ||
          firstBlock.continueFromPrevPage === true;
        const heuristicMatch =
          lastBlock.stitchWithNextPage === undefined &&
          firstBlock.continueFromPrevPage === undefined &&
          !firstBlock.caption.trim() &&
          firstBlock.body[0]?.length === lastBlock.body[0]?.length;
        if (explicitPair || heuristicMatch) {
          if (lastBlock.stitchWithNextPage === undefined) {
            lastBlock.stitchWithNextPage = true;
          }
          if (firstBlock.continueFromPrevPage === undefined) {
            firstBlock.continueFromPrevPage = true;
          }
        }
      }
    }

    const lastFn = cur.footnotes[cur.footnotes.length - 1];
    const firstFn = next.footnotes[0];
    if (
      lastFn &&
      firstFn &&
      firstFn.continueFromPrevPage === true &&
      lastFn.stitchWithNextPage === undefined
    ) {
      lastFn.stitchWithNextPage = true;
    }
  }
}

export async function assertNewOutput(outputPath: string): Promise<string> {
  return assertNewOutputPath(outputPath);
}

export function guessLanguage(sample: string, fallback = "zh-Hans"): string {
  if (/[\u3040-\u30ff]/u.test(sample)) return "ja";
  if (/[\u4e00-\u9fff]/u.test(sample)) return "zh-Hans";
  if (/[A-Za-z]{4,}/.test(sample)) return "en";
  return fallback;
}

export async function resolveOptionalVerification(
  input: string | PdfVerificationFile | undefined,
): Promise<{
  verification?: PdfVerificationFile;
  verificationFileSha256?: string;
}> {
  if (!input) return {};
  if (typeof input === "string") {
    const resolved = path.resolve(input);
    const bytes = await readSourceFile(resolved);
    const parsed = pdfVerificationFileSchema.safeParse(
      JSON.parse(bytes.toString("utf8")),
    );
    if (!parsed.success) {
      fail("PDF_VERIFICATION_INVALID", parsed.error.message);
    }
    return { verification: parsed.data, verificationFileSha256: sha256(bytes) };
  }
  const parsed = pdfVerificationFileSchema.safeParse(input);
  if (!parsed.success) fail("PDF_VERIFICATION_INVALID", parsed.error.message);
  return { verification: parsed.data };
}

export async function resolveOptionalRenderManifest(
  input: string | PdfRenderManifest | undefined,
  fallbackPath?: string,
): Promise<PdfRenderManifest | undefined> {
  if (input) {
    if (typeof input === "string") {
      return pdfRenderManifestSchema.parse(
        await readJson<unknown>(path.resolve(input)),
      );
    }
    return pdfRenderManifestSchema.parse(input);
  }
  if (fallbackPath && (await exists(fallbackPath))) {
    return pdfRenderManifestSchema.parse(await readJson<unknown>(fallbackPath));
  }
  return undefined;
}
