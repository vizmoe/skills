import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { formats } from "../packages/core/src/index.js";
import { sha256 } from "../packages/core/src/hash.js";
import { json } from "../packages/core/src/json.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  type PdfSpec,
} from "../packages/core/src/pdf-model.js";
import {
  assertReadableTextEquivalent,
  checkPdfChapter,
  checkPdfSpec,
  compilePdfPageMarkdown,
  isSuspectCurrencyMath,
  validatePdfShard,
} from "../packages/core/src/pdf-shard.js";
import { run } from "../packages/core/src/process.js";
import { repoRoot } from "../packages/core/src/runtime.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-shift-left-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })),
  );
});

const cliPath = path.join(repoRoot, "packages/cli/src/index.ts");
const invokeCli = (args: string[]) =>
  run(process.execPath, ["--import", "tsx", cliPath, ...args], {
    cwd: repoRoot,
  });

function makeBaseSpec(
  pages: PdfSpec["pages"],
  sourcePath = "/tmp/shift-left.pdf",
): PdfSpec {
  return {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-spec",
    source: {
      path: sourcePath,
      sha256: "a".repeat(64),
      pdfVersion: "1.4",
      pageCount: pages.length,
      classification: "digital",
    },
    metadata: {
      title: "Shift-Left QA Book",
      authors: ["Test Author"],
      language: "en",
      description: "Test spec for shift-left validation.",
      tags: [],
      modified: "2026-01-01T00:00:00Z",
    },
    frontmatter: {
      titlepage: { title: "Shift-Left QA Book", authors: ["Test Author"] },
      includeTitlepage: true,
      includeColophon: false,
    },
    outline: [],
    shards: [
      { id: "shard-01", pageStart: 1, pageEnd: Math.max(1, pages.length) },
    ],
    pages,
  };
}

