export type PdfRef = { kind: "ref"; num: number; gen: number };
export type PdfName = { kind: "name"; value: string };
export type PdfStr = { kind: "str"; raw: Buffer; hex: boolean };
export type PdfDict = { kind: "dict"; entries: Map<string, PdfVal> };
export type PdfStream = { kind: "stream"; dict: PdfDict; rawData: Buffer };
export type PdfVal =
  | null
  | boolean
  | number
  | PdfName
  | PdfStr
  | PdfRef
  | PdfVal[]
  | PdfDict
  | PdfStream;

export type XrefEntry =
  | { type: "uncompressed"; offset: number; gen: number }
  | { type: "compressed"; objStm: number; index: number };

export const PDF_DOC_ENCODING: Record<number, number> = {
  0x80: 0x2022,
  0x81: 0x2020,
  0x82: 0x2021,
  0x83: 0x2026,
  0x84: 0x2014,
  0x85: 0x2013,
  0x86: 0x0192,
  0x87: 0x2044,
  0x88: 0x2039,
  0x89: 0x203a,
  0x8a: 0x2212,
  0x8b: 0x2030,
  0x8c: 0x201e,
  0x8d: 0x201c,
  0x8e: 0x201d,
  0x8f: 0x2018,
  0x90: 0x2019,
  0x91: 0x201a,
  0x92: 0x2122,
  0x93: 0xfb01,
  0x94: 0xfb02,
  0x95: 0x0141,
  0x96: 0x0152,
  0x97: 0x0160,
  0x98: 0x0178,
  0x99: 0x017d,
  0x9a: 0x0131,
  0x9b: 0x0142,
  0x9c: 0x0153,
  0x9d: 0x0161,
  0x9e: 0x017e,
  0xa0: 0x20ac,
};

function isWhite(b: number): boolean {
  return (
    b === 0x00 ||
    b === 0x09 ||
    b === 0x0a ||
    b === 0x0c ||
    b === 0x0d ||
    b === 0x20
  );
}

function isDelim(b: number): boolean {
  return (
    b === 0x28 ||
    b === 0x29 ||
    b === 0x3c ||
    b === 0x3e ||
    b === 0x5b ||
    b === 0x5d ||
    b === 0x7b ||
    b === 0x7d ||
    b === 0x2f ||
    b === 0x25
  );
}

export class PdfTokenizer {
  pos: number;
  readonly buf: Buffer;

  constructor(buf: Buffer, pos = 0) {
    this.buf = buf;
    this.pos = pos;
  }

  skipWsAndComments(): void {
    while (this.pos < this.buf.length) {
      const b = this.buf[this.pos];
      if (isWhite(b)) {
        this.pos++;
      } else if (b === 0x25) {
        while (
          this.pos < this.buf.length &&
          this.buf[this.pos] !== 0x0a &&
          this.buf[this.pos] !== 0x0d
        ) {
          this.pos++;
        }
      } else {
        break;
      }
    }
  }

  peekWord(): string {
    const saved = this.pos;
    this.skipWsAndComments();
    const start = this.pos;
    while (
      this.pos < this.buf.length &&
      !isWhite(this.buf[this.pos]) &&
      !isDelim(this.buf[this.pos])
    ) {
      this.pos++;
    }
    const word = this.buf.subarray(start, this.pos).toString("latin1");
    this.pos = saved;
    return word;
  }

  readValue(): PdfVal | undefined {
    this.skipWsAndComments();
    if (this.pos >= this.buf.length) return undefined;
    const b = this.buf[this.pos];

    if (b === 0x2f) return this.readName();
    if (b === 0x28) return this.readLiteralString();
    if (b === 0x3c) return this.readAngleBracket();
    if (b === 0x5b) return this.readArray();
    return this.readAtom();
  }

  private readName(): PdfName {
    this.pos++;
    const bytes: number[] = [];
    while (
      this.pos < this.buf.length &&
      !isWhite(this.buf[this.pos]) &&
      !isDelim(this.buf[this.pos])
    ) {
      if (
        this.buf[this.pos] === 0x23 &&
        this.pos + 2 < this.buf.length &&
        /^[0-9a-fA-F]{2}$/.test(
          this.buf.subarray(this.pos + 1, this.pos + 3).toString("ascii"),
        )
      ) {
        bytes.push(
          Number.parseInt(
            this.buf.subarray(this.pos + 1, this.pos + 3).toString("ascii"),
            16,
          ),
        );
        this.pos += 3;
      } else {
        bytes.push(this.buf[this.pos++]);
      }
    }
    return { kind: "name", value: Buffer.from(bytes).toString("utf8") };
  }

