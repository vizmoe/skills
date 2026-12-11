import { fail } from "../errors.js";
import type { createMathCompiler } from "../math.js";
import type {
  PdfBlock,
  PdfFootnoteItem,
  PdfInlineRun,
  PdfTableCell,
} from "../pdf-model.js";
import {
  isOpeningParagraphAfter,
  paragraphAlignClass,
  paragraphGapClass,
} from "../styles.js";
import { relative } from "../xhtml.js";
import { escapeXml as e, xml } from "../xml.js";
import type { NavItem } from "./epub-render.js";

export interface ChapterFootnote extends PdfFootnoteItem {
  sourcePage: number;
}

export type ChapterBucketItem =
  | { kind: "pagebreak"; page: number }
  | { kind: "block"; block: PdfBlock; page: number };

export interface ChapterBucket {
  id: string;
  href: string;
  title: string;
  inlines?: PdfInlineRun[];
  subtitle?: string;
  byline?: string;
  startPage: number;
  items: ChapterBucketItem[];
  footnotes: ChapterFootnote[];
}

export interface BookNoteRegistry {
  targets: Map<string, { bucketId: string; href: string; elementId: string }>;
  refsByNoteId: Map<
    string,
    {
      sourceBucketId: string;
      sourceHref: string;
      refId: string;
      page: number;
    }[]
  >;
}

export interface ChapterRenderContext {
  bucket: ChapterBucket;
  compileMath: ReturnType<typeof createMathCompiler>;
  registerImage: (
    srcPath: string,
    isCover?: boolean,
  ) => Promise<{ id: string; href: string; mediaType: string }>;
  figureProvenance: NonNullable<
    Extract<PdfBlock, { kind: "figure" }>["provenance"]
  >[];
  pageListItems: NavItem[];
  bookNotes?: BookNoteRegistry;
  htmlParts: string[];
  subHeadings: NavItem[];
  noteRefsByNoteId: Map<string, string[]>;
  noteRefPageById: Map<string, number>;
  hasMath: boolean;
  prevHeadingLevel: number;
  subHeadingIndex: number;
  prevBlockKind: string | undefined;
  noteRefSeq: number;
  usedRegionLabels: Set<string>;
}

function uniqueRegionLabel(
  ctx: ChapterRenderContext,
  rawLabel: string,
): string {
  const base = rawLabel.trim() || "Region";
  if (!ctx.usedRegionLabels.has(base)) {
    ctx.usedRegionLabels.add(base);
    return base;
  }
  let n = 2;
  let candidate = `${base} (${n})`;
  while (ctx.usedRegionLabels.has(candidate)) {
    n++;
    candidate = `${base} (${n})`;
  }
  ctx.usedRegionLabels.add(candidate);
  return candidate;
}

function cellHasVisibleContent(cell: PdfTableCell): boolean {
  if ((cell.text ?? "").trim().length > 0) return true;
  if (!cell.inlines || cell.inlines.length === 0) return false;
  return cell.inlines.some((r) => {
    if (r.kind === "text") return r.text.trim().length > 0;
    if (r.kind === "ruby") return r.base.trim().length > 0;
    return true;
  });
}

export function headingPlainTitle(
  inlines: PdfInlineRun[] | undefined,
  fallback: string,
): string {
  if (!inlines || inlines.length === 0) return fallback;
  const plain = inlines
    .filter((r) => r.kind !== "noteref")
    .map((r) => {
      if (r.kind === "text") return r.text;
      if (r.kind === "ruby") return r.base;
      return r.alt || r.tex || "";
    })
    .join("")
    .trim();
  return plain || fallback;
}

export function validateOrCompileMath(
  compileMath: ReturnType<typeof createMathCompiler>,
  expr: { tex?: string; mathml?: string; alt: string },
  display: boolean,
): string {
  if (expr.mathml) {
    let raw = expr.mathml.trim();
    if (!raw.includes("xmlns=")) {
      raw = raw.replace(
        /^<math\b/,
        `<math xmlns="http://www.w3.org/1998/Math/MathML"`,
      );
    }
    if (!raw.includes("alttext=") && expr.alt) {
      raw = raw.replace(/^<math\b/, `<math alttext="${e(expr.alt)}"`);
    }
    xml(raw, "MathML");
    return raw;
  }
  if (expr.tex) return compileMath(expr.tex, display).mathml;
  fail("MATH_CONVERSION", "Formula block requires either tex or mathml");
}

function renderTextInlineRun(
  run: Extract<PdfInlineRun, { kind: "text" }>,
): string {
  let out = e(run.text);
  if (run.code) out = `<code>${out}</code>`;
  if (run.bold) out = `<strong>${out}</strong>`;
  if (run.italic) out = `<em>${out}</em>`;
  if (run.sup) out = `<sup>${out}</sup>`;
  if (run.sub) out = `<sub>${out}</sub>`;
  return out;
}

