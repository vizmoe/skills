# PDF inspection, visual tiling, sharding and transcription QA

Quillbind handles PDFs without external OCR models. Responsibilities are strictly divided:

- **Multimodal LLM (`worker` / `verifier`)**: reads rendered page previews and adaptive visual tiles directly to transcribe and structure text (`blocks`, `footnotes`, global `[^en:...]` endnotes, inline `:ruby`, TeX math, tables, voices, explicit cross-page flags) and records illegible passages in `unresolved[]`. Never substitute local or external OCR engines as text authority.
- **Deterministic runtime tools (`pdf ...`)**: inspect PDF structure and `ocrTrust`, extract native digital PDFs via `pdftotext -bbox-layout`, render high-DPI page PNGs + lightweight previews + adaptive visual tiles (`--tile-mode adaptive|full|none`, concurrent `--jobs`), cache ink/line geometry (`geometry`, `inkStats`), budget page shards by visual complexity, track per-page hashes/states in `pdf ledger`, shift validation left with `pdf validate-shard` and `pdf check-chapter`, crop/restore figures deterministically (`pdf crop-figures`, `pdf enhance-image`), enforce independent `verifier` sign-off, reuse hash-bound QA evidence (`qaEvidence`), and clean verified scratch caches (`pdf clean-work`).

For multi-page scans, run a single-page dual-path smoke probe first, then parallelize isolated page shards using the `coordinator` / `worker` / `verifier` pattern in [parallel subagent workflow](parallel-workflow.md).

## Triage, `ocrTrust` gating and adaptive visual tiling

Inspect every PDF first and export rendered PNGs with adaptive visual tiling when pages require visual transcription:

```sh
node <skill-directory>/scripts/quillbind.ts pdf inspect /absolute/books/source.pdf --render-dir /tmp/work/pages-view --dpi 300 --tile-mode adaptive --preview-format webp --jobs 4 --token-budget 16000 --json
```

`pdf inspect` reports per-page `classification` (`digital`, `scanned`, `hybrid`, `empty`), `ocrTrust` (`digital-native`, `verified`, `unverified-embedded`, `none`), embedded image stream inventory (`streamSha256`, dimensions, filter, estimated DPI), `/Outlines` bookmarks, suspect scanner OCR (`/ReaddleObject` or invisible `3 Tr` streams), and complexity-weighted `shards` (`--token-budget`, or explicit `--shard-size N`). Encrypted PDFs fail with `PDF_ENCRYPTED`; never bypass DRM.

- **Verification gate uses `ocrTrust`, not `classification`**: only pages with `ocrTrust: "unverified-embedded"` or non-empty pages with `ocrTrust: "none"` require visual LLM transcription and independent verification. A `hybrid` page with native visible text plus an embedded photo has `ocrTrust: "digital-native"` and does not require LLM transcription.
- **Adaptive tiling (`--tile-mode adaptive`, default when `--tiles` is set)**: avoids downsampling small glyphs/ruby/superscripts while cutting wasted vision tokens. Running headers and footers are discarded during EPUB generation, so separate `header`/`footer` crops are not generated. Zero-OCR ink/gutter geometry classifies each page as `standard` (2 overlapping horizontal bands) or `dense` (multi-column, tables, formulas, or bottom footnote zones → 4 bands + `footnote-zone`). `--preview-format webp` (or `jpeg`/`png`) emits compact full-page layout previews alongside canonical 300 DPI PNGs and records SHA-256 digests in `render-manifest.json`. Existing manifests are protected against accidental overwrite unless `--force-render` is explicitly passed. Always view the full-page preview first to confirm layout/columns/figures, then read only required tiles once and list reviewed tile IDs in `tilesReviewed`.

## Spec initialization, page ledger and clean per-page Markdown sharding

Initialize the base spec (`quillbind-pdf-spec`) and deterministic per-page ledger (`quillbind-pdf-ledger`), capturing cached `geometry` and `inkStats` separately from transcribed `blocks`:

```sh
node <skill-directory>/scripts/quillbind.ts pdf init-spec /absolute/books/source.pdf --output /tmp/work/spec.base.json --render-dir /tmp/work/pages-view --dpi 300 --tile-mode adaptive --preview-format webp --assets-dir /tmp/work/assets --json
node <skill-directory>/scripts/quillbind.ts pdf ledger init /tmp/work/spec.base.json --output /tmp/work/ledger.json --render-manifest /tmp/work/pages-view/render-manifest.json --json
```

