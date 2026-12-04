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

function parseNoteParagraphKey(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const wrapped =
    /^(?:\((\d{1,3})\)|（(\d{1,3})）|\[(\d{1,3})\])(?:\s+|$|[^\d])/u.exec(
      trimmed,
    );
  if (wrapped) {
    const digits = wrapped[1] ?? wrapped[2] ?? wrapped[3]!;
    const n = Number(digits);
    if (n >= 1 && n <= 999) return String(n);
  }
  const dotted = /^(\d{1,3})\.\s+\S/u.exec(trimmed);
  if (dotted) {
    const n = Number(dotted[1]);
    if (n >= 1 && n <= 999) return String(n);
  }
  const spaced = /^(\d{1,3})\s+(?=[^\d\s])/u.exec(trimmed);
  if (spaced) {
    const n = Number(spaced[1]);
    if (n >= 1 && n <= 999) return String(n);
  }
  const circled = /^([①-⑳])/u.exec(trimmed);
  if (circled) {
    const idx = CIRCLED_NUMBERS.indexOf(circled[1]!);
    if (idx >= 0) return String(idx + 1);
  }
  return null;
}

function headingLevel(el: Element): number {
  const match = /^h([1-6])$/iu.exec(el.localName ?? el.nodeName);
  return match ? Number(match[1]) : 0;
}

/** Collect numbered note definition paragraph groups following a heading up to the next peer/higher heading. */
function collectNoteDefinitionsAfterHeading(
  startHeading: Element,
  stopLevel: number,
): Map<string, NoteDefinitionGroup> {
  const defs = new Map<string, NoteDefinitionGroup>();
  let current: NoteDefinitionGroup | null = null;
  let cur: Node | null = startHeading.nextSibling;

  while (cur) {
    if (cur.nodeType === 1) {
      const el = cur as Element;
      const tag = (el.localName ?? el.nodeName).toLowerCase();
      const lvl = headingLevel(el);
      if (lvl > 0 && lvl <= stopLevel) break;
      if (
        tag === "section" &&
        (attr(el, "class").split(/\s+/u).includes("footnotes") ||
          attr(el, "epub:type").split(/\s+/u).includes("footnotes"))
      ) {
        break;
      }
      if (tag === "p") {
        const text = (el.textContent ?? "").trim();
        if (text) {
          const key = parseNoteParagraphKey(text);
          if (key && !defs.has(key)) {
            current = { key, paragraphs: [el] };
            defs.set(key, current);
          } else if (current) {
            current.paragraphs.push(el);
          }
        }
      }
    }
    cur = cur.nextSibling;
  }
  return defs;
}

