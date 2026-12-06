import type { Element, Node } from "@xmldom/xmldom";
import type { EpubInspection } from "./epub-types.js";
import type {
  PdfBlock,
  PdfDiagnostic,
  PdfInlineRun,
  PdfSpec,
} from "./pdf-model.js";
import { attr, elements, NS } from "./xml.js";

const NOTE_HEADING_RE =
  /^(?:注释|注釋|尾注|尾註|参考文献|參考文獻|附注|附註|注释与参考文献|注釋與參考文獻|notes|endnotes|references|notes\s+and\s+references)$/iu;

const CIRCLED_NUMBERS = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳";

const EXPONENT_UNITS = new Set([
  "mm",
  "cm",
  "dm",
  "km",
  "nm",
  "μm",
  "um",
  "m",
  "ft",
  "in",
  "yd",
  "mi",
  "kg",
  "mg",
  "g",
  "s",
  "h",
  "Hz",
  "Pa",
  "mol",
  "K",
  "°C",
]);

const TRAILING_UNIT_RE = /(?:^|[\s\d(\u4E00-\u9FFF])([A-Za-zμ°]{1,3})$/u;

const EXCLUDED_EPUB_TYPES = new Set([
  "footnotes",
  "footnote",
  "endnotes",
  "endnote",
  "rearnotes",
]);

function hasUnitBeforeExponent(prevText: string): boolean {
  const match = TRAILING_UNIT_RE.exec(prevText.trimEnd());
  return match !== null && EXPONENT_UNITS.has(match[1]!);
}

const SCIENTIFIC_BASE_RE = /(?:(?:^|[\s×x·*(])10|[×x·^])\s*$/iu;

const ISOLATED_MATH_VAR_RE = /(?:^|[\s(=+\-*/×·,])[a-zA-Z]$/u;

const FRACTION_AFTER_RE = /^\s*[/⁄]/u;

export interface BareSupCallout {
  element: Element;
  rawLabel: string;
  key: string;
  display: string;
  index: number;
  prevText: string;
  nextText: string;
}

export interface UnlinkedNoteDocumentFinding {
  source: string;
  count: number;
  sampleLabels: string[];
  hasLocalNoteSection: boolean;
}

export function isNoteSectionHeading(text: string): boolean {
  const normalized = text
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[:：]\s*$/u, "")
    .trim();
  return NOTE_HEADING_RE.test(normalized);
}

/** Normalize a superscript label ("1", "(1)", "（1）", "[1]", "①") to a canonical numeric key. */
export function normalizeCalloutLabel(
  raw: string,
): { key: string; display: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const plainNum = /^(\d{1,3})$/u.exec(trimmed);
  if (plainNum) {
    const n = Number(plainNum[1]);
    if (n >= 1 && n <= 999) return { key: String(n), display: trimmed };
  }
  const wrappedNum = /^(?:\((\d{1,3})\)|（(\d{1,3})）|\[(\d{1,3})\])$/u.exec(
    trimmed,
  );
  if (wrappedNum) {
    const digits = wrappedNum[1] ?? wrappedNum[2] ?? wrappedNum[3]!;
    const n = Number(digits);
    if (n >= 1 && n <= 999) return { key: String(n), display: trimmed };
  }
  if (trimmed.length === 1) {
    const idx = CIRCLED_NUMBERS.indexOf(trimmed);
    if (idx >= 0) return { key: String(idx + 1), display: trimmed };
  }
  return null;
}

/**
 * Filter out non-note superscripts (scientific notation 10^8, SI units m^2,
 * stock/bond fractions 1/8, ordinals 10th, math variables x^2, and year edition exponents).
 */
export function isFalsePositiveSupContext(
  supText: string,
  prevText: string,
  nextText: string,
): boolean {
  const trimmed = supText.trim();
  const parsed = normalizeCalloutLabel(trimmed);
  if (!parsed) return true;
  const isBareDigits = /^\d{1,3}$/u.test(trimmed);

  // Fractions like <sup>1</sup>/<sub>8</sub> or <sup>3</sup>/8
  if (FRACTION_AFTER_RE.test(nextText)) return true;

  if (!isBareDigits) return false;

  // Scientific notation 10^8, 2×10^5, etc.
  if (SCIENTIFIC_BASE_RE.test(prevText)) return true;

  // Units like m^2, km^2, cm^3
  if ((trimmed === "2" || trimmed === "3") && hasUnitBeforeExponent(prevText)) {
    return true;
  }

  // Isolated math variable base like " x^2" or "(a^3)"
  if (
    (trimmed === "2" || trimmed === "3") &&
    ISOLATED_MATH_VAR_RE.test(prevText)
  ) {
    return true;
  }

  // Preceded directly by a digit without space (e.g. "2^10", "5^2") except 4-digit years
  if (
    /\d$/u.test(prevText) &&
    !/(?:^|[^\d])(?:1[5-9]|20)\d{2}$/u.test(prevText)
  ) {
    return true;
  }

  return false;
}

/** Normalize a chapter title or Notes subheading for deterministic matching (e.g. "Chapter 1: Foo" -> "chapter 1"). */
export function normalizeChapterMatchTitle(title: string): string {
  const clean = title
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase()
    .replace(/[’‘]/gu, "'")
    .replace(/[“”]/gu, '"');
  // Extract canonical "chapter N", "prologue", "epilogue", "introduction" prefixes when present.
  const chMatch = /^(chapter\s+\d+)\b/iu.exec(clean);
  if (chMatch) return chMatch[1]!.replace(/\s+/gu, " ");
  const zhChMatch = /^(第\s*[0-9一二三四五六七八九十百]+\s*[章回节])/u.exec(
    clean,
  );
  if (zhChMatch) return zhChMatch[1]!.replace(/\s+/gu, "");
  for (const label of [
    "prologue",
    "epilogue",
    "introduction",
    "preface",
    "afterword",
    "conclusion",
    "导论",
    "序言",
    "前言",
    "引言",
    "结语",
    "后记",
  ]) {
    if (
      clean === label ||
      clean.startsWith(`${label}:`) ||
      clean.startsWith(`${label} `) ||
      clean.startsWith(`${label}(`) ||
      clean.startsWith(`${label}（`) ||
      clean.startsWith(`${label}—`) ||
      clean.startsWith(`${label}–`)
    ) {
      return label;
    }
  }
  const sepIdx = clean.search(/[:：—–(（]/u);
  const prefix = sepIdx >= 0 ? clean.slice(0, sepIdx).trim() : clean;
  return prefix || clean;
}

function hasExcludedAncestor(el: Element): boolean {
  let cur: Node | null = el.parentNode;
  while (cur?.nodeType === 1) {
    const parent = cur as Element;
    const tag = parent.localName ?? parent.nodeName;
    if (
      tag === "a" ||
      tag === "code" ||
      tag === "pre" ||
      tag === "math" ||
      tag === "aside"
    ) {
      return true;
    }
    const classes = attr(parent, "class").split(/\s+/u);
    const hasExcludedEpubType = attr(parent, "epub:type")
      .split(/\s+/u)
      .some((t) => EXCLUDED_EPUB_TYPES.has(t));
    if (classes.includes("footnotes") || hasExcludedEpubType) {
      return true;
    }
    cur = parent.parentNode;
  }
  return false;
}

function siblingContextText(el: Element, direction: "prev" | "next"): string {
  let text = "";
  let cur: Node | null =
    direction === "prev" ? el.previousSibling : el.nextSibling;
  while (cur && text.length < 32) {
    const chunk = cur.textContent ?? "";
    text = direction === "prev" ? chunk + text : text + chunk;
    cur = direction === "prev" ? cur.previousSibling : cur.nextSibling;
  }
  return direction === "prev" ? text.slice(-32) : text.slice(0, 32);
}

/** Find the first non-footnotes heading in a document that starts a note section. */
export function findChapterEndNoteHeading(
  doc: import("@xmldom/xmldom").Document,
): Element | null {
  for (const tag of ["h2", "h3", "h4", "h5", "h6"]) {
    for (const h of elements(doc, tag, NS.xhtml)) {
      if (hasExcludedAncestor(h)) continue;
      if (isNoteSectionHeading(h.textContent ?? "")) return h;
    }
  }
  return null;
}

export function isDedicatedNoteDocument(
  doc: import("@xmldom/xmldom").Document,
): boolean {
  const h1 = elements(doc, "h1", NS.xhtml)[0];
  return Boolean(h1 && isNoteSectionHeading(h1.textContent ?? ""));
}

/** Collect all valid unlinked superscript callouts in a document (stopping before any chapter-end note heading). */
export function collectBareSupCalloutsInDoc(
  doc: import("@xmldom/xmldom").Document,
): BareSupCallout[] {
  const body = elements(doc, "body", NS.xhtml)[0] ?? doc.documentElement;
  if (!body) return [];
  const stopHeading = findChapterEndNoteHeading(doc);
  const out: BareSupCallout[] = [];
  let stopped = false;

  const walk = (node: Node) => {
    if (stopped) return;
    if (node === stopHeading) {
      stopped = true;
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.localName ?? el.nodeName;
    if (
      tag === "section" &&
      (attr(el, "class").split(/\s+/u).includes("footnotes") ||
        attr(el, "epub:type").split(/\s+/u).includes("footnotes"))
    ) {
      return;
    }
    if (tag === "sup" && !hasExcludedAncestor(el)) {
      const rawLabel = (el.textContent ?? "").trim();
      const prevText = siblingContextText(el, "prev");
      const nextText = siblingContextText(el, "next");
      if (!isFalsePositiveSupContext(rawLabel, prevText, nextText)) {
        const parsed = normalizeCalloutLabel(rawLabel);
        if (parsed) {
          out.push({
            element: el,
            rawLabel,
            key: parsed.key,
            display: parsed.display,
            index: out.length,
            prevText,
            nextText,
          });
        }
      }
      return;
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
      if (stopped) return;
    }
  };
  walk(body);
  return out;
}

/**
 * Deterministically detect unlinked note callouts in an EPUB whenever a Notes/Endnotes/References/注释/参考文献
 * section exists (either chapter-end or back-of-book), filtering out scientific exponents, units, fractions, and ordinals.
 */
export function detectUnlinkedNoteCalloutsInEpub(
  info: EpubInspection,
): UnlinkedNoteDocumentFinding[] {
  const spineDocs = info.spine
    .map((id) => info.manifest.find((m) => m.id === id)?.path)
    .filter((p): p is string => Boolean(p && info.documents.has(p)));

  let hasBookNoteSection = false;
  for (const docPath of spineDocs) {
    const doc = info.documents.get(docPath)!;
    if (isDedicatedNoteDocument(doc) || findChapterEndNoteHeading(doc)) {
      hasBookNoteSection = true;
      break;
    }
  }
  if (!hasBookNoteSection) return [];

  const findings: UnlinkedNoteDocumentFinding[] = [];
  for (const docPath of spineDocs) {
    const doc = info.documents.get(docPath)!;
    if (isDedicatedNoteDocument(doc)) continue;
    const localNoteHeading = findChapterEndNoteHeading(doc);
    const callouts = collectBareSupCalloutsInDoc(doc);
    const minThreshold = localNoteHeading ? 1 : 2;
    if (callouts.length >= minThreshold) {
      findings.push({
        source: docPath,
        count: callouts.length,
        sampleLabels: callouts.slice(0, 6).map((c) => c.display),
        hasLocalNoteSection: Boolean(localNoteHeading),
      });
    }
  }
  return findings;
}

function runTextAt(runs: readonly PdfInlineRun[], index: number): string {
  const run = index >= 0 && index < runs.length ? runs[index] : undefined;
  return run?.kind === "text" ? run.text : "";
}

function extractSupLabel(
  run: PdfInlineRun,
  runs: readonly PdfInlineRun[],
  index: number,
): string | null {
  if (run.kind !== "text" || !run.sup) return null;
  const prevText = runTextAt(runs, index - 1);
  const nextText = runTextAt(runs, index + 1);
  if (isFalsePositiveSupContext(run.text, prevText, nextText)) return null;
  return normalizeCalloutLabel(run.text)?.display ?? null;
}

function collectBareSupInRuns(
  runs: readonly PdfInlineRun[] | undefined,
): string[] {
  if (!runs) return [];
  const out: string[] = [];
  for (const [i, run] of runs.entries()) {
    const label = extractSupLabel(run, runs, i);
    if (label) out.push(label);
  }
  return out;
}

function collectBareSupInBlock(block: PdfBlock): string[] {
  if (block.kind === "paragraph" || block.kind === "heading") {
    return collectBareSupInRuns(block.inlines);
  }
  if (block.kind === "list") {
    return block.items.flatMap((it) =>
      typeof it === "string" ? [] : collectBareSupInRuns(it.inlines),
    );
  }
  if (block.kind === "table") {
    return [
      ...(block.head ?? []),
      ...block.body,
      ...(block.foot ?? []),
    ].flatMap((row) =>
      row.flatMap((cell) => collectBareSupInRuns(cell.inlines)),
    );
  }
  return [];
}

function scanPageForNoteHeading(page: PdfSpec["pages"][number]): {
  hasNoteHeading: boolean;
  isBookLevel: boolean;
} {
  let hasNoteHeading = false;
  let isBookLevel = false;
  for (const b of page.blocks) {
    if (b.kind === "heading" && isNoteSectionHeading(b.text)) {
      hasNoteHeading = true;
      if (b.level === 1) isBookLevel = true;
    }
  }
  return { hasNoteHeading, isBookLevel };
}

function findSpecNoteHeadings(pages: PdfSpec["pages"]): {
  hasAnyNoteHeading: boolean;
  firstBookNotesPage?: number;
} {
  let hasAnyNoteHeading = false;
  let firstBookNotesPage: number | undefined;
  for (const p of pages) {
    const found = scanPageForNoteHeading(p);
    if (found.hasNoteHeading) hasAnyNoteHeading = true;
    if (found.isBookLevel && firstBookNotesPage === undefined) {
      firstBookNotesPage = p.page;
    }
  }
  return { hasAnyNoteHeading, firstBookNotesPage };
}

function collectPageBareSupsBeforeNoteHeading(
  blocks: readonly PdfBlock[],
): string[] {
  const labels: string[] = [];
  for (const b of blocks) {
    if (b.kind === "heading" && isNoteSectionHeading(b.text)) break;
    labels.push(...collectBareSupInBlock(b));
  }
  return labels;
}

/** Detect unlinked `:sup[N]` note callouts in a PdfSpec when a Notes/References/注释 heading exists. */
export function detectUnlinkedNoteCalloutsInSpec(
  spec: PdfSpec,
): PdfDiagnostic[] {
  const { hasAnyNoteHeading, firstBookNotesPage } = findSpecNoteHeadings(
    spec.pages,
  );
  if (!hasAnyNoteHeading) return [];

  const diagnostics: PdfDiagnostic[] = [];
  for (const p of spec.pages) {
    if (firstBookNotesPage !== undefined && p.page >= firstBookNotesPage) {
      continue;
    }
    const labels = collectPageBareSupsBeforeNoteHeading(p.blocks);
    if (labels.length > 0) {
      diagnostics.push({
        code: "UNLINKED_NOTE_CALLOUT",
        severity: "warning",
        page: p.page,
        message: `Page ${p.page} has ${labels.length} unlinked superscript note callout(s) (${labels.slice(0, 5).join(", ")}) alongside a Notes/References section; convert to [^en:...] endnotes or link with epub link-notes`,
      });
    }
  }
  return diagnostics;
}
