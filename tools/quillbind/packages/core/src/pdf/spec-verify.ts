import path from "node:path";
import { fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { readJson } from "../json.js";
import { assertNewOutputPath } from "../shard-common.js";
import {
  pageRequiresOcrVerification,
  pdfRenderManifestSchema,
  pdfVerificationFileSchema,
  type PdfBlock,
  type PdfDiagnostic,
  type PdfRenderManifest,
  type PdfSpec,
  type PdfSpecPage,
  type PdfTableCell,
  type PdfVerificationFile,
} from "../pdf-model.js";
import {
  checkFootnotePairing,
  collectListNoteRefs,
  collectNoteRefsInRuns,
  collectTableNoteRefs,
  countRunningEdgeCandidates,
  extractSimpleInlineText,
  registerPageFootnotes,
  shouldStripEdgeBlock,
  stitchAdjacentPagePair,
  validateTableSection,
  verifySingleSpecPage,
} from "./spec-verify-helpers.js";

export { computePageContentSha256 } from "./spec-verify-helpers.js";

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
              ? c.inlines.map(extractSimpleInlineText).join("")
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
      ? fn.inlines.map(extractSimpleInlineText).join("").trim()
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
    const expectedCols = validateTableSection(
      table.caption,
      sec,
      context,
      issues,
    );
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

export function collectNoteRefsInPage(page: PdfSpecPage): string[] {
  const ids: string[] = [];
  for (const b of page.blocks) {
    if (b.kind === "heading" || b.kind === "paragraph") {
      collectNoteRefsInRuns(b.inlines, ids);
    } else if (b.kind === "table") {
      collectTableNoteRefs(b, ids);
    } else if (b.kind === "list") {
      collectListNoteRefs(b, ids);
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
  const state = {
    seenPrimaryIds: new Map<string, number>(),
    allDefinedIds: new Set<string>(),
    prevPageHadFootnote: false,
  };
  const allRefPages = new Map<string, number>();

  for (const p of pages) {
    for (const refId of collectNoteRefsInPage(p)) {
      if (!allRefPages.has(refId)) allRefPages.set(refId, p.page);
    }
    state.prevPageHadFootnote = registerPageFootnotes(p, state, issues);
  }

  if (options.checkPairing !== false) {
    checkFootnotePairing(
      state.seenPrimaryIds,
      state.allDefinedIds,
      allRefPages,
      Boolean(options.allowUnmatchedGlobalIds),
      issues,
    );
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

  const verByPage = new Map(
    (options.verification?.pages ?? []).map((rec) => [rec.page, rec]),
  );
  const manifestByPage = new Map(
    (options.renderManifest?.pages ?? []).map((p) => [p.page, p]),
  );

  for (const page of spec.pages) {
    if (!pageRequiresOcrVerification(page)) continue;
    verifySingleSpecPage(
      page,
      verByPage.get(page.page) ?? page.verification,
      manifestByPage.get(page.page),
      issues,
    );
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
  const edgeCounts = countRunningEdgeCandidates(pages);
  const threshold = Math.max(3, Math.ceil(pages.length * 0.4));
  for (const p of pages) {
    if (
      p.blocks.length > 1 &&
      shouldStripEdgeBlock(p.blocks[0], edgeCounts, threshold)
    ) {
      p.blocks.shift();
    }
    if (
      p.blocks.length > 1 &&
      shouldStripEdgeBlock(p.blocks.at(-1), edgeCounts, threshold)
    ) {
      p.blocks.pop();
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
    if (next.page === cur.page + 1) {
      stitchAdjacentPagePair(cur, next);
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
