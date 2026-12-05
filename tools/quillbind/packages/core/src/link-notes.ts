import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Document, Element, Node } from "@xmldom/xmldom";
import { inspectBytes, type EpubInspection } from "./epub.js";
import { inspectNotes } from "./epub-notes.js";
import { checkAbort, fail } from "./errors.js";
import { exists, readSourceFile } from "./files.js";
import { sha256, sha256File } from "./hash.js";
import { json, readJson } from "./json.js";
import {
  buildNoteLinkPlan,
  epubLinkNotesPlanSchema,
  type EpubLinkNotesPlan,
  type ResolvedBinding,
  type UnmatchedCalloutReport,
} from "./link-notes-plan.js";
import { runInspectedQa } from "./qa.js";
import { checkEpubConformance, validateInternal } from "./validate.js";
import { relative } from "./xhtml.js";
import { attr, elements, NS, serialize, xml } from "./xml.js";
import { patchZip } from "./zip-patch.js";

export {
  buildNoteLinkPlan,
  epubLinkNotePairSchema,
  epubLinkNotesPlanSchema,
  type EpubLinkNotePair,
  type EpubLinkNotesPlan,
  type LinkNotesPlanSummary,
  type UnmatchedCalloutReport,
} from "./link-notes-plan.js";

function docSlug(docPath: string): string {
  return path
    .basename(docPath, path.extname(docPath))
    .replace(/[^A-Za-z0-9_-]+/gu, "-");
}

function allocateUniqueId(used: Set<string>, base: string): string {
  const safeBase = /^[A-Za-z_]/u.test(base) ? base : `n-${base}`;
  if (!used.has(safeBase)) {
    used.add(safeBase);
    return safeBase;
  }
  let n = 2;
  while (used.has(`${safeBase}-${n}`)) n++;
  const chosen = `${safeBase}-${n}`;
  used.add(chosen);
  return chosen;
}

function isPagebreakNode(node: Node): boolean {
  if (node.nodeType !== 1) return false;
  const el = node as Element;
  return attr(el, "epub:type").split(/\s+/u).includes("pagebreak");
}

function wrapContiguousAsidesInFootnotesDiv(
  doc: Document,
  createdAsides: ReadonlySet<Element>,
): void {
  const visited = new Set<Element>();
  for (const aside of createdAsides) {
    if (visited.has(aside)) continue;
    const parent = aside.parentNode;
    if (!parent || parent.nodeType !== 1) continue;
    const parentEl = parent as Element;
    if (attr(parentEl, "class").split(/\s+/u).includes("footnotes")) {
      visited.add(aside);
      continue;
    }

    const runNodes: Node[] = [aside];
    visited.add(aside);
    let cursor: Node | null = aside.nextSibling;
    const pendingBridge: Node[] = [];
    while (cursor) {
      if (cursor.nodeType === 3 && !(cursor.nodeValue ?? "").trim()) {
        pendingBridge.push(cursor);
        cursor = cursor.nextSibling;
        continue;
      }
      if (isPagebreakNode(cursor)) {
        pendingBridge.push(cursor);
        cursor = cursor.nextSibling;
        continue;
      }
      if (cursor.nodeType === 1 && createdAsides.has(cursor as Element)) {
        runNodes.push(...pendingBridge, cursor);
        pendingBridge.length = 0;
        visited.add(cursor as Element);
        cursor = cursor.nextSibling;
        continue;
      }
      break;
    }

    const wrapper = doc.createElementNS(NS.xhtml, "div");
    wrapper.setAttribute("class", "footnotes");
    parent.insertBefore(wrapper, aside);
    for (const node of runNodes) {
      wrapper.appendChild(node);
    }
  }
}

function serializePatchedXhtml(doc: Document, originalBytes: Buffer): Buffer {
  const originalText = originalBytes.toString("utf8");
  let out = serialize(doc);
  if (
    originalText.trimStart().startsWith("<?xml") &&
    !out.startsWith("<?xml")
  ) {
    out = `<?xml version="1.0" encoding="utf-8"?>\n${out}`;
  }
  xml(out, "patched.xhtml");
  return Buffer.from(out, "utf8");
}

