#!/usr/bin/env node
/** Locate the real CLI and forward argv; prefer compiled dist directly without tsx when fresh. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

interface CodedError extends Error {
  code?: string;
  hint?: string;
}

const RUNTIME_SETUP_HINT =
  'Setup: git clone https://github.com/vizmoe/skills.git skills-runtime && cd skills-runtime/tools/quillbind && pnpm install --frozen-lockfile && pnpm tools:install && export QUILLBIND_ROOT="$PWD" && pnpm quillbind doctor --json';

function codedError(
  message: string,
  code = "ENVIRONMENT_ERROR",
  hint?: string,
): CodedError {
  return Object.assign(new Error(message), { code, ...(hint ? { hint } : {}) });
}

function tryResolveDirectDist(
  rootDir: string,
): { runtime: string; distEntry: string } | null {
  if (process.env.QUILLBIND_PREFER_SOURCE === "1") return null;
  const distEntry = path.join(rootDir, "dist/packages/cli/src/index.js");
  if (!fs.existsSync(distEntry)) return null;
  try {
    const toolsLock = JSON.parse(
      fs.readFileSync(path.join(rootDir, "standards/tools.lock.json"), "utf8"),
    ) as { node?: string };
    let runtime = process.execPath;
    if (toolsLock.node) {
      const pinned = path.join(
        rootDir,
        `.cache/tools/node-v${toolsLock.node}-${process.platform}-${process.arch}/bin/node`,
      );
      if (fs.existsSync(pinned)) runtime = pinned;
    }
    const distMtime = fs.statSync(distEntry).mtimeMs;
    const keySources = [
      path.join(rootDir, "packages/cli/src/index.ts"),
      path.join(rootDir, "packages/cli/src/args.ts"),
      path.join(rootDir, "packages/core/src/index.ts"),
    ];
    if (
      keySources.some(
        (src) => fs.existsSync(src) && fs.statSync(src).mtimeMs > distMtime,
      )
    ) {
      return null;
    }
    return { runtime, distEntry };
  } catch {
    return null;
  }
}

interface CliInvocation {
  cmd: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

function findMatchedRoot(): string | undefined {
  const roots = [
    ...(process.env.QUILLBIND_ROOT
      ? [path.resolve(process.env.QUILLBIND_ROOT)]
      : []),
    fileURLToPath(new URL("../../../tools/quillbind/", import.meta.url)),
  ];
  return roots.find((root) => {
    const entry = path.join(root, "bin/quillbind.ts");
    return fs.existsSync(entry) && fs.statSync(entry).isFile();
  });
}

function resolveCliInvocation(
  matchedRoot: string | undefined,
  cliArgs: string[],
): CliInvocation {
  if (!matchedRoot) {
    return { cmd: "quillbind", args: cliArgs };
  }
  const direct = tryResolveDirectDist(matchedRoot);
  if (direct) {
    return {
      cmd: direct.runtime,
      args: [direct.distEntry, ...cliArgs],
      env: {
        ...process.env,
        PATH:
          path.dirname(direct.runtime) +
          path.delimiter +
          (process.env.PATH ?? ""),
      },
    };
  }
  return {
    cmd: process.execPath,
    args: [path.join(matchedRoot, "bin/quillbind.ts"), ...cliArgs],
  };
}

function main(): number {
  const matchedRoot = findMatchedRoot();
  const seconds = Number(process.env.QUILLBIND_TIMEOUT_SECONDS ?? "1800");
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw codedError("QUILLBIND_TIMEOUT_SECONDS must be a positive integer");
  }
  const invocation = resolveCliInvocation(matchedRoot, process.argv.slice(2));
  const result = spawnSync(invocation.cmd, invocation.args, {
    stdio: "inherit",
    shell: false,
    timeout: seconds * 1000,
    ...(invocation.env ? { env: invocation.env } : {}),
  });
  if (result.error) {
    const err = result.error as NodeJS.ErrnoException;
    const isMissing = err.code === "ENOENT";
    throw codedError(
      isMissing
        ? "Quillbind CLI is missing. Set QUILLBIND_ROOT to its checkout or put quillbind on PATH."
        : `Quillbind failed: ${err.message}`,
      "ENVIRONMENT_ERROR",
      isMissing ? RUNTIME_SETUP_HINT : undefined,
    );
  }
  return result.status ?? (result.signal === "SIGINT" ? 130 : 1);
}

try {
  process.exitCode = main();
} catch (error) {
  const err = error as CodedError;
  const result = {
    status: "fail",
    code: err.code ?? "ENVIRONMENT_ERROR",
    message: err.message ?? String(error),
    ...(err.hint ? { hint: err.hint } : {}),
  };
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify(result) + "\n");
  } else {
    process.stderr.write(`${result.code}: ${result.message}\n`);
    if (result.hint) process.stderr.write(`Hint: ${result.hint}\n`);
  }
  process.exitCode = 1;
}
