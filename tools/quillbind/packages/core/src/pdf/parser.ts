import path from "node:path";
import zlib from "node:zlib";
import { fail } from "../errors.js";
import {
  PdfTokenizer,
  applyPngPredictor,
  asArr,
  asDict,
  asName,
  asNum,
  asRef,
  ascii85Decode,
  dictGet,
  type PdfDict,
  type PdfStream,
  type PdfVal,
  type XrefEntry,
} from "./tokenizer.js";

export function isPdfPath(file: string): boolean {
  return path.extname(file).toLowerCase() === ".pdf";
}

export function isPdfBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  return head.includes("%PDF-");
}

/**
 * Normalize Kangxi radicals (U+2F00..U+2FDF), CJK compatibility ideographs,
 * and Latin typographic ligatures via NFKC while preserving fullwidth CJK
 * punctuation and circled footnote markers.
 */
export function normalizeExtractedPdfText(text: string): string {
  return text.replace(
    /[\u2F00-\u2FDF\uF900-\uFAFF\uFB00-\uFB06\u{2F800}-\u{2FA1F}]/gu,
    (ch) => ch.normalize("NFKC"),
  );
}

function asStream(val: PdfVal | undefined): PdfStream | undefined {
  return val &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    val.kind === "stream"
    ? val
    : undefined;
}

function readBigEndianInt(buf: Buffer, offset: number, len: number): number {
  let v = 0;
  for (let b = 0; b < len; b++) v = v * 256 + (buf[offset + b] ?? 0);
  return v;
}

function inflateFlateData(data: Buffer): Buffer | undefined {
  try {
    return zlib.inflateSync(data);
  } catch {
    try {
      return zlib.inflateRawSync(data);
    } catch {
      return undefined;
    }
  }
}

function decodeFlateStream(
  data: Buffer,
  parms: PdfDict | undefined,
): Buffer | undefined {
  const inflated = inflateFlateData(data);
  if (!inflated) return undefined;
  const predictor = asNum(dictGet(parms, "Predictor")) ?? 1;
  if (predictor <= 1) return inflated;
  return applyPngPredictor(
    inflated,
    predictor,
    asNum(dictGet(parms, "Columns")) ?? 1,
    asNum(dictGet(parms, "Colors")) ?? 1,
    asNum(dictGet(parms, "BitsPerComponent")) ?? 8,
  );
}

function decodeAsciiHex(data: Buffer): Buffer {
  const stripped = data.toString("latin1").replace(/\s+/g, "");
  const eodIdx = stripped.indexOf(">");
  const clean = eodIdx >= 0 ? stripped.slice(0, eodIdx) : stripped;
  return Buffer.from(clean.length % 2 ? clean + "0" : clean, "hex");
}

export class PdfDocumentParser {
  readonly buf: Buffer;
  readonly version: string;
  readonly xref = new Map<number, XrefEntry>();
  readonly cache = new Map<number, PdfVal>();
  readonly objStmCache = new Map<number, Map<number, PdfVal>>();
  trailer: PdfDict = { kind: "dict", entries: new Map() };
  maxObjNum = 0;
  startXrefOffset = 0;
  usesXrefStream = false;

  constructor(bytes: Uint8Array) {
    this.buf = Buffer.from(bytes);
    const headerSlice = this.buf
      .subarray(0, Math.min(1024, this.buf.length))
      .toString("latin1");
    const m = /%PDF-(\d+\.\d+)/.exec(headerSlice);
    if (!m) fail("PDF_INVALID", "File does not contain a valid %PDF- header");
    this.version = m[1];
    this.loadStructure();
    for (const num of this.xref.keys()) {
      if (num > this.maxObjNum) this.maxObjNum = num;
    }
    if (dictGet(this.trailer, "Encrypt") !== undefined) {
      fail(
        "PDF_ENCRYPTED",
        "Encrypted or DRM-protected PDFs are not supported",
      );
    }
  }

