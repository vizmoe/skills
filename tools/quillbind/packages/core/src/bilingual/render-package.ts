import crypto from "node:crypto";
import path from "node:path";
import type { Document as XmlDocument, Element } from "@xmldom/xmldom";
import type { EpubInspection } from "../epub.js";
import { fail } from "../errors.js";
import {
  attr,
  elements,
  ncxXml,
  NS,
  removeNode,
  serialize,
  xml,
} from "../xml.js";
import type { TranslationMode } from "../bilingual-model.js";

const UUID_URL_NAMESPACE = Buffer.from(
  "6ba7b8119dad11d180b400c04fd430c8",
  "hex",
);

/** Derive a deterministic RFC 9562 UUIDv8 (SHA-256) distinct from the source book's identifier. */
export function deriveBilingualUuid(
  sourceIdentifier: string,
  targetLanguage: string,
  mode: TranslationMode,
): string {
  const seed = `quillbind-bilingual|${sourceIdentifier.trim()}|${targetLanguage.trim().toLowerCase()}|${mode}`;
  const hash = crypto
    .createHash("sha256")
    .update(UUID_URL_NAMESPACE)
    .update(Buffer.from(seed, "utf8"))
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function allocateResourcePath(
  entries: ReadonlyMap<string, Uint8Array>,
  packageDir: string,
  baseName: string,
): { fullPath: string; relHref: string } {
  const joinPath = (name: string) =>
    packageDir && packageDir !== "." ? `${packageDir}/${name}` : name;
  let candidate = baseName;
  let n = 1;
  while (entries.has(joinPath(candidate))) {
    n += 1;
    const ext = path.posix.extname(baseName);
    const stem = baseName.slice(0, -ext.length);
    candidate = `${stem}-${n}${ext}`;
  }
  return { fullPath: joinPath(candidate), relHref: candidate };
}

function allocateManifestId(
  existingIds: ReadonlySet<string>,
  preferred: string,
): string {
  let id = preferred;
  let n = 1;
  while (existingIds.has(id)) {
    n += 1;
    id = `${preferred}-${n}`;
  }
  return id;
}

function removeIdentifierTypeRefines(
  metadata: Element,
  primaryIdAttr: string,
): void {
  if (!primaryIdAttr) return;
  for (const metaEl of elements(metadata, "meta", NS.opf)) {
    if (
      attr(metaEl, "refines") === `#${primaryIdAttr}` &&
      attr(metaEl, "property") === "identifier-type"
    ) {
      removeNode(metaEl);
    }
  }
}

function updateOpfPrimaryIdentifier(options: {
  opfDoc: XmlDocument;
  metadata: Element;
  uidRef: string;
  fallbackSha256: string;
  targetLanguage: string;
  mode: TranslationMode;
}): { sourceIdentifier: string; derivedIdentifier: string } {
  const { opfDoc, metadata, uidRef, fallbackSha256, targetLanguage, mode } =
    options;
  const identifiers = elements(metadata, "identifier", NS.dc);
  const primaryIdEl =
    identifiers.find((el) => attr(el, "id") === uidRef) ?? identifiers[0];
  const sourceIdentifier = primaryIdEl?.textContent?.trim() || fallbackSha256;
  const derivedIdentifier = deriveBilingualUuid(
    sourceIdentifier,
    targetLanguage,
    mode,
  );
  if (primaryIdEl) {
    primaryIdEl.textContent = derivedIdentifier;
    primaryIdEl.removeAttribute("opf:scheme");
    primaryIdEl.removeAttribute("scheme");
    removeIdentifierTypeRefines(metadata, attr(primaryIdEl, "id"));
  } else {
    const idEl = opfDoc.createElementNS(NS.dc, "dc:identifier");
    idEl.setAttribute("id", uidRef || "uid");
    idEl.textContent = derivedIdentifier;
    metadata.appendChild(idEl);
  }
  return { sourceIdentifier, derivedIdentifier };
}

function ensureOpfSourceIdentifier(
  opfDoc: XmlDocument,
  metadata: Element,
  sourceIdentifier: string,
): void {
  const existingSources = elements(metadata, "source", NS.dc).map((el) =>
    (el.textContent ?? "").trim(),
  );
  if (!existingSources.includes(sourceIdentifier)) {
    const srcEl = opfDoc.createElementNS(NS.dc, "dc:source");
    srcEl.textContent = sourceIdentifier;
    metadata.appendChild(srcEl);
  }
}

function updateOpfLanguageMetadata(
  opfDoc: XmlDocument,
  pkgEl: Element,
  metadata: Element,
  targetLanguage: string,
  mode: TranslationMode,
): void {
  const langEls = elements(metadata, "language", NS.dc);
  const lowerTarget = targetLanguage.toLowerCase();
  if (mode === "target-only") {
    if (langEls.length > 0) {
      langEls[0].textContent = targetLanguage;
    } else {
      const lEl = opfDoc.createElementNS(NS.dc, "dc:language");
      lEl.textContent = targetLanguage;
      metadata.appendChild(lEl);
    }
    if (pkgEl.hasAttribute("xml:lang")) {
      pkgEl.setAttribute("xml:lang", targetLanguage);
    }
  } else if (
    !langEls.some(
      (el) => (el.textContent ?? "").trim().toLowerCase() === lowerTarget,
    )
  ) {
    const lEl = opfDoc.createElementNS(NS.dc, "dc:language");
    lEl.textContent = targetLanguage;
    metadata.appendChild(lEl);
  }
}

function registerBilingualCssItem(
  opfDoc: XmlDocument,
  manifest: Element,
  bilingualCssHref: string | undefined,
): void {
  if (!bilingualCssHref) return;
  const existingIds = new Set(
    elements(manifest, "item", NS.opf).map((el) => attr(el, "id")),
  );
  const cssId = allocateManifestId(existingIds, "quillbind-bilingual-css");
  const item = opfDoc.createElementNS(NS.opf, "item");
  item.setAttribute("id", cssId);
  item.setAttribute("href", bilingualCssHref);
  item.setAttribute("media-type", "text/css");
  manifest.appendChild(item);
}

export function updatePackageOpf(options: {
  info: EpubInspection;
  entries: Map<string, Uint8Array>;
  targetLanguage: string;
  mode: TranslationMode;
  bilingualCssHref?: string;
}): { derivedIdentifier: string } {
  const { info, entries, targetLanguage, mode, bilingualCssHref } = options;
  const opfDoc = xml(
    entries.get(info.packagePath)!.toString(),
    info.packagePath,
  );
  const pkgEl = opfDoc.documentElement!;
  const metadata = elements(opfDoc, "metadata", NS.opf)[0];
  const manifest = elements(opfDoc, "manifest", NS.opf)[0];
  if (!metadata || !manifest) {
    fail("OPF_INVALID", "Package document missing metadata or manifest");
  }

  const { sourceIdentifier, derivedIdentifier } = updateOpfPrimaryIdentifier({
    opfDoc,
    metadata,
    uidRef: attr(pkgEl, "unique-identifier"),
    fallbackSha256: info.sha256,
    targetLanguage,
    mode,
  });
  ensureOpfSourceIdentifier(opfDoc, metadata, sourceIdentifier);
  updateOpfLanguageMetadata(opfDoc, pkgEl, metadata, targetLanguage, mode);
  registerBilingualCssItem(opfDoc, manifest, bilingualCssHref);

  entries.set(info.packagePath, Buffer.from(serialize(opfDoc), "utf8"));
  return { derivedIdentifier };
}

function syncNcxUidMeta(
  ncxDoc: XmlDocument,
  derivedIdentifier: string,
): boolean {
  let changed = false;
  for (const meta of elements(ncxDoc, "meta", NS.ncx)) {
    if (
      attr(meta, "name") === "dtb:uid" &&
      attr(meta, "content") !== derivedIdentifier
    ) {
      meta.setAttribute("content", derivedIdentifier);
      changed = true;
    }
  }
  return changed;
}

function syncNcxNavLabels(
  ncxDoc: XmlDocument,
  labelMap: ReadonlyMap<string, string>,
  mode: TranslationMode,
): boolean {
  if (labelMap.size === 0) return false;
  let changed = false;
  for (const label of elements(ncxDoc, "navLabel", NS.ncx)) {
    const textEl = elements(label, "text", NS.ncx)[0];
    if (!textEl) continue;
    const orig = (textEl.textContent ?? "").replace(/\s+/gu, " ").trim();
    const translated = labelMap.get(orig);
    if (!translated || translated === orig) continue;
    textEl.textContent =
      mode === "bilingual" ? `${orig} / ${translated}` : translated;
    changed = true;
  }
  return changed;
}

export function syncNcxNavigation(
  info: EpubInspection,
  entries: Map<string, Uint8Array>,
  derivedIdentifier: string,
  labelMap: ReadonlyMap<string, string>,
  mode: TranslationMode,
): void {
  for (const item of info.manifest) {
    if (item.mediaType !== "application/x-dtbncx+xml") continue;
    const raw = entries.get(item.path);
    if (!raw) continue;
    const ncxDoc = ncxXml(raw.toString(), item.path);
    const uidChanged = syncNcxUidMeta(ncxDoc, derivedIdentifier);
    const labelsChanged = syncNcxNavLabels(ncxDoc, labelMap, mode);
    if (uidChanged || labelsChanged) {
      entries.set(item.path, Buffer.from(serialize(ncxDoc), "utf8"));
    }
  }
}
