import fs from "node:fs/promises";
import sharp from "sharp";
import { fail } from "../errors.js";
import type {
  PdfLineGeometry,
  PdfTileMode,
  PdfVisualComplexity,
} from "../pdf-model.js";

export interface PageProjectionStats {
  geometry: PdfLineGeometry[];
  inkRatio: number;
  estimatedChars: number;
  hasMultiColumnGutter: boolean;
}

export interface ContiguousPageBatch {
  start: number;
  end: number;
  pages: number[];
}

export interface PageVisualComplexityAnalysis {
  tier: PdfVisualComplexity;
  lineCount: number;
  footnoteZoneLineCount: number;
  smallLineCount: number;
  narrowBoxCount: number;
  hasMultiColumnGutter: boolean;
  inkRatio: number;
  reasons: string[];
}

export function parsePdfPageSelection(
  spec: string | undefined,
  pageCount: number,
): Set<number> | undefined {
  if (!spec) return undefined;
  const set = new Set<number>();
  for (const part of spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a < 1 || b < a || b > pageCount) {
        fail(
          "PDF_PAGE_RANGE",
          `Invalid page range "${part}" for ${pageCount}-page PDF`,
        );
      }
      for (let p = a; p <= b; p++) set.add(p);
    } else if (/^\d+$/.test(part)) {
      const p = Number(part);
      if (p < 1 || p > pageCount) {
        fail("PDF_PAGE_RANGE", `Page ${p} out of bounds (1..${pageCount})`);
      }
      set.add(p);
    } else {
      fail("PDF_PAGE_RANGE", `Malformed page selector "${part}"`);
    }
  }
  return set;
}

export function resolveEffectiveTileMode(options: {
  tiles?: boolean;
  tileMode?: PdfTileMode;
}): PdfTileMode {
  if (options.tileMode !== undefined) return options.tileMode;
  return options.tiles ? "adaptive" : "none";
}

export function boundRenderJobs(
  jobs: number | undefined,
  cpuCount = 1,
): number {
  const fallback = Math.min(4, Math.max(1, Math.trunc(cpuCount) || 1));
  if (jobs === undefined || !Number.isFinite(jobs)) return fallback;
  return Math.max(1, Math.min(4, Math.trunc(jobs)));
}

/**
 * Partition page numbers into contiguous pdftoppm -f/-l batches without rendering
 * unselected gaps, spreading long contiguous spans across bounded worker jobs.
 */
export function splitContiguousPageBatches(
  pages: readonly number[],
  jobs = 1,
): ContiguousPageBatch[] {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  if (sorted.length === 0) return [];

  const runs: number[][] = [];
  let current: number[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const page = sorted[i]!;
    if (page === current[current.length - 1]! + 1) {
      current.push(page);
    } else {
      runs.push(current);
      current = [page];
    }
  }
  runs.push(current);

  const workerCount = Math.max(1, Math.min(4, Math.trunc(jobs) || 1));
  const targetBatchSize = Math.max(1, Math.ceil(sorted.length / workerCount));
  const batches: ContiguousPageBatch[] = [];
  for (const runPages of runs) {
    if (runPages.length <= targetBatchSize || workerCount === 1) {
      batches.push({
        start: runPages[0]!,
        end: runPages[runPages.length - 1]!,
        pages: runPages,
      });
      continue;
    }
    const splitCount = Math.min(
      workerCount,
      Math.max(1, Math.ceil(runPages.length / targetBatchSize)),
    );
    const chunkSize = Math.ceil(runPages.length / splitCount);
    for (let i = 0; i < runPages.length; i += chunkSize) {
      const slice = runPages.slice(i, i + chunkSize);
      batches.push({
        start: slice[0]!,
        end: slice[slice.length - 1]!,
        pages: slice,
      });
    }
  }
  return batches;
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(
    1,
    Math.min(items.length, Math.trunc(concurrency) || 1),
  );
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runner = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runner()));
  return results;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Pure geometry + ink visual complexity classifier (zero OCR).
 * Distinguishes clean single-column prose pages ("standard") from pages with
 * footnotes, small print, dense line counts, high ink density, or multi-column layout ("dense").
 */
