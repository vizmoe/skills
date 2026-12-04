import path from "node:path";
import { exists } from "../files.js";
import { readJson } from "../json.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pageRequiresOcrVerification,
  pdfRenderManifestSchema,
  pdfSpecSchema,
  pdfVerificationFileSchema,
  type PdfCheckReport,
  type PdfDiagnostic,
  type PdfOcrDiffSummary,
  type PdfPageQaSignal,
  type PdfPriorityFinding,
  type PdfRenderManifest,
  type PdfSpec,
  type PdfVerificationFile,
} from "../pdf-model.js";
import { parsePdfPageSelection } from "./render-complexity.js";
import { detectLineGeometryFromImage } from "./render-tiles.js";
import { checkStitchSymmetry, detectCharsetAnomalies } from "./shard-lint.js";
import { detectUnlinkedNoteCalloutsInSpec } from "../unlinked-notes.js";
import {
  collectPageTranscribedLines,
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
      const escaped = num.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const hasNegative = new RegExp(`[-−]\\s*${escaped}\\b`, "u").test(
        fullText,
      );
      const hasPositive = new RegExp(`\\b${escaped}\\b`, "u").test(fullText);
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

  const manifest: PdfRenderManifest | undefined = options.renderManifest
    ? typeof options.renderManifest === "string"
      ? pdfRenderManifestSchema.parse(
          await readJson<unknown>(path.resolve(options.renderManifest)),
        )
      : pdfRenderManifestSchema.parse(options.renderManifest)
    : spec.renderManifestPath && (await exists(spec.renderManifestPath))
      ? pdfRenderManifestSchema.parse(
          await readJson<unknown>(spec.renderManifestPath),
        )
      : undefined;

  const verification: PdfVerificationFile | undefined = options.verification
    ? typeof options.verification === "string"
      ? pdfVerificationFileSchema.parse(
          await readJson<unknown>(path.resolve(options.verification)),
        )
      : pdfVerificationFileSchema.parse(options.verification)
    : undefined;

  const manifestByPage = new Map(
    (manifest?.pages ?? []).map((p) => [p.page, p]),
  );
  const globalErrors: PdfDiagnostic[] = [];
  const globalWarnings: PdfDiagnostic[] = [];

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

  const pageSignals: PdfPageQaSignal[] = [];
  const ocrDiffEntries: { page: number; ratio: number }[] = [];

  for (const page of targetPages) {
    const errors: PdfDiagnostic[] = [];
    const warnings: PdfDiagnostic[] = [];

    for (const d of [
      ...fnDiagnostics,
      ...unlinkedNoteDiagnostics,
      ...stitchDiagnostics,
      ...verDiagnostics,
    ]) {
      if (d.page !== page.page) continue;
      if (d.severity === "error") errors.push(d);
      else warnings.push(d);
    }

    for (const b of page.blocks) {
      if (b.kind === "table") {
        errors.push(...validateTableGrid(b, { page: page.page }));
      }
    }

    const transcribedLines = collectPageTranscribedLines(page);
    const fullText = transcribedLines.join("\n");
    const transcribedCharCount = fullText.replace(/\s+/gu, "").length;
    const charsetAnomalies = detectCharsetAnomalies(fullText);
    for (const anomaly of charsetAnomalies) {
      warnings.push({
        code: "PDF_QA_CHARSET_ANOMALY",
        severity: "warning",
        page: page.page,
        message: anomaly,
      });
    }

    const manifestPage = manifestByPage.get(page.page);
    const renderPath = manifestPage?.path ?? page.render?.path;
    const expectedRenderSha = manifestPage?.sha256 ?? page.render?.sha256;
    let projectionLineCount: number | undefined;
    let estimatedCharsFromInk: number | undefined;
    let estimatedWrappedLines: number | undefined;

    const cachedInkValid =
      page.inkStats !== undefined &&
      (!expectedRenderSha ||
        !page.inkStats.renderSha256 ||
        page.inkStats.renderSha256 === expectedRenderSha);

    if (cachedInkValid && page.inkStats) {
      projectionLineCount = page.inkStats.projectionLineCount;
      estimatedCharsFromInk = page.inkStats.estimatedChars;
    } else if (renderPath && (await exists(renderPath))) {
      const proj = await detectLineGeometryFromImage(
        renderPath,
        page.widthPt,
        page.heightPt,
      );
      projectionLineCount = proj.geometry.length;
      estimatedCharsFromInk = proj.estimatedChars;
    }

    if (
      projectionLineCount !== undefined &&
      estimatedCharsFromInk !== undefined
    ) {
      estimatedWrappedLines = estimateWrappedLineCount(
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
          page: page.page,
          message: `Page ${page.page} projection detected ${projectionLineCount} visual lines vs ~${estimatedWrappedLines} estimated wrapped lines (${transcribedLines.length} blocks)`,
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
          page: page.page,
          message: `Page ${page.page} ink estimate ~${estimatedCharsFromInk} chars vs ${transcribedCharCount} transcribed chars`,
        });
      }
    }

    let rawOcrEditDistanceRatio: number | undefined;
    if (page.rawOcrDraft && page.rawOcrDraft.trim()) {
      rawOcrEditDistanceRatio = normalizedEditDistanceRatio(
        page.rawOcrDraft,
        fullText,
      );
      ocrDiffEntries.push({ page: page.page, ratio: rawOcrEditDistanceRatio });
      if (rawOcrEditDistanceRatio > 0.45) {
        warnings.push({
          code: "PDF_QA_OCR_DIFF_HIGH",
          severity: "warning",
          page: page.page,
          message: `Page ${page.page} edit distance vs embedded OCR draft is ${(rawOcrEditDistanceRatio * 100).toFixed(1)}% (summarized in ocrDiffSummary)`,
        });
      }
    }

    for (const numIssue of detectNumericSignAnomalies(
      fullText,
      page.rawOcrDraft,
      rawOcrEditDistanceRatio,
    )) {
      warnings.push({
        code: "PDF_QA_NUMERIC_SIGN_ANOMALY",
        severity: "warning",
        page: page.page,
        message: `Page ${page.page}: ${numIssue}`,
      });
    }

    const unresolvedCount = page.transcription?.unresolved.length ?? 0;
    if (unresolvedCount > 0) {
      errors.push({
        code: "PDF_UNRESOLVED_ITEMS",
        severity: "error",
        page: page.page,
        message: `Page ${page.page} has ${unresolvedCount} unresolved transcription item(s)`,
      });
    }

    pageSignals.push({
      page: page.page,
      classification: page.classification,
      ocrTrust: page.ocrTrust,
      requiresVerification: pageRequiresOcrVerification(page),
      transcribedLineCount: transcribedLines.length,
      ...(estimatedWrappedLines !== undefined ? { estimatedWrappedLines } : {}),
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
    });
    globalErrors.push(...errors);
    globalWarnings.push(...warnings);
  }

  for (const d of [...fnDiagnostics, ...stitchDiagnostics, ...verDiagnostics]) {
    if (d.page !== undefined) continue;
    if (d.severity === "error") globalErrors.push(d);
    else globalWarnings.push(d);
  }

  const highDiffEntries = ocrDiffEntries
    .filter((entry) => entry.ratio > 0.45)
    .sort((a, b) => b.ratio - a.ratio || a.page - b.page);
  const ocrDiffSummary: PdfOcrDiffSummary = {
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

  return {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    operation: "pdf-check-spec",
    status: globalErrors.length === 0 ? "pass" : "fail",
    pageCount: targetPages.length,
    pages: pageSignals,
    ocrDiffSummary,
    priorityFindings: buildPriorityFindings(globalErrors, globalWarnings),
    errors: globalErrors,
    warnings: globalWarnings,
  };
}
