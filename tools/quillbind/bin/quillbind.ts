#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

interface ToolsLock {
  node: string;
}

const root = fileURLToPath(new URL("../", import.meta.url));
const tools = JSON.parse(
  readFileSync(path.join(root, "standards/tools.lock.json"), "utf8"),
) as ToolsLock;
const local = path.join(
  root,
  `.cache/tools/node-v${tools.node}-${process.platform}-${process.arch}/bin/node`,
);
const runtime = existsSync(local) ? local : process.execPath;
const timeoutSeconds = Number(process.env.QUILLBIND_TIMEOUT_SECONDS ?? "1800");
if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0) {
  throw new Error("QUILLBIND_TIMEOUT_SECONDS must be a positive integer");
}

function isDistFresh(distEntry: string): boolean {
  if (process.env.QUILLBIND_PREFER_SOURCE === "1") return false;
  if (!existsSync(distEntry)) return false;
  try {
    const distMtime = statSync(distEntry).mtimeMs;
    const keySources = [
      path.join(root, "packages/cli/src/index.ts"),
      path.join(root, "packages/cli/src/args.ts"),
      path.join(root, "packages/core/src/index.ts"),
    ];
    return keySources.every(
      (src) => !existsSync(src) || statSync(src).mtimeMs <= distMtime,
    );
  } catch {
    return false;
  }
}

const distEntry = path.join(root, "dist/packages/cli/src/index.js");
const useDist = isDistFresh(distEntry);
const sameRuntime = path.resolve(runtime) === path.resolve(process.execPath);

if (
  useDist &&
  sameRuntime &&
  process.env.QUILLBIND_TIMEOUT_SECONDS === undefined
) {
  process.env.PATH =
    path.dirname(runtime) + path.delimiter + (process.env.PATH ?? "");
  await import(pathToFileURL(distEntry).href);
} else {
  const args = useDist
    ? [distEntry, ...process.argv.slice(2)]
    : [
        "--import",
        fileURLToPath(
          new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url),
        ),
        path.join(root, "packages/cli/src/index.ts"),
        ...process.argv.slice(2),
      ];
  const result = spawnSync(runtime, args, {
    stdio: "inherit",
    shell: false,
    timeout: timeoutSeconds * 1000,
    env: {
      ...process.env,
      PATH: path.dirname(runtime) + path.delimiter + (process.env.PATH ?? ""),
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
