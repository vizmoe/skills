import { object, strings } from "./tag-vocabulary.ts";
import type { OrganizationRules } from "./rules.ts";
import { formatUnknownValue, type AuditIssue } from "./audit-shared.ts";

const SPLITTABLE_BOOK_FORMATS = new Set(["epub", "mobi", "azw3"]);

export function auditReportOrganizationActions(
  report: Record<string, unknown>,
  reportStatus: string,
  orgRules: OrganizationRules,
): AuditIssue[] {
  const workflow =
    typeof report.workflow === "string" ? report.workflow : undefined;
  const issues: AuditIssue[] = [];
  const defaultActions = new Map(
    orgRules.actions.map((entry) => [entry.action, entry]),
  );

  const explicitlyRequested = new Set<string>();
  if (report.explicitlyRequestedActions !== undefined) {
    if (!strings(report.explicitlyRequestedActions)) {
      issues.push({ code: "INVALID_ORGANIZATION_ACTIONS" });
    } else {
      for (const action of report.explicitlyRequestedActions) {
        if (!Object.hasOwn(orgRules.optInActions, action)) {
          issues.push({ code: "UNKNOWN_ORGANIZATION_ACTION", action });
        } else {
          explicitlyRequested.add(action);
        }
      }
    }
  }

  if (report.actionsExecuted === undefined) {
    if (workflow === "general-organization" && reportStatus === "completed") {
      issues.push({ code: "MISSING_ORGANIZATION_ACTIONS" });
    }
    return issues;
  }

  if (!strings(report.actionsExecuted)) {
    issues.push({ code: "INVALID_ORGANIZATION_ACTIONS" });
    return issues;
  }

  const executedSet = new Set<string>();
  let lastOrder = 0;
  let lastAction = "";
  for (const action of report.actionsExecuted) {
    const rule = defaultActions.get(action);
    if (rule) {
      if (rule.order <= lastOrder) {
        issues.push({
          code: "ORGANIZATION_ACTION_ORDER_INVALID",
          action,
          order: rule.order,
          previousAction: lastAction,
          previousOrder: lastOrder,
        });
      } else {
        lastOrder = rule.order;
        lastAction = action;
      }
      executedSet.add(action);
    } else if (Object.hasOwn(orgRules.optInActions, action)) {
      executedSet.add(action);
      if (!explicitlyRequested.has(action)) {
        issues.push({ code: "UNREQUESTED_OPT_IN_ACTION", action });
      }
    } else {
      issues.push({ code: "UNKNOWN_ORGANIZATION_ACTION", action });
    }
  }

  if (workflow === "general-organization" && reportStatus === "completed") {
    for (const rule of orgRules.actions) {
      if (rule.defaultPolicy === "required" && !executedSet.has(rule.action)) {
        issues.push({
          code: "MISSING_REQUIRED_ORGANIZATION_ACTION",
          action: rule.action,
        });
      }
    }
  }

  return issues;
}

