import { load } from "cheerio";
import postcss from "postcss";
import { lintCss } from "../css.js";
import { isOpeningParagraphAfter } from "../styles.js";
import { escapeXml, NS } from "../xml.js";
import { sliceFdstFlows, type MobiHeader } from "./pdb.js";

export interface KindleImageRecord {
  index: number;
  file: string;
  path: string;
  mediaType: string;
  bytes: Buffer;
}

export interface KindleRenderOptions {
  lang: string;
  defaultTitle: string;
  stylesheets: string[];
  images: Map<number, { file: string }>;
  resolveHref: (href: string, filepos?: string) => string | undefined;
  markOpeningParagraphs?: boolean;
}

interface KindleRenderState {
  usedIds: Set<string>;
  h1Count: number;
  linkCount: number;
  detectedTitle: string;
}

export function detectImage(
  bytes: Buffer,
): { ext: string; mediaType: string } | null {
  if (
    bytes.length >= 8 &&
    bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return { ext: "png", mediaType: "image/png" };
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return { ext: "jpg", mediaType: "image/jpeg" };
  if (
    bytes.length >= 6 &&
    ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))
  )
    return { ext: "gif", mediaType: "image/gif" };
  return null;
}

export function extractKindleImages(
  records: Buffer[],
  imgStart: number,
): Map<number, KindleImageRecord> {
  const images = new Map<number, KindleImageRecord>();
  for (let r = imgStart; r < records.length; r++) {
    const detected = detectImage(records[r]);
    if (!detected) continue;
    const oneBased = r - imgStart + 1;
    const file = `image-${String(oneBased).padStart(4, "0")}.${detected.ext}`;
    images.set(oneBased, {
      index: oneBased,
      file,
      path: `OEBPS/images/${file}`,
      mediaType: detected.mediaType,
      bytes: records[r],
    });
  }
  return images;
}

export function sanitizeStylesheet(
  source: string,
  images: Map<number, { file: string }>,
): string {
  try {
    const root = postcss.parse(source);
    root.walkAtRules((rule) => {
      if (
        !["font-face", "media", "supports", "namespace"].includes(
          rule.name.toLowerCase(),
        )
      )
        rule.remove();
    });
    root.walkDecls((decl) => {
      decl.important = false;
      decl.value = decl.value.replace(
        /kindle:embed:([0-9A-Za-z]{4})(?:\?[^)"'\s]*)?/g,
        (_m, id: string) => {
          const idx = Number.parseInt(id, 32);
          const img = images.get(idx);
          return img ? `../images/${img.file}` : "";
        },
      );
      const prop = decl.prop.toLowerCase();
      if (
        [
          "font",
          "font-family",
          "font-size",
          "line-height",
          "color",
          "background",
          "background-color",
          "width",
          "text-align",
          "height",
          "min-height",
          "max-height",
          "position",
          "overflow",
          "visibility",
          "opacity",
          "animation",
          "transition",
        ].includes(prop) ||
        decl.value.includes("kindle:")
      )
        decl.remove();
    });
    const out = root.toString();
    return lintCss(out, "flow.css").status === "pass" ? out : "";
  } catch {
    return "";
  }
}

const allowedKindleTags = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "div",
  "section",
  "article",
  "blockquote",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "pre",
  "code",
  "em",
  "strong",
  "b",
  "i",
  "sup",
  "sub",
  "span",
  "a",
  "img",
  "br",
  "hr",
  "aside",
]);

function promoteFontHeadings($: ReturnType<typeof load>) {
  // Convert MOBI 6 <p><font size="7|6|5"><b>Heading</b></font></p> into semantic headings
  $("p, div").each((_, el) => {
    const node = $(el);
    const children = node
      .contents()
      .filter((__, c) => c.type !== "text" || !!(c.data ?? "").trim());
    if (children.length !== 1 || children[0].type !== "tag") return;
    const first = $(children[0]);
    if (!first.is("font")) return;
    const size = Number(first.attr("size") ?? "0");
    const text = first.text().trim();
    if (!text || size < 5) return;
    const tag = size >= 6 ? "h1" : "h2";
    const idAttr = node.attr("id") || first.attr("id");
    const idFragment = idAttr ? ` id="${escapeXml(idAttr)}"` : "";
    node.replaceWith(`<${tag}${idFragment}>${escapeXml(text)}</${tag}>`);
  });
}

