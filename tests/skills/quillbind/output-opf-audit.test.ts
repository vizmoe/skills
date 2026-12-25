import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { installSkillCopy, runNode, sha256, SKILL_DIR } from "./support.ts";

const DELIVERY = path.join(SKILL_DIR, "scripts/delivery-audit.ts");

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/** Build a valid PNG header + minimal IHDR chunk with the requested width/height. */
function makeMinimalPng(width: number, height: number): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Minimal valid ZIP writer (STORE + DEFLATE) for real EPUB fixtures. */
function buildZip(entries: Array<[string, Buffer, boolean?]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const [name, data, compress = true] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const method = compress ? 8 : 0;
    const payload = compress ? deflateRawSync(data) : data;
    const checksum = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);

    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

type SyntheticCredit =
  string | { name: string; role?: string; epub2Role?: boolean };

interface SyntheticEpubOptions {
  title: string;
  creators?: SyntheticCredit[];
  contributors?: SyntheticCredit[];
  language?: string;
  series?: { name: string; position?: string; type?: "series" | "set" };
  calibreSeries?: { name: string; index?: string };
  cover?: {
    width: number;
    height: number;
    includeProperty: boolean;
    includeMeta: boolean;
    metaContent?: string;
  };
}

function renderSyntheticCredits(
  tag: "dc:creator" | "dc:contributor",
  idPrefix: string,
  entries: SyntheticCredit[],
): string {
  return entries
    .map((entry, idx) => {
      if (typeof entry === "string") return `<${tag}>${entry}</${tag}>`;
      if (entry.role && entry.epub2Role) {
        return `<${tag} opf:role="${entry.role}">${entry.name}</${tag}>`;
      }
      if (entry.role) {
        const id = `${idPrefix}-${idx + 1}`;
        return `<${tag} id="${id}">${entry.name}</${tag}><meta refines="#${id}" property="role" scheme="marc:relators">${entry.role}</meta>`;
      }
      return `<${tag}>${entry.name}</${tag}>`;
    })
    .join("");
}

function buildSyntheticEpub(opts: SyntheticEpubOptions): Buffer {
  const creatorsXml = renderSyntheticCredits(
    "dc:creator",
    "creator",
    opts.creators ?? ["Author"],
  );
  const contributorsXml = renderSyntheticCredits(
    "dc:contributor",
    "contributor",
    opts.contributors ?? [],
  );
  const seriesXml = opts.series
    ? `<meta property="belongs-to-collection" id="c01">${opts.series.name}</meta>` +
      `<meta refines="#c01" property="collection-type">${opts.series.type ?? "series"}</meta>` +
      (opts.series.position
        ? `<meta refines="#c01" property="group-position">${opts.series.position}</meta>`
        : "")
    : "";
  const calibreSeriesXml = opts.calibreSeries
    ? `<meta name="calibre:series" content="${opts.calibreSeries.name}"/>` +
      (opts.calibreSeries.index
        ? `<meta name="calibre:series_index" content="${opts.calibreSeries.index}"/>`
        : "")
    : "";
  const coverMetaXml = opts.cover?.includeMeta
    ? `<meta name="cover" content="${opts.cover.metaContent ?? "cover-img"}"/>`
    : "";
  const coverManifestXml = opts.cover
    ? `<item id="cover-img" href="images/cover.png" media-type="image/png"${opts.cover.includeProperty ? ' properties="cover-image"' : ""}/>`
    : "";

  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:11111111-1111-4111-8111-111111111111</dc:identifier>
    <dc:title>${opts.title}</dc:title>
    <dc:language>${opts.language ?? "zh-Hans-CN"}</dc:language>
    ${creatorsXml}
    ${contributorsXml}
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
    ${seriesXml}
    ${calibreSeriesXml}
    ${coverMetaXml}
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    ${coverManifestXml}
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`;

  const entries: Array<[string, Buffer, boolean?]> = [
    ["mimetype", Buffer.from("application/epub+zip"), false],
    [
      "META-INF/container.xml",
      Buffer.from(
        `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
      ),
    ],
    ["OEBPS/content.opf", Buffer.from(opf, "utf8")],
  ];
  if (opts.cover) {
    entries.push([
      "OEBPS/images/cover.png",
      makeMinimalPng(opts.cover.width, opts.cover.height),
    ]);
  }
  return buildZip(entries);
}

async function runAudit(reportPath: string, scriptPath = DELIVERY) {
  const res = await runNode([scriptPath, "audit", "--input", reportPath]);
  const body = res.stdout.trim() || res.stderr.trim();
  return {
    rc: res.exitCode,
    payload: JSON.parse(body) as {
      ok: boolean;
      issues: Array<{ code: string; [key: string]: unknown }>;
    },
  };
}

