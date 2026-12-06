import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { digestFile, object, readInput } from "./tag-vocabulary.ts";
import { DELIVERY_RULES, ORGANIZATION_RULES } from "./rules.ts";
import {
  check,
  lstatIfExists,
  writeExclusiveJson,
  type AuditIssue,
} from "./audit-shared.ts";
import { snapshotSidecars } from "./audit-sidecars.ts";

const SUPPORTED_BOOK_EXTS = new Set([
  ".epub",
  ".mobi",
  ".azw3",
  ".pdf",
  ".cbz",
]);
const PROTECTED_SIDECAR_NAMES = new Set(
  DELIVERY_RULES.protectedSidecars.map((item) => item.filename.toLowerCase()),
);

const DEFAULT_PER_BOOK_MEMORY_MIB = 768;
const DEFAULT_MAX_BOOK_WORKERS = 4;

export interface ResourceBudget {
  perWorkerMemoryMiB: number;
  cpuCount: number;
  usableMemoryMiB: number;
  maxWorkers: number;
}

export function computeRecommendedConcurrency(
  bookCount: number,
  options: {
    maxWorkers?: number;
    cpuCount?: number;
    usableMemoryBytes?: number;
  } = {},
): { recommendedConcurrency: number; resourceBudget: ResourceBudget } {
  if (options.maxWorkers !== undefined) {
    check(
      Number.isInteger(options.maxWorkers) && options.maxWorkers >= 1,
      "Expected --max-workers to be a positive integer",
    );
  }
  const maxWorkers = options.maxWorkers ?? DEFAULT_MAX_BOOK_WORKERS;
  const cpuCount = Math.max(
    1,
    Math.floor(options.cpuCount ?? os.availableParallelism()),
  );
  // macOS os.freemem() excludes reclaimable page cache; floor default usable RAM at 50% of total RAM.
  const usableMemoryBytes =
    options.usableMemoryBytes !== undefined
      ? Math.max(0, options.usableMemoryBytes)
      : Math.max(os.freemem(), Math.floor(os.totalmem() * 0.5));
  const usableMemoryMiB = Math.floor(usableMemoryBytes / (1024 * 1024));
  const byCpu = Math.max(1, Math.floor(cpuCount / 2));
  const byMemory = Math.max(
    1,
    Math.floor(usableMemoryMiB / DEFAULT_PER_BOOK_MEMORY_MIB),
  );
  const recommendedConcurrency =
    bookCount <= 0
      ? 0
      : Math.max(1, Math.min(bookCount, maxWorkers, byCpu, byMemory));
  return {
    recommendedConcurrency,
    resourceBudget: {
      perWorkerMemoryMiB: DEFAULT_PER_BOOK_MEMORY_MIB,
      cpuCount,
      usableMemoryMiB,
      maxWorkers,
    },
  };
}

export interface BookPartitionUnit {
  unitId: string;
  relativePath: string;
  format: string;
  source: {
    path: string;
    sha256: string;
  };
  workDir: string;
  reportsDir: string;
  lockPath: string;
  workerReportPath: string;
}

