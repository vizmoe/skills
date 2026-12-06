import zlib from "node:zlib";
import { sha256 } from "../hash.js";
import type {
  PdfLineGeometry,
  PdfOutlineNode,
  PdfRepairPageAlignment,
  PdfSpecPage,
} from "../pdf-model.js";
import type { PageRecord } from "./inspect.js";
import type { PdfDocumentParser } from "./parser.js";
import { collectPageTranscribedLines } from "./spec-verify.js";
import { asArr, asNum, dictGet, type PdfVal } from "./tokenizer.js";
import {
  encodeUtf16BeHex,
  formatPdfNumber,
  serializePdfVal,
} from "./ttf-glyphless.js";

export interface PlacedOcrLine {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  vertical?: boolean;
}

export function planPageOcrPlacements(
  sp: PdfSpecPage,
  rec: PageRecord,
  geometry: PdfLineGeometry[],
): {
  placements: PlacedOcrLine[];
  alignment: PdfRepairPageAlignment;
} {
  const textLines = collectPageTranscribedLines(sp);
  const geomSource = geometry[0]?.source;
  if (textLines.length === 0) {
    return {
      placements: [],
      alignment: {
        page: sp.page,
        mode: "skipped-empty",
        geometryLines: geometry.length,
        textLines: 0,
        ...(geomSource ? { geometrySource: geomSource } : {}),
      },
    };
  }

  if (geometry.length === textLines.length) {
    const placements: PlacedOcrLine[] = textLines.map((text, idx) => {
      const box = geometry[idx];
      return {
        text,
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        vertical: box.vertical,
      };
    });
    return {
      placements,
      alignment: {
        page: sp.page,
        mode: "line-matched",
        geometryLines: geometry.length,
        textLines: textLines.length,
        ...(geomSource ? { geometrySource: geomSource } : {}),
      },
    };
  }

  // Explicit block-level fallback when line counts mismatch or geometry is absent.
  const marginX = Math.max(12, rec.widthPt * 0.06);
  const marginY = Math.max(12, rec.heightPt * 0.06);
  let areaMinX = marginX;
  let areaMaxX = Math.max(marginX + 20, rec.widthPt - marginX);
  let areaMinY = marginY;
  let areaMaxY = Math.max(marginY + 20, rec.heightPt - marginY);
  if (geometry.length > 0) {
    areaMinX = Math.max(4, Math.min(...geometry.map((g) => g.x)));
    areaMaxX = Math.min(
      rec.widthPt - 4,
      Math.max(...geometry.map((g) => g.x + g.width)),
    );
    areaMinY = Math.max(4, Math.min(...geometry.map((g) => g.y)));
    areaMaxY = Math.min(
      rec.heightPt - 4,
      Math.max(...geometry.map((g) => g.y + g.height)),
    );
    if (areaMaxX - areaMinX < 20) {
      areaMinX = marginX;
      areaMaxX = Math.max(marginX + 20, rec.widthPt - marginX);
    }
    if (areaMaxY - areaMinY < 20) {
      areaMinY = marginY;
      areaMaxY = Math.max(marginY + 20, rec.heightPt - marginY);
    }
  }

  const totalH = Math.max(20, areaMaxY - areaMinY);
  const boxW = Math.max(20, areaMaxX - areaMinX);
  const sliceH = totalH / textLines.length;

  const placements: PlacedOcrLine[] = textLines.map((text, idx) => {
    const boxH = Math.max(6, Math.min(20, sliceH * 0.72));
    const y = Math.max(
      4,
      areaMaxY - (idx + 1) * sliceH + (sliceH - boxH) * 0.5,
    );
    return {
      text,
      x: areaMinX,
      y,
      width: boxW,
      height: boxH,
    };
  });

  return {
    placements,
    alignment: {
      page: sp.page,
      mode: "block-fallback",
      geometryLines: geometry.length,
      textLines: textLines.length,
      ...(geomSource ? { geometrySource: geomSource } : {}),
    },
  };
}

