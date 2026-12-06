import type {
  OcrTrust,
  PdfBlock,
  PdfClassification,
  PdfFootnoteItem,
  PdfImageInventoryItem,
  PdfInlineRun,
} from "../pdf-model.js";
import type { ExtractedTextLine } from "./bbox-layout.js";
import type { PositionedRun } from "./text-extract.js";

function compareColumnRuns(a: PositionedRun, b: PositionedRun): number {
  if (a.vertical) {
    return Math.abs(b.x - a.x) > 3 ? b.x - a.x : b.y - a.y;
  }
  const yTolerance = Math.max(3, Math.min(a.fontSize, b.fontSize) * 0.45);
  return Math.abs(b.y - a.y) > yTolerance ? b.y - a.y : a.x - b.x;
}

function belongsToRunBucket(
  prev: PositionedRun[] | undefined,
  run: PositionedRun,
): prev is PositionedRun[] {
  const first = prev?.[0];
  if (!first || first.vertical !== run.vertical) return false;
  const prevCoord = run.vertical ? first.x : first.y;
  const runCoord = run.vertical ? run.x : run.y;
  return Math.abs(prevCoord - runCoord) <= Math.max(3, first.fontSize * 0.45);
}

function joinGroupRunsText(group: PositionedRun[], vertical: boolean): string {
  let text = "";
  for (let i = 0; i < group.length; i++) {
    const cur = group[i];
    if (i > 0 && !vertical && !text.endsWith(" ")) {
      const prev = group[i - 1];
      const prevEnd = prev.x + prev.text.length * prev.fontSize * 0.52;
      if (cur.x - prevEnd > cur.fontSize * 0.35) {
        const prevCp = text.codePointAt(text.length - 1) ?? 0;
        const nextCp = cur.text.codePointAt(0) ?? 0;
        if (prevCp < 0x2e80 && nextCp < 0x2e80) text += " ";
      }
    }
    text += cur.text;
  }
  return text;
}

function buildLineFromRunGroup(
  group: PositionedRun[],
  pageWidth: number,
  flowIndex: number,
  source: "ocr-layer" | "bbox-layout",
): ExtractedTextLine {
  const vertical = group[0].vertical;
  const ordered = group.toSorted((a, b) => (vertical ? b.y - a.y : a.x - b.x));
  const text = joinGroupRunsText(ordered, vertical);
  const fontSize = Math.max(...ordered.map((g) => g.fontSize));
  const minX = Math.min(...ordered.map((g) => g.x));
  const minY = Math.min(...ordered.map((g) => g.y));
  const estWidth = vertical
    ? fontSize * 1.1
    : Math.min(pageWidth, Math.max(fontSize, text.length * fontSize * 0.6));
  const estHeight = vertical
    ? Math.max(fontSize, text.length * fontSize * 0.95)
    : fontSize * 1.2;
  const normalizedText = text.replace(/ {2,}/g, " ").trim();
  return {
    text: normalizedText,
    x: Math.round(minX * 100) / 100,
    y: Math.round(minY * 100) / 100,
    width: Math.round(estWidth * 100) / 100,
    height: Math.round(estHeight * 100) / 100,
    ...(vertical ? { vertical: true } : {}),
    fontSize,
    flowIndex,
    source,
  };
}

function groupColumnRuns(
  colRuns: PositionedRun[],
  flowIndex: number,
  pageWidth: number,
  source: "ocr-layer" | "bbox-layout",
): ExtractedTextLine[] {
  const buckets: PositionedRun[][] = [];
  const sorted = colRuns.toSorted(compareColumnRuns);
  for (const r of sorted) {
    const prev = buckets.at(-1);
    if (belongsToRunBucket(prev, r)) {
      prev.push(r);
    } else {
      buckets.push([r]);
    }
  }
  return buckets
    .map((group) => buildLineFromRunGroup(group, pageWidth, flowIndex, source))
    .filter((l) => l.text.length > 0);
}

