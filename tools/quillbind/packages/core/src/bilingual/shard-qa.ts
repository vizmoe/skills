import path from "node:path";
import { fail } from "../errors.js";
import { readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { readJson } from "../json.js";
import { isDistinctActor } from "../shard-common.js";
import {
  translationGlossarySchema,
  translationMergedFileSchema,
  translationPlanSchema,
  translationVerificationFileSchema,
  type TranslationDiagnostic,
  type TranslationGlossary,
  type TranslationMergedFile,
  type TranslationPlan,
  type TranslationUnit,
  type TranslationVerificationFile,
} from "../bilingual-model.js";
import { reconcileMarkers } from "../bilingual-markers.js";
import { activePlanUnits } from "./shard-workflow.js";

const SHIFT_DIGIT_RUN_RE = /\d{2,}/gu;
const SHIFT_MIN_WITNESSES = 2;

function baseLanguage(lang: string): string {
  return lang.trim().toLowerCase().split("-")[0] ?? "";
}

function countLetterChars(text: string): number {
  return (text.match(/\p{L}/gu) ?? []).length;
}

function checkTargetScriptMismatch(
  targetLanguage: string,
  translation: string,
): boolean {
  const plain = translation.replace(/⟦[^⟦⟧\s]{1,32}⟧/gu, "").trim();
  if (plain.length < 20) return false;
  const base = baseLanguage(targetLanguage);
  if (base === "zh") return !/\p{Script=Han}/u.test(plain);
  if (base === "ja")
    return !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(
      plain,
    );
  if (base === "ko") return !/\p{Script=Hangul}/u.test(plain);
  if (base === "ar") return !/\p{Script=Arabic}/u.test(plain);
  return false;
}

function detectShardNumericSlotShift(
  shardUnits: readonly TranslationUnit[],
  translations: Record<string, string>,
): { witnesses: number; examples: string[] } {
  const srcDigits = shardUnits.map(
    (u) => new Set(u.sourceText.match(SHIFT_DIGIT_RUN_RE) ?? []),
  );
  const tgtDigits = shardUnits.map(
    (u) => new Set((translations[u.id] ?? "").match(SHIFT_DIGIT_RUN_RE) ?? []),
  );
  let witnesses = 0;
  const examples: string[] = [];
  for (let i = 0; i < shardUnits.length; i++) {
    for (const num of srcDigits[i]) {
      if (tgtDigits[i].has(num)) continue;
      const shiftedPrev =
        i > 0 && !srcDigits[i - 1].has(num) && tgtDigits[i - 1].has(num);
      const shiftedNext =
        i + 1 < shardUnits.length &&
        !srcDigits[i + 1].has(num) &&
        tgtDigits[i + 1].has(num);
      if (shiftedPrev || shiftedNext) {
        witnesses += 1;
        if (examples.length < 5) {
          examples.push(`${shardUnits[i].id}(${num})`);
        }
      }
    }
  }
  return { witnesses, examples };
}

/** Verify independent read-only verifier records against merged translations. */
export function verifyTranslationRecords(
  merged: TranslationMergedFile,
  verification?: TranslationVerificationFile,
): TranslationDiagnostic[] {
  const diagnostics: TranslationDiagnostic[] = [];
  for (const shard of merged.shards) {
    if (shard.unresolved.length > 0) {
      diagnostics.push({
        code: "TRANSLATION_UNRESOLVED_ITEMS",
        severity: "error",
        shardId: shard.shardId,
        message: `Shard "${shard.shardId}" still has ${shard.unresolved.length} unresolved item(s)`,
      });
    }
  }
  if (!verification) {
    diagnostics.push({
      code: "TRANSLATION_VERIFICATION_REQUIRED",
      severity: "error",
      message:
        "Independent verifier record (quillbind-translation-verification) is required before building",
    });
    return diagnostics;
  }
  if (verification.sourceSha256 !== merged.sourceSha256) {
    diagnostics.push({
      code: "TRANSLATION_SOURCE_MISMATCH",
      severity: "error",
      message: "Verification sourceSha256 does not match merged translations",
    });
  }
  if (verification.planSha256 !== merged.planSha256) {
    diagnostics.push({
      code: "TRANSLATION_PLAN_MISMATCH",
      severity: "error",
      message: "Verification planSha256 does not match merged translations",
    });
  }
  const byShard = new Map(verification.shards.map((s) => [s.shardId, s]));
  for (const shard of merged.shards) {
    const rec = byShard.get(shard.shardId);
    if (!rec) {
      diagnostics.push({
        code: "TRANSLATION_VERIFICATION_REQUIRED",
        severity: "error",
        shardId: shard.shardId,
        message: `Missing verification entry for shard "${shard.shardId}"`,
      });
      continue;
    }
    if (
      !isDistinctActor(shard.translatedBy, rec.verifiedBy) ||
      !isDistinctActor(rec.translatedBy, rec.verifiedBy) ||
      !isDistinctActor(shard.translatedBy, verification.verifierId)
    ) {
      diagnostics.push({
        code: "TRANSLATION_SELF_APPROVAL_FORBIDDEN",
        severity: "error",
        shardId: shard.shardId,
        message: `Shard "${shard.shardId}" cannot be verified by its translator "${shard.translatedBy}"`,
      });
    }
    if (rec.contentSha256 !== shard.contentSha256) {
      diagnostics.push({
        code: "TRANSLATION_VERIFICATION_STALE",
        severity: "error",
        shardId: shard.shardId,
        message: `Shard "${shard.shardId}" contentSha256 changed after verification`,
      });
    }
    if (rec.status !== "verified") {
      diagnostics.push({
        code: "TRANSLATION_SHARD_REJECTED",
        severity: "error",
        shardId: shard.shardId,
        message: `Shard "${shard.shardId}" has verification status "${rec.status}"`,
      });
    }
    if (rec.unresolved.length > 0) {
      diagnostics.push({
        code: "TRANSLATION_UNRESOLVED_ITEMS",
        severity: "error",
        shardId: shard.shardId,
        message: `Verification for shard "${shard.shardId}" still lists ${rec.unresolved.length} unresolved item(s)`,
      });
    }
  }
  return diagnostics;
}

export function assertTranslationVerified(
  merged: TranslationMergedFile,
  verification?: TranslationVerificationFile,
): void {
  const issues = verifyTranslationRecords(merged, verification).filter(
    (d) => d.severity === "error",
  );
  if (issues.length > 0) {
    fail(issues[0].code, issues.map((d) => d.message).join("; "), issues);
  }
}

export async function checkTranslationMerged(
  mergedFile: string,
  options: {
    plan?: string;
    glossary?: string;
    verification?: string;
  } = {},
): Promise<{
  status: "pass" | "fail";
  operation: "epub-translate-check";
  sourceSha256: string;
  planSha256: string;
  shardCount: number;
  unitCount: number;
  signals: {
    missingUnits: number;
    echoSuspects: number;
    markerIssues: number;
    numericShiftShards: number;
    scriptMismatches: number;
    glossaryDrifts: number;
  };
  diagnostics: TranslationDiagnostic[];
}> {
  const merged = translationMergedFileSchema.parse(
    await readJson<unknown>(path.resolve(mergedFile)),
  );
  let plan: TranslationPlan | undefined;
  let planSha256: string | undefined;
  if (options.plan) {
    const planBytes = await readSourceFile(path.resolve(options.plan));
    planSha256 = sha256(planBytes);
    plan = translationPlanSchema.parse(JSON.parse(planBytes.toString("utf8")));
  }
  let glossary: TranslationGlossary | undefined;
  if (options.glossary) {
    const gBytes = await readSourceFile(path.resolve(options.glossary));
    glossary = translationGlossarySchema.parse(
      JSON.parse(gBytes.toString("utf8")),
    );
  }
  let verification: TranslationVerificationFile | undefined;
  if (options.verification) {
    verification = translationVerificationFileSchema.parse(
      await readJson<unknown>(path.resolve(options.verification)),
    );
  }

  const diagnostics: TranslationDiagnostic[] = [];
  const signals = {
    missingUnits: 0,
    echoSuspects: 0,
    markerIssues: 0,
    numericShiftShards: 0,
    scriptMismatches: 0,
    glossaryDrifts: 0,
  };

  if (plan && planSha256) {
    if (merged.planSha256 !== planSha256) {
      diagnostics.push({
        code: "TRANSLATION_PLAN_MISMATCH",
        severity: "error",
        message: "Merged translations planSha256 does not match provided plan",
      });
    }
    const { activeUnits } = activePlanUnits(plan);
    const unitById = new Map(activeUnits.map((u) => [u.id, u]));
    const differentLang =
      baseLanguage(plan.source.sourceLanguage) !==
      baseLanguage(plan.targetLanguage);

    for (const shard of merged.shards) {
      const shardUnits = shard.unitIds
        .map((id) => unitById.get(id))
        .filter((u): u is TranslationUnit => Boolean(u));
      const shift = detectShardNumericSlotShift(
        shardUnits,
        merged.translations,
      );
      if (shift.witnesses >= SHIFT_MIN_WITNESSES) {
        signals.numericShiftShards += 1;
        diagnostics.push({
          code: "TRANSLATION_NUMERIC_SHIFT",
          severity: "warning",
          shardId: shard.shardId,
          message: `Possible slot shift in shard "${shard.shardId}" (${shift.witnesses} shifted numbers: ${shift.examples.join(", ")})`,
        });
      }
    }

    for (const unit of activeUnits) {
      const translated = merged.translations[unit.id];
      if (typeof translated !== "string" || !translated.trim()) {
        signals.missingUnits += 1;
        diagnostics.push({
          code: "TRANSLATION_UNIT_MISSING",
          severity: "error",
          unitId: unit.id,
          message: `Missing or blank translation for unit "${unit.id}"`,
        });
        continue;
      }
      const rec = reconcileMarkers(
        unit.sourceText,
        translated,
        unit.markers.map((m) => m.token),
      );
      if (rec.missing.length > 0 || rec.invented.length > 0) {
        signals.markerIssues += 1;
        diagnostics.push({
          code:
            rec.missing.length > 0
              ? "TRANSLATION_MARKER_MISSING"
              : "TRANSLATION_MARKER_INVENTED",
          severity: "warning",
          unitId: unit.id,
          message: `Unit "${unit.id}" marker drift (missing: ${rec.missing.join(", ") || "none"}; invented: ${rec.invented.join(", ") || "none"})`,
        });
      }
      if (
        differentLang &&
        countLetterChars(unit.sourceText) >= 12 &&
        translated.replace(/\s+/gu, " ").trim() ===
          unit.sourceText.replace(/\s+/gu, " ").trim()
      ) {
        signals.echoSuspects += 1;
        diagnostics.push({
          code: "TRANSLATION_ECHO_SUSPECT",
          severity: "warning",
          unitId: unit.id,
          message: `Unit "${unit.id}" translation is byte-identical to source text`,
        });
      }
      if (checkTargetScriptMismatch(plan.targetLanguage, translated)) {
        signals.scriptMismatches += 1;
        diagnostics.push({
          code: "TRANSLATION_SCRIPT_MISMATCH",
          severity: "warning",
          unitId: unit.id,
          message: `Unit "${unit.id}" translation lacks expected script for target language "${plan.targetLanguage}"`,
        });
      }
      if (glossary) {
        const lowerSource = unit.sourceText.toLowerCase();
        const lowerTarget = translated.toLowerCase();
        for (const term of glossary.terms) {
          if (
            lowerSource.includes(term.source.toLowerCase()) &&
            !lowerTarget.includes(term.target.toLowerCase())
          ) {
            signals.glossaryDrifts += 1;
            diagnostics.push({
              code: "TRANSLATION_GLOSSARY_DRIFT",
              severity: "warning",
              unitId: unit.id,
              message: `Unit "${unit.id}" contains glossary term "${term.source}" without expected target "${term.target}"`,
            });
          }
        }
      }
    }
  } else {
    for (const shard of merged.shards) {
      for (const unitId of shard.unitIds) {
        if (!merged.translations[unitId]?.trim()) {
          signals.missingUnits += 1;
          diagnostics.push({
            code: "TRANSLATION_UNIT_MISSING",
            severity: "error",
            shardId: shard.shardId,
            unitId,
            message: `Missing or blank translation for unit "${unitId}"`,
          });
        }
      }
    }
  }

  if (verification) {
    diagnostics.push(...verifyTranslationRecords(merged, verification));
  } else {
    for (const shard of merged.shards) {
      if (shard.unresolved.length > 0) {
        diagnostics.push({
          code: "TRANSLATION_UNRESOLVED_ITEMS",
          severity: "error",
          shardId: shard.shardId,
          message: `Shard "${shard.shardId}" has ${shard.unresolved.length} unresolved item(s)`,
        });
      }
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === "error");
  return {
    status: hasErrors ? "fail" : "pass",
    operation: "epub-translate-check",
    sourceSha256: merged.sourceSha256,
    planSha256: merged.planSha256,
    shardCount: merged.shards.length,
    unitCount: Object.keys(merged.translations).length,
    signals,
    diagnostics,
  };
}
