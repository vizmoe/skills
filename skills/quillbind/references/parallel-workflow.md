# Parallel subagent workflow (coordinator, worker, verifier)

When the host runtime provides subagent, multi-agent, task-fanout or worker-pool capabilities, accelerate multi-slice `quillbind` tasks by splitting execution into three explicit roles: **`coordinator`**, **`worker`**, and **`verifier`**.

This workflow is **agent-agnostic**: it does not depend on any vendor, IDE, CLI harness or specific model name. Map the three roles onto whatever subagent or parallel-task primitives the current agent environment offers; when running in a single-agent environment without subagents, execute the same isolated slices and independent verification gates sequentially.

## Subagent role contracts

Parsed directly by [scripts/skill-rules.ts](../scripts/skill-rules.ts):

| Role | Write scope | Self-approval | Responsibility |
| --- | --- | --- | --- |
| `coordinator` | `shared-plan-and-merge` | `forbidden` | Inspect inputs, take pre-run `scripts/delivery-audit.ts snapshot`, lock shared vocabularies/sources, partition non-overlapping slices, merge verified worker outputs, and assemble the final report. |
| `worker` | `assigned-slice-only` | `forbidden` | Execute deterministic transformations, source extraction or staged file writes strictly inside its assigned book, chapter or volume slice; never touch sibling slices or shared library sidecars. |
| `verifier` | `read-only-reports` | `allowed` | Independently audit worker outputs against source evidence, SHA-256 chains, rule tables, EPUBCheck/Ace/QA gates and Calibre sidecar snapshots; report defects back to the owning `worker` without editing target artifacts directly. |

### Non-collision invariants

1. **Disjoint ownership before launch**: never assign two `worker` instances to write the same file, staging directory, `.build.lock` or `.conversion.lock`. Every worker receives an explicit input digest, slice boundary and isolated staging path.
2. **Verifier never co-edits**: a `verifier` is strictly read-only on target books and intermediate specs, writing only isolated verification logs or read-only verification reports. When a check fails, route exact file/page/code diagnostics back to the owning `worker` to fix, then re-verify.
3. **No self-approval**: a `worker` or `coordinator` must never sign off on its own output as `verifier`; verification records must identify an independent `verifier` identity distinct from the producer.
4. **Single pre-run snapshot and shared locks**: the `coordinator` captures `scripts/delivery-audit.ts snapshot` and resolves shared read-only inputs (such as `--vocabulary` tag files or series-wide search locks) once before fanning out `worker` tasks, then runs `scripts/delivery-audit.ts audit` after all slices complete.
5. **Bounded concurrency for external services and heavy tools**: respect upstream rate limits (`novel`, `metadata catalog`, `bookwalker-search`, `zhconvert`) and host CPU/RAM budgets (Chromium `qa`, `cjxl`, EPUBCheck JVMs) by batching into sensible shard counts rather than spawning unbounded parallel processes.

## Parallelizable task blueprints across Quillbind

Use subagent parallelism whenever a task has clear isolation boundaries across any multi-book, multi-volume or multi-chapter operation:

| Task family | Isolation unit (`worker` slice) | `coordinator` synthesis | `verifier` gate |
| --- | --- | --- | --- |
| [PDF inspection, adaptive tiling, ledger & sharded transcription](pdf.md) | Complexity-weighted page shard (`shard-01`, `shard-02`, …) writing one clean `.md` or `.json` file per completed page from layout previews and adaptive visual tiles (`pdf validate-shard` per shard) | Run `pdf inspect --tile-mode adaptive --preview-format webp`, `pdf init-spec`, `pdf ledger init`, and `pdf shard-init`; run single-page dual-path smoke probe first; sync progress with `pdf ledger sync`, trial-check completed chapters via `pdf check-chapter`, crop figures via `pdf crop-figures`, merge with `pdf merge-shards`, and reclaim scratch caches with `pdf clean-work` | Run `pdf check-spec` (cached `inkStats`, ranked `priorityFindings[]`, `PDF_QA_NUMERIC_SIGN_ANOMALY`, `UNLINKED_NOTE_CALLOUT`, `ocrDiffSummary`), inspect source previews/tiles once without duplicate reads, audit `contact-sheet.png`, emit read-only `quillbind-pdf-verification` (`verifiedBy !== transcribedBy`), and reuse hash-bound `qaEvidence` when `--release` already verified the identical candidate |
| [Bilingual EPUB translation (zero API key)](bilingual-translation.md) | Token-budgeted chapter/unit shard (`shard-001.md` or `.json`) translated strictly by a dedicated `worker` subagent against locked `glossary.json` while preserving `⟦...⟧` atomic inline markers | Run `epub translate-plan`, classify undecided signature rows against real samples (`decidedBy: "agent"`), lock `glossary.json`, run `epub translate-shard-init`, `epub translate-validate-shard`, `epub translate-merge`, and build with `epub translate-build` | Run `epub translate-check` (missing units, echo, marker drift, numeric slot shift, script mismatch, glossary drift), spot-check early/late shards, emit read-only `quillbind-translation-verification` (`verifiedBy !== translatedBy`, shard `contentSha256`), and verify EPUBCheck, reading QA, and `scripts/delivery-audit.ts audit` |
| [Batch embedded metadata, tags, ratings, series & covers](embedded-metadata.md) | One ebook (`.epub` or `.cbz`) and its private staging path per worker (`bibliography-audit/clean`, `tags-audit/apply`, `ratings-clean`, `series-normalize`, `cover-audit/adopt`) | Snapshot Calibre sidecars once (`delivery-audit.ts snapshot`), freeze `--vocabulary` (`tag-vocabulary.json`), partition books, and consolidate final `delivery-report.json` | Independent metadata readback, `EPUBCheck` or `xmllint --nonet` ComicInfo XSD check, and `scripts/delivery-audit.ts audit` confirming untouched `metadata.db`, `metadata.opf` and `cover.jpg` |
| [Whole-series book naming](naming.md) | Per-volume or per-subseries bibliographic/BookWalker evidence gathering (`metadata bookwalker`, `edition`, `catalog`) | Combine verified volume evidence into one series inventory and run `scripts/naming.ts plan` | Run `scripts/delivery-audit.ts verify-naming` to verify all source SHA-256 digests, official vs `.5` numbering evidence, and zero destination collisions |
| [Markdown / blog authoring, novel collection & Chinese conversion](authoring.md) | Disjoint chapter `.md` files (formatting tables, `:ruby`, TeX math, footnotes) or independent volumes via `novel fetch --prepare-only` | Assemble `book.yaml` navigation order, resolve project metadata/conversion locks, and run `preflight` + `build` | Inspect `dist/reports/summary.json`, `epubcheck.json`, `ace/report.json`, `qa/report.json` and `conversion.json` (`runId` match and byte reproducibility) |
| [Batch EPUB repair & anthology splitting](local-splitting.md) | Disjoint subdirectories/books for `epub repair` / `repair-copy`, or per-volume inspection after `epub split-plan` / `epub split` | Approve split boundaries or per-book repair plans and aggregate batch outcomes (`partial` vs `completed`) | Verify chapter/asset/footnote closure (`epub check-notes`), `remaining-findings.json`, `validate` and unchanged source anthology hashes |
| [Multi-volume manga scan packaging](manga.md) | One volume scan directory/archive + its matched BookWalker lock (`manga package`) into a dedicated output `.cbz` | Resolve series BookWalker candidate URLs, assign volume slices, and collect per-volume SHA-256 manifests | Verify lossless JPEG XL round-trip evidence, page order, `ComicInfo.xml` 2.0 XSD validity, original JP release date policy, and untouched source scans |

