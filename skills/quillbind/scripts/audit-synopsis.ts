import { isIP } from "node:net";
import { object, strings } from "./tag-vocabulary.ts";
import type { BibliographyRules } from "./rules.ts";
import {
  formatUnknownValue,
  readEvidenceJson,
  type AuditIssue,
} from "./audit-shared.ts";

const provenanceNoise =
  /(?:录入本|掃描版|扫描版|自制电子书|自製電子書|未找到\s*ISBN|无\s*ISBN|跳过\s*ISBN|https?:\/\/)/iu;
const selfAuthoredOrRewriteNoise =
  /(?:curated\b|summariz(?:ed|ing)\b|distill(?:ed|ing)\b|rewrit(?:ten|e|ing)\b|paraphras(?:ed|ing)\b|synthesiz(?:ed|ing)\b|compos(?:ed|ing)\b|self[- ]authored\b|written from\b|grounded in\b|derived from opf\b|refined\b.*\bfrom opf\b|自行撰写|自行編寫|自行编写|自写|自寫|改写|改寫|改编|改編|浓缩|濃縮|提炼|提煉|概括|据本卷.*撰写|據本卷.*撰寫|依据.*撰写|依據.*撰寫)/iu;
const japaneseKana = /[\u3040-\u309f\u30a0-\u30ff]{3,}/u;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const LOCK_ORIGINS = new Set([
  "catalog-lock",
  "edition-lock",
  "bookwalker-lock",
]);

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n)))
    return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return a >= 224;
}

function isPrivateIpv6(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === "::" ||
    lower === "::1" ||
    lower.startsWith("fe80:") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("::ffff:")
  );
}

export function isValidPublicHttpsUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (
    !host ||
    host.endsWith(".") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return false;
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4) return !isPrivateIpv4(host);
  if (ipVersion === 6) return !isPrivateIpv6(host);
  return host.includes(".");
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

async function readSignedLockDescription(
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

async function readUpstreamSnapshotDescription(
  lockPath: string,
): Promise<{ ok: true; description: string; signed: boolean } | { ok: false }> {
  const loaded = await readEvidenceJson(lockPath);
  if (!loaded.ok) return { ok: false };
  const doc = loaded.value;
  if (doc.sourceUrl !== undefined && !isValidPublicHttpsUrl(doc.sourceUrl)) {
    return { ok: false };
  }
  const meta = object(doc.metadata) ? doc.metadata : null;
  const metaDesc =
    meta && typeof meta.description === "string" ? meta.description.trim() : "";
  const topDesc =
    typeof doc.description === "string" ? doc.description.trim() : "";
  const description = metaDesc || topDesc;
  if (!description) return { ok: false };
  const signed =
    typeof doc.digest === "string" &&
    SHA256_HEX_RE.test(doc.digest) &&
    Boolean(metaDesc);
  return { ok: true, description, signed };
}

async function verifyDescriptionParity(
  item: Record<string, unknown>,
  synopsis: Record<string, unknown>,
  expectedDescription: string,
  lockPath: string,
  label: string,
): Promise<AuditIssue[]> {
  const value = typeof synopsis.value === "string" ? synopsis.value.trim() : "";
  if (!value) {
    return [{ code: "SYNOPSIS_VALUE_MISSING", item: label }];
  }
  const normVal = normalizeSynopsisText(value);
  const normLock = normalizeSynopsisText(expectedDescription);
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

async function verifySignedLockSynopsisMatch(
  item: Record<string, unknown>,
  synopsis: Record<string, unknown>,
  lockPath: string,
  label: string,
): Promise<AuditIssue[]> {
  const loaded = await readSignedLockDescription(lockPath);
  if (!loaded.ok) {
    return [{ code: "SYNOPSIS_LOCK_INVALID", item: label, path: lockPath }];
  }
  return verifyDescriptionParity(
    item,
    synopsis,
    loaded.description,
    lockPath,
    label,
  );
}

async function auditVerifiedUpstreamSynopsis(
  item: Record<string, unknown>,
  synopsis: Record<string, unknown>,
  label: string,
): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];
  if (typeof synopsis.sourceUrl !== "string" || !synopsis.sourceUrl.trim()) {
    issues.push({ code: "SYNOPSIS_SOURCE_URL_REQUIRED", item: label });
  } else if (!isValidPublicHttpsUrl(synopsis.sourceUrl)) {
    issues.push({
      code: "SYNOPSIS_SOURCE_URL_INVALID",
      item: label,
      sourceUrl: synopsis.sourceUrl,
    });
  }
  const hasValue =
    typeof synopsis.value === "string" && Boolean(synopsis.value.trim());
  if (!hasValue) {
    issues.push({ code: "SYNOPSIS_VALUE_MISSING", item: label });
  }
  if (synopsis.lockPath !== undefined) {
    if (typeof synopsis.lockPath !== "string" || !synopsis.lockPath.trim()) {
      issues.push({ code: "SYNOPSIS_LOCK_INVALID", item: label });
    } else {
      const snap = await readUpstreamSnapshotDescription(synopsis.lockPath);
      if (!snap.ok) {
        issues.push({
          code: "SYNOPSIS_LOCK_INVALID",
          item: label,
          path: synopsis.lockPath,
        });
      } else if (hasValue) {
        issues.push(
          ...(await verifyDescriptionParity(
            item,
            synopsis,
            snap.description,
            synopsis.lockPath,
            label,
          )),
        );
      }
    }
  }
  return issues;
}

