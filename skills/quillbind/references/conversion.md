# Format and Chinese conversion

## PDF to reflowable horizontal EPUB 3.3

For digital, scanned or hybrid `.pdf` sources — including visual tiling, per-page Markdown sharding, independent `verifier` sign-off (`quillbind-pdf-verification`), canonical `cover -> titlepage -> colophon -> toc` frontmatter ordering (excluding `colophon` from TOC), native MathML formulas, validated `rowspan`/`colspan` tables, deterministic non-destructive image restoration (`pdf enhance-image`), and parallel `coordinator` / `worker` / `verifier` execution — follow [PDF conversion](pdf.md) and [parallel subagent workflow](parallel-workflow.md).

Digital or hybrid PDFs whose pages all have `ocrTrust: "digital-native"` can run through `epub convert` directly (while pages with `ocrTrust: "unverified-embedded"` or `"none"` require `--spec` and an independent `--verification` file and fail with `PDF_OCR_VERIFICATION_REQUIRED` without them):

```sh
node <skill-directory>/scripts/quillbind.ts epub convert <source.pdf> [--theme literature|technical] [--spec <spec.json>] [--verification <verification.json>] --output <new.epub> --json
```

## MOBI and AZW3 to EPUB

Convert an existing `.mobi` or `.azw3` file to EPUB 3.3 through the skill helper:

```sh
node <skill-directory>/scripts/quillbind.ts epub convert <source.mobi|source.azw3> [--theme literature|technical] --output <new.epub> --json
```

The converter unpacks unencrypted PalmDB `BOOKMOBI` containers natively — MOBI 6, KF8 (`.azw3`), and combo MOBI+KF8 files using uncompressed, PalmDOC LZ77 or Huff/CDIC records — and reconstructs EPUB 3.3 chapters, stylesheets, images, cover metadata, navigation and internal links (`filepos` and `kindle:pos:fid`). CSS-less Kindle sources (such as MOBI 6) automatically adopt Quillbind's shared preset theme stylesheets (`base.css`, `theme.css`, `frontmatter.css`, defaulting to `literature` or selectable via `--theme`) alongside `reading.css` and language-aware `.opening` paragraph classes, whereas KF8/AZW3 books with surviving source stylesheets preserve their sanitized flow CSS plus `reading.css`. For an anthology that also needs volume splitting, either convert it to EPUB first or pass the `.mobi`/`.azw3` directly to [local splitting](local-splitting.md).

DRM-protected or encrypted Kindle files fail with `MOBI_ENCRYPTED`; never strip DRM. Output paths must be new `.epub` files so the original `.mobi` or `.azw3` remains untouched throughout conversion and verification. Without `--to`, the command validates the converted EPUB through internal EPUB 3.3 checks, actual EPUBCheck (`epubcheck.json`), sampled Chromium reading checks (`reading/`) and repeated-unpack byte equality, writing `<output>.reports/import.json` with `publicationReady: false` and `releaseGates: not-run`. Adding `--to <target>` runs the Chinese conversion and full publication release gates below. Once all required validators, independent readback and `scripts/delivery-audit.ts audit` pass (`status: "completed"`), delete the replaced original file per [original cleanup policy](quality.md#original-cleanup-policy) unless the user explicitly asks to preserve originals.

## Bilingual EPUB translation

To translate an `.epub` into a bilingual (or explicitly requested target-only) edition without external API keys — using coverage-complete DOM partitioning, atomic inline markers, `coordinator`-reviewed classification ledgers, dedicated `worker` subagent shards, independent `verifier` sign-off, and `lintCss`-compliant styling — follow [bilingual EPUB translation](bilingual-translation.md) and [parallel subagent workflow](parallel-workflow.md).

## Chinese script, custom glossary, and vertical-to-horizontal layout

All Traditional Chinese ebooks (`chineseScript: "traditional"` or `zh-Hant`/`zh-TW`/`zh-HK`/`zh-MO`) are converted to **Mainland Simplified Chinese** (`zh-Hans-CN`, converter `China`) via [繁化姬](https://zhconvert.org/), and all vertical-writing ebooks (`verticalLayout.isVertical: true`, e.g., `writing-mode: vertical-rl` or CJK `page-progression-direction="rtl"`) are converted to **horizontal writing** (`horizontal-tb` / `page-progression-direction="ltr"`). 本程式使用了繁化姬的 API 服務；繁化姬商用必須付費。

```sh
# Convert Traditional Chinese EPUB (auto-horizontalizes vertical layouts in the same pass) with optional custom glossary:
node <skill-directory>/scripts/quillbind.ts epub convert <source.epub> --to china [--glossary <glossary.json|glossary.txt>] --output <new.epub> --online --json

# Convert an already-Simplified or non-Chinese vertical-writing EPUB to horizontal layout:
node <skill-directory>/scripts/quillbind.ts epub horizontalize <source.epub> --output <new.epub> --json

# Convert metadata fields only via ZhConvert with optional custom glossary:
node <skill-directory>/scripts/quillbind.ts metadata zhconvert <fields.json> --to china [--glossary <glossary.json|glossary.txt>] --output <zhconvert.lock.json> --online --json
```

**Custom proper-noun replacement glossary (`--glossary <FILE>` / `book.yaml` `conversion.glossary`)**: maps directly onto ZhConvert's `userPreReplace`, `userPostReplace`, and `userProtectReplace` API parameters. Accepts either JSON (`{ "preReplace": {...}, "postReplace": {...}, "protect": [...] }`) or plain text (`#` comments, `[pre]`/`[post]`/`[protect]` headers defaulting to `[post]`, `source=target` lines for pre/post and one term per line for protect). The glossary SHA-256 is bound into conversion and metadata locks so changing a glossary forces an explicit `--online` refresh.

Markdown books use `build <book-directory> --to china|simplified|traditional|taiwan|hongkong [--glossary <FILE>] --json` (or `conversion.target` + `conversion.glossary` in `book.yaml`). EPUB 2 sources are upgraded to EPUB 3.4 via `epub repair` first.

Later runs are offline by default. Book locks live at `metadata/conversion.<target>.lock.json`; existing EPUB locks at `<source.epub>.<target>.conversion.lock.json`. Missing or stale locks fail until explicitly refreshed with `--online`. Set `ZHCONVERT_API_KEY` in the environment only if required; keep credentials out of book files and reports.

The primary language must be `zh` or `zh-*` for ZhConvert. Text, navigation, display metadata and Chinese language tags are updated; identifiers, dates, links, structure, images, fonts, styles, code, MathML, SVG, `translate="no"` and explicitly non-Chinese text are preserved. Vertical-to-horizontal conversion rewrites OPF `page-progression-direction="rtl"` → `"ltr"` (non-RTL scripts only), `primary-writing-mode`, CSS/inline `writing-mode: vertical-*` → `horizontal-tb`, strips `text-orientation`/`text-combine-upright`, flips CJK `dir="rtl"` → `"ltr"`, and normalizes Unicode vertical presentation forms (`U+FE10`–`U+FE48`) while preserving true RTL languages (`ar`/`he`/`fa`/`ur`).

Read [quality.md](quality.md) before handoff. Release checks remain mandatory.
