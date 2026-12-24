import sharp from "sharp";
import { fail } from "./errors.js";
import { mangaLimits } from "./manga-sources.js";

export const COVER_MIN_SHORT_EDGE = 300;
export const COVER_MIN_LONG_EDGE = 450;
export const COVER_RECOMMENDED_WIDTH = 450;
export const COVER_RECOMMENDED_HEIGHT = 650;

export type CoverQualityFindingCode =
  "COVER_TOO_SMALL" | "COVER_LOW_RES" | "COVER_LIKELY_TITLEPAGE";

export interface CoverQualityFinding {
  code: CoverQualityFindingCode;
  severity: "error" | "warning";
  message: string;
}

export interface CoverQualityMetrics {
  width: number;
  height: number;
  nearWhiteRatio: number;
  borderNearWhiteRatio: number;
  chromaticRatio: number;
  meanChroma: number;
}

export interface CoverQualityReport {
  metrics: CoverQualityMetrics;
  findings: CoverQualityFinding[];
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function measureSampleStats(
  data: Buffer,
  width: number,
  height: number,
): Omit<CoverQualityMetrics, "width" | "height"> {
  const total = Math.max(1, width * height);
  const bw = Math.max(1, Math.floor(width * 0.08));
  const bh = Math.max(1, Math.floor(height * 0.08));
  let nearWhite = 0;
  let borderTotal = 0;
  let borderNearWhite = 0;
  let chromatic = 0;
  let chromaSum = 0;

  for (let y = 0; y < height; y++) {
    const isTopOrBottom = y < bh || y >= height - bh;
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      const diff = mx - mn;
      const sat = mx > 0 ? diff / mx : 0;
      chromaSum += diff;
      const isWhite = r >= 230 && g >= 230 && b >= 230;
      if (isWhite) nearWhite += 1;
      if (diff >= 20 && sat >= 0.12) chromatic += 1;
      if (isTopOrBottom || x < bw || x >= width - bw) {
        borderTotal += 1;
        if (isWhite) borderNearWhite += 1;
      }
    }
  }

  return {
    nearWhiteRatio: round(nearWhite / total, 4),
    borderNearWhiteRatio: round(borderNearWhite / Math.max(1, borderTotal), 4),
    chromaticRatio: round(chromatic / total, 4),
    meanChroma: round(chromaSum / total, 2),
  };
}

export function evaluateCoverQualityMetrics(
  metrics: CoverQualityMetrics,
): CoverQualityFinding[] {
  const findings: CoverQualityFinding[] = [];
  const shortEdge = Math.min(metrics.width, metrics.height);
  const longEdge = Math.max(metrics.width, metrics.height);

  if (shortEdge < COVER_MIN_SHORT_EDGE || longEdge < COVER_MIN_LONG_EDGE) {
    findings.push({
      code: "COVER_TOO_SMALL",
      severity: "error",
      message: `Cover image is ${metrics.width}x${metrics.height}px (< ${COVER_MIN_SHORT_EDGE}x${COVER_MIN_LONG_EDGE}px minimum); replace tiny thumbnail with a full-resolution edition cover`,
    });
  } else if (
    metrics.width < COVER_RECOMMENDED_WIDTH ||
    metrics.height < COVER_RECOMMENDED_HEIGHT
  ) {
    findings.push({
      code: "COVER_LOW_RES",
      severity: "warning",
      message: `Cover image is ${metrics.width}x${metrics.height}px (< ${COVER_RECOMMENDED_WIDTH}x${COVER_RECOMMENDED_HEIGHT}px recommended); fetch a higher-resolution edition cover when available`,
    });
  }

  if (
    metrics.nearWhiteRatio >= 0.72 &&
    metrics.borderNearWhiteRatio >= 0.68 &&
    metrics.chromaticRatio <= 0.015 &&
    metrics.meanChroma <= 8
  ) {
    findings.push({
      code: "COVER_LIKELY_TITLEPAGE",
      severity: "warning",
      message: `Cover image appears to be a monochrome white-background inner title page (${Math.round(metrics.nearWhiteRatio * 100)}% near-white, ${(metrics.chromaticRatio * 100).toFixed(2)}% chromatic); visually inspect or replace with an edition-matched upstream cover`,
    });
  }

  return findings;
}

export async function inspectCoverQuality(
  bytes: Buffer,
): Promise<CoverQualityReport> {
  if (bytes.length > mangaLimits.pageBytes)
    fail("COVER_IMAGE", "Cover exceeds the image size limit");
  const base = sharp(bytes, {
    failOn: "warning",
    limitInputPixels: mangaLimits.pixels,
    animated: true,
  });
  const info = await base.metadata();
  if (!info.width || !info.height)
    fail("COVER_IMAGE", "Cannot read cover image dimensions");
  const rotated = [5, 6, 7, 8].includes(info.orientation ?? 1);
  const width = rotated ? info.height : info.width;
  const height = rotated ? info.width : info.height;

  const sample = await sharp(bytes, {
    failOn: "warning",
    limitInputPixels: mangaLimits.pixels,
  })
    .rotate()
    .resize({
      width: 256,
      height: 256,
      fit: "inside",
      withoutEnlargement: true,
    })
    .removeAlpha()
    .toColorspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });

  const stats = measureSampleStats(
    sample.data,
    sample.info.width,
    sample.info.height,
  );
  const metrics: CoverQualityMetrics = { width, height, ...stats };
  return {
    metrics,
    findings: evaluateCoverQualityMetrics(metrics),
  };
}
