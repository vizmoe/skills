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
    if (matches.length > 0) {
      const startOffset = Number(matches[matches.length - 1][1]);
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
      if (isLatest) this.usesXrefStream = false;
      tok.readValue();
      while (tok.pos < this.buf.length) {
        tok.skipWsAndComments();
        if (tok.peekWord() === "trailer") {
          tok.readValue();
          const tr = asDict(tok.readValue());
          if (tr) {
            this.mergeTrailer(tr);
            const xrefStm = asNum(dictGet(tr, "XRefStm"));
            if (xrefStm !== undefined)
              this.parseXrefChain(xrefStm, visited, false);
            const prev = asNum(dictGet(tr, "Prev"));
            if (prev !== undefined) this.parseXrefChain(prev, visited, false);
          }
          break;
        }
        const first = tok.readValue();
        const count = tok.readValue();
        if (typeof first !== "number" || typeof count !== "number") break;
        for (let i = 0; i < count; i++) {
          const off = tok.readValue();
          const gen = tok.readValue();
          const flag = asName(tok.readValue());
          if (typeof off !== "number" || typeof gen !== "number" || !flag)
            break;
          const objNum = first + i;
          if (flag === "n" && !this.xref.has(objNum)) {
            this.xref.set(objNum, { type: "uncompressed", offset: off, gen });
          }
        }
      }
      return;
    }

    const parsed = this.readIndirectAt(offset);
    if (
      !parsed ||
      typeof parsed.val !== "object" ||
      parsed.val === null ||
      Array.isArray(parsed.val) ||
      parsed.val.kind !== "stream"
    ) {
      return;
    }
    if (isLatest) this.usesXrefStream = true;
    const dict = parsed.val.dict;
    this.mergeTrailer(dict);
    const decoded = this.decodeStream(parsed.val);
    const wArr = asArr(dictGet(dict, "W"))?.map((x) => Number(x)) ?? [];
    if (wArr.length === 3) {
      const [w0, w1, w2] = wArr;
      const entryLen = w0 + w1 + w2;
      const size = asNum(dictGet(dict, "Size")) ?? 0;
      const idxArr = asArr(dictGet(dict, "Index"))?.map((x) => Number(x)) ?? [
        0,
        size,
      ];
      let ptr = 0;
      const readInt = (len: number) => {
        let v = 0;
        for (let b = 0; b < len; b++) v = v * 256 + (decoded[ptr++] ?? 0);
        return v;
      };
      for (let s = 0; s + 1 < idxArr.length; s += 2) {
        const startObj = idxArr[s];
        const subCount = idxArr[s + 1];
        for (let i = 0; i < subCount && ptr + entryLen <= decoded.length; i++) {
          const t = w0 === 0 ? 1 : readInt(w0);
          const f1 = readInt(w1);
          const f2 = w2 === 0 ? 0 : readInt(w2);
          const objNum = startObj + i;
          if (!this.xref.has(objNum)) {
            if (t === 1) {
              this.xref.set(objNum, {
                type: "uncompressed",
                offset: f1,
                gen: f2,
              });
            } else if (t === 2) {
              this.xref.set(objNum, {
                type: "compressed",
                objStm: f1,
                index: f2,
              });
            }
          }
        }
      }
    }
    const prev = asNum(dictGet(dict, "Prev"));
    if (prev !== undefined) this.parseXrefChain(prev, visited, false);
  }

  private fallbackScanObjects(): void {
    const text = this.buf.toString("latin1");
    const objRegex = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj\b/g;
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
      const saved = tok.pos;
      tok.skipWsAndComments();
      if (
        this.buf.subarray(tok.pos, tok.pos + 6).toString("latin1") === "stream"
      ) {
        tok.pos += 6;
        if (this.buf[tok.pos] === 0x0d && this.buf[tok.pos + 1] === 0x0a)
          tok.pos += 2;
        else if (this.buf[tok.pos] === 0x0a || this.buf[tok.pos] === 0x0d)
          tok.pos += 1;
        const lenVal = this.resolve(dictGet(val, "Length"));
        let streamEnd = -1;
        if (
          typeof lenVal === "number" &&
          lenVal >= 0 &&
          tok.pos + lenVal <= this.buf.length
        ) {
          const after = this.buf
            .subarray(
              tok.pos + lenVal,
              Math.min(this.buf.length, tok.pos + lenVal + 32),
            )
            .toString("latin1");
          if (/^\s*endstream\b/.test(after)) streamEnd = tok.pos + lenVal;
        }
        if (streamEnd < 0) {
          const marker = this.buf.indexOf("endstream", tok.pos, "latin1");
          streamEnd = marker >= 0 ? marker : this.buf.length;
          while (
            streamEnd > tok.pos &&
            (this.buf[streamEnd - 1] === 0x0a ||
              this.buf[streamEnd - 1] === 0x0d)
          ) {
            streamEnd--;
          }
        }
        return {
          num,
          gen,
          val: {
            kind: "stream",
            dict: val,
            rawData: this.buf.subarray(tok.pos, streamEnd),
          },
        };
      }
      tok.pos = saved;
    }
    return { num, gen, val: val ?? null };
  }

  getObject(num: number, seen = new Set<number>()): PdfVal {
    if (this.cache.has(num)) return this.cache.get(num)!;
    if (seen.has(num)) return null;
    seen.add(num);
    const entry = this.xref.get(num);
    if (!entry) return null;
    if (entry.type === "uncompressed") {
      const val = this.readIndirectAt(entry.offset)?.val ?? null;
      this.cache.set(num, val);
      return val;
    }
    let stmMap = this.objStmCache.get(entry.objStm);
    if (!stmMap) {
      stmMap = new Map();
      this.objStmCache.set(entry.objStm, stmMap);
      const stmObj = this.getObject(entry.objStm, seen);
      if (
        stmObj &&
        typeof stmObj === "object" &&
        !Array.isArray(stmObj) &&
        stmObj.kind === "stream"
      ) {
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
      }
    }
    const val = stmMap.get(num) ?? null;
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

  decodeStream(stream: PdfStream): Buffer {
    const filterVal = this.resolve(dictGet(stream.dict, "Filter"));
    const parmsVal = this.resolve(dictGet(stream.dict, "DecodeParms"));
    const filters = Array.isArray(filterVal)
      ? filterVal.map((f) => asName(this.resolve(f)) ?? "")
      : filterVal
        ? [asName(filterVal) ?? ""]
        : [];
    const parmsList = Array.isArray(parmsVal)
      ? parmsVal.map((p) => asDict(this.resolve(p)))
      : [asDict(parmsVal)];

    let data: Buffer = Buffer.from(stream.rawData);
    for (let i = 0; i < filters.length; i++) {
      const f = filters[i];
      if (!f) continue;
      if (f === "FlateDecode" || f === "Fl") {
        try {
          data = zlib.inflateSync(data);
        } catch {
          try {
            data = zlib.inflateRawSync(data);
          } catch {
            return data;
          }
        }
        const parms = parmsList[i];
        const predictor = asNum(dictGet(parms, "Predictor")) ?? 1;
        if (predictor > 1) {
          data = applyPngPredictor(
            data,
            predictor,
            asNum(dictGet(parms, "Columns")) ?? 1,
            asNum(dictGet(parms, "Colors")) ?? 1,
            asNum(dictGet(parms, "BitsPerComponent")) ?? 8,
          );
        }
      } else if (f === "ASCIIHexDecode" || f === "AHx") {
        const clean = data
          .toString("latin1")
          .replace(/\s+/g, "")
          .replace(/>.*$/, "");
        data = Buffer.from(clean.length % 2 ? clean + "0" : clean, "hex");
      } else if (f === "ASCII85Decode" || f === "A85") {
        data = ascii85Decode(data);
      }
    }
    return data;
  }
}
