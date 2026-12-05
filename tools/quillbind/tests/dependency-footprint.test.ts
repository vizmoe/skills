import { expect, it } from "vitest";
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
