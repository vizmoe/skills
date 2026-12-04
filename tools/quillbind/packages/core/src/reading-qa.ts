import fs from "node:fs/promises";
import path from "node:path";
import { chromium, type Page } from "@playwright/test";
import type { EpubInspection } from "./epub.js";
import { browserPath, serveEpub } from "./qa-environment.js";
import { elements, NS } from "./xml.js";
import { checkAbort, fail } from "./errors.js";
import { json } from "./json.js";
import { sha256 } from "./hash.js";

export interface ReadingIssue {
  resource: string;
  code: string;
  message: string;
}

interface ReadingCheck {
  resource: string;
  expectedText: string;
  mode: "default" | "large" | "dark" | "paginated";
}

function selectReadingDocuments(info: EpubInspection) {
  const all = [
    ...new Set(
      info.spine
        .map((id) => info.manifest.find((m) => m.id === id)?.path)
        .filter((p): p is string => Boolean(p && info.documents.has(p))),
    ),
  ];
  if (!all.length) fail("SPINE_INVALID", "No readable spine documents");
  const selected = new Set<string>([all[0], all.at(-1)!]);
  const main = all.find(
    (p) =>
      (elements(info.documents.get(p)!, "body", NS.xhtml)[0]?.textContent
        ?.length ?? 0) > 2000,
  );
  const illustrated = all.find(
    (p) => elements(info.documents.get(p)!, "img").length > 0,
  );
  const illustratedChapter = all.find((p) => {
    const doc = info.documents.get(p)!;
    return (
      elements(doc, "img").length > 0 &&
      (elements(doc, "body", NS.xhtml)[0]?.textContent?.trim().length ?? 0) >
        200
    );
  });
  if (main) selected.add(main);
  if (illustrated) selected.add(illustrated);
  if (illustratedChapter) selected.add(illustratedChapter);
  for (let i = 1; i <= 4; i++)
    selected.add(all[Math.floor(((all.length - 1) * i) / 5)]);
  for (const item of info.manifest.filter((m) => m.properties.includes("nav")))
    selected.add(item.path);
  return { all, selected };
}

function readingModeStyle(mode: ReadingCheck["mode"]): string | undefined {
  if (mode === "large")
    return "html {font-size:200%!important} body,p,li {font-family:serif!important;line-height:1.8!important}";
  if (mode === "dark")
    return "html,body {color:#eee!important;background:#111!important;color-scheme:dark}";
  if (mode === "paginated")
    return "body {column-width:22em!important;column-gap:2em!important;height:40em!important}";
  return undefined;
}

