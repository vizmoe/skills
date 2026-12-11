import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import {
  PDF_SPEC_SCHEMA_VERSION,
  buildEpubFromPdfSpec,
  checkPdfSpec,
  signPdfVerification,
  sliceRenderedPageTiles,
  verifyPdfSpecPages,
  type PdfRenderManifest,
  type PdfShardFile,
  type PdfSpec,
  type PdfSpecPage,
} from "../packages/core/src/index.js";
import { renderPageDraftToMarkdown } from "../packages/core/src/pdf/shard-md-render.js";
import { compactPayload, runCli } from "../packages/cli/src/runner.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qb-pdf-sign-"));
  tempDirs.push(dir);
  return dir;
}

const SRC_SHA = "a".repeat(64);
const RENDER_SHA_1 = "1".repeat(64);
const RENDER_SHA_2 = "2".repeat(64);

function makeScannedPage(
  page: number,
  renderSha: string,
  overrides: Partial<PdfSpecPage> = {},
): PdfSpecPage {
  return {
    page,
    widthPt: 400,
    heightPt: 600,
    rotate: 0,
    classification: "scanned",
    ocrTrust: "none",
    blocks: [{ kind: "paragraph", text: `Body text for page ${page}.` }],
    footnotes: [],
    render: { path: `renders/p000${page}.png`, sha256: renderSha, dpi: 200 },
    transcription: { transcribedBy: "author-01", unresolved: [] },
    ...overrides,
  };
}

function makeManifest(
  pages: PdfRenderManifest["pages"],
  tiled = false,
): PdfRenderManifest {
  return {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-render-manifest",
    sourcePath: "/tmp/book.pdf",
    sourceSha256: SRC_SHA,
    dpi: 200,
    tiled,
    tileMode: tiled ? "adaptive" : "none",
    previewFormat: "webp",
    pages,
  };
}

