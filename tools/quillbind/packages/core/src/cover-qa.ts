import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { inspectBytes, type EpubInspection } from "./epub.js";
import type { SharedBrowserHandle } from "./qa.js";
import { openMetadata } from "./metadata-file.js";
import { coverDocument, inspectCoverDeclarations } from "./cover-epub.js";
import { coverImage, type CoverImage } from "./cover-image.js";
import { inspectCoverQuality } from "./cover-quality.js";
import { jxlTools } from "./manga-jxl.js";
import { browserPath, serveEpub } from "./qa-environment.js";
import { boundedRead, mangaLimits } from "./manga-sources.js";
import { readSourceFile } from "./files.js";
import { run } from "./process.js";
import { xml } from "./xml.js";
import { checkAbort, fail } from "./errors.js";
import { json } from "./json.js";
import { sha256 } from "./hash.js";
import { packArchive, unpack } from "./zip.js";

interface CoverQaReport {
  format: "epub" | "cbz";
  image: CoverImage;
  imagePath: string;
  documentPath: string | null;
}

type CoverViewport = {
  width: number;
  height: number;
};

const coverViewports: readonly CoverViewport[] = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1200, height: 700 },
];

async function decodeCbzCoverRaster(
  raster: Buffer,
  report: CoverQaReport,
  temporary: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (!report.imagePath.toLowerCase().endsWith(".jxl")) return raster;
  const input = path.join(temporary, "page.jxl");
  const decoded = path.join(
    temporary,
    report.image.extension === ".jpg" ? "page.jpg" : "page.png",
  );
  await fs.writeFile(input, raster);
  const result = await run(
    (await jxlTools(signal)).djxl,
    [input, decoded, "--num_threads=1"],
    { signal, timeout: 180000 },
  );
  if (result.exitCode !== 0)
    fail("COVER_DECODE", "Cannot decode actual CBZ cover page");
  return boundedRead(decoded, mangaLimits.pageBytes);
}

async function prepareCbzCoverPreview(
  bytes: Buffer,
  report: CoverQaReport,
  temporary: string,
  signal?: AbortSignal,
): Promise<{ info: EpubInspection; resource: string; raster: Buffer }> {
  const file = openMetadata(bytes, "cbz");
  const raster = await decodeCbzCoverRaster(
    file.entries.get(report.imagePath)!.bytes,
    report,
    temporary,
    signal,
  );
  const details = await coverImage(raster);
  if (
    details.width !== report.image.width ||
    details.height !== report.image.height
  )
    fail("COVER_GEOMETRY", "Decoded cover dimensions changed");
  const resource = "cover.xhtml";
  const imagePath = `cover${details.extension}`;
  const page = Buffer.from(coverDocument(imagePath, "und"));
  const info: EpubInspection = {
    sha256: sha256(bytes),
    entries: unpack(
      packArchive(
        new Map([
          [resource, page],
          [imagePath, raster],
        ]),
        946684800,
      ),
    ),
    packagePath: "preview.opf",
    packageDocument: xml("<preview/>"),
    manifest: [
      {
        id: "cover",
        href: resource,
        path: resource,
        mediaType: "application/xhtml+xml",
        properties: [],
      },
      {
        id: "image",
        href: imagePath,
        path: imagePath,
        mediaType: details.mediaType,
        properties: [],
      },
    ],
    spine: ["cover"],
    documents: new Map([[resource, xml(page.toString())]]),
    version: "3.0",
    language: "und",
    title: "Cover preview",
    unsupported: [],
  };
  return { info, resource, raster };
}

function measureCoverImage() {
  const images = Array.from(document.images);
  const image = images[0];
  const rect = image?.getBoundingClientRect();
  return {
    count: images.length,
    loaded: Boolean(image?.complete) && image.naturalWidth > 0,
    naturalWidth: image?.naturalWidth ?? 0,
    naturalHeight: image?.naturalHeight ?? 0,
    width: rect?.width ?? 0,
    height: rect?.height ?? 0,
    inside:
      Boolean(rect) &&
      rect.left >= -1 &&
      rect.top >= -1 &&
      rect.right <= innerWidth + 1 &&
      rect.bottom <= innerHeight + 1,
    overflow:
      document.documentElement.scrollWidth > innerWidth + 1 ||
      document.documentElement.scrollHeight > innerHeight + 1,
  };
}

