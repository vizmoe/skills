import fs from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

export interface OpfSeriesEntry {
  name: string;
  position: string | null;
}

export interface OpfCreditEntry {
  name: string;
  role: string | null;
}

export type OpfCreatorEntry = OpfCreditEntry;

export interface OpfCoverImageItem {
  id: string;
  path: string;
  mediaType: string;
}

export interface OpfMetaCoverEntry {
  content: string;
  path: string | null;
  mediaType: string | null;
}

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface EpubOpfSummary {
  packagePath: string;
  version: string;
  titles: string[];
  creators: string[];
  creatorEntries: OpfCreatorEntry[];
  contributors: string[];
  contributorEntries: OpfCreditEntry[];
  languages: string[];
  series: OpfSeriesEntry[];
  coverImageItems: OpfCoverImageItem[];
  metaCoverEntries: OpfMetaCoverEntry[];
  coverPath: string | null;
  coverDimensions: ImageDimensions | null;
}

interface ZipCentralEntry {
  name: string;
  method: number;
  compressedSize: number;
  localHeaderOffset: number;
}

const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_CENTRAL_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

function findEocdOffset(bytes: Buffer): number {
  const minOffset = Math.max(0, bytes.length - 65_557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (bytes.readUInt32LE(i) === ZIP_EOCD_SIG) {
      const commentLen = bytes.readUInt16LE(i + 20);
      if (i + 22 + commentLen === bytes.length) return i;
    }
  }
  return -1;
}

function indexZipEntries(bytes: Buffer): Map<string, ZipCentralEntry> | null {
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== ZIP_LOCAL_SIG) {
    return null;
  }
  const eocdOffset = findEocdOffset(bytes);
  if (eocdOffset < 0) return null;
  const entryCount = bytes.readUInt16LE(eocdOffset + 10);
  const centralSize = bytes.readUInt32LE(eocdOffset + 12);
  const centralOffset = bytes.readUInt32LE(eocdOffset + 16);
  if (centralOffset + centralSize > bytes.length) return null;

  const entries = new Map<string, ZipCentralEntry>();
  let cursor = centralOffset;
  for (let i = 0; i < entryCount && cursor + 46 <= bytes.length; i++) {
    if (bytes.readUInt32LE(cursor) !== ZIP_CENTRAL_SIG) break;
    const method = bytes.readUInt16LE(cursor + 10);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const nameLen = bytes.readUInt16LE(cursor + 28);
    const extraLen = bytes.readUInt16LE(cursor + 30);
    const commentLen = bytes.readUInt16LE(cursor + 32);
    const localHeaderOffset = bytes.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.length) break;
    const name = bytes.subarray(nameStart, nameEnd).toString("utf8");
    entries.set(name, { name, method, compressedSize, localHeaderOffset });
    cursor = nameEnd + extraLen + commentLen;
  }
  return entries;
}

function readZipEntry(bytes: Buffer, entry: ZipCentralEntry): Buffer | null {
  const pos = entry.localHeaderOffset;
  if (pos + 30 > bytes.length || bytes.readUInt32LE(pos) !== ZIP_LOCAL_SIG) {
    return null;
  }
  const nameLen = bytes.readUInt16LE(pos + 26);
  const extraLen = bytes.readUInt16LE(pos + 28);
  const dataStart = pos + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) return null;
  const slice = bytes.subarray(dataStart, dataEnd);
  if (entry.method === 0) return slice;
  if (entry.method === 8) {
    try {
      return inflateRawSync(slice);
    } catch {
      return null;
    }
  }
  return null;
}

function readJpegDimensions(bytes: Buffer): ImageDimensions | null {
  let pos = 2;
  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    while (pos < bytes.length && bytes[pos] === 0xff) pos += 1;
    if (pos >= bytes.length) break;
    const marker = bytes[pos]!;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 1;
      continue;
    }
    if (pos + 2 >= bytes.length) break;
    const segLen = bytes.readUInt16BE(pos + 1);
    if (segLen < 2) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && pos + 7 < bytes.length) {
      const height = bytes.readUInt16BE(pos + 4);
      const width = bytes.readUInt16BE(pos + 6);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    pos += 1 + segLen;
  }
  return null;
}

