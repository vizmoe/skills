import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { checkAbort, fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256, sha256File } from "../hash.js";
import { json, readJson } from "../json.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pageRequiresOcrVerification,
  pdfSpecSchema,
  type PdfLineGeometry,
  type PdfRenderManifest,
  type PdfRepairPageAlignment,
  type PdfRepairReport,
  type PdfSpec,
  type PdfSpecPage,
  type PdfVerificationFile,
} from "../pdf-model.js";
import { run } from "../process.js";
import {
  appendIncrementalPdfUpdate,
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
import {
  PdfDocumentParser,
  isPdfBytes,
  isPdfPath,
  normalizeExtractedPdfText,
} from "./parser.js";
import { detectLineGeometryFromImage } from "./render-tiles.js";
import {
  assertPdfSpecVerified,
  collectPageTranscribedLines,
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

function normalizeForReadback(text: string): string {
  return normalizeExtractedPdfText(text).replace(/\s+/g, "");
}

async function extractPageTextViaPdftotext(
  pdfPath: string,
  pageNumber: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const res = await run(
      "pdftotext",
      ["-f", String(pageNumber), "-l", String(pageNumber), pdfPath, "-"],
      { signal, timeout: 30000 },
    );
    if (res.exitCode !== 0) return null;
    return res.stdout;
  } catch {
    return null;
  }
}

async function extractPageRangeViaPdftotext(
  pdfPath: string,
  firstPage: number,
  lastPage: number,
  signal?: AbortSignal,
): Promise<Map<number, string> | null> {
  try {
    const res = await run(
      "pdftotext",
      ["-f", String(firstPage), "-l", String(lastPage), pdfPath, "-"],
      { signal, timeout: 60000 },
    );
    if (res.exitCode !== 0) return null;
    const rawPages = res.stdout.endsWith("\f")
      ? res.stdout.slice(0, -1).split("\f")
      : res.stdout.split("\f");
    const expectedCount = lastPage - firstPage + 1;
    if (rawPages.length !== expectedCount) return null;
    const byPage = new Map<number, string>();
    for (let i = 0; i < expectedCount; i++) {
      byPage.set(firstPage + i, rawPages[i] ?? "");
    }
    return byPage;
  } catch {
    return null;
  }
}

function extractPageTextFromParsed(
  parser: PdfDocumentParser,
  rec: PageRecord | undefined,
): string {
  if (!rec) return "";
  const buf = decodePageContentBuffer(parser, rec.dict);
  const fontsDict = asDict(parser.resolve(dictGet(rec.resources, "Font")));
  const maps = new Map<string, Map<number, string>>();
  if (fontsDict) {
    for (const [fname, fval] of fontsDict.entries) {
      const fdict = asDict(parser.resolve(fval));
      const toUni = fdict ? parser.resolve(dictGet(fdict, "ToUnicode")) : null;
      if (
        toUni &&
        typeof toUni === "object" &&
        !Array.isArray(toUni) &&
        toUni.kind === "stream"
      ) {
        const cmap = parser.decodeStream(toUni).toString("latin1");
        const m = new Map<number, string>();
        for (const blk of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
          for (const pair of blk[1].matchAll(
            /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g,
          )) {
            const hex = pair[2];
            const raw = Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
            let decoded = "";
            for (let i = 0; i + 1 < raw.length; i += 2) {
              decoded += String.fromCharCode((raw[i] << 8) | raw[i + 1]);
            }
            m.set(Number.parseInt(pair[1], 16), decoded);
          }
        }
        maps.set(fname, m);
      }
    }
  }
  const content = buf.toString("latin1");
  let activeFont = "";
  let out = "";
  for (const match of content.matchAll(
    /\/([^\s/<>()[\]]+)\s+[0-9.]+\s+Tf|<([0-9a-fA-F]+)>\s*Tj|\(([^)]*)\)\s*Tj/g,
  )) {
    if (match[1]) {
      activeFont = match[1];
    } else if (match[2]) {
      const map = maps.get(activeFont);
      const raw = Buffer.from(match[2], "hex");
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const code = (raw[i] << 8) | raw[i + 1];
        out += map?.get(code) ?? "";
      }
    } else if (match[3]) {
      out += match[3];
    }
  }
  return out;
}

/**
 * Post-write readback gate verifying that every repaired page's embedded PDF text layer
 * matches the normalized proofread blocks + footnotes. Fails with PDF_OCR_LAYER_STALE on drift.
 */