  private loadStructure(): void {
    const tailLen = Math.min(this.buf.length, 4096);
    const tail = this.buf
      .subarray(this.buf.length - tailLen)
      .toString("latin1");
    const matches = [...tail.matchAll(/startxref\s+(\d+)/g)];
    const lastMatch = matches.at(-1);
    if (lastMatch) {
      const startOffset = Number(lastMatch[1]);
      if (startOffset > 0 && startOffset < this.buf.length) {
        this.startXrefOffset = startOffset;
        try {
          this.parseXrefChain(startOffset, new Set(), true);
          if (this.xref.size > 0 && dictGet(this.trailer, "Root")) return;
        } catch (err) {
          if ((err as { code?: string }).code === "PDF_ENCRYPTED") throw err;
        }
      }
    }
    this.fallbackScanObjects();
  }

  private mergeTrailer(tr: PdfDict): void {
    if (this.trailer.entries.size === 0) {
      this.trailer = tr;
      return;
    }
    for (const [k, v] of tr.entries) {
      if (!this.trailer.entries.has(k)) this.trailer.entries.set(k, v);
    }
  }

  private parseXrefChain(
    offset: number,
    visited: Set<number>,
    isLatest: boolean,
  ): void {
    if (visited.has(offset) || offset < 0 || offset >= this.buf.length) return;
    visited.add(offset);
    const tok = new PdfTokenizer(this.buf, offset);
    if (tok.peekWord() === "xref") {
      this.parseXrefTable(tok, visited, isLatest);
      return;
    }
    this.parseXrefStream(offset, visited, isLatest);
  }

  private parseXrefTable(
    tok: PdfTokenizer,
    visited: Set<number>,
    isLatest: boolean,
  ): void {
    if (isLatest) this.usesXrefStream = false;
    tok.readValue();
    while (tok.pos < this.buf.length) {
      tok.skipWsAndComments();
      if (tok.peekWord() === "trailer") {
        this.parseXrefTrailer(tok, visited);
        break;
      }
      if (!this.parseXrefSubsection(tok)) break;
    }
  }

  private parseXrefTrailer(tok: PdfTokenizer, visited: Set<number>): void {
    tok.readValue();
    const tr = asDict(tok.readValue());
    if (!tr) return;
    this.mergeTrailer(tr);
    const xrefStm = asNum(dictGet(tr, "XRefStm"));
    if (xrefStm !== undefined) this.parseXrefChain(xrefStm, visited, false);
    const prev = asNum(dictGet(tr, "Prev"));
    if (prev !== undefined) this.parseXrefChain(prev, visited, false);
  }

  private parseXrefSubsection(tok: PdfTokenizer): boolean {
    const first = tok.readValue();
    const count = tok.readValue();
    if (typeof first !== "number" || typeof count !== "number") return false;
    for (let i = 0; i < count; i++) {
      const off = tok.readValue();
      const gen = tok.readValue();
      const flag = asName(tok.readValue());
      if (typeof off !== "number" || typeof gen !== "number" || !flag) break;
      const objNum = first + i;
      if (flag === "n" && !this.xref.has(objNum)) {
        this.xref.set(objNum, { type: "uncompressed", offset: off, gen });
      }
    }
    return true;
  }

  private parseXrefStream(
    offset: number,
    visited: Set<number>,
    isLatest: boolean,
  ): void {
    const stream = asStream(this.readIndirectAt(offset)?.val);
    if (!stream) return;
    if (isLatest) this.usesXrefStream = true;
    const dict = stream.dict;
    this.mergeTrailer(dict);
    const decoded = this.decodeStream(stream);
    const wArr = asArr(dictGet(dict, "W"))?.map(Number) ?? [];
    if (wArr.length === 3) {
      const size = asNum(dictGet(dict, "Size")) ?? 0;
      const idxArr = asArr(dictGet(dict, "Index"))?.map(Number) ?? [0, size];
      this.parseXrefStreamEntries(decoded, [wArr[0], wArr[1], wArr[2]], idxArr);
    }
    const prev = asNum(dictGet(dict, "Prev"));
    if (prev !== undefined) this.parseXrefChain(prev, visited, false);
  }

