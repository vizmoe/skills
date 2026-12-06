import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface V8Range {
  startOffset: number;
  endOffset: number;
  count: number;
}

interface V8FunctionCoverage {
  ranges?: V8Range[];
}

interface V8ScriptCoverage {
  url?: string;
  functions?: V8FunctionCoverage[];
}

interface V8CoveragePayload {
  result?: V8ScriptCoverage[];
}

const INSTALLED_SKILL_RE = /\/\.agents\/skills\/quillbind\/scripts\/(.+\.ts)$/u;
// Exclude packages/(core|cli)/src — Vitest's AST/sourcemap lcov.info owns them.
const TRACKED_REPO_RE =
  /^(?:skills\/quillbind\/scripts\/.+\.ts|tools\/quillbind\/(?:scripts|bin)\/.+\.ts)$/u;

export function mapV8UrlToRepoRelative(
  url: string,
  repoRoot: string,
): string | null {
  if (!url.startsWith("file://")) return null;
  const fsPath = fileURLToPath(url);
  if (fsPath.endsWith(".d.ts")) return null;
  const posixPath = fsPath.split(path.sep).join("/");
  const installed = INSTALLED_SKILL_RE.exec(posixPath);
  if (installed) {
    return `skills/quillbind/scripts/${installed[1]}`;
  }
  const rel = path.relative(repoRoot, fsPath).split(path.sep).join("/");
  if (rel.startsWith("..") || !TRACKED_REPO_RE.test(rel)) return null;
  return rel;
}

function classifySourceLine(
  trimmed: string,
  inBlockComment: boolean,
): { isCode: boolean; nextInBlockComment: boolean } {
  if (inBlockComment) {
    return { isCode: false, nextInBlockComment: !trimmed.includes("*/") };
  }
  if (trimmed.startsWith("/*")) {
    return { isCode: false, nextInBlockComment: !trimmed.includes("*/") };
  }
  const isIgnorable =
    !trimmed || trimmed.startsWith("//") || trimmed.startsWith("#!");
  return { isCode: !isIgnorable, nextInBlockComment: false };
}

function buildLineIndex(source: string): {
  starts: number[];
  codeLines: Set<number>;
} {
  const rawLines = source.split("\n");
  const starts: number[] = [];
  const codeLines = new Set<number>();
  let offset = 0;
  let inBlockComment = false;
  for (let idx = 0; idx < rawLines.length; idx++) {
    starts.push(offset);
    offset += rawLines[idx]!.length + 1;
    const step = classifySourceLine(rawLines[idx]!.trim(), inBlockComment);
    inBlockComment = step.nextInBlockComment;
    if (step.isCode) codeLines.add(idx + 1);
  }
  return { starts, codeLines };
}

function offsetToLine(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function collectSortedRanges(script: V8ScriptCoverage): V8Range[] {
  const ranges: V8Range[] = [];
  for (const fn of script.functions ?? []) {
    for (const range of fn.ranges ?? []) {
      if (range.endOffset > range.startOffset) ranges.push(range);
    }
  }
  ranges.sort(
    (a, b) =>
      b.endOffset - b.startOffset - (a.endOffset - a.startOffset) ||
      a.startOffset - b.startOffset,
  );
  return ranges;
}

function applyScriptRanges(
  script: V8ScriptCoverage,
  index: { starts: number[]; codeLines: Set<number> },
  sourceLength: number,
): Map<number, number> {
  const perRun = new Map<number, number>();
  for (const range of collectSortedRanges(script)) {
    const startLine = offsetToLine(
      index.starts,
      Math.max(0, Math.min(range.startOffset, sourceLength)),
    );
    const endLine = offsetToLine(
      index.starts,
      Math.max(0, Math.min(range.endOffset - 1, sourceLength)),
    );
    for (let line = startLine; line <= endLine; line++) {
      if (index.codeLines.has(line)) perRun.set(line, range.count);
    }
  }
  return perRun;
}

async function readV8Files(v8Dir: string): Promise<V8CoveragePayload[]> {
  const entries = await fs.readdir(v8Dir).catch(() => []);
  const jsonFiles = entries
    .filter((name) => name.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b, "en"));
  return Promise.all(
    jsonFiles.map(async (name) => {
      const raw = await fs.readFile(path.join(v8Dir, name), "utf8");
      return JSON.parse(raw) as V8CoveragePayload;
    }),
  );
}

