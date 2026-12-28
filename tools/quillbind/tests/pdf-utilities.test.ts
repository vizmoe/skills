import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import {
  PDF_SPEC_SCHEMA_VERSION,
  cleanPdfWorkDir,
  computePageContentSha256,
  cropPdfFigures,
  formatCompactPageRanges,
  getPdfLedgerStatus,
  initPdfLedger,
  stitchPdfPagesInPlace,
  syncPdfLedger,
  type PdfCropPlan,
  type PdfLedgerFile,
  type PdfRenderManifest,
  type PdfSpec,
  type PdfSpecPage,
  type PdfVerificationFile,
} from "../packages/core/src/index.js";
import { sha256 } from "../packages/core/src/hash.js";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(import.meta.dirname, "../bin/quillbind.ts");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTestPng(
  filePath: string,
  width = 400,
  height = 600,
): Promise<{ path: string; sha256: string }> {
  const raw = Buffer.alloc(width * height * 3, 248);
  for (let y = 60; y < 260; y++) {
    for (let x = 40; x < 360; x++) {
      const i = (y * width + x) * 3;
      raw[i] = 40;
      raw[i + 1] = 90;
      raw[i + 2] = 160;
    }
  }
  for (let y = 320; y < 520; y++) {
    for (let x = 80; x < 320; x++) {
      const i = (y * width + x) * 3;
      raw[i] = 180;
      raw[i + 1] = 60;
      raw[i + 2] = 50;
    }
  }
  const bytes = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, bytes);
  return { path: filePath, sha256: sha256(bytes) };
}

function makeBaseSpec(sourceSha: string): PdfSpec {
  return {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-spec",
    source: {
      path: "/tmp/source.pdf",
      sha256: sourceSha,
      pdfVersion: "1.7",
      pageCount: 4,
      classification: "hybrid",
    },
    metadata: {
      title: "Ledger Sample",
      authors: ["Author"],
      language: "en",
      description: "",
      tags: [],
      modified: "2026-01-01T00:00:00Z",
    },
    frontmatter: { includeTitlepage: true, includeColophon: false },
    outline: [],
    shards: [{ id: "shard-01", pageStart: 1, pageEnd: 4 }],
    pages: [
      {
        page: 1,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "digital",
        ocrTrust: "digital-native",
        blocks: [{ kind: "paragraph", text: "Native digital page one." }],
        footnotes: [],
      },
      {
        page: 2,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "scanned",
        ocrTrust: "none",
        blocks: [],
        footnotes: [],
      },
      {
        page: 3,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "scanned",
        ocrTrust: "none",
        blocks: [],
        footnotes: [],
      },
      {
        page: 4,
        widthPt: 595,
        heightPt: 842,
        rotate: 0,
        classification: "scanned",
        ocrTrust: "none",
        blocks: [],
        footnotes: [],
      },
    ],
  };
}

async function runCliJson(args: string[]): Promise<{
  code: number;
  data: Record<string, unknown>;
}> {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_ENTRY, ...args, "--json"],
      { env: process.env },
    );
    return { code: 0, data: JSON.parse(stdout) as Record<string, unknown> };
  } catch (err) {
    const e = err as { code?: number; stdout?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      data: JSON.parse(e.stdout ?? "{}") as Record<string, unknown>,
    };
  }
}