export function buildInvisibleOcrStream(
  placements: PlacedOcrLine[],
  rec: PageRecord,
  fontResourceName: string,
  encodeTextHex: (text: string) => string,
): Buffer {
  if (placements.length === 0) return Buffer.alloc(0);
  const lines: string[] = ["q"];
  for (const item of placements) {
    const clean = item.text.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    const glyphCount = Math.max(1, Array.from(clean).length);
    const x = Math.max(2, Math.min(rec.widthPt - 10, item.x));
    const y = Math.max(2, Math.min(rec.heightPt - 4, item.y));
    const availW = Math.max(8, Math.min(item.width, rec.widthPt - x - 2));

    let fontSize = Math.max(4, Math.min(24, item.height * 0.85));
    let naturalW = glyphCount * fontSize;
    let tz = (availW / Math.max(1, naturalW)) * 100;
    if (tz < 10) {
      fontSize = Math.max(1.5, availW / (glyphCount * 0.1));
      naturalW = glyphCount * fontSize;
      tz = Math.max(5, Math.min(400, (availW / Math.max(1, naturalW)) * 100));
    } else if (tz > 400) {
      tz = 400;
    }

    const hex = encodeTextHex(clean);
    if (item.vertical) {
      lines.push(
        `BT 3 Tr /${fontResourceName} ${formatPdfNumber(fontSize)} Tf ${formatPdfNumber(tz)} Tz 0 -1 1 0 ${formatPdfNumber(x)} ${formatPdfNumber(y)} Tm ${hex} Tj ET`,
      );
    } else {
      lines.push(
        `BT 3 Tr /${fontResourceName} ${formatPdfNumber(fontSize)} Tf ${formatPdfNumber(tz)} Tz 1 0 0 1 ${formatPdfNumber(x)} ${formatPdfNumber(y)} Tm ${hex} Tj ET`,
      );
    }
  }
  lines.push("Q");
  return Buffer.from(lines.join("\n") + "\n", "latin1");
}

export function buildOutlineObjects(
  outline: PdfOutlineNode[],
  pageRecords: PageRecord[],
  allocObj: () => number,
  objects: Map<number, { gen: number; body: Buffer }>,
): { rootObjNum: number; count: number } | null {
  if (outline.length === 0) return null;
  const pageByNumber = new Map(pageRecords.map((r) => [r.page, r]));
  const rootObjNum = allocObj();
  let totalEntries = 0;

  const buildLevel = (
    nodes: PdfOutlineNode[],
    parentObjNum: number,
  ): { first: number; last: number; count: number } => {
    const ids = nodes.map(() => allocObj());
    let visibleCount = 0;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const objNum = ids[i];
      totalEntries++;
      visibleCount++;
      const targetPage =
        pageByNumber.get(node.page) ??
        pageRecords[
          Math.min(pageRecords.length - 1, Math.max(0, node.page - 1))
        ];
      const parts: string[] = [
        `/Title ${encodeUtf16BeHex(node.title)}`,
        `/Parent ${parentObjNum} 0 R`,
      ];
      if (i > 0) parts.push(`/Prev ${ids[i - 1]} 0 R`);
      if (i + 1 < nodes.length) parts.push(`/Next ${ids[i + 1]} 0 R`);
      if (targetPage) {
        parts.push(`/Dest [${targetPage.objNum} ${targetPage.gen} R /Fit]`);
      }
      if (node.children.length > 0) {
        const sub = buildLevel(node.children, objNum);
        parts.push(
          `/First ${sub.first} 0 R`,
          `/Last ${sub.last} 0 R`,
          `/Count ${sub.count}`,
        );
        visibleCount += sub.count;
      }
      objects.set(objNum, {
        gen: 0,
        body: Buffer.from(`<< ${parts.join(" ")} >>`, "latin1"),
      });
    }
    return {
      first: ids[0],
      last: ids.at(-1)!,
      count: visibleCount,
    };
  };

  const top = buildLevel(outline, rootObjNum);
  objects.set(rootObjNum, {
    gen: 0,
    body: Buffer.from(
      `<< /Type /Outlines /First ${top.first} 0 R /Last ${top.last} 0 R /Count ${top.count} >>`,
      "latin1",
    ),
  });
  return { rootObjNum, count: totalEntries };
}

