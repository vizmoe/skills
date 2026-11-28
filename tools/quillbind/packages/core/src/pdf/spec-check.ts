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
  type PdfPageQaSignal,
  type PdfRenderManifest,
  type PdfSpec,
  type PdfVerificationFile,
} from "../pdf-model.js";
import { detectLineGeometryFromImage } from "./render-tiles.js";
import {
  collectPageTranscribedLines,
  validateSpecFootnotes,
  validateTableGrid,
  verifyPdfSpecPages,
} from "./spec-verify.js";

// High-frequency unambiguous Simplified-only vs Traditional-only characters for mixing alerts.
const SIMPLIFIED_MARKERS =
  /[这国为说时会发后里书学经过对还进来们无与体点东风见开马门长车]/gu;
const TRADITIONAL_MARKERS =
  /[這國為說時會發後裡書學經過對還進來們無與體點東風見開馬門長車]/gu;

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
  return Math.round((prev[s2.length] / maxLen) * 10000) / 10000;
}

function detectCharsetAnomalies(text: string): string[] {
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

/**
 * Compute cheap deterministic per-page QA signals (projection line count, ink-area char estimate,
 * edit distance vs hidden OCR draft, charset/script anomalies, table grid validity, footnote pairing,
 * and verification record checks) to focus verifier review.
 */
export async function checkPdfSpec(
  specInput: string | PdfSpec,
  options: {
    renderManifest?: string | PdfRenderManifest;
    verification?: string | PdfVerificationFile;
  } = {},
): Promise<PdfCheckReport> {
  const rawSpec =
    typeof specInput === "string"
      ? await readJson<unknown>(path.resolve(specInput))
      : specInput;
  const spec = pdfSpecSchema.parse(rawSpec);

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
  const verDiagnostics = verification
    ? verifyPdfSpecPages(spec, { verification, renderManifest: manifest })
    : [];

  const pageSignals: PdfPageQaSignal[] = [];

  for (const page of spec.pages) {
    const errors: PdfDiagnostic[] = [];
    const warnings: PdfDiagnostic[] = [];

    for (const d of [...fnDiagnostics, ...verDiagnostics]) {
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

    const renderPath = manifestByPage.get(page.page)?.path ?? page.render?.path;
    let projectionLineCount: number | undefined;
    let estimatedCharsFromInk: number | undefined;
    if (renderPath && (await exists(renderPath))) {
      const proj = await detectLineGeometryFromImage(
        renderPath,
        page.widthPt,
        page.heightPt,
      );
      projectionLineCount = proj.geometry.length;
      estimatedCharsFromInk = proj.estimatedChars;
      if (
        projectionLineCount >= 4 &&
        transcribedLines.length > 0 &&
        Math.abs(projectionLineCount - transcribedLines.length) /
          projectionLineCount >
          0.45
      ) {
        warnings.push({
          code: "PDF_QA_LINE_COUNT_DRIFT",
          severity: "warning",
          page: page.page,
          message: `Page ${page.page} projection detected ${projectionLineCount} lines vs ${transcribedLines.length} transcribed blocks/lines`,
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
      if (rawOcrEditDistanceRatio > 0.45) {
        warnings.push({
          code: "PDF_QA_OCR_DIFF_HIGH",
          severity: "warning",
          page: page.page,
          message: `Page ${page.page} edit distance vs embedded OCR draft is ${(rawOcrEditDistanceRatio * 100).toFixed(1)}% (review for omission or rewrite)`,
        });
      }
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

  for (const d of [...fnDiagnostics, ...verDiagnostics]) {
    if (d.page !== undefined) continue;
    if (d.severity === "error") globalErrors.push(d);
    else globalWarnings.push(d);
  }

  return {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    operation: "pdf-check-spec",
    status: globalErrors.length === 0 ? "pass" : "fail",
    pageCount: spec.pages.length,
    pages: pageSignals,
    errors: globalErrors,
    warnings: globalWarnings,
  };
}
