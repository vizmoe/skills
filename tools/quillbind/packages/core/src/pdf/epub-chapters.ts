import type { createMathCompiler } from "../math.js";
import type {
  PdfBlock,
  PdfDiagnostic,
  PdfFootnoteItem,
  PdfInlineRun,
  PdfOutlineNode,
  PdfSpec,
  PdfSpecPage,
} from "../pdf-model.js";
import { shell } from "../xhtml.js";
import { escapeXml as e, xml } from "../xml.js";
import {
  assertAllNoteRefsResolved,
  headingPlainTitle,
  renderBucketEntry,
  renderBucketFootnotes,
  renderInlineRuns,
  type BookNoteRegistry,
  type ChapterBucket,
  type ChapterBucketItem,
  type ChapterRenderContext,
} from "./epub-chapters-helpers.js";
import type { NavItem } from "./epub-render.js";

export type { BookNoteRegistry, ChapterBucket };
export type { ChapterFootnote } from "./epub-chapters-helpers.js";

interface BucketBuilderState {
  buckets: ChapterBucket[];
  current: ChapterBucket | undefined;
  lastSectionId: string | undefined;
}

function collectBlockInlineRuns(
  block: PdfBlock,
): (PdfInlineRun[] | undefined)[] {
  if (block.kind === "heading" || block.kind === "paragraph") {
    return [block.inlines];
  }
  if (block.kind === "table") {
    const rows = [...(block.head ?? []), ...block.body, ...(block.foot ?? [])];
    return rows.flatMap((row) => row.map((cell) => cell.inlines));
  }
  if (block.kind === "list") {
    return block.items.flatMap((item) =>
      typeof item === "string" ? [] : [item.inlines],
    );
  }
  return [];
}

function recordNoteRefsInRuns(
  runs: PdfInlineRun[] | undefined,
  page: number,
  bucket: ChapterBucket,
  state: { seq: number; refsByNoteId: BookNoteRegistry["refsByNoteId"] },
): void {
  if (!runs) return;
  for (const r of runs) {
    if (r.kind !== "noteref") continue;
    state.seq++;
    const list = state.refsByNoteId.get(r.id) ?? [];
    list.push({
      sourceBucketId: bucket.id,
      sourceHref: bucket.href,
      refId: `fnref-${bucket.id}-${r.id}-${state.seq}`,
      page,
    });
    state.refsByNoteId.set(r.id, list);
  }
}

function indexBucketNotes(
  bucket: ChapterBucket,
  targets: BookNoteRegistry["targets"],
  refsByNoteId: BookNoteRegistry["refsByNoteId"],
): void {
  for (const fn of bucket.footnotes) {
    if (!targets.has(fn.id)) {
      targets.set(fn.id, {
        bucketId: bucket.id,
        href: bucket.href,
        elementId: `fn-${bucket.id}-${fn.id}`,
      });
    }
  }
  const state = { seq: 0, refsByNoteId };
  recordNoteRefsInRuns(bucket.inlines, bucket.startPage, bucket, state);
  for (const entry of bucket.items) {
    if (entry.kind !== "block") continue;
    for (const runs of collectBlockInlineRuns(entry.block)) {
      recordNoteRefsInRuns(runs, entry.page, bucket, state);
    }
  }
  for (const fn of bucket.footnotes) {
    recordNoteRefsInRuns(fn.inlines, fn.sourcePage, bucket, state);
  }
}

/** Pre-index all footnote/endnote definitions and in-text references across every chapter bucket. */
export function buildBookNoteRegistry(
  buckets: readonly ChapterBucket[],
): BookNoteRegistry {
  const targets: BookNoteRegistry["targets"] = new Map();
  const refsByNoteId: BookNoteRegistry["refsByNoteId"] = new Map();
  for (const bucket of buckets) {
    indexBucketNotes(bucket, targets, refsByNoteId);
  }
  return { targets, refsByNoteId };
}

function joinStitchedText(prev: string, next: string): string {
  if (!prev) return next;
  if (!next) return prev;
  if (prev.endsWith("-") && /^[a-z]/.test(next)) {
    return prev.slice(0, -1) + next;
  }
  const prevCp = prev.codePointAt(prev.length - 1) ?? 0;
  const nextCp = next.codePointAt(0) ?? 0;
  return prevCp < 0x2e80 && nextCp < 0x2e80
    ? `${prev} ${next}`
    : `${prev}${next}`;
}

