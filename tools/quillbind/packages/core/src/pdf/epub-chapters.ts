import { fail } from "../errors.js";
import type { createMathCompiler } from "../math.js";
import type {
  PdfBlock,
  PdfDiagnostic,
  PdfFootnoteItem,
  PdfInlineRun,
  PdfOutlineNode,
  PdfSpec,
  PdfTableCell,
} from "../pdf-model.js";
import {
  isOpeningParagraphAfter,
  paragraphAlignClass,
  paragraphGapClass,
} from "../styles.js";
import { relative, shell } from "../xhtml.js";
import { escapeXml as e, xml } from "../xml.js";
import type { NavItem } from "./epub-render.js";

export interface ChapterFootnote extends PdfFootnoteItem {
  sourcePage: number;
}

export interface ChapterBucket {
  id: string;
  href: string;
  title: string;
  inlines?: PdfInlineRun[];
  subtitle?: string;
  byline?: string;
  startPage: number;
  items: (
    | { kind: "pagebreak"; page: number }
    | { kind: "block"; block: PdfBlock; page: number }
  )[];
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

/** Pre-index all footnote/endnote definitions and in-text references across every chapter bucket. */
export function buildBookNoteRegistry(
  buckets: readonly ChapterBucket[],
): BookNoteRegistry {
  const targets: BookNoteRegistry["targets"] = new Map();
  const refsByNoteId: BookNoteRegistry["refsByNoteId"] = new Map();
  for (const bucket of buckets) {
    for (const fn of bucket.footnotes) {
      if (!targets.has(fn.id)) {
        targets.set(fn.id, {
          bucketId: bucket.id,
          href: bucket.href,
          elementId: `fn-${bucket.id}-${fn.id}`,
        });
      }
    }
    let seq = 0;
    const visitRuns = (runs: PdfInlineRun[] | undefined, page: number) => {
      if (!runs) return;
      for (const r of runs) {
        if (r.kind !== "noteref") continue;
        seq++;
        const list = refsByNoteId.get(r.id) ?? [];
        list.push({
          sourceBucketId: bucket.id,
          sourceHref: bucket.href,
          refId: `fnref-${bucket.id}-${r.id}-${seq}`,
          page,
        });
        refsByNoteId.set(r.id, list);
      }
    };
    visitRuns(bucket.inlines, bucket.startPage);
    for (const entry of bucket.items) {
      if (entry.kind !== "block") continue;
      const b = entry.block;
      if (b.kind === "heading" || b.kind === "paragraph") {
        visitRuns(b.inlines, entry.page);
      } else if (b.kind === "table") {
        for (const row of [...(b.head ?? []), ...b.body, ...(b.foot ?? [])]) {
          for (const cell of row) visitRuns(cell.inlines, entry.page);
        }
      } else if (b.kind === "list") {
        for (const item of b.items) {
          if (typeof item !== "string") visitRuns(item.inlines, entry.page);
        }
      }
    }
    for (const fn of bucket.footnotes) {
      visitRuns(fn.inlines, fn.sourcePage);
    }
  }
  return { targets, refsByNoteId };
}

function headingPlainTitle(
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
  const last = left[left.length - 1];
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

export function buildChapterBuckets(spec: PdfSpec): {
  buckets: ChapterBucket[];
  warnings: PdfDiagnostic[];
} {
  const outlineByPage = new Map<number, string>();
  const walkOutline = (nodes: PdfOutlineNode[], topLevel = true) => {
    for (const node of nodes) {
      if (topLevel && !outlineByPage.has(node.page)) {
        outlineByPage.set(node.page, node.title);
      }
      if (node.children.length) walkOutline(node.children, false);
    }
  };
  walkOutline(spec.outline, true);

  const buckets: ChapterBucket[] = [];
  const warnings: PdfDiagnostic[] = [];
  let current: ChapterBucket | undefined;

  const openBucket = (
    page: number,
    title: string,
    subtitle?: string,
    byline?: string,
    inlines?: PdfInlineRun[],
  ): ChapterBucket => {
    const idx = buckets.length + 1;
    const id = `ch-${String(idx).padStart(3, "0")}`;
    const cleanTitle = headingPlainTitle(inlines, title).trim();
    const bucket: ChapterBucket = {
      id,
      href: `EPUB/text/${id}.xhtml`,
      title: cleanTitle || `Chapter ${idx}`,
      ...(inlines?.length ? { inlines } : {}),
      subtitle,
      byline,
      startPage: page,
      items: [],
      footnotes: [],
    };
    buckets.push(bucket);
    current = bucket;
    return bucket;
  };

  let lastSectionId: string | undefined;

  for (const p of spec.pages) {
    const firstBlock = p.blocks[0];
    const hasTopH1 = firstBlock?.kind === "heading" && firstBlock.level === 1;
    const outlineTitle = outlineByPage.get(p.page);
    const sectionChanged = Boolean(
      p.sectionId && p.sectionId !== lastSectionId,
    );

    if (hasTopH1) {
      openBucket(
        p.page,
        firstBlock.text,
        firstBlock.subtitle,
        firstBlock.byline,
        firstBlock.inlines,
      );
      lastSectionId = p.sectionId ?? lastSectionId;
    } else if (outlineTitle && (!current || p.page > current.startPage)) {
      openBucket(p.page, outlineTitle);
      lastSectionId = p.sectionId ?? lastSectionId;
    } else if (sectionChanged) {
      openBucket(p.page, p.sectionId!);
      lastSectionId = p.sectionId;
    } else if (!current) {
      openBucket(p.page, spec.metadata.title);
      lastSectionId = p.sectionId;
    }

    current!.items.push({ kind: "pagebreak", page: p.page });

    const startIndex = hasTopH1 ? 1 : 0;
    for (let bi = startIndex; bi < p.blocks.length; bi++) {
      const block = p.blocks[bi];
      if (block.kind === "heading" && block.level === 1 && bi > 0) {
        openBucket(
          p.page,
          block.text,
          block.subtitle,
          block.byline,
          block.inlines,
        );
        continue;
      }

      if (block.kind === "paragraph" && block.continueFromPrevPage) {
        let merged = false;
        const mergeParagraphInto = (
          prevPara: Extract<PdfBlock, { kind: "paragraph" }>,
        ): Extract<PdfBlock, { kind: "paragraph" }> => {
          const mergedInlines =
            prevPara.inlines || block.inlines
              ? joinStitchedInlines(
                  prevPara.inlines ?? [
                    { kind: "text" as const, text: prevPara.text },
                  ],
                  block.inlines ?? [
                    { kind: "text" as const, text: block.text },
                  ],
                )
              : undefined;
          return {
            ...prevPara,
            text: joinStitchedText(prevPara.text, block.text),
            ...(mergedInlines ? { inlines: mergedInlines } : {}),
            stitchWithNextPage: block.stitchWithNextPage,
          };
        };
        for (let k = current!.items.length - 1; k >= 0; k--) {
          const item = current!.items[k];
          if (item.kind === "pagebreak") continue;
          if (block.stitchTarget) {
            if (
              item.block.kind === "paragraph" &&
              item.block.id === block.stitchTarget
            ) {
              if (item.block.stitchWithNextPage === false) break;
              item.block = mergeParagraphInto(item.block);
              merged = true;
              break;
            }
            continue;
          }
          // Skip intervening floating figures/tables so merged paragraphs keep floats deferred after them.
          if (item.block.kind === "figure" || item.block.kind === "table") {
            continue;
          }
          if (item.block.kind === "paragraph") {
            if (item.block.stitchWithNextPage === false) break;
            item.block = mergeParagraphInto(item.block);
            merged = true;
          }
          break;
        }
        if (merged) continue;
        warnings.push({
          code: "STITCH_ORPHAN_PARAGRAPH",
          severity: "warning",
          page: p.page,
          message: `Page ${p.page} paragraph marked continueFromPrevPage=true had no preceding paragraph to merge into; preserved as standalone paragraph`,
        });
      }

      if (block.kind === "table" && block.continueFromPrevPage) {
        let merged = false;
        for (let k = current!.items.length - 1; k >= 0; k--) {
          const item = current!.items[k];
          if (item.kind === "pagebreak" || item.block.kind === "figure") {
            continue;
          }
          if (item.block.kind === "table") {
            if (item.block.stitchWithNextPage === false) break;
            item.block = {
              ...item.block,
              body: [...item.block.body, ...block.body],
              foot: block.foot ?? item.block.foot,
              stitchWithNextPage: block.stitchWithNextPage,
            };
            merged = true;
          }
          break;
        }
        if (merged) continue;
        warnings.push({
          code: "STITCH_ORPHAN_TABLE",
          severity: "warning",
          page: p.page,
          message: `Page ${p.page} table marked continueFromPrevPage=true had no preceding table to merge into; preserved as standalone table`,
        });
      }

      current!.items.push({
        kind: "block",
        block: structuredClone(block),
        page: p.page,
      });
    }

    for (const fn of p.footnotes) {
      if (fn.continueFromPrevPage) {
        const target =
          current!.footnotes.find((existing) => existing.id === fn.id) ??
          current!.footnotes[current!.footnotes.length - 1];
        if (target) {
          const prevText = target.text;
          const prevInlines = target.inlines;
          target.text = joinStitchedText(prevText, fn.text);
          if (prevInlines || fn.inlines) {
            target.inlines = [
              ...(prevInlines ?? [{ kind: "text", text: prevText }]),
              ...(fn.inlines ?? [{ kind: "text", text: fn.text }]),
            ];
          }
          continue;
        }
        warnings.push({
          code: "STITCH_ORPHAN_FOOTNOTE",
          severity: "warning",
          page: p.page,
          message: `Page ${p.page} footnote "${fn.id}" marked continueFromPrevPage=true had no preceding footnote; preserved as standalone footnote`,
        });
      }
      current!.footnotes.push({ ...structuredClone(fn), sourcePage: p.page });
    }
  }

  if (buckets.length === 0) {
    buckets.push({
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
  return { buckets, warnings };
}

function validateOrCompileMath(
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
  const {
    bucket,
    lang,
    notesLabel,
    chapterStyles,
    compileMath,
    registerImage,
    figureProvenance,
    pageListItems,
    bookNotes,
  } = args;

  let hasMath = false;
  let prevHeadingLevel = 1;
  const subHeadings: NavItem[] = [];
  const noteRefsByNoteId = new Map<string, string[]>();
  const noteRefPageById = new Map<string, number>();
  let noteRefSeq = 0;

  const renderInlines = (
    runs: PdfInlineRun[] | undefined,
    fallbackText = "",
    pageNum = bucket.startPage,
  ): string => {
    if (!runs || runs.length === 0) return e(fallbackText);
    return runs
      .map((r) => {
        if (r.kind === "text") {
          let out = e(r.text);
          if (r.code) out = `<code>${out}</code>`;
          if (r.bold) out = `<strong>${out}</strong>`;
          if (r.italic) out = `<em>${out}</em>`;
          if (r.sup) out = `<sup>${out}</sup>`;
          if (r.sub) out = `<sub>${out}</sub>`;
          return out;
        }
        if (r.kind === "ruby") {
          return `<ruby>${e(r.base)}<rt>${e(r.rt)}</rt></ruby>`;
        }
        if (r.kind === "math-inline") {
          hasMath = true;
          return validateOrCompileMath(compileMath, r, false);
        }
        noteRefSeq++;
        const refId = `fnref-${bucket.id}-${r.id}-${noteRefSeq}`;
        const list = noteRefsByNoteId.get(r.id) ?? [];
        list.push(refId);
        noteRefsByNoteId.set(r.id, list);
        if (!noteRefPageById.has(r.id)) noteRefPageById.set(r.id, pageNum);
        const globalTarget = bookNotes?.targets.get(r.id);
        const targetHref =
          globalTarget && globalTarget.href !== bucket.href
            ? `${relative(bucket.href, globalTarget.href)}#${globalTarget.elementId}`
            : `#${globalTarget?.elementId ?? `fn-${bucket.id}-${r.id}`}`;
        return `<a epub:type="noteref" role="doc-noteref" id="${e(refId)}" href="${e(targetHref)}"><sup>${e(r.label)}</sup></a>`;
      })
      .join("");
  };

  const renderCell = (
    cell: PdfTableCell,
    defaultHeader: boolean,
    pageNum: number,
  ): string => {
    const isHeader = cell.header ?? defaultHeader;
    const tag = isHeader ? "th" : "td";
    const scopeAttr = isHeader ? ` scope="${e(cell.scope ?? "col")}"` : "";
    const rsAttr =
      cell.rowspan && cell.rowspan > 1 ? ` rowspan="${cell.rowspan}"` : "";
    const csAttr =
      cell.colspan && cell.colspan > 1 ? ` colspan="${cell.colspan}"` : "";
    const alignClass = cell.align ? ` class="align-${cell.align}"` : "";
    const inner = renderInlines(cell.inlines, cell.text ?? "", pageNum);
    return `<${tag}${scopeAttr}${rsAttr}${csAttr}${alignClass}>${inner}</${tag}>`;
  };

  const htmlParts: string[] = [
    `<h1 id="${e(bucket.id)}-title">${renderInlines(bucket.inlines, bucket.title, bucket.startPage)}</h1>`,
  ];
  if (bucket.subtitle?.trim()) {
    htmlParts.push(
      `<p class="chapter-subtitle">${e(bucket.subtitle.trim())}</p>`,
    );
  }
  if (bucket.byline?.trim()) {
    htmlParts.push(`<p class="chapter-byline">${e(bucket.byline.trim())}</p>`);
  }

  let subHeadingIndex = 0;
  let prevBlockKind: string | undefined = "heading";
  for (const entry of bucket.items) {
    if (entry.kind === "pagebreak") {
      const pid = `page-${entry.page}`;
      htmlParts.push(
        `<span class="pagebreak" id="${pid}" epub:type="pagebreak" role="doc-pagebreak" title="${entry.page}"/>`,
      );
      pageListItems.push({
        title: String(entry.page),
        href: `${bucket.href}#${pid}`,
        children: [],
      });
      continue;
    }

    const b = entry.block;
    switch (b.kind) {
      case "heading": {
        subHeadingIndex++;
        const clampedLevel = Math.min(
          6,
          Math.max(2, Math.min(b.level, prevHeadingLevel + 1)),
        );
        prevHeadingLevel = clampedLevel;
        const hid = b.id
          ? `${bucket.id}-${b.id}`
          : `${bucket.id}-sec-${subHeadingIndex}`;
        htmlParts.push(
          `<h${clampedLevel} id="${e(hid)}">${renderInlines(b.inlines, b.text, entry.page)}</h${clampedLevel}>`,
        );
        if (clampedLevel === 2) {
          subHeadings.push({
            title:
              headingPlainTitle(b.inlines, b.text) ||
              `Section ${subHeadingIndex}`,
            href: `${bucket.href}#${hid}`,
            children: [],
          });
        }
        if (b.subtitle?.trim()) {
          htmlParts.push(
            `<p class="chapter-subtitle">${e(b.subtitle.trim())}</p>`,
          );
        }
        if (b.byline?.trim()) {
          htmlParts.push(`<p class="chapter-byline">${e(b.byline.trim())}</p>`);
        }
        break;
      }
      case "paragraph": {
        const classes: string[] = [];
        const isBodyVoice = !b.voice || b.voice === "body";
        if (!isBodyVoice) classes.push(`voice-${b.voice}`);
        else if (isOpeningParagraphAfter(prevBlockKind))
          classes.push("opening");
        const gapClass = paragraphGapClass(b.gapBefore);
        if (gapClass) classes.push(gapClass);
        const alignClass = paragraphAlignClass(b.align);
        if (alignClass) classes.push(alignClass);
        const clsAttr = classes.length ? ` class="${classes.join(" ")}"` : "";
        if (b.voice === "quote") {
          htmlParts.push(
            `<blockquote${clsAttr}><p>${renderInlines(b.inlines, b.text, entry.page)}</p></blockquote>`,
          );
        } else {
          htmlParts.push(
            `<p${clsAttr}>${renderInlines(b.inlines, b.text, entry.page)}</p>`,
          );
        }
        break;
      }
      case "math-block": {
        hasMath = true;
        const mml = validateOrCompileMath(compileMath, b, true);
        htmlParts.push(
          `<div class="math-display" tabindex="0" role="region" aria-label="${e(b.alt || "Mathematical expression")}">${mml}</div>`,
        );
        break;
      }
      case "table": {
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
          ? `<thead>${headRows.map((row) => `<tr>${row.map((c) => renderCell(c, true, entry.page)).join("")}</tr>`).join("")}</thead>`
          : "";
        const tbody = `<tbody>${(bodyRows.length ? bodyRows : [[]])
          .map(
            (row) =>
              `<tr>${row.map((c) => renderCell(c, false, entry.page)).join("")}</tr>`,
          )
          .join("")}</tbody>`;
        const tfoot = b.foot?.length
          ? `<tfoot>${b.foot.map((row) => `<tr>${row.map((c) => renderCell(c, false, entry.page)).join("")}</tr>`).join("")}</tfoot>`
          : "";
        htmlParts.push(
          `<div class="table-container" tabindex="0" role="region" aria-label="${e(captionText)}"><table><caption>${e(captionText)}</caption>${thead}${tbody}${tfoot}</table></div>`,
        );
        break;
      }
      case "figure": {
        const imgRec = await registerImage(b.src, false);
        if (b.provenance) figureProvenance.push(b.provenance);
        const isDecorative = Boolean(b.decorative) || !b.alt.trim();
        const altText = isDecorative ? "" : b.alt.trim();
        const roleAttr = isDecorative ? ' role="presentation"' : "";
        const capHtml = b.caption?.trim()
          ? `<figcaption>${e(b.caption.trim())}</figcaption>`
          : "";
        htmlParts.push(
          `<figure><img src="${e(relative(bucket.href, imgRec.href))}" alt="${e(altText)}"${roleAttr}/>${capHtml}</figure>`,
        );
        break;
      }
      case "list": {
        const listTag = b.ordered ? "ol" : "ul";
        const liHtml = b.items
          .map((item) =>
            typeof item === "string"
              ? `<li>${e(item)}</li>`
              : `<li>${renderInlines(item.inlines, item.text, entry.page)}</li>`,
          )
          .join("");
        htmlParts.push(`<${listTag}>${liHtml}</${listTag}>`);
        break;
      }
      case "hr":
        htmlParts.push("<hr/>");
        break;
    }
    prevBlockKind = b.kind;
  }

  const definedNoteIds = new Set(bucket.footnotes.map((fn) => fn.id));
  for (const [refNoteId, refPage] of noteRefPageById.entries()) {
    if (!definedNoteIds.has(refNoteId) && !bookNotes?.targets.has(refNoteId)) {
      fail(
        "FOOTNOTE_MISSING",
        `Chapter "${bucket.title}" (page ${refPage}) references missing footnote "${refNoteId}"`,
        { chapter: bucket.id, page: refPage, footnoteId: refNoteId },
      );
    }
  }

  if (bucket.footnotes.length > 0) {
    const notesHeadingLevel = Math.min(prevHeadingLevel + 1, 2);
    htmlParts.push(
      `<section class="footnotes" epub:type="footnotes"><h${notesHeadingLevel}>${e(notesLabel)}</h${notesHeadingLevel}>`,
    );
    for (const fn of bucket.footnotes) {
      const globalRefs = bookNotes?.refsByNoteId.get(fn.id);
      const localRefs = noteRefsByNoteId.get(fn.id);
      const resolvedRefs: { href: string }[] =
        globalRefs && globalRefs.length > 0
          ? globalRefs.map((ref) => ({
              href:
                ref.sourceHref === bucket.href
                  ? `#${ref.refId}`
                  : `${relative(bucket.href, ref.sourceHref)}#${ref.refId}`,
            }))
          : (localRefs ?? []).map((refId) => ({ href: `#${refId}` }));
      if (resolvedRefs.length === 0) {
        fail(
          "FOOTNOTE_UNREFERENCED",
          `Footnote "${fn.id}" (label "${fn.label}") on page ${fn.sourcePage} has no matching in-text noteref; return page ${fn.sourcePage} to its worker instead of fabricating an anchor`,
          {
            chapter: bucket.id,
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
      htmlParts.push(
        `<aside epub:type="footnote" role="doc-footnote" id="${e(`fn-${bucket.id}-${fn.id}`)}"><p>${renderInlines(fn.inlines, fn.text, fn.sourcePage)} ${backlinks}</p></aside>`,
      );
    }
    htmlParts.push("</section>");
  }

  const chapterXhtml = shell(
    bucket.title,
    lang,
    `<main epub:type="bodymatter">${htmlParts.join("\n")}</main>`,
    chapterStyles,
    ' class="single-column" dir="ltr"',
  );
  xml(chapterXhtml, bucket.href);
  return {
    chapterXhtml,
    hasMath,
    navItem: {
      title: bucket.title,
      href: bucket.href,
      children: subHeadings,
    },
  };
}