function buildUpdatedIdArray(
  parser: PdfDocumentParser,
  sourceSha256: string,
  updateSeed: string,
): PdfVal | undefined {
  const origId = asArr(parser.resolve(dictGet(parser.trailer, "ID")));
  if (!origId || origId.length < 1) return undefined;
  const first = origId[0];
  const secondBytes = Buffer.from(
    sha256(`${sourceSha256}:${updateSeed}`).slice(0, 32),
    "hex",
  );
  return [first, { kind: "str", raw: secondBytes, hex: true }];
}

function groupContiguousSubsections(
  nums: number[],
): { start: number; items: number[] }[] {
  const sorted = nums.toSorted((a, b) => a - b);
  const groups: { start: number; items: number[] }[] = [];
  for (const n of sorted) {
    const prev = groups.at(-1);
    if (prev?.items.at(-1) === n - 1) {
      prev.items.push(n);
    } else {
      groups.push({ start: n, items: [n] });
    }
  }
  return groups;
}

interface CommonTrailerMeta {
  rootVal: PdfVal | undefined;
  infoVal: PdfVal | undefined;
  updatedId: PdfVal | undefined;
  startXrefOffset: number;
}

function appendCommonTrailerParts(
  parts: string[],
  meta: CommonTrailerMeta,
): void {
  if (meta.rootVal) parts.push(`/Root ${serializePdfVal(meta.rootVal)}`);
  if (meta.infoVal) parts.push(`/Info ${serializePdfVal(meta.infoVal)}`);
  if (meta.updatedId) parts.push(`/ID ${serializePdfVal(meta.updatedId)}`);
  if (meta.startXrefOffset > 0) parts.push(`/Prev ${meta.startXrefOffset}`);
}

function appendXrefStreamSection(args: {
  chunks: Buffer[];
  offsets: Map<number, { offset: number; gen: number }>;
  xrefObjNum: number;
  xrefOffset: number;
  origSize: number;
  trailerMeta: CommonTrailerMeta;
}): { bytes: Buffer; xrefFormat: "xref-stream" } {
  const { chunks, offsets, xrefObjNum, xrefOffset, origSize, trailerMeta } =
    args;
  offsets.set(xrefObjNum, { offset: xrefOffset, gen: 0 });
  const newSize = Math.max(origSize, xrefObjNum + 1);
  const subsections = groupContiguousSubsections([...offsets.keys()]);

  const indexVals: number[] = [];
  const rowBufs: Buffer[] = [];
  for (const sub of subsections) {
    indexVals.push(sub.start, sub.items.length);
    for (const objNum of sub.items) {
      const meta = offsets.get(objNum)!;
      const row = Buffer.alloc(7);
      row[0] = 1;
      row.writeUInt32BE(meta.offset, 1);
      row.writeUInt16BE(meta.gen, 5);
      rowBufs.push(row);
    }
  }

  const compressed = zlib.deflateSync(Buffer.concat(rowBufs));
  const dictParts: string[] = [
    "/Type /XRef",
    `/Size ${newSize}`,
    `/Index [${indexVals.join(" ")}]`,
    "/W [1 4 2]",
  ];
  appendCommonTrailerParts(dictParts, trailerMeta);
  dictParts.push("/Filter /FlateDecode", `/Length ${compressed.length}`);

  chunks.push(
    Buffer.from(
      `${xrefObjNum} 0 obj\n<< ${dictParts.join(" ")} >>\nstream\n`,
      "latin1",
    ),
    compressed,
    Buffer.from(
      `\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`,
      "latin1",
    ),
  );
  return { bytes: Buffer.concat(chunks), xrefFormat: "xref-stream" };
}