  private readLiteralString(): PdfStr {
    this.pos++;
    let depth = 1;
    const out: number[] = [];
    while (this.pos < this.buf.length && depth > 0) {
      const ch = this.buf[this.pos++];
      if (ch === 0x5c) {
        if (this.pos >= this.buf.length) break;
        const esc = this.buf[this.pos++];
        if (esc === 0x6e) out.push(0x0a);
        else if (esc === 0x72) out.push(0x0d);
        else if (esc === 0x74) out.push(0x09);
        else if (esc === 0x62) out.push(0x08);
        else if (esc === 0x66) out.push(0x0c);
        else if (esc === 0x0a) continue;
        else if (esc === 0x0d) {
          if (this.buf[this.pos] === 0x0a) this.pos++;
        } else if (esc >= 0x30 && esc <= 0x37) {
          let oct = esc - 0x30;
          for (let k = 0; k < 2 && this.pos < this.buf.length; k++) {
            const d = this.buf[this.pos];
            if (d >= 0x30 && d <= 0x37) {
              oct = (oct << 3) | (d - 0x30);
              this.pos++;
            } else break;
          }
          out.push(oct & 0xff);
        } else out.push(esc);
      } else if (ch === 0x28) {
        depth++;
        out.push(ch);
      } else if (ch === 0x29) {
        depth--;
        if (depth > 0) out.push(ch);
      } else {
        out.push(ch);
      }
    }
    return { kind: "str", raw: Buffer.from(out), hex: false };
  }

  private readAngleBracket(): PdfDict | PdfStr {
    if (this.buf[this.pos + 1] === 0x3c) {
      this.pos += 2;
      const entries = new Map<string, PdfVal>();
      while (this.pos < this.buf.length) {
        this.skipWsAndComments();
        if (this.buf[this.pos] === 0x3e && this.buf[this.pos + 1] === 0x3e) {
          this.pos += 2;
          break;
        }
        const key = this.readValue();
        if (
          !key ||
          typeof key !== "object" ||
          Array.isArray(key) ||
          key.kind !== "name"
        ) {
          break;
        }
        const val = this.readValue();
        if (val !== undefined) entries.set(key.value, val);
      }
      return { kind: "dict", entries };
    }
    this.pos++;
    let hex = "";
    while (this.pos < this.buf.length && this.buf[this.pos] !== 0x3e) {
      const ch = this.buf[this.pos++];
      if (!isWhite(ch)) hex += String.fromCharCode(ch);
    }
    if (this.buf[this.pos] === 0x3e) this.pos++;
    if (hex.length % 2 === 1) hex += "0";
    return { kind: "str", raw: Buffer.from(hex, "hex"), hex: true };
  }

  private readArray(): PdfVal[] {
    this.pos++;
    const arr: PdfVal[] = [];
    while (this.pos < this.buf.length) {
      this.skipWsAndComments();
      if (this.buf[this.pos] === 0x5d) {
        this.pos++;
        break;
      }
      const item = this.readValue();
      if (item === undefined) break;
      arr.push(item);
    }
    return arr;
  }

  private readAtom(): PdfVal | undefined {
    const start = this.pos;
    while (
      this.pos < this.buf.length &&
      !isWhite(this.buf[this.pos]) &&
      !isDelim(this.buf[this.pos])
    ) {
      this.pos++;
    }
    const token = this.buf.subarray(start, this.pos).toString("latin1");
    if (!token) {
      this.pos++;
      return undefined;
    }
    if (token === "null") return null;
    if (token === "true") return true;
    if (token === "false") return false;
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) {
      const n = Number(token);
      if (Number.isInteger(n) && n >= 0 && !token.includes(".")) {
        const saved = this.pos;
        const second = this.readNumberToken();
        if (
          second !== undefined &&
          Number.isInteger(second) &&
          second >= 0 &&
          this.peekWord() === "R"
        ) {
          this.skipWsAndComments();
          this.pos += 1;
          return { kind: "ref", num: n, gen: second };
        }
        this.pos = saved;
      }
      return n;
    }
    return { kind: "name", value: token };
  }

  private readNumberToken(): number | undefined {
    this.skipWsAndComments();
    const start = this.pos;
    while (
      this.pos < this.buf.length &&
      !isWhite(this.buf[this.pos]) &&
      !isDelim(this.buf[this.pos])
    ) {
      this.pos++;
    }
    const token = this.buf.subarray(start, this.pos).toString("latin1");
    return /^\d+$/.test(token) ? Number(token) : undefined;
  }
}

