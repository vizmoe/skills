import path from "node:path";
import { validIsbn } from "../config.js";
import { fail } from "../errors.js";

export type KindleFormat = "mobi6" | "kf8" | "combo-kf8";

export interface ExthMetadata {
  title?: string;
  authors: string[];
  contributors: string[];
  publisher?: string;
  description?: string;
  isbn?: string;
  subjects: string[];
  date?: string;
  language?: string;
  uuid?: string;
  kf8Boundary?: number;
  coverOffset?: number;
}

export interface MobiHeader {
  compression: number;
  textLength: number;
  textRecordCount: number;
  encryption: number;
  encoding: number;
  version: number;
  firstNonBookIndex: number;
  firstImageIndex: number;
  huffIndex: number;
  huffCount: number;
  extraFlags: number;
  fdstIndex: number;
  fdstFlowCount: number;
  ncxIndex: number;
  fragIndex: number;
  skelIndex: number;
  title: string;
  exth: ExthMetadata;
}

export function isKindlePath(file: string): boolean {
  return [".mobi", ".azw3"].includes(path.extname(file).toLowerCase());
}

export function isKindleBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 78 &&
    Buffer.from(bytes.subarray(60, 68)).toString("ascii") === "BOOKMOBI"
  );
}

function stripTrailingEntries(data: Buffer, flags: number): Buffer {
  let end = data.length;
  let f = flags >>> 1;
  while (f > 0) {
    if (f & 1) {
      let size = 0,
        shift = 0,
        p = end;
      while (p > 0) {
        p--;
        const b = data[p];
        size |= (b & 0x7f) << shift;
        shift += 7;
        if (b & 0x80) break;
      }
      end = Math.max(0, end - size);
    }
    f >>>= 1;
  }
  if (flags & 1 && end > 0) {
    const n = (data[end - 1] & 0x03) + 1;
    end = Math.max(0, end - n);
  }
  return data.subarray(0, end);
}

function appendPalmDocBackRef(b: number, b2: number, out: number[]) {
  const pair = ((b << 8) | b2) & 0x3fff;
  const distance = pair >>> 3;
  const length = (pair & 0x07) + 3;
  if (distance === 0 || distance > out.length)
    fail("MOBI_INVALID", "Corrupt PalmDOC LZ77 back-reference");
  for (let j = 0; j < length; j++) out.push(out[out.length - distance]);
}

function consumePalmDocLiteralRun(
  data: Buffer,
  start: number,
  count: number,
  out: number[],
): number {
  const end = Math.min(data.length, start + count);
  let i = start;
  while (i < end) out.push(data[i++]);
  return i;
}

function decompressPalmDoc(data: Buffer): Buffer {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    const b = data[i++];
    if (b === 0x00 || (b >= 0x09 && b <= 0x7f)) {
      out.push(b);
    } else if (b >= 0x01 && b <= 0x08) {
      i = consumePalmDocLiteralRun(data, i, b, out);
    } else if (b >= 0xc0) {
      out.push(0x20, b ^ 0x80);
    } else {
      if (i >= data.length) break;
      appendPalmDocBackRef(b, data[i++], out);
    }
  }
  return Buffer.from(out);
}

interface HuffTables {
  dict1: { codelen: number; term: boolean; maxcode: number }[];
  mincodes: number[];
  maxcodes: number[];
  dictionary: { slice: Buffer; final: boolean }[];
}

function readU32BitWindow(padded: Buffer, bitOffset: number): number {
  const bytePos = bitOffset >>> 3;
  const shift = bitOffset & 7;
  const hi = padded.readUInt32BE(bytePos);
  if (shift === 0) return hi;
  const lo = padded[bytePos + 4];
  return ((hi << shift) | (lo >>> (8 - shift))) >>> 0;
}

function decodeHuffCode(
  dw: number,
  tables: HuffTables,
): { codelen: number; maxcode: number } {
  let { codelen, term, maxcode } = tables.dict1[dw >>> 24];
  if (!term) {
    while (codelen < 32 && dw < tables.mincodes[codelen]) codelen++;
    maxcode = tables.maxcodes[codelen];
  }
  return { codelen, maxcode };
}

