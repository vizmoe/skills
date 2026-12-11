import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { checkAbort, fail } from "../errors.js";
import { exists } from "../files.js";
import { sha256 } from "../hash.js";
import { json } from "../json.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pageRequiresOcrVerification,
  type OcrTrust,
  type PdfClassification,
  type PdfImageInventoryItem,
  type PdfPreviewFormat,
  type PdfRenderManifest,
  type PdfRenderTile,
  type PdfRenderedPage,
  type PdfShardRange,
  type PdfTileMode,
  type PdfVisualComplexity,
} from "../pdf-model.js";
import type { PdfDocumentParser } from "./parser.js";
import {
  boundRenderJobs,
  classifyPageVisualComplexity,
  detectLineGeometryFromImage,
  resolveEffectiveTileMode,
  runWithConcurrency,
  splitContiguousPageBatches,
  type PageProjectionStats,
} from "./render-complexity.js";
import {
  renderPopplerBatch,
  tryReuseRenderManifest,
} from "./render-manifest.js";
import type { PdfStream } from "./tokenizer.js";

export {
  detectLineGeometryFromImage,
  type PageProjectionStats,
} from "./render-complexity.js";

export interface ExtractedPageImage {
  inventory: PdfImageInventoryItem;
  stream: PdfStream;
}

function scaledImageTokens(w: number, h: number): number {
  const scale = Math.min(1, 2048 / Math.max(w, h, 1));
  const sw = Math.max(1, Math.round(w * scale));
  const sh = Math.max(1, Math.round(h * scale));
  return Math.max(85, Math.ceil((sw * sh) / 784));
}

/** Estimate vision-model image token cost for a rendered page (and optional tiles). */
export function estimatePageImageTokens(
  widthPx: number,
  heightPx: number,
  tileCount = 0,
  complexityTier?: PdfVisualComplexity,
): number {
  const base = scaledImageTokens(widthPx, heightPx);
  if (tileCount <= 0) {
    return complexityTier === "dense" ? Math.round(base * 1.45) : base;
  }
  const tileHeightDivisor =
    complexityTier === "standard" && tileCount <= 2 ? 2.0 : 3.5;
  const tileEst = Math.round(
    scaledImageTokens(
      widthPx,
      Math.max(200, Math.round(heightPx / tileHeightDivisor)),
    ),
  );
  return base + tileCount * tileEst;
}

function estimateActualRenderedTokens(
  widthPx: number,
  heightPx: number,
  tiles: readonly PdfRenderTile[] | undefined,
  complexityTier?: PdfVisualComplexity,
): number {
  const base = scaledImageTokens(widthPx, heightPx);
  if (!tiles || tiles.length === 0) {
    return complexityTier === "dense" ? Math.round(base * 1.45) : base;
  }
  const tileTokens = tiles.reduce(
    (sum, t) => sum + scaledImageTokens(t.width, t.height),
    0,
  );
  return base + tileTokens;
}

function inferDefaultTileCount(
  effectiveTileMode: PdfTileMode,
  complexityTier: PdfVisualComplexity | undefined,
): number {
  if (effectiveTileMode === "none") return 0;
  return effectiveTileMode === "full" || complexityTier === "dense" ? 5 : 2;
}

function resolveShardMaxPages(
  hasUnverified: boolean,
  hasDense: boolean,
): number {
  if (!hasUnverified) return 25;
  return hasDense ? 6 : 12;
}

