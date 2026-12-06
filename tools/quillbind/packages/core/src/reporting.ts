import path from "node:path";
import { randomUUID } from "node:crypto";
import { atomicWrite } from "./files.js";
import { json } from "./json.js";
import type { Artifact, CompatibilityReport } from "./model.js";

type CheckStatus = "not-run" | "running" | "pass" | "fail";
type RunStatus = "running" | "pass" | "fail";
interface Check {
  status: CheckStatus;
  distribution?: CompatibilityReport["distribution"];
  cases?: number;
  coverage?: {
    strategy: string;
    documents: number;
    fullMatrixDocuments: number;
  };
  code?: string;
  message?: string;
}
const steps = {
  build: [
    "metadata",
    "preflight",
    "environment",
    "packaging",
    "conformance",
    "accessibility",
    "browser",
    "apple-books",
    "kindle",
    "reproducibility",
  ],
  repair: [
    "environment",
    "content-integrity",
    "conformance",
    "accessibility",
    "browser",
    "apple-books",
    "kindle",
    "reproducibility",
  ],
  enrich: [
    "environment",
    "metadata",
    "conformance",
    "accessibility",
    "browser",
    "apple-books",
    "kindle",
    "reproducibility",
  ],
  convert: [
    "environment",
    "conversion",
    "conformance",
    "accessibility",
    "browser",
    "apple-books",
    "kindle",
    "reproducibility",
  ],
};

const cleanCell = (value: string) =>
  value.replaceAll(/[\r\n]+/g, " ").replaceAll("|", String.raw`\|`);

const codeSpan = (value: string) => `\`${value.replace(/[\r\n`]+/g, " ")}\``;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes;
  let unitIndex = -1;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  let decimals = 2;
  if (value >= 100) decimals = 0;
  else if (value >= 10) decimals = 1;
  return `${value.toFixed(decimals)} ${units[unitIndex]} (${bytes.toLocaleString("en-US")} B)`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const mins = Math.floor(ms / 60_000);
  const secs = ((ms % 60_000) / 1000).toFixed(0);
  return `${mins}m ${secs}s`;
}

function formatStatusBadge(status: RunStatus): string {
  if (status === "pass") return "✅ PASS";
  if (status === "fail") return "❌ FAIL";
  return "⏳ RUNNING";
}

function formatCheckBadge(check: Check): string {
  if (check.status === "pass") {
    return check.distribution === "warning" ? "⚠️ Warning" : "✅ Pass";
  }
  if (check.status === "fail") return "❌ Fail";
  if (check.status === "running") return "⏳ Running";
  return "⏭️ Not run";
}

function formatToolFailureMessage(item: Record<string, unknown>): string {
  const detail =
    typeof item.detail === "string"
      ? item.detail
      : "Required tool is unavailable or has the wrong version";
  const versionSuffix =
    typeof item.version === "string" ? ` (found: ${item.version})` : "";
  return `${String(item.tool)}: ${detail}${versionSuffix}`;
}

function resolveDiagnosticCode(
  item: Record<string, unknown>,
  isBlocker: boolean,
): string {
  if (typeof item.code === "string") return item.code;
  if (typeof item.ID === "string") return item.ID;
  return isBlocker ? "RELEASE_BLOCKED" : "WARNING";
}

function nextActionsForStatus(
  status: RunStatus,
  failure?: { code: string; message: string },
  warningCount = 0,
): string[] {
  if (status === "fail") {
    return [
      failure?.code === "ENVIRONMENT_ERROR"
        ? "Restore the pinned toolchain (`pnpm tools:install`), then rerun the operation."
        : "Resolve the reported blocker(s) and rerun; unexecuted checks have not passed.",
    ];
  }
  if (status === "pass")
    return warningCount > 0
      ? ["Review the warnings and platform distribution notes before delivery."]
      : ["All EPUB 3.4 conformance and QA gates passed; ready for delivery."];
  return ["Wait for this run to finish before using the artifact."];
}

function formatCheckDetail(check: Check): string {
  if (check.distribution) return check.distribution;
  if (check.message) return check.message;
  if (check.cases === undefined) return "—";
  const coverageDetail = check.coverage
    ? ` (${check.coverage.strategy}: ${check.coverage.fullMatrixDocuments}/${check.coverage.documents} docs)`
    : "";
  return `${check.cases} cases${coverageDetail}`;
}