function readWebpDimensions(bytes: Buffer): ImageDimensions | null {
  if (bytes.length < 30) return null;
  const chunk = bytes.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X") {
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (
    chunk === "VP8 " &&
    bytes.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))
  ) {
    const width = bytes.readUInt16LE(26) & 0x3fff;
    const height = bytes.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L" && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

export function readImageDimensions(bytes: Buffer): ImageDimensions | null {
  if (bytes.length < 10) return null;
  // PNG
  if (
    bytes.length >= 24 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    return readJpegDimensions(bytes);
  }
  // GIF
  const head6 = bytes.subarray(0, 6).toString("ascii");
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    const width = bytes.readUInt16LE(6);
    const height = bytes.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // WebP
  if (
    bytes.length >= 16 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return readWebpDimensions(bytes);
  }
  return null;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/gu, (_, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&amp;/gu, "&");
}

function parseXmlAttrs(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  for (const match of rawAttrs.matchAll(attrRe)) {
    const key = match[1]!;
    const val = match[2] ?? match[3] ?? "";
    attrs[key] = decodeXmlEntities(val);
  }
  return attrs;
}

function decodeHrefSafe(rawHref: string): string {
  try {
    return decodeURIComponent(rawHref);
  } catch {
    return rawHref;
  }
}

function resolvePackageHref(packagePath: string, href: string): string {
  const dir = path.posix.dirname(packagePath);
  const decoded = decodeHrefSafe(href.split("#")[0] ?? "");
  const joined = dir === "." ? decoded : path.posix.join(dir, decoded);
  return path.posix.normalize(joined).replace(/^\/+/u, "");
}

function extractTagTexts(xmlText: string, localName: string): string[] {
  const re = new RegExp(
    String.raw`<(?:[A-Za-z_][\w.-]*:)?${localName}\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?${localName}\s*>`,
    "gu",
  );
  const results: string[] = [];
  for (const match of xmlText.matchAll(re)) {
    const text = decodeXmlEntities((match[1] ?? "").replace(/<[^>]+>/gu, ""))
      .normalize("NFC")
      .trim();
    if (text) results.push(text);
  }
  return results;
}

interface ParsedMetaTag {
  attrs: Record<string, string>;
  text: string;
}

function extractMetaTags(metadataXml: string): ParsedMetaTag[] {
  const results: ParsedMetaTag[] = [];
  const metaRe =
    /<(?:[A-Za-z_][\w.-]*:)?meta\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?meta\s*>)/gu;
  for (const match of metadataXml.matchAll(metaRe)) {
    const attrs = parseXmlAttrs(match[1] ?? "");
    const text = decodeXmlEntities((match[2] ?? "").replace(/<[^>]+>/gu, ""))
      .normalize("NFC")
      .trim();
    results.push({ attrs, text });
  }
  return results;
}

function buildRefinesMap(metas: ParsedMetaTag[]): Map<string, ParsedMetaTag[]> {
  const refinesMap = new Map<string, ParsedMetaTag[]>();
  for (const meta of metas) {
    const refines = meta.attrs.refines?.trim();
    if (refines?.startsWith("#")) {
      const targetId = refines.slice(1);
      const list = refinesMap.get(targetId) ?? [];
      list.push(meta);
      refinesMap.set(targetId, list);
    }
  }
  return refinesMap;
}

