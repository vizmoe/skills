import { object, strings } from "./tag-vocabulary.ts";
import type { PdfRules } from "./rules.ts";
import {
  formatUnknownValue,
  readEvidenceJson,
  verifyDiskFileSha256,
  type AuditIssue,
} from "./audit-shared.ts";
import { auditPdfQaReuse } from "./audit-layout.ts";

function invalidPdfEvidence(
  item: string,
  role: string,
  filePath?: string,
): AuditIssue {
  return {
    code: "PDF_EVIDENCE_INVALID",
    item,
    role,
    ...(filePath ? { path: filePath } : {}),
  };
}

function auditFrontmatterSpineOrder(
  frontmatterSpine: unknown,
  pdfRules: PdfRules,
  label: string,
): AuditIssue[] {
  if (!Array.isArray(frontmatterSpine)) {
    return [{ code: "PDF_FRONTMATTER_INVALID", item: label }];
  }
  const orderByPath = new Map(
    pdfRules.frontmatter.map((entry) => [entry.path, entry.order]),
  );
  let lastOrder = 0;
  for (const item of frontmatterSpine) {
    if (typeof item !== "string" || !orderByPath.has(item)) {
      return [
        {
          code: "PDF_FRONTMATTER_ORDER_INVALID",
          item: label,
          path: formatUnknownValue(item),
        },
      ];
    }
    const order = orderByPath.get(item)!;
    if (order <= lastOrder) {
      return [
        {
          code: "PDF_FRONTMATTER_ORDER_INVALID",
          item: label,
          frontmatterSpine,
        },
      ];
    }
    lastOrder = order;
  }
  return [];
}

const SHA256_RE = /^[a-f0-9]{64}$/u;

function isValidSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isValidPdfVerificationEnvelope(v: Record<string, unknown>): boolean {
  return (
    v.kind === "quillbind-pdf-verification" &&
    typeof v.verifierId === "string" &&
    Boolean(v.verifierId.trim()) &&
    Array.isArray(v.pages)
  );
}

function auditPdfVerificationPage(
  rawPage: unknown,
  label: string,
  verifiedPages: Set<number>,
): AuditIssue[] {
  if (!object(rawPage) || typeof rawPage.page !== "number") {
    return [
      {
        code: "PDF_EVIDENCE_INVALID",
        item: label,
        role: "verificationReport.pages",
      },
    ];
  }
  const issues: AuditIssue[] = [];
  const pageNum = rawPage.page;
  const tBy = trimmedString(rawPage.transcribedBy);
  const vBy = trimmedString(rawPage.verifiedBy);
  if (!tBy || !vBy || tBy === vBy) {
    issues.push({
      code: "PDF_SELF_APPROVAL_FORBIDDEN",
      item: label,
      page: pageNum,
    });
  }
  if (
    !isValidSha256(rawPage.renderSha256) ||
    !isValidSha256(rawPage.contentSha256)
  ) {
    issues.push({
      code: "PDF_VERIFICATION_HASH_INVALID",
      item: label,
      page: pageNum,
    });
  }
  if (Array.isArray(rawPage.unresolved) && rawPage.unresolved.length > 0) {
    issues.push({
      code: "PDF_UNRESOLVED_ITEMS",
      item: label,
      page: pageNum,
      count: rawPage.unresolved.length,
    });
  }
  if (rawPage.status === "verified") {
    verifiedPages.add(pageNum);
  } else {
    issues.push({
      code: "PDF_PAGE_NOT_VERIFIED",
      item: label,
      page: pageNum,
      status: rawPage.status,
    });
  }
  return issues;
}