function formatCheckRow(id: string, check: Check): string {
  return `| \`${id}\` | ${formatCheckBadge(check)} | ${cleanCell(formatCheckDetail(check))} |`;
}

function formatDiagnosticLine(issue: {
  code: string;
  message: string;
  source?: string;
}): string {
  const sourceSuffix = issue.source ? ` — ${codeSpan(issue.source)}` : "";
  return `- **${cleanCell(issue.code)}**: ${cleanCell(issue.message)}${sourceSuffix}`;
}

function formatBlockerLines(
  blockers: readonly { code: string; message: string; source?: string }[],
  failure?: { code: string; message: string },
): string[] {
  if (blockers.length) return blockers.map(formatDiagnosticLine);
  if (failure) return [formatDiagnosticLine(failure)];
  return ["None."];
}

export class ReleaseReporter {
  readonly runId = randomUUID();
  readonly startedAt = new Date().toISOString();
  private readonly startedMs = Date.now();
  readonly checks: Record<string, Check>;
  readonly warnings: { code: string; message: string; source?: string }[] = [];
  readonly blockers: { code: string; message: string; source?: string }[] = [];
  readonly paths: {
    directory: string;
    summaryJson: string;
    summaryMarkdown: string;
  };
  private status: RunStatus = "running";
  private artifact?: Artifact;
  private failure?: { code: string; message: string };
  private finishedAt?: string;

