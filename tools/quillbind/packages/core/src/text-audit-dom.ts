import path from "node:path";
import type { Document as XmlDocument, Element, Node } from "@xmldom/xmldom";
import {
  isDedicatedNoteDocument,
  isNoteSectionHeading,
} from "./unlinked-notes.js";
import { attr, elements, NS } from "./xml.js";

const SKIP_DOC_EPUB_TYPES = new Set([
  "cover",
  "titlepage",
  "toc",
  "landmarks",
  "loi",
  "lot",
  "page-list",
  "copyright-page",
  "colophon",
  "index",
  "bibliography",
]);

const NOTE_EPUB_TYPES = new Set(["footnotes", "endnotes", "rearnotes"]);
const FOOTNOTE_ITEM_EPUB_TYPES = new Set(["footnote", "endnote", "rearnote"]);
const NOTE_ROLES = new Set(["doc-endnotes", "doc-footnotes"]);
const FOOTNOTE_ITEM_ROLES = new Set(["doc-footnote", "doc-endnote"]);

const SKIP_DOC_NAME_RE =
  /(?:^|[-_\d])(?:cover|titlepage|toc|nav|contents|copyright|colophon|index|bibliography|biblio)(?:[-_\d.]|$)/i;

const SKIP_DOC_TITLE_RE =
  /^(?:封面|扉页|扉頁|版权页|版權頁|版权信息|版權資訊|目录|目錄|索引|参考文献|參考文獻|图书在版编目|圖書在版編目|copyright|contents|table of contents|colophon|index|bibliography|title\s*page|cover)$/iu;

const NOTE_DOC_NAME_RE =
  /(?:^|[-_\d])(?:notes?|endnotes?|footnotes?|annotations?)(?:[-_\d.]|$)/i;

export const FOOTNOTE_PREFIX_RE = /^(?:注|註)\s*\d+\s*[:：.、)）\s]/u;

const NON_PROSE_ANCESTORS = new Set([
  "table",
  "thead",
  "tbody",
  "tfoot",
  "ul",
  "ol",
  "dl",
  "pre",
  "code",
  "figure",
  "figcaption",
  "nav",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "footer",
  "math",
  "svg",
  "script",
  "style",
  "template",
]);

const NON_PROSE_CLASS_RE =
  /(?:^|\s)(?:author|date|head|chapter|part|scene)(?:\s|$)|(?:^|[-_\s])(?:poem|verse|poetry|waka|haiku|lyric|song|caption|figcaption|toc|index|biblio|bibliography|copyright|colophon|signature|title|subtitle|heading|chapter-num(?:ber)?|part-num(?:ber)?|scene-break|section-break)(?:[-_\s]|$)/i;

const VERSE_CONTAINER_CLASS_RE =
  /(?:^|[-_\s])(?:poem|verse|poetry|waka|haiku|lyric|song|epigraph|diagram)(?:[-_\s]|$)/i;

const NOTEREF_TYPES = new Set(["noteref", "backlink"]);
const NOTEREF_ROLES = new Set(["doc-noteref", "doc-backlink"]);

export function localTag(node: Node): string {
  if (node.nodeType !== 1) return "";
  const el = node as Element;
  return (el.localName ?? el.nodeName).toLowerCase();
}

function tokenSet(value: string): string[] {
  return value.toLowerCase().split(/\s+/u).filter(Boolean);
}

export function normalizeInlineText(raw: string): string {
  return raw
    .replace(/\u00a0/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function isNoterefOrBacklinkElement(el: Element): boolean {
  if (
    hasAnyToken(el, "epub:type", NOTEREF_TYPES) ||
    hasAnyToken(el, "role", NOTEREF_ROLES)
  ) {
    return true;
  }
  if (localTag(el) !== "a") return false;
  let hasSup = false;
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3 || child.nodeType === 4) {
      if ((child.nodeValue ?? "").replace(/\u00a0/gu, " ").trim().length > 0) {
        return false;
      }
      continue;
    }
    if (child.nodeType !== 1) continue;
    if (localTag(child) !== "sup") return false;
    hasSup = true;
  }
  return hasSup;
}

export function extractText(node: Node, skipSup: boolean): string {
  if (node.nodeType === 3 || node.nodeType === 4) return node.nodeValue ?? "";
  if (node.nodeType !== 1) return "";
  const tag = localTag(node);
  if (
    skipSup &&
    (tag === "sup" || isNoterefOrBacklinkElement(node as Element))
  ) {
    return "";
  }
  if (tag === "script" || tag === "style" || tag === "template") return "";
  let out = "";
  for (const child of Array.from(node.childNodes)) {
    out += extractText(child, skipSup);
  }
  return out;
}

export function isWholeBoldParagraph(el: Element): boolean {
  let hasBoldText = false;
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3 || child.nodeType === 4) {
      if ((child.nodeValue ?? "").replace(/\u00a0/gu, " ").trim().length > 0) {
        return false;
      }
      continue;
    }
    if (child.nodeType !== 1) continue;
    const childEl = child as Element;
    const tag = localTag(childEl);
    if (tag === "sup" || isNoterefOrBacklinkElement(childEl)) continue;
    if (tag !== "strong" && tag !== "b") return false;
    if (normalizeInlineText(extractText(childEl, true)).length > 0) {
      hasBoldText = true;
    }
  }
  return hasBoldText;
}

export function countChar(text: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ch) count++;
  }
  return count;
}

export function tailExcerpt(text: string, maxLen = 40): string {
  return text.length <= maxLen ? text : `…${text.slice(-maxLen)}`;
}