function renderNoteRefInlineRun(
  run: Extract<PdfInlineRun, { kind: "noteref" }>,
  pageNum: number,
  ctx: ChapterRenderContext,
): string {
  ctx.noteRefSeq++;
  const refId = `fnref-${ctx.bucket.id}-${run.id}-${ctx.noteRefSeq}`;
  const list = ctx.noteRefsByNoteId.get(run.id) ?? [];
  list.push(refId);
  ctx.noteRefsByNoteId.set(run.id, list);
  if (!ctx.noteRefPageById.has(run.id))
    ctx.noteRefPageById.set(run.id, pageNum);
  const globalTarget = ctx.bookNotes?.targets.get(run.id);
  const fallbackId = `fn-${ctx.bucket.id}-${run.id}`;
  const localElementId = globalTarget?.elementId ?? fallbackId;
  const targetHref =
    globalTarget && globalTarget.href !== ctx.bucket.href
      ? `${relative(ctx.bucket.href, globalTarget.href)}#${globalTarget.elementId}`
      : `#${localElementId}`;
  return `<a epub:type="noteref" role="doc-noteref" id="${e(refId)}" href="${e(targetHref)}"><sup>${e(run.label)}</sup></a>`;
}

function renderSingleInlineRun(
  run: PdfInlineRun,
  pageNum: number,
  ctx: ChapterRenderContext,
): string {
  if (run.kind === "text") return renderTextInlineRun(run);
  if (run.kind === "ruby") {
    return `<ruby>${e(run.base)}<rt>${e(run.rt)}</rt></ruby>`;
  }
  if (run.kind === "math-inline") {
    ctx.hasMath = true;
    const mml = validateOrCompileMath(ctx.compileMath, run, false);
    const label = run.alt?.trim() || run.tex?.trim() || "formula";
    return `<span class="math-inline" tabindex="0" role="math" aria-label="${e(label)}">${mml}</span>`;
  }
  return renderNoteRefInlineRun(run, pageNum, ctx);
}

export function renderInlineRuns(
  runs: PdfInlineRun[] | undefined,
  fallbackText: string,
  pageNum: number,
  ctx: ChapterRenderContext,
): string {
  if (!runs || runs.length === 0) return e(fallbackText);
  return runs.map((r) => renderSingleInlineRun(r, pageNum, ctx)).join("");
}

function renderTableCell(
  cell: PdfTableCell,
  defaultHeader: boolean,
  pageNum: number,
  ctx: ChapterRenderContext,
): string {
  const isHeader =
    (cell.header ?? defaultHeader) && cellHasVisibleContent(cell);
  const tag = isHeader ? "th" : "td";
  const scopeAttr = isHeader ? ` scope="${e(cell.scope ?? "col")}"` : "";
  const rsAttr =
    cell.rowspan && cell.rowspan > 1 ? ` rowspan="${cell.rowspan}"` : "";
  const csAttr =
    cell.colspan && cell.colspan > 1 ? ` colspan="${cell.colspan}"` : "";
  const alignClass = cell.align ? ` class="align-${cell.align}"` : "";
  const inner = renderInlineRuns(cell.inlines, cell.text ?? "", pageNum, ctx);
  return `<${tag}${scopeAttr}${rsAttr}${csAttr}${alignClass}>${inner}</${tag}>`;
}

function renderTableRow(
  row: PdfTableCell[],
  defaultHeader: boolean,
  pageNum: number,
  ctx: ChapterRenderContext,
): string {
  const cells = row
    .map((c) => renderTableCell(c, defaultHeader, pageNum, ctx))
    .join("");
  return `<tr>${cells}</tr>`;
}

function renderTableSection(
  tag: "thead" | "tbody" | "tfoot",
  rows: PdfTableCell[][],
  defaultHeader: boolean,
  pageNum: number,
  ctx: ChapterRenderContext,
): string {
  const rowsHtml = rows
    .map((row) => renderTableRow(row, defaultHeader, pageNum, ctx))
    .join("");
  return `<${tag}>${rowsHtml}</${tag}>`;
}