  private parseXrefStreamEntries(
    decoded: Buffer,
    widths: [number, number, number],
    idxArr: number[],
  ): void {
    const [w0, w1, w2] = widths;
    const entryLen = w0 + w1 + w2;
    let ptr = 0;
    for (let s = 0; s + 1 < idxArr.length; s += 2) {
      const startObj = idxArr[s];
      const subCount = idxArr[s + 1];
      for (let i = 0; i < subCount && ptr + entryLen <= decoded.length; i++) {
        const t = w0 === 0 ? 1 : readBigEndianInt(decoded, ptr, w0);
        const f1 = readBigEndianInt(decoded, ptr + w0, w1);
        const f2 = w2 === 0 ? 0 : readBigEndianInt(decoded, ptr + w0 + w1, w2);
        ptr += entryLen;
        this.recordXrefStreamEntry(startObj + i, t, f1, f2);
      }
    }
  }

  private recordXrefStreamEntry(
    objNum: number,
    type: number,
    f1: number,
    f2: number,
  ): void {
    if (this.xref.has(objNum)) return;
    if (type === 1) {
      this.xref.set(objNum, { type: "uncompressed", offset: f1, gen: f2 });
    } else if (type === 2) {
      this.xref.set(objNum, { type: "compressed", objStm: f1, index: f2 });
    }
  }

  private fallbackScanObjects(): void {
    const text = this.buf.toString("latin1");
    const objRegex = /(?:^|\s)(\d+)\s+(\d+)\s+obj\b/g;
    let match: RegExpExecArray | null;
    while ((match = objRegex.exec(text)) !== null) {
      const lead =
        match[0].startsWith("\r") ||
        match[0].startsWith("\n") ||
        match[0].startsWith(" ")
          ? 1
          : 0;
      const offset = match.index + lead;
      this.xref.set(Number(match[1]), {
        type: "uncompressed",
        offset,
        gen: Number(match[2]),
      });
    }
    const trailerIdx = text.lastIndexOf("trailer");
    if (trailerIdx >= 0) {
      const tok = new PdfTokenizer(this.buf, trailerIdx);
      tok.readValue();
      const tr = asDict(tok.readValue());
      if (tr) this.trailer = tr;
    }
    if (!dictGet(this.trailer, "Root")) {
      for (const [num] of this.xref) {
        const d = asDict(this.getObject(num));
        if (asName(dictGet(d, "Type")) === "Catalog") {
          this.trailer.entries.set("Root", { kind: "ref", num, gen: 0 });
          break;
        }
      }
    }
    if (!dictGet(this.trailer, "Root")) {
      fail("PDF_INVALID", "PDF catalog (/Root) is missing or unreadable");
    }
  }

  private resolveStreamEnd(start: number, dict: PdfDict): number {
    const lenVal = this.resolve(dictGet(dict, "Length"));
    if (
      typeof lenVal === "number" &&
      lenVal >= 0 &&
      start + lenVal <= this.buf.length
    ) {
      const after = this.buf
        .subarray(
          start + lenVal,
          Math.min(this.buf.length, start + lenVal + 32),
        )
        .toString("latin1");
      if (/^\s*endstream\b/.test(after)) return start + lenVal;
    }
    const marker = this.buf.indexOf("endstream", start, "latin1");
    let streamEnd = marker >= 0 ? marker : this.buf.length;
    while (
      streamEnd > start &&
      (this.buf[streamEnd - 1] === 0x0a || this.buf[streamEnd - 1] === 0x0d)
    ) {
      streamEnd--;
    }
    return streamEnd;
  }

  private readOptionalStream(
    tok: PdfTokenizer,
    dict: PdfDict,
  ): PdfStream | undefined {
    const saved = tok.pos;
    tok.skipWsAndComments();
    if (
      this.buf.subarray(tok.pos, tok.pos + 6).toString("latin1") !== "stream"
    ) {
      tok.pos = saved;
      return undefined;
    }
    tok.pos += 6;
    if (this.buf[tok.pos] === 0x0d && this.buf[tok.pos + 1] === 0x0a) {
      tok.pos += 2;
    } else if (this.buf[tok.pos] === 0x0a || this.buf[tok.pos] === 0x0d) {
      tok.pos += 1;
    }
    const streamEnd = this.resolveStreamEnd(tok.pos, dict);
    return {
      kind: "stream",
      dict,
      rawData: this.buf.subarray(tok.pos, streamEnd),
    };
  }