  constructor(
    directory: string,
    readonly operation: "build" | "repair" | "convert" | "enrich",
    readonly source: string,
    options: { conversion?: boolean } = {},
  ) {
    this.paths = {
      directory: path.resolve(directory),
      summaryJson: path.resolve(directory, "summary.json"),
      summaryMarkdown: path.resolve(directory, "summary.md"),
    };
    const selected = [...steps[operation]];
    if (operation === "build" && options.conversion)
      selected.splice(selected.indexOf("packaging") + 1, 0, "conversion");
    this.checks = Object.fromEntries(
      selected.map((id) => [id, { status: "not-run" as const }]),
    );
  }
  private recordDiagnosticItem(item: Record<string, unknown>) {
    // EPUBCheck uses uppercase WARNING; project policy blocks those releases.
    // Lowercase warning is an advisory diagnostic from our own/platform checks.
    const isBlocker =
      ["error", "ERROR", "FATAL", "WARNING"].includes(String(item.severity)) ||
      ["review-required", "unsupported"].includes(String(item.classification));
    if (
      (item.severity !== "warning" && !isBlocker) ||
      typeof item.message !== "string"
    )
      return;
    const entry = {
      code: resolveDiagnosticCode(item, isBlocker),
      message: item.message,
      ...(typeof item.source === "string" ? { source: item.source } : {}),
    };
    const destination = isBlocker ? this.blockers : this.warnings;
    if (
      !destination.some(
        (existing) => JSON.stringify(existing) === JSON.stringify(entry),
      )
    )
      destination.push(entry);
  }
  private collectDiagnostics(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item) => this.collectDiagnostics(item));
      return;
    }
    const item = value as Record<string, unknown>;
    if (item.status === "fail" && typeof item.tool === "string")
      this.collectDiagnostics({
        severity: "error",
        code: "ENVIRONMENT_TOOL",
        message: formatToolFailureMessage(item),
      });
    this.recordDiagnosticItem(item);
    for (const key of [
      "diagnostics",
      "messages",
      "internal",
      "epubcheck",
      "checks",
    ])
      this.collectDiagnostics(item[key]);
  }
  async check<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const check = this.checks[id];
    if (!check) throw new Error(`Unknown release check: ${id}`);
    check.status = "running";
    try {
      const value = await operation();
      const result = value as
        | {
            status?: string;
            distribution?: CompatibilityReport["distribution"];
            cases?: unknown[];
            coverage?: {
              strategy: string;
              documents: number;
              fullMatrixDocuments: number;
            };
          }
        | undefined;
      check.status = result?.status === "fail" ? "fail" : "pass";
      if (result?.distribution) check.distribution = result.distribution;
      if (Array.isArray(result?.cases)) check.cases = result.cases.length;
      if (result?.coverage) {
        const { strategy, documents, fullMatrixDocuments } = result.coverage;
        check.coverage = { strategy, documents, fullMatrixDocuments };
      }
      this.collectDiagnostics(value);
      return value;
    } catch (error) {
      const e = error as Error & { code?: string };
      Object.assign(check, {
        status: "fail",
        code: e.code ?? "CHECK_FAILED",
        message: e.message,
      });
      throw error;
    }
  }
  async finish(artifact?: Artifact, error?: unknown) {
    this.finishedAt = new Date().toISOString();
    if (error) {
      const e = error as Error & {
        code?: string;
        reports?: ReleaseReporter["paths"];
        details?: unknown;
      };
      this.status = "fail";
      this.failure = { code: e.code ?? "RELEASE_FAILED", message: e.message };
      e.reports = this.paths;
      this.collectDiagnostics(e.details);
    } else {
      if (
        !artifact ||
        Object.values(this.checks).some((check) => check.status !== "pass")
      )
        throw new Error("Cannot report a release before every check passes");
      this.status = "pass";
      this.artifact = artifact;
    }
    await this.save();
  }
  async save() {
    const durationMs = Date.now() - this.startedMs;
    const nextActions = nextActionsForStatus(
      this.status,
      this.failure,
      this.warnings.length,
    );
    const report = {
      schemaVersion: 1,
      targetStandard: "EPUB 3.4",
      runId: this.runId,
      startedAt: this.startedAt,
      ...(this.finishedAt ? { finishedAt: this.finishedAt } : {}),
      durationMs,
      operation: this.operation,
      status: this.status,
      source: this.source,
      ...(this.artifact ? { artifact: this.artifact } : {}),
      checks: this.checks,
      warnings: this.warnings,
      blockers: this.blockers,
      ...(this.failure ? { failure: this.failure } : {}),
      nextActions,
      scope: {
        nativeReaderTesting: "not-run",
        vendorIngestion: "not-run",
        accessibilityCertification: "not-claimed",
      },
      reports: this.paths,
    };
    await json(this.paths.summaryJson, report);
    const evidenceLinks = [
      ["conformance", "EPUBCheck", "epubcheck.json"],
      ["accessibility", "Ace", "ace/report.html"],
      ["browser", "Browser QA", "qa/report.json"],
    ]
      .filter(([id]) => this.checks[id]?.status === "pass")
      .map(([, title, file]) => `[${title}](${file})`);
    const blockerLines = formatBlockerLines(this.blockers, this.failure);
    const overviewRows = [
      `| Status | ${formatStatusBadge(this.status)} |`,
      `| Operation | \`${this.operation}\` |`,
      `| Standard | EPUB 3.4 |`,
      `| Source | ${codeSpan(this.source)} |`,
      ...(this.artifact
        ? [
            `| Artifact | ${codeSpan(this.artifact.path)} |`,
            `| Size | ${formatBytes(this.artifact.size)} |`,
            `| SHA-256 | \`${this.artifact.sha256}\` |`,
          ]
        : [
            `| Artifact | _None released by this run (any existing file may belong to an earlier run)_ |`,
          ]),
      `| Duration | ${formatDuration(durationMs)} |`,
      `| Run | \`${this.runId}\` · ${this.startedAt} |`,
    ];
    const opLabel =
      this.operation.charAt(0).toUpperCase() + this.operation.slice(1);
    const lines = [
      `# ${formatStatusBadge(this.status)} · Quillbind ${opLabel}`,
      "",
      "## Overview",
      "",
      "| Field | Value |",
      "| --- | --- |",
      ...overviewRows,
      "",
      "## Checks",
      "",
      "| Check | Result | Detail |",
      "| --- | --- | --- |",
      ...Object.entries(this.checks).map(([id, check]) =>
        formatCheckRow(id, check),
      ),
      "",
      ...(this.status === "fail" || this.blockers.length
        ? ["## Blockers", "", ...blockerLines, ""]
        : []),
      `## Warnings (${this.warnings.length})`,
      "",
      ...(this.warnings.length
        ? this.warnings.map(formatDiagnosticLine)
        : ["None."]),
      "",
      "## Next Steps",
      "",
      ...(this.failure && !this.blockers.length
        ? [formatDiagnosticLine(this.failure)]
        : []),
      ...nextActions.map((action) => `- ${action}`),
      "",
      "---",
      "",
      "> **Scope:** Conformance, automated accessibility, browser QA, platform guideline lint, and distribution policy are reported separately. Native Apple Books/Kindle testing and store ingestion were not run; automated checks are not certification.",
      `> **Artifacts:** ${["[summary.json](summary.json)", "[build.json](build.json)", ...evidenceLinks].join(" · ")}`,
      "",
    ];
    await atomicWrite(this.paths.summaryMarkdown, lines.join("\n"));
    return report;
  }
}
