export {
  assertPdfSpecVerified,
  collectNoteRefsInPage,
  collectPageTranscribedLines,
  computePageContentSha256,
  extractBlockPlainText,
  guessLanguage,
  stitchPdfPagesInPlace,
  stripRunningHeadersAndFooters,
  validateSpecFootnotes,
  validateTableGrid,
  verifyPdfSpecPages,
} from "./pdf/spec-verify.js";
export {
  compilePdfPageMarkdown,
  type CompiledMarkdownPage,
} from "./pdf/shard-md-compile.js";
export {
  initPdfShards,
  initPdfSpec,
  mergePdfShards,
  validatePdfShard,
} from "./pdf/shard-workflow.js";
export { checkPdfSpec } from "./pdf/spec-check.js";
export {
  checkStitchSymmetry,
  detectCharsetAnomalies,
  isSuspectCurrencyMath,
  lintPdfShardPages,
} from "./pdf/shard-lint.js";
export {
  assertReadableTextEquivalent,
  checkPdfChapter,
  type PdfChapterCheckReport,
  type PdfChapterCheckSummary,
} from "./pdf/chapter-check.js";
export {
  formatCompactPageRanges,
  getPdfLedgerStatus,
  initPdfLedger,
  pdfLedgerFileSchema,
  pdfLedgerPageEntrySchema,
  pdfLedgerPageStateSchema,
  summarizePdfLedger,
  syncPdfLedger,
  type PdfLedgerFile,
  type PdfLedgerPageEntry,
  type PdfLedgerPageState,
  type PdfLedgerSummary,
} from "./pdf/ledger.js";
export {
  cleanPdfWorkDir,
  type CleanPdfWorkResult,
  type RemovedScratchDir,
} from "./pdf/clean-work.js";
export {
  signPdfVerification,
  type SignPdfVerificationOptions,
  type SignPdfVerificationResult,
} from "./pdf/sign-verification.js";
