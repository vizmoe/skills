import fs from "node:fs/promises";
import path from "node:path";
import sharp, { type Sharp } from "sharp";
import { checkAbort, fail } from "../errors.js";
import { readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { json } from "../json.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  type PdfImageEnhanceReport,
} from "../pdf-model.js";
import { assertNewOutput } from "./spec-verify.js";

async function grayscaleBuffer(
  bytes: Uint8Array,
  size: number,
): Promise<Uint8Array> {
  const { data } = await sharp(bytes)
    .grayscale()
    .resize(size, size, { fit: "fill", kernel: "lanczos3" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return data;
}

const SSIM_WIN = 8;
const SSIM_C1 = (0.01 * 255) ** 2;
const SSIM_C2 = (0.03 * 255) ** 2;

function computeWindowSsim(
  a: Uint8Array,
  b: Uint8Array,
  size: number,
  x: number,
  y: number,
): number {
  let sumA = 0;
  let sumB = 0;
  const n = SSIM_WIN * SSIM_WIN;
  for (let dy = 0; dy < SSIM_WIN; dy++) {
    const row = (y + dy) * size + x;
    for (let dx = 0; dx < SSIM_WIN; dx++) {
      sumA += a[row + dx];
      sumB += b[row + dx];
    }
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let varA = 0;
  let varB = 0;
  let cov = 0;
  for (let dy = 0; dy < SSIM_WIN; dy++) {
    const row = (y + dy) * size + x;
    for (let dx = 0; dx < SSIM_WIN; dx++) {
      const da = a[row + dx] - meanA;
      const db = b[row + dx] - meanB;
      varA += da * da;
      varB += db * db;
      cov += da * db;
    }
  }
  varA /= n;
  varB /= n;
  cov /= n;
  const num = (2 * meanA * meanB + SSIM_C1) * (2 * cov + SSIM_C2);
  const den =
    (meanA * meanA + meanB * meanB + SSIM_C1) * (varA + varB + SSIM_C2);
  return Math.abs(den) < 1e-6 ? 1 : num / den;
}

function windowedSsim(a: Uint8Array, b: Uint8Array, size: number): number {
  let total = 0;
  let windows = 0;
  for (let y = 0; y + SSIM_WIN <= size; y += SSIM_WIN) {
    for (let x = 0; x + SSIM_WIN <= size; x += SSIM_WIN) {
      total += computeWindowSsim(a, b, size, x, y);
      windows++;
    }
  }
  return windows === 0 ? 0 : total / windows;
}

function sobelMagnitude(buf: Uint8Array, size: number): number[] {
  const out: number[] = [];
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const i = y * size + x;
      const gx =
        -buf[i - size - 1] +
        buf[i - size + 1] -
        2 * buf[i - 1] +
        2 * buf[i + 1] -
        buf[i + size - 1] +
        buf[i + size + 1];
      const gy =
        -buf[i - size - 1] -
        2 * buf[i - size] -
        buf[i - size + 1] +
        buf[i + size - 1] +
        2 * buf[i + size] +
        buf[i + size + 1];
      out.push(Math.hypot(gx, gy));
    }
  }
  return out;
}

function pearson(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  if (denA === 0 && denB === 0) return 1;
  if (denA === 0 || denB === 0) return 0;
  return num / Math.sqrt(denA * denB);
}

/** Generate a [Before | After | Amplified Diff Heatmap] PNG for visual verifier review. */
async function buildComparisonHeatmap(
  refBytes: Uint8Array,
  outBytes: Uint8Array,
  targetPath: string,
): Promise<string> {
  const meta = await sharp(refBytes).metadata();
  const panelW = Math.max(64, Math.min(480, meta.width ?? 320));
  const panelH = Math.max(
    64,
    Math.min(
      640,
      Math.round(
        ((meta.height ?? 320) * panelW) / Math.max(1, meta.width ?? 320),
      ),
    ),
  );

  const [beforeRaw, afterRaw] = await Promise.all([
    sharp(refBytes)
      .removeAlpha()
      .resize(panelW, panelH, { fit: "fill" })
      .toColorspace("srgb")
      .raw()
      .toBuffer(),
    sharp(outBytes)
      .removeAlpha()
      .resize(panelW, panelH, { fit: "fill" })
      .toColorspace("srgb")
      .raw()
      .toBuffer(),
  ]);

  const diffRaw = Buffer.alloc(panelW * panelH * 3);
  for (let i = 0; i < panelW * panelH; i++) {
    const p = i * 3;
    const delta = Math.round(
      (Math.abs(beforeRaw[p] - afterRaw[p]) +
        Math.abs(beforeRaw[p + 1] - afterRaw[p + 1]) +
        Math.abs(beforeRaw[p + 2] - afterRaw[p + 2])) /
        3,
    );
    const amp = Math.min(255, delta * 3);
    diffRaw[p] = amp;
    diffRaw[p + 1] =
      amp > 128 ? Math.min(255, (amp - 128) * 2) : Math.round(amp * 0.35);
    diffRaw[p + 2] = Math.max(20, 80 - Math.round(amp * 0.3));
  }

  const gap = 8;
  const totalW = panelW * 3 + gap * 2;
  const composite = await sharp({
    create: {
      width: totalW,
      height: panelH,
      channels: 3,
      background: { r: 32, g: 32, b: 36 },
    },
  })
    .composite([
      {
        input: beforeRaw,
        raw: { width: panelW, height: panelH, channels: 3 },
        left: 0,
        top: 0,
      },
      {
        input: afterRaw,
        raw: { width: panelW, height: panelH, channels: 3 },
        left: panelW + gap,
        top: 0,
      },
      {
        input: diffRaw,
        raw: { width: panelW, height: panelH, channels: 3 },
        left: (panelW + gap) * 2,
        top: 0,
      },
    ])
    .png({ compressionLevel: 9 })
    .toBuffer();

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, composite);
  return sha256(composite);
}

