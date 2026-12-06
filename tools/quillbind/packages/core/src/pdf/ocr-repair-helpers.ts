import fs from "node:fs/promises";
import path from "node:path";
import { checkAbort, fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { readJson } from "../json.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pageRequiresOcrVerification,
  pdfSpecSchema,
  type PdfLineGeometry,
  type PdfOutlineNode,
  type PdfRenderManifest,
  type PdfRepairPageAlignment,
  type PdfRepairReport,
  type PdfSpec,
  type PdfSpecPage,
  type PdfVerificationFile,
} from "../pdf-model.js";
import {
  buildInvisibleOcrStream,
  buildOutlineObjects,
  planPageOcrPlacements,
  type PlacedOcrLine,
} from "./incremental-writer.js";
import {
  collectPageImageStreams,
  collectPages,
  decodePageContentBuffer,
  type PageRecord,
} from "./inspect.js";
import { PdfDocumentParser, isPdfBytes, isPdfPath } from "./parser.js";
import { detectLineGeometryFromImage } from "./render-tiles.js";
import {
  assertPdfSpecVerified,
  resolveOptionalRenderManifest,
  resolveOptionalVerification,
} from "./spec-verify.js";
import { stripInvisibleOcrFromContentStream } from "./text-extract.js";
import {
  asArr,
  asDict,
  asRef,
  dictGet,
  type PdfDict,
  type PdfVal,
} from "./tokenizer.js";
import {
  buildFlateStreamObject,
  buildGlyphLessTrueTypeFont,
  buildToUnicodeCMap,
  serializePdfVal,
} from "./ttf-glyphless.js";

export interface PlannedOcrPage {
  sp: PdfSpecPage;
  rec: PageRecord;
  placements: PlacedOcrLine[];
  alignment: PdfRepairPageAlignment;
}

export async function loadRepairInputs(args: {
  pdfFile: string;
  specFileOrObject: string | PdfSpec;
  outputPdfFile: string;
  verification?: string | PdfVerificationFile;
  renderManifest?: string | PdfRenderManifest;
}) {
  if (!isPdfPath(args.pdfFile)) {
    fail("UNSUPPORTED_FORMAT", "Choose a .pdf source");
  }
  const resolvedSource = path.resolve(args.pdfFile);
  const resolvedOutput = path.resolve(args.outputPdfFile);
  if (!isPdfPath(resolvedOutput)) {
    fail("UNSUPPORTED_FORMAT", "Output path must use the .pdf extension");
  }
  if (await exists(resolvedOutput)) {
    fail(
      "OUTPUT_EXISTS",
      `Refusing to overwrite existing output: ${resolvedOutput}`,
    );
  }

  const sourceBytes = Buffer.from(await readSourceFile(resolvedSource));
  if (!isPdfBytes(sourceBytes)) {
    fail("PDF_INVALID", "Input file does not start with a valid %PDF- header");
  }
  const sourceSha256 = sha256(sourceBytes);

  const rawSpec =
    typeof args.specFileOrObject === "string"
      ? await readJson<unknown>(path.resolve(args.specFileOrObject))
      : args.specFileOrObject;
  const parsedSpec = pdfSpecSchema.safeParse(rawSpec);
  if (!parsedSpec.success) fail("PDF_SPEC_INVALID", parsedSpec.error.message);
  const spec = parsedSpec.data;

  if (spec.source.sha256 !== sourceSha256) {
    fail(
      "SOURCE_HASH_MISMATCH",
      `Source PDF SHA-256 (${sourceSha256}) does not match spec (${spec.source.sha256})`,
    );
  }

  const [{ verification, verificationFileSha256 }, renderManifest] =
    await Promise.all([
      resolveOptionalVerification(args.verification),
      resolveOptionalRenderManifest(
        args.renderManifest,
        spec.renderManifestPath,
      ),
    ]);

  assertPdfSpecVerified(spec, { verification, renderManifest });
  return {
    resolvedSource,
    resolvedOutput,
    sourceBytes,
    sourceSha256,
    spec,
    verification,
    verificationFileSha256,
  };
}

