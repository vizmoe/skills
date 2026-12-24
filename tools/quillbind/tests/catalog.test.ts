import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  catalogAddress,
  collectCatalog,
  parseAppleBooks,
  parseCiniiJson,
  parseDoubanHtml,
  parseDoubanRexxarBook,
  parseDoubanRexxarSearch,
  parseEsliteProduct,
  parseEsliteSearch,
  parseGoogleBooks,
  parseLocSruMods,
  parseNdlOpenSearch,
  parseOpenBd,
  parseOpenLibraryBooks,
  parseOpenLibrarySearch,
  parseWeReadDetailHtml,
  parseWeReadSearch,
  readCatalogLock,
  resolveCatalog,
  selectAppleBooksCountry,
  selectCatalogProviders,
  upgradeAppleBooksCoverUrl,
} from "../packages/core/src/catalog.js";
import type {
  NovelFetcher,
  NovelResponse,
} from "../packages/core/src/novel-http.js";
import { run } from "../packages/core/src/process.js";
import { repoRoot } from "../packages/core/src/runtime.js";

const temporary: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    temporary
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});
async function workspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-catalog-"));
  temporary.push(root);
  return root;
}
/** ISBN-13 with a computed check digit, so fixtures never borrow a real book's number. */
function isbn(prefix: string) {
  const sum = [...prefix].reduce(
    (total, d, i) => total + Number(d) * (i % 2 ? 3 : 1),
    0,
  );
  return prefix + ((10 - (sum % 10)) % 10);
}

const jpIsbn = isbn("978400000001");
const jpEbookIsbn = isbn("978400000002");
const cnIsbn = isbn("978700000001");
const twIsbn = isbn("978986000001");
const enIsbn = isbn("978000000011");
const otherIsbn = isbn("978000000012");
const evidence = ["Verified title and creator against the book's title page."];

const response = (
  body: string | object,
  contentType = typeof body === "string"
    ? "application/xml; charset=utf-8"
    : "application/json; charset=utf-8",
  status = 200,
): NovelResponse => ({
  status,
  headers: { "content-type": contentType },
  bytes: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
});

const openBdFixture = [
  {
    summary: {
      isbn: jpIsbn,
      title: "静かな港 = Quiet Harbor : 海辺の記録",
      volume: "2",
      series: "海辺叢書",
      publisher: "例示書房",
      pubdate: "202305",
      author: "港,花子",
    },
    onix: {
      RecordReference: jpIsbn,
      ProductIdentifier: { ProductIDType: "15", IDValue: jpIsbn },
      DescriptiveDetail: {
        ProductForm: "BA",
        TitleDetail: {
          TitleType: "01",
          TitleElement: [
            {
              TitleElementLevel: "01",
              TitleText: { content: "静かな港" },
              Subtitle: { content: "海辺の記録" },
            },
            {
              TitleElementLevel: "02",
              TitleText: { content: "海辺叢書" },
              PartNumber: "第2巻",
            },
          ],
        },
        Contributor: [
          {
            SequenceNumber: "1",
            ContributorRole: ["A01"],
            PersonName: { content: "港, 花子, 1981-" },
          },
          {
            SequenceNumber: "2",
            ContributorRole: ["B06"],
            PersonName: { content: "森, 太郎" },
          },
          {
            SequenceNumber: "3",
            ContributorRole: ["A12"],
            PersonName: { content: "川辺, 彩" },
          },
        ],
        Language: [{ LanguageRole: "01", LanguageCode: "jpn" }],
      },
      CollateralDetail: {
        TextContent: [
          { TextType: "04", Text: "第一章 出航 第二章 帰港" },
          { TextType: "13", Text: "1981年生まれの小説家。" },
          {
            TextType: "03",
            Text: "<p>灯台守の娘が故郷の港へ戻る物語。</p><p>第二段落のあらすじ。</p>",
          },
        ],
      },
      PublishingDetail: {
        Publisher: { PublisherName: "例示書房" },
        Imprint: { ImprintName: "例示文庫" },
        PublishingDate: [
          { PublishingDateRole: "11", Date: "202304" },
          { PublishingDateRole: "01", Date: "20230512" },
        ],
      },
    },
  },
];

const ndlXmlFixture = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:dc="http://purl.org/dc/elements/1.1/"
     xmlns:openSearch="http://a9.com/-/spec/opensearchrss/1.0/"
     xmlns:dcndl="http://ndl.go.jp/dcndl/terms/"
     xmlns:dcterms="http://purl.org/dc/terms/"
     xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
     version="2.0">
  <channel>
    <openSearch:totalResults>1</openSearch:totalResults>
    <item>
      <title>静かな港 : 海辺の記録</title>
      <link>https://ndlsearch.ndl.go.jp/books/R100000002-I000000001</link>
      <guid isPermaLink="true">https://ndlsearch.ndl.go.jp/books/R100000002-I000000001</guid>
      <description><![CDATA[<p>例示書房,2023,${jpIsbn}</p><ul><li>タイトル：静かな港</li><li>責任表示：港花子 著 ; 森太郎 訳</li><li>NDC(10)：913.6</li></ul>]]></description>
      <dc:title>静かな港 = Quiet Harbor : 海辺の記録</dc:title>
      <dcndl:volume>2</dcndl:volume>
      <dc:creator>港, 花子, 1981-</dc:creator>
      <dcndl:seriesTitle>海辺叢書</dcndl:seriesTitle>
      <dc:publisher>例示書房</dc:publisher>
      <dc:date xsi:type="dcterms:W3CDTF">2023</dc:date>
      <dcterms:issued>2023.5</dcterms:issued>
      <dcterms:language xsi:type="dcterms:ISO639-2">jpn</dcterms:language>
      <dc:identifier xsi:type="dcndl:ISBN">${jpIsbn.slice(0, 3)}-${jpIsbn.slice(3)}</dc:identifier>
      <dc:identifier xsi:type="dcndl:NDLBibID">000000001</dc:identifier>
      <dc:description>索引あり</dc:description>
      <dc:description>出版</dc:description>
    </item>
  </channel>
