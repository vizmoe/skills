import { PdfDocumentParser, normalizeExtractedPdfText } from "./parser.js";
import {
  PDF_DOC_ENCODING,
  PdfTokenizer,
  asDict,
  asName,
  asNum,
  dictGet,
  type PdfStr,
  type PdfVal,
} from "./tokenizer.js";

export interface FontDecoder {
  bytesPerCode: 1 | 2;
  map: Map<number, string>;
  vertical: boolean;
}

function decodeHexUtf16(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  const buf = Buffer.from(clean.length % 2 ? "0" + clean : clean, "hex");
  if (buf.length === 1) return String.fromCodePoint(buf[0]);
  let out = "";
  for (let i = 0; i + 1 < buf.length; i += 2) {
    out += String.fromCodePoint((buf[i] << 8) | buf[i + 1]);
  }
  return out;
}

function applyBfRangeLine(line: string, map: Map<number, string>): void {
  const direct = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/.exec(
    line,
  );
  if (direct) {
    const start = Number.parseInt(direct[1], 16);
    const end = Number.parseInt(direct[2], 16);
    const baseCp = decodeHexUtf16(direct[3]).codePointAt(0) ?? 0;
    for (let code = start; code <= end && code - start < 4096; code++) {
      map.set(code, String.fromCodePoint(baseCp + (code - start)));
    }
    return;
  }
  const arrMatch = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([^\]]+)\]/.exec(
    line,
  );
  if (!arrMatch) return;
  const start = Number.parseInt(arrMatch[1], 16);
  const end = Number.parseInt(arrMatch[2], 16);
  const targets = [...arrMatch[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((m) =>
    decodeHexUtf16(m[1]),
  );
  for (let code = start; code <= end && code - start < targets.length; code++) {
    map.set(code, targets[code - start]);
  }
}

function parseToUnicodeCMap(cmapText: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const block of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const p of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      map.set(Number.parseInt(p[1], 16), decodeHexUtf16(p[2]));
    }
  }
  for (const block of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const line of block[1].trim().split(/[\r\n]+/)) {
      applyBfRangeLine(line, map);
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
        out += String.fromCodePoint(code);
    }
    return normalizeExtractedPdfText(out);
  }
  let out = "";
  for (const byte of raw) {
    const mapped = decoder.map.get(byte);
    out += mapped ?? String.fromCodePoint(PDF_DOC_ENCODING[byte] ?? byte);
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

const IDENTITY_MATRIX: Matrix6 = [1, 0, 0, 1, 0, 0];

interface ContentStreamState {
  runs: PositionedRun[];
  hasInvisibleText: boolean;
  renderMode: number;
  currentFont: FontDecoder;
  fontSize: number;
  ctm: Matrix6;
  ctmStack: Matrix6[];
  tm: Matrix6;
  tlm: Matrix6;
  leading: number;
}

interface StripOcrOperand {
  val: PdfVal;
  start: number;
}

interface StripOcrState {
  removeSpans: [number, number][];
  strippedBlocks: number;
  trMode: number;
  trStack: number[];
  inTextBlock: boolean;
  btStart: number;
  btHadInvisible: boolean;
  btHadVisible: boolean;
  readdleDepth: number;
  readdleStart: number;
}

function asPdfStr(val: PdfVal | undefined): PdfStr | undefined {
  return val &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    val.kind === "str"
    ? val
    : undefined;
}

function shouldInsertTjSpace(
  chunk: string,
  next: PdfVal | undefined,
  font: FontDecoder,
): boolean {
  if (!chunk || chunk.endsWith(" ")) return false;
  const nextStr = asPdfStr(next);
  if (nextStr && decodeGlyphBytes(nextStr.raw, font).startsWith(" ")) {
    return false;
  }
  const lastCp = chunk.codePointAt(chunk.length - 1) ?? 0;
  return lastCp < 0x2e80;
}

function decodeTextOperand(val: PdfVal | undefined, font: FontDecoder): string {
  const str = asPdfStr(val);
  if (str) return decodeGlyphBytes(str.raw, font);
  if (!Array.isArray(val)) return "";
  let chunk = "";
  for (let i = 0; i < val.length; i++) {
    const item = val[i];
    const itemStr = asPdfStr(item);
    if (itemStr) {
      chunk += decodeGlyphBytes(itemStr.raw, font);
    } else if (
      typeof item === "number" &&
      item < -320 &&
      shouldInsertTjSpace(chunk, val[i + 1], font)
    ) {
      chunk += " ";
    }
  }
  return chunk;
}

function readMatrixOperands(operands: PdfVal[]): Matrix6 {
  return [
    asNum(operands.at(-6)) ?? 1,
    asNum(operands.at(-5)) ?? 0,
    asNum(operands.at(-4)) ?? 0,
    asNum(operands.at(-3)) ?? 1,
    asNum(operands.at(-2)) ?? 0,
    asNum(operands.at(-1)) ?? 0,
  ];
}

function advanceTextLine(state: ContentStreamState): void {
  state.tlm = multiplyMatrix(
    [1, 0, 0, 1, 0, -(state.leading || state.fontSize * 1.2)],
    state.tlm,
  );
  state.tm = [...state.tlm];
}

function pushTextRun(state: ContentStreamState, val: PdfVal | undefined): void {
  const chunk = decodeTextOperand(val, state.currentFont);
  if (!chunk) return;
  if (state.renderMode === 3) state.hasInvisibleText = true;
  const combined = multiplyMatrix(state.tm, state.ctm);
  const [worldX, worldY] = transformPoint(combined, 0, 0);
  const effSize = Math.max(
    1,
    Math.abs(state.fontSize * Math.hypot(combined[0], combined[1])),
  );
  state.runs.push({
    text: chunk,
    x: worldX,
    y: worldY,
    fontSize: effSize,
    renderMode: state.renderMode,
    vertical: state.currentFont.vertical,
  });
  const adv = state.currentFont.vertical
    ? [0, -chunk.length * state.fontSize * 0.9]
    : [chunk.length * state.fontSize * 0.55, 0];
  state.tm = multiplyMatrix([1, 0, 0, 1, adv[0], adv[1]], state.tm);
}

function applyFontOperator(
  operands: PdfVal[],
  state: ContentStreamState,
  fonts: Map<string, FontDecoder>,
): void {
  const size = asNum(operands.at(-1));
  const fontName = asName(operands.at(-2));
  const font = fontName ? fonts.get(fontName) : undefined;
  if (font) state.currentFont = font;
  if (size !== undefined) state.fontSize = Math.abs(size) || 12;
}

function applyTextMoveOperator(
  op: "Td" | "TD",
  operands: PdfVal[],
  state: ContentStreamState,
): void {
  if (operands.length < 2) return;
  const tx = asNum(operands.at(-2)) ?? 0;
  const ty = asNum(operands.at(-1)) ?? 0;
  if (op === "TD") state.leading = -ty;
  state.tlm = multiplyMatrix([1, 0, 0, 1, tx, ty], state.tlm);
  state.tm = [...state.tlm];
}

function applyContentOperator(
  op: string,
  operands: PdfVal[],
  state: ContentStreamState,
  fonts: Map<string, FontDecoder>,
): void {
  switch (op) {
    case "q":
      state.ctmStack.push([...state.ctm]);
      break;
    case "Q":
      state.ctm = state.ctmStack.pop() ?? [...IDENTITY_MATRIX];
      break;
    case "cm":
      if (operands.length >= 6) {
        state.ctm = multiplyMatrix(readMatrixOperands(operands), state.ctm);
      }
      break;
    case "BT":
      state.tm = [...IDENTITY_MATRIX];
      state.tlm = [...IDENTITY_MATRIX];
      break;
    case "Tr":
      state.renderMode = asNum(operands.at(-1)) ?? state.renderMode;
      break;
    case "Tf":
      applyFontOperator(operands, state, fonts);
      break;
    case "Tm":
      if (operands.length >= 6) {
        state.tm = readMatrixOperands(operands);
        state.tlm = [...state.tm];
      }
      break;
    case "Td":
    case "TD":
      applyTextMoveOperator(op, operands, state);
      break;
    case "TL":
      if (operands.length >= 1) {
        state.leading = asNum(operands.at(-1)) ?? 14;
      }
      break;
    case "T*":
      advanceTextLine(state);
      break;
    case "Tj":
    case "TJ":
      pushTextRun(state, operands.at(-1));
      break;
    case "'":
      advanceTextLine(state);
      pushTextRun(state, operands.at(-1));
      break;
    case '"':
      if (operands.length >= 3) {
        advanceTextLine(state);
        pushTextRun(state, operands.at(-1));
      }
      break;
    default:
      break;
  }
}

function advanceToNextContentToken(
  tok: PdfTokenizer,
  contentBuf: Buffer,
  operands: { length: number },
): boolean {
  while (tok.pos < contentBuf.length) {
    tok.skipWsAndComments();
    if (tok.pos >= contentBuf.length) return false;
    if (tok.peekWord() !== "BI") return true;
    const eiIdx = contentBuf.indexOf("EI", tok.pos + 2, "latin1");
    if (eiIdx < 0) return false;
    tok.pos = eiIdx + 2;
    operands.length = 0;
  }
  return false;
}

function asContentOperator(
  v: PdfVal,
  contentBuf: Buffer,
  endPos: number,
): string | undefined {
  const name = asName(v);
  if (name === undefined) return undefined;
  const raw = contentBuf
    .subarray(Math.max(0, endPos - name.length - 2), endPos)
    .toString("latin1");
  return raw.includes("/") ? undefined : name;
}

export function parseContentStreamRuns(
  contentBuf: Buffer,
  fonts: Map<string, FontDecoder>,
): { runs: PositionedRun[]; hasInvisibleText: boolean } {
  const tok = new PdfTokenizer(contentBuf, 0);
  const operands: PdfVal[] = [];
  const state: ContentStreamState = {
    runs: [],
    hasInvisibleText: false,
    renderMode: 0,
    currentFont: { bytesPerCode: 1, map: new Map(), vertical: false },
    fontSize: 12,
    ctm: [...IDENTITY_MATRIX],
    ctmStack: [],
    tm: [...IDENTITY_MATRIX],
    tlm: [...IDENTITY_MATRIX],
    leading: 14,
  };

  while (advanceToNextContentToken(tok, contentBuf, operands)) {
    const v = tok.readValue();
    if (v === undefined) break;
    const op = asContentOperator(v, contentBuf, tok.pos);
    if (op === undefined) {
      operands.push(v);
      continue;
    }
    applyContentOperator(op, operands, state, fonts);
    operands.length = 0;
  }
  return { runs: state.runs, hasInvisibleText: state.hasInvisibleText };
}

function asStripOperator(
  v: PdfVal,
  contentBuf: Buffer,
  tokenStart: number,
): string | undefined {
  return contentBuf[tokenStart] === 0x2f ? undefined : asName(v);
}

function handleMarkedContentStart(
  op: "BDC" | "BMC",
  operands: StripOcrOperand[],
  tokenStart: number,
  state: StripOcrState,
): void {
  const tagOperand = op === "BDC" ? operands.at(-2) : operands.at(-1);
  const tagName = asName(tagOperand?.val) ?? "";
  if (state.readdleDepth > 0) {
    state.readdleDepth++;
  } else if (tagName.includes("Readdle")) {
    state.readdleDepth = 1;
    state.readdleStart = tagOperand?.start ?? tokenStart;
  }
}

function handleMarkedContentEnd(tokenEnd: number, state: StripOcrState): void {
  if (state.readdleDepth <= 0) return;
  state.readdleDepth--;
  if (state.readdleDepth === 0 && state.readdleStart >= 0) {
    state.removeSpans.push([state.readdleStart, tokenEnd]);
    state.strippedBlocks++;
    state.readdleStart = -1;
  }
}

function handleStripTextRenderMode(
  operands: StripOcrOperand[],
  state: StripOcrState,
): void {
  const mode = asNum(operands.at(-1)?.val);
  if (mode === undefined) return;
  state.trMode = mode;
  if (state.inTextBlock && mode === 3) state.btHadInvisible = true;
}

function handleStripTextShow(state: StripOcrState): void {
  if (!state.inTextBlock) return;
  if (state.trMode === 3) state.btHadInvisible = true;
  else state.btHadVisible = true;
}

function handleStripTextBlockEnd(tokenEnd: number, state: StripOcrState): void {
  if (
    state.inTextBlock &&
    state.btHadInvisible &&
    !state.btHadVisible &&
    state.readdleDepth === 0
  ) {
    state.removeSpans.push([state.btStart, tokenEnd]);
    state.strippedBlocks++;
  }
  state.inTextBlock = false;
}

function applyStripOcrOperator(
  op: string,
  operands: StripOcrOperand[],
  tokenStart: number,
  tokenEnd: number,
  state: StripOcrState,
): void {
  switch (op) {
    case "q":
      state.trStack.push(state.trMode);
      break;
    case "Q":
      state.trMode = state.trStack.pop() ?? 0;
      break;
    case "BDC":
    case "BMC":
      handleMarkedContentStart(op, operands, tokenStart, state);
      break;
    case "EMC":
      handleMarkedContentEnd(tokenEnd, state);
      break;
    case "BT":
      state.inTextBlock = true;
      state.btStart = tokenStart;
      state.btHadInvisible = false;
      state.btHadVisible = false;
      break;
    case "Tr":
      handleStripTextRenderMode(operands, state);
      break;
    case "Tj":
    case "TJ":
    case "'":
    case '"':
      handleStripTextShow(state);
      break;
    case "ET":
      handleStripTextBlockEnd(tokenEnd, state);
      break;
    default:
      break;
  }
}

function removeMergedSpans(
  contentBuf: Buffer,
  removeSpans: [number, number][],
): Buffer {
  removeSpans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const span of removeSpans) {
    const prev = merged.at(-1);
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
  return Buffer.concat(chunks);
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
  const operands: StripOcrOperand[] = [];
  const state: StripOcrState = {
    removeSpans: [],
    strippedBlocks: 0,
    trMode: 0,
    trStack: [],
    inTextBlock: false,
    btStart: 0,
    btHadInvisible: false,
    btHadVisible: false,
    readdleDepth: 0,
    readdleStart: -1,
  };

  while (advanceToNextContentToken(tok, contentBuf, operands)) {
    const tokenStart = tok.pos;
    const v = tok.readValue();
    const tokenEnd = tok.pos;
    if (v === undefined) break;

    const op = asStripOperator(v, contentBuf, tokenStart);
    if (op === undefined) {
      operands.push({ val: v, start: tokenStart });
      continue;
    }
    applyStripOcrOperator(op, operands, tokenStart, tokenEnd, state);
    operands.length = 0;
  }

  if (state.removeSpans.length === 0) {
    return { cleaned: contentBuf, strippedBlocks: 0 };
  }
  return {
    cleaned: removeMergedSpans(contentBuf, state.removeSpans),
    strippedBlocks: state.strippedBlocks,
  };
}
