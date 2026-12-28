import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Document as XmlDocument } from "@xmldom/xmldom";
import { inspectBytes, type EpubInspection } from "./epub.js";
import { checkAbort } from "./errors.js";
import { readSourceFile } from "./files.js";
import { sha256 } from "./hash.js";
import { localTarget } from "./paths.js";
import { plainText } from "./plain-text.js";
import { run } from "./process.js";
import { attr, elements, ncxXml, NS, textContent } from "./xml.js";
import type { ZipEntry } from "./zip.js";

export type AdFindingCategory =
  "piracy-ad" | "fan-group-promo" | "metadata-pollution";
export type AdSeverity = "error" | "warning";
export type AdSpinePosition = "front_3" | "back_3" | "middle" | "unreferenced";

export interface AdTextFinding {
  code: string;
  category: Exclude<AdFindingCategory, "metadata-pollution">;
  severity: AdSeverity;
  location: string;
  match: string;
  snippet: string;
}

export interface AdMetadataFinding {
  code: string;
  category: "metadata-pollution";
  severity: AdSeverity;
  field: "dc:contributor" | "dc:publisher" | "dc:description";
  location: string;
  match: string;
  value: string;
}

export interface AdImageFinding {
  code: string;
  category: Exclude<AdFindingCategory, "metadata-pollution">;
  severity: AdSeverity;
  path: string;
  filename: string;
  sha256: string;
  detail: string;
}

export interface AdImageCandidate {
  path: string;
  filename: string;
  sha256: string;
  bytes: number;
  mediaType: string;
  spinePosition: AdSpinePosition;
  isCover: boolean;
  isStandaloneImagePage: boolean;
  references: string[];
  reasons: string[];
}

export interface AdAuditSummary {
  textFindings: number;
  metadataFindings: number;
  imageFindings: number;
  imageCandidates: number;
  totalImages: number;
  visionRequested: boolean;
  visionAvailable: boolean;
}

export interface AdAuditReport {
  operation: "epub-ad-audit";
  status: "pass" | "fail";
  file: string;
  sha256: string;
  summary: AdAuditSummary;
  textFindings: AdTextFinding[];
  metadataFindings: AdMetadataFinding[];
  imageFindings: AdImageFinding[];
  imageCandidates: AdImageCandidate[];
}

export interface AdAuditOptions {
  vision?: boolean;
  signal?: AbortSignal;
}

interface TextRule {
  code: string;
  category: Exclude<AdFindingCategory, "metadata-pollution">;
  severity: AdSeverity;
  pattern: RegExp;
  contextCheck?: (
    fullText: string,
    index: number,
    matchText: string,
  ) => boolean;
}

const WECHAT_PROMO_CUES_RE =
  /关注|扫码|扫一扫|微信搜一搜|搜一搜|长按识别|备用|免费|电子书|领书|领取|回复|福利|分享|书单|资源|网盘|更多好书|更多精品/u;

const BOOKFERE_CONTEXT_RE = /bookfere|电子书|制作|整理|网站/iu;

function hasNearbyCue(
  fullText: string,
  index: number,
  matchLen: number,
  cueRe: RegExp,
  radius = 120,
): boolean {
  const start = Math.max(0, index - radius);
  const end = Math.min(fullText.length, index + matchLen + radius);
  return cueRe.test(fullText.slice(start, end));
}

