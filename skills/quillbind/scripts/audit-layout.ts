import { object, strings } from "./tag-vocabulary.ts";
import type { ImageLayoutRules } from "./rules.ts";
import {
  formatUnknownValue,
  readEvidenceJson,
  type AuditIssue,
} from "./audit-shared.ts";

const SHA256_RE = /^[a-f0-9]{64}$/u;
const QA_VERSION_FIELDS = [
  "toolVersion",
  "epubcheckVersion",
  "chromiumVersion",
] as const;
const VALID_IMAGE_LAYOUT_STATUSES = new Set(["pass", "fail", "not-run"]);

function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isValidMatchingSha(
  actual: string,
  expectedValues: Array<string | undefined>,
): boolean {
  if (!SHA256_RE.test(actual)) return false;
  return expectedValues.every((expected) => !expected || actual === expected);
}

async function resolveQaReuseReport(
  rawQaReuse: Record<string, unknown>,
  loadedImportRep: Record<string, unknown> | null,
  label: string,
): Promise<
  | { ok: true; report: Record<string, unknown> }
  | { ok: false; issues: AuditIssue[] }
> {
  if (typeof rawQaReuse.sourceReport !== "string") {
    if (!loadedImportRep) {
      return {
        ok: false,
        issues: [{ code: "QA_REUSE_REPORT_MISSING", item: label }],
      };
    }
    return { ok: true, report: loadedImportRep };
  }
  const loaded = await readEvidenceJson(rawQaReuse.sourceReport);
  if (!loaded.ok) {
    return {
      ok: false,
      issues: [
        {
          code: "QA_REUSE_REPORT_MISSING",
          item: label,
          path: rawQaReuse.sourceReport,
        },
      ],
    };
  }
  return { ok: true, report: loaded.value };
}

function auditQaReuseHashes(
  ev: Record<string, unknown>,
  report: Record<string, unknown>,
  rawQaReuse: Record<string, unknown>,
  expectedFinalSha: string | undefined,
  label: string,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
  const evSha = stringOrEmpty(ev.outputSha256);
  const repSha = stringOrEmpty(report.outputSha256);
  const claimSha = optionalString(rawQaReuse.outputSha256);
  if (!isValidMatchingSha(evSha, [repSha, expectedFinalSha, claimSha])) {
    issues.push({
      code: "QA_REUSE_HASH_MISMATCH",
      item: label,
      expected: expectedFinalSha ?? claimSha ?? repSha,
      actual: evSha,
    });
  }
  const scenHash = stringOrEmpty(ev.scenarioSetHash);
  const claimScen = optionalString(rawQaReuse.scenarioSetHash);
  if (!isValidMatchingSha(scenHash, [claimScen])) {
    issues.push({
      code: "QA_REUSE_CONFIG_MISMATCH",
      item: label,
      field: "scenarioSetHash",
    });
  }
  return issues;
}

function auditQaReuseVersions(
  ev: Record<string, unknown>,
  rawQaReuse: Record<string, unknown>,
  label: string,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
  for (const field of QA_VERSION_FIELDS) {
    const actual = stringOrEmpty(ev[field]).trim();
    const expected = optionalString(rawQaReuse[field])?.trim();
    if (!actual || (expected && actual !== expected)) {
      issues.push({
        code: "QA_REUSE_VERSION_MISMATCH",
        item: label,
        field,
        ...(expected ? { expected } : {}),
        actual,
      });
    }
  }
  return issues;
}

async function auditQaReuseReportFile(
  reportPath: unknown,
  expectedFinalSha: string | undefined,
  label: string,
): Promise<AuditIssue[]> {
  if (typeof reportPath !== "string" || !reportPath.trim()) {
    return [];
  }
  const qaLoaded = await readEvidenceJson(reportPath);
  const shaMismatch =
    Boolean(expectedFinalSha) &&
    qaLoaded.ok &&
    qaLoaded.value.artifactSha256 !== expectedFinalSha;
  if (!qaLoaded.ok || qaLoaded.value.status !== "pass" || shaMismatch) {
    return [
      {
        code: "QA_REUSE_HASH_MISMATCH",
        item: label,
        path: reportPath,
      },
    ];
  }
  return [];
}

