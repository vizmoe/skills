import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import {
  PDF_SPEC_SCHEMA_VERSION,
  type PdfRenderManifest,
  type PdfSpec,
  type PdfSpecPage,
} from "../packages/core/src/pdf-model.js";
import {
  assertReadableTextEquivalent,
  checkPdfChapter,
} from "../packages/core/src/pdf/chapter-check.js";
import {
  renderInlinesToMarkdown,
  renderPageDraftToMarkdown,
} from "../packages/core/src/pdf/shard-md-render.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

const SHA = "a".repeat(64);

function makeBasePage(overrides: Partial<PdfSpecPage> = {}): PdfSpecPage {
  return {
    page: 1,
    classification: "digital",
    ocrTrust: "digital-native",
    widthPt: 595,
    heightPt: 842,
    rotate: 0,
    blocks: [
      { kind: "heading", level: 1, text: "Chapter One" },
      { kind: "paragraph", text: "First paragraph body." },
    ],
    footnotes: [],
    ...overrides,
  };
}

function makeSpec(
  sourcePath: string,
  pages: PdfSpecPage[],
  overrides: Partial<PdfSpec> = {},
): PdfSpec {
  return {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-spec",
    theme: "literature",
    source: {
      path: sourcePath,
      sha256: SHA,
      pdfVersion: "1.7",
      pageCount: pages.length,
      classification: "digital",
    },
    metadata: {
      title: "Sample Book",
      authors: ["Author One"],
      language: "en",
      description: "Test description",
      tags: ["fiction"],
    },
    frontmatter: {
      includeTitlepage: false,
      includeColophon: false,
    },
    outline: [],
    shards: [{ id: "s1", pageStart: 1, pageEnd: Math.max(1, pages.length) }],
    pages,
    ...overrides,
  };
}

