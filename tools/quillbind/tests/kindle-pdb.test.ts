import { describe, expect, it } from "vitest";
import {
  decompressKindleText,
  findImageStartIndex,
  isKindleBytes,
  isKindlePath,
  parsePdb,
  selectKindleHeader,
  sliceFdstFlows,
} from "../packages/core/src/kindle/pdb.js";

function buildPdb(records: Buffer[]): Buffer {
  const headerLen = 78 + records.length * 8;
  const header = Buffer.alloc(headerLen);
  Buffer.from("BOOKMOBI", "ascii").copy(header, 60);
  header.writeUInt16BE(records.length, 76);
  let offset = headerLen;
  for (let i = 0; i < records.length; i++) {
    header.writeUInt32BE(offset, 78 + i * 8);
    offset += records[i]!.length;
  }
  return Buffer.concat([header, ...records]);
}

function encodeExth(entries: { type: number; data: Buffer }[]): Buffer {
  const body = Buffer.concat(
    entries.map((entry) => {
      const rec = Buffer.alloc(8 + entry.data.length);
      rec.writeUInt32BE(entry.type, 0);
      rec.writeUInt32BE(8 + entry.data.length, 4);
      entry.data.copy(rec, 8);
      return rec;
    }),
  );
  const head = Buffer.alloc(12);
  head.write("EXTH", 0, "ascii");
  head.writeUInt32BE(12 + body.length, 4);
  head.writeUInt32BE(entries.length, 8);
  return Buffer.concat([head, body]);
}

function buildRecord0(opts: {
  compression?: number;
  textLength?: number;
  textRecordCount?: number;
  encryption?: number;
  encoding?: number;
  version?: number;
  firstImageIndex?: number;
  huffIndex?: number;
  huffCount?: number;
  extraFlags?: number;
  fdstIndex?: number;
  fullName?: string;
  exthEntries?: { type: number; data: Buffer }[];
}): Buffer {
  const mobiHeaderLen = 248;
  const exthBuf = opts.exthEntries
    ? encodeExth(opts.exthEntries)
    : Buffer.alloc(0);
  const fullNameBuf = Buffer.from(opts.fullName ?? "", "utf8");
  const fullNameOffset = 16 + mobiHeaderLen + exthBuf.length;
  const rec0 = Buffer.alloc(fullNameOffset + fullNameBuf.length);
  rec0.writeUInt16BE(opts.compression ?? 1, 0);
  rec0.writeUInt32BE(opts.textLength ?? 0, 4);
  rec0.writeUInt16BE(opts.textRecordCount ?? 1, 8);
  rec0.writeUInt16BE(opts.encryption ?? 0, 12);
  rec0.write("MOBI", 16, "ascii");
  rec0.writeUInt32BE(mobiHeaderLen, 20);
  rec0.writeUInt32BE(opts.encoding ?? 65001, 28);
  rec0.writeUInt32BE(opts.version ?? 6, 36);
  rec0.writeUInt32BE(0xffffffff, 80);
  rec0.writeUInt32BE(fullNameOffset, 84);
  rec0.writeUInt32BE(fullNameBuf.length, 88);
  rec0.writeUInt32BE(opts.firstImageIndex ?? 0xffffffff, 108);
  rec0.writeUInt32BE(opts.huffIndex ?? 0xffffffff, 112);
  rec0.writeUInt32BE(opts.huffCount ?? 0, 116);
  rec0.writeUInt32BE(opts.exthEntries ? 0x40 : 0, 128);
  rec0.writeUInt32BE(opts.fdstIndex ?? 0xffffffff, 192);
  rec0.writeUInt32BE(1, 196);
  rec0.writeUInt16BE(opts.extraFlags ?? 0, 242);
  rec0.writeUInt32BE(0xffffffff, 244);
  rec0.writeUInt32BE(0xffffffff, 248);
  rec0.writeUInt32BE(0xffffffff, 252);
  exthBuf.copy(rec0, 16 + mobiHeaderLen);
  fullNameBuf.copy(rec0, fullNameOffset);
  return rec0;
}

