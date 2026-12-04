# Existing EPUB popup notes

For metadata or naming requests involving scripted books, follow [preservation during organization](embedded-metadata.md#scripted-epubs-preserve-content-during-organization). This note-check workflow is for requested note inspection or interaction verification, not a prerequisite for routine organization.

Preserve the source EPUB. Begin with static inspection, which does not execute book scripts:

```sh
node <skill-directory>/scripts/quillbind.ts epub check-notes original.epub --json
```

The report inventories manifest `scripted` declarations, actual XHTML scripts and event handlers, local script hashes, note references, targets and backlinks. Recognized note references include standard `epub:type="noteref"` / `role="doc-noteref"` and Duokan `class="duokan-footnote"` links, whether placed directly on `<a href>` or on an immediate wrapper (such as `<sup>` or `<span>`) around a single `<a href>`; backlinks match either the link ID or the wrapper ID. `scripted-note-candidate` describes markup eligible for preservation; it does not establish the script's purpose, safety or working interactions. Undeclared scripts are still protected. Missing targets, duplicate IDs and unavailable script resources remain findings.

When the user requests interaction verification, run the explicit script check in the configured Chromium environment:

```sh
node <skill-directory>/scripts/quillbind.ts epub check-notes original.epub --execute-scripts --reports /absolute/path/to/reports --json
```

This creates a separate report directory per run. Each selected activation gets a fresh browser context. Only packaged local resources are served; the opaque-origin CSP sandbox and request interception block network connections, workers, frames, unexpected navigation, popups, downloads and dialogs. Regular layout/publication QA still disables book scripts. For untrusted books, the pinned QA container with `--network none` also isolates the process network. Browser restrictions do not prove arbitrary JavaScript safe.

Automatic cases use semantic same-document note targets with return links, and test click and keyboard activation. The expected popup must start hidden, become visible with the expected text inside the viewport, close, and return focus to the invoking reference. Opacity-based hiding is supported. Cases record passed steps, failures, screenshots and browser/environment evidence. A missing selector, script error, blocked resource or side effect fails the check; a working popup with a missing font is still a run with findings.

## Describe nonstandard interactions

Inspect the XHTML, CSS and script as data before selecting a different interaction. Distinguish self-contained DOM popup scripts from reader-native popup conventions and proprietary reader bridges: books targeting Duokan Reader, KOReader (`crengine`, which does not execute JavaScript), Readest (`foliate-js`) or Apple Books often rely on the reading app to intercept `epub:type="noteref"` or `class="duokan-footnote"` links without a book-side toggle script, or call host-specific globals (such as `window.ibooks`) or APIs blocked by the opaque-origin sandbox (`localStorage`, cross-document `fetch`/`XMLHttpRequest`). For books whose popups depend on the host reader or a proprietary bridge rather than a self-contained DOM script, use static `check-notes` (without `--execute-scripts`), report the reader-protocol dependency, and preserve the original resources through [OPF-only metadata maintenance](embedded-metadata.md#scripted-epubs-preserve-content-during-organization) or [reading repair](repair.md).

Some self-contained scripts use hover on desktop and press/release on touch, dynamically remove `href`, or clone note content into another element. Do not assume these behave like clickable backlinks. Save and edit the static report's `casePlan`, or create a source-bound case file:

```json
{
  "schemaVersion": 1,
  "inputSha256": "<SHA-256 from inspection>",
  "cases": [
    {
      "id": "reviewed-note-1",
      "document": "OEBPS/Text/chapter.xhtml",
      "trigger": "a[id=note_ref001]",
      "popup": "aside[id=note001]",
      "expectedText": "Expected note text from this source",
      "activations": ["hover", "touch"],
      "dismiss": { "gesture": "release" }
    }
  ]
}
```

```sh
node <skill-directory>/scripts/quillbind.ts epub check-notes original.epub --execute-scripts --cases cases.json --reports /absolute/path/to/reports --json
```

Use unique CSS selectors. `click` and `keyboard` cases dismiss via `{"selector":"#close"}` or `{"key":"Escape"}`; add `returnFocus` to check the exact return target. `hover` and `touch` can use `{"gesture":"release"}` for pointer leave or touch end. Touch uses Chromium mobile emulation, not a physical reading device. A hover/touch-only result says nothing about keyboard accessibility. Regenerate the source hash and review cases after any EPUB change; stale plans are rejected.

Explicit selectors can disambiguate a duplicated ID for an interaction test, while the original duplicate-ID findings remain errors. The top-level status can therefore be `fail` with `interactions.status: pass`. This does not repair the ambiguity. Explicit cases have completeness `not-assessed`; do not describe a few selected examples as all-book coverage. Missing automatic cases require an explicit plan rather than a partial automatic pass.

## Repairing unlinked note callouts (`epub link-notes`)

When an existing EPUB contains bare superscript note callouts (`<sup>1</sup>`, `<sup>[1]</sup>`, `<sup>①</sup>`, `<sup>*</sup>`) without hyperlinks — detected automatically as `UNLINKED_NOTE_CALLOUT` by `epub check-notes`, `epub audit`, and `pdf check-spec` (excluding scientific exponents, units like `m²`/`m³`, ordinals, and fractions) — repair the links **in place without re-transcribing any source PDF**:

```sh
# 1. Inspect matching strategy, linked count, and any unmatched callouts read-only:
node <skill-directory>/scripts/quillbind.ts epub link-notes book.epub --dry-run --json
# 2. Write a verified staged EPUB with bidirectional EPUB 3.3 noteref <-> aside links:
node <skill-directory>/scripts/quillbind.ts epub link-notes book.epub --output /tmp/work/linked.epub --reports /tmp/work/link-reports --json
# 3. For irregular box/blockquote/symbol notes, supply an explicit reviewed plan JSON:
node <skill-directory>/scripts/quillbind.ts epub link-notes book.epub --plan /tmp/work/note-plan.json --output /tmp/work/linked.epub --reports /tmp/work/link-reports --json
```

`epub link-notes` auto-detects `book-end-global` (single endnotes chapter), `book-end-grouped` (endnotes chapter partitioned by chapter headings), and `chapter-end` (per-chapter notes section), wraps contiguous `<aside epub:type="footnote" role="doc-footnote">` targets in `<div class="footnotes">` with bidirectional `role="doc-backlink"` links, patches **only** modified XHTML entries via `patchZip` (preserving all other ZIP entries, OPF, CSS, and images byte-for-byte), and runs internal validation, EPUBCheck, static `check-notes`, and Chromium reading/link QA (`<output>.reports/link-notes.json`). Never fabricate targets for callouts whose notes physically belong to another volume; report those unmatched callouts explicitly.

## Repair and handoff

For eligible local scripted-note candidates, a [reading repair](repair.md) preserves every content resource byte-for-byte and defers DOM/CSS/layout changes. Its integrity report records protected hashes and `interactions: not-run`. Ambiguous or complex interactions remain unsupported for repair. Publication repair, conversion and enrichment keep their existing release restrictions.

Report static findings and interaction outcomes separately. Link the JSON report and relevant screenshots, identify the source hash, selected cases, activation modes and untested scope, and confirm the original is unchanged. An `inspected` result means scripts did not run. Chromium success does not prove Apple Books/Kindle native popup support or EPUB publication conformance; all [release gates](quality.md) remain required.
