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
  type TranslationShardPlan,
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

async function writeTranslationShardFile(options: {
  shardPlan: TranslationShardPlan;
  unitById: ReadonlyMap<string, TranslationUnit>;
  resolvedOut: string;
  format: "md" | "json";
  plan: TranslationPlan;
  planSha256: string;
  glossarySha256?: string;
}): Promise<{
  id: string;
  file: string;
  unitCount: number;
  estimatedTokens: number;
}> {
  const {
    shardPlan,
    unitById,
    resolvedOut,
    format,
    plan,
    planSha256,
    glossarySha256,
  } = options;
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
  return {
    id: shardPlan.id,
    file: filePath,
    unitCount: units.length,
    estimatedTokens: shardPlan.estimatedTokens,
  };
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

  const outputs = await Promise.all(
    shardPlans.map((shardPlan) =>
      writeTranslationShardFile({
        shardPlan,
        unitById,
        resolvedOut,
        format,
        plan,
        planSha256,
        glossarySha256,
      }),
    ),
  );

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

async function loadValidationPlanContext(planFile: string): Promise<{
  plan: TranslationPlan;
  expectedPlanSha: string;
  activeUnitById: Map<string, TranslationUnit>;
}> {
  const planBytes = await readSourceFile(path.resolve(planFile));
  const expectedPlanSha = sha256(planBytes);
  const parsed = translationPlanSchema.safeParse(
    JSON.parse(planBytes.toString("utf8")),
  );
  if (!parsed.success) {
    fail("TRANSLATION_PLAN_INVALID", parsed.error.message);
  }
  const plan = parsed.data;
  const { activeUnits } = activePlanUnits(plan);
  return {
    plan,
    expectedPlanSha,
    activeUnitById: new Map(activeUnits.map((u) => [u.id, u])),
  };
}

function validateShardHeader(options: {
  file: string;
  shard: TranslationShardFile;
  seenShardIds: Set<string>;
  allowUntranslated: boolean;
  plan?: TranslationPlan;
  expectedPlanSha?: string;
  diagnostics: TranslationDiagnostic[];
}): void {
  const {
    file,
    shard,
    seenShardIds,
    allowUntranslated,
    plan,
    expectedPlanSha,
    diagnostics,
  } = options;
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

  if (!allowUntranslated && !shard.translatedBy.trim()) {
    diagnostics.push({
      code: "TRANSLATION_WORKER_MISSING",
      severity: "error",
      file,
      shardId: shard.shardId,
      message: `Shard "${shard.shardId}" must record a non-empty translatedBy worker identity`,
    });
  }

  if (!plan || !expectedPlanSha) return;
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

function validateEntryAgainstPlan(options: {
  file: string;
  shardId: string;
  entry: TranslationShardEntry;
  activeUnitById: ReadonlyMap<string, TranslationUnit>;
  diagnostics: TranslationDiagnostic[];
}): void {
  const { file, shardId, entry, activeUnitById, diagnostics } = options;
  const planUnit = activeUnitById.get(entry.unitId);
  if (!planUnit) {
    diagnostics.push({
      code: "TRANSLATION_UNIT_UNKNOWN",
      severity: "error",
      file,
      shardId,
      unitId: entry.unitId,
      message: `Unit "${entry.unitId}" is not an active translatable unit in the plan`,
    });
    return;
  }
  if (!entry.translation.trim()) return;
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
      shardId,
      unitId: entry.unitId,
      message: `Unit "${entry.unitId}" omitted inline marker(s): ${rec.missing.join(", ")}`,
    });
  }
  if (rec.invented.length > 0) {
    diagnostics.push({
      code: "TRANSLATION_MARKER_INVENTED",
      severity: "warning",
      file,
      shardId,
      unitId: entry.unitId,
      message: `Unit "${entry.unitId}" contains invented inline marker(s): ${rec.invented.join(", ")}`,
    });
  }
}

function validateShardEntries(options: {
  file: string;
  shard: TranslationShardFile;
  seenUnitIds: Set<string>;
  allowUntranslated: boolean;
  activeUnitById?: ReadonlyMap<string, TranslationUnit>;
  diagnostics: TranslationDiagnostic[];
}): number {
  const {
    file,
    shard,
    seenUnitIds,
    allowUntranslated,
    activeUnitById,
    diagnostics,
  } = options;
  let count = 0;
  for (const entry of shard.entries) {
    count += 1;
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

    if (!allowUntranslated && !entry.translation.trim()) {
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
      validateEntryAgainstPlan({
        file,
        shardId: shard.shardId,
        entry,
        activeUnitById,
        diagnostics,
      });
    }
  }
  return count;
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
  const planCtx = options.plan
    ? await loadValidationPlanContext(options.plan)
    : undefined;
  const allowUntranslated = Boolean(options.allowUntranslated);

  const loadedFiles = await Promise.all(
    files.map(async (file) => ({ file, loaded: await loadShardFile(file) })),
  );

  const seenShardIds = new Set<string>();
  const seenUnitIds = new Set<string>();
  let shardCount = 0;
  let unitCount = 0;

  for (const { file, loaded } of loadedFiles) {
    diagnostics.push(...loaded.diagnostics);
    const shard = loaded.shard;
    if (!shard) continue;
    shardCount += 1;
    validateShardHeader({
      file,
      shard,
      seenShardIds,
      allowUntranslated,
      plan: planCtx?.plan,
      expectedPlanSha: planCtx?.expectedPlanSha,
      diagnostics,
    });
    unitCount += validateShardEntries({
      file,
      shard,
      seenUnitIds,
      allowUntranslated,
      activeUnitById: planCtx?.activeUnitById,
      diagnostics,
    });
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

function mergeGlossarySha(
  current: string | undefined,
  shard: TranslationShardFile,
): string | undefined {
  if (!shard.glossarySha256) return current;
  if (current && current !== shard.glossarySha256) {
    fail(
      "TRANSLATION_GLOSSARY_MISMATCH",
      `Shard "${shard.shardId}" references a different glossarySha256`,
    );
  }
  return shard.glossarySha256;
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

  const loadedFiles = await Promise.all(
    files.map((file) => loadShardFile(file)),
  );
  for (const loaded of loadedFiles) {
    if (!loaded.shard) continue;
    const shard = loaded.shard;
    glossarySha256 = mergeGlossarySha(glossarySha256, shard);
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
