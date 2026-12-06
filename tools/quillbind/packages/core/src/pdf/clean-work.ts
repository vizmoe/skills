import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fail } from "../errors.js";
import { exists, readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { readJson } from "../json.js";

const BULKY_SCRATCH_DIRS = new Set([
  "pages-view",
  "_qa",
  "qa",
  "previews",
  "tiles",
  "screenshots",
]);

const SHA256_RE = /^[a-f0-9]{64}$/u;
const MD_PAGE_RE = /^page:\s*\d+\s*$/mu;
const MD_SOURCE_SHA_RE = /^sourceSha256:\s*"?([a-f0-9]{64})"?\s*$/mu;
const LEDGER_LOCK_STALE_MS = 5 * 60 * 1000;
const MD_FRONTMATTER_MAX_BYTES = 4096;

const PDF_DIRECT_SHA_KINDS = new Set([
  "quillbind-pdf-render-manifest",
  "quillbind-pdf-ledger",
  "quillbind-pdf-verification",
  "quillbind-pdf-shard",
  "quillbind-pdf-page",
  "quillbind-pdf-shards-index",
  "quillbind-pdf-crop-plan",
  "quillbind-pdf-crop-provenance",
]);

export interface RemovedScratchDir {
  path: string;
  bytes: number;
  files: number;
}

export interface CleanPdfWorkResult {
  status: "pass";
  operation: "pdf-clean-work";
  workDir: string;
  dryRun: boolean;
  forced: boolean;
  auditPath?: string;
  auditSha256?: string;
  matchedSourceSha256s?: string[];
  removed: RemovedScratchDir[];
  reclaimedBytes: number;
  retainedCount: number;
  retainedSample: string[];
}

interface VerifiedDeliveryAudit {
  auditPath: string;
  auditSha256: string;
  auditedShaSet: Set<string>;
}

interface WorkDirScan {
  identitiesByScopeDir: Map<string, Set<string>>;
  allSourceSha256s: Set<string>;
  activeLocks: string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isValidSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

function assertSafeWorkDir(resolvedDir: string): void {
  const root = path.parse(resolvedDir).root;
  const home = path.resolve(os.homedir());
  const tmp = path.resolve(os.tmpdir());
  const forbidden = new Set([
    root,
    home,
    tmp,
    "/tmp",
    "/private/tmp",
    "/var/tmp",
  ]);
  if (forbidden.has(resolvedDir)) {
    fail(
      "WORK_CLEAN_UNSAFE_PATH",
      `Refusing to clean broad system/user root directory: ${resolvedDir}`,
    );
  }
}

async function measureDirEntry(
  dirPath: string,
  entry: Dirent,
): Promise<{ bytes: number; files: number }> {
  if (entry.isSymbolicLink()) return { bytes: 0, files: 0 };
  const full = path.join(dirPath, entry.name);
  if (entry.isDirectory()) return measureDirTree(full);
  if (entry.isFile()) {
    const st = await fs.stat(full);
    return { bytes: st.size, files: 1 };
  }
  return { bytes: 0, files: 0 };
}

async function measureDirTree(
  dirPath: string,
): Promise<{ bytes: number; files: number }> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const results = await Promise.all(
    entries.map((entry) => measureDirEntry(dirPath, entry)),
  );
  let bytes = 0;
  let files = 0;
  for (const sub of results) {
    bytes += sub.bytes;
    files += sub.files;
  }
  return { bytes, files };
}

function classifyWorkDirEntry(
  entry: Dirent,
  dirPath: string,
  rootWorkDir: string,
  removedTargets: string[],
  retainedPaths: string[],
): string | undefined {
  const full = path.join(dirPath, entry.name);
  if (entry.isSymbolicLink() || entry.isFile()) {
    retainedPaths.push(path.relative(rootWorkDir, full));
    return undefined;
  }
  if (!entry.isDirectory()) return undefined;
  if (BULKY_SCRATCH_DIRS.has(entry.name)) {
    removedTargets.push(full);
    return undefined;
  }
  return full;
}

async function collectScratchTargets(
  dirPath: string,
  rootWorkDir: string,
  removedTargets: string[],
  retainedPaths: string[],
): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const subDirs: string[] = [];
  for (const entry of entries) {
    const subDir = classifyWorkDirEntry(
      entry,
      dirPath,
      rootWorkDir,
      removedTargets,
      retainedPaths,
    );
    if (subDir) subDirs.push(subDir);
  }
  await Promise.all(
    subDirs.map((sub) =>
      collectScratchTargets(sub, rootWorkDir, removedTargets, retainedPaths),
    ),
  );
}

