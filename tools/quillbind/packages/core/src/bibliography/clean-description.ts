import { plainText } from "../plain-text.js";
import { space, stripTrailingChars } from "./normalize-credits.js";

const uiResidueTerms = new Set([
  "展开全部",
  "展開全部",
  "收起",
  "收合",
  "显示全部",
  "顯示全部",
  "查看全部",
  "查看更多",
  "看更多",
  "更多",
  "閱讀更多",
  "阅读更多",
  "read more",
  "show more",
  "see more",
  "show less",
  "more",
  "続きを読む",
  "もっと見る",
  "すべて表示",
]);

function isUiResidue(line: string): boolean {
  let text = line;
  if (text.length > 0 && "(（[［".includes(text[0])) text = text.slice(1);
  text = text.trimStart();
  text = stripTrailingChars(text, " \t\r\n.…»>›");
  const closing = text.at(-1);
  if (closing && ")）]］".includes(closing)) text = text.slice(0, -1);
  return uiResidueTerms.has(text.trimEnd().toLowerCase());
}

const sectionHeadingTerms = new Set([
  "内容简介",
  "內容簡介",
  "内容介绍",
  "內容介紹",
  "内容提要",
  "內容提要",
  "内容推荐",
  "內容推薦",
  "简介",
  "簡介",
  "图书简介",
  "圖書簡介",
  "作品简介",
  "作品簡介",
  "本书简介",
  "本書簡介",
  "故事简介",
  "故事簡介",
  "剧情简介",
  "劇情簡介",
  "作品紹介",
  "内容紹介",
  "内容説明",
  "あらすじ",
  "商品説明",
  "description",
  "book description",
  "about this book",
  "about the book",
  "summary",
  "synopsis",
  "overview",
]);

const marketingHeadingTerms = new Set([
  "编辑推荐",
  "編輯推薦",
  "编辑荐语",
  "編輯薦語",
  "编辑寄语",
  "編輯寄語",
  "编者推荐",
  "編者推薦",
  "编辑部推荐",
  "編輯部推薦",
  "媒体推荐",
  "媒體推薦",
  "媒体评论",
  "媒體評論",
  "媒体评价",
  "媒體評價",
  "名家推荐",
  "名家推薦",
  "名人推荐",
  "名人推薦",
  "名家评价",
  "名家評價",
  "名人评价",
  "名人評價",
  "名家赞誉",
  "名家讚譽",
  "名人赞誉",
  "名人讚譽",
  "各方赞誉",
  "各方讚譽",
  "各界推荐",
  "各界推薦",
  "读者评价",
  "讀者評價",
  "评价及推荐",
  "評價及推薦",
  "专业书评",
  "專業書評",
  "专文推荐",
  "專文推薦",
  "专家推荐",
  "專家推薦",
  "口碑推荐",
  "口碑推薦",
  "倾情推荐",
  "傾情推薦",
  "联袂推荐",
  "聯袂推薦",
  "重磅推荐",
  "重磅推薦",
  "推荐",
  "推薦",
  "获奖记录",
  "獲獎記錄",
  "获奖情况",
  "獲獎情況",
  "荣誉记录",
  "榮譽記錄",
  "作者简介",
  "作者簡介",
  "译者简介",
  "譯者簡介",
  "目录",
  "目錄",
]);

const watermarkTerms = [
  "http://",
  "https://",
  "www.",
  "整理制作",
  "整理製作",
  "校对制作",
  "校對製作",
  "下载",
  "下載",
  "公众号",
  "公眾號",
  "微信号",
  "微信號",
  "关注微信",
  "關注微信",
  "qq群",
  "ｑｑ群",
  "更多好书",
  "更多好書",
  "更多电子书",
  "更多電子書",
  "电子书搜索",
  "電子書搜索",
  "zlibrary",
  "z-library",
  "annas archive",
  "anna's archive",
  "仅供学习",
  "僅供學習",
  "学习交流",
  "學習交流",
  "版权归",
  "版權歸",
  "支持正版",
  "購買正版",
  "购买正版",
];
const watermarkDomain = /\b[\w-]+\.(?:com|net|org|cn|cc|me|top|xyz)\b/i;
const watermarkCredit =
  /(?:本书|本書|电子书|電子書)由.{0,20}(?:整理|制作|製作|提供)/;

