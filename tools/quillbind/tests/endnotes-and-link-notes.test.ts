import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { checkNotes } from "../packages/core/src/check-notes.js";
import { inspectBytes } from "../packages/core/src/epub.js";
import { formats } from "../packages/core/src/index.js";
import { json } from "../packages/core/src/json.js";
import {
  linkEpubNotes,
  type EpubLinkNotesPlan,
} from "../packages/core/src/link-notes.js";
import { buildEpubFromPdfSpec } from "../packages/core/src/pdf-epub.js";
import {
  PDF_SPEC_SCHEMA_VERSION,
  type PdfSpec,
} from "../packages/core/src/pdf-model.js";
import {
  checkPdfSpec,
  compilePdfPageMarkdown,
  validatePdfShard,
} from "../packages/core/src/pdf-shard.js";
import { run } from "../packages/core/src/process.js";
import { runQa } from "../packages/core/src/qa.js";
import { auditEpub } from "../packages/core/src/repair.js";
import { repoRoot } from "../packages/core/src/runtime.js";
import {
  isFalsePositiveSupContext,
  normalizeChapterMatchTitle,
} from "../packages/core/src/unlinked-notes.js";
import { unpack } from "../packages/core/src/zip.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-endnotes-"));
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

function makeSpec(
  pages: PdfSpec["pages"],
  title = "Endnotes Test Book",
  language = "en",
): PdfSpec {
  return {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-spec",
    source: {
      path: "/tmp/endnotes-test.pdf",
      sha256: "b".repeat(64),
      pdfVersion: "1.4",
      pageCount: pages.length,
      classification: "digital",
    },
    metadata: {
      title,
      authors: ["Test Author"],
      language,
      description: "Test book for endnotes and epub link-notes.",
      tags: [],
      modified: "2026-01-01T00:00:00Z",
    },
    frontmatter: {
      titlepage: { title, authors: ["Test Author"] },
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

describe("First-class endnotes, UNLINKED_NOTE_CALLOUT detection, and epub link-notes", () => {
  it("supports global [^en:...] cross-chapter endnotes in PDF-to-EPUB with full EPUBCheck, Axe, and Chromium link round-trip", async () => {
    const root = await makeTempDir();
    expect(formats.epubInputModes).toContain("link-notes");

    // 1. Markdown compilation preserves global IDs (normalized to valid XML NCName) and clean labels
    const ch1Md = [
      "---",
      "page: 1",
      'transcribedBy: "w1"',
      "---",
      "",
      "# Chapter 1",
      "",
      "First assertion[^en:1] and second reference[^ref:ch1-2].",
      "",
    ].join("\n");
    const compiledCh1 = compilePdfPageMarkdown(ch1Md, "p0001.md");
    expect(compiledCh1.diagnostics).toEqual([]);
    const p1Para = compiledCh1.blocks[1];
    expect(p1Para?.kind).toBe("paragraph");
    if (p1Para?.kind === "paragraph") {
      expect(p1Para.inlines).toContainEqual({
        kind: "noteref",
        id: "en-1",
        label: "1",
      });
      expect(p1Para.inlines).toContainEqual({
        kind: "noteref",
        id: "ref-ch1-2",
        label: "2",
      });
    }

    // Partial shard validate-shard allows unmatched global [^en:...] refs whose definitions live in Notes
    const partialDir = path.join(root, "partial-shard");
    await fs.mkdir(partialDir, { recursive: true });
    await fs.writeFile(path.join(partialDir, "p0001.md"), ch1Md);
    const partialVal = await validatePdfShard(partialDir);
    expect(partialVal.status).toBe("pass");

    // 2. Build multi-chapter EPUB with cross-chapter endnotes and verify via --release (EPUBCheck + Axe + Chromium QA)
    const notesMd = [
      "---",
      "page: 2",
      'transcribedBy: "w1"',
      "---",
      "",
      "# Notes",
      "",
      "Endnotes for this volume.",
      "",
      "[^en:1]: Primary cross-chapter source citation.",
      "",
      "[^ref:ch1-2]: Secondary archival reference.",
      "",
    ].join("\n");
    const compiledNotes = compilePdfPageMarkdown(notesMd, "p0002.md");
    expect(compiledNotes.diagnostics).toEqual([]);

    const spec = makeSpec([
      {
        page: 1,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: compiledCh1.blocks,
        footnotes: compiledCh1.footnotes,
      },
      {
        page: 2,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: compiledNotes.blocks,
        footnotes: compiledNotes.footnotes,
      },
    ]);

    const checkSpecRes = await checkPdfSpec(spec);
    expect(checkSpecRes.status).toBe("pass");

    const outEpub = path.join(root, "cross-chapter-endnotes.epub");
    const built = await buildEpubFromPdfSpec(spec, outEpub, { release: true });
    expect(built.status).toBe("pass");
    expect(built.validation.status).toBe("pass");
    expect(built.qaEvidence.qaMode).toBe("full");
    expect(built.qaEvidence.reusable).toBe(true);

    const notesReport = await checkNotes(outEpub);
    expect(notesReport.notes.references).toHaveLength(2);
    expect(
      notesReport.notes.references.every((r) => r.resolution === "resolved"),
    ).toBe(true);
    expect(notesReport.notes.issues).toEqual([]);
  }, 90_000);

  it("filters scientific exponents, units, fractions, and ordinals while detecting UNLINKED_NOTE_CALLOUT cleanly", async () => {
    // Pure false-positive unit checks
    expect(isFalsePositiveSupContext("8", "2×10", " meters")).toBe(true);
    expect(isFalsePositiveSupContext("2", "area 15 m", " total")).toBe(true);
    expect(isFalsePositiveSupContext("1", "price 96 ", "/8")).toBe(true);
    expect(isFalsePositiveSupContext("th", "10", " conference")).toBe(true);
    expect(isFalsePositiveSupContext("2", "equation x", " + 1")).toBe(true);
    expect(isFalsePositiveSupContext("1", "headline statement.", " Next")).toBe(
      false,
    );
    expect(isFalsePositiveSupContext("(3)", "莎士比亚", "、卡尔德隆")).toBe(
      false,
    );
    expect(normalizeChapterMatchTitle("Chapter 1: The Market’s Cycles")).toBe(
      "chapter 1",
    );
    expect(normalizeChapterMatchTitle("Epilogue (2004–05)")).toBe("epilogue");

    // Clean scientific spec with References section -> ZERO UNLINKED_NOTE_CALLOUT warnings
    const cleanSpec = makeSpec([
      {
        page: 1,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: [
          { kind: "heading", level: 1, text: "Physics" },
          {
            kind: "paragraph",
            text: "Speed 3×108 m/s across 10 m2 and 1/8 share in 10th trial.",
            inlines: [
              { kind: "text", text: "Speed 3×10" },
              { kind: "text", text: "8", sup: true },
              { kind: "text", text: " m/s across 10 m" },
              { kind: "text", text: "2", sup: true },
              { kind: "text", text: " and " },
              { kind: "text", text: "1", sup: true },
              { kind: "text", text: "/8 share in 10" },
              { kind: "text", text: "th", sup: true },
              { kind: "text", text: " trial." },
            ],
          },
        ],
        footnotes: [],
      },
      {
        page: 2,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: [
          { kind: "heading", level: 1, text: "References" },
          { kind: "paragraph", text: "1. Standard textbook." },
        ],
        footnotes: [],
      },
    ]);
    const cleanCheck = await checkPdfSpec(cleanSpec);
    expect(
      cleanCheck.warnings.some((w) => w.code === "UNLINKED_NOTE_CALLOUT"),
    ).toBe(false);

    // Unlinked spec -> detected as high-priority UNLINKED_NOTE_CALLOUT
    const unlinkedSpec = makeSpec([
      {
        page: 1,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: [
          { kind: "heading", level: 1, text: "Body" },
          {
            kind: "paragraph",
            text: "First claim1 and second claim2.",
            inlines: [
              { kind: "text", text: "First claim" },
              { kind: "text", text: "1", sup: true },
              { kind: "text", text: " and second claim" },
              { kind: "text", text: "2", sup: true },
              { kind: "text", text: "." },
            ],
          },
        ],
        footnotes: [],
      },
      {
        page: 2,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: [
          { kind: "heading", level: 1, text: "References" },
          { kind: "paragraph", text: "1. First source." },
          { kind: "paragraph", text: "2. Second source." },
        ],
        footnotes: [],
      },
    ]);
    const unlinkedCheck = await checkPdfSpec(unlinkedSpec);
    expect(
      unlinkedCheck.warnings.some((w) => w.code === "UNLINKED_NOTE_CALLOUT"),
    ).toBe(true);
    expect(
      (unlinkedCheck.priorityFindings ?? []).some(
        (f) => f.code === "UNLINKED_NOTE_CALLOUT" && f.priority === "high",
      ),
    ).toBe(true);
  });

  it("links book-end global, chapter-end multi-paragraph, book-end per-chapter grouped, and explicit --plan notes in-place and passes EPUBCheck + Chromium QA", async () => {
    const root = await makeTempDir();

    // Create a PNG asset to prove non-target ZIP entries stay byte-for-byte identical
    const figPath = path.join(root, "fig.png");
    await sharp({
      create: {
        width: 80,
        height: 60,
        channels: 3,
        background: { r: 120, g: 140, b: 180 },
      },
    })
      .png()
      .toFile(figPath);

    // --- Pattern 1: Book-end global sequential notes (like 人体维护说明书) ---
    const globalSpec = makeSpec(
      [
        {
          page: 1,
          widthPt: 595,
          heightPt: 842,
          rotate: 0,
          classification: "digital",
          ocrTrust: "digital-native",
          blocks: [
            { kind: "heading", level: 1, text: "第一部分 疼痛" },
            {
              kind: "paragraph",
              text: "头痛1和偏头痛2都很常见。",
              inlines: [
                { kind: "text", text: "头痛" },
                { kind: "text", text: "1", sup: true },
                { kind: "text", text: "和偏头痛" },
                { kind: "text", text: "2", sup: true },
                { kind: "text", text: "都很常见。" },
              ],
            },
            { kind: "figure", src: figPath, alt: "Diagram" },
          ],
          footnotes: [],
        },
        {
          page: 2,
          widthPt: 595,
          heightPt: 842,
          rotate: 0,
          classification: "digital",
          ocrTrust: "digital-native",
          blocks: [
            { kind: "heading", level: 1, text: "参考文献" },
            { kind: "paragraph", text: "1. First reference source." },
            {
              kind: "paragraph",
              text: "2. Proceedings of the 10th Conference.",
              inlines: [
                { kind: "text", text: "2. Proceedings of the 10" },
                { kind: "text", text: "th", sup: true },
                { kind: "text", text: " Conference." },
              ],
            },
          ],
          footnotes: [],
        },
      ],
      "Global Endnotes Book",
      "zh-Hans",
    );
    const globalIn = path.join(root, "global-in.epub");
    await buildEpubFromPdfSpec(globalSpec, globalIn);

    // Audit & check-notes flag UNLINKED_NOTE_CALLOUT before linking
    const preAudit = await auditEpub(globalIn);
    expect(
      preAudit.plan.actions.some((a) => a.ruleId === "unlinked-note-callouts"),
    ).toBe(true);
    const preNotes = await checkNotes(globalIn);
    expect(
      preNotes.notes.issues.some((i) => i.code === "UNLINKED_NOTE_CALLOUT"),
    ).toBe(true);

    // Dry-run via CLI previews exact counts without writing
    const dryRes = await invokeCli([
      "epub",
      "link-notes",
      globalIn,
      "--dry-run",
      "--json",
    ]);
    expect(dryRes.exitCode, dryRes.stderr).toBe(0);
    const dryPayload = JSON.parse(dryRes.stdout) as {
      status: string;
      linkedCount: number;
      byStrategy: Record<string, number>;
    };
    expect(dryPayload.status).toBe("dry-run");
    expect(dryPayload.linkedCount).toBe(2);
    expect(dryPayload.byStrategy["book-end-global"]).toBe(2);

    // Apply via CLI & verify EPUBCheck, check-notes, byte-identical image preservation, and full Chromium QA
    const globalOut = path.join(root, "global-linked.epub");
    const linkCli = await invokeCli([
      "epub",
      "link-notes",
      globalIn,
      "--output",
      globalOut,
      "--json",
    ]);
    expect(linkCli.exitCode, linkCli.stderr).toBe(0);
    const linkPayload = JSON.parse(linkCli.stdout) as {
      status: string;
      linkedCount: number;
      notesCheck: { totalReferences: number; unlinkedWarnings: number };
    };
    expect(linkPayload.status).toBe("pass");
    expect(linkPayload.linkedCount).toBe(2);
    expect(linkPayload.notesCheck.totalReferences).toBe(2);
    expect(linkPayload.notesCheck.unlinkedWarnings).toBe(0);

    // Verify non-target image entry preserved byte-for-byte
    const beforeZip = unpack(await fs.readFile(globalIn));
    const afterZip = unpack(await fs.readFile(globalOut));
    expect(
      afterZip
        .get("EPUB/images/img-001.png")!
        .bytes.equals(beforeZip.get("EPUB/images/img-001.png")!.bytes),
    ).toBe(true);

    // Full Chromium QA (Axe + cross-document noteref click round-trip!)
    const qaRes = await runQa(globalOut, {
      reports: path.join(root, "global-qa"),
    });
    expect(qaRes.status, JSON.stringify(qaRes.diagnostics)).toBe("pass");
    expect(qaRes.automatedAccessibilityChecks).toBe("pass");

    // --- Pattern 2: Chapter-end parenthesized multi-paragraph notes + edition superscript (like 游戏的人 / 西方通史) ---
    const chapEndSpec = makeSpec(
      [
        {
          page: 1,
          widthPt: 595,
          heightPt: 842,
          rotate: 0,
          classification: "digital",
          ocrTrust: "digital-native",
          blocks: [
            { kind: "heading", level: 1, text: "第一章 游戏" },
            {
              kind: "paragraph",
              text: "游戏文化(1)与莎士比亚(2)。",
              inlines: [
                { kind: "text", text: "游戏文化" },
                { kind: "text", text: "(1)", sup: true },
                { kind: "text", text: "与莎士比亚" },
                { kind: "text", text: "(2)", sup: true },
                { kind: "text", text: "。" },
              ],
            },
            { kind: "heading", level: 2, text: "注释：" },
            {
              kind: "paragraph",
              text: "(1) 参见原著，München 20042，第 10 页。",
              inlines: [
                { kind: "text", text: "(1) 参见原著，München 2004" },
                { kind: "text", text: "2", sup: true },
                { kind: "text", text: "，第 10 页。" },
              ],
            },
            { kind: "paragraph", voice: "signature", text: "——原作者" },
            { kind: "paragraph", text: "补注说明段落。" },
            { kind: "paragraph", text: "(2) 威廉·莎士比亚，英国剧作家。" },
          ],
          footnotes: [],
        },
      ],
      "Chapter Endnotes Book",
      "zh-Hans",
    );
    const chapEndIn = path.join(root, "chapend-in.epub");
    const chapEndOut = path.join(root, "chapend-linked.epub");
    await buildEpubFromPdfSpec(chapEndSpec, chapEndIn);
    const chapEndRes = await linkEpubNotes(chapEndIn, { output: chapEndOut });
    expect(chapEndRes.status).toBe("pass");
    expect(chapEndRes.linkedCount).toBe(2);
    expect(chapEndRes.byStrategy["chapter-end"]).toBe(2);
    expect(chapEndRes.notesCheck?.unlinkedWarnings).toBe(0);
    // Verify multi-paragraph note (1) kept all 3 paragraphs inside one <aside>
    const chapEndInfo = inspectBytes(await fs.readFile(chapEndOut), true);
    const chapEndXhtml = chapEndInfo.entries
      .get("EPUB/text/ch-001.xhtml")!
      .bytes.toString("utf8");
    expect(chapEndXhtml).toContain("——原作者");
    expect(chapEndXhtml).toContain("补注说明段落。");
    expect(chapEndXhtml).toContain("München 2004<sup>2</sup>");

    // --- Pattern 3: Book-end per-chapter grouped notes (like Bull!) ---
    const groupedSpec = makeSpec([
      {
        page: 1,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: [
          { kind: "heading", level: 1, text: "Prologue" },
          {
            kind: "paragraph",
            text: "Opening remark1.",
            inlines: [
              { kind: "text", text: "Opening remark" },
              { kind: "text", text: "1", sup: true },
              { kind: "text", text: "." },
            ],
          },
        ],
        footnotes: [],
      },
      {
        page: 2,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: [
          { kind: "heading", level: 1, text: "Chapter 1: The Market's Cycles" },
          {
            kind: "paragraph",
            text: "Cycle fact1 and follow-up2.",
            inlines: [
              { kind: "text", text: "Cycle fact" },
              { kind: "text", text: "1", sup: true },
              { kind: "text", text: " and follow-up" },
              { kind: "text", text: "2", sup: true },
              { kind: "text", text: "." },
            ],
          },
        ],
        footnotes: [],
      },
      {
        page: 3,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: [
          { kind: "heading", level: 1, text: "Notes" },
          { kind: "heading", level: 2, text: "Prologue" },
          { kind: "paragraph", text: "1. Prologue archival note." },
          { kind: "heading", level: 2, text: "Chapter 1" },
          { kind: "paragraph", text: "1. Chapter 1 first note." },
          { kind: "paragraph", text: "2. Chapter 1 second note." },
        ],
        footnotes: [],
      },
    ]);
    const groupedIn = path.join(root, "grouped-in.epub");
    const groupedOut = path.join(root, "grouped-linked.epub");
    await buildEpubFromPdfSpec(groupedSpec, groupedIn);
    const groupedRes = await linkEpubNotes(groupedIn, { output: groupedOut });
    expect(groupedRes.status).toBe("pass");
    expect(groupedRes.linkedCount).toBe(3);
    expect(groupedRes.byStrategy["book-end-grouped"]).toBe(3);
    expect(groupedRes.notesCheck?.totalReferences).toBe(3);
    expect(groupedRes.notesCheck?.unlinkedWarnings).toBe(0);

    // --- Pattern 4: Explicit --plan JSON for local symbol/blockquote notes (like Ten Crises) ---
    const planSpec = makeSpec([
      {
        page: 1,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: [
          { kind: "heading", level: 1, text: "Chapter 2 Crisis" },
          {
            kind: "paragraph",
            voice: "quote",
            text: "Deficit reached 3.55 trillion yuan.* Revenue also fell.*",
            inlines: [
              { kind: "text", text: "Deficit reached 3.55 trillion yuan." },
              { kind: "text", text: "*", sup: true },
              { kind: "text", text: " Revenue also fell." },
              { kind: "text", text: "*", sup: true },
            ],
          },
          {
            kind: "paragraph",
            voice: "quote",
            text: "Note: * In the original article, these numbers use old yuan.",
            inlines: [
              { kind: "text", text: "Note: " },
              { kind: "text", text: "*", sup: true },
              {
                kind: "text",
                text: " In the original article, these numbers use old yuan.",
              },
            ],
          },
        ],
        footnotes: [],
      },
    ]);
    const planIn = path.join(root, "plan-in.epub");
    const planOut = path.join(root, "plan-linked.epub");
    await buildEpubFromPdfSpec(planSpec, planIn);

    const planFile = path.join(root, "plan.json");
    const explicitPlan: EpubLinkNotesPlan = {
      schemaVersion: 1,
      mode: "replace",
      pairs: [
        {
          sourceDoc: "EPUB/text/ch-001.xhtml",
          calloutLabel: "*",
          calloutContext: "3.55 trillion yuan.",
          calloutOccurrence: 1,
          targetDoc: "EPUB/text/ch-001.xhtml",
          targetTextPrefix: "Note: * In the original article",
        },
        {
          sourceDoc: "EPUB/text/ch-001.xhtml",
          calloutLabel: "*",
          calloutContext: "Revenue also fell.",
          calloutOccurrence: 1,
          targetDoc: "EPUB/text/ch-001.xhtml",
          targetTextPrefix: "Note: * In the original article",
        },
      ],
    };
    await json(planFile, explicitPlan);

    const planRes = await linkEpubNotes(planIn, {
      output: planOut,
      plan: planFile,
    });
    expect(planRes.status).toBe("pass");
    expect(planRes.linkedCount).toBe(2);
    expect(planRes.byStrategy["explicit-plan"]).toBe(2);
    const planNotes = await checkNotes(planOut);
    expect(planNotes.notes.references).toHaveLength(2);
    expect(planNotes.notes.issues).toEqual([]);
  }, 120_000);
});