export function groupRunsIntoLines(
  runs: PositionedRun[],
  pageWidth: number,
  source: "ocr-layer" | "bbox-layout" = "ocr-layer",
): {
  lines: ExtractedTextLine[];
  visibleChars: number;
  invisibleChars: number;
} {
  let visibleChars = 0;
  let invisibleChars = 0;
  for (const r of runs) {
    const len = r.text.replace(/\s+/g, "").length;
    if (r.renderMode === 3) invisibleChars += len;
    else visibleChars += len;
  }
  if (!runs.length) return { lines: [], visibleChars, invisibleChars };

  const nonEmpty = runs.filter((r) => r.text.trim().length > 0);
  const midX = pageWidth * 0.5;
  const leftRuns = nonEmpty.filter(
    (r) => !r.vertical && r.x + r.text.length * r.fontSize * 0.45 < midX - 8,
  );
  const rightRuns = nonEmpty.filter((r) => !r.vertical && r.x > midX + 8);
  const hasTwoColumns =
    leftRuns.length >= 2 &&
    rightRuns.length >= 2 &&
    leftRuns.length + rightRuns.length >= nonEmpty.length * 0.8;

  const lines = hasTwoColumns
    ? [
        ...groupColumnRuns(
          nonEmpty.filter((r) => !rightRuns.includes(r)),
          0,
          pageWidth,
          source,
        ),
        ...groupColumnRuns(rightRuns, 1, pageWidth, source),
      ]
    : groupColumnRuns(nonEmpty, 0, pageWidth, source);

  return { lines, visibleChars, invisibleChars };
}

function collectPageAnomalies(args: {
  invisibleChars: number;
  images: PdfImageInventoryItem[];
  hasReaddleOcr: boolean;
  textSample: string;
}): string[] {
  const anomalies: string[] = [];
  if (args.hasReaddleOcr) {
    anomalies.push(
      "Embedded /ReaddleObject OCR layer detected; require visual verification",
    );
  }
  if (args.invisibleChars > 0) {
    anomalies.push(
      "Invisible Tr=3 OCR text stream present; never trust without visual proofreading",
    );
  }
  const replacementCount = (
    args.textSample.match(/[\ufffd\ue000-\uf8ff]/g) ?? []
  ).length;
  if (replacementCount > 0) {
    anomalies.push(
      `Private-use or replacement characters detected (${replacementCount})`,
    );
  }
  for (const img of args.images) {
    if (
      img.estimatedDpi !== undefined &&
      img.estimatedDpi < 150 &&
      img.width >= 120
    ) {
      anomalies.push(
        `Low-DPI embedded image ${img.name} (~${img.estimatedDpi} DPI)`,
      );
    }
  }
  return anomalies;
}

function hasSubstantialPageImage(images: PdfImageInventoryItem[]): boolean {
  return images.some((img) => img.width >= 300 && img.height >= 300);
}

export function classifyPage(args: {
  visibleChars: number;
  invisibleChars: number;
  images: PdfImageInventoryItem[];
  hasReaddleOcr: boolean;
  textSample: string;
}): {
  classification: PdfClassification;
  ocrTrust: OcrTrust;
  anomalies: string[];
} {
  const anomalies = collectPageAnomalies(args);
  const totalChars = args.visibleChars + args.invisibleChars;
  if (totalChars === 0 && args.images.length === 0) {
    return { classification: "empty", ocrTrust: "none", anomalies };
  }
  if (
    args.hasReaddleOcr ||
    (args.invisibleChars > 0 && args.visibleChars === 0)
  ) {
    return {
      classification: "scanned",
      ocrTrust: "unverified-embedded",
      anomalies,
    };
  }
  if (args.visibleChars === 0 && args.images.length > 0) {
    return { classification: "scanned", ocrTrust: "none", anomalies };
  }
  if (
    args.visibleChars > 0 &&
    (args.invisibleChars > 0 || hasSubstantialPageImage(args.images))
  ) {
    const ocrTrust: OcrTrust =
      args.invisibleChars > 0 ? "unverified-embedded" : "digital-native";
    return { classification: "hybrid", ocrTrust, anomalies };
  }
  return { classification: "digital", ocrTrust: "digital-native", anomalies };
}

