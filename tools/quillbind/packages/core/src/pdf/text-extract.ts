import { PdfDocumentParser, normalizeExtractedPdfText } from "./parser.js";
import {
  PDF_DOC_ENCODING,
  PdfTokenizer,
  asDict,
  asName,
  asNum,
  dictGet,
  type PdfVal,
} from "./tokenizer.js";

export interface FontDecoder {
  bytesPerCode: 1 | 2;
  map: Map<number, string>;
  vertical: boolean;
}

function parseToUnicodeCMap(cmapText: string): Map<number, string> {
  const map = new Map<number, string>();
  const decodeHexUtf16 = (hex: string): string => {
    const clean = hex.replace(/\s+/g, "");
    const buf = Buffer.from(clean.length % 2 ? "0" + clean : clean, "hex");
    if (buf.length === 1) return String.fromCharCode(buf[0]);
    let out = "";
    for (let i = 0; i + 1 < buf.length; i += 2) {
      out += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
    }
    return out;
  };

  for (const block of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const p of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      map.set(Number.parseInt(p[1], 16), decodeHexUtf16(p[2]));
    }
  }
  for (const block of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const line of block[1].trim().split(/[\r\n]+/)) {
      const direct =
        /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/.exec(line);
      if (direct) {
        const start = Number.parseInt(direct[1], 16);
        const end = Number.parseInt(direct[2], 16);
        const baseCp = decodeHexUtf16(direct[3]).codePointAt(0) ?? 0;
        for (let code = start; code <= end && code - start < 4096; code++) {
          map.set(code, String.fromCodePoint(baseCp + (code - start)));
        }
        continue;
      }
      const arrMatch =
        /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([^\]]+)\]/.exec(line);
      if (arrMatch) {
        const start = Number.parseInt(arrMatch[1], 16);
        const end = Number.parseInt(arrMatch[2], 16);
        const targets = [...arrMatch[3].matchAll(/<([0-9a-fA-F]+)>/g)].map(
          (m) => decodeHexUtf16(m[1]),
        );
        for (
          let code = start;
          code <= end && code - start < targets.length;
          code++
        ) {
          map.set(code, targets[code - start]);
        }
      }
    }
  }
  return map;
}

export function buildFontDecoder(
  doc: PdfDocumentParser,
  fontVal: PdfVal | undefined,
): FontDecoder {
  const dict = asDict(doc.resolve(fontVal));
  if (!dict) return { bytesPerCode: 1, map: new Map(), vertical: false };
  const subtype = asName(doc.resolve(dictGet(dict, "Subtype"))) ?? "";
  const encodingVal = doc.resolve(dictGet(dict, "Encoding"));
  const encodingName = asName(encodingVal) ?? "";
  const vertical =
    encodingName === "Identity-V" ||
    encodingName.endsWith("-V") ||
    asNum(doc.resolve(dictGet(asDict(encodingVal), "WMode"))) === 1;
  const bytesPerCode: 1 | 2 =
    subtype === "Type0" || encodingName.startsWith("Identity-") ? 2 : 1;
  let map = new Map<number, string>();
  const toUni = doc.resolve(dictGet(dict, "ToUnicode"));
  if (
    toUni &&
    typeof toUni === "object" &&
    !Array.isArray(toUni) &&
    toUni.kind === "stream"
  ) {
    map = parseToUnicodeCMap(doc.decodeStream(toUni).toString("latin1"));
  }
  return { bytesPerCode, map, vertical };
}

function decodeGlyphBytes(raw: Buffer, decoder: FontDecoder): string {
  if (decoder.bytesPerCode === 2 && raw.length >= 2 && raw.length % 2 === 0) {
    let out = "";
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const code = (raw[i] << 8) | raw[i + 1];
      const mapped = decoder.map.get(code);
      if (mapped !== undefined) out += mapped;
      else if (code >= 0x20 && code !== 0xffff)
        out += String.fromCharCode(code);
    }
    return normalizeExtractedPdfText(out);
  }
  let out = "";
  for (const byte of raw) {
    const mapped = decoder.map.get(byte);
    out += mapped ?? String.fromCharCode(PDF_DOC_ENCODING[byte] ?? byte);
  }
  return normalizeExtractedPdfText(out);
}

type Matrix6 = [number, number, number, number, number, number];

