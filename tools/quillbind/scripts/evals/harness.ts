import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
export const skillDir = path.resolve(repoRoot, "../../skills/quillbind");
export const destinationDir = path.join(repoRoot, "dist/skill-evals");

const execute = promisify(execFile);

export type JsonRecord = Record<string, unknown>;

export const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

export const readJson = async <T>(file: string): Promise<T> =>
  JSON.parse(await fs.readFile(file, "utf8")) as T;

export const json = async (file: string, value: unknown): Promise<void> =>
  fs.writeFile(file, JSON.stringify(value, null, 2) + "\n");

export interface TraceEntry {
  args: string[];
  exitCode: number;
  durationMs: number;
  output: unknown;
}

export interface ScenarioResult {
  id: string;
  status: string;
  trace: TraceEntry[];
  evidence: string[];
  error?: string;
  workspace?: string;
}

export interface ScenarioContext {
  scenarioId: string;
  root: string;
  raw: string;
  config: string;
  output: string;
  epub: string;
  sourceBefore: Record<string, string>;
  trace: TraceEntry[];
  evidence: string[];
  setEnvironment: (dir: string) => void;
  invoke: <T = JsonRecord>(args: string[], exitCode?: number) => Promise<T>;
  prepare: <T = JsonRecord>() => Promise<T>;
}

export type ScenarioHandler = (ctx: ScenarioContext) => Promise<boolean>;

export async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  async function visit(relative: string): Promise<void> {
    const entries = await fs.readdir(path.join(root, relative), {
      withFileTypes: true,
    });
    await Promise.all(
      entries.map(async (entry) => {
        const name = path.posix.join(relative, entry.name);
        if (entry.isDirectory()) {
          await visit(name);
        } else if (entry.isFile()) {
          files[name] = sha256(await fs.readFile(path.join(root, name)));
        } else {
          files[name] = `symlink:${await fs.readlink(path.join(root, name))}`;
        }
      }),
    );
  }
  await visit("");
  return files;
}

export async function runtimeWithoutTools(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true });
  const copiedEntries = [
    "package.json",
    "tsconfig.json",
    "bin",
    "standards",
    "styles",
    "packages/core/src",
    "packages/core/package.json",
    "packages/cli/src",
    "packages/cli/package.json",
  ];
  await Promise.all(
    copiedEntries.map(async (file) => {
      await fs.mkdir(path.dirname(path.join(directory, file)), {
        recursive: true,
      });
      await fs.cp(path.join(repoRoot, file), path.join(directory, file), {
        recursive: true,
      });
    }),
  );
  await fs.cp(skillDir, path.resolve(directory, "../../skills/quillbind"), {
    recursive: true,
  });
  await Promise.all(
    ["node_modules", "packages/core/node_modules"].map((relative) =>
      fs.symlink(
        path.join(repoRoot, relative),
        path.join(directory, relative),
        "dir",
      ),
    ),
  );
  // Resolve the copied CLI to its copied core; only third-party dependencies are shared.
  const scope = path.join(directory, "packages/cli/node_modules/@quillbind");
  await fs.mkdir(scope, { recursive: true });
  await fs.symlink(
    path.join(directory, "packages/core"),
    path.join(scope, "core"),
    "dir",
  );
}

export async function runScenario(
  scenario: { id: string },
  handlers: Record<string, ScenarioHandler>,
  results: ScenarioResult[],
): Promise<void> {
  const root = await fs.mkdtemp(
    path.join(
      scenario.id === "release-handoff" ? destinationDir : os.tmpdir(),
      "quillbind-skill-eval-",
    ),
  );
  let retain = false;
  const trace: TraceEntry[] = [];
  const evidence: string[] = [];
  let environment = repoRoot;
  const invoke = async <T = JsonRecord>(
    args: string[],
    exitCode = 0,
  ): Promise<T> => {
    const started = performance.now();
    let actualExitCode = 0;
    const result = await execute(
      process.execPath,
      [path.join(skillDir, "scripts/quillbind.ts"), ...args, "--json"],
      {
        cwd: root,
        timeout: 600000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, QUILLBIND_ROOT: environment },
      },
    ).catch((error: unknown) => {
      const failure = error as Error & {
        code?: number | string;
        stdout?: string;
        stderr?: string;
      };
      if (typeof failure.code !== "number") throw error;
      actualExitCode = failure.code;
      return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
    });
    let output: unknown;
    try {
      output = JSON.parse(result.stdout);
    } catch {
      throw new Error(`Skill helper did not emit JSON: ${result.stderr}`);
    }
    trace.push({
      args,
      exitCode: actualExitCode,
      durationMs: performance.now() - started,
      output,
    });
    assert.equal(actualExitCode, exitCode, JSON.stringify(output));
    return output as T;
  };
  try {
    const raw = path.join(root, "raw");
    const config = path.join(root, "plan.yaml");
    const output = path.join(root, "book");
    const epub = path.join(root, "existing.epub");
    await fs.cp(path.join(repoRoot, "tests/skill-evals/fixtures/raw"), raw, {
      recursive: true,
    });
    await fs.copyFile(
      path.join(repoRoot, "tests/skill-evals/fixtures/book.yaml"),
      config,
    );
    await fs.copyFile(path.join(repoRoot, "examples/repair/legacy.epub"), epub);
    const sourceBefore = await snapshot(raw);
    const configBefore = sha256(await fs.readFile(config));
    const epubBefore = sha256(await fs.readFile(epub));
    const handler = handlers[scenario.id];
    if (!handler) throw new Error(`Unimplemented scenario: ${scenario.id}`);
    retain = await handler({
      scenarioId: scenario.id,
      root,
      raw,
      config,
      output,
      epub,
      sourceBefore,
      trace,
      evidence,
      setEnvironment: (dir) => {
        environment = dir;
      },
      invoke,
      prepare: <T = JsonRecord>() =>
        invoke<T>(["init", output, "--from", raw, "--config", config]),
    });
    assert.deepEqual(await snapshot(raw), sourceBefore);
    assert.equal(sha256(await fs.readFile(config)), configBefore);
    assert.equal(sha256(await fs.readFile(epub)), epubBefore);
    const result: ScenarioResult = {
      id: scenario.id,
      status: "pass",
      evidence,
      trace,
      ...(retain ? { workspace: root } : {}),
    };
    results.push(result);
    await json(path.join(destinationDir, `${scenario.id}.json`), result);
    process.stdout.write(
      `${scenario.id}: pass (${trace.length} helper calls)\n`,
    );
  } catch (error) {
    const result: ScenarioResult = {
      id: scenario.id,
      status: "fail",
      error: String(error),
      evidence,
      trace,
    };
    results.push(result);
    await json(path.join(destinationDir, `${scenario.id}.json`), result);
    process.stderr.write(`${scenario.id}: ${String(error)}\n`);
    process.exitCode = 1;
  } finally {
    if (!retain) await fs.rm(root, { recursive: true, force: true });
  }
}
