import fs from "node:fs/promises";
import path from "node:path";
import { digest, object, readInput } from "./tag-vocabulary.ts";
import {
  readNamingRules,
  type NamingRules,
  type ProtectedSidecarRule,
} from "./skill-rules.ts";
import {
  check,
  formatUnknownValue,
  lstatIfExists,
  type AuditIssue,
} from "./audit-shared.ts";

export interface SidecarState {
  exists: boolean;
  type?: "file" | "symlink" | "other";
  size?: number;
  mtimeMs?: number;
  sha256?: string;
}

export interface SidecarSnapshotEntry {
  path: string;
  filename: string;
  inspection: string;
  state: SidecarState;
}

function sidecarType(
  stat: NonNullable<Awaited<ReturnType<typeof lstatIfExists>>>,
): "file" | "symlink" | "other" {
  if (stat.isFile()) return "file";
  if (stat.isSymbolicLink()) return "symlink";
  return "other";
}

function hasControlChar(value: string): boolean {
  return [...value].some((ch) => {
    const code = ch.codePointAt(0);
    return code !== undefined && code <= 0x1f;
  });
}

function isIllegalFilenameStem(stem: string): boolean {
  return (
    !stem ||
    /[/\\:*?"<>|]/u.test(stem) ||
    hasControlChar(stem) ||
    stem.endsWith(".")
  );
}

async function inspectSidecar(
  filePath: string,
  mode: string,
): Promise<SidecarState> {
  const stat = await lstatIfExists(filePath);
  if (!stat) return { exists: false };
  // Never open a Calibre SQLite database file; stat-only inspection avoids touching SQLite locks/bytes.
  if (mode === "stat-only" || !stat.isFile()) {
    return {
      exists: true,
      type: sidecarType(stat),
      size: stat.size,
      mtimeMs: Math.trunc(stat.mtimeMs),
    };
  }
  const bytes = await fs.readFile(filePath);
  return {
    exists: true,
    type: "file",
    size: stat.size,
    mtimeMs: Math.trunc(stat.mtimeMs),
    sha256: digest(bytes),
  };
}

async function resolveTargetAncestors(target: string): Promise<string[]> {
  const resolved = path.resolve(target);
  const stat = await lstatIfExists(resolved);
  const baseDir = stat?.isDirectory() ? resolved : path.dirname(resolved);
  const realBase = await fs.realpath(baseDir).catch(() => baseDir);
  const parent = path.dirname(realBase);
  const grandParent = path.dirname(parent);
  return [realBase, parent, grandParent];
}

async function collectDirectories(targets: string[]): Promise<string[]> {
  for (const target of targets) {
    check(typeof target === "string" && target.trim(), "Invalid target path");
  }
  const groups = await Promise.all(targets.map(resolveTargetAncestors));
  const dirs = new Set(groups.flat());
  return [...dirs].sort((a, b) => a.localeCompare(b, "en"));
}

export async function snapshotSidecars(
  targets: string[],
  protectedSidecars: ProtectedSidecarRule[],
): Promise<SidecarSnapshotEntry[]> {
  const directories = await collectDirectories(targets);
  const tasks = directories.flatMap((dir) =>
    protectedSidecars.map((item) => ({
      candidate: path.join(dir, item.filename),
      item,
    })),
  );
  return Promise.all(
    tasks.map(async ({ candidate, item }) => ({
      path: candidate,
      filename: item.filename,
      inspection: item.inspection,
      state: await inspectSidecar(candidate, item.inspection),
    })),
  );
}

interface ParsedSidecarEntry {
  path: string;
  inspection: string;
  state: unknown;
}

function parseSnapshotEntry(entry: unknown): ParsedSidecarEntry {
  check(
    object(entry) &&
      typeof entry.path === "string" &&
      typeof entry.inspection === "string",
    "Invalid Calibre snapshot entry",
  );
  return {
    path: entry.path,
    inspection: entry.inspection,
    state: entry.state,
  };
}

export async function auditCalibreSidecars(
  beforePath: string,
): Promise<AuditIssue[]> {
  const beforeInput = await readInput(beforePath);
  const beforeValue = beforeInput.value;
  const beforeEntries = object(beforeValue) ? beforeValue.entries : undefined;
  check(Array.isArray(beforeEntries), "Invalid Calibre snapshot file");
  const parsedEntries = beforeEntries.map(parseSnapshotEntry);
  const currentStates = await Promise.all(
    parsedEntries.map((entry) => inspectSidecar(entry.path, entry.inspection)),
  );
  const issues: AuditIssue[] = [];
  for (const [index, entry] of parsedEntries.entries()) {
    const current = currentStates[index];
    if (JSON.stringify(current) !== JSON.stringify(entry.state)) {
      issues.push({
        code: "CALIBRE_SIDECAR_MODIFIED",
        path: entry.path,
        before: entry.state,
        after: current,
      });
    }
  }
  return issues;
}

interface ParsedNamingBook {
  id: string;
  kind: unknown;
  basis: unknown;
  source: { path: string; sha256: string } | null;
  filenameStem: string;
}

interface NamingBookDestinationCheck {
  destPath: string;
  destKey: string;
  destExists: boolean;
}

interface NamingBookDiskCheck {
  book: ParsedNamingBook;
  issues: AuditIssue[];
  destination: NamingBookDestinationCheck | null;
}

function parseNamingPlanBook(rawBook: unknown): ParsedNamingBook {
  check(
    object(rawBook) && typeof rawBook.id === "string",
    "Invalid book entry",
  );
  if (rawBook.source === null) {
    return {
      id: rawBook.id,
      kind: rawBook.kind,
      basis: rawBook.basis,
      source: null,
      filenameStem: "",
    };
  }
  check(
    object(rawBook.source) &&
      typeof rawBook.source.path === "string" &&
      typeof rawBook.source.sha256 === "string",
    `Invalid declared source for ${rawBook.id}`,
  );
  return {
    id: rawBook.id,
    kind: rawBook.kind,
    basis: rawBook.basis,
    source: { path: rawBook.source.path, sha256: rawBook.source.sha256 },
    filenameStem:
      typeof rawBook.filenameStem === "string" ? rawBook.filenameStem : "",
  };
}

function validateNamingBookRules(
  book: ParsedNamingBook,
  namingRules: NamingRules,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
  if (
    book.kind !== undefined &&
    (typeof book.kind !== "string" || !namingRules.kinds.includes(book.kind))
  ) {
    issues.push({
      code: "UNKNOWN_NAMING_KIND",
      id: book.id,
      detail: `Unsupported book kind: ${formatUnknownValue(book.kind)}`,
    });
  }
  if (
    typeof book.basis !== "string" ||
    !namingRules.bases.includes(book.basis)
  ) {
    issues.push({
      code: "UNKNOWN_NAMING_BASIS",
      id: book.id,
      detail: `Unsupported numbering basis: ${formatUnknownValue(book.basis)}`,
    });
  }
  return issues;
}

async function inspectNamingBookDisk(
  book: ParsedNamingBook,
  targetDir?: string,
): Promise<NamingBookDiskCheck> {
  if (book.source === null) {
    return { book, issues: [], destination: null };
  }
  const sourceResolved = path.resolve(book.source.path);
  const stat = await lstatIfExists(sourceResolved);
  if (!stat?.isFile()) {
    return {
      book,
      issues: [{ code: "SOURCE_MISSING", id: book.id, path: sourceResolved }],
      destination: null,
    };
  }
  const issues: AuditIssue[] = [];
  const actualSha = digest(await fs.readFile(sourceResolved));
  if (actualSha !== book.source.sha256) {
    issues.push({
      code: "SOURCE_HASH_MISMATCH",
      id: book.id,
      path: sourceResolved,
      expected: book.source.sha256,
      actual: actualSha,
    });
  }
  if (isIllegalFilenameStem(book.filenameStem)) {
    issues.push({
      code: "ILLEGAL_FILENAME_STEM",
      id: book.id,
      filenameStem: book.filenameStem,
    });
    return { book, issues, destination: null };
  }
  const ext = path.extname(sourceResolved);
  const destDir = targetDir
    ? path.resolve(targetDir)
    : path.dirname(sourceResolved);
  const destPath = path.join(destDir, `${book.filenameStem}${ext}`);
  const destKey = destPath.normalize("NFC").toLowerCase();
  const destStat = await lstatIfExists(destPath);
  const destExists =
    Boolean(destStat) &&
    destKey !== sourceResolved.normalize("NFC").toLowerCase();
  return {
    book,
    issues,
    destination: { destPath, destKey, destExists },
  };
}

export async function verifyNamingPlan(planPath: string, targetDir?: string) {
  const namingRules = await readNamingRules();
  const planInput = await readInput(planPath);
  const plan = planInput.value;
  check(
    object(plan) &&
      plan.schemaVersion === 1 &&
      (plan.operation === "series-naming-plan" ||
        plan.operation === "light-novel-naming-plan") &&
      Array.isArray(plan.books),
    "Expected a schemaVersion 1 series-naming-plan JSON file",
  );
  const books = plan.books.map(parseNamingPlanBook);
  const diskResults = await Promise.all(
    books.map((book) => inspectNamingBookDisk(book, targetDir)),
  );
  const issues: AuditIssue[] = [];
  const plannedDestinations = new Map<string, string>();
  for (const result of diskResults) {
    issues.push(
      ...validateNamingBookRules(result.book, namingRules),
      ...result.issues,
    );
    if (!result.destination) continue;
    const { destPath, destKey, destExists } = result.destination;
    if (plannedDestinations.has(destKey)) {
      issues.push({
        code: "DESTINATION_BATCH_COLLISION",
        id: result.book.id,
        conflictsWith: plannedDestinations.get(destKey),
        destination: destPath,
      });
    } else {
      plannedDestinations.set(destKey, result.book.id);
    }
    if (destExists) {
      issues.push({
        code: "DESTINATION_EXISTS",
        id: result.book.id,
        destination: destPath,
      });
    }
  }
  return {
    schemaVersion: 1,
    operation: "naming-plan-verification",
    ok: issues.length === 0,
    plan: planInput.source,
    sourceVerification: "verified-on-disk",
    issues,
  };
}