/** Patch only modified XHTML entries via patchZip, preserving all other EPUB ZIP entries byte-for-byte. */
function applyBindingsToEpubBytes(
  originalBytes: Buffer,
  info: EpubInspection,
  bindings: readonly ResolvedBinding[],
): { patchedBytes: Buffer; modifiedDocuments: string[] } {
  const usedIdsByDoc = new Map<string, Set<string>>();
  for (const [docPath, doc] of info.documents) {
    const ids = new Set<string>();
    for (const el of elements(doc)) {
      const id = attr(el, "id");
      if (id) ids.add(id);
    }
    usedIdsByDoc.set(docPath, ids);
  }

  interface TargetGroupState {
    targetDoc: string;
    paragraphs: Element[];
    targetId: string;
    backlinks: { sourceDoc: string; refId: string }[];
  }

  const targetGroupsByAnchor = new Map<Element, TargetGroupState>();
  const modifiedDocSet = new Set<string>();

  for (const b of bindings) {
    const srcDoc = info.documents.get(b.sourceDoc)!;
    const tgtDoc = info.documents.get(b.targetDoc)!;
    const srcIds = usedIdsByDoc.get(b.sourceDoc)!;
    const tgtIds = usedIdsByDoc.get(b.targetDoc)!;

    const firstPara = b.targetParagraphs[0]!;
    let targetGroup = targetGroupsByAnchor.get(firstPara);
    if (!targetGroup) {
      const targetId = allocateUniqueId(
        tgtIds,
        `en-${docSlug(b.targetDoc)}-${b.key}`,
      );
      targetGroup = {
        targetDoc: b.targetDoc,
        paragraphs: b.targetParagraphs,
        targetId,
        backlinks: [],
      };
      targetGroupsByAnchor.set(firstPara, targetGroup);
    }

    const refId = allocateUniqueId(
      srcIds,
      `enref-${docSlug(b.sourceDoc)}-${b.key}`,
    );
    targetGroup.backlinks.push({ sourceDoc: b.sourceDoc, refId });

    const srcRoot = srcDoc.documentElement;
    if (srcRoot && !srcRoot.getAttribute("xmlns:epub")) {
      srcRoot.setAttribute("xmlns:epub", NS.epub);
    }
    const tgtRoot = tgtDoc.documentElement;
    if (tgtRoot && !tgtRoot.getAttribute("xmlns:epub")) {
      tgtRoot.setAttribute("xmlns:epub", NS.epub);
    }

    const href =
      b.sourceDoc === b.targetDoc
        ? `#${targetGroup.targetId}`
        : `${relative(b.sourceDoc, b.targetDoc)}#${targetGroup.targetId}`;

    const anchor = srcDoc.createElementNS(NS.xhtml, "a");
    anchor.setAttribute("epub:type", "noteref");
    anchor.setAttribute("role", "doc-noteref");
    anchor.setAttribute("id", refId);
    anchor.setAttribute("href", href);
    const parent = b.sourceSup.parentNode;
    if (!parent) {
      fail("LINK_NOTES_DOM", `Detached <sup> callout in ${b.sourceDoc}`);
    }
    parent.insertBefore(anchor, b.sourceSup);
    anchor.appendChild(b.sourceSup);

    modifiedDocSet.add(b.sourceDoc);
    modifiedDocSet.add(b.targetDoc);
  }

  const createdAsidesByDoc = new Map<string, Set<Element>>();

  for (const group of targetGroupsByAnchor.values()) {
    const tgtDoc = info.documents.get(group.targetDoc)!;
    const firstP = group.paragraphs[0]!;
    const lastP = group.paragraphs[group.paragraphs.length - 1]!;
    const parent = firstP.parentNode;
    if (!parent) {
      fail("LINK_NOTES_DOM", `Detached target <p> in ${group.targetDoc}`);
    }

    const interveningPagebreaks: Node[] = [];
    if (group.paragraphs.length > 1) {
      let cur: Node | null = firstP.nextSibling;
      while (cur && cur !== lastP) {
        const next: Node | null = cur.nextSibling;
        if (isPagebreakNode(cur)) interveningPagebreaks.push(cur);
        cur = next;
      }
    }

    const aside = tgtDoc.createElementNS(NS.xhtml, "aside");
    aside.setAttribute("epub:type", "footnote");
    aside.setAttribute("role", "doc-footnote");
    aside.setAttribute("id", group.targetId);
    parent.insertBefore(aside, firstP);
    for (const pb of interveningPagebreaks) {
      parent.insertBefore(pb, aside);
    }
    for (const p of group.paragraphs) {
      if (p.parentNode === parent) {
        aside.appendChild(p);
      }
    }

    const multi = group.backlinks.length > 1;
    for (let idx = 0; idx < group.backlinks.length; idx++) {
      const bl = group.backlinks[idx]!;
      const backHref =
        bl.sourceDoc === group.targetDoc
          ? `#${bl.refId}`
          : `${relative(group.targetDoc, bl.sourceDoc)}#${bl.refId}`;
      lastP.appendChild(tgtDoc.createTextNode(" "));
      const backA = tgtDoc.createElementNS(NS.xhtml, "a");
      backA.setAttribute("role", "doc-backlink");
      backA.setAttribute("href", backHref);
      backA.appendChild(tgtDoc.createTextNode(multi ? `↩${idx + 1}` : "↩"));
      lastP.appendChild(backA);
    }

    const set = createdAsidesByDoc.get(group.targetDoc) ?? new Set<Element>();
    set.add(aside);
    createdAsidesByDoc.set(group.targetDoc, set);
  }

  for (const [docPath, asides] of createdAsidesByDoc) {
    wrapContiguousAsidesInFootnotesDiv(info.documents.get(docPath)!, asides);
  }

  const replacements = new Map<string, Buffer>();
  const modifiedDocuments = [...modifiedDocSet].sort();
  for (const docPath of modifiedDocuments) {
    const entry = info.entries.get(docPath)!;
    replacements.set(
      docPath,
      serializePatchedXhtml(info.documents.get(docPath)!, entry.bytes),
    );
  }

  const patchedBytes = patchZip(originalBytes, replacements);
  return { patchedBytes, modifiedDocuments };
}