describe("renderInlinesToMarkdown and renderPageDraftToMarkdown", () => {
  it("renders all inline run kinds and styling combinations", () => {
    expect(renderInlinesToMarkdown(undefined, "fallback")).toBe("fallback");
    expect(renderInlinesToMarkdown([], "fallback")).toBe("fallback");

    const rendered = renderInlinesToMarkdown(
      [
        {
          kind: "text",
          text: "x",
          code: true,
          bold: true,
          italic: true,
          sup: true,
          sub: true,
        },
        { kind: "ruby", base: "漢字", rt: "かんじ" },
        { kind: "math-inline", tex: "a^2+b^2", alt: "a2+b2" },
        { kind: "math-inline", alt: "fallback-math" },
        { kind: "noteref", id: "fn1", label: "1" },
      ],
      "ignored",
    );
    expect(rendered).toBe(
      ':sub[:sup[***`x`***]]:ruby[漢字]{reading="かんじ"}$a^2+b^2$$fallback-math$[^fn1]',
    );
  });

  it("renders frontmatter, every block kind, paragraph directives, and footnotes", () => {
    const page = makeBasePage({
      sectionId: "sec-1",
      transcription: { transcribedBy: "agent-1", unresolved: [] },
      blocks: [
        {
          kind: "heading",
          level: 2,
          text: "Heading",
          subtitle: "Sub",
          byline: "By Author",
        },
        {
          kind: "paragraph",
          text: "Voice paragraph",
          voice: "quote",
          align: "center",
          continueFromPrevPage: true,
          stitchTarget: "p-prev",
          gapBefore: 2,
          stitchWithNextPage: true,
          id: "p-next",
        },
        {
          kind: "paragraph",
          text: "Aligned paragraph",
          align: "right",
          continueFromPrevPage: false,
          gapBefore: true,
          stitchWithNextPage: false,
        },
        {
          kind: "paragraph",
          text: "Continued without target",
          continueFromPrevPage: true,
          stitchWithNextPage: true,
        },
        { kind: "math-block", tex: "E = mc^2", alt: "E=mc^2" },
        { kind: "math-block", alt: "alt-only-math" },
        {
          kind: "figure",
          src: "images/fig1.png",
          alt: "Diagram",
          caption: "Figure 1",
        },
        {
          kind: "list",
          ordered: true,
          items: [
            "plain item",
            {
              text: "styled",
              inlines: [{ kind: "text", text: "styled", bold: true }],
            },
          ],
        },
        { kind: "list", ordered: false, items: ["bullet"] },
        { kind: "hr" },
        {
          kind: "table",
          caption: "Data",
          head: [[{ text: "A" }, { text: "B" }]],
          body: [[{ text: "1" }, { text: "2" }]],
        },
      ],
      footnotes: [
        { id: "n1", label: "1", text: "First note" },
        {
          id: "n2",
          label: "2",
          text: "Continued note",
          continueFromPrevPage: true,
        },
      ],
    });
    const spec = makeSpec("/tmp/source.pdf", [page]);
    const manifestPage: PdfRenderManifest["pages"][number] = {
      page: 1,
      path: "renders/p001.png",
      sha256: SHA,
      dpi: 200,
      widthPx: 1000,
      heightPx: 1400,
      estimatedImageTokens: 500,
      previewPath: "renders/p001.webp",
      complexityTier: "dense",
      tiles: [
        {
          id: "t1",
          kind: "band",
          path: "renders/p001-t1.png",
          sha256: SHA,
          x: 0,
          y: 0,
          width: 1000,
          height: 700,
          normalizedBox: { x: 0, y: 0, width: 1, height: 0.5 },
        },
      ],
    };

    const md = renderPageDraftToMarkdown(spec, page, manifestPage);
    expect(md).toContain('renderPath: "renders/p001.png"');
    expect(md).toContain('previewPath: "renders/p001.webp"');
    expect(md).toContain('complexityTier: "dense"');
    expect(md).toContain('sectionId: "sec-1"');
    expect(md).toContain("::subtitle[Sub]");
    expect(md).toContain("::byline[By Author]");
    expect(md).toContain('::continue-prev{target="p-prev"}');
    expect(md).toContain('::gap{lines="2"}');
    expect(md).toContain(':::voice{kind="quote" align="center"}');
    expect(md).toContain('::stitch-next{id="p-next"}');
    expect(md).toContain("::no-continue-prev");
    expect(md).toContain("::gap\n");
    expect(md).toContain(':::align{to="right"}');
    expect(md).toContain("::no-stitch-next");
    expect(md).toContain("E = mc^2");
    expect(md).toContain("alt-only-math");
    expect(md).toContain(
      '::figure[Figure 1]{src="images/fig1.png" alt="Diagram"}',
    );
    expect(md).toContain("1. plain item");
    expect(md).toContain("2. **styled**");
    expect(md).toContain("- bullet");
    expect(md).toContain("```json table");
    expect(md).toContain("[^n1]: First note");
    expect(md).toContain(
      '::footnote-continue[Continued note]{id="n2" label="2"}',
    );

    const unverifiedPage = makeBasePage({
      classification: "scanned",
      ocrTrust: "none",
    });
    const omitted = renderPageDraftToMarkdown(
      makeSpec("/tmp/source.pdf", [unverifiedPage]),
      unverifiedPage,
    );
    expect(omitted).not.toContain("Chapter One");

    const included = renderPageDraftToMarkdown(
      makeSpec("/tmp/source.pdf", [unverifiedPage]),
      unverifiedPage,
      undefined,
      { includeOcrDraft: true },
    );
    expect(included).toContain("# Chapter One");
  });
});

