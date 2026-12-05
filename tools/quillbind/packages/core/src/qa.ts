import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { chromium, type Page } from "@playwright/test";
import { runPageChecks } from "./qa-page.js";
import {
  planQa,
  inspectedQaDocuments,
  type QaOptions,
  type QaPlan,
} from "./qa-plan.js";
export { paginationPreservesContent } from "./qa-pagination.js";
import { inspectBytes, type EpubInspection } from "./epub.js";
import { validateInternal } from "./validate.js";
import { browserPath, serveEpub } from "./qa-environment.js";
export { browserPath, serveEpub } from "./qa-environment.js";
export { runAce } from "./ace.js";
import { EPUB } from "./standards.js";
import { json } from "./json.js";
import { fail, diagnostic, result, checkAbort } from "./errors.js";
import { readSourceFile } from "./files.js";
import type { Diagnostic } from "./model.js";

export interface QaScreenshot {
  file: string;
  document: string;
  reason: string;
  bytes: number;
}
export interface QaReport {
  status: "pass" | "fail";
  artifactSha256: string;
  automatedAccessibilityChecks: "pass" | "fail";
  diagnostics: Diagnostic[];
  cases: unknown[];
  environment: Record<string, unknown>;
  coverage: QaPlan & {
    executedCases: number;
    unexecutedCases: number;
    execution: {
      document: string;
      plannedCases: number;
      executedCases: number;
    }[];
    screenshots: QaPlan["screenshots"] & {
      retained: number;
      bytes: number;
      files: QaScreenshot[];
    };
    checks: string[];
    notClaimed: string[];
  };
}
export async function runQa(
  file: string,
  options: QaOptions & { reports?: string; signal?: AbortSignal } = {},
): Promise<QaReport> {
  checkAbort(options.signal);
  const bytes = await readSourceFile(file);
  let info: EpubInspection;
  try {
    info = inspectBytes(bytes, true);
  } catch (error) {
    const e = error as Error & { code?: string };
    fail(
      "QA_UNSAFE_INPUT",
      "Internal validation must pass before browser execution",
      [diagnostic(e.code ?? "EPUB_INVALID", e.message, undefined, EPUB)],
    );
  }
  const safety = validateInternal(info);
  if (safety.status === "fail")
    fail(
      "QA_UNSAFE_INPUT",
      "Internal validation must pass before browser execution",
      safety.diagnostics,
    );
  return runInspectedQa(file, info, options);
}

interface QaRunState {
  diagnostics: Diagnostic[];
  cases: unknown[];
  screenshots: QaScreenshot[];
  execution: {
    document: string;
    plannedCases: number;
    executedCases: number;
  }[];
  axeFailures: number;
  fontSet: string[];
}

async function runDocumentAssignment(
  page: Page,
  info: EpubInspection,
  assignment: QaPlan["assignments"][number],
  contextOptions: {
    origin: string;
    output: string;
    plan: QaPlan;
    preserveSourceStyles: boolean;
    signal?: AbortSignal;
    state: QaRunState;
    setCurrentDoc: (name: string) => void;
  },
) {
  const {
    origin,
    output,
    plan,
    preserveSourceStyles,
    signal,
    state,
    setCurrentDoc,
  } = contextOptions;
  const name = assignment.path;
  checkAbort(signal);
  setCurrentDoc(name);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "light" });
    const evidence = await runPageChecks(page, info.documents.get(name)!, {
      name,
      origin,
      output,
      signal,
      assignment,
      screenshotPolicy: plan.screenshots.policy,
      preserveSourceStyles,
      observedErrors: () =>
        state.diagnostics.filter((item) => item.source === name).length,
    });
    state.diagnostics.push(...evidence.diagnostics);
    state.cases.push(...evidence.cases);
    state.axeFailures += evidence.axeFailures;
    state.fontSet = evidence.fontSet;
    state.screenshots.push(...evidence.screenshots);
    state.execution.push({
      document: name,
      plannedCases: assignment.modes.length * plan.viewports.length + 1,
      executedCases: evidence.cases.length,
    });
  } catch (error) {
    checkAbort(signal);
    state.diagnostics.push(diagnostic("QA_EXECUTION", String(error), name));
  }
}