  private readIndirectAt(
    offset: number,
  ): { num: number; gen: number; val: PdfVal } | undefined {
    const tok = new PdfTokenizer(this.buf, offset);
    const num = tok.readValue();
    const gen = tok.readValue();
    const kw = tok.readValue();
    if (
      typeof num !== "number" ||
      typeof gen !== "number" ||
      asName(kw) !== "obj"
    ) {
      return undefined;
    }
    const val = tok.readValue();
    if (
      val &&
      typeof val === "object" &&
      !Array.isArray(val) &&
      val.kind === "dict"
    ) {
      const stream = this.readOptionalStream(tok, val);
      if (stream) return { num, gen, val: stream };
    }
    return { num, gen, val: val ?? null };
  }

  private loadObjectStream(
    objStmNum: number,
    seen: Set<number>,
  ): Map<number, PdfVal> {
    const cached = this.objStmCache.get(objStmNum);
    if (cached) return cached;
    const stmMap = new Map<number, PdfVal>();
    this.objStmCache.set(objStmNum, stmMap);
    const stmObj = asStream(this.getObject(objStmNum, seen));
    if (!stmObj) return stmMap;
    const decoded = this.decodeStream(stmObj);
    const n = asNum(this.resolve(dictGet(stmObj.dict, "N"))) ?? 0;
    const first = asNum(this.resolve(dictGet(stmObj.dict, "First"))) ?? 0;
    const headerTok = new PdfTokenizer(decoded.subarray(0, first), 0);
    const pairs: { objNum: number; relOffset: number }[] = [];
    for (let i = 0; i < n; i++) {
      const on = headerTok.readValue();
      const off = headerTok.readValue();
      if (typeof on === "number" && typeof off === "number") {
        pairs.push({ objNum: on, relOffset: off });
      }
    }
    for (const pair of pairs) {
      const bodyTok = new PdfTokenizer(decoded, first + pair.relOffset);
      stmMap.set(pair.objNum, bodyTok.readValue() ?? null);
    }
    return stmMap;
  }

  getObject(num: number, seen = new Set<number>()): PdfVal {
    if (this.cache.has(num)) return this.cache.get(num)!;
    if (seen.has(num)) return null;
    seen.add(num);
    const entry = this.xref.get(num);
    if (!entry) return null;
    const val =
      entry.type === "uncompressed"
        ? (this.readIndirectAt(entry.offset)?.val ?? null)
        : (this.loadObjectStream(entry.objStm, seen).get(num) ?? null);
    this.cache.set(num, val);
    return val;
  }

  resolve(
    val: PdfVal | undefined,
    seen = new Set<number>(),
  ): PdfVal | undefined {
    const ref = asRef(val);
    return ref ? this.getObject(ref.num, seen) : val;
  }

  private resolveStreamFilters(filterVal: PdfVal | undefined): string[] {
    if (Array.isArray(filterVal)) {
      return filterVal.map((f) => asName(this.resolve(f)) ?? "");
    }
    if (!filterVal) return [];
    return [asName(filterVal) ?? ""];
  }

  decodeStream(stream: PdfStream): Buffer {
    const filterVal = this.resolve(dictGet(stream.dict, "Filter"));
    const parmsVal = this.resolve(dictGet(stream.dict, "DecodeParms"));
    const filters = this.resolveStreamFilters(filterVal);
    const parmsList = Array.isArray(parmsVal)
      ? parmsVal.map((p) => asDict(this.resolve(p)))
      : [asDict(parmsVal)];

    let data: Buffer = Buffer.from(stream.rawData);
    for (let i = 0; i < filters.length; i++) {
      switch (filters[i]) {
        case "FlateDecode":
        case "Fl": {
          const decoded = decodeFlateStream(data, parmsList[i]);
          if (!decoded) return data;
          data = decoded;
          break;
        }
        case "ASCIIHexDecode":
        case "AHx":
          data = decodeAsciiHex(data);
          break;
        case "ASCII85Decode":
        case "A85":
          data = ascii85Decode(data);
          break;
        default:
          break;
      }
    }
    return data;
  }
}