export function auditItemAnthologyScreening(
  item: Record<string, unknown>,
  format: string,
  label: string,
  reportWorkflow: string | undefined,
  reportStatus: string,
  orgRules: OrganizationRules,
): AuditIssue[] {
  const isSplittable = SPLITTABLE_BOOK_FORMATS.has(format);
  if (item.anthologyScreening === undefined) {
    if (reportWorkflow === "general-organization" && isSplittable) {
      return [{ code: "ANTHOLOGY_SCREENING_MISSING", item: label, format }];
    }
    return [];
  }

  if (
    !object(item.anthologyScreening) ||
    typeof item.anthologyScreening.disposition !== "string"
  ) {
    return [
      {
        code: "UNKNOWN_ANTHOLOGY_DISPOSITION",
        item: label,
        disposition: object(item.anthologyScreening)
          ? formatUnknownValue(item.anthologyScreening.disposition)
          : formatUnknownValue(item.anthologyScreening),
      },
    ];
  }

  const screening = item.anthologyScreening;
  const disposition = screening.disposition as string;
  const rule = Object.hasOwn(orgRules.anthologyDispositions, disposition)
    ? orgRules.anthologyDispositions[disposition]
    : undefined;
  if (!rule) {
    return [
      {
        code: "UNKNOWN_ANTHOLOGY_DISPOSITION",
        item: label,
        disposition,
      },
    ];
  }

  const issues: AuditIssue[] = [];
  if (
    disposition === "not-applicable" &&
    reportWorkflow === "general-organization" &&
    isSplittable
  ) {
    issues.push({
      code: "INVALID_NOT_APPLICABLE_ANTHOLOGY_SCREENING",
      item: label,
      format,
    });
  }

  if (
    rule.requiresEvidence &&
    (!strings(screening.evidence) || screening.evidence.length === 0)
  ) {
    issues.push({
      code: "MISSING_ANTHOLOGY_EVIDENCE",
      item: label,
      disposition,
    });
  }

  if (rule.blocksCompleted && reportStatus === "completed") {
    issues.push({
      code: "ANTHOLOGY_SPLIT_BLOCKED",
      item: label,
      disposition,
    });
  }

  if (disposition === "split-completed" && reportStatus === "completed") {
    const hasMultiFinalOutputs =
      Array.isArray(item.finalOutputs) && item.finalOutputs.length >= 2;
    const splitVolumeCount = screening.splitVolumeCount;
    const hasPerVolumeFinal =
      object(item.final) &&
      typeof splitVolumeCount === "number" &&
      Number.isInteger(splitVolumeCount) &&
      splitVolumeCount >= 2;
    if (!hasMultiFinalOutputs && !hasPerVolumeFinal) {
      issues.push({
        code: "INVALID_SPLIT_OUTPUTS",
        item: label,
      });
    }
  }

  return issues;
}

const SCRIPT_CONVERSION_DISPOSITIONS = new Set([
  "converted-to-china",
  "already-simplified",
  "not-applicable",
  "preserved-by-user",
]);
const LAYOUT_CONVERSION_DISPOSITIONS = new Set([
  "converted-to-horizontal",
  "already-horizontal",
  "not-applicable",
  "preserved-by-user",
]);

export function auditItemScriptAndLayoutConversion(
  item: Record<string, unknown>,
  label: string,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
  if (item.scriptConversion !== undefined) {
    if (!object(item.scriptConversion)) {
      issues.push({ code: "INVALID_SCRIPT_CONVERSION", item: label });
    } else {
      const sc = item.scriptConversion;
      const disposition =
        typeof sc.disposition === "string" ? sc.disposition : undefined;
      if (!disposition || !SCRIPT_CONVERSION_DISPOSITIONS.has(disposition)) {
        issues.push({
          code: "INVALID_SCRIPT_CONVERSION_DISPOSITION",
          item: label,
          disposition: formatUnknownValue(sc.disposition),
        });
      } else if (disposition === "converted-to-china") {
        if (sc.provider !== "https://zhconvert.org/") {
          issues.push({
            code: "INVALID_ZHCONVERT_PROVIDER",
            item: label,
            provider: formatUnknownValue(sc.provider),
          });
        }
        if (sc.target !== "china") {
          issues.push({
            code: "INVALID_ZHCONVERT_TARGET",
            item: label,
            target: formatUnknownValue(sc.target),
          });
        }
        if (
          sc.glossarySha256 !== undefined &&
          (typeof sc.glossarySha256 !== "string" ||
            !/^[a-f0-9]{64}$/u.test(sc.glossarySha256))
        ) {
          issues.push({ code: "INVALID_GLOSSARY_SHA256", item: label });
        }
      }
    }
  }

  if (item.layoutConversion !== undefined) {
    if (!object(item.layoutConversion)) {
      issues.push({ code: "INVALID_LAYOUT_CONVERSION", item: label });
    } else {
      const lc = item.layoutConversion;
      const disposition =
        typeof lc.disposition === "string" ? lc.disposition : undefined;
      if (!disposition || !LAYOUT_CONVERSION_DISPOSITIONS.has(disposition)) {
        issues.push({
          code: "INVALID_LAYOUT_CONVERSION_DISPOSITION",
          item: label,
          disposition: formatUnknownValue(lc.disposition),
        });
      }
    }
  }
  return issues;
}
