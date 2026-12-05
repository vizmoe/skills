import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { inspectBytes } from "../epub.js";
import { checkAbort, fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { json, readJson } from "../json.js";
import { runInspectedQa } from "../qa.js";
import { doctor, releaseGates } from "../pipeline.js";
import { ReleaseReporter } from "../reporting.js";
import { checkEpubConformance, validateInternal } from "../validate.js";
import { lintCss } from "../css.js";
import {
  translationMergedFileSchema,
  translationPlanSchema,
  translationVerificationFileSchema,
  type TranslationStyle,
} from "../bilingual-model.js";
import { renderBilingualEpub } from "./render.js";

const BLOCKING_TRANSLATION_INTERNAL_CODES = new Set([
  "DUPLICATE_ID",
  "FOOTNOTE_BACKLINK",
  "MANIFEST_IDS",
  "MANIFEST_DUPLICATE",
  "MANIFEST_MISSING",
  "UNMANIFESTED_RESOURCE",
  "SPINE_INVALID",
  "SPINE_DUPLICATE",
  "XHTML_NAMESPACE",
  "EMPTY_DOCUMENT",
  "NAV_REQUIRED",
  "TOC_REQUIRED",
  "XML_INVALID",
  "OCF_CONTAINER",
  "OCF_ROOTFILE",
  "OPF_MISSING",
]);

export async function buildBilingualEpub(
  sourceFile: string,
  outputFile: string,
  options: {
    plan: string;
    translations: string;
    verification: string;
    style?: TranslationStyle;
    reports?: string;
    release?: boolean;
    signal?: AbortSignal;
  },
) {
  checkAbort(options.signal);
  const resolvedSource = path.resolve(sourceFile);
  const resolvedOutput = path.resolve(outputFile);
  if (resolvedSource === resolvedOutput || (await exists(resolvedOutput))) {
    fail(
      "OUTPUT_EXISTS",
      "Translation output must be a new path; original EPUB is protected",
    );
  }

  const [sourceBytes, planBytes, mergedRaw, verificationBytes] =
    await Promise.all([
      readSourceFile(resolvedSource),
      readSourceFile(path.resolve(options.plan)),
      readJson<unknown>(path.resolve(options.translations)),
      readSourceFile(path.resolve(options.verification)),
    ]);

  const planSha256 = sha256(planBytes);
  const verificationFileSha256 = sha256(verificationBytes);
  const plan = translationPlanSchema.parse(
    JSON.parse(planBytes.toString("utf8")),
  );
  const merged = translationMergedFileSchema.parse(mergedRaw);
  const verification = translationVerificationFileSchema.parse(
    JSON.parse(verificationBytes.toString("utf8")),
  );

  const style: TranslationStyle = options.style ?? "paired";
  const reportsDir = options.reports
    ? path.resolve(options.reports)
    : `${resolvedOutput}.reports`;
  await fs.mkdir(path.dirname(resolvedOutput), { recursive: true });
  await fs.mkdir(reportsDir, { recursive: true });

  const candidate = `${resolvedOutput}.${randomUUID()}.candidate.epub`;
  try {
    if (options.release) {
      const env = await doctor();
      await json(path.join(reportsDir, "environment.json"), env);
      if (env.status === "fail") {
        fail(
          "ENVIRONMENT_ERROR",
          "Required toolchain is unavailable",
          env.checks,
        );
      }
    }

    const first = renderBilingualEpub(sourceBytes, plan, merged, {
      planSha256,
      verification,
      style,
    });
    const second = renderBilingualEpub(sourceBytes, plan, merged, {
      planSha256,
      verification,
      style,
    });
    const firstSha = sha256(first.bytes);
    const secondSha = sha256(second.bytes);
    if (firstSha !== secondSha) {
      fail(
        "NONDETERMINISTIC_BUILD",
        "Repeated bilingual EPUB renders produced different bytes",
      );
    }

    await fs.writeFile(candidate, first.bytes, { flag: "wx" });
    checkAbort(options.signal);

    const outInfo = inspectBytes(first.bytes, true);
    if (first.bilingualStylesheet) {
      const cssBytes = outInfo.entries.get(first.bilingualStylesheet)?.bytes;
      const cssCheck = lintCss(
        cssBytes?.toString("utf8") ?? "",
        first.bilingualStylesheet,
      );
      if (cssCheck.status !== "pass") {
        fail(
          "BILINGUAL_CSS_INVALID",
          `Generated bilingual stylesheet failed lintCss: ${cssCheck.diagnostics.map((d) => d.message).join("; ")}`,
          cssCheck.diagnostics,
        );
      }
    }
    const internal =
      outInfo.version === "3.0"
        ? validateInternal(outInfo)
        : { status: "pass" as const, diagnostics: [] };
    const blockingInternal = internal.diagnostics.filter((d) =>
      BLOCKING_TRANSLATION_INTERNAL_CODES.has(d.code),
    );
    if (blockingInternal.length > 0) {
      fail(
        "EPUB_VALIDATION_FAILED",
        `Translated EPUB structural validation failed: ${blockingInternal.map((d) => `${d.code}: ${d.message}`).join("; ")}`,
        blockingInternal,
      );
    }

    let validationReport: unknown;
    let qaSummary: unknown;
    let releaseReport: unknown;

    if (options.release) {
      const reporter = new ReleaseReporter(
        reportsDir,
        "convert",
        resolvedSource,
      );
      releaseReport = await releaseGates(candidate, reportsDir, {
        signal: options.signal,
        reporter,
        inspection: outInfo,
        byteLength: first.bytes.length,
      });
      validationReport = { status: "pass", mode: "release-gates" };
      await reporter.finish({
        path: resolvedOutput,
        sha256: firstSha,
        size: first.bytes.length,
        mediaType: "application/epub+zip",
      });
    } else {
      const [epubcheck, qaReport] = await Promise.all([
        checkEpubConformance(candidate, {
          reports: reportsDir,
          signal: options.signal,
        }),
        runInspectedQa(candidate, outInfo, {
          coverage: "stratified",
          screenshots: "failures-only",
          preserveSourceStyles: true,
          reports: path.join(reportsDir, "qa"),
          signal: options.signal,
        }),
      ]);
      if (epubcheck.status !== "pass") {
        fail(
          "EPUBCHECK_FAILED",
          "EPUBCheck 3.4 reported errors or warnings on translated EPUB",
          epubcheck,
        );
      }
      if (qaReport.status !== "pass") {
        fail(
          "QA_FAILED",
          "Translated EPUB failed browser QA",
          qaReport.diagnostics,
        );
      }
      qaSummary = {
        status: qaReport.status,
        cases: qaReport.cases.length,
        coverage: qaReport.coverage.strategy,
      };
      const sourceFindings = internal.diagnostics.filter(
        (d) => !BLOCKING_TRANSLATION_INTERNAL_CODES.has(d.code),
      );
      validationReport = {
        status: "pass",
        internal: blockingInternal.length === 0 ? "pass" : "fail",
        epubcheck: epubcheck.status,
        ...(sourceFindings.length > 0 ? { sourceFindings } : {}),
      };
    }

    checkAbort(options.signal);
    await fs.link(candidate, resolvedOutput);

    const report = {
      status: "pass" as const,
      operation: "epub-translate-build" as const,
      targetStandard: "EPUB 3.4",
      source: resolvedSource,
      sourceSha256: plan.source.sha256,
      output: resolvedOutput,
      outputSha256: firstSha,
      planSha256,
      derivedIdentifier: first.derivedIdentifier,
      sourceLanguage: plan.source.sourceLanguage,
      targetLanguage: plan.targetLanguage,
      mode: plan.mode,
      style,
      ...(first.bilingualStylesheet
        ? { bilingualStylesheet: first.bilingualStylesheet }
        : {}),
      translatedUnits: first.translatedUnits,
      reconciledMarkers: first.reconciledMarkers,
      coverage: plan.coverage,
      reproducible: true,
      verification: {
        verifierId: verification.verifierId,
        verificationFileSha256,
        shardCount: verification.shards.length,
      },
      validation: validationReport,
      ...(qaSummary ? { qa: qaSummary } : {}),
      ...(releaseReport ? { gates: releaseReport } : {}),
      reports: reportsDir,
    };
    await json(path.join(reportsDir, "translation.json"), report);
    return report;
  } finally {
    await fs.rm(candidate, { force: true });
  }
}