export async function verifyPdfOcrLayerReadback(
  pdfPath: string,
  spec: PdfSpec,
  repairedPages: number[],
  options: { signal?: AbortSignal } = {},
): Promise<{ readbackTool: "pdftotext" | "internal-parser" }> {
  const resolved = path.resolve(pdfPath);
  const specByPage = new Map(spec.pages.map((p) => [p.page, p]));
  const minPage = repairedPages.length ? Math.min(...repairedPages) : 1;
  const maxPage = repairedPages.length ? Math.max(...repairedPages) : 1;
  const batchPoppler = repairedPages.length
    ? await extractPageRangeViaPdftotext(
        resolved,
        minPage,
        maxPage,
        options.signal,
      )
    : null;
  const probe =
    batchPoppler !== null
      ? (batchPoppler.get(repairedPages[0] ?? 1) ?? "")
      : await extractPageTextViaPdftotext(
          resolved,
          repairedPages[0] ?? 1,
          options.signal,
        );
  const usePoppler = probe !== null;
  let fallbackParser: PdfDocumentParser | undefined;
  let fallbackPagesByNum: Map<number, PageRecord> | undefined;
  if (!usePoppler && repairedPages.length) {
    const bytes = await readSourceFile(resolved);
    fallbackParser = new PdfDocumentParser(bytes);
    fallbackPagesByNum = new Map(
      collectPages(fallbackParser).map((p) => [p.page, p]),
    );
  }

  for (const pageNum of repairedPages) {
    checkAbort(options.signal);
    const sp = specByPage.get(pageNum);
    if (!sp) continue;
    const expected = normalizeForReadback(
      collectPageTranscribedLines(sp).join(""),
    );
    const actualRaw = usePoppler
      ? batchPoppler !== null
        ? (batchPoppler.get(pageNum) ?? "")
        : ((pageNum === (repairedPages[0] ?? 1)
            ? probe
            : await extractPageTextViaPdftotext(
                resolved,
                pageNum,
                options.signal,
              )) ?? "")
      : extractPageTextFromParsed(
          fallbackParser!,
          fallbackPagesByNum?.get(pageNum),
        );
    const actual = normalizeForReadback(actualRaw);

    const mismatch =
      sp.classification === "hybrid"
        ? expected.length > 0 && !actual.includes(expected)
        : actual !== expected;
    if (mismatch) {
      fail(
        "PDF_OCR_LAYER_STALE",
        `Repaired PDF text layer on page ${pageNum} diverged from proofread blocks (expected "${expected.slice(0, 80)}", read back "${actual.slice(0, 80)}")`,
        { page: pageNum, expected, actual },
      );
    }
  }
  return { readbackTool: usePoppler ? "pdftotext" : "internal-parser" };
}

/**
 * Repair a scanned or hybrid PDF's invisible OCR text layer and /Outlines bookmarks
 * via a true PDF incremental update driven exclusively by verified proofread blocks
 * + deterministic line geometry.
 */
