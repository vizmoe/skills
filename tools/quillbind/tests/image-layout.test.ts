import { describe, expect, it, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { chromium } from "@playwright/test";
import { lintCss } from "../packages/core/src/css.js";
import { inspectBytes } from "../packages/core/src/epub.js";
import {
  describeInspection,
  inspectionSummary,
} from "../packages/core/src/inspection.js";
import { auditEpub, planFromBytes } from "../packages/core/src/repair.js";
import {
  checkPagination,
  paginationPreservesContent,
} from "../packages/core/src/qa-pagination.js";
import { runPageChecks } from "../packages/core/src/qa-page.js";
import { browserPath, serveEpub } from "../packages/core/src/qa-environment.js";
import { runInspectedQa } from "../packages/core/src/qa.js";
import { PDF_LAYOUT_CSS } from "../packages/core/src/pdf/epub-builder.js";
import { loadPresetStyles } from "../packages/core/src/styles.js";
import { pack } from "../packages/core/src/zip.js";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0))
    await fs.rm(dir, { recursive: true, force: true });
});

async function makePng(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: "#446688" },
  })
    .png()
    .toBuffer();
}

const PROSE_PARAGRAPHS = Array.from(
  { length: 18 },
  (_, index) =>
    `<p>第${index + 1}段：阳光洒在坡道上，微风吹动发丝，她沿着台阶向前奔跑，回头望了一眼，微笑着消失在拐角之后，只留下清脆的脚步声回荡在安静的清晨。</p>`,
).join("\n");

const BROKEN_IMAGE_CSS = `
body { margin: 0; padding: 0 5px; line-height: 130%; }
p { display: block; text-indent: 2em; line-height: 1.3em; margin-top: 0.4em; margin-bottom: 0.4em; }
img { margin: 0; padding: 0; max-width: 100%; max-height: 100%; object-fit: contain; }
.cover, .kuchie, .illus { display: flex; height: 90vh; margin: 0; padding: 0; justify-content: center; align-items: center; page-break-inside: avoid; page-break-before: always; page-break-after: always; }
.illus { padding: 0.5em 0 1.5em; text-align: center; }
img.change { max-width: 90vh; max-height: 100vw; -webkit-transform: rotate(90deg); transform: rotate(90deg); transform-origin: center; }
`;

const FIXED_IMAGE_CSS = `
body { margin: 0; padding: 0 5px; line-height: 130%; }
p { display: block; text-indent: 2em; line-height: 1.3em; margin-top: 0.4em; margin-bottom: 0.4em; }
img { margin: 0; padding: 0; width: auto; height: auto; max-width: 100%; max-height: 100%; object-fit: contain; }
.cover, .kuchie { display: block; margin: 0 auto; padding: 0; text-align: center; break-inside: avoid; page-break-inside: avoid; }
.cover img, .kuchie img { display: block; margin: 0 auto; width: auto; height: auto; max-width: 100%; max-height: 100%; }
.illus { display: block; clear: both; margin: 0 auto; padding: 0; text-align: center; break-inside: avoid; page-break-inside: avoid; break-before: page; page-break-before: always; break-after: page; page-break-after: always; }
.illus img { display: block; margin: 0 auto; width: auto; height: auto; max-width: 100%; max-height: 100%; }
img.inline-image { display: inline; width: auto; height: 1em; vertical-align: middle; }
`;

const BROKEN_PLATFORM_JS = `
document.onreadystatechange = function () {
  if ("interactive" == document.readyState) {
    var isDesktop = RegExp(/windows|x11|mac/i);
    if (navigator.userAgent.match(isDesktop)) {
      document.body.dataset.desktop = "1";
    } else if (1 == document.images.length) {
      var rotate = function () {
        if (img.parentNode.classList.contains("kuchie")) {
          var w = window.innerWidth, h = window.innerHeight;
          if (img.width > img.height && img.height / img.width > w / h) {
            img.classList.add("change");
          } else {
            img.classList.remove("change");
          }
        }
      };
      var img = document.querySelector("img");
      img.onload = rotate;
      window.onresize = rotate;
    }
  }
};
`;

