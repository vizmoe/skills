import type { Document, Element, Node } from "@xmldom/xmldom";
import postcss from "postcss";
import { inspectBytes, type EpubInspection } from "./epub.js";
import { fail } from "./errors.js";
import { attr, contentXml, elements, NS, serialize, xml } from "./xml.js";
import { pack } from "./zip.js";

const RTL_SCRIPTS = /^(?:ar|he|iw|fa|ur|ps|sd|yi|dv)(?:-|$)/i;
const CJK_LANGUAGES = /^(?:zh|ja|ko)(?:-|$)/i;
const VERTICAL_WRITING_MODE = /^(?:vertical-(?:rl|lr)|tb-(?:rl|lr))$/i;
const WRITING_MODE_PROPS = new Set([
  "writing-mode",
  "-epub-writing-mode",
  "-webkit-writing-mode",
]);
const VERTICAL_ONLY_PROPS = new Set([
  "text-orientation",
  "-epub-text-orientation",
  "-webkit-text-orientation",
  "text-combine-upright",
  "-epub-text-combine",
  "-webkit-text-combine",
  "-ms-text-combine-horizontal",
]);
const PROTECTED_TEXT_ELEMENTS = new Set([
  "code",
  "pre",
  "kbd",
  "samp",
  "script",
  "style",
]);

/** Unicode Vertical Presentation Forms (U+FE10–U+FE19, U+FE30–U+FE48) -> horizontal CJK equivalents. */
const VERTICAL_PUNCTUATION: Readonly<Record<string, string>> = {
  "\uFE10": "，",
  "\uFE11": "、",
  "\uFE12": "。",
  "\uFE13": "：",
  "\uFE14": "；",
  "\uFE15": "！",
  "\uFE16": "？",
  "\uFE17": "〖",
  "\uFE18": "〗",
  "\uFE19": "…",
  "\uFE30": "‥",
  "\uFE31": "—",
  "\uFE32": "–",
  "\uFE33": "_",
  "\uFE34": "_",
  "\uFE35": "（",
  "\uFE36": "）",
  "\uFE37": "｛",
  "\uFE38": "｝",
  "\uFE39": "〔",
  "\uFE3A": "〕",
  "\uFE3B": "【",
  "\uFE3C": "】",
  "\uFE3D": "《",
  "\uFE3E": "》",
  "\uFE3F": "〈",
  "\uFE40": "〉",
  "\uFE41": "「",
  "\uFE42": "」",
  "\uFE43": "『",
  "\uFE44": "』",
  "\uFE47": "［",
  "\uFE48": "］",
};
const VERTICAL_PUNCT_RE = /[\uFE10-\uFE19\uFE30-\uFE44\uFE47\uFE48]/u;
const VERTICAL_PUNCT_GLOBAL_RE = /[\uFE10-\uFE19\uFE30-\uFE44\uFE47\uFE48]/gu;

/** High-frequency Traditional-only vs Simplified-only Han characters for script detection. */
const TRADITIONAL_ONLY_RE =
  /[體國學書語經實與為這來時點發對說關後從無現會過還進開門問間長動頭邊東車馬風電飛館機網軟資當業種樣氣義節應愛聽見認識談論讀記讓設試請誰課謝變轉輸辦農醫療錢銀錯鐵錄鍵響頁題顏類願飲養髮鬥鬧魚鳥麵黃齊]/gu;
const SIMPLIFIED_ONLY_RE =
  /[体国学书语经实与为这来时点发对说关后从无现会过还进开门问间长动头边东车马风电飞馆机网软资当业种样气义节应爱听见认识谈论读记让设试请谁课谢变转输办农医疗钱银错铁录键响页题颜类愿饮养斗闹鱼鸟面黄齐]/gu;

export interface VerticalLayoutReport {
  isVertical: boolean;
  indicators: string[];
}

export type ChineseScriptDetection = "traditional" | "simplified" | "other";