function appendClassicXrefSection(args: {
  chunks: Buffer[];
  offsets: Map<number, { offset: number; gen: number }>;
  sortedNums: number[];
  xrefOffset: number;
  origSize: number;
  nextObjNum: number;
  trailerMeta: CommonTrailerMeta;
}): { bytes: Buffer; xrefFormat: "classic" } {
  const {
    chunks,
    offsets,
    sortedNums,
    xrefOffset,
    origSize,
    nextObjNum,
    trailerMeta,
  } = args;
  const lastObjNum = sortedNums.at(-1);
  const newSize = Math.max(
    origSize,
    nextObjNum,
    lastObjNum !== undefined ? lastObjNum + 1 : 0,
  );
  const subsections = groupContiguousSubsections(sortedNums);
  const xrefLines: string[] = ["xref\n"];
  for (const sub of subsections) {
    xrefLines.push(`${sub.start} ${sub.items.length}\n`);
    for (const objNum of sub.items) {
      const meta = offsets.get(objNum)!;
      xrefLines.push(
        `${String(meta.offset).padStart(10, "0")} ${String(meta.gen).padStart(5, "0")} n \n`,
      );
    }
  }

  const trailerParts: string[] = [`/Size ${newSize}`];
  appendCommonTrailerParts(trailerParts, trailerMeta);

  chunks.push(
    Buffer.from(xrefLines.join(""), "latin1"),
    Buffer.from(
      `trailer\n<< ${trailerParts.join(" ")} >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
      "latin1",
    ),
  );
  return { bytes: Buffer.concat(chunks), xrefFormat: "classic" };
}

export function appendIncrementalPdfUpdate(args: {
  sourceBytes: Buffer;
  sourceSha256: string;
  parser: PdfDocumentParser;
  updatedObjects: Map<number, { gen: number; body: Buffer }>;
  nextObjNum: number;
}): { bytes: Buffer; xrefFormat: "classic" | "xref-stream" } {
  const { sourceBytes, sourceSha256, parser, updatedObjects, nextObjNum } =
    args;
  const lastByte = sourceBytes.at(-1);
  const needsNewline =
    lastByte !== undefined && lastByte !== 0x0a && lastByte !== 0x0d;

  const chunks: Buffer[] = [sourceBytes];
  if (needsNewline) chunks.push(Buffer.from("\n", "latin1"));
  let offset = sourceBytes.length + (needsNewline ? 1 : 0);

  const offsets = new Map<number, { offset: number; gen: number }>();
  const sortedNums = [...updatedObjects.keys()].toSorted((a, b) => a - b);
  for (const num of sortedNums) {
    const entry = updatedObjects.get(num)!;
    offsets.set(num, { offset, gen: entry.gen });
    const wrapped = Buffer.concat([
      Buffer.from(`${num} ${entry.gen} obj\n`, "latin1"),
      entry.body,
      Buffer.from("\nendobj\n", "latin1"),
    ]);
    chunks.push(wrapped);
    offset += wrapped.length;
  }

  const trailerMeta: CommonTrailerMeta = {
    rootVal: dictGet(parser.trailer, "Root"),
    infoVal: dictGet(parser.trailer, "Info"),
    updatedId: buildUpdatedIdArray(
      parser,
      sourceSha256,
      `${sortedNums.join(",")}:${offset}`,
    ),
    startXrefOffset: parser.startXrefOffset,
  };
  const origSize =
    asNum(dictGet(parser.trailer, "Size")) ?? parser.maxObjNum + 1;

  if (parser.usesXrefStream) {
    return appendXrefStreamSection({
      chunks,
      offsets,
      xrefObjNum: nextObjNum,
      xrefOffset: offset,
      origSize,
      trailerMeta,
    });
  }

  return appendClassicXrefSection({
    chunks,
    offsets,
    sortedNums,
    xrefOffset: offset,
    origSize,
    nextObjNum,
    trailerMeta,
  });
}