function extractAuditedShaSet(
  rawSources: unknown,
  auditPath: string,
): Set<string> {
  if (!Array.isArray(rawSources) || rawSources.length === 0) {
    fail(
      "WORK_CLEAN_UNVERIFIED",
      `Delivery audit ${auditPath} must include non-empty auditedSources[{ path, sha256 }] to bind cleanup to a specific book; re-run delivery-audit.ts audit or pass --force`,
    );
  }
  const shaSet = new Set<string>();
  for (const entry of rawSources) {
    const rec = asRecord(entry);
    if (
      typeof rec?.path !== "string" ||
      !rec.path.trim() ||
      !isValidSha256(rec.sha256)
    ) {
      fail(
        "WORK_CLEAN_UNVERIFIED",
        `Delivery audit ${auditPath} contains an invalid auditedSources entry; expected { path, sha256 }`,
      );
    }
    shaSet.add(rec.sha256);
  }
  return shaSet;
}

async function verifyDeliveryAudit(
  auditOption: string | undefined,
): Promise<VerifiedDeliveryAudit> {
  if (!auditOption) {
    fail(
      "WORK_CLEAN_UNVERIFIED",
      "Pass --audit <delivery-audit.json> (with ok: true, status: completed, and auditedSources) or explicit --force",
    );
  }
  const auditPath = path.resolve(auditOption);
  if (!(await exists(auditPath))) {
    fail(
      "WORK_CLEAN_UNVERIFIED",
      `Delivery audit file does not exist: ${auditPath}`,
    );
  }
  const auditSha256 = sha256(await readSourceFile(auditPath));
  const rec = asRecord(await readJson<unknown>(auditPath));
  if (
    rec?.operation !== "delivery-audit" ||
    rec.ok !== true ||
    rec.status !== "completed"
  ) {
    fail(
      "WORK_CLEAN_UNVERIFIED",
      `Delivery audit ${auditPath} must record operation="delivery-audit", ok=true, and status="completed"`,
    );
  }
  const auditedShaSet = extractAuditedShaSet(rec.auditedSources, auditPath);
  return { auditPath, auditSha256, auditedShaSet };
}

function extractPdfSourceShaFromJson(raw: unknown): string | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  if (
    typeof rec.kind === "string" &&
    PDF_DIRECT_SHA_KINDS.has(rec.kind) &&
    isValidSha256(rec.sourceSha256)
  ) {
    return rec.sourceSha256;
  }
  if (rec.kind === "quillbind-pdf-spec" || rec.operation === "pdf-repair-ocr") {
    const source = asRecord(rec.source);
    return isValidSha256(source?.sha256) ? source.sha256 : null;
  }
  if (rec.operation === "pdf-to-epub" && isValidSha256(rec.sourceSha256)) {
    return rec.sourceSha256;
  }
  return null;
}

