import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkDirective from "remark-directive";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkCjkStrikethrough from "remark-cjk-friendly-gfm-strikethrough/parseOnly";
import type {
  PdfDiagnostic,
  PdfInlineRun,
  PdfUnresolvedItem,
} from "../pdf-model.js";

export interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  depth?: number;
  url?: string;
  alt?: string;
  identifier?: string;
  name?: string;
  label?: string;
  attributes?: Record<string, string>;
  ordered?: boolean;
  align?: ("left" | "center" | "right" | null)[];
  position?: {
    start: { line: number; column: number };
    end: { line: number; column: number };
  };
}

export const pageMarkdownParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkDirective)
  .use(remarkCjkFriendly)
  .use(remarkCjkStrikethrough);

export function mdPlain(node: MdNode): string {
  return node.value ?? node.children?.map(mdPlain).join("") ?? "";
}

const GLOBAL_NOTE_PREFIX_RE = /^(?:en|ref|note)[:-]/iu;

/** Return true for book-wide/cross-chapter note IDs ([^en:...], [^ref:...], [^note:...]). */
export function isGlobalNoteId(rawId: string): boolean {
  return GLOBAL_NOTE_PREFIX_RE.test(rawId.trim());
}

/** Extract a clean reader-facing superscript label for global IDs like "en:1" -> "1" or "en:ch1-3" -> "3". */
export function defaultNoteDisplayLabel(rawId: string): string {
  const clean = rawId.trim();
  if (!isGlobalNoteId(clean)) return clean;
  const suffix = clean.replace(/^(?:en|ref|note)[:-]/iu, "");
  const trailingNum = /(?:^|[-_.:])(\d+)$/u.exec(suffix);
  return trailingNum ? trailingNum[1]! : suffix || clean;
}

export function namespaceFootnoteId(rawId: string, pageNumber: number): string {
  const clean = rawId.trim();
  if (isGlobalNoteId(clean)) {
    // Normalize ":" to "-" so generated XHTML id attributes remain valid XML NCNames.
    return clean.replaceAll(":", "-");
  }
  if (/^p\d+-/u.test(clean)) return clean;
  return `p${pageNumber}-${clean.replace(/^fn-/u, "")}`;
}

export function runsToText(runs: PdfInlineRun[]): string {
  return runs
    .map((r) => {
      if (r.kind === "text") return r.text;
      if (r.kind === "ruby") return r.base;
      if (r.kind === "math-inline") return r.alt;
      return r.label;
    })
    .join("");
}

export function hasRichRuns(runs: PdfInlineRun[]): boolean {
  return runs.some(
    (r) =>
      r.kind !== "text" ||
      Boolean(r.bold || r.italic || r.code || r.sup || r.sub),
  );
}

function parseUnresolvedEntry(item: unknown): PdfUnresolvedItem | undefined {
  if (typeof item === "string") {
    const reason = item.trim();
    return reason ? { reason } : undefined;
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return undefined;
  }
  const rec = item as Record<string, unknown>;
  if (typeof rec.reason !== "string" || !rec.reason.trim()) {
    return undefined;
  }
  return {
    ...(typeof rec.id === "string" ? { id: rec.id } : {}),
    ...(typeof rec.location === "string" ? { location: rec.location } : {}),
    reason: rec.reason.trim(),
    ...(typeof rec.context === "string" ? { context: rec.context } : {}),
  };
}

export function parseFrontmatterUnresolved(
  rawUnresolved: unknown,
): PdfUnresolvedItem[] {
  if (!Array.isArray(rawUnresolved)) return [];
  const unresolved: PdfUnresolvedItem[] = [];
  for (const item of rawUnresolved) {
    const parsed = parseUnresolvedEntry(item);
    if (parsed) unresolved.push(parsed);
  }
  return unresolved;
}

export function collectFootnoteDefs(
  tree: MdNode,
  pageNumber: number,
  fileLabel: string,
  lineOf: (node: MdNode) => number,
  diagnostics: PdfDiagnostic[],
): Map<string, { label: string; node: MdNode }> {
  const footnoteDefs = new Map<string, { label: string; node: MdNode }>();
  const collectDefs = (node: MdNode) => {
    if (node.type === "footnoteDefinition" && node.identifier) {
      const id = namespaceFootnoteId(node.identifier, pageNumber);
      if (footnoteDefs.has(id)) {
        diagnostics.push({
          code: "FOOTNOTE_ID_COLLISION",
          severity: "error",
          file: fileLabel,
          page: pageNumber,
          line: lineOf(node),
          message: `Duplicate footnote definition "${id}" on page ${pageNumber}`,
        });
      } else {
        footnoteDefs.set(id, {
          label:
            node.label && node.label !== node.identifier
              ? node.label
              : defaultNoteDisplayLabel(node.identifier),
          node,
        });
      }
    }
    node.children?.forEach(collectDefs);
  };
  collectDefs(tree);
  return footnoteDefs;
}

interface InlineCompileContext {
  pageNumber: number;
  fileLabel: string;
  lineOf: (node: MdNode) => number;
  diagnostics: PdfDiagnostic[];
  unresolved: PdfUnresolvedItem[];
}

interface InlineMarks {
  bold?: boolean;
  italic?: boolean;
  sup?: boolean;
  sub?: boolean;
}