function multiplyMatrix(m1: Matrix6, m2: Matrix6): Matrix6 {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

function transformPoint(m: Matrix6, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

export interface PositionedRun {
  text: string;
  x: number;
  y: number;
  fontSize: number;
  renderMode: number;
  vertical: boolean;
}

export function parseContentStreamRuns(
  contentBuf: Buffer,
  fonts: Map<string, FontDecoder>,
): { runs: PositionedRun[]; hasInvisibleText: boolean } {
  const tok = new PdfTokenizer(contentBuf, 0);
  const operands: PdfVal[] = [];
  const runs: PositionedRun[] = [];
  let hasInvisibleText = false;
  let renderMode = 0;
  let currentFont: FontDecoder = {
    bytesPerCode: 1,
    map: new Map(),
    vertical: false,
  };
  let fontSize = 12;
  let ctm: Matrix6 = [1, 0, 0, 1, 0, 0];
  const ctmStack: Matrix6[] = [];
  let tm: Matrix6 = [1, 0, 0, 1, 0, 0];
  let tlm: Matrix6 = [1, 0, 0, 1, 0, 0];
  let leading = 14;

  const pushText = (val: PdfVal | undefined) => {
    if (!val) return;
    let chunk = "";
    if (typeof val === "object" && !Array.isArray(val) && val.kind === "str") {
      chunk = decodeGlyphBytes(val.raw, currentFont);
    } else if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        const item = val[i];
        if (
          item &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          item.kind === "str"
        ) {
          chunk += decodeGlyphBytes(item.raw, currentFont);
        } else if (
          typeof item === "number" &&
          item < -320 &&
          chunk &&
          !chunk.endsWith(" ")
        ) {
          const next = val[i + 1];
          const nextStartsSpace =
            next &&
            typeof next === "object" &&
            !Array.isArray(next) &&
            next.kind === "str" &&
            decodeGlyphBytes(next.raw, currentFont).startsWith(" ");
          const lastCp = chunk.codePointAt(chunk.length - 1) ?? 0;
          if (!nextStartsSpace && lastCp < 0x2e80) chunk += " ";
        }
      }
    }
    if (!chunk) return;
    if (renderMode === 3) hasInvisibleText = true;
    const combined = multiplyMatrix(tm, ctm);
    const [worldX, worldY] = transformPoint(combined, 0, 0);
    const effSize = Math.max(
      1,
      Math.abs(fontSize * Math.hypot(combined[0], combined[1])),
    );
    runs.push({
      text: chunk,
      x: worldX,
      y: worldY,
      fontSize: effSize,
      renderMode,
      vertical: currentFont.vertical,
    });
    const adv = currentFont.vertical
      ? [0, -chunk.length * fontSize * 0.9]
      : [chunk.length * fontSize * 0.55, 0];
    tm = multiplyMatrix([1, 0, 0, 1, adv[0], adv[1]], tm);
  };

  while (tok.pos < contentBuf.length) {
    tok.skipWsAndComments();
    if (tok.pos >= contentBuf.length) break;
    if (tok.peekWord() === "BI") {
      const eiIdx = contentBuf.indexOf("EI", tok.pos + 2, "latin1");
      if (eiIdx < 0) break;
      tok.pos = eiIdx + 2;
      operands.length = 0;
      continue;
    }
    const v = tok.readValue();
    if (v === undefined) break;
    if (
      typeof v === "object" &&
      v !== null &&
      !Array.isArray(v) &&
      v.kind === "name" &&
      !contentBuf
        .subarray(Math.max(0, tok.pos - v.value.length - 2), tok.pos)
        .toString("latin1")
        .includes("/")
    ) {
      const op = v.value;
      if (op === "q") {
        ctmStack.push([...ctm]);
      } else if (op === "Q") {
        ctm = ctmStack.pop() ?? [1, 0, 0, 1, 0, 0];
      } else if (op === "cm" && operands.length >= 6) {
        const m: Matrix6 = [
          asNum(operands[operands.length - 6]) ?? 1,
          asNum(operands[operands.length - 5]) ?? 0,
          asNum(operands[operands.length - 4]) ?? 0,
          asNum(operands[operands.length - 3]) ?? 1,
          asNum(operands[operands.length - 2]) ?? 0,
          asNum(operands[operands.length - 1]) ?? 0,
        ];
        ctm = multiplyMatrix(m, ctm);
      } else if (op === "BT") {
        tm = [1, 0, 0, 1, 0, 0];
        tlm = [1, 0, 0, 1, 0, 0];
      } else if (op === "Tr") {
        const mode = asNum(operands[operands.length - 1]);
        if (mode !== undefined) renderMode = mode;
      } else if (op === "Tf") {
        const size = asNum(operands[operands.length - 1]);
        const fontName = asName(operands[operands.length - 2]);
        if (fontName && fonts.has(fontName)) currentFont = fonts.get(fontName)!;
        if (size !== undefined) fontSize = Math.abs(size) || 12;
      } else if (op === "Tm" && operands.length >= 6) {
        tm = [
          asNum(operands[operands.length - 6]) ?? 1,
          asNum(operands[operands.length - 5]) ?? 0,
          asNum(operands[operands.length - 4]) ?? 0,
          asNum(operands[operands.length - 3]) ?? 1,
          asNum(operands[operands.length - 2]) ?? 0,
          asNum(operands[operands.length - 1]) ?? 0,
        ];
        tlm = [...tm];
      } else if ((op === "Td" || op === "TD") && operands.length >= 2) {
        const tx = asNum(operands[operands.length - 2]) ?? 0;
        const ty = asNum(operands[operands.length - 1]) ?? 0;
        if (op === "TD") leading = -ty;
        tlm = multiplyMatrix([1, 0, 0, 1, tx, ty], tlm);
        tm = [...tlm];
      } else if (op === "TL" && operands.length >= 1) {
        leading = asNum(operands[operands.length - 1]) ?? 14;
      } else if (op === "T*") {
        tlm = multiplyMatrix(
          [1, 0, 0, 1, 0, -(leading || fontSize * 1.2)],
          tlm,
        );
        tm = [...tlm];
      } else if (op === "Tj" || op === "TJ") {
        pushText(operands[operands.length - 1]);
      } else if (op === "'" || (op === '"' && operands.length >= 3)) {
        tlm = multiplyMatrix(
          [1, 0, 0, 1, 0, -(leading || fontSize * 1.2)],
          tlm,
        );
        tm = [...tlm];
        pushText(operands[operands.length - 1]);
      }
      operands.length = 0;
    } else {
      operands.push(v);
    }
  }
  return { runs, hasInvisibleText };
}