function buildSimpleHuffCdic(entries: { slice: Buffer; final: boolean }[]): {
  huff: Buffer;
  cdic: Buffer;
} {
  const off1 = 24;
  const off2 = off1 + 256 * 4;
  const huff = Buffer.alloc(off2 + 32 * 8);
  huff.write("HUFF", 0, "ascii");
  huff.writeUInt32BE(24, 4);
  huff.writeUInt32BE(off1, 8);
  huff.writeUInt32BE(off2, 12);
  // 8-bit terminal codes: byte b maps to dictionary index (255 - b) or direct maxcode
  for (let i = 0; i < 256; i++) {
    // codelen = 8, term = 1 (0x80), maxcode = i (so index = ((i+1)<<24 - 1 - (i<<24)) >>> 24 = 0... wait: use maxcode = 255 -> index = 255 - i)
    const v = ((255 << 8) | 0x80 | 8) >>> 0;
    huff.writeUInt32BE(v, off1 + i * 4);
  }

  const headerLen = 16;
  const tableBytes = entries.length * 2;
  const dataChunks: Buffer[] = [];
  const offsets: number[] = [];
  let cursor = tableBytes;
  for (const e of entries) {
    offsets.push(cursor);
    const lenWord = (e.slice.length & 0x7fff) | (e.final ? 0x8000 : 0);
    const chunk = Buffer.alloc(2 + e.slice.length);
    chunk.writeUInt16BE(lenWord, 0);
    e.slice.copy(chunk, 2);
    dataChunks.push(chunk);
    cursor += chunk.length;
  }
  const cdic = Buffer.alloc(headerLen + cursor);
  cdic.write("CDIC", 0, "ascii");
  cdic.writeUInt32BE(headerLen, 4);
  cdic.writeUInt32BE(entries.length, 8);
  cdic.writeUInt32BE(8, 12);
  for (let i = 0; i < offsets.length; i++) {
    cdic.writeUInt16BE(offsets[i]!, headerLen + i * 2);
  }
  Buffer.concat(dataChunks).copy(cdic, headerLen + tableBytes);
  return { huff, cdic };
}