function extractCreditEntries(
  metadataXml: string,
  localName: "creator" | "contributor",
  refinesMap: Map<string, ParsedMetaTag[]>,
): OpfCreditEntry[] {
  const re = new RegExp(
    String.raw`<(?:[A-Za-z_][\w.-]*:)?${localName}\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?${localName}\s*>`,
    "gu",
  );
  const results: OpfCreditEntry[] = [];
  for (const match of metadataXml.matchAll(re)) {
    const attrs = parseXmlAttrs(match[1] ?? "");
    const name = decodeXmlEntities((match[2] ?? "").replace(/<[^>]+>/gu, ""))
      .normalize("NFC")
      .trim();
    if (!name) continue;
    const id = attrs.id?.trim() ?? "";
    const refinements = id ? (refinesMap.get(id) ?? []) : [];
    const refinedRole = refinements
      .find((r) => r.attrs.property === "role")
      ?.text.toLowerCase();
    const attrRole = (attrs["opf:role"] ?? attrs.role ?? "")
      .trim()
      .toLowerCase();
    const role = refinedRole || attrRole || null;
    results.push({ name, role });
  }
  return results;
}

function extractSeriesEntries(
  metas: ParsedMetaTag[],
  refinesMap: Map<string, ParsedMetaTag[]>,
): OpfSeriesEntry[] {
  const series: OpfSeriesEntry[] = [];
  const seen = new Set<string>();
  for (const meta of metas) {
    if (meta.attrs.property !== "belongs-to-collection" || meta.attrs.refines) {
      continue;
    }
    const name = meta.text;
    if (!name) continue;
    const id = meta.attrs.id?.trim() ?? "";
    const refinements = id ? (refinesMap.get(id) ?? []) : [];
    const colType = refinements
      .find((r) => r.attrs.property === "collection-type")
      ?.text.toLowerCase();
    const pos =
      refinements.find((r) => r.attrs.property === "group-position")?.text ??
      null;
    if (colType === "set") continue;
    if (colType === "series" || (colType === undefined && pos !== null)) {
      const dedupeKey = `${name}\0${pos ?? ""}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        series.push({ name, position: pos });
      }
    }
  }
  const calibreName =
    metas
      .find((m) => m.attrs.name === "calibre:series")
      ?.attrs.content?.normalize("NFC")
      .trim() ?? "";
  const calibreIndex =
    metas
      .find((m) => m.attrs.name === "calibre:series_index")
      ?.attrs.content?.normalize("NFC")
      .trim() ?? null;
  if (calibreName) {
    const dedupeKey = `${calibreName}\0${calibreIndex ?? ""}`;
    if (!seen.has(dedupeKey)) {
      series.push({ name: calibreName, position: calibreIndex });
    }
  }
  return series;
}

interface ParsedManifestItem {
  id: string;
  href: string;
  path: string;
  mediaType: string;
  properties: string[];
}

function extractManifestItems(
  manifestXml: string,
  packagePath: string,
): ParsedManifestItem[] {
  const items: ParsedManifestItem[] = [];
  const itemRe = /<(?:[A-Za-z_][\w.-]*:)?item\b([^>]*?)\/?>/gu;
  for (const match of manifestXml.matchAll(itemRe)) {
    const attrs = parseXmlAttrs(match[1] ?? "");
    const id = attrs.id?.trim() ?? "";
    const href = attrs.href?.trim() ?? "";
    if (!id || !href) continue;
    items.push({
      id,
      href,
      path: resolvePackageHref(packagePath, href),
      mediaType: attrs["media-type"]?.trim() ?? "",
      properties: (attrs.properties ?? "").split(/\s+/u).filter(Boolean),
    });
  }
  return items;
}

function parseOpfXml(
  opfXml: string,
  packagePath: string,
): Omit<EpubOpfSummary, "coverDimensions"> {
  const cleaned = opfXml.replace(/<!--[\s\S]*?-->/gu, "");
  const pkgMatch = /<(?:[A-Za-z_][\w.-]*:)?package\b([^>]*)>/u.exec(cleaned);
  const version = parseXmlAttrs(pkgMatch?.[1] ?? "").version?.trim() ?? "";

  const metaSection =
    /<(?:[A-Za-z_][\w.-]*:)?metadata\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?metadata\s*>/u.exec(
      cleaned,
    )?.[1] ?? "";
  const manifestSection =
    /<(?:[A-Za-z_][\w.-]*:)?manifest\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?manifest\s*>/u.exec(
      cleaned,
    )?.[1] ?? "";

  const titles = extractTagTexts(metaSection, "title");
  const languages = extractTagTexts(metaSection, "language");
  const metas = extractMetaTags(metaSection);
  const refinesMap = buildRefinesMap(metas);
  const creatorEntries = extractCreditEntries(
    metaSection,
    "creator",
    refinesMap,
  );
  const creators = creatorEntries.map((entry) => entry.name);
  const contributorEntries = extractCreditEntries(
    metaSection,
    "contributor",
    refinesMap,
  );
  const contributors = contributorEntries.map((entry) => entry.name);
  const series = extractSeriesEntries(metas, refinesMap);
  const manifestItems = extractManifestItems(manifestSection, packagePath);
  const byId = new Map(manifestItems.map((item) => [item.id, item]));

  const coverImageItems: OpfCoverImageItem[] = manifestItems
    .filter((item) => item.properties.includes("cover-image"))
    .map((item) => ({
      id: item.id,
      path: item.path,
      mediaType: item.mediaType,
    }));

  const metaCoverEntries: OpfMetaCoverEntry[] = metas
    .filter((m) => m.attrs.name === "cover")
    .map((m) => {
      const content = m.attrs.content?.trim() ?? "";
      const target = byId.get(content);
      return {
        content,
        path: target?.path ?? null,
        mediaType: target?.mediaType ?? null,
      };
    });

  const coverPath =
    coverImageItems.find((i) => i.mediaType.startsWith("image/"))?.path ??
    metaCoverEntries.find(
      (m) => Boolean(m.path) && Boolean(m.mediaType?.startsWith("image/")),
    )?.path ??
    null;

  return {
    packagePath,
    version,
    titles,
    creators,
    creatorEntries,
    contributors,
    contributorEntries,
    languages,
    series,
    coverImageItems,
    metaCoverEntries,
    coverPath,
  };
}

export async function inspectEpubOpf(
  filePath: string,
): Promise<EpubOpfSummary | null> {
  const bytes = await fs.readFile(path.resolve(filePath)).catch(() => null);
  if (!bytes) return null;
  const entries = indexZipEntries(bytes);
  if (!entries) return null;

  const containerEntry = entries.get("META-INF/container.xml");
  if (!containerEntry) return null;
  const containerBuf = readZipEntry(bytes, containerEntry);
  if (!containerBuf) return null;

  const containerXml = containerBuf
    .toString("utf8")
    .replace(/<!--[\s\S]*?-->/gu, "");
  const rootfileMatch = /<(?:[A-Za-z_][\w.-]*:)?rootfile\b([^>]*?)\/?>/u.exec(
    containerXml,
  );
  const fullPath = parseXmlAttrs(rootfileMatch?.[1] ?? "")["full-path"]?.trim();
  if (!fullPath) return null;

  const normalizedOpfPath = path.posix.normalize(fullPath).replace(/^\/+/u, "");
  const opfEntry = entries.get(normalizedOpfPath);
  if (!opfEntry) return null;
  const opfBuf = readZipEntry(bytes, opfEntry);
  if (!opfBuf) return null;

  const parsed = parseOpfXml(opfBuf.toString("utf8"), normalizedOpfPath);
  let coverDimensions: ImageDimensions | null = null;
  if (parsed.coverPath) {
    const coverEntry = entries.get(parsed.coverPath);
    if (coverEntry) {
      const coverBytes = readZipEntry(bytes, coverEntry);
      if (coverBytes) {
        coverDimensions = readImageDimensions(coverBytes);
      }
    }
  }

  return { ...parsed, coverDimensions };
}
