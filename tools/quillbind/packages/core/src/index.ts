export * from "./model.js";
export {
  openBook,
  bookSchema,
  schemaJson,
  taxonomy,
  validIsbn,
  validLanguage,
} from "./config.js";
export type { BookProject, BookConfig } from "./config.js";
export {
  BOOK_THEMES,
  isBookTheme,
  loadPresetStyles,
  loadPresetStylesSync,
  isOpeningParagraphAfter,
  paragraphGapClass,
  paragraphAlignClass,
} from "./styles.js";
export type { BookTheme, PresetStylesheet } from "./styles.js";
export { resolveMetadata, lockedMetadata } from "./metadata.js";
export { preflightBook } from "./preflight.js";
export { buildBook, doctor } from "./pipeline.js";
export { previewBook } from "./preview.js";
export {
  validateEpub,
  inspectEpub,
  validateInternal,
  compatibilityLint,
} from "./validate.js";
export { runQa } from "./qa.js";
export { computeQaScenarioSetHash } from "./qa-plan.js";
export type { RepairPlan, RepairAction } from "./repair-plan.js";
export { auditEpub, repairEpub } from "./repair.js";
export { auditEpubAds } from "./ad-audit.js";
export type {
  AdAuditOptions,
  AdAuditReport,
  AdAuditSummary,
  AdFindingCategory,
  AdImageCandidate,
  AdImageFinding,
  AdMetadataFinding,
  AdSeverity,
  AdSpinePosition,
  AdTextFinding,
} from "./ad-audit.js";
export { auditEpubText } from "./text-audit.js";
export type {
  TextAuditFinding,
  TextAuditOptions,
  TextAuditReport,
  TextAuditSummary,
  TextFindingCode,
  TextFindingSeverity,
} from "./text-audit.js";
export { repairDirectory } from "./repair-directory.js";
export type { DirectoryRepairEntry } from "./repair-directory.js";
export { convertEpub } from "./convert-epub.js";
export {
  convertKindleToEpub,
  unpackKindle,
  isKindlePath,
  isKindleBytes,
} from "./kindle.js";
export type { KindleFormat } from "./kindle.js";
export * from "./pdf-model.js";
export {
  isPdfPath,
  isPdfBytes,
  normalizeExtractedPdfText,
  parsePdftotextBboxLayout,
  boundRenderJobs,
  classifyPageVisualComplexity,
  resolveEffectiveTileMode,
  splitContiguousPageBatches,
  estimatePageImageTokens,
  planPdfShards,
  detectLineGeometryFromImage,
  sliceRenderedPageTiles,
  stripInvisibleOcrFromContentStream,
  extractOutline,
  inspectPdf,
  extractPdfRawPages,
} from "./pdf-binary.js";
export type {
  ContiguousPageBatch,
  PageVisualComplexityAnalysis,
} from "./pdf-binary.js";
export {
  buildGlyphLessTrueTypeFont,
  verifyPdfOcrLayerReadback,
  repairScannedPdf,
} from "./pdf-repair.js";
export {
  computePageContentSha256,
  extractBlockPlainText,
  collectPageTranscribedLines,
  validateTableGrid,
  collectNoteRefsInPage,
  validateSpecFootnotes,
  verifyPdfSpecPages,
  assertPdfSpecVerified,
  stripRunningHeadersAndFooters,
  stitchPdfPagesInPlace,
  guessLanguage,
  initPdfSpec,
  initPdfShards,
  compilePdfPageMarkdown,
  validatePdfShard,
  mergePdfShards,
  checkPdfSpec,
  checkStitchSymmetry,
  detectCharsetAnomalies,
  isSuspectCurrencyMath,
  lintPdfShardPages,
  assertReadableTextEquivalent,
  checkPdfChapter,
  formatCompactPageRanges,
  getPdfLedgerStatus,
  initPdfLedger,
  pdfLedgerFileSchema,
  pdfLedgerPageEntrySchema,
  pdfLedgerPageStateSchema,
  summarizePdfLedger,
  syncPdfLedger,
  cleanPdfWorkDir,
  signPdfVerification,
} from "./pdf-shard.js";
export type {
  CleanPdfWorkResult,
  PdfChapterCheckReport,
  PdfChapterCheckSummary,
  PdfLedgerFile,
  PdfLedgerPageEntry,
  PdfLedgerPageState,
  PdfLedgerSummary,
  RemovedScratchDir,
  SignPdfVerificationOptions,
  SignPdfVerificationResult,
} from "./pdf-shard.js";
export {
  cropPdfFigures,
  enhancePdfImage,
  pdfCropBoxSpecSchema,
  pdfCropPlanSchema,
  renderPdfSpecToEpub,
  buildEpubFromPdfSpec,
  convertPdfToEpub,
} from "./pdf-epub.js";
export type {
  PdfCropBoxSpec,
  PdfCropFiguresReport,
  PdfCropPlan,
  PdfCroppedFigureRecord,
} from "./pdf-epub.js";
export * from "./bilingual-model.js";
export {
  MARKER_OPEN,
  MARKER_CLOSE,
  INLINE_MARKER_MAX_CHARS,
  INLINE_MARKER_WORDLESS_MAX_CHARS,
  isWordlessInline,
  canBeInlineMarker,
  markerTagName,
  formatMarkerToken,
  MarkerOrdinalSupply,
  findMarkers,
  reconcileMarkers,
  splitOnMarkers,
} from "./bilingual-markers.js";
export type {
  MarkerReconciliation,
  MarkerTextSegment,
} from "./bilingual-markers.js";
export {
  DEFAULT_TRANSLATION_TOKEN_BUDGET,
  extractBookDisplayProfile,
  isBlockElement,
  estimateTranslationTokens,
  computeBlockSignature,
  assertTranslatableEpub,
  buildTranslationLedger,
  validateLedgerRowState,
  planTranslationShards,
  resolveBodyElementPath,
  resolveRelativeElementPath,
  partitionEpubForTranslation,
  createTranslationPlan,
} from "./bilingual-plan.js";
export {
  computeShardContentSha256,
  activePlanUnits,
  renderTranslationShardMarkdown,
  compileTranslationShardMarkdown,
  initTranslationShards,
  validateTranslationShard,
  mergeTranslationShards,
  verifyTranslationRecords,
  assertTranslationVerified,
  checkTranslationMerged,
} from "./bilingual-shard.js";
export {
  bilingualStylesheetCss,
  deriveBilingualUuid,
  renderBilingualEpub,
  buildBilingualEpub,
} from "./bilingual-build.js";
export type { BilingualRenderResult } from "./bilingual-build.js";
export {
  conversionTarget,
  conversionTargets,
  normalizeZhconvertGlossary,
  parseZhconvertGlossaryText,
  readZhconvertGlossaryFile,
  resolveBookGlossary,
  zhconvertNotice,
} from "./zhconvert.js";
export type {
  ConversionTarget,
  ConversionOptions,
  ZhconvertGlossary,
  NormalizedZhconvertGlossary,
} from "./zhconvert.js";
export {
  detectChineseScript,
  detectVerticalLayout,
  horizontalizeEpub,
  horizontalizeEpubBytes,
} from "./horizontalize.js";
export type {
  ChineseScriptDetection,
  VerticalLayoutReport,
} from "./horizontalize.js";
export {
  collectMetadataZhconvert,
  readMetadataZhconvertLock,
  resolveMetadataZhconvert,
  metadataZhconvertInputSchema,
  metadataZhconvertLockSchema,
} from "./metadata-zhconvert.js";
export type {
  MetadataZhconvertInput,
  MetadataZhconvertLock,
} from "./metadata-zhconvert.js";
export { initBook, prepareBook } from "./init.js";
export { inspectNovel, fetchNovelBook, selectNovelVolumes } from "./novel.js";
export type { NovelOptions, FetchNovelOptions } from "./novel.js";
export type {
  NovelCatalog,
  NovelVolume,
  NovelChapter,
  NovelSite,
} from "./novel-model.js";
export { inspectionSummary, formatInspection } from "./inspection.js";
export type { InspectionReport } from "./inspection.js";
export {
  inspectImageLayout,
  IMAGE_LAYOUT_HAZARD_CODES,
} from "./image-layout.js";
export type { ImageLayoutHazardCode } from "./image-layout.js";
export { VERSION } from "./runtime.js";