function hoistFileposSpans($: ReturnType<typeof load>) {
  $("span[id^='filepos-']").each((_, span) => {
    const s = $(span);
    if (s.text().trim() || s.children().length > 0) return;
    const next = s.next();
    if (next.length && !next.attr("id")) {
      next.attr("id", s.attr("id")!);
      s.remove();
      return;
    }
    if (
      s.parent().length &&
      !s.parent().is("body, html") &&
      !s.parent().attr("id")
    ) {
      s.parent().attr("id", s.attr("id")!);
      s.remove();
    }
  });
}

function normalizeKindleHeadingTag(
  tag: string,
  text: string,
  state: KindleRenderState,
): string {
  if (!state.detectedTitle && text) state.detectedTitle = text;
  if (tag === "h1") {
    state.h1Count++;
    return tag;
  }
  if (state.h1Count === 0) {
    state.h1Count++;
    return "h1";
  }
  return Number(tag[1]) > 2 ? "h2" : tag;
}

function renderKindleImageTag(
  el: ReturnType<ReturnType<typeof load>>,
  attrs: string[],
  images: Map<number, { file: string }>,
): string | undefined {
  let imgIdx: number | undefined;
  const recindex = el.attr("recindex");
  const src = el.attr("src") ?? "";
  const embedMatch = /^kindle:embed:([0-9a-z]{4})/i.exec(src);
  if (recindex && /^\d+$/.test(recindex)) imgIdx = Number(recindex);
  else if (embedMatch) imgIdx = Number.parseInt(embedMatch[1], 32);
  else if (images.size === 1) imgIdx = 1;
  const img = imgIdx ? images.get(imgIdx) : undefined;
  if (!img) return undefined;
  const alt = (el.attr("alt") ?? "").trim() || "Illustration";
  attrs.push(
    `src="../images/${escapeXml(img.file)}"`,
    `alt="${escapeXml(alt)}"`,
  );
  return `<img ${attrs.join(" ")}/>`;
}

function renderKindleAnchorTag(
  el: ReturnType<ReturnType<typeof load>>,
  attrs: string[],
  inner: string,
  options: KindleRenderOptions,
  state: KindleRenderState,
): string {
  const resolved = options.resolveHref(
    el.attr("href") ?? "",
    el.attr("filepos"),
  );
  if (!resolved || !inner.trim()) {
    return attrs.length ? `<span ${attrs.join(" ")}>${inner}</span>` : inner;
  }
  if (
    !attrs.some((a) => a.startsWith('id="')) &&
    !/^(?:https?:|mailto:)/i.test(resolved)
  ) {
    let linkId = `link-${++state.linkCount}`;
    while (state.usedIds.has(linkId)) linkId = `link-${++state.linkCount}`;
    state.usedIds.add(linkId);
    attrs.push(`id="${linkId}"`);
  }
  attrs.push(`href="${escapeXml(resolved)}"`);
  return `<a ${attrs.join(" ")}>${inner}</a>`;
}

function collectElementIdAttr(
  el: ReturnType<ReturnType<typeof load>>,
  state: KindleRenderState,
): string[] {
  const rawId = (el.attr("id") || el.attr("name") || "").trim();
  if (
    rawId &&
    /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(rawId) &&
    !state.usedIds.has(rawId)
  ) {
    state.usedIds.add(rawId);
    return [`id="${escapeXml(rawId)}"`];
  }
  return [];
}

