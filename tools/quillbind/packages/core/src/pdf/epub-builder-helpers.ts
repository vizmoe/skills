import path from "node:path";
import sharp from "sharp";
import { runAce } from "../ace.js";
import type { inspectBytes } from "../epub.js";
import { fail } from "../errors.js";
import { readSourceFile } from "../files.js";
import { readJson } from "../json.js";
import {
  pageRequiresOcrVerification,
  pdfSpecSchema,
  type PdfQaEvidence,
  type PdfSpec,
  type PdfVerificationFile,
} from "../pdf-model.js";
import { runInspectedQa, type QaReport } from "../qa.js";
import { computeQaScenarioSetHash } from "../qa-plan.js";
import { VERSION } from "../runtime.js";
import { checkEpubConformance, compatibilityLint } from "../validate.js";
import { mediaTypeForExt, type EpubManifestItem } from "./epub-render.js";

const FRONTMATTER_SPINE_PATHS = new Set([
  "EPUB/cover.xhtml",
  "EPUB/titlepage.xhtml",
  "EPUB/colophon.xhtml",
  "EPUB/toc.xhtml",
]);

function ensureCoverImageProperty(
  manifestItems: EpubManifestItem[],
  imageId: string,
): void {
  const mItem = manifestItems.find((m) => m.id === imageId);
  if (mItem && !mItem.properties?.includes("cover-image")) {
    mItem.properties = [...(mItem.properties ?? []), "cover-image"];
  }
}

async function resolveAndValidateImageMeta(
  resolved: string,
  bytes: Buffer,
): Promise<{ ext: string; mediaType: string }> {
  let ext = path.extname(resolved).toLowerCase();
  if (!ext) {
    const meta = await sharp(bytes).metadata();
    ext = meta.format === "jpeg" ? ".jpg" : `.${meta.format ?? "png"}`;
  }
  const mediaType = mediaTypeForExt(ext);
  if (mediaType !== "image/svg+xml") {
    const meta = await sharp(bytes).metadata();
    if (!meta.width || !meta.height) {
      fail("IMAGE_INVALID", `Corrupt image asset: ${resolved}`);
    }
  }
  return { ext, mediaType };
}

export async function registerEpubImage(args: {
  srcPath: string;
  isCover: boolean;
  specBaseDir: string;
  imageMap: Map<string, { id: string; href: string; mediaType: string }>;
  manifestItems: EpubManifestItem[];
  set: (p: string, v: string | Uint8Array) => void;
}): Promise<{ id: string; href: string; mediaType: string }> {
  const { srcPath, isCover, specBaseDir, imageMap, manifestItems, set } = args;
  const resolved = path.resolve(specBaseDir, srcPath);
  const existing = imageMap.get(resolved);
  if (existing) {
    if (isCover) ensureCoverImageProperty(manifestItems, existing.id);
    return existing;
  }
  const bytes = await readSourceFile(resolved);
  const { ext, mediaType } = await resolveAndValidateImageMeta(resolved, bytes);
  const idx = imageMap.size + 1;
  const id = isCover ? "cover-image" : `img-${String(idx).padStart(3, "0")}`;
  const relHref = `images/${id}${ext === ".jpeg" ? ".jpg" : ext}`;
  const fullHref = `EPUB/${relHref}`;
  set(fullHref, bytes);
  manifestItems.push({
    id,
    href: relHref,
    mediaType,
    ...(isCover ? { properties: ["cover-image"] } : {}),
  });
  const rec = { id, href: fullHref, mediaType };
  imageMap.set(resolved, rec);
  return rec;
}

export async function loadAndValidatePdfSpecInput(
  specFileOrObject: string | PdfSpec,
): Promise<{ spec: PdfSpec; specBaseDir: string }> {
  const isFilePath = typeof specFileOrObject === "string";
  const resolvedSpec = isFilePath
    ? path.resolve(specFileOrObject)
    : path.resolve(specFileOrObject.source.path);
  const specBaseDir = path.dirname(resolvedSpec);
  const raw = isFilePath
    ? await readJson<unknown>(resolvedSpec)
    : specFileOrObject;
  const parsed = pdfSpecSchema.safeParse(raw);
  if (!parsed.success) fail("PDF_SPEC_INVALID", parsed.error.message);
  return { spec: parsed.data, specBaseDir };
}

export function buildVerificationEvidence(
  spec: PdfSpec,
  verification: PdfVerificationFile | undefined,
  verificationFileSha256: string | undefined,
) {
  const pagesRequiringVerification = spec.pages
    .filter((p) => pageRequiresOcrVerification(p))
    .map((p) => p.page);
  return {
    pagesRequiringVerification,
    ...(verification
      ? {
          verifierId: verification.verifierId,
          verifiedAt: verification.verifiedAt,
        }
      : {}),
    ...(verificationFileSha256 ? { verificationFileSha256 } : {}),
  };
}

export function extractFrontmatterSpine(spinePaths: string[]): string[] {
  return spinePaths.filter((p) => FRONTMATTER_SPINE_PATHS.has(p));
}

type QaEvidenceSource = Pick<QaReport, "status" | "environment" | "coverage">;