</rss>`;

const ciniiJsonFixture = {
  "@graph": [
    {
      "opensearch:totalResults": 2,
      items: [
        {
          "@id": "https://ci.nii.ac.jp/ncid/BD00000010",
          title: "远岸灯火 = Distant Lights : 海岸纪事",
          "dc:creator": "[著者] 林海音 ; 陈墨译",
          "dc:publisher": ["示例出版社", "总经销社 (总经销)"],
          "prism:publicationDate": "2022-08",
          "dcterms:isPartOf": [
            {
              "@id": "https://ci.nii.ac.jp/ncid/BB00000001",
              "dc:title": "海风文库, 012 / 王某主编",
            },
          ],
          "dcterms:hasPart": [{ "@id": `urn:isbn:${cnIsbn}` }],
        },
        {
          "@id": "https://ci.nii.ac.jp/ncid/BD00000099",
          title: "Unrelated Volume",
          "dc:creator": "Someone Else",
          "dcterms:hasPart": [{ "@id": `urn:isbn:${otherIsbn}` }],
        },
      ],
    },
  ],
};

const locModsCnFixture = `<?xml version="1.0" encoding="UTF-8"?>
<zs:searchRetrieveResponse xmlns:zs="http://www.loc.gov/zing/srw/">
  <zs:version>1.1</zs:version>
  <zs:numberOfRecords>1</zs:numberOfRecords>
  <zs:records>
    <zs:record>
      <zs:recordSchema>mods</zs:recordSchema>
      <zs:recordData>
        <mods xmlns="http://www.loc.gov/mods/v3" version="3.8">
          <titleInfo altRepGroup="01" script="Latn">
            <title>Yuan an deng huo</title>
            <subTitle>hai an ji shi</subTitle>
          </titleInfo>
          <titleInfo altRepGroup="01">
            <title>远岸灯火</title>
            <subTitle>海岸纪事</subTitle>
          </titleInfo>
          <name type="personal" altRepGroup="02" script="Latn">
            <namePart>Lin, Haiyin, 1975-</namePart>
            <role><roleTerm type="text">author</roleTerm></role>
          </name>
          <name type="personal" altRepGroup="02">
            <namePart>林海音, 1975-</namePart>
            <role><roleTerm type="text">author</roleTerm></role>
          </name>
          <name type="personal" altRepGroup="03">
            <namePart>陈墨,</namePart>
            <role><roleTerm type="text">translator</roleTerm></role>
          </name>
          <originInfo altRepGroup="04" script="Latn">
            <publisher>Shi li chu ban she</publisher>
            <dateIssued>[2022]</dateIssued>
          </originInfo>
          <originInfo altRepGroup="04">
            <publisher>示例出版社</publisher>
            <dateIssued>[2022]</dateIssued>
          </originInfo>
          <language><languageTerm type="code" authority="iso639-2b">chi</languageTerm></language>
          <abstract>一部关于海岸灯塔与归乡记忆的小说。</abstract>
          <relatedItem type="series">
            <titleInfo><title>海风文库</title><partNumber>第12册</partNumber></titleInfo>
          </relatedItem>
          <identifier type="isbn">${cnIsbn} (hardcover)</identifier>
          <recordInfo><recordIdentifier>2022000001</recordIdentifier></recordInfo>
        </mods>
      </zs:recordData>
    </zs:record>
  </zs:records>
</zs:searchRetrieveResponse>`;

const locModsEnFixture = `<?xml version="1.0" encoding="UTF-8"?>
<zs:searchRetrieveResponse xmlns:zs="http://www.loc.gov/zing/srw/">
  <zs:version>1.1</zs:version>
  <zs:numberOfRecords>1</zs:numberOfRecords>
  <zs:records>
    <zs:record>
      <zs:recordData>
        <mods xmlns="http://www.loc.gov/mods/v3" version="3.8">
          <titleInfo>
            <title>Systems in Practice</title>
            <subTitle>Reliable Storage Engines</subTitle>
          </titleInfo>
          <name type="personal">
            <namePart>Kleppmann, Mara, 1980-</namePart>
            <role><roleTerm type="text">author</roleTerm></role>
          </name>
          <name type="personal">
            <namePart>Ward, Ines,</namePart>
            <role><roleTerm type="code">edt</roleTerm></role>
          </name>
          <originInfo>
            <publisher>Harbor Technical Press</publisher>
            <dateIssued>c2021</dateIssued>
          </originInfo>
          <language><languageTerm type="code">eng</languageTerm></language>
          <abstract>An engineering treatise on distributed storage durability.</abstract>
          <identifier type="isbn">${enIsbn}</identifier>
          <identifier type="isbn">${otherIsbn} (ebook)</identifier>
          <recordInfo><recordIdentifier>2021999999</recordIdentifier></recordInfo>
        </mods>
      </zs:recordData>
    </zs:record>
  </zs:records>
