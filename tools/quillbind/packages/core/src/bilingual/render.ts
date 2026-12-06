import path from "node:path";
import type { Document as XmlDocument, Element, Node } from "@xmldom/xmldom";
import { inspectBytes, type EpubInspection } from "../epub.js";
import { fail } from "../errors.js";
import {
  attr,
  contentXml,
  elements,
  NS,
  removeNode,
  serialize,
} from "../xml.js";
import { pack } from "../zip.js";
import type {
  TranslationMergedFile,
  TranslationMode,
  TranslationPlan,
  TranslationStyle,
  TranslationUnit,
  TranslationVerificationFile,
} from "../bilingual-model.js";
import { reconcileMarkers, splitOnMarkers } from "../bilingual-markers.js";
import {
  assertTranslatableEpub,
  resolveBodyElementPath,
  resolveRelativeElementPath,
} from "./partition.js";
import {
  allocateResourcePath,
  syncNcxNavigation,
  updatePackageOpf,
} from "./render-package.js";
import { activePlanUnits } from "./shard-workflow.js";
import { assertTranslationVerified } from "./shard-qa.js";

export { deriveBilingualUuid } from "./render-package.js";

export function bilingualStylesheetCss(
  style: TranslationStyle = "paired",
): string {
  if (style === "plain") {
    return `/* Quillbind bilingual translation layout (plain): preserves reading-system typography, line-height and colors. */
.quillbind-source {
  margin-bottom: 0.25em;
  break-after: avoid;
  page-break-after: avoid;
}
.quillbind-translation {
  margin-top: 0.2em;
  margin-bottom: 0.9em;
}
span.quillbind-translation {
  display: inline;
  margin: 0;
}
`;
  }
  return `/* Quillbind bilingual translation layout: preserves reading-system typography, line-height and colors. */
.quillbind-source {
  margin-bottom: 0.25em;
  break-after: avoid;
  page-break-after: avoid;
}
.quillbind-translation {
  margin-top: 0.2em;
  margin-bottom: 0.9em;
  padding-inline-start: 0.7em;
  border-inline-start: 0.14em solid;
  text-indent: 0;
}
span.quillbind-translation {
  display: inline;
  margin: 0;
  padding: 0;
  border: 0;
}
`;
}

function appendClass(el: Element, className: string): void {
  const tokens = attr(el, "class").split(/\s+/u).filter(Boolean);
  if (!tokens.includes(className)) tokens.push(className);
  el.setAttribute("class", tokens.join(" "));
}

function setElementLang(el: Element, language: string, isEpub3: boolean): void {
  if (isEpub3) {
    el.setAttribute("lang", language);
  }
  el.setAttribute("xml:lang", language);
}

/** Strip duplicate IDs and bilingual-clone noteref annotations so footnotes keep unique targets. */
function sanitizeClonedNode(node: Node): void {
  if (node.nodeType !== 1) return;
  const el = node as Element;
  el.removeAttribute("id");
  el.removeAttribute("xml:id");
  const tag = (el.localName ?? "").toLowerCase();
  if (tag === "a") el.removeAttribute("name");
  const epubType = attr(el, "epub:type")
    .split(/\s+/u)
    .filter((t) => t && t !== "noteref" && t !== "pagebreak");
  if (el.hasAttribute("epub:type")) {
    if (epubType.length > 0) el.setAttribute("epub:type", epubType.join(" "));
    else el.removeAttribute("epub:type");
  }
  const role = attr(el, "role").trim();
  if (role === "doc-noteref" || role === "doc-pagebreak") {
    el.removeAttribute("role");
  }
  for (const child of Array.from(el.childNodes)) {
    sanitizeClonedNode(child);
  }
}

function cloneSafeMarker(
  doc: XmlDocument,
  markerEl: Element,
  bilingual: boolean,
): Element {
  const cloned = doc.importNode(markerEl, true) as Element;
  if (bilingual) sanitizeClonedNode(cloned);
  return cloned;
}

