#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { digest, object, readInput, strings } from "./tag-vocabulary.ts";
import {
  readBibliographyRules,
  readBilingualTranslationRules,
  readDeliveryRules,
  readPdfRules,
  type BibliographyRules,
  type BilingualTranslationRules,
  type DeliveryStatusRule,
  type PdfRules,
} from "./skill-rules.ts";
import {
  check,
  formatUnknownValue,
  lstatIfExists,
  writeExclusiveJson,
  type AuditIssue,
  type CodedError,
} from "./audit-shared.ts";
import {
  auditCalibreSidecars,
  snapshotSidecars,
  verifyNamingPlan,
} from "./audit-sidecars.ts";
import {
  auditItemPdfEvidence,
  auditItemTranslationEvidence,
} from "./audit-evidence.ts";

const provenanceNoise =
  /(?:录入本|掃描版|扫描版|自制电子书|自製電子書|未找到\s*ISBN|无\s*ISBN|跳过\s*ISBN|https?:\/\/)/iu;
const japaneseKana = /[\u3040-\u309f\u30a0-\u30ff]{3,}/u;

function validIsbn13(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const digits = value.replace(/[-\s]/gu, "");
  if (!/^97[89]\d{10}$/u.test(digits)) return false;
  const sum = [...digits].reduce(
    (acc, ch, index) => acc + Number(ch) * (index % 2 ? 3 : 1),
    0,
  );
  return sum % 10 === 0;
}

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
  const bytes = await fs.readFile(path.resolve(ref.path)).catch(() => null);
  if (!bytes) {
    return {
      code: "FILE_MISSING",
      item: label,
      role,
      path: ref.path,
    };
  }
  const actual = digest(bytes);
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
    item,
    sourceObj,
    finalObj,
    backupObj,
    stagedObj,
    inPlace,
    label,
    reportStatus,
    statusRule,
  } = context;
  const issues: AuditIssue[] = [];
  if (statusRule?.filesWritten && !item.final) {
    issues.push({ code: "MISSING_FINAL_FILE", item: label });
  }
  if (
    !statusRule?.filesWritten &&
    Boolean(item.final) &&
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

async function auditItemFileChain(
  item: Record<string, unknown>,
  sourceObj: Record<string, unknown>,
  sourcePath: string,
  label: string,
  reportStatus: string,
  statusRule: DeliveryStatusRule | undefined,
  originalDispositions: Record<string, string>,
): Promise<AuditIssue[]> {
  const finalObj = object(item.final) ? item.final : null;
  const backupObj = object(item.backup) ? item.backup : null;
  const stagedObj = object(item.staged) ? item.staged : null;
  const inPlace =
    finalObj !== null &&
    typeof finalObj.path === "string" &&
    path.resolve(finalObj.path) === path.resolve(sourcePath);

  const rawDisposition = item.originalDisposition;
  const issues: AuditIssue[] = [];
  if (rawDisposition !== undefined) {
    if (
      typeof rawDisposition !== "string" ||
      !Object.hasOwn(originalDispositions, rawDisposition)
    ) {
      issues.push({
        code: "UNKNOWN_ORIGINAL_DISPOSITION",
        item: label,
        disposition: formatUnknownValue(rawDisposition),
      });
    }
  }
  const deletedAfterVerification =
    rawDisposition === "deleted-after-verification";
  if (deletedAfterVerification && (reportStatus !== "completed" || !finalObj)) {
    issues.push({
      code: "ORIGINAL_DELETE_REQUIRES_COMPLETED",
      item: label,
      status: reportStatus,
    });
  }

  const hashChecks: Array<[string, unknown]> = [];
  if (!inPlace && !deletedAfterVerification) {
    hashChecks.push(["source", item.source]);
  }
  if (item.backup && !(inPlace && deletedAfterVerification)) {
    hashChecks.push(["backup", item.backup]);
  }
  if (item.staged) hashChecks.push(["staged", item.staged]);
  if (item.final) hashChecks.push(["final", item.final]);

  const hashResults = await Promise.all(
    hashChecks.map(([role, ref]) => verifyFileRefHash(label, role, ref)),
  );
  issues.push(
    ...hashResults.filter((issue): issue is AuditIssue => issue !== null),
  );

  if (deletedAfterVerification) {
    if (
      typeof sourceObj.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(sourceObj.sha256)
    ) {
      issues.push({ code: "INVALID_FILE_REF", item: label, role: "source" });
    }
    if (!inPlace) {
      if (await lstatIfExists(path.resolve(sourcePath))) {
        issues.push({
          code: "ORIGINAL_NOT_DELETED",
          item: label,
          path: sourcePath,
        });
      }
    } else if (backupObj && typeof backupObj.path === "string") {
      if (await lstatIfExists(path.resolve(backupObj.path))) {
        issues.push({
          code: "BACKUP_NOT_DELETED",
          item: label,
          path: backupObj.path,
        });
      }
    }
  }

  issues.push(
    ...auditItemWriteInvariants({
      item,
      sourceObj,
      finalObj,
      backupObj,
      stagedObj,
      inPlace,
      label,
      reportStatus,
      statusRule,
    }),
  );
  return issues;
}

function hasValidAttemptedSources(isbn: Record<string, unknown>): boolean {
  return (
    strings(isbn.attemptedSources) &&
    isbn.attemptedSources.length > 0 &&
    typeof isbn.reason === "string" &&
    Boolean(isbn.reason.trim())
  );
}

function auditItemIsbn(
  isbn: unknown,
  format: string,
  label: string,
  bibRules: BibliographyRules,
): AuditIssue[] {
  if (isbn === undefined) return [];
  if (!object(isbn) || typeof isbn.disposition !== "string") {
    return [
      {
        code: "UNKNOWN_ISBN_DISPOSITION",
        item: label,
        disposition: undefined,
      },
    ];
  }
  const disp = isbn.disposition;
  const rule = Object.hasOwn(bibRules.isbnDispositions, disp)
    ? bibRules.isbnDispositions[disp]
    : undefined;
  if (!rule) {
    return [
      {
        code: "UNKNOWN_ISBN_DISPOSITION",
        item: label,
        disposition: disp,
      },
    ];
  }
  const issues: AuditIssue[] = [];
  if (disp === "skipped-format" && format !== "cbz") {
    issues.push({
      code: "INVALID_SKIPPED_FORMAT_ISBN",
      item: label,
      format,
    });
  }
  if (rule.requiresIsbn && !validIsbn13(isbn.value)) {
    issues.push({
      code: "INVALID_ADOPTED_ISBN",
      item: label,
      value: isbn.value ?? null,
    });
  }
  if (rule.requiresAttemptedSources && !hasValidAttemptedSources(isbn)) {
    issues.push({
      code: "MISSING_ISBN_ATTEMPTED_SOURCES",
      item: label,
    });
  }
  return issues;
}

function auditItemEditionClass(
  item: Record<string, unknown>,
  label: string,
  bibRules: BibliographyRules,
): AuditIssue[] {
  if (item.editionClass === undefined) return [];
  const edClass =
    typeof item.editionClass === "string" ? item.editionClass : "";
  const edRule = Object.hasOwn(bibRules.editionClasses, edClass)
    ? bibRules.editionClasses[edClass]
    : undefined;
  if (!edRule) {
    return [
      {
        code: "UNKNOWN_EDITION_CLASS",
        item: label,
        editionClass: item.editionClass,
      },
    ];
  }
  if (
    edRule.requiresIdentification &&
    (!strings(item.identificationEvidence) ||
      item.identificationEvidence.length === 0)
  ) {
    return [
      {
        code: "MISSING_IDENTIFICATION_EVIDENCE",
        item: label,
        editionClass: item.editionClass,
      },
    ];
  }
  return [];
}

function auditTranslatedJapaneseSynopsis(
  synopsis: Record<string, unknown>,
  label: string,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
  if (
    typeof synopsis.translationSource !== "string" ||
    !synopsis.translationSource.trim()
  ) {
    issues.push({
      code: "MISSING_TRANSLATION_SOURCE",
      item: label,
    });
  }
  if (typeof synopsis.value === "string" && japaneseKana.test(synopsis.value)) {
    issues.push({
      code: "UNTRANSLATED_JAPANESE_SYNOPSIS",
      item: label,
    });
  }
  return issues;
}

function auditItemSynopsis(
  item: Record<string, unknown>,
  label: string,
): AuditIssue[] {
  if (!object(item.synopsis)) return [];
  const issues: AuditIssue[] = [];
  const synopsisValue = item.synopsis.value;
  if (
    typeof synopsisValue === "string" &&
    provenanceNoise.test(synopsisValue)
  ) {
    issues.push({
      code: "SYNOPSIS_CONTAINS_PROVENANCE",
      item: label,
    });
  }
  const bookLang = typeof item.language === "string" ? item.language : "";
  const srcLang =
    typeof item.synopsis.sourceLanguage === "string"
      ? item.synopsis.sourceLanguage
      : "";
  const isLnOrManga =
    item.bookType === "light-novel" || item.bookType === "manga";
  if (isLnOrManga && /^zh(?:-|$)/iu.test(bookLang) && srcLang === "ja") {
    issues.push(...auditTranslatedJapaneseSynopsis(item.synopsis, label));
  }
  if (item.bookType === "ordinary" && item.synopsis.translated === true) {
    issues.push({
      code: "ORDINARY_SYNOPSIS_TRANSLATED",
      item: label,
    });
  }
  return issues;
}

async function auditDeliveryItem(
  rawItem: unknown,
  index: number,
  reportStatus: string,
  statusRule: DeliveryStatusRule | undefined,
  originalDispositions: Record<string, string>,
  bibRules: BibliographyRules,
  pdfRules: PdfRules,
  translationRules: BilingualTranslationRules,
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
    reportStatus,
    statusRule,
    originalDispositions,
  );
  issues.push(
    ...auditItemIsbn(rawItem.isbn, format, label, bibRules),
    ...auditItemEditionClass(rawItem, label, bibRules),
    ...auditItemSynopsis(rawItem, label),
    ...(await auditItemPdfEvidence(rawItem, sourceObj, label, pdfRules)),
    ...(await auditItemTranslationEvidence(
      rawItem,
      sourceObj,
      label,
      translationRules,
    )),
  );
  return issues;
}

