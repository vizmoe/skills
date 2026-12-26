import type { Page } from "@playwright/test";
import type { Document as XmlDocument } from "@xmldom/xmldom";
import type { Diagnostic } from "./model.js";
import { elements, NS } from "./xml.js";
import { diagnostic } from "./errors.js";
import { ready } from "./qa-ready.js";

export interface PaginationMetrics {
  hiddenText: number;
  fragments: number;
  images: number;
  hiddenImages: number;
  imageOverlaps?: number;
  clippedImages?: number;
}

export function paginationPreservesContent(
  expectedText: string | null | undefined,
  actualText: string | null,
  metrics: PaginationMetrics,
) {
  return (
    actualText === expectedText &&
    metrics.hiddenText === 0 &&
    metrics.hiddenImages === 0 &&
    (metrics.imageOverlaps ?? 0) === 0 &&
    (metrics.clippedImages ?? 0) === 0 &&
    (expectedText?.trim() ? metrics.fragments > 0 : metrics.images > 0)
  );
}

interface PaginationRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

interface RawPaginationImage {
  complete: boolean;
  naturalWidth: number;
  display: string;
  visibility: string;
  opacity: string;
  fontSize: string;
  rect: PaginationRect;
}

interface VisiblePaginationImage {
  rect: PaginationRect;
  isInline: boolean;
}

interface RawBodyBox {
  left: number;
  top: number;
  bottom: number;
  width: number;
  paddingLeft: string;
  paddingRight: string;
  columnWidth: string;
  columnCount: string;
  columnGap: string;
  fontSize: string;
}