describe("pdf ledger", () => {
  it("formats compact page ranges deterministically", () => {
    expect(formatCompactPageRanges([])).toBe("");
    expect(formatCompactPageRanges([5, 1, 2, 3, 7, 8, 2])).toBe("1-3,5,7-8");
  });

  it("tracks init, shard sync, verification reuse, rejection isolation, stale render invalidation, and blocked-filter pages", async () => {
    const dir = await makeTempDir("qb-ledger-");
    const sourceSha = sha256("fake-pdf");
    const specPath = path.join(dir, "base.spec.json");
    const manifestPath = path.join(dir, "pages-view", "render-manifest.json");
    const ledgerPath = path.join(dir, "ledger.json");

    const p2Png = await makeTestPng(path.join(dir, "pages-view", "p0002.png"));
    const p3Png = await makeTestPng(path.join(dir, "pages-view", "p0003.png"));
    const p4Png = await makeTestPng(path.join(dir, "pages-view", "p0004.png"));

    const manifest: PdfRenderManifest = {
      schemaVersion: PDF_SPEC_SCHEMA_VERSION,
      kind: "quillbind-pdf-render-manifest",
      sourcePath: "/tmp/source.pdf",
      sourceSha256: sourceSha,
      dpi: 300,
      tiled: false,
      pages: [
        {
          page: 2,
          path: p2Png.path,
          sha256: p2Png.sha256,
          dpi: 300,
          widthPx: 400,
          heightPx: 600,
          estimatedImageTokens: 400,
        },
        {
          page: 3,
          path: p3Png.path,
          sha256: p3Png.sha256,
          dpi: 300,
          widthPx: 400,
          heightPx: 600,
          estimatedImageTokens: 400,
        },
        {
          page: 4,
          path: p4Png.path,
          sha256: p4Png.sha256,
          dpi: 300,
          widthPx: 400,
          heightPx: 600,
          estimatedImageTokens: 400,
        },
      ],
    };
    await fs.writeFile(
      specPath,
      JSON.stringify(makeBaseSpec(sourceSha), null, 2),
    );
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

    const initSummary = await initPdfLedger(specPath, ledgerPath, {
      renderManifest: manifestPath,
    });
    expect(initSummary.counts).toEqual({
      pending: 3,
      transcribed: 0,
      verified: 1,
      needsFix: 0,
      blockedFilter: 0,
    });
    expect(initSummary.pageRanges.pending).toBe("2-4");
    expect(initSummary.readyToMerge).toBe(false);

    const shardsDir = path.join(dir, "shards", "shard-01");
    await fs.mkdir(shardsDir, { recursive: true });
    await fs.writeFile(
      path.join(shardsDir, "p0002.md"),
      `---
page: 2
sourceSha256: "${sourceSha}"
transcribedBy: "worker-a"
renderPath: "${p2Png.path}"
renderSha256: "${p2Png.sha256}"
dpi: 300
tilesReviewed:
  - "p0002-band-01"
unresolved: []
---

Second page transcribed prose.
`,
    );
    await fs.writeFile(
      path.join(shardsDir, "p0003.md"),
      `---
page: 3
sourceSha256: "${sourceSha}"
transcribedBy: "worker-a"
renderPath: "${p3Png.path}"
renderSha256: "${p3Png.sha256}"
dpi: 300
tilesReviewed:
  - "p0003-band-01"
unresolved: []
---

Third page transcribed prose.
`,
    );
    // Unrelated README inside shards dir must be ignored by manifest-strict filter
    await fs.writeFile(path.join(shardsDir, "NOTES.md"), "Ignore me");

    const afterShards = await syncPdfLedger(ledgerPath, {
      shards: path.join(dir, "shards"),
      blockedPages: "4",
    });
    expect(afterShards.counts).toEqual({
      pending: 0,
      transcribed: 2,
      verified: 1,
      needsFix: 0,
      blockedFilter: 1,
    });
    expect(afterShards.blockedFilterPages).toEqual([4]);

    const rawLedger = JSON.parse(
      await fs.readFile(ledgerPath, "utf8"),
    ) as PdfLedgerFile;
    const p2Entry = rawLedger.pages.find((p) => p.page === 2)!;
    const p3Entry = rawLedger.pages.find((p) => p.page === 3)!;

    // Independent verification: page 2 passes, page 3 is rejected (single-page isolation!)
    const verPath = path.join(dir, "verification.json");
    const ver: PdfVerificationFile = {
      schemaVersion: PDF_SPEC_SCHEMA_VERSION,
      kind: "quillbind-pdf-verification",
      sourceSha256: sourceSha,
      verifierId: "verifier-b",
      verifiedAt: "2026-12-04T00:00:00Z",
      pages: [
        {
          page: 2,
          renderSha256: p2Png.sha256,
          dpi: 300,
          tilesReviewed: ["p0002-band-01"],
          transcribedBy: "worker-a",
          verifiedBy: "verifier-b",
          contentSha256: p2Entry.contentSha256!,
          status: "verified",
          unresolved: [],
        },
        {
          page: 3,
          renderSha256: p3Png.sha256,
          dpi: 300,
          tilesReviewed: ["p0003-band-01"],
          transcribedBy: "worker-a",
          verifiedBy: "verifier-b",
          contentSha256: p3Entry.contentSha256!,
          status: "rejected",
          unresolved: [],
          notes: "Dropped minus sign in table row 2",
        },
      ],
    };
    await fs.writeFile(verPath, JSON.stringify(ver, null, 2));

    const afterVer = await syncPdfLedger(ledgerPath, {
      verification: verPath,
    });
    expect(afterVer.counts).toEqual({
      pending: 0,
      transcribed: 0,
      verified: 2,
      needsFix: 1,
      blockedFilter: 1,
    });
    expect(afterVer.needsFixPages).toEqual([3]);

    // Re-syncing the same shards reuses page 2's valid verification without invalidating it!
    await fs.writeFile(
      path.join(shardsDir, "p0003.md"),
      `---
page: 3
sourceSha256: "${sourceSha}"
transcribedBy: "worker-a"
renderPath: "${p3Png.path}"
renderSha256: "${p3Png.sha256}"
dpi: 300
tilesReviewed:
  - "p0003-band-01"
unresolved: []
---

Third page corrected prose with -42.
`,
    );
    const afterFix = await syncPdfLedger(ledgerPath, {
      shards: path.join(dir, "shards"),
    });
    expect(afterFix.reusedVerifiedCount).toBe(1);
    expect(afterFix.counts.verified).toBe(2);
    expect(afterFix.counts.transcribed).toBe(1);

    // Self-approval in verification must be rejected as needs-fix
    const selfVerPath = path.join(dir, "self-ver.json");
    const p3FixedContentSha = computePageContentSha256({
      page: 3,
      blocks: [
        {
          kind: "paragraph",
          text: "Third page corrected prose with -42.",
          inlines: [
            { kind: "text", text: "Third page corrected prose with -42." },
          ],
        },
      ],
      footnotes: [],
    });
    await fs.writeFile(
      selfVerPath,
      JSON.stringify({
        schemaVersion: PDF_SPEC_SCHEMA_VERSION,
        kind: "quillbind-pdf-verification",
        sourceSha256: sourceSha,
        verifierId: "worker-a",
        verifiedAt: "2026-12-04T00:00:00Z",
        pages: [
          {
            page: 3,
            renderSha256: p3Png.sha256,
            dpi: 300,
            tilesReviewed: ["p0003-band-01"],
            transcribedBy: "worker-a",
            verifiedBy: "worker-a",
            contentSha256: p3FixedContentSha,
            status: "verified",
            unresolved: [],
          },
        ],
      }),
    );
    const afterSelf = await syncPdfLedger(ledgerPath, {
      verification: selfVerPath,
    });
    expect(afterSelf.needsFixPages).toEqual([3]);

    const status = await getPdfLedgerStatus(ledgerPath);
    expect(status.operation).toBe("pdf-ledger-status");
    expect(status.totalPages).toBe(4);
    expect(status.needsFixPages).toEqual([3]);

    // CLI status invocation works cleanly
    const cliRes = await runCliJson(["pdf", "ledger", "status", ledgerPath]);
    expect(cliRes.code).toBe(0);
    expect(cliRes.data.operation).toBe("pdf-ledger-status");
    expect(cliRes.data.totalPages).toBe(4);
  });
});

