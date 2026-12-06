import type { Document, Element } from "@xmldom/xmldom";
import postcss, { type Declaration } from "postcss";
import selectorParser from "postcss-selector-parser";
import {
  VIEWPORT_UNIT_RE,
  hasCrossAxisViewportSizing,
  hasNonZeroRotation,
} from "./css.js";
import type { EpubInspection } from "./epub-types.js";
import { diagnostic } from "./errors.js";
import type { Diagnostic } from "./model.js";
import { EPUB } from "./standards.js";
import { attr, elements, NS } from "./xml.js";

export const IMAGE_LAYOUT_HAZARD_CODES = [
  "IMAGE_CONTAINER_FLEX_GRID",
  "IMAGE_CONTAINER_VIEWPORT_HEIGHT",
  "IMAGE_ROTATION_TRANSFORM",
  "IMAGE_PLATFORM_SCRIPT",
] as const;

export type ImageLayoutHazardCode = (typeof IMAGE_LAYOUT_HAZARD_CODES)[number];

const FLEX_GRID_RE = /\b(?:inline-)?(?:flex|grid)\b/i;
const HEIGHT_PROP_RE = /^(?:(?:min|max)-)?height$/i;
const PLATFORM_SNIFF_RE =
  /\bnavigator\s*\.\s*(?:userAgent|platform|userAgentData|vendor|appVersion)\b/i;
