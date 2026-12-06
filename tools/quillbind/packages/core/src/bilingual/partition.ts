import type { Document as XmlDocument, Element, Node } from "@xmldom/xmldom";
import type { EpubInspection } from "../epub-types.js";
import { fail } from "../errors.js";
import { attr, elements, NS } from "../xml.js";
import type {
  TranslationMarker,
  TranslationSkipReason,
  TranslationUnit,
} from "../bilingual-model.js";
import {
  canBeInlineMarker,
  type MarkerOrdinalSupply,
} from "../bilingual-markers.js";
import {
  isBlockElement,
  isHiddenElement,
  type BookDisplayProfile,
} from "./css-display.js";

const NON_CONTENT_TAGS = new Set([
  "script",
  "style",
  "head",
  "title",
  "template",
  "svg",
  "math",
]);

const RUBY_ANNOTATION_TAGS = new Set(["rt", "rp", "rtc"]);

const RENDERED_VOID_TAGS = new Set([
  "img",
  "svg",
  "math",
  "video",
  "audio",
  "canvas",
  "object",
  "iframe",
  "embed",
  "picture",
  "hr",
  "input",
  "br",
]);

const RESTRICTED_SIBLING_TAGS = new Set([
  "figcaption",
  "caption",
  "legend",
  "summary",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

const NOTE_EPUB_TYPES = new Set([
  "footnote",
  "endnote",
  "rearnote",
  "note",
  "footnotes",
  "endnotes",
]);
const NOTE_ROLES = new Set(["doc-footnote", "doc-endnote"]);

const INVISIBLE_CHARS_RE = /[\u00ad\u200b\ufeff]/gu;
const CSS_IDENT_RE =
  /^(?:--[-A-Za-z0-9_\u0080-\uFFFF]*|-?[A-Za-z_\u0080-\uFFFF][-A-Za-z0-9_\u0080-\uFFFF]*)$/u;
const PURE_URL_RE = /^(?:https?:\/\/|mailto:|ftp:\/\/|www\.)\S+$/iu;
const NUMERAL_DECORATION_CHAR_RE = /[\s.,:;()[\]{}\-–—·•/\\#*†‡§]/u;
const NUMERAL_SPLIT_RE = /[\s.,:;()[\]{}\-–—·•/\\]+/u;

function hasNoteSemantics(el: Element): boolean {
  const epubTypes = attr(el, "epub:type").toLowerCase().split(/\s+/u);
  if (epubTypes.some((t) => NOTE_EPUB_TYPES.has(t))) return true;
  return NOTE_ROLES.has(attr(el, "role").toLowerCase().trim());
}

function isPagebreakElement(el: Element): boolean {
  const epubTypes = attr(el, "epub:type").toLowerCase().split(/\s+/u);
  if (epubTypes.some((t) => t.includes("pagebreak") || t.includes("page-list")))
    return true;
  return attr(el, "role").toLowerCase().trim() === "doc-pagebreak";
}

function isNoterefOrBacklinkElement(el: Element): boolean {
  const epubTypes = new Set(attr(el, "epub:type").toLowerCase().split(/\s+/u));
  if (epubTypes.has("noteref") || epubTypes.has("backlink")) return true;
  const role = attr(el, "role").toLowerCase().trim();
  return role === "doc-noteref" || role === "doc-backlink";
}

function countAllTextChars(node: Node): number {
  if (node.nodeType === 3 || node.nodeType === 4) {
    return (node.nodeValue ?? "").length;
  }
  if (node.nodeType !== 1) return 0;
  let total = 0;
  for (const child of Array.from(node.childNodes)) {
    total += countAllTextChars(child);
  }
  return total;
}

function normalizeUnitText(raw: string): string {
  return raw.replace(INVISIBLE_CHARS_RE, "").replace(/\s+/gu, " ").trim();
}

export function estimateTranslationTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x3000 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 1.5 + other / 3.8));
}

function stripNumeralDecoration(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && NUMERAL_DECORATION_CHAR_RE.test(text[start])) {
    start += 1;
  }
  while (end > start && NUMERAL_DECORATION_CHAR_RE.test(text[end - 1])) {
    end -= 1;
  }
  return text.slice(start, end);
}

function isAsciiNumeralOnly(text: string): boolean {
  const core = stripNumeralDecoration(text);
  if (!core) return false;
  const tokens = core.split(NUMERAL_SPLIT_RE).filter(Boolean);
  return tokens.length > 0 && tokens.every((tok) => /^\d+$/u.test(tok));
}

