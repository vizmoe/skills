#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { digestFile, object, readInput } from "./tag-vocabulary.ts";
import {
  BIBLIOGRAPHY_RULES,
  BILINGUAL_TRANSLATION_RULES,
  DELIVERY_RULES,
  IMAGE_LAYOUT_RULES,
  ORGANIZATION_RULES,
  PDF_RULES,
  type BibliographyRules,
  type BilingualTranslationRules,
  type DeliveryStatusRule,
  type ImageLayoutRules,
  type OrganizationRules,
  type PdfRules,
} from "./rules.ts";
import { deliveryAuditSchema } from "./schemas.ts";
import {
  check,
  formatUnknownValue,
  lstatIfExists,
  writeExclusiveJson,
  writeExclusiveText,
  type AuditIssue,
  type CodedError,
  type WriteJsonOptions,
} from "./audit-shared.ts";
import {
  auditCalibreSidecars,
  snapshotSidecars,
  verifyNamingPlan,
} from "./audit-sidecars.ts";
import { auditItemPdfEvidence } from "./audit-evidence.ts";
import { formatDeliveryMarkdown } from "./audit-markdown.ts";
import { auditItemTranslationEvidence } from "./audit-translation.ts";
import { auditItemImageLayoutEvidence } from "./audit-layout.ts";
import { auditItemAdScreening } from "./audit-ads.ts";
import { auditItemOutputEpubs } from "./audit-outputs.ts";
import {
  auditItemAuthorAndZhCnPolicy,
  auditItemEditionClass,
  auditItemIsbn,
  auditItemSynopsis,
} from "./audit-metadata.ts";
import {
  auditItemAnthologyScreening,
  auditItemScriptAndLayoutConversion,
  auditReportOrganizationActions,
} from "./audit-organization.ts";
import { mergeDeliveryReports, partitionBooks } from "./audit-parallel.ts";

async function verifyFileRefHash(
  label: string,
  role: string,
  ref: unknown,
): Promise<AuditIssue | null> {
  if (!ref) return null;
  if (
    !object(ref) ||
    typeof ref.path !== "string" ||
    typeof ref.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(ref.sha256)
  ) {
    return { code: "INVALID_FILE_REF", item: label, role };
  }
  const actual = await digestFile(path.resolve(ref.path)).catch(() => null);
  if (!actual) {
    return {
      code: "FILE_MISSING",
      item: label,
      role,
      path: ref.path,
    };
  }
  if (actual !== ref.sha256) {
    return {
      code: "HASH_MISMATCH",
      item: label,
      role,
      path: ref.path,
      expected: ref.sha256,
      actual,
    };
  }
  return null;
}

interface ItemWriteInvariantCheck {
  item: Record<string, unknown>;
  sourceObj: Record<string, unknown>;
  finalObj: Record<string, unknown> | null;
  hasFinalOutput: boolean;
  backupObj: Record<string, unknown> | null;
  stagedObj: Record<string, unknown> | null;
  inPlace: boolean;
  label: string;
  reportStatus: string;
  statusRule: DeliveryStatusRule | undefined;
}

function auditItemWriteInvariants(
  context: ItemWriteInvariantCheck,
): AuditIssue[] {
  const {
    sourceObj,
    finalObj,
    hasFinalOutput,
    backupObj,
    stagedObj,
    inPlace,
    label,
    reportStatus,
    statusRule,
  } = context;
  const issues: AuditIssue[] = [];
  if (statusRule?.filesWritten && !hasFinalOutput) {
    issues.push({ code: "MISSING_FINAL_FILE", item: label });
  }
  if (
    !statusRule?.filesWritten &&
    hasFinalOutput &&
    reportStatus !== "partial"
  ) {
    issues.push({
      code: "UNEXPECTED_FINAL_WRITE",
      item: label,
      status: reportStatus,
    });
  }
  if (inPlace) {
    if (!backupObj) {
      issues.push({ code: "BACKUP_REQUIRED_FOR_INPLACE", item: label });
    } else if (backupObj.sha256 !== sourceObj.sha256) {
      issues.push({
        code: "BACKUP_SOURCE_HASH_MISMATCH",
        item: label,
        sourceSha256: sourceObj.sha256,
        backupSha256: backupObj.sha256,
      });
    }
  }
  if (stagedObj && finalObj && stagedObj.sha256 !== finalObj.sha256) {
    issues.push({
      code: "FINAL_STAGED_HASH_MISMATCH",
      item: label,
      stagedSha256: stagedObj.sha256,
      finalSha256: finalObj.sha256,
    });
  }
  return issues;
}

