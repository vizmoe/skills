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
    return clean.replace(/:/gu, "-");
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

export function parseFrontmatterUnresolved(
  rawUnresolved: unknown,
): PdfUnresolvedItem[] {
  const unresolved: PdfUnresolvedItem[] = [];
  if (!Array.isArray(rawUnresolved)) return unresolved;
  for (const item of rawUnresolved) {
    if (typeof item === "string" && item.trim()) {
      unresolved.push({ reason: item.trim() });
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      if (typeof rec.reason === "string" && rec.reason.trim()) {
        unresolved.push({
          ...(typeof rec.id === "string" ? { id: rec.id } : {}),
          ...(typeof rec.location === "string"
            ? { location: rec.location }
            : {}),
          reason: rec.reason.trim(),
          ...(typeof rec.context === "string" ? { context: rec.context } : {}),
        });
      }
    }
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

export function compileMarkdownInlines(
  nodes: MdNode[] | undefined,
  ctx: {
    pageNumber: number;
    fileLabel: string;
    lineOf: (node: MdNode) => number;
    diagnostics: PdfDiagnostic[];
    unresolved: PdfUnresolvedItem[];
  },
): PdfInlineRun[] {
  const out: PdfInlineRun[] = [];
  const visit = (
    node: MdNode,
    marks: { bold?: boolean; italic?: boolean; sup?: boolean; sub?: boolean },
  ) => {
    switch (node.type) {
      case "text":
        if (node.value) {
          out.push({
            kind: "text",
            text: node.value,
            ...(marks.bold ? { bold: true } : {}),
            ...(marks.italic ? { italic: true } : {}),
            ...(marks.sup ? { sup: true } : {}),
            ...(marks.sub ? { sub: true } : {}),
          });
        }
        break;
      case "strong":
        node.children?.forEach((c) => visit(c, { ...marks, bold: true }));
        break;
      case "emphasis":
        node.children?.forEach((c) => visit(c, { ...marks, italic: true }));
        break;
      case "inlineCode":
        out.push({ kind: "text", text: node.value ?? "", code: true });
        break;
      case "break":
        out.push({ kind: "text", text: "\n" });
        break;
      case "inlineMath":
        out.push({
          kind: "math-inline",
          tex: node.value ?? "",
          alt: node.value ?? "",
        });
        break;
      case "footnoteReference": {
        const rawId = node.identifier ?? "1";
        const fnId = namespaceFootnoteId(rawId, ctx.pageNumber);
        const displayLabel =
          node.label && node.label !== rawId
            ? node.label
            : defaultNoteDisplayLabel(rawId);
        out.push({
          kind: "noteref",
          id: fnId,
          label: displayLabel,
        });
        break;
      }
      case "textDirective": {
        if (node.name === "ruby") {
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
          } else {
            out.push({ kind: "ruby", base, rt });
          }
        } else if (node.name === "sup") {
          node.children?.forEach((c) => visit(c, { ...marks, sup: true }));
        } else if (node.name === "sub") {
          node.children?.forEach((c) => visit(c, { ...marks, sub: true }));
        } else if (node.name === "unresolved") {
          const reason = mdPlain(node).trim() || "Illegible glyph";
          ctx.unresolved.push({
            reason,
            ...(node.attributes?.location
              ? { location: node.attributes.location }
              : { location: `line ${ctx.lineOf(node)}` }),
            ...(node.attributes?.context
              ? { context: node.attributes.context }
              : {}),
          });
        } else {
          const prev = out[out.length - 1];
          const hasArgs =
            Boolean(node.children && node.children.length > 0) ||
            Boolean(node.attributes && Object.keys(node.attributes).length > 0);
          const isRatioColonCollision =
            !hasArgs &&
            Boolean(node.name) &&
            prev?.kind === "text" &&
            /[A-Za-z0-9]$/u.test(prev.text);
          if (isRatioColonCollision) {
            out.push({
              kind: "text",
              text: `:${node.name}`,
              ...(marks.bold ? { bold: true } : {}),
              ...(marks.italic ? { italic: true } : {}),
              ...(marks.sup ? { sup: true } : {}),
              ...(marks.sub ? { sub: true } : {}),
            });
            ctx.diagnostics.push({
              code: "PDF_MD_RATIO_COLON_COLLISION",
              severity: "warning",
              file: ctx.fileLabel,
              page: ctx.pageNumber,
              line: ctx.lineOf(node),
              message: `Colon token ":${node.name}" after alphanumeric text collided with directive syntax; escape literal colons as "\\:${node.name}"`,
            });
          } else {
            ctx.diagnostics.push({
              code: "PDF_MD_DIRECTIVE",
              severity: "error",
              file: ctx.fileLabel,
              page: ctx.pageNumber,
              line: ctx.lineOf(node),
              message: `Unsupported inline directive :${node.name}`,
            });
          }
        }
        break;
      }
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
  };
  nodes?.forEach((n) => visit(n, {}));
  return out;
}
