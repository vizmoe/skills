import path from "node:path";
import { object, strings } from "./tag-vocabulary.ts";
import { BIBLIOGRAPHY_RULES, type BibliographyRules } from "./rules.ts";
import { readEvidenceJson, type AuditIssue } from "./audit-shared.ts";
import { inspectEpubOpf, type EpubOpfSummary } from "./audit-epub-opf.ts";
import {
  auditDeclaredTranslators,
  auditOpfTranslatorsForSingleOutput,
  auditTranslatorDisposition,
} from "./audit-translators.ts";
import {
  auditStandaloneOpfSubtitles,
  auditSubtitleDisposition,
  extractLockSubtitles,
} from "./audit-subtitles.ts";

/**
 * PRC-only Simplified Chinese characters verified to have zero overlap with
 * JIS X 0208 Japanese kanji (Shinjitai or Kyujitai). Used to detect improper
 * simplified-Chinese conversions of Japanese author names such as 西尾维新.
 */
const PRC_SIMPLIFIED_FOR_JA_RE =
  /[\u8ba0-\u8c36\u7ea0-\u7f2a\u9485-\u9576\u8d1d-\u8d63\u8f66-\u8f9a\u9a6c-\u9aa7\u9e1f-\u9e74\u95e8-\u961b\u89c1-\u89ca\u98ce-\u98da\u9875-\u989e\u97e6-\u97ec\u9c7c-\u9cc7长飞东树龙岛泽边桥宫黑步户极沟仓冻砾坚义达陆辽启彻荣凑时书华兰卫冈剑勋历厉发圣樱润滨濑爱环现电畅矶祯笔笃简联聪胜腾艺节莲莹苏萧萨蓝蚀阳阴际陈隐雾齐乡刘孙张杨赵郑邓罗卢乔远连进迟迈帅师归灵焕灿烧热为习买吴刚创开汤岚图阶药显盐]/gu;

const SERIES_STEM_RE =
  /^(.+?)\s+\((\d{2,}(?:\.\d+)?(?:-\d{2})?)\)(?:\s+(.+))?$/u;
const COVER_MIN_SHORT_EDGE = 300;
const COVER_MIN_LONG_EDGE = 450;
const COVER_RECOMMENDED_WIDTH = 450;
const COVER_RECOMMENDED_HEIGHT = 650;

export function findSimplifiedChineseCharsForJapanese(name: string): string[] {
  return [...new Set(name.match(PRC_SIMPLIFIED_FOR_JA_RE) ?? [])];
}

function normalizeTitleForFilenameComparison(value: string): string {
  return value
    .normalize("NFC")
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/\s*[:：]\s*/gu, "：");
}

function isLocalInsertionExempt(item: Record<string, unknown>): boolean {
  if (item.namingBasis === "local-insertion") return true;
  return object(item.naming) && item.naming.basis === "local-insertion";
}

function hasDeclaredItemSeries(item: Record<string, unknown>): boolean {
  if (typeof item.series === "string" && item.series.trim()) return true;
  return (
    object(item.series) &&
    typeof item.series.name === "string" &&
    Boolean(item.series.name.trim())
  );
}

function isSeriesOutput(
  opf: EpubOpfSummary,
  outputPath: string,
  item: Record<string, unknown>,
): boolean {
  const filenameStem = path
    .basename(outputPath, path.extname(outputPath))
    .normalize("NFC")
    .trim();
  const opfTitle = (opf.titles[0] ?? "").normalize("NFC").trim();
  const hasNamingPlan =
    Boolean(item.namingPlan) ||
    typeof item.namingBasis === "string" ||
    (object(item.naming) && typeof item.naming.basis === "string");
  return (
    SERIES_STEM_RE.test(filenameStem) ||
    SERIES_STEM_RE.test(opfTitle) ||
    opf.series.length > 0 ||
    hasDeclaredItemSeries(item) ||
    hasNamingPlan
  );
}