describe("signPdfVerification and CLI sign-verification", () => {
  it("signs shards, enforces independent verifier/unresolved/tile gates, merges verifications, and passes check-spec", async () => {
    const root = await makeTempDir();
    const p1 = makeScannedPage(1, RENDER_SHA_1);
    const p2 = makeScannedPage(2, RENDER_SHA_2);

    const shard1Path = path.join(root, "shard-01.json");
    const shard2Path = path.join(root, "shard-02.json");
    const manifestPath = path.join(root, "render-manifest.json");
    const specPath = path.join(root, "spec.json");

    const shard1: PdfShardFile = {
      schemaVersion: PDF_SPEC_SCHEMA_VERSION,
      kind: "quillbind-pdf-shard",
      sourceSha256: SRC_SHA,
      shard: { id: "s1", pageStart: 1, pageEnd: 1 },
      pages: [p1],
    };
    const shard2: PdfShardFile = {
      schemaVersion: PDF_SPEC_SCHEMA_VERSION,
      kind: "quillbind-pdf-shard",
      sourceSha256: SRC_SHA,
      shard: { id: "s2", pageStart: 2, pageEnd: 2 },
      pages: [p2],
    };
    const manifest = makeManifest([
      {
        page: 1,
        path: "renders/p0001.png",
        sha256: RENDER_SHA_1,
        dpi: 200,
        widthPx: 800,
        heightPx: 1200,
        estimatedImageTokens: 500,
      },
      {
        page: 2,
        path: "renders/p0002.png",
        sha256: RENDER_SHA_2,
        dpi: 200,
        widthPx: 800,
        heightPx: 1200,
        estimatedImageTokens: 500,
      },
    ]);
    const spec: PdfSpec = {
      schemaVersion: PDF_SPEC_SCHEMA_VERSION,
      kind: "quillbind-pdf-spec",
      source: {
        path: "/tmp/book.pdf",
        sha256: SRC_SHA,
        pdfVersion: "1.7",
        pageCount: 2,
        classification: "scanned",
      },
      metadata: {
        title: "Test Book",
        authors: ["Author"],
        language: "en",
        description: "",
        tags: [],
      },
      frontmatter: { includeTitlepage: false, includeColophon: false },
      outline: [],
      shards: [{ id: "s1", pageStart: 1, pageEnd: 2 }],
      pages: [p1, p2],
    };

    await fs.writeFile(shard1Path, JSON.stringify(shard1, null, 2));
    await fs.writeFile(shard2Path, JSON.stringify(shard2, null, 2));
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    await fs.writeFile(specPath, JSON.stringify(spec, null, 2));

    // Rejects self-approval
    await expect(
      signPdfVerification(shard1Path, {
        verifierId: "author-01",
        outputPath: path.join(root, "self.json"),
        renderManifest: manifestPath,
      }),
    ).rejects.toMatchObject({ code: "PDF_SELF_APPROVAL_FORBIDDEN" });

    // Rejects unresolved items
    const badShardPath = path.join(root, "bad-shard.json");
    await fs.writeFile(
      badShardPath,
      JSON.stringify({
        ...shard1,
        pages: [
          makeScannedPage(1, RENDER_SHA_1, {
            transcription: {
              transcribedBy: "author-01",
              unresolved: [{ reason: "smudged word" }],
            },
          }),
        ],
      }),
    );
    await expect(
      signPdfVerification(badShardPath, {
        verifierId: "verifier-01",
        outputPath: path.join(root, "unres.json"),
        renderManifest: manifestPath,
      }),
    ).rejects.toMatchObject({ code: "PDF_UNRESOLVED_ITEMS" });

    // Sign shard 1 via API and shard 2 via CLI
    const ver1Path = path.join(root, "ver-1.json");
    const ver2Path = path.join(root, "ver-2.json");
    const res1 = await signPdfVerification(shard1Path, {
      verifierId: "verifier-01",
      outputPath: ver1Path,
      renderManifest: manifestPath,
      notes: "Checked preview",
    });
    expect(res1.signedPages).toEqual([1]);
    expect(res1.pageRanges).toBe("1");

    let cliOut = "";
    const cliCode = await runCli(
      [
        "pdf",
        "sign-verification",
        shard2Path,
        "--verifier",
        "verifier-02",
        "--render-manifest",
        manifestPath,
        "--output",
        ver2Path,
        "--json",
      ],
      { stdout: (c) => (cliOut += c), stderr: () => {} },
    );
    expect(cliCode).toBe(0);
    expect(JSON.parse(cliOut).signedPages).toEqual([2]);

    // Merge both shard verifications into whole-book verification
    const mergedPath = path.join(root, "verification.json");
    const mergedRes = await signPdfVerification(ver1Path, {
      verifierId: "merger-01",
      outputPath: mergedPath,
      mergePaths: [ver2Path],
    });
    expect(mergedRes.totalVerifiedPages).toBe(2);
    expect(mergedRes.pageRanges).toBe("1-2");

    // Passes verifyPdfSpecPages and checkPdfSpec cleanly
    const verObj = JSON.parse(await fs.readFile(mergedPath, "utf8"));
    expect(
      verifyPdfSpecPages(spec, {
        verification: verObj,
        renderManifest: manifest,
      }),
    ).toEqual([]);
    const checkRes = await checkPdfSpec(specPath, {
      verification: mergedPath,
      renderManifest: manifestPath,
    });
    expect(checkRes.status).toBe("pass");
    expect(checkRes.errors).toEqual([]);
  });

  it("enforces tilesReviewed when manifest has tiles and accepts --tiles-reviewed all", async () => {
    const root = await makeTempDir();
    const p1 = makeScannedPage(1, RENDER_SHA_1);
    const shardPath = path.join(root, "p0001.json");
    await fs.writeFile(
      shardPath,
      JSON.stringify({
        schemaVersion: PDF_SPEC_SCHEMA_VERSION,
        kind: "quillbind-pdf-page",
        sourceSha256: SRC_SHA,
        page: p1,
      }),
    );
    const tiledManifest = makeManifest(
      [
        {
          page: 1,
          path: "renders/p0001.png",
          sha256: RENDER_SHA_1,
          dpi: 200,
          widthPx: 800,
          heightPx: 1200,
          estimatedImageTokens: 800,
          tiles: [
            {
              id: "p0001-band-01",
              kind: "band",
              path: "tiles/p0001-band-01.webp",
              sha256: "b".repeat(64),
              x: 0,
              y: 0,
              width: 800,
              height: 600,
              normalizedBox: { x: 0, y: 0, width: 1, height: 0.5 },
            },
          ],
        },
      ],
      true,
    );

    await expect(
      signPdfVerification(shardPath, {
        verifierId: "verifier-tiles",
        outputPath: path.join(root, "no-tiles.json"),
        renderManifest: tiledManifest,
      }),
    ).rejects.toMatchObject({ code: "PDF_TILES_NOT_REVIEWED" });

    const okPath = path.join(root, "ok-tiles.json");
    await signPdfVerification(shardPath, {
      verifierId: "verifier-tiles",
      outputPath: okPath,
      renderManifest: tiledManifest,
      tilesReviewed: "all",
    });
    const signed = JSON.parse(await fs.readFile(okPath, "utf8"));
    expect(signed.pages[0].tilesReviewed).toEqual(["p0001-band-01"]);
  });
});

