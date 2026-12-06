import type { Document, Element, Node } from "@xmldom/xmldom";
import { z } from "zod";
import type { EpubInspection } from "./epub-types.js";
import { fail } from "./errors.js";
import {
  collectBareSupCalloutsInDoc,
  findChapterEndNoteHeading,
  isDedicatedNoteDocument,
  normalizeChapterMatchTitle,
  type BareSupCallout,
} from "./unlinked-notes.js";
import { attr, elements, NS } from "./xml.js";

const CIRCLED_NUMBERS = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳";

export const epubLinkNotePairSchema = z.strictObject({
  sourceDoc: z.string().min(1),
  calloutIndex: z.number().int().nonnegative().optional(),
  calloutLabel: z.string().min(1).optional(),
  calloutContext: z.string().min(1).optional(),
  calloutOccurrence: z.number().int().min(1).optional(),
  targetDoc: z.string().min(1),
  targetParagraphIndex: z.number().int().nonnegative().optional(),
  targetTextPrefix: z.string().min(1).optional(),
  targetEndParagraphIndex: z.number().int().nonnegative().optional(),
  targetEndTextPrefix: z.string().min(1).optional(),
});
export type EpubLinkNotePair = z.infer<typeof epubLinkNotePairSchema>;

export const epubLinkNotesPlanSchema = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.enum(["replace", "merge"]).optional(),
  pairs: z.array(epubLinkNotePairSchema).min(1),
});
export type EpubLinkNotesPlan = z.infer<typeof epubLinkNotesPlanSchema>;

export interface NoteDefinitionGroup {
  key: string;
  paragraphs: Element[];
}

export interface ResolvedBinding {
  sourceDoc: string;
  sourceSup: Element;
  displayLabel: string;
  key: string;
  targetDoc: string;
  targetParagraphs: Element[];
  strategy:
    "chapter-end" | "book-end-grouped" | "book-end-global" | "explicit-plan";
}

export interface UnmatchedCalloutReport {
  sourceDoc: string;
  label: string;
  key: string;
  reason: string;
}

export interface LinkNotesPlanSummary {
  bindings: ResolvedBinding[];
  unmatchedCallouts: UnmatchedCalloutReport[];
  byStrategy: Record<string, number>;
}

function normSpace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function validNoteNumber(raw: string | undefined): string | null {
  if (!raw) return null;
  const n = Number(raw);
  return n >= 1 && n <= 999 ? String(n) : null;
}

function parseNoteParagraphKey(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const wrapped =
    /^(?:\((\d{1,3})\)|（(\d{1,3})）|\[(\d{1,3})\])(?:\s+|$|[^\d])/u.exec(
      trimmed,
    );
  const wrappedKey = validNoteNumber(
    wrapped?.[1] ?? wrapped?.[2] ?? wrapped?.[3],
  );
  if (wrappedKey) return wrappedKey;
  const dottedKey = validNoteNumber(/^(\d{1,3})\.\s+\S/u.exec(trimmed)?.[1]);
  if (dottedKey) return dottedKey;
  const spacedKey = validNoteNumber(
    /^(\d{1,3})\s+(?=[^\d\s])/u.exec(trimmed)?.[1],
  );
  if (spacedKey) return spacedKey;
  const circled = /^([①-⑳])/u.exec(trimmed)?.[1];
  const idx = circled ? CIRCLED_NUMBERS.indexOf(circled) : -1;
  return idx >= 0 ? String(idx + 1) : null;
}

function headingLevel(el: Element): number {
  const match = /^h([1-6])$/iu.exec(el.localName ?? el.nodeName);
  return match ? Number(match[1]) : 0;
}

function isFootnotesSection(el: Element): boolean {
  const tag = (el.localName ?? el.nodeName).toLowerCase();
  return (
    tag === "section" &&
    (attr(el, "class").split(/\s+/u).includes("footnotes") ||
      attr(el, "epub:type").split(/\s+/u).includes("footnotes"))
  );
}

function shouldStopNoteSection(el: Element, stopLevel: number): boolean {
  const lvl = headingLevel(el);
  return (lvl > 0 && lvl <= stopLevel) || isFootnotesSection(el);
}

function appendNoteParagraph(
  el: Element,
  defs: Map<string, NoteDefinitionGroup>,
  current: NoteDefinitionGroup | null,
): NoteDefinitionGroup | null {
  const text = (el.textContent ?? "").trim();
  if (!text) return current;
  const key = parseNoteParagraphKey(text);
  if (key && !defs.has(key)) {
    const group: NoteDefinitionGroup = { key, paragraphs: [el] };
    defs.set(key, group);
    return group;
  }
  current?.paragraphs.push(el);
  return current;
}