async function auditPdfVerificationEvidence(
  verPath: unknown,
  label: string,
  expectedSourceSha: string | undefined,
  requiredPages: number[],
  expectedFileSha: string | undefined,
  requireNonEmptyPages = false,
): Promise<AuditIssue[]> {
  if (typeof verPath !== "string" || !verPath.trim()) {
    if (requiredPages.length > 0) {
      return [
        {
          code: "PDF_VERIFICATION_REPORT_MISSING",
          item: label,
          requiredPages,
        },
      ];
    }
    return requireNonEmptyPages
      ? [{ code: "PDF_VERIFICATION_MISSING", item: label }]
      : [];
  }
  const loaded = await readEvidenceJson(verPath);
  if (!loaded.ok) {
    return [invalidPdfEvidence(label, "verificationReport", verPath)];
  }
  const issues: AuditIssue[] = [];
  if (expectedFileSha && loaded.sha256 !== expectedFileSha) {
    issues.push({
      code: "PDF_VERIFICATION_HASH_MISMATCH",
      item: label,
      path: verPath,
      expected: expectedFileSha,
      actual: loaded.sha256,
    });
  }
  const v = loaded.value;
  if (!isValidPdfVerificationEnvelope(v)) {
    return [
      ...issues,
      invalidPdfEvidence(label, "verificationReport", verPath),
    ];
  }
  if (expectedSourceSha && v.sourceSha256 !== expectedSourceSha) {
    issues.push({
      code: "PDF_VERIFICATION_SOURCE_MISMATCH",
      item: label,
      expected: expectedSourceSha,
      actual: v.sourceSha256,
    });
  }
  const verifiedPages = new Set<number>();
  for (const rawPage of v.pages as unknown[]) {
    issues.push(...auditPdfVerificationPage(rawPage, label, verifiedPages));
  }
  const missing = requiredPages.filter((p) => !verifiedPages.has(p));
  if (missing.length > 0) {
    issues.push({
      code: "PDF_VERIFICATION_INCOMPLETE",
      item: label,
      missingPages: missing,
    });
  } else if (requireNonEmptyPages && verifiedPages.size === 0) {
    issues.push({
      code: "PDF_VERIFICATION_INCOMPLETE",
      item: label,
      missingPages: [],
      reason: "verification report contains no verified pages",
    });
  }
  return issues;
}

function auditEnhanceOperations(
  operations: unknown,
  repPath: string,
  label: string,
  pdfRules: PdfRules,
): AuditIssue[] {
  if (!Array.isArray(operations)) {
    return [invalidPdfEvidence(label, "enhanceReports.operations", repPath)];
  }
  const issues: AuditIssue[] = [];
  for (const rawOp of operations) {
    if (typeof rawOp !== "string") {
      issues.push({
        code: "FORBIDDEN_IMAGE_OPERATION",
        item: label,
        operation: rawOp,
        path: repPath,
      });
      continue;
    }
    const opKey = rawOp.split(":")[0];
    if (!pdfRules.imageOperations[opKey]?.allowed) {
      issues.push({
        code: "FORBIDDEN_IMAGE_OPERATION",
        item: label,
        operation: rawOp,
        ruleKey: opKey,
        path: repPath,
      });
    }
  }
  return issues;
}

async function auditSingleEnhanceReport(
  repPath: string,
  label: string,
  pdfRules: PdfRules,
): Promise<AuditIssue[]> {
  const loaded = await readEvidenceJson(repPath);
  if (!loaded.ok) {
    return [invalidPdfEvidence(label, "enhanceReports", repPath)];
  }
  const rep = loaded.value;
  const issues: AuditIssue[] = [];
  if (
    rep.mode !== "non-destructive-restoration" ||
    rep.generativeRedraw !== false
  ) {
    issues.push({
      code: "GENERATIVE_REDRAW_FORBIDDEN",
      item: label,
      path: repPath,
    });
  }
  issues.push(
    ...auditEnhanceOperations(rep.operations, repPath, label, pdfRules),
  );
  const outObj = object(rep.output) ? rep.output : null;
  const [outCheck, cmpCheck] = await Promise.all([
    verifyDiskFileSha256(outObj?.path, outObj?.sha256),
    verifyDiskFileSha256(rep.comparisonImage, rep.comparisonImageSha256),
  ]);
  if (outCheck !== "ok") {
    issues.push({
      code: "ENHANCE_OUTPUT_HASH_MISMATCH",
      item: label,
      path: outObj?.path ?? repPath,
      reason: outCheck,
    });
  }
  if (cmpCheck !== "ok") {
    issues.push({
      code:
        cmpCheck === "missing"
          ? "ENHANCE_COMPARISON_MISSING"
          : "ENHANCE_COMPARISON_HASH_MISMATCH",
      item: label,
      path: rep.comparisonImage ?? repPath,
    });
  }
  return issues;
}

async function auditPdfEnhanceEvidence(
  enhancePaths: unknown,
  label: string,
  pdfRules: PdfRules,
): Promise<AuditIssue[]> {
  if (enhancePaths === undefined) return [];
  if (!strings(enhancePaths)) {
    return [
      { code: "PDF_EVIDENCE_INVALID", item: label, role: "enhanceReports" },
    ];
  }
  const issueGroups = await Promise.all(
    enhancePaths.map((repPath) =>
      auditSingleEnhanceReport(repPath, label, pdfRules),
    ),
  );
  return issueGroups.flat();
}

