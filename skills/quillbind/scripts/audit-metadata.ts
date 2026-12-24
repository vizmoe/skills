import { digest, object, strings } from "./tag-vocabulary.ts";
import type { BibliographyRules } from "./rules.ts";
import {
  formatUnknownValue,
  readEvidenceJson,
  type AuditIssue,
} from "./audit-shared.ts";
import { findSimplifiedChineseCharsForJapanese } from "./audit-outputs.ts";

const provenanceNoise =
  /(?:录入本|掃描版|扫描版|自制电子书|自製電子書|未找到\s*ISBN|无\s*ISBN|跳过\s*ISBN|https?:\/\/)/iu;
const selfAuthoredOrRewriteNoise =
  /(?:curated\b|summariz(?:ed|ing)\b|distill(?:ed|ing)\b|rewrit(?:ten|e|ing)\b|paraphras(?:ed|ing)\b|synthesiz(?:ed|ing)\b|compos(?:ed|ing)\b|self[- ]authored\b|written from\b|grounded in\b|derived from opf\b|refined\b.*\bfrom opf\b|自行撰写|自行編寫|自行编写|自写|自寫|改写|改寫|改编|改編|浓缩|濃縮|提炼|提煉|概括|据本卷.*撰写|據本卷.*撰寫|依据.*撰写|依據.*撰寫)/iu;
const japaneseKana = /[\u3040-\u309f\u30a0-\u30ff]{3,}/u;
const cjkScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const hanScript = /\p{Script=Han}/u;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const LOCK_ORIGINS = new Set([
  "catalog-lock",
  "edition-lock",
  "bookwalker-lock",
]);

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

function normalizeSynopsisText(value: string): string {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

function isSelfAuthoredOrRewritten(synopsis: Record<string, unknown>): boolean {
  if (synopsis.rewritten === true || synopsis.selfAuthored === true) {
    return true;
  }
  const evidence =
    typeof synopsis.evidence === "string" ? synopsis.evidence : "";
  if (evidence && selfAuthoredOrRewriteNoise.test(evidence)) return true;
  const origin = typeof synopsis.origin === "string" ? synopsis.origin : "";
  if (
    origin &&
    /^(?:self[-_]?authored|curated|summarized|rewritten|generated)$/iu.test(
      origin,
    )
  ) {
    return true;
  }
  return false;
}

async function readUpstreamLockDescription(
  lockPath: string,
): Promise<{ ok: true; description: string } | { ok: false }> {
  const loaded = await readEvidenceJson(lockPath);
  if (!loaded.ok) return { ok: false };
  const lock = loaded.value;
  if (typeof lock.digest !== "string" || !SHA256_HEX_RE.test(lock.digest)) {
    return { ok: false };
  }
  const meta = object(lock.metadata) ? lock.metadata : null;
  const desc =
    meta && typeof meta.description === "string" ? meta.description.trim() : "";
  if (!desc) return { ok: false };
  return { ok: true, description: desc };
}

async function verifyLockSynopsisMatch(
  item: Record<string, unknown>,
  synopsis: Record<string, unknown>,
  lockPath: string,
  label: string,
): Promise<AuditIssue[]> {
  const loaded = await readUpstreamLockDescription(lockPath);
  if (!loaded.ok) {
    return [{ code: "SYNOPSIS_LOCK_INVALID", item: label, path: lockPath }];
  }
  const value = typeof synopsis.value === "string" ? synopsis.value.trim() : "";
  if (!value) {
    return [{ code: "SYNOPSIS_VALUE_MISSING", item: label }];
  }
  const normVal = normalizeSynopsisText(value);
  const normLock = normalizeSynopsisText(loaded.description);
  if (normVal === normLock) return [];
  if (
    synopsis.sourceScript === "zh-Hant" &&
    typeof item.zhconvertLock === "string"
  ) {
    const zc = await readEvidenceJson(item.zhconvertLock);
    if (
      zc.ok &&
      object(zc.value.fields) &&
      typeof zc.value.fields.description === "string" &&
      object(zc.value.sourceFields) &&
      typeof zc.value.sourceFields.description === "string" &&
      normalizeSynopsisText(zc.value.sourceFields.description) === normLock &&
      normalizeSynopsisText(zc.value.fields.description) === normVal
    ) {
      return [];
    }
  }
  return [{ code: "SYNOPSIS_LOCK_MISMATCH", item: label, path: lockPath }];
}

async function auditTranslatedOriginSynopsis(
  synopsis: Record<string, unknown>,
  bookLang: string,
  srcLang: string,
  label: string,
): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];
  if (
    !strings(synopsis.attemptedTargetSources) ||
    synopsis.attemptedTargetSources.length === 0
  ) {
    issues.push({ code: "MISSING_TARGET_SYNOPSIS_ATTEMPTS", item: label });
  }
  if (
    typeof synopsis.translationSource !== "string" ||
    !synopsis.translationSource.trim()
  ) {
    issues.push({ code: "MISSING_TRANSLATION_SOURCE", item: label });
  }
  if (typeof synopsis.lockPath !== "string" || !synopsis.lockPath.trim()) {
    issues.push({ code: "SYNOPSIS_LOCK_REQUIRED", item: label });
  } else {
    const loaded = await readUpstreamLockDescription(synopsis.lockPath);
    if (!loaded.ok) {
      issues.push({
        code: "SYNOPSIS_LOCK_INVALID",
        item: label,
        path: synopsis.lockPath,
      });
    }
  }
  if (typeof synopsis.value !== "string" || !synopsis.value.trim()) {
    issues.push({ code: "SYNOPSIS_VALUE_MISSING", item: label });
  }
  if (
    /^zh(?:-|$)/iu.test(bookLang) &&
    srcLang === "ja" &&
    typeof synopsis.value === "string" &&
    japaneseKana.test(synopsis.value)
  ) {
    issues.push({ code: "UNTRANSLATED_JAPANESE_SYNOPSIS", item: label });
  }
  return issues;
}