describe("real-EPUB OPF audit enforcement in delivery-audit.ts", () => {
  it("enforces standardized <Series> (<NN>) <Volume Title> OPF dc:title on series EPUBs while respecting local-insertion and non-series sets", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-opf-series-"),
    );
    tempDirs.push(root);
    const src = path.join(root, "src.epub");
    await fs.writeFile(src, "src");

    const bareOut = path.join(root, "世纪三部曲 (01) 巨人的陨落.epub");
    const bareBytes = buildSyntheticEpub({
      title: "巨人的陨落",
      series: { name: "世纪三部曲", position: "1" },
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    await fs.writeFile(bareOut, bareBytes);

    const goodOut = path.join(root, "世纪三部曲 (02) 世界的凛冬.epub");
    const goodBytes = buildSyntheticEpub({
      title: "世纪三部曲 (02) 世界的凛冬",
      series: { name: "世纪三部曲", position: "2" },
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    await fs.writeFile(goodOut, goodBytes);

    const localInsOut = path.join(root, "世纪三部曲 (01.5) 番外篇.epub");
    const localInsBytes = buildSyntheticEpub({
      title: "番外篇",
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    await fs.writeFile(localInsOut, localInsBytes);

    const setOut = path.join(root, "独立作品.epub");
    const setBytes = buildSyntheticEpub({
      title: "独立作品",
      series: { name: "某某文库", type: "set" },
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    await fs.writeFile(setOut, setBytes);

    const badReport = path.join(root, "bad-series.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "bare-series-title",
            format: "epub",
            source: { path: src, sha256: sha256("src") },
            final: { path: bareOut, sha256: sha256(bareBytes) },
            originalDisposition: "preserved-by-user",
          },
        ],
      }),
    );
    const badRes = await runAudit(badReport);
    expect(badRes.rc).toBe(1);
    expect(badRes.payload.issues.map((i) => i.code)).toContain(
      "SERIES_TITLE_MISMATCH",
    );

    const goodReport = path.join(root, "good-series.json");
    await fs.writeFile(
      goodReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "matching-series-title",
            format: "epub",
            source: { path: src, sha256: sha256("src") },
            final: { path: goodOut, sha256: sha256(goodBytes) },
            originalDisposition: "preserved-by-user",
          },
          {
            id: "local-insertion-exempt",
            format: "epub",
            namingBasis: "local-insertion",
            source: { path: src, sha256: sha256("src") },
            final: { path: localInsOut, sha256: sha256(localInsBytes) },
            originalDisposition: "preserved-by-user",
          },
          {
            id: "non-series-set",
            format: "epub",
            source: { path: src, sha256: sha256("src") },
            final: { path: setOut, sha256: sha256(setBytes) },
            originalDisposition: "preserved-by-user",
          },
        ],
      }),
    );
    const goodRes = await runAudit(goodReport);
    expect(goodRes.rc).toBe(0);
    expect(goodRes.payload.ok).toBe(true);
  });

  it("enforces EPUB 3 dual cover declarations, cover dimensions, and monochrome titlepage review directly against outputs", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-opf-cover-"),
    );
    tempDirs.push(root);
    const src = path.join(root, "src.epub");
    await fs.writeFile(src, "src");

    const propOnlyBytes = buildSyntheticEpub({
      title: "Prop Only",
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: false,
      },
    });
    const propOnlyOut = path.join(root, "prop-only.epub");
    await fs.writeFile(propOnlyOut, propOnlyBytes);

    const metaOnlyBytes = buildSyntheticEpub({
      title: "Meta Only",
      cover: {
        width: 600,
        height: 900,
        includeProperty: false,
        includeMeta: true,
      },
    });
    const metaOnlyOut = path.join(root, "meta-only.epub");
    await fs.writeFile(metaOnlyOut, metaOnlyBytes);

    const mismatchBytes = buildSyntheticEpub({
      title: "Mismatch",
      cover: {
        width: 70,
        height: 102,
        includeProperty: true,
        includeMeta: true,
        metaContent: "wrong-id",
      },
    });
    const mismatchOut = path.join(root, "mismatch-tiny.epub");
    await fs.writeFile(mismatchOut, mismatchBytes);

    const lowResBytes = buildSyntheticEpub({
      title: "沙丘",
      cover: {
        width: 428,
        height: 616,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const lowResOut = path.join(root, "lowres.epub");
    await fs.writeFile(lowResOut, lowResBytes);

    const coverAuditPath = path.join(root, "cover-audit.json");
    await fs.writeFile(
      coverAuditPath,
      JSON.stringify({
        schemaVersion: 1,
        operation: "cover",
        inventory: {
          findings: [
            {
              scope: "existing",
              code: "COVER_LIKELY_TITLEPAGE",
              severity: "warning",
              message: "Monochrome white-background inner title page",
            },
          ],
        },
      }),
    );

    const crispBytes = buildSyntheticEpub({
      title: "暗夜与黎明",
      cover: {
        width: 1200,
        height: 1700,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const crispOut = path.join(root, "crisp.epub");
    await fs.writeFile(crispOut, crispBytes);

    const badReport = path.join(root, "bad-covers.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "prop-only",
            format: "epub",
            source: { path: src, sha256: sha256("src") },
            final: { path: propOnlyOut, sha256: sha256(propOnlyBytes) },
            originalDisposition: "preserved-by-user",
          },
          {
            id: "meta-only",
            format: "epub",
            source: { path: src, sha256: sha256("src") },
            final: { path: metaOnlyOut, sha256: sha256(metaOnlyBytes) },
            originalDisposition: "preserved-by-user",
          },
          {
            id: "mismatch-tiny",
            format: "epub",
            source: { path: src, sha256: sha256("src") },
            final: { path: mismatchOut, sha256: sha256(mismatchBytes) },
            originalDisposition: "preserved-by-user",
          },
          {
            id: "undocumented-lowres",
            format: "epub",
            source: { path: src, sha256: sha256("src") },
            final: { path: lowResOut, sha256: sha256(lowResBytes) },
            originalDisposition: "preserved-by-user",
          },
          {
            id: "unresolved-titlepage",
            format: "epub",
            source: { path: src, sha256: sha256("src") },
            final: { path: crispOut, sha256: sha256(crispBytes) },
            originalDisposition: "preserved-by-user",
            coverAudit: coverAuditPath,
          },
        ],
      }),
    );
    const badRes = await runAudit(badReport);
    expect(badRes.rc).toBe(1);
    const codes = new Set(badRes.payload.issues.map((i) => i.code));
    expect(codes).toEqual(
      new Set([
        "COVER_META_MISSING",
        "COVER_PROPERTY_MISSING",
        "COVER_DECLARATION_MISMATCH",
        "COVER_TOO_SMALL",
        "COVER_LOW_RES",
        "COVER_LIKELY_TITLEPAGE",
      ]),
    );

    // Documented low-res retention & visually confirmed authentic cover pass cleanly
    const goodReport = path.join(root, "good-covers.json");
    await fs.writeFile(
      goodReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "documented-lowres",
            format: "epub",
            source: { path: src, sha256: sha256("src") },
            final: { path: lowResOut, sha256: sha256(lowResBytes) },
            originalDisposition: "preserved-by-user",
            coverCheck: {
              disposition: "retained-low-res",
              attemptedSources: ["douban", "weread"],
              reason: "Highest available official edition cover is 428x616.",
            },
          },
          {
            id: "confirmed-minimalist-cover",
            format: "epub",
            source: { path: src, sha256: sha256("src") },
            final: { path: crispOut, sha256: sha256(crispBytes) },
            originalDisposition: "preserved-by-user",
            coverAudit: coverAuditPath,
            coverCheck: {
              disposition: "confirmed-authentic-cover",
              visualReview:
                "Verified against publisher listing: minimalist monochrome jacket is the authentic front cover.",
            },
          },
        ],
      }),
    );
    const goodRes = await runAudit(goodReport);
    expect(goodRes.rc).toBe(0);
    expect(goodRes.payload.ok).toBe(true);
  });

  it("enforces Japanese author original-script OPF dc:creator without false positives on Japanese kanji or Chinese authors, including from an isolated installed skill copy", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-opf-author-"),
    );
    tempDirs.push(root);
    const installed = await installSkillCopy(path.join(root, "project"));
    const installedDelivery = path.join(installed, "scripts/delivery-audit.ts");

    const src = path.join(root, "src.epub");
    await fs.writeFile(src, "src");

    const simplifiedJpBytes = buildSyntheticEpub({
      title: "戏言系列 (01) 斩首循环",
      creators: ["西尾维新"],
      contributors: [{ name: "丁丁虫", role: "trl" }],
      series: { name: "戏言系列", position: "1" },
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const simplifiedJpOut = path.join(root, "戏言系列 (01) 斩首循环.epub");
    await fs.writeFile(simplifiedJpOut, simplifiedJpBytes);

    const authenticJpClean = path.join(root, "窗边的小豆豆.epub");
    await fs.writeFile(
      authenticJpClean,
      buildSyntheticEpub({
        title: "窗边的小豆豆",
        creators: ["西尾維新", "東野圭吾", "黒柳徹子", "森鷗外", "江戸川乱歩"],
        contributors: [{ name: "赵玉皎", role: "trl" }],
        cover: {
          width: 600,
          height: 900,
          includeProperty: true,
          includeMeta: true,
        },
      }),
    );

    const cnAuthorBytes = buildSyntheticEpub({
      title: "三体",
      creators: ["刘慈欣"],
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const cnAuthorOut = path.join(root, "三体.epub");
    await fs.writeFile(cnAuthorOut, cnAuthorBytes);

    const badReport = path.join(root, "bad-authors.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "jp-simplified-in-report-and-opf",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: simplifiedJpOut, sha256: sha256(simplifiedJpBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "西尾维新", origin: "japanese" }],
          },
          {
            id: "jp-opf-mismatch-vs-declared",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: simplifiedJpOut, sha256: sha256(simplifiedJpBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "西尾維新", origin: "japanese" }],
          },
          {
            id: "jp-sphere-without-authors-list",
            format: "epub",
            language: "zh-Hans-CN",
            authorSphere: "japanese",
            source: { path: src, sha256: sha256("src") },
            final: { path: simplifiedJpOut, sha256: sha256(simplifiedJpBytes) },
            originalDisposition: "preserved-by-user",
          },
        ],
      }),
    );
    const badRes = await runAudit(badReport, installedDelivery);
    expect(badRes.rc).toBe(1);
    const badCodes = new Set(badRes.payload.issues.map((i) => i.code));
    expect(badCodes).toEqual(
      new Set([
        "JAPANESE_AUTHOR_SIMPLIFIED_CHINESE",
        "OPF_JAPANESE_AUTHOR_SIMPLIFIED",
        "OPF_CREATOR_MISMATCH",
      ]),
    );

    const authenticBytes = await fs.readFile(authenticJpClean);
    const goodReport = path.join(root, "good-authors.json");
    await fs.writeFile(
      goodReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "authentic-jp-kanji",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: authenticJpClean, sha256: sha256(authenticBytes) },
            originalDisposition: "preserved-by-user",
            authors: [
              { name: "西尾維新", origin: "japanese" },
              { name: "東野圭吾", origin: "japanese" },
              { name: "黒柳徹子", origin: "japanese" },
              { name: "森鷗外", origin: "japanese" },
              { name: "江戸川乱歩", origin: "japanese" },
            ],
          },
          {
            id: "cn-author-unflagged",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: cnAuthorOut, sha256: sha256(cnAuthorBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "刘慈欣", origin: "chinese-sphere" }],
          },
        ],
      }),
    );
    const goodRes = await runAudit(goodReport, installedDelivery);
    expect(goodRes.rc).toBe(0);
    expect(goodRes.payload.ok).toBe(true);
  });

  it("blocks dc:creator role=trl (OPF_TRANSLATOR_IN_CREATOR), accepts canonical dc:contributor role=trl, supports 1-to-N multi-author split anthologies, and catches expanded simplified Japanese chars", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-opf-roles-split-"),
    );
    tempDirs.push(root);
    const src = path.join(root, "src.epub");
    await fs.writeFile(src, "src");

    // 1. Canonical EPUB 3: author in dc:creator (aut) + Chinese translator in dc:contributor (trl)
    const jpTranslatedBytes = buildSyntheticEpub({
      title: "破烂回收店",
      creators: [{ name: "小林泰三", role: "aut" }],
      contributors: [{ name: "黄怡轶", role: "trl" }],
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const jpTranslatedOut = path.join(root, "破烂回收店.epub");
    await fs.writeFile(jpTranslatedOut, jpTranslatedBytes);

    // 2. Canonical EPUB 2 opf:role="trl" translator in dc:contributor
    const epub2TrlBytes = buildSyntheticEpub({
      title: "孤岛的来访者",
      creators: [{ name: "方丈貴恵", role: "aut", epub2Role: true }],
      contributors: [{ name: "穆迪", role: "trl", epub2Role: true }],
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const epub2TrlOut = path.join(root, "孤岛的来访者.epub");
    await fs.writeFile(epub2TrlOut, epub2TrlBytes);

    // 3. Multi-author 1-to-N split anthology (union of per-volume authors == item.authors)
    const splitVol1Bytes = buildSyntheticEpub({
      title: "翻译似临画",
      creators: [{ name: "傅雷", role: "aut" }],
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const splitVol2Bytes = buildSyntheticEpub({
      title: "谈翻译",
      creators: [{ name: "金克木", role: "aut" }],
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const splitVol1Out = path.join(root, "翻译似临画.epub");
    const splitVol2Out = path.join(root, "谈翻译.epub");
    await fs.writeFile(splitVol1Out, splitVol1Bytes);
    await fs.writeFile(splitVol2Out, splitVol2Bytes);

    // Authentic 吴 -> 呉 with translator properly encoded in dc:contributor role="trl"
    const wuOkBytes = buildSyntheticEpub({
      title: "吴清源回忆录",
      creators: [{ name: "呉清源", role: "aut" }],
      contributors: [{ name: "陈翰希", role: "trl" }],
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const wuOkOut = path.join(root, "吴清源回忆录.epub");
    await fs.writeFile(wuOkOut, wuOkBytes);

    const goodReport = path.join(root, "good-roles-split.json");
    await fs.writeFile(
      goodReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "jp-with-epub3-trl-contributor",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: jpTranslatedOut, sha256: sha256(jpTranslatedBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "小林泰三", origin: "japanese" }],
            translators: ["黄怡轶"],
          },
          {
            id: "jp-with-epub2-trl-contributor",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: epub2TrlOut, sha256: sha256(epub2TrlBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "方丈貴恵", origin: "japanese" }],
            translators: [{ name: "穆迪", role: "trl" }],
          },
          {
            id: "multi-author-split-anthology",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            finalOutputs: [
              { path: splitVol1Out, sha256: sha256(splitVol1Bytes) },
              { path: splitVol2Out, sha256: sha256(splitVol2Bytes) },
            ],
            originalDisposition: "preserved-by-user",
            authors: [
              { name: "傅雷", origin: "chinese-sphere" },
              { name: "金克木", origin: "chinese-sphere" },
            ],
          },
          {
            id: "authentic-wu-kanji",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: wuOkOut, sha256: sha256(wuOkBytes) },
            originalDisposition: "preserved-by-user",
            authors: [
              { name: "呉清源", origin: "japanese" },
              { name: "陈翰希", origin: "chinese-sphere" },
            ],
          },
        ],
      }),
    );
    const goodRes = await runAudit(goodReport);
    expect(goodRes.payload.issues).toEqual([]);
    expect(goodRes.rc).toBe(0);
    expect(goodRes.payload.ok).toBe(true);

    // Bad cases: dc:creator role="trl" (EPUB 3 & EPUB 2), undeclared author in split volume, missing declared author across split union, and expanded simplified chars (吴, 诸)
    const badEpub3TrlCreatorBytes = buildSyntheticEpub({
      title: "破烂回收店",
      creators: [
        { name: "小林泰三", role: "aut" },
        { name: "黄怡轶", role: "trl" },
      ],
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const badEpub3TrlCreatorOut = path.join(root, "bad-epub3-trl-creator.epub");
    await fs.writeFile(badEpub3TrlCreatorOut, badEpub3TrlCreatorBytes);

    const badEpub2TrlCreatorBytes = buildSyntheticEpub({
      title: "孤岛的来访者",
      creators: [
        { name: "方丈貴恵", role: "aut", epub2Role: true },
        { name: "穆迪", role: "trl", epub2Role: true },
      ],
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const badEpub2TrlCreatorOut = path.join(root, "bad-epub2-trl-creator.epub");
    await fs.writeFile(badEpub2TrlCreatorOut, badEpub2TrlCreatorBytes);

    const undeclaredVolBytes = buildSyntheticEpub({
      title: "未声明作者卷",
      creators: [{ name: "陌生人", role: "aut" }],
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const undeclaredVolOut = path.join(root, "未声明作者卷.epub");
    await fs.writeFile(undeclaredVolOut, undeclaredVolBytes);

    const wuBadBytes = buildSyntheticEpub({
      title: "回忆录",
      creators: [
        { name: "吴清源", role: "aut" },
        { name: "诸葛太郎", role: "aut" },
      ],
      contributors: [{ name: "陈翰希", role: "trl" }],
      cover: {
        width: 600,
        height: 900,
        includeProperty: true,
        includeMeta: true,
      },
    });
    const wuBadOut = path.join(root, "回忆录.epub");
    await fs.writeFile(wuBadOut, wuBadBytes);

    const badReport = path.join(root, "bad-roles-split.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "epub3-trl-in-creator",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: {
              path: badEpub3TrlCreatorOut,
              sha256: sha256(badEpub3TrlCreatorBytes),
            },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "小林泰三", origin: "japanese" }],
          },
          {
            id: "epub2-trl-in-creator",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: {
              path: badEpub2TrlCreatorOut,
              sha256: sha256(badEpub2TrlCreatorBytes),
            },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "方丈貴恵", origin: "japanese" }],
          },
          {
            id: "split-with-undeclared-volume-author",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            finalOutputs: [
              { path: splitVol1Out, sha256: sha256(splitVol1Bytes) },
              { path: undeclaredVolOut, sha256: sha256(undeclaredVolBytes) },
            ],
            originalDisposition: "preserved-by-user",
            authors: [{ name: "傅雷", origin: "chinese-sphere" }],
          },
          {
            id: "split-missing-union-author",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            finalOutputs: [
              { path: splitVol1Out, sha256: sha256(splitVol1Bytes) },
              { path: splitVol1Out, sha256: sha256(splitVol1Bytes) },
            ],
            originalDisposition: "preserved-by-user",
            authors: [
              { name: "傅雷", origin: "chinese-sphere" },
              { name: "金克木", origin: "chinese-sphere" },
            ],
          },
          {
            id: "expanded-simplified-jp-chars",
            format: "epub",
            language: "zh-Hans-CN",
            authorSphere: "japanese",
            source: { path: src, sha256: sha256("src") },
            final: { path: wuBadOut, sha256: sha256(wuBadBytes) },
            originalDisposition: "preserved-by-user",
          },
        ],
      }),
    );
    const badRes = await runAudit(badReport);
    expect(badRes.rc).toBe(1);
    const trlInCreatorIssues = badRes.payload.issues.filter(
      (i) => i.code === "OPF_TRANSLATOR_IN_CREATOR",
    );
    expect(trlInCreatorIssues).toHaveLength(2);
    expect(trlInCreatorIssues.map((i) => i.creator)).toEqual([
      "黄怡轶",
      "穆迪",
    ]);
    const splitIssues = badRes.payload.issues.filter(
      (i) => i.code === "OPF_CREATOR_MISMATCH",
    );
    expect(splitIssues.length).toBeGreaterThanOrEqual(2);
    const simplifiedIssues = badRes.payload.issues.filter(
      (i) => i.code === "OPF_JAPANESE_AUTHOR_SIMPLIFIED",
    );
    expect(simplifiedIssues).toHaveLength(2);
    expect(
      simplifiedIssues.flatMap((i) => i.simplifiedChars as string[]),
    ).toEqual(expect.arrayContaining(["吴", "诸"]));
  });

  it("enforces translator completeness (OPF_TRANSLATOR_MISSING, OPF_TRANSLATOR_MISMATCH) and validates translatorDisposition without false positives on originals", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-opf-translators-"),
    );
    tempDirs.push(root);
    const src = path.join(root, "src.epub");
    await fs.writeFile(src, "src");

    const cover = {
      width: 600,
      height: 900,
      includeProperty: true,
      includeMeta: true,
    };

    // Translated Chinese EPUB missing translator entirely
    const missingTrlBytes = buildSyntheticEpub({
      title: "解忧杂货店",
      language: "zh-Hans-CN",
      creators: [{ name: "東野圭吾", role: "aut" }],
      cover,
    });
    const missingTrlOut = path.join(root, "解忧杂货店.epub");
    await fs.writeFile(missingTrlOut, missingTrlBytes);

    // Translated Chinese EPUB with UNROLED dc:contributor (missing MARC trl role)
    const unroledContribBytes = buildSyntheticEpub({
      title: "一九八四",
      language: "zh-Hans-CN",
      creators: [{ name: "George Orwell", role: "aut" }],
      contributors: ["刘绍铭"],
      cover,
    });
    const unroledContribOut = path.join(root, "一九八四.epub");
    await fs.writeFile(unroledContribOut, unroledContribBytes);

    // Foreign author writing directly in Chinese (吉井忍)
    const directZhBytes = buildSyntheticEpub({
      title: "东京八平米",
      language: "zh-Hans-CN",
      creators: [{ name: "吉井忍", role: "aut" }],
      cover,
    });
    const directZhOut = path.join(root, "东京八平米.epub");
    await fs.writeFile(directZhOut, directZhBytes);

    // Non-translated Japanese original (dc:language=ja)
    const jaOrigBytes = buildSyntheticEpub({
      title: "容疑者Xの献身",
      language: "ja",
      creators: [{ name: "東野圭吾", role: "aut" }],
      cover,
    });
    const jaOrigOut = path.join(root, "容疑者Xの献身.epub");
    await fs.writeFile(jaOrigOut, jaOrigBytes);

    // Non-translated English original (dc:language=en)
    const enOrigBytes = buildSyntheticEpub({
      title: "1984",
      language: "en",
      creators: [{ name: "George Orwell", role: "aut" }],
      cover,
    });
    const enOrigOut = path.join(root, "1984.epub");
    await fs.writeFile(enOrigOut, enOrigBytes);

    // Split translated anthology with distinct translators per volume
    const trlVol1Bytes = buildSyntheticEpub({
      title: "短篇选 (01) 第一卷",
      language: "zh-Hans-CN",
      creators: [{ name: "村上春樹", role: "aut" }],
      contributors: [{ name: "林少华", role: "trl" }],
      series: { name: "短篇选", position: "1" },
      cover,
    });
    const trlVol2Bytes = buildSyntheticEpub({
      title: "短篇选 (02) 第二卷",
      language: "zh-Hans-CN",
      creators: [{ name: "村上春樹", role: "aut" }],
      contributors: [{ name: "施小炜", role: "trl" }],
      series: { name: "短篇选", position: "2" },
      cover,
    });
    const trlVol1Out = path.join(root, "短篇选 (01) 第一卷.epub");
    const trlVol2Out = path.join(root, "短篇选 (02) 第二卷.epub");
    await fs.writeFile(trlVol1Out, trlVol1Bytes);
    await fs.writeFile(trlVol2Out, trlVol2Bytes);

    // Good report: valid dispositions, non-translated originals, and split translator union parity
    const goodReport = path.join(root, "good-translators.json");
    await fs.writeFile(
      goodReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "direct-chinese-foreign-author",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: directZhOut, sha256: sha256(directZhBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "吉井忍", origin: "japanese" }],
            translatorDisposition: {
              disposition: "not-applicable",
              evidence: "吉井忍直接以中文撰写本书，无译者。",
            },
          },
          {
            id: "unresolved-translator-with-sources",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: missingTrlOut, sha256: sha256(missingTrlBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "東野圭吾", origin: "japanese" }],
            translatorDisposition: {
              disposition: "unresolved",
              attemptedSources: ["copyright-page", "douban", "weread"],
              evidence: "版权页与书目源均未标注译者信息。",
            },
          },
          {
            id: "japanese-original-no-translator",
            format: "epub",
            language: "ja",
            source: { path: src, sha256: sha256("src") },
            final: { path: jaOrigOut, sha256: sha256(jaOrigBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "東野圭吾", origin: "japanese" }],
          },
          {
            id: "english-original-no-translator",
            format: "epub",
            language: "en",
            source: { path: src, sha256: sha256("src") },
            final: { path: enOrigOut, sha256: sha256(enOrigBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "George Orwell", origin: "other" }],
          },
          {
            id: "split-anthology-translator-union",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            finalOutputs: [
              { path: trlVol1Out, sha256: sha256(trlVol1Bytes) },
              { path: trlVol2Out, sha256: sha256(trlVol2Bytes) },
            ],
            originalDisposition: "preserved-by-user",
            authors: [{ name: "村上春樹", origin: "japanese" }],
            translators: ["林少华", "施小炜"],
          },
        ],
      }),
    );
    const goodRes = await runAudit(goodReport);
    expect(goodRes.payload.issues).toEqual([]);
    expect(goodRes.rc).toBe(0);
    expect(goodRes.payload.ok).toBe(true);

    // Bad report: silent missing translators, unroled dc:contributor, mismatched item.translators, split missing union translator, and invalid translatorDisposition
    const badReport = path.join(root, "bad-translators.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "silent-missing-jp-translator",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: missingTrlOut, sha256: sha256(missingTrlBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "東野圭吾", origin: "japanese" }],
          },
          {
            id: "unroled-contributor-for-western-author",
            format: "epub",
            language: "zh-Hans-CN",
            authorSphere: "other",
            source: { path: src, sha256: sha256("src") },
            final: {
              path: unroledContribOut,
              sha256: sha256(unroledContribBytes),
            },
            originalDisposition: "preserved-by-user",
          },
          {
            id: "declared-translator-mismatch",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: trlVol1Out, sha256: sha256(trlVol1Bytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "村上春樹", origin: "japanese" }],
            translators: ["赖明珠"],
          },
          {
            id: "split-missing-declared-translator",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            finalOutputs: [
              { path: trlVol1Out, sha256: sha256(trlVol1Bytes) },
              { path: trlVol1Out, sha256: sha256(trlVol1Bytes) },
            ],
            originalDisposition: "preserved-by-user",
            authors: [{ name: "村上春樹", origin: "japanese" }],
            translators: ["林少华", "施小炜"],
          },
          {
            id: "incomplete-unresolved-disposition",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: missingTrlOut, sha256: sha256(missingTrlBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "東野圭吾", origin: "japanese" }],
            translatorDisposition: {
              disposition: "unresolved",
            },
          },
          {
            id: "unknown-disposition",
            format: "epub",
            language: "zh-Hans-CN",
            source: { path: src, sha256: sha256("src") },
            final: { path: directZhOut, sha256: sha256(directZhBytes) },
            originalDisposition: "preserved-by-user",
            authors: [{ name: "吉井忍", origin: "japanese" }],
            translatorDisposition: {
              disposition: "skipped",
            },
          },
        ],
      }),
    );
    const badRes = await runAudit(badReport);
    expect(badRes.rc).toBe(1);
    const badCodes = new Set(badRes.payload.issues.map((i) => i.code));
    expect(badCodes).toEqual(
      new Set([
        "OPF_TRANSLATOR_MISSING",
        "OPF_TRANSLATOR_MISMATCH",
        "MISSING_TRANSLATOR_DISPOSITION_EVIDENCE",
        "MISSING_TRANSLATOR_ATTEMPTED_SOURCES",
        "UNKNOWN_TRANSLATOR_DISPOSITION",
      ]),
    );
    expect(
      badRes.payload.issues.filter((i) => i.code === "OPF_TRANSLATOR_MISSING"),
    ).toHaveLength(4);
    expect(
      badRes.payload.issues.filter((i) => i.code === "OPF_TRANSLATOR_MISMATCH"),
    ).toHaveLength(2);
  });

  it("enforces standalone official subtitle colon hygiene and lock subtitle completeness with series exemption", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-opf-subtitle-"),
    );
    tempDirs.push(root);
    const src = path.join(root, "src.epub");
    await fs.writeFile(src, "src");

    const goodCover = {
      width: 600,
      height: 900,
      includeProperty: true,
      includeMeta: true,
    };

    const writeEpub = async (name: string, opts: SyntheticEpubOptions) => {
      const filePath = path.join(root, name);
      const bytes = buildSyntheticEpub({ cover: goodCover, ...opts });
      await fs.writeFile(filePath, bytes);
      return { path: filePath, sha256: sha256(bytes) };
    };

    const writeJson = async (name: string, data: unknown) => {
      const filePath = path.join(root, name);
      await fs.writeFile(filePath, JSON.stringify(data));
      return filePath;
    };

    const cjkGood = await writeEpub("人类简史：从动物到上帝.epub", {
      title: "人类简史：从动物到上帝",
    });
    const cjkAsciiColon = await writeEpub("人类简史: 从动物到上帝.epub", {
      title: "人类简史: 从动物到上帝",
    });
    const cjkSpacedFull = await writeEpub("人类简史 ： 从动物到上帝.epub", {
      title: "人类简史 ： 从动物到上帝",
    });
    const cjkExtended = await writeEpub(
      "人类简史：从动物到上帝（修订版）.epub",
      {
        title: "人类简史：从动物到上帝（修订版）",
      },
    );
    const cjkNoColonSub = await writeEpub("人类简史 从动物到上帝.epub", {
      title: "人类简史 从动物到上帝",
    });
    const cjkMissingSub = await writeEpub("人类简史.epub", {
      title: "人类简史",
    });
    const cjkSafeNumeral = await writeEpub("中国近代史 1924:1949.epub", {
      title: "中国近代史 1924:1949",
    });
    const cjkSafeRatio = await writeEpub("比例 1:1 的世界.epub", {
      title: "比例 1:1 的世界",
    });
    const latinGood = await writeEpub("Sapiens: A Brief History.epub", {
      title: "Sapiens: A Brief History",
      language: "en",
    });
    const latinFullColon = await writeEpub("Sapiens：A Brief History.epub", {
      title: "Sapiens：A Brief History",
      language: "en",
    });
    const latinSpacedColon = await writeEpub("Sapiens : A Brief History.epub", {
      title: "Sapiens : A Brief History",
      language: "en",
    });
    const latinSafeTime = await writeEpub("Meeting at 12:30.epub", {
      title: "Meeting at 12:30",
      language: "en",
    });
    const latinSafeUrl = await writeEpub("url-guide.epub", {
      title: "Guide to https://example.com:8080",
      language: "en",
    });
    const seriesVol = await writeEpub("某系列 (01) 副题: 测试.epub", {
      title: "某系列 (01) 副题: 测试",
      series: { name: "某系列", position: "1" },
    });

    const cjkCatalogLock = await writeJson("cjk-catalog.lock.json", {
      schemaVersion: 1,
      metadata: {
        title: "人类简史",
        subtitle: "从动物到上帝",
        description: "Official synopsis.",
      },
      digest: sha256("cjk-catalog"),
    });
    const latinEditionLock = await writeJson("latin-edition.lock.json", {
      schemaVersion: 1,
      metadata: {
        title: "Sapiens",
        subtitle: "A Brief History",
      },
      digest: sha256("latin-edition"),
    });
    const hantCatalogLock = await writeJson("hant-catalog.lock.json", {
      schemaVersion: 1,
      metadata: {
        title: "人類簡史",
        subtitle: "從動物到上帝",
      },
      digest: sha256("hant-catalog"),
    });
    const zhconvertLock = await writeJson("zhconvert.lock.json", {
      kind: "quillbind-metadata-zhconvert",
      provider: "https://zhconvert.org/",
      target: "china",
      converter: "China",
      language: "zh-Hans-CN",
      revision: "r1",
      sourceFields: { subtitle: "從動物到上帝" },
      fields: { subtitle: "从动物到上帝" },
      entries: [],
      digest: sha256("zc"),
    });
    const emptySubLock = await writeJson("empty-sub.lock.json", {
      schemaVersion: 1,
      metadata: { title: "人类简史", subtitle: "   " },
      digest: sha256("empty-sub"),
    });
    const noSubLock = await writeJson("no-sub.lock.json", {
      schemaVersion: 1,
      metadata: { title: "人类简史" },
      digest: sha256("no-sub"),
    });

    const passReport = await writeJson("pass-report.json", {
      schemaVersion: 1,
      status: "completed",
      items: [
        {
          id: "cjk-good",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkGood,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
        },
        {
          id: "cjk-extended",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkExtended,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
        },
        {
          id: "cjk-zhconvert",
          format: "epub",
          language: "zh-Hans-CN",
          source: { path: src, sha256: sha256("src") },
          final: cjkGood,
          originalDisposition: "preserved-by-user",
          catalogLock: hantCatalogLock,
          zhconvertLock,
        },
        {
          id: "cjk-disp-obi",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkMissingSub,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
          subtitleDisposition: {
            disposition: "marketing-or-obi",
            reason: "Only appears on belly-band promotional strip.",
          },
        },
        {
          id: "cjk-disp-series",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkMissingSub,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
          subtitleDisposition: {
            disposition: "series-or-collection",
            reason: "Collection label, not part of book title.",
          },
        },
        {
          id: "cjk-disp-variant",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkMissingSub,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
          subtitleDisposition: {
            disposition: "variant-or-not-on-edition",
            reason: "Absent from CIP and title page of this printing.",
          },
        },
        {
          id: "cjk-safe-numeral",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkSafeNumeral,
          originalDisposition: "preserved-by-user",
        },
        {
          id: "cjk-safe-ratio",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkSafeRatio,
          originalDisposition: "preserved-by-user",
        },
        {
          id: "latin-good",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: latinGood,
          originalDisposition: "preserved-by-user",
          editionLock: latinEditionLock,
        },
        {
          id: "latin-safe-time",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: latinSafeTime,
          originalDisposition: "preserved-by-user",
        },
        {
          id: "latin-safe-url",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: latinSafeUrl,
          originalDisposition: "preserved-by-user",
        },
        {
          id: "series-exempt",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: seriesVol,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
        },
        {
          id: "empty-sub-legacy",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkMissingSub,
          originalDisposition: "preserved-by-user",
          catalogLock: emptySubLock,
        },
        {
          id: "no-sub-legacy",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkMissingSub,
          originalDisposition: "preserved-by-user",
          catalogLock: noSubLock,
        },
        {
          id: "wrong-colon-still-has-sub",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkAsciiColon,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
          subtitleDisposition: {
            disposition: "variant-or-not-on-edition",
            reason: "Check only colon hygiene here.",
          },
        },
      ],
    });
    const passRes = await runAudit(passReport);
    // All items except wrong-colon-still-has-sub should have zero issues; that item should emit ONLY TITLE_SUBTITLE_COLON_FORMAT
    expect(passRes.rc).toBe(1);
    expect(passRes.payload.issues).toEqual([
      expect.objectContaining({
        code: "TITLE_SUBTITLE_COLON_FORMAT",
        actual: "人类简史: 从动物到上帝",
        expected: "人类简史：从动物到上帝",
      }),
    ]);

    const failReport = await writeJson("fail-report.json", {
      schemaVersion: 1,
      status: "completed",
      items: [
        {
          id: "cjk-ascii-colon",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkAsciiColon,
          originalDisposition: "preserved-by-user",
        },
        {
          id: "cjk-spaced-full",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkSpacedFull,
          originalDisposition: "preserved-by-user",
        },
        {
          id: "latin-full-colon",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: latinFullColon,
          originalDisposition: "preserved-by-user",
        },
        {
          id: "latin-spaced-colon",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: latinSpacedColon,
          originalDisposition: "preserved-by-user",
        },
        {
          id: "missing-from-catalog-lock",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkMissingSub,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
        },
        {
          id: "missing-from-synopsis-lock",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkMissingSub,
          originalDisposition: "preserved-by-user",
          synopsis: {
            origin: "catalog-lock",
            lockPath: cjkCatalogLock,
            value: "Official synopsis.",
          },
        },
        {
          id: "missing-from-edition-lock",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkMissingSub,
          originalDisposition: "preserved-by-user",
          editionLock: latinEditionLock,
        },
        {
          id: "present-without-colon",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkNoColonSub,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
        },
        {
          id: "missing-disposition-reason",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkMissingSub,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
          subtitleDisposition: {
            disposition: "marketing-or-obi",
            reason: "   ",
          },
        },
        {
          id: "unknown-disposition",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkMissingSub,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
          subtitleDisposition: {
            disposition: "dropped",
            reason: "Not a valid disposition.",
          },
        },
        {
          id: "bare-string-disposition",
          format: "epub",
          source: { path: src, sha256: sha256("src") },
          final: cjkMissingSub,
          originalDisposition: "preserved-by-user",
          catalogLock: cjkCatalogLock,
          subtitleDisposition: "marketing-or-obi",
        },
      ],
    });
    const failRes = await runAudit(failReport);
    expect(failRes.rc).toBe(1);
    expect(
      failRes.payload.issues.filter(
        (i) => i.code === "TITLE_SUBTITLE_COLON_FORMAT",
      ),
    ).toHaveLength(4);
    expect(
      failRes.payload.issues.filter(
        (i) => i.code === "SUBTITLE_MISSING_FROM_TITLE",
      ),
    ).toHaveLength(7);
    expect(
      failRes.payload.issues.filter(
        (i) => i.code === "MISSING_SUBTITLE_DISPOSITION_REASON",
      ),
    ).toHaveLength(2);
    expect(
      failRes.payload.issues.filter(
        (i) => i.code === "UNKNOWN_SUBTITLE_DISPOSITION",
      ),
    ).toHaveLength(1);
  });
});