interface PdfReportHashCheck {
  role: string;
  label: string;
  sourceSha: unknown;
  outputPath: unknown;
  outputSha: unknown;
  expectedSourceSha: string | undefined;
  expectedFinalSha: string | undefined;
}

async function auditPdfReportHashes(
  hashCheck: PdfReportHashCheck,
): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];
  if (
    hashCheck.expectedSourceSha &&
    hashCheck.sourceSha !== hashCheck.expectedSourceSha
  ) {
    issues.push({
      code: "PDF_REPORT_SOURCE_MISMATCH",
      item: hashCheck.label,
      role: hashCheck.role,
    });
  }
  if (
    hashCheck.expectedFinalSha &&
    hashCheck.outputSha !== hashCheck.expectedFinalSha
  ) {
    issues.push({
      code: "PDF_REPORT_OUTPUT_MISMATCH",
      item: hashCheck.label,
      role: hashCheck.role,
    });
  }
  const outDisk = await verifyDiskFileSha256(
    hashCheck.outputPath,
    hashCheck.outputSha,
  );
  if (outDisk !== "ok") {
    issues.push({
      code: "PDF_REPORT_OUTPUT_MISMATCH",
      item: hashCheck.label,
      role: hashCheck.role,
      reason: outDisk,
    });
  }
  return issues;
}

function extractPdfVerificationMeta(rep: Record<string, unknown>): {
  pages: number[];
  fileSha: string | undefined;
} {
  const verObj = object(rep.verification) ? rep.verification : null;
  if (!verObj) {
    return { pages: [], fileSha: undefined };
  }
  const pages = Array.isArray(verObj.pagesRequiringVerification)
    ? verObj.pagesRequiringVerification.filter(
        (p): p is number => typeof p === "number",
      )
    : [];
  return {
    pages,
    fileSha: optionalString(verObj.verificationFileSha256),
  };
}

function auditFigureProvenance(raw: unknown, label: string): AuditIssue[] {
  if (!Array.isArray(raw)) return [];
  const issues: AuditIssue[] = [];
  for (const prov of raw) {
    if (object(prov) && prov.generativeRedraw !== false) {
      issues.push({ code: "GENERATIVE_REDRAW_FORBIDDEN", item: label });
    }
  }
  return issues;
}

function auditPdfImportStructure(
  rep: Record<string, unknown>,
  pdfRules: PdfRules,
  label: string,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
  const valObj = object(rep.validation) ? rep.validation : null;
  if (valObj?.status !== "pass") {
    issues.push({ code: "PDF_EPUB_VALIDATION_FAILED", item: label });
  }
  issues.push(
    ...auditFrontmatterSpineOrder(rep.frontmatterSpine, pdfRules, label),
  );
  const tocHrefs = Array.isArray(rep.tocHrefs) ? rep.tocHrefs : [];
  const hasColophonInToc = tocHrefs.some(
    (href) => typeof href === "string" && href.includes("colophon.xhtml"),
  );
  if (rep.colophonExcludedFromToc !== true || hasColophonInToc) {
    issues.push({ code: "COLOPHON_IN_TOC", item: label });
  }
  issues.push(...auditFigureProvenance(rep.figureProvenance, label));
  return issues;
}

async function auditPdfImportReport(
  reportPath: string,
  expectedSourceSha: string | undefined,
  expectedFinalSha: string | undefined,
  pdfRules: PdfRules,
  label: string,
): Promise<{
  issues: AuditIssue[];
  loadedImportRep: Record<string, unknown> | null;
  requiredPages: number[];
  verificationFileSha: string | undefined;
}> {
  const loaded = await readEvidenceJson(reportPath);
  if (!loaded.ok) {
    return {
      issues: [invalidPdfEvidence(label, "pdfImportReport", reportPath)],
      loadedImportRep: null,
      requiredPages: [],
      verificationFileSha: undefined,
    };
  }
  const rep = loaded.value;
  const issues: AuditIssue[] = [];
  if (rep.operation !== "pdf-to-epub" || rep.status !== "pass") {
    issues.push(invalidPdfEvidence(label, "pdfImportReport", reportPath));
  }
  if (
    object(rep.qaEvidence) &&
    typeof rep.qaEvidence.outputSha256 === "string" &&
    typeof rep.outputSha256 === "string" &&
    rep.qaEvidence.outputSha256 !== rep.outputSha256
  ) {
    issues.push({
      code: "QA_REUSE_HASH_MISMATCH",
      item: label,
      expected: rep.outputSha256,
      actual: rep.qaEvidence.outputSha256,
    });
  }
  issues.push(
    ...(await auditPdfReportHashes({
      role: "pdfImportReport",
      label,
      sourceSha: rep.sourceSha256,
      outputPath: rep.output,
      outputSha: rep.outputSha256,
      expectedSourceSha,
      expectedFinalSha,
    })),
    ...auditPdfImportStructure(rep, pdfRules, label),
  );
  const verMeta = extractPdfVerificationMeta(rep);
  return {
    issues,
    loadedImportRep: rep,
    requiredPages: verMeta.pages,
    verificationFileSha: verMeta.fileSha,
  };
}

