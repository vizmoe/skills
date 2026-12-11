import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { digestFile } from "./tag-vocabulary.ts";
import { DELIVERY_RULES } from "./rules.ts";
import { check, lstatIfExists, writeExclusiveJson } from "./audit-shared.ts";
import { snapshotSidecars } from "./audit-sidecars.ts";

export { mergeDeliveryReports } from "./audit-merge.ts";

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