async function readPdfSourceShaFromMarkdown(
  filePath: string,
): Promise<string | null> {
  const handle = await fs.open(filePath, "r").catch(() => null);
  if (!handle) return null;
  try {
    const buf = Buffer.alloc(MD_FRONTMATTER_MAX_BYTES);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead).toString("utf8");
    const isCrlf = head.startsWith("---\r\n");
    if (!isCrlf && !head.startsWith("---\n")) return null;
    const startIdx = isCrlf ? 5 : 4;
    const endIdx = head.indexOf("\n---", startIdx - 1);
    if (endIdx < 0) return null;
    const fm = head.slice(startIdx, endIdx);
    if (!MD_PAGE_RE.test(fm)) return null;
    const match = MD_SOURCE_SHA_RE.exec(fm);
    return match?.[1] ?? null;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function isFreshLedgerLock(filePath: string): Promise<boolean> {
  const st = await fs.stat(filePath).catch(() => null);
  if (!st || Date.now() - st.mtimeMs > LEDGER_LOCK_STALE_MS) return false;
  const raw = await fs.readFile(filePath, "utf8").catch(() => null);
  if (!raw) return false;
  try {
    const parsed = asRecord(JSON.parse(raw));
    return (
      typeof parsed?.pid === "number" && typeof parsed.startedAt === "number"
    );
  } catch {
    return false;
  }
}

function resolveIdentityScopeDir(
  filePath: string,
  rootWorkDir: string,
): string {
  const rel = path.relative(rootWorkDir, filePath);
  const dirParts = rel.split(path.sep).slice(0, -1);
  for (let i = 0; i < dirParts.length; i++) {
    const seg = dirParts[i]!;
    if (BULKY_SCRATCH_DIRS.has(seg) || seg === "shards" || seg === "reports") {
      return i === 0
        ? rootWorkDir
        : path.join(rootWorkDir, ...dirParts.slice(0, i));
    }
  }
  return dirParts.length === 0
    ? rootWorkDir
    : path.join(rootWorkDir, ...dirParts);
}

function recordScopeIdentity(
  scan: WorkDirScan,
  scopeDir: string,
  sourceSha256: string,
): void {
  scan.allSourceSha256s.add(sourceSha256);
  const existing = scan.identitiesByScopeDir.get(scopeDir);
  if (existing) existing.add(sourceSha256);
  else scan.identitiesByScopeDir.set(scopeDir, new Set([sourceSha256]));
}

async function inspectWorkFile(
  filePath: string,
  name: string,
  rootWorkDir: string,
  scan: WorkDirScan,
): Promise<void> {
  if (name.endsWith(".lock")) {
    if (await isFreshLedgerLock(filePath)) {
      scan.activeLocks.push(filePath);
    }
    return;
  }
  if (name.endsWith(".json")) {
    const raw = await fs.readFile(filePath, "utf8").catch(() => null);
    if (!raw) return;
    try {
      const sha = extractPdfSourceShaFromJson(JSON.parse(raw));
      if (sha) {
        recordScopeIdentity(
          scan,
          resolveIdentityScopeDir(filePath, rootWorkDir),
          sha,
        );
      }
    } catch {
      // Ignore malformed/unrelated JSON files during work-dir identity scan.
    }
    return;
  }
  if (name.endsWith(".md")) {
    const sha = await readPdfSourceShaFromMarkdown(filePath);
    if (sha) {
      recordScopeIdentity(
        scan,
        resolveIdentityScopeDir(filePath, rootWorkDir),
        sha,
      );
    }
  }
}

async function scanWorkDirIdentities(
  dirPath: string,
  rootWorkDir: string,
  scan: WorkDirScan,
): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const subDirs: string[] = [];
  const fileTasks: Promise<void>[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      subDirs.push(full);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".json") ||
        entry.name.endsWith(".md") ||
        entry.name.endsWith(".lock"))
    ) {
      fileTasks.push(inspectWorkFile(full, entry.name, rootWorkDir, scan));
    }
  }
  await Promise.all([
    ...fileTasks,
    ...subDirs.map((sub) => scanWorkDirIdentities(sub, rootWorkDir, scan)),
  ]);
}

function hasIdentityInAncestorScope(
  targetDir: string,
  rootWorkDir: string,
  identitiesByScopeDir: Map<string, Set<string>>,
): boolean {
  let current = path.dirname(targetDir);
  while (
    current === rootWorkDir ||
    current.startsWith(rootWorkDir + path.sep)
  ) {
    if ((identitiesByScopeDir.get(current)?.size ?? 0) > 0) return true;
    if (current === rootWorkDir) break;
    current = path.dirname(current);
  }
  return false;
}