const PURE_NOTE_POPUP_JS = `
document.onreadystatechange = function () {
  if ("interactive" == document.readyState) {
    var notes = document.querySelectorAll("note");
    var isDesktop = RegExp(/windows|x11|mac/i);
    for (var i = 0; i < notes.length; i++) {
      var link = notes[i].querySelector("sup a");
      var icon = notes[i].querySelector("sup img");
      var aside = notes[i].querySelector("aside");
      if (!link || !aside) continue;
      notes[i].classList.add("change");
      var show = function () {
        var iconWidth = icon ? icon.offsetWidth : 12;
        aside.style.left = iconWidth + "px";
        aside.style.zIndex = "1";
      };
      if (navigator.userAgent.match(isDesktop)) {
        link.onmouseover = show;
      } else {
        link.ontouchstart = show;
      }
    }
  }
};
`;

async function buildFixtureEpub(options: {
  css: string;
  js?: string;
  chapterBody?: string;
  kuchieBody?: string;
  extraHead?: string;
}): Promise<Buffer> {
  const portrait = await makePng(1000, 1400);
  const landscape = await makePng(1600, 1200);
  const icon = await makePng(24, 24);
  const scriptItem = options.js
    ? '<item id="js" href="Misc/script.js" media-type="application/javascript"/>'
    : "";
  const scriptTag = options.js
    ? '<script type="text/javascript" src="../Misc/script.js"></script>'
    : "";
  const scriptProp = options.js ? ' properties="scripted"' : "";
  const chapterBody =
    options.chapterBody ??
    `${PROSE_PARAGRAPHS}\n<div class="illus"><img src="../Images/illus.png" alt="Illustration"/></div>\n${PROSE_PARAGRAPHS}`;
  const kuchieBody =
    options.kuchieBody ??
    '<div class="kuchie"><img src="../Images/color.png" alt="Color spread"/></div>';

  const entries = new Map<string, Uint8Array>([
    ["mimetype", Buffer.from("application/epub+zip")],
    [
      "META-INF/container.xml",
      Buffer.from(
        '<?xml version="1.0" encoding="utf-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      ),
    ],
    [
      "OEBPS/content.opf",
      Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:11111111-2222-3333-4444-555555555555</dc:identifier>
    <dc:title>Paginated Image Layout Fixture</dc:title>
    <dc:language>zh-Hans</dc:language>
    <meta property="dcterms:modified">2026-11-30T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="Text/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="kuchie" href="Text/kuchie.xhtml" media-type="application/xhtml+xml"${scriptProp}/>
    <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"${scriptProp}/>
    <item id="css" href="Styles/main.css" media-type="text/css"/>
    ${scriptItem}
    <item id="img-illus" href="Images/illus.png" media-type="image/png"/>
    <item id="img-color" href="Images/color.png" media-type="image/png"/>
    <item id="img-icon" href="Images/icon.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="kuchie"/>
    <itemref idref="ch1"/>
  </spine>
</package>`),
    ],
    [
      "OEBPS/Text/nav.xhtml",
      Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-Hans" xml:lang="zh-Hans">
<head><title>目录</title></head>
<body><nav epub:type="toc"><h1>目录</h1><ol><li><a href="kuchie.xhtml">彩页</a></li><li><a href="ch1.xhtml">第一章</a></li></ol></nav></body>
</html>`),
    ],
    [
      "OEBPS/Text/kuchie.xhtml",
      Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" lang="zh-Hans" xml:lang="zh-Hans">
<head><title>彩页</title><link rel="stylesheet" type="text/css" href="../Styles/main.css"/>${options.extraHead ?? ""}${scriptTag}</head>
<body>${kuchieBody}</body>
</html>`),
    ],
    [
      "OEBPS/Text/ch1.xhtml",
      Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" lang="zh-Hans" xml:lang="zh-Hans">
<head><title>第一章</title><link rel="stylesheet" type="text/css" href="../Styles/main.css"/>${options.extraHead ?? ""}${scriptTag}</head>
<body>${chapterBody}</body>
</html>`),
    ],
    ["OEBPS/Styles/main.css", Buffer.from(options.css)],
    ["OEBPS/Images/illus.png", portrait],
    ["OEBPS/Images/color.png", landscape],
    ["OEBPS/Images/icon.png", icon],
  ]);
  if (options.js) entries.set("OEBPS/Misc/script.js", Buffer.from(options.js));
  return pack(entries, 946684800);
}

