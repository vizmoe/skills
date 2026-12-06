import path from "node:path";
import { exists } from "../files.js";
import { readJson } from "../json.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pageRequiresOcrVerification,
  pdfSpecSchema,
  pdfVerificationFileSchema,
  type PdfCheckReport,
  type PdfDiagnostic,
  type PdfOcrDiffSummary,
  type PdfPageQaSignal,
  type PdfPriorityFinding,
  type PdfRenderManifest,
  type PdfSpec,
  type PdfSpecPage,
  type PdfVerificationFile,
} from "../pdf-model.js";
import { parsePdfPageSelection } from "./render-complexity.js";
import { detectLineGeometryFromImage } from "./render-tiles.js";
import { checkStitchSymmetry, detectCharsetAnomalies } from "./shard-lint.js";
import { detectUnlinkedNoteCalloutsInSpec } from "../unlinked-notes.js";
import {
  collectPageTranscribedLines,
  resolveOptionalRenderManifest,
  validateSpecFootnotes,
  validateTableGrid,
  verifyPdfSpecPages,
} from "./spec-verify.js";

function normalizedEditDistanceRatio(a: string, b: string): number {
  const norm = (s: string) => s.replace(/\s+/gu, "").slice(0, 1200);
  const s1 = Array.from(norm(a));
  const s2 = Array.from(norm(b));
  const maxLen = Math.max(s1.length, s2.length);
  if (maxLen === 0) return 0;
  let prev = new Int32Array(s2.length + 1);
  let curr = new Int32Array(s2.length + 1);
  for (let j = 0; j <= s2.length; j++) prev[j] = j;
  for (let i = 1; i <= s1.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return Math.round((prev[s2.length]! / maxLen) * 10000) / 10000;
}

function estimateWrappedLineCount(
  transcribedLines: readonly string[],
  projectionLineCount: number,
  estimatedCharsFromInk: number,
): number {
  const avgCharsPerLine =
    estimatedCharsFromInk > 0 && projectionLineCount > 0
      ? Math.max(10, estimatedCharsFromInk / projectionLineCount)
      : 32;
  let total = 0;
  for (const line of transcribedLines) {
    const compactLen = line.replace(/\s+/gu, "").length;
    if (compactLen === 0) continue;
    total += Math.max(1, Math.ceil(compactLen / avgCharsPerLine));
  }
  return total;
}

function detectNumericSignAnomalies(
  fullText: string,
  rawOcrDraft: string | undefined,
  editDistanceRatio: number | undefined,
): string[] {
  const findings: string[] = [];
  if (
    rawOcrDraft &&
    editDistanceRatio !== undefined &&
    editDistanceRatio < 0.45
  ) {
    const draftNegatives = new Set(
      [...rawOcrDraft.matchAll(/(?:^|[\s(,:])[-−](\d+(?:[.,]\d+)?)/gu)].map(
        (m) => m[1]!,
      ),
    );
    const missingSign: string[] = [];
    for (const num of draftNegatives) {
      const escaped = num.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
      const hasNegative = new RegExp(String.raw`[-−]\s*${escaped}\b`, "u").test(
        fullText,
      );
      const hasPositive = new RegExp(String.raw`\b${escaped}\b`, "u").test(
        fullText,
      );
      if (!hasNegative && hasPositive) missingSign.push(`-${num}`);
    }
    if (missingSign.length > 0) {
      findings.push(
        `Possible dropped minus sign compared to close text draft (${missingSign.slice(0, 5).join(", ")})`,
      );
    }
  }
  const detachedMinus =
    fullText.match(/(?:^|[\s(])-\s+\d+(?:[.,]\d+)?/gu) ?? [];
  if (detachedMinus.length > 0) {
    findings.push(
      `Detached minus sign before number (${detachedMinus
        .slice(0, 3)
        .map((s) => s.trim())
        .join(", ")})`,
    );
  }
  return findings;
}

const HIGH_SIGNAL_WARNING_CODES = new Set([
  "PDF_QA_CHAR_COUNT_DRIFT",
  "PDF_QA_LINE_COUNT_DRIFT",
  "PDF_QA_NUMERIC_SIGN_ANOMALY",
  "PDF_QA_CHARSET_ANOMALY",
  "UNLINKED_NOTE_CALLOUT",
  "STITCH_ASYMMETRIC",
  "STITCH_ORPHAN_PARAGRAPH",
  "STITCH_ORPHAN_TABLE",
  "STITCH_ORPHAN_FOOTNOTE",
]);

function buildPriorityFindings(
  errors: readonly PdfDiagnostic[],
  warnings: readonly PdfDiagnostic[],
): PdfPriorityFinding[] {
  const rankOrder = { critical: 0, high: 1, medium: 2 } as const;
  const findings: PdfPriorityFinding[] = [];
  for (const err of errors) {
    findings.push({
      priority: "critical",
      code: err.code,
      ...(err.page !== undefined ? { page: err.page } : {}),
      message: err.message,
    });
  }
  for (const warn of warnings) {
    // Weak embedded-OCR edit-distance alerts are aggregated in ocrDiffSummary instead of spamming priorityFindings.
    if (warn.code === "PDF_QA_OCR_DIFF_HIGH") continue;
    findings.push({
      priority: HIGH_SIGNAL_WARNING_CODES.has(warn.code) ? "high" : "medium",
      code: warn.code,
      ...(warn.page !== undefined ? { page: warn.page } : {}),
      message: warn.message,
    });
  }
  return findings.sort((a, b) => {
    const byRank = rankOrder[a.priority] - rankOrder[b.priority];
    if (byRank !== 0) return byRank;
    return (a.page ?? 0) - (b.page ?? 0);
  });
}

async function loadOptionalVerification(
  input: string | PdfVerificationFile | undefined,
): Promise<PdfVerificationFile | undefined> {
  if (!input) return undefined;
  const raw =
    typeof input === "string"
      ? await readJson<unknown>(path.resolve(input))
      : input;
  return pdfVerificationFileSchema.parse(raw);
}

function collectPageDiagnostics(
  allDiagnostics: readonly PdfDiagnostic[],
  pageNumber: number,
): { errors: PdfDiagnostic[]; warnings: PdfDiagnostic[] } {
  const errors: PdfDiagnostic[] = [];
  const warnings: PdfDiagnostic[] = [];
  for (const d of allDiagnostics) {
    if (d.page !== pageNumber) continue;
    if (d.severity === "error") errors.push(d);
    else warnings.push(d);
  }
  return { errors, warnings };
}

async function resolvePageInkStats(
  page: PdfSpecPage,
  manifestPage: PdfRenderManifest["pages"][number] | undefined,
): Promise<{ projectionLineCount?: number; estimatedCharsFromInk?: number }> {
  const renderPath = manifestPage?.path ?? page.render?.path;
  const expectedRenderSha = manifestPage?.sha256 ?? page.render?.sha256;
  const cachedInkValid =
    page.inkStats !== undefined &&
    (!expectedRenderSha ||
      !page.inkStats.renderSha256 ||
      page.inkStats.renderSha256 === expectedRenderSha);

  if (cachedInkValid && page.inkStats) {
    return {
      projectionLineCount: page.inkStats.projectionLineCount,
      estimatedCharsFromInk: page.inkStats.estimatedChars,
    };
  }
  if (renderPath && (await exists(renderPath))) {
    const proj = await detectLineGeometryFromImage(
      renderPath,
      page.widthPt,
      page.heightPt,
    );
    return {
      projectionLineCount: proj.geometry.length,
      estimatedCharsFromInk: proj.estimatedChars,
    };
  }
  return {};
}

function evaluateInkDriftWarnings(
  pageNumber: number,
  transcribedLines: readonly string[],
  transcribedCharCount: number,
  projectionLineCount: number | undefined,
  estimatedCharsFromInk: number | undefined,
): { estimatedWrappedLines?: number; warnings: PdfDiagnostic[] } {
  if (
    projectionLineCount === undefined ||
    estimatedCharsFromInk === undefined
  ) {
    return { warnings: [] };
  }
  const warnings: PdfDiagnostic[] = [];
  const estimatedWrappedLines = estimateWrappedLineCount(
    transcribedLines,
    projectionLineCount,
    estimatedCharsFromInk,
  );
  if (
    projectionLineCount >= 4 &&
    estimatedWrappedLines > 0 &&
    Math.abs(projectionLineCount - estimatedWrappedLines) /
      projectionLineCount >
      0.45
  ) {
    warnings.push({
      code: "PDF_QA_LINE_COUNT_DRIFT",
      severity: "warning",
      page: pageNumber,
      message: `Page ${pageNumber} projection detected ${projectionLineCount} visual lines vs ~${estimatedWrappedLines} estimated wrapped lines (${transcribedLines.length} blocks)`,
    });
  }
  if (
    estimatedCharsFromInk >= 30 &&
    (transcribedCharCount < estimatedCharsFromInk * 0.35 ||
      transcribedCharCount > estimatedCharsFromInk * 2.5)
  ) {
    warnings.push({
      code: "PDF_QA_CHAR_COUNT_DRIFT",
      severity: "warning",
      page: pageNumber,
      message: `Page ${pageNumber} ink estimate ~${estimatedCharsFromInk} chars vs ${transcribedCharCount} transcribed chars`,
    });
  }
  return { estimatedWrappedLines, warnings };
}

async function evaluatePageQaSignal(
  page: PdfSpecPage,
  manifestPage: PdfRenderManifest["pages"][number] | undefined,
  allPageDiagnostics: readonly PdfDiagnostic[],
): Promise<{
  signal: PdfPageQaSignal;
  ocrDiffEntry?: { page: number; ratio: number };
}> {
  const { errors, warnings } = collectPageDiagnostics(
    allPageDiagnostics,
    page.page,
  );
  for (const b of page.blocks) {
    if (b.kind === "table") {
      errors.push(...validateTableGrid(b, { page: page.page }));
    }
  }

  const transcribedLines = collectPageTranscribedLines(page);
  const fullText = transcribedLines.join("\n");
  const transcribedCharCount = fullText.replaceAll(/\s+/gu, "").length;
  const charsetAnomalies = detectCharsetAnomalies(fullText);
  warnings.push(
    ...charsetAnomalies.map((anomaly): PdfDiagnostic => ({
      code: "PDF_QA_CHARSET_ANOMALY",
      severity: "warning",
      page: page.page,
      message: anomaly,
    })),
  );

  const { projectionLineCount, estimatedCharsFromInk } =
    await resolvePageInkStats(page, manifestPage);
  const inkDrift = evaluateInkDriftWarnings(
    page.page,
    transcribedLines,
    transcribedCharCount,
    projectionLineCount,
    estimatedCharsFromInk,
  );
  warnings.push(...inkDrift.warnings);

  let rawOcrEditDistanceRatio: number | undefined;
  let ocrDiffEntry: { page: number; ratio: number } | undefined;
  if (page.rawOcrDraft?.trim()) {
    rawOcrEditDistanceRatio = normalizedEditDistanceRatio(
      page.rawOcrDraft,
      fullText,
    );
    ocrDiffEntry = { page: page.page, ratio: rawOcrEditDistanceRatio };
    if (rawOcrEditDistanceRatio > 0.45) {
      warnings.push({
        code: "PDF_QA_OCR_DIFF_HIGH",
        severity: "warning",
        page: page.page,
        message: `Page ${page.page} edit distance vs embedded OCR draft is ${(rawOcrEditDistanceRatio * 100).toFixed(1)}% (summarized in ocrDiffSummary)`,
      });
    }
  }

  warnings.push(
    ...detectNumericSignAnomalies(
      fullText,
      page.rawOcrDraft,
      rawOcrEditDistanceRatio,
    ).map((numIssue): PdfDiagnostic => ({
      code: "PDF_QA_NUMERIC_SIGN_ANOMALY",
      severity: "warning",
      page: page.page,
      message: `Page ${page.page}: ${numIssue}`,
    })),
  );

  const unresolvedCount = page.transcription?.unresolved.length ?? 0;
  if (unresolvedCount > 0) {
    errors.push({
      code: "PDF_UNRESOLVED_ITEMS",
      severity: "error",
      page: page.page,
      message: `Page ${page.page} has ${unresolvedCount} unresolved transcription item(s)`,
    });
  }

  return {
    ocrDiffEntry,
    signal: {
      page: page.page,
      classification: page.classification,
      ocrTrust: page.ocrTrust,
      requiresVerification: pageRequiresOcrVerification(page),
      transcribedLineCount: transcribedLines.length,
      ...(inkDrift.estimatedWrappedLines !== undefined
        ? { estimatedWrappedLines: inkDrift.estimatedWrappedLines }
        : {}),
      transcribedCharCount,
      ...(projectionLineCount !== undefined ? { projectionLineCount } : {}),
      ...(estimatedCharsFromInk !== undefined ? { estimatedCharsFromInk } : {}),
      ...(rawOcrEditDistanceRatio !== undefined
        ? { rawOcrEditDistanceRatio }
        : {}),
      unresolvedCount,
      charsetAnomalies,
      warnings,
      errors,
    },
  };
}

function appendGlobalPageLessDiagnostics(
  diagnostics: readonly PdfDiagnostic[],
  globalErrors: PdfDiagnostic[],
  globalWarnings: PdfDiagnostic[],
): void {
  for (const d of diagnostics) {
    if (d.page !== undefined) continue;
    if (d.severity === "error") globalErrors.push(d);
    else globalWarnings.push(d);
  }
}

function buildOcrDiffSummary(
  ocrDiffEntries: readonly { page: number; ratio: number }[],
): PdfOcrDiffSummary {
  const highDiffEntries = ocrDiffEntries
    .filter((entry) => entry.ratio > 0.45)
    .sort((a, b) => b.ratio - a.ratio || a.page - b.page);
  return {
    pagesCompared: ocrDiffEntries.length,
    highDiffPageCount: highDiffEntries.length,
    meanRatio:
      ocrDiffEntries.length > 0
        ? Math.round(
            (ocrDiffEntries.reduce((acc, e) => acc + e.ratio, 0) /
              ocrDiffEntries.length) *
              10000,
          ) / 10000
        : 0,
    maxRatio:
      ocrDiffEntries.length > 0
        ? Math.max(...ocrDiffEntries.map((e) => e.ratio))
        : 0,
    samplePages: highDiffEntries.slice(0, 10).map((e) => e.page),
  };
}

/**
 * Compute cheap deterministic per-page QA signals (reusing cached ink stats when valid,
 * wrapped-line drift, numeric/sign checks, charset/script anomalies, stitch symmetry,
 * table grid validity, footnote pairing, and verification checks), aggregating noisy
 * embedded-OCR edit distance into ocrDiffSummary and ranking high-signal priorityFindings.
 */
export async function checkPdfSpec(
  specInput: string | PdfSpec,
  options: {
    renderManifest?: string | PdfRenderManifest;
    verification?: string | PdfVerificationFile;
    pages?: string;
  } = {},
): Promise<PdfCheckReport> {
  const rawSpec =
    typeof specInput === "string"
      ? await readJson<unknown>(path.resolve(specInput))
      : specInput;
  const spec = pdfSpecSchema.parse(rawSpec);

  const maxPage = Math.max(
    spec.source.pageCount,
    ...spec.pages.map((p) => p.page),
    1,
  );
  const selectedPages = parsePdfPageSelection(options.pages, maxPage);
  const targetPages = selectedPages
    ? spec.pages.filter((p) => selectedPages.has(p.page))
    : spec.pages;

  const manifest = await resolveOptionalRenderManifest(
    options.renderManifest,
    spec.renderManifestPath,
  );
  const verification = await loadOptionalVerification(options.verification);

  const manifestByPage = new Map(
    (manifest?.pages ?? []).map((p) => [p.page, p]),
  );
  const fnDiagnostics = validateSpecFootnotes(spec.pages, {
    checkPairing: true,
  });
  const unlinkedNoteDiagnostics = detectUnlinkedNoteCalloutsInSpec(spec);
  const stitchDiagnostics = checkStitchSymmetry(targetPages);
  const verSpec: PdfSpec = selectedPages
    ? { ...spec, pages: targetPages }
    : spec;
  const verDiagnostics = verification
    ? verifyPdfSpecPages(verSpec, { verification, renderManifest: manifest })
    : [];
  const allPageDiagnostics = [
    ...fnDiagnostics,
    ...unlinkedNoteDiagnostics,
    ...stitchDiagnostics,
    ...verDiagnostics,
  ];

  const pageResults = await Promise.all(
    targetPages.map((page) =>
      evaluatePageQaSignal(
        page,
        manifestByPage.get(page.page),
        allPageDiagnostics,
      ),
    ),
  );

  const pageSignals: PdfPageQaSignal[] = [];
  const ocrDiffEntries: { page: number; ratio: number }[] = [];
  const globalErrors: PdfDiagnostic[] = [];
  const globalWarnings: PdfDiagnostic[] = [];
  for (const result of pageResults) {
    pageSignals.push(result.signal);
    if (result.ocrDiffEntry) ocrDiffEntries.push(result.ocrDiffEntry);
    globalErrors.push(...result.signal.errors);
    globalWarnings.push(...result.signal.warnings);
  }

  appendGlobalPageLessDiagnostics(
    [...fnDiagnostics, ...stitchDiagnostics, ...verDiagnostics],
    globalErrors,
    globalWarnings,
  );

  return {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    operation: "pdf-check-spec",
    status: globalErrors.length === 0 ? "pass" : "fail",
    pageCount: targetPages.length,
    pages: pageSignals,
    ocrDiffSummary: buildOcrDiffSummary(ocrDiffEntries),
    priorityFindings: buildPriorityFindings(globalErrors, globalWarnings),
    errors: globalErrors,
    warnings: globalWarnings,
  };
}
