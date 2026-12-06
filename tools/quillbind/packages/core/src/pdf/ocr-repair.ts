import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { checkAbort, fail } from "../errors.js";
import { readSourceFile } from "../files.js";
import { sha256File } from "../hash.js";
import { json } from "../json.js";
import {
  pageRequiresOcrVerification,
  type PdfRenderManifest,
  type PdfRepairPageAlignment,
  type PdfRepairReport,
  type PdfSpec,
  type PdfSpecPage,
  type PdfVerificationFile,
} from "../pdf-model.js";
import { run } from "../process.js";
import { appendIncrementalPdfUpdate } from "./incremental-writer.js";
import {
  collectPages,
  decodePageContentBuffer,
  type PageRecord,
} from "./inspect.js";
import {
  applyOcrToPlannedPage,
  applyOutlineToCatalog,
  buildPdfRepairReport,
  collectImageStreamHashes,
  embedGlyphLessFontForPages,
  loadRepairInputs,
  planTargetPagesOcr,
  verifyIncrementalPreservation,
  writeOptionalBackup,
} from "./ocr-repair-helpers.js";
import { PdfDocumentParser, normalizeExtractedPdfText } from "./parser.js";
import { collectPageTranscribedLines } from "./spec-verify.js";
import { asDict, dictGet } from "./tokenizer.js";

const TF_OP_RE = /\/([^\s/<>()[\]]+)\s+[0-9.]+\s+Tf/y;
const HEX_TJ_OP_RE = /<([0-9a-fA-F]+)>\s*Tj/y;
const TJ_SUFFIX_RE = /\s*Tj/y;

function normalizeForReadback(text: string): string {
  return normalizeExtractedPdfText(text).replace(/\s+/g, "");
}

function decodeUtf16BeHex(hex: string): string {
  const raw = Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
  let decoded = "";
  for (let i = 0; i + 1 < raw.length; i += 2) {
    decoded += String.fromCodePoint((raw[i] << 8) | raw[i + 1]);
  }
  return decoded;
}

function parseToUnicodeCMap(cmap: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const blk of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of blk[1].matchAll(
      /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g,
    )) {
      map.set(Number.parseInt(pair[1], 16), decodeUtf16BeHex(pair[2]));
    }
  }
  return map;
}

function extractFontToUnicodeMaps(
  parser: PdfDocumentParser,
  rec: PageRecord,
): Map<string, Map<number, string>> {
  const fontsDict = asDict(parser.resolve(dictGet(rec.resources, "Font")));
  const maps = new Map<string, Map<number, string>>();
  if (!fontsDict) return maps;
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
      maps.set(fname, parseToUnicodeCMap(cmap));
    }
  }
  return maps;
}

function decodeHexTextWithMap(
  hex: string,
  map: Map<number, string> | undefined,
): string {
  const raw = Buffer.from(hex, "hex");
  let out = "";
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const code = (raw[i] << 8) | raw[i + 1];
    out += map?.get(code) ?? "";
  }
  return out;
}

function tryMatchFontOp(
  content: string,
  pos: number,
): { kind: "font"; font: string; nextPos: number } | null {
  TF_OP_RE.lastIndex = pos;
  const m = TF_OP_RE.exec(content);
  return m ? { kind: "font", font: m[1], nextPos: TF_OP_RE.lastIndex } : null;
}

function tryMatchHexTjOp(
  content: string,
  pos: number,
): { kind: "hex"; hex: string; nextPos: number } | null {
  HEX_TJ_OP_RE.lastIndex = pos;
  const m = HEX_TJ_OP_RE.exec(content);
  return m ? { kind: "hex", hex: m[1], nextPos: HEX_TJ_OP_RE.lastIndex } : null;
}

