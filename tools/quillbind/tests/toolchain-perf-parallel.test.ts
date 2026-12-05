import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { candidate, copyBook } from "./helpers.js";
import { recordedZhconvert } from "./zhconvert-fixture.js";
import { repoRoot } from "../packages/core/src/runtime.js";
import {
  crc32,
  inspectZipIndex,
  pack,
  packArchive,
  unpack,
} from "../packages/core/src/zip.js";
import { patchZip } from "../packages/core/src/zip-patch.js";
import { validateEpub } from "../packages/core/src/validate.js";
import { ZhconvertSession } from "../packages/core/src/zhconvert.js";
import { convertEpub } from "../packages/core/src/convert-epub.js";
import {
  getPdfLedgerStatus,
  initPdfLedger,
  syncPdfLedger,
} from "../packages/core/src/pdf/ledger.js";
import { PDF_SPEC_SCHEMA_VERSION } from "../packages/core/src/pdf-model.js";
import { sha256 } from "../packages/core/src/hash.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("toolchain performance and parallel-safety primitives", () => {
  it("computes IEEE CRC32 identically via native zlib and stores pre-compressed media uncompressed", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
    expect(crc32(Buffer.alloc(0))).toBe(0);

    const jpgPayload = Buffer.alloc(4096, 0xab);
    const pngPayload = Buffer.alloc(4096, 0xcd);
    const textPayload = Buffer.from("<p>Hello world</p>".repeat(200));
    const archive = packArchive(
      new Map<string, Uint8Array>([
        ["mimetype", Buffer.from("application/epub+zip")],
        ["EPUB/cover.jpg", jpgPayload],
        ["EPUB/fig.png", pngPayload],
        ["EPUB/chapter.xhtml", textPayload],
      ]),
      946684800,
    );
    const { entries } = inspectZipIndex(archive);
    expect(entries.get("mimetype")?.method).toBe(0);
    expect(entries.get("EPUB/cover.jpg")?.method).toBe(0);
    expect(entries.get("EPUB/fig.png")?.method).toBe(0);
    expect(entries.get("EPUB/chapter.xhtml")?.method).toBe(8);

    const roundTrip = unpack(archive);
    expect(roundTrip.get("EPUB/cover.jpg")?.bytes.equals(jpgPayload)).toBe(
      true,
    );
    expect(roundTrip.get("EPUB/fig.png")?.bytes.equals(pngPayload)).toBe(true);
    expect(roundTrip.get("EPUB/chapter.xhtml")?.bytes.equals(textPayload)).toBe(
      true,
    );
  });

  it("patchZip preserves untouched members byte-for-byte via index fast-path and unpack catches CRC corruption", () => {
    const coverBytes = Buffer.alloc(8192, 0x5a);
    const opfBefore = Buffer.from("<package><title>Before</title></package>");
    const opfAfter = Buffer.from("<package><title>After</title></package>");
    const before = pack(
      new Map<string, Uint8Array>([
        ["mimetype", Buffer.from("application/epub+zip")],
        ["EPUB/package.opf", opfBefore],
        ["EPUB/images/cover.jpg", coverBytes],
      ]),
      946684800,
    );
    const beforeIdx = inspectZipIndex(before).entries;
    const after = patchZip(before, new Map([["EPUB/package.opf", opfAfter]]));
    const afterIdx = inspectZipIndex(after).entries;

    const coverBefore = beforeIdx.get("EPUB/images/cover.jpg")!;
    const coverAfter = afterIdx.get("EPUB/images/cover.jpg")!;
    expect(coverAfter.method).toBe(coverBefore.method);
    expect(
      after
        .subarray(coverAfter.offset, coverAfter.recordEnd)
        .equals(before.subarray(coverBefore.offset, coverBefore.recordEnd)),
    ).toBe(true);

    const unpacked = unpack(after);
    expect(unpacked.get("EPUB/package.opf")?.bytes.equals(opfAfter)).toBe(true);
    expect(
      unpacked.get("EPUB/images/cover.jpg")?.bytes.equals(coverBytes),
    ).toBe(true);

    // Tampering with an untouched member's payload must be rejected on readback.
    const tampered = Buffer.from(after);
    tampered[coverAfter.dataStart] ^= 0xff;
    expect(() => unpack(tampered)).toThrow(/CRC/iu);
  });

  it("isolates default validateEpub report directories per file under 4-way concurrent inbox validation", async () => {
    const inbox = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-concurrent-val-"),
    );
    tempDirs.push(inbox);
    const bookRoot = await copyBook("literature");
    tempDirs.push(bookRoot);
    const epubBytes = await candidate(bookRoot);
    const files = await Promise.all(
      [1, 2, 3, 4].map(async (i) => {
        const target = path.join(inbox, `book-${i}.epub`);
        await fs.writeFile(target, epubBytes);
        return target;
      }),
    );

    const results = await Promise.all(files.map((file) => validateEpub(file)));
    for (const [idx, res] of results.entries()) {
      expect(res.status).toBe("pass");
      const reportFile = path.join(`${files[idx]!}.reports`, "epubcheck.json");
      const stat = await fs.stat(reportFile);
      expect(stat.isFile()).toBe(true);
    }
    await expect(fs.stat(path.join(inbox, "reports"))).rejects.toThrow();
  }, 60000);

  it("serializes concurrent syncPdfLedger writes via lockfile without losing shard updates", async () => {
    const dir = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-ledger-lock-"),
    );
    tempDirs.push(dir);
    const sourceSha = sha256("fake-scanned-pdf");
    const baseSpecPath = path.join(dir, "base-spec.json");
    const pages = [1, 2, 3, 4].map((page) => ({
      page,
      widthPt: 600,
      heightPt: 800,
      rotate: 0 as const,
      classification: "scanned" as const,
      ocrTrust: "none" as const,
      blocks: [],
      footnotes: [],
    }));
    await fs.writeFile(
      baseSpecPath,
      JSON.stringify({
        schemaVersion: PDF_SPEC_SCHEMA_VERSION,
        kind: "quillbind-pdf-spec",
        source: {
          path: path.join(dir, "scan.pdf"),
          sha256: sourceSha,
          pdfVersion: "1.4",
          pageCount: 4,
          classification: "scanned",
        },
        metadata: {
          title: "Scan",
          language: "zh-Hans",
          authors: ["Author"],
          description: "Synthetic scan",
          tags: [],
        },
        frontmatter: {},
        outline: [],
        shards: [],
        pages,
      }),
    );
    const ledgerPath = path.join(dir, "ledger.json");
    await initPdfLedger(baseSpecPath, ledgerPath);

    const shardDirs = await Promise.all(
      [1, 2, 3, 4].map(async (page) => {
        const shardDir = path.join(dir, `shard-${page}`);
        await fs.mkdir(shardDir, { recursive: true });
        await fs.writeFile(
          path.join(shardDir, `p${String(page).padStart(4, "0")}.json`),
          JSON.stringify({
            schemaVersion: PDF_SPEC_SCHEMA_VERSION,
            kind: "quillbind-pdf-page",
            sourceSha256: sourceSha,
            page: {
              page,
              widthPt: 600,
              heightPt: 800,
              rotate: 0,
              classification: "scanned",
              ocrTrust: "verified",
              blocks: [
                {
                  kind: "paragraph",
                  text: `Page ${page} content`,
                },
              ],
              footnotes: [],
              transcription: {
                transcribedBy: `worker-${page}`,
                unresolved: [],
              },
            },
          }),
        );
        return shardDir;
      }),
    );

    await Promise.all(
      shardDirs.map((shardDir) =>
        syncPdfLedger(ledgerPath, { shards: shardDir }),
      ),
    );

    const finalStatus = await getPdfLedgerStatus(ledgerPath);
    expect(finalStatus.counts.transcribed).toBe(4);
    expect(finalStatus.counts.pending).toBe(0);
    await expect(fs.stat(`${ledgerPath}.lock`)).rejects.toThrow();
  });

  it("writes epub convert --lock to isolated workDir without leaving a lock in the inbox", async () => {
    const dir = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-convert-lock-"),
    );
    tempDirs.push(dir);
    const inbox = path.join(dir, "inbox");
    const work = path.join(dir, "work");
    await fs.mkdir(inbox, { recursive: true });
    await fs.mkdir(work, { recursive: true });
    const bookRoot = await copyBook("literature");
    tempDirs.push(bookRoot);
    const input = path.join(inbox, "source.epub");
    await fs.writeFile(input, await candidate(bookRoot));
    const output = path.join(work, "converted.epub");
    const lockPath = path.join(work, "custom.conversion.lock.json");

    const res = await convertEpub(input, {
      output,
      lockPath,
      target: "china",
      online: true,
      fetcher: recordedZhconvert(),
    });
    expect(res.status).toBe("pass");
    expect((await fs.stat(lockPath)).isFile()).toBe(true);
    const inboxEntries = await fs.readdir(inbox);
    expect(inboxEntries).toEqual(["source.epub"]);
  }, 60000);

  it("reassembles out-of-order concurrent zhconvert batches deterministically", async () => {
    const baseFetcher = recordedZhconvert({ limit: 1200 });
    let convertCall = 0;
    const delayedFetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/convert")) {
        const callNum = ++convertCall;
        // Make batch 1 resolve slower than batch 2 to prove piece-indexed reassembly!
        if (callNum === 1) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
      }
      return baseFetcher(url, init);
    });
    const session = new ZhconvertSession({
      target: "traditional",
      fetcher: delayedFetcher,
    });
    const longText = Array.from(
      { length: 40 },
      (_, i) => `第${i + 1}段简体书内容测试。`,
    ).join("\n");
    const [converted] = await session.translate([longText]);
    expect(convertCall).toBeGreaterThan(1);
    expect(converted).toBe(
      longText
        .replace(/简/g, "簡")
        .replace(/体/g, "體")
        .replace(/书/g, "書")
        .replace(/测/g, "測")
        .replace(/试/g, "試"),
    );
  });

  it("supports --compact CLI output and fast-path --version via bundled wrapper", async () => {
    const skillWrapper = path.resolve(
      repoRoot,
      "../../skills/quillbind/scripts/quillbind.ts",
    );
    const { stdout: versionOut } = await execFileAsync(
      process.execPath,
      [skillWrapper, "--version", "--json"],
      { env: { ...process.env, QUILLBIND_ROOT: repoRoot } },
    );
    expect(JSON.parse(versionOut) as { version: string }).toMatchObject({
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/u),
    });

    const bookRoot = await copyBook("literature");
    tempDirs.push(bookRoot);
    const epubPath = path.join(bookRoot, "book.epub");
    await fs.writeFile(epubPath, await candidate(bookRoot));

    const { stdout: compactOut } = await execFileAsync(
      process.execPath,
      [skillWrapper, "epub", "inspect", epubPath, "--json", "--compact"],
      { env: { ...process.env, QUILLBIND_ROOT: repoRoot } },
    );
    const parsed = JSON.parse(compactOut) as Record<string, unknown>;
    expect(parsed.validation).toBe("not-run");
    expect(typeof parsed.title).toBe("string");

    // Verify --compact is accepted on strict assertOnlyOptions subcommands (e.g. metadata ratings-audit).
    const { stdout: ratingsCompact } = await execFileAsync(
      process.execPath,
      [
        skillWrapper,
        "metadata",
        "ratings-audit",
        epubPath,
        "--json",
        "--compact",
      ],
      { env: { ...process.env, QUILLBIND_ROOT: repoRoot } },
    );
    const ratingsParsed = JSON.parse(ratingsCompact) as Record<string, unknown>;
    expect(ratingsParsed.operation).toBe("ratings");
    expect(ratingsParsed.format).toBe("epub");
  });
});