export function headExcerpt(text: string, maxLen = 40): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen)}…`;
}

function getDocumentTitle(doc: XmlDocument): string {
  const titleEl =
    elements(doc, "title", NS.xhtml)[0] ?? elements(doc, "title")[0];
  return normalizeInlineText(titleEl?.textContent ?? "");
}

function hasAnyToken(
  el: Element,
  attrName: string,
  tokens: ReadonlySet<string>,
): boolean {
  return tokenSet(attr(el, attrName)).some((t) => tokens.has(t));
}

export function isFootnoteContainerElement(el: Element): boolean {
  return (
    hasAnyToken(el, "epub:type", FOOTNOTE_ITEM_EPUB_TYPES) ||
    hasAnyToken(el, "role", FOOTNOTE_ITEM_ROLES)
  );
}

export function isNotesSectionElement(el: Element): boolean {
  return (
    hasAnyToken(el, "epub:type", NOTE_EPUB_TYPES) ||
    hasAnyToken(el, "role", NOTE_ROLES)
  );
}

export function hasAncestor(
  el: Element,
  predicate: (ancestor: Element, tag: string) => boolean,
): boolean {
  let cur: Node | null = el.parentNode;
  while (cur && cur.nodeType === 1) {
    const parent = cur as Element;
    if (predicate(parent, localTag(parent))) return true;
    cur = parent.parentNode;
  }
  return false;
}

export function isNotesDocument(docPath: string, doc: XmlDocument): boolean {
  if (isDedicatedNoteDocument(doc)) return true;
  const title = getDocumentTitle(doc);
  if (title && isNoteSectionHeading(title)) return true;
  const baseName = path.posix.basename(docPath, path.posix.extname(docPath));
  if (NOTE_DOC_NAME_RE.test(baseName)) return true;
  const body = elements(doc, "body", NS.xhtml)[0] ?? doc.documentElement;
  if (!body) return false;
  if (isNotesSectionElement(body)) return true;
  const allParagraphs = elements(body, "p");
  let nonEmpty = 0;
  let notePrefixed = 0;
  for (const p of allParagraphs) {
    const t = normalizeInlineText(extractText(p, false));
    if (!t) continue;
    nonEmpty++;
    if (FOOTNOTE_PREFIX_RE.test(t)) notePrefixed++;
  }
  return nonEmpty >= 3 && notePrefixed / nonEmpty >= 0.5;
}

export function shouldSkipProseDocument(
  docPath: string,
  doc: XmlDocument,
): boolean {
  const baseName = path.posix.basename(docPath, path.posix.extname(docPath));
  if (SKIP_DOC_NAME_RE.test(baseName)) return true;
  const title = getDocumentTitle(doc);
  if (title && SKIP_DOC_TITLE_RE.test(title)) return true;
  const body = elements(doc, "body", NS.xhtml)[0] ?? doc.documentElement;
  if (!body) return true;
  if (hasAnyToken(body, "epub:type", SKIP_DOC_EPUB_TYPES)) return true;
  const sections = elements(body, "section");
  if (
    sections.length === 1 &&
    hasAnyToken(sections[0]!, "epub:type", SKIP_DOC_EPUB_TYPES)
  ) {
    return true;
  }
  const tables = elements(body, "table");
  if (tables.length > 0) {
    const totalLen = normalizeInlineText(extractText(body, false)).length;
    const tableLen = tables.reduce(
      (sum, t) => sum + normalizeInlineText(extractText(t, false)).length,
      0,
    );
    if (totalLen > 0 && tableLen / totalLen > 0.5) return true;
  }
  return false;
}

function isVerseBlockquote(bq: Element): boolean {
  if (VERSE_CONTAINER_CLASS_RE.test(attr(bq, "class"))) return true;
  if (elements(bq, "br").length > 0) return true;
  const ps = elements(bq, "p");
  if (ps.length >= 2) {
    const shortCount = ps.filter(
      (p) => normalizeInlineText(extractText(p, false)).length <= 24,
    ).length;
    if (shortCount === ps.length) return true;
  }
  return false;
}

export function isNonProseParagraph(p: Element): boolean {
  if (NON_PROSE_CLASS_RE.test(attr(p, "class"))) return true;
  return hasAncestor(p, (ancestor, tag) => {
    if (NON_PROSE_ANCESTORS.has(tag)) return true;
    if (tag === "blockquote" && isVerseBlockquote(ancestor)) return true;
    if (
      (tag === "div" || tag === "aside" || tag === "section") &&
      VERSE_CONTAINER_CLASS_RE.test(attr(ancestor, "class"))
    ) {
      return true;
    }
    return (
      isFootnoteContainerElement(ancestor) || isNotesSectionElement(ancestor)
    );
  });
}

export function nextNonEmptySiblingText(
  el: Element,
  inNotesDoc: boolean,
): string | null {
  const inContainer = hasAncestor(
    el,
    (ancestor) =>
      isFootnoteContainerElement(ancestor) || isNotesSectionElement(ancestor),
  );
  if (!inContainer && !inNotesDoc) return null;
  let cur: Node | null = el.nextSibling;
  while (cur) {
    if (cur.nodeType === 1) {
      const nextText = normalizeInlineText(extractText(cur, false));
      if (!nextText) {
        cur = cur.nextSibling;
        continue;
      }
      return FOOTNOTE_PREFIX_RE.test(nextText) ? null : nextText;
    }
    cur = cur.nextSibling;
  }
  return null;
}