function replaceFirstMarkerInRuns(
  runs: PdfInlineRun[],
  marker: string,
  fnId: string,
  label: string,
): PdfInlineRun[] | null {
  let linked = false;
  const nextRuns: PdfInlineRun[] = [];
  for (const runItem of runs) {
    if (runItem.kind !== "text" || linked) {
      nextRuns.push(runItem);
      continue;
    }
    const pos = runItem.text.indexOf(marker);
    if (pos < 0) {
      nextRuns.push(runItem);
      continue;
    }
    const before = runItem.text.slice(0, pos);
    const after = runItem.text.slice(pos + marker.length);
    if (before) nextRuns.push({ ...runItem, text: before });
    nextRuns.push({ kind: "noteref", id: fnId, label });
    if (after) nextRuns.push({ ...runItem, text: after });
    linked = true;
  }
  return linked ? nextRuns : null;
}

function linkInlineNoteRef(
  blocks: PdfBlock[],
  marker: string,
  fnId: string,
  label: string,
): boolean {
  for (const b of blocks) {
    if (b.kind !== "paragraph" || !b.text.includes(marker)) continue;
    const baseRuns: PdfInlineRun[] = b.inlines
      ? [...b.inlines]
      : [{ kind: "text", text: b.text }];
    const nextRuns = replaceFirstMarkerInRuns(baseRuns, marker, fnId, label);
    if (nextRuns) {
      b.inlines = nextRuns;
      return true;
    }
  }
  return false;
}

function estimateBodyFontSize(
  lines: ExtractedTextLine[],
  pageHeight: number,
): number {
  const weightedSizes: number[] = [];
  for (const l of lines) {
    if (l.y < pageHeight * 0.08 || l.y > pageHeight * 0.92) continue;
    const weight = Math.max(1, Math.min(40, l.text.replace(/\s+/g, "").length));
    for (let k = 0; k < weight; k++) weightedSizes.push(l.fontSize);
  }
  const sourceSizes = weightedSizes.length
    ? weightedSizes
    : lines.map((l) => l.fontSize);
  const sizes = sourceSizes.toSorted((a, b) => a - b);
  return sizes[Math.floor(sizes.length / 2)] || 12;
}

function joinParagraphLines(paraLines: string[]): string {
  return paraLines
    .reduce((acc, line) => {
      if (!acc) return line;
      const lastCp = acc.codePointAt(acc.length - 1) ?? 0;
      const nextCp = line.codePointAt(0) ?? 0;
      if (acc.endsWith("-") && /^[a-z]/.test(line)) {
        return acc.slice(0, -1) + line;
      }
      return lastCp < 0x2e80 && nextCp < 0x2e80
        ? `${acc} ${line}`
        : `${acc}${line}`;
    }, "")
    .trim();
}

function flushParagraphLines(
  currentPara: string[],
  blocks: PdfBlock[],
  gapPending: boolean,
): boolean {
  if (!currentPara.length) return gapPending;
  const joined = joinParagraphLines(currentPara);
  if (joined) {
    blocks.push({
      kind: "paragraph",
      text: joined,
      ...(gapPending ? { gapBefore: true } : {}),
    });
  }
  currentPara.length = 0;
  return false;
}

function isRunningPageNumber(
  line: ExtractedTextLine,
  pageHeight: number,
): boolean {
  return (
    /^(?:[-—–]?\s*\d{1,4}\s*[-—–]?)$/.test(line.text) &&
    (line.y < pageHeight * 0.08 || line.y > pageHeight * 0.92)
  );
}

function matchFootnoteLine(
  line: ExtractedTextLine,
  pageHeight: number,
  bodySize: number,
): { marker: string; label: string; text: string } | null {
  if (line.y >= pageHeight * 0.22 || line.fontSize > bodySize * 0.92) {
    return null;
  }
  const prefix = /^(\[(\d+)\]|([①②③④⑤⑥⑦⑧⑨⑩]))/.exec(line.text);
  if (!prefix) return null;
  const rest = line.text.slice(prefix[0].length);
  const trimmed = rest.trimStart();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  return {
    marker: prefix[1],
    label: prefix[2] ?? prefix[3],
    text: trimmed.trimEnd(),
  };
}