function tryMatchParenTjOp(
  content: string,
  pos: number,
  state: { failedCloseParenIdx: number },
): { kind: "literal"; text: string; nextPos: number } | null {
  const closeIdx = content.indexOf(")", pos + 1);
  if (closeIdx < 0) {
    state.failedCloseParenIdx = content.length;
    return null;
  }
  TJ_SUFFIX_RE.lastIndex = closeIdx + 1;
  if (!TJ_SUFFIX_RE.exec(content)) {
    state.failedCloseParenIdx = closeIdx;
    return null;
  }
  return {
    kind: "literal",
    text: content.slice(pos + 1, closeIdx),
    nextPos: TJ_SUFFIX_RE.lastIndex,
  };
}

function matchContentOpAt(
  content: string,
  pos: number,
  state: { failedCloseParenIdx: number },
) {
  const ch = content[pos];
  if (ch === "/") return tryMatchFontOp(content, pos);
  if (ch === "<") return tryMatchHexTjOp(content, pos);
  if (ch === "(" && pos >= state.failedCloseParenIdx) {
    return tryMatchParenTjOp(content, pos, state);
  }
  return null;
}

function extractTextFromContentOps(
  content: string,
  maps: Map<string, Map<number, string>>,
): string {
  let activeFont = "";
  let out = "";
  const state = { failedCloseParenIdx: -1 };
  let pos = 0;
  while (pos < content.length) {
    const hit = matchContentOpAt(content, pos, state);
    if (!hit) {
      pos++;
      continue;
    }
    if (hit.kind === "font") {
      activeFont = hit.font;
    } else if (hit.kind === "hex") {
      out += decodeHexTextWithMap(hit.hex, maps.get(activeFont));
    } else {
      out += hit.text;
    }
    pos = hit.nextPos;
  }
  return out;
}