/**
 * Strip invisible (3 Tr) BT..ET OCR text blocks and /Readdle marked-content wrappers
 * from a decoded PDF content stream while preserving all raster/vector drawing operators.
 */
export function stripInvisibleOcrFromContentStream(contentBuf: Buffer): {
  cleaned: Buffer;
  strippedBlocks: number;
} {
  const tok = new PdfTokenizer(contentBuf, 0);
  const operands: { val: PdfVal; start: number }[] = [];
  const removeSpans: [number, number][] = [];
  let strippedBlocks = 0;

  let trMode = 0;
  const trStack: number[] = [];
  let inTextBlock = false;
  let btStart = 0;
  let btHadInvisible = false;
  let btHadVisible = false;
  let readdleDepth = 0;
  let readdleStart = -1;

  while (tok.pos < contentBuf.length) {
    tok.skipWsAndComments();
    if (tok.pos >= contentBuf.length) break;
    if (tok.peekWord() === "BI") {
      const eiIdx = contentBuf.indexOf("EI", tok.pos + 2, "latin1");
      if (eiIdx < 0) break;
      tok.pos = eiIdx + 2;
      operands.length = 0;
      continue;
    }
    const tokenStart = tok.pos;
    const v = tok.readValue();
    const tokenEnd = tok.pos;
    if (v === undefined) break;

    const isOperator =
      typeof v === "object" &&
      v !== null &&
      !Array.isArray(v) &&
      v.kind === "name" &&
      contentBuf[tokenStart] !== 0x2f;

    if (!isOperator) {
      operands.push({ val: v, start: tokenStart });
      continue;
    }

    const op = v.value;
    if (op === "q") {
      trStack.push(trMode);
    } else if (op === "Q") {
      trMode = trStack.pop() ?? 0;
    } else if (op === "BDC" || op === "BMC") {
      const tagOperand =
        op === "BDC"
          ? operands[operands.length - 2]
          : operands[operands.length - 1];
      const tagName = asName(tagOperand?.val) ?? "";
      if (readdleDepth > 0) {
        readdleDepth++;
      } else if (tagName.includes("Readdle")) {
        readdleDepth = 1;
        readdleStart = tagOperand?.start ?? tokenStart;
      }
    } else if (op === "EMC") {
      if (readdleDepth > 0) {
        readdleDepth--;
        if (readdleDepth === 0 && readdleStart >= 0) {
          removeSpans.push([readdleStart, tokenEnd]);
          strippedBlocks++;
          readdleStart = -1;
        }
      }
    } else if (op === "BT") {
      inTextBlock = true;
      btStart = tokenStart;
      btHadInvisible = false;
      btHadVisible = false;
    } else if (op === "Tr") {
      const mode = asNum(operands[operands.length - 1]?.val);
      if (mode !== undefined) {
        trMode = mode;
        if (inTextBlock && mode === 3) btHadInvisible = true;
      }
    } else if (op === "Tj" || op === "TJ" || op === "'" || op === '"') {
      if (inTextBlock) {
        if (trMode === 3) btHadInvisible = true;
        else btHadVisible = true;
      }
    } else if (op === "ET") {
      if (
        inTextBlock &&
        btHadInvisible &&
        !btHadVisible &&
        readdleDepth === 0
      ) {
        removeSpans.push([btStart, tokenEnd]);
        strippedBlocks++;
      }
      inTextBlock = false;
    }
    operands.length = 0;
  }

  if (removeSpans.length === 0) {
    return { cleaned: contentBuf, strippedBlocks: 0 };
  }
  removeSpans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const span of removeSpans) {
    const prev = merged[merged.length - 1];
    if (prev && span[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], span[1]);
    } else {
      merged.push([span[0], span[1]]);
    }
  }
  const chunks: Buffer[] = [];
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) chunks.push(contentBuf.subarray(cursor, s));
    chunks.push(Buffer.from("\n", "latin1"));
    cursor = e;
  }
  if (cursor < contentBuf.length) chunks.push(contentBuf.subarray(cursor));
  return { cleaned: Buffer.concat(chunks), strippedBlocks };
}
