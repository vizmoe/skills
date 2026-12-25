import { unpack, type ZipEntry } from "./zip.js";
import type { Document as XmlDocument } from "@xmldom/xmldom";
import { xml, contentXml, elements, attr, NS } from "./xml.js";
import { fail } from "./errors.js";
import { localTarget } from "./paths.js";
import { sha256 } from "./hash.js";
import { scriptingDocuments } from "./epub-notes.js";
import type { EpubInspection, ManifestItem } from "./epub-types.js";

export type { ManifestItem, EpubInspection } from "./epub-types.js";

export interface InspectOptions {
  skipDocuments?: boolean;
  stripBom?: boolean;
  skipRemoteResources?: boolean;
}

function decodeXmlBytes(bytes: Uint8Array, stripBom?: boolean): string {
  const text = Buffer.from(bytes).toString("utf8");
  return stripBom ? text.replace(/^\uFEFF/u, "") : text;
}

function isErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function parseManifestDocuments(
  manifest: ManifestItem[],
  entries: Map<string, ZipEntry>,
  stripBom?: boolean,
): Map<string, XmlDocument> {
  const documents = new Map<string, XmlDocument>();
  for (const item of manifest) {
    if (
      (item.mediaType === "application/xhtml+xml" ||
        item.href.endsWith(".xhtml") ||
        item.href.endsWith(".html")) &&
      entries.has(item.path)
    ) {
      documents.set(
        item.path,
        contentXml(
          decodeXmlBytes(entries.get(item.path)!.bytes, stripBom),
          item.path,
        ),
      );
    }
  }
  return documents;
}

function isFixedLayoutPackage(packageDocument: XmlDocument): boolean {
  return (
    elements(packageDocument, "meta", NS.opf).some(
      (m) =>
        attr(m, "property") === "rendition:layout" &&
        m.textContent === "pre-paginated",
    ) ||
    elements(packageDocument, "itemref", NS.opf).some((el) =>
      attr(el, "properties").includes("pre-paginated"),
    )
  );
}

function hasUnsupportedEncryption(
  entries: Map<string, ZipEntry>,
  stripBom?: boolean,
): boolean {
  const encryptionEntry = entries.get("META-INF/encryption.xml");
  if (!encryptionEntry) return false;
  const encryption = xml(
    decodeXmlBytes(encryptionEntry.bytes, stripBom),
    "encryption.xml",
  );
  const methods = elements(encryption, "EncryptionMethod").map((el) =>
    attr(el, "Algorithm"),
  );
  return (
    !methods.length ||
    methods.some((m) => ![NS.epubEmbedding, NS.adobeEncryption].includes(m))
  );
}

function detectUnsupportedFeatures(params: {
  rootfileCount: number;
  packageDocument: XmlDocument;
  entries: Map<string, ZipEntry>;
  manifest: ManifestItem[];
  documents: Map<string, XmlDocument>;
  skipDocuments?: boolean;
  stripBom?: boolean;
}): string[] {
  const unsupported: string[] = [];
  if (params.rootfileCount > 1) unsupported.push("multiple-renditions");
  if (isFixedLayoutPackage(params.packageDocument))
    unsupported.push("fixed-layout");
  if (
    !params.skipDocuments &&
    scriptingDocuments({
      manifest: params.manifest,
      documents: params.documents,
    }).length
  )
    unsupported.push("interactive-content");
  if (hasUnsupportedEncryption(params.entries, params.stripBom))
    unsupported.push("encrypted-content");
  return unsupported;
}

export function inspectEntries(
  bytes: Uint8Array,
  entries: Map<string, ZipEntry>,
  options: InspectOptions = {},
): EpubInspection {
  const container = entries.get("META-INF/container.xml");
  if (!container) fail("OCF_CONTAINER", "Missing container.xml");
  const rootfiles = elements(
    xml(decodeXmlBytes(container.bytes, options.stripBom), "container.xml"),
    "rootfile",
    NS.container,
  );
  if (!rootfiles.length) fail("OCF_ROOTFILE", "No package document");
  const packagePath = attr(rootfiles[0], "full-path");
  const packageEntry = entries.get(packagePath);
  if (!packageEntry) fail("OPF_MISSING", "Package rootfile does not exist");
  const packageDocument = xml(
    decodeXmlBytes(packageEntry.bytes, options.stripBom),
    packagePath,
  );
  const manifest: ManifestItem[] = [];
  for (const el of elements(packageDocument, "item", NS.opf)) {
    const href = attr(el, "href");
    let resolvedPath: string;
    try {
      resolvedPath = localTarget(packagePath, href).path;
    } catch (error) {
      if (
        options.skipRemoteResources &&
        isErrorCode(error, "REMOTE_RESOURCE")
      ) {
        continue;
      }
      throw error;
    }
    manifest.push({
      id: attr(el, "id"),
      href,
      path: resolvedPath,
      mediaType: attr(el, "media-type"),
      properties: attr(el, "properties").split(/\s+/).filter(Boolean),
    });
  }
  const spine = elements(packageDocument, "itemref", NS.opf).map((el) =>
    attr(el, "idref"),
  );
  const documents = options.skipDocuments
    ? new Map<string, XmlDocument>()
    : parseManifestDocuments(manifest, entries, options.stripBom);
  const unsupported = detectUnsupportedFeatures({
    rootfileCount: rootfiles.length,
    packageDocument,
    entries,
    manifest,
    documents,
    skipDocuments: options.skipDocuments,
    stripBom: options.stripBom,
  });
  return {
    sha256: sha256(bytes),
    entries,
    packagePath,
    packageDocument,
    manifest,
    spine,
    documents,
    version: attr(packageDocument.documentElement!, "version"),
    language:
      elements(packageDocument, "language", NS.dc)[0]?.textContent ?? "",
    title: elements(packageDocument, "title", NS.dc)[0]?.textContent ?? "",
    unsupported,
  };
}

export function inspectBytes(
  bytes: Uint8Array,
  strict = false,
  options: InspectOptions = {},
): EpubInspection {
  const entries = unpack(bytes, { strictOcf: strict });
  return inspectEntries(bytes, entries, options);
}
