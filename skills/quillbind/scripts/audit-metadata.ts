import { digest, object, strings } from "./tag-vocabulary.ts";
import type { BibliographyRules } from "./rules.ts";
import {
  formatUnknownValue,
  readEvidenceJson,
  type AuditIssue,
} from "./audit-shared.ts";

const provenanceNoise =
  /(?:录入本|掃描版|扫描版|自制电子书|自製電子書|未找到\s*ISBN|无\s*ISBN|跳过\s*ISBN|https?:\/\/)/iu;
const japaneseKana = /[\u3040-\u309f\u30a0-\u30ff]{3,}/u;
const cjkScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const hanScript = /\p{Script=Han}/u;

function validIsbn13(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const digits = value.replace(/[-\s]/gu, "");
  if (!/^97[89]\d{10}$/u.test(digits)) return false;
  const sum = [...digits].reduce(
    (acc, ch, index) => acc + Number(ch) * (index % 2 ? 3 : 1),
    0,
  );
  return sum % 10 === 0;
}

function isZhCnTag(value: string): boolean {
  return /^(?:zh-cn|zh-hans|zh-hans-cn)$/iu.test(value.trim());
}

function hasExplicitChineseScript(value: string): boolean {
  return /^zh-(?:hans|hant)(?:-|$)/iu.test(value.trim());
}

function hasValidAttemptedSources(isbn: Record<string, unknown>): boolean {
  return (
    strings(isbn.attemptedSources) &&
    isbn.attemptedSources.length > 0 &&
    typeof isbn.reason === "string" &&
    Boolean(isbn.reason.trim())
  );
}

export function auditItemIsbn(
  isbn: unknown,
  format: string,
  label: string,
  bibRules: BibliographyRules,
): AuditIssue[] {
  if (isbn === undefined) return [];
  if (!object(isbn) || typeof isbn.disposition !== "string") {
    return [
      {
        code: "UNKNOWN_ISBN_DISPOSITION",
        item: label,
        disposition: undefined,
      },
    ];
  }
  const disp = isbn.disposition;
  const rule = Object.hasOwn(bibRules.isbnDispositions, disp)
    ? bibRules.isbnDispositions[disp]
    : undefined;
  if (!rule) {
    return [
      {
        code: "UNKNOWN_ISBN_DISPOSITION",
        item: label,
        disposition: disp,
      },
    ];
  }
  const issues: AuditIssue[] = [];
  if (disp === "skipped-format" && format !== "cbz") {
    issues.push({
      code: "INVALID_SKIPPED_FORMAT_ISBN",
      item: label,
      format,
    });
  }
  if (rule.requiresIsbn && !validIsbn13(isbn.value)) {
    issues.push({
      code: "INVALID_ADOPTED_ISBN",
      item: label,
      value: isbn.value ?? null,
    });
  }
  if (rule.requiresAttemptedSources && !hasValidAttemptedSources(isbn)) {
    issues.push({
      code: "MISSING_ISBN_ATTEMPTED_SOURCES",
      item: label,
    });
  }
  return issues;
}

export function auditItemEditionClass(
  item: Record<string, unknown>,
  label: string,
  bibRules: BibliographyRules,
): AuditIssue[] {
  if (item.editionClass === undefined) return [];
  const edClass =
    typeof item.editionClass === "string" ? item.editionClass : "";
  const edRule = Object.hasOwn(bibRules.editionClasses, edClass)
    ? bibRules.editionClasses[edClass]
    : undefined;
  if (!edRule) {
    return [
      {
        code: "UNKNOWN_EDITION_CLASS",
        item: label,
        editionClass: item.editionClass,
      },
    ];
  }
  if (
    edRule.requiresIdentification &&
    (!strings(item.identificationEvidence) ||
      item.identificationEvidence.length === 0)
  ) {
    return [
      {
        code: "MISSING_IDENTIFICATION_EVIDENCE",
        item: label,
        editionClass: item.editionClass,
      },
    ];
  }
  return [];
}

function auditTranslatedJapaneseSynopsis(
  synopsis: Record<string, unknown>,
  label: string,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
  if (
    typeof synopsis.translationSource !== "string" ||
    !synopsis.translationSource.trim()
  ) {
    issues.push({
      code: "MISSING_TRANSLATION_SOURCE",
      item: label,
    });
  }
  if (typeof synopsis.value === "string" && japaneseKana.test(synopsis.value)) {
    issues.push({
      code: "UNTRANSLATED_JAPANESE_SYNOPSIS",
      item: label,
    });
  }
  return issues;
}

