import { object } from "./tag-vocabulary.ts";
import type { BilingualTranslationRules } from "./rules.ts";
import {
  readEvidenceJson,
  verifyDiskFileSha256,
  type AuditIssue,
} from "./audit-shared.ts";

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isValidTranslationVerificationEnvelope(
  ver: Record<string, unknown>,
): boolean {
  return (
    ver.kind === "quillbind-translation-verification" &&
    typeof ver.verifierId === "string" &&
    Boolean(ver.verifierId.trim()) &&
    Array.isArray(ver.shards) &&
    ver.shards.length > 0
  );
}

function auditTranslationVerificationShard(
  rawShard: unknown,
  verifierId: string,
  verPath: string,
  label: string,
): AuditIssue[] {
  if (!object(rawShard)) {
    return [
      {
        code: "TRANSLATION_VERIFICATION_INVALID",
        item: label,
        path: verPath,
      },
    ];
  }
  const issues: AuditIssue[] = [];
  const shardId =
    typeof rawShard.shardId === "string" ? rawShard.shardId : "unknown";
  if (
    typeof rawShard.translatedBy === "string" &&
    (rawShard.verifiedBy === rawShard.translatedBy ||
      verifierId === rawShard.translatedBy)
  ) {
    issues.push({
      code: "TRANSLATION_SELF_APPROVAL_FORBIDDEN",
      item: label,
      shardId,
    });
  }
  if (rawShard.status !== "verified") {
    issues.push({
      code: "TRANSLATION_SHARD_UNVERIFIED",
      item: label,
      shardId,
    });
  }
  if (Array.isArray(rawShard.unresolved) && rawShard.unresolved.length > 0) {
    issues.push({
      code: "TRANSLATION_UNRESOLVED_ITEMS",
      item: label,
      shardId,
    });
  }
  return issues;
}

async function auditTranslationVerificationEvidence(
  verPath: unknown,
  label: string,
  expectedSourceSha: string | undefined,
  expectedPlanSha: string | undefined,
  expectedVerSha: string | undefined,
): Promise<AuditIssue[]> {
  if (typeof verPath !== "string") {
    return [{ code: "TRANSLATION_VERIFICATION_MISSING", item: label }];
  }
  const loaded = await readEvidenceJson(verPath);
  if (!loaded.ok) {
    return [
      {
        code: "TRANSLATION_VERIFICATION_INVALID",
        item: label,
        path: verPath,
      },
    ];
  }
  const issues: AuditIssue[] = [];
  if (expectedVerSha && loaded.sha256 !== expectedVerSha) {
    issues.push({
      code: "TRANSLATION_VERIFICATION_HASH_MISMATCH",
      item: label,
      path: verPath,
    });
  }
  const ver = loaded.value;
  if (!isValidTranslationVerificationEnvelope(ver)) {
    issues.push({
      code: "TRANSLATION_VERIFICATION_INVALID",
      item: label,
      path: verPath,
    });
    return issues;
  }
  if (expectedSourceSha && ver.sourceSha256 !== expectedSourceSha) {
    issues.push({
      code: "TRANSLATION_VERIFICATION_SOURCE_MISMATCH",
      item: label,
      path: verPath,
    });
  }
  if (expectedPlanSha && ver.planSha256 !== expectedPlanSha) {
    issues.push({
      code: "TRANSLATION_VERIFICATION_PLAN_MISMATCH",
      item: label,
      path: verPath,
    });
  }
  const verifierId = ver.verifierId as string;
  for (const rawShard of ver.shards as unknown[]) {
    issues.push(
      ...auditTranslationVerificationShard(
        rawShard,
        verifierId,
        verPath,
        label,
      ),
    );
  }
  return issues;
}

async function auditTranslationBuildReport(
  rep: Record<string, unknown>,
  reportPath: string,
  expectedSourceSha: string | undefined,
  expectedFinalSha: string | undefined,
  label: string,
): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];
  if (rep.operation !== "epub-translate-build" || rep.status !== "pass") {
    issues.push({
      code: "TRANSLATION_EVIDENCE_INVALID",
      item: label,
      path: reportPath,
    });
  }
  if (expectedSourceSha && rep.sourceSha256 !== expectedSourceSha) {
    issues.push({
      code: "TRANSLATION_REPORT_SOURCE_MISMATCH",
      item: label,
      path: reportPath,
    });
  }
  if (expectedFinalSha && rep.outputSha256 !== expectedFinalSha) {
    issues.push({
      code: "TRANSLATION_REPORT_OUTPUT_MISMATCH",
      item: label,
      path: reportPath,
    });
  }
  const outDisk = await verifyDiskFileSha256(rep.output, rep.outputSha256);
  if (outDisk !== "ok") {
    issues.push({
      code: "TRANSLATION_REPORT_OUTPUT_MISMATCH",
      item: label,
      path: reportPath,
      reason: outDisk,
    });
  }
  if (rep.reproducible !== true) {
    issues.push({ code: "TRANSLATION_NOT_REPRODUCIBLE", item: label });
  }
  const valObj = object(rep.validation) ? rep.validation : null;
  if (valObj?.status !== "pass") {
    issues.push({ code: "TRANSLATION_VALIDATION_FAILED", item: label });
  }
  return issues;
}

export async function auditItemTranslationEvidence(
  item: Record<string, unknown>,
  sourceObj: Record<string, unknown>,
  label: string,
  translationRules: BilingualTranslationRules,
): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];
  const expectedSourceSha = optionalString(sourceObj.sha256);
  const finalObj = object(item.final) ? item.final : null;
  const expectedFinalSha = optionalString(finalObj?.sha256);

  if (
    item.bilingualTranslation !== undefined &&
    typeof item.translationReport !== "string"
  ) {
    issues.push({
      code: "TRANSLATION_EVIDENCE_REPORT_MISSING",
      item: label,
      role: "translationReport",
    });
  }
  if (typeof item.translationReport !== "string") {
    if (item.translationVerificationReport !== undefined) {
      issues.push(
        ...(await auditTranslationVerificationEvidence(
          item.translationVerificationReport,
          label,
          expectedSourceSha,
          undefined,
          undefined,
        )),
      );
    }
    return issues;
  }

  const loaded = await readEvidenceJson(item.translationReport);
  if (!loaded.ok) {
    issues.push({
      code: "TRANSLATION_EVIDENCE_INVALID",
      item: label,
      path: item.translationReport,
    });
    return issues;
  }
  const rep = loaded.value;
  issues.push(
    ...(await auditTranslationBuildReport(
      rep,
      item.translationReport,
      expectedSourceSha,
      expectedFinalSha,
      label,
    )),
  );
  const verObj = object(rep.verification) ? rep.verification : null;
  const expectedVerSha = optionalString(verObj?.verificationFileSha256);
  const expectedPlanSha = optionalString(rep.planSha256);
  if (
    translationRules.rules["independent-verification"] === "verifier-required"
  ) {
    issues.push(
      ...(await auditTranslationVerificationEvidence(
        item.translationVerificationReport,
        label,
        expectedSourceSha,
        expectedPlanSha,
        expectedVerSha,
      )),
    );
  }
  return issues;
}
