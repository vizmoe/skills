# Scanned PDF to EPUB Conversion

This reference defines the mandatory workflow and verification gates for converting PDFs into reflowable EPUB 3.4 books with Quillbind.

## Strict Prohibition: No Raw Local OCR Assembly

**Raw local OCR assembly (macOS Apple Vision, Tesseract, PaddleOCR, or custom OCR-to-EPUB scripts) is STRICTLY FORBIDDEN regardless of page count.**

- Local OCR engines may only be used as an optional *draft aid* inside the `pdf` sharded authoring workflow via `node <skill-directory>/scripts/quillbind.ts`.
- Every non-skipped page of a scanned or hybrid PDF must be visually read against its rendered page image (`previewPath` / adaptive tiles) by an author agent and independently verified against that same page image by a distinct verifier (`verifiedBy != transcribedBy`).
- Sign and merge verification evidence with `pdf sign-verification` before running `pdf build-epub`.
- Long scans (500–1,500+ pages) MUST be split into more parallel shards — NEVER bypassed with a raw OCR-to-EPUB script.

## Permitted Sharded Workflow

1. Triage PDF classification (`text` / born-digital vs `scanned` / `hybrid`).
   - Only genuine born-digital text-layer PDFs may set `pdfRoute: "born-digital"`.
   - Scanned and hybrid PDFs must set `pdfRoute: "scanned-visual"`.
2. Render previews with `--preview-format webp` (`--tile-mode none` when single-column pages fit ≤2048 px; `--tile-mode adaptive` for dense or multi-column pages). Inspect `previewPath`, never raw `.png`.
3. Process books depth-first from text-heaviest to image-heaviest in 16-page shards (author → fresh independent verifier), passing `--compact` CLI JSON.
4. Sign and merge `verification.json` via `node <skill-directory>/scripts/quillbind.ts pdf sign-verification` (every non-skipped page `status: "verified"`, `verifiedBy != transcribedBy`, `unresolved: []`, valid `renderSha256` and `contentSha256`).
5. Build the EPUB via `node <skill-directory>/scripts/quillbind.ts pdf build-epub` and emit `pdf-import.json`.
6. Run EPUBCheck 5.4.0, rendered Chromium QA, and `epub audit-text --include-review` before delivery. Confirm `high = 0` (including bare-CJK hard line wraps inside prose paragraphs) and inspect any remaining `review` findings in context.

## Delivery Audit Gate

`scripts/delivery-audit.ts` enforces blocking checks on PDF conversion records:

| Condition | Issue Code |
| --- | --- |
| `pdfRoute: "raw-ocr"`, `pdfConversion.rawOcr: true`, or unverified raw-OCR import report (`rawOcr: true` / `ocrEngine` without verified bypass-free pipeline) | `PDF_RAW_OCR_UNVERIFIED` |
| Invalid `pdfRoute` value (must be `"born-digital"` or `"scanned-visual"`) | `PDF_ROUTE_INVALID` |
| Scanned/hybrid PDF (`pdfRoute: "scanned-visual"`, `hasTextLayer: false`, or `pdfImportReport.classification: "scanned" \| "hybrid"`) missing `pdfVerification` / `verificationReport` | `PDF_VERIFICATION_MISSING` |
| Empty or incomplete `quillbind-pdf-verification` `pages[]` or missing required pages | `PDF_VERIFICATION_INCOMPLETE` |
| `transcribedBy === verifiedBy` or missing actor IDs | `PDF_SELF_APPROVAL_FORBIDDEN` |

Provide both `pdfImportReport` and `pdfVerification` (or `verificationReport`) for every scanned/hybrid PDF conversion.
