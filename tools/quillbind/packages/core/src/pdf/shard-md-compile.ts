import { extractYamlFrontmatter } from "../shard-common.js";
import {
  pdfBlockSchema,
  type PdfBlock,
  type PdfDiagnostic,
  type PdfFootnoteItem,
  type PdfTableCell,
  type PdfUnresolvedItem,
} from "../pdf-model.js";
import {
  collectFootnoteDefs,
  compileMarkdownInlines,
  hasRichRuns,
  mdPlain,
  namespaceFootnoteId,
  pageMarkdownParser,
  parseFrontmatterUnresolved,
  runsToText,
  type MdNode,
} from "./shard-md-inlines.js";
import { validateTableGrid } from "./spec-verify.js";

export interface CompiledMarkdownPage {
  pageNumber: number;
  sourceSha256?: string;
  sectionId?: string;
  blocks: PdfBlock[];
  footnotes: PdfFootnoteItem[];
  transcription?: {
    transcribedBy: string;
    unresolved: PdfUnresolvedItem[];
  };
  render?: {
    path?: string;
    sha256: string;
    dpi: number;
    tilesReviewed?: string[];
  };
  diagnostics: PdfDiagnostic[];
}

const EXTERNAL_GLOBAL_REF_RE = /\[\^((?:en|ref|note)[:-][^\s\]]+)\](?!:)/giu;
const LOCAL_FOOTNOTE_DEF_RE = /^\[\^([^\s\]]+)\]:/gmu;
const SYNTHETIC_GLOBAL_STUB_BODY = "QUILLBIND-EXTERNAL-GLOBAL-NOTE-REF-STUB";

function prepareBodyForCrossPageGlobalRefs(body: string): {
  parseInput: string;
  syntheticStubIds: Set<string>;
} {
  const localDefs = new Set<string>();
  for (const m of body.matchAll(LOCAL_FOOTNOTE_DEF_RE)) {
    if (m[1]) localDefs.add(m[1].trim().toLowerCase());
  }
  const missingRawIds: string[] = [];
  const seenMissing = new Set<string>();
  for (const m of body.matchAll(EXTERNAL_GLOBAL_REF_RE)) {
    const rawId = m[1]?.trim();
    if (!rawId) continue;
    const key = rawId.toLowerCase();
    if (localDefs.has(key) || seenMissing.has(key)) continue;
    seenMissing.add(key);
    missingRawIds.push(rawId);
  }
  if (missingRawIds.length === 0) {
    return { parseInput: body, syntheticStubIds: new Set() };
  }
  const stubBlock = missingRawIds
    .map((id) => `[^${id}]: ${SYNTHETIC_GLOBAL_STUB_BODY}`)
    .join("\n\n");
  return {
    parseInput: `${body}\n\n${stubBlock}\n`,
    syntheticStubIds: new Set(missingRawIds.map((id) => id.toLowerCase())),
  };
}

