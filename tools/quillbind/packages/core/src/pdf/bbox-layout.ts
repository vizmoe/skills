import * as cheerio from "cheerio";
import { run } from "../process.js";
import { normalizeExtractedPdfText } from "./parser.js";

export interface ExtractedTextLine {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  vertical?: boolean;
  flowIndex?: number;
  blockIndex?: number;
  source: "ocr-layer" | "bbox-layout";
}

export interface ParsedBboxPage {
  page: number;
  widthPt: number;
  heightPt: number;
  lines: ExtractedTextLine[];
}

function joinWordsInLine(
  words: { text: string; xMin: number; xMax: number; height: number }[],
): string {
  let out = "";
  for (let i = 0; i < words.length; i++) {
    const cur = words[i];
    if (i > 0) {
      const prev = words[i - 1];
      const gap = cur.xMin - prev.xMax;
      const prevCp = out.codePointAt(out.length - 1) ?? 0;
      const nextCp = cur.text.codePointAt(0) ?? 0;
      const bothCjk = prevCp >= 0x2e80 && nextCp >= 0x2e80;
      if (!out.endsWith(" ") && (!bothCjk || gap > cur.height * 0.65)) {
        if (!bothCjk || gap > cur.height * 0.65) out += " ";
      }
    }
    out += cur.text;
  }
  return out.trim();
}

interface RawBboxLine {
  text: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  fontSize: number;
}

function mergeFragmentedSameLineRuns(lines: RawBboxLine[]): RawBboxLine[] {
  const sorted = [...lines].sort((a, b) =>
    Math.abs(a.yMin - b.yMin) > 2 ? a.yMin - b.yMin : a.xMin - b.xMin,
  );
  const merged: RawBboxLine[] = [];
  for (const cur of sorted) {
    const curH = Math.max(1, cur.yMax - cur.yMin);
    let target: RawBboxLine | undefined;
    for (let i = merged.length - 1; i >= 0; i--) {
      const cand = merged[i];
      const candH = Math.max(1, cand.yMax - cand.yMin);
      const overlap =
        Math.min(cand.yMax, cur.yMax) - Math.max(cand.yMin, cur.yMin);
      const minH = Math.min(candH, curH);
      if (overlap < minH * 0.55) continue;
      const left = cand.xMin <= cur.xMin ? cand : cur;
      const right = cand.xMin <= cur.xMin ? cur : cand;
      const gap = right.xMin - left.xMax;
      if (gap >= -minH * 0.5 && gap <= Math.max(18, minH * 1.4)) {
        target = cand;
        break;
      }
    }
    if (!target) {
      merged.push({ ...cur });
      continue;
    }
    const left = target.xMin <= cur.xMin ? target : cur;
    const right = target.xMin <= cur.xMin ? cur : target;
    const gap = Math.max(0, right.xMin - left.xMax);
    const prevCp = left.text.codePointAt(left.text.length - 1) ?? 0;
    const nextCp = right.text.codePointAt(0) ?? 0;
    const bothCjk = prevCp >= 0x2e80 && nextCp >= 0x2e80;
    const sep =
      !bothCjk || gap > Math.min(left.fontSize, right.fontSize) * 0.65
        ? " "
        : "";
    target.text = `${left.text}${sep}${right.text}`.trim();
    target.xMin = Math.min(left.xMin, right.xMin);
    target.xMax = Math.max(left.xMax, right.xMax);
    target.yMin = Math.min(left.yMin, right.yMin);
    target.yMax = Math.max(left.yMax, right.yMax);
    target.fontSize = Math.min(left.fontSize, right.fontSize);
  }
  return merged;
}

function findColumnGutter(
  lines: RawBboxLine[],
  pageWidth: number,
): number | undefined {
  if (lines.length < 2) return undefined;
  const minCut = pageWidth * 0.32;
  const maxCut = pageWidth * 0.68;
  const minGap = Math.max(16, pageWidth * 0.03);
  const candidates = Array.from(
    new Set(lines.map((l) => l.xMax).filter((x) => x >= minCut && x <= maxCut)),
  ).sort((a, b) => a - b);

  let bestCut: number | undefined;
  let bestScore = 0;
  for (const leftEdge of candidates) {
    const crossing = lines.some(
      (l) => l.xMin < leftEdge + 1 && l.xMax > leftEdge + 1,
    );
    if (crossing) continue;
    const leftLines = lines.filter((l) => l.xMax <= leftEdge + 1);
    const rightLines = lines.filter((l) => l.xMin >= leftEdge + 1);
    if (!leftLines.length || !rightLines.length) continue;
    const rightMinX = Math.min(...rightLines.map((l) => l.xMin));
    const gutterWidth = rightMinX - leftEdge;
    if (gutterWidth < minGap) continue;
    const leftYMin = Math.min(...leftLines.map((l) => l.yMin));
    const leftYMax = Math.max(...leftLines.map((l) => l.yMax));
    const rightYMin = Math.min(...rightLines.map((l) => l.yMin));
    const rightYMax = Math.max(...rightLines.map((l) => l.yMax));
    const vOverlap =
      Math.min(leftYMax, rightYMax) - Math.max(leftYMin, rightYMin);
    if (vOverlap <= 0) continue;
    const score = gutterWidth * Math.min(leftLines.length, rightLines.length);
    if (score > bestScore) {
      bestScore = score;
      bestCut = (leftEdge + rightMinX) / 2;
    }
  }
  return bestCut;
}