describe("WebP/JPEG tile encoding, previewPath ordering, and compact PDF payloads", () => {
  it("encodes sliced tiles in webp or jpeg when previewFormat is specified", async () => {
    const root = await makeTempDir();
    const pagePng = path.join(root, "p0001.png");
    await sharp({
      create: {
        width: 400,
        height: 600,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png()
      .toFile(pagePng);

    const webpRes = await sliceRenderedPageTiles(
      1,
      pagePng,
      path.join(root, "tiles-webp"),
      { tileMode: "adaptive", previewFormat: "webp" },
    );
    expect(webpRes.tiles).toHaveLength(2);
    expect(webpRes.tiles.every((t) => t.path.endsWith(".webp"))).toBe(true);

    const jpegRes = await sliceRenderedPageTiles(
      1,
      pagePng,
      path.join(root, "tiles-jpg"),
      { tileMode: "adaptive", previewFormat: "jpeg" },
    );
    expect(jpegRes.tiles.every((t) => t.path.endsWith(".jpg"))).toBe(true);
  });

  it("places previewPath before renderPath in shard Markdown frontmatter", () => {
    const page = makeScannedPage(1, RENDER_SHA_1);
    const spec: PdfSpec = {
      schemaVersion: PDF_SPEC_SCHEMA_VERSION,
      kind: "quillbind-pdf-spec",
      source: {
        path: "/tmp/book.pdf",
        sha256: SRC_SHA,
        pdfVersion: "1.7",
        pageCount: 1,
        classification: "scanned",
      },
      metadata: {
        title: "T",
        authors: ["A"],
        language: "en",
        description: "",
        tags: [],
      },
      frontmatter: { includeTitlepage: false, includeColophon: false },
      outline: [],
      shards: [{ id: "s1", pageStart: 1, pageEnd: 1 }],
      pages: [page],
    };
    const md = renderPageDraftToMarkdown(spec, page, {
      page: 1,
      path: "renders/p0001.png",
      previewPath: "renders/previews/p0001.webp",
      sha256: RENDER_SHA_1,
      dpi: 200,
      widthPx: 800,
      heightPx: 1200,
      estimatedImageTokens: 500,
    });
    expect(md.indexOf("previewPath:")).toBeGreaterThan(-1);
    expect(md.indexOf("previewPath:")).toBeLessThan(md.indexOf("renderPath:"));
  });

  it("compacts pdf-check-spec, pdf-init-spec, and pdf inspect outputs in compactPayload", () => {
    const checkCompact = compactPayload({
      operation: "pdf-check-spec",
      status: "pass",
      pageCount: 3,
      pages: [
        { page: 1, errors: [], warnings: [] },
        { page: 2, errors: [], warnings: [{ code: "WARN" }] },
        { page: 3, errors: [], warnings: [] },
      ],
      errors: [],
      warnings: [{ code: "WARN" }],
    }) as Record<string, unknown>;
    expect(checkCompact.cleanPageCount).toBe(2);
    expect(checkCompact.flaggedPages).toEqual([
      { page: 2, errors: [], warnings: [{ code: "WARN" }] },
    ]);
    expect("pages" in checkCompact).toBe(false);

    const initCompact = compactPayload({
      operation: "pdf-init-spec",
      unverifiedPages: [1, 2, 3, 5, 6],
    }) as Record<string, unknown>;
    expect(initCompact.unverifiedPagesCount).toBe(5);
    expect(initCompact.unverifiedPageRanges).toBe("1-3,5-6");

    const inspectCompact = compactPayload({
      pdfVersion: "1.7",
      pages: [{ page: 1 }, { page: 2 }],
      renderedPages: [{ page: 1 }, { page: 2 }],
      images: [{ id: "im1" }],
    }) as Record<string, unknown>;
    expect(inspectCompact.pagesCount).toBe(2);
    expect(inspectCompact.renderedPagesCount).toBe(2);
    expect(inspectCompact.imagesCount).toBe(1);
  });

  it("contains wide inline MathML in PDF-to-EPUB without 320px large QA overflow", async () => {
    const root = await makeTempDir();
    const specPath = path.join(root, "math-spec.json");
    const outEpub = path.join(root, "math.epub");
    const reportsDir = path.join(root, "reports");
    const wideTex = String.raw`\text{效率} = \frac{P}{W} = \text{常数} \times \frac{1}{n^{2/3}}\left(\frac{\sqrt[3]{E}}{\rho}\right)\left(\frac{P^{2/3}}{L^{5/3}}\right)`;
    const spec: PdfSpec = {
      schemaVersion: PDF_SPEC_SCHEMA_VERSION,
      kind: "quillbind-pdf-spec",
      theme: "literature",
      source: {
        path: "/tmp/math.pdf",
        sha256: SRC_SHA,
        pdfVersion: "1.7",
        pageCount: 1,
        classification: "digital",
      },
      metadata: {
        title: "Inline Math Overflow Regression",
        authors: ["Test Author"],
        language: "zh-Hans-CN",
        description: "Test wide inline math containment.",
        tags: [],
        modified: "2026-01-01T00:00:00Z",
      },
      frontmatter: { includeTitlepage: false, includeColophon: false },
      outline: [{ title: "Chapter 1", page: 1, children: [] }],
      shards: [{ id: "s1", pageStart: 1, pageEnd: 1 }],
      pages: [
        {
          page: 1,
          widthPt: 400,
          heightPt: 600,
          rotate: 0,
          classification: "digital",
          ocrTrust: "digital-native",
          blocks: [
            { kind: "heading", level: 1, text: "Chapter 1" },
            {
              kind: "paragraph",
              text: `公式 ${wideTex}`,
              inlines: [
                { kind: "text", text: "公式 " },
                { kind: "math-inline", tex: wideTex, alt: "efficiency" },
              ],
            },
            {
              kind: "paragraph",
              text: "M = 1/2 W(x - x^2/L)",
              inlines: [
                {
                  kind: "math-inline",
                  tex: String.raw`M = \frac{1}{2}W\left(x - \frac{x^2}{L}\right)`,
                  alt: "bending moment",
                },
              ],
            },
          ],
          footnotes: [],
        },
      ],
    };
    await fs.writeFile(specPath, JSON.stringify(spec, null, 2));
    const built = await buildEpubFromPdfSpec(specPath, outEpub, {
      reports: reportsDir,
      release: true,
    });
    expect(built.status).toBe("pass");
  }, 60000);

  it("passes DAISY Ace 1.4.6 in pdf build-epub --release with colophon, pagebreaks, repeated region labels, and empty table headers", async () => {
    const root = await makeTempDir();
    const specPath = path.join(root, "ace-spec.json");
    const outEpub = path.join(root, "ace-check.epub");
    const reportsDir = path.join(root, "reports");
    const spec: PdfSpec = {
      schemaVersion: PDF_SPEC_SCHEMA_VERSION,
      kind: "quillbind-pdf-spec",
      theme: "technical",
      source: {
        path: "/tmp/ace-check.pdf",
        sha256: SRC_SHA,
        pdfVersion: "1.7",
        pageCount: 1,
        classification: "digital",
      },
      metadata: {
        title: "Ace Compliance Regression",
        authors: ["Test Author"],
        language: "zh-Hans-CN",
        description: "Verify DAISY Ace compliance on PDF-to-EPUB release.",
        publisher: "Test Press",
        isbn: "978-7-115-46080-6",
        tags: [],
        modified: "2026-01-01T00:00:00Z",
      },
      frontmatter: { includeTitlepage: true, includeColophon: true },
      outline: [{ title: "Chapter 1", page: 1, children: [] }],
      shards: [{ id: "s1", pageStart: 1, pageEnd: 1 }],
      pages: [
        {
          page: 1,
          widthPt: 400,
          heightPt: 600,
          rotate: 0,
          classification: "digital",
          ocrTrust: "digital-native",
          blocks: [
            { kind: "heading", level: 1, text: "Chapter 1" },
            {
              kind: "table",
              caption: "运动分析",
              head: [
                [
                  { text: "", header: true },
                  { text: "关节", header: true },
                  {
                    text: "E/ρ",
                    header: true,
                    inlines: [
                      {
                        kind: "math-inline",
                        tex: String.raw`E/\rho`,
                        alt: "E/ρ",
                      },
                    ],
                  },
                ],
              ],
              body: [[{ text: "动作" }, { text: "髋关节" }, { text: "1.0" }]],
            },
            {
              kind: "table",
              caption: "运动分析",
              head: [
                [
                  { text: "指标", header: true },
                  { text: "数值", header: true },
                ],
              ],
              body: [[{ text: "负荷" }, { text: "10 kg" }]],
            },
            { kind: "math-block", tex: "F = ma", alt: "公式" },
            { kind: "math-block", tex: "E = mc^2", alt: "公式" },
          ],
          footnotes: [],
        },
      ],
    };
    await fs.writeFile(specPath, JSON.stringify(spec, null, 2));
    const built = await buildEpubFromPdfSpec(specPath, outEpub, {
      reports: reportsDir,
      release: true,
    });
    expect(built.status).toBe("pass");
    expect((built as Record<string, unknown>).ace).toMatchObject({
      status: "pass",
      failures: 0,
    });
  }, 60000);
});
