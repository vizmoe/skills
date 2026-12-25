import path from "node:path";
import type { Element, Node } from "@xmldom/xmldom";
import { inspectBytes, type EpubInspection } from "./epub.js";
import { checkAbort } from "./errors.js";
import { readSourceFile } from "./files.js";
import {
  countChar,
  extractText,
  FOOTNOTE_PREFIX_RE,
  hasAncestor,
  headExcerpt,
  isFootnoteContainerElement,
  isNonProseParagraph,
  isNotesDocument,
  isNotesSectionElement,
  isWholeBoldParagraph,
  localTag,
  nextNonEmptySiblingText,
  normalizeInlineText,
  shouldSkipProseDocument,
  tailExcerpt,
} from "./text-audit-dom.js";
import { elements, NS } from "./xml.js";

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

const TRAILING_ISOLATED_OPEN_RE =
  /(?:^|[。！？…—!?.~～：:）)】」』”\s])[“「『]$/u;

const LEADING_ISOLATED_CLOSE_RE = /^[”」』]/u;

const DASH_DIALOGUE_START_RE = /^(?:——|――)/u;

const QUOTE_PAIR_PUNCT_END_RE =
  /[。！？…!?.;；:：，、—\-~～)）\]】》〉'"”’」』]$/u;

const OPENING_QUOTE_START_RE = /^[“「『]/u;

const VERSE_LINE_MAX_LEN = 32;

const VERSE_TERMINAL_END_RE = /[。！？!?…][”’」』"'）)]*$/u;

const COMMA_BREAK_END_RE = /[，、]$/u;

const SALUTATION_RE =
  /^(?:亲爱的|尊敬的|敬爱的|各位|诸位|Dear\b).{0,18}[，、]$/iu;

const FOOTNOTE_COLON_END_RE = /[：:]$/u;

const FOOTNOTE_TRUNCATED_END_RE = /[，、（(《〈【[]$/u;

const ACCEPTABLE_BREAK_END_RE =
  /[。！？…”’』」》）)—…:：；!?.~～)）\]】A-Za-z0-9]$/u;

const LIST_LIKE_START_RE =
  /^(?:\d+[.)、]|[（(]?\d+[）)]|[一二三四五六七八九十]+[、.]|[①-⑳]|◎|[•·▪▫◦\-*+—]\s)/u;

const REVIEW_SKIP_PREFIX_RE = /^(?:来源|出处|作者|译者|注|图|表|※|【|——|――)/u;

const REVIEW_SKIP_SUFFIX_RE = /(?:年\s*\d+\s*月\s*\d+\s*日|[著译编校])$/u;

const HARD_WRAP_MIN_LEN = 18;

const BARE_CJK_END_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u;

const INTERNAL_SENTENCE_STOP_RE = /[。！？!?]/u;

const FORMULA_OR_URL_RE = /[=×÷±≈≠≤≥∑∏∫√→←↔⇒⇔]|https?:\/\//iu;

const DEDICATION_OR_BOX_RE =
  /^(?:献给|谨献给|谨以此书献给|专题框|专栏|阅读框|案例框|知识窗|延伸阅读|Box\b)/iu;

const VERSE_DOC_MIN_PARAGRAPHS = 20;

const VERSE_DOC_SHORT_RATIO = 0.8;