async function captureCoverViewport(
  page: Page,
  url: string,
  viewport: CoverViewport,
  ratio: number,
  output: string,
  signal?: AbortSignal,
) {
  checkAbort(signal);
  await page.setViewportSize(viewport);
  await page.goto(url, { waitUntil: "load", timeout: 30000 });
  const metrics = await page.evaluate(measureCoverImage);
  const passed =
    metrics.count === 1 &&
    metrics.loaded &&
    metrics.inside &&
    !metrics.overflow &&
    Math.abs(metrics.width / metrics.height - ratio) < 0.005 &&
    Math.abs(metrics.naturalWidth / metrics.naturalHeight - ratio) < 0.005;
  const screenshot = `${viewport.width}x${viewport.height}.png`;
  await page.screenshot({ path: path.join(output, screenshot) });
  return {
    viewport,
    ...metrics,
    status: passed ? "pass" : "fail",
    screenshot,
  };
}

async function resolveCoverQaBrowser(
  options: {
    browser?: Browser;
    sharedBrowser?: SharedBrowserHandle;
  },
  signal?: AbortSignal,
): Promise<Browser> {
  if (options.browser) return options.browser;
  if (options.sharedBrowser) return options.sharedBrowser.acquire(signal);
  return chromium.launch({
    executablePath: await browserPath(),
    headless: true,
  });
}

export async function coverQa(
  candidate: string,
  report: CoverQaReport,
  output: string,
  signal?: AbortSignal,
  options: {
    browser?: Browser;
    sharedBrowser?: SharedBrowserHandle;
    info?: EpubInspection;
    allowSmallCover?: boolean;
  } = {},
) {
  const preloaded =
    report.format === "epub" && options.info ? options.info : undefined;
  const bytes = preloaded ? undefined : await readSourceFile(candidate);
  const temporary = await fs.mkdtemp(
    path.join(os.tmpdir(), "quillbind-cover-qa-"),
  );
  try {
    const { info, resource, raster } =
      report.format === "epub"
        ? (() => {
            const inspected = preloaded ?? inspectBytes(bytes!, true);
            return {
              info: inspected,
              resource: report.documentPath!,
              raster: inspected.entries.get(report.imagePath)!.bytes,
            };
          })()
        : await prepareCbzCoverPreview(bytes!, report, temporary, signal);
    const quality = await inspectCoverQuality(raster);
    const declarations =
      report.format === "epub" ? inspectCoverDeclarations(info) : null;
    await fs.mkdir(output, { recursive: true });
    const ownedBrowser = !options.browser && !options.sharedBrowser;
    const browser = await resolveCoverQaBrowser(options, signal);
    let server: Awaited<ReturnType<typeof serveEpub>> | undefined;
    let activeContext: Awaited<ReturnType<Browser["newContext"]>> | undefined;
    const cases: Awaited<ReturnType<typeof captureCoverViewport>>[] = [];
    const onAbort = () => {
      if (ownedBrowser) void browser.close().catch(() => {});
      else void activeContext?.close().catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      server = await serveEpub(info);
      const { origin } = server;
      const context = await browser.newContext({ serviceWorkers: "block" });
      activeContext = context;
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin
          ? route.continue()
          : route.abort(),
      );
      const page = await context.newPage();
      const targetUrl = `${origin}/${resource.split("/").map(encodeURIComponent).join("/")}`;
      const ratio = report.image.width / report.image.height;
      let chain = Promise.resolve();
      for (const viewport of coverViewports) {
        chain = chain.then(async () => {
          cases.push(
            await captureCoverViewport(
              page,
              targetUrl,
              viewport,
              ratio,
              output,
              signal,
            ),
          );
        });
      }
      await chain;
      activeContext = undefined;
      await context.close();
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await Promise.allSettled([
        ownedBrowser ? browser.close() : Promise.resolve(),
        server?.close(),
      ]);
    }
    const renderPassed = cases.every((item) => item.status === "pass");
    const tooSmallFinding = options.allowSmallCover
      ? undefined
      : quality.findings.find((f) => f.code === "COVER_TOO_SMALL");
    const declarationFailed = Boolean(declarations?.findings.length);
    const result = {
      status:
        renderPassed && !tooSmallFinding && !declarationFailed
          ? "pass"
          : "fail",
      scope:
        report.format === "epub"
          ? "actual-epub-cover-browser-render"
          : "actual-cbz-decoded-cover-browser-preview",
      artifactSha256: preloaded ? preloaded.sha256 : sha256(bytes!),
      imagePath: report.imagePath,
      cases,
      quality,
      ...(declarations ? { declarations } : {}),
      nativeReaderVerification: "not-run",
    };
    await json(path.join(output, "report.json"), result);
    if (!renderPassed)
      fail(
        "COVER_RENDER",
        "Rendered cover is missing, cropped, stretched or overflows the viewport",
        result,
      );
    if (declarationFailed)
      fail(
        "COVER_DECLARATION",
        'EPUB cover lacks matching properties="cover-image" and <meta name="cover"/> declarations',
        result,
      );
    if (tooSmallFinding)
      fail("COVER_TOO_SMALL", tooSmallFinding.message, result);
    return result;
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}