describe("kindle/pdb container, EXTH, decompression, and FDST", () => {
  it("detects Kindle paths/bytes and validates PalmDB structure", () => {
    expect(isKindlePath("book.mobi")).toBe(true);
    expect(isKindlePath("book.AZW3")).toBe(true);
    expect(isKindlePath("book.epub")).toBe(false);
    expect(isKindleBytes(Buffer.alloc(10))).toBe(false);

    const valid = buildPdb([buildRecord0({}), Buffer.from("hello")]);
    expect(isKindleBytes(valid)).toBe(true);
    expect(parsePdb(valid)).toHaveLength(2);

    expect(() => parsePdb(Buffer.alloc(80))).toThrow(/BOOKMOBI/u);

    const tooFew = Buffer.alloc(90);
    Buffer.from("BOOKMOBI", "ascii").copy(tooFew, 60);
    tooFew.writeUInt16BE(1, 76);
    expect(() => parsePdb(tooFew)).toThrow(/Invalid PalmDB record table/u);

    const badOffset = Buffer.from(valid);
    badOffset.writeUInt32BE(999999, 78);
    expect(() => parsePdb(badOffset)).toThrow(/Corrupt PalmDB record offset/u);
  });

  it("parses EXTH metadata, encodings, combo-kf8 boundaries, and header errors", () => {
    const boundaryBuf = Buffer.alloc(4);
    boundaryBuf.writeUInt32BE(2, 0);
    const coverBuf = Buffer.alloc(4);
    coverBuf.writeUInt32BE(5, 0);
    const exthEntries = [
      { type: 100, data: Buffer.from("Author A") },
      { type: 101, data: Buffer.from("Good Press") },
      { type: 103, data: Buffer.from("Book summary") },
      { type: 104, data: Buffer.from("978-0-306-40615-7") },
      { type: 104, data: Buffer.from("not-an-isbn") },
      { type: 105, data: Buffer.from("Fiction") },
      { type: 106, data: Buffer.from("2024-05-01") },
      { type: 108, data: Buffer.from("calibre 7.0") },
      { type: 108, data: Buffer.from("Editor B") },
      { type: 113, data: Buffer.from("uuid-1234") },
      { type: 121, data: boundaryBuf },
      { type: 201, data: coverBuf },
      { type: 503, data: Buffer.from("EXTH Title") },
      { type: 524, data: Buffer.from("ja") },
      { type: 503, data: Buffer.from("   ") },
    ];
    const rec0Mobi6 = buildRecord0({
      version: 6,
      encoding: 1252,
      firstImageIndex: 4,
      exthEntries,
    });
    const rec0Kf8 = buildRecord0({
      version: 8,
      fullName: "KF8 Title",
      firstImageIndex: 0xffffffff,
    });
    const records = [
      rec0Mobi6,
      Buffer.from("text6"),
      Buffer.from("BOUNDARY"),
      rec0Kf8,
      Buffer.from("text8"),
    ];
    const selected = selectKindleHeader(records);
    expect(selected.format).toBe("combo-kf8");
    expect(selected.recordOffset).toBe(3);
    expect(selected.header.title).toBe("KF8 Title");
    expect(selected.primary.title).toBe("EXTH Title");
    expect(selected.primary.exth.authors).toEqual(["Author A"]);
    expect(selected.primary.exth.publisher).toBe("Good Press");
    expect(selected.primary.exth.description).toBe("Book summary");
    expect(selected.primary.exth.isbn).toBe("9780306406157");
    expect(selected.primary.exth.subjects).toEqual(["Fiction"]);
    expect(selected.primary.exth.date).toBe("2024-05-01");
    expect(selected.primary.exth.contributors).toEqual(["Editor B"]);
    expect(selected.primary.exth.uuid).toBe("uuid-1234");
    expect(selected.primary.exth.coverOffset).toBe(5);
    expect(selected.primary.exth.language).toBe("ja");

    expect(
      findImageStartIndex(selected.header, selected.primary, 3, records.length),
    ).toBe(4);
    expect(
      findImageStartIndex(
        { ...selected.header, firstImageIndex: 1 },
        selected.primary,
        3,
        records.length,
      ),
    ).toBe(4);
    expect(
      findImageStartIndex(
        selected.header,
        { ...selected.primary, firstImageIndex: 0xffffffff },
        3,
        records.length,
      ),
    ).toBe(records.length);

    expect(
      selectKindleHeader([buildRecord0({ version: 8 }), Buffer.from("a")])
        .format,
    ).toBe("kf8");
    expect(
      selectKindleHeader([buildRecord0({ version: 6 }), Buffer.from("a")])
        .header.title,
    ).toBe("Untitled");

    expect(() => selectKindleHeader([Buffer.alloc(32)])).toThrow(
      /Missing MOBI header/u,
    );
    expect(() =>
      selectKindleHeader([buildRecord0({ encryption: 2 }), Buffer.from("x")]),
    ).toThrow(/Encrypted or DRM-protected/u);
  });

  it("decompresses uncompressed, PalmDOC LZ77, trailing flags, HUFF/CDIC, and rejects bad streams", () => {
    // 1. Uncompressed + textLength truncation + trailing entries stripping
    const recTrailing = Buffer.concat([
      Buffer.from("Hello World!"),
      Buffer.from([0x00]), // bit 0 multibyte trailing: (0 & 3) + 1 = 1
      Buffer.from([0xaa, 0x82]), // bit 1 trailing: size 2 (stripped first)
    ]);
    const hUncomp = selectKindleHeader([
      buildRecord0({
        compression: 1,
        textLength: 5,
        textRecordCount: 1,
        extraFlags: 0b11,
      }),
      recTrailing,
    ]).header;
    expect(
      decompressKindleText(
        [Buffer.alloc(0), recTrailing],
        hUncomp,
        0,
      ).toString(),
    ).toBe("Hello");

    // 2. PalmDOC LZ77: ASCII + literal run (0x02) + space-char (0xc0|'A' = 0xc1? wait: 0x20 + (b^0x80), for 'a'=0x61 -> 0xe1) + back-ref (dist=3, len=3 => pair=(3<<3)|0=24 => 0x80,0x18)
    const palmDoc = Buffer.from([
      0x41, // 'A'
      0x02,
      0x42,
      0x43, // literal 2 bytes: 'BC' -> "ABC"
      0x80,
      0x18, // back-ref dist=3, len=3 -> "ABCABC"
      0xe1, // space + 'a' -> "ABCABC a"
      0x80, // truncated back-ref at end -> ignored
    ]);
    const hPalm = selectKindleHeader([
      buildRecord0({ compression: 2, textLength: 100, textRecordCount: 1 }),
      palmDoc,
    ]).header;
    expect(
      decompressKindleText([Buffer.alloc(0), palmDoc], hPalm, 0).toString(),
    ).toBe("ABCABC a");

    // Corrupt back-reference (distance > out.length)
    const badPalm = Buffer.from([0x80, 0x08]); // dist=1 when out is empty
    expect(() =>
      decompressKindleText([Buffer.alloc(0), badPalm], hPalm, 0),
    ).toThrow(/Corrupt PalmDOC LZ77 back-reference/u);

    // 3. HUFF/CDIC decompression with final + non-final recursive entry
    // index = 255 - byte. Index 0 = "Hi" (final), Index 1 = byte 255 (non-final -> expands index 0 = "Hi")
    const { huff, cdic } = buildSimpleHuffCdic([
      { slice: Buffer.from("Hi"), final: true },
      { slice: Buffer.from([255]), final: false },
    ]);
    const huffRec0 = buildRecord0({
      compression: 17480,
      textLength: 4,
      textRecordCount: 1,
      huffIndex: 2,
      huffCount: 2,
    });
    const huffRecords = [huffRec0, Buffer.from([255, 254]), huff, cdic];
    const hHuff = selectKindleHeader(huffRecords).header;
    expect(decompressKindleText(huffRecords, hHuff, 0).toString()).toBe("HiHi");

    // Missing HUFF/CDIC records
    expect(() =>
      decompressKindleText(
        [huffRec0, Buffer.from([255])],
        { ...hHuff, huffIndex: 0xffffffff },
        0,
      ),
    ).toThrow(/Missing HUFF\/CDIC/u);

    // Bad HUFF header & bad CDIC header
    expect(() =>
      decompressKindleText(
        [huffRec0, Buffer.from([255]), Buffer.from("NOPE"), cdic],
        hHuff,
        0,
      ),
    ).toThrow(/Invalid HUFF header/u);
    expect(() =>
      decompressKindleText(
        [huffRec0, Buffer.from([255]), huff, Buffer.from("NOPE")],
        hHuff,
        0,
      ),
    ).toThrow(/Invalid CDIC record/u);

    // Out-of-bounds dictionary index (byte 0 -> index 255 >= 2)
    expect(() =>
      decompressKindleText([huffRec0, Buffer.from([0]), huff, cdic], hHuff, 0),
    ).toThrow(/dictionary index out of bounds/u);

    // Recursion limit exceeded (index 0 points back to itself!)
    const loopHuff = buildSimpleHuffCdic([
      { slice: Buffer.from([255]), final: false },
    ]);
    expect(() =>
      decompressKindleText(
        [huffRec0, Buffer.from([255]), loopHuff.huff, loopHuff.cdic],
        hHuff,
        0,
      ),
    ).toThrow(/recursion limit exceeded/u);

    // Unsupported compression & bounds check
    expect(() =>
      decompressKindleText(
        [huffRec0, Buffer.from("a")],
        { ...hPalm, compression: 99 },
        0,
      ),
    ).toThrow(/Unsupported MOBI compression/u);
    expect(() =>
      decompressKindleText([huffRec0], { ...hPalm, textRecordCount: 5 }, 0),
    ).toThrow(/exceed container bounds/u);
  });

  it("slices FDST flows and falls back cleanly on missing or malformed FDST", () => {
    const raw = Buffer.from("<html><body>A</body></html>/*css*/");
    const baseHeader = selectKindleHeader([
      buildRecord0({ version: 8, fdstIndex: 1 }),
      Buffer.alloc(1),
    ]).header;

    expect(
      sliceFdstFlows(
        [Buffer.alloc(0)],
        { ...baseHeader, fdstIndex: 0xffffffff },
        0,
        raw,
      ),
    ).toEqual([raw]);

    expect(
      sliceFdstFlows(
        [Buffer.alloc(0), Buffer.from("NOPE00000000")],
        baseHeader,
        0,
        raw,
      ),
    ).toEqual([raw]);

    const fdst = Buffer.alloc(12 + 2 * 8);
    fdst.write("FDST", 0, "ascii");
    fdst.writeUInt32BE(12, 4);
    fdst.writeUInt32BE(2, 8);
    fdst.writeUInt32BE(0, 12);
    fdst.writeUInt32BE(27, 16);
    fdst.writeUInt32BE(27, 20);
    fdst.writeUInt32BE(raw.length, 24);

    const flows = sliceFdstFlows([Buffer.alloc(0), fdst], baseHeader, 0, raw);
    expect(flows.map((b) => b.toString())).toEqual([
      "<html><body>A</body></html>",
      "/*css*/",
    ]);

    const badRanges = Buffer.alloc(12 + 8);
    badRanges.write("FDST", 0, "ascii");
    badRanges.writeUInt32BE(12, 4);
    badRanges.writeUInt32BE(1, 8);
    badRanges.writeUInt32BE(999, 12);
    badRanges.writeUInt32BE(1000, 16);
    expect(
      sliceFdstFlows([Buffer.alloc(0), badRanges], baseHeader, 0, raw),
    ).toEqual([raw]);
  });
});