export function planPdfShards(
  pages: {
    page: number;
    widthPt: number;
    heightPt: number;
    classification: PdfClassification;
    ocrTrust: OcrTrust;
    estimatedImageTokens?: number;
    complexityTier?: PdfVisualComplexity;
    tileCount?: number;
  }[],
  options: {
    shardSize?: number;
    tokenBudget?: number;
    dpi?: number;
    tiled?: boolean;
    tileMode?: PdfTileMode;
  } = {},
): PdfShardRange[] {
  if (!pages.length) return [];
  const sorted = [...pages].sort((a, b) => a.page - b.page);
  const dpi = options.dpi ?? 300;
  const effectiveTileMode = resolveEffectiveTileMode({
    tiles: options.tiled,
    tileMode: options.tileMode,
  });

  const pageTokens = (p: (typeof sorted)[number]): number => {
    if (p.estimatedImageTokens !== undefined) return p.estimatedImageTokens;
    if (!pageRequiresOcrVerification(p)) return 100;
    const widthPx = Math.max(1, Math.round((p.widthPt / 72) * dpi));
    const heightPx = Math.max(1, Math.round((p.heightPt / 72) * dpi));
    const inferredTiles =
      p.tileCount ?? inferDefaultTileCount(effectiveTileMode, p.complexityTier);
    return estimatePageImageTokens(
      widthPx,
      heightPx,
      inferredTiles,
      p.complexityTier,
    );
  };

  if (options.shardSize !== undefined) {
    const size = Math.max(1, Math.trunc(options.shardSize));
    const shards: PdfShardRange[] = [];
    for (let i = 0; i < sorted.length; i += size) {
      const slice = sorted.slice(i, i + size);
      shards.push({
        id: `shard-${String(shards.length + 1).padStart(2, "0")}`,
        pageStart: slice[0].page,
        pageEnd: slice.at(-1)!.page,
        estimatedImageTokens: slice.reduce((acc, p) => acc + pageTokens(p), 0),
      });
    }
    return shards;
  }

  const budget = Math.max(500, Math.trunc(options.tokenBudget ?? 16000));
  const shards: PdfShardRange[] = [];
  let bucket: (typeof sorted)[number][] = [];
  let bucketTokens = 0;

  const flush = () => {
    if (!bucket.length) return;
    shards.push({
      id: `shard-${String(shards.length + 1).padStart(2, "0")}`,
      pageStart: bucket[0].page,
      pageEnd: bucket.at(-1)!.page,
      estimatedImageTokens: bucketTokens,
    });
    bucket = [];
    bucketTokens = 0;
  };

  for (const p of sorted) {
    const cost = pageTokens(p);
    const hasUnverified =
      bucket.some(pageRequiresOcrVerification) ||
      pageRequiresOcrVerification(p);
    const hasDense =
      bucket.some((x) => x.complexityTier === "dense") ||
      p.complexityTier === "dense";
    const maxPages = resolveShardMaxPages(hasUnverified, hasDense);
    if (
      bucket.length > 0 &&
      (bucketTokens + cost > budget || bucket.length >= maxPages)
    ) {
      flush();
    }
    bucket.push(p);
    bucketTokens += cost;
  }
  flush();
  return shards;
}

function resolveColorSpaceChannels(colorSpace: string): 1 | 3 | 4 {
  if (colorSpace === "DeviceGray") return 1;
  if (colorSpace === "DeviceCMYK") return 4;
  return 3;
}

export async function extractEmbeddedFigureToFile(
  doc: PdfDocumentParser,
  img: ExtractedPageImage,
  assetsDir: string,
): Promise<{
  filePath: string;
  sourceSha256: string;
  outputSha256: string;
} | null> {
  if (img.inventory.width < 32 || img.inventory.height < 32) return null;
  await fs.mkdir(assetsDir, { recursive: true });
  const filter = img.inventory.filter;
  if (filter === "DCTDecode") {
    const outPath = path.join(assetsDir, `${img.inventory.id}.jpg`);
    await fs.writeFile(outPath, img.stream.rawData);
    return {
      filePath: outPath,
      sourceSha256: img.inventory.streamSha256,
      outputSha256: sha256(img.stream.rawData),
    };
  }
  if (
    (filter === "FlateDecode" || filter === "Raw") &&
    img.inventory.bitsPerComponent === 8
  ) {
    const channels = resolveColorSpaceChannels(img.inventory.colorSpace);
    const raw =
      filter === "FlateDecode"
        ? doc.decodeStream(img.stream)
        : img.stream.rawData;
    const expected = img.inventory.width * img.inventory.height * channels;
    if (raw.length >= expected) {
      const pngBytes = await sharp(raw.subarray(0, expected), {
        raw: {
          width: img.inventory.width,
          height: img.inventory.height,
          channels,
        },
      })
        .png()
        .toBuffer();
      const outPath = path.join(assetsDir, `${img.inventory.id}.png`);
      await fs.writeFile(outPath, pngBytes);
      return {
        filePath: outPath,
        sourceSha256: img.inventory.streamSha256,
        outputSha256: sha256(pngBytes),
      };
    }
  }
  return null;
}