export function auditItemSynopsis(
  item: Record<string, unknown>,
  label: string,
): AuditIssue[] {
  if (!object(item.synopsis)) return [];
  const issues: AuditIssue[] = [];
  const synopsisValue = item.synopsis.value;
  if (
    typeof synopsisValue === "string" &&
    provenanceNoise.test(synopsisValue)
  ) {
    issues.push({
      code: "SYNOPSIS_CONTAINS_PROVENANCE",
      item: label,
    });
  }
  const bookLang = typeof item.language === "string" ? item.language : "";
  const srcLang =
    typeof item.synopsis.sourceLanguage === "string"
      ? item.synopsis.sourceLanguage
      : "";
  const isLnOrManga =
    item.bookType === "light-novel" || item.bookType === "manga";
  if (isLnOrManga && /^zh(?:-|$)/iu.test(bookLang) && srcLang === "ja") {
    issues.push(...auditTranslatedJapaneseSynopsis(item.synopsis, label));
  }
  if (item.bookType === "ordinary" && item.synopsis.translated === true) {
    issues.push({
      code: "ORDINARY_SYNOPSIS_TRANSLATED",
      item: label,
    });
  }
  return issues;
}

function auditItemAuthors(
  item: Record<string, unknown>,
  label: string,
  bibRules: BibliographyRules,
): {
  issues: AuditIssue[];
  needsZhconvertLock: boolean;
  nonChineseAuthors: string[];
} {
  if (item.authors === undefined) {
    return { issues: [], needsZhconvertLock: false, nonChineseAuthors: [] };
  }
  if (!Array.isArray(item.authors)) {
    return {
      issues: [{ code: "INVALID_AUTHORS_LIST", item: label }],
      needsZhconvertLock: false,
      nonChineseAuthors: [],
    };
  }
  const issues: AuditIssue[] = [];
  let needsZhconvertLock = false;
  const nonChineseAuthors: string[] = [];

  for (const rawAuthor of item.authors) {
    if (
      !object(rawAuthor) ||
      typeof rawAuthor.name !== "string" ||
      !rawAuthor.name.trim() ||
      typeof rawAuthor.origin !== "string"
    ) {
      issues.push({ code: "INVALID_AUTHOR_RECORD", item: label });
      continue;
    }
    const origin = rawAuthor.origin;
    const rule = Object.hasOwn(bibRules.authorNaming, origin)
      ? bibRules.authorNaming[origin]
      : undefined;
    if (!rule) {
      issues.push({
        code: "UNKNOWN_AUTHOR_ORIGIN",
        item: label,
        origin: formatUnknownValue(origin),
      });
      continue;
    }
    const name = rawAuthor.name.trim();
    const hasForeignPenName = rawAuthor.foreignPenName === true;
    if (rule.target !== "zh-cn" || hasForeignPenName) {
      nonChineseAuthors.push(name.normalize("NFC"));
    }
    if (rule.target === "en" && cjkScript.test(name)) {
      issues.push({
        code: "AUTHOR_NAME_SCRIPT_MISMATCH",
        item: label,
        author: name,
        origin,
        expected: rule.target,
      });
    } else if (rule.target === "ja" && !cjkScript.test(name)) {
      issues.push({
        code: "AUTHOR_NAME_SCRIPT_MISMATCH",
        item: label,
        author: name,
        origin,
        expected: rule.target,
      });
    } else if (rule.target === "zh-cn") {
      if (hasForeignPenName && rule.exception === "foreign-pen-name") continue;
      if (!hanScript.test(name)) {
        issues.push({
          code: "AUTHOR_NAME_SCRIPT_MISMATCH",
          item: label,
          author: name,
          origin,
          expected: rule.target,
        });
      }
      if (
        typeof rawAuthor.script === "string" &&
        !isZhCnTag(rawAuthor.script)
      ) {
        issues.push({
          code: "CHINESE_METADATA_NOT_ZH_CN",
          item: label,
          field: "author",
          author: name,
          script: rawAuthor.script,
        });
      }
      if (rawAuthor.sourceScript === "zh-Hant") {
        needsZhconvertLock = true;
      }
    }
  }
  return { issues, needsZhconvertLock, nonChineseAuthors };
}

const AUTHOR_FIELD_KEY_RE = /^(?:authors?|creators?)(?:[_\-.]|\d|$)/iu;
const ANY_KANA_RE = /[\u3040-\u309f\u30a0-\u30ff]/u;