export async function auditItemSynopsis(
  item: Record<string, unknown>,
  label: string,
  bibRules: BibliographyRules,
  reportWorkflow?: string,
): Promise<AuditIssue[]> {
  if (!object(item.synopsis)) return [];
  const synopsis = item.synopsis;
  const issues: AuditIssue[] = [];
  const synopsisValue = synopsis.value;
  if (
    typeof synopsisValue === "string" &&
    provenanceNoise.test(synopsisValue)
  ) {
    issues.push({
      code: "SYNOPSIS_CONTAINS_PROVENANCE",
      item: label,
    });
  }
  if (isSelfAuthoredOrRewritten(synopsis)) {
    issues.push({
      code: "SYNOPSIS_SELF_AUTHORED_OR_REWRITTEN",
      item: label,
    });
  }
  const bookLang = typeof item.language === "string" ? item.language : "";
  const srcLang =
    typeof synopsis.sourceLanguage === "string" ? synopsis.sourceLanguage : "";
  const rawOrigin = synopsis.origin;

  if (rawOrigin === undefined) {
    if (reportWorkflow === "general-organization") {
      issues.push({ code: "SYNOPSIS_ORIGIN_REQUIRED", item: label });
    }
    const isLnOrManga =
      item.bookType === "light-novel" || item.bookType === "manga";
    if (isLnOrManga && /^zh(?:-|$)/iu.test(bookLang) && srcLang === "ja") {
      issues.push(...auditTranslatedJapaneseSynopsis(synopsis, label));
    }
    if (synopsis.translated === true) {
      if (
        typeof synopsis.translationSource !== "string" ||
        !synopsis.translationSource.trim()
      ) {
        issues.push({ code: "MISSING_TRANSLATION_SOURCE", item: label });
      }
      if (
        !strings(synopsis.attemptedTargetSources) ||
        synopsis.attemptedTargetSources.length === 0
      ) {
        issues.push({ code: "MISSING_TARGET_SYNOPSIS_ATTEMPTS", item: label });
      }
    }
    return issues;
  }

  if (
    typeof rawOrigin !== "string" ||
    !bibRules.synopsisPolicy.allowedOrigins.includes(rawOrigin)
  ) {
    issues.push({
      code: "SYNOPSIS_ORIGIN_INVALID",
      item: label,
      origin: formatUnknownValue(rawOrigin),
    });
    return issues;
  }

  if (rawOrigin === "none") {
    if (typeof synopsisValue === "string" && synopsisValue.trim().length > 0) {
      issues.push({ code: "SYNOPSIS_UNEXPECTED_VALUE", item: label });
    }
    return issues;
  }

  if (rawOrigin === "embedded-opf") {
    if (typeof synopsisValue !== "string" || !synopsisValue.trim()) {
      issues.push({ code: "SYNOPSIS_VALUE_MISSING", item: label });
    }
    return issues;
  }

  if (LOCK_ORIGINS.has(rawOrigin)) {
    if (typeof synopsis.lockPath !== "string" || !synopsis.lockPath.trim()) {
      issues.push({ code: "SYNOPSIS_LOCK_REQUIRED", item: label });
    } else {
      issues.push(
        ...(await verifyLockSynopsisMatch(
          item,
          synopsis,
          synopsis.lockPath,
          label,
        )),
      );
    }
    return issues;
  }

  if (rawOrigin === "translated-from-original-lock") {
    issues.push(
      ...(await auditTranslatedOriginSynopsis(
        synopsis,
        bookLang,
        srcLang,
        label,
      )),
    );
  }
  return issues;
}

