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
  removed: RemovedScratchDir[];
  reclaimedBytes: number;
  retainedCount: number;
  retainedSample: string[];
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

async function verifyDeliveryAudit(
  auditOption: string | undefined,
): Promise<{ auditPath: string; auditSha256: string }> {
  if (!auditOption) {
    fail(
      "WORK_CLEAN_UNVERIFIED",
      "Pass --audit <delivery-audit.json> (with ok: true and status: completed) or explicit --force",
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
  const rawAudit = await readJson<unknown>(auditPath);
  const rec =
    rawAudit && typeof rawAudit === "object"
      ? (rawAudit as Record<string, unknown>)
      : null;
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
  return { auditPath, auditSha256 };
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
 * from a PDF work directory after verified delivery audit (`ok: true`, `status: "completed"`),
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
  const auditMeta = forced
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
    ...auditMeta,
    removed,
    reclaimedBytes,
    retainedCount: retainedPaths.length,
    retainedSample: retainedPaths.slice(0, 25),
  };
}
