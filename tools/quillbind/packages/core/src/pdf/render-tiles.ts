import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { checkAbort, fail } from "../errors.js";
import { exists } from "../files.js";
import { sha256 } from "../hash.js";
import { json, readJson } from "../json.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pageRequiresOcrVerification,
  pdfRenderManifestSchema,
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
import { run } from "../process.js";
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
      p.tileCount ??
      (effectiveTileMode === "none"
        ? 0
        : effectiveTileMode === "full" || p.complexityTier === "dense"
          ? 5
          : 2);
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
        pageEnd: slice[slice.length - 1].page,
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
      pageEnd: bucket[bucket.length - 1].page,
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
    const maxPages = !hasUnverified ? 25 : hasDense ? 6 : 12;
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
    const channels =
      img.inventory.colorSpace === "DeviceGray"
        ? 1
        : img.inventory.colorSpace === "DeviceCMYK"
          ? 4
          : 3;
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

  const bandCount = isDenseOrFull
    ? Math.min(
        tileMode === "full" ? 6 : 5,
        Math.max(3, Math.ceil(heightPx / 1100)),
      )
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

  const tiles = await Promise.all(
    specs.map(async (s): Promise<PdfRenderTile> => {
      const outPath = path.join(tilesDir, `${s.id}.png`);
      const tileBuf = await sharp(bytes)
        .extract({ left: s.x, top: s.y, width: s.width, height: s.height })
        .png({ compressionLevel: 9 })
        .toBuffer();
      await fs.writeFile(outPath, tileBuf);
      return {
        id: s.id,
        kind: s.kind,
        path: outPath,
        sha256: sha256(tileBuf),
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

async function tryReuseRenderManifest(
  manifestPath: string,
  sourceSha256: string,
  pages: readonly number[],
  dpi: number,
  effectiveTileMode: PdfTileMode,
  options: {
    tileMode?: PdfTileMode;
    previewFormat?: PdfPreviewFormat;
  },
): Promise<{
  renderedPages: PdfRenderedPage[];
  manifestPath: string;
  manifestSha256: string;
  projectionByPage: Map<number, PageProjectionStats>;
} | null> {
  let existing: PdfRenderManifest | undefined;
  try {
    existing = pdfRenderManifestSchema.parse(
      await readJson<unknown>(manifestPath),
    );
  } catch {
    existing = undefined;
  }
  const isTiled = effectiveTileMode !== "none";
  const requestedSet = new Set(pages);
  const existingTileMode =
    existing?.tileMode ?? (existing?.tiled ? "full" : "none");
  const tileModeMatches =
    options.tileMode !== undefined
      ? existingTileMode === effectiveTileMode
      : existing?.tiled === isTiled;
  const previewMatches =
    options.previewFormat === undefined ||
    (existing?.previewFormat ?? "png") === options.previewFormat;
  const matchesSameSet =
    existing !== undefined &&
    existing.sourceSha256 === sourceSha256 &&
    existing.dpi === dpi &&
    tileModeMatches &&
    previewMatches &&
    existing.pages.length === requestedSet.size &&
    existing.pages.every((p) => requestedSet.has(p.page));

  if (!matchesSameSet || !existing) return null;

  for (const p of existing.pages) {
    if (!(await exists(p.path))) return null;
    if (p.previewPath && !(await exists(p.previewPath))) return null;
    for (const t of p.tiles ?? []) {
      if (!(await exists(t.path))) return null;
    }
  }
  const manifestSha256 = sha256(await fs.readFile(manifestPath));
  return {
    renderedPages: existing.pages,
    manifestPath,
    manifestSha256,
    projectionByPage: new Map(),
  };
}

export async function renderPdfPagesWithPoppler(
  file: string,
  sourceSha256: string,
  pages: number[],
  renderDir: string,
  dpi: number,
  tiles: boolean,
  signal?: AbortSignal,
  options: {
    forceRender?: boolean;
    tileMode?: PdfTileMode;
    previewFormat?: PdfPreviewFormat;
    jobs?: number;
    pageDimensionsByPage?: ReadonlyMap<
      number,
      { widthPt: number; heightPt: number }
    >;
  } = {},
): Promise<{
  renderedPages: PdfRenderedPage[];
  manifestPath: string;
  manifestSha256: string;
  projectionByPage: Map<number, PageProjectionStats>;
}> {
  const effectiveTileMode = resolveEffectiveTileMode({
    tiles,
    tileMode: options.tileMode,
  });
  const isTiled = effectiveTileMode !== "none";
  const resolvedPreviewFormat: PdfPreviewFormat =
    options.previewFormat ?? "webp";
  const manifestPath = path.join(renderDir, "render-manifest.json");

  if (!options.forceRender && (await exists(manifestPath))) {
    const reused = await tryReuseRenderManifest(
      manifestPath,
      sourceSha256,
      pages,
      dpi,
      effectiveTileMode,
      options,
    );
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

  await runWithConcurrency(batches, jobs, async (batch, batchIdx) => {
    checkAbort(signal);
    if (batch.start === batch.end) {
      const page = batch.start;
      const prefix = path.join(renderDir, `p${String(page).padStart(4, "0")}`);
      const outFile = `${prefix}.png`;
      let execRes;
      try {
        execRes = await run(
          "pdftoppm",
          [
            "-png",
            "-r",
            String(dpi),
            "-f",
            String(page),
            "-l",
            String(page),
            "-singlefile",
            resolvedPdf,
            prefix,
          ],
          { signal, timeout: 120000 },
        );
      } catch (error) {
        fail(
          "ENVIRONMENT_ERROR",
          `pdftoppm is required for --render-dir page rendering: ${String(error)}`,
        );
      }
      if (execRes.exitCode !== 0 || !(await exists(outFile))) {
        fail(
          "ENVIRONMENT_ERROR",
          `pdftoppm failed on page ${page}: ${execRes.stderr || execRes.stdout}`,
        );
      }
      return;
    }

    const batchDir = path.join(renderDir, `.batch-${batchIdx}`);
    await fs.mkdir(batchDir, { recursive: true });
    try {
      const batchPrefix = path.join(batchDir, "page");
      let execRes;
      try {
        execRes = await run(
          "pdftoppm",
          [
            "-png",
            "-r",
            String(dpi),
            "-f",
            String(batch.start),
            "-l",
            String(batch.end),
            resolvedPdf,
            batchPrefix,
          ],
          { signal, timeout: Math.max(120000, batch.pages.length * 30000) },
        );
      } catch (error) {
        fail(
          "ENVIRONMENT_ERROR",
          `pdftoppm is required for --render-dir page rendering: ${String(error)}`,
        );
      }
      if (execRes.exitCode !== 0) {
        fail(
          "ENVIRONMENT_ERROR",
          `pdftoppm failed on pages ${batch.start}-${batch.end}: ${execRes.stderr || execRes.stdout}`,
        );
      }
      const produced = await fs.readdir(batchDir);
      const byPage = new Map<number, string>();
      for (const name of produced) {
        const match = /^page-(\d+)\.png$/u.exec(name);
        if (match) byPage.set(Number(match[1]), path.join(batchDir, name));
      }
      for (const page of batch.pages) {
        const srcFile = byPage.get(page);
        if (!srcFile) {
          fail(
            "ENVIRONMENT_ERROR",
            `pdftoppm did not emit rendered PNG for page ${page}`,
          );
        }
        const dstFile = path.join(
          renderDir,
          `p${String(page).padStart(4, "0")}.png`,
        );
        await fs.rename(srcFile, dstFile);
      }
    } finally {
      await fs.rm(batchDir, { recursive: true, force: true });
    }
  });

  const sortedPages = [...new Set(pages)].sort((a, b) => a - b);
  const projectionByPage = new Map<number, PageProjectionStats>();

  const renderedPages = await runWithConcurrency(
    sortedPages,
    jobs,
    async (page): Promise<PdfRenderedPage> => {
      checkAbort(signal);
      const outFile = path.join(
        renderDir,
        `p${String(page).padStart(4, "0")}.png`,
      );
      const pngBytes = await fs.readFile(outFile);
      const meta = await sharp(pngBytes).metadata();
      const widthPx = meta.width ?? 1;
      const heightPx = meta.height ?? 1;
      const dims = options.pageDimensionsByPage?.get(page) ?? {
        widthPt: (widthPx / dpi) * 72,
        heightPt: (heightPx / dpi) * 72,
      };
      const proj = await detectLineGeometryFromImage(
        pngBytes,
        dims.widthPt,
        dims.heightPt,
      );
      projectionByPage.set(page, proj);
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
        previewsDir,
        resolvedPreviewFormat,
      );
      const tileInfo = isTiled
        ? await sliceRenderedPageTiles(page, outFile, tilesDir, {
            tileMode: effectiveTileMode,
            complexityTier: complexity.tier,
            pngBytes,
          })
        : undefined;
      return {
        page,
        path: outFile,
        sha256: sha256(pngBytes),
        dpi,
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
    },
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