function unpackHuffSlice(
  data: Buffer,
  tables: HuffTables,
  chunks: Buffer[],
  depth = 0,
) {
  if (depth > 32) fail("MOBI_INVALID", "HUFF/CDIC recursion limit exceeded");
  let bitsLeft = data.length * 8;
  const padded = Buffer.concat([data, Buffer.alloc(8)]);
  let pos = 0;
  while (bitsLeft > 0) {
    const dw = readU32BitWindow(padded, pos);
    const { codelen, maxcode } = decodeHuffCode(dw, tables);
    if (codelen === 0 || (bitsLeft < codelen && bitsLeft < 8)) break;
    pos += codelen;
    bitsLeft -= codelen;
    const index = (maxcode - dw) >>> (32 - codelen);
    if (index >= tables.dictionary.length)
      fail("MOBI_INVALID", "HUFF/CDIC dictionary index out of bounds");
    const entry = tables.dictionary[index];
    if (entry.final) chunks.push(entry.slice);
    else unpackHuffSlice(entry.slice, tables, chunks, depth + 1);
  }
}

function loadHuffTables(
  records: Buffer[],
  huffIndex: number,
  huffCount: number,
): HuffTables {
  const huff = records[huffIndex];
  if (huff.subarray(0, 4).toString("ascii") !== "HUFF")
    fail("MOBI_INVALID", "Invalid HUFF header");
  const off1 = huff.readUInt32BE(8);
  const off2 = huff.readUInt32BE(12);
  const dict1: HuffTables["dict1"] = [];
  for (let i = 0; i < 256; i++) {
    const v = huff.readUInt32BE(off1 + i * 4);
    const codelen = v & 0x1f;
    const term = (v & 0x80) !== 0;
    let maxcode = v >>> 8;
    if (codelen > 0) maxcode = ((maxcode + 1) << (32 - codelen)) - 1;
    dict1.push({ codelen, term, maxcode: maxcode >>> 0 });
  }
  const mincodes = [0];
  const maxcodes = [0];
  for (let len = 1; len <= 32; len++) {
    const min = huff.readUInt32BE(off2 + (len - 1) * 8);
    const max = huff.readUInt32BE(off2 + (len - 1) * 8 + 4);
    mincodes.push((min << (32 - len)) >>> 0);
    maxcodes.push((((max + 1) << (32 - len)) - 1) >>> 0);
  }
  const dictionary: HuffTables["dictionary"] = [];
  for (let c = 1; c < huffCount; c++) {
    const cdic = records[huffIndex + c];
    if (cdic.subarray(0, 4).toString("ascii") !== "CDIC")
      fail("MOBI_INVALID", "Invalid CDIC record");
    const headerLen = cdic.readUInt32BE(4);
    const numEntries = cdic.readUInt32BE(8);
    const codeLength = cdic.readUInt32BE(12);
    const count = Math.min(numEntries - dictionary.length, 1 << codeLength);
    for (let i = 0; i < count; i++) {
      const off = cdic.readUInt16BE(headerLen + i * 2);
      const blen = cdic.readUInt16BE(headerLen + off);
      const slice = cdic.subarray(
        headerLen + off + 2,
        headerLen + off + 2 + (blen & 0x7fff),
      );
      dictionary.push({ slice, final: (blen & 0x8000) !== 0 });
    }
  }
  return { dict1, mincodes, maxcodes, dictionary };
}

function decompressHuffCdic(
  records: Buffer[],
  textRecords: Buffer[],
  huffIndex: number,
  huffCount: number,
): Buffer {
  if (
    huffIndex === 0xffffffff ||
    huffCount < 2 ||
    huffIndex + huffCount > records.length
  )
    fail("MOBI_INVALID", "Missing HUFF/CDIC dictionary records");
  const tables = loadHuffTables(records, huffIndex, huffCount);
  const chunks: Buffer[] = [];
  for (const rec of textRecords) unpackHuffSlice(rec, tables, chunks);
  return Buffer.concat(chunks);
}

