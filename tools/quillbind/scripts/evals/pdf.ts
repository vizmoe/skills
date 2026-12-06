import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import sharp from "sharp";
import {
  PDF_SPEC_SCHEMA_VERSION,
  computePageContentSha256,
  type PdfSpec,
  type PdfVerificationFile,
} from "../../packages/core/src/index.js";
import { json, readJson, sha256, type ScenarioContext } from "./harness.js";

function buildMinimalScannedEvalPdf(): Buffer {
  const imgRaw = zlib.deflateSync(Buffer.alloc(120 * 160 * 3, 0xee));
  const objects = new Map<number, Buffer>();
  objects.set(1, Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"));
  objects.set(
    2,
    Buffer.from(
      "<< /Type /Pages /Count 1 /Kids [3 0 R] /MediaBox [0 0 595 842] >>",
      "latin1",
    ),
  );
  objects.set(
    3,
    Buffer.from(
      "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>",
      "latin1",
    ),
  );
  objects.set(
    4,
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width 120 /Height 160 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${imgRaw.length} >>\nstream\n`,
        "latin1",
      ),
      imgRaw,
      Buffer.from("\nendstream", "latin1"),
    ]),
  );
  const contentRaw = zlib.deflateSync(
    Buffer.from("q 595 0 0 842 0 0 cm /Im1 Do Q", "latin1"),
  );
  objects.set(
    5,
    Buffer.concat([
      Buffer.from(
        `<< /Filter /FlateDecode /Length ${contentRaw.length} >>\nstream\n`,
        "latin1",
      ),
      contentRaw,
      Buffer.from("\nendstream", "latin1"),
    ]),
  );
  const header = Buffer.from("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n", "latin1");
  const chunks: Buffer[] = [header];
  let offset = header.length;
  const offsets = new Map<number, number>();
  for (const num of [1, 2, 3, 4, 5]) {
    offsets.set(num, offset);
    const wrapped = Buffer.concat([
      Buffer.from(`${num} 0 obj\n`, "latin1"),
      objects.get(num)!,
      Buffer.from("\nendobj\n", "latin1"),
    ]);
    chunks.push(wrapped);
    offset += wrapped.length;
  }
  const xrefLines = ["xref\n0 6\n0000000000 65535 f \n"];
  for (let i = 1; i <= 5; i++) {
    xrefLines.push(`${String(offsets.get(i)!).padStart(10, "0")} 00000 n \n`);
  }
  chunks.push(
    Buffer.from(xrefLines.join(""), "latin1"),
    Buffer.from(
      `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`,
      "latin1",
    ),
  );
  return Buffer.concat(chunks);
}

export async function runPdfWorkflowScenario(
  ctx: ScenarioContext,
): Promise<boolean> {
  const pdfPath = path.join(ctx.root, "scanned.pdf");
  const pdfBytes = buildMinimalScannedEvalPdf();
  await fs.writeFile(pdfPath, pdfBytes);
  const sourceBefore = sha256(pdfBytes);

  const inspectRes = await ctx.invoke<{ classification: string }>([
    "pdf",
    "inspect",
    pdfPath,
  ]);
  assert.equal(inspectRes.classification, "scanned");

  const baseSpecPath = path.join(ctx.root, "base.spec.json");
  const initRes = await ctx.invoke<{ unverifiedPages: number[] }>([
    "pdf",
    "init-spec",
    pdfPath,
    "--output",
    baseSpecPath,
  ]);
  assert.deepEqual(initRes.unverifiedPages, [1]);

  const blocked = await ctx.invoke<{ code: string }>(
    [
      "pdf",
      "build-epub",
      baseSpecPath,
      "--output",
      path.join(ctx.root, "blocked.epub"),
    ],
    1,
  );
  assert.equal(blocked.code, "PDF_OCR_VERIFICATION_REQUIRED");

  const coverRaw = path.join(ctx.root, "cover-raw.png");
  const coverRestored = path.join(ctx.root, "cover-restored.png");
  const coverReports = path.join(ctx.root, "enhance-reports");
  const coverCanvas = Buffer.alloc(160 * 240 * 3, 240);
  for (let y = 30; y < 210; y++) {
    for (let x = 25; x < 135; x++) {
      const idx = (y * 160 + x) * 3;
      coverCanvas[idx] = (x * 2) % 255;
      coverCanvas[idx + 1] = 80;
      coverCanvas[idx + 2] = (y * 2) % 255;
    }
  }
  await sharp(coverCanvas, { raw: { width: 160, height: 240, channels: 3 } })
    .png()
    .toFile(coverRaw);

  const enhanceRes = await ctx.invoke<{
    generativeRedraw: boolean;
    comparisonImage: string;
  }>([
    "pdf",
    "enhance-image",
    coverRaw,
    "--output",
    coverRestored,
    "--denoise",
    "--sharpen",
    "--reports",
    coverReports,
  ]);
  assert.equal(enhanceRes.generativeRedraw, false);
  assert.ok((await fs.stat(enhanceRes.comparisonImage)).size > 0);

  const shardsDir = path.join(ctx.root, "shards");
  await ctx.invoke([
    "pdf",
    "shard-init",
    baseSpecPath,
    "--output",
    shardsDir,
    "--format",
    "md",
  ]);
  const baseSpec = await readJson<PdfSpec>(baseSpecPath);
  const renderPng = path.join(ctx.root, "p0001.png");
  await fs.copyFile(coverRaw, renderPng);
  const renderSha = sha256(await fs.readFile(renderPng));

  const editedDir = path.join(ctx.root, "edited-pages");
  await fs.mkdir(editedDir, { recursive: true });
  await fs.writeFile(
    path.join(editedDir, "p0001.md"),
    `---
page: 1
sourceSha256: "${baseSpec.source.sha256}"
transcribedBy: "worker-eval"
renderPath: "${renderPng}"
renderSha256: "${renderSha}"
dpi: 300
tilesReviewed: []
unresolved: []
---

# 第一章 山径

清风入林，泉水潺潺[^1]。

[^1]: 经独立核验的扫描页脚注。
`,
  );

  const validatedShard = await ctx.invoke<{
    status: string;
    pageCount: number;
  }>(["pdf", "validate-shard", editedDir]);
  assert.equal(validatedShard.status, "pass");
  assert.equal(validatedShard.pageCount, 1);

  const ledgerPath = path.join(ctx.root, "ledger.json");
  const ledgerInit = await ctx.invoke<{
    counts: { pending: number };
  }>(["pdf", "ledger", "init", baseSpecPath, "--output", ledgerPath]);
  assert.equal(ledgerInit.counts.pending, 1);

  const cropPlanPath = path.join(ctx.root, "crop-plan.json");
  await json(cropPlanPath, {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-crop-plan",
    crops: [
      {
        id: "fig-eval-01",
        page: 1,
        renderPath: renderPng,
        normalizedBox: { x: 0.1, y: 0.1, width: 0.7, height: 0.6 },
      },
    ],
  });
  const croppedDir = path.join(ctx.root, "cropped-figures");
  const cropRes = await ctx.invoke<{
    generativeRedraw: boolean;
    contactSheet: { path: string };
  }>(["pdf", "crop-figures", cropPlanPath, "--output", croppedDir]);
  assert.equal(cropRes.generativeRedraw, false);
  assert.ok((await fs.stat(cropRes.contactSheet.path)).size > 0);

  const mergedPath = path.join(ctx.root, "merged.spec.json");
  await ctx.invoke([
    "pdf",
    "merge-shards",
    baseSpecPath,
    "--shards",
    editedDir,
    "--output",
    mergedPath,
  ]);

  const mergedSpec = await readJson<PdfSpec>(mergedPath);
  mergedSpec.metadata.title = "扫描重建样本";
  mergedSpec.metadata.authors = ["测试作者"];
  mergedSpec.metadata.publisher = "测试出版社";
  mergedSpec.frontmatter.coverImage = coverRestored;
  mergedSpec.frontmatter.includeColophon = true;
  mergedSpec.frontmatter.colophon = {
    publisher: "测试出版社",
    copyright: "© 2026 测试出版社",
    lines: [],
  };
  await json(mergedPath, mergedSpec);

  const verPath = path.join(ctx.root, "verification.json");
  const verPayload: PdfVerificationFile = {
    schemaVersion: PDF_SPEC_SCHEMA_VERSION,
    kind: "quillbind-pdf-verification",
    sourceSha256: mergedSpec.source.sha256,
    verifierId: "verifier-eval",
    verifiedAt: "2026-11-21T00:00:00Z",
    pages: [
      {
        page: 1,
        renderSha256: renderSha,
        dpi: 300,
        tilesReviewed: [],
        transcribedBy: "worker-eval",
        verifiedBy: "verifier-eval",
        contentSha256: computePageContentSha256(mergedSpec.pages[0]),
        status: "verified",
        unresolved: [],
      },
    ],
  };
  await json(verPath, verPayload);

  const ledgerSynced = await ctx.invoke<{
    counts: { verified: number };
    readyToBuild: boolean;
  }>([
    "pdf",
    "ledger",
    "sync",
    ledgerPath,
    "--shards",
    editedDir,
    "--verification",
    verPath,
  ]);
  assert.equal(ledgerSynced.counts.verified, 1);
  assert.equal(ledgerSynced.readyToBuild, true);

  const chapterCheck = await ctx.invoke<{
    status: string;
    chaptersChecked: { id: string }[];
  }>(["pdf", "check-chapter", mergedPath, "--chapter", "1"]);
  assert.equal(chapterCheck.status, "pass");
  assert.equal(chapterCheck.chaptersChecked.length, 1);

  const outEpub = path.join(ctx.root, "rebuilt.epub");
  const built = await ctx.invoke<{
    status: string;
    frontmatterSpine: string[];
    colophonExcludedFromToc: boolean;
    validation: { status: string };
  }>([
    "pdf",
    "build-epub",
    mergedPath,
    "--verification",
    verPath,
    "--output",
    outEpub,
  ]);
  assert.equal(built.status, "pass");
  assert.deepEqual(built.frontmatterSpine, [
    "EPUB/cover.xhtml",
    "EPUB/titlepage.xhtml",
    "EPUB/colophon.xhtml",
    "EPUB/toc.xhtml",
  ]);
  assert.equal(built.colophonExcludedFromToc, true);
  assert.equal(built.validation.status, "pass");

  const inspectedEpub = await ctx.invoke<{ navigation: unknown }>([
    "inspect",
    outEpub,
  ]);
  assert.ok(
    !JSON.stringify(inspectedEpub.navigation).includes("colophon.xhtml"),
  );
  const validated = await ctx.invoke<{ status: string }>(["validate", outEpub]);
  assert.equal(validated.status, "pass");

  const repairedPdf = path.join(ctx.root, "repaired.pdf");
  const backupPdf = path.join(ctx.root, "scanned.backup.pdf");
  const repairRes = await ctx.invoke<{
    status: string;
    incrementalUpdate: boolean;
    ocrLayerVerified: boolean;
    preservedImageStreams: { verifiedBitIdentical: boolean };
  }>([
    "pdf",
    "repair-ocr",
    pdfPath,
    "--spec",
    mergedPath,
    "--verification",
    verPath,
    "--output",
    repairedPdf,
    "--backup",
    backupPdf,
  ]);
  assert.equal(repairRes.status, "pass");
  assert.equal(repairRes.incrementalUpdate, true);
  assert.equal(repairRes.ocrLayerVerified, true);
  assert.equal(repairRes.preservedImageStreams.verifiedBitIdentical, true);
  assert.equal(sha256(await fs.readFile(backupPdf)), sourceBefore);
  const repairedBytes = await fs.readFile(repairedPdf);
  assert.ok(repairedBytes.subarray(0, pdfBytes.length).equals(pdfBytes));
  assert.equal(sha256(await fs.readFile(pdfPath)), sourceBefore);

  const workDir = path.join(ctx.root, "clean-work-demo");
  await fs.mkdir(path.join(workDir, "pages-view"), { recursive: true });
  await fs.writeFile(path.join(workDir, "pages-view", "p0001.png"), "png-data");
  await json(path.join(workDir, "spec.merged.json"), {
    schemaVersion: 1,
    kind: "quillbind-pdf-spec",
    source: { path: pdfPath, sha256: sourceBefore },
  });
  const wrongAudit = path.join(workDir, "wrong-book-audit.json");
  await json(wrongAudit, {
    schemaVersion: 1,
    operation: "delivery-audit",
    ok: true,
    status: "completed",
    auditedSources: [{ path: "/other.pdf", sha256: "f".repeat(64) }],
    issues: [],
  });
  const wrongClean = await ctx.invoke<{ code: string }>(
    ["pdf", "clean-work", workDir, "--audit", wrongAudit],
    1,
  );
  assert.equal(wrongClean.code, "WORK_CLEAN_AUDIT_MISMATCH");

  const cleanAudit = path.join(workDir, "delivery-audit.json");
  await json(cleanAudit, {
    schemaVersion: 1,
    operation: "delivery-audit",
    ok: true,
    status: "completed",
    auditedSources: [{ path: pdfPath, sha256: sourceBefore }],
    issues: [],
  });
  const cleaned = await ctx.invoke<{
    reclaimedBytes: number;
    retainedCount: number;
    matchedSourceSha256s: string[];
  }>(["pdf", "clean-work", workDir, "--audit", cleanAudit]);
  assert.ok(cleaned.reclaimedBytes > 0);
  assert.ok(cleaned.retainedCount >= 2);
  assert.deepEqual(cleaned.matchedSourceSha256s, [sourceBefore]);

  ctx.evidence.push(
    "Unverified scanned PDF rejected with PDF_OCR_VERIFICATION_REQUIRED",
    "Shift-left pdf validate-shard, pdf check-chapter, pdf ledger init/sync, pdf crop-figures contact-sheet, and audit-gated pdf clean-work verified",
    "Independent verifier record enabled EPUB 3.3 rebuild with cover->titlepage->colophon->toc and colophon excluded from TOC",
    "Incremental PDF OCR repair preserved source prefix bytes and bit-identical image streams while verifying readback text",
    "Deterministic image enhancement produced comparison PNG without generative redraw; EPUBCheck passed and source PDF unchanged",
  );
  return false;
}
