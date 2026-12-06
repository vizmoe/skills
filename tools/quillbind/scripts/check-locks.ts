import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";

interface ToolsLock {
  node: string;
  pnpm: string;
  playwright: string;
  ace: string;
}

interface PackageManifest {
  engines?: { node?: string };
  packageManager?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface DependencyLedger {
  packages: Array<{
    name: string;
    version: string;
    integrity?: string;
  }>;
}

interface StandardsRegistry {
  schemaVersion: number;
  target: string;
  checkedAt: string;
  sources: Array<{
    id: string;
    title: string;
    url: string;
    status: string;
    publishedAt: string | null;
    checkedAt?: string;
  }>;
}

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string): Promise<string> =>
  fs.readFile(path.join(root, file), "utf8");
const readJson = async <T>(file: string): Promise<T> =>
  JSON.parse(await read(file)) as T;

const tools = await readJson<ToolsLock>("standards/tools.lock.json");
const workspace = await readJson<PackageManifest>("package.json");
const core = await readJson<PackageManifest>("packages/core/package.json");
const cli = await readJson<PackageManifest>("packages/cli/package.json");
const dependencies = await readJson<DependencyLedger>(
  "standards/dependencies.lock.json",
);

assert.equal(
  (await read(".node-version")).trim(),
  tools.node,
  ".node-version drifted from tools lock",
);
assert.equal(workspace.engines?.node, tools.node, "Node engine drifted");
assert.equal(
  workspace.packageManager,
  `pnpm@${tools.pnpm}`,
  "pnpm pin drifted",
);
assert.equal(
  workspace.devDependencies?.["@playwright/test"],
  tools.playwright,
  "Browser test version drifted",
);
assert.equal(
  core.dependencies?.["@playwright/test"],
  tools.playwright,
  "Browser runtime version drifted",
);
assert.equal(
  core.dependencies?.["@daisy/ace-cli"],
  tools.ace,
  "Ace version drifted",
);

const docker = await read("Dockerfile.qa");
assert.equal(
  /^FROM node:([^-]+)/m.exec(docker)?.[1],
  tools.node,
  "Node container pin drifted",
);
assert.equal(
  /^FROM mcr\.microsoft\.com\/playwright:v([^-]+)/m.exec(docker)?.[1],
  tools.playwright,
  "Playwright container pin drifted",
);
assert.equal(
  /npm install --global pnpm@([\d.]+)/.exec(docker)?.[1],
  tools.pnpm,
  "Container pnpm pin drifted",
);

for (const manifest of [workspace, core, cli]) {
  for (const [name, specifier] of Object.entries({
    ...manifest.dependencies,
    ...manifest.devDependencies,
  })) {
    if (specifier.startsWith("workspace:")) continue;
    const alias = /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/.exec(specifier);
    const actualName = alias?.[1] ?? name;
    const version = alias?.[2] ?? specifier;
    assert.match(
      version,
      /^\d+\.\d+\.\d+$/,
      `${name} must have an exact stable version`,
    );
    assert.ok(
      dependencies.packages.some(
        (entry) =>
          entry.name === actualName &&
          entry.version === version &&
          entry.integrity?.startsWith("sha512-"),
      ),
      `${actualName}@${version} missing from dependency integrity ledger`,
    );
  }
}

// Temporary compiler/API split; migration and removal criteria are in docs/development.md.
const compilerVersion = "7.0.2";
const lintApiVersion = "6.0.3";
const require = createRequire(import.meta.url);
for (const [alias, name, version] of [
  ["@typescript/native", "typescript", compilerVersion],
  ["typescript", "@typescript/typescript6", "6.0.2"],
] as const) {
  assert.equal(
    workspace.devDependencies?.[alias],
    `npm:${name}@${version}`,
    `${alias} TypeScript alias drifted; review the compiler/API transition`,
  );
  const installed = require(`${alias}/package.json`) as {
    name: string;
    version: string;
  };
  assert.equal(installed.name, name, `${alias} resolves to the wrong package`);
  assert.equal(
    installed.version,
    version,
    `${alias} installed version drifted`,
  );
}
// The compatibility package re-exports a separately locked TypeScript 6 API.
assert.equal(
  (require("typescript") as { version: string }).version,
  lintApiVersion,
  "Lint TypeScript API version drifted",
);
const eslintRequire = createRequire(require.resolve("typescript-eslint"));
const estreeRequire = createRequire(
  eslintRequire.resolve("@typescript-eslint/typescript-estree"),
);
const projectServiceRequire = createRequire(
  estreeRequire.resolve("@typescript-eslint/project-service"),
);
assert.equal(
  projectServiceRequire.resolve("typescript"),
  require.resolve("typescript"),
  "ESLint projectService must resolve the pinned lint TypeScript API",
);
const compiler = await promisify(execFile)(
  path.join(root, "node_modules/.bin/tsc"),
  ["--version"],
  { encoding: "utf8", timeout: 10000 },
);
assert.equal(
  compiler.stdout.trim(),
  `Version ${compilerVersion}`,
  "tsc must resolve to the pinned native build compiler",
);

const registry = await readJson<StandardsRegistry>("standards/registry.json");
assert.match(
  registry.checkedAt,
  /^\d{4}-\d{2}-\d{2}$/,
  "standards/registry.json checkedAt must be an ISO date",
);
const seenSourceIds = new Set<string>();
const registeredUrls = new Set<string>();
for (const entry of registry.sources) {
  assert.ok(entry.id.trim().length > 0, "registry source id must be non-empty");
  assert.ok(
    !seenSourceIds.has(entry.id),
    `duplicate standards/registry.json source id: ${entry.id}`,
  );
  seenSourceIds.add(entry.id);
  assert.match(
    entry.url,
    /^https:\/\//,
    `registry source ${entry.id} must use an https:// URL`,
  );
  if (entry.checkedAt !== undefined) {
    assert.match(
      entry.checkedAt,
      /^\d{4}-\d{2}-\d{2}$/,
      `registry source ${entry.id} checkedAt must be an ISO date`,
    );
  }
  registeredUrls.add(entry.url);
}
const citedFiles = [
  "packages/core/src/standards.ts",
  "packages/core/src/compatibility.ts",
];
const citedSources = await Promise.all(
  citedFiles.map(async (codeFile) => [codeFile, await read(codeFile)] as const),
);
for (const [codeFile, source] of citedSources) {
  for (const match of source.matchAll(/https:\/\/[^\s"'`]+/gu)) {
    assert.ok(
      registeredUrls.has(match[0]),
      `${codeFile} cites unregistered standard URL ${match[0]}; record it in standards/registry.json`,
    );
  }
}

process.stdout.write(
  `Runtime, container and direct-dependency pins agree; tsc ${compilerVersion}, lint API ${lintApiVersion}, ${registry.sources.length} registered standards.\n`,
);
