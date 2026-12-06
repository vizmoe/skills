import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { chromium, type Browser, type Page } from "@playwright/test";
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
export interface SharedBrowserHandle {
  acquire: (signal?: AbortSignal) => Promise<Browser>;
  close: () => Promise<void>;
}

/** Lazily launches one Chromium instance shared across books/volumes and closes it once. */
export function createSharedBrowser(): SharedBrowserHandle {
  let launching: Promise<Browser> | undefined;
  let closing: Promise<void> | undefined;
  const launch = async (signal?: AbortSignal): Promise<Browser> => {
    checkAbort(signal);
    const executablePath = await browserPath();
    checkAbort(signal);
    return chromium
      .launch({ executablePath, headless: true, timeout: 30000 })
      .catch((error: unknown) => {
        checkAbort(signal);
        fail(
          "ENVIRONMENT_ERROR",
          `Chromium could not start: ${String(error)}`,
          {
            tool: "chromium",
            reason: "launch-failed",
          },
        );
      });
  };
  return {
    acquire: (signal?: AbortSignal) => {
      checkAbort(signal);
      launching ??= launch(signal).catch((error) => {
        launching = undefined;
        throw error;
      });
      return launching;
    },
    close: () => {
      if (!launching) return Promise.resolve();
      const pending = launching;
      closing ??= pending.then(
        (browser) => browser.close(),
        () => undefined,
      );
      return closing;
    },
  };
}

export async function runQa(
  file: string,
  options: QaOptions & {
    reports?: string;
    signal?: AbortSignal;
    browser?: Browser;
    sharedBrowser?: SharedBrowserHandle;
  } = {},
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

interface AssignmentOutcome {
  diagnostics: Diagnostic[];
  cases: unknown[];
  screenshots: QaScreenshot[];
  execution?: {
    document: string;
    plannedCases: number;
    executedCases: number;
  };
  axeFailures: number;
  fontSet: string[];
}

interface ActivePageState {
  doc: string;
  errors: Diagnostic[];
}

async function runDocumentAssignment(
  page: Page,
  pageState: ActivePageState,
  info: EpubInspection,
  assignment: QaPlan["assignments"][number],
  contextOptions: {
    origin: string;
    output: string;
    plan: QaPlan;
    preserveSourceStyles: boolean;
    signal?: AbortSignal;
  },
): Promise<AssignmentOutcome> {
  const { origin, output, plan, preserveSourceStyles, signal } = contextOptions;
  const name = assignment.path;
  checkAbort(signal);
  pageState.doc = name;
  pageState.errors = [];
  const outcome: AssignmentOutcome = {
    diagnostics: [],
    cases: [],
    screenshots: [],
    axeFailures: 0,
    fontSet: [],
  };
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
      observedErrors: () => pageState.errors.length,
    });
    outcome.diagnostics.push(...pageState.errors, ...evidence.diagnostics);
    outcome.cases.push(...evidence.cases);
    outcome.axeFailures += evidence.axeFailures;
    outcome.fontSet = evidence.fontSet;
    outcome.screenshots.push(...evidence.screenshots);
    outcome.execution = {
      document: name,
      plannedCases: assignment.modes.length * plan.viewports.length + 1,
      executedCases: evidence.cases.length,
    };
  } catch (error) {
    checkAbort(signal);
    outcome.diagnostics.push(
      ...pageState.errors,
      diagnostic("QA_EXECUTION", String(error), name),
    );
  }
  return outcome;
}

async function acquireQaBrowser(options: {
  signal?: AbortSignal;
  browser?: Browser;
  sharedBrowser?: SharedBrowserHandle;
}): Promise<Browser> {
  if (options.browser) return options.browser;
  if (options.sharedBrowser) {
    return options.sharedBrowser.acquire(options.signal);
  }
  const executablePath = await browserPath();
  checkAbort(options.signal);
  return chromium
    .launch({ executablePath, headless: true, timeout: 30000 })
    .catch((error: unknown) => {
      checkAbort(options.signal);
      fail("ENVIRONMENT_ERROR", `Chromium could not start: ${String(error)}`, {
        tool: "chromium",
        reason: "launch-failed",
      });
    });
}

async function installContextRouteGuard(
  context: Awaited<ReturnType<Browser["newContext"]>>,
  origin: string,
  pageStates: ReadonlyMap<Page, ActivePageState>,
  unmappedDiagnostics: Diagnostic[],
): Promise<void> {
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) {
      await route.continue();
      return;
    }
    let active: ActivePageState | undefined;
    try {
      active = pageStates.get(route.request().frame().page());
    } catch {
      active = undefined;
    }
    const issue = diagnostic(
      "QA_NETWORK",
      "Blocked unexpected browser request",
      active?.doc ?? "",
    );
    if (active) active.errors.push(issue);
    else unmappedDiagnostics.push(issue);
    await route.abort();
  });
}

function attachPageListeners(page: Page, pageState: ActivePageState): void {
  page.on("pageerror", (error) =>
    pageState.errors.push(
      diagnostic("QA_SCRIPT", error.message, pageState.doc),
    ),
  );
  page.on("response", (response) => {
    if (response.status() >= 400)
      pageState.errors.push(
        diagnostic(
          "QA_RESOURCE",
          `HTTP ${response.status()}: ${new URL(response.url()).pathname}`,
          pageState.doc,
        ),
      );
  });
}