interface DeliveryAuditContext {
  reportWorkflow: string | undefined;
  reportStatus: string;
  statusRule: DeliveryStatusRule | undefined;
  originalDispositions: Record<string, string>;
  bibRules: BibliographyRules;
  pdfRules: PdfRules;
  translationRules: BilingualTranslationRules;
  imageLayoutRules: ImageLayoutRules;
  orgRules: OrganizationRules;
}

function asObjectOrNull(value: unknown): Record<string, unknown> | null {
  return object(value) ? value : null;
}

function auditOriginalDispositionPreconditions(
  item: Record<string, unknown>,
  hasValidFinalOutput: boolean,
  label: string,
  reportStatus: string,
  originalDispositions: Record<string, string>,
): { issues: AuditIssue[]; deletedAfterVerification: boolean } {
  const issues: AuditIssue[] = [];
  const rawDisposition = item.originalDisposition;
  if (
    rawDisposition !== undefined &&
    (typeof rawDisposition !== "string" ||
      !Object.hasOwn(originalDispositions, rawDisposition))
  ) {
    issues.push({
      code: "UNKNOWN_ORIGINAL_DISPOSITION",
      item: label,
      disposition: formatUnknownValue(rawDisposition),
    });
  }
  const deletedAfterVerification =
    rawDisposition === "deleted-after-verification";
  if (
    deletedAfterVerification &&
    (reportStatus !== "completed" || !hasValidFinalOutput)
  ) {
    issues.push({
      code: "ORIGINAL_DELETE_REQUIRES_COMPLETED",
      item: label,
      status: reportStatus,
    });
  }
  return { issues, deletedAfterVerification };
}

function collectFileHashChecks(
  item: Record<string, unknown>,
  finalOutputsArr: unknown[] | null,
  inPlace: boolean,
  deletedAfterVerification: boolean,
): Array<[string, unknown]> {
  const hashChecks: Array<[string, unknown]> = [];
  if (!inPlace && !deletedAfterVerification) {
    hashChecks.push(["source", item.source]);
  }
  if (item.backup && !(inPlace && deletedAfterVerification)) {
    hashChecks.push(["backup", item.backup]);
  }
  if (item.staged) hashChecks.push(["staged", item.staged]);
  if (item.final) hashChecks.push(["final", item.final]);
  if (finalOutputsArr) {
    for (let i = 0; i < finalOutputsArr.length; i++) {
      hashChecks.push([`finalOutputs[${i}]`, finalOutputsArr[i]]);
    }
  }
  return hashChecks;
}

async function auditOrphanedConversionLocks(
  resolvedSource: string,
  label: string,
): Promise<AuditIssue[]> {
  const sourceDir = path.dirname(resolvedSource);
  const lockPrefix = `${path.basename(resolvedSource)}.`;
  const siblings = await fs.readdir(sourceDir).catch(() => []);
  return siblings
    .filter(
      (entry) =>
        entry.startsWith(lockPrefix) && entry.endsWith(".conversion.lock.json"),
    )
    .map((entry) => ({
      code: "ORPHANED_CONVERSION_LOCK",
      item: label,
      path: path.join(sourceDir, entry),
    }));
}

async function auditDeletedAfterVerification(
  sourceObj: Record<string, unknown>,
  sourcePath: string,
  backupObj: Record<string, unknown> | null,
  inPlace: boolean,
  label: string,
): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];
  if (
    typeof sourceObj.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(sourceObj.sha256)
  ) {
    issues.push({ code: "INVALID_FILE_REF", item: label, role: "source" });
  }
  if (!inPlace) {
    const resolvedSource = path.resolve(sourcePath);
    if (await lstatIfExists(resolvedSource)) {
      issues.push({
        code: "ORIGINAL_NOT_DELETED",
        item: label,
        path: sourcePath,
      });
    }
    issues.push(...(await auditOrphanedConversionLocks(resolvedSource, label)));
    return issues;
  }
  if (
    backupObj &&
    typeof backupObj.path === "string" &&
    (await lstatIfExists(path.resolve(backupObj.path)))
  ) {
    issues.push({
      code: "BACKUP_NOT_DELETED",
      item: label,
      path: backupObj.path,
    });
  }
  return issues;
}

