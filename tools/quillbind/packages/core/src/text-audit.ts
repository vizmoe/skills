import path from "node:path";
import type { Document as XmlDocument, Element, Node } from "@xmldom/xmldom";
import { inspectBytes, type EpubInspection } from "./epub.js";
import { checkAbort } from "./errors.js";
import { readSourceFile } from "./files.js";
import {
  isDedicatedNoteDocument,
  isNoteSectionHeading,
} from "./unlinked-notes.js";
import { attr, elements, NS } from "./xml.js";

export type TextFindingSeverity = "high" | "review";

export type TextFindingCode =
  | "QUOTE_EDGE_ORPHAN"
  | "QUOTE_UNBALANCED_PAIR"
  | "COMMA_TRAILING_BREAK"
  | "FOOTNOTE_UNCLOSED_TAIL"
  | "MID_SENTENCE_BREAK";

export interface TextAuditFinding {
  code: TextFindingCode;
  severity: TextFindingSeverity;
  path: string;
  paragraphIndex: number;
  nextParagraphIndex?: number;
  tailExcerpt: string;
  nextExcerpt?: string;
  message: string;
}

export interface TextAuditSummary {
  documentsScanned: number;
  paragraphsScanned: number;
  highCount: number;
  reviewCount: number;
  totalFindings: number;
}

export interface TextAuditReport {
  operation: "epub-text-audit";
  status: "pass" | "fail";
  file: string;
  sha256: string;
  summary: TextAuditSummary;
  findings: TextAuditFinding[];
}

export interface TextAuditOptions {
  includeReview?: boolean;
  signal?: AbortSignal;
}

interface QuoteFamily {
  readonly open: string;
  readonly close: string;
}

const QUOTE_FAMILIES: readonly QuoteFamily[] = [
  { open: "“", close: "”" },
  { open: "「", close: "」" },
  { open: "『", close: "』" },
];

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

const FOOTNOTE_PREFIX_RE = /^(?:注|註)\s*\d+\s*[:：.、)）\s]/u;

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
  /(?:^|[-_\s])(?:poem|verse|poetry|waka|haiku|lyric|song|epigraph)(?:[-_\s]|$)/i;

const TRAILING_ISOLATED_OPEN_RE =
  /(?:^|[。！？…—!?.~～：:）)】」』”\s])[“「『]$/u;

const LEADING_ISOLATED_CLOSE_RE = /^[”」』]/u;

const DASH_DIALOGUE_START_RE = /^(?:——|――)/u;

const COMMA_BREAK_END_RE = /[，、]$/u;

const SALUTATION_RE =
  /^(?:亲爱的|尊敬的|敬爱的|各位|诸位|Dear\b).{0,18}[，、]$/iu;

const FOOTNOTE_TRUNCATED_END_RE = /[，、：:（(《〈【[]$/u;

const ACCEPTABLE_BREAK_END_RE =
  /[。！？…”’』」》）)—…:：；!?.~～)）\]】A-Za-z0-9]$/u;

const LIST_LIKE_START_RE =
  /^(?:\d+[.)、]|[（(]?\d+[）)]|[一二三四五六七八九十]+[、.]|[①-⑳]|◎|[•·▪▫◦\-*+—]\s)/u;

const REVIEW_SKIP_PREFIX_RE = /^(?:来源|出处|作者|译者|注|图|表|※|【|——|――)/u;

const REVIEW_SKIP_SUFFIX_RE = /(?:年\s*\d+\s*月\s*\d+\s*日|[著译编校])$/u;

interface ExtractedParagraph {
  element: Element;
  parent: Node | null;
  text: string;
  textNoSup: string;
}

function localTag(node: Node): string {
  if (node.nodeType !== 1) return "";
  const el = node as Element;
  return (el.localName ?? el.nodeName).toLowerCase();
}

function tokenSet(value: string): string[] {
  return value.toLowerCase().split(/\s+/u).filter(Boolean);
}

function normalizeInlineText(raw: string): string {
  return raw
    .replace(/\u00a0/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function extractText(node: Node, skipSup: boolean): string {
  if (node.nodeType === 3 || node.nodeType === 4) return node.nodeValue ?? "";
  if (node.nodeType !== 1) return "";
  const tag = localTag(node);
  if (skipSup && tag === "sup") return "";
  if (tag === "script" || tag === "style" || tag === "template") return "";
  let out = "";
  for (const child of Array.from(node.childNodes)) {
    out += extractText(child, skipSup);
  }
  return out;
}

function countChar(text: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ch) count++;
  }
  return count;
}

