import path from "node:path";
import { checkAbort, fail } from "../errors.js";
import { readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pageRequiresOcrVerification,
  type PdfClassification,
  type PdfImageInventoryItem,
  type PdfInspectionReport,
  type PdfLineGeometry,
  type PdfOutlineNode,
  type PdfPageSummary,
  type PdfPreviewFormat,
  type PdfRotate,
  type PdfSpecPage,
  type PdfTileMode,
} from "../pdf-model.js";
import {
  runPdftotextBboxLayout,
  type ExtractedTextLine,
} from "./bbox-layout.js";
import {
  buildBlocksFromLines,
  classifyPage,
  groupRunsIntoLines,
} from "./blocks.js";
import {
  PdfDocumentParser,
  isPdfBytes,
  isPdfPath,
  normalizeExtractedPdfText,
} from "./parser.js";
import {
  detectLineGeometryFromImage,
  extractEmbeddedFigureToFile,
  planPdfShards,
  renderPdfPagesWithPoppler,
  type ExtractedPageImage,
} from "./render-tiles.js";
import {
  buildFontDecoder,
  parseContentStreamRuns,
  type FontDecoder,
} from "./text-extract.js";
import {
  asArr,
  asDict,
  asName,
  asNum,
  asRef,
  decodePdfString,
  dictGet,
  type PdfDict,
  type PdfStream,
  type PdfVal,
} from "./tokenizer.js";

export interface PageRecord {
  page: number;
  objNum: number;
  gen: number;
  dict: PdfDict;
  resources?: PdfDict;
  widthPt: number;
  heightPt: number;
  rotate: PdfRotate;
}

function normalizeRotate(value: number | undefined): PdfRotate {
  const norm = (((value ?? 0) % 360) + 360) % 360;
  if (norm === 90 || norm === 180 || norm === 270) return norm;
  return 0;
}

export function collectPages(doc: PdfDocumentParser): PageRecord[] {
  const root = asDict(doc.resolve(dictGet(doc.trailer, "Root")));
  if (!root) fail("PDF_INVALID", "Missing PDF /Root catalog");
  const pagesRoot = dictGet(root, "Pages");
  const out: PageRecord[] = [];
  const visited = new Set<number>();

  const walk = (
    nodeVal: PdfVal | undefined,
    inheritedBox: number[],
    inheritedRotate: PdfRotate,
    inheritedRes?: PdfDict,
  ) => {
    const ref = asRef(nodeVal);
    if (ref) {
      if (visited.has(ref.num)) return;
      visited.add(ref.num);
    }
    const dict = asDict(doc.resolve(nodeVal));
    if (!dict) return;
    const mediaArr = asArr(
      doc.resolve(dictGet(dict, "CropBox") ?? dictGet(dict, "MediaBox")),
    );
    const box =
      mediaArr && mediaArr.length >= 4
        ? mediaArr.map((v) => Number(doc.resolve(v) ?? 0))
        : inheritedBox;
    const rotVal = asNum(doc.resolve(dictGet(dict, "Rotate")));
    const rotate =
      rotVal !== undefined ? normalizeRotate(rotVal) : inheritedRotate;
    const res = asDict(doc.resolve(dictGet(dict, "Resources"))) ?? inheritedRes;
    const kids = asArr(doc.resolve(dictGet(dict, "Kids")));
    const type = asName(doc.resolve(dictGet(dict, "Type")));
    if (kids && type !== "Page") {
      for (const kid of kids) walk(kid, box, rotate, res);
      return;
    }
    const widthPt = Math.max(1, Math.abs((box[2] ?? 595) - (box[0] ?? 0)));
    const heightPt = Math.max(1, Math.abs((box[3] ?? 842) - (box[1] ?? 0)));
    const xrefEntry = ref ? doc.xref.get(ref.num) : undefined;
    const gen =
      xrefEntry?.type === "uncompressed" ? xrefEntry.gen : (ref?.gen ?? 0);
    out.push({
      page: out.length + 1,
      objNum: ref?.num ?? 0,
      gen,
      dict,
      resources: res,
      widthPt,
      heightPt,
      rotate,
    });
  };

  walk(pagesRoot, [0, 0, 595, 842], 0, undefined);
  return out;
}