function renderKindleElement(
  $: ReturnType<typeof load>,
  rawTag: string,
  el: ReturnType<ReturnType<typeof load>>,
  options: KindleRenderOptions,
  state: KindleRenderState,
  openingParagraph = false,
): { html: string; tag: string } | undefined {
  let tag = rawTag.toLowerCase();
  if (tag.includes(":") || tag === "mbp:pagebreak") return undefined;
  if (!allowedKindleTags.has(tag)) tag = "span";
  if (/^h[1-6]$/.test(tag))
    tag = normalizeKindleHeadingTag(tag, el.text().trim(), state);
  const attrs = collectElementIdAttr(el, state);
  if (tag === "p" && openingParagraph) attrs.push('class="opening"');
  if (tag === "img") {
    const html = renderKindleImageTag(el, attrs, options.images);
    return html ? { html, tag } : undefined;
  }
  const attrSuffix = attrs.length ? " " + attrs.join(" ") : "";
  if (tag === "br" || tag === "hr")
    return { html: `<${tag}${attrSuffix}/>`, tag };
  const inner = renderKindleChildren($, el, options, state, false);
  if (tag === "a")
    return {
      html: renderKindleAnchorTag(el, attrs, inner, options, state),
      tag,
    };
  return { html: `<${tag}${attrSuffix}>${inner}</${tag}>`, tag };
}

function renderKindleChildren(
  $: ReturnType<typeof load>,
  nodes: { contents: () => ReturnType<ReturnType<typeof load>> },
  options: KindleRenderOptions,
  state: KindleRenderState,
  topLevel = false,
): string {
  const parts: string[] = [];
  let prevBlockKind: string | undefined;
  nodes.contents().each((_, child) => {
    if (child.type === "text") {
      parts.push(escapeXml(child.data ?? ""));
      return;
    }
    if (child.type !== "tag") return;
    const opening =
      topLevel &&
      Boolean(options.markOpeningParagraphs) &&
      isOpeningParagraphAfter(prevBlockKind);
    const rendered = renderKindleElement(
      $,
      child.tagName ?? "",
      $(child),
      options,
      state,
      opening,
    );
    if (rendered) {
      parts.push(rendered.html);
      if (topLevel) {
        const isEmptyAnchor =
          rendered.tag === "span" &&
          !$(child).text().trim() &&
          $(child).children().length === 0;
        if (!isEmptyAnchor) {
          prevBlockKind = /^h[1-6]$/.test(rendered.tag)
            ? "heading"
            : rendered.tag;
        }
      }
    }
  });
  return parts.join("");
}

export function serializeCleanXhtml(
  rawHtml: string,
  options: KindleRenderOptions,
): { xhtml: string; title: string; isGeneratedToc: boolean } | null {
  const $ = load(rawHtml);
  const isGeneratedToc =
    $("#calibre_generated_inline_toc").length > 0 ||
    $("body").attr("id") === "calibre_generated_inline_toc";
  $(
    "script, style, meta, base, iframe, object, embed, form, input, video, audio",
  ).remove();
  promoteFontHeadings($);
  // Unwrap remaining <font>, <center>, <mbp:*> wrappers while keeping their children
  for (let pass = 0; pass < 3; pass++) {
    $("font, center, strike, u").each((_, el) => {
      $(el).replaceWith($(el).contents());
    });
  }
  hoistFileposSpans($);
  const state: KindleRenderState = {
    usedIds: new Set<string>(),
    h1Count: 0,
    linkCount: 0,
    detectedTitle: "",
  };
  const bodyRoot = $("body").length ? $("body") : $.root();
  let bodyContent = renderKindleChildren(
    $,
    bodyRoot,
    options,
    state,
    true,
  ).trim();
  if (!bodyContent) return null;
  const title =
    state.detectedTitle ||
    $("title").first().text().trim() ||
    options.defaultTitle;
  // Ensure block-level root children inside <body> for valid XHTML & split units
  if (
    !/<(?:h[1-6]|p|div|section|article|blockquote|ul|ol|dl|pre|aside)\b/.test(
      bodyContent,
    )
  ) {
    bodyContent = options.markOpeningParagraphs
      ? `<p class="opening">${bodyContent}</p>`
      : `<p>${bodyContent}</p>`;
  }
  const styleLinks = options.stylesheets
    .map(
      (href) =>
        `<link rel="stylesheet" type="text/css" href="${escapeXml(href)}"/>`,
    )
    .join("");
  const xhtml = `<?xml version="1.0" encoding="utf-8"?><html xmlns="${NS.xhtml}" xmlns:epub="${NS.epub}" lang="${escapeXml(options.lang)}" xml:lang="${escapeXml(options.lang)}"><head><title>${escapeXml(title)}</title>${styleLinks}</head><body>${bodyContent}</body></html>`;
  return { xhtml, title, isGeneratedToc };
}

