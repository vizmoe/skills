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

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseUnresolvedItem(entry: unknown): TranslationUnresolvedItem | null {
  const plain = trimmedString(entry);
  if (plain) return { reason: plain };
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  const reason = trimmedString(rec.reason);
  if (!reason) return null;
  const unitId = trimmedString(rec.unitId);
  const context = trimmedString(rec.context);
  return {
    ...(unitId ? { unitId } : {}),
    reason,
    ...(context ? { context } : {}),
  };
}

function parseUnresolvedItems(raw: unknown): TranslationUnresolvedItem[] {
  if (!Array.isArray(raw)) return [];
  const items: TranslationUnresolvedItem[] = [];
  for (const entry of raw) {
    const item = parseUnresolvedItem(entry);
    if (item) items.push(item);
  }
  return items;
}

function readClosedBlock(
  bodyLines: readonly string[],
  startIndex: number,
  closeLine: string,
): { closed: boolean; nextIndex: number; text: string } {
  const contentLines: string[] = [];
  let i = startIndex;
  while (i < bodyLines.length) {
    if (bodyLines[i].trimEnd() === closeLine) {
      return {
        closed: true,
        nextIndex: i + 1,
        text: contentLines.join("\n").trim(),
      };
    }
    contentLines.push(bodyLines[i]);
    i += 1;
  }
  return { closed: false, nextIndex: i, text: "" };
}

function recordParsedBlock(options: {
  blockKind: string;
  unitId: string;
  blockText: string;
  lineNum: number;
  fileLabel: string;
  sources: Map<string, string>;
  targets: Map<string, { text: string; line: number }>;
  order: string[];
  diagnostics: TranslationDiagnostic[];
}): void {
  const {
    blockKind,
    unitId,
    blockText,
    lineNum,
    fileLabel,
    sources,
    targets,
    order,
    diagnostics,
  } = options;
  if (blockKind === "source") {
    sources.set(unitId, blockText);
    if (!order.includes(unitId)) order.push(unitId);
  } else if (targets.has(unitId)) {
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

function parseMarkdownShardBlocks(
  body: string,
  lineOffset: number,
  fileLabel: string,
  diagnostics: TranslationDiagnostic[],
): {
  sources: Map<string, string>;
  targets: Map<string, { text: string; line: number }>;
  order: string[];
} {
  const bodyLines = body.split("\n");
  const sources = new Map<string, string>();
  const targets = new Map<string, { text: string; line: number }>();
  const order: string[] = [];

  let i = 0;
  while (i < bodyLines.length) {
    const lineNum = i + 1 + lineOffset;
    const openMatch = /^(:{3,})(source|target)\{id="([^"]+)"\}\s*$/u.exec(
      bodyLines[i],
    );
    if (!openMatch) {
      i += 1;
      continue;
    }
    const [, fence, blockKind, unitId] = openMatch;
    const block = readClosedBlock(bodyLines, i + 1, fence);
    i = block.nextIndex;
    if (!block.closed) {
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
    recordParsedBlock({
      blockKind,
      unitId,
      blockText: block.text,
      lineNum,
      fileLabel,
      sources,
      targets,
      order,
      diagnostics,
    });
  }

  return { sources, targets, order };
}

function assembleShardEntries(
  sources: ReadonlyMap<string, string>,
  targets: ReadonlyMap<string, { text: string; line: number }>,
  order: readonly string[],
  fileLabel: string,
  diagnostics: TranslationDiagnostic[],
): TranslationShardEntry[] {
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
  return entries;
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
  const { sources, targets, order } = parseMarkdownShardBlocks(
    extracted.body,
    extracted.lineOffset,
    fileLabel,
    diagnostics,
  );
  const entries = assembleShardEntries(
    sources,
    targets,
    order,
    fileLabel,
    diagnostics,
  );
  const glossarySha256 = trimmedString(fm.glossarySha256);

  const rawShard = {
    schemaVersion: fm.schemaVersion ?? BILINGUAL_SCHEMA_VERSION,
    kind: fm.kind ?? "quillbind-translation-shard",
    shardId: fm.shardId,
    sourceSha256: fm.sourceSha256,
    planSha256: fm.planSha256,
    sourceLanguage: fm.sourceLanguage ?? "",
    targetLanguage: fm.targetLanguage,
    mode: fm.mode,
    ...(glossarySha256 ? { glossarySha256 } : {}),
    translatedBy: trimmedString(fm.translatedBy) ?? "",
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
