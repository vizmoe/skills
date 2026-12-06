import { object, strings } from "./tag-vocabulary.ts";
import type { OrganizationRules } from "./rules.ts";
import { formatUnknownValue, type AuditIssue } from "./audit-shared.ts";

const SPLITTABLE_BOOK_FORMATS = new Set(["epub", "mobi", "azw3"]);

function collectExplicitlyRequestedActions(
  rawRequested: unknown,
  optInActions: Record<string, string>,
): { issues: AuditIssue[]; requested: Set<string> } {
  const requested = new Set<string>();
  if (rawRequested === undefined) {
    return { issues: [], requested };
  }
  if (!strings(rawRequested)) {
    return { issues: [{ code: "INVALID_ORGANIZATION_ACTIONS" }], requested };
  }
  const issues: AuditIssue[] = [];
  for (const action of rawRequested) {
    if (Object.hasOwn(optInActions, action)) {
      requested.add(action);
    } else {
      issues.push({ code: "UNKNOWN_ORGANIZATION_ACTION", action });
    }
  }
  return { issues, requested };
}

function auditExecutedActions(
  actionsExecuted: string[],
  orgRules: OrganizationRules,
  explicitlyRequested: Set<string>,
): { issues: AuditIssue[]; executed: Set<string> } {
  const defaultActions = new Map(
    orgRules.actions.map((entry) => [entry.action, entry]),
  );
  const issues: AuditIssue[] = [];
  const executed = new Set<string>();
  let lastOrder = 0;
  let lastAction = "";
  for (const action of actionsExecuted) {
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
      executed.add(action);
      continue;
    }
    if (!Object.hasOwn(orgRules.optInActions, action)) {
      issues.push({ code: "UNKNOWN_ORGANIZATION_ACTION", action });
      continue;
    }
    executed.add(action);
    if (!explicitlyRequested.has(action)) {
      issues.push({ code: "UNREQUESTED_OPT_IN_ACTION", action });
    }
  }
  return { issues, executed };
}

function auditMissingRequiredActions(
  orgRules: OrganizationRules,
  executed: Set<string>,
): AuditIssue[] {
  return orgRules.actions
    .filter(
      (rule) => rule.defaultPolicy === "required" && !executed.has(rule.action),
    )
    .map((rule) => ({
      code: "MISSING_REQUIRED_ORGANIZATION_ACTION",
      action: rule.action,
    }));
}

export function auditReportOrganizationActions(
  report: Record<string, unknown>,
  reportStatus: string,
  orgRules: OrganizationRules,
): AuditIssue[] {
  const workflow =
    typeof report.workflow === "string" ? report.workflow : undefined;
  const isCompletedGeneralOrg =
    workflow === "general-organization" && reportStatus === "completed";
  const { issues, requested: explicitlyRequested } =
    collectExplicitlyRequestedActions(
      report.explicitlyRequestedActions,
      orgRules.optInActions,
    );

  if (report.actionsExecuted === undefined) {
    if (isCompletedGeneralOrg) {
      issues.push({ code: "MISSING_ORGANIZATION_ACTIONS" });
    }
    return issues;
  }

  if (!strings(report.actionsExecuted)) {
    issues.push({ code: "INVALID_ORGANIZATION_ACTIONS" });
    return issues;
  }

  const executedResult = auditExecutedActions(
    report.actionsExecuted,
    orgRules,
    explicitlyRequested,
  );
  issues.push(...executedResult.issues);
  if (isCompletedGeneralOrg) {
    issues.push(
      ...auditMissingRequiredActions(orgRules, executedResult.executed),
    );
  }
  return issues;
}

interface ResolvedAnthologyScreening {
  screening: Record<string, unknown>;
  disposition: string;
  rule: OrganizationRules["anthologyDispositions"][string];
}

function hasValidSplitOutputs(
  item: Record<string, unknown>,
  screening: Record<string, unknown>,
): boolean {
  if (Array.isArray(item.finalOutputs) && item.finalOutputs.length >= 2) {
    return true;
  }
  const splitVolumeCount = screening.splitVolumeCount;
  return (
    object(item.final) &&
    typeof splitVolumeCount === "number" &&
    Number.isInteger(splitVolumeCount) &&
    splitVolumeCount >= 2
  );
}