/** Supported workflows; EPUB publication retains every EPUB release gate. */
export const formats = {
  inputs: ["markdown-book", "epub", "pdf", "novel-url", "manga-scans"],
  outputs: ["epub", "cbz", "pdf"],
  kindleInputFormats: ["mobi", "azw3"],
  pdfInputModes: [
    "inspect",
    "init-spec",
    "shard-init",
    "validate-shard",
    "check-spec",
    "check-chapter",
    "merge-shards",
    "ledger",
    "crop-figures",
    "enhance-image",
    "build-epub",
    "repair-ocr",
    "clean-work",
    "convert",
  ],
  mangaInputFormats: ["image-directory", "zip", "cbz"],
  epubInputModes: [
    "audit",
    "audit-ads",
    "audit-text",
    "check-notes",
    "link-notes",
    "repair",
    "repair-directory",
    "horizontalize",
    "convert",
    "enrich",
    "split-plan",
    "split",
    "translate-plan",
    "translate-shard-init",
    "translate-validate-shard",
    "translate-merge",
    "translate-check",
    "translate-build",
  ],
} as const;

export {
  auditBibliography,
  applyBibliography,
  auditFileBibliography,
  cleanBibliography,
} from "./bibliography-file.js";
export type { BibliographyPlan } from "./bibliography-file.js";
export {
  auditTags,
  applyTags,
  auditFileTags,
  applyFileTags,
  comicSequence,
  insertComicElement,
  loadTagVocabulary,
} from "./tags-file.js";
export type { TagsDecision, TagsPlan } from "./tags-file.js";
export {
  collectCatalog,
  deriveCatalog,
  readCatalogLock,
  resolveCatalog,
  selectCatalogProviders,
  upgradeWeReadCoverUrl,
  wereadCoverCandidateUrls,
  catalogProviders,
  catalogProviderNames,
} from "./catalog.js";
export type {
  CatalogEntry,
  CatalogLock,
  CatalogMetadata,
  CatalogProvider,
  CatalogQuery,
} from "./catalog.js";
export {
  collectEdition,
  deriveEdition,
  extractEdition,
  readEditionLock,
  resolveEdition,
} from "./edition.js";
export type {
  EditionLock,
  EditionMetadata,
  EditionSelection,
} from "./edition.js";
export {
  collectBookWalker,
  resolveBookWalker,
  readBookWalkerLock,
  parseBookWalker,
} from "./bookwalker.js";
export type {
  BookWalkerLock,
  BookWalkerMetadata,
  BookWalkerSelection,
} from "./bookwalker.js";
export {
  bookWalkerSearchQuerySchema,
  collectBookWalkerSearch,
  parseBookWalkerSearch,
  readBookWalkerSearchLock,
  resolveBookWalkerSearch,
} from "./bookwalker-search.js";
export type {
  BookWalkerSearchCandidate,
  BookWalkerSearchDiagnostic,
  BookWalkerSearchLock,
  BookWalkerSearchQuery,
  BookWalkerSearchSite,
} from "./bookwalker-search.js";
export {
  coverAddress,
  coverFetchSelectionSchema,
  readCoverLock,
  resolveCoverFetch,
} from "./cover-fetch.js";
export type {
  CoverFetchOptions,
  CoverFetchSelection,
  CoverLock,
} from "./cover-fetch.js";

