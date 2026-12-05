import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { unpack } from "../packages/core/src/zip.js";
import { readJson, json } from "../packages/core/src/json.js";
import { sha256, sha256File } from "../packages/core/src/hash.js";
import { run } from "../packages/core/src/process.js";
import { fail } from "../packages/core/src/errors.js";
import { exists } from "../packages/core/src/files.js";

export interface PinnedToolsLock {
  epubcheck: { version: string; url: string; sha256: string };
  java: { url: string; sha256: string; executable: string };
}

interface InstalledRecord {
  java?: { sha256: string; executable: string };
  epubcheck?: PinnedToolsLock["epubcheck"] & { jarSha256: string };
  [key: string]: unknown;
}

const RECORD = "installed.json";

async function readRecord(directory: string): Promise<InstalledRecord> {
  return readJson<InstalledRecord>(path.join(directory, RECORD)).catch(
    () => ({}),
  );
}

/** Reuse a hash-matching archive left by an older installer, otherwise download; never keep a bad file. */
async function obtainArchive(
  directory: string,
  legacyName: string,
  url: string,
  expected: string,
  fetchImpl: typeof fetch,
  downloaded: string[],
): Promise<string> {
  const legacy = path.join(directory, legacyName);
  if ((await exists(legacy)) && (await sha256File(legacy)) === expected)
    return legacy;
  const target = path.join(directory, `.download-${randomUUID()}`);
  const response = await fetchImpl(url);
  if (!response.ok)
    fail("TOOL_DOWNLOAD", `${legacyName} download: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  downloaded.push(url);
  if (sha256(bytes) !== expected)
    fail("TOOL_INTEGRITY", `${legacyName} download hash mismatch`);
  await fs.writeFile(target, bytes, { flag: "wx" });
  return target;
}

function isStale(name: string, lock: PinnedToolsLock): boolean {
  const epubcheckDir = `epubcheck-${lock.epubcheck.version}`;
  const javaDir = lock.java.executable.split("/")[0]!;
  if (name.startsWith(".download-")) return true;
  if (/^epubcheck-.+\.zip$/u.test(name)) return true;
  if (/^OpenJDK.+\.tar\.gz$/u.test(name)) return true;
  if (name.startsWith("epubcheck-")) return name !== epubcheckDir;
  if (name.startsWith("jdk-")) return name !== javaDir;
  return false;
}

/**
 * Install the locked JRE and EPUBCheck into `directory`, keeping only extracted trees.
 * Re-runs skip work when the recorded archive hash and extracted files still match the lock.
 */
export async function installPinnedTools(options: {
  directory: string;
  lock: PinnedToolsLock;
  fetch?: typeof fetch;
}): Promise<{ downloaded: string[]; pruned: string[] }> {
  const { directory, lock } = options;
  const fetchImpl = options.fetch ?? fetch;
  await fs.mkdir(directory, { recursive: true });
  const record = await readRecord(directory);
  const downloaded: string[] = [];
  const temporary: string[] = [];
  try {
    const javaExecutable = path.join(directory, lock.java.executable);
    if (
      record.java?.sha256 !== lock.java.sha256 ||
      !(await exists(javaExecutable))
    ) {
      const archive = await obtainArchive(
        directory,
        path.basename(new URL(lock.java.url).pathname),
        lock.java.url,
        lock.java.sha256,
        fetchImpl,
        downloaded,
      );
      temporary.push(archive);
      const extract = await run("tar", ["-xzf", archive, "-C", directory], {
        timeout: 120000,
      });
      if (extract.exitCode) fail("TOOL_INSTALL", extract.stderr);
      record.java = {
        sha256: lock.java.sha256,
        executable: lock.java.executable,
      };
    }

    const jar = path.join(
      directory,
      `epubcheck-${lock.epubcheck.version}`,
      "epubcheck.jar",
    );
    const jarCurrent =
      record.epubcheck?.sha256 === lock.epubcheck.sha256 &&
      (await exists(jar)) &&
      (await sha256File(jar)) === record.epubcheck.jarSha256;
    if (!jarCurrent) {
      const archive = await obtainArchive(
        directory,
        `epubcheck-${lock.epubcheck.version}.zip`,
        lock.epubcheck.url,
        lock.epubcheck.sha256,
        fetchImpl,
        downloaded,
      );
      temporary.push(archive);
      const entries = unpack(await fs.readFile(archive));
      await Promise.all(
        [...entries].map(async ([name, entry]) => {
          const target = path.join(directory, name);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, entry.bytes);
        }),
      );
      record.epubcheck = {
        ...lock.epubcheck,
        jarSha256: await sha256File(jar),
      };
    }
    if (downloaded.length || temporary.length)
      await json(path.join(directory, RECORD), record);
  } finally {
    await Promise.all(temporary.map((file) => fs.rm(file, { force: true })));
  }

  const pruned = (await fs.readdir(directory))
    .filter((name) => isStale(name, lock))
    .sort();
  await Promise.all(
    pruned.map((name) =>
      fs.rm(path.join(directory, name), { recursive: true, force: true }),
    ),
  );
  return { downloaded, pruned };
}
