import path from "node:path";
import { inspectBytes } from "../epub.js";
import { validLanguage } from "../config.js";
import { fail } from "../errors.js";
import { readSourceFile } from "../files.js";
import { json } from "../json.js";
import { assertNewOutputPath } from "../shard-common.js";
import { elements, NS } from "../xml.js";
import {
  BILINGUAL_SCHEMA_VERSION,
  DEFAULT_TRANSLATION_EXCLUDE_TAGS,
  TRANSLATION_SKIP_REASONS,
  type TranslationCoverage,
  type TranslationLedgerRow,
  type TranslationMode,
  type TranslationPlan,
  type TranslationShardPlan,
  type TranslationUnit,
} from "../bilingual-model.js";
import { MarkerOrdinalSupply } from "../bilingual-markers.js";
import { extractBookDisplayProfile } from "./css-display.js";
import {
  assertTranslatableEpub,
  selectTargetDocuments,
  walkBlockElement,
  type PartitionAccumulator,
} from "./partition.js";

const SIGNATURE_SAMPLE_CAP = 5;
const SAMPLE_MAX_CHARS = 100;

export const DEFAULT_TRANSLATION_TOKEN_BUDGET = 6000;

function stridedSamples(texts: string[]): string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    const snippet =
      text.length > SAMPLE_MAX_CHARS
        ? `${text.slice(0, SAMPLE_MAX_CHARS - 1)}…`
        : text;
    if (!seen.has(snippet)) {
      seen.add(snippet);
      deduped.push(snippet);
    }
  }
  if (deduped.length <= SIGNATURE_SAMPLE_CAP) return deduped;
  const result: string[] = [];
  for (let i = 0; i < SIGNATURE_SAMPLE_CAP; i++) {
    const idx = Math.floor(
      (i * (deduped.length - 1)) / (SIGNATURE_SAMPLE_CAP - 1),
    );
    result.push(deduped[idx]);
  }
  return result;
}

function defaultLedgerClassification(
  autoClassify: boolean,
  isNum: boolean,
): Pick<TranslationLedgerRow, "action" | "decidedBy" | "contentType"> {
  if (!autoClassify) {
    return { action: null, decidedBy: null, contentType: null };
  }
  if (isNum) {
    return {
      action: "skip",
      decidedBy: "rule",
      contentType: "numeric-apparatus",
    };
  }
  return {
    action: "translate",
    decidedBy: "rule",
    contentType: "book-prose",
  };
}

export function buildTranslationLedger(
  units: readonly TranslationUnit[],
  totalChars: number,
  autoClassify = false,
): TranslationLedgerRow[] {
  const grouped = new Map<string, TranslationUnit[]>();
  for (const unit of units) {
    const list = grouped.get(unit.signature) ?? [];
    list.push(unit);
    grouped.set(unit.signature, list);
  }
  const denom = Math.max(1, totalChars);
  const rows: TranslationLedgerRow[] = [];
  for (const [key, list] of grouped.entries()) {
    const chars = list.reduce((sum, u) => sum + u.sourceChars, 0);
    const pct = Math.round((chars / denom) * 10000) / 100;
    const meanChars = Math.round((chars / list.length) * 10) / 10;
    const isNum = key.endsWith(" #num");
    rows.push({
      key,
      scope: "block",
      units: list.length,
      chars,
      pct,
      meanChars,
      samples: stridedSamples(list.map((u) => u.sourceText)),
      ...defaultLedgerClassification(autoClassify, isNum),
    });
  }
  return rows.sort(
    (a, b) => b.chars - a.chars || a.key.localeCompare(b.key, "en"),
  );
}

/** Validate row state invariants (decided rows must carry decidedBy and contentType). */
export function validateLedgerRowState(
  row: TranslationLedgerRow,
): string | null {
  if (row.action === null) {
    if (row.decidedBy !== null) {
      return `${row.key}: decidedBy is "${row.decidedBy}" while action is null`;
    }
    return null;
  }
  if (row.decidedBy === null) {
    return `${row.key}: action is "${row.action}" but decidedBy is null`;
  }
  if (!row.contentType?.trim()) {
    return `${row.key}: action is "${row.action}" without a contentType label`;
  }
  return null;
}

/** Group translatable units into chapter-aware token-budgeted shards. */
export function planTranslationShards(
  units: readonly TranslationUnit[],
  tokenBudget = DEFAULT_TRANSLATION_TOKEN_BUDGET,
): TranslationShardPlan[] {
  if (units.length === 0) return [];
  const budget = Math.max(200, Math.floor(tokenBudget));
  const shards: TranslationShardPlan[] = [];
  let curUnits: TranslationUnit[] = [];
  let curTokens = 0;
  let curChars = 0;
  let curDocs: string[] = [];

  const flush = () => {
    if (!curUnits.length) return;
    shards.push({
      id: `shard-${String(shards.length + 1).padStart(3, "0")}`,
      docPaths: curDocs,
      unitIds: curUnits.map((u) => u.id),
      estimatedTokens: curTokens,
      sourceChars: curChars,
    });
    curUnits = [];
    curTokens = 0;
    curChars = 0;
    curDocs = [];
  };

  for (const unit of units) {
    const nextDoc = !curDocs.includes(unit.docPath);
    const exceedsBudget =
      curUnits.length > 0 && curTokens + unit.estimatedTokens > budget;
    const chapterBoundaryReady =
      nextDoc && curUnits.length > 0 && curTokens >= budget * 0.65;
    if (exceedsBudget || chapterBoundaryReady) {
      flush();
    }
    curUnits.push(unit);
    curTokens += unit.estimatedTokens;
    curChars += unit.sourceChars;
    if (!curDocs.includes(unit.docPath)) curDocs.push(unit.docPath);
  }
  flush();
  return shards;
}

