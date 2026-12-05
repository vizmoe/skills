#!/usr/bin/env node
/** Locate the real CLI and forward argv; the repository launcher selects its pinned Node. */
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

function main(): number {
  const roots = [
    ...(process.env.QUILLBIND_ROOT
      ? [path.resolve(process.env.QUILLBIND_ROOT)]
      : []),
    fileURLToPath(new URL("../../../tools/quillbind/", import.meta.url)),
  ];
  const entry = roots
    .map((root) => path.join(root, "bin/quillbind.ts"))
    .find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
  const seconds = Number(process.env.QUILLBIND_TIMEOUT_SECONDS ?? "1800");
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw codedError("QUILLBIND_TIMEOUT_SECONDS must be a positive integer");
  }
  const result = spawnSync(
    entry ? process.execPath : "quillbind",
    [...(entry ? [entry] : []), ...process.argv.slice(2)],
    { stdio: "inherit", shell: false, timeout: seconds * 1000 },
  );
  if (result.error) {
    const err = result.error as NodeJS.ErrnoException;
    throw codedError(
      err.code === "ENOENT"
        ? "Quillbind CLI is missing. Set QUILLBIND_ROOT to its checkout or put quillbind on PATH."
        : `Quillbind failed: ${err.message}`,
      "ENVIRONMENT_ERROR",
      err.code === "ENOENT" ? RUNTIME_SETUP_HINT : undefined,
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