function joinStitchedInlines(
  prevRuns: PdfInlineRun[],
  nextRuns: PdfInlineRun[],
): PdfInlineRun[] {
  if (prevRuns.length === 0) return [...nextRuns];
  if (nextRuns.length === 0) return [...prevRuns];
  const left = prevRuns.map((r) => ({ ...r }));
  const right = nextRuns.map((r) => ({ ...r }));
  const last = left.at(-1);
  const first = right[0];
  if (last?.kind === "text" && first?.kind === "text") {
    if (last.text.endsWith("-") && /^[a-z]/.test(first.text)) {
      last.text = last.text.slice(0, -1);
      return [...left, ...right];
    }
    const prevCp = last.text.codePointAt(last.text.length - 1) ?? 0;
    const nextCp = first.text.codePointAt(0) ?? 0;
    if (
      last.text.length > 0 &&
      first.text.length > 0 &&
      prevCp < 0x2e80 &&
      nextCp < 0x2e80 &&
      !/\s$/u.test(last.text) &&
      !/^\s/u.test(first.text)
    ) {
      return [...left, { kind: "text", text: " " }, ...right];
    }
  }
  return [...left, ...right];
}

function indexTopLevelOutlineByPage(
  outline: PdfOutlineNode[],
): Map<number, string> {
  const outlineByPage = new Map<number, string>();
  const walkOutline = (nodes: PdfOutlineNode[], topLevel: boolean) => {
    for (const node of nodes) {
      if (topLevel && !outlineByPage.has(node.page)) {
        outlineByPage.set(node.page, node.title);
      }
      if (node.children.length) walkOutline(node.children, false);
    }
  };
  walkOutline(outline, true);
  return outlineByPage;
}

function openChapterBucket(
  state: BucketBuilderState,
  args: {
    page: number;
    title: string;
    subtitle?: string;
    byline?: string;
    inlines?: PdfInlineRun[];
  },
): ChapterBucket {
  const idx = state.buckets.length + 1;
  const id = `ch-${String(idx).padStart(3, "0")}`;
  const cleanTitle = headingPlainTitle(args.inlines, args.title).trim();
  const bucket: ChapterBucket = {
    id,
    href: `EPUB/text/${id}.xhtml`,
    title: cleanTitle || `Chapter ${idx}`,
    ...(args.inlines?.length ? { inlines: args.inlines } : {}),
    subtitle: args.subtitle,
    byline: args.byline,
    startPage: args.page,
    items: [],
    footnotes: [],
  };
  state.buckets.push(bucket);
  state.current = bucket;
  return bucket;
}

function resolvePageBucket(
  state: BucketBuilderState,
  page: PdfSpecPage,
  outlineByPage: Map<number, string>,
  bookTitle: string,
): { hasTopH1: boolean } {
  const firstBlock = page.blocks[0];
  const hasTopH1 = firstBlock?.kind === "heading" && firstBlock.level === 1;
  const outlineTitle = outlineByPage.get(page.page);
  const sectionChanged = Boolean(
    page.sectionId && page.sectionId !== state.lastSectionId,
  );

  if (hasTopH1) {
    openChapterBucket(state, {
      page: page.page,
      title: firstBlock.text,
      subtitle: firstBlock.subtitle,
      byline: firstBlock.byline,
      inlines: firstBlock.inlines,
    });
    state.lastSectionId = page.sectionId ?? state.lastSectionId;
  } else if (
    outlineTitle &&
    (!state.current || page.page > state.current.startPage)
  ) {
    openChapterBucket(state, { page: page.page, title: outlineTitle });
    state.lastSectionId = page.sectionId ?? state.lastSectionId;
  } else if (sectionChanged) {
    openChapterBucket(state, { page: page.page, title: page.sectionId! });
    state.lastSectionId = page.sectionId;
  } else if (!state.current) {
    openChapterBucket(state, { page: page.page, title: bookTitle });
    state.lastSectionId = page.sectionId;
  }
  return { hasTopH1 };
}

function mergeParagraphBlocks(
  prevPara: Extract<PdfBlock, { kind: "paragraph" }>,
  nextPara: Extract<PdfBlock, { kind: "paragraph" }>,
): Extract<PdfBlock, { kind: "paragraph" }> {
  const mergedInlines =
    prevPara.inlines || nextPara.inlines
      ? joinStitchedInlines(
          prevPara.inlines ?? [{ kind: "text" as const, text: prevPara.text }],
          nextPara.inlines ?? [{ kind: "text" as const, text: nextPara.text }],
        )
      : undefined;
  return {
    ...prevPara,
    text: joinStitchedText(prevPara.text, nextPara.text),
    ...(mergedInlines ? { inlines: mergedInlines } : {}),
    stitchWithNextPage: nextPara.stitchWithNextPage,
  };
}