const TEXT_AD_RULES: readonly TextRule[] = [
  {
    code: "TEXT_WECHAT_PUBLIC_PROMO",
    category: "piracy-ad",
    severity: "error",
    pattern: /(?:微信)?(?:公众号|公眾號|公[zZ]号|公[zZ]號)/gu,
    contextCheck: (fullText, index, matchText) =>
      /[zZ]/.test(matchText) ||
      hasNearbyCue(
        fullText,
        index,
        matchText.length,
        WECHAT_PROMO_CUES_RE,
        120,
      ),
  },
  {
    code: "TEXT_CHAT_GROUP_PROMO",
    category: "piracy-ad",
    severity: "error",
    pattern: /(?:QQ群|微信群|加微信|微信号)/giu,
    contextCheck: (fullText, index, matchText) =>
      hasNearbyCue(
        fullText,
        index,
        matchText.length,
        /扫码|领书|领取|免费|电子书|资源|分享|福利|书友群|交流群|书单|进群|加群|网盘|更多好书/u,
        100,
      ),
  },
  {
    code: "TEXT_PIRACY_SITE",
    category: "piracy-ad",
    severity: "error",
    pattern:
      /(?:\bepubw\.com\b|kindlefere\.com|kindle\s*伴侣|bookfere\.com|sanqiu\.cc|sanqiujun|三秋[君菌]|盗书者|sharebooks4you|t\.me\/sharebooks|搬书匠|\bsobooks(?:\.cc|\.net|\.org)?\b|苦瓜书盘|鸠摩搜书|熊猫搜书|我的小书屋|知轩藏书|\bireadweek(?:\.com)?\b|(?<![每本下上])周读(?![一了过完书])|\b(?:z-lib\.|z-library|1lib\.)|掌门下山打酱油|\bcnepub\.com\b|\bepubbuilder\b)/giu,
  },
  {
    code: "TEXT_PIRACY_SITE",
    category: "piracy-ad",
    severity: "error",
    pattern: /(?<![这本该])书伴(?![随著着你我他她它])/gu,
    contextCheck: (fullText, index, matchText) =>
      hasNearbyCue(fullText, index, matchText.length, BOOKFERE_CONTEXT_RE, 80),
  },
  {
    code: "TEXT_PROMO_PHRASE",
    category: "piracy-ad",
    severity: "error",
    pattern:
      /免费电子书下载|更多精品书籍|更多好书分享|长按识别二维码|微[xX信]搜一搜/gu,
  },
  {
    code: "TEXT_NETDISK_PROMO",
    category: "piracy-ad",
    severity: "error",
    pattern:
      /(?:百度网盘|夸克网盘)[\s\S]{0,120}提取码|提取码[\s\S]{0,120}(?:百度网盘|夸克网盘)/gu,
  },
  {
    code: "TEXT_PIRACY_DISCLAIMER",
    category: "piracy-ad",
    severity: "error",
    pattern:
      /本书由[^\n。！？!?]{0,24}整理|仅供个人?学习交流[\s\S]{0,160}24\s*小时内删除/gu,
  },
  {
    code: "TEXT_FAN_GROUP_PROMO",
    category: "fan-group-promo",
    severity: "warning",
    pattern:
      /天使动漫|轻之国度|精益制作组|深夜读书会|\britdon\.com\b|\blightnovel\.cn\b/giu,
  },
];

const CONTRIBUTOR_POLLUTION_RE =
  /EPUB制作[:：]|录入[:：]|图源[:：]|修图[:：]|校对[:：]|\bepubsplit\b|\beCore\s+v\d|epubor\.com|\bEpubor\b|\bPages Publishing\b/iu;

const PUBLISHER_POLLUTION_RE =
  /轻之国度|天使动漫|epub掌上书苑|ePUBw|Kindle\s*伴侣|搬书匠|\bSoBooks\b|我的小书屋|知轩藏书/iu;

const DESCRIPTION_POLLUTION_RE =
  /本书简介[:：]|内容简介[:：]|内容介绍[:：]|内容推荐[:：]|故事简介[:：]|【(?:内容简介|内容介绍|内容推荐|故事简介|编辑推荐|媒體推薦|媒体推荐|媒体评论|媒体评价|名家推荐|名人推荐|名人评价|名家评价|评价及推荐|专文推荐|获奖记录|作者简介|译者简介)】|编辑推荐|編輯推薦|媒体推荐|媒體推薦|媒体评论|媒體評論|媒体评价|媒體評價|名家推荐|名家推薦|名人推荐|名人推薦|名人评价|名人評價|评价及推荐|評價及推薦|专文推荐|專文推薦|获奖记录|獲獎記錄|编辑部严选|編輯部嚴選|(?:倾情|傾情|鼎力|联袂|聯袂|强烈|強烈|走心|郑重|鄭重|诚意|誠意|重磅|作序)(?:推荐|推薦|力荐|力薦)|(?:^|\n)\s*海报[:：]|(?:^|\n)\s*[★☆]\s*\S|★[^\n]*★|(?:^|\n)\s*[-—_=─━*※]{6,}\s*(?:\n|$)|(?:^|\n)\s*[\p{Script=Han}A-Za-z·]{2,16}推荐[。！!]/u;

const PROMO_FILENAME_RE =
  /(?:book-pirate|qrcode|qr[_-]?code|wechat|weixin|gongzhonghao|(?:^|[/_-])gzh(?:[_.-]|$|\d)|sanqiu|sharebooks|epubw|kindlefere|tsdm|lightnovel|promo[_-]?qr|ad[_-]?page)/i;

const RASTER_EXT_RE = /\.(?:jpe?g|png|webp|gif|bmp|avif|jxl)$/i;