function applyExthRecord(
  meta: ExthMetadata,
  type: number,
  data: Buffer,
  encoding: BufferEncoding,
) {
  if (type === 121 && data.length === 4) {
    meta.kf8Boundary = data.readUInt32BE(0);
    return;
  }
  if (type === 201 && data.length === 4) {
    meta.coverOffset = data.readUInt32BE(0);
    return;
  }
  const value = data.toString(encoding).trim().normalize("NFC");
  if (!value) return;
  switch (type) {
    case 100:
      meta.authors.push(value);
      break;
    case 101:
      meta.publisher = value;
      break;
    case 103:
      meta.description = value;
      break;
    case 104: {
      const digits = value.replace(/[- ]/g, "");
      if (validIsbn(digits)) meta.isbn = digits;
      break;
    }
    case 105:
      meta.subjects.push(value);
      break;
    case 106:
      meta.date = value;
      break;
    case 108:
      if (!/^calibre\b/i.test(value)) meta.contributors.push(value);
      break;
    case 113:
      meta.uuid = value;
      break;
    case 503:
      meta.title = value;
      break;
    case 524:
      meta.language = value;
      break;
  }
}

function parseExth(
  rec0: Buffer,
  offset: number,
  encoding: BufferEncoding,
): ExthMetadata {
  const meta: ExthMetadata = { authors: [], contributors: [], subjects: [] };
  if (
    offset + 12 > rec0.length ||
    rec0.subarray(offset, offset + 4).toString("ascii") !== "EXTH"
  )
    return meta;
  const count = rec0.readUInt32BE(offset + 8);
  let pos = offset + 12;
  for (let i = 0; i < count && pos + 8 <= rec0.length; i++) {
    const type = rec0.readUInt32BE(pos);
    const len = rec0.readUInt32BE(pos + 4);
    if (len < 8 || pos + len > rec0.length) break;
    const data = rec0.subarray(pos + 8, pos + len);
    pos += len;
    applyExthRecord(meta, type, data, encoding);
  }
  return meta;
}

function parseRecord0(rec0: Buffer): MobiHeader {
  if (rec0.length < 132 || rec0.subarray(16, 20).toString("ascii") !== "MOBI")
    fail("MOBI_INVALID", "Missing MOBI header in record 0");
  const compression = rec0.readUInt16BE(0),
    textLength = rec0.readUInt32BE(4),
    textRecordCount = rec0.readUInt16BE(8),
    encryption = rec0.readUInt16BE(12);
  if (encryption !== 0)
    fail(
      "MOBI_ENCRYPTED",
      "Encrypted or DRM-protected Kindle files cannot be converted",
    );
  const headerLength = rec0.readUInt32BE(20),
    encodingNum = rec0.readUInt32BE(28),
    version = rec0.readUInt32BE(36);
  const encoding: BufferEncoding = encodingNum === 1252 ? "latin1" : "utf8";
  const firstNonBookIndex = rec0.readUInt32BE(80),
    fullNameOffset = rec0.readUInt32BE(84),
    fullNameLength = rec0.readUInt32BE(88),
    firstImageIndex = rec0.readUInt32BE(108),
    huffIndex = rec0.readUInt32BE(112),
    huffCount = rec0.readUInt32BE(116),
    exthFlags = rec0.readUInt32BE(128);
  const u32At = (off: number) =>
    16 + headerLength >= off + 4 ? rec0.readUInt32BE(off) : 0xffffffff;
  const extraFlags = 16 + headerLength >= 244 ? rec0.readUInt16BE(242) : 0;
  const fdstIndex = version >= 8 ? u32At(192) : 0xffffffff;
  const fdstFlowCount =
    version >= 8 && u32At(196) !== 0xffffffff ? u32At(196) : 1;
  const ncxIndex = u32At(244);
  const fragIndex = version >= 8 ? u32At(248) : 0xffffffff;
  const skelIndex = version >= 8 ? u32At(252) : 0xffffffff;
  const exth =
    exthFlags & 0x40
      ? parseExth(rec0, 16 + headerLength, encoding)
      : { authors: [], contributors: [], subjects: [] };
  const rawTitle =
    fullNameOffset + fullNameLength <= rec0.length
      ? rec0
          .subarray(fullNameOffset, fullNameOffset + fullNameLength)
          .toString(encoding)
          .trim()
      : "";
  return {
    compression,
    textLength,
    textRecordCount,
    encryption,
    encoding: encodingNum,
    version,
    firstNonBookIndex,
    firstImageIndex,
    huffIndex,
    huffCount,
    extraFlags,
    fdstIndex,
    fdstFlowCount,
    ncxIndex,
    fragIndex,
    skelIndex,
    title: exth.title || rawTitle || "Untitled",
    exth,
  };
}