/** Compile a single per-page Markdown transcription into structured PDF page blocks & footnotes. */
export function compilePdfPageMarkdown(
  markdown: string,
  fileLabel = "page.md",
): CompiledMarkdownPage {
  const diagnostics: PdfDiagnostic[] = [];
  const extracted = extractYamlFrontmatter(markdown);
  if (!extracted.ok) {
    diagnostics.push({
      code: "PDF_MD_FRONTMATTER",
      severity: "error",
      file: fileLabel,
      line: extracted.line,
      message:
        extracted.reason === "missing"
          ? "Per-page Markdown must start with YAML frontmatter (--- ... ---)"
          : extracted.message,
    });
    return { pageNumber: 0, blocks: [], footnotes: [], diagnostics };
  }

  const fm = extracted.frontmatter;
  const pageNumber = Number(fm.page);
  if (!Number.isInteger(pageNumber) || pageNumber < 1) {
    diagnostics.push({
      code: "PDF_MD_PAGE",
      severity: "error",
      file: fileLabel,
      line: 2,
      message: `Frontmatter "page" must be a positive integer, got ${String(fm.page)}`,
    });
    return { pageNumber: 0, blocks: [], footnotes: [], diagnostics };
  }

  const { lineOffset, body } = extracted;
  const { parseInput, syntheticStubIds } =
    prepareBodyForCrossPageGlobalRefs(body);
  const tree = pageMarkdownParser.parse(parseInput) as MdNode;

  const lineOf = (node: MdNode): number =>
    (node.position?.start.line ?? 1) + lineOffset;

  const unresolved = parseFrontmatterUnresolved(fm.unresolved);
  const footnoteDefs = collectFootnoteDefs(
    tree,
    pageNumber,
    fileLabel,
    lineOf,
    diagnostics,
  );
  for (const rawStubId of syntheticStubIds) {
    const nsId = namespaceFootnoteId(rawStubId, pageNumber);
    const existing = footnoteDefs.get(nsId);
    if (
      existing &&
      mdPlain(existing.node).trim() === SYNTHETIC_GLOBAL_STUB_BODY
    ) {
      footnoteDefs.delete(nsId);
    }
  }
  const compileInlines = (nodes: MdNode[] | undefined) =>
    compileMarkdownInlines(nodes, {
      pageNumber,
      fileLabel,
      lineOf,
      diagnostics,
      unresolved,
    });

  const blocks: PdfBlock[] = [];
  const footnotes: PdfFootnoteItem[] = [];
  let pendingContinue: boolean | undefined;
  let pendingStitchTarget: string | undefined;
  let pendingGapBefore: boolean | number | undefined;
  let pendingGapLine: number | undefined;
  let pendingCaption: string | undefined;

  const rejectPendingGap = () => {
    if (pendingGapBefore === undefined) return;
    diagnostics.push({
      code: "PDF_MD_DIRECTIVE",
      severity: "error",
      file: fileLabel,
      page: pageNumber,
      line: pendingGapLine,
      message: "::gap must directly precede a paragraph",
    });
    pendingGapBefore = undefined;
    pendingGapLine = undefined;
  };

  const applyPendingContinue = (
    block:
      | Extract<PdfBlock, { kind: "paragraph" }>
      | Extract<PdfBlock, { kind: "table" }>,
  ) => {
    if (pendingContinue !== undefined) {
      block.continueFromPrevPage = pendingContinue;
      pendingContinue = undefined;
    }
    if (block.kind === "paragraph" && pendingStitchTarget !== undefined) {
      block.stitchTarget = pendingStitchTarget;
      pendingStitchTarget = undefined;
    } else if (pendingStitchTarget !== undefined) {
      pendingStitchTarget = undefined;
    }
    if (block.kind === "paragraph" && pendingGapBefore !== undefined) {
      block.gapBefore = pendingGapBefore;
      pendingGapBefore = undefined;
      pendingGapLine = undefined;
    } else if (block.kind !== "paragraph") {
      rejectPendingGap();
    }
  };

  for (const node of tree.children ?? []) {
    if (node.type === "footnoteDefinition" || node.type === "definition") {
      continue;
    }
    if (node.type === "heading") {
      rejectPendingGap();
      const level = Math.min(6, Math.max(1, node.depth ?? 1)) as
        1 | 2 | 3 | 4 | 5 | 6;
      const runs = compileInlines(node.children);
      blocks.push({
        kind: "heading",
        level,
        text: runsToText(runs),
        ...(hasRichRuns(runs) ? { inlines: runs } : {}),
      });
      continue;
    }
    if (node.type === "paragraph") {
      const runs = compileInlines(node.children);
      const para: Extract<PdfBlock, { kind: "paragraph" }> = {
        kind: "paragraph",
        text: runsToText(runs),
        ...(hasRichRuns(runs) ? { inlines: runs } : {}),
      };
      applyPendingContinue(para);
      blocks.push(para);
      continue;
    }
    if (node.type === "blockquote") {
      const paraNodes = (node.children ?? []).filter(
        (c) => c.type === "paragraph",
      );
      for (const pNode of paraNodes) {
        const runs = compileInlines(pNode.children);
        const para: Extract<PdfBlock, { kind: "paragraph" }> = {
          kind: "paragraph",
          voice: "quote",
          text: runsToText(runs),
          ...(hasRichRuns(runs) ? { inlines: runs } : {}),
        };
        applyPendingContinue(para);
        blocks.push(para);
      }
      continue;
    }
    if (node.type === "math") {
      rejectPendingGap();
      blocks.push({
        kind: "math-block",
        tex: node.value ?? "",
        alt: node.value ?? "",
      });
      continue;
    }
    if (node.type === "thematicBreak") {
      rejectPendingGap();
      blocks.push({ kind: "hr" });
      continue;
    }
    if (node.type === "list") {
      rejectPendingGap();
      const items = (node.children ?? []).map((li) => {
        const firstPara = li.children?.find((c) => c.type === "paragraph");
        const runs = compileInlines(firstPara?.children ?? li.children);
        const text = runsToText(runs);
        return hasRichRuns(runs) ? { text, inlines: runs } : text;
      });
      blocks.push({ kind: "list", ordered: Boolean(node.ordered), items });
      continue;
    }
    if (node.type === "table") {
      const rows = (node.children ?? []).map((row, rowIdx) =>
        (row.children ?? []).map((cell, colIdx): PdfTableCell => {
          const runs = compileInlines(cell.children);
          const align = node.align?.[colIdx] ?? undefined;
          return {
            ...(rowIdx === 0 ? { header: true, scope: "col" as const } : {}),
            ...(align ? { align } : {}),
            text: runsToText(runs),
            ...(hasRichRuns(runs) ? { inlines: runs } : {}),
          };
        }),
      );
      const tableBlock: Extract<PdfBlock, { kind: "table" }> = {
        kind: "table",
        caption: pendingCaption ?? "",
        ...(rows.length > 0
          ? { head: [rows[0]], body: rows.slice(1) }
          : { body: [] }),
      };
      pendingCaption = undefined;
      applyPendingContinue(tableBlock);
      diagnostics.push(
        ...validateTableGrid(tableBlock, {
          page: pageNumber,
          file: fileLabel,
          line: lineOf(node),
        }),
      );
      blocks.push(tableBlock);
      continue;
    }
    if (node.type === "code") {
      const rawCode = (node.value ?? "").trim();
      try {
        const parsedJson = JSON.parse(rawCode) as unknown;
        const parsedBlock = pdfBlockSchema.safeParse(parsedJson);
        if (!parsedBlock.success || parsedBlock.data.kind !== "table") {
          diagnostics.push({
            code: "PDF_MD_TABLE_JSON",
            severity: "error",
            file: fileLabel,
            page: pageNumber,
            line: lineOf(node),
            message: `Fenced table JSON failed schema validation: ${parsedBlock.success ? "expected kind=table" : parsedBlock.error.message}`,
          });
        } else {
          applyPendingContinue(parsedBlock.data);
          diagnostics.push(
            ...validateTableGrid(parsedBlock.data, {
              page: pageNumber,
              file: fileLabel,
              line: lineOf(node),
            }),
          );
          blocks.push(parsedBlock.data);
        }
      } catch (err) {
        diagnostics.push({
          code: "PDF_MD_TABLE_JSON",
          severity: "error",
          file: fileLabel,
          page: pageNumber,
          line: lineOf(node),
          message: `Invalid JSON in fenced block: ${String(err)}`,
        });
      }
      continue;
    }
    if (node.type === "leafDirective" || node.type === "containerDirective") {
      const attrs = node.attributes ?? {};
      const name = node.name ?? "";
      if (name === "continue-prev") {
        pendingContinue = true;
        if (typeof attrs.target === "string" && attrs.target.trim()) {
          pendingStitchTarget = attrs.target.trim();
        }
      } else if (name === "no-continue-prev") {
        pendingContinue = false;
        pendingStitchTarget = undefined;
      } else if (name === "stitch-next" || name === "no-stitch-next") {
        const prev = blocks[blocks.length - 1];
        if (prev && (prev.kind === "paragraph" || prev.kind === "table")) {
          prev.stitchWithNextPage = name === "stitch-next";
          if (
            name === "stitch-next" &&
            typeof attrs.id === "string" &&
            attrs.id.trim()
          ) {
            prev.id = attrs.id.trim();
          }
        } else {
          diagnostics.push({
            code: "PDF_MD_DIRECTIVE",
            severity: "error",
            file: fileLabel,
            page: pageNumber,
            line: lineOf(node),
            message: `::${name} must directly follow a paragraph or table`,
          });
        }
      } else if (name === "caption") {
        pendingCaption = mdPlain(node).trim();
      } else if (name === "gap") {
        if (attrs.lines !== undefined) {
          const parsedLines = Number(attrs.lines);
          if (!Number.isFinite(parsedLines) || parsedLines <= 0) {
            diagnostics.push({
              code: "PDF_MD_DIRECTIVE",
              severity: "error",
              file: fileLabel,
              page: pageNumber,
              line: lineOf(node),
              message:
                '::gap requires a positive numeric lines="..." attribute',
            });
          } else {
            pendingGapBefore = parsedLines;
            pendingGapLine = lineOf(node);
          }
        } else {
          pendingGapBefore = true;
          pendingGapLine = lineOf(node);
        }
      } else if (name === "align") {
        const to = attrs.to;
        const validAligns = ["left", "center", "right"];
        if (!to || !validAligns.includes(to)) {
          diagnostics.push({
            code: "PDF_MD_DIRECTIVE",
            severity: "error",
            file: fileLabel,
            page: pageNumber,
            line: lineOf(node),
            message: `:::align requires to in ${validAligns.join("|")}`,
          });
        } else {
          for (const child of node.children ?? []) {
            if (child.type !== "paragraph") {
              diagnostics.push({
                code: "PDF_MD_ALIGN_UNSUPPORTED_CHILD",
                severity: "error",
                file: fileLabel,
                page: pageNumber,
                line: lineOf(child),
                message: `:::align supports paragraphs only; move "${child.type}" outside :::align`,
              });
              continue;
            }
            const runs = compileInlines(child.children);
            const para: Extract<PdfBlock, { kind: "paragraph" }> = {
              kind: "paragraph",
              align: to as Extract<PdfBlock, { kind: "paragraph" }>["align"],
              text: runsToText(runs),
              ...(hasRichRuns(runs) ? { inlines: runs } : {}),
            };
            applyPendingContinue(para);
            blocks.push(para);
          }
        }
      } else if (name === "subtitle" || name === "byline") {
        const prev = blocks[blocks.length - 1];
        if (prev?.kind === "heading") {
          if (name === "subtitle") prev.subtitle = mdPlain(node).trim();
          else prev.byline = mdPlain(node).trim();
        } else {
          diagnostics.push({
            code: "PDF_MD_DIRECTIVE",
            severity: "error",
            file: fileLabel,
            page: pageNumber,
            line: lineOf(node),
            message: `::${name} must directly follow a heading`,
          });
        }
      } else if (name === "voice") {
        const kind = attrs.kind;
        const validVoices = [
          "body",
          "epigraph",
          "quote",
          "verse",
          "dialogue",
          "signature",
        ];
        const validAligns = ["left", "center", "right"];
        if (!kind || !validVoices.includes(kind)) {
          diagnostics.push({
            code: "PDF_MD_DIRECTIVE",
            severity: "error",
            file: fileLabel,
            page: pageNumber,
            line: lineOf(node),
            message: `:::voice requires kind in ${validVoices.join("|")}`,
          });
        } else if (attrs.align && !validAligns.includes(attrs.align)) {
          diagnostics.push({
            code: "PDF_MD_DIRECTIVE",
            severity: "error",
            file: fileLabel,
            page: pageNumber,
            line: lineOf(node),
            message: `:::voice align must be in ${validAligns.join("|")}`,
          });
        } else {
          for (const child of node.children ?? []) {
            if (child.type !== "paragraph") {
              diagnostics.push({
                code: "PDF_MD_VOICE_UNSUPPORTED_CHILD",
                severity: "error",
                file: fileLabel,
                page: pageNumber,
                line: lineOf(child),
                message: `:::voice supports paragraphs only; move "${child.type}" outside :::voice`,
              });
              continue;
            }
            const runs = compileInlines(child.children);
            const para: Extract<PdfBlock, { kind: "paragraph" }> = {
              kind: "paragraph",
              voice: kind as Extract<PdfBlock, { kind: "paragraph" }>["voice"],
              ...(attrs.align
                ? {
                    align: attrs.align as Extract<
                      PdfBlock,
                      { kind: "paragraph" }
                    >["align"],
                  }
                : {}),
              text: runsToText(runs),
              ...(hasRichRuns(runs) ? { inlines: runs } : {}),
            };
            applyPendingContinue(para);
            blocks.push(para);
          }
        }
      } else if (name === "figure") {
        rejectPendingGap();
        if (!attrs.src || attrs.alt === undefined) {
          diagnostics.push({
            code: "PDF_MD_DIRECTIVE",
            severity: "error",
            file: fileLabel,
            page: pageNumber,
            line: lineOf(node),
            message: "::figure requires src and alt attributes",
          });
        } else {
          const hasFormattingNode = (n: MdNode): boolean =>
            n.type === "emphasis" ||
            n.type === "strong" ||
            n.type === "inlineCode" ||
            Boolean(n.children?.some(hasFormattingNode));
          const cap = mdPlain(node).trim();
          if (hasFormattingNode(node) || /[*`]/u.test(cap)) {
            diagnostics.push({
              code: "PDF_MD_FIGURE_CAPTION_FORMATTING",
              severity: "warning",
              file: fileLabel,
              page: pageNumber,
              line: lineOf(node),
              message:
                "::figure[...] caption contains inline Markdown formatting (* or `); captions render as plain text",
            });
          }
          blocks.push({
            kind: "figure",
            src: attrs.src,
            alt: attrs.alt,
            ...(attrs.decorative === "true" ? { decorative: true } : {}),
            ...(cap ? { caption: cap } : {}),
          });
        }
      } else if (name === "footnote-continue") {
        const fnId = attrs.id?.trim();
        const label = attrs.label?.trim() || "1";
        if (!fnId) {
          diagnostics.push({
            code: "PDF_MD_DIRECTIVE",
            severity: "error",
            file: fileLabel,
            page: pageNumber,
            line: lineOf(node),
            message: '::footnote-continue requires id="..."',
          });
        } else {
          const runs = compileInlines(node.children);
          footnotes.push({
            id: fnId,
            label,
            text: runsToText(runs),
            ...(hasRichRuns(runs) ? { inlines: runs } : {}),
            continueFromPrevPage: true,
          });
        }
      } else if (name === "unresolved") {
        unresolved.push({
          reason: mdPlain(node).trim() || "Illegible glyph",
          ...(attrs.location
            ? { location: attrs.location }
            : { location: `line ${lineOf(node)}` }),
          ...(attrs.context ? { context: attrs.context } : {}),
        });
      } else {
        diagnostics.push({
          code: "PDF_MD_DIRECTIVE",
          severity: "error",
          file: fileLabel,
          page: pageNumber,
          line: lineOf(node),
          message: `Unsupported block directive ::${name}`,
        });
      }
      continue;
    }

    diagnostics.push({
      code: "PDF_MD_UNSUPPORTED",
      severity: "error",
      file: fileLabel,
      page: pageNumber,
      line: lineOf(node),
      message: `Unsupported block Markdown node "${node.type}"`,
    });
  }
  rejectPendingGap();

  for (const [fnId, def] of footnoteDefs.entries()) {
    const firstPara = def.node.children?.find((c) => c.type === "paragraph");
    const runs = compileInlines(firstPara?.children ?? def.node.children);
    footnotes.push({
      id: fnId,
      label: def.label,
      text: runsToText(runs),
      ...(hasRichRuns(runs) ? { inlines: runs } : {}),
    });
  }

  const transcribedBy =
    typeof fm.transcribedBy === "string" && fm.transcribedBy.trim()
      ? fm.transcribedBy.trim()
      : undefined;
  const renderSha =
    typeof fm.renderSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(fm.renderSha256)
      ? fm.renderSha256
      : undefined;
  const dpiVal = typeof fm.dpi === "number" && fm.dpi > 0 ? fm.dpi : undefined;
  const tilesReviewed = Array.isArray(fm.tilesReviewed)
    ? fm.tilesReviewed.filter(
        (t): t is string => typeof t === "string" && t.trim().length > 0,
      )
    : undefined;

  return {
    pageNumber,
    ...(typeof fm.sourceSha256 === "string"
      ? { sourceSha256: fm.sourceSha256 }
      : {}),
    ...(typeof fm.sectionId === "string" && fm.sectionId.trim()
      ? { sectionId: fm.sectionId.trim() }
      : {}),
    blocks,
    footnotes,
    ...(transcribedBy || unresolved.length > 0
      ? {
          transcription: {
            transcribedBy: transcribedBy ?? "unknown-worker",
            unresolved,
          },
        }
      : {}),
    ...(renderSha && dpiVal
      ? {
          render: {
            ...(typeof fm.renderPath === "string"
              ? { path: fm.renderPath }
              : {}),
            sha256: renderSha,
            dpi: dpiVal,
            ...(tilesReviewed?.length ? { tilesReviewed } : {}),
          },
        }
      : {}),
    diagnostics,
  };
}