function orderLinesIntoColumnFlows(
  lines: RawBboxLine[],
  pageWidth: number,
): { line: RawBboxLine; flowIndex: number }[] {
  const byY = [...lines].sort((a, b) =>
    Math.abs(a.yMin - b.yMin) > 2 ? a.yMin - b.yMin : a.xMin - b.xMin,
  );
  const bands: RawBboxLine[][] = [];
  let curBand: RawBboxLine[] = [];
  const flushBand = () => {
    if (curBand.length) {
      bands.push(curBand);
      curBand = [];
    }
  };
  for (const line of byY) {
    const spansCenter =
      line.xMin < pageWidth * 0.4 && line.xMax > pageWidth * 0.52;
    if (spansCenter) {
      flushBand();
      bands.push([line]);
    } else {
      curBand.push(line);
    }
  }
  flushBand();

  const ordered: { line: RawBboxLine; flowIndex: number }[] = [];
  let flowIndex = 0;
  for (const band of bands) {
    const gutter = findColumnGutter(band, pageWidth);
    if (gutter !== undefined) {
      const left = band
        .filter((l) => l.xMax <= gutter)
        .sort((a, b) => a.yMin - b.yMin);
      const right = band
        .filter((l) => l.xMin >= gutter)
        .sort((a, b) => a.yMin - b.yMin);
      const leftFlow = flowIndex++;
      for (const l of left) ordered.push({ line: l, flowIndex: leftFlow });
      const rightFlow = flowIndex++;
      for (const l of right) ordered.push({ line: l, flowIndex: rightFlow });
    } else {
      const f = flowIndex++;
      for (const l of band.sort((a, b) => a.yMin - b.yMin)) {
        ordered.push({ line: l, flowIndex: f });
      }
    }
  }
  return ordered;
}

/** Parse Poppler `pdftotext -bbox-layout` XHTML into reading-order lines and PDF-coordinate boxes. */
export function parsePdftotextBboxLayout(xhtml: string): ParsedBboxPage[] {
  const $ = cheerio.load(xhtml, { xml: true });
  const pages: ParsedBboxPage[] = [];
  $("page").each((pageIdx, pageEl) => {
    const $page = $(pageEl);
    const widthPt = Number($page.attr("width")) || 595;
    const heightPt = Number($page.attr("height")) || 842;
    const rawLines: RawBboxLine[] = [];

    $page.find("line").each((_li, lineEl) => {
      const $line = $(lineEl);
      const lxMin = Number($line.attr("xMin")) || 0;
      const lyMin = Number($line.attr("yMin")) || 0;
      const lxMax = Number($line.attr("xMax")) || lxMin;
      const lyMax = Number($line.attr("yMax")) || lyMin;
      const words: {
        text: string;
        xMin: number;
        xMax: number;
        height: number;
      }[] = [];
      $line.children("word").each((_wi, wordEl) => {
        const $w = $(wordEl);
        const txt = normalizeExtractedPdfText($w.text()).trim();
        if (!txt) return;
        const wxMin = Number($w.attr("xMin")) || lxMin;
        const wxMax = Number($w.attr("xMax")) || wxMin;
        const wyMin = Number($w.attr("yMin")) || lyMin;
        const wyMax = Number($w.attr("yMax")) || wyMin;
        words.push({
          text: txt,
          xMin: wxMin,
          xMax: wxMax,
          height: Math.max(1, wyMax - wyMin),
        });
      });
      const text = joinWordsInLine(words);
      if (!text) return;
      const boxHeight = Math.max(1, lyMax - lyMin);
      rawLines.push({
        text,
        xMin: lxMin,
        xMax: lxMax,
        yMin: lyMin,
        yMax: lyMax,
        fontSize: Math.round(boxHeight * 0.85 * 100) / 100,
      });
    });

    const merged = mergeFragmentedSameLineRuns(rawLines);
    const ordered = orderLinesIntoColumnFlows(merged, widthPt);
    const lines: ExtractedTextLine[] = ordered.map(({ line, flowIndex }) => {
      const boxHeight = Math.max(1, line.yMax - line.yMin);
      const boxWidth = Math.max(1, line.xMax - line.xMin);
      const yBottomUp = Math.max(0, heightPt - line.yMax);
      return {
        text: line.text,
        x: Math.round(line.xMin * 100) / 100,
        y: Math.round(yBottomUp * 100) / 100,
        width: Math.round(boxWidth * 100) / 100,
        height: Math.round(boxHeight * 100) / 100,
        fontSize: line.fontSize,
        flowIndex,
        source: "bbox-layout",
      };
    });

    pages.push({
      page: pageIdx + 1,
      widthPt,
      heightPt,
      lines,
    });
  });
  return pages;
}

export async function runPdftotextBboxLayout(
  file: string,
  signal?: AbortSignal,
): Promise<Map<number, ParsedBboxPage> | null> {
  try {
    const res = await run("pdftotext", ["-bbox-layout", file, "-"], {
      signal,
      timeout: 60000,
    });
    if (res.exitCode !== 0 || !res.stdout.includes("<page")) return null;
    const parsed = parsePdftotextBboxLayout(res.stdout);
    return new Map(parsed.map((p) => [p.page, p]));
  } catch {
    return null;
  }
}