interface EnhancePipelineOptions {
  deskew?: number;
  denoise?: boolean;
  sharpen?: boolean;
  normalize?: boolean;
  upscale?: 1 | 2;
}

function applyOutputEncoder(pipeline: Sharp, ext: string): Sharp {
  if (ext === ".jpg" || ext === ".jpeg") {
    return pipeline.jpeg({ quality: 92, mozjpeg: true });
  }
  if (ext === ".webp") {
    return pipeline.webp({ lossless: true });
  }
  return pipeline.png({ compressionLevel: 9 });
}

function buildEnhancementPipeline(
  inputBytes: Buffer,
  inDims: { width: number; height: number },
  options: EnhancePipelineOptions,
  outputExt: string,
): { pipeline: Sharp; ops: string[]; deskew: number } {
  // Operation prefixes align directly with pdf.md "Image restoration policy" rule keys.
  const ops: string[] = [];
  let pipeline = sharp(inputBytes);
  const deskew = options.deskew ?? 0;
  if (deskew !== 0) {
    if (!Number.isFinite(deskew) || Math.abs(deskew) > 15) {
      fail(
        "ARGUMENT_CONFLICT",
        "--deskew must be within [-15, 15] degrees for non-destructive skew correction",
      );
    }
    pipeline = pipeline.rotate(deskew, {
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    });
    ops.push(`deskew:${deskew}`);
  }
  if (options.denoise) {
    pipeline = pipeline.median(3);
    ops.push("denoise:median3");
  }
  if (options.normalize) {
    pipeline = pipeline.normalize();
    ops.push("background-clean:normalize");
  }
  const upscale = options.upscale ?? 1;
  if (upscale === 2) {
    pipeline = pipeline.resize(inDims.width * 2, inDims.height * 2, {
      kernel: "lanczos3",
    });
    ops.push("super-resolution:2x-lanczos3");
  } else if (upscale !== 1) {
    fail("ARGUMENT_CONFLICT", "--upscale supports 1 or 2 only");
  }
  if (options.sharpen) {
    pipeline = pipeline.sharpen({ sigma: 1.0 });
    ops.push("deblur:unsharp");
  }
  return { pipeline: applyOutputEncoder(pipeline, outputExt), ops, deskew };
}

async function verifyEnhancedFidelity(
  referenceBytes: Buffer,
  outBuf: Buffer,
  refDims: { width: number; height: number },
  outDims: { width: number; height: number },
  deskew: number,
): Promise<{
  aspectRatioDelta: number;
  multiScaleSsim: number;
  edgeCorrelation: number;
}> {
  const refAspect = refDims.width / refDims.height;
  const outAspect = outDims.width / outDims.height;
  const aspectRatioDelta =
    Math.round((Math.abs(outAspect - refAspect) / refAspect) * 10000) / 10000;
  const maxAspectDelta = Math.abs(deskew) > 0 ? 0.25 : 0.04;
  if (aspectRatioDelta > maxAspectDelta) {
    fail(
      "IMAGE_FIDELITY_VIOLATION",
      `Refusing geometry alteration: aspect ratio shifted by ${(aspectRatioDelta * 100).toFixed(2)}%`,
    );
  }

  const [ref64, out64, ref128, out128] = await Promise.all([
    grayscaleBuffer(referenceBytes, 64),
    grayscaleBuffer(outBuf, 64),
    grayscaleBuffer(referenceBytes, 128),
    grayscaleBuffer(outBuf, 128),
  ]);
  const ssim64 = windowedSsim(ref64, out64, 64);
  const ssim128 = windowedSsim(ref128, out128, 128);
  const multiScaleSsim = Math.round(((ssim64 + ssim128) / 2) * 10000) / 10000;
  const edgeCorrelation =
    Math.round(
      pearson(sobelMagnitude(ref128, 128), sobelMagnitude(out128, 128)) * 10000,
    ) / 10000;

  const minSsim = Math.abs(deskew) > 2 ? 0.45 : 0.65;
  const minEdge = Math.abs(deskew) > 2 ? 0.35 : 0.5;
  if (multiScaleSsim < minSsim || edgeCorrelation < minEdge) {
    fail(
      "IMAGE_FIDELITY_VIOLATION",
      `Refusing altered image: multiScaleSsim=${multiScaleSsim} (min ${minSsim}), edgeCorrelation=${edgeCorrelation} (min ${minEdge})`,
    );
  }
  return { aspectRatioDelta, multiScaleSsim, edgeCorrelation };
}