export function parsePdb(bytes: Uint8Array): Buffer[] {
  if (!isKindleBytes(bytes))
    fail("MOBI_INVALID", "Expected a BOOKMOBI (.mobi or .azw3) container");
  const buf = Buffer.from(bytes);
  const numRecords = buf.readUInt16BE(76);
  if (numRecords < 2 || 78 + numRecords * 8 > buf.length)
    fail("MOBI_INVALID", "Invalid PalmDB record table");
  const offsets: number[] = [];
  for (let i = 0; i < numRecords; i++) {
    const off = buf.readUInt32BE(78 + i * 8);
    if (off >= buf.length || (i > 0 && off < offsets[i - 1]))
      fail("MOBI_INVALID", "Corrupt PalmDB record offset");
    offsets.push(off);
  }
  offsets.push(buf.length);
  return offsets
    .slice(0, numRecords)
    .map((start, i) => buf.subarray(start, offsets[i + 1]));
}

export function selectKindleHeader(records: Buffer[]): {
  primary: MobiHeader;
  header: MobiHeader;
  recordOffset: number;
  format: KindleFormat;
} {
  const primary = parseRecord0(records[0]);
  if (
    primary.version < 8 &&
    primary.exth.kf8Boundary !== undefined &&
    primary.exth.kf8Boundary + 1 < records.length &&
    records[primary.exth.kf8Boundary]
      .subarray(0, 8)
      .toString("ascii")
      .startsWith("BOUNDARY")
  ) {
    const recordOffset = primary.exth.kf8Boundary + 1;
    return {
      primary,
      header: parseRecord0(records[recordOffset]),
      recordOffset,
      format: "combo-kf8",
    };
  }
  return {
    primary,
    header: primary,
    recordOffset: 0,
    format: primary.version >= 8 ? "kf8" : "mobi6",
  };
}

export function decompressKindleText(
  records: Buffer[],
  header: MobiHeader,
  recordOffset: number,
): Buffer {
  if (
    recordOffset + header.textRecordCount >= records.length ||
    header.textRecordCount < 1
  )
    fail("MOBI_INVALID", "Kindle text records exceed container bounds");
  const textSlice = records
    .slice(recordOffset + 1, recordOffset + 1 + header.textRecordCount)
    .map((rec) => stripTrailingEntries(rec, header.extraFlags));
  let rawText: Buffer;
  if (header.compression === 1) rawText = Buffer.concat(textSlice);
  else if (header.compression === 2)
    rawText = Buffer.concat(textSlice.map(decompressPalmDoc));
  else if (header.compression === 17480)
    rawText = decompressHuffCdic(
      records,
      textSlice,
      recordOffset + header.huffIndex,
      header.huffCount,
    );
  else
    fail(
      "MOBI_UNSUPPORTED_COMPRESSION",
      `Unsupported MOBI compression type: ${header.compression}`,
    );
  if (rawText.length > header.textLength && header.textLength > 0)
    return rawText.subarray(0, header.textLength);
  return rawText;
}

export function findImageStartIndex(
  header: MobiHeader,
  primary: MobiHeader,
  recordOffset: number,
  recordCount: number,
): number {
  if (
    header.firstImageIndex !== 0xffffffff &&
    recordOffset + header.firstImageIndex < recordCount
  )
    return recordOffset + header.firstImageIndex;
  if (
    primary.firstImageIndex !== 0xffffffff &&
    primary.firstImageIndex < recordCount
  )
    return primary.firstImageIndex;
  return recordCount;
}

export function sliceFdstFlows(
  records: Buffer[],
  header: MobiHeader,
  recordOffset: number,
  rawText: Buffer,
): Buffer[] {
  if (
    header.fdstIndex === 0xffffffff ||
    recordOffset + header.fdstIndex >= records.length
  )
    return [rawText];
  const fdst = records[recordOffset + header.fdstIndex];
  if (fdst.length < 12 || fdst.subarray(0, 4).toString("ascii") !== "FDST")
    return [rawText];
  const hlen = fdst.readUInt32BE(4);
  const nflows = fdst.readUInt32BE(8);
  const sliced: Buffer[] = [];
  for (let i = 0; i < nflows && hlen + (i + 1) * 8 <= fdst.length; i++) {
    const s = fdst.readUInt32BE(hlen + i * 8);
    const e = fdst.readUInt32BE(hlen + i * 8 + 4);
    if (s <= e && e <= rawText.length) sliced.push(rawText.subarray(s, e));
  }
  return sliced.length ? sliced : [rawText];
}