/** Collect numbered note definition paragraph groups following a heading up to the next peer/higher heading. */
function collectNoteDefinitionsAfterHeading(
  startHeading: Element,
  stopLevel: number,
): Map<string, NoteDefinitionGroup> {
  const defs = new Map<string, NoteDefinitionGroup>();
  let current: NoteDefinitionGroup | null = null;
  for (let cur = startHeading.nextSibling; cur; cur = cur.nextSibling) {
    if (cur.nodeType !== 1) continue;
    const el = cur as Element;
    if (shouldStopNoteSection(el, stopLevel)) break;
    if ((el.localName ?? el.nodeName).toLowerCase() === "p") {
      current = appendNoteParagraph(el, defs, current);
    }
  }
  return defs;
}

function findAllUnlinkedSups(doc: Document): Element[] {
  const out: Element[] = [];
  for (const sup of elements(doc, "sup", NS.xhtml)) {
    let linked = false;
    let cur: Node | null = sup.parentNode;
    while (cur?.nodeType === 1) {
      const p = cur as Element;
      const tag = (p.localName ?? p.nodeName).toLowerCase();
      if (tag === "a" || tag === "aside") {
        linked = true;
        break;
      }
      cur = p.parentNode;
    }
    if (!linked) out.push(sup);
  }
  return out;
}

function resolveCalloutByIndex(
  pair: EpubLinkNotePair,
  index: number,
  sups: readonly Element[],
): Element {
  const calloutIndex = pair.calloutIndex!;
  const chosenSup = sups[calloutIndex];
  if (!chosenSup) {
    fail(
      "LINK_NOTES_PLAN_INVALID",
      `Plan pair[${index}] calloutIndex ${calloutIndex} out of range (0..${Math.max(0, sups.length - 1)}) in ${pair.sourceDoc}`,
    );
  }
  const actualLabel = (chosenSup.textContent ?? "").trim();
  if (pair.calloutLabel && actualLabel !== pair.calloutLabel.trim()) {
    fail(
      "LINK_NOTES_PLAN_INVALID",
      `Plan pair[${index}] calloutIndex ${calloutIndex} has label "${actualLabel}", expected "${pair.calloutLabel}"`,
    );
  }
  return chosenSup;
}

function matchesLabelAndContext(
  sup: Element,
  expectedLabel: string,
  expectedContext: string | undefined,
  usedSups: ReadonlySet<Element>,
): boolean {
  if (usedSups.has(sup)) return false;
  if ((sup.textContent ?? "").trim() !== expectedLabel) return false;
  if (!expectedContext) return true;
  const parentText = normSpace(sup.parentNode?.textContent ?? "");
  return parentText.includes(expectedContext);
}

function resolveCalloutByLabel(
  pair: EpubLinkNotePair,
  index: number,
  sups: readonly Element[],
  usedSups: ReadonlySet<Element>,
): Element {
  const expectedLabel = pair.calloutLabel!.trim();
  const expectedContext = pair.calloutContext
    ? normSpace(pair.calloutContext)
    : undefined;
  const matches = sups.filter((sup) =>
    matchesLabelAndContext(sup, expectedLabel, expectedContext, usedSups),
  );
  const occ = (pair.calloutOccurrence ?? 1) - 1;
  const chosenSup = matches[occ];
  if (!chosenSup) {
    fail(
      "LINK_NOTES_PLAN_INVALID",
      `Plan pair[${index}] could not match callout "${pair.calloutLabel}" (context="${pair.calloutContext ?? ""}", occurrence=${pair.calloutOccurrence ?? 1}) in ${pair.sourceDoc}`,
    );
  }
  return chosenSup;
}

function resolvePlanCallout(
  pair: EpubLinkNotePair,
  index: number,
  srcDoc: Document,
  usedSups: ReadonlySet<Element>,
): Element {
  const sups = findAllUnlinkedSups(srcDoc);
  let chosenSup: Element;
  if (pair.calloutIndex !== undefined) {
    chosenSup = resolveCalloutByIndex(pair, index, sups);
  } else if (pair.calloutLabel) {
    chosenSup = resolveCalloutByLabel(pair, index, sups, usedSups);
  } else {
    fail(
      "LINK_NOTES_PLAN_INVALID",
      `Plan pair[${index}] must specify either calloutIndex or calloutLabel`,
    );
  }
  if (usedSups.has(chosenSup)) {
    fail(
      "LINK_NOTES_PLAN_INVALID",
      `Plan pair[${index}] references an already-bound callout in ${pair.sourceDoc}`,
    );
  }
  return chosenSup;
}