function tailExcerpt(text: string, maxLen = 40): string {
  return text.length <= maxLen ? text : `…${text.slice(-maxLen)}`;
}

function headExcerpt(text: string, maxLen = 40): string {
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

function isFootnoteContainerElement(el: Element): boolean {
  return (
    hasAnyToken(el, "epub:type", FOOTNOTE_ITEM_EPUB_TYPES) ||
    hasAnyToken(el, "role", FOOTNOTE_ITEM_ROLES)
  );
}

function isNotesSectionElement(el: Element): boolean {
  return (
    hasAnyToken(el, "epub:type", NOTE_EPUB_TYPES) ||
    hasAnyToken(el, "role", NOTE_ROLES)
  );
}

function hasAncestor(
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

function isNotesDocument(docPath: string, doc: XmlDocument): boolean {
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

function shouldSkipProseDocument(docPath: string, doc: XmlDocument): boolean {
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

function isNonProseParagraph(p: Element): boolean {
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
    if (
      isFootnoteContainerElement(ancestor) ||
      isNotesSectionElement(ancestor)
    ) {
      return true;
    }
    return false;
  });
}

function areAdjacentSiblingParagraphs(
  prev: ExtractedParagraph,
  next: ExtractedParagraph,
): boolean {
  if (!prev.parent || prev.parent !== next.parent) return false;
  let cur: Node | null = prev.element.nextSibling;
  while (cur && cur !== next.element) {
    if (cur.nodeType === 1) return false;
    cur = cur.nextSibling;
  }
  return cur === next.element;
}

function checkQuoteEdgeOrphan(
  docPath: string,
  prev: ExtractedParagraph,
  prevIdx: number,
  next: ExtractedParagraph | undefined,
  nextIdx: number | undefined,
): TextAuditFinding | null {
  if (TRAILING_ISOLATED_OPEN_RE.test(prev.textNoSup)) {
    return {
      code: "QUOTE_EDGE_ORPHAN",
      severity: "high",
      path: docPath,
      paragraphIndex: prevIdx,
      ...(nextIdx !== undefined ? { nextParagraphIndex: nextIdx } : {}),
      tailExcerpt: tailExcerpt(prev.text),
      ...(next ? { nextExcerpt: headExcerpt(next.text) } : {}),
      message: `Paragraph ends with an isolated opening quote (${prev.textNoSup.slice(-1)})`,
    };
  }
  if (next && LEADING_ISOLATED_CLOSE_RE.test(next.text)) {
    return {
      code: "QUOTE_EDGE_ORPHAN",
      severity: "high",
      path: docPath,
      paragraphIndex: prevIdx,
      nextParagraphIndex: nextIdx,
      tailExcerpt: tailExcerpt(prev.text),
      nextExcerpt: headExcerpt(next.text),
      message: `Next paragraph starts with an isolated closing quote (${next.text.slice(0, 1)})`,
    };
  }
  return null;
}

function checkQuoteUnbalancedPair(
  docPath: string,
  prev: ExtractedParagraph,
  prevIdx: number,
  next: ExtractedParagraph,
  nextIdx: number,
): TextAuditFinding | null {
  if (DASH_DIALOGUE_START_RE.test(next.text)) return null;
  for (const family of QUOTE_FAMILIES) {
    const prevOpen = countChar(prev.text, family.open);
    const prevClose = countChar(prev.text, family.close);
    if (prevOpen <= prevClose) continue;
    const nextOpen = countChar(next.text, family.open);
    const nextClose = countChar(next.text, family.close);
    if (nextClose <= nextOpen) continue;
    if (next.text.startsWith(family.open)) continue;
    return {
      code: "QUOTE_UNBALANCED_PAIR",
      severity: "high",
      path: docPath,
      paragraphIndex: prevIdx,
      nextParagraphIndex: nextIdx,
      tailExcerpt: tailExcerpt(prev.text),
      nextExcerpt: headExcerpt(next.text),
      message: `Unclosed ${family.open}${family.close} quote in paragraph followed by excess closing quote in next paragraph`,
    };
  }
  return null;
}

function checkCommaTrailingBreak(
  docPath: string,
  prev: ExtractedParagraph,
  prevIdx: number,
  next: ExtractedParagraph,
  nextIdx: number,
): TextAuditFinding | null {
  if (prev.textNoSup.length < 6) return null;
  if (!COMMA_BREAK_END_RE.test(prev.textNoSup)) return null;
  if (SALUTATION_RE.test(prev.textNoSup)) return null;
  return {
    code: "COMMA_TRAILING_BREAK",
    severity: "high",
    path: docPath,
    paragraphIndex: prevIdx,
    nextParagraphIndex: nextIdx,
    tailExcerpt: tailExcerpt(prev.text),
    nextExcerpt: headExcerpt(next.text),
    message: `Prose paragraph ends with trailing "${prev.textNoSup.slice(-1)}" before another prose paragraph`,
  };
}

function checkMidSentenceBreak(
  docPath: string,
  prev: ExtractedParagraph,
  prevIdx: number,
  next: ExtractedParagraph,
  nextIdx: number,
): TextAuditFinding | null {
  if (prev.textNoSup.length < 12) return null;
  if (ACCEPTABLE_BREAK_END_RE.test(prev.textNoSup)) return null;
  if (
    LIST_LIKE_START_RE.test(prev.textNoSup) ||
    LIST_LIKE_START_RE.test(next.text)
  ) {
    return null;
  }
  if (REVIEW_SKIP_PREFIX_RE.test(prev.textNoSup)) return null;
  if (REVIEW_SKIP_SUFFIX_RE.test(prev.textNoSup)) return null;
  return {
    code: "MID_SENTENCE_BREAK",
    severity: "review",
    path: docPath,
    paragraphIndex: prevIdx,
    nextParagraphIndex: nextIdx,
    tailExcerpt: tailExcerpt(prev.text),
    nextExcerpt: headExcerpt(next.text),
    message:
      "Prose paragraph ends without closing punctuation before a sibling prose paragraph",
  };
}

function scanProseParagraphs(
  docPath: string,
  body: Element,
  findings: TextAuditFinding[],
): number {
  const paragraphs: ExtractedParagraph[] = [];
  for (const p of elements(body, "p")) {
    if (isNonProseParagraph(p)) continue;
    const text = normalizeInlineText(extractText(p, false));
    if (!text || FOOTNOTE_PREFIX_RE.test(text)) continue;
    const textNoSup = normalizeInlineText(extractText(p, true));
    paragraphs.push({ element: p, parent: p.parentNode, text, textNoSup });
  }

  for (let i = 0; i < paragraphs.length; i++) {
    const prev = paragraphs[i]!;
    const next = paragraphs[i + 1];
    const adjacent =
      next !== undefined && areAdjacentSiblingParagraphs(prev, next);

    if (adjacent && next) {
      const orphan = checkQuoteEdgeOrphan(docPath, prev, i, next, i + 1);
      if (orphan) {
        findings.push(orphan);
        continue;
      }
      const unbalanced = checkQuoteUnbalancedPair(
        docPath,
        prev,
        i,
        next,
        i + 1,
      );
      if (unbalanced) {
        findings.push(unbalanced);
        continue;
      }
      const comma = checkCommaTrailingBreak(docPath, prev, i, next, i + 1);
      if (comma) {
        findings.push(comma);
        continue;
      }
      const mid = checkMidSentenceBreak(docPath, prev, i, next, i + 1);
      if (mid) findings.push(mid);
      continue;
    }

    const soloOrphan = checkQuoteEdgeOrphan(
      docPath,
      prev,
      i,
      undefined,
      undefined,
    );
    if (soloOrphan) findings.push(soloOrphan);
  }

  return paragraphs.length;
}

function hasUnclosedQuote(text: string): QuoteFamily | null {
  for (const family of QUOTE_FAMILIES) {
    if (countChar(text, family.open) > countChar(text, family.close)) {
      return family;
    }
  }
  return null;
}

function isFootnoteCandidate(
  el: Element,
  inNotesDoc: boolean,
  text: string,
): boolean {
  const tag = localTag(el);
  if (tag !== "p" && tag !== "li") return false;
  if (inNotesDoc) return true;
  if (FOOTNOTE_PREFIX_RE.test(text)) return true;
  return (
    isFootnoteContainerElement(el) ||
    hasAncestor(
      el,
      (ancestor) =>
        isFootnoteContainerElement(ancestor) || isNotesSectionElement(ancestor),
    )
  );
}

function hasClosingQuoteInNextSibling(
  el: Element,
  family: QuoteFamily,
  inNotesDoc: boolean,
): boolean {
  const inContainer = hasAncestor(
    el,
    (ancestor) =>
      isFootnoteContainerElement(ancestor) || isNotesSectionElement(ancestor),
  );
  if (!inContainer && !inNotesDoc) return false;
  let cur: Node | null = el.nextSibling;
  while (cur) {
    if (cur.nodeType === 1) {
      const nextText = normalizeInlineText(extractText(cur, false));
      if (!nextText) {
        cur = cur.nextSibling;
        continue;
      }
      if (FOOTNOTE_PREFIX_RE.test(nextText)) return false;
      return (
        countChar(nextText, family.close) > countChar(nextText, family.open)
      );
    }
    cur = cur.nextSibling;
  }
  return false;
}

function scanFootnotes(
  docPath: string,
  body: Element,
  inNotesDoc: boolean,
  findings: TextAuditFinding[],
): number {
  let scanned = 0;
  let idx = 0;
  const candidates = elements(body).filter((el) => {
    const tag = localTag(el);
    return tag === "p" || tag === "li";
  });

  for (const el of candidates) {
    if (
      hasAncestor(
        el,
        (_, tag) => tag === "nav" || tag === "table" || tag === "pre",
      )
    ) {
      continue;
    }
    // Avoid double-counting nested <p> inside <li> that is itself counted.
    if (localTag(el) === "p" && hasAncestor(el, (_, tag) => tag === "li")) {
      continue;
    }
    const text = normalizeInlineText(extractText(el, false));
    if (!text) continue;
    if (!isFootnoteCandidate(el, inNotesDoc, text)) continue;
    scanned++;
    const currentIdx = idx++;
    if (text.length < 6) continue;

    const unclosed = hasUnclosedQuote(text);
    if (unclosed && !hasClosingQuoteInNextSibling(el, unclosed, inNotesDoc)) {
      findings.push({
        code: "FOOTNOTE_UNCLOSED_TAIL",
        severity: "high",
        path: docPath,
        paragraphIndex: currentIdx,
        tailExcerpt: tailExcerpt(text),
        message: `Footnote ends with unclosed ${unclosed.open}${unclosed.close} quote`,
      });
      continue;
    }

    if (FOOTNOTE_TRUNCATED_END_RE.test(text)) {
      findings.push({
        code: "FOOTNOTE_UNCLOSED_TAIL",
        severity: "high",
        path: docPath,
        paragraphIndex: currentIdx,
        tailExcerpt: tailExcerpt(text),
        message: `Footnote ends with truncated trailing punctuation ("${text.slice(-1)}")`,
      });
    }
  }
  return scanned;
}

export async function auditEpubText(
  filePath: string,
  options: TextAuditOptions = {},
): Promise<TextAuditReport> {
  checkAbort(options.signal);
  const resolved = path.resolve(filePath);
  const bytes = await readSourceFile(resolved);
  const inspection: EpubInspection = inspectBytes(bytes);

  const manifestById = new Map(
    inspection.manifest.map((item) => [item.id, item]),
  );
  const allFindings: TextAuditFinding[] = [];
  let documentsScanned = 0;
  let paragraphsScanned = 0;

  for (const idref of inspection.spine) {
    checkAbort(options.signal);
    const item = manifestById.get(idref);
    if (!item || item.properties.includes("nav")) continue;
    const doc = inspection.documents.get(item.path);
    if (!doc) continue;
    const body = elements(doc, "body", NS.xhtml)[0] ?? doc.documentElement;
    if (!body) continue;

    const inNotesDoc = isNotesDocument(item.path, doc);
    if (inNotesDoc) {
      documentsScanned++;
      paragraphsScanned += scanFootnotes(item.path, body, true, allFindings);
      continue;
    }

    if (shouldSkipProseDocument(item.path, doc)) continue;

    documentsScanned++;
    paragraphsScanned += scanProseParagraphs(item.path, body, allFindings);
    paragraphsScanned += scanFootnotes(item.path, body, false, allFindings);
  }

  let highCount = 0;
  let reviewCount = 0;
  for (const finding of allFindings) {
    if (finding.severity === "high") highCount++;
    else reviewCount++;
  }

  const findings = options.includeReview
    ? allFindings
    : allFindings.filter((f) => f.severity === "high");

  return {
    operation: "epub-text-audit",
    status: highCount > 0 ? "fail" : "pass",
    file: resolved,
    sha256: inspection.sha256,
    summary: {
      documentsScanned,
      paragraphsScanned,
      highCount,
      reviewCount,
      totalFindings: highCount + reviewCount,
    },
    findings,
  };
}