describe("static CSS and script image-layout checks", () => {
  it("flags CSS Values 4 viewport units and non-zero image rotation transforms in lintCss", () => {
    for (const css of [
      ".illus { height: 90dvh; }",
      ".illus { min-height: 90svh; }",
      ".illus { max-height: 90lvh; }",
      ".illus { height: 90vb; }",
    ]) {
      const res = lintCss(css, "main.css");
      expect(res.status, css).toBe("fail");
      expect(res.diagnostics.map((d) => d.code)).toContain("CSS_VIEWPORT");
    }

    for (const css of [
      "img.change { transform: rotate(90deg); }",
      "img.change { -webkit-transform: rotate(-90deg); }",
      ".kuchie img { transform: rotateZ(0.25turn); }",
      "img.change { max-width: 90vh; max-height: 100vw; }",
    ]) {
      const res = lintCss(css, "main.css");
      expect(res.status, css).toBe("fail");
      expect(res.diagnostics.map((d) => d.code)).toContain(
        "CSS_IMAGE_TRANSFORM",
      );
    }

    expect(
      lintCss(
        ".illus { display: block; clear: both; margin: 0 auto; padding: 0; break-before: page; page-break-before: always; break-after: page; page-break-after: always; } .illus img { display: block; margin: 0 auto; width: auto; height: auto; max-width: 100%; max-height: 100%; object-fit: contain; } img.reset { transform: rotate(0deg); } p.scaled { transform: scale(0); }",
        "main.css",
      ).status,
    ).toBe("pass");
  });

  it("detects flex/grid, viewport-height, rotation CSS, and platform-sniffing image JS in inspect and audit", async () => {
    const broken = await buildFixtureEpub({
      css: BROKEN_IMAGE_CSS,
      js: BROKEN_PLATFORM_JS,
    });
    const info = inspectBytes(broken);
    const report = describeInspection(info, broken.length);
    const codes = new Set(report.diagnostics.map((d) => d.code));
    expect(codes.has("IMAGE_CONTAINER_FLEX_GRID")).toBe(true);
    expect(codes.has("IMAGE_CONTAINER_VIEWPORT_HEIGHT")).toBe(true);
    expect(codes.has("IMAGE_ROTATION_TRANSFORM")).toBe(true);
    expect(codes.has("IMAGE_PLATFORM_SCRIPT")).toBe(true);
    expect(report.summary.imageLayoutHazards).toBeGreaterThanOrEqual(4);
    expect(inspectionSummary(report).imageLayoutHazards).toBe(
      report.summary.imageLayoutHazards,
    );

    const plan = planFromBytes(info);
    expect(
      plan.actions.some(
        (a) =>
          a.ruleId === "image-container-layout" &&
          a.classification === "review-required",
      ),
    ).toBe(true);
    expect(
      plan.actions.some(
        (a) =>
          a.ruleId === "image-rotation-layout" &&
          a.classification === "review-required",
      ),
    ).toBe(true);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qb-img-audit-"));
    tempDirs.push(dir);
    const epubFile = path.join(dir, "broken.epub");
    await fs.writeFile(epubFile, broken);
    const audited = await auditEpub(epubFile);
    expect(audited.actions.map((a) => a.ruleId)).toEqual(
      expect.arrayContaining([
        "image-container-layout",
        "image-rotation-layout",
      ]),
    );
  });

  it("detects inline style and inline script image-layout hazards", async () => {
    const inlineHazard = await buildFixtureEpub({
      css: "body { margin: 0; }",
      chapterBody: `<div style="display: grid; height: 95dvh;"><img src="../Images/illus.png" style="transform: rotate(90deg);" alt="Inline hazard"/></div><script>if (/android/i.test(navigator.userAgent)) { document.images[0].style.transform = "rotate(90deg)"; }</script>`,
    });
    const report = describeInspection(
      inspectBytes(inlineHazard),
      inlineHazard.length,
    );
    const codes = new Set(report.diagnostics.map((d) => d.code));
    expect(codes.has("IMAGE_CONTAINER_FLEX_GRID")).toBe(true);
    expect(codes.has("IMAGE_CONTAINER_VIEWPORT_HEIGHT")).toBe(true);
    expect(codes.has("IMAGE_ROTATION_TRANSFORM")).toBe(true);
    expect(codes.has("IMAGE_PLATFORM_SCRIPT")).toBe(true);
  });

  it("reports zero image-layout hazards on clean block-flow CSS, non-image flex containers, and pure popup-note scripts", async () => {
    const clean = await buildFixtureEpub({
      css:
        FIXED_IMAGE_CSS +
        "\n.sidebar-only-text { display: flex; height: 90vh; }\n",
      js: PURE_NOTE_POPUP_JS,
      chapterBody: `<div class="sidebar-only-text"><p>Text without images</p></div><p>Inline <img class="inline-image" src="../Images/icon.png" alt="icon"/> text.</p><div class="illus"><img src="../Images/illus.png" alt="Clean illustration"/></div>`,
    });
    const info = inspectBytes(clean);
    const report = describeInspection(info, clean.length);
    const imageCodes = report.diagnostics.filter((d) =>
      d.code.startsWith("IMAGE_"),
    );
    expect(imageCodes).toEqual([]);
    expect(report.summary.imageLayoutHazards).toBe(0);
    const plan = planFromBytes(info);
    expect(
      plan.actions.filter((a) =>
        ["image-container-layout", "image-rotation-layout"].includes(a.ruleId),
      ),
    ).toEqual([]);
  });
});

