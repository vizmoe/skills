import { object, strings } from "./tag-vocabulary.ts";
import type { ImageLayoutRules } from "./skill-rules.ts";
import {
  formatUnknownValue,
  readEvidenceJson,
  type AuditIssue,
} from "./audit-shared.ts";

const SHA256_RE = /^[a-f0-9]{64}$/u;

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
  let report: Record<string, unknown> | null = loadedImportRep;
  if (typeof rawQaReuse.sourceReport === "string") {
    const loaded = await readEvidenceJson(rawQaReuse.sourceReport);
    if (!loaded.ok) {
      return [
        {
          code: "QA_REUSE_REPORT_MISSING",
          item: label,
          path: rawQaReuse.sourceReport,
        },
      ];
    }
    report = loaded.value;
  }
  if (!report) {
    return [{ code: "QA_REUSE_REPORT_MISSING", item: label }];
  }
  const ev = object(report.qaEvidence) ? report.qaEvidence : null;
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
  const evSha = typeof ev.outputSha256 === "string" ? ev.outputSha256 : "";
  const repSha =
    typeof report.outputSha256 === "string" ? report.outputSha256 : "";
  const claimSha =
    typeof rawQaReuse.outputSha256 === "string"
      ? rawQaReuse.outputSha256
      : undefined;
  if (
    !SHA256_RE.test(evSha) ||
    (repSha && evSha !== repSha) ||
    (expectedFinalSha && evSha !== expectedFinalSha) ||
    (claimSha && evSha !== claimSha)
  ) {
    issues.push({
      code: "QA_REUSE_HASH_MISMATCH",
      item: label,
      expected: expectedFinalSha ?? claimSha ?? repSha,
      actual: evSha,
    });
  }
  const scenHash =
    typeof ev.scenarioSetHash === "string" ? ev.scenarioSetHash : "";
  const claimScen =
    typeof rawQaReuse.scenarioSetHash === "string"
      ? rawQaReuse.scenarioSetHash
      : undefined;
  if (!SHA256_RE.test(scenHash) || (claimScen && scenHash !== claimScen)) {
    issues.push({
      code: "QA_REUSE_CONFIG_MISMATCH",
      item: label,
      field: "scenarioSetHash",
    });
  }
  for (const field of [
    "toolVersion",
    "epubcheckVersion",
    "chromiumVersion",
  ] as const) {
    const actual = typeof ev[field] === "string" ? ev[field].trim() : "";
    const expected =
      typeof rawQaReuse[field] === "string"
        ? rawQaReuse[field].trim()
        : undefined;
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
  if (typeof ev.reportPath === "string" && ev.reportPath.trim()) {
    const qaLoaded = await readEvidenceJson(ev.reportPath);
    if (
      !qaLoaded.ok ||
      qaLoaded.value.status !== "pass" ||
      (expectedFinalSha && qaLoaded.value.artifactSha256 !== expectedFinalSha)
    ) {
      issues.push({
        code: "QA_REUSE_HASH_MISMATCH",
        item: label,
        path: ev.reportPath,
      });
    }
  }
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
    checkObj.status !== "pass" &&
    checkObj.status !== "fail" &&
    checkObj.status !== "not-run"
  ) {
    issues.push({
      code: "IMAGE_LAYOUT_CHECK_INVALID",
      item: label,
      status: formatUnknownValue(checkObj.status),
    });
  }
  if (checkObj.hazards !== undefined) {
    if (!strings(checkObj.hazards)) {
      issues.push({ code: "IMAGE_LAYOUT_CHECK_INVALID", item: label });
    } else {
      for (const code of checkObj.hazards) {
        if (!Object.hasOwn(imageLayoutRules.hazards, code)) {
          issues.push({
            code: "IMAGE_LAYOUT_CHECK_INVALID",
            item: label,
            hazard: code,
          });
        }
      }
      if (reportStatus === "completed" && checkObj.hazards.length > 0) {
        issues.push({
          code: "IMAGE_LAYOUT_HAZARDS_UNRESOLVED",
          item: label,
          hazards: checkObj.hazards,
        });
      }
    }
  }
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