describe("assertReadableTextEquivalent and checkPdfChapter", () => {
  it("compares XHTML readable text while ignoring style, script, and pagebreak nodes", () => {
    const before = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body><style>.a{color:red}</style><p>Hello <span epub:type="pagebreak">1</span> world</p></body></html>`;
    const afterSame = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body><script>void 0</script><div class="wrap"><p>Hello   world</p></div></body></html>`;
    const afterDiff = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Hello there</p></body></html>`;

    expect(assertReadableTextEquivalent(before, afterSame)).toEqual({
      equivalent: true,
      beforeText: "Hello world",
      afterText: "Hello world",
    });
    const diff = assertReadableTextEquivalent(before, afterDiff);
    expect(diff.equivalent).toBe(false);
    expect(diff.firstDiffIndex).toBe(6);
  });

  it("checks chapters, wide tables, figures, missing assets, and selection errors", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qb-chcheck-"));
    tempDirs.push(dir);
    const pngPath = path.join(dir, "fig.png");
    const noExtPath = path.join(dir, "fig-noext");
    const svgPath = path.join(dir, "fig.svg");
    const pngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: "#ffffff" },
    })
      .png()
      .toBuffer();
    await fs.writeFile(pngPath, pngBuf);
    await fs.writeFile(noExtPath, pngBuf);
    await fs.writeFile(
      svgPath,
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
      "utf8",
    );

    const wideRow = Array.from({ length: 8 }, (_, i) => ({
      text: `Column ${i + 1}`,
    }));
    const spec = makeSpec(
      path.join(dir, "source.pdf"),
      [
        makeBasePage({
          page: 1,
          blocks: [
            { kind: "heading", level: 1, text: "Chapter 1" },
            {
              kind: "paragraph",
              text: "See note",
              inlines: [
                { kind: "text", text: "See note " },
                { kind: "noteref", id: "fn1", label: "1" },
              ],
            },
            { kind: "math-block", tex: "x + y = z", alt: "x+y=z" },
            { kind: "figure", src: "fig.png", alt: "PNG fig" },
            { kind: "figure", src: "fig.png", alt: "Reused PNG" },
            { kind: "figure", src: "fig-noext", alt: "No-ext PNG" },
            { kind: "figure", src: "fig.svg", alt: "SVG fig" },
            {
              kind: "table",
              caption: "Wide Table",
              head: [wideRow],
              body: [wideRow],
            },
          ],
          footnotes: [{ id: "fn1", label: "1", text: "Footnote body." }],
        }),
        makeBasePage({
          page: 2,
          blocks: [
            { kind: "heading", level: 1, text: "Chapter 2" },
            { kind: "figure", src: "missing.png", alt: "Missing" },
          ],
        }),
      ],
      {
        metadata: {
          title: "Check Book",
          authors: ["Author"],
          language: "invalid!!lang",
          description: "Desc",
          tags: [],
        },
      },
    );

    const specPath = path.join(dir, "spec.json");
    await fs.writeFile(specPath, JSON.stringify(spec), "utf8");

    const ch1 = await checkPdfChapter(specPath, { chapter: 1 });
    expect(ch1.status).toBe("pass");
    expect(ch1.chaptersChecked).toHaveLength(1);
    expect(ch1.chaptersChecked[0]!.hasMath).toBe(true);
    expect(ch1.chaptersChecked[0]!.tableCount).toBe(1);
    expect(
      ch1.warnings.some((w) => w.code === "PDF_WIDE_TABLE_OVERFLOW_RISK"),
    ).toBe(true);

    const ch2 = await checkPdfChapter(spec, { pages: "2" });
    expect(ch2.status).toBe("fail");
    expect(ch2.errors.some((e) => e.code === "PDF_FIGURE_ASSET_MISSING")).toBe(
      true,
    );

    await expect(checkPdfChapter(spec, { chapter: 9 })).rejects.toThrow(
      /out of range/u,
    );
    await expect(checkPdfChapter(spec, { pages: "99" })).rejects.toThrow(
      /out of bounds/u,
    );
    await expect(
      checkPdfChapter(
        { ...spec, source: { ...spec.source, pageCount: 5 } },
        { pages: "4" },
      ),
    ).rejects.toThrow(/No pages matched/u);

    const ch1WithQa = await checkPdfChapter(specPath, {
      chapter: 1,
      qa: true,
    });
    expect(ch1WithQa.qa).toBeDefined();
    expect(["pass", "not-run"]).toContain(ch1WithQa.qa!.status);
  });
});