export function resolveQaMode(
  qaReport: QaEvidenceSource | undefined,
): PdfQaEvidence["qaMode"] {
  if (!qaReport) return "not-run";
  return qaReport.coverage.strategy === "full" ? "full" : "stratified";
}

export function resolveChromiumVersion(
  qaReport: QaEvidenceSource | undefined,
): string | null {
  const browser = qaReport?.environment.browser;
  return typeof browser === "string" && browser.trim() ? browser : null;
}

export function buildPdfQaEvidence(args: {
  outputSha256: string;
  qaReport?: QaEvidenceSource;
  epubcheckVersion: string;
  validationPassed: boolean;
  reportPath?: string;
}): PdfQaEvidence {
  const {
    outputSha256,
    qaReport,
    epubcheckVersion,
    validationPassed,
    reportPath,
  } = args;
  const qaMode = resolveQaMode(qaReport);
  return {
    outputSha256,
    qaMode,
    toolVersion: VERSION,
    epubcheckVersion,
    chromiumVersion: resolveChromiumVersion(qaReport),
    scenarioSetHash:
      qaReport && qaMode === "full"
        ? computeQaScenarioSetHash(qaReport.coverage)
        : null,
    reusable:
      qaMode === "full" && qaReport?.status === "pass" && validationPassed,
    ...(reportPath ? { reportPath } : {}),
  };
}

type CandidateQaOutcome =
  { ok: true; report: QaReport } | { ok: false; reason: string };

async function runCandidateQa(args: {
  candidate: string;
  inspected: ReturnType<typeof inspectBytes>;
  qaReportsDir: string;
  release: boolean;
  signal?: AbortSignal;
}): Promise<CandidateQaOutcome> {
  const { candidate, inspected, qaReportsDir, release, signal } = args;
  if (release) {
    const report = await runInspectedQa(candidate, inspected, {
      reports: qaReportsDir,
      signal,
    });
    return { ok: true, report };
  }
  try {
    const report = await runInspectedQa(candidate, inspected, {
      coverage: "stratified",
      screenshots: "failures-only",
      preserveSourceStyles: true,
      reports: qaReportsDir,
      signal,
    });
    return { ok: true, report };
  } catch (err) {
    if ((err as { code?: string }).code === "ENVIRONMENT_ERROR") {
      return { ok: false, reason: (err as Error).message };
    }
    throw err;
  }
}

async function evaluateDirectQaOutcome(args: {
  qaOutcome: CandidateQaOutcome;
  inspected: ReturnType<typeof inspectBytes>;
  qaReportsDir: string;
  release: boolean;
}): Promise<{
  qaStatus: { status: string; browser?: string; reason?: string };
  qaReport?: QaReport;
  qaReportPath?: string;
  platformLint?: unknown;
}> {
  const { qaOutcome, inspected, qaReportsDir, release } = args;
  if (release) {
    const qaReport = (qaOutcome as { ok: true; report: QaReport }).report;
    if (qaReport.status !== "pass") {
      fail("PDF_EPUB_QA", "Generated EPUB failed full browser QA", qaReport);
    }
    const platformLint = {
      appleBooks: await compatibilityLint(inspected, "apple-books"),
      kindle: await compatibilityLint(inspected, "kindle"),
    };
    return {
      qaStatus: { status: "not-run" },
      qaReport,
      qaReportPath: path.join(qaReportsDir, "report.json"),
      platformLint,
    };
  }
  if (!qaOutcome.ok) {
    return { qaStatus: { status: "not-run", reason: qaOutcome.reason } };
  }
  const qaReport = qaOutcome.report;
  if (qaReport.status !== "pass") {
    fail(
      "PDF_EPUB_QA",
      "Generated EPUB failed browser QA verification",
      qaReport.diagnostics,
    );
  }
  return {
    qaStatus: {
      status: qaReport.status,
      browser:
        typeof qaReport.environment.browser === "string"
          ? qaReport.environment.browser
          : undefined,
    },
    qaReport,
    qaReportPath: path.join(qaReportsDir, "report.json"),
  };
}

export async function runDirectValidationAndQa(args: {
  candidate: string;
  inspected: ReturnType<typeof inspectBytes>;
  reports: string;
  release: boolean;
  signal?: AbortSignal;
}) {
  const { candidate, inspected, reports, release, signal } = args;
  const qaReportsDir = path.join(reports, "qa");
  const [validation, ace, qaOutcome] = await Promise.all([
    checkEpubConformance(candidate, { reports, signal }),
    release ? runAce(candidate, reports, signal) : Promise.resolve(undefined),
    runCandidateQa({ candidate, inspected, qaReportsDir, release, signal }),
  ]);
  if (validation.status !== "pass") {
    fail(
      "PDF_EPUB_VALIDATION",
      "Generated EPUB failed EPUBCheck 3.4 conformance",
      validation,
    );
  }
  if (ace && ace.status !== "pass") {
    fail(
      "PDF_EPUB_ACCESSIBILITY",
      "Generated EPUB failed Ace accessibility checks",
      ace,
    );
  }
  const evaluated = await evaluateDirectQaOutcome({
    qaOutcome,
    inspected,
    qaReportsDir,
    release,
  });
  return { validation, ace, ...evaluated };
}