export function computeBlockSignature(el: Element, text: string): string {
  const tag = (el.localName ?? "div").toLowerCase();
  const classes = [
    ...new Set(
      attr(el, "class")
        .split(/\s+/u)
        .filter((c) => c && CSS_IDENT_RE.test(c)),
    ),
  ].sort((a, b) => a.localeCompare(b, "en"));
  const base = classes.length
    ? `block:${tag}.${classes.join(".")}`
    : `block:${tag}`;
  return isAsciiNumeralOnly(text) ? `${base} #num` : base;
}

function segmentSkipReason(text: string): TranslationSkipReason | null {
  const trimmed = text.trim();
  if (!trimmed) return "whitespace";
  if (PURE_URL_RE.test(trimmed)) return "link";
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return "symbol";
  return null;
}

function elementDirectSkipReason(
  el: Element,
  excludeTags: ReadonlySet<string>,
  profile: BookDisplayProfile,
  inNoteContext: boolean,
): TranslationSkipReason | null {
  const tag = (el.localName ?? "").toLowerCase();
  if (
    NON_CONTENT_TAGS.has(tag) ||
    el.namespaceURI === NS.math ||
    el.namespaceURI === "http://www.w3.org/2000/svg"
  ) {
    return "non-content";
  }
  if (RUBY_ANNOTATION_TAGS.has(tag)) return "ruby";
  if (isPagebreakElement(el)) return "pagebreak";
  if (attr(el, "translate").toLowerCase().trim() === "no")
    return "translate-no";
  if (excludeTags.has(tag)) return "excluded-tag";
  if (!inNoteContext && isHiddenElement(el, profile)) return "hidden";
  return null;
}

function isProtectedInlineAtomic(
  el: Element,
  excludeTags: ReadonlySet<string>,
  profile: BookDisplayProfile,
  inNoteContext: boolean,
): { reason: TranslationSkipReason | null; rendered: boolean } {
  const tag = (el.localName ?? "").toLowerCase();
  const reason = elementDirectSkipReason(
    el,
    excludeTags,
    profile,
    inNoteContext,
  );
  if (reason) {
    const visibleSkip =
      reason === "excluded-tag" ||
      reason === "translate-no" ||
      (reason === "non-content" && (tag === "svg" || tag === "math"));
    return { reason, rendered: visibleSkip };
  }
  if (isNoterefOrBacklinkElement(el)) {
    return { reason: "excluded-tag", rendered: true };
  }
  if (RENDERED_VOID_TAGS.has(tag)) {
    return { reason: "non-content", rendered: true };
  }
  return { reason: null, rendered: false };
}

export function childElementIndex(parent: Element, target: Element): number {
  let idx = 0;
  for (const child of Array.from(parent.childNodes)) {
    if (child.nodeType === 1) {
      if (child === target) return idx;
      idx += 1;
    }
  }
  return -1;
}

function hasNavAncestor(el: Element): boolean {
  let cur: Node | null = el.parentNode;
  while (cur?.nodeType === 1) {
    if (((cur as Element).localName ?? "").toLowerCase() === "nav") return true;
    cur = cur.parentNode;
  }
  return false;
}

export interface PartitionAccumulator {
  docPath: string;
  docIndex: number;
  profile: BookDisplayProfile;
  excludeTags: ReadonlySet<string>;
  ordinals: MarkerOrdinalSupply;
  nextUnitNumber: () => number;
  units: TranslationUnit[];
  totalChars: number;
  translatableChars: number;
  skippedChars: Record<string, number>;
}

function addSkipped(
  acc: PartitionAccumulator,
  reason: TranslationSkipReason,
  chars: number,
) {
  if (chars <= 0) return;
  acc.totalChars += chars;
  acc.skippedChars[reason] = (acc.skippedChars[reason] ?? 0) + chars;
}

interface PendingMarker {
  placeholder: string;
  tag: string;
  ownerChildPath: string;
  textChars: number;
}

interface ActiveRun {
  parts: string[];
  rawChars: number;
  markers: PendingMarker[];
}

function createRun(): ActiveRun {
  return { parts: [], rawChars: 0, markers: [] };
}