function populateTranslationElement(
  doc: XmlDocument,
  targetEl: Element,
  text: string,
  markerNodesByToken: Map<string, Element>,
  issuedTokens: readonly string[],
  bilingual: boolean,
): void {
  const segments = splitOnMarkers(text, issuedTokens);
  for (const seg of segments) {
    if (seg.kind === "text") {
      targetEl.appendChild(doc.createTextNode(seg.value));
    } else {
      const orig = markerNodesByToken.get(seg.value);
      if (orig) {
        targetEl.appendChild(cloneSafeMarker(doc, orig, bilingual));
      }
    }
  }
}

function hasNavAncestorElement(owner: Element): boolean {
  let cur: Node | null = owner.parentNode;
  while (cur?.nodeType === 1) {
    if (((cur as Element).localName ?? "").toLowerCase() === "nav") {
      return true;
    }
    cur = cur.parentNode;
  }
  return false;
}

function findNavItemInlineHost(owner: Element): Element | undefined {
  for (const child of Array.from(owner.childNodes)) {
    if (child.nodeType !== 1) continue;
    const childTag = ((child as Element).localName ?? "").toLowerCase();
    if (childTag === "a" || childTag === "span") {
      return child as Element;
    }
  }
  return undefined;
}

function resolveRestrictedHost(owner: Element): Element {
  const tag = (owner.localName ?? "").toLowerCase();
  if (tag !== "li" || !hasNavAncestorElement(owner)) {
    return owner;
  }
  return findNavItemInlineHost(owner) ?? owner;
}

function clearElementChildren(el: Element): void {
  while (el.firstChild) {
    removeNode(el.firstChild);
  }
}

const SKIPPED_CLONE_ATTRS = new Set([
  "id",
  "xml:id",
  "lang",
  "xml:lang",
  "name",
]);
const EXCLUDED_CLONE_CLASSES = new Set(["quillbind-source"]);
const EXCLUDED_CLONE_EPUB_TYPES = new Set(["pagebreak", "noteref"]);
const EXCLUDED_CLONE_ROLES = new Set(["doc-pagebreak", "doc-noteref"]);

function copyFilteredTokensAttr(
  clone: Element,
  attrName: string,
  value: string,
  excluded: ReadonlySet<string>,
): void {
  const kept = value.split(/\s+/u).filter((tok) => tok && !excluded.has(tok));
  if (kept.length > 0) clone.setAttribute(attrName, kept.join(" "));
}

function copyClonedBlockAttribute(
  clone: Element,
  name: string,
  value: string,
): void {
  const lower = name.toLowerCase();
  if (SKIPPED_CLONE_ATTRS.has(lower)) return;
  if (lower === "class") {
    copyFilteredTokensAttr(clone, "class", value, EXCLUDED_CLONE_CLASSES);
    return;
  }
  if (lower === "epub:type") {
    copyFilteredTokensAttr(clone, name, value, EXCLUDED_CLONE_EPUB_TYPES);
    return;
  }
  if (lower === "role" && EXCLUDED_CLONE_ROLES.has(value)) return;
  clone.setAttribute(name, value);
}

function createClonedBlockShell(
  doc: XmlDocument,
  owner: Element,
  targetLanguage: string,
  isEpub3: boolean,
): Element {
  const tag = (owner.localName ?? "p").toLowerCase();
  const clone = doc.createElementNS(owner.namespaceURI || NS.xhtml, tag);
  for (const a of Array.from(owner.attributes)) {
    copyClonedBlockAttribute(clone, a.name, a.value);
  }
  appendClass(clone, "quillbind-translation");
  setElementLang(clone, targetLanguage, isEpub3);
  return clone;
}

function ensureStylesheetLinked(
  doc: XmlDocument,
  docPath: string,
  cssPath: string,
): void {
  const head = elements(doc, "head", NS.xhtml)[0] ?? elements(doc, "head")[0];
  if (!head) return;
  const relHref = path.posix.relative(path.posix.dirname(docPath), cssPath);
  for (const link of elements(head, "link")) {
    if (attr(link, "rel") === "stylesheet" && attr(link, "href") === relHref) {
      return;
    }
  }
  const link = doc.createElementNS(NS.xhtml, "link");
  link.setAttribute("rel", "stylesheet");
  link.setAttribute("type", "text/css");
  link.setAttribute("href", relHref);
  head.appendChild(link);
}