/**
 * Deterministic non-destructive figure restoration with coarse multi-scale SSIM / Sobel edge
 * guards and a side-by-side + diff-heatmap comparison PNG for visual verifier audit.
 */
export async function enhancePdfImage(
  inputFile: string,
  outputFile: string,
  options: {
    deskew?: number;
    denoise?: boolean;
    sharpen?: boolean;
    normalize?: boolean;
    upscale?: 1 | 2;
    verifyAgainst?: string;
    reports?: string;
    signal?: AbortSignal;
  } = {},
): Promise<PdfImageEnhanceReport> {
  checkAbort(options.signal);
  const resolvedInput = path.resolve(inputFile);
  const resolvedOutput = await assertNewOutput(outputFile);
  const inputBytes = await readSourceFile(resolvedInput);
  const referencePath = options.verifyAgainst
    ? path.resolve(options.verifyAgainst)
    : resolvedInput;
  const referenceBytes =
    referencePath === resolvedInput
      ? inputBytes
      : await readSourceFile(referencePath);

  const refMeta = await sharp(referenceBytes).metadata();
  if (!refMeta.width || !refMeta.height || !refMeta.format) {
    fail("IMAGE_INVALID", `Cannot read image dimensions for ${referencePath}`);
  }
  const inMeta = await sharp(inputBytes).metadata();
  if (!inMeta.width || !inMeta.height) {
    fail("IMAGE_INVALID", `Cannot read image dimensions for ${resolvedInput}`);
  }

  const ext = path.extname(resolvedOutput).toLowerCase();
  const { pipeline, ops, deskew } = buildEnhancementPipeline(
    inputBytes,
    { width: inMeta.width, height: inMeta.height },
    options,
    ext,
  );

  const outBuf = await pipeline.toBuffer();
  const outMeta = await sharp(outBuf).metadata();
  if (!outMeta.width || !outMeta.height || !outMeta.format) {
    fail("IMAGE_INVALID", "Enhanced output image metadata unreadable");
  }

  const { aspectRatioDelta, multiScaleSsim, edgeCorrelation } =
    await verifyEnhancedFidelity(
      referenceBytes,
      outBuf,
      { width: refMeta.width, height: refMeta.height },
      { width: outMeta.width, height: outMeta.height },
      deskew,
    );

  await fs.writeFile(resolvedOutput, outBuf, { flag: "wx" });
  const comparePath = options.reports
    ? path.join(
        path.resolve(options.reports),
        `${path.basename(resolvedOutput)}.compare.png`,
      )
    : `${resolvedOutput}.compare.png`;
  const comparisonImageSha256 = await buildComparisonHeatmap(
    referenceBytes,
    outBuf,
    comparePath,
  );

  const report: PdfImageEnhanceReport = {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    source: {
      path: referencePath,
      sha256: sha256(referenceBytes),
      width: refMeta.width,
      height: refMeta.height,
      format: refMeta.format,
    },
    output: {
      path: resolvedOutput,
      sha256: sha256(outBuf),
      width: outMeta.width,
      height: outMeta.height,
      format: outMeta.format,
    },
    comparisonImage: comparePath,
    comparisonImageSha256,
    operations: ops,
    multiScaleSsim,
    edgeCorrelation,
    aspectRatioDelta,
    mode: "non-destructive-restoration",
    generativeRedraw: false,
  };
  if (options.reports) {
    const repDir = path.resolve(options.reports);
    await fs.mkdir(repDir, { recursive: true });
    await json(
      path.join(repDir, `${path.basename(resolvedOutput)}.enhance.json`),
      report,
    );
  }
  return report;
}