function flushRun(
  owner: Element,
  ownerPath: string,
  runIndex: number,
  run: ActiveRun,
  acc: PartitionAccumulator,
): number {
  if (run.rawChars === 0 && run.markers.length === 0) return runIndex;
  const rawCombined = run.parts.join("");
  const textWithoutPlaceholders = run.markers.reduce(
    (cur, m) => cur.replaceAll(m.placeholder, " "),
    rawCombined,
  );
  const skip = segmentSkipReason(textWithoutPlaceholders);
  if (skip) {
    addSkipped(acc, skip, run.rawChars);
    return runIndex;
  }
  const taken = new Set<string>();
  let finalText = rawCombined;
  const finalMarkers: TranslationMarker[] = [];
  for (const m of run.markers) {
    const token = acc.ordinals.allocate(m.tag, finalText, taken);
    taken.add(token);
    finalText = finalText.replace(m.placeholder, token);
    finalMarkers.push({
      token,
      tag: m.tag,
      ownerChildPath: m.ownerChildPath,
      textChars: m.textChars,
    });
  }
  const normalized = normalizeUnitText(finalText);
  if (!normalized) {
    addSkipped(acc, "whitespace", run.rawChars);
    return runIndex;
  }
  const tag = (owner.localName ?? "div").toLowerCase();
  const unitNum = acc.nextUnitNumber();
  const id = `u-${String(unitNum).padStart(4, "0")}`;
  const restricted = RESTRICTED_SIBLING_TAGS.has(tag) || hasNavAncestor(owner);
  acc.totalChars += run.rawChars;
  acc.translatableChars += run.rawChars;
  acc.units.push({
    id,
    docPath: acc.docPath,
    docIndex: acc.docIndex,
    ownerPath,
    runIndex,
    tag,
    signature: computeBlockSignature(owner, normalized),
    restrictedContentModel: restricted,
    sourceText: normalized,
    sourceChars: run.rawChars,
    markers: finalMarkers,
    estimatedTokens: estimateTranslationTokens(normalized),
  });
  return runIndex + 1;
}

interface BlockWalkState {
  owner: Element;
  ownerPath: string;
  acc: PartitionAccumulator;
  run: ActiveRun;
  runIndex: number;
  placeholderSeq: number;
}

function flushWalkRun(state: BlockWalkState): void {
  state.runIndex = flushRun(
    state.owner,
    state.ownerPath,
    state.runIndex,
    state.run,
    state.acc,
  );
  state.run = createRun();
}

function handleAtomicInline(
  el: Element,
  childRelPath: string,
  atomic: { reason: TranslationSkipReason; rendered: boolean },
  state: BlockWalkState,
): void {
  const chars = countAllTextChars(el);
  addSkipped(state.acc, atomic.reason, chars);
  if (!atomic.rendered) return;
  const renderedText = el.textContent ?? "";
  if (!canBeInlineMarker(renderedText)) {
    flushWalkRun(state);
    return;
  }
  const placeholder = `\uE000QBM_${++state.placeholderSeq}\uE001`;
  state.run.parts.push(placeholder);
  state.run.markers.push({
    placeholder,
    tag: (el.localName ?? "x").toLowerCase(),
    ownerChildPath: childRelPath,
    textChars: chars,
  });
}

function visitInlineElement(
  container: Element,
  el: Element,
  myIdx: number,
  relPrefix: string,
  noteCtx: boolean,
  state: BlockWalkState,
): void {
  const childRelPath = relPrefix ? `${relPrefix}/${myIdx}` : String(myIdx);
  const childNote = noteCtx || hasNoteSemantics(el);

  if (container === state.owner && isBlockElement(el, state.acc.profile)) {
    flushWalkRun(state);
    walkBlockElement(el, `${state.ownerPath}/${myIdx}`, childNote, state.acc);
    return;
  }

  const atomic = isProtectedInlineAtomic(
    el,
    state.acc.excludeTags,
    state.acc.profile,
    childNote,
  );
  if (atomic.reason) {
    handleAtomicInline(
      el,
      childRelPath,
      { reason: atomic.reason, rendered: atomic.rendered },
      state,
    );
    return;
  }

  if (isBlockElement(el, state.acc.profile)) {
    flushWalkRun(state);
    walkBlockElement(
      el,
      `${state.ownerPath}/${childRelPath}`,
      childNote,
      state.acc,
    );
    return;
  }

  visitInlineChildren(el, childRelPath, childNote, state);
}

function visitInlineChildren(
  container: Element,
  relPrefix: string,
  noteCtx: boolean,
  state: BlockWalkState,
): void {
  let elemIdx = 0;
  for (const child of Array.from(container.childNodes)) {
    if (child.nodeType === 3 || child.nodeType === 4) {
      const text = child.nodeValue ?? "";
      if (text.length > 0) {
        state.run.parts.push(text);
        state.run.rawChars += text.length;
      }
      continue;
    }
    if (child.nodeType !== 1) continue;
    visitInlineElement(
      container,
      child as Element,
      elemIdx++,
      relPrefix,
      noteCtx,
      state,
    );
  }
}