function hasNonZhAuthorScriptMismatch(target: string, name: string): boolean {
  if (target === "en") return cjkScript.test(name);
  if (target === "ja") return !cjkScript.test(name);
  return false;
}

function auditZhCnAuthor(
  rawAuthor: Record<string, unknown>,
  name: string,
  origin: string,
  rule: { target: string; exception: string },
  label: string,
): { issues: AuditIssue[]; needsZhconvertLock: boolean } {
  if (
    rawAuthor.foreignPenName === true &&
    rule.exception === "foreign-pen-name"
  ) {
    return { issues: [], needsZhconvertLock: false };
  }
  const issues: AuditIssue[] = [];
  if (!hanScript.test(name)) {
    issues.push({
      code: "AUTHOR_NAME_SCRIPT_MISMATCH",
      item: label,
      author: name,
      origin,
      expected: rule.target,
    });
  }
  if (typeof rawAuthor.script === "string" && !isZhCnTag(rawAuthor.script)) {
    issues.push({
      code: "CHINESE_METADATA_NOT_ZH_CN",
      item: label,
      field: "author",
      author: name,
      script: rawAuthor.script,
    });
  }
  return {
    issues,
    needsZhconvertLock: rawAuthor.sourceScript === "zh-Hant",
  };
}

function auditSingleAuthor(
  rawAuthor: unknown,
  label: string,
  bibRules: BibliographyRules,
): {
  issues: AuditIssue[];
  needsZhconvertLock: boolean;
  nonChineseAuthor?: string;
} {
  if (
    !object(rawAuthor) ||
    typeof rawAuthor.name !== "string" ||
    !rawAuthor.name.trim() ||
    typeof rawAuthor.origin !== "string"
  ) {
    return {
      issues: [{ code: "INVALID_AUTHOR_RECORD", item: label }],
      needsZhconvertLock: false,
    };
  }
  const origin = rawAuthor.origin;
  const rule = Object.hasOwn(bibRules.authorNaming, origin)
    ? bibRules.authorNaming[origin]
    : undefined;
  if (!rule) {
    return {
      issues: [
        {
          code: "UNKNOWN_AUTHOR_ORIGIN",
          item: label,
          origin: formatUnknownValue(origin),
        },
      ],
      needsZhconvertLock: false,
    };
  }
  const name = rawAuthor.name.trim();
  const nonChineseAuthor =
    rule.target !== "zh-cn" || rawAuthor.foreignPenName === true
      ? name.normalize("NFC")
      : undefined;
  if (rule.target === "zh-cn") {
    const zhResult = auditZhCnAuthor(rawAuthor, name, origin, rule, label);
    return { ...zhResult, nonChineseAuthor };
  }
  const issues: AuditIssue[] = hasNonZhAuthorScriptMismatch(rule.target, name)
    ? [
        {
          code: "AUTHOR_NAME_SCRIPT_MISMATCH",
          item: label,
          author: name,
          origin,
          expected: rule.target,
        },
      ]
    : [];
  if (rule.target === "ja") {
    const simplifiedChars = findSimplifiedChineseCharsForJapanese(name);
    if (simplifiedChars.length > 0) {
      issues.push({
        code: "JAPANESE_AUTHOR_SIMPLIFIED_CHINESE",
        item: label,
        author: name,
        origin,
        expected: rule.target,
        simplifiedChars,
      });
    }
  }
  return { issues, needsZhconvertLock: false, nonChineseAuthor };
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
    const res = auditSingleAuthor(rawAuthor, label, bibRules);
    issues.push(...res.issues);
    if (res.needsZhconvertLock) needsZhconvertLock = true;
    if (res.nonChineseAuthor !== undefined) {
      nonChineseAuthors.push(res.nonChineseAuthor);
    }
  }
  return { issues, needsZhconvertLock, nonChineseAuthors };
}

