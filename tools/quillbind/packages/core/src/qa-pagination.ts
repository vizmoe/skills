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
  const metrics = await page.evaluate(
    ({ vertical, forcedColWidth, allowSourceHidden }) => {
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
      );
      let hiddenText = 0,
        fragments = 0;
      const textRects: DOMRect[] = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (
          !node.textContent?.trim() ||
          ["STYLE", "SCRIPT", "NOSCRIPT"].includes(
            node.parentElement?.tagName ?? "",
          )
        )
          continue;
        let intentionallyHidden = false;
        for (
          let cur = node.parentElement;
          cur && cur !== document.body;
          cur = cur.parentElement
        ) {
          if (
            cur.hasAttribute("hidden") ||
            (allowSourceHidden && getComputedStyle(cur).display === "none")
          ) {
            intentionallyHidden = true;
            break;
          }
        }
        if (intentionallyHidden) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const visible = Array.from(range.getClientRects()).filter(
          (r) => r.width > 0 && r.height > 0,
        );
        fragments += visible.length;
        if (!visible.length) hiddenText++;
        else textRects.push(...visible);
      }
      const images = Array.from(document.images);
      const visibleImages: {
        rect: DOMRect;
        isInline: boolean;
      }[] = [];
      let hiddenImages = 0;
      for (const image of images) {
        const rect = image.getBoundingClientRect();
        const style = getComputedStyle(image);
        const hidden =
          !image.complete ||
          !image.naturalWidth ||
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number(style.opacity) === 0 ||
          rect.width === 0 ||
          rect.height === 0;
        if (hidden) {
          hiddenImages++;
          continue;
        }
        const fontSize = Number.parseFloat(style.fontSize) || 16;
        visibleImages.push({
          rect,
          isInline: style.display === "inline" && rect.height <= fontSize * 2.2,
        });
      }

      let imageOverlaps = 0;
      for (let i = 0; i < visibleImages.length; i++) {
        const img = visibleImages[i]!;
        const minOverlap = img.isInline ? 4 : 2;
        const minArea = img.isInline ? 25 : 16;
        let overlapped = false;
        for (const tr of textRects) {
          const ox =
            Math.min(img.rect.right, tr.right) -
            Math.max(img.rect.left, tr.left);
          const oy =
            Math.min(img.rect.bottom, tr.bottom) -
            Math.max(img.rect.top, tr.top);
          if (ox > minOverlap && oy > minOverlap && ox * oy >= minArea) {
            overlapped = true;
            break;
          }
        }
        if (!overlapped) {
          for (let j = 0; j < visibleImages.length; j++) {
            if (i === j) continue;
            const other = visibleImages[j]!.rect;
            const ox =
              Math.min(img.rect.right, other.right) -
              Math.max(img.rect.left, other.left);
            const oy =
              Math.min(img.rect.bottom, other.bottom) -
              Math.max(img.rect.top, other.top);
            if (ox > 2 && oy > 2 && ox * oy >= 16) {
              overlapped = true;
              break;
            }
          }
        }
        if (overlapped) imageOverlaps++;
      }

      let clippedImages = 0;
      if (!vertical) {
        const bodyRect = document.body.getBoundingClientRect();
        const bodyStyle = getComputedStyle(document.body);
        const padLeft = Number.parseFloat(bodyStyle.paddingLeft) || 0;
        const padRight = Number.parseFloat(bodyStyle.paddingRight) || 0;
        const contentWidth = Math.max(1, bodyRect.width - padLeft - padRight);
        const rawColW = Number.parseFloat(bodyStyle.columnWidth);
        const rawColCount = Number.parseInt(bodyStyle.columnCount, 10);
        const parsedGap = Number.parseFloat(bodyStyle.columnGap);
        const rawGap = Number.isFinite(parsedGap)
          ? parsedGap
          : Number.parseFloat(bodyStyle.fontSize) || 16;
        let colWidth = forcedColWidth ?? contentWidth;
        if (!forcedColWidth) {
          if (Number.isFinite(rawColW) && rawColW > 0) {
            let count = Math.max(
              1,
              Math.floor((contentWidth + rawGap) / (rawColW + rawGap)),
            );
            if (Number.isFinite(rawColCount) && rawColCount >= 1) {
              count = Math.min(rawColCount, count);
            }
            colWidth = (contentWidth - rawGap * (count - 1)) / count;
          } else if (Number.isFinite(rawColCount) && rawColCount >= 1) {
            colWidth = Math.max(
              0,
              (contentWidth - rawGap * (rawColCount - 1)) / rawColCount,
            );
          }
        }
        for (const img of visibleImages) {
          if (
            img.rect.width > colWidth + 2 ||
            img.rect.left < bodyRect.left - 2 ||
            img.rect.top < bodyRect.top - 2 ||
            img.rect.bottom > bodyRect.bottom + 2
          ) {
            clippedImages++;
          }
        }
      }

      return {
        hiddenText,
        fragments,
        images: images.length,
        hiddenImages,
        imageOverlaps,
        clippedImages,
      };
    },
    {
      vertical: isVertical,
      forcedColWidth: explicitColumnWidth,
      allowSourceHidden: preserveSourceStyles,
    },
  );
  return { paginatedText, metrics };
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