const SWIFT_VISION_SCRIPT = `
import Foundation
import Vision
import ImageIO

struct VisionItem: Codable {
  let path: String
  let qrPayloads: [String]
  let ocrText: String
}

var results: [VisionItem] = []
for arg in CommandLine.arguments.dropFirst() {
  let url = URL(fileURLWithPath: arg)
  guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
        let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    results.append(VisionItem(path: arg, qrPayloads: [], ocrText: ""))
    continue
  }
  var qrPayloads: [String] = []
  var ocrLines: [String] = []
  let barcodeReq = VNDetectBarcodesRequest()
  barcodeReq.symbologies = [.qr]
  let textReq = VNRecognizeTextRequest()
  textReq.recognitionLevel = .accurate
  textReq.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
  textReq.usesLanguageCorrection = true
  let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
  try? handler.perform([barcodeReq, textReq])
  if let barcodes = barcodeReq.results {
    for b in barcodes {
      if let payload = b.payloadStringValue, !payload.isEmpty {
        qrPayloads.append(payload)
      }
    }
  }
  if let observations = textReq.results {
    for obs in observations {
      if let top = obs.topCandidates(1).first {
        ocrLines.append(top.string)
      }
    }
  }
  results.append(VisionItem(path: arg, qrPayloads: qrPayloads, ocrText: ocrLines.joined(separator: "\\n")))
}
let encoder = JSONEncoder()
if let data = try? encoder.encode(results), let json = String(data: data, encoding: .utf8) {
  print(json)
}
`;

