import path from "node:path";
import {
  pageRequiresOcrVerification,
  type PdfClassification,
  type PdfOutlineNode,
  type PdfPageSummary,
  type PdfRenderedPage,
  type PdfSpecPage,
} from "../pdf-model.js";
import type { ExtractedTextLine, ParsedBboxPage } from "./bbox-layout.js";
import type { groupRunsIntoLines } from "./blocks.js";
import { normalizeExtractedPdfText, type PdfDocumentParser } from "./parser.js";
import {
  detectLineGeometryFromImage,
  extractEmbeddedFigureToFile,
  type ExtractedPageImage,
  type renderPdfPagesWithPoppler,
} from "./render-tiles.js";
import { buildFontDecoder, type FontDecoder } from "./text-extract.js";
import {
  asArr,
  asDict,
  asName,
  asRef,
  decodePdfString,
  dictGet,
  type PdfDict,
  type PdfVal,
} from "./tokenizer.js";

export interface RawPageExtractionEntry {
  summary: PdfPageSummary;
  specPage: PdfSpecPage;
  pageImgStreams: ExtractedPageImage[];
}

function tryVisitOutlineRef(val: PdfVal, seen: Set<number>): boolean {
  const ref = asRef(val);
  if (!ref) return true;
  if (seen.has(ref.num)) return false;
  seen.add(ref.num);
  return true;
}

function resolveOutlineDestPage(
  doc: PdfDocumentParser,
  destVal: PdfVal | undefined,
  pageByObjNum: ReadonlyMap<number, number>,
): number {
  const resolved = doc.resolve(destVal);
  if (Array.isArray(resolved) && resolved.length > 0) {
    const firstRef = asRef(resolved[0]);
    if (firstRef && pageByObjNum.has(firstRef.num)) {
      return pageByObjNum.get(firstRef.num)!;
    }
    if (typeof resolved[0] === "number") return Math.max(1, resolved[0] + 1);
  }
  const d = asDict(resolved);
  return d ? resolveOutlineDestPage(doc, dictGet(d, "D"), pageByObjNum) : 1;
}

function resolveOutlineItemPage(
  doc: PdfDocumentParser,
  item: PdfDict,
  pageByObjNum: ReadonlyMap<number, number>,
): number {
  const dest = dictGet(item, "Dest");
  if (dest !== undefined) {
    return resolveOutlineDestPage(doc, dest, pageByObjNum);
  }
  const action = asDict(doc.resolve(dictGet(item, "A")));
  if (action && asName(doc.resolve(dictGet(action, "S"))) === "GoTo") {
    return resolveOutlineDestPage(doc, dictGet(action, "D"), pageByObjNum);
  }
  return 1;
}

export function readOutlineSiblings(
  doc: PdfDocumentParser,
  firstVal: PdfVal | undefined,
  pageByObjNum: ReadonlyMap<number, number>,
  seen: Set<number>,
): PdfOutlineNode[] {
  const nodes: PdfOutlineNode[] = [];
  let cur = firstVal;
  while (cur) {
    if (!tryVisitOutlineRef(cur, seen)) break;
    const item = asDict(doc.resolve(cur));
    if (!item) break;
    const title = (
      decodePdfString(doc.resolve(dictGet(item, "Title"))) ?? ""
    ).trim();
    const page = resolveOutlineItemPage(doc, item, pageByObjNum);
    const children = readOutlineSiblings(
      doc,
      dictGet(item, "First"),
      pageByObjNum,
      seen,
    );
    if (title) nodes.push({ title, page, children });
    cur = dictGet(item, "Next");
  }
  return nodes;
}

export function detectReaddleInPage(
  doc: PdfDocumentParser,
  pageDict: PdfDict,
  rawContent: string,
): boolean {
  if (
    rawContent.includes("Readdle") ||
    dictGet(pageDict, "PieceInfo") !== undefined
  ) {
    const piece = asDict(doc.resolve(dictGet(pageDict, "PieceInfo")));
    if (
      piece?.entries.has("ReaddleObject") ||
      rawContent.includes("ReaddleObject")
    ) {
      return true;
    }
  }
  const annots = asArr(doc.resolve(dictGet(pageDict, "Annots"))) ?? [];
  for (const annotVal of annots) {
    const annot = asDict(doc.resolve(annotVal));
    if (!annot) continue;
    for (const k of annot.entries.keys()) {
      if (k.includes("Readdle")) return true;
    }
  }
  return false;
}

export function extractPdfInfoDict(
  parser: PdfDocumentParser,
): Record<string, string> {
  const infoDict = asDict(parser.resolve(dictGet(parser.trailer, "Info")));
  const info: Record<string, string> = {};
  if (!infoDict) return info;
  for (const [k, v] of infoDict.entries) {
    const trimmed = decodePdfString(parser.resolve(v))?.trim();
    if (trimmed) {
      info[k] = normalizeExtractedPdfText(trimmed);
    }
  }
  return info;
}

export function buildPageFontMap(
  parser: PdfDocumentParser,
  resources: PdfDict | undefined,
): Map<string, FontDecoder> {
  const fontMap = new Map<string, FontDecoder>();
  const fontsDict = asDict(parser.resolve(dictGet(resources, "Font")));
  if (!fontsDict) return fontMap;
  for (const [fname, fval] of fontsDict.entries) {
    fontMap.set(fname, buildFontDecoder(parser, fval));
  }
  return fontMap;
}