export async function repairScannedPdf(
  pdfFile: string,
  specFileOrObject: string | PdfSpec,
  outputPdfFile: string,
  options: {
    verification?: string | PdfVerificationFile;
    renderManifest?: string | PdfRenderManifest;
    backup?: string;
    reports?: string;
    signal?: AbortSignal;
  } = {},
): Promise<PdfRepairReport> {
  checkAbort(options.signal);
  if (!isPdfPath(pdfFile)) fail("UNSUPPORTED_FORMAT", "Choose a .pdf source");
  const resolvedSource = path.resolve(pdfFile);
  const resolvedOutput = path.resolve(outputPdfFile);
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
    typeof specFileOrObject === "string"
      ? await readJson<unknown>(path.resolve(specFileOrObject))
      : specFileOrObject;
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
      resolveOptionalVerification(options.verification),
      resolveOptionalRenderManifest(
        options.renderManifest,
        spec.renderManifestPath,
      ),
    ]);

  assertPdfSpecVerified(spec, { verification, renderManifest });

  const parser = new PdfDocumentParser(sourceBytes);
  const pageRecords = collectPages(parser);
  const pageRecByNum = new Map(pageRecords.map((r) => [r.page, r]));

  // Snapshot all source image XObject digests to prove bit-identical preservation.
  const sourceImageHashes = new Map<string, string>();
  for (const rec of pageRecords) {
    for (const img of collectPageImageStreams(parser, rec)) {
      sourceImageHashes.set(
        `${rec.page}:${img.inventory.name}`,
        img.inventory.streamSha256,
      );
    }
  }

  let nextObjNum = parser.maxObjNum + 1;
  const allocObj = () => nextObjNum++;
  const updatedObjects = new Map<number, { gen: number; body: Buffer }>();

  const targetSpecPages = spec.pages.filter(
    (p) =>
      pageRequiresOcrVerification(p) ||
      p.classification === "scanned" ||
      p.ocrTrust === "unverified-embedded",
  );

  // Plan geometry + placements using ONLY verified proofread blocks + deterministic geometry.
  const plannedPages: {
    sp: PdfSpecPage;
    rec: PageRecord;
    placements: PlacedOcrLine[];
    alignment: PdfRepairPageAlignment;
  }[] = [];

  for (const sp of targetSpecPages) {
    checkAbort(options.signal);
    const rec = pageRecByNum.get(sp.page);
    if (!rec || rec.objNum <= 0) continue;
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
    plannedPages.push({ sp, rec, placements, alignment });
  }

  // Assign sequential 16-bit CIDs across every unique Unicode character in repaired pages.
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

  let strippedOcrArtifacts = 0;
  const pagesRepaired: number[] = [];
  const pageAlignments: PdfRepairPageAlignment[] = [];

  for (const { sp, rec, placements, alignment } of plannedPages) {
    pagesRepaired.push(sp.page);
    pageAlignments.push(alignment);

    const origContentBuf = decodePageContentBuffer(parser, rec.dict);
    const { cleaned, strippedBlocks } =
      stripInvisibleOcrFromContentStream(origContentBuf);
    strippedOcrArtifacts += strippedBlocks;

    const existingFonts = asDict(
      parser.resolve(dictGet(rec.resources, "Font")),
    );
    let fontResName = "QBF0";
    let suffix = 0;
    while (existingFonts?.entries.has(fontResName)) {
      suffix++;
      fontResName = `QBF${suffix}`;
    }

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

    // Preserve original content stream untouched when no invisible OCR had to be stripped.
    let contentsVal: PdfVal;
    const origContentsEntry = dictGet(rec.dict, "Contents");
    if (strippedBlocks === 0 && origContentsEntry) {
      const origRef = asRef(origContentsEntry);
      const origArr = asArr(parser.resolve(origContentsEntry));
      if (origRef) {
        contentsVal = [origRef, { kind: "ref", num: ocrStreamObjNum, gen: 0 }];
      } else if (origArr) {
        contentsVal = [
          ...origArr,
          { kind: "ref", num: ocrStreamObjNum, gen: 0 },
        ];
      } else {
        const preservedObjNum = allocObj();
        updatedObjects.set(preservedObjNum, {
          gen: 0,
          body: buildFlateStreamObject("", origContentBuf),
        });
        contentsVal = [
          { kind: "ref", num: preservedObjNum, gen: 0 },
          { kind: "ref", num: ocrStreamObjNum, gen: 0 },
        ];
      }
    } else {
      const cleanStreamObjNum = allocObj();
      updatedObjects.set(cleanStreamObjNum, {
        gen: 0,
        body: buildFlateStreamObject("", cleaned),
      });
      contentsVal = [
        { kind: "ref", num: cleanStreamObjNum, gen: 0 },
        { kind: "ref", num: ocrStreamObjNum, gen: 0 },
      ];
    }

    // Clone page dict preserving all non-OCR keys and stripping /ReaddleObject artifacts.
    const nextPageEntries = new Map<string, PdfVal>(rec.dict.entries);
    nextPageEntries.set("Contents", contentsVal);

    const pieceInfo = asDict(parser.resolve(dictGet(rec.dict, "PieceInfo")));
    if (pieceInfo) {
      const filteredPiece = new Map<string, PdfVal>();
      for (const [k, v] of pieceInfo.entries) {
        if (k.includes("Readdle")) {
          strippedOcrArtifacts++;
        } else {
          filteredPiece.set(k, v);
        }
      }
      if (filteredPiece.size > 0) {
        nextPageEntries.set("PieceInfo", {
          kind: "dict",
          entries: filteredPiece,
        });
      } else {
        nextPageEntries.delete("PieceInfo");
      }
    }

    const annots = asArr(parser.resolve(dictGet(rec.dict, "Annots")));
    if (annots) {
      const keptAnnots: PdfVal[] = [];
      let droppedAnnots = 0;
      for (const aVal of annots) {
        const aDict = asDict(parser.resolve(aVal));
        const hasReaddle =
          aDict && [...aDict.entries.keys()].some((k) => k.includes("Readdle"));
        if (hasReaddle) {
          droppedAnnots++;
          strippedOcrArtifacts++;
        } else {
          keptAnnots.push(aVal);
        }
      }
      if (droppedAnnots > 0) {
        if (keptAnnots.length > 0) nextPageEntries.set("Annots", keptAnnots);
        else nextPageEntries.delete("Annots");
      }
    }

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
  }

  // Write /Outlines bookmarks incrementally if spec supplies an outline tree.
  let outlineEntries = 0;
  const outlineBuilt = buildOutlineObjects(
    spec.outline,
    pageRecords,
    allocObj,
    updatedObjects,
  );
  if (outlineBuilt) {
    outlineEntries = outlineBuilt.count;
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
  }

  const { bytes: repairedBytes, xrefFormat } = appendIncrementalPdfUpdate({
    sourceBytes,
    sourceSha256,
    parser,
    updatedObjects,
    nextObjNum,
  });

  if (!repairedBytes.subarray(0, sourceBytes.length).equals(sourceBytes)) {
    fail(
      "PDF_INCREMENTAL_PREFIX_BROKEN",
      "Incremental update failed to preserve original source PDF prefix bytes",
    );
  }

  // Verify every embedded image XObject stream remains bit-identical after update.
  const verifyParser = new PdfDocumentParser(repairedBytes);
  const verifyPages = collectPages(verifyParser);
  const repairedImageHashes = new Map<string, string>();
  for (const rec of verifyPages) {
    for (const img of collectPageImageStreams(verifyParser, rec)) {
      repairedImageHashes.set(
        `${rec.page}:${img.inventory.name}`,
        img.inventory.streamSha256,
      );
    }
  }
  for (const [key, expectedSha] of sourceImageHashes) {
    if (repairedImageHashes.get(key) !== expectedSha) {
      fail(
        "PDF_IMAGE_STREAM_MUTATED",
        `Image stream ${key} changed or went missing during incremental PDF repair`,
      );
    }
  }

  const reports = path.resolve(options.reports ?? `${resolvedOutput}.reports`);
  await fs.mkdir(reports, { recursive: true });
  await fs.mkdir(path.dirname(resolvedOutput), { recursive: true });
  const candidate = `${resolvedOutput}.${randomUUID()}.candidate.pdf`;

  let backupRecord: { path: string; sha256: string } | undefined;
  if (options.backup) {
    const resolvedBackup = path.resolve(options.backup);
    if (await exists(resolvedBackup)) {
      fail(
        "OUTPUT_EXISTS",
        `Refusing to overwrite existing backup: ${resolvedBackup}`,
      );
    }
    await fs.mkdir(path.dirname(resolvedBackup), { recursive: true });
    await fs.writeFile(resolvedBackup, sourceBytes, { flag: "wx" });
    backupRecord = { path: resolvedBackup, sha256: sourceSha256 };
  }

  try {
    await fs.writeFile(candidate, repairedBytes, { flag: "wx" });

    // P0-1 readback gate: normalized readback text MUST match verified proofread blocks.
    const { readbackTool } = await verifyPdfOcrLayerReadback(
      candidate,
      spec,
      pagesRepaired,
      { signal: options.signal },
    );

    checkAbort(options.signal);
    await fs.link(candidate, resolvedOutput);

    if ((await sha256File(resolvedSource)) !== sourceSha256) {
      fail("SOURCE_CHANGED", "Source PDF changed during OCR repair");
    }

    const pagesRequiringVerification = spec.pages
      .filter((p) => pageRequiresOcrVerification(p))
      .map((p) => p.page);
    const report: PdfRepairReport = {
      schemaVersion: PDF_SPEC_SCHEMA_VERSION,
      operation: "pdf-repair-ocr",
      status: "pass",
      source: { path: resolvedSource, sha256: sourceSha256 },
      output: { path: resolvedOutput, sha256: sha256(repairedBytes) },
      ...(backupRecord ? { backup: backupRecord } : {}),
      incrementalUpdate: true,
      xrefFormat,
      pagesRepaired,
      pageAlignments,
      strippedOcrArtifacts,
      outlineEntries,
      ocrLayerVerified: true,
      readbackTool,
      preservedImageStreams: {
        count: sourceImageHashes.size,
        verifiedBitIdentical: true,
      },
      verification: {
        pagesRequiringVerification,
        ...(verification
          ? {
              verifierId: verification.verifierId,
              verifiedAt: verification.verifiedAt,
            }
          : {}),
        ...(verificationFileSha256 ? { verificationFileSha256 } : {}),
      },
      reports,
    };
    await json(path.join(reports, "pdf-repair.json"), report);
    return report;
  } finally {
    await fs.rm(candidate, { force: true });
  }
}