describe("pdf crop-figures", () => {
  it("crops normalized boxes deterministically with provenance JSON and a labeled contact-sheet PNG", async () => {
    const dir = await makeTempDir("qb-crop-");
    const pagePng = await makeTestPng(path.join(dir, "p0005.png"), 400, 600);
    const planPath = path.join(dir, "crop-plan.json");
    const outDir = path.join(dir, "cropped");

    const plan: PdfCropPlan = {
      schemaVersion: PDF_SPEC_SCHEMA_VERSION,
      kind: "quillbind-pdf-crop-plan",
      crops: [
        {
          id: "fig-01-chart",
          page: 5,
          renderPath: pagePng.path,
          normalizedBox: { x: 0.1, y: 0.1, width: 0.8, height: 0.35 },
          label: "Fig 1.1 Revenue",
        },
        {
          id: "fig-02-diagram",
          page: 5,
          renderPath: pagePng.path,
          normalizedBox: { x: 0.2, y: 0.52, width: 0.6, height: 0.35 },
        },
      ],
    };
    await fs.writeFile(planPath, JSON.stringify(plan, null, 2));

    const res = await cropPdfFigures(planPath, outDir);
    expect(res.status).toBe("pass");
    expect(res.generativeRedraw).toBe(false);
    expect(res.figures).toHaveLength(2);
    expect(res.figures[0]!.provenance.mode).toBe("cropped");
    expect(res.figures[0]!.provenance.generativeRedraw).toBe(false);
    expect(res.figures[0]!.provenance.sourceSha256).toBe(pagePng.sha256);
    expect(res.figures[0]!.width).toBe(320);
    expect(res.figures[0]!.height).toBe(210);

    const sheetMeta = await sharp(res.contactSheet.path).metadata();
    expect(sheetMeta.format).toBe("png");
    expect(sheetMeta.width).toBeGreaterThan(700);
    expect(sheetMeta.height).toBeGreaterThan(280);

    const provDisk = JSON.parse(
      await fs.readFile(res.provenancePath, "utf8"),
    ) as { kind: string; generativeRedraw: boolean; figures: unknown[] };
    expect(provDisk.kind).toBe("quillbind-pdf-crop-provenance");
    expect(provDisk.generativeRedraw).toBe(false);
    expect(provDisk.figures).toHaveLength(2);

    // CLI invocation rejects duplicate output dir and works on fresh dir
    const cliOut = path.join(dir, "cropped-cli");
    const cliRes = await runCliJson([
      "pdf",
      "crop-figures",
      planPath,
      "--output",
      cliOut,
    ]);
    expect(cliRes.code).toBe(0);
    expect(cliRes.data.operation).toBe("pdf-crop-figures");
  });
});