export function collectImageStreamHashes(
  parser: PdfDocumentParser,
  pageRecords: PageRecord[],
): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const rec of pageRecords) {
    for (const img of collectPageImageStreams(parser, rec)) {
      hashes.set(
        `${rec.page}:${img.inventory.name}`,
        img.inventory.streamSha256,
      );
    }
  }
  return hashes;
}

async function planSinglePageOcr(
  sp: PdfSpecPage,
  pageRecByNum: Map<number, PageRecord>,
  signal?: AbortSignal,
): Promise<PlannedOcrPage | null> {
  checkAbort(signal);
  const rec = pageRecByNum.get(sp.page);
  if (!rec || rec.objNum <= 0) return null;
  let geometry: PdfLineGeometry[] = sp.geometry ?? [];
  if (
    geometry.length === 0 &&
    sp.render?.path &&
    (await exists(sp.render.path))
  ) {
    const projected = await detectLineGeometryFromImage(
      sp.render.path,
      rec.widthPt,
      rec.heightPt,
    );
    geometry = projected.geometry;
  }
  const { placements, alignment } = planPageOcrPlacements(sp, rec, geometry);
  return { sp, rec, placements, alignment };
}

export async function planTargetPagesOcr(
  targetSpecPages: PdfSpecPage[],
  pageRecByNum: Map<number, PageRecord>,
  signal?: AbortSignal,
): Promise<PlannedOcrPage[]> {
  const plannedPages: PlannedOcrPage[] = [];
  await targetSpecPages.reduce<Promise<void>>(async (prev, sp) => {
    await prev;
    const planned = await planSinglePageOcr(sp, pageRecByNum, signal);
    if (planned) plannedPages.push(planned);
  }, Promise.resolve());
  return plannedPages;
}

function collectCharToCidMap(plannedPages: PlannedOcrPage[]): {
  charToCid: Map<string, number>;
  nextCid: number;
} {
  const charToCid = new Map<string, number>();
  let nextCid = 1;
  for (const { placements } of plannedPages) {
    for (const item of placements) {
      const clean = item.text.replace(/\s+/g, " ").trim();
      for (const ch of Array.from(clean)) {
        if (!charToCid.has(ch)) charToCid.set(ch, nextCid++);
      }
    }
  }
  return { charToCid, nextCid };
}

