import zlib from "node:zlib";
import type { PdfDict, PdfStr, PdfVal } from "./tokenizer.js";

function sfntChecksum(buf: Buffer): number {
  let sum = 0;
  const padded = Math.ceil(buf.length / 4) * 4;
  for (let i = 0; i < padded; i += 4) {
    const b0 = buf[i] ?? 0;
    const b1 = buf[i + 1] ?? 0;
    const b2 = buf[i + 2] ?? 0;
    const b3 = buf[i + 3] ?? 0;
    sum = (sum + (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

/**
 * Build a minimal standards-compliant 1-glyph (.notdef, advanceWidth=1000, unitsPerEm=1000)
 * TrueType SFNT font buffer for invisible OCR text layers (/FontFile2).
 */
export function buildGlyphLessTrueTypeFont(): Buffer {
  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt32BE(0x00010000, 4);
  head.writeUInt32BE(0, 8);
  head.writeUInt32BE(0x5f0f3cf5, 12);
  head.writeUInt16BE(0x000b, 16);
  head.writeUInt16BE(1000, 18);
  head.writeInt16BE(0, 36);
  head.writeInt16BE(-200, 38);
  head.writeInt16BE(1000, 40);
  head.writeInt16BE(800, 42);
  head.writeUInt16BE(0, 44);
  head.writeUInt16BE(8, 46);
  head.writeInt16BE(2, 48);
  head.writeInt16BE(0, 50);
  head.writeInt16BE(0, 52);

  const hhea = Buffer.alloc(36);
  hhea.writeUInt32BE(0x00010000, 0);
  hhea.writeInt16BE(800, 4);
  hhea.writeInt16BE(-200, 6);
  hhea.writeInt16BE(0, 8);
  hhea.writeUInt16BE(1000, 10);
  hhea.writeInt16BE(0, 12);
  hhea.writeInt16BE(0, 14);
  hhea.writeInt16BE(1000, 16);
  hhea.writeInt16BE(1, 18);
  hhea.writeUInt16BE(1, 34);

  const maxp = Buffer.alloc(32);
  maxp.writeUInt32BE(0x00010000, 0);
  maxp.writeUInt16BE(1, 4);

  const os2 = Buffer.alloc(78);
  os2.writeUInt16BE(0, 0);
  os2.writeInt16BE(1000, 2);
  os2.writeUInt16BE(400, 4);
  os2.writeUInt16BE(5, 6);
  os2.writeUInt16BE(0x0040, 62);
  os2.writeUInt16BE(0x0020, 64);
  os2.writeUInt16BE(0xffff, 66);
  os2.writeInt16BE(800, 68);
  os2.writeInt16BE(-200, 70);
  os2.writeInt16BE(0, 72);
  os2.writeUInt16BE(800, 74);
  os2.writeUInt16BE(200, 76);

  const hmtx = Buffer.alloc(4);
  hmtx.writeUInt16BE(1000, 0);
  hmtx.writeInt16BE(0, 2);

  const loca = Buffer.alloc(4);
  const glyf = Buffer.alloc(4);

  const cmap = Buffer.alloc(36);
  cmap.writeUInt16BE(0, 0);
  cmap.writeUInt16BE(1, 2);
  cmap.writeUInt16BE(3, 4);
  cmap.writeUInt16BE(1, 6);
  cmap.writeUInt32BE(12, 8);
  cmap.writeUInt16BE(4, 12);
  cmap.writeUInt16BE(24, 14);
  cmap.writeUInt16BE(0, 16);
  cmap.writeUInt16BE(2, 18);
  cmap.writeUInt16BE(2, 20);
  cmap.writeUInt16BE(0, 22);
  cmap.writeUInt16BE(0, 24);
  cmap.writeUInt16BE(0xffff, 26);
  cmap.writeUInt16BE(0, 28);
  cmap.writeUInt16BE(0xffff, 30);
  cmap.writeInt16BE(1, 32);
  cmap.writeUInt16BE(0, 34);

  const name = Buffer.alloc(6);
  name.writeUInt16BE(0, 0);
  name.writeUInt16BE(0, 2);
  name.writeUInt16BE(6, 4);

  const post = Buffer.alloc(32);
  post.writeUInt32BE(0x00030000, 0);

  const tables: { tag: string; data: Buffer }[] = [
    { tag: "OS/2", data: os2 },
    { tag: "cmap", data: cmap },
    { tag: "glyf", data: glyf },
    { tag: "head", data: head },
    { tag: "hhea", data: hhea },
    { tag: "hmtx", data: hmtx },
    { tag: "loca", data: loca },
    { tag: "maxp", data: maxp },
    { tag: "name", data: name },
    { tag: "post", data: post },
  ];

  const numTables = tables.length;
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;

  const header = Buffer.alloc(12 + numTables * 16);
  header.writeUInt32BE(0x00010000, 0);
  header.writeUInt16BE(numTables, 4);
  header.writeUInt16BE(searchRange, 6);
  header.writeUInt16BE(entrySelector, 8);
  header.writeUInt16BE(rangeShift, 10);

  let offset = header.length;
  let headOffset = 0;
  const paddedBuffers: Buffer[] = [];
  for (let i = 0; i < tables.length; i++) {
    const t = tables[i];
    if (t.tag === "head") headOffset = offset;
    const padLen = Math.ceil(t.data.length / 4) * 4;
    const padded = Buffer.alloc(padLen);
    t.data.copy(padded);
    paddedBuffers.push(padded);

    const rec = 12 + i * 16;
    header.write(t.tag, rec, 4, "ascii");
    header.writeUInt32BE(sfntChecksum(padded), rec + 4);
    header.writeUInt32BE(offset, rec + 8);
    header.writeUInt32BE(t.data.length, rec + 12);
    offset += padLen;
  }

  const font = Buffer.concat([header, ...paddedBuffers]);
  const adjustment = (0xb1b0afba - sfntChecksum(font)) >>> 0;
  font.writeUInt32BE(adjustment, headOffset + 8);
  return font;
}

function escapePdfName(name: string): string {
  const bytes = Buffer.from(name, "utf8");
  let out = "/";
  for (const b of bytes) {
    const isDelimiter =
      b === 0x23 ||
      b === 0x25 ||
      b === 0x28 ||
      b === 0x29 ||
      b === 0x2f ||
      b === 0x3c ||
      b === 0x3e ||
      b === 0x5b ||
      b === 0x5d ||
      b === 0x7b ||
      b === 0x7d;
    if (b <= 0x20 || b >= 0x7f || isDelimiter) {
      out += `#${b.toString(16).toUpperCase().padStart(2, "0")}`;
    } else {
      out += String.fromCodePoint(b);
    }
  }
  return out;
}

export function formatPdfNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  if (Number.isInteger(n)) return String(n);
  return Number(n.toFixed(4)).toString();
}

function serializePdfString(val: PdfStr): string {
  const needsHex = val.hex || val.raw.some((b) => b < 0x20 || b > 0x7e);
  if (needsHex) {
    return `<${val.raw.toString("hex").toUpperCase()}>`;
  }
  let lit = "(";
  for (const b of val.raw) {
    if (b === 0x5c || b === 0x28 || b === 0x29) lit += "\\";
    lit += String.fromCodePoint(b);
  }
  return `${lit})`;
}

function serializePdfDict(val: PdfDict): string {
  const parts: string[] = [];
  for (const [k, v] of val.entries) {
    parts.push(`${escapePdfName(k)} ${serializePdfVal(v)}`);
  }
  return `<< ${parts.join(" ")} >>`;
}

export function serializePdfVal(val: PdfVal): string {
  if (val === null) return "null";
  if (typeof val === "boolean") return String(val);
  if (typeof val === "number") return formatPdfNumber(val);
  if (Array.isArray(val)) return `[${val.map(serializePdfVal).join(" ")}]`;
  switch (val.kind) {
    case "name":
      return escapePdfName(val.value);
    case "ref":
      return `${val.num} ${val.gen} R`;
    case "str":
      return serializePdfString(val);
    case "dict":
      return serializePdfDict(val);
    case "stream":
      return serializePdfDict(val.dict);
  }
}

export function buildFlateStreamObject(
  extraDictEntries: string,
  payload: Buffer,
): Buffer {
  const compressed = zlib.deflateSync(payload);
  const entries = [
    extraDictEntries.trim(),
    "/Filter /FlateDecode",
    `/Length ${compressed.length}`,
  ]
    .filter(Boolean)
    .join(" ");
  return Buffer.concat([
    Buffer.from(`<< ${entries} >>\nstream\n`, "latin1"),
    compressed,
    Buffer.from("\nendstream", "latin1"),
  ]);
}

export function encodeUtf16BeHex(text: string): string {
  const u16be = Buffer.from(text, "utf16le").swap16();
  return `<FEFF${u16be.toString("hex").toUpperCase()}>`;
}

export function buildToUnicodeCMap(charToCid: Map<string, number>): Buffer {
  const entries = [...charToCid.entries()].sort((a, b) => a[1] - b[1]);
  const lines: string[] = [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CIDSystemInfo << /Registry (Quillbind) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Quillbind-UTF16 def",
    "/CMapType 2 def",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
  ];
  // ISO 32000-1 caps each beginbfchar section at 100 entries.
  for (let i = 0; i < entries.length; i += 100) {
    const slice = entries.slice(i, i + 100);
    lines.push(`${slice.length} beginbfchar`);
    for (const [ch, cid] of slice) {
      const cidHex = cid.toString(16).toUpperCase().padStart(4, "0");
      const u16Hex = Buffer.from(ch, "utf16le")
        .swap16()
        .toString("hex")
        .toUpperCase();
      lines.push(`<${cidHex}> <${u16Hex}>`);
    }
    lines.push("endbfchar");
  }
  lines.push(
    "endcmap",
    "CMapName currentdict /CMap defineresource pop",
    "end",
    "end",
  );
  return Buffer.from(lines.join("\n") + "\n", "latin1");
}
