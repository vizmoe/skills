import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ZhconvertSession,
  normalizeZhconvertGlossary,
  parseZhconvertGlossaryText,
} from "../packages/core/src/zhconvert.js";
import { convertWithLock } from "../packages/core/src/conversion-lock.js";
import { convertEpub } from "../packages/core/src/convert-epub.js";
import {
  collectMetadataZhconvert,
  resolveMetadataZhconvert,
} from "../packages/core/src/metadata-zhconvert.js";
import {
  detectChineseScript,
  detectVerticalLayout,
  horizontalizeEpub,
  horizontalizeEpubBytes,
} from "../packages/core/src/horizontalize.js";
import { inspectBytes } from "../packages/core/src/epub.js";
import { describeInspection } from "../packages/core/src/inspection.js";
import { run } from "../packages/core/src/process.js";
import { repoRoot } from "../packages/core/src/runtime.js";
import { attr, elements, NS } from "../packages/core/src/xml.js";
import { pack } from "../packages/core/src/zip.js";
import { recordedZhconvert } from "./zhconvert-fixture.js";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qb-zh-horiz-"));
  tempDirs.push(dir);
  return dir;
}

const toMainlandSimplified = (text: string) =>
  text
    .replaceAll("軟體", "软件")
    .replaceAll("網路", "网络")
    .replaceAll("簡", "简")
    .replaceAll("體", "体")
    .replaceAll("書", "书")
    .replaceAll("網", "网")
    .replaceAll("軟", "软")
    .replaceAll("錄", "录")
    .replaceAll("間", "间")
    .replaceAll("來", "来")
    .replaceAll("這", "这")
    .replaceAll("測", "测")
    .replaceAll("試", "试")
    .replaceAll("學", "学")
    .replaceAll("國", "国")
    .replaceAll("語", "语")
    .replaceAll("實", "实")
    .replaceAll("與", "与")
    .replaceAll("為", "为")
    .replaceAll("時", "时")
    .replaceAll("點", "点")
    .replaceAll("發", "发")
    .replaceAll("開", "开")
    .replaceAll("對", "对")
    .replaceAll("說", "说");

function buildVerticalEpub(
  options: {
    lang?: string;
    title?: string;
    body?: string;
    css?: string;
    dir?: "ltr" | "rtl";
    progression?: "rtl" | "ltr";
    primaryWritingMode?: string;
  } = {},
): Buffer {
  const lang = options.lang ?? "zh-Hant-TW";
  const title = options.title ?? "繁體豎排測試書";
  const dir = options.dir ?? "rtl";
  const progression = options.progression ?? "rtl";
  const css =
    options.css ??
    `html { -epub-writing-mode: vertical-rl; writing-mode: vertical-rl; text-orientation: mixed; }
.tcy { -epub-text-combine: horizontal; text-combine-upright: all; }`;
  const body =
    options.body ??
    `<main><h1>第一章</h1><p style="writing-mode: vertical-rl;">這是一本繁體軟體測試書，主角叫克勞德，他住在﹁星辰之書﹂學院︒<code>﹁keep﹂</code></p></main>`;
  const primaryMeta = options.primaryWritingMode
    ? `<meta name="primary-writing-mode" content="${options.primaryWritingMode}"/>`
    : `<meta name="primary-writing-mode" content="vertical-rl"/>`;

  return pack(
    new Map<string, Uint8Array>([
      ["mimetype", Buffer.from("application/epub+zip")],
      [
        "META-INF/container.xml",
        Buffer.from(
          `<?xml version="1.0" encoding="utf-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
        ),
      ],
      [
        "EPUB/package.opf",
        Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="${lang}" dir="${dir}" prefix="schema: http://schema.org/">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:33333333-4444-4555-8666-777777777777</dc:identifier>
    <dc:title>${title}</dc:title>
    <dc:creator>測試作者</dc:creator>
    <dc:language>${lang}</dc:language>
    <dc:description>這是一本繁體中文軟體網路測試書。</dc:description>
    <meta property="dcterms:modified">2026-12-05T00:00:00Z</meta>
    ${primaryMeta}
    <meta property="schema:accessMode">textual</meta>
    <meta property="schema:accessModeSufficient">textual</meta>
    <meta property="schema:accessibilityFeature">structuralNavigation</meta>
    <meta property="schema:accessibilityFeature">tableOfContents</meta>
    <meta property="schema:accessibilityHazard">none</meta>
    <meta property="schema:accessibilitySummary">Reflowable test publication.</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="css" href="styles/main.css" media-type="text/css"/>
  </manifest>
  <spine page-progression-direction="${progression}">
    <itemref idref="ch1"/>
  </spine>
</package>`),
      ],
      [
        "EPUB/nav.xhtml",
        Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${lang}" xml:lang="${lang}" dir="${dir}">
<head><title>目錄</title><link rel="stylesheet" type="text/css" href="styles/main.css"/></head>
<body><nav epub:type="toc" role="doc-toc" title="目錄"><h1>目錄</h1><ol><li><a href="text/ch1.xhtml">第一章</a></li></ol></nav></body>
</html>`),
      ],
      [
        "EPUB/text/ch1.xhtml",
        Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" lang="${lang}" xml:lang="${lang}" dir="${dir}">
<head><title>第一章</title><link rel="stylesheet" type="text/css" href="../styles/main.css"/></head>
<body>${body}</body>
</html>`),
      ],
      ["EPUB/styles/main.css", Buffer.from(css)],
    ]),
    946684800,
  );
}

