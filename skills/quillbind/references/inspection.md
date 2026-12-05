# Inspect an existing EPUB

`inspect` reads the EPUB without writing reports, rewriting metadata, extracting files, running validators or fetching links. It works for the supported readable EPUB 2 and 3 package structures even when the publication toolchain is unavailable.

```sh
node <skill-directory>/scripts/quillbind.ts inspect <file.epub> --summary --json
node <skill-directory>/scripts/quillbind.ts inspect <file.epub> --json
```

The summary gives title, language, package version and path, SHA-256, resource count, linear/non-linear reading order counts, NAV/NCX TOC counts, cover associations, broken-reference counts and static `imageLayoutHazards` counts. Human mode prints a concise summary; JSON is preferable for agent decisions.

Full inspection adds:

- `metadata.records`: original OPF metadata names, namespaces, values and attributes, including contributor roles and refinements. This is existing publication metadata; the Markdown chapter Properties whitelist does not delete it.
- `navigation`: separate NAV and NCX trees, with labels, original hrefs, source document paths, resolved paths and Unicode fragments. Structural labels without links remain in the tree.
- `readingOrder`: each spine `idref`, resolved path, `linear` value (default `yes`) and properties. Reading order and the displayed TOC can differ.
- `covers`: explicit `cover-image`, legacy cover metadata, guide and navigation associations. Multiple associations can identify the same cover; their count is not an image count.
- `references`, `resources[].referencedBy`: links from XML URL attributes and CSS URLs/imports, with local resolution or external/unsafe/missing status. No external link is contacted.
- `diagnostics`, `unsupported`: parsing caveats and operation-specific limitations. For `interactive-content`, use the [scripted-book organization boundary](embedded-metadata.md#scripted-epubs-preserve-content-during-organization) before deciding which requested operations can continue.

Inspection success means the inventory was produced. `validation: not-run` is explicit; an inventory is not an EPUBCheck or platform result. For suspected formatting bugs, locate the referenced chapter and inspect its packaged XHTML through the CLI/core reader or ZIP tools as data. Keep the original unchanged. In standalone read-only inspection, only use `validate`/`qa` when their report-writing operation is in scope, and only repair when repair or [general book organization](organization.md) is in scope.

Unreadable ZIP/XML inputs fail with a structured error. Extra XML/CSS resources that cannot be interpreted are reported as inspection warnings. The reference graph covers `href`, `src`, `poster`, `data`, CSS `url()` and imports; it is not execution of scripts, website routing, or a network-link checker.

The standard NCX 2005-1 PUBLIC doctype is recognized locally by the shared inspection and repair parser. Inspection removes it only in memory. No DTD is fetched; custom declarations and internal entity subsets remain rejected.

Recognized XHTML 1.x chapters support all 253 standard named character entities through a bundled local table. `LEGACY_ENTITY_UNSUPPORTED` identifies a name outside that table and its source file; report that compatibility boundary without relabeling it as a general archive failure. Inspection and audit retain original bytes.

## Paginated image-layout checks

Desktop and scroll-mode viewers can appear normal while CSS multi-column paginated readers (such as Android Readest/`foliate-js`, Chromium WebView, Thorium/Readium and Apple Books) overlap text with illustrations or rotate and clip landscape spreads. `inspect` checks packaged XHTML, stylesheets, inline styles and scripts statically (without executing scripts or modifying files), reports findings under `diagnostics` with severity `warning`, and summarizes their count in `summary.imageLayoutHazards`. `validate`, `epub audit`, `epub repair-plan`, `qa` and sampled `readingQa` enforce the matching CSS lint (`CSS_VIEWPORT`, `CSS_IMAGE_TRANSFORM`), `review-required` plan actions (`image-container-layout`, `image-rotation-layout`) and rendered multi-column overlap/clipping checks.

Parsed directly by [scripts/skill-rules.ts](../scripts/skill-rules.ts) and verified for optional `imageLayoutCheck` delivery evidence by [scripts/delivery-audit.ts](../scripts/delivery-audit.ts) ([scripts/audit-layout.ts](../scripts/audit-layout.ts)):

| Code | Scope | Rule |
| --- | --- | --- |
| `IMAGE_CONTAINER_FLEX_GRID` | `static-css` | Image ancestor containers must not use `display: flex`, `inline-flex`, `grid` or `inline-grid`; use normal block flow (`display: block; clear: both; margin: 0 auto; padding: 0`) so multi-column fragmentation does not pull illustrations over adjacent text. |
| `IMAGE_CONTAINER_VIEWPORT_HEIGHT` | `static-css` | Image ancestor containers must not set `height`, `min-height` or `max-height` in viewport units (`vh`, `svh`, `dvh`, `lvh`, `vmin`, `vmax`, `vb`); percentage containment (`max-width: 100%; max-height: 100%; object-fit: contain`) adapts to the reader's inner column box after chrome and margins. |
| `IMAGE_ROTATION_TRANSFORM` | `static-css` | Images and image containers must not apply non-zero CSS `transform: rotate(...)` or cross-axis `vh`/`vw` rotation hacks; keep neutral orientation so painted geometry matches layout bounds in paginated columns. |
| `IMAGE_PLATFORM_SCRIPT` | `static-script` | Packaged and inline scripts must not combine `navigator.userAgent`/`platform`/`userAgentData` sniffing with image layout, class or transform mutation; pure popup-note handlers without image mutation remain permitted under the scripted-book boundary. |
| `QA_IMAGE_OVERLAP` | `browser-paginated` | Rendered images must not overlap visible text rects or other visible images across reflow and CSS multi-column pagination (`readingQa` reports `IMAGE_OVERLAP`). |
| `QA_IMAGE_CLIP` | `browser-paginated` | Rendered images must fit inside their column width and vertical column/viewport bounds without horizontal or vertical clipping (`readingQa` reports `IMAGE_CLIP`). |

For full-page illustrations that should occupy their own page, pair modern and legacy break properties (`break-before: page; page-break-before: always; break-after: page; page-break-after: always`) on a normal block container (`display: block`) with `img { width: auto; height: auto; max-width: 100%; max-height: 100%; object-fit: contain }`, and remove platform-sniffing image-rotation script branches rather than patching around them.
