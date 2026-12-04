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

async function measureDirTree(
  dirPath: string,
): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const sub = await measureDirTree(full);
      bytes += sub.bytes;
      files += sub.files;
    } else if (entry.isFile()) {
      const st = await fs.stat(full);
      bytes += st.size;
      files += 1;
    }
  }
  return { bytes, files };
}

async function collectScratchTargets(
  dirPath: string,
  rootWorkDir: string,
  removedTargets: string[],
  retainedPaths: string[],
): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      retainedPaths.push(
        path.relative(rootWorkDir, path.join(dirPath, entry.name)),
      );
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (BULKY_SCRATCH_DIRS.has(entry.name)) {
        removedTargets.push(full);
      } else {
        await collectScratchTargets(
          full,
          rootWorkDir,
          removedTargets,
          retainedPaths,
        );
      }
    } else if (entry.isFile()) {
      retainedPaths.push(path.relative(rootWorkDir, full));
    }
  }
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
  if (!st || !st.isDirectory()) {
    fail(
      "WORK_CLEAN_MISSING",
      `PDF work directory does not exist: ${resolvedDir}`,
    );
  }

  const forced = Boolean(options.force);
  const dryRun = Boolean(options.dryRun);
  let auditPath: string | undefined;
  let auditSha256: string | undefined;

  if (!forced) {
    if (!options.audit) {
      fail(
        "WORK_CLEAN_UNVERIFIED",
        "Pass --audit <delivery-audit.json> (with ok: true and status: completed) or explicit --force",
      );
    }
    auditPath = path.resolve(options.audit);
    if (!(await exists(auditPath))) {
      fail(
        "WORK_CLEAN_UNVERIFIED",
        `Delivery audit file does not exist: ${auditPath}`,
      );
    }
    auditSha256 = sha256(await readSourceFile(auditPath));
    const rawAudit = await readJson<unknown>(auditPath);
    const rec =
      rawAudit && typeof rawAudit === "object"
        ? (rawAudit as Record<string, unknown>)
        : null;
    if (
      !rec ||
      rec.operation !== "delivery-audit" ||
      rec.ok !== true ||
      rec.status !== "completed"
    ) {
      fail(
        "WORK_CLEAN_UNVERIFIED",
        `Delivery audit ${auditPath} must record operation="delivery-audit", ok=true, and status="completed"`,
      );
    }
  }

  const targetDirs: string[] = [];
  const retainedPaths: string[] = [];
  await collectScratchTargets(
    resolvedDir,
    resolvedDir,
    targetDirs,
    retainedPaths,
  );
  targetDirs.sort();
  retainedPaths.sort();

  const removed: RemovedScratchDir[] = [];
  let reclaimedBytes = 0;
  for (const target of targetDirs) {
    const measured = await measureDirTree(target);
    if (!dryRun) {
      await fs.rm(target, { recursive: true, force: false });
    }
    removed.push({
      path: target,
      bytes: measured.bytes,
      files: measured.files,
    });
    reclaimedBytes += measured.bytes;
  }

  return {
    status: "pass",
    operation: "pdf-clean-work",
    workDir: resolvedDir,
    dryRun,
    forced,
    ...(auditPath ? { auditPath, auditSha256 } : {}),
    removed,
    reclaimedBytes,
    retainedCount: retainedPaths.length,
    retainedSample: retainedPaths.slice(0, 25),
  };
}