async function auditItemFileChain(
  item: Record<string, unknown>,
  sourceObj: Record<string, unknown>,
  sourcePath: string,
  label: string,
  context: DeliveryAuditContext,
): Promise<AuditIssue[]> {
  const finalObj = asObjectOrNull(item.final);
  const finalOutputsArr = Array.isArray(item.finalOutputs)
    ? item.finalOutputs
    : null;
  const hasFinalOutputs =
    finalOutputsArr !== null && finalOutputsArr.length > 0;
  const hasFinalOutput = Boolean(item.final) || hasFinalOutputs;
  const backupObj = asObjectOrNull(item.backup);
  const stagedObj = asObjectOrNull(item.staged);
  const inPlace =
    finalObj !== null &&
    typeof finalObj.path === "string" &&
    path.resolve(finalObj.path) === path.resolve(sourcePath);

  const issues: AuditIssue[] = [];
  if (item.finalOutputs !== undefined && !hasFinalOutputs) {
    issues.push({ code: "INVALID_FINAL_OUTPUTS", item: label });
  }
  const dispositionCheck = auditOriginalDispositionPreconditions(
    item,
    finalObj !== null || hasFinalOutputs,
    label,
    context.reportStatus,
    context.originalDispositions,
  );
  issues.push(...dispositionCheck.issues);

  const hashChecks = collectFileHashChecks(
    item,
    finalOutputsArr,
    inPlace,
    dispositionCheck.deletedAfterVerification,
  );
  const hashResults = await Promise.all(
    hashChecks.map(([role, ref]) => verifyFileRefHash(label, role, ref)),
  );
  issues.push(
    ...hashResults.filter((issue): issue is AuditIssue => issue !== null),
  );

  if (dispositionCheck.deletedAfterVerification) {
    issues.push(
      ...(await auditDeletedAfterVerification(
        sourceObj,
        sourcePath,
        backupObj,
        inPlace,
        label,
      )),
    );
  }

  issues.push(
    ...auditItemWriteInvariants({
      item,
      sourceObj,
      finalObj,
      hasFinalOutput,
      backupObj,
      stagedObj,
      inPlace,
      label,
      reportStatus: context.reportStatus,
      statusRule: context.statusRule,
    }),
  );
  return issues;
}

async function auditDeliveryItem(
  rawItem: unknown,
  index: number,
  context: DeliveryAuditContext,
): Promise<AuditIssue[]> {
  const sourceObj =
    object(rawItem) && object(rawItem.source) ? rawItem.source : null;
  const label =
    typeof sourceObj?.path === "string" ? sourceObj.path : `item[${index}]`;
  if (!object(rawItem) || !sourceObj || typeof sourceObj.path !== "string") {
    return [{ code: "INVALID_ITEM", item: label }];
  }
  const sourcePath = sourceObj.path;
  const format = path.extname(sourcePath).toLowerCase().slice(1);
  const issues = await auditItemFileChain(
    rawItem,
    sourceObj,
    sourcePath,
    label,
    context,
  );
  issues.push(
    ...auditItemIsbn(rawItem.isbn, format, label, context.bibRules),
    ...auditItemEditionClass(rawItem, label, context.bibRules),
    ...(await auditItemSynopsis(
      rawItem,
      label,
      context.bibRules,
      context.reportWorkflow,
    )),
    ...(await auditItemAuthorAndZhCnPolicy(rawItem, label, context.bibRules)),
    ...(await auditItemPdfEvidence(
      rawItem,
      sourceObj,
      label,
      context.pdfRules,
    )),
    ...(await auditItemTranslationEvidence(
      rawItem,
      sourceObj,
      label,
      context.translationRules,
    )),
    ...auditItemImageLayoutEvidence(
      rawItem,
      context.reportStatus,
      label,
      context.imageLayoutRules,
    ),
    ...auditItemAdScreening(rawItem, context.reportStatus, label),
    ...auditItemAnthologyScreening(
      rawItem,
      format,
      label,
      context.reportWorkflow,
      context.reportStatus,
      context.orgRules,
    ),
    ...auditItemScriptAndLayoutConversion(rawItem, label),
    ...(await auditItemOutputEpubs(rawItem, label, context.bibRules)),
  );
  return issues;
}

const SHA256_RE = /^[a-f0-9]{64}$/u;

function extractAuditedSources(
  items: unknown[],
): { path: string; sha256: string }[] {
  const byKey = new Map<string, { path: string; sha256: string }>();
  for (const rawItem of items) {
    if (!object(rawItem) || !object(rawItem.source)) continue;
    const rawPath = rawItem.source.path;
    const rawSha = rawItem.source.sha256;
    if (
      typeof rawPath !== "string" ||
      !rawPath.trim() ||
      typeof rawSha !== "string" ||
      !SHA256_RE.test(rawSha)
    ) {
      continue;
    }
    const resolvedPath = path.resolve(rawPath);
    const key = `${rawSha}\0${resolvedPath}`;
    if (!byKey.has(key)) {
      byKey.set(key, { path: resolvedPath, sha256: rawSha });
    }
  }
  return [...byKey.values()].sort(
    (a, b) =>
      a.sha256.localeCompare(b.sha256, "en") ||
      a.path.localeCompare(b.path, "en"),
  );
}