async function runReadingCheck(
  page: Page,
  check: ReadingCheck,
  options: {
    origin: string;
    output: string;
    signal?: AbortSignal;
    issues: ReadingIssue[];
    cases: unknown[];
  },
) {
  checkAbort(options.signal);
  const { resource, expectedText, mode } = check;
  const width = mode === "large" ? 320 : mode === "paginated" ? 768 : 390;
  await page.setViewportSize({ width, height: 844 });
  await page.goto(`${options.origin}/${resource}`, {
    waitUntil: "load",
    timeout: 30000,
  });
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
  const style =
    mode === "paginated" && isVertical ? undefined : readingModeStyle(mode);
  if (style) await page.addStyleTag({ content: style });
  await page.evaluate(() => document.fonts.ready);
  const metrics = await page.evaluate(
    ({ expected, paginated, vertical }) => {
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
      );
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
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of Array.from(range.getClientRects())) {
          if (rect.width > 0 && rect.height > 0) textRects.push(rect);
        }
      }
      const images = Array.from(document.images);
      const missingImages = images
        .filter((image) => !image.complete || image.naturalWidth === 0)
        .map((image) => image.getAttribute("src"));
      const visibleImages = images
        .map((image) => {
          const rect = image.getBoundingClientRect();
          const cs = getComputedStyle(image);
          const fontSize = Number.parseFloat(cs.fontSize) || 16;
          return {
            ok:
              image.complete &&
              image.naturalWidth > 0 &&
              cs.display !== "none" &&
              cs.visibility !== "hidden" &&
              Number(cs.opacity) > 0 &&
              rect.width > 0 &&
              rect.height > 0,
            rect,
            isInline: cs.display === "inline" && rect.height <= fontSize * 2.2,
          };
        })
        .filter((entry) => entry.ok);

      let imageOverlaps = 0;
      for (let i = 0; i < visibleImages.length; i++) {
        const img = visibleImages[i]!;
        const minOverlap = img.isInline ? 4 : 2;
        const minArea = img.isInline ? 25 : 16;
        const hitsText = textRects.some((tr) => {
          const ox =
            Math.min(img.rect.right, tr.right) -
            Math.max(img.rect.left, tr.left);
          const oy =
            Math.min(img.rect.bottom, tr.bottom) -
            Math.max(img.rect.top, tr.top);
          return ox > minOverlap && oy > minOverlap && ox * oy >= minArea;
        });
        const hitsImage = visibleImages.some((other, j) => {
          if (i === j) return false;
          const ox =
            Math.min(img.rect.right, other.rect.right) -
            Math.max(img.rect.left, other.rect.left);
          const oy =
            Math.min(img.rect.bottom, other.rect.bottom) -
            Math.max(img.rect.top, other.rect.top);
          return ox > 2 && oy > 2 && ox * oy >= 16;
        });
        if (hitsText || hitsImage) imageOverlaps++;
      }

      let clippedImages = 0;
      if (!vertical) {
        if (paginated) {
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
          let colWidth = contentWidth;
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
          for (const img of visibleImages) {
            if (
              img.rect.width > colWidth + 2 ||
              img.rect.left < bodyRect.left - 2 ||
              img.rect.top < bodyRect.top - 2 ||
              img.rect.bottom > bodyRect.bottom + 2
            )
              clippedImages++;
          }
        } else {
          for (const img of visibleImages) {
            if (img.rect.left < -2 || img.rect.right > innerWidth + 2)
              clippedImages++;
          }
        }
      }

      return {
        textPreserved:
          (document.body.textContent ?? "")
            .normalize("NFC")
            .replace(/\s+/g, " ")
            .trim() === expected.normalize("NFC").replace(/\s+/g, " ").trim(),
        missingImages,
        overflow:
          paginated || vertical
            ? false
            : document.documentElement.scrollWidth > innerWidth + 2,
        imageOverlaps,
        clippedImages,
        content: Boolean(
          document.body.textContent?.trim() ||
          document.querySelector("img,svg image"),
        ),
      };
    },
    {
      expected: expectedText,
      paginated: mode === "paginated",
      vertical: isVertical,
    },
  );
  const checks = [
    ["TEXT_CHANGED", !metrics.textPreserved],
    ["IMAGE_MISSING", metrics.missingImages.length > 0],
    ["HORIZONTAL_OVERFLOW", metrics.overflow],
    ["IMAGE_OVERLAP", metrics.imageOverlaps > 0],
    ["IMAGE_CLIP", metrics.clippedImages > 0],
    ["EMPTY_PAGE", !metrics.content],
  ] as const;
  for (const [code, failed] of checks) {
    if (!failed) continue;
    const suffix =
      code === "IMAGE_MISSING" ? " " + metrics.missingImages.join(", ") : "";
    options.issues.push({
      resource,
      code,
      message: `${mode}: ${code}${suffix}`,
    });
  }
  const screenshot = `${sha256(resource).slice(0, 12)}-${mode}.png`;
  await page.screenshot({ path: path.join(options.output, screenshot) });
  options.cases.push({ resource, mode, width, ...metrics, screenshot });
}

/** A bounded reading smoke test; deliberately does not claim the full publication QA gate. */
export async function readingQa(
  info: EpubInspection,
  output: string,
  signal?: AbortSignal,
) {
  const { all, selected } = selectReadingDocuments(info);
  const issues: ReadingIssue[] = [];
  const cases: unknown[] = [];
  await fs.mkdir(output, { recursive: true });
  const browser = await chromium.launch({
    executablePath: await browserPath(),
    headless: true,
  });
  const browserVersion = browser.version();
  let server: Awaited<ReturnType<typeof serveEpub>> | undefined;
  const onAbort = () => {
    void browser.close().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    server = await serveEpub(info);
    const { origin } = server;
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin
        ? route.continue()
        : route.abort(),
    );
    const page = await context.newPage();
    const checks: ReadingCheck[] = [];
    for (const resource of selected) {
      const packaged = info.documents.get(resource);
      if (!packaged) continue;
      const expectedText =
        elements(packaged, "body", NS.xhtml)[0]?.textContent ?? "";
      for (const mode of ["default", "large", "dark", "paginated"] as const)
        checks.push({ resource, expectedText, mode });
    }
    let chain = Promise.resolve();
    for (const check of checks)
      chain = chain.then(() =>
        runReadingCheck(page, check, { origin, output, signal, issues, cases }),
      );
    await chain;
    await context.close();
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await Promise.allSettled([browser.close(), server?.close()]);
  }
  const report = {
    status: issues.length ? "findings" : "pass",
    scope: "sampled-reading-smoke-test",
    artifactSha256: info.sha256,
    browser: browserVersion,
    totalDocuments: all.length,
    sampledDocuments: [...selected],
    cases,
    issues,
    fullPublicationQa: "not-run",
    accessibilityCertification: false,
  };
  await json(path.join(output, "report.json"), report);
  return report;
}