function makeSnippet(text: string, index: number, matchLen: number): string {
  const start = Math.max(0, index - 30);
  const end = Math.min(text.length, index + matchLen + 30);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

function scanTextForAds(
  text: string,
  location: string,
  findings: AdTextFinding[],
): boolean {
  if (!text.trim()) return false;
  let matchedAny = false;
  const seen = new Set<string>();
  for (const rule of TEXT_AD_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const matchText = m[0];
      if (rule.contextCheck && !rule.contextCheck(text, m.index, matchText)) {
        continue;
      }
      const key = `${rule.code}:${matchText}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matchedAny = true;
      findings.push({
        code: rule.code,
        category: rule.category,
        severity: rule.severity,
        location,
        match: matchText,
        snippet: makeSnippet(text, m.index, matchText.length),
      });
    }
  }
  return matchedAny;
}

function scanOpfMetadata(
  packageDoc: XmlDocument,
  packagePath: string,
  metadataFindings: AdMetadataFinding[],
  textFindings: AdTextFinding[],
): void {
  const checks: Array<{
    tag: string;
    field: AdMetadataFinding["field"];
    code: string;
    re: RegExp;
  }> = [
    {
      tag: "contributor",
      field: "dc:contributor",
      code: "METADATA_MAKER_CONTRIBUTOR",
      re: CONTRIBUTOR_POLLUTION_RE,
    },
    {
      tag: "publisher",
      field: "dc:publisher",
      code: "METADATA_PIRACY_PUBLISHER",
      re: PUBLISHER_POLLUTION_RE,
    },
    {
      tag: "description",
      field: "dc:description",
      code: "METADATA_MARKETING_BLURB",
      re: DESCRIPTION_POLLUTION_RE,
    },
  ];
  for (const { tag, field, code, re } of checks) {
    for (const el of elements(packageDoc, tag, NS.dc)) {
      const value = textContent(el).trim();
      if (!value) continue;
      const m = re.exec(value);
      if (m) {
        metadataFindings.push({
          code,
          category: "metadata-pollution",
          severity: "error",
          field,
          location: packagePath,
          match: m[0],
          value: value.slice(0, 200),
        });
      }
    }
  }
  const metadataEl = elements(packageDoc, "metadata", NS.opf)[0];
  if (metadataEl) {
    scanTextForAds(textContent(metadataEl), packagePath, textFindings);
  }
}

function extractDocumentImageRefs(
  docPath: string,
  doc: XmlDocument,
  rasterPaths: ReadonlySet<string>,
): string[] {
  const refs = new Set<string>();
  const addRef = (rawHref: string) => {
    const clean = rawHref.trim();
    if (!clean || /^[a-z]+:/i.test(clean) || clean.startsWith("#")) return;
    const resolved = localTarget(docPath, clean).path;
    if (rasterPaths.has(resolved)) refs.add(resolved);
  };
  for (const img of elements(doc, "img")) {
    addRef(attr(img, "src"));
  }
  for (const svgImg of elements(doc, "image")) {
    addRef(attr(svgImg, "href") || svgImg.getAttribute("xlink:href") || "");
  }
  return [...refs];
}

function isStandaloneImageDocument(
  rawBytes: Uint8Array,
  imageRefs: readonly string[],
): boolean {
  if (imageRefs.length === 0 || imageRefs.length > 2) return false;
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(
    Buffer.from(rawBytes).toString("utf8"),
  );
  const bodySource = bodyMatch
    ? bodyMatch[1]!
    : Buffer.from(rawBytes).toString("utf8");
  const text = plainText(bodySource);
  return text.length <= 15;
}

function resolveCoverImageIds(packageDoc: XmlDocument): Set<string> {
  const coverIds = new Set<string>();
  for (const meta of elements(packageDoc, "meta", NS.opf)) {
    if (attr(meta, "name") === "cover") {
      const content = attr(meta, "content").trim();
      if (content) coverIds.add(content);
    }
  }
  return coverIds;
}

function classifySpinePosition(
  refDocs: readonly string[],
  spineIndexByPath: ReadonlyMap<string, number>,
  spineLength: number,
): AdSpinePosition {
  const indices = refDocs
    .map((p) => spineIndexByPath.get(p))
    .filter((i): i is number => i !== undefined);
  if (indices.length === 0) return "unreferenced";
  if (indices.some((i) => i < 3)) return "front_3";
  if (indices.some((i) => i >= Math.max(0, spineLength - 3))) return "back_3";
  return "middle";
}

interface VisionRawItem {
  path: string;
  qrPayloads: string[];
  ocrText: string;
}

async function runVisionOnCandidates(
  candidates: readonly AdImageCandidate[],
  entries: Map<string, ZipEntry>,
  imageFindings: AdImageFinding[],
  signal?: AbortSignal,
): Promise<boolean> {
  if (process.platform !== "darwin" || candidates.length === 0) {
    return process.platform === "darwin";
  }
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "quillbind-ad-vision-"),
  );
  try {
    const scriptPath = path.join(tmpDir, "scan.swift");
    await fs.writeFile(scriptPath, SWIFT_VISION_SCRIPT, "utf8");
    const pathMap = new Map<string, AdImageCandidate>();
    const imageArgs: string[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i]!;
      const entry = entries.get(c.path);
      if (!entry) continue;
      const ext = path.posix.extname(c.path) || ".img";
      const tmpImg = path.join(tmpDir, `img-${i}${ext}`);
      await fs.writeFile(tmpImg, entry.bytes);
      pathMap.set(tmpImg, c);
      imageArgs.push(tmpImg);
    }
    if (imageArgs.length === 0) return true;
    const res = await run("swift", [scriptPath, ...imageArgs], {
      signal,
      timeout: 60_000,
    });
    if (res.exitCode !== 0 || !res.stdout.trim()) return false;
    const parsed = JSON.parse(res.stdout.trim()) as VisionRawItem[];
    for (const item of parsed) {
      const candidate = pathMap.get(item.path);
      if (!candidate) continue;
      if (item.qrPayloads.length > 0) {
        imageFindings.push({
          code: "IMAGE_VISION_QR_CODE",
          category: "piracy-ad",
          severity: "error",
          path: candidate.path,
          filename: candidate.filename,
          sha256: candidate.sha256,
          detail: `QR code detected: ${item.qrPayloads.join(", ")}`,
        });
      }
      if (item.ocrText.trim()) {
        const ocrFindings: AdTextFinding[] = [];
        scanTextForAds(item.ocrText, candidate.path, ocrFindings);
        for (const f of ocrFindings) {
          imageFindings.push({
            code: "IMAGE_VISION_PROMO_TEXT",
            category: f.category,
            severity: f.severity,
            path: candidate.path,
            filename: candidate.filename,
            sha256: candidate.sha256,
            detail: `OCR matched ${f.code}: ${f.match}`,
          });
        }
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

export async function auditEpubAds(
  filePath: string,
  options: AdAuditOptions = {},
): Promise<AdAuditReport> {
  checkAbort(options.signal);
  const resolved = path.resolve(filePath);
  const bytes = await readSourceFile(resolved);
  const inspection: EpubInspection = inspectBytes(bytes);

  const textFindings: AdTextFinding[] = [];
  const metadataFindings: AdMetadataFinding[] = [];
  const imageFindings: AdImageFinding[] = [];
  const adTextDocPaths = new Set<string>();

  scanOpfMetadata(
    inspection.packageDocument,
    inspection.packagePath,
    metadataFindings,
    textFindings,
  );

  for (const [docPath, doc] of inspection.documents.entries()) {
    const entry = inspection.entries.get(docPath);
    const extracted = entry
      ? plainText(entry.bytes.toString("utf8"))
      : textContent(doc);
    if (scanTextForAds(extracted, docPath, textFindings)) {
      adTextDocPaths.add(docPath);
    }
  }

  for (const item of inspection.manifest) {
    if (
      item.mediaType === "application/x-dtbncx+xml" ||
      item.href.toLowerCase().endsWith(".ncx")
    ) {
      const ncxEntry = inspection.entries.get(item.path);
      if (ncxEntry) {
        const ncxDoc = ncxXml(ncxEntry.bytes.toString("utf8"), item.path);
        scanTextForAds(textContent(ncxDoc), item.path, textFindings);
      }
    }
  }

  const rasterItems = inspection.manifest.filter(
    (item) =>
      (item.mediaType.startsWith("image/") &&
        item.mediaType !== "image/svg+xml") ||
      RASTER_EXT_RE.test(item.path),
  );
  const rasterPathSet = new Set(rasterItems.map((i) => i.path));
  const manifestById = new Map(inspection.manifest.map((i) => [i.id, i]));
  const spineIndexByPath = new Map<string, number>();
  inspection.spine.forEach((idref, idx) => {
    const item = manifestById.get(idref);
    if (item && !spineIndexByPath.has(item.path)) {
      spineIndexByPath.set(item.path, idx);
    }
  });

  const refsByImage = new Map<string, string[]>();
  const standaloneByImage = new Set<string>();
  for (const [docPath, doc] of inspection.documents.entries()) {
    const refs = extractDocumentImageRefs(docPath, doc, rasterPathSet);
    const entry = inspection.entries.get(docPath);
    const standalone =
      entry !== undefined && isStandaloneImageDocument(entry.bytes, refs);
    for (const imgPath of refs) {
      const list = refsByImage.get(imgPath) ?? [];
      list.push(docPath);
      refsByImage.set(imgPath, list);
      if (standalone) standaloneByImage.add(imgPath);
    }
  }

  const coverIds = resolveCoverImageIds(inspection.packageDocument);
  const imageCandidates: AdImageCandidate[] = [];

  for (const item of rasterItems) {
    const entry = inspection.entries.get(item.path);
    if (!entry) continue;
    const imgSha = sha256(entry.bytes);
    const filename = path.posix.basename(item.path);
    const isCover =
      item.properties.includes("cover-image") || coverIds.has(item.id);
    const references = refsByImage.get(item.path) ?? [];
    const spinePosition = classifySpinePosition(
      references,
      spineIndexByPath,
      inspection.spine.length,
    );
    const isStandaloneImagePage = standaloneByImage.has(item.path);
    const reasons: string[] = [];

    if (PROMO_FILENAME_RE.test(item.path)) {
      reasons.push("promo-filename");
      imageFindings.push({
        code: "IMAGE_PROMO_FILENAME",
        category: "piracy-ad",
        severity: "error",
        path: item.path,
        filename,
        sha256: imgSha,
        detail: `High-risk promo/piracy filename: ${filename}`,
      });
    }
    if (references.some((ref) => adTextDocPaths.has(ref))) {
      reasons.push("referenced-on-ad-text-page");
    }
    if (
      !isCover &&
      (spinePosition === "front_3" ||
        spinePosition === "back_3" ||
        spinePosition === "unreferenced" ||
        isStandaloneImagePage)
    ) {
      reasons.push(
        isStandaloneImagePage
          ? `standalone-${spinePosition}`
          : `non-cover-${spinePosition}`,
      );
    }

    if (reasons.length > 0) {
      imageCandidates.push({
        path: item.path,
        filename,
        sha256: imgSha,
        bytes: entry.bytes.length,
        mediaType: item.mediaType,
        spinePosition,
        isCover,
        isStandaloneImagePage,
        references,
        reasons,
      });
    }
  }

  let visionAvailable = false;
  if (options.vision) {
    visionAvailable = await runVisionOnCandidates(
      imageCandidates,
      inspection.entries,
      imageFindings,
      options.signal,
    );
  }

  const status: "pass" | "fail" =
    textFindings.length > 0 ||
    metadataFindings.length > 0 ||
    imageFindings.length > 0
      ? "fail"
      : "pass";

  return {
    operation: "epub-ad-audit",
    status,
    file: resolved,
    sha256: inspection.sha256,
    summary: {
      textFindings: textFindings.length,
      metadataFindings: metadataFindings.length,
      imageFindings: imageFindings.length,
      imageCandidates: imageCandidates.length,
      totalImages: rasterItems.length,
      visionRequested: Boolean(options.vision),
      visionAvailable,
    },
    textFindings,
    metadataFindings,
    imageFindings,
    imageCandidates,
  };
}