function scanKf8FidTargets(
  flow0Str: string,
  fragBuf: Buffer,
  idx: number,
  encoding: BufferEncoding,
  fidTargets: Map<string, { chapterIdx: number; id?: string }>,
) {
  const fidCode = idx.toString(32).toUpperCase().padStart(4, "0");
  const posRegex = new RegExp(
    `kindle:pos:fid:${fidCode}:off:([0-9a-z]{10})`,
    "gi",
  );
  let m: RegExpExecArray | null;
  while ((m = posRegex.exec(flow0Str)) !== null) {
    const off = Number.parseInt(m[1], 32);
    const key = `${idx}:${off}`;
    if (fidTargets.has(key)) continue;
    if (off === 0) {
      fidTargets.set(key, { chapterIdx: idx });
    } else if (off < fragBuf.length) {
      const tail = fragBuf.subarray(off).toString(encoding);
      const idMatch = /^<[^>]*?\bid=["']([^"']+)["']/i.exec(tail);
      fidTargets.set(
        key,
        idMatch ? { chapterIdx: idx, id: idMatch[1] } : { chapterIdx: idx },
      );
    }
  }
}

export function extractKf8Chapters(
  records: Buffer[],
  header: MobiHeader,
  recordOffset: number,
  rawText: Buffer,
  encoding: BufferEncoding,
  context: {
    images: Map<number, KindleImageRecord>;
    entries: Map<string, Buffer>;
    stylesheets: string[];
    fidTargets: Map<string, { chapterIdx: number; id?: string }>;
  },
): string[] {
  const flows = sliceFdstFlows(records, header, recordOffset, rawText);
  for (let f = 1; f < flows.length; f++) {
    const cleanCss = sanitizeStylesheet(
      flows[f].toString(encoding),
      context.images,
    );
    if (cleanCss.trim()) {
      const name = `flow-${String(f).padStart(4, "0")}.css`;
      context.entries.set(`OEBPS/styles/${name}`, Buffer.from(cleanCss));
      context.stylesheets.push(`../styles/${name}`);
    }
  }
  const flow0Str = flows[0].toString(encoding);
  const parts = flow0Str
    .split(/(?=<\?xml\s)/i)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.map((part, idx) => {
    const closeIdx = part.search(/<\/body>\s*<\/html>/i);
    if (closeIdx < 0) return part;
    const closeMatch = /<\/body>\s*<\/html>\s*/i.exec(part.slice(closeIdx))!;
    const skelEnd = closeIdx + closeMatch.index + closeMatch[0].length;
    const skel = part.slice(0, skelEnd);
    const frag = part.slice(skelEnd);
    scanKf8FidTargets(
      flow0Str,
      Buffer.from(frag, encoding),
      idx,
      encoding,
      context.fidTargets,
    );
    if (!frag.trim()) return skel;
    return skel.slice(0, closeIdx) + frag + skel.slice(closeIdx);
  });
}