export interface BookPartitionPlan {
  schemaVersion: 1;
  operation: "book-partition";
  granularity: "book";
  runId: string;
  inputDir: string;
  workDir: string;
  sidecarSnapshot: { path: string; sha256: string } | null;
  bookCount: number;
  recommendedConcurrency: number;
  resourceBudget: ResourceBudget;
  units: BookPartitionUnit[];
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isSkippableEntry(name: string): boolean {
  if (name.startsWith(".")) return true;
  if (name.endsWith(".reports")) return true;
  if (/\.candidate\.[a-z0-9]+$/iu.test(name)) return true;
  if (PROTECTED_SIDECAR_NAMES.has(name.toLowerCase())) return true;
  return false;
}

function isInsideWorkDir(fullPath: string, workDirResolved: string): boolean {
  return (
    fullPath === workDirResolved ||
    fullPath.startsWith(workDirResolved + path.sep)
  );
}

function isSupportedBookFile(entry: {
  isFile(): boolean;
  name: string;
}): boolean {
  return (
    entry.isFile() &&
    SUPPORTED_BOOK_EXTS.has(path.extname(entry.name).toLowerCase())
  );
}

async function visitBookDirectory(
  dir: string,
  rootDir: string,
  workDirResolved: string,
): Promise<{ file: string; relativePath: string }[]> {
  const entries = (await fs.readdir(dir, { withFileTypes: true })).sort(
    (a, b) => compareCodeUnits(a.name, b.name),
  );
  const files: { file: string; relativePath: string }[] = [];
  const subdirs: string[] = [];
  for (const entry of entries) {
    if (isSkippableEntry(entry.name) || entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);
    if (isInsideWorkDir(fullPath, workDirResolved)) continue;
    if (entry.isDirectory()) {
      subdirs.push(fullPath);
    } else if (isSupportedBookFile(entry)) {
      files.push({
        file: fullPath,
        relativePath: path
          .relative(rootDir, fullPath)
          .split(path.sep)
          .join("/"),
      });
    }
  }
  const nested = await Promise.all(
    subdirs.map((subdir) =>
      visitBookDirectory(subdir, rootDir, workDirResolved),
    ),
  );
  return [...files, ...nested.flat()];
}

async function collectBooks(
  rootDir: string,
  workDirResolved: string,
): Promise<{ file: string; relativePath: string }[]> {
  const discovered = await visitBookDirectory(
    rootDir,
    rootDir,
    workDirResolved,
  );
  discovered.sort((a, b) => compareCodeUnits(a.relativePath, b.relativePath));
  return discovered;
}

async function hashBooksWithConcurrency(
  books: { file: string }[],
  concurrency: number,
): Promise<string[]> {
  const hashes: string[] = new Array(books.length);
  let nextIdx = 0;
  async function runNext(): Promise<void> {
    if (nextIdx >= books.length) return;
    const idx = nextIdx++;
    hashes[idx] = await digestFile(books[idx]!.file);
    return runNext();
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, books.length) }, () =>
      runNext(),
    ),
  );
  return hashes;
}

export async function partitionBooks(options: {
  inputDir: string;
  workDir: string;
  runId?: string;
  snapshotPath?: string;
  maxWorkers?: number;
  compact?: boolean;
}): Promise<BookPartitionPlan> {
  const inputResolved = path.resolve(options.inputDir);
  const inputStat = await lstatIfExists(inputResolved);
  check(
    inputStat?.isDirectory(),
    `Expected an existing inbox directory: ${inputResolved}`,
  );
  const realInputDir = await fs.realpath(inputResolved);
  const workDirResolved = path.resolve(options.workDir);
  check(
    workDirResolved !== realInputDir &&
      !realInputDir.startsWith(workDirResolved + path.sep),
    "Choose a --work-dir outside the input directory ancestor chain",
  );
  const runId = (options.runId?.trim() || randomUUID().slice(0, 12)).replace(
    /[^A-Za-z0-9._-]+/gu,
    "-",
  );
  check(runId.length > 0 && !runId.includes(".."), "Invalid --run-id");

  const books = await collectBooks(realInputDir, workDirResolved);
  check(books.length > 0, `No supported ebook files found in ${realInputDir}`);

  const hashes = await hashBooksWithConcurrency(books, 4);

  let sidecarSnapshot: { path: string; sha256: string } | null = null;
  if (options.snapshotPath) {
    const entries = await snapshotSidecars(
      [realInputDir, ...books.map((item) => item.file)],
      DELIVERY_RULES.protectedSidecars,
    );
    const snapshotResolved = path.resolve(options.snapshotPath);
    await writeExclusiveJson(
      snapshotResolved,
      {
        schemaVersion: 1,
        operation: "calibre-sidecar-snapshot",
        entries,
      },
      { compact: options.compact, suppressStdout: true },
    );
    sidecarSnapshot = {
      path: snapshotResolved,
      sha256: await digestFile(snapshotResolved),
    };
  }

  const runRoot = path.join(workDirResolved, runId);
  const padWidth = Math.max(3, String(books.length).length);
  const units: BookPartitionUnit[] = books.map((book, index) => {
    const unitId = `book-${String(index + 1).padStart(padWidth, "0")}`;
    const unitWorkDir = path.join(runRoot, unitId);
    return {
      unitId,
      relativePath: book.relativePath,
      format: path.extname(book.file).toLowerCase().slice(1),
      source: {
        path: book.file,
        sha256: hashes[index]!,
      },
      workDir: unitWorkDir,
      reportsDir: path.join(unitWorkDir, "reports"),
      lockPath: path.join(unitWorkDir, "conversion.lock.json"),
      workerReportPath: path.join(unitWorkDir, "delivery-report.json"),
    };
  });

  const { recommendedConcurrency, resourceBudget } =
    computeRecommendedConcurrency(units.length, {
      maxWorkers: options.maxWorkers,
    });

  return {
    schemaVersion: 1,
    operation: "book-partition",
    granularity: "book",
    runId,
    inputDir: realInputDir,
    workDir: runRoot,
    sidecarSnapshot,
    bookCount: units.length,
    recommendedConcurrency,
    resourceBudget,
    units,
  };
}

