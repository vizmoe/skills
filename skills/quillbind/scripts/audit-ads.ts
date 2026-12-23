import { object, strings } from "./tag-vocabulary.ts";
import { formatUnknownValue, type AuditIssue } from "./audit-shared.ts";

const VALID_AD_SCREENING_STATUSES = new Set(["pass", "fail"]);

function checkNonNegativeIntField(
  obj: Record<string, unknown>,
  field: string,
  unresolvedCode: string,
  reportStatus: string,
  label: string,
  issues: AuditIssue[],
): void {
  const value = obj[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    issues.push({
      code: "AD_SCREENING_INVALID",
      item: label,
      field,
      value: formatUnknownValue(value),
    });
  } else if (reportStatus === "completed" && value > 0) {
    issues.push({ code: unresolvedCode, item: label, count: value });
  }
}

export function auditItemAdScreening(
  item: Record<string, unknown>,
  reportStatus: string,
  label: string,
): AuditIssue[] {
  if (item.adScreening === undefined) return [];
  if (!object(item.adScreening)) {
    return [{ code: "AD_SCREENING_INVALID", item: label }];
  }
  const adObj = item.adScreening;
  const issues: AuditIssue[] = [];

  if (
    typeof adObj.status !== "string" ||
    !VALID_AD_SCREENING_STATUSES.has(adObj.status)
  ) {
    issues.push({
      code: "AD_SCREENING_INVALID",
      item: label,
      status: formatUnknownValue(adObj.status),
    });
  }

  for (const boolField of ["checkedTextFields", "checkedImages"] as const) {
    if (typeof adObj[boolField] !== "boolean") {
      issues.push({
        code: "AD_SCREENING_INVALID",
        item: label,
        field: boolField,
        value: formatUnknownValue(adObj[boolField]),
      });
    } else if (reportStatus === "completed" && adObj[boolField] !== true) {
      issues.push({
        code: "AD_SCREENING_INVALID",
        item: label,
        field: boolField,
        value: String(adObj[boolField]),
      });
    }
  }

  checkNonNegativeIntField(
    adObj,
    "unresolvedTextAds",
    "AD_UNRESOLVED_TEXT",
    reportStatus,
    label,
    issues,
  );
  checkNonNegativeIntField(
    adObj,
    "unresolvedImageAds",
    "AD_UNRESOLVED_IMAGE",
    reportStatus,
    label,
    issues,
  );
  checkNonNegativeIntField(
    adObj,
    "unresolvedMetadataPollution",
    "AD_UNRESOLVED_METADATA",
    reportStatus,
    label,
    issues,
  );

  if (adObj.removedItems !== undefined && !strings(adObj.removedItems)) {
    issues.push({
      code: "AD_SCREENING_INVALID",
      item: label,
      field: "removedItems",
    });
  }
  if (
    adObj.contactSheet !== undefined &&
    typeof adObj.contactSheet !== "string"
  ) {
    issues.push({
      code: "AD_SCREENING_INVALID",
      item: label,
      field: "contactSheet",
    });
  }

  if (reportStatus === "completed" && adObj.status !== "pass") {
    issues.push({
      code: "AD_SCREENING_INVALID",
      item: label,
      status: formatUnknownValue(adObj.status),
    });
  }

  return issues;
}