function renderHeadingBlock(
  b: Extract<PdfBlock, { kind: "heading" }>,
  page: number,
  ctx: ChapterRenderContext,
): void {
  ctx.subHeadingIndex++;
  const clampedLevel = Math.min(
    6,
    Math.max(2, Math.min(b.level, ctx.prevHeadingLevel + 1)),
  );
  ctx.prevHeadingLevel = clampedLevel;
  const hid = b.id
    ? `${ctx.bucket.id}-${b.id}`
    : `${ctx.bucket.id}-sec-${ctx.subHeadingIndex}`;
  ctx.htmlParts.push(
    `<h${clampedLevel} id="${e(hid)}">${renderInlineRuns(b.inlines, b.text, page, ctx)}</h${clampedLevel}>`,
  );
  if (clampedLevel === 2) {
    ctx.subHeadings.push({
      title:
        headingPlainTitle(b.inlines, b.text) ||
        `Section ${ctx.subHeadingIndex}`,
      href: `${ctx.bucket.href}#${hid}`,
      children: [],
    });
  }
  if (b.subtitle?.trim()) {
    ctx.htmlParts.push(
      `<p class="chapter-subtitle">${e(b.subtitle.trim())}</p>`,
    );
  }
  if (b.byline?.trim()) {
    ctx.htmlParts.push(`<p class="chapter-byline">${e(b.byline.trim())}</p>`);
  }
}

function renderParagraphBlock(
  b: Extract<PdfBlock, { kind: "paragraph" }>,
  page: number,
  ctx: ChapterRenderContext,
): void {
  const classes: string[] = [];
  const isBodyVoice = !b.voice || b.voice === "body";
  if (!isBodyVoice) classes.push(`voice-${b.voice}`);
  else if (isOpeningParagraphAfter(ctx.prevBlockKind)) classes.push("opening");
  const gapClass = paragraphGapClass(b.gapBefore);
  if (gapClass) classes.push(gapClass);
  const alignClass = paragraphAlignClass(b.align);
  if (alignClass) classes.push(alignClass);
  const firstRun = b.inlines?.find(
    (r) => r.kind !== "text" || r.text.trim().length > 0,
  );
  if (firstRun?.kind === "math-inline") classes.push("no-indent");
  const clsAttr = classes.length ? ` class="${classes.join(" ")}"` : "";
  const bodyHtml = renderInlineRuns(b.inlines, b.text, page, ctx);
  if (b.voice === "quote") {
    ctx.htmlParts.push(`<blockquote${clsAttr}><p>${bodyHtml}</p></blockquote>`);
  } else {
    ctx.htmlParts.push(`<p${clsAttr}>${bodyHtml}</p>`);
  }
}

function renderTableBlock(
  b: Extract<PdfBlock, { kind: "table" }>,
  page: number,
  ctx: ChapterRenderContext,
): void {
  const captionText = b.caption.trim() || "Table";
  let headRows = b.head ?? [];
  let bodyRows = b.body;
  const hasAnyHeader =
    headRows.length > 0 || bodyRows.some((r) => r.some((c) => c.header));
  if (!hasAnyHeader && bodyRows.length > 0) {
    headRows = [bodyRows[0]];
    bodyRows = bodyRows.slice(1);
  }
  const thead = headRows.length
    ? renderTableSection("thead", headRows, true, page, ctx)
    : "";
  const tbody = renderTableSection(
    "tbody",
    bodyRows.length ? bodyRows : [[]],
    false,
    page,
    ctx,
  );
  const tfoot = b.foot?.length
    ? renderTableSection("tfoot", b.foot, false, page, ctx)
    : "";
  const regionLabel = uniqueRegionLabel(ctx, captionText);
  ctx.htmlParts.push(
    `<div class="table-container" tabindex="0" role="region" aria-label="${e(regionLabel)}"><table><caption>${e(captionText)}</caption>${thead}${tbody}${tfoot}</table></div>`,
  );
}

async function renderFigureBlock(
  b: Extract<PdfBlock, { kind: "figure" }>,
  ctx: ChapterRenderContext,
): Promise<void> {
  const imgRec = await ctx.registerImage(b.src, false);
  if (b.provenance) ctx.figureProvenance.push(b.provenance);
  const isDecorative = Boolean(b.decorative) || !b.alt.trim();
  const altText = isDecorative ? "" : b.alt.trim();
  const roleAttr = isDecorative ? ' role="presentation"' : "";
  const capHtml = b.caption?.trim()
    ? `<figcaption>${e(b.caption.trim())}</figcaption>`
    : "";
  ctx.htmlParts.push(
    `<figure><img src="${e(relative(ctx.bucket.href, imgRec.href))}" alt="${e(altText)}"${roleAttr}/>${capHtml}</figure>`,
  );
}

function renderListBlock(
  b: Extract<PdfBlock, { kind: "list" }>,
  page: number,
  ctx: ChapterRenderContext,
): void {
  const listTag = b.ordered ? "ol" : "ul";
  const liHtml = b.items
    .map((item) =>
      typeof item === "string"
        ? `<li>${e(item)}</li>`
        : `<li>${renderInlineRuns(item.inlines, item.text, page, ctx)}</li>`,
    )
    .join("");
  ctx.htmlParts.push(`<${listTag}>${liHtml}</${listTag}>`);
}

