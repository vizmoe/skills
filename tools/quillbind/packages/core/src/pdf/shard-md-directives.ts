import type {
  PdfBlock,
  PdfDiagnostic,
  PdfFootnoteItem,
  PdfInlineRun,
  PdfUnresolvedItem,
} from "../pdf-model.js";
import {
  compileMarkdownInlines,
  hasRichRuns,
  mdPlain,
  runsToText,
  type MdNode,
} from "./shard-md-inlines.js";

export interface CompileState {
  pageNumber: number;
  fileLabel: string;
  lineOf: (node: MdNode) => number;
  diagnostics: PdfDiagnostic[];
  unresolved: PdfUnresolvedItem[];
  blocks: PdfBlock[];
  footnotes: PdfFootnoteItem[];
  pendingContinue?: boolean;
  pendingStitchTarget?: string;
  pendingGapBefore?: boolean | number;
  pendingGapLine?: number;
  pendingCaption?: string;
}

const VALID_ALIGNS = new Set(["left", "center", "right"]);
const VALID_VOICES = new Set([
  "body",
  "epigraph",
  "quote",
  "verse",
  "dialogue",
  "signature",
]);

export function pushDiagnostic(
  state: CompileState,
  code: string,
  message: string,
  line: number | undefined,
  severity: "error" | "warning" = "error",
): void {
  state.diagnostics.push({
    code,
    severity,
    file: state.fileLabel,
    page: state.pageNumber,
    line,
    message,
  });
}

export function compileInlines(
  state: CompileState,
  nodes: MdNode[] | undefined,
): PdfInlineRun[] {
  return compileMarkdownInlines(nodes, {
    pageNumber: state.pageNumber,
    fileLabel: state.fileLabel,
    lineOf: state.lineOf,
    diagnostics: state.diagnostics,
    unresolved: state.unresolved,
  });
}

export function rejectPendingGap(state: CompileState): void {
  if (state.pendingGapBefore === undefined) return;
  pushDiagnostic(
    state,
    "PDF_MD_DIRECTIVE",
    "::gap must directly precede a paragraph",
    state.pendingGapLine,
  );
  state.pendingGapBefore = undefined;
  state.pendingGapLine = undefined;
}

export function applyPendingContinue(
  state: CompileState,
  block:
    | Extract<PdfBlock, { kind: "paragraph" }>
    | Extract<PdfBlock, { kind: "table" }>,
): void {
  if (state.pendingContinue !== undefined) {
    block.continueFromPrevPage = state.pendingContinue;
    state.pendingContinue = undefined;
  }
  if (state.pendingStitchTarget !== undefined) {
    if (block.kind === "paragraph") {
      block.stitchTarget = state.pendingStitchTarget;
    }
    state.pendingStitchTarget = undefined;
  }
  if (block.kind === "paragraph" && state.pendingGapBefore !== undefined) {
    block.gapBefore = state.pendingGapBefore;
    state.pendingGapBefore = undefined;
    state.pendingGapLine = undefined;
  } else if (block.kind !== "paragraph") {
    rejectPendingGap(state);
  }
}

export function pushParagraphNode(
  state: CompileState,
  children: MdNode[] | undefined,
  extra: Partial<
    Pick<Extract<PdfBlock, { kind: "paragraph" }>, "voice" | "align">
  > = {},
): void {
  const runs = compileInlines(state, children);
  const para: Extract<PdfBlock, { kind: "paragraph" }> = {
    kind: "paragraph",
    ...extra,
    text: runsToText(runs),
    ...(hasRichRuns(runs) ? { inlines: runs } : {}),
  };
  applyPendingContinue(state, para);
  state.blocks.push(para);
}

function compileContinuePrevDirective(
  state: CompileState,
  attrs: Record<string, string>,
): void {
  state.pendingContinue = true;
  if (typeof attrs.target === "string" && attrs.target.trim()) {
    state.pendingStitchTarget = attrs.target.trim();
  }
}

