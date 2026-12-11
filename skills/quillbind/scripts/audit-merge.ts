import path from "node:path";
import { object, readInput } from "./tag-vocabulary.ts";
import { DELIVERY_RULES, ORGANIZATION_RULES } from "./rules.ts";
import { check, type AuditIssue } from "./audit-shared.ts";

interface PartitionPlanUnitRef {
  unitId: string;
  source: {
    path: string;
    sha256: string;
  };
}

const SHA256_RE = /^[a-f0-9]{64}$/u;

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function canonicalSourcePath(filePath: string): string {
  return path.resolve(filePath);
}

function normalizeOutputPathKey(filePath: string): string {
  return path.resolve(filePath).normalize("NFC").toLowerCase();
}

function collectItemOutputPaths(item: Record<string, unknown>): string[] {
  const outputs: string[] = [];
  if (object(item.final) && typeof item.final.path === "string") {
    outputs.push(item.final.path);
  }
  if (Array.isArray(item.finalOutputs)) {
    for (const entry of item.finalOutputs) {
      if (object(entry) && typeof entry.path === "string") {
        outputs.push(entry.path);
      }
    }
  }
  return outputs;
}

interface LoadedPartitionPlan {
  source: { path: string; sha256: string };
  runId: string;
  bookCount: number;
  units: PartitionPlanUnitRef[];
  byUnitId: Map<string, PartitionPlanUnitRef>;
  bySourcePath: Map<string, PartitionPlanUnitRef>;
}

function parsePlanUnit(rawUnit: unknown, index: number): PartitionPlanUnitRef {
  check(
    object(rawUnit) &&
      typeof rawUnit.unitId === "string" &&
      rawUnit.unitId.trim().length > 0 &&
      object(rawUnit.source) &&
      typeof rawUnit.source.path === "string" &&
      rawUnit.source.path.trim().length > 0 &&
      typeof rawUnit.source.sha256 === "string" &&
      SHA256_RE.test(rawUnit.source.sha256),
    `Invalid partition plan unit at units[${index}]`,
  );
  return {
    unitId: rawUnit.unitId.trim(),
    source: {
      path: rawUnit.source.path,
      sha256: rawUnit.source.sha256,
    },
  };
}

async function loadPartitionPlan(
  planPath: string,
): Promise<LoadedPartitionPlan> {
  check(
    typeof planPath === "string" && planPath.trim().length > 0,
    "Supply --plan PARTITION_PLAN.json to verify merge coverage",
  );
  const planInput = await readInput(planPath);
  const raw = planInput.value;
  check(
    object(raw) &&
      raw.schemaVersion === 1 &&
      raw.operation === "book-partition" &&
      typeof raw.runId === "string" &&
      raw.runId.trim().length > 0 &&
      Array.isArray(raw.units) &&
      raw.units.length > 0 &&
      raw.bookCount === raw.units.length,
    "Expected a schemaVersion 1 book-partition plan with non-empty units[]",
  );
  const units = raw.units.map((unit, idx) => parsePlanUnit(unit, idx));
  const byUnitId = new Map<string, PartitionPlanUnitRef>();
  const bySourcePath = new Map<string, PartitionPlanUnitRef>();
  for (const unit of units) {
    const unitId = unit.unitId.trim();
    const srcKey = canonicalSourcePath(unit.source.path);
    check(
      !byUnitId.has(unitId),
      `Duplicate unitId in partition plan: ${unitId}`,
    );
    check(
      !bySourcePath.has(srcKey),
      `Duplicate source path in partition plan: ${unit.source.path}`,
    );
    byUnitId.set(unitId, unit);
    bySourcePath.set(srcKey, unit);
  }
  return {
    source: planInput.source,
    runId: raw.runId,
    bookCount: raw.bookCount,
    units,
    byUnitId,
    bySourcePath,
  };
}

const ACTION_ORDER = new Map<string, number>([
  ...ORGANIZATION_RULES.actions.map((entry): [string, number] => [
    entry.action,
    entry.order,
  ]),
  ...Object.keys(ORGANIZATION_RULES.optInActions).map(
    (action, index): [string, number] => [
      action,
      ORGANIZATION_RULES.actions.length + index + 1,
    ],
  ),
]);