function normalizePathKey(filePath: string): string {
  return path.resolve(filePath).normalize("NFC").toLowerCase();
}

function collectItemOutputPaths(item: Record<string, unknown>): string[] {
  const outputs: string[] = [];
  if (object(item.final) && typeof item.final.path === "string") {
    outputs.push(item.final.path);
  }
  if (Array.isArray(item.finalOutputs)) {
    for (const entry of item.finalOutputs) {
      if (object(entry) && typeof entry.path === "string") {
        outputs.push(entry.path);
      }
    }
  }
  return outputs;
}

const ACTION_ORDER = new Map<string, number>([
  ...ORGANIZATION_RULES.actions.map((entry): [string, number] => [
    entry.action,
    entry.order,
  ]),
  ...Object.keys(ORGANIZATION_RULES.optInActions).map(
    (action, index): [string, number] => [
      action,
      ORGANIZATION_RULES.actions.length + index + 1,
    ],
  ),
]);

function sortActions(actions: Iterable<string>): string[] {
  return [...new Set(actions)].sort((left, right) => {
    const lo = ACTION_ORDER.get(left) ?? Number.MAX_SAFE_INTEGER;
    const ro = ACTION_ORDER.get(right) ?? Number.MAX_SAFE_INTEGER;
    if (lo !== ro) return lo - ro;
    return compareCodeUnits(left, right);
  });
}

function combineStatuses(statuses: string[]): string {
  if (statuses.includes("blocked")) return "blocked";
  if (statuses.includes("partial")) return "partial";
  return "completed";
}

function itemSortKey(item: Record<string, unknown>): string {
  const sourcePath =
    object(item.source) && typeof item.source.path === "string"
      ? path.resolve(item.source.path)
      : "";
  const id = typeof item.id === "string" ? item.id : "";
  return `${sourcePath}\0${id}`;
}

interface MergeAccumulator {
  issues: AuditIssue[];
  workflows: Set<string>;
  statuses: string[];
  actionsExecuted: Set<string>;
  explicitlyRequestedActions: Set<string>;
  items: Record<string, unknown>[];
  seenSources: Map<string, string>;
  seenOutputs: Map<string, string>;
}

function addStringsToSet(raw: unknown, target: Set<string>): void {
  if (!Array.isArray(raw)) return;
  for (const entry of raw) {
    if (typeof entry === "string") target.add(entry);
  }
}

function recordUniquePath(
  map: Map<string, string>,
  rawPath: string,
  sourceFile: string,
  collisionCode: string,
  issues: AuditIssue[],
): void {
  const pathKey = normalizePathKey(rawPath);
  const prevReport = map.get(pathKey);
  if (prevReport !== undefined) {
    issues.push({
      code: collisionCode,
      path: rawPath,
      report: sourceFile,
      conflictsWith: prevReport,
    });
    return;
  }
  map.set(pathKey, sourceFile);
}