async function auditTranslatedOriginLock(
  synopsis: Record<string, unknown>,
  label: string,
): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];
  if (
    synopsis.sourceUrl !== undefined &&
    !isValidPublicHttpsUrl(synopsis.sourceUrl)
  ) {
    issues.push({
      code: "SYNOPSIS_SOURCE_URL_INVALID",
      item: label,
      sourceUrl: formatUnknownValue(synopsis.sourceUrl),
    });
  }
  if (typeof synopsis.lockPath !== "string" || !synopsis.lockPath.trim()) {
    issues.push({ code: "SYNOPSIS_LOCK_REQUIRED", item: label });
    return issues;
  }
  const snap = await readUpstreamSnapshotDescription(synopsis.lockPath);
  if (!snap.ok) {
    issues.push({
      code: "SYNOPSIS_LOCK_INVALID",
      item: label,
      path: synopsis.lockPath,
    });
  } else if (!snap.signed && synopsis.sourceUrl === undefined) {
    issues.push({
      code: "SYNOPSIS_SOURCE_URL_REQUIRED",
      item: label,
      path: synopsis.lockPath,
    });
  }
  return issues;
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
  issues.push(...(await auditTranslatedOriginLock(synopsis, label)));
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

function auditLegacyMissingOriginSynopsis(
  item: Record<string, unknown>,
  synopsis: Record<string, unknown>,
  bookLang: string,
  srcLang: string,
  label: string,
  reportWorkflow?: string,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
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
    issues.push({ code: "SYNOPSIS_CONTAINS_PROVENANCE", item: label });
  }
  if (isSelfAuthoredOrRewritten(synopsis)) {
    issues.push({ code: "SYNOPSIS_SELF_AUTHORED_OR_REWRITTEN", item: label });
  }
  const bookLang = typeof item.language === "string" ? item.language : "";
  const srcLang =
    typeof synopsis.sourceLanguage === "string" ? synopsis.sourceLanguage : "";
  const rawOrigin = synopsis.origin;

  if (rawOrigin === undefined) {
    issues.push(
      ...auditLegacyMissingOriginSynopsis(
        item,
        synopsis,
        bookLang,
        srcLang,
        label,
        reportWorkflow,
      ),
    );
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
        ...(await verifySignedLockSynopsisMatch(
          item,
          synopsis,
          synopsis.lockPath,
          label,
        )),
      );
    }
    return issues;
  }
  if (rawOrigin === "verified-upstream") {
    issues.push(
      ...(await auditVerifiedUpstreamSynopsis(item, synopsis, label)),
    );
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
