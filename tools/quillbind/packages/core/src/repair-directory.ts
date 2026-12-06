import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { repairEpub } from "./repair.js";
import { createSharedBrowser } from "./qa.js";
import { atomicWrite, bookOutput, exists } from "./files.js";
import { json, readJson } from "./json.js";
import { sha256, sha256File } from "./hash.js";
import { checkAbort, fail } from "./errors.js";

const savedRepair = z.object({
  status: z.literal("pass"),
  inputSha256: z.string(),
  artifact: z.object({
    sha256: z.string(),
    size: z.number().int().nonnegative(),
  }),
  changes: z.array(z.unknown()),
});
export interface DirectoryRepairEntry {
  source: string;
  relativePath: string;
  inputSha256: string;
  status: "repaired" | "fail";
  resumed: boolean;
  artifact?: { path: string; sha256: string; size?: number };
  changes?: number;
  reports: { directory: string; json: string; markdown: string };
  error?: { code: string; message: string };
}

function compareEntryName(a: { name: string }, b: { name: string }): number {
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}

function aggregateRepairStatus(
  finished: boolean,
  repaired: number,
  total: number,
): "pass" | "fail" | "running" {
  if (!finished) return "running";
  return repaired === total ? "pass" : "fail";
}

function escapeMarkdownLabel(value: string): string {
  return value.replaceAll(/[\r\n]/g, " ").replaceAll("|", String.raw`\|`);
}

function formatRepairStatusCell(row: DirectoryRepairEntry): string {
  if (row.status === "repaired") {
    return row.resumed ? "✅ Repaired (resumed)" : "✅ Repaired";
  }
  return `❌ Failed (\`${row.error?.code ?? "REPAIR_FAILED"}\`)`;
}

function formatDirectoryRepairRow(row: DirectoryRepairEntry): string {
  const escaped = escapeMarkdownLabel(row.relativePath);
  const bookCell = row.artifact
    ? `[${escaped}](<${encodeURI(row.artifact.path)}>)`
    : `\`${escaped}\``;
  const statusCell = formatRepairStatusCell(row);
  const changesCell = row.changes !== undefined ? String(row.changes) : "—";
  const hashCell = row.artifact
    ? `\`${row.artifact.sha256.slice(0, 12)}\``
    : "—";
  const reportCell =
    row.status === "repaired"
      ? `[summary.md](<${encodeURI(row.reports.markdown)}>)`
      : escapeMarkdownLabel(row.error?.message ?? "See repair-summary.json");
  return `| ${bookCell} | ${statusCell} | ${changesCell} | ${hashCell} | ${reportCell} |`;
}

async function hashDirectoryInputs(
  rawFiles: readonly { file: string; relative: string }[],
  signal?: AbortSignal,
): Promise<{ file: string; relative: string; hash: string }[]> {
  const inputs: { file: string; relative: string; hash: string }[] = new Array(
    rawFiles.length,
  );
  let hashNext = 0;
  const hashWorker = async (): Promise<void> => {
    if (hashNext >= rawFiles.length) return;
    checkAbort(signal);
    const idx = hashNext++;
    const item = rawFiles[idx]!;
    inputs[idx] = { ...item, hash: await sha256File(item.file) };
    await hashWorker();
  };
  await Promise.all(
    Array.from({ length: Math.min(4, rawFiles.length) }, hashWorker),
  );
  return inputs;
}