function auditOpfSeriesTitle(
  opf: EpubOpfSummary,
  outputPath: string,
  item: Record<string, unknown>,
  label: string,
): AuditIssue[] {
  if (isLocalInsertionExempt(item)) return [];
  const filenameStem = path
    .basename(outputPath, path.extname(outputPath))
    .normalize("NFC")
    .trim();
  const stemMatch = SERIES_STEM_RE.exec(filenameStem);
  const hasOpfSeries = opf.series.length > 0;
  const hasItemSeries = hasDeclaredItemSeries(item);

  if (!stemMatch && !hasOpfSeries && !hasItemSeries) return [];

  const opfTitle = (opf.titles[0] ?? "").normalize("NFC").trim();
  if (stemMatch) {
    if (
      normalizeTitleForFilenameComparison(opfTitle) !==
      normalizeTitleForFilenameComparison(filenameStem)
    ) {
      return [
        {
          code: "SERIES_TITLE_MISMATCH",
          item: label,
          path: outputPath,
          expected: filenameStem,
          actual: opfTitle,
        },
      ];
    }
    return [];
  }

  if (!SERIES_STEM_RE.test(opfTitle)) {
    return [
      {
        code: "SERIES_TITLE_MISMATCH",
        item: label,
        path: outputPath,
        expected: "<Series> (<NN>) <Volume Title>",
        actual: opfTitle,
        ...(opf.series[0]?.name ? { series: opf.series[0].name } : {}),
      },
    ];
  }
  return [];
}

function hasDocumentedLowResCoverCheck(item: Record<string, unknown>): boolean {
  if (!object(item.coverCheck)) return false;
  return (
    item.coverCheck.disposition === "retained-low-res" &&
    strings(item.coverCheck.attemptedSources) &&
    item.coverCheck.attemptedSources.length > 0 &&
    typeof item.coverCheck.reason === "string" &&
    Boolean(item.coverCheck.reason.trim())
  );
}

function hasConfirmedAuthenticCoverCheck(
  item: Record<string, unknown>,
): boolean {
  if (!object(item.coverCheck)) return false;
  return (
    item.coverCheck.disposition === "confirmed-authentic-cover" &&
    typeof item.coverCheck.visualReview === "string" &&
    Boolean(item.coverCheck.visualReview.trim())
  );
}

function auditOpfCoverDeclarations(
  opf: EpubOpfSummary,
  outputPath: string,
  label: string,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
  const hasAny =
    opf.coverImageItems.length > 0 || opf.metaCoverEntries.length > 0;
  if (!hasAny) return issues;

  if (opf.coverImageItems.length > 1 || opf.metaCoverEntries.length > 1) {
    issues.push({
      code: "COVER_DECLARATION_DUPLICATE",
      item: label,
      path: outputPath,
    });
  }
  const hasInvalidMetaTarget = opf.metaCoverEntries.some(
    (entry) => !entry.path || !entry.mediaType?.startsWith("image/"),
  );
  const hasInvalidCoverPropTarget = opf.coverImageItems.some(
    (entry) => !entry.mediaType.startsWith("image/"),
  );
  if (hasInvalidMetaTarget || hasInvalidCoverPropTarget) {
    issues.push({
      code: "COVER_DECLARATION_MISMATCH",
      item: label,
      path: outputPath,
    });
  }
  if (opf.version === "3.0") {
    if (opf.coverImageItems.length > 0 && opf.metaCoverEntries.length === 0) {
      issues.push({
        code: "COVER_META_MISSING",
        item: label,
        path: outputPath,
        coverId: opf.coverImageItems[0]!.id,
      });
    } else if (
      opf.metaCoverEntries.length > 0 &&
      opf.coverImageItems.length === 0
    ) {
      issues.push({
        code: "COVER_PROPERTY_MISSING",
        item: label,
        path: outputPath,
        coverId: opf.metaCoverEntries[0]!.content,
      });
    } else if (
      opf.coverImageItems.length === 1 &&
      opf.metaCoverEntries.length === 1 &&
      opf.coverImageItems[0]!.id !== opf.metaCoverEntries[0]!.content &&
      !hasInvalidMetaTarget &&
      !hasInvalidCoverPropTarget
    ) {
      issues.push({
        code: "COVER_DECLARATION_MISMATCH",
        item: label,
        path: outputPath,
        coverImageId: opf.coverImageItems[0]!.id,
        metaCoverId: opf.metaCoverEntries[0]!.content,
      });
    }
  }
  return issues;
}

