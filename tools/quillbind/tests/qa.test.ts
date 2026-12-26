import { expect, it } from "vitest";
import { paginationPreservesContent, runQa } from "../packages/core/src/qa.js";
import {
  planQa,
  sourceQaDocuments,
  inspectedQaDocuments,
} from "../packages/core/src/qa-plan.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { candidate, copyBook } from "./helpers.js";
import { openBook } from "../packages/core/src/config.js";
import { preflightBook } from "../packages/core/src/preflight.js";
import { inspectBytes } from "../packages/core/src/epub.js";
import { readingCss } from "../packages/core/src/repair-reflow.js";
import { pack } from "../packages/core/src/zip.js";

it.each(["horizontal-tb", "vertical-rl"] as const)(
  "matches source and packaged QA strata, including generated front matter (%s)",
  async (writingMode) => {
    const root = await copyBook("technical");
    try {
      const { config } = await openBook(root);
      config.writingMode = writingMode;
      config.direction = "rtl";
      config.cover = { path: "assets/images/flow.svg" };
      await fs.writeFile(path.join(root, "book.yaml"), JSON.stringify(config));
      const preflight = await preflightBook(root);
      const packaged = inspectBytes(await candidate(root));
      expect(inspectedQaDocuments(packaged)).toEqual(
        sourceQaDocuments(preflight.documents, true),
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it("projects exhaustive large-book costs and retains a bounded set of passing screenshots", () => {
  const documents = Array.from({ length: 302 }, (_, index) => ({
    path: `chapter-${index}.xhtml`,
    features: [],
  }));
  const full = planQa(documents);
  expect(full).toMatchObject({
    strategy: "full",
    cases: 5134,
    matrixCases: 4832,
    paginationCases: 302,
    fullMatrixDocuments: 302,
  });
  expect(full.screenshots).toMatchObject({
    policy: "failures-only",
    passing: 0,
  });
  expect(
    planQa(documents, { screenshots: "failures-and-samples" }).screenshots,
  ).toMatchObject({
    policy: "failures-and-samples",
    passing: 12,
  });
  expect(planQa(documents, { screenshots: "all" }).screenshots.passing).toBe(
    4832,
  );
  const sampled = planQa(documents, { coverage: "stratified" });
  expect(sampled).toMatchObject({ cases: 1654, fullMatrixDocuments: 12 });
  expect(
    sampled.assignments.every((document) => document.modes.includes("default")),
  ).toBe(true);
  expect(planQa(documents, { coverage: "stratified" })).toEqual(sampled);
});

it("adds rare layout strata to the reading-order sample and records their selection", () => {
  const documents = Array.from({ length: 300 }, (_, index) => ({
    path: `chapter-${index}.xhtml`,
    features: index === 23 ? ["table", "math", "rtl"] : [],
  }));
  const plan = planQa(documents, { coverage: "stratified" });
  const rare = plan.assignments[23];
  expect(rare.modes).toEqual(["default", "large", "dark", "grayscale"]);
  expect(rare.reasons).toEqual(
    expect.arrayContaining([
      "first/middle/last: table",
      "first/middle/last: math",
      "first/middle/last: rtl",
    ]),
  );
  expect(plan.fullMatrixDocuments).toBe(13);
  expect(
    plan.assignments.filter((document) => document.screenshotSample),
  ).toHaveLength(3);
  expect(() => planQa(documents, { coverage: "unknown" as never })).toThrow(
    expect.objectContaining({ code: "QA_OPTIONS" }),
  );
});

it("accepts a visible image-only cover without requiring duplicate title text", () => {
  expect(
    paginationPreservesContent("", "", {
      hiddenText: 0,
      fragments: 0,
      images: 1,
      hiddenImages: 0,
    }),
  ).toBe(true);
});

it("rejects an empty or invisible cover", () => {
  for (const [images, hiddenImages] of [
    [0, 0],
    [1, 1],
  ])
    expect(
      paginationPreservesContent("", "", {
        hiddenText: 0,
        fragments: 0,
        images,
        hiddenImages,
      }),
    ).toBe(false);
});

it("still requires chapter text and images to survive pagination", () => {
  const visible = { hiddenText: 0, fragments: 1, images: 1, hiddenImages: 0 };
  expect(paginationPreservesContent("Chapter", "Chapter", visible)).toBe(true);
  expect(paginationPreservesContent("Chapter", "", visible)).toBe(false);
  for (const change of [
    { hiddenText: 1 },
    { fragments: 0 },
    { hiddenImages: 1 },
  ])
    expect(
      paginationPreservesContent("Chapter", "Chapter", {
        ...visible,
        ...change,
      }),
    ).toBe(false);
});

function buildNestedNavOverflowEpub(css: string): Buffer {
  const navXhtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en" xml:lang="en">
<head><title>Contents</title><link rel="stylesheet" type="text/css" href="styles/book.css"/></head>
<body>
  <main>
    <nav epub:type="toc" role="doc-toc" aria-label="Table of Contents">
      <h1>Contents</h1>
      <ol>
        <li>
          <a href="text/ch-001.xhtml">Chapter 1: Tool Architecture</a>
          <ol>
            <li>
              <a href="text/ch-001.xhtml#s1">AskUserQuestion / Fan-out-and-synthesize</a>
            </li>
          </ol>
        </li>
      </ol>
    </nav>
  </main>
</body>
</html>`;

  const ch1Xhtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en" xml:lang="en">
<head><title>Chapter 1</title><link rel="stylesheet" type="text/css" href="../styles/book.css"/></head>
<body>
  <main>
    <h1>Chapter 1: Tool Architecture</h1>
    <h2 id="s1">AskUserQuestion</h2>
    <p>Reflowable prose wraps cleanly across narrow viewports at 200 percent zoom.</p>
  </main>
</body>
</html>`;

  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0" unique-identifier="uid" xml:lang="en">
  <metadata>
    <dc:identifier id="uid">urn:uuid:22222222-3333-4444-8555-666666666666</dc:identifier>
    <dc:title>Nested Nav Wrap Test</dc:title>
    <dc:language>en</dc:language>
    <dc:creator>Test Author</dc:creator>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
    <meta property="schema:accessMode">textual</meta>
    <meta property="schema:accessModeSufficient">textual</meta>
    <meta property="schema:accessibilityFeature">tableOfContents</meta>
    <meta property="schema:accessibilityHazard">none</meta>
    <meta property="schema:accessibilitySummary">Nested navigation overflow regression fixture.</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles/book.css" media-type="text/css"/>
    <item id="ch1" href="text/ch-001.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="nav"/>
    <itemref idref="ch1"/>
  </spine>
</package>`;

  return pack(
    new Map<string, Uint8Array>([
      ["mimetype", Buffer.from("application/epub+zip")],
      [
        "META-INF/container.xml",
        Buffer.from(
          `<?xml version="1.0" encoding="utf-8"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
        ),
      ],
      ["EPUB/package.opf", Buffer.from(opf)],
      ["EPUB/nav.xhtml", Buffer.from(navXhtml)],
      ["EPUB/styles/book.css", Buffer.from(css)],
      ["EPUB/text/ch-001.xhtml", Buffer.from(ch1Xhtml)],
    ]),
    1735689600,
  );
}

