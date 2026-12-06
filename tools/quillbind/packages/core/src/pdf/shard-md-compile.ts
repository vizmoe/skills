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
  applyPendingContinue,
  compileDirectiveNode,
  compileInlines,
  pushDiagnostic,
  pushParagraphNode,
  rejectPendingGap,
  type CompileState,
} from "./shard-md-directives.js";
import {
  collectFootnoteDefs,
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

function compileHeadingNode(state: CompileState, node: MdNode): void {
  rejectPendingGap(state);
  const level = Math.min(6, Math.max(1, node.depth ?? 1)) as
    1 | 2 | 3 | 4 | 5 | 6;
  const runs = compileInlines(state, node.children);
  state.blocks.push({
    kind: "heading",
    level,
    text: runsToText(runs),
    ...(hasRichRuns(runs) ? { inlines: runs } : {}),
  });
}

function compileBlockquoteNode(state: CompileState, node: MdNode): void {
  for (const child of node.children ?? []) {
    if (child.type === "paragraph") {
      pushParagraphNode(state, child.children, { voice: "quote" });
    }
  }
}

function compileListNode(state: CompileState, node: MdNode): void {
  rejectPendingGap(state);
  const items = (node.children ?? []).map((li) => {
    const firstPara = li.children?.find((c) => c.type === "paragraph");
    const runs = compileInlines(state, firstPara?.children ?? li.children);
    const text = runsToText(runs);
    return hasRichRuns(runs) ? { text, inlines: runs } : text;
  });
  state.blocks.push({ kind: "list", ordered: Boolean(node.ordered), items });
}

function compileTableCell(
  state: CompileState,
  cell: MdNode,
  align: "left" | "center" | "right" | null | undefined,
  isHeader: boolean,
): PdfTableCell {
  const runs = compileInlines(state, cell.children);
  return {
    ...(isHeader ? { header: true, scope: "col" as const } : {}),
    ...(align ? { align } : {}),
    text: runsToText(runs),
    ...(hasRichRuns(runs) ? { inlines: runs } : {}),
  };
}

function compileTableNode(state: CompileState, node: MdNode): void {
  const rows = (node.children ?? []).map((row, rowIdx) =>
    (row.children ?? []).map((cell, colIdx) =>
      compileTableCell(state, cell, node.align?.[colIdx], rowIdx === 0),
    ),
  );
  const tableBlock: Extract<PdfBlock, { kind: "table" }> = {
    kind: "table",
    caption: state.pendingCaption ?? "",
    ...(rows.length > 0
      ? { head: [rows[0]], body: rows.slice(1) }
      : { body: [] }),
  };
  state.pendingCaption = undefined;
  applyPendingContinue(state, tableBlock);
  state.diagnostics.push(
    ...validateTableGrid(tableBlock, {
      page: state.pageNumber,
      file: state.fileLabel,
      line: state.lineOf(node),
    }),
  );
  state.blocks.push(tableBlock);
}

function compileCodeBlockNode(state: CompileState, node: MdNode): void {
  const rawCode = (node.value ?? "").trim();
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawCode);
  } catch (err) {
    pushDiagnostic(
      state,
      "PDF_MD_TABLE_JSON",
      `Invalid JSON in fenced block: ${String(err)}`,
      state.lineOf(node),
    );
    return;
  }
  const parsedBlock = pdfBlockSchema.safeParse(parsedJson);
  if (!parsedBlock.success || parsedBlock.data.kind !== "table") {
    const reason = parsedBlock.success
      ? "expected kind=table"
      : parsedBlock.error.message;
    pushDiagnostic(
      state,
      "PDF_MD_TABLE_JSON",
      `Fenced table JSON failed schema validation: ${reason}`,
      state.lineOf(node),
    );
    return;
  }
  applyPendingContinue(state, parsedBlock.data);
  state.diagnostics.push(
    ...validateTableGrid(parsedBlock.data, {
      page: state.pageNumber,
      file: state.fileLabel,
      line: state.lineOf(node),
    }),
  );
  state.blocks.push(parsedBlock.data);
}