export function embedGlyphLessFontForPages(
  plannedPages: PlannedOcrPage[],
  allocObj: () => number,
  updatedObjects: Map<number, { gen: number; body: Buffer }>,
): { encodeTextHex: (text: string) => string; type0FontObjNum: number } {
  const { charToCid, nextCid } = collectCharToCidMap(plannedPages);
  const encodeTextHex = (text: string): string => {
    let hex = "";
    for (const ch of Array.from(text)) {
      const cid = charToCid.get(ch) ?? 1;
      hex += cid.toString(16).toUpperCase().padStart(4, "0");
    }
    return `<${hex}>`;
  };

  // Embed GlyphLess TrueType font + CIDToGIDMap + ToUnicode Type0 font objects.
  const ttfBytes = buildGlyphLessTrueTypeFont();
  const fontFileObjNum = allocObj();
  updatedObjects.set(fontFileObjNum, {
    gen: 0,
    body: buildFlateStreamObject(`/Length1 ${ttfBytes.length}`, ttfBytes),
  });

  const fontDescObjNum = allocObj();
  updatedObjects.set(fontDescObjNum, {
    gen: 0,
    body: Buffer.from(
      `<< /Type /FontDescriptor /FontName /QuillbindGlyphLess /Flags 4 /FontBBox [0 -200 1000 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 800 /StemV 80 /FontFile2 ${fontFileObjNum} 0 R >>`,
      "latin1",
    ),
  });

  // Explicit zero-filled CIDToGIDMap maps every CID cleanly to existing GID 0 (.notdef).
  const cidToGidObjNum = allocObj();
  updatedObjects.set(cidToGidObjNum, {
    gen: 0,
    body: buildFlateStreamObject("", Buffer.alloc(Math.max(2, nextCid * 2), 0)),
  });

  const cidFontObjNum = allocObj();
  updatedObjects.set(cidFontObjNum, {
    gen: 0,
    body: Buffer.from(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /QuillbindGlyphLess /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${fontDescObjNum} 0 R /DW 1000 /CIDToGIDMap ${cidToGidObjNum} 0 R >>`,
      "latin1",
    ),
  });

  const toUnicodeObjNum = allocObj();
  updatedObjects.set(toUnicodeObjNum, {
    gen: 0,
    body: buildFlateStreamObject("", buildToUnicodeCMap(charToCid)),
  });

  const type0FontObjNum = allocObj();
  updatedObjects.set(type0FontObjNum, {
    gen: 0,
    body: Buffer.from(
      `<< /Type /Font /Subtype /Type0 /BaseFont /QuillbindGlyphLess /Encoding /Identity-H /DescendantFonts [${cidFontObjNum} 0 R] /ToUnicode ${toUnicodeObjNum} 0 R >>`,
      "latin1",
    ),
  });

  return { encodeTextHex, type0FontObjNum };
}

function pickUniqueFontResName(existingFonts: PdfDict | undefined): string {
  let fontResName = "QBF0";
  let suffix = 0;
  while (existingFonts?.entries.has(fontResName)) {
    suffix++;
    fontResName = `QBF${suffix}`;
  }
  return fontResName;
}

function buildRepairedContentsVal(args: {
  parser: PdfDocumentParser;
  rec: PageRecord;
  origContentBuf: Buffer;
  cleaned: Buffer;
  strippedBlocks: number;
  ocrStreamObjNum: number;
  allocObj: () => number;
  updatedObjects: Map<number, { gen: number; body: Buffer }>;
}): PdfVal {
  const {
    parser,
    rec,
    origContentBuf,
    cleaned,
    strippedBlocks,
    ocrStreamObjNum,
    allocObj,
    updatedObjects,
  } = args;
  const ocrRef: PdfVal = { kind: "ref", num: ocrStreamObjNum, gen: 0 };
  const origContentsEntry = dictGet(rec.dict, "Contents");
  if (strippedBlocks === 0 && origContentsEntry) {
    const origRef = asRef(origContentsEntry);
    if (origRef) return [origRef, ocrRef];
    const origArr = asArr(parser.resolve(origContentsEntry));
    if (origArr) return [...origArr, ocrRef];
    const preservedObjNum = allocObj();
    updatedObjects.set(preservedObjNum, {
      gen: 0,
      body: buildFlateStreamObject("", origContentBuf),
    });
    return [{ kind: "ref", num: preservedObjNum, gen: 0 }, ocrRef];
  }
  const cleanStreamObjNum = allocObj();
  updatedObjects.set(cleanStreamObjNum, {
    gen: 0,
    body: buildFlateStreamObject("", cleaned),
  });
  return [{ kind: "ref", num: cleanStreamObjNum, gen: 0 }, ocrRef];
}

function stripReaddleFromPieceInfo(
  parser: PdfDocumentParser,
  rec: PageRecord,
  nextPageEntries: Map<string, PdfVal>,
): number {
  const pieceInfo = asDict(parser.resolve(dictGet(rec.dict, "PieceInfo")));
  if (!pieceInfo) return 0;
  let stripped = 0;
  const filteredPiece = new Map<string, PdfVal>();
  for (const [k, v] of pieceInfo.entries) {
    if (k.includes("Readdle")) stripped++;
    else filteredPiece.set(k, v);
  }
  if (filteredPiece.size > 0) {
    nextPageEntries.set("PieceInfo", { kind: "dict", entries: filteredPiece });
  } else {
    nextPageEntries.delete("PieceInfo");
  }
  return stripped;
}

function stripReaddleFromAnnots(
  parser: PdfDocumentParser,
  rec: PageRecord,
  nextPageEntries: Map<string, PdfVal>,
): number {
  const annots = asArr(parser.resolve(dictGet(rec.dict, "Annots")));
  if (!annots) return 0;
  const keptAnnots: PdfVal[] = [];
  let droppedAnnots = 0;
  for (const aVal of annots) {
    const aDict = asDict(parser.resolve(aVal));
    const hasReaddle =
      aDict && [...aDict.entries.keys()].some((k) => k.includes("Readdle"));
    if (hasReaddle) droppedAnnots++;
    else keptAnnots.push(aVal);
  }
  if (droppedAnnots > 0) {
    if (keptAnnots.length > 0) nextPageEntries.set("Annots", keptAnnots);
    else nextPageEntries.delete("Annots");
  }
  return droppedAnnots;
}

export function applyOcrToPlannedPage(args: {
  planned: PlannedOcrPage;
  parser: PdfDocumentParser;
  encodeTextHex: (text: string) => string;
  type0FontObjNum: number;
  allocObj: () => number;
  updatedObjects: Map<number, { gen: number; body: Buffer }>;
}): number {
  const {
    planned,
    parser,
    encodeTextHex,
    type0FontObjNum,
    allocObj,
    updatedObjects,
  } = args;
  const { rec, placements } = planned;

  const origContentBuf = decodePageContentBuffer(parser, rec.dict);
  const { cleaned, strippedBlocks } =
    stripInvisibleOcrFromContentStream(origContentBuf);

  const existingFonts = asDict(parser.resolve(dictGet(rec.resources, "Font")));
  const fontResName = pickUniqueFontResName(existingFonts);

  const ocrStreamBuf = buildInvisibleOcrStream(
    placements,
    rec,
    fontResName,
    encodeTextHex,
  );
  const ocrStreamObjNum = allocObj();
  updatedObjects.set(ocrStreamObjNum, {
    gen: 0,
    body: buildFlateStreamObject("", ocrStreamBuf),
  });

  const contentsVal = buildRepairedContentsVal({
    parser,
    rec,
    origContentBuf,
    cleaned,
    strippedBlocks,
    ocrStreamObjNum,
    allocObj,
    updatedObjects,
  });

  // Clone page dict preserving all non-OCR keys and stripping /ReaddleObject artifacts.
  const nextPageEntries = new Map<string, PdfVal>(rec.dict.entries);
  nextPageEntries.set("Contents", contentsVal);
  const strippedPiece = stripReaddleFromPieceInfo(parser, rec, nextPageEntries);
  const strippedAnnots = stripReaddleFromAnnots(parser, rec, nextPageEntries);

  const mergedResources: PdfDict = {
    kind: "dict",
    entries: new Map(rec.resources?.entries ?? []),
  };
  const mergedFonts: PdfDict = {
    kind: "dict",
    entries: new Map(existingFonts?.entries ?? []),
  };
  mergedFonts.entries.set(fontResName, {
    kind: "ref",
    num: type0FontObjNum,
    gen: 0,
  });
  mergedResources.entries.set("Font", mergedFonts);
  nextPageEntries.set("Resources", mergedResources);

  updatedObjects.set(rec.objNum, {
    gen: rec.gen,
    body: Buffer.from(
      serializePdfVal({ kind: "dict", entries: nextPageEntries }),
      "latin1",
    ),
  });
  return strippedBlocks + strippedPiece + strippedAnnots;
}

export function applyOutlineToCatalog(args: {
  outline: PdfOutlineNode[];
  pageRecords: PageRecord[];
  parser: PdfDocumentParser;
  allocObj: () => number;
  updatedObjects: Map<number, { gen: number; body: Buffer }>;
}): number {
  const { outline, pageRecords, parser, allocObj, updatedObjects } = args;
  const outlineBuilt = buildOutlineObjects(
    outline,
    pageRecords,
    allocObj,
    updatedObjects,
  );
  if (!outlineBuilt) return 0;
  const rootRef = asRef(dictGet(parser.trailer, "Root"));
  const rootDict = asDict(parser.resolve(rootRef));
  if (rootRef && rootDict) {
    const nextRootEntries = new Map<string, PdfVal>(rootDict.entries);
    nextRootEntries.set("Outlines", {
      kind: "ref",
      num: outlineBuilt.rootObjNum,
      gen: 0,
    });
    const rootXref = parser.xref.get(rootRef.num);
    const rootGen =
      rootXref?.type === "uncompressed" ? rootXref.gen : rootRef.gen;
    updatedObjects.set(rootRef.num, {
      gen: rootGen,
      body: Buffer.from(
        serializePdfVal({ kind: "dict", entries: nextRootEntries }),
        "latin1",
      ),
    });
  }
  return outlineBuilt.count;
}

export function verifyIncrementalPreservation(
  sourceBytes: Buffer,
  repairedBytes: Buffer,
  sourceImageHashes: Map<string, string>,
): void {
  if (!repairedBytes.subarray(0, sourceBytes.length).equals(sourceBytes)) {
    fail(
      "PDF_INCREMENTAL_PREFIX_BROKEN",
      "Incremental update failed to preserve original source PDF prefix bytes",
    );
  }
  // Verify every embedded image XObject stream remains bit-identical after update.
  const verifyParser = new PdfDocumentParser(repairedBytes);
  const repairedImageHashes = collectImageStreamHashes(
    verifyParser,
    collectPages(verifyParser),
  );
  for (const [key, expectedSha] of sourceImageHashes) {
    if (repairedImageHashes.get(key) !== expectedSha) {
      fail(
        "PDF_IMAGE_STREAM_MUTATED",
        `Image stream ${key} changed or went missing during incremental PDF repair`,
      );
    }
  }
}

export async function writeOptionalBackup(
  backupPath: string | undefined,
  sourceBytes: Buffer,
  sourceSha256: string,
): Promise<{ path: string; sha256: string } | undefined> {
  if (!backupPath) return undefined;
  const resolvedBackup = path.resolve(backupPath);
  if (await exists(resolvedBackup)) {
    fail(
      "OUTPUT_EXISTS",
      `Refusing to overwrite existing backup: ${resolvedBackup}`,
    );
  }
  await fs.mkdir(path.dirname(resolvedBackup), { recursive: true });
  await fs.writeFile(resolvedBackup, sourceBytes, { flag: "wx" });
  return { path: resolvedBackup, sha256: sourceSha256 };
}

export function buildPdfRepairReport(args: {
  resolvedSource: string;
  sourceSha256: string;
  resolvedOutput: string;
  repairedBytes: Buffer;
  backupRecord?: { path: string; sha256: string };
  xrefFormat: "classic" | "xref-stream";
  pagesRepaired: number[];
  pageAlignments: PdfRepairPageAlignment[];
  strippedOcrArtifacts: number;
  outlineEntries: number;
  readbackTool: "pdftotext" | "internal-parser";
  preservedImageCount: number;
  spec: PdfSpec;
  verification?: PdfVerificationFile;
  verificationFileSha256?: string;
  reports: string;
}): PdfRepairReport {
  const pagesRequiringVerification = args.spec.pages
    .filter((p) => pageRequiresOcrVerification(p))
    .map((p) => p.page);
  return {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    operation: "pdf-repair-ocr",
    status: "pass",
    source: { path: args.resolvedSource, sha256: args.sourceSha256 },
    output: { path: args.resolvedOutput, sha256: sha256(args.repairedBytes) },
    ...(args.backupRecord ? { backup: args.backupRecord } : {}),
    incrementalUpdate: true,
    xrefFormat: args.xrefFormat,
    pagesRepaired: args.pagesRepaired,
    pageAlignments: args.pageAlignments,
    strippedOcrArtifacts: args.strippedOcrArtifacts,
    outlineEntries: args.outlineEntries,
    ocrLayerVerified: true,
    readbackTool: args.readbackTool,
    preservedImageStreams: {
      count: args.preservedImageCount,
      verifiedBitIdentical: true,
    },
    verification: {
      pagesRequiringVerification,
      ...(args.verification
        ? {
            verifierId: args.verification.verifierId,
            verifiedAt: args.verification.verifiedAt,
          }
        : {}),
      ...(args.verificationFileSha256
        ? { verificationFileSha256: args.verificationFileSha256 }
        : {}),
    },
    reports: args.reports,
  };
}
