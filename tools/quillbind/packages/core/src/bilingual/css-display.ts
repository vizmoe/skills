import type { Element } from "@xmldom/xmldom";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import type { EpubInspection } from "../epub-types.js";
import { attr } from "../xml.js";

const DEFAULT_BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "body",
  "caption",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "html",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

const BLOCKISH_DISPLAY = new Set([
  "block",
  "flex",
  "grid",
  "table",
  "table-row",
  "table-cell",
  "list-item",
  "flow-root",
]);

interface SimpleDisplayRule {
  tag?: string;
  classes: string[];
  display: string;
}

export interface BookDisplayProfile {
  rules: SimpleDisplayRule[];
}

function isScreenUnconditionalMedia(params: string): boolean {
  const lowered = params.trim().toLowerCase();
  if (!lowered) return true;
  return lowered.split(",").some((alt) => {
    const trimmed = alt.trim();
    if (!trimmed) return false;
    const negated = trimmed.startsWith("not ");
    const core = negated ? trimmed.slice(4).trim() : trimmed;
    if (/^(?:only\s+)?(?:screen|all)$/u.test(core)) return !negated;
    if (/\b(?:print|speech|aural)\b/u.test(core)) return negated;
    return false;
  });
}

export function extractBookDisplayProfile(
  info: EpubInspection,
): BookDisplayProfile {
  const rules: SimpleDisplayRule[] = [];
  for (const item of info.manifest) {
    if (item.mediaType !== "text/css") continue;
    const entry = info.entries.get(item.path);
    if (!entry) continue;
    let tree;
    try {
      tree = postcss.parse(entry.bytes.toString("utf8"), { from: item.path });
    } catch {
      continue;
    }
    tree.walkRules((rule) => {
      if (
        rule.parent?.type === "atrule" &&
        rule.parent.name.toLowerCase() === "media" &&
        !isScreenUnconditionalMedia(rule.parent.params)
      ) {
        return;
      }
      let display: string | undefined;
      rule.walkDecls("display", (decl) => {
        display = decl.value.trim().toLowerCase();
      });
      if (!display) return;
      try {
        selectorParser((selectors) => {
          selectors.each((sel) => {
            if (sel.nodes.some((n) => n.type === "combinator")) return;
            let tag: string | undefined;
            const classes: string[] = [];
            for (const node of sel.nodes) {
              if (node.type === "tag") tag = node.value.toLowerCase();
              else if (node.type === "class") classes.push(node.value);
              else return;
            }
            if (tag || classes.length) {
              rules.push({ tag, classes, display: display! });
            }
          });
        }).processSync(rule.selector);
      } catch {
        // Ignore unparseable selector syntax in source EPUB CSS.
      }
    });
  }
  return { rules };
}

function inlineStyleDisplay(el: Element): string | undefined {
  const style = attr(el, "style");
  if (!style) return undefined;
  const match = /(?:^|;)\s*display\s*:\s*([\w-]+)/iu.exec(style);
  return match ? match[1].toLowerCase() : undefined;
}

function resolvedDisplay(
  el: Element,
  profile: BookDisplayProfile,
): string | undefined {
  const inline = inlineStyleDisplay(el);
  if (inline) return inline;
  const tag = (el.localName ?? "").toLowerCase();
  const classSet = new Set(attr(el, "class").split(/\s+/u).filter(Boolean));
  let matched: string | undefined;
  for (const rule of profile.rules) {
    if (rule.tag && rule.tag !== tag) continue;
    if (rule.classes.some((c) => !classSet.has(c))) continue;
    matched = rule.display;
  }
  return matched;
}

export function isBlockElement(
  el: Element,
  profile: BookDisplayProfile,
): boolean {
  const display = resolvedDisplay(el, profile);
  if (display === "none") return false;
  if (display) return BLOCKISH_DISPLAY.has(display);
  return DEFAULT_BLOCK_TAGS.has((el.localName ?? "").toLowerCase());
}

export function isHiddenElement(
  el: Element,
  profile: BookDisplayProfile,
): boolean {
  if (el.hasAttribute("hidden")) return true;
  return resolvedDisplay(el, profile) === "none";
}