export function dictGet(
  dict: PdfDict | undefined,
  key: string,
): PdfVal | undefined {
  return dict?.entries.get(key);
}

export function asName(val: PdfVal | undefined): string | undefined {
  return val &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    val.kind === "name"
    ? val.value
    : undefined;
}

export function asNum(val: PdfVal | undefined): number | undefined {
  return typeof val === "number" ? val : undefined;
}

export function asArr(val: PdfVal | undefined): PdfVal[] | undefined {
  return Array.isArray(val) ? val : undefined;
}

export function asDict(val: PdfVal | undefined): PdfDict | undefined {
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
  if (val.kind === "dict") return val;
  if (val.kind === "stream") return val.dict;
  return undefined;
}

export function asRef(val: PdfVal | undefined): PdfRef | undefined {
  return val &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    val.kind === "ref"
    ? val
    : undefined;
}

export function decodePdfString(val: PdfVal | undefined): string | undefined {
  if (
    !val ||
    typeof val !== "object" ||
    Array.isArray(val) ||
    val.kind !== "str"
  ) {
    return undefined;
  }
  const raw = val.raw;
  if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < raw.length; i += 2) {
      out += String.fromCharCode((raw[i] << 8) | raw[i + 1]);
    }
    return out;
  }
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    return raw.subarray(2).toString("utf16le");
  }
  let out = "";
  for (const byte of raw) {
    out += String.fromCharCode(PDF_DOC_ENCODING[byte] ?? byte);
  }
  return out;
}

export function applyPngPredictor(
  data: Buffer,
  predictor: number,
  columns: number,
  colors = 1,
  bpc = 8,
): Buffer {
  if (predictor <= 1) return data;
  if (predictor >= 10 && predictor <= 15) {
    const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
    const rowBytes = Math.ceil((columns * colors * bpc) / 8);
    const stride = rowBytes + 1;
    const rows = Math.floor(data.length / stride);
    const out = Buffer.alloc(rows * rowBytes);
    let prev = Buffer.alloc(rowBytes);
    for (let r = 0; r < rows; r++) {
      const filter = data[r * stride];
      const cur = Buffer.alloc(rowBytes);
      for (let i = 0; i < rowBytes; i++) {
        const raw = data[r * stride + 1 + i] ?? 0;
        const left = i >= bpp ? cur[i - bpp] : 0;
        const up = prev[i] ?? 0;
        const upLeft = i >= bpp ? (prev[i - bpp] ?? 0) : 0;
        if (filter === 0) cur[i] = raw;
        else if (filter === 1) cur[i] = (raw + left) & 0xff;
        else if (filter === 2) cur[i] = (raw + up) & 0xff;
        else if (filter === 3) {
          cur[i] = (raw + Math.floor((left + up) / 2)) & 0xff;
        } else if (filter === 4) {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          cur[i] = (raw + pr) & 0xff;
        } else {
          cur[i] = raw;
        }
      }
      cur.copy(out, r * rowBytes);
      prev = cur;
    }
    return out;
  }
  return data;
}

export function ascii85Decode(input: Buffer): Buffer {
  const out: number[] = [];
  let tuple: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === 0x7e) break;
    if (isWhite(c)) continue;
    if (c === 0x7a && tuple.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    if (c < 0x21 || c > 0x75) continue;
    tuple.push(c - 0x21);
    if (tuple.length === 5) {
      let val = 0;
      for (const d of tuple) val = val * 85 + d;
      out.push(
        (val >>> 24) & 0xff,
        (val >>> 16) & 0xff,
        (val >>> 8) & 0xff,
        val & 0xff,
      );
      tuple = [];
    }
  }
  if (tuple.length > 1) {
    const count = tuple.length - 1;
    while (tuple.length < 5) tuple.push(84);
    let val = 0;
    for (const d of tuple) val = val * 85 + d;
    const tail = [
      (val >>> 24) & 0xff,
      (val >>> 16) & 0xff,
      (val >>> 8) & 0xff,
      val & 0xff,
    ];
    for (let i = 0; i < count; i++) out.push(tail[i]);
  }
  return Buffer.from(out);
}