/** Snapshot inputs once, upgrade/repair each EPUB to EPUB 3.4, and resume only hash-verified outputs. */
export async function repairDirectory(
  input: string,
  options: { output: string; jobs?: number; signal?: AbortSignal },
) {
  const jobs = options.jobs ?? 2;
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 4)
    fail("ARGUMENT_INVALID", "--jobs must be an integer from 1 to 4");
  checkAbort(options.signal);
  const source = await fs.realpath(input);
  if (!(await fs.stat(source)).isDirectory())
    fail("UNSUPPORTED_FORMAT", "Directory repair requires a source directory");
  const requested = path.resolve(options.output);
  if (requested === source)
    fail("OUTPUT_EXISTS", "Use a distinct output directory");
  await fs.mkdir(requested, { recursive: true });
  const output = await fs.realpath(requested);
  if (source === output || source.startsWith(output + path.sep))
    fail("OUTPUT_EXISTS", "Output must be outside the source's ancestor chain");
  const reports = {
    json: path.join(output, "repair-summary.json"),
    markdown: path.join(output, "README.md"),
  };
  const previous = await readJson<{ source?: string }>(reports.json).catch(
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      fail(
        "OUTPUT_EXISTS",
        "Existing repair index cannot be verified; preserved",
      );
    },
  );
  if (
    (previous && previous.source !== source) ||
    (!previous && (await exists(reports.markdown)))
  )
    fail(
      "OUTPUT_EXISTS",
      "Existing output index belongs to other content; preserved",
    );
  const lockfile = path.join(output, ".repair-directory.lock");
  const lock = await fs
    .open(lockfile, "wx")
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST")
        fail("REPAIR_BUSY", "Another directory repair owns this output");
      throw error;
    });
  const sharedBrowser = createSharedBrowser();
  try {
    const rawFiles: { file: string; relative: string }[] = [];
    const visitEntry = async (
      directory: string,
      entry: import("node:fs").Dirent,
    ) => {
      checkAbort(options.signal);
      const file = path.join(directory, entry.name);
      if (
        file === output ||
        file.startsWith(output + path.sep) ||
        entry.isSymbolicLink()
      )
        return;
      if (entry.isDirectory()) {
        await visit(file);
        return;
      }
      if (
        entry.isFile() &&
        /\.epub$/i.test(entry.name) &&
        !/\.candidate\.epub$/i.test(entry.name)
      )
        rawFiles.push({
          file,
          relative: path.relative(source, file),
        });
    };
    const visit = async (directory: string) => {
      const children = (
        await fs.readdir(directory, { withFileTypes: true })
      ).sort(compareEntryName);
      let visitChain = Promise.resolve();
      for (const entry of children) {
        visitChain = visitChain.then(() => visitEntry(directory, entry));
      }
      await visitChain;
    };
    await visit(source);
    if (!rawFiles.length) fail("INPUT_EMPTY", "No original EPUB files found");
    const inputs = await hashDirectoryInputs(rawFiles, options.signal);
    const results: (DirectoryRepairEntry | undefined)[] = new Array(
      inputs.length,
    );
    const aggregate = (finished = false) => {
      const rows = results.filter(
        (row): row is DirectoryRepairEntry => row !== undefined,
      );
      const repaired = rows.filter((row) => row.status === "repaired").length;
      return {
        status: aggregateRepairStatus(finished, repaired, inputs.length),
        operation: "repair-directory",
        targetStandard: "EPUB 3.4",
        source,
        output,
        total: inputs.length,
        completed: rows.length,
        repaired,
        failed: rows.length - repaired,
        reports,
        results: rows,
      };
    };
    let saving = Promise.resolve();
    const save = () => {
      saving = saving.then(() => json(reports.json, aggregate()));
      return saving;
    };
    const repair = async (
      item: (typeof inputs)[number],
    ): Promise<DirectoryRepairEntry> => {
      const target = path.join(output, item.relative);
      const directory = path.join(
        output,
        ".quillbind-reports",
        sha256(item.relative).slice(0, 16),
      );
      const row: DirectoryRepairEntry = {
        source: item.file,
        relativePath: item.relative,
        inputSha256: item.hash,
        status: "fail",
        resumed: false,
        reports: {
          directory,
          json: path.join(directory, "summary.json"),
          markdown: path.join(directory, "summary.md"),
        },
      };
      try {
        checkAbort(options.signal);
        if ((await sha256File(item.file)) !== item.hash)
          fail("SOURCE_CHANGED", "Source changed after the directory snapshot");
        const targetStat = await fs
          .lstat(target)
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
          });
        if (targetStat) {
          const parsed = savedRepair.safeParse(
            await readJson<unknown>(path.join(directory, "build.json")).catch(
              () => undefined,
            ),
          );
          if (
            !targetStat.isFile() ||
            !parsed.success ||
            parsed.data.inputSha256 !== item.hash ||
            parsed.data.artifact.sha256 !== (await sha256File(target))
          )
            fail(
              "OUTPUT_EXISTS",
              "Existing output has no matching verified summary; preserved",
            );
          return {
            ...row,
            status: "repaired",
            resumed: true,
            artifact: {
              path: target,
              sha256: parsed.data.artifact.sha256,
              size: parsed.data.artifact.size,
            },
            changes: parsed.data.changes.length,
          };
        }
        const relativeParent = path.dirname(item.relative);
        if (relativeParent !== ".") await bookOutput(output, relativeParent);
        await bookOutput(output, path.relative(output, directory));
        const result = await repairEpub(item.file, {
          output: target,
          reports: directory,
          sharedBrowser,
          signal: options.signal,
        });
        return {
          ...row,
          status: "repaired",
          artifact: {
            path: result.artifact.path,
            sha256: result.artifact.sha256,
            size: result.artifact.size,
          },
          changes: result.changes.length,
        };
      } catch (error) {
        const e = error as Error & { code?: string };
        return {
          ...row,
          error: {
            code: options.signal?.aborted
              ? "CANCELLED"
              : (e.code ?? "REPAIR_FAILED"),
            message: e.message,
          },
        };
      }
    };
    let next = 0;
    const worker = async (): Promise<void> => {
      if (next >= inputs.length || options.signal?.aborted) return;
      const index = next++;
      results[index] = await repair(inputs[index]);
      await save();
      await worker();
    };
    await save();
    const workers = await Promise.allSettled(
      Array.from({ length: Math.min(jobs, inputs.length) }, worker),
    );
    await saving;
    const failure = workers.find((worker) => worker.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    const result = aggregate(true);
    await json(reports.json, result);
    const badge = result.failed === 0 ? "✅ PASS" : "❌ FAIL";
    await atomicWrite(
      reports.markdown,
      [
        `# ${badge} · EPUB 3.4 Directory Repair`,
        "",
        "| Field | Value |",
        "| --- | --- |",
        `| Standard | EPUB 3.4 |`,
        `| Source | \`${source}\` |`,
        `| Output | \`${output}\` |`,
        `| Repaired | ${result.repaired} / ${result.total} |`,
        `| Failed | ${result.failed} |`,
        "",
        "## Books",
        "",
        "| Book | Status | Changes | SHA-256 | Report / Error |",
        "| --- | --- | ---: | --- | --- |",
        ...result.results.map(formatDirectoryRepairRow),
        "",
      ].join("\n"),
    );
    checkAbort(options.signal);
    return result;
  } finally {
    await sharedBrowser.close().catch(() => {});
    await lock.close();
    await fs.unlink(lockfile);
  }
}