function resolveAnthologyDisposition(
  rawScreening: unknown,
  label: string,
  orgRules: OrganizationRules,
):
  | ({ ok: true } & ResolvedAnthologyScreening)
  | { ok: false; issue: AuditIssue } {
  if (!object(rawScreening) || typeof rawScreening.disposition !== "string") {
    return {
      ok: false,
      issue: {
        code: "UNKNOWN_ANTHOLOGY_DISPOSITION",
        item: label,
        disposition: object(rawScreening)
          ? formatUnknownValue(rawScreening.disposition)
          : formatUnknownValue(rawScreening),
      },
    };
  }
  const disposition = rawScreening.disposition;
  const rule = Object.hasOwn(orgRules.anthologyDispositions, disposition)
    ? orgRules.anthologyDispositions[disposition]
    : undefined;
  if (!rule) {
    return {
      ok: false,
      issue: {
        code: "UNKNOWN_ANTHOLOGY_DISPOSITION",
        item: label,
        disposition,
      },
    };
  }
  return { ok: true, screening: rawScreening, disposition, rule };
}

function hasNonEmptyEvidence(value: unknown): boolean {
  return strings(value) && value.length > 0;
}

function auditResolvedAnthologyScreening(
  item: Record<string, unknown>,
  resolved: ResolvedAnthologyScreening,
  context: {
    format: string;
    label: string;
    isGeneralSplittable: boolean;
    reportStatus: string;
  },
): AuditIssue[] {
  const { screening, disposition, rule } = resolved;
  const { format, label, isGeneralSplittable, reportStatus } = context;
  const issues: AuditIssue[] = [];
  if (disposition === "not-applicable" && isGeneralSplittable) {
    issues.push({
      code: "INVALID_NOT_APPLICABLE_ANTHOLOGY_SCREENING",
      item: label,
      format,
    });
  }
  if (rule.requiresEvidence && !hasNonEmptyEvidence(screening.evidence)) {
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
  if (
    disposition === "split-completed" &&
    reportStatus === "completed" &&
    !hasValidSplitOutputs(item, screening)
  ) {
    issues.push({
      code: "INVALID_SPLIT_OUTPUTS",
      item: label,
    });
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
  const isGeneralSplittable =
    reportWorkflow === "general-organization" &&
    SPLITTABLE_BOOK_FORMATS.has(format);
  if (item.anthologyScreening === undefined) {
    if (isGeneralSplittable) {
      return [{ code: "ANTHOLOGY_SCREENING_MISSING", item: label, format }];
    }
    return [];
  }
  const resolved = resolveAnthologyDisposition(
    item.anthologyScreening,
    label,
    orgRules,
  );
  if (!resolved.ok) return [resolved.issue];
  return auditResolvedAnthologyScreening(item, resolved, {
    format,
    label,
    isGeneralSplittable,
    reportStatus,
  });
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

function auditConvertedToChinaDetails(
  sc: Record<string, unknown>,
  label: string,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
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
  const hasInvalidGlossary =
    sc.glossarySha256 !== undefined &&
    (typeof sc.glossarySha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(sc.glossarySha256));
  if (hasInvalidGlossary) {
    issues.push({ code: "INVALID_GLOSSARY_SHA256", item: label });
  }
  return issues;
}

function auditScriptConversion(raw: unknown, label: string): AuditIssue[] {
  if (raw === undefined) return [];
  if (!object(raw)) {
    return [{ code: "INVALID_SCRIPT_CONVERSION", item: label }];
  }
  const disposition =
    typeof raw.disposition === "string" ? raw.disposition : undefined;
  if (!disposition || !SCRIPT_CONVERSION_DISPOSITIONS.has(disposition)) {
    return [
      {
        code: "INVALID_SCRIPT_CONVERSION_DISPOSITION",
        item: label,
        disposition: formatUnknownValue(raw.disposition),
      },
    ];
  }
  if (disposition === "converted-to-china") {
    return auditConvertedToChinaDetails(raw, label);
  }
  return [];
}

function auditLayoutConversion(raw: unknown, label: string): AuditIssue[] {
  if (raw === undefined) return [];
  if (!object(raw)) {
    return [{ code: "INVALID_LAYOUT_CONVERSION", item: label }];
  }
  const disposition =
    typeof raw.disposition === "string" ? raw.disposition : undefined;
  if (!disposition || !LAYOUT_CONVERSION_DISPOSITIONS.has(disposition)) {
    return [
      {
        code: "INVALID_LAYOUT_CONVERSION_DISPOSITION",
        item: label,
        disposition: formatUnknownValue(raw.disposition),
      },
    ];
  }
  return [];
}

export function auditItemScriptAndLayoutConversion(
  item: Record<string, unknown>,
  label: string,
): AuditIssue[] {
  return [
    ...auditScriptConversion(item.scriptConversion, label),
    ...auditLayoutConversion(item.layoutConversion, label),
  ];
}