function hasVerticalCss(css: string): boolean {
  try {
    const root = postcss.parse(css);
    let found = false;
    root.walkDecls((decl) => {
      if (
        WRITING_MODE_PROPS.has(decl.prop.toLowerCase()) &&
        VERTICAL_WRITING_MODE.test(decl.value.trim())
      ) {
        found = true;
      }
    });
    return found;
  } catch {
    return /(?:^|[;{]\s*)(?:-(?:epub|webkit)-)?writing-mode\s*:\s*(?:vertical-(?:rl|lr)|tb-(?:rl|lr))/i.test(
      css,
    );
  }
}

function rewriteCssDeclarations(
  css: string,
  from: string,
): { css: string; changed: boolean } {
  try {
    const root = postcss.parse(css, { from });
    let changed = false;
    root.walkDecls((decl) => {
      const prop = decl.prop.toLowerCase();
      if (
        WRITING_MODE_PROPS.has(prop) &&
        VERTICAL_WRITING_MODE.test(decl.value.trim())
      ) {
        decl.value = "horizontal-tb";
        changed = true;
      } else if (VERTICAL_ONLY_PROPS.has(prop)) {
        decl.remove();
        changed = true;
      }
    });
    return { css: changed ? root.toString() : css, changed };
  } catch {
    return { css, changed: false };
  }
}

function rewriteInlineStyle(
  style: string,
  from: string,
): { style: string; changed: boolean } {
  const wrapped = `x { ${style} }`;
  const rewritten = rewriteCssDeclarations(wrapped, from);
  if (!rewritten.changed) return { style, changed: false };
  const trimmed = rewritten.css.trim();
  const withoutPrefix = trimmed.replace(/^x\s*\{/u, "");
  const inner = (
    withoutPrefix.endsWith("}") ? withoutPrefix.slice(0, -1) : withoutPrefix
  ).trim();
  return { style: inner, changed: true };
}

function detectVerticalMetaAndSpine(
  info: EpubInspection,
  indicators: string[],
): void {
  const rtlLang = RTL_SCRIPTS.test(info.language);
  const spine = elements(info.packageDocument, "spine", NS.opf)[0];
  if (
    spine &&
    !rtlLang &&
    attr(spine, "page-progression-direction").toLowerCase() === "rtl"
  ) {
    indicators.push(`${info.packagePath}:spine@page-progression-direction=rtl`);
  }
  for (const meta of elements(info.packageDocument, "meta", NS.opf)) {
    if (
      attr(meta, "name").toLowerCase() === "primary-writing-mode" &&
      VERTICAL_WRITING_MODE.test(attr(meta, "content").trim())
    ) {
      indicators.push(`${info.packagePath}:meta[primary-writing-mode]`);
    }
  }
}

function hasUnprotectedVerticalPunctuation(node: Node): boolean {
  if (node.nodeType === 3 || node.nodeType === 4) {
    return VERTICAL_PUNCT_RE.test(node.nodeValue ?? "");
  }
  if (node.nodeType !== 1) return false;
  const el = node as Element;
  const tag = (el.localName ?? "").toLowerCase();
  if (
    el.namespaceURI === NS.math ||
    el.namespaceURI === "http://www.w3.org/2000/svg" ||
    (el.namespaceURI === NS.xhtml && PROTECTED_TEXT_ELEMENTS.has(tag))
  ) {
    return false;
  }
  return Array.from(el.childNodes).some((child) =>
    hasUnprotectedVerticalPunctuation(child),
  );
}

function detectVerticalStylesheets(
  info: EpubInspection,
  indicators: string[],
): void {
  for (const item of info.manifest) {
    if (item.mediaType !== "text/css") continue;
    const entry = info.entries.get(item.path);
    if (entry && hasVerticalCss(entry.bytes.toString("utf8"))) {
      indicators.push(`${item.path}:writing-mode`);
    }
  }
}

function hasInlineVerticalStyle(doc: Document): boolean {
  for (const el of elements(doc)) {
    const style = attr(el, "style");
    if (style && hasVerticalCss(`x { ${style} }`)) {
      return true;
    }
  }
  return false;
}

function detectVerticalInDocument(
  docPath: string,
  doc: Document,
  cjk: boolean,
  indicators: string[],
): void {
  const root = doc.documentElement;
  if (cjk && root && attr(root, "dir").toLowerCase() === "rtl") {
    indicators.push(`${docPath}:html@dir=rtl`);
  }
  if (hasInlineVerticalStyle(doc)) {
    indicators.push(`${docPath}:inline-writing-mode`);
  }
  const body = elements(doc, "body", NS.xhtml)[0];
  if (body && hasUnprotectedVerticalPunctuation(body)) {
    indicators.push(`${docPath}:vertical-punctuation`);
  }
}

function detectVerticalDocuments(
  info: EpubInspection,
  indicators: string[],
): void {
  const cjk = CJK_LANGUAGES.test(info.language);
  detectVerticalStylesheets(info, indicators);
  for (const [docPath, doc] of info.documents) {
    detectVerticalInDocument(docPath, doc, cjk, indicators);
  }
}

export function detectVerticalLayout(
  info: EpubInspection,
): VerticalLayoutReport {
  const indicators: string[] = [];
  detectVerticalMetaAndSpine(info, indicators);
  detectVerticalDocuments(info, indicators);
  return {
    isVertical: indicators.length > 0,
    indicators: [...new Set(indicators)].sort((a, b) =>
      a.localeCompare(b, "en"),
    ),
  };
}

export function detectChineseScript(
  info: EpubInspection,
): ChineseScriptDetection {
  const lang = info.language.trim().toLowerCase();
  if (!/^zh(?:-|$)/.test(lang)) return "other";
  if (/^zh-(?:hant|tw|hk|mo)\b/.test(lang)) return "traditional";
  let sample = `${info.title} `;
  for (const doc of info.documents.values()) {
    const body = elements(doc, "body", NS.xhtml)[0];
    if (!body) continue;
    sample += body.textContent ?? "";
    if (sample.length >= 20000) break;
  }
  const tradCount = (sample.match(TRADITIONAL_ONLY_RE) ?? []).length;
  const simpCount = (sample.match(SIMPLIFIED_ONLY_RE) ?? []).length;
  if (tradCount >= 5 && tradCount > simpCount * 1.2) return "traditional";
  if (/^zh-(?:hans|cn|sg)\b/.test(lang) || simpCount > 0) return "simplified";
  return tradCount > simpCount ? "traditional" : "simplified";
}

function normalizeVerticalTextNodes(node: Node, state: { changed: boolean }) {
  if (node.nodeType === 3 || node.nodeType === 4) {
    const value = node.nodeValue ?? "";
    if (VERTICAL_PUNCT_RE.test(value)) {
      node.nodeValue = value.replaceAll(
        VERTICAL_PUNCT_GLOBAL_RE,
        (ch) => VERTICAL_PUNCTUATION[ch] ?? ch,
      );
      state.changed = true;
    }
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  const tag = (el.localName ?? "").toLowerCase();
  if (
    el.namespaceURI === NS.math ||
    el.namespaceURI === "http://www.w3.org/2000/svg" ||
    (el.namespaceURI === NS.xhtml && PROTECTED_TEXT_ELEMENTS.has(tag))
  ) {
    return;
  }
  for (const child of Array.from(el.childNodes)) {
    normalizeVerticalTextNodes(child, state);
  }
}

function horizontalizePackageDoc(
  info: EpubInspection,
  entries: Map<string, Buffer>,
  changes: string[],
): void {
  const rtlLang = RTL_SCRIPTS.test(info.language);
  const raw = entries.get(info.packagePath);
  if (!raw) return;
  const pkg = xml(raw.toString("utf8"), info.packagePath);
  let changed = false;
  const spine = elements(pkg, "spine", NS.opf)[0];
  if (
    spine &&
    !rtlLang &&
    attr(spine, "page-progression-direction").toLowerCase() === "rtl"
  ) {
    spine.setAttribute("page-progression-direction", "ltr");
    changed = true;
    changes.push(
      `${info.packagePath}: spine page-progression-direction -> ltr`,
    );
  }
  for (const meta of elements(pkg, "meta", NS.opf)) {
    if (
      attr(meta, "name").toLowerCase() === "primary-writing-mode" &&
      VERTICAL_WRITING_MODE.test(attr(meta, "content").trim())
    ) {
      meta.setAttribute("content", "horizontal-tb");
      changed = true;
      changes.push(
        `${info.packagePath}: primary-writing-mode -> horizontal-tb`,
      );
    }
  }
  if (
    !rtlLang &&
    CJK_LANGUAGES.test(info.language) &&
    attr(pkg.documentElement!, "dir").toLowerCase() === "rtl"
  ) {
    pkg.documentElement!.setAttribute("dir", "ltr");
    changed = true;
    changes.push(`${info.packagePath}: package dir -> ltr`);
  }
  if (changed) {
    entries.set(info.packagePath, Buffer.from(serialize(pkg)));
  }
}

function horizontalizeStylesheets(
  info: EpubInspection,
  entries: Map<string, Buffer>,
  changes: string[],
): void {
  for (const item of info.manifest) {
    if (item.mediaType !== "text/css") continue;
    const raw = entries.get(item.path);
    if (!raw) continue;
    const rewritten = rewriteCssDeclarations(raw.toString("utf8"), item.path);
    if (rewritten.changed) {
      entries.set(item.path, Buffer.from(rewritten.css));
      changes.push(`${item.path}: vertical CSS -> horizontal-tb`);
    }
  }
}

function horizontalizeElement(
  el: Element,
  docPath: string,
  cjk: boolean,
): boolean {
  let changed = false;
  if (
    cjk &&
    el.localName === "body" &&
    attr(el, "dir").toLowerCase() === "rtl"
  ) {
    el.setAttribute("dir", "ltr");
    changed = true;
  }
  if (!el.hasAttribute("style")) return changed;
  const rewritten = rewriteInlineStyle(attr(el, "style"), docPath);
  if (!rewritten.changed) return changed;
  if (rewritten.style) el.setAttribute("style", rewritten.style);
  else el.removeAttribute("style");
  return true;
}

function horizontalizeDocument(
  docPath: string,
  raw: Buffer,
  cjk: boolean,
): Buffer | null {
  const doc = contentXml(raw.toString("utf8"), docPath);
  const state = { changed: false };
  const root = doc.documentElement;
  if (cjk && root && attr(root, "dir").toLowerCase() === "rtl") {
    root.setAttribute("dir", "ltr");
    state.changed = true;
  }
  for (const el of elements(doc)) {
    if (horizontalizeElement(el, docPath, cjk)) state.changed = true;
  }
  const body = elements(doc, "body", NS.xhtml)[0];
  if (body) normalizeVerticalTextNodes(body, state);
  return state.changed ? Buffer.from(serialize(doc)) : null;
}

function horizontalizeDocuments(
  info: EpubInspection,
  entries: Map<string, Buffer>,
  changes: string[],
): void {
  const cjk = CJK_LANGUAGES.test(info.language);
  for (const docPath of info.documents.keys()) {
    const raw = entries.get(docPath);
    if (!raw) continue;
    const serialized = horizontalizeDocument(docPath, raw, cjk);
    if (serialized) {
      entries.set(docPath, serialized);
      changes.push(`${docPath}: horizontalized layout/punctuation`);
    }
  }
}

/**
 * Convert a vertical-writing EPUB into horizontal-tb / LTR layout deterministically.
 * True RTL scripts (ar/he/fa/ur) keep their RTL reading direction untouched.
 */
export function horizontalizeEpubBytes(bytes: Uint8Array, epoch = 946684800) {
  const info = inspectBytes(bytes);
  if (info.unsupported.length || info.entries.has("META-INF/signatures.xml")) {
    fail(
      "HORIZONTALIZE_UNSUPPORTED",
      "Cannot horizontalize this EPUB structure",
      info.unsupported,
    );
  }
  const verticalBefore = detectVerticalLayout(info);
  const entries = new Map(
    [...info.entries].map(([name, entry]) => [name, entry.bytes]),
  );
  const changes: string[] = [];
  horizontalizePackageDoc(info, entries, changes);
  horizontalizeStylesheets(info, entries, changes);
  horizontalizeDocuments(info, entries, changes);

  if (!changes.length) {
    return {
      bytes: Buffer.from(bytes),
      changed: false,
      changes,
      verticalBefore,
      verticalAfter: verticalBefore,
    };
  }
  const outBytes = pack(entries, epoch);
  const verticalAfter = detectVerticalLayout(inspectBytes(outBytes, true));
  return {
    bytes: outBytes,
    changed: true,
    changes,
    verticalBefore,
    verticalAfter,
  };
}