function findTargetParagraphItem(
  items: ChapterBucketItem[],
  stitchTarget: string,
): Extract<ChapterBucketItem, { kind: "block" }> | undefined {
  for (let k = items.length - 1; k >= 0; k--) {
    const item = items[k];
    if (
      item.kind === "block" &&
      item.block.kind === "paragraph" &&
      item.block.id === stitchTarget
    ) {
      return item;
    }
  }
  return undefined;
}

function findPrecedingParagraphItem(
  items: ChapterBucketItem[],
): Extract<ChapterBucketItem, { kind: "block" }> | undefined {
  for (let k = items.length - 1; k >= 0; k--) {
    const item = items[k];
    if (item.kind === "pagebreak") continue;
    // Skip intervening floating figures/tables so merged paragraphs keep floats deferred after them.
    if (item.block.kind === "figure" || item.block.kind === "table") continue;
    return item.block.kind === "paragraph" ? item : undefined;
  }
  return undefined;
}

function tryStitchParagraphIntoBucket(
  bucket: ChapterBucket,
  block: Extract<PdfBlock, { kind: "paragraph" }>,
): boolean {
  const target = block.stitchTarget
    ? findTargetParagraphItem(bucket.items, block.stitchTarget)
    : findPrecedingParagraphItem(bucket.items);
  if (
    target?.block.kind !== "paragraph" ||
    target.block.stitchWithNextPage === false
  ) {
    return false;
  }
  target.block = mergeParagraphBlocks(target.block, block);
  return true;
}

function tryStitchTableIntoBucket(
  bucket: ChapterBucket,
  block: Extract<PdfBlock, { kind: "table" }>,
): boolean {
  for (let k = bucket.items.length - 1; k >= 0; k--) {
    const item = bucket.items[k];
    if (item.kind === "pagebreak" || item.block.kind === "figure") continue;
    if (
      item.block.kind !== "table" ||
      item.block.stitchWithNextPage === false
    ) {
      return false;
    }
    item.block = {
      ...item.block,
      body: [...item.block.body, ...block.body],
      foot: block.foot ?? item.block.foot,
      stitchWithNextPage: block.stitchWithNextPage,
    };
    return true;
  }
  return false;
}

function appendPageBlock(
  state: BucketBuilderState,
  block: PdfBlock,
  blockIndex: number,
  pageNumber: number,
  warnings: PdfDiagnostic[],
): void {
  if (block.kind === "heading" && block.level === 1 && blockIndex > 0) {
    openChapterBucket(state, {
      page: pageNumber,
      title: block.text,
      subtitle: block.subtitle,
      byline: block.byline,
      inlines: block.inlines,
    });
    return;
  }
  if (block.kind === "paragraph" && block.continueFromPrevPage) {
    if (tryStitchParagraphIntoBucket(state.current!, block)) return;
    warnings.push({
      code: "STITCH_ORPHAN_PARAGRAPH",
      severity: "warning",
      page: pageNumber,
      message: `Page ${pageNumber} paragraph marked continueFromPrevPage=true had no preceding paragraph to merge into; preserved as standalone paragraph`,
    });
  }
  if (block.kind === "table" && block.continueFromPrevPage) {
    if (tryStitchTableIntoBucket(state.current!, block)) return;
    warnings.push({
      code: "STITCH_ORPHAN_TABLE",
      severity: "warning",
      page: pageNumber,
      message: `Page ${pageNumber} table marked continueFromPrevPage=true had no preceding table to merge into; preserved as standalone table`,
    });
  }
  state.current!.items.push({
    kind: "block",
    block: structuredClone(block),
    page: pageNumber,
  });
}

function mergeContinuedFootnote(
  bucket: ChapterBucket,
  fn: PdfFootnoteItem,
): boolean {
  const target =
    bucket.footnotes.find((existing) => existing.id === fn.id) ??
    bucket.footnotes.at(-1);
  if (!target) return false;
  const prevText = target.text;
  const prevInlines = target.inlines;
  target.text = joinStitchedText(prevText, fn.text);
  if (prevInlines || fn.inlines) {
    target.inlines = [
      ...(prevInlines ?? [{ kind: "text", text: prevText }]),
      ...(fn.inlines ?? [{ kind: "text", text: fn.text }]),
    ];
  }
  return true;
}

