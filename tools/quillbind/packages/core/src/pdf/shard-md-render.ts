import {
  pageRequiresOcrVerification,
  type PdfBlock,
  type PdfFootnoteItem,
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

function appendRenderFrontmatter(
  fmLines: string[],
  page: PdfSpecPage,
  manifestPage?: PdfRenderManifest["pages"][number],
): void {
  const renderPath = manifestPage?.path ?? page.render?.path;
  const renderSha = manifestPage?.sha256 ?? page.render?.sha256;
  const dpi = manifestPage?.dpi ?? page.render?.dpi;
  if (manifestPage?.previewPath) {
    fmLines.push(`previewPath: "${manifestPage.previewPath}"`);
  }
  if (renderPath) fmLines.push(`renderPath: "${renderPath}"`);
  if (renderSha) fmLines.push(`renderSha256: "${renderSha}"`);
  if (dpi) fmLines.push(`dpi: ${dpi}`);
  if (manifestPage?.complexityTier) {
    fmLines.push(`complexityTier: "${manifestPage.complexityTier}"`);
  }
  if (manifestPage?.tiles?.length) {
    fmLines.push(
      "tiles:",
      ...manifestPage.tiles.flatMap((t) => [
        `  - id: "${t.id}"`,
        `    kind: "${t.kind}"`,
        `    path: "${t.path}"`,
      ]),
    );
  }
}

function buildFrontmatterLines(
  spec: PdfSpec,
  page: PdfSpecPage,
  manifestPage?: PdfRenderManifest["pages"][number],
): string[] {
  const fmLines = [
    "---",
    `page: ${page.page}`,
    `sourceSha256: "${spec.source.sha256}"`,
    `classification: "${page.classification}"`,
    `ocrTrust: "${page.ocrTrust}"`,
    `transcribedBy: "${page.transcription?.transcribedBy ?? ""}"`,
  ];
  appendRenderFrontmatter(fmLines, page, manifestPage);
  fmLines.push("tilesReviewed: []");
  if (page.sectionId) fmLines.push(`sectionId: "${page.sectionId}"`);
  fmLines.push("unresolved: []", "---", "");
  return fmLines;
}

function renderHeadingBlock(
  b: Extract<PdfBlock, { kind: "heading" }>,
): string[] {
  const lines = [
    `${"#".repeat(b.level)} ${renderInlinesToMarkdown(b.inlines, b.text)}`,
    "",
  ];
  if (b.subtitle) lines.push(`::subtitle[${b.subtitle}]`, "");
  if (b.byline) lines.push(`::byline[${b.byline}]`, "");
  return lines;
}

function renderParagraphBody(
  b: Extract<PdfBlock, { kind: "paragraph" }>,
): string[] {
  const text = renderInlinesToMarkdown(b.inlines, b.text);
  const explicitAlign = b.align && b.align !== "justify" ? b.align : undefined;
  if (b.voice && b.voice !== "body") {
    const alignAttr = explicitAlign ? ` align="${explicitAlign}"` : "";
    return [`:::voice{kind="${b.voice}"${alignAttr}}`, text, ":::", ""];
  }
  if (explicitAlign) {
    return [`:::align{to="${explicitAlign}"}`, text, ":::", ""];
  }
  return [text, ""];
}

function renderParagraphBlock(
  b: Extract<PdfBlock, { kind: "paragraph" }>,
): string[] {
  const lines: string[] = [];
  if (b.continueFromPrevPage === true) {
    lines.push(
      b.stitchTarget
        ? `::continue-prev{target="${b.stitchTarget}"}`
        : "::continue-prev",
      "",
    );
  } else if (b.continueFromPrevPage === false) {
    lines.push("::no-continue-prev", "");
  }
  if (b.gapBefore) {
    lines.push(
      typeof b.gapBefore === "number"
        ? `::gap{lines="${b.gapBefore}"}`
        : "::gap",
      "",
    );
  }
  lines.push(...renderParagraphBody(b));
  if (b.stitchWithNextPage === true) {
    lines.push(b.id ? `::stitch-next{id="${b.id}"}` : "::stitch-next", "");
  } else if (b.stitchWithNextPage === false) {
    lines.push("::no-stitch-next", "");
  }
  return lines;
}

function renderListBlock(b: Extract<PdfBlock, { kind: "list" }>): string[] {
  const lines = b.items.map((item, idx) => {
    const prefix = b.ordered ? `${idx + 1}. ` : "- ";
    const text =
      typeof item === "string"
        ? item
        : renderInlinesToMarkdown(item.inlines, item.text);
    return `${prefix}${text}`;
  });
  lines.push("");
  return lines;
}

function renderBlockToMarkdown(b: PdfBlock): string[] {
  switch (b.kind) {
    case "heading":
      return renderHeadingBlock(b);
    case "paragraph":
      return renderParagraphBlock(b);
    case "math-block":
      return ["$$", b.tex ?? b.alt, "$$", ""];
    case "figure":
      return [
        `::figure[${b.caption ?? ""}]{src="${b.src}" alt="${b.alt}"}`,
        "",
      ];
    case "list":
      return renderListBlock(b);
    case "hr":
      return ["---", ""];
    case "table":
      return ["```json table", JSON.stringify(b, null, 2), "```", ""];
  }
}

function renderFootnoteToMarkdown(fn: PdfFootnoteItem): string[] {
  const rendered = renderInlinesToMarkdown(fn.inlines, fn.text);
  if (fn.continueFromPrevPage) {
    return [
      `::footnote-continue[${rendered}]{id="${fn.id}" label="${fn.label}"}`,
      "",
    ];
  }
  return [`[^${fn.id}]: ${rendered}`, ""];
}

export function renderPageDraftToMarkdown(
  spec: PdfSpec,
  page: PdfSpecPage,
  manifestPage?: PdfRenderManifest["pages"][number],
  options: { includeOcrDraft?: boolean } = {},
): string {
  const fmLines = buildFrontmatterLines(spec, page, manifestPage);
  const omitUnverifiedBody =
    pageRequiresOcrVerification(page) && !options.includeOcrDraft;
  const bodyLines = omitUnverifiedBody
    ? []
    : [
        ...page.blocks.flatMap(renderBlockToMarkdown),
        ...page.footnotes.flatMap(renderFootnoteToMarkdown),
      ];

  return `${fmLines.join("\n")}${bodyLines.join("\n").trimEnd()}\n`;
}
