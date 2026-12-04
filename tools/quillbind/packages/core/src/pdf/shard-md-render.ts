import {
  pageRequiresOcrVerification,
  type PdfInlineRun,
  type PdfRenderManifest,
  type PdfSpec,
  type PdfSpecPage,
} from "../pdf-model.js";

export function renderInlinesToMarkdown(
  runs: PdfInlineRun[] | undefined,
  fallbackText: string,
): string {
  if (!runs || runs.length === 0) return fallbackText;
  return runs
    .map((r) => {
      if (r.kind === "text") {
        let out = r.text;
        if (r.code) out = `\`${out}\``;
        if (r.bold) out = `**${out}**`;
        if (r.italic) out = `*${out}*`;
        if (r.sup) out = `:sup[${out}]`;
        if (r.sub) out = `:sub[${out}]`;
        return out;
      }
      if (r.kind === "ruby") return `:ruby[${r.base}]{reading="${r.rt}"}`;
      if (r.kind === "math-inline") return `$${r.tex ?? r.alt}$`;
      return `[^${r.id}]`;
    })
    .join("");
}

export function renderPageDraftToMarkdown(
  spec: PdfSpec,
  page: PdfSpecPage,
  manifestPage?: PdfRenderManifest["pages"][number],
  options: { includeOcrDraft?: boolean } = {},
): string {
  const fmLines = [
    "---",
    `page: ${page.page}`,
    `sourceSha256: "${spec.source.sha256}"`,
    `classification: "${page.classification}"`,
    `ocrTrust: "${page.ocrTrust}"`,
    `transcribedBy: "${page.transcription?.transcribedBy ?? ""}"`,
  ];
  const renderPath = manifestPage?.path ?? page.render?.path;
  const renderSha = manifestPage?.sha256 ?? page.render?.sha256;
  const dpi = manifestPage?.dpi ?? page.render?.dpi;
  if (renderPath) fmLines.push(`renderPath: "${renderPath}"`);
  if (renderSha) fmLines.push(`renderSha256: "${renderSha}"`);
  if (dpi) fmLines.push(`dpi: ${dpi}`);
  if (manifestPage?.previewPath) {
    fmLines.push(`previewPath: "${manifestPage.previewPath}"`);
  }
  if (manifestPage?.complexityTier) {
    fmLines.push(`complexityTier: "${manifestPage.complexityTier}"`);
  }
  if (manifestPage?.tiles?.length) {
    fmLines.push("tiles:");
    for (const t of manifestPage.tiles) {
      fmLines.push(`  - id: "${t.id}"`);
      fmLines.push(`    kind: "${t.kind}"`);
      fmLines.push(`    path: "${t.path}"`);
    }
  }
  fmLines.push("tilesReviewed: []");
  if (page.sectionId) fmLines.push(`sectionId: "${page.sectionId}"`);
  fmLines.push("unresolved: []");
  fmLines.push("---", "");

  const omitUnverifiedBody =
    pageRequiresOcrVerification(page) && !options.includeOcrDraft;
  const bodyLines: string[] = [];
  for (const b of omitUnverifiedBody ? [] : page.blocks) {
    if (b.kind === "heading") {
      bodyLines.push(
        `${"#".repeat(b.level)} ${renderInlinesToMarkdown(b.inlines, b.text)}`,
        "",
      );
      if (b.subtitle) bodyLines.push(`::subtitle[${b.subtitle}]`, "");
      if (b.byline) bodyLines.push(`::byline[${b.byline}]`, "");
    } else if (b.kind === "paragraph") {
      if (b.continueFromPrevPage === true) {
        bodyLines.push(
          b.stitchTarget
            ? `::continue-prev{target="${b.stitchTarget}"}`
            : "::continue-prev",
          "",
        );
      }
      if (b.continueFromPrevPage === false)
        bodyLines.push("::no-continue-prev", "");
      if (b.gapBefore) {
        bodyLines.push(
          typeof b.gapBefore === "number"
            ? `::gap{lines="${b.gapBefore}"}`
            : "::gap",
          "",
        );
      }
      const text = renderInlinesToMarkdown(b.inlines, b.text);
      const explicitAlign =
        b.align && b.align !== "justify" ? b.align : undefined;
      if (b.voice && b.voice !== "body") {
        const alignAttr = explicitAlign ? ` align="${explicitAlign}"` : "";
        bodyLines.push(
          `:::voice{kind="${b.voice}"${alignAttr}}`,
          text,
          ":::",
          "",
        );
      } else if (explicitAlign) {
        bodyLines.push(`:::align{to="${explicitAlign}"}`, text, ":::", "");
      } else {
        bodyLines.push(text, "");
      }
      if (b.stitchWithNextPage === true) {
        bodyLines.push(
          b.id ? `::stitch-next{id="${b.id}"}` : "::stitch-next",
          "",
        );
      }
      if (b.stitchWithNextPage === false)
        bodyLines.push("::no-stitch-next", "");
    } else if (b.kind === "math-block") {
      bodyLines.push("$$", b.tex ?? b.alt, "$$", "");
    } else if (b.kind === "figure") {
      bodyLines.push(
        `::figure[${b.caption ?? ""}]{src="${b.src}" alt="${b.alt}"}`,
        "",
      );
    } else if (b.kind === "list") {
      b.items.forEach((item, idx) => {
        const prefix = b.ordered ? `${idx + 1}. ` : "- ";
        const text =
          typeof item === "string"
            ? item
            : renderInlinesToMarkdown(item.inlines, item.text);
        bodyLines.push(`${prefix}${text}`);
      });
      bodyLines.push("");
    } else if (b.kind === "hr") {
      bodyLines.push("---", "");
    } else if (b.kind === "table") {
      bodyLines.push("```json table", JSON.stringify(b, null, 2), "```", "");
    }
  }

  for (const fn of omitUnverifiedBody ? [] : page.footnotes) {
    if (fn.continueFromPrevPage) {
      bodyLines.push(
        `::footnote-continue[${renderInlinesToMarkdown(fn.inlines, fn.text)}]{id="${fn.id}" label="${fn.label}"}`,
        "",
      );
    } else {
      bodyLines.push(
        `[^${fn.id}]: ${renderInlinesToMarkdown(fn.inlines, fn.text)}`,
        "",
      );
    }
  }

  return `${fmLines.join("\n")}${bodyLines.join("\n").trimEnd()}\n`;
}