function parsePageSelection(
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

export function extractOutline(
  doc: PdfDocumentParser,
  pageByObjNum: Map<number, number>,
): PdfOutlineNode[] {
  const root = asDict(doc.resolve(dictGet(doc.trailer, "Root")));
  const outlines = asDict(doc.resolve(dictGet(root, "Outlines")));
  if (!outlines) return [];

  const resolveDestPage = (destVal: PdfVal | undefined): number => {
    const resolved = doc.resolve(destVal);
    if (Array.isArray(resolved) && resolved.length > 0) {
      const firstRef = asRef(resolved[0]);
      if (firstRef && pageByObjNum.has(firstRef.num)) {
        return pageByObjNum.get(firstRef.num)!;
      }
      if (typeof resolved[0] === "number") return Math.max(1, resolved[0] + 1);
    }
    const d = asDict(resolved);
    return d ? resolveDestPage(dictGet(d, "D")) : 1;
  };

  const readSiblings = (
    firstVal: PdfVal | undefined,
    seen: Set<number>,
  ): PdfOutlineNode[] => {
    const nodes: PdfOutlineNode[] = [];
    let cur = firstVal;
    while (cur) {
      const ref = asRef(cur);
      if (ref) {
        if (seen.has(ref.num)) break;
        seen.add(ref.num);
      }
      const item = asDict(doc.resolve(cur));
      if (!item) break;
      const title = (
        decodePdfString(doc.resolve(dictGet(item, "Title"))) ?? ""
      ).trim();
      let page = 1;
      const dest = dictGet(item, "Dest");
      if (dest !== undefined) page = resolveDestPage(dest);
      else {
        const action = asDict(doc.resolve(dictGet(item, "A")));
        if (action && asName(doc.resolve(dictGet(action, "S"))) === "GoTo") {
          page = resolveDestPage(dictGet(action, "D"));
        }
      }
      const children = readSiblings(dictGet(item, "First"), seen);
      if (title) nodes.push({ title, page, children });
      cur = dictGet(item, "Next");
    }
    return nodes;
  };

  return readSiblings(dictGet(outlines, "First"), new Set());
}

function detectReaddleInPage(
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

export function collectPageImageStreams(
  doc: PdfDocumentParser,
  pageRec: PageRecord,
): ExtractedPageImage[] {
  const xobjDict = asDict(doc.resolve(dictGet(pageRec.resources, "XObject")));
  if (!xobjDict) return [];
  const items: ExtractedPageImage[] = [];
  for (const [name, val] of xobjDict.entries) {
    const resolved = doc.resolve(val);
    if (
      !resolved ||
      typeof resolved !== "object" ||
      Array.isArray(resolved) ||
      resolved.kind !== "stream"
    ) {
      continue;
    }
    if (asName(doc.resolve(dictGet(resolved.dict, "Subtype"))) !== "Image") {
      continue;
    }
    const width = asNum(doc.resolve(dictGet(resolved.dict, "Width"))) ?? 0;
    const height = asNum(doc.resolve(dictGet(resolved.dict, "Height"))) ?? 0;
    const bpc =
      asNum(doc.resolve(dictGet(resolved.dict, "BitsPerComponent"))) ?? 8;
    const csVal = doc.resolve(dictGet(resolved.dict, "ColorSpace"));
    const colorSpace =
      asName(csVal) ??
      (Array.isArray(csVal)
        ? (asName(doc.resolve(csVal[0])) ?? "Custom")
        : "DeviceRGB");
    const fVal = doc.resolve(dictGet(resolved.dict, "Filter"));
    const filter = Array.isArray(fVal)
      ? fVal
          .map((x) => asName(doc.resolve(x)) ?? "")
          .filter(Boolean)
          .join("+")
      : (asName(fVal) ?? "Raw");
    const estimatedDpi =
      width > 0 && pageRec.widthPt > 0
        ? Math.round((width / (pageRec.widthPt / 72)) * 10) / 10
        : undefined;
    items.push({
      inventory: {
        id: `p${pageRec.page}-${name}`,
        page: pageRec.page,
        name,
        width,
        height,
        bitsPerComponent: bpc,
        colorSpace,
        filter,
        streamSha256: sha256(resolved.rawData),
        ...(estimatedDpi ? { estimatedDpi } : {}),
      },
      stream: resolved,
    });
  }
  return items;
}

export function decodePageContentBuffer(
  doc: PdfDocumentParser,
  pageDict: PdfDict,
): Buffer {
  const contentsVal = doc.resolve(dictGet(pageDict, "Contents"));
  if (!contentsVal) return Buffer.alloc(0);
  const streams: PdfStream[] = [];
  if (Array.isArray(contentsVal)) {
    for (const item of contentsVal) {
      const s = doc.resolve(item);
      if (
        s &&
        typeof s === "object" &&
        !Array.isArray(s) &&
        s.kind === "stream"
      ) {
        streams.push(s);
      }
    }
  } else if (
    typeof contentsVal === "object" &&
    contentsVal !== null &&
    contentsVal.kind === "stream"
  ) {
    streams.push(contentsVal);
  }
  if (!streams.length) return Buffer.alloc(0);
  return Buffer.concat(
    streams.map((s) => Buffer.concat([doc.decodeStream(s), Buffer.from("\n")])),
  );
}

export async function extractPdfRawPages(
  file: string,
  options: {
    pages?: string;
    shardSize?: number;
    tokenBudget?: number;
    renderDir?: string;
    dpi?: number;
    tiles?: boolean;
    tileMode?: PdfTileMode;
    previewFormat?: PdfPreviewFormat;
    jobs?: number;
    forceRender?: boolean;
    assetsDir?: string;
    signal?: AbortSignal;
  } = {},
): Promise<{ inspection: PdfInspectionReport; pages: PdfSpecPage[] }> {
  checkAbort(options.signal);
  if (!isPdfPath(file)) fail("UNSUPPORTED_FORMAT", "Choose a .pdf file");
  const resolvedPath = path.resolve(file);
  const bytes = await readSourceFile(resolvedPath);
  if (!isPdfBytes(bytes)) {
    fail("PDF_INVALID", "Input file does not start with a valid %PDF- header");
  }
  const sourceSha256 = sha256(bytes);

  const parser = new PdfDocumentParser(bytes);
  const pageRecords = collectPages(parser);
  const selected = parsePageSelection(options.pages, pageRecords.length);
  const pageByObjNum = new Map<number, number>();
  for (const p of pageRecords) {
    if (p.objNum > 0) pageByObjNum.set(p.objNum, p.page);
  }

  const infoDict = asDict(parser.resolve(dictGet(parser.trailer, "Info")));
  const info: Record<string, string> = {};
  if (infoDict) {
    for (const [k, v] of infoDict.entries) {
      const decoded = decodePdfString(parser.resolve(v));
      if (decoded !== undefined && decoded.trim()) {
        info[k] = normalizeExtractedPdfText(decoded.trim());
      }
    }
  }

  const bboxPages = await runPdftotextBboxLayout(resolvedPath, options.signal);
  const summaries: PdfPageSummary[] = [];
  const allImages: PdfImageInventoryItem[] = [];
  const specPages: PdfSpecPage[] = [];

  for (const rec of pageRecords) {
    if (selected && !selected.has(rec.page)) continue;
    checkAbort(options.signal);

    const fontMap = new Map<string, FontDecoder>();
    const fontsDict = asDict(parser.resolve(dictGet(rec.resources, "Font")));
    if (fontsDict) {
      for (const [fname, fval] of fontsDict.entries) {
        fontMap.set(fname, buildFontDecoder(parser, fval));
      }
    }
    const contentBuf = decodePageContentBuffer(parser, rec.dict);
    const rawLatin = contentBuf.toString("latin1");
    const hasReaddleOcr = detectReaddleInPage(parser, rec.dict, rawLatin);
    const { runs, hasInvisibleText } = parseContentStreamRuns(
      contentBuf,
      fontMap,
    );
    const fallbackGrouped = groupRunsIntoLines(runs, rec.widthPt, "ocr-layer");
    const pageImgStreams = collectPageImageStreams(parser, rec);
    const pageImages = pageImgStreams.map((entry) => entry.inventory);
    allImages.push(...pageImages);

    const bboxPage = bboxPages?.get(rec.page);
    const hasPopplerText = Boolean(bboxPage && bboxPage.lines.length > 0);
    const popplerChars = hasPopplerText
      ? bboxPage!.lines.reduce(
          (acc, l) => acc + l.text.replace(/\s+/g, "").length,
          0,
        )
      : 0;

    // Combine binary parser visibility signals with Poppler character counts for fonts
    // whose ToUnicode/encoding only Poppler decoded cleanly (e.g., Chrome/Skia Type0 fonts).
    const effectiveVisibleChars =
      hasInvisibleText && fallbackGrouped.visibleChars === 0
        ? 0
        : Math.max(fallbackGrouped.visibleChars, popplerChars);
    const effectiveInvisibleChars =
      hasInvisibleText && fallbackGrouped.visibleChars === 0
        ? Math.max(fallbackGrouped.invisibleChars, popplerChars)
        : fallbackGrouped.invisibleChars;

    const chosenLines: ExtractedTextLine[] = hasPopplerText
      ? bboxPage!.lines.map((line) => ({
          ...line,
          source:
            hasInvisibleText && effectiveVisibleChars === 0
              ? "ocr-layer"
              : "bbox-layout",
        }))
      : fallbackGrouped.lines;

    const textSample = chosenLines.map((l) => l.text).join("\n");
    const { classification, ocrTrust, anomalies } = classifyPage({
      visibleChars: effectiveVisibleChars,
      invisibleChars: effectiveInvisibleChars,
      images: pageImages,
      hasReaddleOcr,
      textSample,
    });

    summaries.push({
      page: rec.page,
      widthPt: rec.widthPt,
      heightPt: rec.heightPt,
      rotate: rec.rotate,
      classification,
      textCharCount: effectiveVisibleChars + effectiveInvisibleChars,
      imageCount: pageImages.length,
      hasReaddleOcr,
      hasInvisibleTextLayer: hasInvisibleText,
      ocrTrust,
      anomalies,
    });

    const { blocks, footnotes } = buildBlocksFromLines(
      chosenLines,
      rec.page,
      rec.heightPt,
    );

    if (ocrTrust === "digital-native" && options.assetsDir) {
      for (const imgEntry of pageImgStreams) {
        const extracted = await extractEmbeddedFigureToFile(
          parser,
          imgEntry,
          path.resolve(options.assetsDir),
        );
        if (extracted) {
          blocks.push({
            kind: "figure",
            id: imgEntry.inventory.id,
            src: extracted.filePath,
            alt: `Figure ${imgEntry.inventory.id}`,
            provenance: {
              sourceSha256: extracted.sourceSha256,
              outputSha256: extracted.outputSha256,
              mode: "extracted",
              generativeRedraw: false,
            },
          });
        }
      }
    }

    const geometry: PdfLineGeometry[] = chosenLines.map((l) => ({
      x: l.x,
      y: l.y,
      width: l.width,
      height: l.height,
      ...(l.vertical ? { vertical: true } : {}),
      source: l.source,
    }));
    const rawOcrDraft =
      ocrTrust === "unverified-embedded" && textSample.trim()
        ? textSample.trim()
        : undefined;

    specPages.push({
      page: rec.page,
      widthPt: rec.widthPt,
      heightPt: rec.heightPt,
      rotate: rec.rotate,
      classification,
      ocrTrust,
      blocks,
      footnotes,
      ...(geometry.length ? { geometry } : {}),
      ...(rawOcrDraft ? { rawOcrDraft } : {}),
    });
  }

  const nonEmpty = summaries.filter((p) => p.classification !== "empty");
  let overall: PdfClassification = "empty";
  if (nonEmpty.length > 0) {
    const kinds = new Set(nonEmpty.map((p) => p.classification));
    overall = kinds.size === 1 ? [...kinds][0] : "hybrid";
  }

  const outline = extractOutline(parser, pageByObjNum);
  const dpi = options.dpi ?? 300;
  const pageDimensionsByPage = new Map(
    summaries.map((s) => [
      s.page,
      { widthPt: s.widthPt, heightPt: s.heightPt },
    ]),
  );
  const renderOutput = options.renderDir
    ? await renderPdfPagesWithPoppler(
        resolvedPath,
        sourceSha256,
        summaries.map((s) => s.page),
        path.resolve(options.renderDir),
        dpi,
        Boolean(options.tiles),
        options.signal,
        {
          forceRender: options.forceRender,
          tileMode: options.tileMode,
          previewFormat: options.previewFormat,
          jobs: options.jobs,
          pageDimensionsByPage,
        },
      )
    : undefined;

  const renderedByPage = new Map(
    (renderOutput?.renderedPages ?? []).map((r) => [r.page, r]),
  );
  for (const sp of specPages) {
    const ren = renderedByPage.get(sp.page);
    if (!ren) continue;
    sp.render = {
      path: ren.path,
      sha256: ren.sha256,
      dpi: ren.dpi,
      widthPx: ren.widthPx,
      heightPx: ren.heightPx,
    };
    if (
      (!sp.geometry || sp.geometry.length === 0) &&
      pageRequiresOcrVerification(sp)
    ) {
      const cached = renderOutput?.projectionByPage.get(sp.page);
      const projected =
        cached ??
        (await detectLineGeometryFromImage(ren.path, sp.widthPt, sp.heightPt));
      if (projected.geometry.length > 0) sp.geometry = projected.geometry;
    }
  }

  const shards = planPdfShards(
    summaries.map((s) => {
      const ren = renderedByPage.get(s.page);
      return {
        page: s.page,
        widthPt: s.widthPt,
        heightPt: s.heightPt,
        classification: s.classification,
        ocrTrust: s.ocrTrust,
        estimatedImageTokens: ren?.estimatedImageTokens,
        complexityTier: ren?.complexityTier,
        tileCount: ren?.tiles?.length,
      };
    }),
    {
      shardSize: options.shardSize,
      tokenBudget: options.tokenBudget,
      dpi,
      tiled: Boolean(options.tiles),
      tileMode: options.tileMode,
    },
  );

  const inspection: PdfInspectionReport = {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    path: resolvedPath,
    sha256: sourceSha256,
    pdfVersion: parser.version,
    pageCount: pageRecords.length,
    classification: overall,
    info,
    pages: summaries,
    images: allImages,
    outline,
    shards,
    ...(renderOutput
      ? {
          renderedPages: renderOutput.renderedPages,
          renderManifestPath: renderOutput.manifestPath,
          renderManifestSha256: renderOutput.manifestSha256,
        }
      : {}),
  };

  return { inspection, pages: specPages };
}

export async function inspectPdf(
  file: string,
  options: {
    pages?: string;
    shardSize?: number;
    tokenBudget?: number;
    renderDir?: string;
    dpi?: number;
    tiles?: boolean;
    tileMode?: PdfTileMode;
    previewFormat?: PdfPreviewFormat;
    jobs?: number;
    forceRender?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<PdfInspectionReport> {
  const { inspection } = await extractPdfRawPages(file, options);
  return inspection;
}