describe("ZhConvert custom proper-noun replacement glossary", () => {
  it("parses JSON and section-based plain text glossaries and rejects malformed entries", () => {
    const jsonGlossary = parseZhconvertGlossaryText(
      JSON.stringify({
        preReplace: { 克勞德: "克劳德·斯特莱夫" },
        postReplace: { 软件: "软体定制" },
        protect: ["星辰之書"],
      }),
      "glossary.json",
    );
    const normJson = normalizeZhconvertGlossary(jsonGlossary);
    expect(normJson.userPreReplace).toBe("克勞德=克劳德·斯特莱夫");
    expect(normJson.userPostReplace).toBe("软件=软体定制");
    expect(normJson.userProtectReplace).toBe("星辰之書");
    expect(normJson.sha256).toMatch(/^[a-f0-9]{64}$/);

    const txtGlossary = parseZhconvertGlossaryText(
      `# Default section is [post]
软件=软体定制

[pre]
克勞德=克劳德·斯特莱夫

[protect]
星辰之書
`,
      "glossary.txt",
    );
    expect(normalizeZhconvertGlossary(txtGlossary).sha256).toBe(
      normJson.sha256,
    );

    expect(() =>
      normalizeZhconvertGlossary({ preReplace: { "bad=key": "val" } }),
    ).toThrow(/ZHCONVERT_GLOSSARY_INVALID|Invalid preReplace/);
    expect(() =>
      normalizeZhconvertGlossary({ postReplace: { key: "bad\nval" } }),
    ).toThrow(/Invalid postReplace/);
    expect(() =>
      parseZhconvertGlossaryText("missing_equals_sign", "glossary.txt"),
    ).toThrow(/source=target/);
    expect(() =>
      parseZhconvertGlossaryText('{"unknownField": {}}', "glossary.json"),
    ).toThrow(/preReplace/);
  });

  it("sends userPreReplace, userPostReplace, and userProtectReplace to ZhConvert and binds glossary hash in locks", async () => {
    const fetcher = recordedZhconvert({ convert: toMainlandSimplified });
    const glossary = {
      preReplace: { 克勞德: "克劳德" },
      postReplace: { 学院: "魔导学院" },
      protect: ["星辰之書"],
    };
    const session = new ZhconvertSession({
      target: "china",
      online: true,
      glossary,
      fetcher,
    });
    const [converted] = await session.translate([
      "這套軟體由克勞德在「星辰之書」學院開發。",
    ]);
    expect(converted).toBe("这套软件由克劳德在「星辰之書」魔导学院开发。");
    expect(session.report().glossarySha256).toBe(
      normalizeZhconvertGlossary(glossary).sha256,
    );

    // Verify exact form parameters sent to /convert
    const postCall = fetcher.mock.calls.find(([url]) =>
      String(url).endsWith("/convert"),
    );
    expect(postCall).toBeDefined();
    const sent = new URLSearchParams(String(postCall![1]?.body));
    expect(sent.get("converter")).toBe("China");
    expect(sent.get("userPreReplace")).toBe("克勞德=克劳德");
    expect(sent.get("userPostReplace")).toBe("学院=魔导学院");
    expect(sent.get("userProtectReplace")).toBe("星辰之書");

    // Lockfile binds glossarySha256 and rejects stale/changed glossary offline
    const dir = await makeTempDir();
    const epubBytes = buildVerticalEpub();
    const lockPath = path.join(dir, "book.china.conversion.lock.json");
    const onlineRes = await convertWithLock(
      epubBytes,
      { target: "china", online: true, glossary, fetcher },
      lockPath,
    );
    expect(onlineRes.report.glossarySha256).toBe(
      normalizeZhconvertGlossary(glossary).sha256,
    );

    const offlineOk = await convertWithLock(
      epubBytes,
      { target: "china", online: false, glossary },
      lockPath,
    );
    expect(offlineOk.bytes.equals(onlineRes.bytes)).toBe(true);

    await expect(
      convertWithLock(
        epubBytes,
        {
          target: "china",
          online: false,
          glossary: { ...glossary, protect: ["其他名詞"] },
        },
        lockPath,
      ),
    ).rejects.toMatchObject({ code: "CONVERSION_LOCK_STALE" });

    // Metadata zhconvert lock also binds glossary
    const metaLock = await collectMetadataZhconvert(
      { fields: { title: "星辰之書 軟體錄" } },
      { target: "china", glossary, fetcher },
    );
    expect(metaLock.fields.title).toBe("星辰之書 软件录");
    expect(metaLock.glossarySha256).toBe(
      normalizeZhconvertGlossary(glossary).sha256,
    );

    const metaInput = path.join(dir, "meta-in.json");
    const metaLockFile = path.join(dir, "meta.lock.json");
    const glossaryFile = path.join(dir, "glossary.txt");
    await fs.writeFile(
      metaInput,
      JSON.stringify({ fields: { title: "星辰之書 軟體錄" } }),
    );
    await fs.writeFile(
      glossaryFile,
      "[protect]\n星辰之書\n[pre]\n克勞德=克劳德\n[post]\n学院=魔导学院\n",
    );
    const metaOnline = await resolveMetadataZhconvert(metaInput, {
      output: metaLockFile,
      target: "china",
      glossary: glossaryFile,
      online: true,
      fetcher,
    });
    expect(metaOnline.fields.title).toBe("星辰之書 软件录");
    const metaOffline = await resolveMetadataZhconvert(metaInput, {
      output: metaLockFile,
      target: "china",
      glossary: glossaryFile,
      online: false,
    });
    expect(metaOffline.fields.title).toBe("星辰之書 软件录");
    await expect(
      resolveMetadataZhconvert(metaInput, {
        output: metaLockFile,
        target: "china",
        online: false,
      }),
    ).rejects.toMatchObject({ code: "ZHCONVERT_LOCK_STALE" });
  });
});