async function auditPdfRepairReport(
  reportPath: string,
  expectedSourceSha: string | undefined,
  expectedFinalSha: string | undefined,
  label: string,
): Promise<{
  issues: AuditIssue[];
  requiredPages: number[];
  verificationFileSha: string | undefined;
}> {
  const loaded = await readEvidenceJson(reportPath);
  if (!loaded.ok) {
    return {
      issues: [invalidPdfEvidence(label, "pdfRepairReport", reportPath)],
      requiredPages: [],
      verificationFileSha: undefined,
    };
  }
  const rep = loaded.value;
  const issues: AuditIssue[] = [];
  if (rep.operation !== "pdf-repair-ocr" || rep.status !== "pass") {
    issues.push(invalidPdfEvidence(label, "pdfRepairReport", reportPath));
  }
  const repSrc = object(rep.source) ? rep.source : null;
  const repOut = object(rep.output) ? rep.output : null;
  issues.push(
    ...(await auditPdfReportHashes({
      role: "pdfRepairReport",
      label,
      sourceSha: repSrc?.sha256,
      outputPath: repOut?.path,
      outputSha: repOut?.sha256,
      expectedSourceSha,
      expectedFinalSha,
    })),
  );
  if (rep.incrementalUpdate !== true) {
    issues.push({ code: "PDF_REPAIR_NOT_INCREMENTAL", item: label });
  }
  if (rep.ocrLayerVerified !== true) {
    issues.push({ code: "PDF_OCR_LAYER_UNVERIFIED", item: label });
  }
  const imgs = object(rep.preservedImageStreams)
    ? rep.preservedImageStreams
    : null;
  if (imgs?.verifiedBitIdentical !== true) {
    issues.push({ code: "PDF_IMAGE_STREAM_MUTATED", item: label });
  }
  const verMeta = extractPdfVerificationMeta(rep);
  return {
    issues,
    requiredPages: verMeta.pages,
    verificationFileSha: verMeta.fileSha,
  };
}

function auditMissingPdfEvidenceReports(
  item: Record<string, unknown>,
  label: string,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
  if (
    item.pdfConversion !== undefined &&
    typeof item.pdfImportReport !== "string"
  ) {
    issues.push({
      code: "PDF_EVIDENCE_REPORT_MISSING",
      item: label,
      role: "pdfImportReport",
    });
  }
  if (
    item.pdfRepair !== undefined &&
    typeof item.pdfRepairReport !== "string"
  ) {
    issues.push({
      code: "PDF_EVIDENCE_REPORT_MISSING",
      item: label,
      role: "pdfRepairReport",
    });
  }
  return issues;
}

const ALLOWED_PDF_ROUTES = new Set(["born-digital", "scanned-visual"]);
const RAW_OCR_ENGINE_RE =
  /apple[\s_-]*vision|tesseract|paddle[\s_-]*ocr|raw[\s_-]*ocr/iu;