export function partitionEpubForTranslation(
  bytes: Uint8Array,
  options: {
    sourcePath: string;
    targetLanguage: string;
    mode?: TranslationMode;
    excludeTags?: string[];
    onlyDocs?: string[];
    excludeDocs?: string[];
    tokenBudget?: number;
    autoClassify?: boolean;
  },
): TranslationPlan {
  if (!validLanguage(options.targetLanguage)) {
    fail(
      "TRANSLATE_LANGUAGE_INVALID",
      `Invalid target BCP 47 language tag: ${options.targetLanguage}`,
    );
  }
  const info = inspectBytes(bytes);
  assertTranslatableEpub(info);
  const mode: TranslationMode = options.mode ?? "bilingual";
  const excludeTags = [
    ...new Set(
      (options.excludeTags?.length
        ? options.excludeTags
        : [...DEFAULT_TRANSLATION_EXCLUDE_TAGS]
      )
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const excludeSet = new Set(excludeTags);
  const onlyDocs = (options.onlyDocs ?? [])
    .map((p) => p.trim())
    .filter(Boolean);
  const excludeDocs = (options.excludeDocs ?? [])
    .map((p) => p.trim())
    .filter(Boolean);
  const selectedDocs = selectTargetDocuments(info, onlyDocs, excludeDocs);
  const profile = extractBookDisplayProfile(info);
  const tokenBudget = options.tokenBudget ?? DEFAULT_TRANSLATION_TOKEN_BUDGET;

  let unitCounter = 0;
  const units: TranslationUnit[] = [];
  let totalChars = 0;
  let translatableChars = 0;
  const skippedChars: Record<string, number> = Object.fromEntries(
    TRANSLATION_SKIP_REASONS.map((r) => [r, 0]),
  );

  for (const [docIndex, docPath] of selectedDocs.entries()) {
    const doc = info.documents.get(docPath);
    if (!doc) continue;
    const body = elements(doc, "body", NS.xhtml)[0] ?? elements(doc, "body")[0];
    if (!body) continue;
    const acc: PartitionAccumulator = {
      docPath,
      docIndex,
      profile,
      excludeTags: excludeSet,
      ordinals: new MarkerOrdinalSupply(1),
      nextUnitNumber: () => ++unitCounter,
      units,
      totalChars: 0,
      translatableChars: 0,
      skippedChars,
    };
    walkBlockElement(body, "body", false, acc);
    totalChars += acc.totalChars;
    translatableChars += acc.translatableChars;
  }

  const prunedSkipped: Record<string, number> = {};
  for (const [reason, count] of Object.entries(skippedChars)) {
    if (count > 0) prunedSkipped[reason] = count;
  }

  const coverage: TranslationCoverage = {
    totalChars,
    translatableChars,
    skippedChars: prunedSkipped,
    unitCount: units.length,
  };
  const ledger = buildTranslationLedger(
    units,
    totalChars,
    Boolean(options.autoClassify),
  );
  const activeKeys = new Set(
    ledger.filter((row) => row.action !== "skip").map((row) => row.key),
  );
  const shardUnits = units.filter((u) => activeKeys.has(u.signature));
  const shards = planTranslationShards(shardUnits, tokenBudget);

  return {
    schemaVersion: BILINGUAL_SCHEMA_VERSION,
    kind: "quillbind-translation-plan",
    source: {
      path: path.resolve(options.sourcePath),
      sha256: info.sha256,
      epubVersion: info.version,
      title: info.title,
      sourceLanguage: info.language,
      documentCount: selectedDocs.length,
    },
    targetLanguage: options.targetLanguage,
    mode,
    excludeTags,
    onlyDocs,
    excludeDocs,
    tokenBudget,
    coverage,
    ledger,
    units,
    shards,
  };
}

export async function createTranslationPlan(
  epubFile: string,
  outputFile: string,
  options: {
    targetLanguage: string;
    mode?: TranslationMode;
    excludeTags?: string[];
    onlyDocs?: string[];
    excludeDocs?: string[];
    tokenBudget?: number;
    autoClassify?: boolean;
  },
): Promise<{
  status: "pass";
  operation: "epub-translate-plan";
  planPath: string;
  sourceSha256: string;
  sourceLanguage: string;
  targetLanguage: string;
  mode: TranslationMode;
  undecidedSignatures: number;
  coverage: TranslationCoverage;
  shardCount: number;
  ledger: TranslationLedgerRow[];
}> {
  const resolvedInput = path.resolve(epubFile);
  const resolvedOutput = await assertNewOutputPath(
    outputFile,
    `Refusing to overwrite existing translation plan: ${path.resolve(outputFile)}`,
  );
  const bytes = await readSourceFile(resolvedInput);
  const plan = partitionEpubForTranslation(bytes, {
    ...options,
    sourcePath: resolvedInput,
  });
  await json(resolvedOutput, plan);
  const undecidedSignatures = plan.ledger.filter(
    (row) => row.action === null,
  ).length;
  return {
    status: "pass",
    operation: "epub-translate-plan",
    planPath: resolvedOutput,
    sourceSha256: plan.source.sha256,
    sourceLanguage: plan.source.sourceLanguage,
    targetLanguage: plan.targetLanguage,
    mode: plan.mode,
    undecidedSignatures,
    coverage: plan.coverage,
    shardCount: plan.shards.length,
    ledger: plan.ledger,
  };
}