function findAllUnlinkedSups(doc: Document): Element[] {
  const out: Element[] = [];
  for (const sup of elements(doc, "sup", NS.xhtml)) {
    let linked = false;
    let cur: Node | null = sup.parentNode;
    while (cur && cur.nodeType === 1) {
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

function resolveExplicitPlanBindings(
  info: EpubInspection,
  plan: EpubLinkNotesPlan,
): ResolvedBinding[] {
  const bindings: ResolvedBinding[] = [];
  const usedSups = new Set<Element>();

  for (let i = 0; i < plan.pairs.length; i++) {
    const pair = plan.pairs[i]!;
    const srcDoc = info.documents.get(pair.sourceDoc);
    if (!srcDoc) {
      fail(
        "LINK_NOTES_PLAN_INVALID",
        `Plan pair[${i}] sourceDoc not found: ${pair.sourceDoc}`,
      );
    }
    const tgtDoc = info.documents.get(pair.targetDoc);
    if (!tgtDoc) {
      fail(
        "LINK_NOTES_PLAN_INVALID",
        `Plan pair[${i}] targetDoc not found: ${pair.targetDoc}`,
      );
    }

    const sups = findAllUnlinkedSups(srcDoc);
    let chosenSup: Element | undefined;
    if (pair.calloutIndex !== undefined) {
      chosenSup = sups[pair.calloutIndex];
      if (!chosenSup) {
        fail(
          "LINK_NOTES_PLAN_INVALID",
          `Plan pair[${i}] calloutIndex ${pair.calloutIndex} out of range (0..${Math.max(0, sups.length - 1)}) in ${pair.sourceDoc}`,
        );
      }
      if (
        pair.calloutLabel &&
        (chosenSup.textContent ?? "").trim() !== pair.calloutLabel.trim()
      ) {
        fail(
          "LINK_NOTES_PLAN_INVALID",
          `Plan pair[${i}] calloutIndex ${pair.calloutIndex} has label "${(chosenSup.textContent ?? "").trim()}", expected "${pair.calloutLabel}"`,
        );
      }
    } else if (pair.calloutLabel) {
      const matches = sups.filter((sup) => {
        if (usedSups.has(sup)) return false;
        if ((sup.textContent ?? "").trim() !== pair.calloutLabel!.trim()) {
          return false;
        }
        if (!pair.calloutContext) return true;
        const parentText = normSpace(sup.parentNode?.textContent ?? "");
        return parentText.includes(normSpace(pair.calloutContext));
      });
      const occ = (pair.calloutOccurrence ?? 1) - 1;
      chosenSup = matches[occ];
      if (!chosenSup) {
        fail(
          "LINK_NOTES_PLAN_INVALID",
          `Plan pair[${i}] could not match callout "${pair.calloutLabel}" (context="${pair.calloutContext ?? ""}", occurrence=${pair.calloutOccurrence ?? 1}) in ${pair.sourceDoc}`,
        );
      }
    } else {
      fail(
        "LINK_NOTES_PLAN_INVALID",
        `Plan pair[${i}] must specify either calloutIndex or calloutLabel`,
      );
    }
    if (usedSups.has(chosenSup)) {
      fail(
        "LINK_NOTES_PLAN_INVALID",
        `Plan pair[${i}] references an already-bound callout in ${pair.sourceDoc}`,
      );
    }
    usedSups.add(chosenSup);

    const allPs = elements(tgtDoc, "p", NS.xhtml);
    let startIdx = -1;
    if (pair.targetParagraphIndex !== undefined) {
      startIdx = pair.targetParagraphIndex;
    } else if (pair.targetTextPrefix) {
      const needle = normSpace(pair.targetTextPrefix);
      startIdx = allPs.findIndex((p) =>
        normSpace(p.textContent ?? "").startsWith(needle),
      );
      if (startIdx < 0) {
        startIdx = allPs.findIndex((p) =>
          normSpace(p.textContent ?? "").includes(needle),
        );
      }
    }
    if (startIdx < 0 || startIdx >= allPs.length) {
      fail(
        "LINK_NOTES_PLAN_INVALID",
        `Plan pair[${i}] could not resolve target paragraph in ${pair.targetDoc}`,
      );
    }

    let endIdx = startIdx;
    if (pair.targetEndParagraphIndex !== undefined) {
      endIdx = pair.targetEndParagraphIndex;
    } else if (pair.targetEndTextPrefix) {
      const endNeedle = normSpace(pair.targetEndTextPrefix);
      const foundEnd = allPs.findIndex(
        (p, idx) =>
          idx >= startIdx && normSpace(p.textContent ?? "").includes(endNeedle),
      );
      if (foundEnd >= startIdx) endIdx = foundEnd;
    }
    if (endIdx < startIdx || endIdx >= allPs.length) {
      fail(
        "LINK_NOTES_PLAN_INVALID",
        `Plan pair[${i}] invalid target paragraph span ${startIdx}..${endIdx} in ${pair.targetDoc}`,
      );
    }

    const displayLabel = (chosenSup.textContent ?? "").trim() || String(i + 1);
    const keySlug =
      displayLabel.replace(/[^A-Za-z0-9]+/gu, "").slice(0, 12) ||
      `plan-${i + 1}`;
    bindings.push({
      sourceDoc: pair.sourceDoc,
      sourceSup: chosenSup,
      displayLabel,
      key: keySlug,
      targetDoc: pair.targetDoc,
      targetParagraphs: allPs.slice(startIdx, endIdx + 1),
      strategy: "explicit-plan",
    });
  }

  return bindings;
}

/** Auto-detect chapter-end, book-end per-chapter grouped, and book-end global sequential note links. */
export function buildNoteLinkPlan(
  info: EpubInspection,
  explicitPlan?: EpubLinkNotesPlan,
): LinkNotesPlanSummary {
  const bindings: ResolvedBinding[] = [];
  const unmatchedCallouts: UnmatchedCalloutReport[] = [];
  const usedSups = new Set<Element>();

  if (explicitPlan) {
    const planBindings = resolveExplicitPlanBindings(info, explicitPlan);
    for (const b of planBindings) {
      bindings.push(b);
      usedSups.add(b.sourceSup);
    }
    if ((explicitPlan.mode ?? "replace") === "replace") {
      return {
        bindings,
        unmatchedCallouts,
        byStrategy: { "explicit-plan": bindings.length },
      };
    }
  }

  const spineDocs = info.spine
    .map((id) => info.manifest.find((m) => m.id === id)?.path)
    .filter((p): p is string => Boolean(p && info.documents.has(p)));

  const handledBodyDocs = new Set<string>();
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

    handledBodyDocs.add(docPath);
    const callouts = collectBareSupCalloutsInDoc(doc).filter(
      (c) => !usedSups.has(c.element),
    );
    for (const c of callouts) {
      const def = defs.get(c.key);
      if (def) {
        bindings.push({
          sourceDoc: docPath,
          sourceSup: c.element,
          displayLabel: c.display,
          key: c.key,
          targetDoc: docPath,
          targetParagraphs: def.paragraphs,
          strategy: "chapter-end",
        });
        usedSups.add(c.element);
      } else {
        unmatchedCallouts.push({
          sourceDoc: docPath,
          label: c.display,
          key: c.key,
          reason: `No matching note definition "${c.key}" in chapter-end note section`,
        });
      }
    }
  }

  for (const notesDocPath of dedicatedNoteDocs) {
    const notesDoc = info.documents.get(notesDocPath)!;
    const subHeadings = elements(notesDoc, "h2", NS.xhtml).filter((h) =>
      Boolean(normSpace(h.textContent ?? "")),
    );
    const remainingBodyDocs = spineDocs.filter(
      (p) => !handledBodyDocs.has(p) && !dedicatedNoteDocs.includes(p),
    );

    if (subHeadings.length >= 2) {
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

      for (const bodyPath of remainingBodyDocs) {
        const bodyDoc = info.documents.get(bodyPath)!;
        const callouts = collectBareSupCalloutsInDoc(bodyDoc).filter(
          (c) => !usedSups.has(c.element),
        );
        if (callouts.length === 0) continue;

        const h1Text = normSpace(
          elements(bodyDoc, "h1", NS.xhtml)[0]?.textContent ?? "",
        );
        const matchedGroup = groupByKey.get(normalizeChapterMatchTitle(h1Text));
        if (!matchedGroup) continue;

        handledBodyDocs.add(bodyPath);
        for (const c of callouts) {
          const def = matchedGroup.defs.get(c.key);
          if (def) {
            bindings.push({
              sourceDoc: bodyPath,
              sourceSup: c.element,
              displayLabel: c.display,
              key: c.key,
              targetDoc: notesDocPath,
              targetParagraphs: def.paragraphs,
              strategy: "book-end-grouped",
            });
            usedSups.add(c.element);
          } else {
            unmatchedCallouts.push({
              sourceDoc: bodyPath,
              label: c.display,
              key: c.key,
              reason: `No matching note "${c.key}" under "${matchedGroup.headingText}" in ${notesDocPath}`,
            });
          }
        }
      }
    } else {
      const h1 = elements(notesDoc, "h1", NS.xhtml)[0];
      if (!h1) continue;
      const globalDefs = collectNoteDefinitionsAfterHeading(h1, 1);
      if (globalDefs.size === 0) continue;

      for (const bodyPath of remainingBodyDocs) {
        const bodyDoc = info.documents.get(bodyPath)!;
        const callouts: BareSupCallout[] = collectBareSupCalloutsInDoc(
          bodyDoc,
        ).filter((c) => !usedSups.has(c.element));
        if (callouts.length === 0) continue;

        const matchCount = callouts.filter((c) => globalDefs.has(c.key)).length;
        if (matchCount === 0) continue;

        handledBodyDocs.add(bodyPath);
        for (const c of callouts) {
          const def = globalDefs.get(c.key);
          if (def) {
            bindings.push({
              sourceDoc: bodyPath,
              sourceSup: c.element,
              displayLabel: c.display,
              key: c.key,
              targetDoc: notesDocPath,
              targetParagraphs: def.paragraphs,
              strategy: "book-end-global",
            });
            usedSups.add(c.element);
          } else {
            unmatchedCallouts.push({
              sourceDoc: bodyPath,
              label: c.display,
              key: c.key,
              reason: `No matching global note "${c.key}" in ${notesDocPath}`,
            });
          }
        }
      }
    }
  }

  if (handledBodyDocs.size > 0 || dedicatedNoteDocs.length > 0) {
    for (const bodyPath of spineDocs) {
      if (
        handledBodyDocs.has(bodyPath) ||
        dedicatedNoteDocs.includes(bodyPath)
      ) {
        continue;
      }
      const bodyDoc = info.documents.get(bodyPath)!;
      const leftovers = collectBareSupCalloutsInDoc(bodyDoc).filter(
        (c) => !usedSups.has(c.element),
      );
      if (leftovers.length >= 2) {
        for (const c of leftovers) {
          unmatchedCallouts.push({
            sourceDoc: bodyPath,
            label: c.display,
            key: c.key,
            reason: "Chapter has no local or matched book-end note section",
          });
        }
      }
    }
  }

  const byStrategy: Record<string, number> = {};
  for (const b of bindings) {
    byStrategy[b.strategy] = (byStrategy[b.strategy] ?? 0) + 1;
  }

  return { bindings, unmatchedCallouts, byStrategy };
}
