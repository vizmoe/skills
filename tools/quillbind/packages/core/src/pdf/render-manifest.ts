import fs from "node:fs/promises";
import path from "node:path";
import { checkAbort, fail } from "../errors.js";
import { exists } from "../files.js";
import { sha256 } from "../hash.js";
import { readJson } from "../json.js";
import {
  pdfRenderManifestSchema,
  type PdfPreviewFormat,
  type PdfRenderManifest,
  type PdfRenderedPage,
  type PdfTileMode,
} from "../pdf-model.js";
import { run } from "../process.js";
import type {
  ContiguousPageBatch,
  PageProjectionStats,
} from "./render-complexity.js";

export interface RenderManifestReuseRequest {
  sourceSha256: string;
  pages: readonly number[];
  dpi: number;
  effectiveTileMode: PdfTileMode;
  tileMode?: PdfTileMode;
  previewFormat?: PdfPreviewFormat;
}

function manifestMatchesRequest(
  existing: PdfRenderManifest,
  request: RenderManifestReuseRequest,
): boolean {
  const isTiled = request.effectiveTileMode !== "none";
  const requestedSet = new Set(request.pages);
  const existingTileMode =
    existing.tileMode ?? (existing.tiled ? "full" : "none");
  const tileModeMatches =
    request.tileMode !== undefined
      ? existingTileMode === request.effectiveTileMode
      : existing.tiled === isTiled;
  const previewMatches =
    request.previewFormat === undefined ||
    (existing.previewFormat ?? "png") === request.previewFormat;
  return (
    existing.sourceSha256 === request.sourceSha256 &&
    existing.dpi === request.dpi &&
    tileModeMatches &&
    previewMatches &&
    existing.pages.length === requestedSet.size &&
    existing.pages.every((p) => requestedSet.has(p.page))
  );
}

async function allManifestFilesExist(
  pages: readonly PdfRenderedPage[],
): Promise<boolean> {
  const paths: string[] = [];
  for (const p of pages) {
    paths.push(p.path);
    if (p.previewPath) paths.push(p.previewPath);
    for (const t of p.tiles ?? []) {
      paths.push(t.path);
    }
  }
  const checks = await Promise.all(paths.map((filePath) => exists(filePath)));
  return checks.every(Boolean);
}

export async function tryReuseRenderManifest(
  manifestPath: string,
  request: RenderManifestReuseRequest,
): Promise<{
  renderedPages: PdfRenderedPage[];
  manifestPath: string;
  manifestSha256: string;
  projectionByPage: Map<number, PageProjectionStats>;
} | null> {
  let existing: PdfRenderManifest;
  try {
    existing = pdfRenderManifestSchema.parse(
      await readJson<unknown>(manifestPath),
    );
  } catch {
    return null;
  }

  if (!manifestMatchesRequest(existing, request)) return null;
  if (!(await allManifestFilesExist(existing.pages))) return null;

  const manifestSha256 = sha256(await fs.readFile(manifestPath));
  return {
    renderedPages: existing.pages,
    manifestPath,
    manifestSha256,
    projectionByPage: new Map(),
  };
}

async function renderSinglePageWithPoppler(
  resolvedPdf: string,
  renderDir: string,
  page: number,
  dpi: number,
  signal: AbortSignal | undefined,
): Promise<void> {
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
}

async function renderMultiPageBatchWithPoppler(
  resolvedPdf: string,
  renderDir: string,
  batch: ContiguousPageBatch,
  batchIdx: number,
  dpi: number,
  signal: AbortSignal | undefined,
): Promise<void> {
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
    const renames = batch.pages.map((page) => {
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
      return [srcFile, dstFile] as const;
    });
    await Promise.all(
      renames.map(([srcFile, dstFile]) => fs.rename(srcFile, dstFile)),
    );
  } finally {
    await fs.rm(batchDir, { recursive: true, force: true });
  }
}

export async function renderPopplerBatch(
  resolvedPdf: string,
  renderDir: string,
  batch: ContiguousPageBatch,
  batchIdx: number,
  dpi: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  checkAbort(signal);
  if (batch.start === batch.end) {
    await renderSinglePageWithPoppler(
      resolvedPdf,
      renderDir,
      batch.start,
      dpi,
      signal,
    );
    return;
  }
  await renderMultiPageBatchWithPoppler(
    resolvedPdf,
    renderDir,
    batch,
    batchIdx,
    dpi,
    signal,
  );
}