function auditOpfCoverDimensions(
  opf: EpubOpfSummary,
  outputPath: string,
  item: Record<string, unknown>,
  label: string,
): AuditIssue[] {
  if (!opf.coverDimensions) return [];
  const { width, height } = opf.coverDimensions;
  const shortEdge = Math.min(width, height);
  const longEdge = Math.max(width, height);
  if (shortEdge < COVER_MIN_SHORT_EDGE || longEdge < COVER_MIN_LONG_EDGE) {
    return [
      {
        code: "COVER_TOO_SMALL",
        item: label,
        path: outputPath,
        ...(opf.coverPath ? { coverPath: opf.coverPath } : {}),
        width,
        height,
      },
    ];
  }
  if (
    (width < COVER_RECOMMENDED_WIDTH || height < COVER_RECOMMENDED_HEIGHT) &&
    !hasDocumentedLowResCoverCheck(item)
  ) {
    return [
      {
        code: "COVER_LOW_RES",
        item: label,
        path: outputPath,
        ...(opf.coverPath ? { coverPath: opf.coverPath } : {}),
        width,
        height,
      },
    ];
  }
  return [];
}

function extractCoverEvidenceFindings(doc: Record<string, unknown>): string[] {
  const codes: string[] = [];
  const collect = (rawList: unknown) => {
    if (!Array.isArray(rawList)) return;
    for (const entry of rawList) {
      if (object(entry) && typeof entry.code === "string") {
        codes.push(entry.code);
      }
    }
  };
  if (object(doc.inventory)) collect(doc.inventory.findings);
  if (object(doc.quality)) collect(doc.quality.findings);
  if (object(doc.declarations)) collect(doc.declarations.findings);
  return codes;
}

async function auditItemCoverEvidence(
  item: Record<string, unknown>,
  label: string,
  alreadyReportedCodes: Set<string>,
): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];
  const evidencePaths: Array<[string, unknown]> = [
    ["coverAudit", item.coverAudit],
    ["coverQa", item.coverQa],
  ];
  for (const [field, rawPath] of evidencePaths) {
    if (rawPath === undefined) continue;
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      issues.push({ code: "COVER_EVIDENCE_INVALID", item: label, field });
      continue;
    }
    const loaded = await readEvidenceJson(rawPath);
    if (!loaded.ok) {
      issues.push({
        code: "COVER_EVIDENCE_INVALID",
        item: label,
        field,
        path: rawPath,
      });
      continue;
    }
    for (const code of extractCoverEvidenceFindings(loaded.value)) {
      if (code === "COVER_LIKELY_TITLEPAGE") {
        if (
          !hasConfirmedAuthenticCoverCheck(item) &&
          !alreadyReportedCodes.has(code)
        ) {
          alreadyReportedCodes.add(code);
          issues.push({
            code: "COVER_LIKELY_TITLEPAGE",
            item: label,
            path: rawPath,
          });
        }
      } else if (
        code === "COVER_LOW_RES" &&
        !hasDocumentedLowResCoverCheck(item) &&
        !alreadyReportedCodes.has(code)
      ) {
        alreadyReportedCodes.add(code);
        issues.push({ code: "COVER_LOW_RES", item: label, path: rawPath });
      } else if (
        [
          "COVER_TOO_SMALL",
          "COVER_META_MISSING",
          "COVER_PROPERTY_MISSING",
          "COVER_DECLARATION_MISMATCH",
          "COVER_DECLARATION_DUPLICATE",
        ].includes(code) &&
        !alreadyReportedCodes.has(code)
      ) {
        alreadyReportedCodes.add(code);
        issues.push({ code, item: label, path: rawPath });
      }
    }
  }
  return issues;
}

function isJapaneseAuthorItem(item: Record<string, unknown>): {
  isJapaneseSphere: boolean;
  explicitChineseAuthors: Set<string>;
} {
  const explicitChineseAuthors = new Set<string>();
  let hasDeclaredJapanese = false;
  let declaredCount = 0;

  if (Array.isArray(item.authors)) {
    for (const raw of item.authors) {
      if (!object(raw) || typeof raw.name !== "string") continue;
      const name = raw.name.normalize("NFC").trim();
      if (!name) continue;
      declaredCount += 1;
      if (raw.origin === "japanese") hasDeclaredJapanese = true;
      if (raw.origin === "chinese-sphere") explicitChineseAuthors.add(name);
    }
  }

  const allDeclaredNonJapanese = declaredCount > 0 && !hasDeclaredJapanese;
  const isJapaneseSphere =
    hasDeclaredJapanese ||
    item.authorSphere === "japanese" ||
    item.originalLanguage === "ja" ||
    (object(item.synopsis) && item.synopsis.sourceLanguage === "ja") ||
    ((item.bookType === "light-novel" || item.bookType === "manga") &&
      !allDeclaredNonJapanese);

  return { isJapaneseSphere, explicitChineseAuthors };
}