async function generateReadingPreview(
  bytes: Buffer,
  pageNumber: number,
  previewDir: string,
  previewFormat: PdfPreviewFormat,
): Promise<
  | {
      previewPath: string;
      previewSha256: string;
      previewFormat: PdfPreviewFormat;
    }
  | undefined
> {
  if (previewFormat === "png") return undefined;
  await fs.mkdir(previewDir, { recursive: true });
  const ext = previewFormat === "jpeg" ? ".jpg" : ".webp";
  const previewPath = path.join(
    previewDir,
    `p${String(pageNumber).padStart(4, "0")}${ext}`,
  );
  const pipeline = sharp(bytes).resize({
    width: 2048,
    height: 2048,
    fit: "inside",
    withoutEnlargement: true,
  });
  const encoded =
    previewFormat === "jpeg"
      ? await pipeline.jpeg({ quality: 85, mozjpeg: true }).toBuffer()
      : await pipeline.webp({ quality: 82 }).toBuffer();
  await fs.writeFile(previewPath, encoded);
  return {
    previewPath,
    previewSha256: sha256(encoded),
    previewFormat,
  };
}

async function encodeTileBuffer(
  bytes: Buffer,
  crop: { left: number; top: number; width: number; height: number },
  format: PdfPreviewFormat,
): Promise<{ ext: string; buffer: Buffer }> {
  const extracted = sharp(bytes).extract(crop);
  if (format === "webp") {
    return {
      ext: ".webp",
      buffer: await extracted.webp({ quality: 82 }).toBuffer(),
    };
  }
  if (format === "jpeg") {
    return {
      ext: ".jpg",
      buffer: await extracted.jpeg({ quality: 85, mozjpeg: true }).toBuffer(),
    };
  }
  return {
    ext: ".png",
    buffer: await extracted.png({ compressionLevel: 9 }).toBuffer(),
  };
}

/**
 * Slice a rendered page PNG into adaptive or full overlapping bands.
 * Redundant header/footer tiles are pruned: standard adaptive pages emit 2 overlapping bands;
 * dense adaptive pages and full mode emit overlapping bands plus footnote-zone.
 */