function findTargetStartIndex(
  pair: EpubLinkNotePair,
  allPs: readonly Element[],
): number {
  if (pair.targetParagraphIndex !== undefined) {
    return pair.targetParagraphIndex;
  }
  if (!pair.targetTextPrefix) return -1;
  const needle = normSpace(pair.targetTextPrefix);
  const prefixMatch = allPs.findIndex((p) =>
    normSpace(p.textContent ?? "").startsWith(needle),
  );
  if (prefixMatch >= 0) return prefixMatch;
  return allPs.findIndex((p) =>
    normSpace(p.textContent ?? "").includes(needle),
  );
}

function findTargetEndIndex(
  pair: EpubLinkNotePair,
  allPs: readonly Element[],
  startIdx: number,
): number {
  if (pair.targetEndParagraphIndex !== undefined) {
    return pair.targetEndParagraphIndex;
  }
  if (!pair.targetEndTextPrefix) return startIdx;
  const endNeedle = normSpace(pair.targetEndTextPrefix);
  const foundEnd = allPs.findIndex(
    (p, idx) =>
      idx >= startIdx && normSpace(p.textContent ?? "").includes(endNeedle),
  );
  return foundEnd >= startIdx ? foundEnd : startIdx;
}

function resolvePlanTargetSpan(
  pair: EpubLinkNotePair,
  index: number,
  tgtDoc: Document,
): Element[] {
  const allPs = elements(tgtDoc, "p", NS.xhtml);
  const startIdx = findTargetStartIndex(pair, allPs);
  if (startIdx < 0 || startIdx >= allPs.length) {
    fail(
      "LINK_NOTES_PLAN_INVALID",
      `Plan pair[${index}] could not resolve target paragraph in ${pair.targetDoc}`,
    );
  }
  const endIdx = findTargetEndIndex(pair, allPs, startIdx);
  if (endIdx < startIdx || endIdx >= allPs.length) {
    fail(
      "LINK_NOTES_PLAN_INVALID",
      `Plan pair[${index}] invalid target paragraph span ${startIdx}..${endIdx} in ${pair.targetDoc}`,
    );
  }
  return allPs.slice(startIdx, endIdx + 1);
}

function resolveExplicitPair(
  info: EpubInspection,
  pair: EpubLinkNotePair,
  index: number,
  usedSups: Set<Element>,
): ResolvedBinding {
  const srcDoc = info.documents.get(pair.sourceDoc);
  if (!srcDoc) {
    fail(
      "LINK_NOTES_PLAN_INVALID",
      `Plan pair[${index}] sourceDoc not found: ${pair.sourceDoc}`,
    );
  }
  const tgtDoc = info.documents.get(pair.targetDoc);
  if (!tgtDoc) {
    fail(
      "LINK_NOTES_PLAN_INVALID",
      `Plan pair[${index}] targetDoc not found: ${pair.targetDoc}`,
    );
  }
  const chosenSup = resolvePlanCallout(pair, index, srcDoc, usedSups);
  usedSups.add(chosenSup);
  const targetParagraphs = resolvePlanTargetSpan(pair, index, tgtDoc);
  const displayLabel =
    (chosenSup.textContent ?? "").trim() || String(index + 1);
  const keySlug =
    displayLabel.replaceAll(/[^A-Za-z0-9]+/gu, "").slice(0, 12) ||
    `plan-${index + 1}`;
  return {
    sourceDoc: pair.sourceDoc,
    sourceSup: chosenSup,
    displayLabel,
    key: keySlug,
    targetDoc: pair.targetDoc,
    targetParagraphs,
    strategy: "explicit-plan",
  };
}

function resolveExplicitPlanBindings(
  info: EpubInspection,
  plan: EpubLinkNotesPlan,
): ResolvedBinding[] {
  const usedSups = new Set<Element>();
  return plan.pairs.map((pair, i) =>
    resolveExplicitPair(info, pair, i, usedSups),
  );
}

interface PlanBuildState {
  bindings: ResolvedBinding[];
  unmatchedCallouts: UnmatchedCalloutReport[];
  usedSups: Set<Element>;
  handledBodyDocs: Set<string>;
}

interface BindCalloutsRequest {
  sourceDoc: string;
  targetDoc: string;
  callouts: readonly BareSupCallout[];
  defs: ReadonlyMap<string, NoteDefinitionGroup>;
  strategy: Exclude<ResolvedBinding["strategy"], "explicit-plan">;
  unmatchedReason: (key: string) => string;
}

