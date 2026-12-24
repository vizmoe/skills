import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseWeReadDetailHtml,
  parseWeReadSearch,
} from "../packages/core/src/catalog.js";
import { resolveCoverFetch } from "../packages/core/src/cover-fetch.js";
import { coverImage } from "../packages/core/src/cover-image.js";
import { coverQa } from "../packages/core/src/cover-qa.js";
import { auditCover } from "../packages/core/src/covers.js";
import { inspectBytes } from "../packages/core/src/epub.js";
import { writePackageOpfAndContainer } from "../packages/core/src/pdf/epub-render.js";
import { renderPackage } from "../packages/core/src/render-package.js";
import { applyRepair, planFromBytes } from "../packages/core/src/repair.js";
import { repoRoot } from "../packages/core/src/runtime.js";
import { applySplit, auditSplit } from "../packages/core/src/split.js";
import { checkEpubConformance } from "../packages/core/src/validate.js";
import { attr, elements, NS, serialize } from "../packages/core/src/xml.js";
import { pack } from "../packages/core/src/zip.js";
import { candidate, copyBook } from "./helpers.js";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporary
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function tempDir() {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), "quillbind-cover-dual-qa-"),
  );
  temporary.push(dir);
  return dir;
}

async function makeColorCover(width: number, height: number) {
  const buf = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      buf[idx] = Math.round((x / Math.max(1, width - 1)) * 220 + 20);
      buf[idx + 1] = Math.round((y / Math.max(1, height - 1)) * 140 + 40);
      buf[idx + 2] = 175;
    }
  }
  return sharp(buf, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function makeMonochromeTitlepage(width: number, height: number) {
  // White background (~90%+) with monochrome black text-like bands in center.
  const buf = Buffer.alloc(width * height * 3, 252);
  const startX = Math.floor(width * 0.25);
  const endX = Math.floor(width * 0.75);
  for (const band of [0.22, 0.34, 0.42]) {
    const y0 = Math.floor(height * band);
    const y1 = y0 + Math.max(4, Math.floor(height * 0.025));
    for (let y = y0; y < y1; y++) {
      for (let x = startX; x < endX; x++) {
        const idx = (y * width + x) * 3;
        buf[idx] = 28;
        buf[idx + 1] = 28;
        buf[idx + 2] = 28;
      }
    }
  }
  return sharp(buf, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function buildEpubWithCover(options: {
  coverBytes: Buffer;
  includeProperty: boolean;
  includeMeta: boolean;
  metaContentOverride?: string;
  version?: "2.0" | "3.0";
}) {
  const root = await copyBook();
  temporary.push(root);
  const baseBytes =
    options.version === "2.0"
      ? await fs.readFile(path.join(repoRoot, "examples/repair/legacy.epub"))
      : await candidate(root);
  const info = inspectBytes(baseBytes);
  const entries = new Map(
    [...info.entries].map(([name, entry]) => [name, entry.bytes]),
  );
  const folder = path.posix.dirname(info.packagePath);
  const manifest = elements(info.packageDocument, "manifest", NS.opf)[0];
  const spine = elements(info.packageDocument, "spine", NS.opf)[0];
  const metadata = elements(info.packageDocument, "metadata", NS.opf)[0];

  const imgItem = info.packageDocument.createElementNS(NS.opf, "item");
  imgItem.setAttribute("id", "cover-img");
  imgItem.setAttribute("href", "cover.jpg");
  imgItem.setAttribute("media-type", "image/jpeg");
  if (options.includeProperty) {
    imgItem.setAttribute("properties", "cover-image");
  }
  manifest.appendChild(imgItem);

  const pageItem = info.packageDocument.createElementNS(NS.opf, "item");
  pageItem.setAttribute("id", "cover-page");
  pageItem.setAttribute("href", "cover.xhtml");
  pageItem.setAttribute("media-type", "application/xhtml+xml");
  manifest.appendChild(pageItem);

  const itemref = info.packageDocument.createElementNS(NS.opf, "itemref");
  itemref.setAttribute("idref", "cover-page");
  spine.insertBefore(itemref, spine.firstChild);

  if (options.includeMeta) {
    const meta = info.packageDocument.createElementNS(NS.opf, "meta");
    meta.setAttribute("name", "cover");
    meta.setAttribute("content", options.metaContentOverride ?? "cover-img");
    metadata.appendChild(meta);
  }

  entries.set(`${folder}/cover.jpg`, options.coverBytes);
  entries.set(
    `${folder}/cover.xhtml`,
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><html xmlns="${NS.xhtml}" lang="en" xml:lang="en"><head><title>Cover</title><style>html,body{margin:0;padding:0}body{text-align:center}img{display:block;margin:0 auto;max-width:100%;max-height:100vh;object-fit:contain}</style></head><body><div><img src="cover.jpg" alt="Cover"/></div></body></html>`,
    ),
  );
  entries.set(info.packagePath, Buffer.from(serialize(info.packageDocument)));
  return { root, bytes: pack(entries, 946684800) };
}

describe("EPUB 3 dual cover declaration and cover quality enforcement", () => {
  it("repairs cover-image-only and meta-cover-only EPUBs to emit dual declarations with 0 EPUBCheck errors/warnings", async () => {
    const coverBytes = await makeColorCover(600, 900);

    // Case 1: EPUB 3 with properties="cover-image" only (missing <meta name="cover">)
    const onlyProp = await buildEpubWithCover({
      coverBytes,
      includeProperty: true,
      includeMeta: false,
    });
    const planProp = planFromBytes(onlyProp.bytes);
    expect(planProp.actions.map((a) => a.ruleId)).toContain(
      "cover-declaration",
    );
    const repairedProp = applyRepair(onlyProp.bytes, planProp);
    const afterProp = inspectBytes(repairedProp.bytes, true);
    const metaAfterProp = elements(
      afterProp.packageDocument,
      "meta",
      NS.opf,
    ).filter((el) => attr(el, "name") === "cover");
    expect(metaAfterProp).toHaveLength(1);
    expect(attr(metaAfterProp[0], "content")).toBe("cover-img");
    expect(
      afterProp.manifest.find((item) => item.id === "cover-img")?.properties,
    ).toContain("cover-image");
    // Idempotent second repair
    expect(applyRepair(repairedProp.bytes).bytes).toEqual(repairedProp.bytes);
    const out1 = path.join(onlyProp.root, "repaired-prop.epub");
    await fs.writeFile(out1, repairedProp.bytes);
    const conf1 = await checkEpubConformance(out1, {
      reports: path.join(onlyProp.root, "rep1"),
    });
    expect(conf1.status).toBe("pass");
    expect(conf1.epubcheck.messages).toEqual([]);

    // Case 2: EPUB 3 with <meta name="cover"> only (missing properties="cover-image")
    const onlyMeta = await buildEpubWithCover({
      coverBytes,
      includeProperty: false,
      includeMeta: true,
    });
    const planMeta = planFromBytes(onlyMeta.bytes);
    expect(planMeta.actions.map((a) => a.ruleId)).toContain(
      "cover-declaration",
    );
    const repairedMeta = applyRepair(onlyMeta.bytes, planMeta);
    const afterMeta = inspectBytes(repairedMeta.bytes, true);
    expect(
      afterMeta.manifest.find((item) => item.id === "cover-img")?.properties,
    ).toContain("cover-image");
    expect(
      elements(afterMeta.packageDocument, "meta", NS.opf)
        .filter((el) => attr(el, "name") === "cover")
        .map((el) => attr(el, "content")),
    ).toEqual(["cover-img"]);
    expect(applyRepair(repairedMeta.bytes).bytes).toEqual(repairedMeta.bytes);
    const out2 = path.join(onlyMeta.root, "repaired-meta.epub");
    await fs.writeFile(out2, repairedMeta.bytes);
    const conf2 = await checkEpubConformance(out2, {
      reports: path.join(onlyMeta.root, "rep2"),
    });
    expect(conf2.status).toBe("pass");
    expect(conf2.epubcheck.messages).toEqual([]);
  });

  it("emits dual cover declarations in splitPackage, renderPackage, and PDF OPF builder", async () => {
    const coverBytes = await makeColorCover(500, 750);

    // 1. renderPackage
    const ch1Doc = {
      id: "ch1",
      href: "EPUB/text/ch1.xhtml",
      title: "Ch 1",
      language: "en",
      source: "chapters/01.md",
      direction: "ltr" as const,
      writingMode: "horizontal-tb" as const,
      sections: [],
      footnotes: [],
      blocks: [],
    };
    const rendered = renderPackage(
      {
        metadata: {
          title: "Dual Cover Book",
          language: "en",
          identifier: {
            scheme: "uuid",
            value: "urn:uuid:11111111-1111-4111-8111-111111111111",
          },
          authors: [{ name: "Author" }],
          description: "Desc",
          tags: [],
          publication: { isbn: null },
          modified: "2026-01-01T00:00:00Z",
        },
        theme: "literature",
        citations: [],
        cover: "EPUB/images/cover.jpg",
        documents: [ch1Doc],
        navigation: [
          { title: "Ch 1", href: "EPUB/text/ch1.xhtml", children: [] },
        ],
        resources: [
          {
            id: "cover-asset",
            href: "EPUB/images/cover.jpg",
            mediaType: "image/jpeg",
            bytes: coverBytes,
          },
        ],
      },
      [{ doc: ch1Doc, properties: [] }],
    );
    const renderedOpf = Buffer.from(rendered.get("EPUB/package.opf")!).toString(
      "utf8",
    );
    expect(renderedOpf).toContain('properties="cover-image"');
    expect(renderedOpf).toContain('<meta name="cover" content="cover-asset"/>');

    // 2. writePackageOpfAndContainer (PDF -> EPUB)
    const pdfEntries = new Map<string, Uint8Array>();
    writePackageOpfAndContainer({
      spec: {
        schemaVersion: 1,
        kind: "quillbind-pdf-spec",
        source: {
          path: "/tmp/book.pdf",
          sha256: "a".repeat(64),
          pdfVersion: "1.7",
          pageCount: 1,
          classification: "digital",
        },
        metadata: {
          title: "PDF Book",
          authors: ["Author"],
          language: "en",
          description: "",
          tags: [],
        },
        frontmatter: {
          coverImage: "cover.jpg",
        },
        outline: [],
        shards: [],
        pages: [],
      },
      lang: "en",
      hasVisual: true,
      hasPageList: false,
      manifestItems: [
        {
          id: "nav",
          href: "nav.xhtml",
          mediaType: "application/xhtml+xml",
          properties: ["nav"],
        },
        {
          id: "cover-image",
          href: "images/cover-image.jpg",
          mediaType: "image/jpeg",
          properties: ["cover-image"],
        },
      ],
      spineIds: ["ch1"],
      set: (p, v) =>
        pdfEntries.set(p, typeof v === "string" ? Buffer.from(v) : v),
    });
    const pdfOpf = Buffer.from(pdfEntries.get("EPUB/package.opf")!).toString(
      "utf8",
    );
    expect(pdfOpf).toContain('properties="cover-image"');
    expect(pdfOpf).toContain('<meta name="cover" content="cover-image"/>');

    // 3. splitPackage (applySplit)
    const { bytes: splitSource } = await buildEpubWithCover({
      coverBytes,
      includeProperty: true,
      includeMeta: true,
    });
    const plan = await auditSplit(splitSource, {
      modified: "2026-10-08T00:00:00Z",
    });
    const coverUnit = plan.inventory.units.find((u) =>
      u.path.endsWith("cover.xhtml"),
    )!;
    const bodyUnits = plan.inventory.units.filter(
      (u) => !u.path.endsWith("cover.xhtml"),
    );
    plan.volumes = [
      {
        key: "vol-1",
        from: coverUnit.key,
        through: bodyUnits.at(-1)!.key,
        boundaryEvidence: "Full volume with cover",
        navigation: [
          { unit: coverUnit.key, label: "Cover" },
          ...bodyUnits.map((u, idx) => ({
            unit: u.key,
            label: `Section ${idx + 1}`,
          })),
        ],
        metadata: {
          identifier: "urn:uuid:22222222-2222-4222-8222-222222222222",
          title: "Vol 1",
          language: "en",
          creators: [{ name: "Author", role: "aut" }],
          description: "Desc",
          publisher: "Pub",
          date: "2026-01-01",
          isbn: null,
          isbnEvidence: "No ISBN in synthetic fixture",
          tags: ["Literature.Light Novel"],
          series: null,
          cover: {
            document: coverUnit.path,
            image: inspectBytes(splitSource).manifest.find(
              (m) => m.id === "cover-img",
            )!.path,
            evidence: "Volume cover page",
          },
          evidence: ["Synthetic split fixture"],
        },
      },
    ];
    const splitOut = await applySplit(splitSource, plan);
    const splitInfo = inspectBytes(splitOut.volumes[0]!.bytes, true);
    expect(
      splitInfo.manifest.find((m) => m.id === "cover-img")?.properties,
    ).toContain("cover-image");
    expect(
      elements(splitInfo.packageDocument, "meta", NS.opf)
        .filter((el) => attr(el, "name") === "cover")
        .map((el) => attr(el, "content")),
    ).toEqual(["cover-img"]);
  });

  it("flags declaration parity errors, tiny thumbnails, low-res covers, and monochrome inner title pages in auditCover and coverQa", async () => {
    const tiny = await makeColorCover(70, 102);
    const lowRes = await makeColorCover(428, 616);
    const titlepage = await makeMonochromeTitlepage(1200, 1700);
    const crisp = await makeColorCover(800, 1200);

    // 1. Missing meta[name=cover] + tiny cover
    const tinyEpub = await buildEpubWithCover({
      coverBytes: tiny,
      includeProperty: true,
      includeMeta: false,
    });
    const tinyAudit = await auditCover(tinyEpub.bytes, "epub");
    const tinyCodes = (
      tinyAudit.inventory as { findings?: Array<{ code: string }> }
    ).findings?.map((f) => f.code);
    expect(tinyCodes).toEqual(
      expect.arrayContaining(["COVER_META_MISSING", "COVER_TOO_SMALL"]),
    );

    // 2. Missing properties="cover-image" + low-res cover
    const lowResEpub = await buildEpubWithCover({
      coverBytes: lowRes,
      includeProperty: false,
      includeMeta: true,
    });
    const lowResAudit = await auditCover(lowResEpub.bytes, "epub");
    const lowResCodes = (
      lowResAudit.inventory as { findings?: Array<{ code: string }> }
    ).findings?.map((f) => f.code);
    expect(lowResCodes).toEqual(
      expect.arrayContaining(["COVER_PROPERTY_MISSING", "COVER_LOW_RES"]),
    );

    // 3. Mismatched meta[name=cover] content + monochrome inner title page (扉页)
    const tpEpub = await buildEpubWithCover({
      coverBytes: titlepage,
      includeProperty: true,
      includeMeta: true,
      metaContentOverride: "wrong-id",
    });
    const tpAudit = await auditCover(tpEpub.bytes, "epub");
    const tpCodes = (
      tpAudit.inventory as { findings?: Array<{ code: string }> }
    ).findings?.map((f) => f.code);
    expect(tpCodes).toEqual(
      expect.arrayContaining([
        "COVER_DECLARATION_MISMATCH",
        "COVER_LIKELY_TITLEPAGE",
      ]),
    );

    // 4. Crisp dual-declared color cover has zero findings
    const crispEpub = await buildEpubWithCover({
      coverBytes: crisp,
      includeProperty: true,
      includeMeta: true,
    });
    const crispAudit = await auditCover(crispEpub.bytes, "epub");
    expect(
      (crispAudit.inventory as { findings?: Array<{ code: string }> }).findings,
    ).toEqual([]);

    // 5. coverQa rejects tiny 70x102 thumbnail cover
    const tinyDual = await buildEpubWithCover({
      coverBytes: tiny,
      includeProperty: true,
      includeMeta: true,
    });
    const tinyFile = path.join(tinyDual.root, "tiny.epub");
    await fs.writeFile(tinyFile, tinyDual.bytes);
    const tinyInfo = inspectBytes(tinyDual.bytes, true);
    const tinyImgPath = tinyInfo.manifest.find(
      (m) => m.id === "cover-img",
    )!.path;
    const tinyDocPath = tinyInfo.manifest.find(
      (m) => m.id === "cover-page",
    )!.path;
    await expect(
      coverQa(
        tinyFile,
        {
          format: "epub",
          image: await coverImage(tiny),
          imagePath: tinyImgPath,
          documentPath: tinyDocPath,
        },
        path.join(tinyDual.root, "tiny-qa"),
      ),
    ).rejects.toMatchObject({ code: "COVER_TOO_SMALL" });
  });

  it("upgrades WeRead /s_ and /t6_ cover URLs to high-res /t9_ in catalog/weread and cover-fetch (with 404 fallback)", async () => {
    const searchHits = parseWeReadSearch({
      books: [
        {
          bookInfo: {
            bookId: "3300099999",
            title: "沙丘",
            author: "弗兰克·赫伯特",
            cover:
              "https://wfqqreader-1252317822.image.myqcloud.com/cover/999/3300099999/s_3300099999.jpg",
          },
        },
      ],
    });
    expect(searchHits[0]?.entry.coverUrl).toBe(
      "https://wfqqreader-1252317822.image.myqcloud.com/cover/999/3300099999/t9_3300099999.jpg",
    );

    const detailHtml = `<html><script>window.__INITIAL_STATE__=${JSON.stringify(
      {
        reader: {
          bookInfo: {
            bookId: "3300099999",
            title: "沙丘",
            cover: "https://cdn.weread.qq.com/weread/cover/t6_3300099999.jpg",
          },
        },
      },
    )};</script></html>`;
    const detailEntry = parseWeReadDetailHtml(
      detailHtml,
      "https://weread.qq.com/web/bookDetail/abc12345def67890",
    );
    expect(detailEntry?.coverUrl).toBe(
      "https://cdn.weread.qq.com/weread/cover/t9_3300099999.jpg",
    );

    const qqmailHits = parseWeReadSearch({
      books: [
        {
          bookInfo: {
            bookId: "3300003093",
            title: "世纪三部曲",
            cover:
              "https://rescdn.qqmail.com/weread/cover/93/3300003093/t6_3300003093.jpg",
          },
        },
      ],
    });
    expect(qqmailHits[0]?.entry.coverUrl).toBe(
      "https://rescdn.qqmail.com/weread/cover/93/3300003093/t9_3300003093.jpg",
    );

    // cover-fetch upgrades /s_ -> /t9_
    const dir = await tempDir();
    const hiResJpg = await makeColorCover(800, 1200);
    const selPath = path.join(dir, "sel.json");
    await fs.writeFile(
      selPath,
      JSON.stringify({
        url: "https://cdn.weread.qq.com/weread/cover/76/YueWen_123/s_YueWen_123.jpg",
        matchEvidence: ["WeRead cover for Dune"],
      }),
    );
    const requested: string[] = [];
    const fetched = await resolveCoverFetch(selPath, {
      output: path.join(dir, "dune.jpg"),
      online: true,
      fetcher: async ({ url }) => {
        requested.push(url);
        return {
          status: 200,
          headers: { "content-type": "image/jpeg" },
          bytes: hiResJpg,
        };
      },
    });
    expect(requested[0]).toBe(
      "https://cdn.weread.qq.com/weread/cover/76/YueWen_123/t9_YueWen_123.jpg",
    );
    expect(fetched.sourceUrl).toBe(
      "https://cdn.weread.qq.com/weread/cover/76/YueWen_123/t9_YueWen_123.jpg",
    );

    // cover-fetch falls back to original /s_ URL when /t9_ returns 404
    const fallbackOut = path.join(dir, "fallback.jpg");
    const requestedFallback: string[] = [];
    const fetchedFallback = await resolveCoverFetch(selPath, {
      output: fallbackOut,
      online: true,
      fetcher: async ({ url }) => {
        requestedFallback.push(url);
        if (url.includes("/t9_")) {
          return {
            status: 404,
            headers: {} as Record<string, string>,
            bytes: Buffer.alloc(0),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "image/jpeg" } as Record<string, string>,
          bytes: hiResJpg,
        };
      },
    });
    expect(requestedFallback).toEqual([
      "https://cdn.weread.qq.com/weread/cover/76/YueWen_123/t9_YueWen_123.jpg",
      "https://cdn.weread.qq.com/weread/cover/76/YueWen_123/s_YueWen_123.jpg",
    ]);
    expect(fetchedFallback.sourceUrl).toBe(
      "https://cdn.weread.qq.com/weread/cover/76/YueWen_123/s_YueWen_123.jpg",
    );

    // cover-fetch falls back /t9_ -> /t6_ -> /s_ when a catalog lock already holds /t9_
    const t9SelPath = path.join(dir, "t9-sel.json");
    await fs.writeFile(
      t9SelPath,
      JSON.stringify({
        url: "https://rescdn.qqmail.com/weread/cover/93/3300003093/t9_3300003093.jpg",
        matchEvidence: ["WeRead catalog lock cover"],
      }),
    );
    const requestedDowngrade: string[] = [];
    const fetchedDowngrade = await resolveCoverFetch(t9SelPath, {
      output: path.join(dir, "downgrade.jpg"),
      online: true,
      fetcher: async ({ url }) => {
        requestedDowngrade.push(url);
        if (url.includes("/t9_") || url.includes("/t6_")) {
          return {
            status: 404,
            headers: {} as Record<string, string>,
            bytes: Buffer.alloc(0),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "image/jpeg" } as Record<string, string>,
          bytes: hiResJpg,
        };
      },
    });
    expect(requestedDowngrade).toEqual([
      "https://rescdn.qqmail.com/weread/cover/93/3300003093/t9_3300003093.jpg",
      "https://rescdn.qqmail.com/weread/cover/93/3300003093/t6_3300003093.jpg",
      "https://rescdn.qqmail.com/weread/cover/93/3300003093/s_3300003093.jpg",
    ]);
    expect(fetchedDowngrade.sourceUrl).toBe(
      "https://rescdn.qqmail.com/weread/cover/93/3300003093/s_3300003093.jpg",
    );
  });
});