export interface LinkNotesResult {
  schemaVersion: 1;
  operation: "epub-link-notes";
  status: "pass" | "dry-run";
  input: string;
  inputSha256: string;
  output?: string;
  outputSha256?: string;
  linkedCount: number;
  byStrategy: Record<string, number>;
  modifiedDocuments: string[];
  unmatchedCallouts: UnmatchedCalloutReport[];
  notesCheck?: {
    totalReferences: number;
    unresolvedCount: number;
    unlinkedWarnings: number;
  };
  validation?: unknown;
  qa?: unknown;
  reports?: string;
}

/**
 * Deterministically link dead superscript/parenthesized annotation callouts inside an existing EPUB
 * without re-running PDF OCR or modifying non-target ZIP entries.
 */
export async function linkEpubNotes(
  file: string,
  options: {
    output?: string;
    plan?: string | EpubLinkNotesPlan;
    dryRun?: boolean;
    reports?: string;
    signal?: AbortSignal;
  } = {},
): Promise<LinkNotesResult> {
  checkAbort(options.signal);
  const inputPath = path.resolve(file);
  const originalBytes = await readSourceFile(inputPath);
  const inputSha256 = sha256(originalBytes);
  const info = inspectBytes(originalBytes, true);

  let explicitPlan: EpubLinkNotesPlan | undefined;
  if (options.plan !== undefined) {
    const raw =
      typeof options.plan === "string"
        ? await readJson<unknown>(path.resolve(options.plan))
        : options.plan;
    const parsed = epubLinkNotesPlanSchema.safeParse(raw);
    if (!parsed.success) {
      fail("LINK_NOTES_PLAN_INVALID", parsed.error.message);
    }
    explicitPlan = parsed.data;
  }

  const planSummary = buildNoteLinkPlan(info, explicitPlan);
  const modifiedDocsPreview = [
    ...new Set(planSummary.bindings.flatMap((b) => [b.sourceDoc, b.targetDoc])),
  ].sort();

  if (options.dryRun) {
    return {
      schemaVersion: 1,
      operation: "epub-link-notes",
      status: "dry-run",
      input: inputPath,
      inputSha256,
      linkedCount: planSummary.bindings.length,
      byStrategy: planSummary.byStrategy,
      modifiedDocuments: modifiedDocsPreview,
      unmatchedCallouts: planSummary.unmatchedCallouts,
    };
  }

  if (!options.output) {
    fail(
      "ARGUMENT_REQUIRED",
      "Supply --output <linked.epub> (or pass --dry-run to preview without writing)",
    );
  }
  const outputPath = path.resolve(options.output);
  if (path.extname(outputPath).toLowerCase() !== ".epub") {
    fail("UNSUPPORTED_FORMAT", "Output path must use the .epub extension");
  }
  if (outputPath === inputPath || (await exists(outputPath))) {
    fail(
      "OUTPUT_EXISTS",
      `Refusing to overwrite existing output or input EPUB: ${outputPath}`,
    );
  }

  const { patchedBytes, modifiedDocuments } =
    planSummary.bindings.length > 0
      ? applyBindingsToEpubBytes(originalBytes, info, planSummary.bindings)
      : { patchedBytes: Buffer.from(originalBytes), modifiedDocuments: [] };

  const reports = path.resolve(options.reports ?? `${outputPath}.reports`);
  await fs.mkdir(reports, { recursive: true });
  const candidate = `${outputPath}.${randomUUID()}.candidate.epub`;

  try {
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(candidate, patchedBytes, { flag: "wx" });

    const patchedInfo = inspectBytes(patchedBytes, true);
    const internal = validateInternal(patchedInfo);
    if (internal.status !== "pass") {
      fail(
        "LINK_NOTES_VALIDATION",
        "Linked EPUB failed internal EPUB 3.4 validation",
        internal,
      );
    }

    const notesAudit = inspectNotes(patchedInfo);
    const unresolvedCount = notesAudit.references.filter(
      (r) => r.resolution !== "resolved",
    ).length;
    const noteErrors = notesAudit.issues.filter((i) => i.severity === "error");
    if (unresolvedCount > 0 || noteErrors.length > 0) {
      fail(
        "LINK_NOTES_BROKEN",
        `Linked EPUB has ${unresolvedCount} unresolved note reference(s) and ${noteErrors.length} error(s)`,
        notesAudit.issues,
      );
    }

    const [validation, qaOutcome] = await Promise.all([
      checkEpubConformance(candidate, {
        reports,
        signal: options.signal,
      }),
      runInspectedQa(candidate, patchedInfo, {
        coverage: "stratified",
        screenshots: "failures-only",
        preserveSourceStyles: true,
        reports: path.join(reports, "qa"),
        signal: options.signal,
      }).then(
        (qaReport) => ({ ok: true as const, qaReport }),
        (err: unknown) => {
          if ((err as { code?: string }).code === "ENVIRONMENT_ERROR") {
            return { ok: false as const, reason: (err as Error).message };
          }
          throw err;
        },
      ),
    ]);
    if (validation.status !== "pass") {
      fail(
        "LINK_NOTES_VALIDATION",
        "Linked EPUB failed EPUB 3.4 conformance",
        validation,
      );
    }
    let qa: unknown;
    if (qaOutcome.ok) {
      if (qaOutcome.qaReport.status !== "pass") {
        fail(
          "LINK_NOTES_QA",
          "Linked EPUB failed browser QA",
          qaOutcome.qaReport,
        );
      }
      qa = {
        status: qaOutcome.qaReport.status,
        cases: qaOutcome.qaReport.cases.length,
      };
    } else {
      qa = { status: "not-run", reason: qaOutcome.reason };
    }

    checkAbort(options.signal);
    if ((await sha256File(inputPath)) !== inputSha256) {
      fail("SOURCE_CHANGED", "Input EPUB changed during epub link-notes");
    }

    await fs.link(candidate, outputPath);
    const outputSha256 = patchedInfo.sha256;
    const result: LinkNotesResult = {
      schemaVersion: 1,
      operation: "epub-link-notes",
      status: "pass",
      input: inputPath,
      inputSha256,
      output: outputPath,
      outputSha256,
      linkedCount: planSummary.bindings.length,
      byStrategy: planSummary.byStrategy,
      modifiedDocuments,
      unmatchedCallouts: planSummary.unmatchedCallouts,
      notesCheck: {
        totalReferences: notesAudit.references.length,
        unresolvedCount,
        unlinkedWarnings: notesAudit.issues.filter(
          (i) => i.code === "UNLINKED_NOTE_CALLOUT",
        ).length,
      },
      validation,
      qa,
      reports,
    };
    await json(path.join(reports, "link-notes.json"), result);
    return result;
  } finally {
    await fs.rm(candidate, { force: true });
  }
}