const DOC_IMAGES_RE = /\bdocument\s*\.\s*images\b/;
const IMAGE_QUERY_RE =
  /querySelector(?:All)?\s*\(\s*['"][^'"]*\bimg\b|getElementsByTagName\s*\(\s*['"]img['"]/i;
const TRANSFORM_MUTATION_RE =
  /\.style\s*\.\s*(?:webkit)?transform\b|\brotate\s*\(/i;
const LAYOUT_MUTATION_RE =
  /\bclassList\s*\.\s*(?:add|remove|toggle)\b|\.className\b|\.style\s*\.\s*(?:width|height|maxWidth|maxHeight|display|transform|webkitTransform)\b/i;
const IMAGE_CONTAINER_CLASS_RE = /['"](?:kuchie|illus)['"]/i;

interface ElementSignature {
  tag: string;
  classes: ReadonlySet<string>;
  id: string;
}

interface SubjectSelector {
  tag?: string;
  classes: string[];
  id?: string;
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function elementSignature(el: Element): ElementSignature {
  return {
    tag: (el.localName ?? "").toLowerCase(),
    classes: new Set(
      attr(el, "class")
        .split(/\s+/)
        .filter(Boolean)
        .map((name) => name.toLowerCase()),
    ),
    id: attr(el, "id").toLowerCase(),
  };
}

function extractSubjectSelectors(selector: string): SubjectSelector[] {
  const subjects: SubjectSelector[] = [];
  try {
    selectorParser((selectors) => {
      selectors.each((item) => {
        const lastCombinator = item.nodes.findLastIndex(
          (node) => node.type === "combinator",
        );
        const terminal = item.nodes.slice(lastCombinator + 1);
        const tag = terminal
          .find((node) => node.type === "tag")
          ?.value.toLowerCase();
        const classes = terminal
          .filter((node) => node.type === "class")
          .map((node) => node.value.toLowerCase());
        const id = terminal
          .find((node) => node.type === "id")
          ?.value.toLowerCase();
        if (tag || classes.length || id) subjects.push({ tag, classes, id });
      });
    }).processSync(selector);
  } catch {
    return [];
  }
  return subjects;
}

function matchesSignature(
  subject: SubjectSelector,
  sig: ElementSignature,
): boolean {
  if (subject.tag && subject.tag !== sig.tag) return false;
  if (subject.id && subject.id !== sig.id) return false;
  return subject.classes.every((cls) => sig.classes.has(cls));
}

function inspectInlineStyle(
  styleText: string,
  source: string,
  label: string,
  isImage: boolean,
  add: (code: ImageLayoutHazardCode, message: string, line?: number) => void,
) {
  let root: postcss.Root;
  try {
    root = postcss.parse(styleText, { from: source });
  } catch {
    return;
  }
  const decls: Declaration[] = [];
  root.walkDecls((decl) => {
    decls.push(decl);
  });
  checkDeclarations(decls, label, isImage, !isImage, add);
}

function checkDeclarations(
  decls: readonly Declaration[],
  label: string,
  targetsImage: boolean,
  targetsContainer: boolean,
  add: (code: ImageLayoutHazardCode, message: string, line?: number) => void,
): boolean {
  let hasRotation = false;
  for (const decl of decls) {
    const prop = decl.prop.toLowerCase();
    const value = decl.value.trim();
    const line = decl.source?.start?.line;
    if (targetsContainer && prop === "display" && FLEX_GRID_RE.test(value)) {
      add(
        "IMAGE_CONTAINER_FLEX_GRID",
        `Image container (${label}) uses display: ${value}, which can cause multi-column pagination overlap in paginated readers`,
        line,
      );
    }
    if (
      targetsContainer &&
      HEIGHT_PROP_RE.test(prop) &&
      VIEWPORT_UNIT_RE.test(value)
    ) {
      add(
        "IMAGE_CONTAINER_VIEWPORT_HEIGHT",
        `Image container (${label}) sets ${prop}: ${value} with viewport units, which mismatches paginated column height and can overlap or clip content`,
        line,
      );
    }
    if (
      (targetsImage || targetsContainer) &&
      (prop === "transform" || prop === "-webkit-transform") &&
      hasNonZeroRotation(value)
    ) {
      hasRotation = true;
      add(
        "IMAGE_ROTATION_TRANSFORM",
        `Image layout (${label}) applies CSS rotation (${prop}: ${value}), which can clip or overlap content in paginated readers`,
        line,
      );
    }
  }
  if (targetsImage && hasCrossAxisViewportSizing(decls)) {
    hasRotation = true;
    add(
      "IMAGE_ROTATION_TRANSFORM",
      `Image layout (${label}) swaps width/height viewport axes (vh/vw), indicating a rotation hack that breaks paginated readers`,
      decls[0]?.source?.start?.line,
    );
  }
  return hasRotation;
}

type HazardAdder = (
  code: ImageLayoutHazardCode,
  message: string,
  line?: number,
) => void;

interface DocumentContextCollector {
  imageElements: ElementSignature[];
  imageAncestors: ElementSignature[];
  seenImages: Set<string>;
  seenAncestors: Set<string>;
  inlineStyles: { source: string; css: string }[];
  inlineScripts: { source: string; code: string }[];
}

function pushUniqueSignature(
  sig: ElementSignature,
  list: ElementSignature[],
  seen: Set<string>,
): void {
  const sortedClasses = [...sig.classes].sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  const key = `${sig.tag}#${sig.id}.${sortedClasses.join(".")}`;
  if (!seen.has(key)) {
    seen.add(key);
    list.push(sig);
  }
}

function collectInlineStylesAndScripts(
  source: string,
  doc: Document,
  state: DocumentContextCollector,
): void {
  for (const styleEl of elements(doc, "style", NS.xhtml)) {
    const css = styleEl.textContent ?? "";
    if (css.trim()) state.inlineStyles.push({ source, css });
  }
  for (const scriptEl of elements(doc, "script", NS.xhtml)) {
    if (!attr(scriptEl, "src") && scriptEl.textContent?.trim()) {
      state.inlineScripts.push({ source, code: scriptEl.textContent });
    }
  }
}

function collectMediaAncestors(
  media: Element,
  source: string,
  state: DocumentContextCollector,
  add: HazardAdder,
): void {
  let parent = media.parentNode;
  while (parent?.nodeType === 1) {
    const el = parent as Element;
    const tag = (el.localName ?? "").toLowerCase();
    if (tag === "body" || tag === "html") break;
    const ancestorSig = elementSignature(el);
    pushUniqueSignature(ancestorSig, state.imageAncestors, state.seenAncestors);
    const parentStyle = attr(el, "style");
    if (parentStyle.trim()) {
      inspectInlineStyle(
        parentStyle,
        source,
        `<${ancestorSig.tag} style>`,
        false,
        add,
      );
    }
    parent = el.parentNode;
  }
}

function collectDocumentMedia(
  source: string,
  doc: Document,
  state: DocumentContextCollector,
  add: HazardAdder,
): void {
  const mediaNodes = [
    ...elements(doc, "img", NS.xhtml),
    ...elements(doc, "svg"),
  ];
  for (const media of mediaNodes) {
    const sig = elementSignature(media);
    pushUniqueSignature(sig, state.imageElements, state.seenImages);
    const inline = attr(media, "style");
    if (inline.trim()) {
      inspectInlineStyle(inline, source, `<${sig.tag} style>`, true, add);
    }
    collectMediaAncestors(media, source, state, add);
  }
}

function collectDocumentContext(
  info: EpubInspection,
  addForSource: (source: string) => HazardAdder,
) {
  const state: DocumentContextCollector = {
    imageElements: [],
    imageAncestors: [],
    seenImages: new Set<string>(),
    seenAncestors: new Set<string>(),
    inlineStyles: [],
    inlineScripts: [],
  };

  for (const [source, doc] of info.documents) {
    const add = addForSource(source);
    collectInlineStylesAndScripts(source, doc, state);
    collectDocumentMedia(source, doc, state, add);
  }
  return {
    imageElements: state.imageElements,
    imageAncestors: state.imageAncestors,
    inlineStyles: state.inlineStyles,
    inlineScripts: state.inlineScripts,
  };
}

function inspectStylesheet(
  css: string,
  source: string,
  imageElements: readonly ElementSignature[],
  imageAncestors: readonly ElementSignature[],
  rotationClasses: Set<string>,
  add: (code: ImageLayoutHazardCode, message: string, line?: number) => void,
) {
  let root: postcss.Root;
  try {
    root = postcss.parse(css, { from: source });
  } catch {
    return;
  }
  root.walkRules((rule) => {
    const subjects = extractSubjectSelectors(rule.selector);
    if (!subjects.length) return;
    const targetsImage = subjects.some(
      (subject) =>
        subject.tag === "img" ||
        subject.tag === "svg" ||
        imageElements.some((sig) => matchesSignature(subject, sig)),
    );
    const targetsContainer = subjects.some(
      (subject) =>
        subject.tag !== "html" &&
        subject.tag !== "body" &&
        imageAncestors.some((sig) => matchesSignature(subject, sig)),
    );
    if (!targetsImage && !targetsContainer) return;
    const decls: Declaration[] = [];
    rule.walkDecls((decl) => {
      decls.push(decl);
    });
    const hasRotation = checkDeclarations(
      decls,
      rule.selector.replace(/\s+/g, " ").trim(),
      targetsImage,
      targetsContainer,
      add,
    );
    if (hasRotation && targetsImage) {
      for (const subject of subjects) {
        if (subject.tag === "img" || subject.tag === "svg") {
          for (const cls of subject.classes) rotationClasses.add(cls);
        }
      }
    }
  });
}

const JS_QUOTE_CHARS = new Set(['"', "'", "`"]);

function consumeQuotedChar(
  code: string,
  index: number,
  quote: string,
): { chunk: string; nextIndex: number; quote: string } {
  const ch = code[index]!;
  const next = code[index + 1];
  if (ch === "\\" && next !== undefined) {
    return { chunk: ch + next, nextIndex: index + 1, quote };
  }
  return { chunk: ch, nextIndex: index, quote: ch === quote ? "" : quote };
}

function skipLineComment(code: string, start: number): number {
  let i = start;
  while (i < code.length && code[i] !== "\n") i++;
  return i;
}

function skipBlockComment(code: string, start: number): number {
  let i = start + 2;
  while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) i++;
  return i + 1;
}

function stripJsComments(code: string): string {
  let out = "";
  let quote = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (quote) {
      const step = consumeQuotedChar(code, i, quote);
      out += step.chunk;
      i = step.nextIndex + 1;
      quote = step.quote;
      continue;
    }
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      i = skipLineComment(code, i) + 1;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipBlockComment(code, i) + 1;
      out += " ";
      continue;
    }
    if (JS_QUOTE_CHARS.has(ch)) quote = ch;
    out += ch;
    i++;
  }
  return out;
}

function hasPlatformImageMutation(
  rawCode: string,
  rotationClasses: ReadonlySet<string>,
): boolean {
  const code = stripJsComments(rawCode);
  if (!PLATFORM_SNIFF_RE.test(code)) return false;
  const hasDocImages = DOC_IMAGES_RE.test(code);
  const hasImageQuery = IMAGE_QUERY_RE.test(code);
  const hasTransform = TRANSFORM_MUTATION_RE.test(code);
  const hasLayoutMutation = LAYOUT_MUTATION_RE.test(code);
  const hasImageContainerClass = IMAGE_CONTAINER_CLASS_RE.test(code);
  const togglesRotationClass = [...rotationClasses].some((cls) =>
    new RegExp(
      String.raw`classList\s*\.\s*(?:add|remove|toggle)\s*\(\s*['"]${escapeRegExp(cls)}['"]`,
      "i",
    ).test(code),
  );
  return (
    (hasDocImages && hasLayoutMutation) ||
    ((hasDocImages || hasImageQuery) && hasTransform) ||
    (hasImageContainerClass && hasLayoutMutation) ||
    ((hasDocImages || hasImageQuery) && togglesRotationClass)
  );
}

/** Static, non-executing check for CSS and script patterns that break paginated image layout across readers. */
export function inspectImageLayout(info: EpubInspection): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  const addForSource =
    (source: string) =>
    (code: ImageLayoutHazardCode, message: string, line?: number) => {
      const key = `${code}|${source}|${line ?? ""}|${message}`;
      if (seen.has(key)) return;
      seen.add(key);
      diagnostics.push({
        ...diagnostic(code, message, source, EPUB, "warning"),
        ...(line !== undefined ? { line } : {}),
      });
    };

  const { imageElements, imageAncestors, inlineStyles, inlineScripts } =
    collectDocumentContext(info, addForSource);
  const rotationClasses = new Set<string>();

  for (const [source, entry] of info.entries) {
    if (!source.toLowerCase().endsWith(".css")) continue;
    inspectStylesheet(
      entry.bytes.toString("utf8"),
      source,
      imageElements,
      imageAncestors,
      rotationClasses,
      addForSource(source),
    );
  }
  for (const style of inlineStyles) {
    inspectStylesheet(
      style.css,
      style.source,
      imageElements,
      imageAncestors,
      rotationClasses,
      addForSource(style.source),
    );
  }

  const manifestTypes = new Map(
    info.manifest.map((item) => [item.path, item.mediaType.toLowerCase()]),
  );
  const scriptSources: { source: string; code: string }[] = [...inlineScripts];
  for (const [source, entry] of info.entries) {
    const mediaType = manifestTypes.get(source) ?? "";
    if (
      source.toLowerCase().endsWith(".js") ||
      mediaType.includes("javascript") ||
      mediaType.includes("ecmascript")
    ) {
      scriptSources.push({ source, code: entry.bytes.toString("utf8") });
    }
  }
  for (const script of scriptSources) {
    if (hasPlatformImageMutation(script.code, rotationClasses)) {
      addForSource(script.source)(
        "IMAGE_PLATFORM_SCRIPT",
        "Script combines user-agent/platform sniffing with image layout or rotation mutation, causing divergent image rendering across desktop and mobile/e-ink readers",
      );
    }
  }

  return diagnostics;
}
