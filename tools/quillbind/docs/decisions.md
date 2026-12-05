# Architectural Decisions

- **Single canonical EPUB 3.4 output**: One standards-compliant reflowable EPUB 3.4 serves Apple Books, Kindle, Readium/Thorium, and Calibre; platform checks emit compatibility diagnostics rather than forking reader-specific builds.
- **Layered core architecture**: Foundation (`FOUNDATION_CORE_MODULES`) → Domain → Orchestration (`ORCHESTRATION_CORE_MODULES`), enforced by `scripts/check-architecture.ts`.
- **Image format preservation & WebP policy**: Preserve original raster bytes (`JPEG`/`PNG`/`GIF`/`SVG`) without lossy re-encoding; decode/verify dimensions via `sharp`. Center standalone block illustrations by default while preserving inline icon metrics.
- **Deterministic ZIP & metadata preservation**: Pack EPUBs with deterministic timestamps and stored `mimetype`; OPF-only metadata updates patch only `package.opf` while preserving all other archive members byte-for-byte.
- **Markdown & footnotes**: CommonMark + GFM tables + explicit directive syntax (`:ruby`, callouts, TeX→MathML); emit EPUB 3 `epub:type="noteref"` / `<aside epub:type="footnote">` without claiming Apple Books popup behavior beyond static markup.
- **ZhConvert lock & vertical horizontalization**: Network conversion (`https://zhconvert.org/`) requires `--online`, binds input/glossary SHA-256 into locks for offline replay, and horizontalizes vertical-writing Chinese EPUBs in memory in the same pass while preserving true RTL scripts (`ar`/`he`/`fa`/`ur`).
- **Standards registry**: All external spec/platform URLs and review dates live in `standards/registry.json` (checked by `scripts/check-locks.ts`).