interface ResolvedDocUnit {
  unit: TranslationUnit;
  owner: Element;
  markerMap: Map<string, Element>;
}

interface RenderDocContext {
  doc: XmlDocument;
  mode: TranslationMode;
  targetLanguage: string;
  isEpub3: boolean;
}

interface UnitInjectionPayload {
  owner: Element;
  text: string;
  markerMap: Map<string, Element>;
  issued: readonly string[];
}

function validateRenderInputs(
  info: EpubInspection,
  plan: TranslationPlan,
  merged: TranslationMergedFile,
  options: {
    planSha256: string;
    verification?: TranslationVerificationFile;
  },
): void {
  assertTranslatableEpub(info);
  if (
    info.sha256 !== plan.source.sha256 ||
    info.sha256 !== merged.sourceSha256
  ) {
    fail(
      "TRANSLATION_SOURCE_MISMATCH",
      "Source EPUB SHA-256 does not match translation plan or merged translations",
    );
  }
  if (merged.planSha256 !== options.planSha256) {
    fail(
      "TRANSLATION_PLAN_MISMATCH",
      "Merged translations planSha256 does not match translation plan",
    );
  }
  assertTranslationVerified(merged, options.verification);
}

function setupBilingualStylesheet(
  entries: Map<string, Uint8Array>,
  packagePath: string,
  mode: TranslationMode,
  style: TranslationStyle,
  hasActiveUnits: boolean,
): { bilingualCssPath?: string; bilingualCssHref?: string } {
  if (mode !== "bilingual" || !hasActiveUnits) {
    return {};
  }
  const packageDir = path.posix.dirname(packagePath);
  const allocated = allocateResourcePath(
    entries,
    packageDir,
    "quillbind-bilingual.css",
  );
  entries.set(
    allocated.fullPath,
    Buffer.from(bilingualStylesheetCss(style), "utf8"),
  );
  return {
    bilingualCssPath: allocated.fullPath,
    bilingualCssHref: allocated.relHref,
  };
}

function groupUnitsByDoc(
  activeUnits: readonly TranslationUnit[],
): Map<string, TranslationUnit[]> {
  const unitsByDoc = new Map<string, TranslationUnit[]>();
  for (const unit of activeUnits) {
    const list = unitsByDoc.get(unit.docPath) ?? [];
    list.push(unit);
    unitsByDoc.set(unit.docPath, list);
  }
  return unitsByDoc;
}

function resolveUnitMarkers(
  owner: Element,
  markers: TranslationUnit["markers"],
): Map<string, Element> {
  const markerMap = new Map<string, Element>();
  for (const m of markers) {
    const el = resolveRelativeElementPath(owner, m.ownerChildPath);
    if (el) markerMap.set(m.token, el);
  }
  return markerMap;
}

function resolveDocumentUnits(
  doc: XmlDocument,
  docPath: string,
  docUnits: readonly TranslationUnit[],
): { resolved: ResolvedDocUnit[]; countByOwner: Map<Element, number> } {
  const resolved: ResolvedDocUnit[] = [];
  const countByOwner = new Map<Element, number>();
  for (const unit of docUnits) {
    const owner = resolveBodyElementPath(doc, unit.ownerPath);
    if (!owner) {
      fail(
        "TRANSLATION_DOM_ANCHOR_MISSING",
        `Could not resolve unit "${unit.id}" owner path "${unit.ownerPath}" in ${docPath}`,
      );
    }
    resolved.push({
      unit,
      owner,
      markerMap: resolveUnitMarkers(owner, unit.markers),
    });
    countByOwner.set(owner, (countByOwner.get(owner) ?? 0) + 1);
  }
  return { resolved, countByOwner };
}

