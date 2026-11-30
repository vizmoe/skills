import { object, strings } from "./tag-vocabulary.ts";
import type { ImageLayoutRules } from "./skill-rules.ts";
import { formatUnknownValue, type AuditIssue } from "./audit-shared.ts";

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