describe("Vertical-to-horizontal EPUB conversion and integrated China ZhConvert", () => {
  it("detects vertical layout & Traditional Chinese, converts vertical EPUB to horizontal idempotently, and preserves true RTL Arabic", () => {
    const verticalBytes = buildVerticalEpub();
    const beforeInfo = inspectBytes(verticalBytes);
    const reportBefore = describeInspection(beforeInfo, verticalBytes.length);
    expect(reportBefore.chineseScript).toBe("traditional");
    expect(reportBefore.verticalLayout.isVertical).toBe(true);
    expect(
      reportBefore.verticalLayout.indicators.length,
    ).toBeGreaterThanOrEqual(3);

    const horiz = horizontalizeEpubBytes(verticalBytes);
    expect(horiz.changed).toBe(true);
    expect(horiz.verticalAfter.isVertical).toBe(false);

    const afterInfo = inspectBytes(horiz.bytes, true);
    expect(
      attr(
        elements(afterInfo.packageDocument, "spine", NS.opf)[0],
        "page-progression-direction",
      ),
    ).toBe("ltr");
    expect(attr(afterInfo.packageDocument.documentElement!, "dir")).toBe("ltr");
    const css = afterInfo.entries.get("EPUB/styles/main.css")!.bytes.toString();
    expect(css).toContain("horizontal-tb");
    expect(css).not.toMatch(/vertical-rl|text-orientation|text-combine/);

    const ch1 = afterInfo.entries.get("EPUB/text/ch1.xhtml")!.bytes.toString();
    expect(ch1).toContain('dir="ltr"');
    expect(ch1).toContain("「星辰之書」學院。");
    // Code blocks remain untouched
    expect(ch1).toContain("<code>﹁keep﹂</code>");

    // Idempotent second pass
    const second = horizontalizeEpubBytes(horiz.bytes);
    expect(second.changed).toBe(false);
    expect(second.bytes.equals(horiz.bytes)).toBe(true);

    // True RTL Arabic book stays RTL untouched
    const arabicBytes = buildVerticalEpub({
      lang: "ar",
      title: "كتاب عربي",
      dir: "rtl",
      progression: "rtl",
      css: "body { margin: 0; }",
      body: "<main><h1>الفصل الأول</h1><p>نص عربي أصلي.</p></main>",
      primaryWritingMode: "horizontal-tb",
    });
    const arabicInfo = inspectBytes(arabicBytes);
    expect(detectVerticalLayout(arabicInfo).isVertical).toBe(false);
    expect(detectChineseScript(arabicInfo)).toBe("other");
    const arabicOut = horizontalizeEpubBytes(arabicBytes);
    expect(arabicOut.changed).toBe(false);
    expect(arabicOut.bytes.equals(arabicBytes)).toBe(true);
  });

  it("validates standalone horizontalizeEpub and CLI epub horizontalize with EPUBCheck 5.4.0 and Chromium QA", async () => {
    const dir = await makeTempDir();
    const src = path.join(dir, "vertical.epub");
    const out = path.join(dir, "horizontal.epub");
    const cliOut = path.join(dir, "horizontal-cli.epub");
    const bytes = buildVerticalEpub();
    await fs.writeFile(src, bytes);

    const res = await horizontalizeEpub(src, { output: out });
    expect(res.status).toBe("pass");
    expect(res.changed).toBe(true);
    expect(res.verticalBefore.isVertical).toBe(true);
    expect(res.verticalAfter.isVertical).toBe(false);
    expect(res.validation.epubcheck).toBe("pass");
    expect(res.qa.status).toBe("pass");
    expect(await fs.readFile(src)).toEqual(bytes);

    const cliRes = await run(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(repoRoot, "packages/cli/src/index.ts"),
        "epub",
        "horizontalize",
        src,
        "--output",
        cliOut,
        "--json",
      ],
      { cwd: repoRoot },
    );
    expect(cliRes.exitCode, cliRes.stdout + cliRes.stderr).toBe(0);
    expect(JSON.parse(cliRes.stdout)).toMatchObject({
      status: "pass",
      operation: "horizontalize",
      changed: true,
    });
  }, 60_000);

  it("converts a Traditional Chinese vertical EPUB to Mainland Simplified horizontal EPUB 3.4 with custom glossary in one pass", async () => {
    const dir = await makeTempDir();
    const src = path.join(dir, "tw-vertical.epub");
    const out = path.join(dir, "cn-horizontal.epub");
    await fs.writeFile(src, buildVerticalEpub());

    const fetcher = recordedZhconvert({ convert: toMainlandSimplified });
    const glossary = {
      preReplace: { 克勞德: "克劳德·定制" },
      postReplace: { 软件: "软体专名" },
      protect: ["星辰之書"],
    };
    const result = await convertEpub(src, {
      target: "china",
      glossary,
      output: out,
      online: true,
      fetcher,
    });
    expect(result.status).toBe("pass");
    expect(result.targetStandard).toBe("EPUB 3.4");
    expect(result.conversion.horizontalized).toBe(true);
    expect(result.conversion.glossarySha256).toBe(
      normalizeZhconvertGlossary(glossary).sha256,
    );

    const outInfo = inspectBytes(await fs.readFile(out), true);
    expect(outInfo.language).toBe("zh-Hans-CN");
    expect(detectVerticalLayout(outInfo).isVertical).toBe(false);
    expect(detectChineseScript(outInfo)).toBe("simplified");
    const text = outInfo.entries
      .get("EPUB/text/ch1.xhtml")!
      .bytes.toString("utf8");
    expect(text).toContain("克劳德·定制");
    expect(text).toContain("软体专名");
    expect(text).toContain("「星辰之書」");

    // Verify CLI epub convert --to china --glossary replays offline cleanly
    const glossaryPath = path.join(dir, "glossary.json");
    await fs.writeFile(glossaryPath, JSON.stringify(glossary));
    const cliOut = path.join(dir, "cn-horizontal-cli.epub");
    const cliRes = await run(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(repoRoot, "packages/cli/src/index.ts"),
        "epub",
        "convert",
        src,
        "--to",
        "china",
        "--glossary",
        glossaryPath,
        "--output",
        cliOut,
        "--json",
      ],
      { cwd: repoRoot },
    );
    expect(cliRes.exitCode, cliRes.stdout + cliRes.stderr).toBe(0);
    expect(JSON.parse(cliRes.stdout).status).toBe("pass");
  }, 90_000);
});
