import fs from "node:fs/promises";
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
  type PdfLineGeometry,
  type PdfRenderManifest,
  type PdfRenderTile,
  type PdfRenderedPage,
  type PdfShardRange,
} from "../pdf-model.js";
import { run } from "../process.js";
import type { PdfDocumentParser } from "./parser.js";
import type { PdfStream } from "./tokenizer.js";

export interface ExtractedPageImage {
  inventory: PdfImageInventoryItem;
  stream: PdfStream;
}

/** Estimate vision-model image token cost for a rendered page (and optional tiles). */
export function estimatePageImageTokens(
  widthPx: number,
  heightPx: number,
  tileCount = 0,
): number {
  const scaledTokens = (w: number, h: number) => {
    const scale = Math.min(1, 2048 / Math.max(w, h, 1));
    const sw = Math.max(1, Math.round(w * scale));
    const sh = Math.max(1, Math.round(h * scale));
    return Math.max(85, Math.ceil((sw * sh) / 784));
  };
  const base = scaledTokens(widthPx, heightPx);
  if (tileCount <= 0) return base;
  const tileEst = Math.round(
    scaledTokens(widthPx, Math.max(200, Math.round(heightPx / 3.5))),
  );
  return base + tileCount * tileEst;
}

export function planPdfShards(
  pages: {
    page: number;
    widthPt: number;
    heightPt: number;
    classification: PdfClassification;
    ocrTrust: OcrTrust;
    estimatedImageTokens?: number;
  }[],
  options: {
    shardSize?: number;
    tokenBudget?: number;
    dpi?: number;
    tiled?: boolean;
  } = {},
): PdfShardRange[] {
  if (!pages.length) return [];
  const sorted = [...pages].sort((a, b) => a.page - b.page);
  const dpi = options.dpi ?? 300;
  const defaultTileCount = options.tiled ? 7 : 0;

  const pageTokens = (p: (typeof sorted)[number]): number => {
    if (p.estimatedImageTokens !== undefined) return p.estimatedImageTokens;
    if (!pageRequiresOcrVerification(p)) return 100;
    const widthPx = Math.max(1, Math.round((p.widthPt / 72) * dpi));
    const heightPx = Math.max(1, Math.round((p.heightPt / 72) * dpi));
    return estimatePageImageTokens(widthPx, heightPx, defaultTileCount);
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
    if (
      bucket.length > 0 &&
      (bucketTokens + cost > budget || bucket.length >= 25)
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

/**
 * Pure image-processing horizontal projection line slicer using sharp (not OCR).
 * Returns bottom-up PDF-coordinate line bounding boxes and rough ink-area stats.
 */
export async function detectLineGeometryFromImage(
  imagePathOrBytes: string | Uint8Array,
  pageWidthPt: number,
  pageHeightPt: number,
): Promise<{
  geometry: PdfLineGeometry[];
  inkRatio: number;
  estimatedChars: number;
}> {
  const input =
    typeof imagePathOrBytes === "string"
      ? await fs.readFile(imagePathOrBytes)
      : imagePathOrBytes;
  const meta = await sharp(input).metadata();
  if (!meta.width || !meta.height) {
    return { geometry: [], inkRatio: 0, estimatedChars: 0 };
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
      if (data[offset + x] < threshold) {
        count++;
        if (x < rowMinX[y]) rowMinX[y] = x;
        if (x > rowMaxX[y]) rowMaxX[y] = x;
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
    if (rowCounts[y] >= minDarkPerRow) {
      if (!inBand) {
        inBand = true;
        bStart = y;
        bMinX = rowMinX[y];
        bMaxX = rowMaxX[y];
      } else {
        if (rowMinX[y] < bMinX) bMinX = rowMinX[y];
        if (rowMaxX[y] > bMaxX) bMaxX = rowMaxX[y];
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
      const prev = mergedBands[mergedBands.length - 1];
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
  };
}

/** Slice a rendered page PNG into overlapping horizontal bands plus header, footer and footnote zones. */
export async function sliceRenderedPageTiles(
  pageNumber: number,
  pngPath: string,
  tilesDir: string,
): Promise<{
  widthPx: number;
  heightPx: number;
  tiles: PdfRenderTile[];
}> {
  const bytes = await fs.readFile(pngPath);
  const meta = await sharp(bytes).metadata();
  if (!meta.width || !meta.height) {
    fail("IMAGE_INVALID", `Cannot read rendered page dimensions: ${pngPath}`);
  }
  const widthPx = meta.width;
  const heightPx = meta.height;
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

  const bandCount = Math.min(6, Math.max(3, Math.ceil(heightPx / 1100)));
  const baseStep = Math.ceil(heightPx / bandCount);
  const overlap = Math.round(baseStep * 0.15);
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

  const headerH = Math.max(1, Math.min(heightPx, Math.round(heightPx * 0.12)));
  const footerH = Math.max(1, Math.min(heightPx, Math.round(heightPx * 0.12)));
  const footnoteH = Math.max(
    1,
    Math.min(heightPx, Math.round(heightPx * 0.28)),
  );
  specs.push(
    {
      id: `${prefix}-header`,
      kind: "header",
      x: 0,
      y: 0,
      width: widthPx,
      height: headerH,
    },
    {
      id: `${prefix}-footer`,
      kind: "footer",
      x: 0,
      y: Math.max(0, heightPx - footerH),
      width: widthPx,
      height: footerH,
    },
    {
      id: `${prefix}-footnote-zone`,
      kind: "footnote-zone",
      x: 0,
      y: Math.max(0, heightPx - footnoteH),
      width: widthPx,
      height: footnoteH,
    },
  );

  const tiles: PdfRenderTile[] = [];
  for (const s of specs) {
    const outPath = path.join(tilesDir, `${s.id}.png`);
    const tileBuf = await sharp(bytes)
      .extract({ left: s.x, top: s.y, width: s.width, height: s.height })
      .png({ compressionLevel: 9 })
      .toBuffer();
    await fs.writeFile(outPath, tileBuf);
    tiles.push({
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
    });
  }

  return { widthPx, heightPx, tiles };
}

export async function renderPdfPagesWithPoppler(
  file: string,
  sourceSha256: string,
  pages: number[],
  renderDir: string,
  dpi: number,
  tiles: boolean,
  signal?: AbortSignal,
  options: { forceRender?: boolean } = {},
): Promise<{
  renderedPages: PdfRenderedPage[];
  manifestPath: string;
  manifestSha256: string;
}> {
  const manifestPath = path.join(renderDir, "render-manifest.json");
  if (!options.forceRender && (await exists(manifestPath))) {
    let existing: PdfRenderManifest | undefined;
    try {
      existing = pdfRenderManifestSchema.parse(
        await readJson<unknown>(manifestPath),
      );
    } catch {
      existing = undefined;
    }
    const requestedSet = new Set(pages);
    const matchesSameSet =
      existing !== undefined &&
      existing.sourceSha256 === sourceSha256 &&
      existing.dpi === dpi &&
      existing.tiled === tiles &&
      existing.pages.length === requestedSet.size &&
      existing.pages.every((p) => requestedSet.has(p.page));
    if (matchesSameSet && existing) {
      let allFilesPresent = true;
      for (const p of existing.pages) {
        if (!(await exists(p.path))) {
          allFilesPresent = false;
          break;
        }
        for (const t of p.tiles ?? []) {
          if (!(await exists(t.path))) {
            allFilesPresent = false;
            break;
          }
        }
        if (!allFilesPresent) break;
      }
      if (allFilesPresent) {
        const manifestSha256 = sha256(await fs.readFile(manifestPath));
        return {
          renderedPages: existing.pages,
          manifestPath,
          manifestSha256,
        };
      }
    }
    fail(
      "OUTPUT_EXISTS",
      `Refusing to overwrite existing render manifest (${manifestPath}); pass --force-render to regenerate or use a separate --render-dir`,
    );
  }
  await fs.mkdir(renderDir, { recursive: true });
  const tilesDir = path.join(renderDir, "tiles");
  const renderedPages: PdfRenderedPage[] = [];

  for (const page of pages) {
    checkAbort(signal);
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
          path.resolve(file),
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
    const pngBytes = await fs.readFile(outFile);
    const meta = await sharp(pngBytes).metadata();
    const widthPx = meta.width ?? 1;
    const heightPx = meta.height ?? 1;
    const tileInfo = tiles
      ? await sliceRenderedPageTiles(page, outFile, tilesDir)
      : undefined;
    const tileCount = tileInfo?.tiles.length ?? 0;
    renderedPages.push({
      page,
      path: outFile,
      sha256: sha256(pngBytes),
      dpi,
      widthPx,
      heightPx,
      estimatedImageTokens: estimatePageImageTokens(
        widthPx,
        heightPx,
        tileCount,
      ),
      ...(tileInfo ? { tiles: tileInfo.tiles } : {}),
    });
  }

  const manifest: PdfRenderManifest = {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-render-manifest",
    sourcePath: path.resolve(file),
    sourceSha256,
    dpi,
    tiled: tiles,
    pages: renderedPages,
  };
  await json(manifestPath, manifest);
  const manifestSha256 = sha256(await fs.readFile(manifestPath));
  return { renderedPages, manifestPath, manifestSha256 };
}