function auditPdfRouteAndRawOcr(
  item: Record<string, unknown>,
  loadedImportRep: Record<string, unknown> | null,
  label: string,
): { issues: AuditIssue[]; requiresVisualVerification: boolean } {
  const issues: AuditIssue[] = [];
  const itemRoute = optionalString(item.pdfRoute);
  const repRoute = optionalString(loadedImportRep?.pdfRoute);
  const convObj = object(item.pdfConversion) ? item.pdfConversion : null;
  const convRoute = optionalString(convObj?.route);

  const isRawOcrFlag =
    itemRoute === "raw-ocr" ||
    repRoute === "raw-ocr" ||
    convRoute === "raw-ocr" ||
    item.ocrAssembly === "raw-local" ||
    convObj?.rawOcr === true ||
    loadedImportRep?.rawOcr === true ||
    RAW_OCR_ENGINE_RE.test(optionalString(convObj?.ocrEngine) ?? "") ||
    RAW_OCR_ENGINE_RE.test(optionalString(loadedImportRep?.ocrEngine) ?? "");

  if (isRawOcrFlag) {
    issues.push({
      code: "PDF_RAW_OCR_UNVERIFIED",
      item: label,
      reason:
        "Raw local OCR assembly (Apple Vision / Tesseract / PaddleOCR / ad-hoc OCR scripts) is strictly forbidden.",
    });
  }

  if (
    itemRoute !== undefined &&
    itemRoute !== "raw-ocr" &&
    !ALLOWED_PDF_ROUTES.has(itemRoute)
  ) {
    issues.push({
      code: "PDF_ROUTE_INVALID",
      item: label,
      pdfRoute: itemRoute,
    });
  }

  const repClass = optionalString(loadedImportRep?.classification);
  const requiresVisualVerification =
    itemRoute === "scanned-visual" ||
    repRoute === "scanned-visual" ||
    item.hasTextLayer === false ||
    item.textLayer === false ||
    item.sourceHasTextLayer === false ||
    loadedImportRep?.hasTextLayer === false ||
    repClass === "scanned" ||
    repClass === "hybrid";

  return { issues, requiresVisualVerification };
}

function resolvePdfVerificationPath(
  item: Record<string, unknown>,
  label: string,
): { path: unknown; issues: AuditIssue[] } {
  const hasVerReport = item.verificationReport !== undefined;
  const hasPdfVer = item.pdfVerification !== undefined;
  if (
    hasVerReport &&
    hasPdfVer &&
    item.verificationReport !== item.pdfVerification
  ) {
    return {
      path: item.pdfVerification,
      issues: [
        {
          code: "PDF_EVIDENCE_INVALID",
          item: label,
          role: "pdfVerification",
        },
      ],
    };
  }
  return {
    path: hasPdfVer ? item.pdfVerification : item.verificationReport,
    issues: [],
  };
}

export async function auditItemPdfEvidence(
  item: Record<string, unknown>,
  sourceObj: Record<string, unknown>,
  label: string,
  pdfRules: PdfRules,
): Promise<AuditIssue[]> {
  const expectedSourceSha = optionalString(sourceObj.sha256);
  const finalObj = object(item.final) ? item.final : null;
  const expectedFinalSha = optionalString(finalObj?.sha256);
  const issues = auditMissingPdfEvidenceReports(item, label);

  let requiredVerificationPages: number[] = [];
  let expectedVerificationFileSha: string | undefined;
  let loadedImportRep: Record<string, unknown> | null = null;

  if (typeof item.pdfImportReport === "string") {
    const importRes = await auditPdfImportReport(
      item.pdfImportReport,
      expectedSourceSha,
      expectedFinalSha,
      pdfRules,
      label,
    );
    issues.push(...importRes.issues);
    loadedImportRep = importRes.loadedImportRep;
    requiredVerificationPages = [...new Set(importRes.requiredPages)];
    expectedVerificationFileSha = importRes.verificationFileSha;
  }

  if (typeof item.pdfRepairReport === "string") {
    const repairRes = await auditPdfRepairReport(
      item.pdfRepairReport,
      expectedSourceSha,
      expectedFinalSha,
      label,
    );
    issues.push(...repairRes.issues);
    requiredVerificationPages = [
      ...new Set([...requiredVerificationPages, ...repairRes.requiredPages]),
    ];
    if (
      !expectedVerificationFileSha &&
      repairRes.verificationFileSha !== undefined
    ) {
      expectedVerificationFileSha = repairRes.verificationFileSha;
    }
  }

  const routeCheck = auditPdfRouteAndRawOcr(item, loadedImportRep, label);
  issues.push(...routeCheck.issues);

  const verRef = resolvePdfVerificationPath(item, label);
  issues.push(...verRef.issues);

  if (
    verRef.path !== undefined ||
    requiredVerificationPages.length > 0 ||
    routeCheck.requiresVisualVerification
  ) {
    issues.push(
      ...(await auditPdfVerificationEvidence(
        verRef.path,
        label,
        expectedSourceSha,
        requiredVerificationPages,
        expectedVerificationFileSha,
        routeCheck.requiresVisualVerification,
      )),
    );
  }
  issues.push(
    ...(await auditPdfEnhanceEvidence(item.enhanceReports, label, pdfRules)),
    ...(await auditPdfQaReuse(
      item.qaReuse,
      loadedImportRep,
      expectedFinalSha,
      label,
    )),
  );
  return issues;
}