function buildMarkedTextRun(text: string, marks: InlineMarks): PdfInlineRun {
  return {
    kind: "text",
    text,
    ...(marks.bold ? { bold: true } : {}),
    ...(marks.italic ? { italic: true } : {}),
    ...(marks.sup ? { sup: true } : {}),
    ...(marks.sub ? { sub: true } : {}),
  };
}

function compileRubyDirective(
  node: MdNode,
  out: PdfInlineRun[],
  ctx: InlineCompileContext,
): void {
  const rt = node.attributes?.reading?.trim();
  const base = mdPlain(node).trim();
  if (!rt || !base) {
    ctx.diagnostics.push({
      code: "PDF_MD_DIRECTIVE",
      severity: "error",
      file: ctx.fileLabel,
      page: ctx.pageNumber,
      line: ctx.lineOf(node),
      message: ':ruby directive requires base text and {reading="..."}',
    });
    return;
  }
  out.push({ kind: "ruby", base, rt });
}

function compileUnknownTextDirective(
  node: MdNode,
  marks: InlineMarks,
  out: PdfInlineRun[],
  ctx: InlineCompileContext,
): void {
  const prev = out.at(-1);
  const hasArgs =
    Boolean(node.children?.length) ||
    Boolean(node.attributes && Object.keys(node.attributes).length > 0);
  const isRatioColonCollision =
    !hasArgs &&
    Boolean(node.name) &&
    prev?.kind === "text" &&
    /[A-Za-z0-9]$/u.test(prev.text);
  if (isRatioColonCollision) {
    out.push(buildMarkedTextRun(`:${node.name}`, marks));
    ctx.diagnostics.push({
      code: "PDF_MD_RATIO_COLON_COLLISION",
      severity: "warning",
      file: ctx.fileLabel,
      page: ctx.pageNumber,
      line: ctx.lineOf(node),
      message: String.raw`Colon token ":${node.name}" after alphanumeric text collided with directive syntax; escape literal colons as "\:${node.name}"`,
    });
    return;
  }
  ctx.diagnostics.push({
    code: "PDF_MD_DIRECTIVE",
    severity: "error",
    file: ctx.fileLabel,
    page: ctx.pageNumber,
    line: ctx.lineOf(node),
    message: `Unsupported inline directive :${node.name}`,
  });
}

function compileTextDirective(
  node: MdNode,
  marks: InlineMarks,
  out: PdfInlineRun[],
  ctx: InlineCompileContext,
): void {
  if (node.name === "ruby") {
    compileRubyDirective(node, out, ctx);
    return;
  }
  if (node.name === "sup") {
    visitInlineNodes(node.children, { ...marks, sup: true }, out, ctx);
    return;
  }
  if (node.name === "sub") {
    visitInlineNodes(node.children, { ...marks, sub: true }, out, ctx);
    return;
  }
  if (node.name === "unresolved") {
    const reason = mdPlain(node).trim() || "Illegible glyph";
    ctx.unresolved.push({
      reason,
      location: node.attributes?.location || `line ${ctx.lineOf(node)}`,
      ...(node.attributes?.context ? { context: node.attributes.context } : {}),
    });
    return;
  }
  compileUnknownTextDirective(node, marks, out, ctx);
}

function visitInlineNodes(
  nodes: MdNode[] | undefined,
  marks: InlineMarks,
  out: PdfInlineRun[],
  ctx: InlineCompileContext,
): void {
  if (!nodes) return;
  for (const node of nodes) {
    visitInlineNode(node, marks, out, ctx);
  }
}

function visitInlineNode(
  node: MdNode,
  marks: InlineMarks,
  out: PdfInlineRun[],
  ctx: InlineCompileContext,
): void {
  switch (node.type) {
    case "text":
      if (node.value) out.push(buildMarkedTextRun(node.value, marks));
      return;
    case "strong":
      visitInlineNodes(node.children, { ...marks, bold: true }, out, ctx);
      return;
    case "emphasis":
      visitInlineNodes(node.children, { ...marks, italic: true }, out, ctx);
      return;
    case "inlineCode":
      out.push({ kind: "text", text: node.value ?? "", code: true });
      return;
    case "break":
      out.push({ kind: "text", text: "\n" });
      return;
    case "inlineMath":
      out.push({
        kind: "math-inline",
        tex: node.value ?? "",
        alt: node.value ?? "",
      });
      return;
    case "footnoteReference": {
      const rawId = node.identifier ?? "1";
      const fnId = namespaceFootnoteId(rawId, ctx.pageNumber);
      const displayLabel =
        node.label && node.label !== rawId
          ? node.label
          : defaultNoteDisplayLabel(rawId);
      out.push({ kind: "noteref", id: fnId, label: displayLabel });
      return;
    }
    case "textDirective":
      compileTextDirective(node, marks, out, ctx);
      return;
    default:
      ctx.diagnostics.push({
        code: "PDF_MD_UNSUPPORTED",
        severity: "error",
        file: ctx.fileLabel,
        page: ctx.pageNumber,
        line: ctx.lineOf(node),
        message: `Unsupported inline Markdown node "${node.type}"`,
      });
  }
}

export function compileMarkdownInlines(
  nodes: MdNode[] | undefined,
  ctx: InlineCompileContext,
): PdfInlineRun[] {
  const out: PdfInlineRun[] = [];
  visitInlineNodes(nodes, {}, out, ctx);
  return out;
}