function createTranslationSpan(
  ctx: RenderDocContext,
  payload: UnitInjectionPayload,
): Element {
  const span = ctx.doc.createElementNS(NS.xhtml, "span");
  span.setAttribute("class", "quillbind-translation");
  setElementLang(span, ctx.targetLanguage, ctx.isEpub3);
  populateTranslationElement(
    ctx.doc,
    span,
    payload.text,
    payload.markerMap,
    payload.issued,
    true,
  );
  return span;
}

function replaceElementWithTranslation(
  ctx: RenderDocContext,
  target: Element,
  payload: UnitInjectionPayload,
): void {
  clearElementChildren(target);
  setElementLang(target, ctx.targetLanguage, ctx.isEpub3);
  populateTranslationElement(
    ctx.doc,
    target,
    payload.text,
    payload.markerMap,
    payload.issued,
    false,
  );
}

function applyRestrictedUnitTranslation(
  ctx: RenderDocContext,
  payload: UnitInjectionPayload,
): void {
  const host = resolveRestrictedHost(payload.owner);
  if (ctx.mode === "bilingual") {
    host.appendChild(ctx.doc.createElementNS(NS.xhtml, "br"));
    host.appendChild(createTranslationSpan(ctx, payload));
  } else {
    replaceElementWithTranslation(ctx, host, payload);
  }
}

function applyStandardUnitTranslation(
  ctx: RenderDocContext,
  payload: UnitInjectionPayload,
): void {
  if (ctx.mode === "bilingual") {
    appendClass(payload.owner, "quillbind-source");
    const clone = createClonedBlockShell(
      ctx.doc,
      payload.owner,
      ctx.targetLanguage,
      ctx.isEpub3,
    );
    populateTranslationElement(
      ctx.doc,
      clone,
      payload.text,
      payload.markerMap,
      payload.issued,
      true,
    );
    payload.owner.parentNode?.insertBefore(clone, payload.owner.nextSibling);
  } else {
    replaceElementWithTranslation(ctx, payload.owner, payload);
  }
}

function recordNcxLabel(
  unit: TranslationUnit,
  finalText: string,
  ncxLabelMap: Map<string, string>,
): void {
  if (unit.markers.length > 0) return;
  if (!unit.tag.startsWith("h") && unit.tag !== "li") return;
  if (!ncxLabelMap.has(unit.sourceText)) {
    ncxLabelMap.set(unit.sourceText, finalText);
  }
}

function renderResolvedUnit(
  ctx: RenderDocContext,
  item: ResolvedDocUnit,
  ownerHasMultipleRuns: boolean,
  translations: Record<string, string>,
  ncxLabelMap: Map<string, string>,
): { translated: number; reconciled: number } {
  const { unit, owner, markerMap } = item;
  const rawTranslation = translations[unit.id];
  if (typeof rawTranslation !== "string" || !rawTranslation.trim()) {
    fail(
      "TRANSLATION_UNIT_MISSING",
      `Missing translation for active unit "${unit.id}"`,
    );
  }
  const issued = unit.markers.map((m) => m.token);
  const rec = reconcileMarkers(unit.sourceText, rawTranslation, issued);
  const hadDrift =
    rec.missing.length > 0 ||
    rec.invented.length > 0 ||
    rec.duplicates.length > 0;
  const reconciled = hadDrift ? 1 : 0;
  const finalText = rec.text.trim();
  if (!finalText) return { translated: 0, reconciled };

  recordNcxLabel(unit, finalText, ncxLabelMap);
  const payload: UnitInjectionPayload = {
    owner,
    text: finalText,
    markerMap,
    issued,
  };
  if (ownerHasMultipleRuns) {
    owner.appendChild(ctx.doc.createTextNode(" "));
    owner.appendChild(createTranslationSpan(ctx, payload));
  } else if (unit.restrictedContentModel) {
    applyRestrictedUnitTranslation(ctx, payload);
  } else {
    applyStandardUnitTranslation(ctx, payload);
  }
  return { translated: 1, reconciled };
}