interface ExtractedParagraph {
  element: Element;
  parent: Node | null;
  text: string;
  textNoSup: string;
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
    const severity: TextFindingSeverity = QUOTE_PAIR_PUNCT_END_RE.test(
      prev.textNoSup,
    )
      ? "review"
      : "high";
    return {
      code: "QUOTE_UNBALANCED_PAIR",
      severity,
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

function isVerseLine(p: ExtractedParagraph): boolean {
  return (
    p.textNoSup.length <= VERSE_LINE_MAX_LEN &&
    !VERSE_TERMINAL_END_RE.test(p.textNoSup)
  );
}

function findShortNonTerminalRun(
  paragraphs: ExtractedParagraph[],
  requireNoInternalStop = false,
): Set<number> {
  const excluded = new Set<number>();
  const matches = (p: ExtractedParagraph): boolean =>
    isVerseLine(p) &&
    (!requireNoInternalStop ||
      !INTERNAL_SENTENCE_STOP_RE.test(p.textNoSup.slice(0, -1)));
  let start = 0;
  while (start < paragraphs.length) {
    if (!matches(paragraphs[start]!)) {
      start++;
      continue;
    }
    let end = start + 1;
    while (
      end < paragraphs.length &&
      areAdjacentSiblingParagraphs(paragraphs[end - 1]!, paragraphs[end]!) &&
      matches(paragraphs[end]!)
    ) {
      end++;
    }
    if (end - start >= 3) {
      for (let k = start; k < end; k++) excluded.add(k);
    }
    start = end;
  }
  return excluded;
}

function isVerseDocument(paragraphs: ExtractedParagraph[]): boolean {
  if (paragraphs.length < VERSE_DOC_MIN_PARAGRAPHS) return false;
  let shortCount = 0;
  for (const p of paragraphs) {
    if (p.textNoSup.length <= VERSE_LINE_MAX_LEN) shortCount++;
  }
  return shortCount / paragraphs.length >= VERSE_DOC_SHORT_RATIO;
}

function checkCommaTrailingBreak(
  docPath: string,
  prev: ExtractedParagraph,
  prevIdx: number,
  next: ExtractedParagraph,
  nextIdx: number,
  inVerseRun: boolean,
): TextAuditFinding | null {
  if (prev.textNoSup.length < 6) return null;
  if (!COMMA_BREAK_END_RE.test(prev.textNoSup)) return null;
  if (SALUTATION_RE.test(prev.textNoSup)) return null;
  if (OPENING_QUOTE_START_RE.test(next.text)) return null;
  if (inVerseRun) return null;
  return {
    code: "COMMA_TRAILING_BREAK",
    severity: "review",
    path: docPath,
    paragraphIndex: prevIdx,
    nextParagraphIndex: nextIdx,
    tailExcerpt: tailExcerpt(prev.text),
    nextExcerpt: headExcerpt(next.text),
    message: `Prose paragraph ends with trailing "${prev.textNoSup.slice(-1)}" before another prose paragraph`,
  };
}

function isHighConfidenceHardLineWrap(
  prev: ExtractedParagraph,
  next: ExtractedParagraph,
  inVerseDoc: boolean,
  inHardWrapVerseRun: boolean,
): boolean {
  if (inVerseDoc || inHardWrapVerseRun) return false;
  if (prev.textNoSup.length < HARD_WRAP_MIN_LEN) return false;
  if (!BARE_CJK_END_RE.test(prev.textNoSup)) return false;
  if (!next.textNoSup) return false;
  if (hasUnclosedQuote(prev.text) !== null) return false;
  if (
    isWholeBoldParagraph(prev.element) ||
    isWholeBoldParagraph(next.element)
  ) {
    return false;
  }
  if (
    FORMULA_OR_URL_RE.test(prev.textNoSup) ||
    FORMULA_OR_URL_RE.test(next.textNoSup)
  ) {
    return false;
  }
  if (DEDICATION_OR_BOX_RE.test(prev.textNoSup)) return false;
  return true;
}

function checkMidSentenceBreak(
  docPath: string,
  prev: ExtractedParagraph,
  prevIdx: number,
  next: ExtractedParagraph,
  nextIdx: number,
  inVerseDoc: boolean,
  inHardWrapVerseRun: boolean,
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
  const isHardWrap = isHighConfidenceHardLineWrap(
    prev,
    next,
    inVerseDoc,
    inHardWrapVerseRun,
  );
  return {
    code: "MID_SENTENCE_BREAK",
    severity: isHardWrap ? "high" : "review",
    path: docPath,
    paragraphIndex: prevIdx,
    nextParagraphIndex: nextIdx,
    tailExcerpt: tailExcerpt(prev.text),
    nextExcerpt: headExcerpt(next.text),
    message: isHardWrap
      ? "Prose paragraph ends mid-sentence on a bare CJK character before a sibling prose paragraph (likely hard line wrap)"
      : "Prose paragraph ends without closing punctuation before a sibling prose paragraph",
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

  const verseRun = findShortNonTerminalRun(paragraphs);
  const hardWrapVerseRun = findShortNonTerminalRun(paragraphs, true);
  const verseDoc = isVerseDocument(paragraphs);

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
      if (COMMA_BREAK_END_RE.test(prev.textNoSup)) {
        const comma = checkCommaTrailingBreak(
          docPath,
          prev,
          i,
          next,
          i + 1,
          verseRun.has(i),
        );
        if (comma) findings.push(comma);
        continue;
      }
      const mid = checkMidSentenceBreak(
        docPath,
        prev,
        i,
        next,
        i + 1,
        verseDoc,
        hardWrapVerseRun.has(i),
      );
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
  const nextText = nextNonEmptySiblingText(el, inNotesDoc);
  return (
    nextText !== null &&
    countChar(nextText, family.close) > countChar(nextText, family.open)
  );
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

    if (FOOTNOTE_COLON_END_RE.test(text)) {
      if (nextNonEmptySiblingText(el, inNotesDoc) === null) {
        findings.push({
          code: "FOOTNOTE_UNCLOSED_TAIL",
          severity: "review",
          path: docPath,
          paragraphIndex: currentIdx,
          tailExcerpt: tailExcerpt(text),
          message: `Footnote ends with trailing colon ("${text.slice(-1)}") without a continuation sibling`,
        });
      }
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
  const inspection: EpubInspection = inspectBytes(bytes, false, {
    stripBom: true,
    skipRemoteResources: true,
  });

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