</zs:searchRetrieveResponse>`;

describe("catalog provider parsers and routing", () => {
  it("routes providers automatically by ISBN prefix, language, and optional Google Books key", () => {
    expect(
      selectCatalogProviders({
        isbn: jpIsbn,
        matchEvidence: evidence,
      }),
    ).toEqual(["openbd", "ndl", "cinii", "apple-books", "openlibrary"]);
    expect(
      selectCatalogProviders({
        title: "静かな港",
        language: "ja",
        matchEvidence: evidence,
      }),
    ).toEqual(["ndl", "cinii", "apple-books", "openlibrary"]);
    expect(
      selectCatalogProviders({
        isbn: cnIsbn,
        matchEvidence: evidence,
      }),
    ).toEqual(["douban", "eslite", "openlibrary", "cinii", "loc", "ndl"]);
    expect(
      selectCatalogProviders({
        isbn: cnIsbn,
        title: "远岸灯火",
        matchEvidence: evidence,
      }),
    ).toEqual([
      "douban",
      "weread",
      "eslite",
      "openlibrary",
      "cinii",
      "loc",
      "ndl",
    ]);
    expect(
      selectCatalogProviders({
        isbn: twIsbn,
        matchEvidence: evidence,
      }),
    ).toEqual(["eslite", "douban", "openlibrary", "cinii", "loc", "ndl"]);
    expect(
      selectCatalogProviders({
        title: "鬼地方",
        language: "zh-Hant-TW",
        matchEvidence: evidence,
      }),
    ).toEqual([
      "eslite",
      "douban",
      "weread",
      "openlibrary",
      "cinii",
      "loc",
      "ndl",
    ]);
    expect(
      selectCatalogProviders({
        title: "远岸灯火",
        language: "zh-Hans-CN",
        matchEvidence: evidence,
      }),
    ).toEqual([
      "douban",
      "weread",
      "eslite",
      "openlibrary",
      "cinii",
      "loc",
      "ndl",
    ]);
    expect(
      selectCatalogProviders({
        isbn: cnIsbn,
        providers: ["weread", "douban"],
        matchEvidence: evidence,
      }),
    ).toEqual(["douban"]);
    expect(
      selectCatalogProviders(
        {
          isbn: enIsbn,
          matchEvidence: evidence,
        },
        { hasGoogleBooksKey: true },
      ),
    ).toEqual(["loc", "openlibrary", "apple-books", "cinii", "google-books"]);
  });

  it("parses openBD ONIX fields, roles, dates, and TextType 03 synopsis while ignoring TOC and bio", () => {
    const entries = parseOpenBd(openBdFixture);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      provider: "openbd",
      title: "静かな港",
      subtitle: "海辺の記録",
      contributors: [
        { name: "港花子", role: "aut" },
        { name: "森太郎", role: "trl" },
        { name: "川辺彩", role: "ill" },
      ],
      publisher: "例示書房",
      imprint: "例示文庫",
      date: "2023-05-12",
      printIsbns: [jpIsbn],
      series: "海辺叢書",
      position: "2",
      language: "ja",
      description: "灯台守の娘が故郷の港へ戻る物語。\n\n第二段落のあらすじ。",
    });
  });

  it("parses NDL OpenSearch DC-NDL fields and responsibility roles without treating catalog notes as synopsis", () => {
    const entries = parseNdlOpenSearch(ndlXmlFixture);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      provider: "ndl",
      title: "静かな港",
      subtitle: "海辺の記録",
      contributors: [
        { name: "港花子", role: "aut" },
        { name: "森太郎", role: "trl" },
      ],
      publisher: "例示書房",
      date: "2023-05",
      printIsbns: [jpIsbn],
      series: "海辺叢書",
      position: "2",
      language: "ja",
    });
    expect(entries[0].description).toBeUndefined();
  });

  it("parses CiNii Books JSON-LD responsibility roles, series numbers, and ISBNs", () => {
    const entries = parseCiniiJson(ciniiJsonFixture);
    expect(entries[0]).toMatchObject({
      provider: "cinii",
      title: "远岸灯火",
      subtitle: "海岸纪事",
      contributors: [
        { name: "林海音", role: "aut" },
        { name: "陈墨", role: "trl" },
      ],
      publisher: "示例出版社",
      date: "2022-08",
      printIsbns: [cnIsbn],
      series: "海风文库",
      position: "12",
    });
  });

  it("parses LoC SRU MODS preferring native CJK MARC-880 fields and normalizing Western personal names", () => {
    const cn = parseLocSruMods(locModsCnFixture);
    expect(cn[0]).toMatchObject({
      provider: "loc",
      title: "远岸灯火",
      subtitle: "海岸纪事",
      contributors: [
        { name: "林海音", role: "aut" },
        { name: "陈墨", role: "trl" },
      ],
      publisher: "示例出版社",
      date: "2022",
      printIsbns: [cnIsbn],
      series: "海风文库",
      position: "12",
      language: "zh",
      description: "一部关于海岸灯塔与归乡记忆的小说。",
    });
    const en = parseLocSruMods(locModsEnFixture);
    expect(en[0]).toMatchObject({
      provider: "loc",
      title: "Systems in Practice",
      subtitle: "Reliable Storage Engines",
      contributors: [
        { name: "Mara Kleppmann", role: "aut" },
        { name: "Ines Ward", role: "edt" },
      ],
      publisher: "Harbor Technical Press",
      date: "2021",
      printIsbns: [enIsbn],
      electronicIsbns: [otherIsbn],
      language: "en",
      description: "An engineering treatise on distributed storage durability.",
    });
  });

  it("parses Open Library edition + work synopsis and search results", () => {
    const books = parseOpenLibraryBooks(
      enIsbn,
      {
        [`ISBN:${enIsbn}`]: {
          key: "/books/OL1M",
          url: "https://openlibrary.org/books/OL1M/Systems_in_Practice",
          title: "Systems in Practice",
          subtitle: "Reliable Storage Engines",
          by_statement: "Mara Kleppmann ; edited by Ines Ward",
          authors: [{ name: "Mara Kleppmann" }],
          publishers: [{ name: "Harbor Technical Press" }],
          publish_date: "March 2021",
          identifiers: { isbn_13: [enIsbn] },
        },
      },
      {
        languages: [{ key: "/languages/eng" }],
        series: ["Harbor Engineering, Book 3"],
      },
      {
        description: {
          type: "/type/text",
          value: "Detailed work-level synopsis from Open Library.",
        },
      },
    );
    expect(books[0]).toMatchObject({
      provider: "openlibrary",
      title: "Systems in Practice",
      subtitle: "Reliable Storage Engines",
      contributors: [
        { name: "Mara Kleppmann", role: "aut" },
        { name: "Ines Ward", role: "edt" },
      ],
      publisher: "Harbor Technical Press",
      date: "2021-03",
      printIsbns: [enIsbn],
      series: "Harbor Engineering",
      position: "3",
      language: "en",
      description: "Detailed work-level synopsis from Open Library.",
    });

    const searched = parseOpenLibrarySearch({
      docs: [
        {
          key: "/works/OL2W",
          title: "鬼地方",
          author_name: ["陳思宏"],
          publisher: ["鏡文學"],
          first_publish_year: 2019,
          isbn: [twIsbn],
          language: ["chi"],
        },
      ],
    });
    expect(searched[0]).toMatchObject({
      provider: "openlibrary",
      title: "鬼地方",
      contributors: [{ name: "陳思宏", role: "aut" }],
      publisher: "鏡文學",
      date: "2019",
      printIsbns: [twIsbn],
      language: "zh",
    });
  });

  it("parses Google Books volumes and distinguishes eBook identifiers", () => {
    const entries = parseGoogleBooks({
      items: [
        {
          id: "vol1",
          volumeInfo: {
            title: "静かな港",
            authors: ["港花子"],
            publisher: "例示書房",
            publishedDate: "2023-05-12",
            description: "<p>電子版のあらすじ。</p>",
            industryIdentifiers: [{ type: "ISBN_13", identifier: jpEbookIsbn }],
            language: "ja",
            canonicalVolumeLink: "https://books.google.com/books?id=vol1",
          },
          saleInfo: { isEbook: true },
        },
      ],
    });
    expect(entries[0]).toMatchObject({
      provider: "google-books",
      title: "静かな港",
      electronicIsbns: [jpEbookIsbn],
      printIsbns: [],
      language: "ja",
      description: "電子版のあらすじ。",
    });
  });

  it("parses Douban subject HTML preferring expanded .all .intro and parses Rexxar search/book JSON", () => {
    const doubanCollapsedHtml = `<!DOCTYPE html>
<html lang="zh-cmn-Hans">
<head>
  <title>远岸灯火 (豆瓣)</title>
  <script type="application/ld+json">
  {
    "@context": "http://schema.org",
    "@type": "Book",
    "name": "远岸灯火",
    "author": [{"@type": "Person", "name": "[日] 林海音"}],
    "url": "https://book.douban.com/subject/12345678/",
    "isbn": "${cnIsbn}"
  }
  </script>
</head>
<body>
  <h1><span property="v:itemreviewed">远岸灯火</span></h1>
  <div id="mainpic"><img src="https://img9.doubanio.com/view/subject/l/public/s12345.jpg" /></div>
  <div id="info">
    <span>
      <span class="pl"> 作者</span>:
      <a>[日] 林海音</a>
    </span><br/>
    <span class="pl">出版社:</span>
      <a>示例出版社</a>
    <br>
    <span class="pl">出品方:</span> <a>示例文库</a><br/>
    <span class="pl">副标题:</span> 海岸纪事<br/>
    <span class="pl">原作名:</span> 遠い岸の灯火<br/>
    <span>
      <span class="pl"> 译者</span>:
      <a>陈墨</a> / <a>周宁</a>
    </span><br/>
    <span class="pl">出版年:</span> 2022-8<br/>
    <span class="pl">丛书:</span>&nbsp;<a>海风文库</a><br/>
    <span class="pl">ISBN:</span> ${cnIsbn}<br/>
  </div>
  <div id="link-report">
    <span class="short"><div class="intro"><p>截断版本...</p><p><a class="j a_show_full">(展开全部)</a></p></div></span>
    <span class="all hidden"><div class="intro"><p>第一段完整出版简介。</p><p>第二段完整内容。</p></div></span>
  </div>
