import fs from "node:fs/promises";
import { resolveShardInputFiles } from "../shard-common.js";
import {
  pdfPageFileSchema,
  pdfShardFileSchema,
  type PdfDiagnostic,
  type PdfSpecPage,
} from "../pdf-model.js";
import { compilePdfPageMarkdown } from "./shard-md-compile.js";

export function findJsonLineForPath(
  sourceText: string,
  jsonPath: (string | number)[],
): number {
  const lines = sourceText.split(/\r?\n/u);
  const keySegments = jsonPath.filter(
    (seg): seg is string => typeof seg === "string",
  );
  let startLine = 0;
  for (const key of keySegments) {
    const escaped = key.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    const re = new RegExp(String.raw`"${escaped}"\s*:`);
    for (let i = startLine; i < lines.length; i++) {
      if (re.test(lines[i])) {
        startLine = i;
        break;
      }
    }
  }
  return startLine + 1;
}

export function lineFromJsonSyntaxError(
  sourceText: string,
  message: string,
): number {
  const posMatch = /position\s+(\d+)/i.exec(message);
  if (posMatch) {
    const offset = Number(posMatch[1]);
    return sourceText.slice(0, offset).split(/\r?\n/u).length;
  }
  const lineMatch = /line\s+(\d+)/i.exec(message);
  return lineMatch ? Number(lineMatch[1]) : 1;
}

export async function resolveShardInputs(
  shardInput: string,
): Promise<string[]> {
  return resolveShardInputFiles(shardInput, {
    missingMessage: (resolved) => `Shard input does not exist: ${resolved}`,
    emptyMessage: "No shard JSON or per-page Markdown files found",
    filenameFilter: /^(?:p\d+\.(?:md|json)|shard-[^/\\]+\.(?:md|json))$/iu,
  });
}

export function extractJsonKind(raw: unknown): unknown {
  return raw && typeof raw === "object" && "kind" in raw
    ? (raw as { kind?: unknown }).kind
    : undefined;
}

function collectSchemaIssueDiagnostics(
  issues: readonly { path: PropertyKey[]; message: string }[],
  text: string,
  file: string,
): PdfDiagnostic[] {
  return issues.map((issue) => {
    const pathParts = issue.path.filter(
      (s): s is string | number =>
        typeof s === "string" || typeof s === "number",
    );
    return {
      code: "PDF_SHARD_SCHEMA",
      severity: "error",
      file,
      line: findJsonLineForPath(text, pathParts),
      path: pathParts.join("."),
      message: issue.message,
    };
  });
}

function validateMarkdownShardFile(
  text: string,
  file: string,
): { diagnostics: PdfDiagnostic[]; pages: PdfSpecPage[] } {
  const compiled = compilePdfPageMarkdown(text, file);
  const pages: PdfSpecPage[] = [];
  if (compiled.pageNumber >= 1) {
    pages.push({
      page: compiled.pageNumber,
      widthPt: 595,
      heightPt: 842,
      rotate: 0,
      classification: "scanned",
      ocrTrust: "unverified-embedded",
      ...(compiled.sectionId ? { sectionId: compiled.sectionId } : {}),
      blocks: compiled.blocks,
      footnotes: compiled.footnotes,
      ...(compiled.transcription
        ? { transcription: compiled.transcription }
        : {}),
      ...(compiled.render ? { render: compiled.render } : {}),
    });
  }
  return { diagnostics: compiled.diagnostics, pages };
}

function validatePageJsonPayload(
  raw: unknown,
  text: string,
  file: string,
): { diagnostics: PdfDiagnostic[]; pages: PdfSpecPage[] } {
  const parsed = pdfPageFileSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      diagnostics: collectSchemaIssueDiagnostics(
        parsed.error.issues,
        text,
        file,
      ),
      pages: [],
    };
  }
  return { diagnostics: [], pages: [parsed.data.page] };
}

function validateShardJsonPayload(
  raw: unknown,
  text: string,
  file: string,
): { diagnostics: PdfDiagnostic[]; pages: PdfSpecPage[] } {
  const parsed = pdfShardFileSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      diagnostics: collectSchemaIssueDiagnostics(
        parsed.error.issues,
        text,
        file,
      ),
      pages: [],
    };
  }
  const diagnostics: PdfDiagnostic[] = [];
  const { pageStart, pageEnd } = parsed.data.shard;
  for (const p of parsed.data.pages) {
    if (p.page < pageStart || p.page > pageEnd) {
      diagnostics.push({
        code: "PDF_SHARD_RANGE",
        severity: "error",
        file,
        page: p.page,
        message: `Page ${p.page} outside shard range ${pageStart}..${pageEnd}`,
      });
    }
  }
  return { diagnostics, pages: parsed.data.pages };
}

export async function validateSingleShardFile(file: string): Promise<{
  file: string;
  diagnostics: PdfDiagnostic[];
  pages: PdfSpecPage[];
}> {
  const text = await fs.readFile(file, "utf8");
  if (file.endsWith(".md")) {
    return { file, ...validateMarkdownShardFile(text, file) };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {
      file,
      pages: [],
      diagnostics: [
        {
          code: "PDF_SHARD_JSON_SYNTAX",
          severity: "error",
          file,
          line: lineFromJsonSyntaxError(text, String(err)),
          message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }
  const result =
    extractJsonKind(raw) === "quillbind-pdf-page"
      ? validatePageJsonPayload(raw, text, file)
      : validateShardJsonPayload(raw, text, file);
  return { file, ...result };
}
