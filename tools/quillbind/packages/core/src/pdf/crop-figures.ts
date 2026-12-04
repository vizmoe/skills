import fs from "node:fs/promises";
import path from "node:path";
import sharp, { type OverlayOptions } from "sharp";
import { z } from "zod";
import { checkAbort, fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { json, readJson } from "../json.js";
import { assertNewOutputDir } from "../shard-common.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  pdfNormalizedBoxSchema,
  pdfRenderManifestSchema,
  type PdfFigureProvenance,
  type PdfNormalizedBox,
  type PdfRenderManifest,
} from "../pdf-model.js";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const pdfCropBoxSpecSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9._-]+$/u),
  page: z.number().int().min(1),
  normalizedBox: pdfNormalizedBoxSchema,
  renderPath: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
});
export type PdfCropBoxSpec = z.infer<typeof pdfCropBoxSpecSchema>;

export const pdfCropPlanSchema = z.strictObject({
  schemaVersion: z.literal(PDF_SPEC_SCHEMA_VERSION),
  kind: z.literal("quillbind-pdf-crop-plan"),
  sourceSha256: sha256Schema.optional(),
  renderManifestPath: z.string().min(1).optional(),
  crops: z.array(pdfCropBoxSpecSchema).min(1),
});
export type PdfCropPlan = z.infer<typeof pdfCropPlanSchema>;

export interface PdfCroppedFigureRecord {
  id: string;
  page: number;
  label: string;
  sourcePath: string;
  outputPath: string;
  width: number;
  height: number;
  normalizedBox: PdfNormalizedBox;
  provenance: PdfFigureProvenance;
}

export interface PdfCropFiguresReport {
  status: "pass";
  operation: "pdf-crop-figures";
  outputDir: string;
  provenancePath: string;
  generativeRedraw: false;
  contactSheet: {
    path: string;
    sha256: string;
    width: number;
    height: number;
  };
  figures: PdfCroppedFigureRecord[];
}

function escapeXmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function buildLabelSvg(text: string, width: number, height: number): Buffer {
  const safe = escapeXmlText(
    text.length > 44 ? `${text.slice(0, 41)}...` : text,
  );
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<rect width="100%" height="100%" fill="#1e2229"/>` +
    `<text x="10" y="${Math.round(height * 0.68)}" fill="#f4f6fa" ` +
    `font-family="monospace, sans-serif" font-size="14">${safe}</text>` +
    `</svg>`;
  return Buffer.from(svg, "utf8");
}

async function buildContactSheet(
  crops: readonly {
    label: string;
    bytes: Buffer;
  }[],
  targetPath: string,
): Promise<{ path: string; sha256: string; width: number; height: number }> {
  const cols = Math.min(3, Math.max(1, crops.length));
  const rows = Math.ceil(crops.length / cols);
  const cellW = 360;
  const imgW = 336;
  const imgH = 240;
  const labelH = 30;
  const pad = 12;
  const cellH = pad + imgH + labelH + pad;
  const gap = 12;
  const totalW = cols * cellW + (cols + 1) * gap;
  const totalH = rows * cellH + (rows + 1) * gap;

  const composites: OverlayOptions[] = [];
  for (let i = 0; i < crops.length; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const cellX = gap + col * (cellW + gap);
    const cellY = gap + row * (cellH + gap);

    const thumb = await sharp(crops[i]!.bytes)
      .resize(imgW, imgH, {
        fit: "contain",
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      })
      .png()
      .toBuffer();

    composites.push(
      {
        input: thumb,
        left: cellX + pad,
        top: cellY + pad,
      },
      {
        input: buildLabelSvg(crops[i]!.label, imgW, labelH),
        left: cellX + pad,
        top: cellY + pad + imgH,
      },
    );
  }

  const sheetBytes = await sharp({
    create: {
      width: totalW,
      height: totalH,
      channels: 4,
      background: { r: 235, g: 238, b: 243, alpha: 1 },
    },
  })
    .composite(composites)
    .png({ compressionLevel: 9 })
    .toBuffer();

  await fs.writeFile(targetPath, sheetBytes, { flag: "wx" });
  return {
    path: targetPath,
    sha256: sha256(sheetBytes),
    width: totalW,
    height: totalH,
  };
}

/**
 * Deterministically crop figure assets from canonical rendered PDF page PNGs using
 * normalized bounding boxes (`generativeRedraw: false`), emitting provenance JSON
 * and a labeled contact-sheet PNG for single-read batch visual verification.
 */
export async function cropPdfFigures(
  planFile: string,
  outputDir: string,
  options: {
    renderManifest?: string;
    signal?: AbortSignal;
  } = {},
): Promise<PdfCropFiguresReport> {
  checkAbort(options.signal);
  const resolvedPlan = path.resolve(planFile);
  const parsed = pdfCropPlanSchema.safeParse(
    await readJson<unknown>(resolvedPlan),
  );
  if (!parsed.success) {
    fail("PDF_CROP_PLAN_INVALID", parsed.error.message);
  }
  const plan = parsed.data;
  const resolvedOut = await assertNewOutputDir(
    outputDir,
    `Refusing to overwrite existing figure crop directory: ${path.resolve(outputDir)}`,
  );

  const seenIds = new Set<string>();
  for (const crop of plan.crops) {
    if (seenIds.has(crop.id)) {
      fail("PDF_CROP_PLAN_INVALID", `Duplicate crop id: ${crop.id}`);
    }
    seenIds.add(crop.id);
    if (crop.normalizedBox.width <= 0 || crop.normalizedBox.height <= 0) {
      fail(
        "PDF_CROP_PLAN_INVALID",
        `Crop "${crop.id}" must have positive width and height`,
      );
    }
  }

  const manifestPath = options.renderManifest ?? plan.renderManifestPath;
  let manifest: PdfRenderManifest | undefined;
  if (manifestPath) {
    const resolvedManifest = path.isAbsolute(manifestPath)
      ? manifestPath
      : path.resolve(path.dirname(resolvedPlan), manifestPath);
    if (!(await exists(resolvedManifest))) {
      fail(
        "PDF_RENDER_MANIFEST_MISSING",
        `Render manifest not found: ${resolvedManifest}`,
      );
    }
    manifest = pdfRenderManifestSchema.parse(
      await readJson<unknown>(resolvedManifest),
    );
  }
  const manifestByPage = new Map(
    (manifest?.pages ?? []).map((p) => [p.page, p]),
  );

  await fs.mkdir(resolvedOut, { recursive: true });
  const sourceCache = new Map<
    string,
    { bytes: Buffer; sha256: string; width: number; height: number }
  >();
  const figures: PdfCroppedFigureRecord[] = [];
  const sheetInputs: { label: string; bytes: Buffer }[] = [];

  for (const crop of plan.crops) {
    checkAbort(options.signal);
    const rawRenderPath =
      crop.renderPath ?? manifestByPage.get(crop.page)?.path;
    if (!rawRenderPath) {
      fail(
        "PDF_CROP_SOURCE_MISSING",
        `Crop "${crop.id}" (page ${crop.page}) has no renderPath and page is absent from render manifest`,
      );
    }
    const sourcePath = path.isAbsolute(rawRenderPath)
      ? rawRenderPath
      : path.resolve(path.dirname(resolvedPlan), rawRenderPath);

    let cached = sourceCache.get(sourcePath);
    if (!cached) {
      const bytes = await readSourceFile(sourcePath);
      const meta = await sharp(bytes).metadata();
      if (!meta.width || !meta.height) {
        fail("IMAGE_INVALID", `Cannot read dimensions for ${sourcePath}`);
      }
      cached = {
        bytes,
        sha256: sha256(bytes),
        width: meta.width,
        height: meta.height,
      };
      sourceCache.set(sourcePath, cached);
    }

    const left = Math.min(
      cached.width - 1,
      Math.max(0, Math.round(crop.normalizedBox.x * cached.width)),
    );
    const top = Math.min(
      cached.height - 1,
      Math.max(0, Math.round(crop.normalizedBox.y * cached.height)),
    );
    const width = Math.min(
      cached.width - left,
      Math.max(1, Math.round(crop.normalizedBox.width * cached.width)),
    );
    const height = Math.min(
      cached.height - top,
      Math.max(1, Math.round(crop.normalizedBox.height * cached.height)),
    );

    const outBytes = await sharp(cached.bytes)
      .extract({ left, top, width, height })
      .png({ compressionLevel: 9 })
      .toBuffer();
    const outPath = path.join(resolvedOut, `${crop.id}.png`);
    await fs.writeFile(outPath, outBytes, { flag: "wx" });

    const label = crop.label ?? `${crop.id} (p.${crop.page})`;
    figures.push({
      id: crop.id,
      page: crop.page,
      label,
      sourcePath,
      outputPath: outPath,
      width,
      height,
      normalizedBox: crop.normalizedBox,
      provenance: {
        sourceSha256: cached.sha256,
        outputSha256: sha256(outBytes),
        mode: "cropped",
        generativeRedraw: false,
      },
    });
    sheetInputs.push({ label, bytes: outBytes });
  }

  const contactSheetPath = path.join(resolvedOut, "contact-sheet.png");
  const contactSheet = await buildContactSheet(sheetInputs, contactSheetPath);

  const provenancePath = path.join(resolvedOut, "crop-provenance.json");
  await json(provenancePath, {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-crop-provenance",
    ...(plan.sourceSha256 ? { sourceSha256: plan.sourceSha256 } : {}),
    generativeRedraw: false,
    contactSheet,
    figures,
  });

  return {
    status: "pass",
    operation: "pdf-crop-figures",
    outputDir: resolvedOut,
    provenancePath,
    generativeRedraw: false,
    contactSheet,
    figures,
  };
}