function browserCollectPaginationText(allowSourceHidden: boolean): {
  hiddenText: number;
  fragments: number;
  textRects: PaginationRect[];
} {
  type ClipLayer = {
    x: boolean;
    y: boolean;
    rects: PaginationRect[];
  };
  const hiddenElements = new Set<Element | null>();
  const clipMap = new Map<Element, ClipLayer[]>();
  for (const el of Array.from(document.body.querySelectorAll("*"))) {
    const parent = el.parentElement;
    const style = getComputedStyle(el);
    if (
      hiddenElements.has(parent) ||
      el.hasAttribute("hidden") ||
      (allowSourceHidden && style.display === "none")
    ) {
      hiddenElements.add(el);
      continue;
    }
    const parentClips = parent ? clipMap.get(parent) : undefined;
    const clipX = style.overflowX !== "visible";
    const clipY = style.overflowY !== "visible";
    if (clipX || clipY) {
      const rects = Array.from(el.getClientRects())
        .filter((r) => r.width * r.height > 0)
        .map((r) => ({
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        }));
      clipMap.set(
        el,
        parentClips
          ? [...parentClips, { x: clipX, y: clipY, rects }]
          : [{ x: clipX, y: clipY, rects }],
      );
    } else if (parentClips) {
      clipMap.set(el, parentClips);
    }
  }
  const excludedTags = new Set(["STYLE", "SCRIPT", "NOSCRIPT"]);
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let hiddenText = 0;
  let fragments = 0;
  const textRects: PaginationRect[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const parent = node.parentElement;
    // Unicode zero-width format controls and invisible MathML operators (e.g. U+2061 FUNCTION APPLICATION)
    // legitimately produce zero-area client rects and are not lost content.
    const visibleText = (node.textContent ?? "")
      .replace(/[\u200B-\u200D\u2060-\u2064\uFEFF]/gu, "")
      .trim();
    if (
      !visibleText ||
      excludedTags.has(parent?.tagName ?? "") ||
      hiddenElements.has(parent)
    ) {
      continue;
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    const visible = Array.from(range.getClientRects())
      .filter((r) => r.width * r.height > 0)
      .map((r) => ({
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      }));
    fragments += visible.length;
    if (!visible.length) {
      hiddenText++;
      continue;
    }
    const clips = parent ? clipMap.get(parent) : undefined;
    if (!clips) {
      textRects.push(...visible);
      continue;
    }
    let clipped = visible;
    for (const layer of clips) {
      const next: PaginationRect[] = [];
      for (const cur of clipped) {
        for (const box of layer.rects) {
          const left = layer.x ? Math.max(cur.left, box.left) : cur.left;
          const right = layer.x ? Math.min(cur.right, box.right) : cur.right;
          const top = layer.y ? Math.max(cur.top, box.top) : cur.top;
          const bottom = layer.y
            ? Math.min(cur.bottom, box.bottom)
            : cur.bottom;
          if (right > left && bottom > top) {
            next.push({
              left,
              right,
              top,
              bottom,
              width: right - left,
              height: bottom - top,
            });
          }
        }
      }
      clipped = next;
      if (!clipped.length) break;
    }
    textRects.push(...clipped);
  }
  return { hiddenText, fragments, textRects };
}

function browserCollectPaginationImages(): {
  total: number;
  rawImages: RawPaginationImage[];
} {
  const images = Array.from(document.images);
  return {
    total: images.length,
    rawImages: images.map((image) => {
      const rect = image.getBoundingClientRect();
      const style = getComputedStyle(image);
      return {
        complete: image.complete,
        naturalWidth: image.naturalWidth,
        display: style.display,
        visibility: style.visibility,
        opacity: style.opacity,
        fontSize: style.fontSize,
        rect: {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        },
      };
    }),
  };
}

function browserCollectPaginationBodyBox(): RawBodyBox {
  const bodyRect = document.body.getBoundingClientRect();
  const bodyStyle = getComputedStyle(document.body);
  return {
    left: bodyRect.left,
    top: bodyRect.top,
    bottom: bodyRect.bottom,
    width: bodyRect.width,
    paddingLeft: bodyStyle.paddingLeft,
    paddingRight: bodyStyle.paddingRight,
    columnWidth: bodyStyle.columnWidth,
    columnCount: bodyStyle.columnCount,
    columnGap: bodyStyle.columnGap,
    fontSize: bodyStyle.fontSize,
  };
}

function isHiddenPaginationImage(image: RawPaginationImage): boolean {
  return (
    !image.complete ||
    !image.naturalWidth ||
    image.display === "none" ||
    image.visibility === "hidden" ||
    Number(image.opacity) === 0 ||
    image.rect.width === 0 ||
    image.rect.height === 0
  );
}

function classifyPaginationImages(rawImages: readonly RawPaginationImage[]): {
  hiddenImages: number;
  visibleImages: VisiblePaginationImage[];
} {
  const visibleImages: VisiblePaginationImage[] = [];
  let hiddenImages = 0;
  for (const image of rawImages) {
    if (isHiddenPaginationImage(image)) {
      hiddenImages++;
      continue;
    }
    const fontSize = Number.parseFloat(image.fontSize) || 16;
    visibleImages.push({
      rect: image.rect,
      isInline:
        image.display === "inline" && image.rect.height <= fontSize * 2.2,
    });
  }
  return { hiddenImages, visibleImages };
}

function paginationRectsOverlap(
  a: PaginationRect,
  b: PaginationRect,
  minOverlap: number,
  minArea: number,
): boolean {
  const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return ox > minOverlap && oy > minOverlap && ox * oy >= minArea;
}

function countPaginationImageOverlaps(
  visibleImages: readonly VisiblePaginationImage[],
  textRects: readonly PaginationRect[],
): number {
  let imageOverlaps = 0;
  for (const [i, img] of visibleImages.entries()) {
    const minOverlap = img.isInline ? 4 : 2;
    const minArea = img.isInline ? 25 : 16;
    const overlapsText = textRects.some((tr) =>
      paginationRectsOverlap(img.rect, tr, minOverlap, minArea),
    );
    const overlapsImage =
      !overlapsText &&
      visibleImages.some(
        (other, j) =>
          i !== j && paginationRectsOverlap(img.rect, other.rect, 2, 16),
      );
    if (overlapsText || overlapsImage) imageOverlaps++;
  }
  return imageOverlaps;
}

function resolvePaginationColumnWidth(
  body: RawBodyBox,
  forcedColWidth?: number,
): number {
  const padLeft = Number.parseFloat(body.paddingLeft) || 0;
  const padRight = Number.parseFloat(body.paddingRight) || 0;
  const contentWidth = Math.max(1, body.width - padLeft - padRight);
  if (forcedColWidth) return forcedColWidth;
  const rawColW = Number.parseFloat(body.columnWidth);
  const rawColCount = Number.parseInt(body.columnCount, 10);
  const parsedGap = Number.parseFloat(body.columnGap);
  const rawGap = Number.isFinite(parsedGap)
    ? parsedGap
    : Number.parseFloat(body.fontSize) || 16;
  const hasColCount = Number.isFinite(rawColCount) && rawColCount >= 1;
  if (Number.isFinite(rawColW) && rawColW > 0) {
    const naturalCount = Math.max(
      1,
      Math.floor((contentWidth + rawGap) / (rawColW + rawGap)),
    );
    const count = hasColCount
      ? Math.min(rawColCount, naturalCount)
      : naturalCount;
    return (contentWidth - rawGap * (count - 1)) / count;
  }
  if (hasColCount) {
    return Math.max(
      0,
      (contentWidth - rawGap * (rawColCount - 1)) / rawColCount,
    );
  }
  return contentWidth;
}

function countClippedPaginationImages(
  visibleImages: readonly VisiblePaginationImage[],
  body: RawBodyBox | null,
  forcedColWidth?: number,
): number {
  if (!body) return 0;
  const colWidth = resolvePaginationColumnWidth(body, forcedColWidth);
  let clippedImages = 0;
  for (const img of visibleImages) {
    if (
      img.rect.width > colWidth + 2 ||
      img.rect.left < body.left - 2 ||
      img.rect.top < body.top - 2 ||
      img.rect.bottom > body.bottom + 2
    ) {
      clippedImages++;
    }
  }
  return clippedImages;
}

async function measurePaginationPass(
  page: Page,
  {
    name,
    origin,
    viewport,
    style,
    explicitColumnWidth,
    preserveSourceStyles = false,
    navigate = true,
  }: {
    name: string;
    origin: string;
    viewport: { width: number; height: number };
    style: string;
    explicitColumnWidth?: number;
    preserveSourceStyles?: boolean;
    navigate?: boolean;
  },
) {
  await page.setViewportSize(viewport);
  if (navigate) await page.goto(`${origin}/${name}`);
  const isVertical = await page.evaluate(() => {
    const htmlMode = getComputedStyle(document.documentElement).writingMode;
    const bodyMode = getComputedStyle(document.body).writingMode;
    return (
      htmlMode.startsWith("vertical") ||
      bodyMode.startsWith("vertical") ||
      Array.from(document.body.children).some((el) =>
        getComputedStyle(el).writingMode.startsWith("vertical"),
      )
    );
  });
  await page.evaluate(
    ({ css, apply }) => {
      let el = document.getElementById("__quillbind_qa_pagination");
      if (!apply) {
        el?.remove();
        return;
      }
      if (!el) {
        el = document.createElement("style");
        el.id = "__quillbind_qa_pagination";
        (document.head ?? document.documentElement).appendChild(el);
      }
      el.textContent = css;
      window.scrollTo(0, 0);
    },
    { css: style, apply: !isVertical },
  );
  await ready(
    page,
    navigate ? undefined : { settledFrames: 1, skipMediaDecode: true },
  );
  const paginatedText = await page.locator("body").textContent();
  const [textData, imageData, bodyBox] = await Promise.all([
    page.evaluate(browserCollectPaginationText, preserveSourceStyles),
    page.evaluate(browserCollectPaginationImages),
    isVertical
      ? Promise.resolve<RawBodyBox | null>(null)
      : page.evaluate(browserCollectPaginationBodyBox),
  ]);
  const { hiddenImages, visibleImages } = classifyPaginationImages(
    imageData.rawImages,
  );
  const imageOverlaps = countPaginationImageOverlaps(
    visibleImages,
    textData.textRects,
  );
  const clippedImages = countClippedPaginationImages(
    visibleImages,
    bodyBox,
    explicitColumnWidth,
  );
  return {
    paginatedText,
    metrics: {
      hiddenText: textData.hiddenText,
      fragments: textData.fragments,
      images: imageData.total,
      hiddenImages,
      imageOverlaps,
      clippedImages,
    },
  };
}

export async function checkPagination(
  page: Page,
  packagedDocument: XmlDocument,
  {
    name,
    origin,
    preserveSourceStyles = false,
  }: { name: string; origin: string; preserveSourceStyles?: boolean },
) {
  const diagnostics: Diagnostic[] = [];
  const expectedText = elements(packagedDocument, "body", NS.xhtml)[0]
    ?.textContent;
  // Exercise both tablet multi-column and mobile/e-ink single-column CSS pagination.
  const desktop = await measurePaginationPass(page, {
    name,
    origin,
    viewport: { width: 768, height: 844 },
    style: "body { column-width: 22em; column-gap: 2em; height: 40em; }",
    preserveSourceStyles,
  });
  const mobile = await measurePaginationPass(page, {
    name,
    origin,
    viewport: { width: 390, height: 844 },
    style:
      "html, body { margin: 0 !important; } body { box-sizing: border-box !important; column-width: 350px !important; column-gap: 40px !important; column-fill: auto !important; height: 40em !important; padding: 0 20px !important; }",
    explicitColumnWidth: 350,
    preserveSourceStyles,
    navigate: false,
  });
  await page.evaluate(() => {
    document.getElementById("__quillbind_qa_pagination")?.remove();
  });

  const pagination = {
    hiddenText: Math.max(desktop.metrics.hiddenText, mobile.metrics.hiddenText),
    fragments: Math.min(desktop.metrics.fragments, mobile.metrics.fragments),
    images: desktop.metrics.images,
    hiddenImages: Math.max(
      desktop.metrics.hiddenImages,
      mobile.metrics.hiddenImages,
    ),
    imageOverlaps: desktop.metrics.imageOverlaps + mobile.metrics.imageOverlaps,
    clippedImages: desktop.metrics.clippedImages + mobile.metrics.clippedImages,
  };
  const desktopPreserved = paginationPreservesContent(
    expectedText,
    desktop.paginatedText,
    {
      ...desktop.metrics,
      imageOverlaps: 0,
      clippedImages: 0,
    },
  );
  const mobilePreserved = paginationPreservesContent(
    expectedText,
    mobile.paginatedText,
    {
      ...mobile.metrics,
      imageOverlaps: 0,
      clippedImages: 0,
    },
  );
  if (!desktopPreserved || !mobilePreserved)
    diagnostics.push(
      diagnostic("QA_PAGINATION", "Pagination lost content", name),
    );
  if (pagination.imageOverlaps > 0)
    diagnostics.push(
      diagnostic(
        "QA_IMAGE_OVERLAP",
        "Paginated image overlaps text or another image",
        name,
      ),
    );
  if (pagination.clippedImages > 0)
    diagnostics.push(
      diagnostic(
        "QA_IMAGE_CLIP",
        "Paginated image overflows or clips outside its column bounds",
        name,
      ),
    );
  const paginationPass =
    desktopPreserved &&
    mobilePreserved &&
    pagination.imageOverlaps === 0 &&
    pagination.clippedImages === 0;
  const testCase = {
    document: name,
    mode: "pagination",
    status: paginationPass ? "pass" : "fail",
    metrics: pagination,
  };
  return { diagnostics, case: testCase };
}