function toHeadingBlock(
  line: ExtractedTextLine,
  bodySize: number,
): Extract<PdfBlock, { kind: "heading" }> | null {
  if (line.fontSize < bodySize * 1.35 || line.text.length > 80) return null;
  const level = line.fontSize >= bodySize * 1.65 ? 1 : 2;
  return { kind: "heading", level, text: line.text };
}

function resolveParagraphBreak(
  prev: { y?: number; flow?: number; block?: number },
  line: ExtractedTextLine,
  bodySize: number,
  lastParaLine: string | undefined,
): "none" | "break" | "gap" {
  const flowChanged =
    prev.flow !== undefined &&
    line.flowIndex !== undefined &&
    prev.flow !== line.flowIndex;
  const blockChanged =
    prev.block !== undefined &&
    line.blockIndex !== undefined &&
    prev.block !== line.blockIndex;
  if (flowChanged || blockChanged) return "break";
  if (prev.y === undefined) return "none";
  const dy = Math.abs(prev.y - line.y);
  if (dy > bodySize * 2.3) return "gap";
  if (
    lastParaLine &&
    /[。！？!?.”」』）)]$/.test(lastParaLine) &&
    dy > bodySize * 1.55
  ) {
    return "break";
  }
  return "none";
}

function resolvePageFootnotes(
  rawFootnotes: { marker: string; label: string; text: string }[],
  blocks: PdfBlock[],
  pageNumber: number,
): PdfFootnoteItem[] {
  // Only emit structured footnotes when an in-text callout marker exists on the page;
  // otherwise keep the note line as a paragraph to avoid unreferenced footnotes.
  const footnotes: PdfFootnoteItem[] = [];
  let fnSeq = 0;
  for (const candidate of rawFootnotes) {
    fnSeq++;
    const fnId = `p${pageNumber}-${fnSeq}`;
    if (linkInlineNoteRef(blocks, candidate.marker, fnId, candidate.label)) {
      footnotes.push({
        id: fnId,
        label: candidate.label,
        text: candidate.text,
      });
    } else {
      blocks.push({
        kind: "paragraph",
        text: `${candidate.marker} ${candidate.text}`,
      });
    }
  }
  return footnotes;
}

export function buildBlocksFromLines(
  lines: ExtractedTextLine[],
  pageNumber: number,
  pageHeight: number,
): { blocks: PdfBlock[]; footnotes: PdfFootnoteItem[] } {
  if (!lines.length) return { blocks: [], footnotes: [] };
  const bodySize = estimateBodyFontSize(lines, pageHeight);
  const blocks: PdfBlock[] = [];
  const rawFootnotes: { marker: string; label: string; text: string }[] = [];
  const currentPara: string[] = [];
  const prev: { y?: number; flow?: number; block?: number } = {};
  let gapPending = false;

  for (const line of lines) {
    if (isRunningPageNumber(line, pageHeight)) continue;
    const fnMatch = matchFootnoteLine(line, pageHeight, bodySize);
    if (fnMatch) {
      gapPending = flushParagraphLines(currentPara, blocks, gapPending);
      rawFootnotes.push(fnMatch);
      prev.y = line.y;
      prev.flow = line.flowIndex;
      prev.block = line.blockIndex;
      continue;
    }
    const heading = toHeadingBlock(line, bodySize);
    if (heading) {
      gapPending = flushParagraphLines(currentPara, blocks, gapPending);
      blocks.push(heading);
      prev.y = line.y;
      prev.flow = line.flowIndex;
      prev.block = line.blockIndex;
      continue;
    }
    const breakKind = resolveParagraphBreak(
      prev,
      line,
      bodySize,
      currentPara.at(-1),
    );
    if (breakKind !== "none") {
      gapPending = flushParagraphLines(currentPara, blocks, gapPending);
    }
    if (breakKind === "gap") {
      gapPending = blocks.length > 0;
    }
    currentPara.push(line.text);
    prev.y = line.y;
    prev.flow = line.flowIndex;
    prev.block = line.blockIndex;
  }
  flushParagraphLines(currentPara, blocks, gapPending);

  const footnotes = resolvePageFootnotes(rawFootnotes, blocks, pageNumber);
  return { blocks, footnotes };
}
