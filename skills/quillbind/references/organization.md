# General book and inbox organization

Use this workflow whenever the user asks to organize books, an inbox, or a folder (such as `整理`, `整理书籍`, `整理 inbox`, `organize books`, `organize inbox`, or combined requests like "整理 inbox 里的书籍并修复未通过 EPUBCheck 的文件"). General organization is a **composite multi-stage workflow**: screen every input file and execute **every applicable action below in order** rather than treating core organization steps — especially **splitting multi-book boxsets/omnibuses (`套装` / `合订本` / `全集`) into single-volume EPUBs** — as separate opt-in requests.

## Request scope classification

| Request class | Examples | Execution rule |
| --- | --- | --- |
| `general-organization` | "整理 inbox 里的书籍", "整理这些电子书", "organize this folder", "整理并修复未通过 EPUBCheck 的文件" | Execute **all applicable stages** in [Organization actions](#organization-actions) in order (stages 1–13). Never skip boxset/anthology splitting, format conversion, EPUB 3.4 repair, Traditional→Mainland Simplified conversion (with ZhConvert glossary support), vertical→horizontal layout conversion, bibliography/ISBN supplementation, rating cleanup, tag alignment, series normalization, cover inspection/adoption, naming, or post-verification original cleanup simply because each also has a standalone reference. |
| `narrow-scoped` | "只改标签", "仅补 ISBN", "只做命名方案", "仅检查注释", "只读检查", "仅修复这个 EPUB 的 EPUBCheck 错误" | Stay strictly inside the explicitly requested branch and field scope (e.g., tags-only never revises ISBNs, edits covers, or splits books; read-only inspection writes no files and deletes no originals). |
| `opt-in-only` | Non-China Chinese targets (`traditional`/`taiwan`/`hongkong`), bilingual/target-only translation, Chromium `--execute-scripts`, Markdown/novel authoring, in-place PDF OCR repair, preserving replaced originals | Never triggered implicitly by general organization; execute **only** when explicitly requested by the user. |

## Organization actions

Parsed directly by [scripts/skill-rules.ts](../scripts/skill-rules.ts) (via [scripts/organization-rules.ts](../scripts/organization-rules.ts)) and enforced by [scripts/delivery-audit.ts](../scripts/delivery-audit.ts) (via [scripts/audit-organization.ts](../scripts/audit-organization.ts)):

| Order | Action | Default policy | Trigger & required behavior |
| --- | --- | --- | --- |
| `1` | `snapshot-and-triage` | `required` | Always run first. Capture one pre-run `scripts/delivery-audit.ts snapshot` (protecting Calibre `metadata.db` stat-only, `metadata.opf` and `cover.jpg`), lock the active controlled tag vocabulary (`--vocabulary` / `QUILLBIND_VOCABULARY` / bundled baseline), and inspect every input by format (`.epub` via `inspect --json`, `.mobi`/`.azw3` container triage, `.cbz` root `ComicInfo.xml` & page list, `.pdf` via `pdf inspect`, or raw manga scan directories/archives). **Screen every `.epub`, `.mobi` and `.azw3` for multi-book boxset/omnibus structure (`套装` / `合订本` / `全集` / `全N册` / `omnibus`)** by reading actual NAV/NCX TOC, spine, title pages, copyright pages and chapter/footnote boundaries — never skip screening from the filename alone. |
| `2` | `split-anthologies` | `required-when-applicable` | **Split every verified multi-book boxset/omnibus/anthology (`.epub`, `.mobi` or `.azw3`) into individual single-volume EPUBs via [local splitting](local-splitting.md) (`epub split-plan` + `epub split`) BEFORE per-volume metadata, cover, series and naming work.** If structural defects (such as non-spine TOC chapters) block splitting, perform minimal preparatory reading repair on a staged copy first. Do **not** split an officially published single volume (such as a single-volume short-story collection or a single book with internal parts); record `single-volume` with evidence. If a true multi-book boxset cannot be split safely (e.g., DRM, scripted, or unverifiable single-volume boundaries), record `blocked-unsplittable` with exact refusal evidence rather than silently leaving it unsplit as out of scope. |
| `3` | `convert-formats` | `required-when-applicable` | Convert remaining non-EPUB ebook inputs into canonical reading formats before repair, metadata and naming: single-volume `.mobi`/`.azw3` → EPUB 3.3 via [conversion](conversion.md) (`epub convert <src> --output <new.epub>`); `.pdf` ebooks in the organized batch → reflowable horizontal EPUB 3.3 via [PDF conversion](pdf.md) (`epub convert` for `digital-native`, or tiled sharded transcription + independent `verifier` + `pdf build-epub` for scanned/unverified-OCR PDFs); raw manga scan directories/image archives → lossless JXL `.cbz` via [manga](manga.md) (`manga package`). Keep existing `.cbz` as `.cbz` (never re-encode pages for metadata edits) and keep native `.epub` manga as `.epub`. |
| `4` | `inspect-and-repair` | `required-when-applicable` | Check every resulting EPUB with `inspect`, `epub audit`, EPUBCheck 5.4.0, [paginated image-layout checks](inspection.md#paginated-image-layout-checks), and static `epub check-notes` when footnotes or scripts are present. Whenever an EPUB is EPUB 2, fails EPUBCheck, or has repairable structural, navigation, CSS, standalone-image-centering or layout defects, upgrade and repair directly to EPUB 3.4 ([repair](repair.md): `epub repair` or `epub repair-directory`), preserving content and eligible scripted notes byte-for-byte. When static `check-notes` / `epub audit` detects `UNLINKED_NOTE_CALLOUT` with in-volume note targets, repair bidirectional note links in place with `epub link-notes` ([note checks & linking](notes.md)). Report `review-required` or unsupported blockers explicitly without stripping scripts. |
| `5` | `convert-traditional-to-simplified` | `required-when-applicable` | Convert every Traditional Chinese book (`chineseScript: "traditional"` or `zh-Hant`/`zh-TW`/`zh-HK`/`zh-MO`) to Mainland Simplified Chinese (`zh-Hans-CN`) via `https://zhconvert.org/` (`epub convert <src.epub> --to china [--glossary <FILE>] --output <new.epub> --online`). Support custom proper-noun replacement glossaries (`userPreReplace`, `userPostReplace`, `userProtectReplace`) via `--glossary <FILE>` whenever a glossary is supplied or series/domain terminology requires deterministic overrides. When the source is also vertical-writing, `epub convert --to china` horizontalizes it in the same pass without creating an extra intermediate EPUB. |
| `6` | `convert-vertical-to-horizontal` | `required-when-applicable` | Convert every vertical-writing book (`verticalLayout.isVertical: true`, e.g., `writing-mode: vertical-rl` or CJK `page-progression-direction="rtl"`) into horizontal writing (`horizontal-tb` / `page-progression-direction="ltr"`, with vertical presentation punctuation normalized). Traditional Chinese vertical books are horizontalized automatically during stage 5 (`epub convert --to china`); already-Simplified or non-Chinese vertical books run `epub horizontalize <src.epub> --output <new.epub>`. True RTL languages (`ar`/`he`/`fa`/`ur`) keep their RTL direction untouched. |
| `7` | `supplement-bibliography` | `required` | Identify edition class (`retail`, `self-made` 录入本, `compilation`, `doujin`, `scan-derived`) from internal title/copyright/colophon pages; lock authoritative upstream records per book type ([BookWalker](bookwalker.md) for light novels/manga using JP print-then-electronic date and JP-only fallback when no Taiwan volume exists; three-tier publisher `metadata edition` → `metadata catalog` → verified edition page for ordinary CN/JP/EN books in [bibliography](bibliography.md)). Unify Chinese work titles, synopses, series names and Chinese-sphere author names to `zh-cn` exclusively via `metadata zhconvert --to china [--glossary <FILE>]` (`zhconvertLock`); normalize contributors by origin (`chinese-sphere` → `zh-cn`, `japanese` → `ja`, `other` → `en`); strip watermarks/provenance from synopses (translating JP LN/manga synopses to `zh-cn`); actively complete missing EPUB ISBNs (print preferred over eISBN; retain valid existing ISBNs on lookup failure/conflict; skip CBZ). Apply via `metadata bibliography-audit` + reviewed plan + `metadata bibliography-clean` ([embedded metadata](embedded-metadata.md)). |
| `8` | `clean-ratings` | `required` | Remove all star/community rating metadata and zero/empty residue (`calibre:rating`, rating-typed Calibre custom metadata, CBZ `CommunityRating`) via `metadata ratings-clean` (using `metadata ratings-audit` + `--plan` only when unknown custom scores need explicit classification), preserving `AgeRating` and prose opinions, and re-audit to confirm zero remaining scores ([embedded metadata](embedded-metadata.md#remove-score-metadata-completely)). |
| `9` | `align-tags` | `required` | Audit and align embedded tags (`dc:subject` in EPUB / `Genre` in CBZ) against the active controlled vocabulary (`scripts/tags.ts audit` + `metadata tags-audit` + reviewed plan + `metadata tags-apply`) following [tag management](tags.md) work-type rules (`light-novel`, `manga`, `art-book`); preserve unknown/unmapped tags for explicit review rather than silently dropping or coarsening them. |
| `10` | `normalize-series` | `required` | Run **after** bibliography supplementation so upstream importers do not restore bundle names. Audit and normalize genuine story-series membership (`story-continuity` / `shared-protagonist-world`) and ASCII Arabic positions via [story series normalization](series.md) (`metadata series-audit` + `metadata series-normalize`), stripping marketing bundle counts (`全3册`, `套装共3册`), unifying Chinese series names to `zh-cn`, preserving original numerals in title text, and clearing non-story groupings (`series: null, position: null`). |
| `11` | `check-and-adopt-covers` | `required-when-applicable` | Inspect every organized book's cover declarations, visual legibility, geometry and volume match — especially newly split single volumes whose source bundle cover cannot be reused. Retain a clean, verified single-volume official cover when already present. When a cover is missing, broken, placeholder, cropped/distorted, or carries a bundle/wrong-volume image, retrieve the official edition cover (`metadata cover-fetch`), visually inspect candidate vs current cover, and adopt losslessly via [cover selection and adoption](covers.md) (`metadata cover-audit` + `metadata cover-adopt`, never stretching/padding/upscaling/redrawing; report scripted-EPUB cover blockers explicitly). |
| `12` | `standardize-naming` | `required` | Standardize titles and output filenames across all book types via [whole-series naming](naming.md) (`scripts/naming.ts plan` + `scripts/delivery-audit.ts verify-naming`): series books use `{main series} ({number}) {volume title, if any}` (or `{main series} {official subseries} ({number}) {volume title, if any}`) in priority `official-unified` → `official-subseries` → `local-insertion` (`.5` / `.5-01`, filename-only); standalone non-series books keep their matched edition title (`zh-cn` for Chinese works). Verify real source SHA-256 digests and zero destination collisions before renaming or moving files. |
| `13` | `validate-audit-and-cleanup` | `required` | Run actual validators on every changed/created artifact (EPUBCheck 5.4.0 for `.epub`, `xmllint --nonet` ComicInfo 2.0 XSD for `.cbz`, browser QA / paginated image-layout checks where applicable) and independent metadata/content readback. Run `scripts/delivery-audit.ts audit --input delivery-report.json --before before-sidecars.json --report-md delivery-report.md` verifying SHA-256 chains, `anthologyScreening`, script/layout conversions, untouched Calibre sidecars, ISBN/author/`zh-cn`/synopsis rules, and final status. Only after every required validator, readback and audit pass (`status: "completed"`), delete replaced original source files (replaced `.mobi`/`.azw3`/`.pdf`/scans, replaced source anthologies after all split volumes pass, and temporary in-place backups; `originalDisposition: "deleted-after-verification"`) unless the user explicitly requested preserving originals (`preserved-by-user`). Never delete originals on failed, `partial` or `blocked` runs ([quality](quality.md)). |

## Opt-in actions excluded from default organization

Parsed directly by [scripts/skill-rules.ts](../scripts/skill-rules.ts) and enforced by [scripts/delivery-audit.ts](../scripts/delivery-audit.ts):

| Action | Default policy | Required trigger |
| --- | --- | --- |
| `non-china-zhconvert` | `opt-in-only` | Non-Mainland Chinese script/regional conversion (`traditional`, `taiwan`, `hongkong`) runs only when explicitly requested; Traditional Chinese → Mainland Simplified Chinese (`china`) is handled by stage 5. |
| `bilingual-translation` | `opt-in-only` | Bilingual or target-only EPUB translation (`epub translate-*`) runs only when translation is explicitly requested. |
| `execute-note-scripts` | `opt-in-only` | Chromium interactive popup-script execution (`epub check-notes --execute-scripts`) runs only when popup interaction verification is explicitly requested; default organization uses static `check-notes` and preserves scripts byte-for-byte. |
| `markdown-or-novel-authoring` | `opt-in-only` | Markdown manuscript building (`init`/`preview`/`build`) and novel-site collection (`novel collect`/`build`) are new-publication workflows outside existing-book organization. |
| `pdf-ocr-inplace-repair` | `opt-in-only` | Incremental scanned-PDF OCR/bookmark repair (`pdf repair-ocr`) runs only when the user explicitly requests repairing a PDF in place rather than converting it to EPUB. |
| `preserve-originals` | `opt-in-only` | Keeping replaced originals or temporary backups on disk (`originalDisposition: "preserved-by-user"`) applies only when the user explicitly requests keeping originals (or automatically on read-only / non-`completed` runs). |

## Anthology screening dispositions

Parsed directly by [scripts/skill-rules.ts](../scripts/skill-rules.ts) and enforced by [scripts/delivery-audit.ts](../scripts/delivery-audit.ts):

| Disposition | Requires evidence | Blocks completed | Rule |
| --- | --- | --- | --- |
| `single-volume` | `yes` | `no` | Verified single published book/volume (including official single-volume short-story collections, essays, or single books divided into internal Parts I/II/III) — not a multi-book boxset/omnibus; no split performed. |
| `split-completed` | `yes` | `no` | Verified multi-book boxset/omnibus (`套装` / `合订本` / `全集`) split into two or more individual single-volume EPUBs via `epub split-plan` + `epub split`, with per-volume metadata, cover, naming and validation checks completed. |
| `preserved-by-user` | `yes` | `no` | Multi-book boxset/omnibus kept unsplit **only** because the user explicitly instructed not to split bundles in this run. |
| `blocked-unsplittable` | `yes` | `yes` | Multi-book boxset/omnibus could not be split safely (e.g., scripted/DRM/unsupported archive or unverifiable single-volume boundaries); report explicitly and do not mark the item or run `completed` without an explicit user waiver. |
| `not-applicable` | `no` | `no` | Non-EPUB/Kindle input format (such as `.cbz` or manga scans) or narrow non-organization workflow; invalid for `.epub`, `.mobi` or `.azw3` items under `workflow: "general-organization"`. |

## Anthology screening and partial-blocker rules

1. **Always screen actual book structure, not filenames alone.** Check both obvious bundle markers (`套装`, `合订本`, `全集`, `全N册`, `共N册`, `典藏套装`, `系列合集`, `omnibus`, `box set`, `complete trilogy`) and unflagged files whose NAV/NCX TOC, spine, multiple title/copyright/colophon pages, or multiple distinct ISBNs reveal more than one independently published volume.
2. **Split before per-volume maintenance.** Splitting an anthology in stage 2 produces distinct single-volume EPUBs so stages 4–11 run on each resulting volume independently (each volume gets its own ISBN, publisher, date, synopsis, tags, story-series position, single-volume official cover, and whole-series filename). Never apply bundle-level metadata or a bundle cover to split single volumes.
3. **Never confuse `series-normalize` with splitting.** `metadata series-normalize` only edits embedded series metadata on a single file; it does not split files. The rule in [series.md](series.md) to clear non-story groupings without splitting applies to that single metadata writer, **not** as an excuse to skip stage 2 (`split-anthologies`) during general organization.
4. **Isolate partial blockers without stalling the batch.** If one boxset in an inbox cannot be split safely (for example, a scripted EPUB or an anthology with unverifiable volume boundaries), record `anthologyScreening: { "disposition": "blocked-unsplittable", "evidence": [...] }`, keep that source anthology untouched, complete all independent authorized operations (such as OPF-only metadata writes on that book if appropriate, plus full organization on every other book in the batch), and report `status: "partial"` (or `blocked` if nothing completed).
5. **Parallelize independent books with subagents.** For multi-book inbox batches, run stage 1 (`coordinator`: snapshot, vocabulary lock, file/anthology triage) once, fan out disjoint books or split volumes to `worker` subagents, and audit outputs read-only through an independent `verifier` ([parallel subagent workflow](parallel-workflow.md)).

## General-organization delivery report evidence

Include `workflow: "general-organization"`, `actionsExecuted` (and `explicitlyRequestedActions` if any opt-in action was explicitly authorized), and per-item `anthologyScreening` in `delivery-report.json` when running `scripts/delivery-audit.ts audit`. For a 1-to-N anthology split, either record `finalOutputs` (two or more hash-verified single-volume EPUBs) on the anthology item or record each split volume with `final` and `anthologyScreening.splitVolumeCount >= 2`:

```json
{
  "schemaVersion": 1,
  "workflow": "general-organization",
  "status": "completed",
  "actionsExecuted": [
    "snapshot-and-triage",
    "split-anthologies",
    "inspect-and-repair",
    "supplement-bibliography",
    "clean-ratings",
    "align-tags",
    "normalize-series",
    "check-and-adopt-covers",
    "standardize-naming",
    "validate-audit-and-cleanup"
  ],
  "items": [
    {
      "source": { "path": "/abs/inbox/trilogy-boxset.epub", "sha256": "<64-hex>" },
      "finalOutputs": [
        { "path": "/abs/inbox/三体 (01) 地球往事.epub", "sha256": "<64-hex>" },
        { "path": "/abs/inbox/三体 (02) 黑暗森林.epub", "sha256": "<64-hex>" },
        { "path": "/abs/inbox/三体 (03) 死神永生.epub", "sha256": "<64-hex>" }
      ],
      "originalDisposition": "deleted-after-verification",
      "anthologyScreening": {
        "disposition": "split-completed",
        "evidence": [
          "Verified 3 independently published volumes from NAV, copyright pages and spine boundaries."
        ]
      }
    }
  ]
}
```
