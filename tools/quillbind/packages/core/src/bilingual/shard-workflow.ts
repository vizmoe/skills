import fs from "node:fs/promises";
import path from "node:path";
import { fail } from "../errors.js";
import { readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { json, stable } from "../json.js";
import {
  assertNewOutputDir,
  assertNewOutputPath,
  resolveShardInputFiles,
} from "../shard-common.js";
import {
  BILINGUAL_SCHEMA_VERSION,
  translationGlossarySchema,
  translationPlanSchema,
  translationShardFileSchema,
  type TranslationDiagnostic,
  type TranslationMergedFile,
  type TranslationMergedShardRecord,
  type TranslationPlan,
  type TranslationShardEntry,
  type TranslationShardFile,
  type TranslationUnit,
} from "../bilingual-model.js";
import { reconcileMarkers } from "../bilingual-markers.js";
import { planTranslationShards, validateLedgerRowState } from "./plan.js";
import {
  compileTranslationShardMarkdown,
  renderTranslationShardMarkdown,
} from "./shard-markdown.js";

export function computeShardContentSha256(
  shardId: string,
  entries: readonly TranslationShardEntry[],
): string {
  const ordered = [...entries]
    .map((entry) => ({
      unitId: entry.unitId,
      translation: entry.translation,
    }))
    .sort((a, b) => a.unitId.localeCompare(b.unitId, "en"));
  return sha256(stable({ shardId, entries: ordered }));
}

export function activePlanUnits(plan: TranslationPlan): {
  activeUnits: TranslationUnit[];
  skippedUserChars: number;
} {
  const undecided: string[] = [];
  const invalidStates: string[] = [];
  const actionByKey = new Map<string, "translate" | "skip">();

  for (const row of plan.ledger) {
    const stateErr = validateLedgerRowState(row);
    if (stateErr) invalidStates.push(stateErr);
    if (row.action === null) {
      undecided.push(row.key);
    } else {
      actionByKey.set(row.key, row.action);
    }
  }
  if (invalidStates.length > 0) {
    fail(
      "TRANSLATION_PLAN_INVALID",
      `Invalid classification ledger row(s): ${invalidStates.join("; ")}`,
      invalidStates,
    );
  }
  if (undecided.length > 0) {
    fail(
      "TRANSLATION_PLAN_UNDECIDED",
      `${undecided.length} signature(s) still have action=null; classify every signature before sharding: ${undecided.join(", ")}`,
      undecided,
    );
  }

  const activeUnits: TranslationUnit[] = [];
  let skippedUserChars = 0;
  for (const unit of plan.units) {
    const action = actionByKey.get(unit.signature);
    if (action === "skip") {
      skippedUserChars += unit.sourceChars;
      continue;
    }
    activeUnits.push(unit);
  }
  if (activeUnits.length === 0) {
    fail(
      "TRANSLATION_PLAN_EMPTY",
      "No translatable units remain after applying ledger decisions",
    );
  }
  return { activeUnits, skippedUserChars };
}

export async function initTranslationShards(
  planFile: string,
  outputDir: string,
  options: {
    format?: "md" | "json";
    glossary?: string;
    tokenBudget?: number;
  } = {},
): Promise<{
  status: "pass";
  operation: "epub-translate-shard-init";
  outputDir: string;
  format: "md" | "json";
  planSha256: string;
  glossarySha256?: string;
  shards: {
    id: string;
    file: string;
    unitCount: number;
    estimatedTokens: number;
  }[];
  indexPath: string;
}> {
  const format = options.format ?? "md";
  const resolvedOut = await assertNewOutputDir(
    outputDir,
    `Refusing to overwrite existing translation shards directory: ${path.resolve(outputDir)}`,
  );
  const resolvedPlan = path.resolve(planFile);
  const planBytes = await readSourceFile(resolvedPlan);
  const planSha256 = sha256(planBytes);
  const parsedPlan = translationPlanSchema.safeParse(
    JSON.parse(planBytes.toString("utf8")),
  );
  if (!parsedPlan.success) {
    fail("TRANSLATION_PLAN_INVALID", parsedPlan.error.message);
  }
  const plan = parsedPlan.data;
  const { activeUnits } = activePlanUnits(plan);

  let glossarySha256: string | undefined;
  if (options.glossary) {
    const gBytes = await readSourceFile(path.resolve(options.glossary));
    const parsedGlossary = translationGlossarySchema.safeParse(
      JSON.parse(gBytes.toString("utf8")),
    );
    if (!parsedGlossary.success) {
      fail("TRANSLATION_GLOSSARY_INVALID", parsedGlossary.error.message);
    }
    glossarySha256 = sha256(gBytes);
  }

  const unitById = new Map(activeUnits.map((u) => [u.id, u]));
  const shardPlans = planTranslationShards(
    activeUnits,
    options.tokenBudget ?? plan.tokenBudget,
  );
  await fs.mkdir(resolvedOut, { recursive: true });

  const outputs: {
    id: string;
    file: string;
    unitCount: number;
    estimatedTokens: number;
  }[] = [];

  for (const shardPlan of shardPlans) {
    const units = shardPlan.unitIds
      .map((id) => unitById.get(id))
      .filter((u): u is TranslationUnit => Boolean(u));
    const filePath = path.join(resolvedOut, `${shardPlan.id}.${format}`);
    if (format === "md") {
      const md = renderTranslationShardMarkdown({
        shardId: shardPlan.id,
        plan,
        planSha256,
        units,
        glossarySha256,
      });
      await fs.writeFile(filePath, md, { flag: "wx" });
    } else {
      const payload: TranslationShardFile = {
        schemaVersion: BILINGUAL_SCHEMA_VERSION,
        kind: "quillbind-translation-shard",
        shardId: shardPlan.id,
        sourceSha256: plan.source.sha256,
        planSha256,
        sourceLanguage: plan.source.sourceLanguage,
        targetLanguage: plan.targetLanguage,
        mode: plan.mode,
        ...(glossarySha256 ? { glossarySha256 } : {}),
        translatedBy: "",
        entries: units.map((u) => ({
          unitId: u.id,
          sourceText: u.sourceText,
          translation: "",
        })),
        unresolved: [],
      };
      await json(filePath, payload);
    }
    outputs.push({
      id: shardPlan.id,
      file: filePath,
      unitCount: units.length,
      estimatedTokens: shardPlan.estimatedTokens,
    });
  }

  const indexPath = path.join(resolvedOut, "shards-index.json");
  await json(indexPath, {
    schemaVersion: BILINGUAL_SCHEMA_VERSION,
    kind: "quillbind-translation-shards-index",
    sourceSha256: plan.source.sha256,
    planPath: resolvedPlan,
    planSha256,
    ...(glossarySha256 ? { glossarySha256 } : {}),
    format,
    shards: outputs,
  });

  return {
    status: "pass",
    operation: "epub-translate-shard-init",
    outputDir: resolvedOut,
    format,
    planSha256,
    ...(glossarySha256 ? { glossarySha256 } : {}),
    shards: outputs,
    indexPath,
  };
}

async function resolveShardFiles(shardInput: string): Promise<string[]> {
  return resolveShardInputFiles(shardInput, {
    missingMessage: (resolved) =>
      `Translation shard path does not exist: ${resolved}`,
    emptyMessage: "No translation shard .md or .json files found",
  });
}

async function loadShardFile(file: string): Promise<{
  shard?: TranslationShardFile;
  diagnostics: TranslationDiagnostic[];
}> {
  const text = await fs.readFile(file, "utf8");
  if (file.endsWith(".md")) {
    return compileTranslationShardMarkdown(text, file);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {
      diagnostics: [
        {
          code: "TRANSLATION_SHARD_JSON_SYNTAX",
          severity: "error",
          file,
          line: 1,
          message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }
  const parsed = translationShardFileSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      diagnostics: parsed.error.issues.map((issue) => ({
        code: "TRANSLATION_SHARD_SCHEMA",
        severity: "error" as const,
        file,
        message: `${issue.path.join(".")}: ${issue.message}`,
      })),
    };
  }
  return { shard: parsed.data, diagnostics: [] };
}

export async function validateTranslationShard(
  shardInput: string,
  options: { plan?: string; allowUntranslated?: boolean } = {},
): Promise<{
  status: "pass" | "fail";
  operation: "epub-translate-validate-shard";
  filesChecked: number;
  shardCount: number;
  unitCount: number;
  diagnostics: TranslationDiagnostic[];
}> {
  const files = await resolveShardFiles(shardInput);
  const diagnostics: TranslationDiagnostic[] = [];
  let plan: TranslationPlan | undefined;
  let expectedPlanSha: string | undefined;
  let activeUnitById: Map<string, TranslationUnit> | undefined;

  if (options.plan) {
    const planBytes = await readSourceFile(path.resolve(options.plan));
    expectedPlanSha = sha256(planBytes);
    const parsed = translationPlanSchema.safeParse(
      JSON.parse(planBytes.toString("utf8")),
    );
    if (!parsed.success) {
      fail("TRANSLATION_PLAN_INVALID", parsed.error.message);
    }
    plan = parsed.data;
    const { activeUnits } = activePlanUnits(plan);
    activeUnitById = new Map(activeUnits.map((u) => [u.id, u]));
  }

  const seenShardIds = new Set<string>();
  const seenUnitIds = new Set<string>();
  let shardCount = 0;
  let unitCount = 0;

  for (const file of files) {
    const loaded = await loadShardFile(file);
    diagnostics.push(...loaded.diagnostics);
    const shard = loaded.shard;
    if (!shard) continue;
    shardCount += 1;

    if (seenShardIds.has(shard.shardId)) {
      diagnostics.push({
        code: "TRANSLATION_SHARD_DUPLICATE",
        severity: "error",
        file,
        shardId: shard.shardId,
        message: `Duplicate shardId "${shard.shardId}"`,
      });
    } else {
      seenShardIds.add(shard.shardId);
    }

    if (!options.allowUntranslated && !shard.translatedBy.trim()) {
      diagnostics.push({
        code: "TRANSLATION_WORKER_MISSING",
        severity: "error",
        file,
        shardId: shard.shardId,
        message: `Shard "${shard.shardId}" must record a non-empty translatedBy worker identity`,
      });
    }

    if (plan && expectedPlanSha) {
      if (shard.sourceSha256 !== plan.source.sha256) {
        diagnostics.push({
          code: "TRANSLATION_SOURCE_MISMATCH",
          severity: "error",
          file,
          shardId: shard.shardId,
          message: "Shard sourceSha256 does not match plan source",
        });
      }
      if (shard.planSha256 !== expectedPlanSha) {
        diagnostics.push({
          code: "TRANSLATION_PLAN_MISMATCH",
          severity: "error",
          file,
          shardId: shard.shardId,
          message: "Shard planSha256 does not match current plan file",
        });
      }
    }

    for (const entry of shard.entries) {
      unitCount += 1;
      if (seenUnitIds.has(entry.unitId)) {
        diagnostics.push({
          code: "TRANSLATION_UNIT_DUPLICATE",
          severity: "error",
          file,
          shardId: shard.shardId,
          unitId: entry.unitId,
          message: `Unit "${entry.unitId}" appears in multiple shards`,
        });
      } else {
        seenUnitIds.add(entry.unitId);
      }

      if (!options.allowUntranslated && !entry.translation.trim()) {
        diagnostics.push({
          code: "TRANSLATION_UNIT_EMPTY",
          severity: "error",
          file,
          shardId: shard.shardId,
          unitId: entry.unitId,
          message: `Unit "${entry.unitId}" has an empty translation`,
        });
      }

      if (activeUnitById) {
        const planUnit = activeUnitById.get(entry.unitId);
        if (!planUnit) {
          diagnostics.push({
            code: "TRANSLATION_UNIT_UNKNOWN",
            severity: "error",
            file,
            shardId: shard.shardId,
            unitId: entry.unitId,
            message: `Unit "${entry.unitId}" is not an active translatable unit in the plan`,
          });
        } else if (entry.translation.trim()) {
          const rec = reconcileMarkers(
            planUnit.sourceText,
            entry.translation,
            planUnit.markers.map((m) => m.token),
          );
          if (rec.missing.length > 0) {
            diagnostics.push({
              code: "TRANSLATION_MARKER_MISSING",
              severity: "warning",
              file,
              shardId: shard.shardId,
              unitId: entry.unitId,
              message: `Unit "${entry.unitId}" omitted inline marker(s): ${rec.missing.join(", ")}`,
            });
          }
          if (rec.invented.length > 0) {
            diagnostics.push({
              code: "TRANSLATION_MARKER_INVENTED",
              severity: "warning",
              file,
              shardId: shard.shardId,
              unitId: entry.unitId,
              message: `Unit "${entry.unitId}" contains invented inline marker(s): ${rec.invented.join(", ")}`,
            });
          }
        }
      }
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === "error");
  return {
    status: hasErrors ? "fail" : "pass",
    operation: "epub-translate-validate-shard",
    filesChecked: files.length,
    shardCount,
    unitCount,
    diagnostics,
  };
}

export async function mergeTranslationShards(
  planFile: string,
  shardsInput: string,
  outputFile: string,
): Promise<{
  status: "pass";
  operation: "epub-translate-merge";
  outputPath: string;
  planSha256: string;
  shardCount: number;
  unitCount: number;
  shards: TranslationMergedShardRecord[];
}> {
  const resolvedOut = await assertNewOutputPath(
    outputFile,
    `Refusing to overwrite existing merged translations file: ${path.resolve(outputFile)}`,
  );
  const resolvedPlan = path.resolve(planFile);
  const planBytes = await readSourceFile(resolvedPlan);
  const planSha256 = sha256(planBytes);
  const parsedPlan = translationPlanSchema.safeParse(
    JSON.parse(planBytes.toString("utf8")),
  );
  if (!parsedPlan.success) {
    fail("TRANSLATION_PLAN_INVALID", parsedPlan.error.message);
  }
  const plan = parsedPlan.data;
  const { activeUnits } = activePlanUnits(plan);
  const activeIds = new Set(activeUnits.map((u) => u.id));

  const validation = await validateTranslationShard(shardsInput, {
    plan: resolvedPlan,
  });
  const valErrors = validation.diagnostics.filter(
    (d) => d.severity === "error",
  );
  if (valErrors.length > 0) {
    fail(
      valErrors[0].code,
      valErrors.map((d) => d.message).join("; "),
      valErrors,
    );
  }

  const files = await resolveShardFiles(shardsInput);
  const shardRecords: TranslationMergedShardRecord[] = [];
  const translations: Record<string, string> = {};
  let glossarySha256: string | undefined;

  for (const file of files) {
    const loaded = await loadShardFile(file);
    if (!loaded.shard) continue;
    const shard = loaded.shard;
    if (shard.glossarySha256) {
      if (glossarySha256 && glossarySha256 !== shard.glossarySha256) {
        fail(
          "TRANSLATION_GLOSSARY_MISMATCH",
          `Shard "${shard.shardId}" references a different glossarySha256`,
        );
      }
      glossarySha256 = shard.glossarySha256;
    }
    const unitIds: string[] = [];
    for (const entry of shard.entries) {
      translations[entry.unitId] = entry.translation;
      unitIds.push(entry.unitId);
    }
    shardRecords.push({
      shardId: shard.shardId,
      translatedBy: shard.translatedBy.trim(),
      unitIds,
      contentSha256: computeShardContentSha256(shard.shardId, shard.entries),
      unresolved: shard.unresolved,
    });
  }

  const missingUnits = [...activeIds].filter((id) => !(id in translations));
  if (missingUnits.length > 0) {
    fail(
      "TRANSLATION_SHARDS_INCOMPLETE",
      `Missing translations for ${missingUnits.length} active unit(s): ${missingUnits.slice(0, 10).join(", ")}`,
      missingUnits,
    );
  }

  shardRecords.sort((a, b) => a.shardId.localeCompare(b.shardId, "en"));
  const merged: TranslationMergedFile = {
    schemaVersion: BILINGUAL_SCHEMA_VERSION,
    kind: "quillbind-translation-merged",
    sourceSha256: plan.source.sha256,
    planSha256,
    sourceLanguage: plan.source.sourceLanguage,
    targetLanguage: plan.targetLanguage,
    mode: plan.mode,
    ...(glossarySha256 ? { glossarySha256 } : {}),
    shards: shardRecords,
    translations,
  };
  await json(resolvedOut, merged);

  return {
    status: "pass",
    operation: "epub-translate-merge",
    outputPath: resolvedOut,
    planSha256,
    shardCount: shardRecords.length,
    unitCount: Object.keys(translations).length,
    shards: shardRecords,
  };
}
