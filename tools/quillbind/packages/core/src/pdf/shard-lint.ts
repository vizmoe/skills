import path from "node:path";
import { exists } from "../files.js";
import { createMathCompiler } from "../math.js";
import type {
  PdfBlock,
  PdfDiagnostic,
  PdfInlineRun,
  PdfSpecPage,
} from "../pdf-model.js";
import { collectPageTranscribedLines } from "./spec-verify.js";

// High-frequency unambiguous Simplified-only vs Traditional-only characters for mixing alerts.
const SIMPLIFIED_MARKERS =
  /[这国为说时会发后里书学经过对还进来们无与体点东风见开马门长车]/gu;
const TRADITIONAL_MARKERS =
  /[這國為說時會發後裡書學經過對還進來們無與體點東風見開馬門長車]/gu;

const CURRENCY_PROSE_WORDS = new Set([
  "and",
  "or",
  "to",
  "for",
  "per",
  "from",
  "at",
  "in",
  "of",
  "the",
  "is",
  "are",
  "was",
  "were",
  "by",
  "with",
  "into",
  "million",
  "billion",
  "thousand",
  "dollar",
  "dollars",
  "cent",
  "cents",
  "share",
  "shares",
  "stock",
  "stocks",
  "call",
  "calls",
  "put",
  "puts",
  "strike",
  "price",
  "prices",
  "profit",
  "loss",
  "buy",
  "sell",
  "bought",
  "sold",
  "worth",
  "cost",
  "costs",
  "paid",
  "pay",
]);

function hasCurrencyProseWord(text: string): boolean {
  const words = text.toLowerCase().match(/\b[a-z]+\b/gu);
  return words?.some((word) => CURRENCY_PROSE_WORDS.has(word)) ?? false;
}

/** Detect charset, Kangxi radical, PUA, replacement, and mixed-script anomalies. */
export function detectCharsetAnomalies(text: string): string[] {
  const anomalies: string[] = [];
  const puaCount = (text.match(/[\uE000-\uF8FF]/gu) ?? []).length;
  if (puaCount > 0) {
    anomalies.push(`Private-use area (PUA) characters detected (${puaCount})`);
  }
  const replCount = (text.match(/\uFFFD/gu) ?? []).length;
  if (replCount > 0) {
    anomalies.push(
      `Unicode replacement characters U+FFFD detected (${replCount})`,
    );
  }
  const kangxiCount = (text.match(/[\u2F00-\u2FDF]/gu) ?? []).length;
  if (kangxiCount > 0) {
    anomalies.push(`Unnormalized Kangxi radicals detected (${kangxiCount})`);
  }
  const simpHits = (text.match(SIMPLIFIED_MARKERS) ?? []).length;
  const tradHits = (text.match(TRADITIONAL_MARKERS) ?? []).length;
  if (simpHits >= 2 && tradHits >= 2) {
    anomalies.push(
      `Mixed Simplified (${simpHits}) and Traditional (${tradHits}) Chinese markers on same page`,
    );
  }
  const halfwidthInCjk = (
    text.match(/[\u4E00-\u9FFF][,.;:?!][\u4E00-\u9FFF]/gu) ?? []
  ).length;
  if (halfwidthInCjk >= 2) {
    anomalies.push(
      `Halfwidth ASCII punctuation embedded directly inside CJK text (${halfwidthInCjk})`,
    );
  }
  return anomalies;
}

/** Detect two literal currency "$" signs accidentally parsed as inline TeX math. */
export function isSuspectCurrencyMath(tex: string): boolean {
  const trimmed = tex.trim();
  if (!trimmed) return false;
  // Genuine LaTeX expressions with commands (e.g. \frac, \text, \sum) are excluded unless raw currency prose spans across words.
  const hasLatexCommand = /\\[A-Za-z]+/u.test(trimmed);
  if (hasLatexCommand) return false;
  if (/^\d[\d,.]*(?:\s+[A-Za-z\u4E00-\u9FFF]{2,})/u.test(trimmed)) {
    return true;
  }
  if (
    /^\d[\d,.]*/u.test(trimmed) &&
    hasCurrencyProseWord(trimmed) &&
    !/[=<>^_]/u.test(trimmed)
  ) {
    return true;
  }
  const wordMatches = trimmed.match(/[A-Za-z]{3,}/gu) ?? [];
  if (
    wordMatches.length >= 3 &&
    hasCurrencyProseWord(trimmed) &&
    !/[=<>^_+\-*/]/u.test(trimmed)
  ) {
    return true;
  }
  return false;
}