/** Internal gate entry: validateInternal(info) must pass before opening a browser. */
export async function runInspectedQa(
  file: string,
  info: EpubInspection,
  options: QaOptions & { reports?: string; signal?: AbortSignal } = {},
): Promise<QaReport> {
  checkAbort(options.signal);
  const plan = planQa(inspectedQaDocuments(info), options);
  const output = options.reports ?? path.join(path.dirname(file), "reports/qa");
  await fs.rm(path.join(output, "screenshots"), {
    recursive: true,
    force: true,
  });
  const executablePath = await browserPath();
  checkAbort(options.signal);
  const browser = await chromium
    .launch({ executablePath, headless: true, timeout: 30000 })
    .catch((error: unknown) => {
      checkAbort(options.signal);
      fail("ENVIRONMENT_ERROR", `Chromium could not start: ${String(error)}`, {
        tool: "chromium",
        reason: "launch-failed",
      });
    });
  let server: Awaited<ReturnType<typeof serveEpub>> | undefined;
  let browserClosing: Promise<void> | undefined;
  const closeBrowser = () => (browserClosing ??= browser.close());
  const onAbort = () => {
    void closeBrowser().catch(() => {});
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const state: QaRunState = {
    diagnostics: [],
    cases: [],
    screenshots: [],
    execution: [],
    axeFailures: 0,
    fontSet: [],
  };
  let browserVersion: string;
  try {
    checkAbort(options.signal);
    server = await serveEpub(info);
    const origin = server.origin;
    browserVersion = browser.version();
    // Reuse a single BrowserContext and Page across documents to avoid per-chapter context churn.
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      serviceWorkers: "block",
      javaScriptEnabled: true,
    });
    let currentDoc = "";
    try {
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) {
          state.diagnostics.push(
            diagnostic(
              "QA_NETWORK",
              "Blocked unexpected browser request",
              currentDoc,
            ),
          );
          await route.abort();
        } else await route.continue();
      });
      const page = await context.newPage();
      page.on("pageerror", (error) =>
        state.diagnostics.push(
          diagnostic("QA_SCRIPT", error.message, currentDoc),
        ),
      );
      page.on("response", (response) => {
        if (response.status() >= 400)
          state.diagnostics.push(
            diagnostic(
              "QA_RESOURCE",
              `HTTP ${response.status()}: ${new URL(response.url()).pathname}`,
              currentDoc,
            ),
          );
      });
      let chain = Promise.resolve();
      for (const assignment of plan.assignments)
        chain = chain.then(() =>
          runDocumentAssignment(page, info, assignment, {
            origin,
            output,
            plan,
            preserveSourceStyles: Boolean(options.preserveSourceStyles),
            signal: options.signal,
            state,
            setCurrentDoc: (doc) => {
              currentDoc = doc;
            },
          }),
        );
      await chain;
    } finally {
      await context.close().catch((error: unknown) => {
        state.diagnostics.push(
          diagnostic("QA_CONTEXT_CLOSE", String(error), currentDoc),
        );
      });
    }
  } catch (error) {
    checkAbort(options.signal);
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    const cleanup = await Promise.allSettled([closeBrowser(), server?.close()]);
    for (const [index, outcome] of cleanup.entries())
      if (outcome.status === "rejected")
        state.diagnostics.push(
          diagnostic(
            index === 0 ? "QA_BROWSER_CLOSE" : "QA_SERVER_CLOSE",
            String(outcome.reason),
          ),
        );
  }
  checkAbort(options.signal);
  const { diagnostics, cases, screenshots, execution, axeFailures, fontSet } =
    state;
  if (cases.length !== plan.cases)
    diagnostics.push(
      diagnostic(
        "QA_INCOMPLETE",
        `Executed ${cases.length} of ${plan.cases} planned browser cases`,
      ),
    );
  const coverage = {
    ...plan,
    executedCases: cases.length,
    unexecutedCases: plan.cases - cases.length,
    execution,
    screenshots: {
      ...plan.screenshots,
      retained: screenshots.length,
      bytes: screenshots.reduce(
        (total, screenshot) => total + screenshot.bytes,
        0,
      ),
      files: screenshots,
    },
    checks: [
      "spine",
      "navigation",
      "resources",
      "reflow",
      "text-scaling",
      "font-override",
      "line-spacing",
      "reader-colors",
      "grayscale-render",
      "code-copy",
      "footnote-roundtrip",
      "MathML-dimensions",
      "pagination",
      "axe",
    ],
    notClaimed: [
      "Apple Books device execution",
      "Kindle device execution",
      "WCAG certification",
      "semantic correctness of alt text",
      "human perception of color-only information",
    ],
  };
  const report: QaReport = {
    ...result(diagnostics),
    artifactSha256: info.sha256,
    automatedAccessibilityChecks:
      axeFailures || diagnostics.some((d) => d.code === "QA_EXECUTION")
        ? "fail"
        : "pass",
    cases,
    environment: {
      os: os.platform(),
      release: os.release(),
      arch: os.arch(),
      node: process.version,
      browser: browserVersion,
      deviceScaleFactor: 1,
      locale: "en-US",
      timezone: "UTC",
      fontSet,
    },
    coverage,
  };
  await json(path.join(output, "report.json"), report);
  return report;
}