function extractPageTextFromParsed(
  parser: PdfDocumentParser,
  rec: PageRecord | undefined,
): string {
  if (!rec) return "";
  const buf = decodePageContentBuffer(parser, rec.dict);
  const maps = extractFontToUnicodeMaps(parser, rec);
  return extractTextFromContentOps(buf.toString("latin1"), maps);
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

interface ReadbackContext {
  resolved: string;
  firstPage: number;
  batchPoppler: Map<number, string> | null;
  probe: string | null;
  usePoppler: boolean;
  fallbackParser?: PdfDocumentParser;
  fallbackPagesByNum?: Map<number, PageRecord>;
}

async function prepareReadbackContext(
  resolved: string,
  repairedPages: number[],
  signal?: AbortSignal,
): Promise<ReadbackContext> {
  const firstPage = repairedPages[0] ?? 1;
  let batchPoppler: Map<number, string> | null = null;
  if (repairedPages.length > 0) {
    batchPoppler = await extractPageRangeViaPdftotext(
      resolved,
      Math.min(...repairedPages),
      Math.max(...repairedPages),
      signal,
    );
  }
  const probe =
    batchPoppler !== null
      ? (batchPoppler.get(firstPage) ?? "")
      : await extractPageTextViaPdftotext(resolved, firstPage, signal);
  const usePoppler = probe !== null;
  if (usePoppler || repairedPages.length === 0) {
    return { resolved, firstPage, batchPoppler, probe, usePoppler };
  }
  const bytes = await readSourceFile(resolved);
  const fallbackParser = new PdfDocumentParser(bytes);
  const fallbackPagesByNum = new Map(
    collectPages(fallbackParser).map((p) => [p.page, p]),
  );
  return {
    resolved,
    firstPage,
    batchPoppler,
    probe,
    usePoppler,
    fallbackParser,
    fallbackPagesByNum,
  };
}

async function readActualPageText(
  ctx: ReadbackContext,
  pageNum: number,
  signal?: AbortSignal,
): Promise<string> {
  if (!ctx.usePoppler) {
    return extractPageTextFromParsed(
      ctx.fallbackParser!,
      ctx.fallbackPagesByNum?.get(pageNum),
    );
  }
  if (ctx.batchPoppler !== null) {
    return ctx.batchPoppler.get(pageNum) ?? "";
  }
  if (pageNum === ctx.firstPage) {
    return ctx.probe ?? "";
  }
  return (
    (await extractPageTextViaPdftotext(ctx.resolved, pageNum, signal)) ?? ""
  );
}

async function verifySinglePageReadback(
  pageNum: number,
  specByPage: Map<number, PdfSpecPage>,
  ctx: ReadbackContext,
  signal?: AbortSignal,
): Promise<void> {
  checkAbort(signal);
  const sp = specByPage.get(pageNum);
  if (!sp) return;
  const expected = normalizeForReadback(
    collectPageTranscribedLines(sp).join(""),
  );
  const actual = normalizeForReadback(
    await readActualPageText(ctx, pageNum, signal),
  );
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
  const ctx = await prepareReadbackContext(
    resolved,
    repairedPages,
    options.signal,
  );

  await repairedPages.reduce<Promise<void>>(async (prev, pageNum) => {
    await prev;
    await verifySinglePageReadback(pageNum, specByPage, ctx, options.signal);
  }, Promise.resolve());

  return { readbackTool: ctx.usePoppler ? "pdftotext" : "internal-parser" };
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
  const {
    resolvedSource,
    resolvedOutput,
    sourceBytes,
    sourceSha256,
    spec,
    verification,
    verificationFileSha256,
  } = await loadRepairInputs({
    pdfFile,
    specFileOrObject,
    outputPdfFile,
    verification: options.verification,
    renderManifest: options.renderManifest,
  });

  const parser = new PdfDocumentParser(sourceBytes);
  const pageRecords = collectPages(parser);
  const pageRecByNum = new Map(pageRecords.map((r) => [r.page, r]));

  // Snapshot all source image XObject digests to prove bit-identical preservation.
  const sourceImageHashes = collectImageStreamHashes(parser, pageRecords);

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
  const plannedPages = await planTargetPagesOcr(
    targetSpecPages,
    pageRecByNum,
    options.signal,
  );

  const { encodeTextHex, type0FontObjNum } = embedGlyphLessFontForPages(
    plannedPages,
    allocObj,
    updatedObjects,
  );

  let strippedOcrArtifacts = 0;
  const pagesRepaired: number[] = [];
  const pageAlignments: PdfRepairPageAlignment[] = [];

  for (const planned of plannedPages) {
    pagesRepaired.push(planned.sp.page);
    pageAlignments.push(planned.alignment);
    strippedOcrArtifacts += applyOcrToPlannedPage({
      planned,
      parser,
      encodeTextHex,
      type0FontObjNum,
      allocObj,
      updatedObjects,
    });
  }

  // Write /Outlines bookmarks incrementally if spec supplies an outline tree.
  const outlineEntries = applyOutlineToCatalog({
    outline: spec.outline,
    pageRecords,
    parser,
    allocObj,
    updatedObjects,
  });

  const { bytes: repairedBytes, xrefFormat } = appendIncrementalPdfUpdate({
    sourceBytes,
    sourceSha256,
    parser,
    updatedObjects,
    nextObjNum,
  });

  verifyIncrementalPreservation(sourceBytes, repairedBytes, sourceImageHashes);

  const reports = path.resolve(options.reports ?? `${resolvedOutput}.reports`);
  await fs.mkdir(reports, { recursive: true });
  await fs.mkdir(path.dirname(resolvedOutput), { recursive: true });
  const candidate = `${resolvedOutput}.${randomUUID()}.candidate.pdf`;
  const backupRecord = await writeOptionalBackup(
    options.backup,
    sourceBytes,
    sourceSha256,
  );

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

    const report = buildPdfRepairReport({
      resolvedSource,
      sourceSha256,
      resolvedOutput,
      repairedBytes,
      backupRecord,
      xrefFormat,
      pagesRepaired,
      pageAlignments,
      strippedOcrArtifacts,
      outlineEntries,
      readbackTool,
      preservedImageCount: sourceImageHashes.size,
      spec,
      verification,
      verificationFileSha256,
      reports,
    });
    await json(path.join(reports, "pdf-repair.json"), report);
    return report;
  } finally {
    await fs.rm(candidate, { force: true });
  }
}