## Standard handoff payload between roles

Keep inter-agent handoffs compact and deterministic by exchanging file paths and digests rather than pasting full book text into prompts:

1. **`coordinator` → `worker` brief**:
   - Task branch and reference file to follow (for example, `references/embedded-metadata.md`).
   - Exact owned input path(s), SHA-256 digest(s), and chapter/volume/book slice bounds.
   - Exact owned output staging path(s) and forbidden paths (sibling slices, source originals unless backed up, Calibre sidecars).
   - Completion criteria and required JSON summary fields.
2. **`worker` → `verifier` / `coordinator` report**:
   - Produced artifact/slice path(s) and SHA-256 digest(s).
   - Deterministic command exit codes and report file paths.
   - Explicit anomalies or unresolved items (never hidden or guessed).
3. **`verifier` → `worker` (on defect) or `coordinator` (on pass)**:
   - On defect: exact failing check code, file/page/line location, and minimal reproduction command routed directly to the owning `worker`.
   - On pass: verified artifact SHA-256 chain, executed validator list (`EPUBCheck`, `Ace`, `qa`, `xmllint`, `delivery-audit`), and remaining scope disclosures (`nativeReaderTesting: not-run`, sandbox browser limits, or unresolved upstream ISBNs).

## Operational invariants for large PDF & batch runs

1. **Single-page dual-path smoke probe before bulk fan-out**: before dispatching a large worker pool, run one real subagent end-to-end on a 1-page sample verifying runtime environment, pinned Node/tool path, private output write, and **both** receipt outcomes (an acceptable draft passes validation/verification, and an intentionally flawed draft is cleanly rejected and routed back without affecting sibling batches).
2. **Programmatic ledger & compact coordinator payloads**: drive resume, missing-page dispatch, valid-verification reuse, and single-page defect isolation through `pdf ledger init|sync|status`. Coordinators receive only compact counts, abnormal page ranges (`missingPages`, `needsFixPages`, `blockedFilterPages`), and artifact paths — never raw full-page prose. Workers and verifiers receive only the role-specific rules, page range, and paths they need, with read-only inputs and separate report directories so manifests cannot be clobbered.
3. **Micro-batch by visual complexity & deduplicate image reads**: batch standard single-column prose pages together while keeping dense multi-column, table, formula, or footnote pages in smaller shards. Provide page previews and adaptive tiles cleanly, track reviewed IDs in `tilesReviewed[]`, and avoid re-reading identical tiles within the same role (while keeping `worker` and independent `verifier` each inspecting source images independently).
4. **2-strike content-filter circuit breaker**: after two safety/content-filter refusals on the same page, mark it `blocked-filter` via `pdf ledger sync --blocked-pages` and continue all other batches instead of burning tokens in retry loops.
5. **Hash-bound QA reuse**: when `pdf build-epub --release` already ran full Chromium QA, the independent `verifier` can verify `qaEvidence` (`outputSha256`, `scenarioSetHash`, tool/EPUBCheck/Chromium versions) and record `qaReuse` in the delivery report rather than re-running identical browser QA — always still performing final post-install file SHA-256 readback.