export interface CleanedDescription {
  value: string;
  removed: string[];
}

/** A short line that advertises a file source, download site or redistribution channel. */
export const isWatermark = (value: string) => {
  if ([...value].length > 120) return false;
  const lower = value.toLowerCase();
  return (
    watermarkTerms.some((term) => lower.includes(term)) ||
    watermarkDomain.test(value) ||
    watermarkCredit.test(value)
  );
};

function normalizeHeadingCandidate(value: string): string {
  let inner = space(value);
  inner = inner.replace(/^[◎●■▍※▌★☆◆]+\s*/u, "");
  inner = inner.replace(/\s*[◎●■▍※▌★☆◆]+$/u, "");
  const wrapped =
    /^(?:【([^】]+)】|\[([^\]]+)\]|［([^］]+)］|〔([^〕]+)〕)$/u.exec(inner);
  if (wrapped) {
    inner = space(wrapped[1] ?? wrapped[2] ?? wrapped[3] ?? wrapped[4] ?? "");
  }
  return stripTrailingChars(
    inner.replace(/[·•]\s*/g, ""),
    " \t\r\n:：·•.",
  ).toLowerCase();
}

export const isHeading = (value: string) =>
  sectionHeadingTerms.has(normalizeHeadingCandidate(value));

const inlineUiTerms = [
  "展开全部",
  "展開全部",
  "显示全部",
  "顯示全部",
  "read more",
  "show more",
];

function skipBackwardSpace(value: string, pos: number): number {
  let cursor = pos;
  while (cursor > 0 && /\s/.test(value[cursor - 1])) cursor -= 1;
  return cursor;
}

function stripInlineUiTail(
  line: string,
): { text: string; removed: string } | undefined {
  let end = line.trimEnd().length;
  if (end > 0 && ")）]］".includes(line[end - 1]))
    end = skipBackwardSpace(line, end - 1);
  const headLower = line.slice(0, end).toLowerCase();
  const matched = inlineUiTerms.find((term) => headLower.endsWith(term));
  if (!matched) return undefined;
  let start = skipBackwardSpace(line, end - matched.length);
  if (start > 0 && "(（[［".includes(line[start - 1])) start -= 1;
  start = skipBackwardSpace(line, start);
  if (start <= 0) return undefined;
  return { text: line.slice(0, start), removed: line.slice(start).trim() };
}

type SectionHeadingMatch =
  { kind: "synopsis" | "marketing"; label: string; rest: string } | undefined;

const BRACKETED_HEADING_PREFIX_RE =
  /^((?:[◎●■▍※▌★☆◆]\s*)?(?:【([^】]{1,16})】|\[([^\]]{1,16})\]|［([^］]{1,16})］|〔([^〕]{1,16})〕|★([^★]{1,16})★|☆([^☆]{1,16})☆)\s*[:：]?)\s*(.*)$/u;
const COLON_HEADING_PREFIX_RE =
  /^((?:[◎●■▍※▌★☆◆]\s*)?([\p{Script=Han}A-Za-z\s]{2,22})\s*[:：])\s*(.*)$/u;
const DECORATED_MARKETING_PREFIX_RE =
  /^([◎★☆◆▌▍]\s*([\p{Script=Han}]{2,8}))\s+(.+)$/u;

function classifyHeadingLabel(
  rawLabel: string,
): "synopsis" | "marketing" | undefined {
  const norm = normalizeHeadingCandidate(rawLabel);
  if (!norm) return undefined;
  if (sectionHeadingTerms.has(norm)) return "synopsis";
  if (marketingHeadingTerms.has(norm)) return "marketing";
  return undefined;
}