function collectInlineMathRuns(
  runs: PdfInlineRun[] | undefined,
  out: { tex: string; display: boolean }[],
): void {
  if (!runs) return;
  for (const r of runs) {
    if (r.kind === "math-inline" && r.tex !== undefined) {
      out.push({ tex: r.tex, display: false });
    }
  }
}

function collectTableMathExpressions(
  b: Extract<PdfBlock, { kind: "table" }>,
  out: { tex: string; display: boolean }[],
): void {
  for (const row of [...(b.head ?? []), ...b.body, ...(b.foot ?? [])]) {
    for (const cell of row) collectInlineMathRuns(cell.inlines, out);
  }
}

function collectBlockMathExpressions(
  b: PdfBlock,
  out: { tex: string; display: boolean }[],
): void {
  switch (b.kind) {
    case "math-block":
      if (b.tex !== undefined) out.push({ tex: b.tex, display: true });
      break;
    case "heading":
    case "paragraph":
      collectInlineMathRuns(b.inlines, out);
      break;
    case "table":
      collectTableMathExpressions(b, out);
      break;
    case "list":
      for (const item of b.items) {
        if (typeof item !== "string") collectInlineMathRuns(item.inlines, out);
      }
      break;
    case "figure":
    case "hr":
      break;
  }
}

function collectMathExpressions(
  page: PdfSpecPage,
): { tex: string; display: boolean }[] {
  const out: { tex: string; display: boolean }[] = [];
  for (const b of page.blocks) collectBlockMathExpressions(b, out);
  for (const fn of page.footnotes) collectInlineMathRuns(fn.inlines, out);
  return out;
}

function findTrailingParagraph(
  blocks: readonly PdfBlock[],
): Extract<PdfBlock, { kind: "paragraph" }> | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (b.kind === "figure" || b.kind === "table") continue;
    return b.kind === "paragraph" ? b : undefined;
  }
  return undefined;
}

function findTrailingTable(
  blocks: readonly PdfBlock[],
): Extract<PdfBlock, { kind: "table" }> | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (b.kind === "figure") continue;
    return b.kind === "table" ? b : undefined;
  }
  return undefined;
}

function checkParagraphContinueTargets(
  prev: PdfSpecPage,
  curr: PdfSpecPage,
  currContinueParas: Extract<PdfBlock, { kind: "paragraph" }>[],
  currFile: string | undefined,
  diagnostics: PdfDiagnostic[],
): void {
  const prevParaIds = new Set(
    prev.blocks
      .filter(
        (b): b is Extract<PdfBlock, { kind: "paragraph" }> =>
          b.kind === "paragraph" && Boolean(b.id),
      )
      .map((b) => b.id!),
  );
  const prevTailPara = findTrailingParagraph(prev.blocks);
  const fileField = currFile ? { file: currFile } : {};

  for (const cp of currContinueParas) {
    if (cp.stitchTarget && !prevParaIds.has(cp.stitchTarget)) {
      diagnostics.push({
        code: "STITCH_ORPHAN_TARGET",
        severity: "error",
        page: curr.page,
        ...fileField,
        message: `Page ${curr.page} ::continue-prev{target="${cp.stitchTarget}"} has no matching paragraph id on page ${prev.page}`,
      });
    } else if (!cp.stitchTarget && prevTailPara?.stitchWithNextPage === false) {
      diagnostics.push({
        code: "STITCH_ASYMMETRIC",
        severity: "warning",
        page: curr.page,
        ...fileField,
        message: `Page ${curr.page} sets continueFromPrevPage=true, but page ${prev.page} explicitly set stitchWithNextPage=false`,
      });
    }
  }
}