export function classifyPageVisualComplexity(input: {
  geometry: readonly PdfLineGeometry[];
  inkRatio: number;
  pageWidthPt: number;
  pageHeightPt: number;
  hasMultiColumnGutter?: boolean;
}): PageVisualComplexityAnalysis {
  const {
    geometry,
    inkRatio,
    pageWidthPt,
    pageHeightPt,
    hasMultiColumnGutter = false,
  } = input;
  const lineCount = geometry.length;
  const heights = geometry.map((g) => g.height).filter((h) => h > 0);
  const medianHeight = median(heights);

  // Sort top-to-bottom (descending PDF y) to measure inter-line vertical gaps.
  const topDown = [...geometry].sort((a, b) => b.y - a.y);
  const gaps: number[] = [];
  for (let i = 1; i < topDown.length; i++) {
    const prev = topDown[i - 1]!;
    const curr = topDown[i]!;
    const gap = prev.y - (curr.y + curr.height);
    if (gap > 0) gaps.push(gap);
  }
  const medianGap = median(gaps);

  const smallThreshold =
    medianHeight > 0 ? Math.min(8.5, medianHeight * 0.78) : 8.5;
  let smallLineCount = 0;
  let narrowBoxCount = 0;
  let footnoteZoneLineCount = 0;
  let hasFootnoteSeparator = false;
  let hasDistinctFootnoteZone = false;

  const footTopY = pageHeightPt * 0.26;
  const footBottomY = pageHeightPt * 0.05;

  for (let i = 0; i < topDown.length; i++) {
    const g = topDown[i]!;
    if (g.height < smallThreshold) smallLineCount++;
    if (g.width >= pageWidthPt * 0.08 && g.width <= pageWidthPt * 0.42) {
      narrowBoxCount++;
    }
    const centerY = g.y + g.height / 2;
    if (centerY <= footTopY && centerY >= footBottomY) {
      footnoteZoneLineCount++;
      if (
        g.height <= Math.max(4.5, medianHeight * 0.45) &&
        g.width >= pageWidthPt * 0.12 &&
        i < topDown.length - 1
      ) {
        hasFootnoteSeparator = true;
      }
      if (i > 0) {
        const prev = topDown[i - 1]!;
        const gapAbove = prev.y - (g.y + g.height);
        const gapThreshold = Math.max(medianHeight * 1.35, medianGap * 1.8, 12);
        if (gapAbove >= gapThreshold && g.height <= medianHeight * 0.92) {
          hasDistinctFootnoteZone = true;
        }
      }
    }
  }

  const smallFootLines = topDown.filter((g) => {
    const centerY = g.y + g.height / 2;
    return (
      centerY <= footTopY &&
      centerY >= footBottomY &&
      medianHeight > 0 &&
      g.height <= medianHeight * 0.84
    );
  }).length;
  if (smallFootLines >= 2) hasDistinctFootnoteZone = true;

  const reasons: string[] = [];
  if (lineCount >= 36) reasons.push(`high-line-count:${lineCount}`);
  if (inkRatio >= 0.16) reasons.push(`high-ink-ratio:${inkRatio}`);
  if (smallLineCount >= 4) reasons.push(`small-print:${smallLineCount}`);
  if (hasFootnoteSeparator || hasDistinctFootnoteZone) {
    reasons.push(`footnote-zone:${footnoteZoneLineCount}`);
  }
  if (hasMultiColumnGutter) reasons.push("multi-column-gutter");
  if (narrowBoxCount >= 6 && narrowBoxCount / Math.max(1, lineCount) >= 0.4) {
    reasons.push(`narrow-boxes:${narrowBoxCount}`);
  }

  return {
    tier: reasons.length > 0 ? "dense" : "standard",
    lineCount,
    footnoteZoneLineCount,
    smallLineCount,
    narrowBoxCount,
    hasMultiColumnGutter,
    inkRatio,
    reasons,
  };
}