function collectScriptsByFile(
  payloads: V8CoveragePayload[],
  repoRoot: string,
): Map<string, V8ScriptCoverage[]> {
  const scriptsByRel = new Map<string, V8ScriptCoverage[]>();
  for (const payload of payloads) {
    for (const script of payload.result ?? []) {
      const rel = script.url
        ? mapV8UrlToRepoRelative(script.url, repoRoot)
        : null;
      if (!rel) continue;
      const list = scriptsByRel.get(rel) ?? [];
      list.push(script);
      scriptsByRel.set(rel, list);
    }
  }
  return scriptsByRel;
}

function mergeLineHits(
  target: Map<number, number>,
  source: Map<number, number>,
): void {
  for (const [line, count] of source) {
    target.set(line, (target.get(line) ?? 0) + count);
  }
}

async function computeFileLineHits(
  fullPath: string,
  scripts: V8ScriptCoverage[],
): Promise<Map<number, number> | null> {
  const source = await fs.readFile(fullPath, "utf8").catch(() => null);
  if (source === null) return null;
  const index = buildLineIndex(source);
  const totalHits = new Map<number, number>();
  for (const script of scripts) {
    mergeLineHits(totalHits, applyScriptRanges(script, index, source.length));
  }
  return totalHits.size > 0 ? totalHits : null;
}

function summarizeLineHits(hitsByFile: Map<string, Map<number, number>>): {
  fileCount: number;
  coveredLines: number;
  totalLines: number;
} {
  let coveredLines = 0;
  let totalLines = 0;
  for (const map of hitsByFile.values()) {
    for (const count of map.values()) {
      totalLines++;
      if (count > 0) coveredLines++;
    }
  }
  return { fileCount: hitsByFile.size, coveredLines, totalLines };
}

function formatLcovRecords(
  hitsByFile: Map<string, Map<number, number>>,
): string {
  const chunks: string[] = [];
  const sortedFiles = [...hitsByFile.keys()].sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  for (const rel of sortedFiles) {
    const lineHits = hitsByFile.get(rel)!;
    const lines = [...lineHits.keys()].sort((a, b) => a - b);
    if (lines.length === 0) continue;
    let covered = 0;
    chunks.push(`SF:${rel}`);
    for (const line of lines) {
      const count = lineHits.get(line)!;
      if (count > 0) covered++;
      chunks.push(`DA:${line},${count}`);
    }
    chunks.push(`LF:${lines.length}`, `LH:${covered}`, "end_of_record");
  }
  return chunks.length ? `${chunks.join("\n")}\n` : "";
}

export async function convertV8DirToLcov(options: {
  v8Dir: string;
  outputPath: string;
  repoRoot: string;
}): Promise<{ fileCount: number; coveredLines: number; totalLines: number }> {
  const payloads = await readV8Files(options.v8Dir);
  const scriptsByRel = collectScriptsByFile(payloads, options.repoRoot);
  const hitsByFile = new Map<string, Map<number, number>>();
  await Promise.all(
    [...scriptsByRel.entries()].map(async ([rel, scripts]) => {
      const hits = await computeFileLineHits(
        path.join(options.repoRoot, rel),
        scripts,
      );
      if (hits) hitsByFile.set(rel, hits);
    }),
  );
  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
  await fs.writeFile(options.outputPath, formatLcovRecords(hitsByFile), "utf8");
  return summarizeLineHits(hitsByFile);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const [, , v8Dir, outputPath, explicitRoot] = process.argv;
  if (!v8Dir || !outputPath) {
    throw new Error(
      "Usage: node scripts/v8-to-lcov.ts <v8-coverage-dir> <output-lcov> [repo-root]",
    );
  }
  const repoRoot = explicitRoot
    ? path.resolve(explicitRoot)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const summary = await convertV8DirToLcov({
    v8Dir: path.resolve(v8Dir),
    outputPath: path.resolve(outputPath),
    repoRoot,
  });
  console.log(
    `Converted V8 coverage: ${summary.fileCount} files (${summary.coveredLines}/${summary.totalLines} lines)`,
  );
}
