import {
  chooseColonFence,
  extractYamlFrontmatter,
  stringifyYamlFrontmatter,
} from "../shard-common.js";
import {
  BILINGUAL_SCHEMA_VERSION,
  translationShardFileSchema,
  type TranslationDiagnostic,
  type TranslationPlan,
  type TranslationShardEntry,
  type TranslationShardFile,
  type TranslationUnit,
  type TranslationUnresolvedItem,
} from "../bilingual-model.js";

export function renderTranslationShardMarkdown(options: {
  shardId: string;
  plan: TranslationPlan;
  planSha256: string;
  units: readonly TranslationUnit[];
  glossarySha256?: string;
}): string {
  const { shardId, plan, planSha256, units, glossarySha256 } = options;
  const fm: Record<string, unknown> = {
    schemaVersion: BILINGUAL_SCHEMA_VERSION,
    kind: "quillbind-translation-shard",
    shardId,
    sourceSha256: plan.source.sha256,
    planSha256,
    sourceLanguage: plan.source.sourceLanguage,
    targetLanguage: plan.targetLanguage,
    mode: plan.mode,
    ...(glossarySha256 ? { glossarySha256 } : {}),
    translatedBy: "",
    unresolved: [],
  };
  const lines: string[] = [stringifyYamlFrontmatter(fm)];
  for (const unit of units) {
    const fence = chooseColonFence(unit.sourceText);
    const markerNote = unit.markers.length
      ? ` | markers: ${unit.markers.map((m) => m.token).join(" ")}`
      : "";
    lines.push(
      `<!-- unit: ${unit.id} | doc: ${unit.docPath} | sig: ${unit.signature}${markerNote} -->`,
      `${fence}source{id="${unit.id}"}`,
      unit.sourceText,
      fence,
      `${fence}target{id="${unit.id}"}`,
      fence,
      "",
    );
  }
  return lines.join("\n");
}

function parseUnresolvedItems(raw: unknown): TranslationUnresolvedItem[] {
  if (!Array.isArray(raw)) return [];
  const items: TranslationUnresolvedItem[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      items.push({ reason: entry.trim() });
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      if (typeof rec.reason === "string" && rec.reason.trim()) {
        items.push({
          ...(typeof rec.unitId === "string" && rec.unitId.trim()
            ? { unitId: rec.unitId.trim() }
            : {}),
          reason: rec.reason.trim(),
          ...(typeof rec.context === "string" && rec.context.trim()
            ? { context: rec.context.trim() }
            : {}),
        });
      }
    }
  }
  return items;
}

export function compileTranslationShardMarkdown(
  markdown: string,
  fileLabel: string,
): {
  shard?: TranslationShardFile;
  diagnostics: TranslationDiagnostic[];
} {
  const diagnostics: TranslationDiagnostic[] = [];
  const extracted = extractYamlFrontmatter(markdown);
  if (!extracted.ok) {
    diagnostics.push({
      code: "TRANSLATION_MD_FRONTMATTER",
      severity: "error",
      file: fileLabel,
      line: extracted.line,
      message: extracted.message,
    });
    return { diagnostics };
  }

  const fm = extracted.frontmatter;
  const lineOffset = extracted.lineOffset;
  const bodyLines = extracted.body.split("\n");
  const sources = new Map<string, string>();
  const targets = new Map<string, { text: string; line: number }>();
  const order: string[] = [];

  let i = 0;
  while (i < bodyLines.length) {
    const rawLine = bodyLines[i];
    const lineNum = i + 1 + lineOffset;
    const openMatch = /^(:{3,})(source|target)\{id="([^"]+)"\}\s*$/u.exec(
      rawLine,
    );
    if (!openMatch) {
      i += 1;
      continue;
    }
    const [, fence, blockKind, unitId] = openMatch;
    const closeLine = fence;
    const contentLines: string[] = [];
    i += 1;
    let closed = false;
    while (i < bodyLines.length) {
      if (bodyLines[i].trimEnd() === closeLine) {
        closed = true;
        i += 1;
        break;
      }
      contentLines.push(bodyLines[i]);
      i += 1;
    }
    if (!closed) {
      diagnostics.push({
        code: "TRANSLATION_MD_BLOCK",
        severity: "error",
        file: fileLabel,
        unitId,
        line: lineNum,
        message: `Unclosed ${fence}${blockKind}{id="${unitId}"} block`,
      });
      continue;
    }
    const blockText = contentLines.join("\n").trim();
    if (blockKind === "source") {
      sources.set(unitId, blockText);
      if (!order.includes(unitId)) order.push(unitId);
    } else {
      if (targets.has(unitId)) {
        diagnostics.push({
          code: "TRANSLATION_UNIT_DUPLICATE",
          severity: "error",
          file: fileLabel,
          unitId,
          line: lineNum,
          message: `Duplicate :::target block for unit "${unitId}"`,
        });
      } else {
        targets.set(unitId, { text: blockText, line: lineNum });
        if (!order.includes(unitId)) order.push(unitId);
      }
    }
  }

  const entries: TranslationShardEntry[] = [];
  for (const unitId of order) {
    const tgt = targets.get(unitId);
    if (!tgt) {
      diagnostics.push({
        code: "TRANSLATION_UNIT_MISSING",
        severity: "error",
        file: fileLabel,
        unitId,
        message: `Missing :::target block for unit "${unitId}"`,
      });
      continue;
    }
    entries.push({
      unitId,
      ...(sources.has(unitId) ? { sourceText: sources.get(unitId) } : {}),
      translation: tgt.text,
    });
  }

  const rawShard = {
    schemaVersion: fm.schemaVersion ?? BILINGUAL_SCHEMA_VERSION,
    kind: fm.kind ?? "quillbind-translation-shard",
    shardId: fm.shardId,
    sourceSha256: fm.sourceSha256,
    planSha256: fm.planSha256,
    sourceLanguage: fm.sourceLanguage ?? "",
    targetLanguage: fm.targetLanguage,
    mode: fm.mode,
    ...(typeof fm.glossarySha256 === "string" && fm.glossarySha256.trim()
      ? { glossarySha256: fm.glossarySha256.trim() }
      : {}),
    translatedBy:
      typeof fm.translatedBy === "string" ? fm.translatedBy.trim() : "",
    entries,
    unresolved: parseUnresolvedItems(fm.unresolved),
  };

  const parsed = translationShardFileSchema.safeParse(rawShard);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      diagnostics.push({
        code: "TRANSLATION_SHARD_SCHEMA",
        severity: "error",
        file: fileLabel,
        line: 2,
        message: `${issue.path.join(".")}: ${issue.message}`,
      });
    }
    return { diagnostics };
  }
  return { shard: parsed.data, diagnostics };
}