function parseSectionHeading(line: string): SectionHeadingMatch {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  const standalone = classifyHeadingLabel(trimmed);
  if (standalone) {
    // Plain unbracketed "推荐" alone is only treated as a heading when decorated or bracketed.
    const isBareRecommend =
      (trimmed === "推荐" || trimmed === "推薦") && standalone === "marketing";
    if (!isBareRecommend) {
      return { kind: standalone, label: trimmed, rest: "" };
    }
  }
  const bracketed = BRACKETED_HEADING_PREFIX_RE.exec(trimmed);
  if (bracketed) {
    const inner =
      bracketed[2] ??
      bracketed[3] ??
      bracketed[4] ??
      bracketed[5] ??
      bracketed[6] ??
      bracketed[7] ??
      "";
    const kind = classifyHeadingLabel(inner);
    if (kind) {
      return {
        kind,
        label: bracketed[1].trim(),
        rest: (bracketed[8] ?? "").trim(),
      };
    }
  }
  const colon = COLON_HEADING_PREFIX_RE.exec(trimmed);
  if (colon) {
    const kind = classifyHeadingLabel(colon[2] ?? "");
    if (kind && colon[2].trim() !== "推荐" && colon[2].trim() !== "推薦") {
      return {
        kind,
        label: colon[1].trim(),
        rest: (colon[3] ?? "").trim(),
      };
    }
  }
  const decorated = DECORATED_MARKETING_PREFIX_RE.exec(trimmed);
  if (decorated) {
    const kind = classifyHeadingLabel(decorated[2] ?? "");
    if (kind === "marketing") {
      return {
        kind,
        label: decorated[1].trim(),
        rest: (decorated[3] ?? "").trim(),
      };
    }
  }
  return undefined;
}

const STAR_PROMO_LINE_RE = /^(?:\s*[★☆][^★☆\n]{1,140})+$/u;
const STAR_HEADER_LINE_RE = /^\s*★[^★\n]{1,40}★\s*$/u;
const POSTER_OR_SERIES_LINE_RE =
  /^\s*海报[:：]|^\s*海報[:：]|编辑部严选|編輯部嚴選/u;
const TRAILING_SERIES_PROMO_RE =
  /\s*(?:《[^》\n]{1,40}》)?属于[^。！？\n]{0,20}重磅推出的[\s\S]*$/u;
const DIVIDER_LINE_RE = /^\s*(?:[-—_=─━*※]{4,}|-)\s*$/u;
const HARD_DIVIDER_LINE_RE = /^\s*[-—_=─━*※]{4,}\s*$/u;

const INLINE_BRACKETED_HEADING_RE =
  /(?<=[^\n])\s+(?=(?:[◎●■▍※▌★☆◆]\s*)?(?:【[^】]{1,16}】|\[[^\]]{1,16}\]|［[^］]{1,16}］|〔[^〕]{1,16}〕|★[^★]{1,16}★|☆[^☆]{1,16}☆|※[^※]{1,16}※))/gu;

function splitInlineSectionHeadings(text: string): string {
  return text.replace(INLINE_BRACKETED_HEADING_RE, (match, offset: number) => {
    const tail = text.slice(offset + match.length);
    const parsed = parseSectionHeading(tail);
    return parsed ? "\n" : match;
  });
}

const NON_ENDORSEMENT_CONTEXT_RE =
  /推荐函|推薦函|推荐信|推薦信|推荐书目|推薦書目|推荐词汇|推薦詞彙|推荐给|推薦給|推荐他|推薦他|推荐她|推薦她|推荐我|推薦我|得到过|得到過|得到了|获得过|獲得過|比较推荐|比較推薦|推荐的/u;