it("preserves overflow-wrap: anywhere over word-wrap: break-word in QA 200% zoom and repair reflow CSS", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-qa-wrap-"));
  try {
    const authorCss = `
      body { overflow-wrap: break-word; }
      a { overflow-wrap: anywhere; }
      nav ol { padding-inline-start: 1.5em; }
      nav a { display: inline-block; padding-block: 0.3em; }
    `;
    const preserveEpub = path.join(root, "preserve-styles.epub");
    await fs.writeFile(preserveEpub, buildNestedNavOverflowEpub(authorCss));
    const preserveReport = await runQa(preserveEpub, {
      preserveSourceStyles: true,
      reports: path.join(root, "reports-preserve"),
    });
    expect(
      preserveReport.diagnostics.filter((d) => d.code === "QA_OVERFLOW"),
    ).toEqual([]);
    expect(preserveReport.status).toBe("pass");

    const reflowEpub = path.join(root, "reflow-css.epub");
    await fs.writeFile(reflowEpub, buildNestedNavOverflowEpub(readingCss));
    const reflowReport = await runQa(reflowEpub, {
      preserveSourceStyles: false,
      reports: path.join(root, "reports-reflow"),
    });
    expect(
      reflowReport.diagnostics.filter((d) => d.code === "QA_OVERFLOW"),
    ).toEqual([]);
    expect(reflowReport.status).toBe("pass");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 120_000);
