import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditEpubText } from "../packages/core/src/text-audit.js";
import { sha256 } from "../packages/core/src/hash.js";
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

interface TestDoc {
  id: string;
  href: string;
  title: string;
  body: string;
  properties?: string;
  epubType?: string;
  inSpine?: boolean;
  bom?: boolean;
}

interface BuildEpubOptions {
  containerBom?: boolean;
  opfBom?: boolean;
  extraManifestItems?: string[];
}

function buildEpubBytes(
  docs: TestDoc[],
  options: BuildEpubOptions = {},
): Uint8Array {
  const manifestItems = [
    ...docs.map((d) => {
      const props = d.properties ? ` properties="${d.properties}"` : "";
      return `<item id="${d.id}" href="${d.href}" media-type="application/xhtml+xml"${props}/>`;
    }),
    ...(options.extraManifestItems ?? []),
  ];
  const spineItems = docs
    .filter((d) => d.inSpine !== false)
    .map((d) => `<itemref idref="${d.id}"/>`);

  const bom = (enabled?: boolean) => (enabled ? "\uFEFF" : "");
  const files: Array<{ name: string; data: string }> = [
    { name: "mimetype", data: "application/epub+zip" },
    {
      name: "META-INF/container.xml",
      data: `${bom(options.containerBom)}<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    },
    {
      name: "EPUB/package.opf",
      data: `${bom(options.opfBom)}<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:00000000-0000-4000-8000-000000000285</dc:identifier>
    <dc:title>文本审计测试</dc:title>
    <dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
  </metadata>
  <manifest>${manifestItems.join("\n")}</manifest>
  <spine>${spineItems.join("\n")}</spine>
</package>`,
    },
  ];

  for (const d of docs) {
    const bodyAttr = d.epubType ? ` epub:type="${d.epubType}"` : "";
    files.push({
      name: `EPUB/${d.href}`,
      data: `${bom(d.bom)}<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
<head><title>${d.title}</title></head>
<body${bodyAttr}>${d.body}</body>
</html>`,
    });
  }

  return packArchive(
    new Map(files.map((f) => [f.name, Buffer.from(f.data, "utf8")])),
    0,
  );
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

describe("EPUB prose text audit (audit-text)", () => {
  it("detects QUOTE_EDGE_ORPHAN for “”, 「」, and 『』 edge quotes", async () => {
    const dir = await makeTempDir("quillbind-text-orphan-");
    const epubPath = path.join(dir, "orphan.epub");
    const bytes = buildEpubBytes([
      {
        id: "ch1",
        href: "ch1.xhtml",
        title: "第一章",
        body: [
          `<p>我一时语塞，不习惯这样的交谈。“</p>`,
          `<p>像我这样的？什么？”</p>`,
          `<p>“嗯。”七美皱着眉点头，“他是想挖苦你啦。</p>`,
          `<p>”我“嗯”了一声，把皮夹塞进口袋。</p>`,
          `<p>窓の外は静かだった。「</p>`,
          `<p>もう夜ですね」と言った。</p>`,
          `<p>彼は笑った。</p>`,
          `<p>』とその声は響いた。</p>`,
        ].join("\n"),
      },
    ]);
    await fs.writeFile(epubPath, bytes);

    const beforeHash = sha256(bytes);
    const report = await auditEpubText(epubPath);
    const afterHash = sha256(await fs.readFile(epubPath));

    expect(afterHash).toBe(beforeHash);
    expect(report.operation).toBe("epub-text-audit");
    expect(report.status).toBe("fail");
    expect(report.summary.highCount).toBe(4);
    expect(report.findings.every((f) => f.code === "QUOTE_EDGE_ORPHAN")).toBe(
      true,
    );
    expect(report.findings.every((f) => f.severity === "high")).toBe(true);
  });

  it("classifies QUOTE_UNBALANCED_PAIR as high mid-sentence and review after terminal/clause punctuation", async () => {
    const dir = await makeTempDir("quillbind-text-unbal-");
    const epubPath = path.join(dir, "unbalanced.epub");
    await fs.writeFile(
      epubPath,
      buildEpubBytes([
        {
          id: "ch1",
          href: "ch1.xhtml",
          title: "第一章",
          body: [
            `<p>“上杉先生，你忘了吗？正是因为</p>`,
            `<p>这个我才去找你的呀。是为了制作游戏啊。”</p>`,
            `<p>「昨日までの雨はやみ、今朝は空が</p>`,
            `<p>とてもきれいに晴れていました」と答えた。</p>`,
            `<p>『これは古い本からの引用であり</p>`,
            `<p>とても大切な一節です』と書き留めた。</p>`,
            `<p>“您还真是‘不到黄河心不死’呢。好吧，那我接着说——</p>`,
            `<p>あきらめない”。当时我还不知道原来中文里也有意思相近的成语。</p>`,
            `<p>“冷露凄风夜，深宫泪满襟。</p>`,
            `<p>遥怜荒渚上，小草太孤零。”</p>`,
            `<p>“Why not go out on a limb?</p>`,
            `<p>That’s where the fruit is.”</p>`,
          ].join("\n"),
        },
      ]),
    );

    const defaultReport = await auditEpubText(epubPath);
    expect(defaultReport.status).toBe("fail");
    expect(defaultReport.summary.highCount).toBe(3);
    expect(defaultReport.summary.reviewCount).toBe(3);
    expect(
      defaultReport.findings.every(
        (f) => f.code === "QUOTE_UNBALANCED_PAIR" && f.severity === "high",
      ),
    ).toBe(true);

    const reviewReport = await auditEpubText(epubPath, { includeReview: true });
    expect(reviewReport.findings).toHaveLength(6);
    expect(
      reviewReport.findings.every((f) => f.code === "QUOTE_UNBALANCED_PAIR"),
    ).toBe(true);
    expect(
      reviewReport.findings.filter((f) => f.severity === "review"),
    ).toHaveLength(3);
  });

  it("reports COMMA_TRAILING_BREAK as review and suppresses dialogue-intro, salutation, and short verse runs", async () => {
    const dir = await makeTempDir("quillbind-text-comma-");
    const epubPath = path.join(dir, "comma.epub");
    await fs.writeFile(
      epubPath,
      buildEpubBytes([
        {
          id: "ch1",
          href: "ch1.xhtml",
          title: "第一章",
          body: [
            `<p>“啊——”她凝视着我的脸，塌下肩膀，发出了脱力的声音，</p>`,
            `<p>“……太好了。”</p>`,
            `<p>克里夫这样询问之后，</p>`,
            `<p>「其实我也不清楚。」</p>`,
            `<p>桌子上散落着旧信件、照片、干花和几枚生锈的钥匙、</p>`,
            `<p>以及一本边缘已经发黄的笔记本。</p>`,
            `<p>亲爱的朋友，</p>`,
            `<p>见信如晤。</p>`,
            `<p>歌唱吧女神歌唱英雄愤怒，</p>`,
            `<p>他的暴怒招致了凶险灾祸，</p>`,
            `<p>把许多强健灵魂送入冥府，</p>`,
            `<p>让他们的尸身化作飞鸟食。</p>`,
          ].join("\n"),
        },
      ]),
    );

    const defaultReport = await auditEpubText(epubPath);
    expect(defaultReport.status).toBe("pass");
    expect(defaultReport.summary.highCount).toBe(0);
    expect(defaultReport.summary.reviewCount).toBe(1);
    expect(defaultReport.findings).toEqual([]);

    const reviewReport = await auditEpubText(epubPath, { includeReview: true });
    expect(reviewReport.findings).toHaveLength(1);
    expect(reviewReport.findings[0]?.code).toBe("COMMA_TRAILING_BREAK");
    expect(reviewReport.findings[0]?.severity).toBe("review");
  });

  it("detects FOOTNOTE_UNCLOSED_TAIL in dedicated note docs and inline footnote blocks", async () => {
    const dir = await makeTempDir("quillbind-text-footnote-");
    const epubPath = path.join(dir, "footnotes.epub");
    await fs.writeFile(
      epubPath,
      buildEpubBytes([
        {
          id: "ch1",
          href: "ch1.xhtml",
          title: "第一章",
          body: [
            `<p>正文内容结束。</p>`,
            `<aside epub:type="footnote" id="fn1"><p>这里是一条被截断的脚注，包含未闭合引号“土壇場まで行かないと</p></aside>`,
            `<div role="doc-footnote" id="fn2"><p>另一条被截断于逗号的脚注，后面缺失了内容，</p></div>`,
            `<aside epub:type="footnote" id="fn3"><p>这是一条完整且正常的脚注，见《史记》卷八。</p></aside>`,
          ].join("\n"),
        },
        {
          id: "notes",
          href: "notes.xhtml",
          title: "注释",
          body: [
            `<p id="1_0"><a href="ch1.xhtml">注1: </a>完整的注释内容，以句号结尾。</p>`,
            `<p class="spacer">&#160;</p>`,
            `<p id="1_1"><a href="ch1.xhtml">注2: </a>日文写作“土壇場まで行かないと</p>`,
            `<p id="1_2"><a href="ch1.xhtml">注3: </a>东京大学教授</p>`,
          ].join("\n"),
        },
      ]),
    );

    const report = await auditEpubText(epubPath);
    expect(report.status).toBe("fail");
    expect(report.summary.highCount).toBe(3);
    expect(
      report.findings.every((f) => f.code === "FOOTNOTE_UNCLOSED_TAIL"),
    ).toBe(true);
  });

  it("promotes long bare-CJK MID_SENTENCE_BREAK to high while keeping short breaks as review", async () => {
    const dir = await makeTempDir("quillbind-text-review-");
    const epubPath = path.join(dir, "review.epub");
    await fs.writeFile(
      epubPath,
      buildEpubBytes([
        {
          id: "ch1",
          href: "ch1.xhtml",
          title: "第一章",
          body: [
            `<p>这是一个在句子中间突然断开并且没有标点符号的长段落</p>`,
            `<p>下半句意外地被放到了下一个段落里面。</p>`,
            `<p>这是一个十五个字的短断行没有标点</p>`,
            `<p>紧跟其后的正常结尾段落。</p>`,
            `<p>这里是一个短标题</p>`,
            `<p>接下来是正常的一段文字。</p>`,
          ].join("\n"),
        },
      ]),
    );

    const defaultReport = await auditEpubText(epubPath);
    expect(defaultReport.status).toBe("fail");
    expect(defaultReport.summary.highCount).toBe(1);
    expect(defaultReport.summary.reviewCount).toBe(1);
    expect(defaultReport.summary.totalFindings).toBe(2);
    expect(defaultReport.findings.map((f) => [f.code, f.severity])).toEqual([
      ["MID_SENTENCE_BREAK", "high"],
    ]);

    const reviewReport = await auditEpubText(epubPath, { includeReview: true });
    expect(reviewReport.status).toBe("fail");
    expect(reviewReport.findings).toHaveLength(2);
    expect(reviewReport.findings.map((f) => [f.code, f.severity])).toEqual([
      ["MID_SENTENCE_BREAK", "high"],
      ["MID_SENTENCE_BREAK", "review"],
    ]);

    const cliDefault = await execCli([
      "epub",
      "audit-text",
      epubPath,
      "--json",
    ]);
    expect(cliDefault.code).toBe(1);
    const parsedDefault = JSON.parse(cliDefault.stdout) as {
      status: string;
      findings: Array<{ code: string; severity: string }>;
      summary: { highCount: number; reviewCount: number };
    };
    expect(parsedDefault.status).toBe("fail");
    expect(parsedDefault.findings).toHaveLength(1);
    expect(parsedDefault.summary.highCount).toBe(1);
    expect(parsedDefault.summary.reviewCount).toBe(1);

    const cliReview = await execCli([
      "epub",
      "audit-text",
      epubPath,
      "--include-review",
      "--json",
    ]);
    expect(cliReview.code).toBe(1);
    const parsedReview = JSON.parse(cliReview.stdout) as {
      findings: Array<{ code: string; severity: string }>;
    };
    expect(parsedReview.findings.map((f) => [f.code, f.severity])).toEqual([
      ["MID_SENTENCE_BREAK", "high"],
      ["MID_SENTENCE_BREAK", "review"],
    ]);
  });

  it("catches wrapped prose lines inside prose documents while avoiding verse, waka, diagram, bold, formula, and dedication false positives", async () => {
    const dir = await makeTempDir("quillbind-text-hard-wrap-");
    const epubPath = path.join(dir, "hard-wrap.epub");
    const verseLines = Array.from({ length: 24 }, (_, idx) =>
      idx % 4 === 3
        ? `<p>他的暴怒招致了这场凶险的灾祸与无尽苦难。</p>`
        : `<p>歌唱吧女神歌唱那位英雄永远不会熄灭的</p>`,
    );
    await fs.writeFile(
      epubPath,
      buildEpubBytes([
        {
          id: "prose",
          href: "ch1.xhtml",
          title: "序言",
          body: [
            `<p>这是足够长的一段正常引言文字，用来说明这一章节属于散文正文而非诗歌，后面紧接着被硬断行的引用内容：</p>`,
            `<p>这是一个完整的散文段落，长度超过三十二个字符，确保这篇测试章节符合真实书籍正文的段落分布特征。</p>`,
            `<p>这是第二段完整的散文内容，同样超过三十二个字符，用于模拟真实序言或章节中穿插引用块时的语境。</p>`,
            `<p>这是第三段完整的散文内容，讨论作品的叙事结构与历史背景，确保本章节不会被误判为全篇短行诗歌。</p>`,
            `<p>这是第四段完整的散文内容，补充说明译者在修订过程中的取舍与校勘原则，维持正常的散文段落长度。</p>`,
            `<p>这是第五段完整的散文内容，交代各版本之间的差异以及本书在文学史上的地位与影响范围。</p>`,
            `<p>所谓物语也者，初不必限于某人某事的实相记述，却是作</p>`,
            `<p>者将他所见世态百相之好好坏坏，把那些屡见不嫌，屡闻不</p>`,
            `<p>厌，希望传诸后世的种种细节，一吐为快地记留下来罢了。当</p>`,
            `<p>然啦，当其欲褒扬之时，难免尽选其善者而书；当其欲求读者</p>`,
            `<p>共鸣之际，则又不得不夸张渲染，使集众恶于一处。不过，大</p>`,
            `<p>假构。</p>`,
            `<p>正史的《日本纪》，不过只是略述其一端而已，还不如这些<a epub:type="noteref" href="#fn1">1</a></p>`,
            `<p>物语记叙得详尽委婉呢。</p>`,
            `<blockquote class="diagram"><p>“新县制”下国民党党政系统的法理形态</p><p>政的系统：中央政府→省政府→县政府→乡镇</p></blockquote>`,
            `<p><strong>专题框 12-1：相对风险厌恶系数的微观估计</strong></p>`,
            `<p>我们可以用一个简单的微观实验来估计消费者偏好。</p>`,
            `<p><strong>期望回报率=资金的时间价值（无风险利率）+风险溢价</strong></p>`,
            `<p>风险溢价=风险的度量×风险的价格</p>`,
            `<p>两个公式的差别在于风险的度量方法完全不同。</p>`,
            `<p>献给我的父亲徐宗健以及多年来一直支持我的家人朋友</p>`,
            `<p>他们让这一切变得可能。</p>`,
            `<p>第三条 乙方在本契约签订之日起一个月内，向甲方支付</p>`,
            `<p><b>一金二百万圆也(含税)</b><a id="n25" href="#fn25"><sup>注25</sup></a></p>`,
            `<p>公子寄空蝉的信上写道：“前日关口相逢，足证宿缘非浅。只是</p>`,
            `<p>地名逢坂虽堪喜，</p>`,
          ].join("\n"),
        },
        {
          id: "epic",
          href: "ch2.xhtml",
          title: "史诗",
          body: verseLines.join("\n"),
        },
      ]),
    );

    const report = await auditEpubText(epubPath);
    expect(report.status).toBe("fail");
    const epicHighs = report.findings.filter(
      (f) => f.path === "EPUB/ch2.xhtml",
    );
    expect(epicHighs).toEqual([]);
    const proseHighs = report.findings.filter(
      (f) => f.path === "EPUB/ch1.xhtml",
    );
    expect(proseHighs.length).toBe(6);
    expect(
      proseHighs.every(
        (f) => f.code === "MID_SENTENCE_BREAK" && f.severity === "high",
      ),
    ).toBe(true);
  });

  it("avoids false positives on monologues, dash dialogue, poetry, lists, tables, frontmatter, and English prose", async () => {
    const dir = await makeTempDir("quillbind-text-clean-");
    const epubPath = path.join(dir, "clean.epub");
    await fs.writeFile(
      epubPath,
      buildEpubBytes([
        {
          id: "nav",
          href: "nav.xhtml",
          title: "目录",
          properties: "nav",
          inSpine: false,
          body: `<nav epub:type="toc"><ol><li><a href="ch1.xhtml">第一章</a></li></ol></nav>`,
        },
        {
          id: "copyright",
          href: "copyright.xhtml",
          title: "版权页",
          epubType: "copyright-page",
          body: [
            `<p>图书在版编目（CIP）数据，</p>`,
            `<p>书名：测试图书“未闭合示例</p>`,
            `<p>ISBN 978-7-000-00000-0</p>`,
          ].join("\n"),
        },
        {
          id: "ch1",
          href: "ch1.xhtml",
          title: "第一章",
          body: [
            `<h1>这是一个非常长的没有句号的章标题示例</h1>`,
            `<p>“第一段独白开始，后面还有第二段。</p>`,
            `<p>“第二段独白继续讲，仍然没有结束。</p>`,
            `<p>“第三段独白终于结束了。”</p>`,
            `<p>“电话那头传来声音——</p>`,
            `<p>——真奇怪，这是怎么回事呢？你现在感觉如何？”</p>`,
            `<blockquote class="poem"><p>古池や<br/>蛙飛び込む<br/>水の音</p></blockquote>`,
            `<blockquote class="verse"><p>床前明月光，</p><p>疑是地上霜。</p></blockquote>`,
            `<div class="epigraph"><p>每一次，我都不只是做一组建筑，</p><p>每一次，我都是在建造一个世界。</p></div>`,
            `<p>——建造一个与自然相似的世界</p>`,
            `<p>近些年来，我们在很多地方做过讲座。</p>`,
            `<p>◎市川医院逃税2亿日元遭起诉</p>`,
            `<p>◎成增厚生医院火灾系人为纵火</p>`,
            `<ul><li>第一条列表项，</li><li>第二条列表项</li></ul>`,
            `<table><thead><tr><th>表头一，</th></tr></thead><tbody><tr><td>单元格一，</td></tr></tbody></table>`,
            `<figure><figcaption>这是一段较长的图片说明文字，没有句号</figcaption></figure>`,
            `<pre><p>const a = "unclosed</p><p>const b = 1,</p></pre>`,
            `<p>This is a normal English paragraph ending with a period.</p>`,
            `<p>And another English paragraph follows cleanly.</p>`,
          ].join("\n"),
        },
      ]),
    );

    const report = await auditEpubText(epubPath, { includeReview: true });
    expect(report.status).toBe("pass");
    expect(report.summary.highCount).toBe(0);
    expect(report.summary.reviewCount).toBe(0);
    expect(report.findings).toEqual([]);
  });

  it("rejects --include-review on unrelated commands and formats CLI fail output cleanly", async () => {
    const dir = await makeTempDir("quillbind-text-cli-");
    const epubPath = path.join(dir, "fail.epub");
    await fs.writeFile(
      epubPath,
      buildEpubBytes([
        {
          id: "ch1",
          href: "ch1.xhtml",
          title: "第一章",
          body: `<p>说完这句话他停住了。“</p><p>真的吗？”</p>`,
        },
      ]),
    );

    const badFlag = await execCli([
      "epub",
      "audit-ads",
      epubPath,
      "--include-review",
    ]);
    expect(badFlag.code).toBe(1);

    const cliJson = await execCli(["epub", "audit-text", epubPath, "--json"]);
    expect(cliJson.code).toBe(1);
    const parsed = JSON.parse(cliJson.stdout) as {
      operation: string;
      status: string;
      summary: { highCount: number };
    };
    expect(parsed.operation).toBe("epub-text-audit");
    expect(parsed.status).toBe("fail");
    expect(parsed.summary.highCount).toBe(1);

    const cliHuman = await execCli(["epub", "audit-text", epubPath]);
    expect(cliHuman.code).toBe(1);
    expect(cliHuman.stderr).toContain("Text audit: FAIL");
    expect(cliHuman.stderr).toContain("QUOTE_EDGE_ORPHAN");
  });

  it("still scans prose paragraphs with body classes like chapter-text, part-body, scene-text, and author-note", async () => {
    const dir = await makeTempDir("quillbind-text-body-classes-");
    const epubPath = path.join(dir, "body-classes.epub");
    await fs.writeFile(
      epubPath,
      buildEpubBytes([
        {
          id: "ch1",
          href: "ch1.xhtml",
          title: "第一章",
          body: [
            `<p class="chapter-text">她说：“这是第一句，</p>`,
            `<p class="chapter-text">这是第二句。”</p>`,
            `<p class="part-body">正文中意外出现了孤立前引号。“</p>`,
            `<p class="scene-text">真的吗？”</p>`,
            `<p class="author-note">作者按语里也出现了逗号断行，</p>`,
            `<p class="author-note">不应该被静默跳过。</p>`,
            `<p class="chapter-num">第一章</p>`,
            `<p class="scene-break">* * *</p>`,
            `<p class="author">张三，</p>`,
          ].join("\n"),
        },
      ]),
    );

    const report = await auditEpubText(epubPath, { includeReview: true });
    expect(report.summary.paragraphsScanned).toBe(6);
    expect(report.summary.highCount).toBe(1);
    expect(report.summary.reviewCount).toBe(2);
    expect(report.findings.map((f) => [f.code, f.severity])).toEqual([
      ["QUOTE_UNBALANCED_PAIR", "review"],
      ["QUOTE_EDGE_ORPHAN", "high"],
      ["COMMA_TRAILING_BREAK", "review"],
    ]);
  });

  it("suppresses FOOTNOTE_UNCLOSED_TAIL trailing colons with a continuation sibling and downgrades standalone colons to review", async () => {
    const dir = await makeTempDir("quillbind-text-fn-colon-");
    const epubPath = path.join(dir, "fn-colon.epub");
    await fs.writeFile(
      epubPath,
      buildEpubBytes([
        {
          id: "notes",
          href: "notes.xhtml",
          title: "Endnotes",
          body: [
            `<p>After his death, his colleague recalled his love of flight:</p>`,
            `<p><em>On November 6, 1948, he flew from Morgantown.</em></p>`,
            `<p>注1: 本书另有如下说明：</p>`,
            `<ul><li>第一条说明。</li></ul>`,
            `<p>注2: 孤立冒号结尾，无后续兄弟块：</p>`,
          ].join("\n"),
        },
        {
          id: "ch1",
          href: "ch1.xhtml",
          title: "第一章",
          body: [
            `<aside epub:type="footnote" id="fn1"><p>行内冒号后有列表:</p><ul><li>条目一</li></ul></aside>`,
            `<aside epub:type="footnote" id="fn2"><p>行内孤立冒号结尾：</p></aside>`,
          ].join("\n"),
        },
      ]),
    );

    const defaultReport = await auditEpubText(epubPath);
    expect(defaultReport.status).toBe("pass");
    expect(defaultReport.summary.highCount).toBe(0);
    expect(defaultReport.summary.reviewCount).toBe(2);

    const reviewReport = await auditEpubText(epubPath, { includeReview: true });
    expect(reviewReport.findings).toHaveLength(2);
    expect(
      reviewReport.findings.every(
        (f) => f.code === "FOOTNOTE_UNCLOSED_TAIL" && f.severity === "review",
      ),
    ).toBe(true);
  });

  it("strips UTF-8 BOM and ignores REMOTE_RESOURCE manifest entries during read-only audit", async () => {
    const dir = await makeTempDir("quillbind-text-resilience-");
    const epubPath = path.join(dir, "bom-remote.epub");
    await fs.writeFile(
      epubPath,
      buildEpubBytes(
        [
          {
            id: "ch1",
            href: "ch1.xhtml",
            title: "第一章",
            bom: true,
            body: [
              `<p>这是带 BOM 的正文段落，结尾出现了孤立引号。“</p>`,
              `<p>真的吗？”</p>`,
            ].join("\n"),
          },
        ],
        {
          containerBom: true,
          opfBom: true,
          extraManifestItems: [
            `<item id="sony-font" href="res:///opt/sony/ebook/FONT/tt0011m_.ttf" media-type="font/ttf"/>`,
            `<item id="cdn-font" href="https://fastly.jsdelivr.net/gh/example/FZFSJW.woff2" media-type="font/woff2"/>`,
          ],
        },
      ),
    );

    const report = await auditEpubText(epubPath);
    expect(report.status).toBe("fail");
    expect(report.summary.documentsScanned).toBe(1);
    expect(report.summary.highCount).toBe(1);
    expect(report.findings[0]?.code).toBe("QUOTE_EDGE_ORPHAN");
  });

  it("keeps strict inspectBytes rejecting BOM and REMOTE_RESOURCE entries", async () => {
    const { inspectBytes } = await import("../packages/core/src/epub.js");
    const bomBytes = buildEpubBytes(
      [
        {
          id: "ch1",
          href: "ch1.xhtml",
          title: "第一章",
          body: `<p>正文。</p>`,
        },
      ],
      { containerBom: true },
    );
    expect(() => inspectBytes(bomBytes)).toThrow(/container\.xml/);

    const remoteBytes = buildEpubBytes(
      [
        {
          id: "ch1",
          href: "ch1.xhtml",
          title: "第一章",
          body: `<p>正文。</p>`,
        },
      ],
      {
        extraManifestItems: [
          `<item id="cdn-font" href="https://example.com/font.woff2" media-type="font/woff2"/>`,
        ],
      },
    );
    expect(() => inspectBytes(remoteBytes)).toThrow(/Unexpected resource URI/);
  });

  it("scans inline 注N: footnotes exclusively in scanFootnotes without double-counting or duplicate prose findings", async () => {
    const dir = await makeTempDir("quillbind-text-inline-fn-");
    const epubPath = path.join(dir, "inline-fn.epub");
    await fs.writeFile(
      epubPath,
      buildEpubBytes([
        {
          id: "ch1",
          href: "ch1.xhtml",
          title: "第一章",
          body: [
            `<p>正文正常结束。</p>`,
            `<p>注1: 一条被截断且带未闭合引号的注释“土壇場まで行かないと</p>`,
            `<p>紧跟其后的另一段正文结束了。”</p>`,
            `<p>注2: 另一条截断于逗号的注释，</p>`,
            `<p>正文最后一句正常结束。</p>`,
          ].join("\n"),
        },
      ]),
    );

    const report = await auditEpubText(epubPath);
    expect(report.summary.paragraphsScanned).toBe(5);
    expect(report.summary.highCount).toBe(2);
    expect(report.findings.map((f) => f.code)).toEqual([
      "FOOTNOTE_UNCLOSED_TAIL",
      "FOOTNOTE_UNCLOSED_TAIL",
    ]);
  });
});