</body>
</html>`;

    const htmlEntries = parseDoubanHtml(
      doubanCollapsedHtml,
      "https://book.douban.com/subject/12345678/",
    );
    expect(htmlEntries).toHaveLength(1);
    expect(htmlEntries[0]).toMatchObject({
      provider: "douban",
      recordId: "douban:12345678",
      recordUrl: "https://book.douban.com/subject/12345678/",
      title: "远岸灯火",
      subtitle: "海岸纪事",
      originalTitle: "遠い岸の灯火",
      contributors: [
        { name: "林海音", role: "aut" },
        { name: "陈墨", role: "trl" },
        { name: "周宁", role: "trl" },
      ],
      publisher: "示例出版社",
      imprint: "示例文库",
      date: "2022-08",
      printIsbns: [cnIsbn],
      series: "海风文库",
      language: "zh",
      description: "第一段完整出版简介。\n\n第二段完整内容。",
      coverUrl: "https://img9.doubanio.com/view/subject/l/public/s12345.jpg",
    });

    const hits = parseDoubanRexxarSearch({
      subjects: {
        items: [
          {
            target: {
              id: "12345678",
              title: "远岸灯火",
              card_subtitle: "[日] 林海音 / 2022 / 示例出版社",
            },
          },
        ],
      },
    });
    expect(hits).toEqual([
      {
        id: "12345678",
        title: "远岸灯火",
        cardSubtitle: "[日] 林海音 / 2022 / 示例出版社",
        url: "https://book.douban.com/subject/12345678/",
      },
    ]);

    const rexxarBook = parseDoubanRexxarBook({
      id: "12345678",
      title: "远岸灯火",
      book_subtitle: "海岸纪事",
      author: ["[日] 林海音"],
      translator: ["陈墨"],
      press: ["示例出版社"],
      pubdate: ["2022-8"],
      book_series: { title: "海风文库" },
      cover_url: "https://img9.doubanio.com/view/subject/l/public/s12345.jpg",
      intro: "第一段简介。\n第二段简介。",
    });
    expect(rexxarBook).toMatchObject({
      provider: "douban",
      recordId: "douban:12345678",
      title: "远岸灯火",
      subtitle: "海岸纪事",
      contributors: [
        { name: "林海音", role: "aut" },
        { name: "陈墨", role: "trl" },
      ],
      publisher: "示例出版社",
      date: "2022-08",
      series: "海风文库",
      description: "第一段简介。\n第二段简介。",
    });
  });

  it("parses WeRead search JSON and bookDetail __INITIAL_STATE__ HTML with ISBN and publishTime", () => {
    const searchHits = parseWeReadSearch({
      books: [
        {
          bookInfo: {
            bookId: "3300099999",
            deepLink:
              "https://weread.qq.com/book-detail?type=1&v=abc12345def67890",
            readerLink: "https://weread.qq.com/web/reader/abc12345def67890",
            title: "远岸灯火",
            author: "[日]林海音",
            translator: "陈墨",
            publisher: "示例出版社",
            cover: "https://cdn.weread.qq.com/weread/cover/s_3300099999.jpg",
            intro: "微信读书官方出版简介。",
          },
        },
      ],
    });
    expect(searchHits).toHaveLength(1);
    expect(searchHits[0].detailHash).toBe("abc12345def67890");
    expect(searchHits[0].entry).toMatchObject({
      provider: "weread",
      recordId: "weread:3300099999",
      recordUrl: "https://weread.qq.com/web/bookDetail/abc12345def67890",
      title: "远岸灯火",
      contributors: [
        { name: "林海音", role: "aut" },
        { name: "陈墨", role: "trl" },
      ],
      publisher: "示例出版社",
      description: "微信读书官方出版简介。",
    });

    const stateJson = JSON.stringify({
      platform: "desktop",
      reader: {
        bookInfo: {
          bookId: "3300099999",
          title: "远岸灯火",
          author: "[日]林海音",
          translator: "陈墨",
          publisher: "示例出版社",
          publishTime: "2022-08-01 00:00:00",
          isbn: cnIsbn,
          language: "zh",
          cover: "https://cdn.weread.qq.com/weread/cover/t6_3300099999.jpg",
          intro: "包含括号 {测试} 的完整出版简介。",
        },
      },
    });
    const detailHtml = `<!DOCTYPE html><html><body><script>window.__INITIAL_STATE__=${stateJson};</script></body></html>`;
    const detailEntry = parseWeReadDetailHtml(
      detailHtml,
      "https://weread.qq.com/web/bookDetail/abc12345def67890",
    );
    expect(detailEntry).toMatchObject({
      provider: "weread",
      recordId: "weread:3300099999",
      title: "远岸灯火",
      publisher: "示例出版社",
      date: "2022-08-01",
      printIsbns: [cnIsbn],
      language: "zh",
      description: "包含括号 {测试} 的完整出版简介。",
    });

    const epochHtml = `<html><script>window.__INITIAL_STATE__=${JSON.stringify({
      reader: {
        bookInfo: {
          bookId: "3300099998",
          title: "无日期样本",
          publishTime: "1970-01-01 00:00:00",
          intro: "样本简介。",
        },
      },
    })};</script></html>`;
    const epochEntry = parseWeReadDetailHtml(
      epochHtml,
      "https://weread.qq.com/web/bookDetail/epoch12345678",
    );
    expect(epochEntry?.date).toBeUndefined();
  });

  it("parses Eslite v2 search hits and v1 product JSON with roles, high-res cover, and clean verbatim synopsis", () => {
    const searchHits = parseEsliteSearch({
      hits: {
        start: 0,
        found: "2",
        hit: [
          {
            id: "1001236652682063593002",
            fields: {
              name: "遠岸燈火",
              sub_title: "海岸紀事",
              original_name: "Distant Lights",
              author: ["林海音"],
              translator: "陳墨",
              editor: "海風編輯部/ 編",
              illustrator: "川邊彩",
              manufacturer: ["大家出版"],
              manufacturer_date: "09/05/2021 00:00:00",
              isbn: twIsbn,
              ean: twIsbn,
              eslite_sn: "2682063593002",
              is_ebook: false,
              url: "https://www.eslite.com/product/1001236652682063593002",
              product_photo_url:
                "/upload/product/o/2682063593002/20210902095750915609.jpg",
              description: "搜尋預覽簡介...",
            },
          },
        ],
      },
    });
    expect(searchHits).toHaveLength(1);
    expect(searchHits[0].esliteSn).toBe("2682063593002");
    expect(searchHits[0].isEbook).toBe(false);
    expect(searchHits[0].entry).toMatchObject({
      provider: "eslite",
      recordId: "eslite:2682063593002",
      recordUrl: "https://www.eslite.com/product/1001236652682063593002",
      title: "遠岸燈火",
      subtitle: "海岸紀事",
      originalTitle: "Distant Lights",
      contributors: [
        { name: "林海音", role: "aut" },
        { name: "陳墨", role: "trl" },
        { name: "海風編輯部", role: "edt" },
        { name: "川邊彩", role: "ill" },
      ],
      publisher: "大家出版",
      date: "2021-09-05",
      printIsbns: [twIsbn],
      coverUrl:
        "https://s.eslite.com/upload/product/o/2682063593002/20210902095750915609.jpg",
    });

    const product = parseEsliteProduct({
      id: 8088818,
      name: "遠岸燈火",
      sub_title: "海岸紀事",
      original_name: "Distant Lights",
      author: "法蘭克．赫伯特",
      translator: "蘇益群",
      compiler: "海風編輯部/ 編",
      painter: "川邊彩",
      supplier: "大家出版",
      manufacturer_date: "2021-09-05T00:00:00.000+08:00",
      isbn13: twIsbn,
      ean: "8667106527217",
      eslite_sn: "2682063593002",
      product_guid: "1001236652682063593002",
      is_book: true,
      is_ebook: false,
      product_specifications: [
        { name: "1:中文/繁體", tag_name: "語言", tag: "language" },
      ],
      photos: [
        {
          position: 2,
          is_active: true,
          original_path: "https://s.eslite.com/upload/product/o/back.jpg",
        },
        {
          position: 1,
          is_active: true,
          large_path:
            "https://s2.eslite.com/unsafe/fit-in/x900/s.eslite.com/upload/product/o/front.jpg",
          original_path: "https://s.eslite.com/upload/product/o/front.jpg",
        },
      ],
      descriptions: [
        {
          product_description_type_id: 7,
          name: "產品目錄",
          description: "<p>第一章 啟程</p>",
        },
        {
          product_description_type_id: 2,
          name: "內容簡介",
          description:
            '<div>第一段官方出版簡介。<br /><br />第二段官方出版簡介。</div><p><b>【迷誠品編輯推薦】<br />精選書單</b><a href="https://meet.eslite.com/tw/tc/article/1">點此閱讀</a></p><div><iframe src="https://youtube.com/embed/abc"></iframe></div>',
        },
        {
          product_description_type_id: 6,
          name: "作者介紹",
          description: "<p>作者生平。</p>",
        },
      ],
    });
    expect(product).toMatchObject({
      provider: "eslite",
      recordId: "eslite:2682063593002",
      recordUrl: "https://www.eslite.com/product/1001236652682063593002",
      title: "遠岸燈火",
      subtitle: "海岸紀事",
      originalTitle: "Distant Lights",
      contributors: [
        { name: "法蘭克．赫伯特", role: "aut" },
        { name: "蘇益群", role: "trl" },
        { name: "海風編輯部", role: "edt" },
        { name: "川邊彩", role: "ill" },
      ],
      publisher: "大家出版",
      date: "2021-09-05",
      printIsbns: [twIsbn],
      electronicIsbns: [],
      language: "zh-Hant",
      description: "第一段官方出版簡介。\n\n第二段官方出版簡介。",
      coverUrl: "https://s.eslite.com/upload/product/o/front.jpg",
    });

    const wrappedDivProduct = parseEsliteProduct({
      name: "百年孤寂",
      author: "賈西亞．馬奎斯",
      supplier: "皇冠文化",
      manufacturer_date: "2018-01-29T00:00:00.000+08:00",
      isbn13: twIsbn,
      eslite_sn: "2681546275008",
      product_guid: "1001110932681546275008",
      is_ebook: false,
      descriptions: [
        {
          product_description_type_id: 2,
          name: "內容簡介",
          description:
            '<div><p>諾貝爾文學獎大師馬奎斯代表作。<br /><br />第二段官方出版簡介。</p><p><br /></p><p><b>【迷誠品編輯推薦】</b><a href="https://meet.eslite.com/tw/tc/videos/1">點此閱讀</a></p><p><b>EP475｜導讀播客</b></p><p><iframe src="https://open.spotify.com/embed/episode/1"></iframe></p><p><strong>【走進閱讀世界｜迷誠品:專文推薦】</strong></p></div><div><a href="https://meet.eslite.com/tw/tc/article/2">專文連結</a></div>',
        },
      ],
    });
    expect(wrappedDivProduct?.description).toBe(
      "諾貝爾文學獎大師馬奎斯代表作。\n\n第二段官方出版簡介。",
    );

    const twEbookIsbn = isbn("978986000002");
    const ebookSplitHits = parseEsliteSearch({
      hits: {
        hit: [
          {
            id: "ebook-split",
            fields: {
              name: "遠岸燈火 (電子書)",
              author: ["林海音"],
              manufacturer: ["大家出版"],
              isbn: twIsbn,
              ean: twEbookIsbn,
              eslite_sn: "2682768667008",
              is_ebook: true,
              url: "https://www.eslite.com/product/ebook-split",
            },
          },
        ],
      },
    });
    expect(ebookSplitHits[0]?.entry.printIsbns).toEqual([twIsbn]);
    expect(ebookSplitHits[0]?.entry.electronicIsbns).toEqual([twEbookIsbn]);

    const ebookSplitProduct = parseEsliteProduct({
      name: "遠岸燈火 (電子書)",
      author: "林海音",
      supplier: "大家出版",
      isbn13: twIsbn,
      ean: twEbookIsbn,
      eslite_sn: "2682768667008",
      is_ebook: true,
    });
    expect(ebookSplitProduct?.printIsbns).toEqual([twIsbn]);
    expect(ebookSplitProduct?.electronicIsbns).toEqual([twEbookIsbn]);

    const ebookOnlyProduct = parseEsliteProduct({
      name: "無獨立EAN電子書",
      author: "林海音",
      supplier: "大家出版",
      isbn13: twEbookIsbn,
      ean: "",
      eslite_sn: "2682687908008",
      is_ebook: true,
    });
    expect(ebookOnlyProduct?.printIsbns).toEqual([]);
    expect(ebookOnlyProduct?.electronicIsbns).toEqual([twEbookIsbn]);
  });

  it("parses Apple Books iTunes Search/Lookup JSON, selects regional storefront, and upgrades cover URLs", () => {
    expect(
      selectAppleBooksCountry({
        title: "ノルウェイの森",
        matchEvidence: evidence,
      }),
    ).toBe("jp");
    expect(
      selectAppleBooksCountry({ isbn: jpIsbn, matchEvidence: evidence }),
    ).toBe("jp");
    expect(
      selectAppleBooksCountry({
        title: "Dune",
        language: "en-GB",
        matchEvidence: evidence,
      }),
    ).toBe("gb");
    expect(
      selectAppleBooksCountry({ title: "Dune", matchEvidence: evidence }),
    ).toBe("us");

    expect(
      upgradeAppleBooksCoverUrl(
        "https://is1-ssl.mzstatic.com/image/thumb/Publication122/v4/85/70/2f/cover.jpg/100x100bb.jpg",
      ),
    ).toBe(
      "https://is1-ssl.mzstatic.com/image/thumb/Publication122/v4/85/70/2f/cover.jpg/1200x1200bb.jpg",
    );

    const usEntries = parseAppleBooks(
      {
        resultCount: 2,
        results: [
          {
            kind: "ebook",
            trackId: 597944491,
            trackName: "Systems in Practice",
            artistName: "Mara Kleppmann & Chris Riccomini",
            releaseDate: "2021-03-15T07:00:00Z",
            trackViewUrl:
              "https://books.apple.com/us/book/systems-in-practice/id597944491?uo=4",
            artworkUrl100:
              "https://is1-ssl.mzstatic.com/image/thumb/Publication122/v4/cover.jpg/100x100bb.jpg",
            description:
              "<b>An engineering treatise.</b><br /><br />Explores <i>durable</i> storage.",
          },
          {
            kind: "audiobook",
            trackId: 999999,
            trackName: "Ignored Audio Edition",
            artistName: "Mara Kleppmann",
          },
        ],
      },
      { country: "us", lookupIsbn: enIsbn },
    );
    expect(usEntries).toHaveLength(1);
    expect(usEntries[0]).toMatchObject({
      provider: "apple-books",
      recordId: "apple-books:597944491",
      recordUrl:
        "https://books.apple.com/us/book/systems-in-practice/id597944491?uo=4",
      title: "Systems in Practice",
      contributors: [
        { name: "Mara Kleppmann", role: "aut" },
        { name: "Chris Riccomini", role: "aut" },
      ],
      date: "2021-03-15",
      printIsbns: [enIsbn],
      language: "en",
      description: "An engineering treatise.\n\nExplores durable storage.",
      coverUrl:
        "https://is1-ssl.mzstatic.com/image/thumb/Publication122/v4/cover.jpg/1200x1200bb.jpg",
    });

    const jpEntries = parseAppleBooks(
      {
        resultCount: 1,
        results: [
          {
            kind: "ebook",
            trackId: 1444616580,
            trackName: "静かな港",
            artistName: "港花子",
            releaseDate: "2023-05-12T13:02:55Z",
            trackViewUrl: "https://books.apple.com/jp/book/id1444616580?uo=4",
            artworkUrl60:
              "https://is1-ssl.mzstatic.com/image/thumb/Publication118/v4/jp.jpg/60x60bb.jpg",
            description: "灯台守の娘が故郷へ戻る物語。",
          },
        ],
      },
      { country: "jp" },
    );
    expect(jpEntries[0]).toMatchObject({
      provider: "apple-books",
      recordId: "apple-books:1444616580",
      title: "静かな港",
      contributors: [{ name: "港花子", role: "aut" }],
      date: "2023-05-12",
      language: "ja",
      description: "灯台守の娘が故郷へ戻る物語。",
      coverUrl:
        "https://is1-ssl.mzstatic.com/image/thumb/Publication118/v4/jp.jpg/1200x1200bb.jpg",
    });
  });
});

describe("catalog collection, locks, security and CLI", () => {
  it("merges matched records by provider priority, records conflicts, and redacts Google Books API keys", async () => {
    vi.stubEnv("GOOGLE_BOOKS_API_KEY", "secret-test-api-key");
    const seenUrls: string[] = [];
    const fetcher: NovelFetcher = async ({ url }) => {
      seenUrls.push(url);
      if (url.startsWith("https://ci.nii.ac.jp/"))
        return response(ciniiJsonFixture);
      if (url.startsWith("https://lx2.loc.gov/"))
        return response(locModsCnFixture);
      if (url.startsWith("https://www.googleapis.com/"))
        return response({
          items: [
            {
              id: "cn1",
              volumeInfo: {
                title: "远岸灯火",
                authors: ["林海音"],
                publisher: "另一出版社",
                publishedDate: "2022-08-15",
                industryIdentifiers: [{ type: "ISBN_13", identifier: cnIsbn }],
                language: "zh-CN",
              },
            },
          ],
        });
      return response({});
    };

    const lock = await collectCatalog(
      {
        isbn: cnIsbn,
        providers: ["cinii", "loc", "google-books"],
        matchEvidence: evidence,
      },
      {
        online: true,
        fetcher,
        now: () => new Date("2026-11-14T00:00:00Z"),
      },
    );

    expect(seenUrls.some((u) => u.includes("key=secret-test-api-key"))).toBe(
      true,
    );
    expect(JSON.stringify(lock)).not.toContain("secret-test-api-key");
    expect(lock.metadata).toMatchObject({
      title: "远岸灯火",
      subtitle: "海岸纪事",
      contributors: [
        { name: "林海音", role: "aut" },
        { name: "陈墨", role: "trl" },
      ],
      publisher: "示例出版社",
      date: "2022-08-15",
      printIsbn: cnIsbn,
      series: "海风文库",
      position: "12",
      language: "zh",
      description: "一部关于海岸灯塔与归乡记忆的小说。",
      provenance: {
        title: "cinii",
        publisher: "cinii",
        description: "loc",
        date: "google-books",
      },
    });
    expect(
      lock.diagnostics.some(
        (d) => d.code === "CATALOG_CONFLICT" && d.field === "publisher",
      ),
    ).toBe(true);
    expect(readCatalogLock(JSON.stringify(lock))).toEqual(lock);
  });

  it("leaves printIsbn unset with CATALOG_ISBN_AMBIGUOUS when title search matches multiple editions", async () => {
    const firstIsbn = isbn("978700000021");
    const secondIsbn = isbn("978700000022");
    const fetcher: NovelFetcher = async () =>
      response({
        "@graph": [
          {
            "opensearch:totalResults": 2,
            items: [
              {
                "@id": "https://ci.nii.ac.jp/ncid/BD1",
                title: "远岸灯火",
                "dc:creator": "林海音著",
                "dc:publisher": ["初版社"],
                "dc:date": "2018",
                "dcterms:hasPart": [{ "@id": `urn:isbn:${firstIsbn}` }],
              },
              {
                "@id": "https://ci.nii.ac.jp/ncid/BD2",
                title: "远岸灯火",
                "dc:creator": "林海音著",
                "dc:publisher": ["再版社"],
                "dc:date": "2023",
                "dcterms:hasPart": [{ "@id": `urn:isbn:${secondIsbn}` }],
              },
            ],
          },
        ],
      });
    const lock = await collectCatalog(
      {
        title: "远岸灯火",
        author: "林海音",
        providers: ["cinii"],
        matchEvidence: evidence,
      },
      { online: true, fetcher },
    );
    expect(lock.records).toHaveLength(2);
    expect(lock.metadata.printIsbn).toBeUndefined();
    expect(
      lock.diagnostics.some((d) => d.code === "CATALOG_ISBN_AMBIGUOUS"),
    ).toBe(true);
  });

  it("continues when one provider fails and fails only when all providers fail or CI disables network", async () => {
    vi.stubEnv("CI", "true");
    await expect(
      collectCatalog(
        { isbn: jpIsbn, matchEvidence: evidence },
        { online: true },
      ),
    ).rejects.toMatchObject({ code: "CI_NETWORK_DISABLED" });

    const partialFetcher: NovelFetcher = async ({ url }) => {
      if (url.startsWith("https://api.openbd.jp/"))
        return response("unavailable", "text/plain", 503);
      return response(ndlXmlFixture);
    };
    const lock = await collectCatalog(
      {
        isbn: jpIsbn,
        providers: ["openbd", "ndl"],
        matchEvidence: evidence,
      },
      { online: true, fetcher: partialFetcher },
    );
    expect(lock.metadata.title).toBe("静かな港");
    expect(
      lock.diagnostics.some(
        (d) => d.code === "CATALOG_PROVIDER_FAILED" && d.provider === "openbd",
      ),
    ).toBe(true);

    await expect(
      collectCatalog(
        { isbn: jpIsbn, providers: ["openbd"], matchEvidence: evidence },
        {
          online: true,
          fetcher: async () => response("unavailable", "text/plain", 503),
        },
      ),
    ).rejects.toMatchObject({ code: "CATALOG_UNAVAILABLE" });
  });

  it("writes an immutable catalog lock, replays offline, detects tampering, and runs through CLI", async () => {
    const root = await workspace();
    const queryFile = path.join(root, "query.json");
    const lockFile = path.join(root, "catalog.lock.json");
    await fs.writeFile(
      queryFile,
      JSON.stringify({
        isbn: jpIsbn,
        providers: ["openbd"],
        matchEvidence: evidence,
      }),
    );
    const fetcher: NovelFetcher = async () => response(openBdFixture);
    const online = await resolveCatalog(queryFile, {
      output: lockFile,
      online: true,
      fetcher,
    });
    expect(online).toMatchObject({
      status: "pass",
      operation: "catalog-metadata",
      mode: "online",
    });
    await expect(
      resolveCatalog(queryFile, { output: lockFile, online: true, fetcher }),
    ).rejects.toMatchObject({ code: "OUTPUT_EXISTS" });

    const cli = await run(
      process.execPath,
      [
        path.join(repoRoot, "bin/quillbind.ts"),
        "metadata",
        "catalog",
        queryFile,
        "--output",
        lockFile,
        "--json",
      ],
      { cwd: root },
    );
    expect(JSON.parse(cli.stdout)).toMatchObject({
      status: "pass",
      operation: "catalog-metadata",
      mode: "offline",
      metadata: { title: "静かな港", printIsbn: jpIsbn },
    });

    const tampered = JSON.parse(await fs.readFile(lockFile, "utf8"));
    tampered.metadata.publisher = "Tampered";
    expect(() => readCatalogLock(JSON.stringify(tampered))).toThrow();

    await fs.writeFile(
      queryFile,
      JSON.stringify({
        isbn: jpEbookIsbn,
        providers: ["openbd"],
        matchEvidence: evidence,
      }),
    );
    await expect(
      resolveCatalog(queryFile, { output: lockFile }),
    ).rejects.toMatchObject({ code: "CATALOG_LOCK_STALE" });
  });

  it("enforces query validation, SSRF allowlists, XXE rejection, and offline/size guards", async () => {
    for (const bad of [
      "http://api.openbd.jp/v1/get?isbn=9784000000018",
      "https://user:pass@api.openbd.jp/v1/get",
      "https://api.openbd.jp:8443/v1/get",
      "https://evil.example.com/v1/get",
    ])
      expect(() => catalogAddress("openbd", bad)).toThrow();

    await expect(
      collectCatalog({ matchEvidence: evidence }, { online: true }),
    ).rejects.toMatchObject({ code: "CATALOG_QUERY" });
    await expect(
      collectCatalog({ isbn: jpIsbn, matchEvidence: evidence }),
    ).rejects.toMatchObject({ code: "CATALOG_OFFLINE" });
    await expect(
      collectCatalog(
        { title: "静かな港", providers: ["openbd"], matchEvidence: evidence },
        { online: true, fetcher: async () => response([]) },
      ),
    ).rejects.toMatchObject({ code: "CATALOG_PROVIDERS_EMPTY" });

    await expect(
      collectCatalog(
        { isbn: jpIsbn, providers: ["openbd"], matchEvidence: evidence },
        {
          online: true,
          fetcher: async () => ({
            status: 302,
            headers: { location: "https://127.0.0.1/internal" },
            bytes: Buffer.alloc(0),
          }),
        },
      ),
    ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });

    expect(() =>
      parseNdlOpenSearch(
        `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><channel></channel></rss>`,
      ),
    ).toThrow();

    const empty = await collectCatalog(
      { isbn: jpIsbn, providers: ["openbd"], matchEvidence: evidence },
      { online: true, fetcher: async () => response([null]) },
    );
    expect(empty.records).toEqual([]);
    expect(empty.diagnostics.map((d) => d.code)).toContain("CATALOG_NO_MATCH");
  });

  it("collects Chinese metadata from Douban ISBN redirect and falls back to WeRead when Douban triggers anti-bot redirect", async () => {
    expect(() =>
      catalogAddress("douban", "https://evil.example.com/subject/1/"),
    ).toThrow();
    expect(() =>
      catalogAddress("weread", "https://evil.example.com/web/search/global"),
    ).toThrow();

    const doubanSubjectHtml = `<!DOCTYPE html><html><head><script type="application/ld+json">
      {"@type":"Book","name":"远岸灯火","author":[{"@type":"Person","name":"林海音"}],"isbn":"${cnIsbn}","url":"https://book.douban.com/subject/99887766/"}
    </script></head><body>
      <div id="info"><span class="pl">出版社:</span> 示例出版社<br/><span class="pl">出版年:</span> 2022-8<br/><span class="pl">ISBN:</span> ${cnIsbn}</div>
      <div id="link-report"><div class="intro"><p>豆瓣官方出版简介。</p></div></div>
    </body></html>`;

    const doubanLock = await collectCatalog(
      {
        isbn: cnIsbn,
        providers: ["douban"],
        matchEvidence: evidence,
      },
      {
        online: true,
        fetcher: async ({ url }) => {
          if (url === `https://book.douban.com/isbn/${cnIsbn}/`) {
            return {
              status: 302,
              headers: {
                location: "https://book.douban.com/subject/99887766/",
              },
              bytes: Buffer.alloc(0),
            };
          }
          return response(doubanSubjectHtml, "text/html; charset=utf-8");
        },
      },
    );
    expect(doubanLock.metadata).toMatchObject({
      title: "远岸灯火",
      publisher: "示例出版社",
      date: "2022-08",
      printIsbn: cnIsbn,
      description: "豆瓣官方出版简介。",
      provenance: {
        title: "douban",
        description: "douban",
      },
    });
    expect(readCatalogLock(JSON.stringify(doubanLock))).toEqual(doubanLock);

    const rexxarTitleLock = await collectCatalog(
      {
        title: "远岸灯火",
        author: "林海音",
        providers: ["douban"],
        matchEvidence: evidence,
      },
      {
        online: true,
        fetcher: async ({ url }) => {
          if (url.startsWith("https://m.douban.com/rexxar/api/v2/search")) {
            return response({
              subjects: {
                items: [{ target: { id: "99887766", title: "远岸灯火" } }],
              },
            });
          }
          if (url === "https://book.douban.com/subject/99887766/") {
            return response("not found", "text/plain", 404);
          }
          return response({
            id: "99887766",
            title: "远岸灯火",
            author: ["林海音"],
            press: ["示例出版社"],
            pubdate: ["2022-8"],
            intro: "豆瓣 Rexxar 完整简介。",
          });
        },
      },
    );
    expect(rexxarTitleLock.metadata).toMatchObject({
      title: "远岸灯火",
      publisher: "示例出版社",
      date: "2022-08",
      description: "豆瓣 Rexxar 完整简介。",
      provenance: { description: "douban" },
    });

    const wereadFallback = await collectCatalog(
      {
        isbn: cnIsbn,
        title: "远岸灯火",
        providers: ["douban", "weread"],
        matchEvidence: evidence,
      },
      {
        online: true,
        fetcher: async ({ url }) => {
          if (url.startsWith("https://book.douban.com/")) {
            return {
              status: 302,
              headers: { location: "https://sec.douban.com/a?r=challenge" },
              bytes: Buffer.alloc(0),
            };
          }
          if (url.startsWith("https://weread.qq.com/web/search/global")) {
            return response({
              books: [
                {
                  bookInfo: {
                    bookId: "3300099999",
                    deepLink:
                      "https://weread.qq.com/book-detail?type=1&v=abc12345def67890",
                    title: "远岸灯火",
                    author: "林海音",
                    publisher: "示例出版社",
                    intro: "微信读书搜索简介。",
                  },
                },
              ],
            });
          }
          const detailState = JSON.stringify({
            reader: {
              bookInfo: {
                bookId: "3300099999",
                title: "远岸灯火",
                author: "林海音",
                publisher: "示例出版社",
                publishTime: "2022-08-01 00:00:00",
                isbn: cnIsbn,
                intro: "微信读书完整出版简介。",
              },
            },
          });
          return response(
            `<html><script>window.__INITIAL_STATE__=${detailState};</script></html>`,
            "text/html; charset=utf-8",
          );
        },
      },
    );
    expect(
      wereadFallback.diagnostics.some(
        (d) =>
          d.code === "CATALOG_PROVIDER_FAILED" &&
          d.provider === "douban" &&
          d.message.includes("anti-bot"),
      ),
    ).toBe(true);
    expect(wereadFallback.metadata).toMatchObject({
      title: "远岸灯火",
      printIsbn: cnIsbn,
      date: "2022-08-01",
      description: "微信读书完整出版简介。",
      provenance: { description: "weread" },
    });
  });

  it("collects Taiwan/HK metadata from Eslite and global/JP ebooks from Apple Books with SSRF allowlists", async () => {
    expect(() =>
      catalogAddress("eslite", "https://evil.example.com/api/v2/search"),
    ).toThrow();
    expect(() =>
      catalogAddress("apple-books", "https://evil.example.com/search"),
    ).toThrow();

    const esliteUrls: string[] = [];
    const esliteLock = await collectCatalog(
      {
        isbn: twIsbn,
        providers: ["eslite"],
        matchEvidence: evidence,
      },
      {
        online: true,
        fetcher: async ({ url }) => {
          esliteUrls.push(url);
          if (url.startsWith("https://athena.eslite.com/api/v2/search")) {
            return response({
              hits: {
                start: 0,
                found: "2",
                hit: [
                  {
                    id: "ebook-hit",
                    fields: {
                      name: "遠岸燈火 (電子書)",
                      isbn: twIsbn,
                      eslite_sn: "2682063599999",
                      is_ebook: true,
                      author: ["林海音"],
                      manufacturer: ["大家出版"],
                      url: "https://www.eslite.com/product/ebook-hit",
                    },
                  },
                  {
                    id: "print-hit",
                    fields: {
                      name: "遠岸燈火",
                      isbn: twIsbn,
                      eslite_sn: "2682063593002",
                      is_ebook: false,
                      author: ["林海音"],
                      translator: "陳墨",
                      manufacturer: ["大家出版"],
                      url: "https://www.eslite.com/product/print-hit",
                    },
                  },
                ],
              },
            });
          }
          if (
            url === "https://athena.eslite.com/api/v1/products/2682063593002"
          ) {
            return response({
              name: "遠岸燈火",
              author: "林海音",
              translator: "陳墨",
              supplier: "大家出版",
              manufacturer_date: "2021-09-05T00:00:00.000+08:00",
              isbn13: twIsbn,
              eslite_sn: "2682063593002",
              product_guid: "print-hit",
              is_ebook: false,
              product_specifications: [
                { name: "1:中文/繁體", tag_name: "語言", tag: "language" },
              ],
              photos: [
                {
                  position: 1,
                  is_active: true,
                  original_path: "https://s.eslite.com/upload/product/o/tw.jpg",
                },
              ],
              descriptions: [
                {
                  product_description_type_id: 2,
                  name: "內容簡介",
                  description: "<p>誠品完整繁體出版簡介。</p>",
                },
              ],
            });
          }
          return response({}, "application/json", 404);
        },
      },
    );
    expect(esliteUrls).toContain(
      "https://athena.eslite.com/api/v1/products/2682063593002",
    );
    expect(esliteLock.metadata).toMatchObject({
      title: "遠岸燈火",
      contributors: [
        { name: "林海音", role: "aut" },
        { name: "陳墨", role: "trl" },
      ],
      publisher: "大家出版",
      date: "2021-09-05",
      printIsbn: twIsbn,
      language: "zh-Hant",
      description: "誠品完整繁體出版簡介。",
      coverUrl: "https://s.eslite.com/upload/product/o/tw.jpg",
      provenance: { title: "eslite", description: "eslite" },
    });
    expect(readCatalogLock(JSON.stringify(esliteLock))).toEqual(esliteLock);

    const twEbookIsbn = isbn("978986000002");
    const esliteCoResolved = await collectCatalog(
      {
        title: "遠岸燈火",
        providers: ["eslite"],
        matchEvidence: evidence,
      },
      {
        online: true,
        fetcher: async ({ url }) => {
          if (url.startsWith("https://athena.eslite.com/api/v2/search")) {
            return response({
              hits: {
                hit: [
                  {
                    id: "print-hit",
                    fields: {
                      name: "遠岸燈火",
                      isbn: twIsbn,
                      ean: twIsbn,
                      eslite_sn: "2682063593002",
                      is_ebook: false,
                      author: ["林海音"],
                      manufacturer: ["大家出版"],
                      url: "https://www.eslite.com/product/print-hit",
                    },
                  },
                  {
                    id: "ebook-hit",
                    fields: {
                      name: "遠岸燈火 (電子書)",
                      isbn: twIsbn,
                      ean: twEbookIsbn,
                      eslite_sn: "2682768667008",
                      is_ebook: true,
                      author: ["林海音"],
                      manufacturer: ["大家出版"],
                      url: "https://www.eslite.com/product/ebook-hit",
                    },
                  },
                ],
              },
            });
          }
          if (
            url === "https://athena.eslite.com/api/v1/products/2682063593002"
          ) {
            return response({
              name: "遠岸燈火",
              author: "林海音",
              supplier: "大家出版",
              isbn13: twIsbn,
              ean: twIsbn,
              eslite_sn: "2682063593002",
              is_ebook: false,
            });
          }
          return response({
            name: "遠岸燈火 (電子書)",
            author: "林海音",
            supplier: "大家出版",
            isbn13: twIsbn,
            ean: twEbookIsbn,
            eslite_sn: "2682768667008",
            is_ebook: true,
          });
        },
      },
    );
    expect(esliteCoResolved.metadata.printIsbn).toBe(twIsbn);
    expect(esliteCoResolved.metadata.electronicIsbn).toBe(twEbookIsbn);
    expect(
      esliteCoResolved.diagnostics.some(
        (d) => d.code === "CATALOG_ISBN_AMBIGUOUS",
      ),
    ).toBe(false);

    const appleEnLock = await collectCatalog(
      {
        title: "Dune",
        author: "Frank Herbert",
        language: "en",
        providers: ["apple-books"],
        matchEvidence: evidence,
      },
      {
        online: true,
        fetcher: async () =>
          response({
            resultCount: 2,
            results: [
              {
                kind: "ebook",
                trackId: 597944491,
                trackName: "Dune",
                artistName: "Frank Herbert",
                releaseDate: "1975-09-01T07:00:00Z",
                trackViewUrl:
                  "https://books.apple.com/us/book/dune/id597944491",
                artworkUrl100:
                  "https://is1-ssl.mzstatic.com/image/thumb/dune.jpg/100x100bb.jpg",
                description: "Original Dune synopsis.",
              },
              {
                kind: "ebook",
                trackId: 1500880281,
                trackName: "DUNE: The Graphic Novel, Book 1: Dune",
                artistName: "Frank Herbert, Brian Herbert & Bill Sienkiewicz",
                releaseDate: "2020-11-24T08:00:00Z",
                trackViewUrl:
                  "https://books.apple.com/us/book/dune-graphic/id1500880281",
                description: "Graphic novel adaptation.",
              },
            ],
          }),
      },
    );
    expect(appleEnLock.records).toHaveLength(1);
    expect(appleEnLock.diagnostics).toEqual([]);
    expect(appleEnLock.metadata.contributors).toEqual([
      { name: "Frank Herbert", role: "aut" },
    ]);

    const appleUrls: string[] = [];
    const appleJpLock = await collectCatalog(
      {
        title: "静かな港",
        author: "港花子",
        language: "ja",
        providers: ["apple-books"],
        matchEvidence: evidence,
      },
      {
        online: true,
        fetcher: async ({ url }) => {
          appleUrls.push(url);
          return response({
            resultCount: 1,
            results: [
              {
                kind: "ebook",
                trackId: 1444616580,
                trackName: "静かな港",
                artistName: "港花子",
                releaseDate: "2023-05-12T07:00:00Z",
                trackViewUrl:
                  "https://books.apple.com/jp/book/id1444616580?uo=4",
                artworkUrl100:
                  "https://is1-ssl.mzstatic.com/image/thumb/jp.jpg/100x100bb.jpg",
                description: "公式の日本語電子書籍あらすじ。",
              },
            ],
          });
        },
      },
    );
    expect(appleUrls[0]).toContain("country=jp");
    expect(appleUrls[0]).toContain("media=ebook");
    expect(appleJpLock.metadata).toMatchObject({
      title: "静かな港",
      contributors: [{ name: "港花子", role: "aut" }],
      date: "2023-05-12",
      language: "ja",
      description: "公式の日本語電子書籍あらすじ。",
      coverUrl:
        "https://is1-ssl.mzstatic.com/image/thumb/jp.jpg/1200x1200bb.jpg",
      provenance: { description: "apple-books" },
    });
    expect(readCatalogLock(JSON.stringify(appleJpLock))).toEqual(appleJpLock);
  });
});