Generate editable drafts for workers with `pdf shard-init` (default `--format md` writes **clean empty-body skeletons** for scanned/unverified pages so noisy hidden scanner OCR text never pollutes worker prompts; pass `--include-ocr-draft` only if explicitly needed for comparison):

```sh
node <skill-directory>/scripts/quillbind.ts pdf shard-init /tmp/work/spec.base.json --output /tmp/work/shards --format md --render-manifest /tmp/work/pages-view/render-manifest.json --json
```

Prefer **per-page Markdown (`p0001.md`)** over hand-writing nested JSON. Each worker writes one file per completed page so interrupted runs can resume cleanly:

```markdown
---
page: 12
sourceSha256: "<64-hex>"
transcribedBy: "worker-shard-01"
renderPath: "/tmp/work/pages-view/p0012.png"
renderSha256: "<64-hex>"
dpi: 300
tilesReviewed:
  - "p0012-band-01"
  - "p0012-band-02"
  - "p0012-footnote-zone"
unresolved: []
---

::continue-prev

上一页未完的句子在此衔接，文中含 :ruby[金石]{reading="jīn shí"} 与注释[^1] 以及公式 $E=mc^2$。

::no-stitch-next

:::voice{kind="verse"}
断碑残字入苍苔，
千载摩挲辨劫灰。
:::

[^1]: 本页脚注自动命名为 `p12-1`。

::footnote-continue[上一页跨页脚注的续接文本。]{id="p11-1" label="①"}
```

Supported per-page Markdown constructs:

- Frontmatter: `page`, `sourceSha256`, `transcribedBy`, `renderPath`, `renderSha256`, `dpi`, `tilesReviewed[]`, optional `sectionId`, and `unresolved[]`.
- Inline syntax: `**bold**`, `*italic*`, `` `code` ``, `:sup[text]`, `:sub[text]`, `:ruby[base]{reading="rt"}`, `$tex$` (escape literal currency `$` as `\$`), page-scoped footnotes `[^1]` (namespaced to `p<page>-1`), book/chapter **global cross-chapter endnotes** `[^en:1]` / `[^en:ch1-1]` (preserved verbatim across pages/chapters and compiled to cross-document `noteref` ↔ `<aside>` links with bidirectional backlinks), and `:unresolved[reason]{location="..."}`. Unregistered `:word` tokens (e.g. `1:2` or `3:1`) are preserved as plain text with a `PDF_MD_RATIO_COLON_COLLISION` warning.
- Block directives: `::continue-prev` / `::continue-prev{target="p10-main"}`, `::no-continue-prev`, `::stitch-next` / `::stitch-next{id="p10-main"}`, `::no-stitch-next`, `::gap` / `::gap{lines="2"}`, `::subtitle[...]`, `::byline[...]`, `:::voice{kind="epigraph|quote|verse|dialogue|signature" align="left|center|right"}`, `:::align{to="left|center|right"}`, `::caption[...]` before GFM tables (or a fenced `json table` block for `rowspan`/`colspan` tables), `::figure[caption]{src="..." alt="..."}`, `::footnote-continue[text]{id="p11-1" label="①"}`, and `::unresolved[reason]{location="..."}`. Intervening figures/tables/math blocks between split paragraphs are deferred cleanly during cross-page stitching without breaking sentence flow.
- `quillbind-pdf-shard` / `quillbind-pdf-page` JSON files remain supported when structured JSON is preferred (`schemaVersion: 1`, `kind: "quillbind-pdf-shard" | "quillbind-pdf-page"`, `sourceSha256`, `pages[]` or `page`). Shard scanners use manifest-strict filename matching (`pNNNN.md`/`.json`, `shard-*.md`/`.json`) so sidecar notes inside shard directories are never mistakenly parsed as page shards.

### Shift-left validation, chapter trial builds and ledger sync

Catch defects at shard and chapter granularity instead of waiting for whole-book builds:

```sh
# 1. Pre-compile TeX MathML, detect currency-as-math ($), Kangxi/PUA/U+FFFD, missing figures, and stitch symmetry:
node <skill-directory>/scripts/quillbind.ts pdf validate-shard /tmp/work/shards --json
# 2. Sync shards/verification/blocked-filter pages into the ledger (reuses valid verified hashes; compact summary):
node <skill-directory>/scripts/quillbind.ts pdf ledger sync /tmp/work/ledger.json --shards /tmp/work/shards --json
# 3. Merge shards and trial-compile a completed chapter through the production renderer (+ optional Chromium QA):
node <skill-directory>/scripts/quillbind.ts pdf merge-shards /tmp/work/spec.base.json --shards /tmp/work/shards --output /tmp/work/spec.merged.json --json
node <skill-directory>/scripts/quillbind.ts pdf check-chapter /tmp/work/spec.merged.json --chapter 1 --qa --reports /tmp/work/ch01-qa --json
```

`pdf check-chapter` validates chapter-level MathML, wide-table overflow risk (`PDF_WIDE_TABLE_OVERFLOW_RISK`), cross-page continuity, footnote links, and optional narrow-viewport Chromium pagination. Pure layout/CSS adjustments that leave readable text unchanged can be verified deterministically without re-transcribing pages (`assertReadableTextEquivalent`); any change touching text, numbers, formulas, or reading order must return to source images for independent verification.

- **2-strike content-filter circuit breaker**: if a multimodal worker hits an upstream safety/content-filter refusal twice on the same page, stop retrying, record the page with `pdf ledger sync <ledger.json> --blocked-pages <page>` (`blocked-filter`), continue all sibling batches, and escalate only the blocked page(s) to the user or an alternate clean handoff.
- `pdf merge-shards` preserves deterministic `geometry`, `inkStats`, and `rawOcrDraft` from the base spec, enforces global footnote ID uniqueness (`FOOTNOTE_ID_COLLISION`), validates `rowspan`/`colspan` table grids (`PDF_TABLE_GRID_INVALID`), and never overwrites explicit `stitchWithNextPage: false` or `continueFromPrevPage: false` judgments made by the LLM.

## Proofreading checklist for multimodal LLMs

Never blindly trust embedded scan OCR (`/ReaddleObject` or invisible `3 Tr` streams), and actively guard against failure modes specific to multimodal LLMs:

- **Do not silently "correct" original typography**: preserve source misprints, variant glyphs (异体字), and old glyph forms (旧字形) faithfully instead of normalizing them to modern standard forms.
- **Do not auto-convert Chinese scripts**: never convert Simplified to Traditional or Traditional to Simplified during transcription.
- **Do not normalize punctuation width**: preserve original fullwidth vs halfwidth punctuation and quotation conventions (`「」`, `“”`, `——`, `……`).
- **Follow visual layout reading order**: transcribe columns, marginalia, and notes according to page layout rather than reordering sentences semantically.
- **Never guess illegible glyphs**: whenever a character, superscript, or symbol cannot be read with certainty from the full page and tiles, record it in `unresolved[]` (or `::unresolved[...]`) instead of inventing plausible text.
- **Check classic scan-recognition pitfalls**: decorative headings (`的` vs `前`/`内`/`时`), near-homoglyphs (`间`/`问`, `人`/`入`, `己`/`已`/`巳`, `未`/`末`, `0`/`O`, `1`/`l`/`I`, `rn`/`m`), dropped line-end particles, and small ruby/superscript footnote callouts.

## Independent verification and deterministic QA signals

A bare self-reported boolean is insufficient: workers must never self-approve their own pages. The read-only `verifier` runs deterministic QA checks first:

```sh
node <skill-directory>/scripts/quillbind.ts pdf check-spec /tmp/work/spec.merged.json [--pages 1-50] --render-manifest /tmp/work/pages-view/render-manifest.json --json
```

`pdf check-spec` reuses cached `inkStats` (avoiding redundant PNG decoding), ranks high-signal defects in `priorityFindings[]` (`critical`/`high`/`medium`), and summarizes weak hidden-OCR diffs in book-level `ocrDiffSummary` instead of flooding per-page noise:

| Signal | Deterministic check | Defects surfaced |
| --- | --- | --- |
| Line & char count | Wrapped-line estimate & cached `inkStats` vs transcribed counts | Dropped/duplicated lines, truncation, or hallucinated additions |
| Numeric & sign integrity | Compares signed numbers against draft tokens (`PDF_QA_NUMERIC_SIGN_ANOMALY`) | Dropped minus signs or transposed financial/scientific figures |
| Note callout integrity | Shared `UNLINKED_NOTE_CALLOUT` detector + 1-to-1 `noteref` ↔ `footnote`/`[^en:...]` pairing | Bare superscript `<sup>` note markers left unlinked, missing/unreferenced footnotes, ID collisions |
| Script and charset | PUA (`U+E000..U+F8FF`), `U+FFFD`, Kangxi radicals, Simplified/Traditional mixing, halfwidth ASCII punctuation inside CJK | Script conversion, punctuation drift, encoding artifacts |
| Structure & OCR summary | 2D table grid occupancy (`rowspan`/`colspan`) and aggregated `ocrDiffSummary` (signal only — never ground truth) | Broken tables and outlier whole-paragraph omissions |

After visually auditing rendered pages/tiles (recording reviewed tiles once without redundant re-reads) and `priorityFindings[]`, the `verifier` writes a separate read-only verification file (`quillbind-pdf-verification`) binding `sourceSha256`, `verifierId` (strictly distinct from every page's `transcribedBy`), and per-page `renderSha256`, `dpi`, `tilesReviewed[]`, `contentSha256`, `status: "verified" | "rejected"`, and `unresolved[]`. Sync it into the ledger (`pdf ledger sync /tmp/work/ledger.json --verification /tmp/work/verification.json --json`) and re-run `pdf check-spec --verification <verification.json> --render-manifest <render-manifest.json>` to confirm zero errors (`PDF_SELF_APPROVAL_FORBIDDEN`, `PDF_VERIFICATION_STALE`, `PDF_RENDER_HASH_MISMATCH`, `PDF_UNRESOLVED_ITEMS`). Rejected pages are isolated to `needs-fix` without blocking sibling batches.

## Reflowable horizontal layout and typographic preservation

PDF-to-EPUB output uses Quillbind's shared preset theme templates (`--theme literature|technical`, default `literature`, also persisted on `PdfSpec.theme`) and defaults to **single-column horizontal reflowable EPUB 3.3**, balancing W3C CLREQ / Apple Books / Amazon Kindle reflowability against scanned-PDF paper-book fidelity:

- Package metadata sets `rendition:layout` to `reflowable`, `rendition:spread` to `none`, and `rendition:orientation` to `auto`; `<spine page-progression-direction="ltr">` marks every `<itemref>` with `properties="rendition:spread-none"`.
- Documents load the shared preset stylesheets (`styles/base.css`, `styles/theme.css`, `styles/frontmatter.css`) and set `class="single-column"` on `<html>` (`writing-mode: horizontal-tb; column-count: 1`) without `@charset`, fixed viewport heights, or `body` font-size/color/line-height/alignment overrides (`BODY_OVERRIDE`). Body `line-height`, font family, font size, colors, and body justification remain controlled by the reading system (note in handoff when relevant that wide desktop viewers such as Calibre `ebook-viewer` default to multi-column paged view above `70em` unless switched to Flow mode or 1 column per screen).
- **Theme presets & CLREQ/JLREQ/Western defaults**: `literature` uses continuous paper-book prose (`margin: 0` between consecutive indented paragraphs; `2em` for Chinese including `.opening` paragraphs per W3C CLREQ §6.2.1, `1em` for Japanese per W3C JLREQ §3.5.1, `1.5em` for Western with flush-left `.opening` paragraphs; `line-break: strict` on CJK); `technical` uses unindented block-spaced paragraphs (`0.65em` vertical spacing) suitable for STEM/textbook PDFs.
- **Paper-book fidelity within reflowable bounds**: preserve source typographic hierarchy semantically instead of copying fixed PDF coordinates — chapter `<h1>` headings (one top `<h1>` per spine file with inline markup preserved on `<h1>`/`<h2>` and monotonic `<h2>`–`<h6>` subheadings), `.chapter-subtitle`, `.chapter-byline`, `<ruby>漢字<rt>かんじ</rt></ruby>`, typographic voices (`epigraph`, `quote`, `verse`, `dialogue`, right-aligned `signature`, kept upright on CJK per CLREQ and italic on Western), explicit non-body alignment (`align: "left" | "center" | "right"` → `.align-*`, while `align: "justify"` intentionally defers to the reading system), graduated vertical scene breaks (`gapBefore: true` / `< 2` → `.gap-before` `1.5em`; `>= 2` → `.gap-before-lg` `2.5em`), native `metadata.date` (`dc:date`, avoiding post-build OPF rewrites), and bidirectional popup footnotes or cross-chapter endnotes (`a[epub:type="noteref"][role="doc-noteref"]` paired 1-to-1 with `aside[epub:type="footnote"][role="doc-footnote"]` and `role="doc-backlink"`).
- Orphan `continueFromPrevPage` paragraphs, tables, or footnotes that cannot merge into a preceding block are never silently dropped: they are preserved as standalone elements with an explicit `STITCH_ORPHAN_*` warning. Footnotes without a matching in-text `noteref` fail immediately with `FOOTNOTE_UNREFERENCED` rather than fabricating a chapter-top anchor. Duplicate colophon/copyright pages are automatically deduplicated when `includeColophon: true`.

### Canonical PDF frontmatter order

Parsed directly by [scripts/skill-rules.ts](../scripts/skill-rules.ts):

| Order | Role | Path | Spine position | TOC inclusion |
| --- | --- | --- | --- | --- |
| `1` | `cover` | `EPUB/cover.xhtml` | `first` | `optional` |
| `2` | `titlepage` | `EPUB/titlepage.xhtml` | `after-cover` | `optional` |
| `3` | `colophon` | `EPUB/colophon.xhtml` | `after-titlepage` | `forbidden` |
| `4` | `toc` | `EPUB/toc.xhtml` | `after-colophon` | `landmarks-only` |

- **① Cover (`EPUB/cover.xhtml`)**: book title, author and original cover artwork (`epub:type="cover"`, `properties="cover-image"` on the manifest asset).
- **② Titlepage (`EPUB/titlepage.xhtml`)**: book title, subtitle, author/translator credits and publisher (`epub:type="titlepage"`).
- **③ Colophon (`EPUB/colophon.xhtml`)**: copyright notice, publishing record, edition/impression and ISBN (`epub:type="colophon"`). **Never place the colophon at the end of the book, and never include `colophon.xhtml` in `EPUB/toc.xhtml`, `EPUB/nav.xhtml` (`epub:type="toc"`) or any NCX navigation map.**
- **④ Table of contents (`EPUB/toc.xhtml`)**: single-column hierarchical links to parts, chapters and sections (`epub:type="toc"`, `role="doc-toc"`), immediately preceding bodymatter.

## Chapter ToC, formulas, complex tables and deterministic image restoration

- **Chapter ToC and landmarks**: generate complete hierarchical navigation in both `EPUB/nav.xhtml` (`toc`, `landmarks`, and `page-list` linked to per-page `doc-pagebreak` anchors) and `EPUB/toc.xhtml` with monotonic spine order and zero broken fragments.
- **Formulas (`math-inline` and `math-block`)**: reconstruct inline and display equations as native EPUB 3.3 **MathML** (`<math xmlns="http://www.w3.org/1998/Math/MathML" alttext="...">`), setting `properties="mathml"` on every containing XHTML item in `package.opf`. Reject unsafe TeX macros (`\require`, `\href`, `\includegraphics`).
- **Complex tables (`table`)**: reconstruct semantic HTML tables inside `<div class="table-container" tabindex="0" role="region" aria-label="...">` with `<caption>`, `<thead>`, `<tbody>`, optional `<tfoot>`, explicit `<th scope="col|row|colgroup|rowgroup">`, `rowspan`, `colspan`, and alignment classes. Every table passes 2D grid occupancy validation (`PDF_TABLE_GRID_INVALID`).
- **Deterministic figure cropping (`pdf crop-figures`) and restoration (`pdf enhance-image`)**: extract native raster streams or crop directly from canonical high-DPI page PNGs using normalized bounding boxes (`pdf crop-figures`, producing `crop-provenance.json` with `generativeRedraw: false` plus a labeled `contact-sheet.png` so the verifier audits all cropped figures in a single image read). Enhance blurry, noisy, or skewed figures strictly through deterministic non-generative `sharp` processing (`pdf enhance-image`), never external generative or AI redraw models:

```sh
node <skill-directory>/scripts/quillbind.ts pdf crop-figures /tmp/work/crop-plan.json --output /tmp/work/assets/cropped --render-manifest /tmp/work/pages-view/render-manifest.json --json
node <skill-directory>/scripts/quillbind.ts pdf enhance-image /tmp/work/raw-fig-01.png --output /tmp/work/restored-fig-01.png --deskew -1.2 --denoise --sharpen --normalize --upscale 2 --verify-against /tmp/work/raw-fig-01.png --reports /tmp/work/image-reports --json
```

`pdf enhance-image` computes coarse geometric/structural sanity metrics (`multiScaleSsim`, `edgeCorrelation`, `aspectRatioDelta`) and emits a side-by-side plus amplified difference-heatmap PNG (`comparisonImage`: `[Original | Restored | Diff Heatmap]`). Numeric scores guard only coarse geometry and global structure; the `verifier` must still inspect `comparisonImage` visually to confirm zero glyph or detail distortion before recording `provenance` (`sourceSha256`, `outputSha256`, `mode: "non-destructive-restoration"`, `generativeRedraw: false`).

### Image restoration policy

Parsed directly by [scripts/skill-rules.ts](../scripts/skill-rules.ts) and aligned with the canonical operation prefixes emitted by `pdf enhance-image` (`IMAGE_FIDELITY_VIOLATION`):

| Operation | Allowed | Fidelity rule |
| --- | --- | --- |
| `deskew` | `yes` | Correct scan rotation/tilt within bounded geometry without cropping away figure content. |
| `dewarp` | `yes` | Flatten page-curl or perspective distortion while preserving original linework and text glyphs. |
| `denoise` | `yes` | Suppress scanner speckle or JPEG mosquito/block artifacts without erasing fine strokes or halftones. |
| `deblur` | `yes` | Apply restrained unsharp masking/deconvolution without haloing or inventing strokes. |
| `super-resolution` | `yes` | Upscale low-DPI figures conservatively (`lanczos3`) while preserving exact composition, aspect ratio and lettering. |
| `background-clean` | `yes` | Normalize uneven paper tint or bleed-through without clipping highlights or greyscale tonal ramps. |
| `generative-redraw` | `no` | Never redraw, restyle or replace original illustrations, diagrams or photographs (`generativeRedraw: false`). |
| `content-alteration` | `no` | Never add, remove, rearrange or inpaint semantic objects, labels or watermarks. |
| `style-transfer` | `no` | Never alter artistic medium, color palette intent or typographic character. |
| `text-hallucination` | `no` | Never fabricate or rewrite illegible in-image characters; keep faithful pixels or transcribe in caption/body notes. |

## Build and mandatory post-generation validation

Build the EPUB from the verified spec and verifier record (or pass a digital/hybrid PDF with `ocrTrust: "digital-native"` directly to `epub convert`):

```sh
node <skill-directory>/scripts/quillbind.ts doctor --json
node <skill-directory>/scripts/quillbind.ts pdf build-epub /tmp/work/spec.merged.json [--theme literature|technical] --verification /tmp/work/verification.json --render-manifest /tmp/work/pages-view/render-manifest.json --output /tmp/work/staged.epub --json
# Digital/native-text PDF direct shortcut (also accepts --theme, --spec and --verification):
node <skill-directory>/scripts/quillbind.ts epub convert /absolute/books/digital.pdf [--theme literature|technical] --output /tmp/work/staged.epub --json
```

**Never hand off a generated EPUB immediately after packaging.** Complete metadata supplementation and run the full post-generation standard verification gates (ideally delegated to a read-only `verifier` subagent per [parallel workflow](parallel-workflow.md)):

1. **Populate bibliography and `metadata.date` in the spec before building** so one canonical `pdf build-epub` emits complete OPF metadata cleanly (only run post-build `metadata bibliography-clean` / `tags-apply` if external catalog supplementation happens afterward).
2. **Verify structure and frontmatter contract**: run `inspect <staged.epub> --json` and confirm spine order `EPUB/cover.xhtml` → `EPUB/titlepage.xhtml` → `EPUB/colophon.xhtml` → `EPUB/toc.xhtml` → chapters, `colophon.xhtml` absent from all TOC lists, `mathml` manifest properties present on formula chapters, and 0 missing assets.
3. **Run EPUB 3.3 conformance**: run `validate <staged.epub> --json` and require internal checks plus actual **EPUBCheck** to pass with **0 errors and 0 warnings**.
4. **Audit reading structure and footnotes**: run `epub audit <staged.epub> --json` and `epub check-notes <staged.epub> --json` to confirm popup `noteref` / `footnote` / cross-chapter endnote round-trip integrity and zero `UNLINKED_NOTE_CALLOUT` findings.
5. **Run browser QA or reuse hash-bound `qaEvidence`**: `pdf build-epub --release` runs full Chromium QA and records `qaEvidence` (`outputSha256`, `qaMode: "full"`, `toolVersion`, `epubcheckVersion`, `chromiumVersion`, `scenarioSetHash`, `reusable: true`, `reportPath`) in `<output>.reports/pdf-import.json`. The independent `verifier` may reuse that passing `qaEvidence` (via `qaReuse` in the delivery report) instead of running a duplicate standalone `qa` whenever the candidate EPUB SHA-256, checker versions, and scenario set match identically; any EPUB or QA-config change requires a fresh `qa <staged.epub> --json` run.
6. **Verify Calibre sidecar safety, hash chain and post-verification cleanup**: run `scripts/delivery-audit.ts audit` against the pre-run `snapshot` ([quality](quality.md)) supplying on-disk `pdfImportReport`, `verificationReport`, optional `qaReuse`, and `enhanceReports` paths, and always read back the installed target EPUB SHA-256. Once `delivery-audit.json` passes (`ok: true`, `status: "completed"`), reclaim bulky `pages-view/` / `_qa/` / `tiles/` / `screenshots/` caches with `pdf clean-work <work-dir> --audit /tmp/work/delivery-audit.json --json` (retaining compact shards, specs, ledger, verification, and audit reports), and delete the replaced source PDF per [original cleanup policy](quality.md#original-cleanup-policy) unless the user explicitly asks to keep originals.

## Scanned PDF OCR layer and bookmark repair

When the user wants a searchable scanned PDF (rather than or in addition to EPUB 3.3), write the independently verified proofread text back into the PDF using a **PDF incremental update**:

```sh
node <skill-directory>/scripts/quillbind.ts pdf repair-ocr /absolute/books/scanned.pdf --spec /tmp/work/spec.merged.json --verification /tmp/work/verification.json --render-manifest /tmp/work/pages-view/render-manifest.json --output /tmp/work/repaired.pdf --backup /tmp/work/scanned.backup.pdf --reports /tmp/work/repair-reports --json
```

Guarantees and explicit limits of `pdf repair-ocr`:

- **Proofread `blocks` are the sole text authority**: text written into the invisible (`3 Tr`) layer comes strictly from verified `blocks` and `footnotes`, never from stale hidden OCR streams or `rawOcrDraft`.
- **Deterministic line geometry with explicit block-level fallback**: each page maps proofread lines sequentially onto `geometry` boxes (priority: 1. existing OCR layer boxes, 2. `pdftotext -bbox-layout`, 3. `sharp` horizontal-projection line cuts on the rendered page PNG). When transcribed line counts do not match detected geometry boxes (or no line boxes exist), the writer falls back explicitly to block-level bounding boxes and records `mode: "block-fallback"` in `pdf-repair.json` (`pageAlignments[]`) rather than silently fabricating uniform line coordinates.
- **Embedded GlyphLess TrueType font and `Tz` horizontal fit**: embeds a minimal valid 1-glyph TrueType font (`/FontFile2`) with an explicit `/CIDToGIDMap` and `/ToUnicode` CMap, scaling each line horizontally via `Tz` to fit its target box within page bounds without right-edge clipping.
- **PDF incremental update**: preserves the original PDF byte prefix untouched (leaving all original image XObject streams, untouched objects, generation numbers, and `/ID[0]` intact) and appends updated page dictionaries (with `/ReaddleObject` and stale `3 Tr` OCR streams stripped), new invisible text streams, optional `/Outlines` bookmarks, and an incremental cross-reference section matching the source format (classic `xref` table or PDF 1.5+ `/XRef` stream).
- **Mandatory post-write readback gate**: verifies original byte-prefix preservation, bit-identical image XObject SHA-256 digests (`PDF_IMAGE_STREAM_MUTATED`), and normalized text readback via `pdftotext` (or internal parser fallback when Poppler is unavailable) against the verified spec; any text drift fails immediately with `PDF_OCR_LAYER_STALE`. Supply `pdfRepairReport` (`pdf-repair.json`) and `verificationReport` to `scripts/delivery-audit.ts audit`; once all readback checks and delivery audit pass (`status: "completed"`), delete the replaced original PDF or temporary backup per [original cleanup policy](quality.md#original-cleanup-policy) unless the user explicitly asks to keep originals.