function sortActions(actions: Iterable<string>): string[] {
  return [...new Set(actions)].sort((left, right) => {
    const lo = ACTION_ORDER.get(left) ?? Number.MAX_SAFE_INTEGER;
    const ro = ACTION_ORDER.get(right) ?? Number.MAX_SAFE_INTEGER;
    if (lo !== ro) return lo - ro;
    return compareCodeUnits(left, right);
  });
}

function combineStatuses(statuses: string[]): string {
  if (statuses.includes("blocked")) return "blocked";
  if (statuses.includes("partial")) return "partial";
  return "completed";
}

function itemSortKey(item: Record<string, unknown>): string {
  const sourcePath =
    object(item.source) && typeof item.source.path === "string"
      ? canonicalSourcePath(item.source.path)
      : "";
  const id = typeof item.id === "string" ? item.id : "";
  return `${sourcePath}\0${id}`;
}

interface MergeAccumulator {
  plan: LoadedPartitionPlan;
  issues: AuditIssue[];
  workflows: Set<string>;
  statuses: string[];
  actionsExecuted: Set<string>;
  explicitlyRequestedActions: Set<string>;
  items: Record<string, unknown>[];
  coveredUnits: Map<string, string>;
  seenOutputs: Map<string, string>;
}

function addStringsToSet(raw: unknown, target: Set<string>): void {
  if (!Array.isArray(raw)) return;
  for (const entry of raw) {
    if (typeof entry === "string") target.add(entry);
  }
}

function recordUniqueOutputPath(
  map: Map<string, string>,
  rawPath: string,
  sourceFile: string,
  issues: AuditIssue[],
): void {
  const pathKey = normalizeOutputPathKey(rawPath);
  const prevReport = map.get(pathKey);
  if (prevReport !== undefined) {
    issues.push({
      code: "FINAL_OUTPUT_COLLISION",
      path: rawPath,
      report: sourceFile,
      conflictsWith: prevReport,
    });
    return;
  }
  map.set(pathKey, sourceFile);
}

function resolveDeclaredUnitId(
  rawItem: Record<string, unknown>,
  reportUnitId: string | undefined,
  itemLabel: string,
  sourceFile: string,
  issues: AuditIssue[],
): { ok: true; unitId: string | undefined } | { ok: false } {
  if (rawItem.unitId === undefined) {
    return { ok: true, unitId: reportUnitId };
  }
  if (typeof rawItem.unitId !== "string" || !rawItem.unitId.trim()) {
    issues.push({
      code: "INVALID_ITEM",
      report: sourceFile,
      item: itemLabel,
      detail: "Expected non-empty string unitId",
    });
    return { ok: false };
  }
  const itemUnitId = rawItem.unitId.trim();
  if (reportUnitId && itemUnitId !== reportUnitId) {
    issues.push({
      code: "PLAN_UNIT_MISMATCH",
      report: sourceFile,
      item: itemLabel,
      expectedUnitId: reportUnitId,
      actualUnitId: itemUnitId,
    });
    return { ok: false };
  }
  return { ok: true, unitId: itemUnitId };
}

function matchPlannedUnit(
  rawItem: Record<string, unknown>,
  sourcePath: string,
  declaredUnitId: string | undefined,
  itemLabel: string,
  sourceFile: string,
  plan: LoadedPartitionPlan,
  issues: AuditIssue[],
): PartitionPlanUnitRef | null {
  const srcKey = canonicalSourcePath(sourcePath);
  if (declaredUnitId) {
    const unit = plan.byUnitId.get(declaredUnitId);
    if (!unit) {
      issues.push({
        code: "UNKNOWN_PLAN_UNIT",
        unitId: declaredUnitId,
        path: sourcePath,
        report: sourceFile,
        item: itemLabel,
      });
      return null;
    }
    if (canonicalSourcePath(unit.source.path) !== srcKey) {
      issues.push({
        code: "PLAN_UNIT_SOURCE_MISMATCH",
        unitId: declaredUnitId,
        expectedPath: unit.source.path,
        actualPath: sourcePath,
        report: sourceFile,
        item: itemLabel,
      });
      return null;
    }
    return unit;
  }
  const unit = plan.bySourcePath.get(srcKey);
  if (!unit) {
    issues.push({
      code: "UNPLANNED_SOURCE_ITEM",
      path: sourcePath,
      report: sourceFile,
      item: itemLabel,
    });
    return null;
  }
  if (typeof rawItem.id === "string") {
    const byId = plan.byUnitId.get(rawItem.id.trim());
    if (byId && byId.unitId !== unit.unitId) {
      issues.push({
        code: "PLAN_UNIT_SOURCE_MISMATCH",
        unitId: byId.unitId,
        expectedPath: byId.source.path,
        actualPath: sourcePath,
        report: sourceFile,
        item: itemLabel,
      });
      return null;
    }
  }
  return unit;
}