function assertWorkDirMatchesAudit(args: {
  resolvedDir: string;
  targetDirs: readonly string[];
  audit: VerifiedDeliveryAudit;
  scan: WorkDirScan;
}): string[] {
  const { resolvedDir, targetDirs, audit, scan } = args;
  if (scan.activeLocks.length > 0) {
    const sortedLocks = [...scan.activeLocks].sort((a, b) =>
      a.localeCompare(b, "en"),
    );
    fail(
      "WORK_CLEAN_ACTIVE_LOCK",
      `Active PDF ledger lock detected in ${resolvedDir}: ${sortedLocks[0]}; wait for in-flight work to finish or pass --force`,
    );
  }
  if (scan.allSourceSha256s.size === 0) {
    fail(
      "WORK_CLEAN_UNIDENTIFIED",
      `Cannot verify which PDF book owns ${resolvedDir}: no Quillbind PDF spec, render-manifest, ledger, verification, or shard with sourceSha256 was found. Pass --force to clean an unidentifiable directory`,
    );
  }
  const workShas = [...scan.allSourceSha256s].sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  const unmatched = workShas.filter((sha) => !audit.auditedShaSet.has(sha));
  if (unmatched.length > 0) {
    const audited = [...audit.auditedShaSet].sort((a, b) =>
      a.localeCompare(b, "en"),
    );
    fail(
      "WORK_CLEAN_AUDIT_MISMATCH",
      `Delivery audit ${audit.auditPath} does not cover PDF source(s) in ${resolvedDir}: unmatched [${unmatched.join(", ")}], audited [${audited.join(", ")}]`,
    );
  }
  for (const target of targetDirs) {
    if (
      !hasIdentityInAncestorScope(
        target,
        resolvedDir,
        scan.identitiesByScopeDir,
      )
    ) {
      fail(
        "WORK_CLEAN_UNIDENTIFIED",
        `Scratch directory ${target} has no PDF book identity (sourceSha256) in its work-dir scope; refusing to delete potentially active sibling book data`,
      );
    }
  }
  return workShas;
}

async function removeScratchTarget(
  target: string,
  dryRun: boolean,
): Promise<RemovedScratchDir> {
  const measured = await measureDirTree(target);
  if (!dryRun) {
    await fs.rm(target, { recursive: true, force: false });
  }
  return {
    path: target,
    bytes: measured.bytes,
    files: measured.files,
  };
}

/**
 * Remove bulky rendered page PNGs, visual tiles, previews, and QA screenshot directories
 * from a PDF work directory after verified delivery audit (`ok: true`, `status: "completed"`)
 * whose audited source SHA-256 hashes match the PDF artifacts in `workDir`,
 * retaining compact shards, specs, ledgers, verification records, and audit reports.
 */
export async function cleanPdfWorkDir(
  workDir: string,
  options: {
    audit?: string;
    force?: boolean;
    dryRun?: boolean;
  } = {},
): Promise<CleanPdfWorkResult> {
  const resolvedDir = path.resolve(workDir);
  assertSafeWorkDir(resolvedDir);
  const st = await fs.stat(resolvedDir).catch(() => null);
  if (!st?.isDirectory()) {
    fail(
      "WORK_CLEAN_MISSING",
      `PDF work directory does not exist: ${resolvedDir}`,
    );
  }

  const forced = Boolean(options.force);
  const dryRun = Boolean(options.dryRun);
  if (forced && options.audit !== undefined) {
    fail("ARGUMENT_CONFLICT", "Pass either --audit or --force, not both");
  }

  const verifiedAudit = forced
    ? undefined
    : await verifyDeliveryAudit(options.audit);

  const targetDirs: string[] = [];
  const retainedPaths: string[] = [];
  await collectScratchTargets(
    resolvedDir,
    resolvedDir,
    targetDirs,
    retainedPaths,
  );
  targetDirs.sort((a, b) => a.localeCompare(b, "en"));
  retainedPaths.sort((a, b) => a.localeCompare(b, "en"));

  let matchedSourceSha256s: string[] | undefined;
  if (verifiedAudit) {
    const scan: WorkDirScan = {
      identitiesByScopeDir: new Map(),
      allSourceSha256s: new Set(),
      activeLocks: [],
    };
    await scanWorkDirIdentities(resolvedDir, resolvedDir, scan);
    matchedSourceSha256s = assertWorkDirMatchesAudit({
      resolvedDir,
      targetDirs,
      audit: verifiedAudit,
      scan,
    });
  }

  const removed: RemovedScratchDir[] = [];
  await targetDirs.reduce<Promise<void>>(
    (chain, target) =>
      chain.then(async () => {
        removed.push(await removeScratchTarget(target, dryRun));
      }),
    Promise.resolve(),
  );
  const reclaimedBytes = removed.reduce((sum, item) => sum + item.bytes, 0);

  return {
    status: "pass",
    operation: "pdf-clean-work",
    workDir: resolvedDir,
    dryRun,
    forced,
    ...(verifiedAudit
      ? {
          auditPath: verifiedAudit.auditPath,
          auditSha256: verifiedAudit.auditSha256,
          matchedSourceSha256s,
        }
      : {}),
    removed,
    reclaimedBytes,
    retainedCount: retainedPaths.length,
    retainedSample: retainedPaths.slice(0, 25),
  };
}