const AUTHOR_FIELD_KEY_RE = /^(?:authors?|creators?)(?:[_\-.]|\d|$)/iu;
const ANY_KANA_RE = /[\u3040-\u309f\u30a0-\u30ff]/u;

function isValidZhconvertLockEnvelope(lock: Record<string, unknown>): boolean {
  return (
    lock.kind === "quillbind-metadata-zhconvert" &&
    lock.provider === "https://zhconvert.org/" &&
    object(lock.fields) &&
    Array.isArray(lock.entries) &&
    typeof lock.digest === "string" &&
    /^[a-f0-9]{64}$/u.test(lock.digest)
  );
}

function isValidZhconvertEntry(entry: unknown): boolean {
  return (
    object(entry) &&
    typeof entry.text === "string" &&
    typeof entry.outputSha256 === "string" &&
    digest(Buffer.from(entry.text, "utf8")) === entry.outputSha256
  );
}

function isNonChineseAuthorField(
  fieldKey: string,
  val: string,
  blockedAuthors: Set<string>,
): boolean {
  if (blockedAuthors.has(val)) return true;
  if (!AUTHOR_FIELD_KEY_RE.test(fieldKey)) return false;
  return ANY_KANA_RE.test(val) || !hanScript.test(val);
}

function auditZhconvertFieldMap(
  fieldMap: Record<string, unknown>,
  blockedAuthors: Set<string>,
  reportedAuthorKeys: Set<string>,
  lockPath: string,
  label: string,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
  for (const [fieldKey, rawVal] of Object.entries(fieldMap)) {
    if (typeof rawVal !== "string") continue;
    const val = rawVal.normalize("NFC").trim();
    if (!val || reportedAuthorKeys.has(fieldKey)) continue;
    if (isNonChineseAuthorField(fieldKey, val, blockedAuthors)) {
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
  return issues;
}

async function auditZhconvertLock(
  lockPath: string,
  label: string,
  bibRules: BibliographyRules,
  nonChineseAuthors: string[],
): Promise<AuditIssue[]> {
  const loaded = await readEvidenceJson(lockPath);
  if (!loaded.ok || !isValidZhconvertLockEnvelope(loaded.value)) {
    return [
      { code: "ZHCONVERT_EVIDENCE_INVALID", item: label, path: lockPath },
    ];
  }
  const lock = loaded.value;
  const issues: AuditIssue[] = [];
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
  const entries = lock.entries as unknown[];
  if (
    entries.length > 0 &&
    (typeof lock.revision !== "string" || !lock.revision.trim())
  ) {
    issues.push({
      code: "ZHCONVERT_EVIDENCE_INVALID",
      item: label,
      path: lockPath,
    });
  }
  if (!entries.every((entry) => isValidZhconvertEntry(entry))) {
    issues.push({
      code: "ZHCONVERT_EVIDENCE_INVALID",
      item: label,
      path: lockPath,
    });
  }
  const blockedAuthors = new Set(nonChineseAuthors);
  const reportedAuthorKeys = new Set<string>();
  issues.push(
    ...auditZhconvertFieldMap(
      lock.fields as Record<string, unknown>,
      blockedAuthors,
      reportedAuthorKeys,
      lockPath,
      label,
    ),
  );
  if (object(lock.sourceFields)) {
    issues.push(
      ...auditZhconvertFieldMap(
        lock.sourceFields,
        blockedAuthors,
        reportedAuthorKeys,
        lockPath,
        label,
      ),
    );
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
