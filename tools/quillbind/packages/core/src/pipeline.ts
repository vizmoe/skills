import fs from "node:fs/promises";
import path from "node:path";
import { openBook, type BookProject } from "./config.js";
import type { QaOptions } from "./qa-plan.js";
import { resolveMetadataWithLock, type MetadataLock } from "./metadata.js";
import { preflightBook } from "./preflight.js";
import { publicationFromBook } from "./publication.js";
import { renderPublication } from "./render.js";
import { pack, compressionReport } from "./zip.js";
import type { Browser } from "@playwright/test";
import {
  validateInternal,
  checkEpubConformance,
  compatibilityLint,
} from "./validate.js";
import { runInspectedQa, type SharedBrowserHandle } from "./qa.js";
import { browserPath } from "./qa-environment.js";
import { runAce, aceExecutable } from "./ace.js";
import { inspectBytes, type EpubInspection } from "./epub.js";
import { json, readJson } from "./json.js";
import { sha256 } from "./hash.js";
import { repoRoot, VERSION, javaExecutable } from "./runtime.js";
import { readSourceFile, exists, bookOutput, atomicWrite } from "./files.js";
import { checkAbort, fail } from "./errors.js";
import { run } from "./process.js";
import type { Artifact } from "./model.js";
import { ReleaseReporter } from "./reporting.js";
import {
  resolveBookGlossary,
  ZhconvertSession,
  type ConversionOptions,
} from "./zhconvert.js";
import { convertChineseContent } from "./chinese-conversion.js";
import { convertWithLock } from "./conversion-lock.js";

type DoctorCheck = {
  tool: string;
  status: "pass" | "fail";
  version?: string;
  detail?: string;
};
type DoctorReport = {
  status: "pass" | "fail";
  version: string;
  checks: DoctorCheck[];
};

let cachedPassingDoctor: { key: string; report: DoctorReport } | undefined;

async function checkEpubcheck(epubcheckPath: string): Promise<DoctorCheck> {
  return {
    tool: "epubcheck",
    status: (await exists(epubcheckPath)) ? "pass" : "fail",
  };
}

export async function doctor(): Promise<DoctorReport> {
  const envKey = `${process.platform}:${process.env.CODEX_SANDBOX ?? ""}`;
  if (cachedPassingDoctor?.key === envKey) return cachedPassingDoctor.report;
  const toolchain = await readJson<{
    node: string;
    java: { version: string };
    epubcheck: { version: string };
  }>(path.join(repoRoot, "standards/tools.lock.json"));
  const epubcheckPath = path.join(
    repoRoot,
    `.cache/tools/epubcheck-${toolchain.epubcheck.version}/epubcheck.jar`,
  );
  const nodeCheck: DoctorCheck = {
    tool: "node",
    status: process.versions.node === toolchain.node ? "pass" : "fail",
    version: process.versions.node,
    detail: `Pinned runtime: ${toolchain.node}`,
  };
  const [javaCheck, epubcheckCheck, aceCheck, chromiumCheck] =
    await Promise.all([
      (async (): Promise<DoctorCheck> => {
        try {
          const java = await run(await javaExecutable(), ["-version"], {
            timeout: 10000,
          });
          const expected = toolchain.java.version;
          return {
            tool: "java",
            status:
              java.exitCode === 0 &&
              java.stderr.includes(`version "${expected}"`)
                ? "pass"
                : "fail",
            version: java.stderr.split("\n")[0],
          };
        } catch (error) {
          return { tool: "java", status: "fail", detail: String(error) };
        }
      })(),
      checkEpubcheck(epubcheckPath),
      (async (): Promise<DoctorCheck> => {
        try {
          return {
            tool: "ace",
            status: (await exists(aceExecutable())) ? "pass" : "fail",
          };
        } catch (error) {
          return { tool: "ace", status: "fail", detail: String(error) };
        }
      })(),
      (async (): Promise<DoctorCheck> => {
        try {
          await browserPath();
          return { tool: "chromium", status: "pass" };
        } catch (error) {
          return { tool: "chromium", status: "fail", detail: String(error) };
        }
      })(),
    ]);
  const checks: DoctorCheck[] = [
    nodeCheck,
    javaCheck,
    epubcheckCheck,
    aceCheck,
    chromiumCheck,
  ];
  const report: DoctorReport = {
    status: checks.every((c) => c.status === "pass") ? "pass" : "fail",
    version: VERSION,
    checks,
  };
  if (report.status === "pass") cachedPassingDoctor = { key: envKey, report };
  return report;
}