async function auditZhconvertLock(
  lockPath: string,
  label: string,
  bibRules: BibliographyRules,
  nonChineseAuthors: string[],
): Promise<AuditIssue[]> {
  const loaded = await readEvidenceJson(lockPath);
  if (!loaded.ok) {
    return [
      { code: "ZHCONVERT_EVIDENCE_INVALID", item: label, path: lockPath },
    ];
  }
  const lock = loaded.value;
  const issues: AuditIssue[] = [];
  if (
    lock.kind !== "quillbind-metadata-zhconvert" ||
    lock.provider !== "https://zhconvert.org/" ||
    !object(lock.fields) ||
    !Array.isArray(lock.entries) ||
    typeof lock.digest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(lock.digest)
  ) {
    return [
      { code: "ZHCONVERT_EVIDENCE_INVALID", item: label, path: lockPath },
    ];
  }
  const expectedTarget =
    bibRules.chineseMetadataScript.title?.converter.split(":")[1] ?? "china";
  if (
    lock.target !== expectedTarget ||
    lock.converter !== "China" ||
    lock.language !== "zh-Hans-CN"
  ) {
    issues.push({
      code: "ZHCONVERT_TARGET_MISMATCH",
      item: label,
      path: lockPath,
      expectedTarget,
      actualTarget: lock.target,
    });
  }
  if (
    lock.entries.length > 0 &&
    (typeof lock.revision !== "string" || !lock.revision.trim())
  ) {
    issues.push({
      code: "ZHCONVERT_EVIDENCE_INVALID",
      item: label,
      path: lockPath,
    });
  }
  for (const entry of lock.entries) {
    if (
      !object(entry) ||
      typeof entry.text !== "string" ||
      typeof entry.outputSha256 !== "string" ||
      digest(Buffer.from(entry.text, "utf8")) !== entry.outputSha256
    ) {
      issues.push({
        code: "ZHCONVERT_EVIDENCE_INVALID",
        item: label,
        path: lockPath,
      });
      break;
    }
  }
  const blockedAuthors = new Set(nonChineseAuthors);
  const fieldMaps: Record<string, unknown>[] = [lock.fields];
  if (object(lock.sourceFields)) fieldMaps.push(lock.sourceFields);
  const reportedAuthorKeys = new Set<string>();
  for (const fieldMap of fieldMaps) {
    for (const [fieldKey, rawVal] of Object.entries(fieldMap)) {
      if (typeof rawVal !== "string") continue;
      const val = rawVal.normalize("NFC").trim();
      if (!val || reportedAuthorKeys.has(fieldKey)) continue;
      const matchesBlocked = blockedAuthors.has(val);
      const looksNonChineseAuthor =
        AUTHOR_FIELD_KEY_RE.test(fieldKey) &&
        (ANY_KANA_RE.test(val) || !hanScript.test(val));
      if (matchesBlocked || looksNonChineseAuthor) {
        reportedAuthorKeys.add(fieldKey);
        issues.push({
          code: "ZHCONVERT_NON_CHINESE_AUTHOR",
          item: label,
          path: lockPath,
          field: fieldKey,
          author: val,
        });
      }
    }
  }
  return issues;
}

export async function auditItemAuthorAndZhCnPolicy(
  item: Record<string, unknown>,
  label: string,
  bibRules: BibliographyRules,
): Promise<AuditIssue[]> {
  const { issues, needsZhconvertLock, nonChineseAuthors } = auditItemAuthors(
    item,
    label,
    bibRules,
  );
  const bookLang = typeof item.language === "string" ? item.language : "";
  const isChineseWork = /^zh(?:-|$)/iu.test(bookLang);

  if (isChineseWork) {
    if (!hasExplicitChineseScript(bookLang)) {
      issues.push({
        code: "CHINESE_LANGUAGE_SCRIPT_MISSING",
        item: label,
        language: bookLang,
      });
    }
    if (typeof item.titleScript === "string" && !isZhCnTag(item.titleScript)) {
      issues.push({
        code: "CHINESE_METADATA_NOT_ZH_CN",
        item: label,
        field: "title",
        script: item.titleScript,
      });
    }
    if (
      object(item.synopsis) &&
      typeof item.synopsis.script === "string" &&
      !isZhCnTag(item.synopsis.script)
    ) {
      issues.push({
        code: "CHINESE_METADATA_NOT_ZH_CN",
        item: label,
        field: "description",
        script: item.synopsis.script,
      });
    }
  }

  const requiresLock =
    needsZhconvertLock ||
    (isChineseWork && item.titleSourceScript === "zh-Hant") ||
    (isChineseWork &&
      object(item.synopsis) &&
      item.synopsis.sourceScript === "zh-Hant") ||
    item.zhconvertConversion !== undefined;

  if (requiresLock && typeof item.zhconvertLock !== "string") {
    issues.push({ code: "ZHCONVERT_LOCK_REQUIRED", item: label });
  } else if (typeof item.zhconvertLock === "string") {
    issues.push(
      ...(await auditZhconvertLock(
        item.zhconvertLock,
        label,
        bibRules,
        nonChineseAuthors,
      )),
    );
  }
  return issues;
}