export async function renderBucketEntry(
  entry: ChapterBucketItem,
  ctx: ChapterRenderContext,
): Promise<void> {
  if (entry.kind === "pagebreak") {
    const pid = `page-${entry.page}`;
    ctx.htmlParts.push(
      `<span class="pagebreak" id="${pid}" epub:type="pagebreak" role="doc-pagebreak" title="${entry.page}"/>`,
    );
    ctx.pageListItems.push({
      title: String(entry.page),
      href: `${ctx.bucket.href}#${pid}`,
      children: [],
    });
    return;
  }

  const b = entry.block;
  switch (b.kind) {
    case "heading":
      renderHeadingBlock(b, entry.page, ctx);
      break;
    case "paragraph":
      renderParagraphBlock(b, entry.page, ctx);
      break;
    case "math-block": {
      ctx.hasMath = true;
      const mml = validateOrCompileMath(ctx.compileMath, b, true);
      const mathLabel = uniqueRegionLabel(
        ctx,
        b.alt || "Mathematical expression",
      );
      ctx.htmlParts.push(
        `<div class="math-display" tabindex="0" role="region" aria-label="${e(mathLabel)}">${mml}</div>`,
      );
      break;
    }
    case "table":
      renderTableBlock(b, entry.page, ctx);
      break;
    case "figure":
      await renderFigureBlock(b, ctx);
      break;
    case "list":
      renderListBlock(b, entry.page, ctx);
      break;
    case "hr":
      ctx.htmlParts.push("<hr/>");
      break;
  }
  ctx.prevBlockKind = b.kind;
}

export function assertAllNoteRefsResolved(ctx: ChapterRenderContext): void {
  const definedNoteIds = new Set(ctx.bucket.footnotes.map((fn) => fn.id));
  for (const [refNoteId, refPage] of ctx.noteRefPageById.entries()) {
    if (
      !definedNoteIds.has(refNoteId) &&
      !ctx.bookNotes?.targets.has(refNoteId)
    ) {
      fail(
        "FOOTNOTE_MISSING",
        `Chapter "${ctx.bucket.title}" (page ${refPage}) references missing footnote "${refNoteId}"`,
        { chapter: ctx.bucket.id, page: refPage, footnoteId: refNoteId },
      );
    }
  }
}

function resolveFootnoteBacklinkRefs(
  fn: ChapterFootnote,
  ctx: ChapterRenderContext,
): { href: string }[] {
  const globalRefs = ctx.bookNotes?.refsByNoteId.get(fn.id);
  if (globalRefs?.length) {
    return globalRefs.map((ref) => ({
      href:
        ref.sourceHref === ctx.bucket.href
          ? `#${ref.refId}`
          : `${relative(ctx.bucket.href, ref.sourceHref)}#${ref.refId}`,
    }));
  }
  const localRefs = ctx.noteRefsByNoteId.get(fn.id) ?? [];
  return localRefs.map((refId) => ({ href: `#${refId}` }));
}

export function renderBucketFootnotes(
  notesLabel: string,
  ctx: ChapterRenderContext,
): void {
  if (ctx.bucket.footnotes.length === 0) return;
  const notesHeadingLevel = Math.min(ctx.prevHeadingLevel + 1, 2);
  ctx.htmlParts.push(
    `<section class="footnotes" epub:type="footnotes"><h${notesHeadingLevel}>${e(notesLabel)}</h${notesHeadingLevel}>`,
  );
  for (const fn of ctx.bucket.footnotes) {
    const resolvedRefs = resolveFootnoteBacklinkRefs(fn, ctx);
    if (resolvedRefs.length === 0) {
      fail(
        "FOOTNOTE_UNREFERENCED",
        `Footnote "${fn.id}" (label "${fn.label}") on page ${fn.sourcePage} has no matching in-text noteref; return page ${fn.sourcePage} to its worker instead of fabricating an anchor`,
        {
          chapter: ctx.bucket.id,
          page: fn.sourcePage,
          footnoteId: fn.id,
          label: fn.label,
        },
      );
    }
    const backlinks = resolvedRefs
      .map(
        (ref, idx) =>
          `<a role="doc-backlink" href="${e(ref.href)}">↩${resolvedRefs.length > 1 ? String(idx + 1) : ""}</a>`,
      )
      .join(" ");
    const fnElemId = `fn-${ctx.bucket.id}-${fn.id}`;
    const fnBody = renderInlineRuns(fn.inlines, fn.text, fn.sourcePage, ctx);
    ctx.htmlParts.push(
      `<aside epub:type="footnote" role="doc-footnote" id="${e(fnElemId)}"><p>${fnBody} ${backlinks}</p></aside>`,
    );
  }
  ctx.htmlParts.push("</section>");
}