function renderDocument(options: {
  docPath: string;
  docUnits: readonly TranslationUnit[];
  entries: Map<string, Uint8Array>;
  mode: TranslationMode;
  targetLanguage: string;
  isEpub3: boolean;
  bilingualCssPath?: string;
  translations: Record<string, string>;
  ncxLabelMap: Map<string, string>;
}): { translatedUnits: number; reconciledMarkers: number } {
  const raw = options.entries.get(options.docPath);
  if (!raw) return { translatedUnits: 0, reconciledMarkers: 0 };
  const doc = contentXml(raw.toString(), options.docPath);
  const { resolved, countByOwner } = resolveDocumentUnits(
    doc,
    options.docPath,
    options.docUnits,
  );
  const ctx: RenderDocContext = {
    doc,
    mode: options.mode,
    targetLanguage: options.targetLanguage,
    isEpub3: options.isEpub3,
  };
  let translatedUnits = 0;
  let reconciledMarkers = 0;
  for (const item of resolved) {
    const ownerHasMultipleRuns = (countByOwner.get(item.owner) ?? 1) > 1;
    const delta = renderResolvedUnit(
      ctx,
      item,
      ownerHasMultipleRuns,
      options.translations,
      options.ncxLabelMap,
    );
    translatedUnits += delta.translated;
    reconciledMarkers += delta.reconciled;
  }
  if (options.mode === "target-only" && doc.documentElement) {
    setElementLang(
      doc.documentElement,
      options.targetLanguage,
      options.isEpub3,
    );
  }
  if (options.bilingualCssPath) {
    ensureStylesheetLinked(doc, options.docPath, options.bilingualCssPath);
  }
  options.entries.set(options.docPath, Buffer.from(serialize(doc), "utf8"));
  return { translatedUnits, reconciledMarkers };
}

export interface BilingualRenderResult {
  bytes: Buffer;
  derivedIdentifier: string;
  translatedUnits: number;
  reconciledMarkers: number;
  bilingualStylesheet?: string;
}

/**
 * Deterministically inject verified translations into an EPUB archive without
 * mutating the source bytes.
 */
export function renderBilingualEpub(
  sourceBytes: Uint8Array,
  plan: TranslationPlan,
  merged: TranslationMergedFile,
  options: {
    planSha256: string;
    verification?: TranslationVerificationFile;
    style?: TranslationStyle;
    epoch?: number;
  },
): BilingualRenderResult {
  const info = inspectBytes(sourceBytes);
  validateRenderInputs(info, plan, merged, options);

  const { activeUnits } = activePlanUnits(plan);
  const mode: TranslationMode = plan.mode;
  const style: TranslationStyle = options.style ?? "paired";
  const targetLanguage = plan.targetLanguage;
  const isEpub3 = info.version === "3.0";

  const entries = new Map<string, Uint8Array>(
    [...info.entries].map(([k, v]) => [k, Buffer.from(v.bytes)]),
  );

  const { bilingualCssPath, bilingualCssHref } = setupBilingualStylesheet(
    entries,
    info.packagePath,
    mode,
    style,
    activeUnits.length > 0,
  );

  const unitsByDoc = groupUnitsByDoc(activeUnits);
  let translatedUnits = 0;
  let reconciledMarkers = 0;
  const ncxLabelMap = new Map<string, string>();

  for (const [docPath, docUnits] of unitsByDoc.entries()) {
    const delta = renderDocument({
      docPath,
      docUnits,
      entries,
      mode,
      targetLanguage,
      isEpub3,
      bilingualCssPath,
      translations: merged.translations,
      ncxLabelMap,
    });
    translatedUnits += delta.translatedUnits;
    reconciledMarkers += delta.reconciledMarkers;
  }

  const { derivedIdentifier } = updatePackageOpf({
    info,
    entries,
    targetLanguage,
    mode,
    bilingualCssHref,
  });

  syncNcxNavigation(info, entries, derivedIdentifier, ncxLabelMap, mode);

  const outBytes = pack(entries, options.epoch ?? 946684800);
  inspectBytes(outBytes, true);

  return {
    bytes: outBytes,
    derivedIdentifier,
    translatedUnits,
    reconciledMarkers,
    ...(bilingualCssPath ? { bilingualStylesheet: bilingualCssPath } : {}),
  };
}