async function auditDelivery(reportPath: string, beforePath?: string) {
  const [bibRules, deliveryRules, pdfRules, translationRules, reportInput] =
    await Promise.all([
      readBibliographyRules(),
      readDeliveryRules(),
      readPdfRules(),
      readBilingualTranslationRules(),
      readInput(reportPath),
    ]);
  const report = reportInput.value;
  check(
    object(report) &&
      report.schemaVersion === 1 &&
      typeof report.status === "string" &&
      Array.isArray(report.items),
    "Expected a schemaVersion 1 delivery report with status and items[]",
  );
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
  if (beforePath) {
    issues.push(...(await auditCalibreSidecars(beforePath)));
  }
  const itemIssueGroups = await Promise.all(
    report.items.map((rawItem, index) =>
      auditDeliveryItem(
        rawItem,
        index,
        reportStatus,
        statusRule,
        deliveryRules.originalDispositions,
        bibRules,
        pdfRules,
        translationRules,
      ),
    ),
  );
  issues.push(...itemIssueGroups.flat());

  return {
    schemaVersion: 1,
    operation: "delivery-audit",
    ok: issues.length === 0,
    status: reportStatus,
    report: reportInput.source,
    issues,
  };
}

async function run(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      input: { type: "string" },
      plan: { type: "string" },
      before: { type: "string" },
      directory: { type: "string" },
      output: { type: "string" },
      path: { type: "string", multiple: true },
      help: { type: "boolean" },
    },
  });
  if (values.help || !positionals.length) {
    process.stdout.write(
      [
        "delivery-audit.ts snapshot --path FILE_OR_DIR [--path ...] [--output SNAPSHOT.json]",
        "delivery-audit.ts verify-naming --plan NAMING_PLAN.json [--directory TARGET_DIR] [--output AUDIT.json]",
        "delivery-audit.ts audit --input REPORT.json [--before SNAPSHOT.json] [--output AUDIT.json]",
        "Read-only verification helper; never opens a Calibre database or modifies ebooks.",
        "",
      ].join("\n"),
    );
    return;
  }
  if (positionals[0] === "snapshot") {
    const paths = values.path ?? [];
    check(paths.length > 0, "Supply at least one --path to snapshot");
    const { protectedSidecars } = await readDeliveryRules();
    const entries = await snapshotSidecars(paths, protectedSidecars);
    await writeExclusiveJson(values.output, {
      schemaVersion: 1,
      operation: "calibre-sidecar-snapshot",
      entries,
    });
  } else if (positionals[0] === "verify-naming") {
    check(Boolean(values.plan), "Supply --plan NAMING_PLAN.json");
    const result = await verifyNamingPlan(values.plan!, values.directory);
    await writeExclusiveJson(values.output, result);
    if (!result.ok) process.exitCode = 1;
  } else if (positionals[0] === "audit") {
    check(Boolean(values.input), "Supply --input REPORT.json");
    const result = await auditDelivery(values.input!, values.before);
    await writeExclusiveJson(values.output, result);
    if (!result.ok) process.exitCode = 1;
  } else {
    check(false, "Choose snapshot, verify-naming, or audit; see --help");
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