export async function sliceRenderedPageTiles(
  pageNumber: number,
  pngPath: string,
  tilesDir: string,
  options: {
    tileMode?: PdfTileMode;
    complexityTier?: PdfVisualComplexity;
    previewFormat?: PdfPreviewFormat;
    pngBytes?: Buffer;
  } = {},
): Promise<{
  widthPx: number;
  heightPx: number;
  tiles: PdfRenderTile[];
}> {
  const bytes = options.pngBytes ?? (await fs.readFile(pngPath));
  const meta = await sharp(bytes).metadata();
  if (!meta.width || !meta.height) {
    fail("IMAGE_INVALID", `Cannot read rendered page dimensions: ${pngPath}`);
  }
  const widthPx = meta.width;
  const heightPx = meta.height;
  const tileMode = options.tileMode ?? "adaptive";
  if (tileMode === "none") {
    return { widthPx, heightPx, tiles: [] };
  }

  const complexityTier = options.complexityTier ?? "standard";
  const isDenseOrFull = tileMode === "full" || complexityTier === "dense";
  await fs.mkdir(tilesDir, { recursive: true });
  const prefix = `p${String(pageNumber).padStart(4, "0")}`;

  const specs: {
    id: string;
    kind: PdfRenderTile["kind"];
    x: number;
    y: number;
    width: number;
    height: number;
  }[] = [];

  const maxBands = tileMode === "full" ? 6 : 5;
  const bandCount = isDenseOrFull
    ? Math.min(maxBands, Math.max(3, Math.ceil(heightPx / 1100)))
    : 2;
  const overlapRatio = isDenseOrFull ? 0.15 : 0.1;
  const baseStep = Math.ceil(heightPx / bandCount);
  const overlap = Math.round(baseStep * overlapRatio);
  for (let i = 0; i < bandCount; i++) {
    const top = Math.max(0, i * baseStep - (i > 0 ? overlap : 0));
    const bottom = Math.min(
      heightPx,
      (i + 1) * baseStep + (i + 1 < bandCount ? overlap : 0),
    );
    const h = Math.max(1, bottom - top);
    specs.push({
      id: `${prefix}-band-${String(i + 1).padStart(2, "0")}`,
      kind: "band",
      x: 0,
      y: top,
      width: widthPx,
      height: h,
    });
  }

  if (isDenseOrFull) {
    const footnoteH = Math.max(
      1,
      Math.min(heightPx, Math.round(heightPx * 0.28)),
    );
    specs.push({
      id: `${prefix}-footnote-zone`,
      kind: "footnote-zone",
      x: 0,
      y: Math.max(0, heightPx - footnoteH),
      width: widthPx,
      height: footnoteH,
    });
  }

  const tileFormat: PdfPreviewFormat = options.previewFormat ?? "png";
  const tiles = await Promise.all(
    specs.map(async (s): Promise<PdfRenderTile> => {
      const encoded = await encodeTileBuffer(
        bytes,
        { left: s.x, top: s.y, width: s.width, height: s.height },
        tileFormat,
      );
      const outPath = path.join(tilesDir, `${s.id}${encoded.ext}`);
      await fs.writeFile(outPath, encoded.buffer);
      return {
        id: s.id,
        kind: s.kind,
        path: outPath,
        sha256: sha256(encoded.buffer),
        x: s.x,
        y: s.y,
        width: s.width,
        height: s.height,
        normalizedBox: {
          x: Math.round((s.x / widthPx) * 10000) / 10000,
          y: Math.round((s.y / heightPx) * 10000) / 10000,
          width: Math.round((s.width / widthPx) * 10000) / 10000,
          height: Math.round((s.height / heightPx) * 10000) / 10000,
        },
      };
    }),
  );

  return { widthPx, heightPx, tiles };
}

export interface RenderPdfPopplerOptions {
  dpi: number;
  tiles: boolean;
  signal?: AbortSignal;
  forceRender?: boolean;
  tileMode?: PdfTileMode;
  previewFormat?: PdfPreviewFormat;
  jobs?: number;
  pageDimensionsByPage?: ReadonlyMap<
    number,
    { widthPt: number; heightPt: number }
  >;
}

async function processRenderedPage(
  page: number,
  ctx: {
    renderDir: string;
    tilesDir: string;
    previewsDir: string;
    dpi: number;
    isTiled: boolean;
    effectiveTileMode: PdfTileMode;
    resolvedPreviewFormat: PdfPreviewFormat;
    pageDimensionsByPage?: ReadonlyMap<
      number,
      { widthPt: number; heightPt: number }
    >;
    projectionByPage: Map<number, PageProjectionStats>;
    signal?: AbortSignal;
  },
): Promise<PdfRenderedPage> {
  checkAbort(ctx.signal);
  const outFile = path.join(
    ctx.renderDir,
    `p${String(page).padStart(4, "0")}.png`,
  );
  const pngBytes = await fs.readFile(outFile);
  const meta = await sharp(pngBytes).metadata();
  const widthPx = meta.width ?? 1;
  const heightPx = meta.height ?? 1;
  const dims = ctx.pageDimensionsByPage?.get(page) ?? {
    widthPt: (widthPx / ctx.dpi) * 72,
    heightPt: (heightPx / ctx.dpi) * 72,
  };
  const proj = await detectLineGeometryFromImage(
    pngBytes,
    dims.widthPt,
    dims.heightPt,
  );
  ctx.projectionByPage.set(page, proj);
  const complexity = classifyPageVisualComplexity({
    geometry: proj.geometry,
    inkRatio: proj.inkRatio,
    pageWidthPt: dims.widthPt,
    pageHeightPt: dims.heightPt,
    hasMultiColumnGutter: proj.hasMultiColumnGutter,
  });
  const preview = await generateReadingPreview(
    pngBytes,
    page,
    ctx.previewsDir,
    ctx.resolvedPreviewFormat,
  );
  const tileInfo = ctx.isTiled
    ? await sliceRenderedPageTiles(page, outFile, ctx.tilesDir, {
        tileMode: ctx.effectiveTileMode,
        complexityTier: complexity.tier,
        previewFormat: ctx.resolvedPreviewFormat,
        pngBytes,
      })
    : undefined;
  return {
    page,
    path: outFile,
    sha256: sha256(pngBytes),
    dpi: ctx.dpi,
    widthPx,
    heightPx,
    estimatedImageTokens: estimateActualRenderedTokens(
      widthPx,
      heightPx,
      tileInfo?.tiles,
      complexity.tier,
    ),
    ...(preview
      ? {
          previewPath: preview.previewPath,
          previewSha256: preview.previewSha256,
          previewFormat: preview.previewFormat,
        }
      : {}),
    complexityTier: complexity.tier,
    ...(tileInfo ? { tiles: tileInfo.tiles } : {}),
  };
}