export function resolvePageTextLines(
  fallbackGrouped: ReturnType<typeof groupRunsIntoLines>,
  bboxPage: ParsedBboxPage | undefined,
  hasInvisibleText: boolean,
): {
  chosenLines: ExtractedTextLine[];
  effectiveVisibleChars: number;
  effectiveInvisibleChars: number;
} {
  const popplerLines = bboxPage?.lines ?? [];
  const hasPopplerText = popplerLines.length > 0;
  const popplerChars = popplerLines.reduce(
    (acc, l) => acc + l.text.replaceAll(/\s+/g, "").length,
    0,
  );

  // Combine binary parser visibility signals with Poppler character counts for fonts
  // whose ToUnicode/encoding only Poppler decoded cleanly (e.g., Chrome/Skia Type0 fonts).
  const onlyInvisible = hasInvisibleText && fallbackGrouped.visibleChars === 0;
  const effectiveVisibleChars = onlyInvisible
    ? 0
    : Math.max(fallbackGrouped.visibleChars, popplerChars);
  const effectiveInvisibleChars = onlyInvisible
    ? Math.max(fallbackGrouped.invisibleChars, popplerChars)
    : fallbackGrouped.invisibleChars;

  const popplerSource =
    hasInvisibleText && effectiveVisibleChars === 0
      ? "ocr-layer"
      : "bbox-layout";
  const chosenLines: ExtractedTextLine[] = hasPopplerText
    ? popplerLines.map((line) => ({ ...line, source: popplerSource }))
    : fallbackGrouped.lines;

  return { chosenLines, effectiveVisibleChars, effectiveInvisibleChars };
}

async function extractDigitalNativeFigures(
  parser: PdfDocumentParser,
  pageImgStreams: readonly ExtractedPageImage[],
  resolvedAssetsDir: string,
): Promise<PdfSpecPage["blocks"]> {
  const extracted = await Promise.all(
    pageImgStreams.map(async (imgEntry) => ({
      imgEntry,
      result: await extractEmbeddedFigureToFile(
        parser,
        imgEntry,
        resolvedAssetsDir,
      ),
    })),
  );
  const figureBlocks: PdfSpecPage["blocks"] = [];
  for (const { imgEntry, result } of extracted) {
    if (!result) continue;
    figureBlocks.push({
      kind: "figure",
      id: imgEntry.inventory.id,
      src: result.filePath,
      alt: `Figure ${imgEntry.inventory.id}`,
      provenance: {
        sourceSha256: result.sourceSha256,
        outputSha256: result.outputSha256,
        mode: "extracted",
        generativeRedraw: false,
      },
    });
  }
  return figureBlocks;
}

export async function populateDigitalNativeFigures(
  parser: PdfDocumentParser,
  entries: readonly RawPageExtractionEntry[],
  assetsDir: string | undefined,
): Promise<void> {
  if (!assetsDir) return;
  const resolvedAssetsDir = path.resolve(assetsDir);
  await Promise.all(
    entries.map(async (entry) => {
      if (entry.summary.ocrTrust !== "digital-native") return;
      const figureBlocks = await extractDigitalNativeFigures(
        parser,
        entry.pageImgStreams,
        resolvedAssetsDir,
      );
      entry.specPage.blocks.push(...figureBlocks);
    }),
  );
}

export function resolveOverallClassification(
  summaries: readonly PdfPageSummary[],
): PdfClassification {
  const nonEmpty = summaries.filter((p) => p.classification !== "empty");
  if (nonEmpty.length === 0) return "empty";
  const kinds = new Set(nonEmpty.map((p) => p.classification));
  return kinds.size === 1 ? [...kinds][0] : "hybrid";
}

async function attachSingleRenderedPage(
  sp: PdfSpecPage,
  ren: PdfRenderedPage,
  cached: Awaited<ReturnType<typeof detectLineGeometryFromImage>> | undefined,
): Promise<void> {
  sp.render = {
    path: ren.path,
    sha256: ren.sha256,
    dpi: ren.dpi,
    widthPx: ren.widthPx,
    heightPx: ren.heightPx,
  };
  const requiresOcr = pageRequiresOcrVerification(sp);
  const needsGeometry = !sp.geometry?.length && requiresOcr;
  const projected =
    cached ??
    (requiresOcr
      ? await detectLineGeometryFromImage(ren.path, sp.widthPt, sp.heightPt)
      : undefined);
  if (!projected) return;
  if (needsGeometry && projected.geometry.length > 0) {
    sp.geometry = projected.geometry;
  }
  sp.inkStats = {
    projectionLineCount: projected.geometry.length,
    estimatedChars: projected.estimatedChars,
    inkRatio: projected.inkRatio,
    renderSha256: ren.sha256,
  };
}

export async function attachRenderedPageMetadata(
  specPages: readonly PdfSpecPage[],
  renderOutput:
    Awaited<ReturnType<typeof renderPdfPagesWithPoppler>> | undefined,
): Promise<Map<number, PdfRenderedPage>> {
  const renderedByPage = new Map(
    (renderOutput?.renderedPages ?? []).map((r) => [r.page, r]),
  );
  await Promise.all(
    specPages.map((sp) => {
      const ren = renderedByPage.get(sp.page);
      if (!ren) return Promise.resolve();
      return attachSingleRenderedPage(
        sp,
        ren,
        renderOutput?.projectionByPage.get(sp.page),
      );
    }),
  );
  return renderedByPage;
}
