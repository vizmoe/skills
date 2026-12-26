import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { inspectBytes, type EpubInspection } from "../epub.js";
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
} from "../bilingual-model.js";
import { renderBilingualEpub, type BilingualRenderResult } from "./render.js";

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

async function assertReleaseEnvironment(
  reportsDir: string,
  reporter: ReleaseReporter,
): Promise<void> {
  await reporter.check("environment", async () => {
    const env = await doctor();
    await json(path.join(reportsDir, "environment.json"), env);
    if (env.status === "fail") {
      fail(
        "ENVIRONMENT_ERROR",
        "Required toolchain is unavailable",
        env.checks,
      );
    }
    return env;
  });
}

async function runTracked<T>(
  reporter: ReleaseReporter | undefined,
  id: string,
  operation: () => Promise<T>,
): Promise<T> {
  return reporter ? reporter.check(id, operation) : operation();
}

function validateRenderedBilingualEpub(first: BilingualRenderResult): {
  outInfo: EpubInspection;
  sourceFindings: ReturnType<typeof validateInternal>["diagnostics"];
} {
  const outInfo = inspectBytes(first.bytes, true);
  if (first.bilingualStylesheet) {
    const cssBytes = outInfo.entries.get(first.bilingualStylesheet)?.bytes;
    const cssCheck = lintCss(
      cssBytes?.toString("utf8") ?? "",
      first.bilingualStylesheet,
    );
    if (cssCheck.status !== "pass") {
      const messages = cssCheck.diagnostics.map((d) => d.message).join("; ");
      fail(
        "BILINGUAL_CSS_INVALID",
        `Generated bilingual stylesheet failed lintCss: ${messages}`,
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
    const details = blockingInternal
      .map((d) => `${d.code}: ${d.message}`)
      .join("; ");
    fail(
      "EPUB_VALIDATION_FAILED",
      `Translated EPUB structural validation failed: ${details}`,
      blockingInternal,
    );
  }
  const sourceFindings = internal.diagnostics.filter(
    (d) => !BLOCKING_TRANSLATION_INTERNAL_CODES.has(d.code),
  );
  return { outInfo, sourceFindings };
}

async function runBilingualBuildGates(options: {
  reporter?: ReleaseReporter;
  candidate: string;
  reportsDir: string;
  outInfo: EpubInspection;
  byteLength: number;
  sourceFindings: ReturnType<typeof validateInternal>["diagnostics"];
  signal?: AbortSignal;
}): Promise<{
  validationReport: unknown;
  qaSummary?: unknown;
  releaseReport?: unknown;
}> {
  if (options.reporter) {
    const releaseReport = await releaseGates(
      options.candidate,
      options.reportsDir,
      {
        signal: options.signal,
        reporter: options.reporter,
        inspection: options.outInfo,
        byteLength: options.byteLength,
      },
    );
    return {
      validationReport: { status: "pass", mode: "release-gates" },
      releaseReport,
    };
  }

  const [epubcheck, qaReport] = await Promise.all([
    checkEpubConformance(options.candidate, {
      reports: options.reportsDir,
      signal: options.signal,
    }),
    runInspectedQa(options.candidate, options.outInfo, {
      coverage: "stratified",
      screenshots: "failures-only",
      preserveSourceStyles: true,
      reports: path.join(options.reportsDir, "qa"),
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
  return {
    qaSummary: {
      status: qaReport.status,
      cases: qaReport.cases.length,
      coverage: qaReport.coverage.strategy,
    },
    validationReport: {
      status: "pass",
      internal: "pass",
      epubcheck: epubcheck.status,
      ...(options.sourceFindings.length > 0
        ? { sourceFindings: options.sourceFindings }
        : {}),
    },
  };
}

export async function buildBilingualEpub(
  sourceFile: string,
  outputFile: string,
  options: {
    plan: string;
    translations: string;
    verification: string;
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

  const reportsDir = options.reports
    ? path.resolve(options.reports)
    : `${resolvedOutput}.reports`;
  await fs.mkdir(path.dirname(resolvedOutput), { recursive: true });
  await fs.mkdir(reportsDir, { recursive: true });

  const reporter = options.release
    ? new ReleaseReporter(reportsDir, "convert", resolvedSource)
    : undefined;
  const candidate = `${resolvedOutput}.${reporter?.runId ?? randomUUID()}.candidate.epub`;
  try {
    if (reporter) {
      await assertReleaseEnvironment(reportsDir, reporter);
    }

    const { first, firstSha, outInfo, sourceFindings } = await runTracked(
      reporter,
      "conversion",
      async () => {
        const rendered = renderBilingualEpub(sourceBytes, plan, merged, {
          planSha256,
          verification,
        });
        const validated = validateRenderedBilingualEpub(rendered);
        return {
          first: rendered,
          firstSha: sha256(rendered.bytes),
          ...validated,
        };
      },
    );

    await runTracked(reporter, "reproducibility", async () => {
      const second = renderBilingualEpub(sourceBytes, plan, merged, {
        planSha256,
        verification,
      });
      const secondSha = sha256(second.bytes);
      const result = {
        status: firstSha === secondSha ? ("pass" as const) : ("fail" as const),
        firstSha256: firstSha,
        secondSha256: secondSha,
      };
      if (reporter) {
        await json(path.join(reportsDir, "reproducibility.json"), result);
      }
      if (result.status === "fail") {
        fail(
          "NONDETERMINISTIC_BUILD",
          "Repeated bilingual EPUB renders produced different bytes",
        );
      }
      return result;
    });

    await fs.writeFile(candidate, first.bytes, { flag: "wx" });
    checkAbort(options.signal);

    const { validationReport, qaSummary, releaseReport } =
      await runBilingualBuildGates({
        reporter,
        candidate,
        reportsDir,
        outInfo,
        byteLength: first.bytes.length,
        sourceFindings,
        signal: options.signal,
      });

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
    if (reporter) {
      await reporter.finish({
        path: resolvedOutput,
        sha256: firstSha,
        size: first.bytes.length,
        mediaType: "application/epub+zip",
      });
    }
    return report;
  } catch (error) {
    if (reporter) {
      await reporter.finish(undefined, error);
    }
    throw error;
  } finally {
    await fs.rm(candidate, { force: true });
  }
}