export async function renderPdfPagesWithPoppler(
  file: string,
  sourceSha256: string,
  pages: number[],
  renderDir: string,
  options: RenderPdfPopplerOptions,
): Promise<{
  renderedPages: PdfRenderedPage[];
  manifestPath: string;
  manifestSha256: string;
  projectionByPage: Map<number, PageProjectionStats>;
}> {
  const { dpi, tiles, signal } = options;
  const effectiveTileMode = resolveEffectiveTileMode({
    tiles,
    tileMode: options.tileMode,
  });
  const isTiled = effectiveTileMode !== "none";
  const resolvedPreviewFormat: PdfPreviewFormat =
    options.previewFormat ?? "webp";
  const manifestPath = path.join(renderDir, "render-manifest.json");

  if (!options.forceRender && (await exists(manifestPath))) {
    const reused = await tryReuseRenderManifest(manifestPath, {
      sourceSha256,
      pages,
      dpi,
      effectiveTileMode,
      tileMode: options.tileMode,
      previewFormat: options.previewFormat,
    });
    if (reused) return reused;
    fail(
      "OUTPUT_EXISTS",
      `Refusing to overwrite existing render manifest (${manifestPath}); pass --force-render to regenerate or use a separate --render-dir`,
    );
  }

  await fs.mkdir(renderDir, { recursive: true });
  const tilesDir = path.join(renderDir, "tiles");
  const previewsDir = path.join(renderDir, "previews");
  const jobs = boundRenderJobs(options.jobs, os.cpus().length);
  const batches = splitContiguousPageBatches(pages, jobs);
  const resolvedPdf = path.resolve(file);

  await runWithConcurrency(batches, jobs, (batch, batchIdx) =>
    renderPopplerBatch(resolvedPdf, renderDir, batch, batchIdx, dpi, signal),
  );

  const sortedPages = [...new Set(pages)].sort((a, b) => a - b);
  const projectionByPage = new Map<number, PageProjectionStats>();
  const pageCtx = {
    renderDir,
    tilesDir,
    previewsDir,
    dpi,
    isTiled,
    effectiveTileMode,
    resolvedPreviewFormat,
    pageDimensionsByPage: options.pageDimensionsByPage,
    projectionByPage,
    signal,
  };
  const renderedPages = await runWithConcurrency(sortedPages, jobs, (page) =>
    processRenderedPage(page, pageCtx),
  );

  const manifest: PdfRenderManifest = {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-render-manifest",
    sourcePath: resolvedPdf,
    sourceSha256,
    dpi,
    tiled: isTiled,
    tileMode: effectiveTileMode,
    previewFormat: resolvedPreviewFormat,
    pages: renderedPages,
  };
  await json(manifestPath, manifest);
  const manifestSha256 = sha256(await fs.readFile(manifestPath));
  return { renderedPages, manifestPath, manifestSha256, projectionByPage };
}