export function walkBlockElement(
  owner: Element,
  ownerPath: string,
  inNoteContext: boolean,
  acc: PartitionAccumulator,
): void {
  const ownerNote = inNoteContext || hasNoteSemantics(owner);
  const directSkip = elementDirectSkipReason(
    owner,
    acc.excludeTags,
    acc.profile,
    ownerNote,
  );
  if (directSkip) {
    addSkipped(acc, directSkip, countAllTextChars(owner));
    return;
  }

  const state: BlockWalkState = {
    owner,
    ownerPath,
    acc,
    run: createRun(),
    runIndex: 0,
    placeholderSeq: 0,
  };
  visitInlineChildren(owner, "", ownerNote, state);
  flushRun(owner, ownerPath, state.runIndex, state.run, acc);
}

/** Assert an EPUB can be safely partitioned and rewritten without DRM/layout corruption. */
export function assertTranslatableEpub(info: EpubInspection): void {
  if (info.unsupported.includes("encrypted-content")) {
    fail(
      "TRANSLATE_ENCRYPTED",
      "Encrypted or DRM-protected EPUB files cannot be translated",
    );
  }
  if (info.unsupported.includes("fixed-layout")) {
    fail(
      "TRANSLATE_FIXED_LAYOUT",
      "Fixed-layout (pre-paginated) EPUB files are unsupported for bilingual reflow translation",
    );
  }
  if (info.entries.has("META-INF/encryption.xml")) {
    fail(
      "TRANSLATE_FONT_OBFUSCATION",
      "Font-obfuscated EPUBs tied to the source identifier cannot derive a distinct bilingual identity safely",
    );
  }
  if (
    info.unsupported.length > 0 ||
    info.entries.has("META-INF/signatures.xml")
  ) {
    fail(
      "TRANSLATE_UNSUPPORTED",
      `Cannot translate this EPUB structure: ${info.unsupported.join(", ") || "signed-package"}`,
      info.unsupported,
    );
  }
}

export function selectTargetDocuments(
  info: EpubInspection,
  onlyDocs: string[],
  excludeDocs: string[],
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const byId = new Map(info.manifest.map((m) => [m.id, m]));
  for (const idref of info.spine) {
    const item = byId.get(idref);
    if (item && info.documents.has(item.path) && !seen.has(item.path)) {
      ordered.push(item.path);
      seen.add(item.path);
    }
  }
  for (const item of info.manifest) {
    if (
      item.properties.includes("nav") &&
      info.documents.has(item.path) &&
      !seen.has(item.path)
    ) {
      ordered.push(item.path);
      seen.add(item.path);
    }
  }
  const known = new Set(ordered);
  const validateDocList = (flag: string, list: string[]) => {
    const unknown = list.filter((p) => !known.has(p));
    if (unknown.length > 0) {
      fail(
        "TRANSLATE_DOC_FILTER_INVALID",
        `${flag} names document(s) not present in EPUB: ${unknown.join(", ")}`,
        { flag, unknown, available: ordered },
      );
    }
  };
  validateDocList("--only-docs", onlyDocs);
  validateDocList("--exclude-docs", excludeDocs);

  let selected = ordered;
  if (onlyDocs.length > 0) {
    const allow = new Set(onlyDocs);
    selected = selected.filter((p) => allow.has(p));
  }
  if (excludeDocs.length > 0) {
    const deny = new Set(excludeDocs);
    selected = selected.filter((p) => !deny.has(p));
  }
  return selected;
}

function nthChildElement(parent: Element, targetIdx: number): Element | null {
  let elemIdx = 0;
  for (const child of Array.from(parent.childNodes)) {
    if (child.nodeType !== 1) continue;
    if (elemIdx === targetIdx) return child as Element;
    elemIdx += 1;
  }
  return null;
}

function walkElementPath(
  root: Element,
  segments: readonly string[],
): Element | null {
  let cur: Element = root;
  for (const part of segments) {
    const targetIdx = Number(part);
    if (!Number.isInteger(targetIdx) || targetIdx < 0) return null;
    const found = nthChildElement(cur, targetIdx);
    if (!found) return null;
    cur = found;
  }
  return cur;
}

/** Resolve a DOM element inside a document's `<body>` from an `ownerPath` string. */
export function resolveBodyElementPath(
  doc: XmlDocument,
  ownerPath: string,
): Element | null {
  const body = elements(doc, "body", NS.xhtml)[0] ?? elements(doc, "body")[0];
  if (!body) return null;
  if (ownerPath === "body") return body;
  const parts = ownerPath.split("/");
  if (parts[0] !== "body") return null;
  return walkElementPath(body, parts.slice(1));
}

/** Resolve a relative child-element path from an owner element. */
export function resolveRelativeElementPath(
  owner: Element,
  relPath: string,
): Element | null {
  return walkElementPath(owner, relPath.split("/"));
}
