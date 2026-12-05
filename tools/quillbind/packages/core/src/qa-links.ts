import type { Page } from "@playwright/test";
import { checkAbort, diagnostic } from "./errors.js";
import type { Diagnostic } from "./model.js";
import { ready } from "./qa-ready.js";
import { externalHyperlink } from "./hyperlinks.js";

async function checkInternalLink(
  page: Page,
  ref: { href: string },
  name: string,
  origin: string,
  signal: AbortSignal | undefined,
  diagnostics: Diagnostic[],
  preserveSourceStyles: boolean,
  checkedDestinations: Map<string, boolean>,
) {
  checkAbort(signal);
  const destination = new URL(ref.href, `${origin}/${name}`);
  const cached = checkedDestinations.get(destination.href);
  if (cached !== undefined) {
    if (!cached)
      diagnostics.push(
        diagnostic("QA_LINK_TARGET", "Navigation target is not visible", name),
      );
    return;
  }
  await page.goto(destination.href, { waitUntil: "load" });
  await ready(page);
  if (!destination.hash) {
    checkedDestinations.set(destination.href, true);
    return;
  }
  const visible = await page.evaluate(
    ({ id, allowSourceHidden }) => {
      const element = document.getElementById(id);
      if (!element) return false;
      if (element.getAttribute("epub:type") === "pagebreak") return true;
      if (allowSourceHidden && getComputedStyle(element).display === "none")
        return true;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    },
    {
      id: decodeURIComponent(destination.hash.slice(1)),
      allowSourceHidden: preserveSourceStyles,
    },
  );
  checkedDestinations.set(destination.href, visible);
  if (!visible)
    diagnostics.push(
      diagnostic("QA_LINK_TARGET", "Navigation target is not visible", name),
    );
}

async function checkFootnoteLink(
  page: Page,
  ref: { id: string; href: string },
  name: string,
  origin: string,
  signal: AbortSignal | undefined,
  diagnostics: Diagnostic[],
  preserveSourceStyles: boolean,
) {
  checkAbort(signal);
  const sourceUrl = new URL(`${origin}/${name}`);
  const destUrl = new URL(ref.href, sourceUrl.href);
  const isCrossDocument = destUrl.pathname !== sourceUrl.pathname;
  const target = page.locator(`[id="${ref.id}"]`);
  if (isCrossDocument) {
    await Promise.all([
      page.waitForURL(
        (url) =>
          url.pathname === destUrl.pathname &&
          decodeURIComponent(url.hash) === decodeURIComponent(destUrl.hash),
        { waitUntil: "load" },
      ),
      target.click(),
    ]);
    await ready(page);
  } else {
    await target.click();
  }
  const targetId = decodeURIComponent(new URL(page.url()).hash.slice(1));
  const note = page.locator(`[id="${targetId}"]`);
  const visible = await note.isVisible();
  if (!visible) {
    if (preserveSourceStyles && (await note.count()) > 0) {
      if (isCrossDocument) {
        await page.goto(sourceUrl.href, { waitUntil: "load" });
        await ready(page);
      }
      return;
    }
    diagnostics.push(
      diagnostic("QA_FOOTNOTE", "Footnote target is not visible", name),
    );
  }
  const returns = note.locator("a[href]");
  const returnIndex = await returns.evaluateAll(
    (anchors, expected) =>
      anchors.findIndex((anchor) => {
        const url = new URL(anchor.getAttribute("href")!, window.location.href);
        return (
          url.origin === expected.origin &&
          url.pathname === expected.pathname &&
          decodeURIComponent(url.hash.slice(1)) === expected.reference
        );
      }),
    {
      origin,
      pathname: sourceUrl.pathname,
      reference: ref.id,
    },
  );
  if (returnIndex < 0) {
    diagnostics.push(
      diagnostic(
        "QA_FOOTNOTE_RETURN",
        "Footnote has no link to its original reference",
        name,
      ),
    );
    if (isCrossDocument) {
      await page.goto(sourceUrl.href, { waitUntil: "load" });
      await ready(page);
    }
    return;
  }
  if (isCrossDocument) {
    await Promise.all([
      page.waitForURL(
        (url) =>
          url.pathname === sourceUrl.pathname &&
          decodeURIComponent(url.hash.slice(1)) === ref.id,
        { waitUntil: "load" },
      ),
      returns.nth(returnIndex).click(),
    ]);
    await ready(page);
  } else {
    await returns.nth(returnIndex).click();
  }
  const returned = new URL(page.url());
  if (
    returned.pathname !== sourceUrl.pathname ||
    decodeURIComponent(returned.hash.slice(1)) !== ref.id ||
    !(await target.isVisible())
  )
    diagnostics.push(
      diagnostic(
        "QA_FOOTNOTE_RETURN",
        "Footnote did not return to its original reference",
        name,
      ),
    );
}

export async function checkPageLinks(
  page: Page,
  {
    name,
    origin,
    signal,
    preserveSourceStyles = false,
  }: {
    name: string;
    origin: string;
    signal?: AbortSignal;
    preserveSourceStyles?: boolean;
  },
) {
  const diagnostics: Diagnostic[] = [];
  const hrefs = await page.locator("a[href]").evaluateAll((anchors) =>
    anchors.map((anchor) => ({
      href: anchor.getAttribute("href")!,
      id: anchor.id,
      footnote:
        anchor.getAttributeNS("http://www.idpf.org/2007/ops", "type") ===
          "noteref" ||
        anchor.getAttribute("epub:type") === "noteref" ||
        anchor.getAttribute("role") === "doc-noteref",
    })),
  );
  const internalLinks = hrefs.filter(
    (h) => !h.footnote && !externalHyperlink(h.href),
  );
  const checkedDestinations = new Map<string, boolean>();
  let linkChain = Promise.resolve();
  for (const ref of internalLinks)
    linkChain = linkChain.then(() =>
      checkInternalLink(
        page,
        ref,
        name,
        origin,
        signal,
        diagnostics,
        preserveSourceStyles,
        checkedDestinations,
      ),
    );
  await linkChain;
  if (internalLinks.length) {
    await page.goto(`${origin}/${name}`, { waitUntil: "load" });
    await ready(page);
  }
  let noteChain = Promise.resolve();
  for (const ref of hrefs.filter((h) => h.footnote))
    noteChain = noteChain.then(() =>
      checkFootnoteLink(
        page,
        ref,
        name,
        origin,
        signal,
        diagnostics,
        preserveSourceStyles,
      ),
    );
  await noteChain;
  return diagnostics;
}