function compileStitchNextDirective(
  state: CompileState,
  node: MdNode,
  name: "stitch-next" | "no-stitch-next",
  attrs: Record<string, string>,
): void {
  const prev = state.blocks.at(-1);
  if (prev?.kind !== "paragraph" && prev?.kind !== "table") {
    pushDiagnostic(
      state,
      "PDF_MD_DIRECTIVE",
      `::${name} must directly follow a paragraph or table`,
      state.lineOf(node),
    );
    return;
  }
  prev.stitchWithNextPage = name === "stitch-next";
  if (
    name === "stitch-next" &&
    typeof attrs.id === "string" &&
    attrs.id.trim()
  ) {
    prev.id = attrs.id.trim();
  }
}

function compileGapDirective(
  state: CompileState,
  node: MdNode,
  attrs: Record<string, string>,
): void {
  if (attrs.lines === undefined) {
    state.pendingGapBefore = true;
    state.pendingGapLine = state.lineOf(node);
    return;
  }
  const parsedLines = Number(attrs.lines);
  if (!Number.isFinite(parsedLines) || parsedLines <= 0) {
    pushDiagnostic(
      state,
      "PDF_MD_DIRECTIVE",
      '::gap requires a positive numeric lines="..." attribute',
      state.lineOf(node),
    );
    return;
  }
  state.pendingGapBefore = parsedLines;
  state.pendingGapLine = state.lineOf(node);
}

function compileParagraphContainerChildren(
  state: CompileState,
  node: MdNode,
  directiveName: "align" | "voice",
  extra: Partial<
    Pick<Extract<PdfBlock, { kind: "paragraph" }>, "voice" | "align">
  >,
): void {
  const errCode =
    directiveName === "align"
      ? "PDF_MD_ALIGN_UNSUPPORTED_CHILD"
      : "PDF_MD_VOICE_UNSUPPORTED_CHILD";
  for (const child of node.children ?? []) {
    if (child.type !== "paragraph") {
      pushDiagnostic(
        state,
        errCode,
        `:::${directiveName} supports paragraphs only; move "${child.type}" outside :::${directiveName}`,
        state.lineOf(child),
      );
      continue;
    }
    pushParagraphNode(state, child.children, extra);
  }
}

function compileAlignDirective(
  state: CompileState,
  node: MdNode,
  attrs: Record<string, string>,
): void {
  const to = attrs.to;
  if (!to || !VALID_ALIGNS.has(to)) {
    pushDiagnostic(
      state,
      "PDF_MD_DIRECTIVE",
      `:::align requires to in ${[...VALID_ALIGNS].join("|")}`,
      state.lineOf(node),
    );
    return;
  }
  compileParagraphContainerChildren(state, node, "align", {
    align: to as Extract<PdfBlock, { kind: "paragraph" }>["align"],
  });
}

function compileHeadingMetaDirective(
  state: CompileState,
  node: MdNode,
  name: "subtitle" | "byline",
): void {
  const prev = state.blocks.at(-1);
  if (prev?.kind !== "heading") {
    pushDiagnostic(
      state,
      "PDF_MD_DIRECTIVE",
      `::${name} must directly follow a heading`,
      state.lineOf(node),
    );
    return;
  }
  if (name === "subtitle") prev.subtitle = mdPlain(node).trim();
  else prev.byline = mdPlain(node).trim();
}

function compileVoiceDirective(
  state: CompileState,
  node: MdNode,
  attrs: Record<string, string>,
): void {
  const kind = attrs.kind;
  if (!kind || !VALID_VOICES.has(kind)) {
    pushDiagnostic(
      state,
      "PDF_MD_DIRECTIVE",
      `:::voice requires kind in ${[...VALID_VOICES].join("|")}`,
      state.lineOf(node),
    );
    return;
  }
  if (attrs.align && !VALID_ALIGNS.has(attrs.align)) {
    pushDiagnostic(
      state,
      "PDF_MD_DIRECTIVE",
      `:::voice align must be in ${[...VALID_ALIGNS].join("|")}`,
      state.lineOf(node),
    );
    return;
  }
  compileParagraphContainerChildren(state, node, "voice", {
    voice: kind as Extract<PdfBlock, { kind: "paragraph" }>["voice"],
    ...(attrs.align
      ? {
          align: attrs.align as Extract<
            PdfBlock,
            { kind: "paragraph" }
          >["align"],
        }
      : {}),
  });
}