function unwrapSettled<T>(outcome: PromiseSettledResult<T>): Promise<T> {
  return Promise.resolve().then(() => {
    if (outcome.status === "rejected") throw outcome.reason;
    return outcome.value;
  });
}

export async function releaseGates(
  candidate: string,
  reports: string,
  options: {
    signal?: AbortSignal;
    reporter?: ReleaseReporter;
    qa?: QaOptions;
    inspection?: EpubInspection;
    byteLength?: number;
    browser?: Browser;
    sharedBrowser?: SharedBrowserHandle;
  } = {},
) {
  checkAbort(options.signal);
  const check = <T>(id: string, operation: () => Promise<T>) =>
    options.reporter ? options.reporter.check(id, operation) : operation();
  let inspection: EpubInspection | undefined = options.inspection;
  let internal: ReturnType<typeof validateInternal>;
  if (inspection) {
    internal = validateInternal(inspection);
  } else {
    const bytes = await readSourceFile(candidate);
    try {
      inspection = inspectBytes(bytes, true);
      internal = validateInternal(inspection);
    } catch {
      internal = validateInternal(bytes);
    }
  }
  if (internal.status === "fail" || !inspection) {
    const failed = await check("conformance", () =>
      Promise.resolve({
        status: "fail" as const,
        internal,
      }),
    );
    fail("VALIDATION_FAILED", "EPUB validation failed", failed);
  }
  // Internal structural/safety validation passed; run the independent external gates concurrently.
  const [externalOutcome, aceOutcome, qaOutcome, appleOutcome, kindleOutcome] =
    await Promise.allSettled([
      checkEpubConformance(candidate, { reports, signal: options.signal }),
      runAce(candidate, reports, options.signal),
      runInspectedQa(candidate, inspection, {
        ...options.qa,
        reports: path.join(reports, "qa"),
        signal: options.signal,
        browser: options.browser,
        sharedBrowser: options.sharedBrowser,
      }),
      compatibilityLint(inspection, "apple-books"),
      compatibilityLint(inspection, "kindle"),
    ]);
  const validation = await check("conformance", async () => ({
    ...(await unwrapSettled(externalOutcome)),
    internal,
  }));
  if (validation.status === "fail")
    fail("VALIDATION_FAILED", "EPUB validation failed", validation);
  const ace = await check("accessibility", () => unwrapSettled(aceOutcome));
  if (ace.status === "fail")
    fail("ACCESSIBILITY_FAILED", "Ace accessibility checks failed", ace);
  const qa = await check("browser", () => unwrapSettled(qaOutcome));
  if (qa.status === "fail")
    fail("QA_FAILED", "Browser QA failed", qa.diagnostics);
  const apple = await check("apple-books", () => unwrapSettled(appleOutcome));
  const kindle = await check("kindle", () => unwrapSettled(kindleOutcome));
  if (apple.status === "fail" || kindle.status === "fail")
    fail("COMPATIBILITY_FAILED", "Platform technical lint failed", {
      apple,
      kindle,
    });
  const compression = compressionReport(inspection.entries);
  return {
    compression,
    validation,
    ace,
    qa: {
      status: qa.status,
      cases: qa.cases.length,
      automatedAccessibilityChecks: qa.automatedAccessibilityChecks,
      environment: qa.environment,
      coverage: qa.coverage,
    },
    apple,
    kindle,
  };
}
export async function buildBook(
  input: string | BookProject,
  options: {
    signal?: AbortSignal;
    online?: boolean;
    conversion?: Omit<ConversionOptions, "signal">;
    qa?: QaOptions;
  } = {},
) {
  const project = typeof input === "string" ? await openBook(input) : input;
  checkAbort(options.signal);
  const rawConversion = options.conversion ?? project.config.conversion;
  const conversionOptions: Omit<ConversionOptions, "signal"> | undefined =
    rawConversion
      ? {
          ...rawConversion,
          glossary:
            typeof rawConversion.glossary === "string"
              ? await resolveBookGlossary(project.root, rawConversion.glossary)
              : rawConversion.glossary,
        }
      : undefined;
  let conversion: ZhconvertSession | undefined;
  let conversionReport:
    Awaited<ReturnType<typeof convertWithLock>>["report"] | undefined;
  const output = await bookOutput(project.root, "dist");
  const reports = await bookOutput(project.root, "dist/reports");
  const lockfile = path.join(output, ".build.lock");
  let lock;
  try {
    lock = await fs.open(lockfile, "wx");
  } catch {
    fail(
      "BUILD_BUSY",
      "Another build owns dist/.build.lock; inspect the running build before removing a stale lock",
    );
  }
  const candidate = path.join(output, "candidate.epub");
  const summary = new ReleaseReporter(reports, "build", project.root, {
    conversion: !!conversionOptions,
  });
  try {
    let lockMetadata: MetadataLock | undefined;
    const metadata = await summary.check("metadata", async () => {
      const resolved = await resolveMetadataWithLock(project, {
        signal: options.signal,
      });
      lockMetadata = resolved.lock;
      return resolved.resolution;
    });
    if (metadata.status === "fail" || !lockMetadata)
      fail(
        "METADATA_UNRESOLVED",
        "Required metadata needs resolution",
        metadata.diagnostics,
      );
    const preflight = await summary.check("preflight", () =>
      preflightBook(project, options),
    );
    await json(path.join(reports, "preflight.json"), {
      status: preflight.status,
      diagnostics: preflight.diagnostics,
      qaProjection: preflight.qaProjection,
      chapters: preflight.documents.map((d) => ({
        source: d.source,
        id: d.id,
        ...(d.chapterMetadata ? { chapterMetadata: d.chapterMetadata } : {}),
      })),
    });
    if (preflight.status === "fail")
      fail("PREFLIGHT_FAILED", "Preflight failed", preflight.diagnostics);
    const environment = await summary.check("environment", () => doctor());
    if (environment.status === "fail")
      fail(
        "ENVIRONMENT_ERROR",
        "Required toolchain is unavailable",
        environment.checks,
      );
    const prepared = { lock: lockMetadata, documents: preflight.documents };
    const rendered = await summary.check("packaging", async () => {
      const publication = await publicationFromBook(project, prepared);
      const entries = await renderPublication(publication);
      return pack(entries, project.config.build.epoch);
    });
    const bytes = conversionOptions
      ? await summary.check("conversion", async () => {
          const converted = await convertWithLock(
            rendered,
            {
              ...conversionOptions,
              online: options.online ?? options.conversion?.online,
              signal: options.signal,
            },
            path.join(
              await bookOutput(project.root, "metadata"),
              `conversion.${conversionOptions.target}.lock.json`,
            ),
            project.config.build.epoch,
          );
          conversion = converted.session;
          conversionReport = converted.report;
          return converted.bytes;
        })
      : rendered;
    await atomicWrite(candidate, bytes);
    const inspected = inspectBytes(bytes, true);
    const gates = await releaseGates(candidate, reports, {
      ...options,
      qa: { ...project.config.qa, ...options.qa },
      reporter: summary,
      inspection: inspected,
      byteLength: bytes.length,
    });
    checkAbort(options.signal);
    const firstHash = inspected.sha256;
    const reproducibility = await summary.check("reproducibility", async () => {
      const renderedAgain = pack(
        await renderPublication(
          await publicationFromBook(await openBook(project.root)),
        ),
        project.config.build.epoch,
      );
      const repeated = conversion
        ? (
            await convertChineseContent(
              renderedAgain,
              conversion,
              project.config.build.epoch,
            )
          ).bytes
        : renderedAgain;
      const secondHash = sha256(repeated);
      const reproducibility = {
        status: firstHash === secondHash ? "pass" : "fail",
        firstSha256: firstHash,
        secondSha256: secondHash,
        epoch: project.config.build.epoch,
        ...(conversion ? { conversion: "frozen API responses" } : {}),
      };
      if (firstHash !== secondHash)
        fail("NONDETERMINISTIC_BUILD", "Repeated EPUB bytes differ");
      return reproducibility;
    });
    const artifact: Artifact = {
      path: path.join(output, "book.epub"),
      mediaType: "application/epub+zip",
      sha256: firstHash,
      size: bytes.length,
    };
    await fs.rename(candidate, artifact.path);
    const report = {
      status: "pass" as const,
      version: VERSION,
      targetStandard: "EPUB 3.4",
      artifact,
      gates,
      ...(conversionReport ? { conversion: conversionReport } : {}),
      reproducibility,
      runId: summary.runId,
      reports: summary.paths,
    };
    await json(path.join(reports, "build.json"), report);
    await summary.finish(artifact);
    return report;
  } catch (error) {
    const e = error as Error & { code?: string; details?: unknown };
    await summary.finish(undefined, error);
    await json(path.join(reports, "build.json"), {
      status: "fail",
      runId: summary.runId,
      reports: summary.paths,
      code: e.code ?? "BUILD_FAILED",
      message: e.message,
      details: e.details,
    });
    throw error;
  } finally {
    await fs.rm(candidate, { force: true });
    await lock.close();
    await fs.unlink(lockfile);
  }
}