function extractDeclaredAuthorNames(item: Record<string, unknown>): string[] {
  if (!Array.isArray(item.authors) || item.authors.length === 0) return [];
  return item.authors
    .filter(
      (raw): raw is Record<string, unknown> =>
        object(raw) && typeof raw.name === "string" && Boolean(raw.name.trim()),
    )
    .map((raw) => (raw.name as string).normalize("NFC").trim());
}

function extractAuthorRoleCreators(opf: EpubOpfSummary): string[] {
  return opf.creatorEntries
    .filter((entry) => entry.role === null || entry.role === "aut")
    .map((entry) => entry.name.normalize("NFC").trim())
    .filter(Boolean);
}

function extractAllOpfCredits(opf: EpubOpfSummary): string[] {
  return [
    ...opf.creators.map((c) => c.normalize("NFC").trim()),
    ...opf.contributors.map((c) => c.normalize("NFC").trim()),
  ].filter(Boolean);
}

function auditOpfCreatorsForSingleOutput(
  opf: EpubOpfSummary,
  outputPath: string,
  declaredNames: string[],
  isMultiOutput: boolean,
  item: Record<string, unknown>,
  label: string,
): {
  issues: AuditIssue[];
  authorCreators: string[];
  allCredits: string[];
  hasTranslatorInCreator: boolean;
} {
  const issues: AuditIssue[] = [];
  const authorCreators = extractAuthorRoleCreators(opf);
  const allCredits = extractAllOpfCredits(opf);
  const translatorCreators = opf.creatorEntries.filter(
    (entry) => entry.role === "trl",
  );
  for (const entry of translatorCreators) {
    issues.push({
      code: "OPF_TRANSLATOR_IN_CREATOR",
      item: label,
      path: outputPath,
      creator: entry.name,
      role: entry.role,
    });
  }

  if (declaredNames.length > 0) {
    const creditSet = new Set(allCredits);
    const declaredSet = new Set(declaredNames);
    const extraInOpf = authorCreators.filter((n) => !declaredSet.has(n));
    if (isMultiOutput) {
      if (authorCreators.length === 0 || extraInOpf.length > 0) {
        issues.push({
          code: "OPF_CREATOR_MISMATCH",
          item: label,
          path: outputPath,
          declared: declaredNames,
          actual: authorCreators,
        });
      }
    } else {
      const missingInOpf = declaredNames.filter((n) => !creditSet.has(n));
      if (missingInOpf.length > 0 || extraInOpf.length > 0) {
        issues.push({
          code: "OPF_CREATOR_MISMATCH",
          item: label,
          path: outputPath,
          declared: declaredNames,
          actual: authorCreators,
        });
      }
    }
  }

  const { isJapaneseSphere, explicitChineseAuthors } =
    isJapaneseAuthorItem(item);
  if (isJapaneseSphere) {
    for (const entry of opf.creatorEntries) {
      if (entry.role === "trl") continue;
      const creator = entry.name.normalize("NFC").trim();
      if (!creator || explicitChineseAuthors.has(creator)) continue;
      const simplifiedChars = findSimplifiedChineseCharsForJapanese(creator);
      if (simplifiedChars.length > 0) {
        issues.push({
          code: "OPF_JAPANESE_AUTHOR_SIMPLIFIED",
          item: label,
          path: outputPath,
          creator,
          simplifiedChars,
        });
      }
    }
  }
  return {
    issues,
    authorCreators,
    allCredits,
    hasTranslatorInCreator: translatorCreators.length > 0,
  };
}

