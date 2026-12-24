import { object, strings } from "./tag-vocabulary.ts";
import type { BibliographyRules } from "./rules.ts";
import { formatUnknownValue, type AuditIssue } from "./audit-shared.ts";
import type { EpubOpfSummary } from "./audit-epub-opf.ts";

export function extractTranslatorContributors(opf: EpubOpfSummary): string[] {
  return opf.contributorEntries
    .filter((entry) => entry.role === "trl")
    .map((entry) => entry.name.normalize("NFC").trim())
    .filter(Boolean);
}

export function auditDeclaredTranslators(
  item: Record<string, unknown>,
  label: string,
): { issues: AuditIssue[]; declaredTranslators: string[] } {
  if (item.translators === undefined) {
    return { issues: [], declaredTranslators: [] };
  }
  if (!Array.isArray(item.translators)) {
    return {
      issues: [{ code: "INVALID_TRANSLATORS_LIST", item: label }],
      declaredTranslators: [],
    };
  }
  const issues: AuditIssue[] = [];
  const declaredTranslators: string[] = [];
  for (const raw of item.translators) {
    if (typeof raw === "string" && raw.trim()) {
      declaredTranslators.push(raw.normalize("NFC").trim());
    } else if (
      object(raw) &&
      typeof raw.name === "string" &&
      raw.name.trim() &&
      (raw.role === undefined || raw.role === "trl")
    ) {
      declaredTranslators.push(raw.name.normalize("NFC").trim());
    } else {
      issues.push({ code: "INVALID_TRANSLATOR_RECORD", item: label });
    }
  }
  return { issues, declaredTranslators };
}

function hasTranslatorDispositionEvidence(
  td: Record<string, unknown>,
): boolean {
  return (
    (typeof td.evidence === "string" && Boolean(td.evidence.trim())) ||
    (strings(td.evidence) && td.evidence.length > 0) ||
    (typeof td.reason === "string" && Boolean(td.reason.trim()))
  );
}

export function auditTranslatorDisposition(
  item: Record<string, unknown>,
  label: string,
  bibRules: BibliographyRules,
): { issues: AuditIssue[]; hasValidDisposition: boolean } {
  const raw = item.translatorDisposition;
  if (raw === undefined) return { issues: [], hasValidDisposition: false };
  const issues: AuditIssue[] = [];
  if (typeof raw === "string") {
    const rule = Object.hasOwn(bibRules.translatorDispositions, raw)
      ? bibRules.translatorDispositions[raw]
      : undefined;
    if (!rule) {
      return {
        issues: [
          {
            code: "UNKNOWN_TRANSLATOR_DISPOSITION",
            item: label,
            disposition: raw,
          },
        ],
        hasValidDisposition: false,
      };
    }
    if (rule.requiresEvidence) {
      issues.push({
        code: "MISSING_TRANSLATOR_DISPOSITION_EVIDENCE",
        item: label,
        disposition: raw,
      });
    }
    if (rule.requiresAttemptedSources) {
      issues.push({
        code: "MISSING_TRANSLATOR_ATTEMPTED_SOURCES",
        item: label,
        disposition: raw,
      });
    }
    return { issues, hasValidDisposition: false };
  }
  if (!object(raw) || typeof raw.disposition !== "string") {
    return {
      issues: [
        {
          code: "UNKNOWN_TRANSLATOR_DISPOSITION",
          item: label,
          disposition: object(raw)
            ? formatUnknownValue(raw.disposition)
            : formatUnknownValue(raw),
        },
      ],
      hasValidDisposition: false,
    };
  }
  const disp = raw.disposition;
  const rule = Object.hasOwn(bibRules.translatorDispositions, disp)
    ? bibRules.translatorDispositions[disp]
    : undefined;
  if (!rule) {
    return {
      issues: [
        {
          code: "UNKNOWN_TRANSLATOR_DISPOSITION",
          item: label,
          disposition: disp,
        },
      ],
      hasValidDisposition: false,
    };
  }
  if (rule.requiresEvidence && !hasTranslatorDispositionEvidence(raw)) {
    issues.push({
      code: "MISSING_TRANSLATOR_DISPOSITION_EVIDENCE",
      item: label,
      disposition: disp,
    });
  }
  if (
    rule.requiresAttemptedSources &&
    !(strings(raw.attemptedSources) && raw.attemptedSources.length > 0)
  ) {
    issues.push({
      code: "MISSING_TRANSLATOR_ATTEMPTED_SOURCES",
      item: label,
      disposition: disp,
    });
  }
  return { issues, hasValidDisposition: issues.length === 0 };
}

function isChineseLanguageOutput(
  opf: EpubOpfSummary,
  item: Record<string, unknown>,
): boolean {
  if (opf.languages.length > 0) {
    return opf.languages.some((lang) => /^zh(?:-|$)/iu.test(lang.trim()));
  }
  return (
    typeof item.language === "string" &&
    /^zh(?:-|$)/iu.test(item.language.trim())
  );
}

function hasForeignAuthorDeclaration(item: Record<string, unknown>): boolean {
  if (item.authorSphere === "japanese" || item.authorSphere === "other") {
    return true;
  }
  if (
    typeof item.originalLanguage === "string" &&
    Boolean(item.originalLanguage.trim()) &&
    !/^zh(?:-|$)/iu.test(item.originalLanguage.trim())
  ) {
    return true;
  }
  if (Array.isArray(item.authors)) {
    return item.authors.some(
      (raw) =>
        object(raw) && (raw.origin === "japanese" || raw.origin === "other"),
    );
  }
  return false;
}

export function auditOpfTranslatorsForSingleOutput(options: {
  opf: EpubOpfSummary;
  outputPath: string;
  declaredTranslators: string[];
  isMultiOutput: boolean;
  hasTranslatorInCreator: boolean;
  hasValidDisposition: boolean;
  item: Record<string, unknown>;
  label: string;
}): { issues: AuditIssue[]; opfTranslators: string[] } {
  const {
    opf,
    outputPath,
    declaredTranslators,
    isMultiOutput,
    hasTranslatorInCreator,
    hasValidDisposition,
    item,
    label,
  } = options;
  const issues: AuditIssue[] = [];
  const opfTranslators = extractTranslatorContributors(opf);

  if (declaredTranslators.length > 0) {
    const declaredSet = new Set(declaredTranslators);
    const actualSet = new Set(opfTranslators);
    const extraInOpf = opfTranslators.filter((n) => !declaredSet.has(n));
    if (isMultiOutput) {
      if (
        (opfTranslators.length === 0 && !hasValidDisposition) ||
        extraInOpf.length > 0
      ) {
        issues.push({
          code: "OPF_TRANSLATOR_MISMATCH",
          item: label,
          path: outputPath,
          declared: declaredTranslators,
          actual: opfTranslators,
        });
      }
    } else {
      const missingInOpf = declaredTranslators.filter((n) => !actualSet.has(n));
      if (missingInOpf.length > 0 || extraInOpf.length > 0) {
        issues.push({
          code: "OPF_TRANSLATOR_MISMATCH",
          item: label,
          path: outputPath,
          declared: declaredTranslators,
          actual: opfTranslators,
        });
      }
    }
  }

  if (
    isChineseLanguageOutput(opf, item) &&
    hasForeignAuthorDeclaration(item) &&
    opfTranslators.length === 0 &&
    !hasTranslatorInCreator &&
    !hasValidDisposition
  ) {
    issues.push({
      code: "OPF_TRANSLATOR_MISSING",
      item: label,
      path: outputPath,
    });
  }

  return { issues, opfTranslators };
}