function mergeWorkerItem(
  rawItem: unknown,
  idx: number,
  sourceFile: string,
  reportUnitId: string | undefined,
  acc: MergeAccumulator,
): void {
  const itemLabel = `item[${idx}]`;
  if (
    !object(rawItem) ||
    !object(rawItem.source) ||
    typeof rawItem.source.path !== "string" ||
    !rawItem.source.path.trim() ||
    typeof rawItem.source.sha256 !== "string" ||
    !SHA256_RE.test(rawItem.source.sha256)
  ) {
    acc.issues.push({
      code: "INVALID_ITEM",
      report: sourceFile,
      item: itemLabel,
    });
    return;
  }
  const unitIdRes = resolveDeclaredUnitId(
    rawItem,
    reportUnitId,
    itemLabel,
    sourceFile,
    acc.issues,
  );
  if (!unitIdRes.ok) return;

  const matchedUnit = matchPlannedUnit(
    rawItem,
    rawItem.source.path,
    unitIdRes.unitId,
    itemLabel,
    sourceFile,
    acc.plan,
    acc.issues,
  );
  if (matchedUnit) {
    if (rawItem.source.sha256 !== matchedUnit.source.sha256) {
      acc.issues.push({
        code: "STALE_SOURCE_DIGEST",
        unitId: matchedUnit.unitId,
        path: rawItem.source.path,
        expectedSha256: matchedUnit.source.sha256,
        actualSha256: rawItem.source.sha256,
        report: sourceFile,
        item: itemLabel,
      });
    }
    const prevReport = acc.coveredUnits.get(matchedUnit.unitId);
    if (prevReport !== undefined) {
      acc.issues.push({
        code: "DUPLICATE_SOURCE_ITEM",
        unitId: matchedUnit.unitId,
        path: rawItem.source.path,
        report: sourceFile,
        conflictsWith: prevReport,
      });
    } else {
      acc.coveredUnits.set(matchedUnit.unitId, sourceFile);
    }
  }
  for (const outPath of collectItemOutputPaths(rawItem)) {
    recordUniqueOutputPath(acc.seenOutputs, outPath, sourceFile, acc.issues);
  }
  acc.items.push(rawItem);
}

function validateReportPlanMetadata(
  raw: Record<string, unknown>,
  sourceFile: string,
  acc: MergeAccumulator,
): string | undefined {
  if (raw.runId !== undefined && raw.runId !== acc.plan.runId) {
    acc.issues.push({
      code: "PLAN_RUN_ID_MISMATCH",
      report: sourceFile,
      expectedRunId: acc.plan.runId,
      actualRunId: raw.runId,
    });
  }
  if (
    raw.planSha256 !== undefined &&
    raw.planSha256 !== acc.plan.source.sha256
  ) {
    acc.issues.push({
      code: "STALE_PLAN_REPORT",
      report: sourceFile,
      expectedPlanSha256: acc.plan.source.sha256,
      actualPlanSha256: raw.planSha256,
    });
  }
  if (raw.unitId === undefined) return undefined;
  if (typeof raw.unitId !== "string" || !raw.unitId.trim()) {
    acc.issues.push({
      code: "INVALID_WORKER_REPORT",
      report: sourceFile,
      detail: "Expected non-empty string unitId",
    });
    return undefined;
  }
  const unitId = raw.unitId.trim();
  if (!acc.plan.byUnitId.has(unitId)) {
    acc.issues.push({
      code: "UNKNOWN_PLAN_UNIT",
      unitId,
      report: sourceFile,
    });
    return undefined;
  }
  return unitId;
}

