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

  const groupColumn = (
    colRuns: PositionedRun[],
    flowIndex: number,
  ): ExtractedTextLine[] => {
    const buckets: PositionedRun[][] = [];
    const sorted = [...colRuns].sort((a, b) =>
      a.vertical
        ? Math.abs(b.x - a.x) > 3
          ? b.x - a.x
          : b.y - a.y
        : Math.abs(b.y - a.y) >
            Math.max(3, Math.min(a.fontSize, b.fontSize) * 0.45)
          ? b.y - a.y
          : a.x - b.x,
    );
    for (const r of sorted) {
      const prev = buckets[buckets.length - 1];
      if (
        prev &&
        prev[0].vertical === r.vertical &&
        Math.abs(
          (r.vertical ? prev[0].x : prev[0].y) - (r.vertical ? r.x : r.y),
        ) <= Math.max(3, prev[0].fontSize * 0.45)
      ) {
        prev.push(r);
      } else {
        buckets.push([r]);
      }
    }

    return buckets
      .map((group) => {
        const vertical = group[0].vertical;
        group.sort((a, b) => (vertical ? b.y - a.y : a.x - b.x));
        let text = "";
        for (let i = 0; i < group.length; i++) {
          const cur = group[i];
          if (i > 0) {
            const prev = group[i - 1];
            const prevEnd = prev.x + prev.text.length * prev.fontSize * 0.52;
            if (
              !vertical &&
              cur.x - prevEnd > cur.fontSize * 0.35 &&
              !text.endsWith(" ")
            ) {
              const prevCp = text.codePointAt(text.length - 1) ?? 0;
              const nextCp = cur.text.codePointAt(0) ?? 0;
              if (prevCp < 0x2e80 && nextCp < 0x2e80) text += " ";
            }
          }
          text += cur.text;
        }
        const fontSize = Math.max(...group.map((g) => g.fontSize));
        const minX = Math.min(...group.map((g) => g.x));
        const minY = Math.min(...group.map((g) => g.y));
        const estWidth = vertical
          ? fontSize * 1.1
          : Math.min(
              pageWidth,
              Math.max(fontSize, text.length * fontSize * 0.6),
            );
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
      })
      .filter((l) => l.text.length > 0);
  };

  const lines = hasTwoColumns
    ? [
        ...groupColumn(
          nonEmpty.filter((r) => !rightRuns.includes(r)),
          0,
        ),
        ...groupColumn(rightRuns, 1),
      ]
    : groupColumn(nonEmpty, 0);

  return { lines, visibleChars, invisibleChars };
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
  const anomalies: string[] = [];
  const totalChars = args.visibleChars + args.invisibleChars;
  const hasSubstantialImage = args.images.some(
    (img) => img.width >= 300 && img.height >= 300,
  );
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
    (args.invisibleChars > 0 || hasSubstantialImage)
  ) {
    return {
      classification: "hybrid",
      ocrTrust:
        args.invisibleChars > 0 ? "unverified-embedded" : "digital-native",
      anomalies,
    };
  }
  return { classification: "digital", ocrTrust: "digital-native", anomalies };
}

function linkInlineNoteRef(
  blocks: PdfBlock[],
  marker: string,
  fnId: string,
  label: string,
): boolean {
  let linked = false;
  for (const b of blocks) {
    if (b.kind !== "paragraph") continue;
    const idx = b.text.indexOf(marker);
    if (idx < 0) continue;
    const baseRuns: PdfInlineRun[] = b.inlines
      ? [...b.inlines]
      : [{ kind: "text", text: b.text }];
    const nextRuns: PdfInlineRun[] = [];
    for (const runItem of baseRuns) {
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
    if (linked) {
      b.inlines = nextRuns;
      return true;
    }
  }
  return false;
}

export function buildBlocksFromLines(
  lines: ExtractedTextLine[],
  pageNumber: number,
  pageHeight: number,
): { blocks: PdfBlock[]; footnotes: PdfFootnoteItem[] } {
  if (!lines.length) return { blocks: [], footnotes: [] };
  const weightedSizes: number[] = [];
  for (const l of lines) {
    if (l.y < pageHeight * 0.08 || l.y > pageHeight * 0.92) continue;
    const weight = Math.max(1, Math.min(40, l.text.replace(/\s+/g, "").length));
    for (let k = 0; k < weight; k++) weightedSizes.push(l.fontSize);
  }
  const sizes = (
    weightedSizes.length ? weightedSizes : lines.map((l) => l.fontSize)
  ).sort((a, b) => a - b);
  const bodySize = sizes[Math.floor(sizes.length / 2)] || 12;
  const blocks: PdfBlock[] = [];
  const rawFootnotes: { marker: string; label: string; text: string }[] = [];

  let currentPara: string[] = [];
  let prevY: number | undefined;
  let prevFlow: number | undefined;
  let prevBlock: number | undefined;
  let gapPending = false;

  const flushPara = () => {
    if (!currentPara.length) return;
    const joined = currentPara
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
    if (joined) {
      blocks.push({
        kind: "paragraph",
        text: joined,
        ...(gapPending ? { gapBefore: true } : {}),
      });
    }
    currentPara = [];
    gapPending = false;
  };

  for (const line of lines) {
    if (
      /^(?:[-—–]?\s*\d{1,4}\s*[-—–]?)$/.test(line.text) &&
      (line.y < pageHeight * 0.08 || line.y > pageHeight * 0.92)
    ) {
      continue;
    }

    const fnMatch =
      line.y < pageHeight * 0.22 && line.fontSize <= bodySize * 0.92
        ? /^(\[(\d+)\]|([①②③④⑤⑥⑦⑧⑨⑩]))\s*(.+)$/.exec(line.text)
        : null;
    if (fnMatch) {
      flushPara();
      const marker = fnMatch[1];
      const label = fnMatch[2] ?? fnMatch[3];
      rawFootnotes.push({ marker, label, text: fnMatch[4].trim() });
      prevY = line.y;
      prevFlow = line.flowIndex;
      prevBlock = line.blockIndex;
      continue;
    }

    if (line.fontSize >= bodySize * 1.35 && line.text.length <= 80) {
      flushPara();
      const level = line.fontSize >= bodySize * 1.65 ? 1 : 2;
      blocks.push({ kind: "heading", level, text: line.text });
      prevY = line.y;
      prevFlow = line.flowIndex;
      prevBlock = line.blockIndex;
      continue;
    }

    const flowChanged =
      prevFlow !== undefined &&
      line.flowIndex !== undefined &&
      prevFlow !== line.flowIndex;
    const blockChanged =
      prevBlock !== undefined &&
      line.blockIndex !== undefined &&
      prevBlock !== line.blockIndex;

    if (flowChanged || blockChanged) {
      flushPara();
    } else if (prevY !== undefined) {
      const dy = Math.abs(prevY - line.y);
      if (dy > bodySize * 2.3) {
        flushPara();
        gapPending = blocks.length > 0;
      } else if (
        currentPara.length > 0 &&
        /[。！？!?.”」』）)]$/.test(currentPara[currentPara.length - 1]) &&
        dy > bodySize * 1.55
      ) {
        flushPara();
      }
    }
    currentPara.push(line.text);
    prevY = line.y;
    prevFlow = line.flowIndex;
    prevBlock = line.blockIndex;
  }
  flushPara();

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

  return { blocks, footnotes };
}