async function runAssignmentsSequentially(
  page: Page,
  pageState: ActivePageState,
  info: EpubInspection,
  contextOptions: {
    origin: string;
    output: string;
    plan: QaPlan;
    preserveSourceStyles: boolean;
    signal?: AbortSignal;
  },
): Promise<AssignmentOutcome[]> {
  const slots: AssignmentOutcome[] = [];
  let chain = Promise.resolve();
  for (const assignment of contextOptions.plan.assignments) {
    chain = chain
      .then(() => {
        checkAbort(contextOptions.signal);
        return runDocumentAssignment(
          page,
          pageState,
          info,
          assignment,
          contextOptions,
        );
      })
      .then((outcome) => {
        slots.push(outcome);
      });
  }
  await chain;
  return slots;
}

function mergeSlotOutcomes(
  state: QaRunState,
  unmappedDiagnostics: readonly Diagnostic[],
  slots: readonly AssignmentOutcome[],
): void {
  state.diagnostics.push(...unmappedDiagnostics);
  for (const slot of slots) {
    state.diagnostics.push(...slot.diagnostics);
    state.cases.push(...slot.cases);
    state.screenshots.push(...slot.screenshots);
    if (slot.execution) state.execution.push(slot.execution);
    state.axeFailures += slot.axeFailures;
    if (slot.fontSet.length) state.fontSet = slot.fontSet;
  }
}

function recordCleanupFailures(
  cleanup: readonly PromiseSettledResult<unknown>[],
  diagnostics: Diagnostic[],
): void {
  for (const [index, outcome] of cleanup.entries()) {
    if (outcome.status === "rejected") {
      diagnostics.push(
        diagnostic(
          index === 0 ? "QA_BROWSER_CLOSE" : "QA_SERVER_CLOSE",
          String(outcome.reason),
        ),
      );
    }
  }
}

function buildQaReport(
  info: EpubInspection,
  plan: QaPlan,
  state: QaRunState,
  browserVersion: string,
): QaReport {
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
  return {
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
}

/** Internal gate entry: validateInternal(info) must pass before opening a browser. */
export async function runInspectedQa(
  file: string,
  info: EpubInspection,
  options: QaOptions & {
    reports?: string;
    signal?: AbortSignal;
    browser?: Browser;
    sharedBrowser?: SharedBrowserHandle;
  } = {},
): Promise<QaReport> {
  checkAbort(options.signal);
  const plan = planQa(inspectedQaDocuments(info), options);
  const output =
    options.reports ?? path.join(`${path.resolve(file)}.reports`, "qa");
  await fs.rm(path.join(output, "screenshots"), {
    recursive: true,
    force: true,
  });
  const ownedBrowser = !options.browser && !options.sharedBrowser;
  const browser = await acquireQaBrowser(options);
  let server: Awaited<ReturnType<typeof serveEpub>> | undefined;
  let activeContext: Awaited<ReturnType<Browser["newContext"]>> | undefined;
  let browserClosing: Promise<void> | undefined;
  const closeBrowser = () => {
    if (!ownedBrowser) return Promise.resolve();
    browserClosing ??= browser.close();
    return browserClosing;
  };
  const onAbort = () => {
    if (ownedBrowser) void closeBrowser().catch(() => {});
    else void activeContext?.close().catch(() => {});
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
    // Reuse one BrowserContext with up to 2 Pages so multi-chapter QA runs concurrently while preserving deterministic report order.
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      serviceWorkers: "block",
      javaScriptEnabled: true,
    });
    activeContext = context;
    const pageStates = new Map<Page, ActivePageState>();
    const unmappedDiagnostics: Diagnostic[] = [];
    try {
      await installContextRouteGuard(
        context,
        origin,
        pageStates,
        unmappedDiagnostics,
      );
      let slots: AssignmentOutcome[] = [];
      if (plan.assignments.length > 0) {
        // Keep one Page per BrowserContext to avoid renderer-process contention and /dev/shm pressure under parallel workers.
        const page = await context.newPage();
        const pageState: ActivePageState = { doc: "", errors: [] };
        pageStates.set(page, pageState);
        attachPageListeners(page, pageState);
        slots = await runAssignmentsSequentially(page, pageState, info, {
          origin,
          output,
          plan,
          preserveSourceStyles: Boolean(options.preserveSourceStyles),
          signal: options.signal,
        });
      }
      mergeSlotOutcomes(state, unmappedDiagnostics, slots);
    } finally {
      activeContext = undefined;
      await context.close().catch((error: unknown) => {
        state.diagnostics.push(
          diagnostic("QA_CONTEXT_CLOSE", String(error), ""),
        );
      });
    }
  } catch (error) {
    checkAbort(options.signal);
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    const cleanup = await Promise.allSettled([closeBrowser(), server?.close()]);
    recordCleanupFailures(cleanup, state.diagnostics);
  }
  checkAbort(options.signal);
  const report = buildQaReport(info, plan, state, browserVersion);
  await json(path.join(output, "report.json"), report);
  return report;
}