function compileBlockNode(state: CompileState, node: MdNode): void {
  switch (node.type) {
    case "footnoteDefinition":
    case "definition":
      return;
    case "heading":
      compileHeadingNode(state, node);
      return;
    case "paragraph":
      pushParagraphNode(state, node.children);
      return;
    case "blockquote":
      compileBlockquoteNode(state, node);
      return;
    case "math":
      rejectPendingGap(state);
      state.blocks.push({
        kind: "math-block",
        tex: node.value ?? "",
        alt: node.value ?? "",
      });
      return;
    case "thematicBreak":
      rejectPendingGap(state);
      state.blocks.push({ kind: "hr" });
      return;
    case "list":
      compileListNode(state, node);
      return;
    case "table":
      compileTableNode(state, node);
      return;
    case "code":
      compileCodeBlockNode(state, node);
      return;
    case "leafDirective":
    case "containerDirective":
      compileDirectiveNode(state, node);
      return;
    default:
      pushDiagnostic(
        state,
        "PDF_MD_UNSUPPORTED",
        `Unsupported block Markdown node "${node.type}"`,
        state.lineOf(node),
      );
  }
}

function stripSyntheticStubDefs(
  footnoteDefs: Map<string, { label: string; node: MdNode }>,
  syntheticStubIds: ReadonlySet<string>,
  pageNumber: number,
): void {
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
}

function appendFootnoteDefs(
  state: CompileState,
  footnoteDefs: ReadonlyMap<string, { label: string; node: MdNode }>,
): void {
  for (const [fnId, def] of footnoteDefs.entries()) {
    const firstPara = def.node.children?.find((c) => c.type === "paragraph");
    const runs = compileInlines(
      state,
      firstPara?.children ?? def.node.children,
    );
    state.footnotes.push({
      id: fnId,
      label: def.label,
      text: runsToText(runs),
      ...(hasRichRuns(runs) ? { inlines: runs } : {}),
    });
  }
}

function extractRenderMetadata(
  fm: Record<string, unknown>,
): CompiledMarkdownPage["render"] {
  const renderSha =
    typeof fm.renderSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(fm.renderSha256)
      ? fm.renderSha256
      : undefined;
  const dpiVal = typeof fm.dpi === "number" && fm.dpi > 0 ? fm.dpi : undefined;
  if (!renderSha || !dpiVal) return undefined;
  const tilesReviewed = Array.isArray(fm.tilesReviewed)
    ? fm.tilesReviewed.filter(
        (t): t is string => typeof t === "string" && t.trim().length > 0,
      )
    : undefined;
  return {
    ...(typeof fm.renderPath === "string" ? { path: fm.renderPath } : {}),
    sha256: renderSha,
    dpi: dpiVal,
    ...(tilesReviewed?.length ? { tilesReviewed } : {}),
  };
}

function buildCompiledMetadata(
  fm: Record<string, unknown>,
  unresolved: PdfUnresolvedItem[],
): Pick<
  CompiledMarkdownPage,
  "sourceSha256" | "sectionId" | "transcription" | "render"
> {
  const transcribedBy =
    typeof fm.transcribedBy === "string" && fm.transcribedBy.trim()
      ? fm.transcribedBy.trim()
      : undefined;
  const sectionId =
    typeof fm.sectionId === "string" && fm.sectionId.trim()
      ? fm.sectionId.trim()
      : undefined;
  const render = extractRenderMetadata(fm);
  return {
    ...(typeof fm.sourceSha256 === "string"
      ? { sourceSha256: fm.sourceSha256 }
      : {}),
    ...(sectionId ? { sectionId } : {}),
    ...(transcribedBy || unresolved.length > 0
      ? {
          transcription: {
            transcribedBy: transcribedBy ?? "unknown-worker",
            unresolved,
          },
        }
      : {}),
    ...(render ? { render } : {}),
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

  const state: CompileState = {
    pageNumber,
    fileLabel,
    lineOf,
    diagnostics,
    unresolved: parseFrontmatterUnresolved(fm.unresolved),
    blocks: [],
    footnotes: [],
  };
  const footnoteDefs = collectFootnoteDefs(
    tree,
    pageNumber,
    fileLabel,
    lineOf,
    diagnostics,
  );
  stripSyntheticStubDefs(footnoteDefs, syntheticStubIds, pageNumber);

  for (const node of tree.children ?? []) {
    compileBlockNode(state, node);
  }
  rejectPendingGap(state);
  appendFootnoteDefs(state, footnoteDefs);

  return {
    pageNumber,
    ...buildCompiledMetadata(fm, state.unresolved),
    blocks: state.blocks,
    footnotes: state.footnotes,
    diagnostics,
  };
}