function mergeWorkerItem(
  rawItem: unknown,
  idx: number,
  sourceFile: string,
  acc: MergeAccumulator,
): void {
  if (
    !object(rawItem) ||
    !object(rawItem.source) ||
    typeof rawItem.source.path !== "string"
  ) {
    acc.issues.push({
      code: "INVALID_ITEM",
      report: sourceFile,
      item: `item[${idx}]`,
    });
    return;
  }
  recordUniquePath(
    acc.seenSources,
    rawItem.source.path,
    sourceFile,
    "DUPLICATE_SOURCE_ITEM",
    acc.issues,
  );
  for (const outPath of collectItemOutputPaths(rawItem)) {
    recordUniquePath(
      acc.seenOutputs,
      outPath,
      sourceFile,
      "FINAL_OUTPUT_COLLISION",
      acc.issues,
    );
  }
  acc.items.push(rawItem);
}

function mergeWorkerReportRecord(
  raw: unknown,
  sourceFile: string,
  acc: MergeAccumulator,
): void {
  if (
    !object(raw) ||
    raw.schemaVersion !== 1 ||
    typeof raw.status !== "string" ||
    !Array.isArray(raw.items)
  ) {
    acc.issues.push({
      code: "INVALID_WORKER_REPORT",
      report: sourceFile,
      detail:
        "Expected schemaVersion 1 delivery report with status and items[]",
    });
    return;
  }
  if (Object.hasOwn(DELIVERY_RULES.statuses, raw.status)) {
    acc.statuses.push(raw.status);
  } else {
    acc.issues.push({
      code: "UNKNOWN_DELIVERY_STATUS",
      report: sourceFile,
      status: raw.status,
    });
  }
  if (typeof raw.workflow === "string" && raw.workflow.trim()) {
    acc.workflows.add(raw.workflow);
  }
  addStringsToSet(raw.actionsExecuted, acc.actionsExecuted);
  addStringsToSet(
    raw.explicitlyRequestedActions,
    acc.explicitlyRequestedActions,
  );
  for (const [idx, rawItem] of raw.items.entries()) {
    mergeWorkerItem(rawItem, idx, sourceFile, acc);
  }
}

export async function mergeDeliveryReports(
  inputPaths: string[],
): Promise<
  | { ok: true; report: Record<string, unknown> }
  | { ok: false; issues: AuditIssue[] }
> {
  check(
    inputPaths.length > 0,
    "Supply at least one --input WORKER_REPORT.json to merge",
  );
  const loaded = await Promise.all(
    inputPaths.map((filePath) => readInput(filePath)),
  );
  const acc: MergeAccumulator = {
    issues: [],
    workflows: new Set<string>(),
    statuses: [],
    actionsExecuted: new Set<string>(),
    explicitlyRequestedActions: new Set<string>(),
    items: [],
    seenSources: new Map<string, string>(),
    seenOutputs: new Map<string, string>(),
  };

  for (const record of loaded) {
    mergeWorkerReportRecord(record.value, record.source.path, acc);
  }

  if (acc.workflows.size > 1) {
    acc.issues.push({
      code: "WORKFLOW_MISMATCH",
      workflows: [...acc.workflows].sort(compareCodeUnits),
    });
  }
  if (acc.issues.length > 0) {
    return { ok: false, issues: acc.issues };
  }

  acc.items.sort((a, b) => compareCodeUnits(itemSortKey(a), itemSortKey(b)));
  const merged: Record<string, unknown> = {
    schemaVersion: 1,
    status: combineStatuses(acc.statuses),
    ...(acc.workflows.size === 1 ? { workflow: [...acc.workflows][0] } : {}),
    ...(acc.actionsExecuted.size > 0
      ? { actionsExecuted: sortActions(acc.actionsExecuted) }
      : {}),
    ...(acc.explicitlyRequestedActions.size > 0
      ? {
          explicitlyRequestedActions: [...acc.explicitlyRequestedActions].sort(
            compareCodeUnits,
          ),
        }
      : {}),
    items: acc.items,
  };
  return { ok: true, report: merged };
}