function bindCalloutsFromDefs(
  req: BindCalloutsRequest,
  state: PlanBuildState,
): void {
  for (const c of req.callouts) {
    const def = req.defs.get(c.key);
    if (def) {
      state.bindings.push({
        sourceDoc: req.sourceDoc,
        sourceSup: c.element,
        displayLabel: c.display,
        key: c.key,
        targetDoc: req.targetDoc,
        targetParagraphs: def.paragraphs,
        strategy: req.strategy,
      });
      state.usedSups.add(c.element);
    } else {
      state.unmatchedCallouts.push({
        sourceDoc: req.sourceDoc,
        label: c.display,
        key: c.key,
        reason: req.unmatchedReason(c.key),
      });
    }
  }
}

function collectUnusedCallouts(
  doc: Document,
  usedSups: ReadonlySet<Element>,
): BareSupCallout[] {
  return collectBareSupCalloutsInDoc(doc).filter(
    (c) => !usedSups.has(c.element),
  );
}

function collectChapterEndBindings(
  info: EpubInspection,
  spineDocs: readonly string[],
  state: PlanBuildState,
): string[] {
  const dedicatedNoteDocs: string[] = [];
  for (const docPath of spineDocs) {
    const doc = info.documents.get(docPath)!;
    if (isDedicatedNoteDocument(doc)) {
      dedicatedNoteDocs.push(docPath);
      continue;
    }
    const localHeading = findChapterEndNoteHeading(doc);
    if (!localHeading) continue;

    const defs = collectNoteDefinitionsAfterHeading(
      localHeading,
      headingLevel(localHeading),
    );
    if (defs.size === 0) continue;

    state.handledBodyDocs.add(docPath);
    const callouts = collectUnusedCallouts(doc, state.usedSups);
    bindCalloutsFromDefs(
      {
        sourceDoc: docPath,
        targetDoc: docPath,
        callouts,
        defs,
        strategy: "chapter-end",
        unmatchedReason: (key) =>
          `No matching note definition "${key}" in chapter-end note section`,
      },
      state,
    );
  }
  return dedicatedNoteDocs;
}

function buildGroupedNoteMap(
  subHeadings: readonly Element[],
): Map<
  string,
  { headingText: string; defs: Map<string, NoteDefinitionGroup> }
> {
  const groupByKey = new Map<
    string,
    { headingText: string; defs: Map<string, NoteDefinitionGroup> }
  >();
  for (const h2 of subHeadings) {
    const headingText = normSpace(h2.textContent ?? "");
    const normKey = normalizeChapterMatchTitle(headingText);
    const defs = collectNoteDefinitionsAfterHeading(h2, 2);
    if (defs.size > 0 && !groupByKey.has(normKey)) {
      groupByKey.set(normKey, { headingText, defs });
    }
  }
  return groupByKey;
}

function collectGroupedBookEndBindings(
  info: EpubInspection,
  notesDocPath: string,
  subHeadings: readonly Element[],
  remainingBodyDocs: readonly string[],
  state: PlanBuildState,
): void {
  const groupByKey = buildGroupedNoteMap(subHeadings);
  for (const bodyPath of remainingBodyDocs) {
    const bodyDoc = info.documents.get(bodyPath)!;
    const callouts = collectUnusedCallouts(bodyDoc, state.usedSups);
    if (callouts.length === 0) continue;

    const h1Text = normSpace(
      elements(bodyDoc, "h1", NS.xhtml)[0]?.textContent ?? "",
    );
    const matchedGroup = groupByKey.get(normalizeChapterMatchTitle(h1Text));
    if (!matchedGroup) continue;

    state.handledBodyDocs.add(bodyPath);
    bindCalloutsFromDefs(
      {
        sourceDoc: bodyPath,
        targetDoc: notesDocPath,
        callouts,
        defs: matchedGroup.defs,
        strategy: "book-end-grouped",
        unmatchedReason: (key) =>
          `No matching note "${key}" under "${matchedGroup.headingText}" in ${notesDocPath}`,
      },
      state,
    );
  }
}