export { enrichEpub, applyBookWalkerMetadata } from "./enrich-epub.js";

export { packageManga } from "./manga.js";
export { checkNotes } from "./check-notes.js";
export {
  buildNoteLinkPlan,
  epubLinkNotePairSchema,
  epubLinkNotesPlanSchema,
  linkEpubNotes,
} from "./link-notes.js";
export type {
  EpubLinkNotePair,
  EpubLinkNotesPlan,
  LinkNotesPlanSummary,
  LinkNotesResult,
  UnmatchedCalloutReport,
} from "./link-notes.js";
export {
  detectUnlinkedNoteCalloutsInEpub,
  detectUnlinkedNoteCalloutsInSpec,
  isFalsePositiveSupContext,
  isNoteSectionHeading,
  normalizeCalloutLabel,
  normalizeChapterMatchTitle,
} from "./unlinked-notes.js";
export {
  auditFileRatings,
  cleanRatings,
  auditRatings,
  applyRatings,
} from "./ratings.js";
export {
  auditFileSeries,
  normalizeSeries,
  auditSeries,
  applySeries,
} from "./series-file.js";
export {
  auditFileCover,
  adoptCover,
  auditCover,
  applyCover,
} from "./covers.js";
export {
  inspectCoverDeclarations,
  type CoverDeclarationFinding,
  type CoverDeclarationFindingCode,
  type CoverDeclarationReport,
} from "./cover-epub.js";
export {
  inspectCoverQuality,
  evaluateCoverQualityMetrics,
  COVER_MIN_SHORT_EDGE,
  COVER_MIN_LONG_EDGE,
  COVER_RECOMMENDED_WIDTH,
  COVER_RECOMMENDED_HEIGHT,
  type CoverQualityFinding,
  type CoverQualityFindingCode,
  type CoverQualityMetrics,
  type CoverQualityReport,
} from "./cover-quality.js";
export { auditFileSplit, auditSplit, applySplit, splitEpub } from "./split.js";
export type { SplitPlan } from "./split.js";