async function auditDelivery(reportPath: string, beforePath?: string) {
  const bibRules = BIBLIOGRAPHY_RULES;
  const deliveryRules = DELIVERY_RULES;
  const pdfRules = PDF_RULES;
  const translationRules = BILINGUAL_TRANSLATION_RULES;
  const imageLayoutRules = IMAGE_LAYOUT_RULES;
  const orgRules = ORGANIZATION_RULES;
  const reportInput = await readInput(reportPath);
  const report = reportInput.value;
  check(
    object(report) &&
      report.schemaVersion === 1 &&
      typeof report.status === "string" &&
      Array.isArray(report.items),
    "Expected a schemaVersion 1 delivery report with status and items[]",
  );
  const reportWorkflow =
    typeof report.workflow === "string" ? report.workflow : undefined;
  const reportStatus = report.status;
  const issues: AuditIssue[] = [];
  const statusRule = Object.hasOwn(deliveryRules.statuses, reportStatus)
    ? deliveryRules.statuses[reportStatus]
    : undefined;
  if (!statusRule) {
    issues.push({
      code: "UNKNOWN_DELIVERY_STATUS",
      status: reportStatus,
    });
  }
  issues.push(
    ...auditReportOrganizationActions(report, reportStatus, orgRules),
  );
  if (beforePath) {
    issues.push(...(await auditCalibreSidecars(beforePath)));
  }
  const auditContext: DeliveryAuditContext = {
    reportWorkflow,
    reportStatus,
    statusRule,
    originalDispositions: deliveryRules.originalDispositions,
    bibRules,
    pdfRules,
    translationRules,
    imageLayoutRules,
    orgRules,
  };
  const itemIssueGroups = await Promise.all(
    report.items.map((rawItem, index) =>
      auditDeliveryItem(rawItem, index, auditContext),
    ),
  );
  issues.push(...itemIssueGroups.flat());

  return {
    schemaVersion: 1,
    operation: "delivery-audit",
    ok: issues.length === 0,
    status: reportStatus,
    report: reportInput.source,
    auditedSources: extractAuditedSources(report.items),
    issues,
  };
}

interface CliValues {
  input?: string[];
  "input-dir"?: string;
  "work-dir"?: string;
  "run-id"?: string;
  "max-workers"?: string;
  snapshot?: string;
  plan?: string;
  before?: string;
  directory?: string;
  output?: string;
  "report-md"?: string;
  path?: string[];
  compact?: boolean;
  quiet?: boolean;
  schema?: boolean;
  help?: boolean;
}

const HELP_TEXT = [
  "delivery-audit.ts snapshot --path FILE_OR_DIR [--path ...] [--output SNAPSHOT.json] [--compact] [--quiet]",
  "delivery-audit.ts partition --input-dir INBOX_DIR --work-dir WORK_DIR [--run-id ID] [--max-workers N] [--snapshot SNAPSHOT.json] [--output PLAN.json] [--compact] [--quiet]",
  "delivery-audit.ts merge --plan PLAN.json --input WORKER_1.json --input WORKER_2.json [...] [--output MERGED.json] [--compact] [--quiet]",
  "delivery-audit.ts verify-naming --plan NAMING_PLAN.json [--directory TARGET_DIR] [--output AUDIT.json] [--compact] [--quiet]",
  "delivery-audit.ts audit --input REPORT.json [--before SNAPSHOT.json] [--output AUDIT.json] [--report-md REPORT.md] [--compact] [--quiet]",
  "delivery-audit.ts --schema",
  "Read-only verification & multi-book parallel planning helper; never opens a Calibre database or modifies ebooks.",
  "",
].join("\n");

async function runSnapshotCommand(
  values: CliValues,
  writeOpts: WriteJsonOptions,
): Promise<void> {
  const paths = values.path ?? [];
  check(paths.length > 0, "Supply at least one --path to snapshot");
  const entries = await snapshotSidecars(
    paths,
    DELIVERY_RULES.protectedSidecars,
  );
  await writeExclusiveJson(
    values.output,
    {
      schemaVersion: 1,
      operation: "calibre-sidecar-snapshot",
      entries,
    },
    writeOpts,
  );
}

