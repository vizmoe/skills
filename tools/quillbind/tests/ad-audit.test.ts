import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditEpubAds } from "../packages/core/src/ad-audit.js";
import { packArchive } from "../packages/core/src/zip.js";
import { runCli } from "../packages/cli/src/runner.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

function buildTestEpubBytes(options: {
  contributor?: string;
  publisher?: string;
  description?: string;
  chapterText: string;
  includePirateImage?: boolean;
}): Uint8Array {
  const manifestItems = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `<item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>`,
    `<item id="cover-img" href="images/cover.jpg" media-type="image/jpeg" properties="cover-image"/>`,
  ];
  const spineItems = [`<itemref idref="ch1"/>`];
  const files: Array<{ name: string; data: Uint8Array | string }> = [
    { name: "mimetype", data: "application/epub+zip" },
    {
      name: "META-INF/container.xml",
      data: `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    },
    {
      name: "EPUB/nav.xhtml",
      data: `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
<head><title>目录</title></head>
<body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">第一章</a></li></ol></nav></body>
</html>`,
    },
    {
      name: "EPUB/ch1.xhtml",
      data: `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head><title>第一章</title></head>
<body><main><p>${options.chapterText}</p></main></body>
</html>`,
    },
    { name: "EPUB/images/cover.jpg", data: TINY_JPEG },
  ];

  if (options.includePirateImage) {
    manifestItems.push(
      `<item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>`,
      `<item id="ch3" href="ch3.xhtml" media-type="application/xhtml+xml"/>`,
      `<item id="ad-page" href="ad.xhtml" media-type="application/xhtml+xml"/>`,
      `<item id="ad-img" href="images/book-pirate.jpg" media-type="image/jpeg"/>`,
    );
    spineItems.push(
      `<itemref idref="ch2"/>`,
      `<itemref idref="ch3"/>`,
      `<itemref idref="ad-page"/>`,
    );
    files.push(
      {
        name: "EPUB/ch2.xhtml",
        data: `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head><title>第二章</title></head>
<body><main><p>第二章正文。</p></main></body>
</html>`,
      },
      {
        name: "EPUB/ch3.xhtml",
        data: `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head><title>第三章</title></head>
<body><main><p>第三章正文。</p></main></body>
</html>`,
      },
      {
        name: "EPUB/ad.xhtml",
        data: `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head><title>Promo</title></head>
<body><div><img src="images/book-pirate.jpg" alt=""/></div></body>
</html>`,
      },
      { name: "EPUB/images/book-pirate.jpg", data: TINY_JPEG },
    );
  }

  const contributorXml = options.contributor
    ? `<dc:contributor>${options.contributor}</dc:contributor>`
    : "";
  const publisherXml = options.publisher
    ? `<dc:publisher>${options.publisher}</dc:publisher>`
    : "";
  const descriptionXml = options.description
    ? `<dc:description>${options.description}</dc:description>`
    : "";

  files.push({
    name: "EPUB/package.opf",
    data: `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:00000000-0000-4000-8000-000000000263</dc:identifier>
    <dc:title>测试书目</dc:title>
    <dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
    ${contributorXml}
    ${publisherXml}
    ${descriptionXml}
  </metadata>
  <manifest>${manifestItems.join("\n")}</manifest>
  <spine>${spineItems.join("\n")}</spine>
</package>`,
  });

  const archiveMap = new Map<string, Uint8Array>(
    files.map((f) => [
      f.name,
      typeof f.data === "string" ? Buffer.from(f.data, "utf8") : f.data,
    ]),
  );
  return packArchive(archiveMap, 0);
}

async function execCli(argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    signal: new AbortController().signal,
  });
  return { code, stdout, stderr };
}

describe("EPUB third-party ad & promo screening", () => {
  it("flags injected text ads, fan-group banners, metadata pollution, and promo images with exact codes", async () => {
    const dir = await makeTempDir("quillbind-ad-fail-");
    const epubPath = path.join(dir, "polluted.epub");
    const bytes = buildTestEpubBytes({
      contributor: "EPUB制作：测试组 / epubsplit",
      publisher: "轻之国度",
      description: "本书简介：一段故事。\n编辑推荐\n★ 必读佳作",
      chapterText:
        "正文内容。关注公众号免费领书，扫码进QQ群领免费电子书，更多下载请访问 ePUBw.COM 与 Kindle 伴侣，或前往天使动漫。",
      includePirateImage: true,
    });
    await fs.writeFile(epubPath, bytes);

    const report = await auditEpubAds(epubPath);
    expect(report.status).toBe("fail");
    expect(report.textFindings.map((f) => f.code)).toEqual(
      expect.arrayContaining([
        "TEXT_WECHAT_PUBLIC_PROMO",
        "TEXT_CHAT_GROUP_PROMO",
        "TEXT_PIRACY_SITE",
        "TEXT_FAN_GROUP_PROMO",
      ]),
    );
    const fanGroup = report.textFindings.find(
      (f) => f.code === "TEXT_FAN_GROUP_PROMO",
    );
    expect(fanGroup?.category).toBe("fan-group-promo");

    expect(report.metadataFindings.map((f) => f.code)).toEqual(
      expect.arrayContaining([
        "METADATA_MAKER_CONTRIBUTOR",
        "METADATA_PIRACY_PUBLISHER",
        "METADATA_MARKETING_BLURB",
      ]),
    );

    expect(report.imageFindings.map((f) => f.code)).toEqual(
      expect.arrayContaining(["IMAGE_PROMO_FILENAME"]),
    );
    const pirateCandidate = report.imageCandidates.find(
      (c) => c.filename === "book-pirate.jpg",
    );
    expect(pirateCandidate).toBeDefined();
    expect(pirateCandidate?.isStandaloneImagePage).toBe(true);
    expect(pirateCandidate?.spinePosition).toBe("back_3");

    const cli = await execCli(["epub", "audit-ads", epubPath, "--json"]);
    expect(cli.code).toBe(1);
    const parsed = JSON.parse(cli.stdout) as {
      status: string;
      textFindings: unknown[];
      metadataFindings: unknown[];
      imageFindings: unknown[];
    };
    expect(parsed.status).toBe("fail");
    expect(parsed.textFindings.length).toBeGreaterThanOrEqual(3);
    expect(parsed.metadataFindings.length).toBeGreaterThanOrEqual(3);
    expect(parsed.imageFindings.length).toBeGreaterThanOrEqual(1);
  });

  it("avoids false positives on legitimate prose and non-promo mentions", async () => {
    const dir = await makeTempDir("quillbind-ad-pass-");
    const epubPath = path.join(dir, "clean.epub");
    const bytes = buildTestEpubBytes({
      publisher: "人民文学出版社",
      description: "一部描写历史与哲学的长篇小说。",
      chapterText:
        "Roonil Wazlib 写下笔记，愿让这本书伴你奔跑一生。鸠摩罗什翻译佛经，作者曾在公众号上发表过一篇访谈，站点主管在微信群里通知开会。Hangzhou and Guangzhou are major cities; 于是哀公号之五日。",
    });
    await fs.writeFile(epubPath, bytes);

    const report = await auditEpubAds(epubPath);
    expect(report.status).toBe("pass");
    expect(report.textFindings).toEqual([]);
    expect(report.metadataFindings).toEqual([]);
    expect(report.imageFindings).toEqual([]);

    const cli = await execCli(["epub", "audit-ads", epubPath, "--json"]);
    expect(cli.code).toBe(0);
    const parsed = JSON.parse(cli.stdout) as { status: string };
    expect(parsed.status).toBe("pass");
  });

  it("catches obfuscated WeChat handles, sanqiujun, Z-Library attribution, and GZH promo filenames", async () => {
    const dir = await makeTempDir("quillbind-ad-obf-");
    const epubPath = path.join(dir, "obfuscated.epub");
    const manifestItems = [
      `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
      `<item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>`,
      `<item id="gzh1" href="Images/GZH.jpg" media-type="image/jpeg"/>`,
      `<item id="gzh2" href="Images/GZH_qb1.jpg" media-type="image/jpeg"/>`,
      `<item id="hz" href="Images/hangzhou.jpg" media-type="image/jpeg"/>`,
    ];
    const archiveMap = new Map<string, Uint8Array>([
      ["mimetype", Buffer.from("application/epub+zip", "utf8")],
      [
        "META-INF/container.xml",
        Buffer.from(
          `<?xml version="1.0" encoding="utf-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
          "utf8",
        ),
      ],
      [
        "EPUB/nav.xhtml",
        Buffer.from(
          `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN"><head><title>目录</title></head><body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">第一章</a></li></ol></nav></body></html>`,
          "utf8",
        ),
      ],
      [
        "EPUB/ch1.xhtml",
        Buffer.from(
          `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN"><head><title>第一章</title></head><body><main><p>公z号fenxiang：三秋君</p><p>更多好书分享关注公众号：sanqiujun</p><p>本书由Z-Library出品并制作与发行，由epubBuilder生成，欢迎访问http://www.cnepub.com</p><p><img src="Images/hangzhou.jpg" alt="杭州"/></p></main></body></html>`,
          "utf8",
        ),
      ],
      ["EPUB/Images/GZH.jpg", TINY_JPEG],
      ["EPUB/Images/GZH_qb1.jpg", TINY_JPEG],
      ["EPUB/Images/hangzhou.jpg", TINY_JPEG],
      [
        "EPUB/package.opf",
        Buffer.from(
          `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:00000000-0000-4000-8000-000000000265</dc:identifier><dc:title>混淆测试</dc:title><dc:language>zh-CN</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata><manifest>${manifestItems.join("\n")}</manifest><spine><itemref idref="ch1"/></spine></package>`,
          "utf8",
        ),
      ],
    ]);
    await fs.writeFile(epubPath, packArchive(archiveMap, 0));

    const report = await auditEpubAds(epubPath);
    expect(report.status).toBe("fail");
    const matches = report.textFindings.map((f) => f.match.toLowerCase());
    expect(matches).toEqual(
      expect.arrayContaining([
        "公z号",
        "sanqiujun",
        "z-library",
        "更多好书分享",
        "cnepub.com",
        "epubbuilder",
      ]),
    );
    const flaggedFiles = report.imageFindings.map((f) => f.filename);
    expect(flaggedFiles).toEqual(
      expect.arrayContaining(["GZH.jpg", "GZH_qb1.jpg"]),
    );
    expect(flaggedFiles).not.toContain("hangzhou.jpg");
  });

  it("flags expanded description marketing blurbs while ignoring narrative uses of 推荐 and 编辑", async () => {
    const dir = await makeTempDir("quillbind-ad-desc-");
    const dirtyCases = [
      "【评价及推荐】年度必读佳作。\n【内容介绍】一个平凡人的故事。",
      "发觉妹妹失踪后展开调查。\n--------\n某社编辑部严选系列BEST10",
      "某名师推荐。女主人公在孤独中走过四十年人生。",
      "推理大师甲某、乙某鼎力推荐！悬案揭晓。",
      "☆年度重磅口碑之作",
    ];
    for (const [idx, description] of dirtyCases.entries()) {
      const epubPath = path.join(dir, `dirty-${idx}.epub`);
      await fs.writeFile(
        epubPath,
        buildTestEpubBytes({ description, chapterText: "正常正文段落。" }),
      );
      const report = await auditEpubAds(epubPath);
      expect(
        report.metadataFindings.map((f) => f.code),
        `expected METADATA_MARKETING_BLURB for case ${idx}: ${description}`,
      ).toContain("METADATA_MARKETING_BLURB");
    }

    const cleanCases = [
      "少年收到魔法大学的推荐函，踏上求学之路。",
      "五百年后，孔子编辑儒家六经，系统整理典籍。",
      "年轻记者前往巴黎，在报社担任编辑并展开调查。",
    ];
    for (const [idx, description] of cleanCases.entries()) {
      const epubPath = path.join(dir, `clean-${idx}.epub`);
      await fs.writeFile(
        epubPath,
        buildTestEpubBytes({ description, chapterText: "正常正文段落。" }),
      );
      const report = await auditEpubAds(epubPath);
      expect(
        report.metadataFindings,
        `unexpected finding for benign case ${idx}: ${description}`,
      ).toEqual([]);
    }
  });
});