const STANDALONE_ENDORSEMENT_RE =
  /^(?:[◎●■▍※▌★☆◆·•]\s*)?[\p{Script=Han}A-Za-z0-9·•《》“”"‘’'、，,：:（）()\s]{2,65}(?:倾情|傾情|鼎力|联袂|聯袂|强烈|強烈|诚意|誠意|郑重|鄭重|走心|作序|盛赞|盛讚|重磅|热泪|熱淚|联手|聯手|一致|联合|聯合|专文|專文|特别|特別)?(?:推荐|推薦|力荐|力薦)[！!。.]?$/u;

const LEADING_ENDORSEMENT_RE =
  /^((?:[◎●■▍※▌★☆◆·•]\s*)?[\p{Script=Han}A-Za-z0-9·•《》“”"‘’'、，,\s]{2,45}(?:倾情|傾情|鼎力|联袂|聯袂|强烈|強烈|诚意|誠意|郑重|鄭重|走心|作序|盛赞|盛讚|重磅|联手|聯手|一致|联合|聯合)?(?:推荐|推薦|力荐|力薦)[。！!])\s*(.+)$/u;

function isStandaloneEndorsement(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || [...trimmed].length > 90) return false;
  if (NON_ENDORSEMENT_CONTEXT_RE.test(trimmed)) return false;
  return STANDALONE_ENDORSEMENT_RE.test(trimmed);
}

function stripLeadingEndorsement(
  line: string,
): { text: string; removed: string } | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  const match = LEADING_ENDORSEMENT_RE.exec(trimmed);
  if (!match) return undefined;
  const prefix = match[1].trim();
  const rest = match[2].trim();
  if (!rest || NON_ENDORSEMENT_CONTEXT_RE.test(prefix)) return undefined;
  // Guard against ordinary narrative sentences that end in "推荐。" (e.g. subject + verb clauses).
  if (/[的了吗呢吧着过被把在给向从]/u.test(prefix)) return undefined;
  return { text: rest, removed: prefix };
}

const HARD_MARKETING_SEGMENT_RE =
  /编辑部严选|編輯部嚴選|\bBEST\s*\d+|(?:销量|銷量)(?:突破|破|超)|(?:推理榜|小说榜|排行榜)[^\n]{0,16}第\s*\d+\s*名|精装典藏|精裝典藏|知名设计师|知名設計師|热泪盈眶|熱淚盈眶|必读佳作|必讀佳作/u;
const PULL_QUOTE_ATTR_RE =
  /(?:^|\n)\s*[^\n]{0,160}——\s*[\p{Script=Han}A-Za-z·•《》]{2,20}\s*(?:$|\n)/u;

function isMarketingSegment(
  segmentText: string,
  hasSubstantiveCleanSibling: boolean,
): boolean {
  if (HARD_MARKETING_SEGMENT_RE.test(segmentText)) return true;
  if (!hasSubstantiveCleanSibling) return false;
  if (PULL_QUOTE_ATTR_RE.test(segmentText)) return true;
  const lines = segmentText
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (
    lines.length <= 2 &&
    [...segmentText].length <= 80 &&
    /[！!？?]$/.test(lines.at(-1) ?? "")
  ) {
    return true;
  }
  return false;
}

function filterDividerSegments(lines: string[], removed: string[]): string[] {
  const hasHardDivider = lines.some((l) => HARD_DIVIDER_LINE_RE.test(l));
  if (!hasHardDivider) {
    return lines.filter((line) => {
      if (HARD_DIVIDER_LINE_RE.test(line)) {
        removed.push(line.trim());
        return false;
      }
      return true;
    });
  }

  const segments: string[][] = [[]];
  const dividers: string[] = [];
  for (const line of lines) {
    if (DIVIDER_LINE_RE.test(line)) {
      dividers.push(line.trim());
      if (segments.at(-1)!.length > 0) segments.push([]);
      continue;
    }
    segments.at(-1)!.push(line);
  }
  const nonEmpty = segments
    .map((seg) => ({
      lines: seg,
      text: seg.join("\n").trim(),
    }))
    .filter((seg) => seg.text.length > 0);

  if (nonEmpty.length === 0) {
    removed.push(...dividers);
    return [];
  }

  const cleanSubstantiveCount = nonEmpty.filter(
    (seg) =>
      !HARD_MARKETING_SEGMENT_RE.test(seg.text) &&
      !PULL_QUOTE_ATTR_RE.test(seg.text) &&
      [...seg.text].length >= 40,
  ).length;

  const surviving: string[][] = [];
  for (const seg of nonEmpty) {
    if (isMarketingSegment(seg.text, cleanSubstantiveCount > 0)) {
      removed.push(seg.text);
    } else {
      surviving.push(seg.lines);
    }
  }

  // Never discard every segment unless all segments carried hard marketing markers.
  if (surviving.length === 0) {
    const fallback = nonEmpty.filter(
      (seg) => !HARD_MARKETING_SEGMENT_RE.test(seg.text),
    );
    if (fallback.length > 0) {
      removed.push(...dividers);
      return fallback.flatMap((seg, i) =>
        i > 0 ? ["", ...seg.lines] : seg.lines,
      );
    }
  }

  removed.push(...dividers);
  return surviving.flatMap((seg, i) => (i > 0 ? ["", ...seg] : seg));
}

function cleanSingleDescriptionLine(
  rawLine: string,
  checkWatermarks: boolean,
  removed: string[],
): string | null {
  let line = rawLine;
  const inline = stripInlineUiTail(line);
  if (inline) {
    removed.push(inline.removed);
    line = inline.text;
  }
  if (!line.trim()) return "";
  if (
    isUiResidue(line) ||
    (checkWatermarks && isWatermark(line)) ||
    STAR_HEADER_LINE_RE.test(line) ||
    STAR_PROMO_LINE_RE.test(line) ||
    POSTER_OR_SERIES_LINE_RE.test(line) ||
    isStandaloneEndorsement(line)
  ) {
    removed.push(line.trim());
    return null;
  }
  const trailingSeries = TRAILING_SERIES_PROMO_RE.exec(line);
  if (trailingSeries) {
    removed.push(trailingSeries[0].trim());
    line = line.slice(0, trailingSeries.index).trimEnd();
    if (!line.trim()) return null;
  }
  const leading = stripLeadingEndorsement(line);
  if (leading) {
    removed.push(leading.removed);
    line = leading.text;
  }
  return line;
}

/** Synopsis text only: markup, reader UI words, marketing blurbs, section labels and watermarks are removed. */
export function cleanDescription(
  value: string,
  options: { watermarks?: boolean } = {},
): CleanedDescription {
  const removed: string[] = [];
  let text = plainText(value);
  if (/<\/?(?:p|br|div|span|em|strong|b|i)\b[^>]*>/i.test(text))
    text = plainText(text);
  text = splitInlineSectionHeadings(text);

  const kept: string[] = [];
  const checkWatermarks = options.watermarks !== false;
  let inMarketingSection = false;

  for (const raw of text.split("\n")) {
    const heading = parseSectionHeading(raw);
    if (heading?.kind === "marketing") {
      inMarketingSection = true;
      removed.push(raw.trim());
      continue;
    }
    if (heading?.kind === "synopsis") {
      inMarketingSection = false;
      removed.push(heading.label);
      if (heading.rest) {
        const cleanedRest = cleanSingleDescriptionLine(
          heading.rest,
          checkWatermarks,
          removed,
        );
        if (cleanedRest !== null) kept.push(cleanedRest);
      }
      continue;
    }
    if (inMarketingSection) {
      if (raw.trim()) removed.push(raw.trim());
      continue;
    }
    const cleaned = cleanSingleDescriptionLine(raw, checkWatermarks, removed);
    if (cleaned !== null) kept.push(cleaned);
  }

  const filtered = filterDividerSegments(kept, removed);
  return {
    value: filtered
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    removed,
  };
}