describe("Shift-left shard linting, cached/prioritized check-spec, and check-chapter", () => {
  it("catches invalid TeX, currency $, lists in :::voice, figure caption formatting, ratio colons, charset, assets, and stitch symmetry in validate-shard", async () => {
    const root = await makeTempDir();
    const shardsDir = path.join(root, "shards");
    await fs.mkdir(shardsDir, { recursive: true });

    // Unit check for currency math heuristic (positive and negative cases)
    expect(isSuspectCurrencyMath("50 and sell at ")).toBe(true);
    expect(isSuspectCurrencyMath("10 million to 20")).toBe(true);
    expect(isSuspectCurrencyMath("a^2 + b^2 = c^2")).toBe(false);
    expect(isSuspectCurrencyMath("\\frac{1}{2} + x")).toBe(false);

    // Create one real PNG asset for positive check
    const okImg = path.join(shardsDir, "ok.png");
    await sharp({
      create: {
        width: 40,
        height: 40,
        channels: 3,
        background: { r: 200, g: 200, b: 200 },
      },
    })
      .png()
      .toFile(okImg);

    const p1 = path.join(shardsDir, "p0001.md");
    await fs.writeFile(
      p1,
      [
        "---",
        "page: 1",
        'transcribedBy: "worker-a"',
        "---",
        "",
        "Buy at $50 and sell at $60 for quick profit.",
        "",
        "Ratio P:E stays stable, and valid math $a^2 + b^2 = c^2$ passes.",
        "",
        "Broken TeX: $\\frac{1{2}$",
        "",
        "Kangxi radical ⽂ and replacement \uFFFD detected.",
        "",
        ':::voice{kind="quote"}',
        "- list inside voice must fail",
        ":::",
        "",
        '::figure[Caption with *emphasis* and `code`]{src="./ok.png" alt="ok"}',
        "",
        '::figure[Missing asset]{src="./missing-fig.png" alt="missing"}',
        "",
        "Trailing paragraph stitched without continuation.",
        "",
        "::stitch-next",
        "",
      ].join("\n"),
    );

    const p2 = path.join(shardsDir, "p0002.md");
    await fs.writeFile(
      p2,
      [
        "---",
        "page: 2",
        'transcribedBy: "worker-a"',
        "---",
        "",
        "Standalone page without continue-prev.",
        "",
        "::no-stitch-next",
        "",
      ].join("\n"),
    );

    const p3 = path.join(shardsDir, "p0003.md");
    await fs.writeFile(
      p3,
      [
        "---",
        "page: 3",
        'transcribedBy: "worker-a"',
        "---",
        "",
        '::continue-prev{target="nonexistent-id"}',
        "",
        "Continuation pointing to a missing target id.",
        "",
      ].join("\n"),
    );

    const res = await validatePdfShard(shardsDir);
    expect(res.status).toBe("fail");
    const codes = new Set(res.diagnostics.map((d) => d.code));
    expect(codes.has("PDF_MD_SUSPECT_CURRENCY_MATH")).toBe(true);
    expect(codes.has("PDF_MD_RATIO_COLON_COLLISION")).toBe(true);
    expect(codes.has("MATH_CONVERSION")).toBe(true);
    expect(codes.has("PDF_SHARD_CHARSET_ANOMALY")).toBe(true);
    expect(codes.has("PDF_MD_VOICE_UNSUPPORTED_CHILD")).toBe(true);
    expect(codes.has("PDF_MD_FIGURE_CAPTION_FORMATTING")).toBe(true);
    expect(codes.has("PDF_FIGURE_ASSET_MISSING")).toBe(true);
    expect(codes.has("STITCH_ASYMMETRIC")).toBe(true);
    expect(codes.has("STITCH_ORPHAN_TARGET")).toBe(true);

    // Ratio-colon warning still preserves ":E" text in compiled paragraph
    const ratioCompiled = compilePdfPageMarkdown(
      "---\npage: 1\n---\n\nRatio P:E holds.\n",
      "ratio.md",
    );
    expect(ratioCompiled.blocks[0]).toMatchObject({
      kind: "paragraph",
      text: "Ratio P:E holds.",
    });
    expect(
      ratioCompiled.diagnostics.some(
        (d) =>
          d.code === "PDF_MD_RATIO_COLON_COLLISION" && d.severity === "warning",
      ),
    ).toBe(true);

    // Clean multi-page symmetric stitch passes with zero errors/warnings
    const cleanDir = path.join(root, "clean-shards");
    await fs.mkdir(cleanDir, { recursive: true });
    await fs.writeFile(
      path.join(cleanDir, "p0001.md"),
      '---\npage: 1\ntranscribedBy: "w"\n---\n\nFirst half of paragraph\n\n::stitch-next{id="p1-end"}\n',
    );
    await fs.writeFile(
      path.join(cleanDir, "p0002.md"),
      '---\npage: 2\ntranscribedBy: "w"\n---\n\n::continue-prev{target="p1-end"}\n\nsecond half of paragraph.\n',
    );
    const cleanRes = await validatePdfShard(cleanDir);
    expect(cleanRes.status).toBe("pass");
    expect(cleanRes.diagnostics).toEqual([]);
  });

  it("reuses cached inkStats, fixes wrapped-line drift, aggregates ocrDiffSummary, ranks priorityFindings, and filters --pages", async () => {
    const root = await makeTempDir();
    const prose600 = "This is a clean full paragraph of book prose. ".repeat(
      14,
    );
    const renderSha = sha256("synthetic-render");

    const spec = makeBaseSpec([
      {
        // Page 1: 24 visual lines (~720 chars) grouped into 2 prose paragraphs -> zero false-positive LINE_COUNT_DRIFT!
        // Also has high rawOcrDraft edit distance (should aggregate into ocrDiffSummary, NOT spam priorityFindings).
        page: 1,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "scanned",
        ocrTrust: "unverified-embedded",
        render: {
          path: path.join(root, "nonexistent-cached.png"),
          sha256: renderSha,
          dpi: 300,
        },
        inkStats: {
          projectionLineCount: 24,
          estimatedChars: 720,
          inkRatio: 0.09,
          renderSha256: renderSha,
        },
        rawOcrDraft: "garbled embedded ocr gibberish xyz 12345",
        blocks: [
          { kind: "paragraph", text: prose600.slice(0, 360) },
          { kind: "paragraph", text: prose600.slice(360) },
        ],
        footnotes: [],
      },
      {
        // Page 2: real severe truncation + dropped negative sign + broken table grid
        page: 2,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "scanned",
        ocrTrust: "unverified-embedded",
        inkStats: {
          projectionLineCount: 20,
          estimatedChars: 600,
          inkRatio: 0.1,
        },
        rawOcrDraft: "Net quarterly return was -15 percent for this strategy.",
        blocks: [
          {
            kind: "paragraph",
            text: "Net quarterly return was 15 percent for this strategy.",
          },
          {
            kind: "table",
            caption: "Broken Grid",
            head: [
              [
                { text: "A", header: true },
                { text: "B", header: true },
              ],
            ],
            body: [[{ text: "only-one-col" }]],
          },
        ],
        footnotes: [],
      },
    ]);

    const fullReport = await checkPdfSpec(spec);
    expect(fullReport.status).toBe("fail");

    // Page 1 reused cached inkStats without PNG decode & has NO false-positive line-count drift
    const p1 = fullReport.pages[0]!;
    expect(p1.projectionLineCount).toBe(24);
    expect(p1.estimatedCharsFromInk).toBe(720);
    expect(p1.estimatedWrappedLines).toBeGreaterThanOrEqual(18);
    expect(p1.warnings.some((w) => w.code === "PDF_QA_LINE_COUNT_DRIFT")).toBe(
      false,
    );

    // Page 2 caught real line/char drift, dropped minus sign, and table grid error
    const p2 = fullReport.pages[1]!;
    expect(p2.warnings.some((w) => w.code === "PDF_QA_LINE_COUNT_DRIFT")).toBe(
      true,
    );
    expect(p2.warnings.some((w) => w.code === "PDF_QA_CHAR_COUNT_DRIFT")).toBe(
      true,
    );
    expect(
      p2.warnings.some((w) => w.code === "PDF_QA_NUMERIC_SIGN_ANOMALY"),
    ).toBe(true);
    expect(p2.errors.some((e) => e.code === "PDF_TABLE_GRID_INVALID")).toBe(
      true,
    );

    // Book-level ocrDiffSummary aggregates noisy OCR diff and excludes it from priorityFindings
    expect(fullReport.ocrDiffSummary).toBeDefined();
    expect(fullReport.ocrDiffSummary!.pagesCompared).toBe(2);
    expect(fullReport.ocrDiffSummary!.highDiffPageCount).toBe(1);
    expect(fullReport.ocrDiffSummary!.samplePages).toEqual([1]);

    const findings = fullReport.priorityFindings ?? [];
    expect(findings.length).toBeGreaterThanOrEqual(3);
    expect(findings[0]!.priority).toBe("critical");
    expect(findings[0]!.code).toBe("PDF_TABLE_GRID_INVALID");
    expect(findings.some((f) => f.code === "PDF_QA_OCR_DIFF_HIGH")).toBe(false);

    // Incremental --pages filtering checks only page 1 (which has zero errors)
    const specPath = path.join(root, "spec.json");
    await json(specPath, spec);
    const cliPage1 = await invokeCli([
      "pdf",
      "check-spec",
      specPath,
      "--pages",
      "1",
      "--json",
    ]);
    expect(cliPage1.exitCode, cliPage1.stderr).toBe(0);
    const parsedPage1 = JSON.parse(cliPage1.stdout) as {
      status: string;
      pageCount: number;
    };
    expect(parsedPage1.status).toBe("pass");
    expect(parsedPage1.pageCount).toBe(1);
  });

  it("compiles chapters in check-chapter with wide-table/math/footnote/QA checks and verifies readable-text equivalence", async () => {
    const root = await makeTempDir();
    expect(formats.pdfInputModes).toContain("check-chapter");

    // 1. Deterministic readable-text equivalence helper
    const xhtmlBefore =
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>T</title></head><body><span epub:type="pagebreak" title="1"/><p>Hello   world.</p></body></html>';
    const xhtmlLayoutOnly =
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>T</title><style>p{margin:0}</style></head><body><div class="wrap"><p class="opening">Hello world.</p></div></body></html>';
    const xhtmlChanged =
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>T</title></head><body><p>Hello worlds.</p></body></html>';
    expect(
      assertReadableTextEquivalent(xhtmlBefore, xhtmlLayoutOnly).equivalent,
    ).toBe(true);
    const diffRes = assertReadableTextEquivalent(xhtmlBefore, xhtmlChanged);
    expect(diffRes.equivalent).toBe(false);
    expect(diffRes.firstDiffIndex).toBe(11);

    // 2. Two-chapter spec: Ch 1 has a clean wide 8-col table + math + footnote; Ch 2 has broken TeX
    const wideHeaders = Array.from({ length: 8 }, (_, i) => ({
      text: `Col ${i + 1}`,
      header: true,
    }));
    const wideRow = Array.from({ length: 8 }, (_, i) => ({
      text: `Val ${i + 1}`,
    }));
    const spec = makeBaseSpec([
      {
        page: 1,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: [
          { kind: "heading", level: 1, text: "Chapter 1 Tables and Math" },
          {
            kind: "paragraph",
            text: "Formula and note.",
            inlines: [
              { kind: "text", text: "Formula " },
              {
                kind: "math-inline",
                tex: "x^2 + y^2 = z^2",
                alt: "x^2+y^2=z^2",
              },
              { kind: "text", text: " and note" },
              { kind: "noteref", id: "p1-1", label: "1" },
              { kind: "text", text: "." },
            ],
          },
          {
            kind: "table",
            caption: "Wide Summary Table",
            head: [wideHeaders],
            body: [wideRow],
          },
        ],
        footnotes: [
          { id: "p1-1", label: "1", text: "Valid chapter footnote." },
        ],
      },
      {
        page: 2,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: [
          { kind: "heading", level: 1, text: "Chapter 2 Broken Math" },
          { kind: "math-block", tex: "\\frac{1{2}", alt: "broken" },
        ],
        footnotes: [],
      },
    ]);

    const specPath = path.join(root, "chapters.spec.json");
    await json(specPath, spec);

    // Check Chapter 1 with Chromium --qa via CLI
    const ch1Cli = await invokeCli([
      "pdf",
      "check-chapter",
      specPath,
      "--chapter",
      "1",
      "--qa",
      "--json",
    ]);
    expect(ch1Cli.exitCode, ch1Cli.stderr).toBe(0);
    const ch1Report = JSON.parse(ch1Cli.stdout) as Awaited<
      ReturnType<typeof checkPdfChapter>
    >;
    expect(ch1Report.status).toBe("pass");
    expect(ch1Report.chaptersChecked).toHaveLength(1);
    expect(ch1Report.chaptersChecked[0]!.hasMath).toBe(true);
    expect(ch1Report.chaptersChecked[0]!.tableCount).toBe(1);
    expect(ch1Report.chaptersChecked[0]!.footnoteCount).toBe(1);
    expect(ch1Report.chaptersChecked[0]!.readableTextSha256).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(
      ch1Report.warnings.some((w) => w.code === "PDF_WIDE_TABLE_OVERFLOW_RISK"),
    ).toBe(true);
    expect(ch1Report.qa).toBeDefined();
    expect(["pass", "not-run"]).toContain(ch1Report.qa!.status);

    // Check Chapter 2 catches MATH_CONVERSION as a structured error
    const ch2Report = await checkPdfChapter(specPath, { chapter: 2 });
    expect(ch2Report.status).toBe("fail");
    expect(ch2Report.errors.some((e) => e.code === "MATH_CONVERSION")).toBe(
      true,
    );
  }, 90_000);
});