function checkParagraphStitchPair(
  prev: PdfSpecPage,
  curr: PdfSpecPage,
  prevFile: string | undefined,
  currFile: string | undefined,
  diagnostics: PdfDiagnostic[],
): void {
  const prevStitchParas = prev.blocks.filter(
    (b): b is Extract<PdfBlock, { kind: "paragraph" }> =>
      b.kind === "paragraph" && b.stitchWithNextPage === true,
  );
  const currContinueParas = curr.blocks.filter(
    (b): b is Extract<PdfBlock, { kind: "paragraph" }> =>
      b.kind === "paragraph" && b.continueFromPrevPage === true,
  );
  if (prevStitchParas.length > 0 && currContinueParas.length === 0) {
    diagnostics.push({
      code: "STITCH_ASYMMETRIC",
      severity: "warning",
      page: prev.page,
      ...(prevFile ? { file: prevFile } : {}),
      message: `Page ${prev.page} sets stitchWithNextPage=true, but page ${curr.page} has no continueFromPrevPage paragraph`,
    });
  }
  checkParagraphContinueTargets(
    prev,
    curr,
    currContinueParas,
    currFile,
    diagnostics,
  );
}

function checkTableStitchPair(
  prev: PdfSpecPage,
  curr: PdfSpecPage,
  prevFile: string | undefined,
  currFile: string | undefined,
  diagnostics: PdfDiagnostic[],
): void {
  const prevTailTable = findTrailingTable(prev.blocks);
  const currContinueTables = curr.blocks.filter(
    (b): b is Extract<PdfBlock, { kind: "table" }> =>
      b.kind === "table" && b.continueFromPrevPage === true,
  );
  if (
    prevTailTable?.stitchWithNextPage === true &&
    currContinueTables.length === 0
  ) {
    diagnostics.push({
      code: "STITCH_ASYMMETRIC",
      severity: "warning",
      page: prev.page,
      ...(prevFile ? { file: prevFile } : {}),
      message: `Page ${prev.page} table sets stitchWithNextPage=true, but page ${curr.page} has no continueFromPrevPage table`,
    });
  }
  if (
    currContinueTables.length > 0 &&
    prevTailTable?.stitchWithNextPage === false
  ) {
    diagnostics.push({
      code: "STITCH_ASYMMETRIC",
      severity: "warning",
      page: curr.page,
      ...(currFile ? { file: currFile } : {}),
      message: `Page ${curr.page} table sets continueFromPrevPage=true, but page ${prev.page} table explicitly set stitchWithNextPage=false`,
    });
  }
}

/** Check cross-page stitch symmetry across adjacent consecutive pages in a shard or spec. */
export function checkStitchSymmetry(
  pages: readonly PdfSpecPage[],
  fileByPage?: ReadonlyMap<number, string>,
): PdfDiagnostic[] {
  const diagnostics: PdfDiagnostic[] = [];
  const sorted = [...pages].sort((a, b) => a.page - b.page);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const curr = sorted[i]!;
    if (curr.page !== prev.page + 1) continue;
    const prevFile = fileByPage?.get(prev.page);
    const currFile = fileByPage?.get(curr.page);
    checkParagraphStitchPair(prev, curr, prevFile, currFile, diagnostics);
    checkTableStitchPair(prev, curr, prevFile, currFile, diagnostics);
  }
  return diagnostics;
}

async function resolveFigureExists(
  src: string,
  sourceFile: string | undefined,
): Promise<{ found: boolean; strict: boolean }> {
  if (path.isAbsolute(src)) {
    return { found: await exists(src), strict: true };
  }
  if (!sourceFile) return { found: true, strict: false };
  const fileDir = path.dirname(path.resolve(sourceFile));
  if (src.startsWith("./") || src.startsWith("../")) {
    return { found: await exists(path.resolve(fileDir, src)), strict: true };
  }
  const searchDirs = [
    fileDir,
    path.dirname(fileDir),
    path.dirname(path.dirname(fileDir)),
  ];
  const matches = await Promise.all(
    searchDirs.map((dir) => exists(path.resolve(dir, src))),
  );
  return { found: matches.some(Boolean), strict: false };
}