function mergeWorkerReportRecord(
  raw: unknown,
  sourceFile: string,
  acc: MergeAccumulator,
): void {
  if (
    !object(raw) ||
    raw.schemaVersion !== 1 ||
    typeof raw.status !== "string" ||
    !Array.isArray(raw.items)
  ) {
    acc.issues.push({
      code: "INVALID_WORKER_REPORT",
      report: sourceFile,
      detail:
        "Expected schemaVersion 1 delivery report with status and items[]",
    });
    return;
  }
  if (Object.hasOwn(DELIVERY_RULES.statuses, raw.status)) {
    acc.statuses.push(raw.status);
  } else {
    acc.issues.push({
      code: "UNKNOWN_DELIVERY_STATUS",
      report: sourceFile,
      status: raw.status,
    });
  }
  const reportUnitId = validateReportPlanMetadata(raw, sourceFile, acc);
  if (typeof raw.workflow === "string" && raw.workflow.trim()) {
    acc.workflows.add(raw.workflow);
  }
  addStringsToSet(raw.actionsExecuted, acc.actionsExecuted);
  addStringsToSet(
    raw.explicitlyRequestedActions,
    acc.explicitlyRequestedActions,
  );
  if (raw.items.length === 0) {
    acc.issues.push({
      code: "EMPTY_WORKER_REPORT",
      report: sourceFile,
    });
    return;
  }
  for (const [idx, rawItem] of raw.items.entries()) {
    mergeWorkerItem(rawItem, idx, sourceFile, reportUnitId, acc);
  }
}

export async function mergeDeliveryReports(
  inputPaths: string[],
  options: { planPath: string },
): Promise<
  | { ok: true; report: Record<string, unknown> }
  | { ok: false; issues: AuditIssue[] }
> {
  check(
    inputPaths.length > 0,
    "Supply at least one --input WORKER_REPORT.json to merge",
  );
  const plan = await loadPartitionPlan(options?.planPath);
  const loaded = await Promise.all(
    inputPaths.map((filePath) => readInput(filePath)),
  );
  const acc: MergeAccumulator = {
    plan,
    issues: [],
    workflows: new Set<string>(),
    statuses: [],
    actionsExecuted: new Set<string>(),
    explicitlyRequestedActions: new Set<string>(),
    items: [],
    coveredUnits: new Map<string, string>(),
    seenOutputs: new Map<string, string>(),
  };

  for (const record of loaded) {
    mergeWorkerReportRecord(record.value, record.source.path, acc);
  }

  for (const unit of plan.units) {
    if (!acc.coveredUnits.has(unit.unitId)) {
      acc.issues.push({
        code: "MISSING_PLANNED_UNIT",
        unitId: unit.unitId,
        path: unit.source.path,
        sha256: unit.source.sha256,
      });
    }
  }

  if (acc.workflows.size > 1) {
    acc.issues.push({
      code: "WORKFLOW_MISMATCH",
      workflows: [...acc.workflows].sort(compareCodeUnits),
    });
  }
  if (acc.issues.length > 0) {
    return { ok: false, issues: acc.issues };
  }

  acc.items.sort((a, b) => compareCodeUnits(itemSortKey(a), itemSortKey(b)));
  const merged: Record<string, unknown> = {
    schemaVersion: 1,
    status: combineStatuses(acc.statuses),
    partitionPlan: {
      path: plan.source.path,
      sha256: plan.source.sha256,
      runId: plan.runId,
      bookCount: plan.bookCount,
    },
    ...(acc.workflows.size === 1 ? { workflow: [...acc.workflows][0] } : {}),
    ...(acc.actionsExecuted.size > 0
      ? { actionsExecuted: sortActions(acc.actionsExecuted) }
      : {}),
    ...(acc.explicitlyRequestedActions.size > 0
      ? {
          explicitlyRequestedActions: [...acc.explicitlyRequestedActions].sort(
            compareCodeUnits,
          ),
        }
      : {}),
    items: acc.items,
  };
  return { ok: true, report: merged };
}
