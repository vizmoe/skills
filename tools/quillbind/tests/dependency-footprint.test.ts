import { expect, it } from "vitest";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { repoRoot } from "../packages/core/src/runtime.js";
import { mathml } from "../packages/core/src/math.js";

const coreRequire = createRequire(
  path.join(repoRoot, "packages/core/package.json"),
);
const mathjaxRequire = createRequire(
  coreRequire.resolve("@mathjax/src/package.json"),
);

it("converts TeX to MathML without MathJax's output font package installed", () => {
  // TeX input + MathML serialization never loads output fonts; the 50 MiB font stays out of the install.
  expect(() =>
    mathjaxRequire.resolve("@mathjax/mathjax-newcm-font/package.json"),
  ).toThrow();
  const markup = mathml(String.raw`\frac{a}{b} + \sum_{i=1}^{n} x_i`, true);
  expect(markup).toMatch(/^<math alttext="\\frac\{a\}\{b\}/u);
  expect(markup).toMatch(/<mfrac[\s>]/u);
  expect(markup).toMatch(/<munderover[\s>]/u);
  expect(markup).not.toContain("<merror");
});

it("uses @daisy/ace-cli directly without installing Ace's unused Electron/HTTP server subtree", async () => {
  const pnpmDir = path.join(repoRoot, "node_modules/.pnpm");
  const entries = await fs.readdir(pnpmDir);
  for (const forbidden of [
    "electron@",
    "@daisy+ace-http@",
    "@daisy+ace-axe-runner-electron@",
    "express@",
    "lodash@",
    "multer@",
  ]) {
    expect(
      entries.some((name) => name.startsWith(forbidden)),
      `Unexpected unused package prefix in node_modules/.pnpm: ${forbidden}`,
    ).toBe(false);
  }
  expect(coreRequire.resolve("@daisy/ace-cli/bin/ace.js")).toMatch(
    /ace-cli\/bin\/ace\.js$/u,
  );
});

it("uses pnpm's shared global store instead of a per-checkout storeDir", async () => {
  const npmrc = await fs.readFile(path.join(repoRoot, ".npmrc"), "utf8");
  const workspace = await fs.readFile(
    path.join(repoRoot, "pnpm-workspace.yaml"),
    "utf8",
  );
  expect(npmrc).not.toMatch(/^\s*store-dir\s*=/mu);
  expect(workspace).not.toMatch(/^\s*storeDir\s*:/mu);
});