function collectOutputEpubPaths(item: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const addRef = (ref: unknown) => {
    if (
      object(ref) &&
      typeof ref.path === "string" &&
      path.extname(ref.path).toLowerCase() === ".epub"
    ) {
      paths.push(ref.path);
    }
  };
  addRef(item.final);
  if (Array.isArray(item.finalOutputs)) {
    for (const ref of item.finalOutputs) addRef(ref);
  }
  return paths;
}

export async function auditItemOutputEpubs(
  item: Record<string, unknown>,
  label: string,
  bibRules: BibliographyRules = BIBLIOGRAPHY_RULES,
): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];
  const reportedCoverCodes = new Set<string>();
  const outputPaths = collectOutputEpubPaths(item);
  const declaredNames = extractDeclaredAuthorNames(item);
  const { issues: declaredTrlIssues, declaredTranslators } =
    auditDeclaredTranslators(item, label);
  const { issues: dispositionIssues, hasValidDisposition } =
    auditTranslatorDisposition(item, label, bibRules);
  const {
    issues: subtitleDispositionIssues,
    hasValidDisposition: hasValidSubtitleDisposition,
  } = auditSubtitleDisposition(item, label, bibRules);
  const lockSubtitles = await extractLockSubtitles(item);
  issues.push(
    ...declaredTrlIssues,
    ...dispositionIssues,
    ...subtitleDispositionIssues,
  );

  const isMultiOutput = outputPaths.length > 1;
  const inspectedCreditUnion = new Set<string>();
  const inspectedTranslatorUnion = new Set<string>();
  let inspectedCount = 0;

  for (const outputPath of outputPaths) {
    const opf = await inspectEpubOpf(outputPath);
    if (!opf) continue;
    inspectedCount += 1;
    issues.push(...auditOpfSeriesTitle(opf, outputPath, item, label));
    if (!isSeriesOutput(opf, outputPath, item)) {
      issues.push(
        ...(await auditStandaloneOpfSubtitles({
          opf,
          outputPath,
          lockSubtitles,
          hasValidDisposition: hasValidSubtitleDisposition,
          item,
          label,
        })),
      );
    }
    const coverIssues = [
      ...auditOpfCoverDeclarations(opf, outputPath, label),
      ...auditOpfCoverDimensions(opf, outputPath, item, label),
    ];
    for (const issue of coverIssues) reportedCoverCodes.add(issue.code);
    issues.push(...coverIssues);
    const creatorResult = auditOpfCreatorsForSingleOutput(
      opf,
      outputPath,
      declaredNames,
      isMultiOutput,
      item,
      label,
    );
    issues.push(...creatorResult.issues);
    for (const credit of creatorResult.allCredits) {
      inspectedCreditUnion.add(credit);
    }
    const translatorResult = auditOpfTranslatorsForSingleOutput({
      opf,
      outputPath,
      declaredTranslators,
      isMultiOutput,
      hasTranslatorInCreator: creatorResult.hasTranslatorInCreator,
      hasValidDisposition,
      item,
      label,
    });
    issues.push(...translatorResult.issues);
    for (const translator of translatorResult.opfTranslators) {
      inspectedTranslatorUnion.add(translator);
    }
  }

  if (
    isMultiOutput &&
    declaredNames.length > 0 &&
    inspectedCount === outputPaths.length
  ) {
    const missingAcrossOutputs = declaredNames.filter(
      (name) => !inspectedCreditUnion.has(name),
    );
    if (missingAcrossOutputs.length > 0) {
      issues.push({
        code: "OPF_CREATOR_MISMATCH",
        item: label,
        declared: declaredNames,
        actual: [...inspectedCreditUnion],
        missing: missingAcrossOutputs,
      });
    }
  }

  if (
    isMultiOutput &&
    declaredTranslators.length > 0 &&
    inspectedCount === outputPaths.length
  ) {
    const missingAcrossOutputs = declaredTranslators.filter(
      (name) => !inspectedTranslatorUnion.has(name),
    );
    if (missingAcrossOutputs.length > 0) {
      issues.push({
        code: "OPF_TRANSLATOR_MISMATCH",
        item: label,
        declared: declaredTranslators,
        actual: [...inspectedTranslatorUnion],
        missing: missingAcrossOutputs,
      });
    }
  }

  issues.push(
    ...(await auditItemCoverEvidence(item, label, reportedCoverCodes)),
  );
  return issues;
}