function lintSingleMathExpression(
  pageNumber: number,
  fileField: { file?: string },
  expr: { tex: string; display: boolean },
  compileMath: ReturnType<typeof createMathCompiler>,
): PdfDiagnostic | undefined {
  if (!expr.display && isSuspectCurrencyMath(expr.tex)) {
    return {
      code: "PDF_MD_SUSPECT_CURRENCY_MATH",
      severity: "error",
      page: pageNumber,
      ...fileField,
      message: String.raw`Suspect currency "$" parsed as inline math ($${expr.tex.slice(0, 60)}$); escape literal dollar signs as "\$"`,
    };
  }
  try {
    compileMath(expr.tex, expr.display);
    return undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const mode = expr.display ? "display" : "inline";
    return {
      code: "MATH_CONVERSION",
      severity: "error",
      page: pageNumber,
      ...fileField,
      message: `Invalid ${mode} TeX on page ${pageNumber} (${expr.tex.slice(0, 60)}): ${msg}`,
    };
  }
}

function lintPageMath(
  page: PdfSpecPage,
  file: string | undefined,
  compileMath: ReturnType<typeof createMathCompiler>,
): PdfDiagnostic[] {
  const diagnostics: PdfDiagnostic[] = [];
  const fileField = file ? { file } : {};
  for (const expr of collectMathExpressions(page)) {
    const issue = lintSingleMathExpression(
      page.page,
      fileField,
      expr,
      compileMath,
    );
    if (issue) diagnostics.push(issue);
  }
  return diagnostics;
}

function lintPageCharset(
  page: PdfSpecPage,
  file: string | undefined,
): PdfDiagnostic[] {
  const diagnostics: PdfDiagnostic[] = [];
  const fileField = file ? { file } : {};
  const fullText = collectPageTranscribedLines(page).join("\n");
  for (const anomaly of detectCharsetAnomalies(fullText)) {
    if (
      anomaly.includes("PUA") ||
      anomaly.includes("U+FFFD") ||
      anomaly.includes("Kangxi")
    ) {
      diagnostics.push({
        code: "PDF_SHARD_CHARSET_ANOMALY",
        severity: "warning",
        page: page.page,
        ...fileField,
        message: anomaly,
      });
    }
  }
  return diagnostics;
}

async function lintPageFigures(
  page: PdfSpecPage,
  file: string | undefined,
): Promise<PdfDiagnostic[]> {
  const fileField = file ? { file } : {};
  const figureBlocks = page.blocks.filter(
    (b): b is Extract<PdfBlock, { kind: "figure" }> => b.kind === "figure",
  );
  const checks = await Promise.all(
    figureBlocks.map(async (b) => ({
      src: b.src,
      check: await resolveFigureExists(b.src, file),
    })),
  );
  const diagnostics: PdfDiagnostic[] = [];
  for (const { src, check } of checks) {
    if (!check.found) {
      diagnostics.push({
        code: "PDF_FIGURE_ASSET_MISSING",
        severity: check.strict ? "error" : "warning",
        page: page.page,
        ...fileField,
        message: `Referenced figure asset does not exist: ${src}`,
      });
    }
  }
  return diagnostics;
}

/**
 * Shift-left shard linter executed during `pdf validate-shard`:
 * pre-compiles TeX, detects currency "$" parsed as math, checks Kangxi/PUA/U+FFFD charset anomalies,
 * validates figure asset existence when resolvable, and checks multi-page stitch symmetry.
 */
export async function lintPdfShardPages(
  pages: readonly PdfSpecPage[],
  options: { fileByPage?: ReadonlyMap<number, string> } = {},
): Promise<PdfDiagnostic[]> {
  const fileByPage = options.fileByPage;
  const compileMath = createMathCompiler();
  const perPageDiagnostics = await Promise.all(
    pages.map(async (page) => {
      const file = fileByPage?.get(page.page);
      return [
        ...lintPageMath(page, file, compileMath),
        ...lintPageCharset(page, file),
        ...(await lintPageFigures(page, file)),
      ];
    }),
  );
  return [
    ...perPageDiagnostics.flat(),
    ...checkStitchSymmetry(pages, fileByPage),
  ];
}