function detectMultiColumnGutter(
  data: Buffer,
  w: number,
  h: number,
  mergedBands: readonly { y0: number; y1: number; x0: number; x1: number }[],
  threshold: number,
): boolean {
  const maxTextBandH = Math.max(8, Math.round(h * 0.08));
  const textBands = mergedBands.filter((b) => b.y1 - b.y0 + 1 <= maxTextBandH);
  if (textBands.length < 8) return false;

  const sampleRows: number[] = [];
  for (const band of textBands) {
    const midY = Math.floor((band.y0 + band.y1) / 2);
    sampleRows.push(band.y0, midY, band.y1);
  }
  const uniqueRows = [...new Set(sampleRows)];
  const xMin = Math.floor(w * 0.42);
  const xMax = Math.ceil(w * 0.58);
  const minGutterWidth = Math.max(4, Math.floor(w * 0.015));

  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;

  for (let x = xMin; x <= xMax; x++) {
    let emptyCount = 0;
    for (const y of uniqueRows) {
      if (data[y * w + x]! >= threshold) emptyCount++;
    }
    if (emptyCount / uniqueRows.length >= 0.85) {
      if (curStart === -1) curStart = x;
      curLen++;
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  if (bestStart === -1 || bestLen < minGutterWidth) return false;
  const gutterEnd = bestStart + bestLen - 1;
  let splitBands = 0;
  for (const band of textBands) {
    if (band.x0 < bestStart && band.x1 > gutterEnd) splitBands++;
  }
  return splitBands / textBands.length >= 0.6;
}

/**
 * Pure image-processing horizontal projection line slicer using sharp (not OCR).
 * Returns bottom-up PDF-coordinate line bounding boxes, ink-area stats, and multi-column cue.
 */
export async function detectLineGeometryFromImage(
  imagePathOrBytes: string | Uint8Array,
  pageWidthPt: number,
  pageHeightPt: number,
): Promise<PageProjectionStats> {
  const input =
    typeof imagePathOrBytes === "string"
      ? await fs.readFile(imagePathOrBytes)
      : imagePathOrBytes;
  const meta = await sharp(input).metadata();
  if (!meta.width || !meta.height) {
    return {
      geometry: [],
      inkRatio: 0,
      estimatedChars: 0,
      hasMultiColumnGutter: false,
    };
  }
  const targetWidth = Math.min(meta.width, 900);
  const targetHeight = Math.max(
    1,
    Math.round((meta.height * targetWidth) / meta.width),
  );
  const { data, info } = await sharp(input)
    .grayscale()
    .resize(targetWidth, targetHeight, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const w = info.width;
  const h = info.height;
  const rowCounts = new Int32Array(h);
  const rowMinX = new Int32Array(h).fill(w);
  const rowMaxX = new Int32Array(h).fill(-1);
  let darkPixels = 0;
  const threshold = 210;

  for (let y = 0; y < h; y++) {
    const offset = y * w;
    let count = 0;
    for (let x = 0; x < w; x++) {
      if (data[offset + x]! < threshold) {
        count++;
        if (x < rowMinX[y]!) rowMinX[y] = x;
        if (x > rowMaxX[y]!) rowMaxX[y] = x;
      }
    }
    rowCounts[y] = count;
    darkPixels += count;
  }

  const minDarkPerRow = Math.max(2, Math.floor(w * 0.004));
  const rawBands: { y0: number; y1: number; x0: number; x1: number }[] = [];
  let inBand = false;
  let bStart = 0;
  let bMinX = w;
  let bMaxX = 0;

  for (let y = 0; y < h; y++) {
    if (rowCounts[y]! >= minDarkPerRow) {
      if (!inBand) {
        inBand = true;
        bStart = y;
        bMinX = rowMinX[y]!;
        bMaxX = rowMaxX[y]!;
      } else {
        if (rowMinX[y]! < bMinX) bMinX = rowMinX[y]!;
        if (rowMaxX[y]! > bMaxX) bMaxX = rowMaxX[y]!;
      }
    } else if (inBand) {
      rawBands.push({ y0: bStart, y1: y - 1, x0: bMinX, x1: bMaxX });
      inBand = false;
    }
  }
  if (inBand) rawBands.push({ y0: bStart, y1: h - 1, x0: bMinX, x1: bMaxX });

  const minBandPx = Math.max(3, Math.round(h * 0.004));
  const mergedBands: typeof rawBands = [];
  for (const band of rawBands) {
    const bandH = band.y1 - band.y0 + 1;
    if (bandH < minBandPx && mergedBands.length > 0) {
      const prev = mergedBands[mergedBands.length - 1]!;
      if (band.y0 - prev.y1 <= Math.max(3, minBandPx)) {
        prev.y1 = band.y1;
        prev.x0 = Math.min(prev.x0, band.x0);
        prev.x1 = Math.max(prev.x1, band.x1);
        continue;
      }
    }
    if (bandH >= minBandPx) mergedBands.push({ ...band });
  }

  const scaleX = pageWidthPt / w;
  const scaleY = pageHeightPt / h;
  const geometry: PdfLineGeometry[] = [];
  let estimatedChars = 0;

  for (const band of mergedBands) {
    const boxW = Math.max(1, (band.x1 - band.x0 + 1) * scaleX);
    const boxH = Math.max(4, (band.y1 - band.y0 + 1) * scaleY);
    const boxX = Math.max(0, band.x0 * scaleX);
    const boxY = Math.max(0, pageHeightPt - (band.y1 + 1) * scaleY);
    geometry.push({
      x: Math.round(boxX * 100) / 100,
      y: Math.round(boxY * 100) / 100,
      width: Math.round(boxW * 100) / 100,
      height: Math.round(boxH * 100) / 100,
      source: "horizontal-projection",
    });
    estimatedChars += Math.max(1, Math.round(boxW / Math.max(6, boxH * 0.85)));
  }

  return {
    geometry,
    inkRatio: Math.round((darkPixels / Math.max(1, w * h)) * 10000) / 10000,
    estimatedChars,
    hasMultiColumnGutter: detectMultiColumnGutter(
      data,
      w,
      h,
      mergedBands,
      threshold,
    ),
  };
}