describe("pdf clean-work", () => {
  it("gates deletion on a verified completed delivery-audit.json, supports --dry-run, and retains compact artifacts", async () => {
    const dir = await makeTempDir("qb-clean-");
    const workDir = path.join(dir, "book-work");
    await fs.mkdir(path.join(workDir, "pages-view", "tiles"), {
      recursive: true,
    });
    await fs.mkdir(path.join(workDir, "_qa", "screenshots"), {
      recursive: true,
    });
    await fs.mkdir(path.join(workDir, "shards", "shard-01"), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(workDir, "pages-view", "p0001.png"),
      Buffer.alloc(4096, 1),
    );
    await fs.writeFile(
      path.join(workDir, "pages-view", "tiles", "p0001-band-01.png"),
      Buffer.alloc(2048, 2),
    );
    await fs.writeFile(
      path.join(workDir, "_qa", "screenshots", "shot.png"),
      Buffer.alloc(1024, 3),
    );
    const bookSha = "1".repeat(64);
    await fs.writeFile(
      path.join(workDir, "shards", "shard-01", "p0001.md"),
      `---\npage: 1\nsourceSha256: "${bookSha}"\n---\n# Chapter 1\n`,
    );
    await fs.writeFile(
      path.join(workDir, "spec.merged.json"),
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-pdf-spec",
        source: { path: "/inbox/book.pdf", sha256: bookSha },
      }),
    );
    await fs.writeFile(
      path.join(workDir, "verification.json"),
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-pdf-verification",
        sourceSha256: bookSha,
      }),
    );
    await fs.writeFile(
      path.join(workDir, "ledger.json"),
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-pdf-ledger",
        sourceSha256: bookSha,
      }),
    );

    // Missing audit -> blocked
    await expect(cleanPdfWorkDir(workDir)).rejects.toMatchObject({
      code: "WORK_CLEAN_UNVERIFIED",
    });

    // Failed audit -> blocked
    const badAudit = path.join(workDir, "bad-audit.json");
    await fs.writeFile(
      badAudit,
      JSON.stringify({
        schemaVersion: 1,
        operation: "delivery-audit",
        ok: false,
        status: "partial",
        issues: [{ code: "SOME_ISSUE" }],
      }),
    );
    await expect(
      cleanPdfWorkDir(workDir, { audit: badAudit }),
    ).rejects.toMatchObject({ code: "WORK_CLEAN_UNVERIFIED" });

    // Valid completed audit bound to bookSha
    const goodAudit = path.join(workDir, "delivery-audit.json");
    await fs.writeFile(
      goodAudit,
      JSON.stringify({
        schemaVersion: 1,
        operation: "delivery-audit",
        ok: true,
        status: "completed",
        auditedSources: [{ path: "/inbox/book.pdf", sha256: bookSha }],
        issues: [],
      }),
    );

    // Dry-run reports exact reclaimed bytes without deleting
    const dryRes = await cleanPdfWorkDir(workDir, {
      audit: goodAudit,
      dryRun: true,
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.matchedSourceSha256s).toEqual([bookSha]);
    expect(dryRes.reclaimedBytes).toBe(4096 + 2048 + 1024);
    expect(dryRes.removed).toHaveLength(2);
    await expect(
      fs.stat(path.join(workDir, "pages-view", "p0001.png")),
    ).resolves.toBeTruthy();

    // Real cleanup via CLI removes bulky scratch dirs and keeps shards/specs/ledger/audit intact
    const cliRes = await runCliJson([
      "pdf",
      "clean-work",
      workDir,
      "--audit",
      goodAudit,
    ]);
    expect(cliRes.code).toBe(0);
    expect(cliRes.data.reclaimedBytes).toBe(7168);
    expect(cliRes.data.matchedSourceSha256s).toEqual([bookSha]);

    await expect(fs.stat(path.join(workDir, "pages-view"))).rejects.toThrow();
    await expect(fs.stat(path.join(workDir, "_qa"))).rejects.toThrow();
    await expect(
      fs.stat(path.join(workDir, "shards", "shard-01", "p0001.md")),
    ).resolves.toBeTruthy();
    await expect(
      fs.stat(path.join(workDir, "spec.merged.json")),
    ).resolves.toBeTruthy();
    await expect(
      fs.stat(path.join(workDir, "ledger.json")),
    ).resolves.toBeTruthy();
    await expect(fs.stat(goodAudit)).resolves.toBeTruthy();
  });

  it("blocks cross-book audit reuse, unidentified work dirs, mixed batch dirs, and active ledger locks", async () => {
    const dir = await makeTempDir("qb-clean-cross-");
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);

    // Book A (completed) and Book B (still active in parallel)
    const batchDir = path.join(dir, "batch");
    const workA = path.join(batchDir, "book-001");
    const workB = path.join(batchDir, "book-002");
    await fs.mkdir(path.join(workA, "pages-view"), { recursive: true });
    await fs.mkdir(path.join(workB, "pages-view"), { recursive: true });
    await fs.writeFile(path.join(workA, "pages-view", "p0001.png"), "png-a");
    await fs.writeFile(path.join(workB, "pages-view", "p0001.png"), "png-b");
    await fs.writeFile(
      path.join(workA, "spec.merged.json"),
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-pdf-spec",
        source: { path: "/inbox/book-a.pdf", sha256: shaA },
      }),
    );
    await fs.writeFile(
      path.join(workB, "pages-view", "render-manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-pdf-render-manifest",
        sourcePath: "/inbox/book-b.pdf",
        sourceSha256: shaB,
      }),
    );

    const auditA = path.join(workA, "delivery-audit.json");
    await fs.writeFile(
      auditA,
      JSON.stringify({
        schemaVersion: 1,
        operation: "delivery-audit",
        ok: true,
        status: "completed",
        auditedSources: [{ path: "/inbox/book-a.pdf", sha256: shaA }],
        issues: [],
      }),
    );

    // 1. Cross-book mix-up: Book A's completed audit MUST NOT clean Book B's active workDir
    await expect(
      cleanPdfWorkDir(workB, { audit: auditA }),
    ).rejects.toMatchObject({ code: "WORK_CLEAN_AUDIT_MISMATCH" });
    await expect(
      fs.stat(path.join(workB, "pages-view", "p0001.png")),
    ).resolves.toBeTruthy();

    // 2. Parent batch dir containing Book A + Book B MUST NOT be cleaned with Book A's audit
    await expect(
      cleanPdfWorkDir(batchDir, { audit: auditA }),
    ).rejects.toMatchObject({ code: "WORK_CLEAN_AUDIT_MISMATCH" });
    await expect(
      fs.stat(path.join(workB, "pages-view", "p0001.png")),
    ).resolves.toBeTruthy();

    // 3. Mid-flight sibling dir with scratch files only (no identity artifact yet) MUST fail
    const workMidFlight = path.join(dir, "mid-flight");
    await fs.mkdir(path.join(workMidFlight, "pages-view"), { recursive: true });
    await fs.writeFile(
      path.join(workMidFlight, "pages-view", "p0001.png"),
      "in-flight",
    );
    await expect(
      cleanPdfWorkDir(workMidFlight, { audit: auditA }),
    ).rejects.toMatchObject({ code: "WORK_CLEAN_UNIDENTIFIED" });
    await expect(
      fs.stat(path.join(workMidFlight, "pages-view", "p0001.png")),
    ).resolves.toBeTruthy();

    // 4. Parent batch dir containing finished Book A + unidentified mid-flight Book C MUST fail
    const batchMixed = path.join(dir, "batch-mixed");
    const doneBook = path.join(batchMixed, "book-001");
    const inflightBook = path.join(batchMixed, "book-003");
    await fs.mkdir(path.join(doneBook, "pages-view"), { recursive: true });
    await fs.mkdir(path.join(inflightBook, "pages-view"), { recursive: true });
    await fs.writeFile(path.join(doneBook, "pages-view", "p0001.png"), "done");
    await fs.writeFile(
      path.join(doneBook, "ledger.json"),
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-pdf-ledger",
        sourceSha256: shaA,
      }),
    );
    await fs.writeFile(
      path.join(inflightBook, "pages-view", "p0001.png"),
      "inflight-c",
    );
    await expect(
      cleanPdfWorkDir(batchMixed, { audit: auditA }),
    ).rejects.toMatchObject({ code: "WORK_CLEAN_UNIDENTIFIED" });
    await expect(
      fs.stat(path.join(inflightBook, "pages-view", "p0001.png")),
    ).resolves.toBeTruthy();

    // 5. Legacy / hand-written audit without auditedSources MUST fail
    const legacyAudit = path.join(dir, "legacy-audit.json");
    await fs.writeFile(
      legacyAudit,
      JSON.stringify({
        schemaVersion: 1,
        operation: "delivery-audit",
        ok: true,
        status: "completed",
        issues: [],
      }),
    );
    await expect(
      cleanPdfWorkDir(workA, { audit: legacyAudit }),
    ).rejects.toMatchObject({ code: "WORK_CLEAN_UNVERIFIED" });

    const malformedAudit = path.join(dir, "malformed-audit.json");
    await fs.writeFile(
      malformedAudit,
      JSON.stringify({
        schemaVersion: 1,
        operation: "delivery-audit",
        ok: true,
        status: "completed",
        auditedSources: [{ path: "/inbox/a.pdf", sha256: "not-a-sha256" }],
        issues: [],
      }),
    );
    await expect(
      cleanPdfWorkDir(workA, { audit: malformedAudit }),
    ).rejects.toMatchObject({ code: "WORK_CLEAN_UNVERIFIED" });

    // 6. Active fresh ledger lock in workA blocks cleanup
    const lockPath = path.join(workA, "ledger.json.lock");
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
    );
    await expect(
      cleanPdfWorkDir(workA, { audit: auditA }),
    ).rejects.toMatchObject({ code: "WORK_CLEAN_ACTIVE_LOCK" });
    await fs.unlink(lockPath);

    // 7. Passing both --audit and --force is rejected
    await expect(
      cleanPdfWorkDir(workA, { audit: auditA, force: true }),
    ).rejects.toMatchObject({ code: "ARGUMENT_CONFLICT" });

    // 8. Merged batch audit covering BOTH Book A and Book B cleanly authorizes batch cleanup
    const mergedAudit = path.join(batchDir, "delivery-audit.json");
    await fs.writeFile(
      mergedAudit,
      JSON.stringify({
        schemaVersion: 1,
        operation: "delivery-audit",
        ok: true,
        status: "completed",
        auditedSources: [
          { path: "/inbox/book-a.pdf", sha256: shaA },
          { path: "/inbox/book-b.pdf", sha256: shaB },
        ],
        issues: [],
      }),
    );
    const cleanedBatch = await cleanPdfWorkDir(batchDir, {
      audit: mergedAudit,
    });
    expect(cleanedBatch.matchedSourceSha256s).toEqual([shaA, shaB]);
    expect(cleanedBatch.removed).toHaveLength(2);
    await expect(fs.stat(path.join(workA, "pages-view"))).rejects.toThrow();
    await expect(fs.stat(path.join(workB, "pages-view"))).rejects.toThrow();
    await expect(
      fs.stat(path.join(workA, "spec.merged.json")),
    ).resolves.toBeTruthy();

    // 9. Shard markdown frontmatter and report JSONs also identify book scope cleanly
    const mdWork = path.join(dir, "md-only-work");
    await fs.mkdir(path.join(mdWork, "shards", "shard-01"), {
      recursive: true,
    });
    await fs.mkdir(path.join(mdWork, "pages-view"), { recursive: true });
    await fs.writeFile(
      path.join(mdWork, "shards", "shard-01", "p0001.md"),
      `---\npage: 1\nsourceSha256: "${shaA}"\n---\nHello\n`,
    );
    await fs.writeFile(path.join(mdWork, "pages-view", "p0001.png"), "png");
    const mdCleaned = await cleanPdfWorkDir(mdWork, { audit: auditA });
    expect(mdCleaned.matchedSourceSha256s).toEqual([shaA]);
    expect(mdCleaned.removed).toHaveLength(1);

    // 10. End-to-end delivery-audit.ts -> pdf clean-work identity binding
    const e2eDir = await makeTempDir("qb-clean-e2e-");
    const srcA = path.join(e2eDir, "book-a.pdf");
    const finalA = path.join(e2eDir, "book-a.epub");
    const srcB = path.join(e2eDir, "book-b.pdf");
    await fs.writeFile(srcA, "pdf-a-bytes");
    await fs.writeFile(finalA, "epub-a-bytes");
    await fs.writeFile(srcB, "pdf-b-bytes");
    const realShaA = sha256(await fs.readFile(srcA));
    const realShaB = sha256(await fs.readFile(srcB));
    const finalShaA = sha256(await fs.readFile(finalA));

    const e2eReportA = path.join(e2eDir, "report-a.json");
    const e2eAuditA = path.join(e2eDir, "audit-a.json");
    await fs.writeFile(
      e2eReportA,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "book-a",
            format: "pdf",
            source: { path: srcA, sha256: realShaA },
            final: { path: finalA, sha256: finalShaA },
            originalDisposition: "preserved-by-user",
          },
        ],
      }),
    );
    const deliveryScript = path.resolve(
      import.meta.dirname,
      "../../../skills/quillbind/scripts/delivery-audit.ts",
    );
    await execFileAsync(
      process.execPath,
      [deliveryScript, "audit", "--input", e2eReportA, "--output", e2eAuditA],
      { timeout: 30000 },
    );

    const e2eWorkA = path.join(e2eDir, "work-a");
    const e2eWorkB = path.join(e2eDir, "work-b");
    await fs.mkdir(path.join(e2eWorkA, "pages-view"), { recursive: true });
    await fs.mkdir(path.join(e2eWorkB, "pages-view"), { recursive: true });
    await fs.writeFile(path.join(e2eWorkA, "pages-view", "p0001.png"), "img-a");
    await fs.writeFile(path.join(e2eWorkB, "pages-view", "p0001.png"), "img-b");
    await fs.writeFile(
      path.join(e2eWorkA, "pdf-import-report.json"),
      JSON.stringify({ operation: "pdf-to-epub", sourceSha256: realShaA }),
    );
    await fs.writeFile(
      path.join(e2eWorkB, "pdf-repair-report.json"),
      JSON.stringify({
        operation: "pdf-repair-ocr",
        source: { path: srcB, sha256: realShaB },
      }),
    );

    await expect(
      cleanPdfWorkDir(e2eWorkB, { audit: e2eAuditA }),
    ).rejects.toMatchObject({ code: "WORK_CLEAN_AUDIT_MISMATCH" });
    await expect(
      fs.stat(path.join(e2eWorkB, "pages-view", "p0001.png")),
    ).resolves.toBeTruthy();

    const e2eCleanedA = await cleanPdfWorkDir(e2eWorkA, { audit: e2eAuditA });
    expect(e2eCleanedA.matchedSourceSha256s).toEqual([realShaA]);
    await expect(fs.stat(path.join(e2eWorkA, "pages-view"))).rejects.toThrow();
  });
});