async function runPartitionCommand(
  values: CliValues,
  writeOpts: WriteJsonOptions,
): Promise<void> {
  check(Boolean(values["input-dir"]), "Supply --input-dir INBOX_DIR");
  check(Boolean(values["work-dir"]), "Supply --work-dir WORK_DIR");
  let maxWorkers: number | undefined;
  if (values["max-workers"] !== undefined) {
    check(
      /^[1-9]\d*$/u.test(values["max-workers"]),
      "Expected --max-workers to be a positive integer",
    );
    maxWorkers = Number.parseInt(values["max-workers"], 10);
  }
  const plan = await partitionBooks({
    inputDir: values["input-dir"]!,
    workDir: values["work-dir"]!,
    runId: values["run-id"],
    snapshotPath: values.snapshot,
    maxWorkers,
    compact: writeOpts.compact,
  });
  await writeExclusiveJson(values.output, plan, writeOpts);
}

async function runMergeCommand(
  values: CliValues,
  writeOpts: WriteJsonOptions,
): Promise<void> {
  check(Boolean(values.plan), "Supply --plan PARTITION_PLAN.json");
  const inputs = values.input ?? [];
  check(inputs.length > 0, "Supply one or more --input WORKER_REPORT.json");
  const merged = await mergeDeliveryReports(inputs, { planPath: values.plan! });
  if (!merged.ok) {
    process.stdout.write(
      JSON.stringify(
        {
          schemaVersion: 1,
          operation: "delivery-merge",
          ok: false,
          issues: merged.issues,
        },
        null,
        writeOpts.compact ? undefined : 2,
      ) + "\n",
    );
    process.exitCode = 1;
    return;
  }
  await writeExclusiveJson(values.output, merged.report, writeOpts);
}

async function runVerifyNamingCommand(
  values: CliValues,
  writeOpts: WriteJsonOptions,
): Promise<void> {
  check(Boolean(values.plan), "Supply --plan NAMING_PLAN.json");
  const result = await verifyNamingPlan(values.plan!, values.directory);
  await writeExclusiveJson(values.output, result, writeOpts);
  if (!result.ok) process.exitCode = 1;
}

async function runAuditCommand(
  values: CliValues,
  writeOpts: WriteJsonOptions,
): Promise<void> {
  const inputs = values.input ?? [];
  check(inputs.length === 1, "Supply --input REPORT.json");
  const reportPath = inputs[0]!;
  const result = await auditDelivery(reportPath, values.before);
  if (values["report-md"]) {
    const rawInput = await readInput(reportPath);
    const rawReport = object(rawInput.value) ? rawInput.value : {};
    await writeExclusiveText(
      values["report-md"],
      formatDeliveryMarkdown(result, rawReport),
    );
  }
  await writeExclusiveJson(values.output, result, writeOpts);
  if (!result.ok) process.exitCode = 1;
}

async function run(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      input: { type: "string", multiple: true },
      "input-dir": { type: "string" },
      "work-dir": { type: "string" },
      "run-id": { type: "string" },
      "max-workers": { type: "string" },
      snapshot: { type: "string" },
      plan: { type: "string" },
      before: { type: "string" },
      directory: { type: "string" },
      output: { type: "string" },
      "report-md": { type: "string" },
      path: { type: "string", multiple: true },
      compact: { type: "boolean" },
      quiet: { type: "boolean" },
      schema: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  const writeOpts: WriteJsonOptions = {
    compact: Boolean(values.compact),
    quiet: Boolean(values.quiet),
  };
  if (values.schema) {
    process.stdout.write(JSON.stringify(deliveryAuditSchema(), null, 2) + "\n");
    return;
  }
  if (values.help || !positionals.length) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  switch (positionals[0]) {
    case "snapshot":
      await runSnapshotCommand(values, writeOpts);
      break;
    case "partition":
      await runPartitionCommand(values, writeOpts);
      break;
    case "merge":
      await runMergeCommand(values, writeOpts);
      break;
    case "verify-naming":
      await runVerifyNamingCommand(values, writeOpts);
      break;
    case "audit":
      await runAuditCommand(values, writeOpts);
      break;
    default:
      check(
        false,
        "Choose snapshot, partition, merge, verify-naming, or audit; see --help",
      );
  }
}

try {
  await run();
} catch (error) {
  const err = error as CodedError;
  process.stderr.write(
    JSON.stringify({
      status: "fail",
      code: err.code ?? "DELIVERY_INPUT",
      message: err.message ?? String(error),
    }) + "\n",
  );
  process.exitCode = 2;
}