export function extractMobi6Chapters(
  rawText: Buffer,
  encoding: BufferEncoding,
  fileposTargets: Map<number, { chapterIdx: number; id: string }>,
): string[] {
  // MOBI 6: resolve filepos byte offsets before splitting on <mbp:pagebreak>
  const fullStr = rawText.toString(encoding);
  const posSet = new Set<number>();
  let m: RegExpExecArray | null;
  const posRe = /\bfilepos=["']?(\d+)["']?/gi;
  while ((m = posRe.exec(fullStr)) !== null) posSet.add(Number(m[1]));
  const sortedPos = [...posSet]
    .filter((p) => p >= 0 && p < rawText.length)
    .sort((a, b) => b - a);
  let annotated = rawText;
  for (const pos of sortedPos) {
    const marker = Buffer.from(`<span id="filepos-${pos}"></span>`, encoding);
    annotated = Buffer.concat([
      annotated.subarray(0, pos),
      marker,
      annotated.subarray(pos),
    ]);
  }
  const rawChapters = annotated
    .toString(encoding)
    .split(/<mbp:pagebreak\s*\/?>/i)
    .map((s) => s.trim())
    .filter(Boolean);
  rawChapters.forEach((ch, idx) => {
    const markerRe = /\bid="filepos-(\d+)"/g;
    let mm: RegExpExecArray | null;
    while ((mm = markerRe.exec(ch)) !== null) {
      fileposTargets.set(Number(mm[1]), {
        chapterIdx: idx,
        id: `filepos-${mm[1]}`,
      });
    }
  });
  return rawChapters;
}

export function selectActiveChapterIndices(rawChapters: string[]): number[] {
  const activeIndices: number[] = [];
  rawChapters.forEach((raw, idx) => {
    const $ = load(raw);
    const isToc =
      $("#calibre_generated_inline_toc").length > 0 ||
      $("body").attr("id") === "calibre_generated_inline_toc" ||
      (idx === rawChapters.length - 1 &&
        rawChapters.length > 1 &&
        /^(?:目录|目錄|Table of Contents)$/i.test(
          $("font[size='5'] b, h1, h2").first().text().trim(),
        ));
    const hasTextOrImg =
      $("body").text().trim().length > 0 ||
      $.root().text().trim().length > 0 ||
      $("img").length > 0;
    if (!isToc && hasTextOrImg) activeIndices.push(idx);
  });
  if (!activeIndices.length && rawChapters.length) activeIndices.push(0);
  return activeIndices;
}

function formatChapterLink(
  destIdx: number,
  finalIdx: number,
  fragment?: string,
): string {
  const destFile = `c${String(destIdx + 1).padStart(4, "0")}.xhtml`;
  if (!fragment) return destIdx === finalIdx ? "#" : destFile;
  return destIdx === finalIdx ? `#${fragment}` : `${destFile}#${fragment}`;
}

function resolveFileposHref(
  filepos: string,
  finalIdx: number,
  rawToFinalIdx: Map<number, number>,
  fileposTargets: Map<number, { chapterIdx: number; id: string }>,
): string | undefined {
  const target = fileposTargets.get(Number(filepos));
  if (!target) return undefined;
  const destIdx = rawToFinalIdx.get(target.chapterIdx);
  if (destIdx === undefined) return undefined;
  return formatChapterLink(destIdx, finalIdx, target.id);
}

function resolveKf8PosHref(
  posMatch: RegExpExecArray,
  finalIdx: number,
  rawToFinalIdx: Map<number, number>,
  fidTargets: Map<string, { chapterIdx: number; id?: string }>,
): string | undefined {
  const fid = Number.parseInt(posMatch[1], 32);
  const off = Number.parseInt(posMatch[2], 32);
  const target = fidTargets.get(`${fid}:${off}`) ?? { chapterIdx: fid };
  const destIdx = rawToFinalIdx.get(target.chapterIdx);
  if (destIdx === undefined) return undefined;
  return formatChapterLink(destIdx, finalIdx, target.id);
}

export function createChapterHrefResolver(
  finalIdx: number,
  rawToFinalIdx: Map<number, number>,
  fileposTargets: Map<number, { chapterIdx: number; id: string }>,
  fidTargets: Map<string, { chapterIdx: number; id?: string }>,
) {
  return (href: string, filepos?: string): string | undefined => {
    if (filepos && /^\d+$/.test(filepos))
      return resolveFileposHref(
        filepos,
        finalIdx,
        rawToFinalIdx,
        fileposTargets,
      );
    const posMatch = /^kindle:pos:fid:([0-9a-z]{4}):off:([0-9a-z]{10})/i.exec(
      href,
    );
    if (posMatch)
      return resolveKf8PosHref(posMatch, finalIdx, rawToFinalIdx, fidTargets);
    if (/^https?:\/\/|^mailto:/i.test(href) || href.startsWith("#"))
      return href;
    return undefined;
  };
}