function appendPageFootnotes(
  bucket: ChapterBucket,
  footnotes: PdfFootnoteItem[],
  pageNumber: number,
  warnings: PdfDiagnostic[],
): void {
  for (const fn of footnotes) {
    if (fn.continueFromPrevPage) {
      if (mergeContinuedFootnote(bucket, fn)) continue;
      warnings.push({
        code: "STITCH_ORPHAN_FOOTNOTE",
        severity: "warning",
        page: pageNumber,
        message: `Page ${pageNumber} footnote "${fn.id}" marked continueFromPrevPage=true had no preceding footnote; preserved as standalone footnote`,
      });
    }
    bucket.footnotes.push({ ...structuredClone(fn), sourcePage: pageNumber });
  }
}

export function buildChapterBuckets(spec: PdfSpec): {
  buckets: ChapterBucket[];
  warnings: PdfDiagnostic[];
} {
  const outlineByPage = indexTopLevelOutlineByPage(spec.outline);
  const state: BucketBuilderState = {
    buckets: [],
    current: undefined,
    lastSectionId: undefined,
  };
  const warnings: PdfDiagnostic[] = [];

  for (const p of spec.pages) {
    const { hasTopH1 } = resolvePageBucket(
      state,
      p,
      outlineByPage,
      spec.metadata.title,
    );
    state.current!.items.push({ kind: "pagebreak", page: p.page });

    const startIndex = hasTopH1 ? 1 : 0;
    for (let bi = startIndex; bi < p.blocks.length; bi++) {
      appendPageBlock(state, p.blocks[bi], bi, p.page, warnings);
    }
    appendPageFootnotes(state.current!, p.footnotes, p.page, warnings);
  }

  if (state.buckets.length === 0) {
    state.buckets.push({
      id: "ch-001",
      href: "EPUB/text/ch-001.xhtml",
      title: spec.metadata.title,
      startPage: 1,
      items: [
        {
          kind: "block",
          page: 1,
          block: { kind: "paragraph", text: spec.metadata.title },
        },
      ],
      footnotes: [],
    });
  }
  return { buckets: state.buckets, warnings };
}

export async function renderChapterBucket(args: {
  bucket: ChapterBucket;
  lang: string;
  notesLabel: string;
  chapterStyles: string[];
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
}): Promise<{
  chapterXhtml: string;
  hasMath: boolean;
  navItem: NavItem;
}> {
  const { bucket, lang, notesLabel, chapterStyles } = args;
  const ctx: ChapterRenderContext = {
    bucket,
    compileMath: args.compileMath,
    registerImage: args.registerImage,
    figureProvenance: args.figureProvenance,
    pageListItems: args.pageListItems,
    bookNotes: args.bookNotes,
    htmlParts: [],
    subHeadings: [],
    noteRefsByNoteId: new Map(),
    noteRefPageById: new Map(),
    hasMath: false,
    prevHeadingLevel: 1,
    subHeadingIndex: 0,
    prevBlockKind: "heading",
    noteRefSeq: 0,
    usedRegionLabels: new Set(),
  };

  ctx.htmlParts.push(
    `<h1 id="${e(bucket.id)}-title">${renderInlineRuns(bucket.inlines, bucket.title, bucket.startPage, ctx)}</h1>`,
  );
  if (bucket.subtitle?.trim()) {
    ctx.htmlParts.push(
      `<p class="chapter-subtitle">${e(bucket.subtitle.trim())}</p>`,
    );
  }
  if (bucket.byline?.trim()) {
    ctx.htmlParts.push(
      `<p class="chapter-byline">${e(bucket.byline.trim())}</p>`,
    );
  }

  await bucket.items.reduce<Promise<void>>(async (prev, entry) => {
    await prev;
    await renderBucketEntry(entry, ctx);
  }, Promise.resolve());

  assertAllNoteRefsResolved(ctx);
  renderBucketFootnotes(notesLabel, ctx);

  const chapterXhtml = shell(
    bucket.title,
    lang,
    `<main epub:type="bodymatter">${ctx.htmlParts.join("\n")}</main>`,
    chapterStyles,
    ' class="single-column" dir="ltr"',
  );
  xml(chapterXhtml, bucket.href);
  return {
    chapterXhtml,
    hasMath: ctx.hasMath,
    navItem: {
      title: bucket.title,
      href: bucket.href,
      children: ctx.subHeadings,
    },
  };
}