describe("browser paginated image-overlap and clipping QA", () => {
  it("fails paginationPreservesContent when imageOverlaps or clippedImages are nonzero", () => {
    const base = {
      hiddenText: 0,
      fragments: 5,
      images: 1,
      hiddenImages: 0,
    };
    expect(paginationPreservesContent("Text", "Text", base)).toBe(true);
    expect(
      paginationPreservesContent("Text", "Text", { ...base, imageOverlaps: 1 }),
    ).toBe(false);
    expect(
      paginationPreservesContent("Text", "Text", { ...base, clippedImages: 1 }),
    ).toBe(false);
  });

  it("detects multi-column image-text overlap and rotated image clipping in checkPagination and stratified QA, and passes after block-flow fix", async () => {
    const broken = await buildFixtureEpub({
      css: BROKEN_IMAGE_CSS,
      kuchieBody:
        '<div class="kuchie"><img class="change" src="../Images/color.png" alt="Rotated color spread"/></div>',
    });
    const fixed = await buildFixtureEpub({
      css: FIXED_IMAGE_CSS,
      chapterBody: `${PROSE_PARAGRAPHS}\n<p>前文 <img class="inline-image" src="../Images/icon.png" alt="icon"/> 后文。</p>\n<div class="illus"><img src="../Images/illus.png" alt="Illustration"/></div>\n${PROSE_PARAGRAPHS}`,
    });

    const brokenInfo = inspectBytes(broken);
    const fixedInfo = inspectBytes(fixed);
    const browser = await chromium.launch({
      executablePath: await browserPath(),
      headless: true,
    });
    let brokenServer: Awaited<ReturnType<typeof serveEpub>> | undefined;
    let fixedServer: Awaited<ReturnType<typeof serveEpub>> | undefined;
    try {
      brokenServer = await serveEpub(brokenInfo);
      fixedServer = await serveEpub(fixedInfo);
      const page = await browser.newPage();

      const brokenCh1 = await checkPagination(
        page,
        brokenInfo.documents.get("OEBPS/Text/ch1.xhtml")!,
        { name: "OEBPS/Text/ch1.xhtml", origin: brokenServer.origin },
      );
      expect(brokenCh1.case.status).toBe("fail");
      expect(brokenCh1.diagnostics.map((d) => d.code)).toContain(
        "QA_IMAGE_OVERLAP",
      );

      const brokenKuchie = await checkPagination(
        page,
        brokenInfo.documents.get("OEBPS/Text/kuchie.xhtml")!,
        { name: "OEBPS/Text/kuchie.xhtml", origin: brokenServer.origin },
      );
      expect(brokenKuchie.case.status).toBe("fail");
      expect(brokenKuchie.diagnostics.map((d) => d.code)).toContain(
        "QA_IMAGE_CLIP",
      );

      const fixedCh1 = await checkPagination(
        page,
        fixedInfo.documents.get("OEBPS/Text/ch1.xhtml")!,
        { name: "OEBPS/Text/ch1.xhtml", origin: fixedServer.origin },
      );
      expect(fixedCh1.case.status, JSON.stringify(fixedCh1.diagnostics)).toBe(
        "pass",
      );
      expect(fixedCh1.diagnostics).toEqual([]);

      const fixedKuchie = await checkPagination(
        page,
        fixedInfo.documents.get("OEBPS/Text/kuchie.xhtml")!,
        { name: "OEBPS/Text/kuchie.xhtml", origin: fixedServer.origin },
      );
      expect(
        fixedKuchie.case.status,
        JSON.stringify(fixedKuchie.diagnostics),
      ).toBe("pass");
      expect(fixedKuchie.diagnostics).toEqual([]);
    } finally {
      await Promise.allSettled([
        browser.close(),
        brokenServer?.close(),
        fixedServer?.close(),
      ]);
    }

    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "qb-strat-qa-"));
    tempDirs.push(outDir);
    const brokenQa = await runInspectedQa(
      path.join(outDir, "broken.epub"),
      brokenInfo,
      {
        reports: path.join(outDir, "broken"),
        coverage: "stratified",
        screenshots: "failures-only",
        preserveSourceStyles: true,
      },
    );
    expect(brokenQa.status).toBe("fail");
    expect(brokenQa.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(["QA_IMAGE_OVERLAP", "QA_IMAGE_CLIP"]),
    );

    const fixedQa = await runInspectedQa(
      path.join(outDir, "fixed.epub"),
      fixedInfo,
      {
        reports: path.join(outDir, "fixed"),
        coverage: "stratified",
        screenshots: "failures-only",
        preserveSourceStyles: true,
      },
    );
    expect(fixedQa.status, JSON.stringify(fixedQa.diagnostics)).toBe("pass");
    expect(fixedQa.diagnostics).toEqual([]);
  }, 60000);

  it("detects scroll-mode image overlap and horizontal clipping in qa-page runPageChecks", async () => {
    const overlapping = await buildFixtureEpub({
      css: `
body { margin: 0; padding: 0; }
p { margin: 0; line-height: 1.4; }
.overlap-img { display: block; margin-top: -3em; margin-left: -30px; width: 120%; max-width: none; height: auto; }
`,
      chapterBody: `<p>第一行正文文本，用于检测图文重叠。</p><p>第二行正文文本，用于检测图文重叠。</p><p><img class="overlap-img" src="../Images/color.png" alt="Overlapping wide image"/></p>`,
    });
    const info = inspectBytes(overlapping);
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "qb-page-qa-"));
    tempDirs.push(outDir);
    await fs.mkdir(path.join(outDir, "screenshots"), { recursive: true });
    const browser = await chromium.launch({
      executablePath: await browserPath(),
      headless: true,
    });
    let server: Awaited<ReturnType<typeof serveEpub>> | undefined;
    try {
      server = await serveEpub(info);
      const context = await browser.newContext();
      const page = await context.newPage();
      const res = await runPageChecks(
        page,
        info.documents.get("OEBPS/Text/ch1.xhtml")!,
        {
          name: "OEBPS/Text/ch1.xhtml",
          origin: server.origin,
          output: outDir,
          assignment: {
            path: "OEBPS/Text/ch1.xhtml",
            features: ["image"],
            modes: ["default"],
            reasons: ["test"],
            screenshotSample: false,
          },
          screenshotPolicy: "failures-and-samples",
        },
      );
      await context.close();
      const codes = new Set(res.diagnostics.map((d) => d.code));
      expect(codes.has("QA_IMAGE_OVERLAP")).toBe(true);
      expect(codes.has("QA_IMAGE_CLIP")).toBe(true);
    } finally {
      await Promise.allSettled([browser.close(), server?.close()]);
    }
  }, 60000);

  it("honors single-column column-count and constrains tall covers and portrait figures in paginated QA", async () => {
    const preset = await loadPresetStyles("literature");
    const baseCss = preset
      .find((s) => s.href.endsWith("/base.css"))!
      .bytes.toString("utf8");
    const frontCss = preset
      .find((s) => s.href.endsWith("/frontmatter.css"))!
      .bytes.toString("utf8");
    const themeCss = preset
      .find((s) => s.href.endsWith("/theme.css"))!
      .bytes.toString("utf8");

    const coverPortrait = await makePng(1080, 1537);
    const mediumWide = await makePng(560, 320);
    const tallPortrait = await makePng(1492, 2180);

    const buildSingleCol = (extraCss = "") =>
      pack(
        new Map<string, Uint8Array>([
          ["mimetype", Buffer.from("application/epub+zip")],
          [
            "META-INF/container.xml",
            Buffer.from(
              '<?xml version="1.0" encoding="utf-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
            ),
          ],
          [
            "EPUB/package.opf",
            Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:22222222-3333-4444-5555-666666666666</dc:identifier>
    <dc:title>Single Column Paginated Image Test</dc:title>
    <dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">2026-12-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="text/ch-001.xhtml" media-type="application/xhtml+xml"/>
    <item id="css-base" href="styles/base.css" media-type="text/css"/>
    <item id="css-theme" href="styles/theme.css" media-type="text/css"/>
    <item id="css-front" href="styles/frontmatter.css" media-type="text/css"/>
    <item id="img-cover" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="img-wide" href="images/wide.png" media-type="image/png"/>
    <item id="img-tall" href="images/tall.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="cover"/>
    <itemref idref="ch1"/>
  </spine>
</package>`),
          ],
          [
            "EPUB/nav.xhtml",
            Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" class="single-column" lang="zh-CN" xml:lang="zh-CN">
<head><title>目录</title><link rel="stylesheet" type="text/css" href="styles/base.css"/><link rel="stylesheet" type="text/css" href="styles/frontmatter.css"/></head>
<body><nav epub:type="toc"><h1>目录</h1><ol><li><a href="cover.xhtml">封面</a></li><li><a href="text/ch-001.xhtml">第一章</a></li></ol></nav></body>
</html>`),
          ],
          [
            "EPUB/cover.xhtml",
            Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" class="cover-document single-column" lang="zh-CN" xml:lang="zh-CN">
<head><title>封面</title><link rel="stylesheet" type="text/css" href="styles/base.css"/><link rel="stylesheet" type="text/css" href="styles/frontmatter.css"/></head>
<body><main epub:type="cover"><figure><img src="images/cover.png" alt="Cover"/></figure></main></body>
</html>`),
          ],
          [
            "EPUB/text/ch-001.xhtml",
            Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" class="single-column" lang="zh-CN" xml:lang="zh-CN">
<head><title>第一章</title><link rel="stylesheet" type="text/css" href="../styles/base.css"/><link rel="stylesheet" type="text/css" href="../styles/theme.css"/></head>
<body><main epub:type="bodymatter"><h1>第一章</h1><p class="opening">正文首段。</p><figure><img src="../images/wide.png" alt="Wide chart"/><figcaption>图 1：宽度超过 360px 但小于单栏宽度的插图。</figcaption></figure>${PROSE_PARAGRAPHS}<figure><img src="../images/tall.png" alt="Tall figure"/><figcaption>图 2：竖版长图说明文字。</figcaption></figure>${PROSE_PARAGRAPHS}</main></body>
</html>`),
          ],
          [
            "EPUB/styles/base.css",
            Buffer.from(`${baseCss}\n${PDF_LAYOUT_CSS}\n${extraCss}`),
          ],
          ["EPUB/styles/theme.css", Buffer.from(themeCss)],
          ["EPUB/styles/frontmatter.css", Buffer.from(frontCss)],
          ["EPUB/images/cover.png", coverPortrait],
          ["EPUB/images/wide.png", mediumWide],
          ["EPUB/images/tall.png", tallPortrait],
        ]),
        946684800,
      );

    const passingInfo = inspectBytes(buildSingleCol());
    expect(
      describeInspection(passingInfo, 1024).summary.imageLayoutHazards,
    ).toBe(0);

    const outDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "qb-single-col-qa-"),
    );
    tempDirs.push(outDir);
    const qaPass = await runInspectedQa(
      path.join(outDir, "pass.epub"),
      passingInfo,
      {
        reports: path.join(outDir, "pass"),
        coverage: "stratified",
        screenshots: "failures-only",
        preserveSourceStyles: true,
      },
    );
    expect(qaPass.status, JSON.stringify(qaPass.diagnostics)).toBe("pass");
    expect(qaPass.diagnostics).toEqual([]);

    const browser = await chromium.launch({
      executablePath: await browserPath(),
      headless: true,
    });
    let passServer: Awaited<ReturnType<typeof serveEpub>> | undefined;
    let clipServer: Awaited<ReturnType<typeof serveEpub>> | undefined;
    try {
      passServer = await serveEpub(passingInfo);
      const page = await browser.newPage();
      for (const docPath of ["EPUB/cover.xhtml", "EPUB/text/ch-001.xhtml"]) {
        const res = await checkPagination(
          page,
          passingInfo.documents.get(docPath)!,
          { name: docPath, origin: passServer.origin },
        );
        expect(res.case.status, JSON.stringify(res.diagnostics)).toBe("pass");
        expect(res.diagnostics).toEqual([]);
      }

      const clippedInfo = inspectBytes(
        buildSingleCol("figure > img { width: 900px; max-width: none; }"),
      );
      clipServer = await serveEpub(clippedInfo);
      const clippedRes = await checkPagination(
        page,
        clippedInfo.documents.get("EPUB/text/ch-001.xhtml")!,
        { name: "EPUB/text/ch-001.xhtml", origin: clipServer.origin },
      );
      expect(clippedRes.case.status).toBe("fail");
      expect(clippedRes.diagnostics.map((d) => d.code)).toContain(
        "QA_IMAGE_CLIP",
      );

      const clippedQa = await runInspectedQa(
        path.join(outDir, "clip.epub"),
        clippedInfo,
        {
          reports: path.join(outDir, "clip"),
          coverage: "stratified",
          screenshots: "failures-only",
          preserveSourceStyles: true,
        },
      );
      expect(clippedQa.status).toBe("fail");
      expect(clippedQa.diagnostics.map((d) => d.code)).toContain(
        "QA_IMAGE_CLIP",
      );
    } finally {
      await Promise.allSettled([
        browser.close(),
        passServer?.close(),
        clipServer?.close(),
      ]);
    }
  }, 60000);

  it("ignores invisible MathML operators and overflow-clipped scrollable table cells during pagination QA", async () => {
    const preset = await loadPresetStyles("technical");
    const baseCss = preset
      .find((s) => s.href.endsWith("/base.css"))!
      .bytes.toString("utf8");
    const themeCss = preset
      .find((s) => s.href.endsWith("/theme.css"))!
      .bytes.toString("utf8");
    const figurePng = await makePng(548, 465);

    const wideHeaders = Array.from(
      { length: 8 },
      (_, i) => `<th>${(i + 1) * 50}cm（${(i + 1) * 20}in）</th>`,
    ).join("");
    const wideCells = Array.from(
      { length: 8 },
      (_, i) =>
        `<td>${(i + 1).toFixed(1)}kg（${((i + 1) * 2.2).toFixed(1)}lb）</td>`,
    ).join("");
    const wideRows = Array.from(
      { length: 9 },
      () => `<tr>${wideCells}</tr>`,
    ).join("");

    const buildDoc = (bodyHtml: string, extraCss = "") =>
      pack(
        new Map<string, Uint8Array>([
          ["mimetype", Buffer.from("application/epub+zip")],
          [
            "META-INF/container.xml",
            Buffer.from(
              '<?xml version="1.0" encoding="utf-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
            ),
          ],
          [
            "EPUB/package.opf",
            Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:33333333-4444-5555-6666-777777777777</dc:identifier>
    <dc:title>Pagination MathML &amp; Scrollable Table Test</dc:title>
    <dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">2026-12-12T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="text/ch-001.xhtml" media-type="application/xhtml+xml" properties="mathml"/>
    <item id="css-base" href="styles/base.css" media-type="text/css"/>
    <item id="css-theme" href="styles/theme.css" media-type="text/css"/>
    <item id="img-fig" href="images/fig.png" media-type="image/png"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`),
          ],
          [
            "EPUB/nav.xhtml",
            Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN" xml:lang="zh-CN">
<head><title>目录</title></head>
<body><nav epub:type="toc"><h1>目录</h1><ol><li><a href="text/ch-001.xhtml">第一章</a></li></ol></nav></body>
</html>`),
          ],
          [
            "EPUB/text/ch-001.xhtml",
            Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN" xml:lang="zh-CN">
<head><title>第一章</title><link rel="stylesheet" type="text/css" href="../styles/base.css"/><link rel="stylesheet" type="text/css" href="../styles/theme.css"/></head>
<body><main epub:type="bodymatter">${bodyHtml}</main></body>
</html>`),
          ],
          [
            "EPUB/styles/base.css",
            Buffer.from(`${baseCss}\n${PDF_LAYOUT_CSS}\n${extraCss}`),
          ],
          ["EPUB/styles/theme.css", Buffer.from(themeCss)],
          ["EPUB/images/fig.png", figurePng],
        ]),
        946684800,
      );

    const mathAndScrollableTableBody = `
      <h1>第一章</h1>
      <div class="math-display" role="region" aria-label="力学公式" tabindex="0">
        <math xmlns="http://www.w3.org/1998/Math/MathML" display="block">
          <msub><mi>F</mi><mn>1</mn></msub><mo>=</mo><mn>9.8</mn><mo>&#x2062;</mo><mi>cos</mi><mo>&#x2061;</mo><msup><mn>0</mn><mo>&#x2218;</mo></msup>
        </math>
      </div>
      <div class="table-container" role="region" aria-label="宽表" tabindex="0">
        <table><caption>表16.1 宽表</caption><thead><tr>${wideHeaders}</tr></thead><tbody>${wideRows}</tbody></table>
      </div>
      <figure><img src="../images/fig.png" alt="训练照片"/><figcaption>图 16.1 紧随宽表后的插图</figcaption></figure>
      ${PROSE_PARAGRAPHS}
    `;

    const browser = await chromium.launch({
      executablePath: await browserPath(),
      headless: true,
    });
    const servers: Awaited<ReturnType<typeof serveEpub>>[] = [];
    try {
      const page = await browser.newPage();

      // 1. Both invisible MathML operators and clipped scrollable table next to an image pass.
      const passInfo = inspectBytes(buildDoc(mathAndScrollableTableBody));
      const passServer = await serveEpub(passInfo);
      servers.push(passServer);
      const passRes = await checkPagination(
        page,
        passInfo.documents.get("EPUB/text/ch-001.xhtml")!,
        { name: "EPUB/text/ch-001.xhtml", origin: passServer.origin },
      );
      expect(passRes.case.status, JSON.stringify(passRes)).toBe("pass");
      expect(passRes.case.metrics.hiddenText).toBe(0);
      expect(passRes.case.metrics.imageOverlaps).toBe(0);

      // 2. Unclipped wide table spilling into the next column's image still fails QA_IMAGE_OVERLAP.
      const unclippedInfo = inspectBytes(
        buildDoc(
          mathAndScrollableTableBody,
          ".table-container { overflow: visible !important; }",
        ),
      );
      const unclippedServer = await serveEpub(unclippedInfo);
      servers.push(unclippedServer);
      const unclippedRes = await checkPagination(
        page,
        unclippedInfo.documents.get("EPUB/text/ch-001.xhtml")!,
        { name: "EPUB/text/ch-001.xhtml", origin: unclippedServer.origin },
      );
      expect(unclippedRes.case.status).toBe("fail");
      expect(unclippedRes.diagnostics.map((d) => d.code)).toContain(
        "QA_IMAGE_OVERLAP",
      );

      // 3. Genuinely hidden visible text still fails QA_PAGINATION.
      const hiddenTextInfo = inspectBytes(
        buildDoc(
          `<h1>第一章</h1><p>正文<span style="display: none">不应该丢失的正文</span>继续。</p>`,
        ),
      );
      const hiddenServer = await serveEpub(hiddenTextInfo);
      servers.push(hiddenServer);
      const hiddenRes = await checkPagination(
        page,
        hiddenTextInfo.documents.get("EPUB/text/ch-001.xhtml")!,
        { name: "EPUB/text/ch-001.xhtml", origin: hiddenServer.origin },
      );
      expect(hiddenRes.case.status).toBe("fail");
      expect(hiddenRes.diagnostics.map((d) => d.code)).toContain(
        "QA_PAGINATION",
      );
    } finally {
      await Promise.allSettled([
        browser.close(),
        ...servers.map((s) => s.close()),
      ]);
    }
  }, 60000);
});