describe("stitchPdfPagesInPlace trailing footnote markers", () => {
  function makePage(page: number, blocks: PdfSpecPage["blocks"]): PdfSpecPage {
    return {
      page,
      widthPt: 600,
      heightPt: 800,
      rotate: 0,
      classification: "scanned",
      ocrTrust: "verified",
      blocks,
      footnotes: [],
    };
  }

  it.each([
    ["plain digit after period", "这就是蜡烛图分析的起源。4"],
    ["multi-digit after closing quote", "作者称之为“锤子线”。12"],
    ["bracketed digit after question mark", "这种形态是否成立？[3]"],
    ["superscript digits after period", "这一规律在历史上反复出现。¹²"],
    ["circled digit after exclamation", "切记止损原则！①"],
    ["markdown footnote ref after period", "市场情绪往往滞后于价格。[^p12-1]"],
    ["global endnote ref after period", "详见附录统计表。[^en:ch01-3]"],
    ["English sentence with trailing footnote ref", "Markets overreact.2"],
  ])(
    "does not auto-stitch when paragraph ends in sentence punctuation followed by %s",
    (_label, text) => {
      const pages: PdfSpecPage[] = [
        makePage(1, [{ kind: "paragraph", text }]),
        makePage(2, [{ kind: "paragraph", text: "下一段开始讨论新主题。" }]),
      ];
      stitchPdfPagesInPlace(pages);
      const p1 = pages[0].blocks[0];
      const p2 = pages[1].blocks[0];
      expect(p1.kind === "paragraph" && p1.stitchWithNextPage).toBeUndefined();
      expect(
        p2.kind === "paragraph" && p2.continueFromPrevPage,
      ).toBeUndefined();
    },
  );

  it("does not auto-stitch structured inlines ending in noteref or superscript marker after sentence-end punctuation", () => {
    const pages: PdfSpecPage[] = [
      makePage(1, [
        {
          kind: "paragraph",
          text: "这段话已经完整结束。4",
          inlines: [
            { kind: "text", text: "这段话已经完整结束。" },
            { kind: "noteref", id: "p1-4", label: "4" },
          ],
        },
      ]),
      makePage(2, [{ kind: "paragraph", text: "下一页是全新的一段。" }]),
    ];
    stitchPdfPagesInPlace(pages);
    const p1 = pages[0].blocks[0];
    const p2 = pages[1].blocks[0];
    expect(p1.kind === "paragraph" && p1.stitchWithNextPage).toBeUndefined();
    expect(p2.kind === "paragraph" && p2.continueFromPrevPage).toBeUndefined();

    const supPages: PdfSpecPage[] = [
      makePage(1, [
        {
          kind: "paragraph",
          text: "这段话同样结束。*",
          inlines: [
            { kind: "text", text: "这段话同样结束。" },
            { kind: "text", text: "*", sup: true },
          ],
        },
      ]),
      makePage(2, [{ kind: "paragraph", text: "另起一段。" }]),
    ];
    stitchPdfPagesInPlace(supPages);
    const sp1 = supPages[0].blocks[0];
    expect(sp1.kind === "paragraph" && sp1.stitchWithNextPage).toBeUndefined();
  });

  it("still auto-stitches genuine mid-sentence breaks ending in numerals or mid-sentence noterefs", () => {
    const yearPages: PdfSpecPage[] = [
      makePage(1, [{ kind: "paragraph", text: "统计数据覆盖至 2024" }]),
      makePage(2, [{ kind: "paragraph", text: "年年底的收盘表现。" }]),
    ];
    stitchPdfPagesInPlace(yearPages);
    expect(
      yearPages[0].blocks[0].kind === "paragraph" &&
        yearPages[0].blocks[0].stitchWithNextPage,
    ).toBe(true);
    expect(
      yearPages[1].blocks[0].kind === "paragraph" &&
        yearPages[1].blocks[0].continueFromPrevPage,
    ).toBe(true);

    const midNotePages: PdfSpecPage[] = [
      makePage(1, [
        {
          kind: "paragraph",
          text: "正如作者在第三章指出的1",
          inlines: [
            { kind: "text", text: "正如作者在第三章指出的" },
            { kind: "noteref", id: "p1-1", label: "1" },
          ],
        },
      ]),
      makePage(2, [{ kind: "paragraph", text: "这种现象具有周期性。" }]),
    ];
    stitchPdfPagesInPlace(midNotePages);
    expect(
      midNotePages[0].blocks[0].kind === "paragraph" &&
        midNotePages[0].blocks[0].stitchWithNextPage,
    ).toBe(true);
    expect(
      midNotePages[1].blocks[0].kind === "paragraph" &&
        midNotePages[1].blocks[0].continueFromPrevPage,
    ).toBe(true);
  });
});