export async function auditPdfQaReuse(
  rawQaReuse: unknown,
  loadedImportRep: Record<string, unknown> | null,
  expectedFinalSha: string | undefined,
  label: string,
): Promise<AuditIssue[]> {
  if (rawQaReuse === undefined) return [];
  if (!object(rawQaReuse)) {
    return [{ code: "QA_REUSE_INVALID", item: label }];
  }
  const resolved = await resolveQaReuseReport(
    rawQaReuse,
    loadedImportRep,
    label,
  );
  if (!resolved.ok) return resolved.issues;
  const ev = object(resolved.report.qaEvidence)
    ? resolved.report.qaEvidence
    : null;
  if (!ev) {
    return [{ code: "QA_REUSE_EVIDENCE_MISSING", item: label }];
  }
  const issues: AuditIssue[] = [];
  if (ev.qaMode !== "full" || ev.reusable !== true) {
    issues.push({
      code: "QA_REUSE_MODE_NOT_FULL",
      item: label,
      qaMode: ev.qaMode,
      reusable: ev.reusable,
    });
  }
  issues.push(
    ...auditQaReuseHashes(
      ev,
      resolved.report,
      rawQaReuse,
      expectedFinalSha,
      label,
    ),
    ...auditQaReuseVersions(ev, rawQaReuse, label),
    ...(await auditQaReuseReportFile(ev.reportPath, expectedFinalSha, label)),
  );
  return issues;
}

function checkNonNegativeInt(
  value: unknown,
  label: string,
  unresolvedCode: string,
  reportStatus: string,
  issues: AuditIssue[],
): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    issues.push({ code: "IMAGE_LAYOUT_CHECK_INVALID", item: label });
  } else if (reportStatus === "completed" && value > 0) {
    issues.push({ code: unresolvedCode, item: label, count: value });
  }
}

function auditImageLayoutHazards(
  hazards: unknown,
  reportStatus: string,
  label: string,
  imageLayoutRules: ImageLayoutRules,
): AuditIssue[] {
  if (hazards === undefined) return [];
  if (!strings(hazards)) {
    return [{ code: "IMAGE_LAYOUT_CHECK_INVALID", item: label }];
  }
  const issues: AuditIssue[] = [];
  for (const code of hazards) {
    if (!Object.hasOwn(imageLayoutRules.hazards, code)) {
      issues.push({
        code: "IMAGE_LAYOUT_CHECK_INVALID",
        item: label,
        hazard: code,
      });
    }
  }
  if (reportStatus === "completed" && hazards.length > 0) {
    issues.push({
      code: "IMAGE_LAYOUT_HAZARDS_UNRESOLVED",
      item: label,
      hazards,
    });
  }
  return issues;
}

export function auditItemImageLayoutEvidence(
  item: Record<string, unknown>,
  reportStatus: string,
  label: string,
  imageLayoutRules: ImageLayoutRules,
): AuditIssue[] {
  if (item.imageLayoutCheck === undefined) return [];
  if (!object(item.imageLayoutCheck)) {
    return [{ code: "IMAGE_LAYOUT_CHECK_INVALID", item: label }];
  }
  const checkObj = item.imageLayoutCheck;
  const issues: AuditIssue[] = [];
  if (
    typeof checkObj.status !== "string" ||
    !VALID_IMAGE_LAYOUT_STATUSES.has(checkObj.status)
  ) {
    issues.push({
      code: "IMAGE_LAYOUT_CHECK_INVALID",
      item: label,
      status: formatUnknownValue(checkObj.status),
    });
  }
  issues.push(
    ...auditImageLayoutHazards(
      checkObj.hazards,
      reportStatus,
      label,
      imageLayoutRules,
    ),
  );
  checkNonNegativeInt(
    checkObj.paginatedOverlaps,
    label,
    "IMAGE_LAYOUT_OVERLAP_UNRESOLVED",
    reportStatus,
    issues,
  );
  checkNonNegativeInt(
    checkObj.clippedImages,
    label,
    "IMAGE_LAYOUT_CLIP_UNRESOLVED",
    reportStatus,
    issues,
  );
  if (reportStatus === "completed" && checkObj.status === "fail") {
    issues.push({ code: "IMAGE_LAYOUT_CHECK_FAILED", item: label });
  }
  return issues;
}