function collectGlobalBookEndBindings(
  info: EpubInspection,
  notesDocPath: string,
  notesDoc: Document,
  remainingBodyDocs: readonly string[],
  state: PlanBuildState,
): void {
  const h1 = elements(notesDoc, "h1", NS.xhtml)[0];
  if (!h1) return;
  const globalDefs = collectNoteDefinitionsAfterHeading(h1, 1);
  if (globalDefs.size === 0) return;

  for (const bodyPath of remainingBodyDocs) {
    const bodyDoc = info.documents.get(bodyPath)!;
    const callouts = collectUnusedCallouts(bodyDoc, state.usedSups);
    if (callouts.length === 0) continue;

    const hasMatch = callouts.some((c) => globalDefs.has(c.key));
    if (!hasMatch) continue;

    state.handledBodyDocs.add(bodyPath);
    bindCalloutsFromDefs(
      {
        sourceDoc: bodyPath,
        targetDoc: notesDocPath,
        callouts,
        defs: globalDefs,
        strategy: "book-end-global",
        unmatchedReason: (key) =>
          `No matching global note "${key}" in ${notesDocPath}`,
      },
      state,
    );
  }
}

function collectDedicatedNoteDocBindings(
  info: EpubInspection,
  spineDocs: readonly string[],
  dedicatedNoteDocs: readonly string[],
  state: PlanBuildState,
): void {
  const dedicatedSet = new Set(dedicatedNoteDocs);
  for (const notesDocPath of dedicatedNoteDocs) {
    const notesDoc = info.documents.get(notesDocPath)!;
    const subHeadings = elements(notesDoc, "h2", NS.xhtml).filter((h) =>
      Boolean(normSpace(h.textContent ?? "")),
    );
    const remainingBodyDocs = spineDocs.filter(
      (p) => !state.handledBodyDocs.has(p) && !dedicatedSet.has(p),
    );
    if (subHeadings.length >= 2) {
      collectGroupedBookEndBindings(
        info,
        notesDocPath,
        subHeadings,
        remainingBodyDocs,
        state,
      );
    } else {
      collectGlobalBookEndBindings(
        info,
        notesDocPath,
        notesDoc,
        remainingBodyDocs,
        state,
      );
    }
  }
}

function reportUnmatchedLeftovers(
  info: EpubInspection,
  spineDocs: readonly string[],
  dedicatedNoteDocs: readonly string[],
  state: PlanBuildState,
): void {
  if (state.handledBodyDocs.size === 0 && dedicatedNoteDocs.length === 0) {
    return;
  }
  const dedicatedSet = new Set(dedicatedNoteDocs);
  for (const bodyPath of spineDocs) {
    if (state.handledBodyDocs.has(bodyPath) || dedicatedSet.has(bodyPath)) {
      continue;
    }
    const bodyDoc = info.documents.get(bodyPath)!;
    const leftovers = collectUnusedCallouts(bodyDoc, state.usedSups);
    if (leftovers.length < 2) continue;
    for (const c of leftovers) {
      state.unmatchedCallouts.push({
        sourceDoc: bodyPath,
        label: c.display,
        key: c.key,
        reason: "Chapter has no local or matched book-end note section",
      });
    }
  }
}

function summarizeByStrategy(
  bindings: readonly ResolvedBinding[],
): Record<string, number> {
  const byStrategy: Record<string, number> = {};
  for (const b of bindings) {
    byStrategy[b.strategy] = (byStrategy[b.strategy] ?? 0) + 1;
  }
  return byStrategy;
}

/** Auto-detect chapter-end, book-end per-chapter grouped, and book-end global sequential note links. */
export function buildNoteLinkPlan(
  info: EpubInspection,
  explicitPlan?: EpubLinkNotesPlan,
): LinkNotesPlanSummary {
  const state: PlanBuildState = {
    bindings: [],
    unmatchedCallouts: [],
    usedSups: new Set<Element>(),
    handledBodyDocs: new Set<string>(),
  };

  if (explicitPlan) {
    for (const b of resolveExplicitPlanBindings(info, explicitPlan)) {
      state.bindings.push(b);
      state.usedSups.add(b.sourceSup);
    }
    if ((explicitPlan.mode ?? "replace") === "replace") {
      return {
        bindings: state.bindings,
        unmatchedCallouts: state.unmatchedCallouts,
        byStrategy: { "explicit-plan": state.bindings.length },
      };
    }
  }

  const spineDocs = info.spine
    .map((id) => info.manifest.find((m) => m.id === id)?.path)
    .filter((p): p is string => Boolean(p && info.documents.has(p)));

  const dedicatedNoteDocs = collectChapterEndBindings(info, spineDocs, state);
  collectDedicatedNoteDocBindings(info, spineDocs, dedicatedNoteDocs, state);
  reportUnmatchedLeftovers(info, spineDocs, dedicatedNoteDocs, state);

  return {
    bindings: state.bindings,
    unmatchedCallouts: state.unmatchedCallouts,
    byStrategy: summarizeByStrategy(state.bindings),
  };
}