function hasFormattingNode(n: MdNode): boolean {
  return (
    n.type === "emphasis" ||
    n.type === "strong" ||
    n.type === "inlineCode" ||
    Boolean(n.children?.some(hasFormattingNode))
  );
}

function compileFigureDirective(
  state: CompileState,
  node: MdNode,
  attrs: Record<string, string>,
): void {
  rejectPendingGap(state);
  if (!attrs.src || attrs.alt === undefined) {
    pushDiagnostic(
      state,
      "PDF_MD_DIRECTIVE",
      "::figure requires src and alt attributes",
      state.lineOf(node),
    );
    return;
  }
  const cap = mdPlain(node).trim();
  if (hasFormattingNode(node) || /[*`]/u.test(cap)) {
    pushDiagnostic(
      state,
      "PDF_MD_FIGURE_CAPTION_FORMATTING",
      "::figure[...] caption contains inline Markdown formatting (* or `); captions render as plain text",
      state.lineOf(node),
      "warning",
    );
  }
  state.blocks.push({
    kind: "figure",
    src: attrs.src,
    alt: attrs.alt,
    ...(attrs.decorative === "true" ? { decorative: true } : {}),
    ...(cap ? { caption: cap } : {}),
  });
}

function compileFootnoteContinueDirective(
  state: CompileState,
  node: MdNode,
  attrs: Record<string, string>,
): void {
  const fnId = attrs.id?.trim();
  const label = attrs.label?.trim() || "1";
  if (!fnId) {
    pushDiagnostic(
      state,
      "PDF_MD_DIRECTIVE",
      '::footnote-continue requires id="..."',
      state.lineOf(node),
    );
    return;
  }
  const runs = compileInlines(state, node.children);
  state.footnotes.push({
    id: fnId,
    label,
    text: runsToText(runs),
    ...(hasRichRuns(runs) ? { inlines: runs } : {}),
    continueFromPrevPage: true,
  });
}

export function compileDirectiveNode(state: CompileState, node: MdNode): void {
  const attrs = node.attributes ?? {};
  const name = node.name ?? "";
  switch (name) {
    case "continue-prev":
      compileContinuePrevDirective(state, attrs);
      return;
    case "no-continue-prev":
      state.pendingContinue = false;
      state.pendingStitchTarget = undefined;
      return;
    case "stitch-next":
    case "no-stitch-next":
      compileStitchNextDirective(state, node, name, attrs);
      return;
    case "caption":
      state.pendingCaption = mdPlain(node).trim();
      return;
    case "gap":
      compileGapDirective(state, node, attrs);
      return;
    case "align":
      compileAlignDirective(state, node, attrs);
      return;
    case "subtitle":
    case "byline":
      compileHeadingMetaDirective(state, node, name);
      return;
    case "voice":
      compileVoiceDirective(state, node, attrs);
      return;
    case "figure":
      compileFigureDirective(state, node, attrs);
      return;
    case "footnote-continue":
      compileFootnoteContinueDirective(state, node, attrs);
      return;
    case "unresolved":
      state.unresolved.push({
        reason: mdPlain(node).trim() || "Illegible glyph",
        location: attrs.location || `line ${state.lineOf(node)}`,
        ...(attrs.context ? { context: attrs.context } : {}),
      });
      return;
    default:
      pushDiagnostic(
        state,
        "PDF_MD_DIRECTIVE",
        `Unsupported block directive ::${name}`,
        state.lineOf(node),
      );
  }
}
