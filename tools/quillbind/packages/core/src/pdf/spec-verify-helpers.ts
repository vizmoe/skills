import { sha256 } from "../hash.js";
import { stable } from "../json.js";
import { isDistinctActor } from "../shard-common.js";
import type {
  PdfBlock,
  PdfDiagnostic,
  PdfInlineRun,
  PdfPageVerificationRecord,
  PdfRenderManifest,
  PdfSpecPage,
  PdfTableCell,
} from "../pdf-model.js";
import { isGlobalNoteId } from "./shard-md-inlines.js";

const SENTENCE_END_RE = /[。！？；.!?:：”"’'」』）)】》\]]$/u;
const TRAILING_NOTEREF_AFTER_PUNCT_RE =
  /([。！？；.!?:：”"’'」』）)】》\]])(?:\s*(?:\[\^[^\]]+\]|\[?\d{1,3}\]?|〔\d{1,3}〕|（\d{1,3}）|\(\d{1,3}\)|[¹²³⁴⁵⁶⁷⁸⁹⁰]+|[①-⑳]|[*†‡]))+$/u;
const SUP_NOTEREF_LABEL_RE =
  /^(?:\[?\d{1,3}\]?|〔\d{1,3}〕|（\d{1,3}）|\(\d{1,3}\)|[*†‡§]|[①-⑳]|[¹²³⁴⁵⁶⁷⁸⁹⁰]+)$/u;

export interface TableGridContext {
  page?: number;
  file?: string;
  line?: number;
}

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

export function extractSimpleInlineText(run: PdfInlineRun): string {
  if (run.kind === "text") return run.text;
  if (run.kind === "ruby") return run.base;
  return "";
}

function markTableCellOccupancy(
  grid: boolean[][],
  rowIdx: number,
  colIdx: number,
  span: { rowspan: number; colspan: number },
  meta: {
    caption: string;
    sectionName: string;
    rowCount: number;
    context: TableGridContext;
    issues: PdfDiagnostic[];
  },
): void {
  if (rowIdx + span.rowspan > meta.rowCount) {
    meta.issues.push({
      code: "PDF_TABLE_GRID_INVALID",
      severity: "error",
      ...meta.context,
      message: `Table "${meta.caption}" ${meta.sectionName} row ${rowIdx + 1} has rowspan=${span.rowspan} overflowing ${meta.rowCount} rows`,
    });
  }
  const maxDr = Math.min(span.rowspan, meta.rowCount - rowIdx);
  for (let dr = 0; dr < maxDr; dr++) {
    for (let dc = 0; dc < span.colspan; dc++) {
      if (grid[rowIdx + dr][colIdx + dc]) {
        meta.issues.push({
          code: "PDF_TABLE_GRID_INVALID",
          severity: "error",
          ...meta.context,
          message: `Table "${meta.caption}" ${meta.sectionName} row ${rowIdx + 1} col ${colIdx + dc + 1} overlaps a previous rowspan/colspan`,
        });
      }
      grid[rowIdx + dr][colIdx + dc] = true;
    }
  }
}

export function validateTableSection(
  caption: string,
  sec: { name: "head" | "body" | "foot"; rows: PdfTableCell[][] },
  context: TableGridContext,
  issues: PdfDiagnostic[],
): number {
  const grid: boolean[][] = Array.from({ length: sec.rows.length }, () => []);
  const rowWidths: number[] = [];
  const meta = {
    caption,
    sectionName: sec.name,
    rowCount: sec.rows.length,
    context,
    issues,
  };

  for (let r = 0; r < sec.rows.length; r++) {
    let c = 0;
    for (const cell of sec.rows[r]) {
      while (grid[r][c]) c++;
      const rowspan = cell.rowspan ?? 1;
      const colspan = cell.colspan ?? 1;
      markTableCellOccupancy(grid, r, c, { rowspan, colspan }, meta);
      c += colspan;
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
        message: `Table "${caption}" ${sec.name} row ${r + 1} has ${rowWidths[r]} effective columns, expected ${expectedCols}`,
      });
    }
  }
  return expectedCols;
}

export function collectNoteRefsInRuns(
  runs: PdfInlineRun[] | undefined,
  target: string[],
): void {
  if (!runs) return;
  for (const r of runs) {
    if (r.kind === "noteref") target.push(r.id);
  }
}

export function collectTableNoteRefs(
  block: Extract<PdfBlock, { kind: "table" }>,
  target: string[],
): void {
  for (const row of [
    ...(block.head ?? []),
    ...block.body,
    ...(block.foot ?? []),
  ]) {
    for (const cell of row) {
      collectNoteRefsInRuns(cell.inlines, target);
    }
  }
}

export function collectListNoteRefs(
  block: Extract<PdfBlock, { kind: "list" }>,
  target: string[],
): void {
  for (const item of block.items) {
    if (typeof item !== "string") {
      collectNoteRefsInRuns(item.inlines, target);
    }
  }
}

export function registerPageFootnotes(
  page: PdfSpecPage,
  state: {
    seenPrimaryIds: Map<string, number>;
    allDefinedIds: Set<string>;
    prevPageHadFootnote: boolean;
  },
  issues: PdfDiagnostic[],
): boolean {
  for (const fn of page.footnotes) {
    if (fn.continueFromPrevPage) {
      if (!state.prevPageHadFootnote) {
        issues.push({
          code: "FOOTNOTE_ORPHAN_CONTINUATION",
          severity: "warning",
          page: page.page,
          message: `Footnote "${fn.id}" on page ${page.page} sets continueFromPrevPage=true with no preceding footnote`,
        });
      }
      state.allDefinedIds.add(fn.id);
      continue;
    }
    const firstPage = state.seenPrimaryIds.get(fn.id);
    if (firstPage !== undefined) {
      issues.push({
        code: "FOOTNOTE_ID_COLLISION",
        severity: "error",
        page: page.page,
        message: `Duplicate footnote id "${fn.id}" on page ${page.page} (already defined on page ${firstPage}); namespace IDs by page (e.g. p${page.page}-1) or mark continueFromPrevPage: true for cross-page continuation`,
      });
    } else {
      state.seenPrimaryIds.set(fn.id, page.page);
      state.allDefinedIds.add(fn.id);
    }
  }
  return page.footnotes.length > 0;
}

export function checkFootnotePairing(
  seenPrimaryIds: ReadonlyMap<string, number>,
  allDefinedIds: ReadonlySet<string>,
  allRefPages: ReadonlyMap<string, number>,
  allowUnmatchedGlobalIds: boolean,
  issues: PdfDiagnostic[],
): void {
  for (const [id, pageNum] of seenPrimaryIds.entries()) {
    if (allRefPages.has(id)) continue;
    if (allowUnmatchedGlobalIds && isGlobalNoteId(id)) continue;
    issues.push({
      code: "FOOTNOTE_UNREFERENCED",
      severity: "error",
      page: pageNum,
      message: `Footnote "${id}" on page ${pageNum} has no matching noteref in body text`,
    });
  }
  for (const [refId, pageNum] of allRefPages.entries()) {
    if (allDefinedIds.has(refId)) continue;
    if (allowUnmatchedGlobalIds && isGlobalNoteId(refId)) continue;
    issues.push({
      code: "FOOTNOTE_MISSING",
      severity: "error",
      page: pageNum,
      message: `Inline noteref "${refId}" on page ${pageNum} has no matching footnote definition`,
    });
  }
}

function checkVerifiedTiles(
  pageNumber: number,
  record: PdfPageVerificationRecord,
  manifestPage: PdfRenderManifest["pages"][number] | undefined,
  issues: PdfDiagnostic[],
): void {
  if (!manifestPage?.tiles?.length) return;
  if (record.tilesReviewed.length === 0) {
    issues.push({
      code: "PDF_TILES_NOT_REVIEWED",
      severity: "error",
      page: pageNumber,
      message: `Page ${pageNumber} has rendered tiles in manifest but verification record lists zero tilesReviewed`,
    });
    return;
  }
  const validTileIds = new Set(manifestPage.tiles.map((t) => t.id));
  for (const tileId of record.tilesReviewed) {
    if (!validTileIds.has(tileId)) {
      issues.push({
        code: "PDF_TILE_UNKNOWN",
        severity: "error",
        page: pageNumber,
        message: `Page ${pageNumber} lists unknown tile "${tileId}" in tilesReviewed`,
      });
    }
  }
}

export function verifySingleSpecPage(
  page: PdfSpecPage,
  record: PdfPageVerificationRecord | undefined,
  manifestPage: PdfRenderManifest["pages"][number] | undefined,
  issues: PdfDiagnostic[],
): void {
  if ((page.transcription?.unresolved.length ?? 0) > 0) {
    issues.push({
      code: "PDF_UNRESOLVED_ITEMS",
      severity: "error",
      page: page.page,
      message: `Page ${page.page} still has ${page.transcription!.unresolved.length} unresolved transcription item(s)`,
    });
  }

  if (!record) {
    issues.push({
      code: "PDF_OCR_VERIFICATION_REQUIRED",
      severity: "error",
      page: page.page,
      message: `Page ${page.page} (ocrTrust=${page.ocrTrust}) requires an independent verifier record before build or PDF repair`,
    });
    return;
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

  const expectedRenderSha = manifestPage?.sha256 ?? page.render?.sha256;
  if (expectedRenderSha && record.renderSha256 !== expectedRenderSha) {
    issues.push({
      code: "PDF_RENDER_HASH_MISMATCH",
      severity: "error",
      page: page.page,
      message: `Page ${page.page} verified renderSha256 (${record.renderSha256}) does not match inspect render (${expectedRenderSha})`,
    });
  }

  checkVerifiedTiles(page.page, record, manifestPage, issues);
}

function normalizeRunningEdgeText(text: string): string {
  return text.replaceAll(/\d+/g, "#").trim();
}

export function countRunningEdgeCandidates(
  pages: readonly PdfSpecPage[],
): Map<string, number> {
  const edgeCounts = new Map<string, number>();
  for (const p of pages) {
    for (const candidate of [p.blocks[0], p.blocks.at(-1)]) {
      if (
        candidate?.kind === "paragraph" &&
        candidate.text.length > 0 &&
        candidate.text.length <= 50
      ) {
        const norm = normalizeRunningEdgeText(candidate.text);
        edgeCounts.set(norm, (edgeCounts.get(norm) ?? 0) + 1);
      }
    }
  }
  return edgeCounts;
}

export function shouldStripEdgeBlock(
  block: PdfBlock | undefined,
  edgeCounts: ReadonlyMap<string, number>,
  threshold: number,
): boolean {
  if (block?.kind !== "paragraph") return false;
  const norm = normalizeRunningEdgeText(block.text);
  return (edgeCounts.get(norm) ?? 0) >= threshold;
}

function findLastStitchablePara(
  blocks: readonly PdfBlock[],
): Extract<PdfBlock, { kind: "paragraph" }> | undefined {
  for (let idx = blocks.length - 1; idx >= 0; idx--) {
    const b = blocks[idx];
    if (b.kind === "paragraph") return b;
    if (b.kind !== "figure" && b.kind !== "table") return undefined;
  }
  return undefined;
}

function findFirstStitchablePara(
  blocks: readonly PdfBlock[],
): Extract<PdfBlock, { kind: "paragraph" }> | undefined {
  for (const b of blocks) {
    if (b.kind === "paragraph") return b;
    if (b.kind !== "figure" && b.kind !== "table") return undefined;
  }
  return undefined;
}

function applyStitchFlags(
  prev: { stitchWithNextPage?: boolean },
  next: { continueFromPrevPage?: boolean },
  heuristicEligible: boolean,
): void {
  if (
    prev.stitchWithNextPage === false ||
    next.continueFromPrevPage === false
  ) {
    return;
  }
  const explicitPair =
    prev.stitchWithNextPage === true || next.continueFromPrevPage === true;
  const heuristicMatch =
    heuristicEligible &&
    prev.stitchWithNextPage === undefined &&
    next.continueFromPrevPage === undefined;
  if (!explicitPair && !heuristicMatch) return;
  prev.stitchWithNextPage ??= true;
  next.continueFromPrevPage ??= true;
}

function stitchAdjacentFootnotes(cur: PdfSpecPage, next: PdfSpecPage): void {
  const lastFn = cur.footnotes.at(-1);
  const firstFn = next.footnotes[0];
  if (!lastFn || firstFn?.continueFromPrevPage !== true) return;
  lastFn.stitchWithNextPage ??= true;
}

function textForSentenceEndCheck(
  para: Extract<PdfBlock, { kind: "paragraph" }>,
): string {
  let text: string;
  if (para.inlines && para.inlines.length > 0) {
    let end = para.inlines.length;
    while (end > 0) {
      const run = para.inlines[end - 1]!;
      if (run.kind === "noteref") {
        end -= 1;
        continue;
      }
      if (run.kind === "text" && run.text.trim() === "") {
        end -= 1;
        continue;
      }
      if (
        run.kind === "text" &&
        run.sup &&
        SUP_NOTEREF_LABEL_RE.test(run.text.trim())
      ) {
        end -= 1;
        continue;
      }
      break;
    }
    text = para.inlines
      .slice(0, end)
      .map((run) => {
        if (run.kind === "text") return run.text;
        if (run.kind === "ruby") return run.base;
        if (run.kind === "math-inline") return run.alt;
        return run.label;
      })
      .join("")
      .trim();
  } else {
    text = para.text.trim();
  }
  return text.replace(TRAILING_NOTEREF_AFTER_PUNCT_RE, "$1");
}

export function stitchAdjacentPagePair(
  cur: PdfSpecPage,
  next: PdfSpecPage,
): void {
  const lastBlock = cur.blocks.at(-1);
  const firstBlock = next.blocks[0];
  const lastPara = findLastStitchablePara(cur.blocks);
  const firstPara = findFirstStitchablePara(next.blocks);

  if (lastPara && firstPara) {
    const directPair =
      lastBlock?.kind === "paragraph" && firstBlock?.kind === "paragraph";
    const trimmed = lastPara.text.trim();
    const sentenceEndCandidate = textForSentenceEndCheck(lastPara);
    const paraHeuristic =
      directPair &&
      (lastPara.voice ?? "body") === (firstPara.voice ?? "body") &&
      trimmed.length > 0 &&
      !SENTENCE_END_RE.test(sentenceEndCandidate);
    applyStitchFlags(lastPara, firstPara, paraHeuristic);
  }

  if (lastBlock?.kind === "table" && firstBlock?.kind === "table") {
    const tableHeuristic =
      !firstBlock.caption.trim() &&
      firstBlock.body[0]?.length === lastBlock.body[0]?.length;
    applyStitchFlags(lastBlock, firstBlock, tableHeuristic);
  }

  stitchAdjacentFootnotes(cur, next);
}
