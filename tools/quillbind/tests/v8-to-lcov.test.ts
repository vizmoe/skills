import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  convertV8DirToLcov,
  mapV8UrlToRepoRelative,
} from "../scripts/v8-to-lcov.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

it("maps repo and installed skill URLs and converts nested V8 coverage ranges to LCOV", async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "v8-lcov-repo-"));
  const v8Dir = await fs.mkdtemp(path.join(os.tmpdir(), "v8-lcov-data-"));
  roots.push(repo, v8Dir);

  const scriptRel = "skills/quillbind/scripts/sample.ts";
  const scriptPath = path.join(repo, scriptRel);
  await fs.mkdir(path.dirname(scriptPath), { recursive: true });
  const source = [
    "// header comment",
    "export function demo(flag: boolean): number {",
    "  if (flag) {",
    "    return 1;",
    "  }",
    "  return 2;",
    "}",
    "",
  ].join("\n");
  await fs.writeFile(scriptPath, source, "utf8");

  const installedUrl = pathToFileURL(
    path.join(
      os.tmpdir(),
      "temp-copy/.agents/skills/quillbind/scripts/sample.ts",
    ),
  ).href;
  expect(mapV8UrlToRepoRelative(installedUrl, repo)).toBe(scriptRel);
  expect(
    mapV8UrlToRepoRelative(
      pathToFileURL(path.join(repo, "tools/quillbind/tests/foo.test.ts")).href,
      repo,
    ),
  ).toBeNull();
  expect(
    mapV8UrlToRepoRelative(
      pathToFileURL(path.join(repo, "tools/quillbind/packages/core/src/x.ts"))
        .href,
      repo,
    ),
  ).toBeNull();
  expect(
    mapV8UrlToRepoRelative(
      pathToFileURL(
        path.join(repo, "tools/quillbind/packages/cli/src/index.ts"),
      ).href,
      repo,
    ),
  ).toBeNull();
  expect(
    mapV8UrlToRepoRelative(
      pathToFileURL(path.join(repo, "tools/quillbind/scripts/check-locks.ts"))
        .href,
      repo,
    ),
  ).toBe("tools/quillbind/scripts/check-locks.ts");

  const return1Start = source.indexOf("    return 1;");
  const return1End = return1Start + "    return 1;".length;
  await fs.writeFile(
    path.join(v8Dir, "coverage-1.json"),
    JSON.stringify({
      result: [
        {
          url: installedUrl,
          functions: [
            {
              ranges: [
                { startOffset: 0, endOffset: source.length, count: 1 },
                { startOffset: return1Start, endOffset: return1End, count: 0 },
              ],
            },
          ],
        },
      ],
    }),
    "utf8",
  );

  const outLcov = path.join(repo, "out/subprocess.lcov.info");
  const summary = await convertV8DirToLcov({
    v8Dir,
    outputPath: outLcov,
    repoRoot: repo,
  });
  expect(summary.fileCount).toBe(1);
  expect(summary.totalLines).toBe(6);
  expect(summary.coveredLines).toBe(5);

  const lcov = await fs.readFile(outLcov, "utf8");
  expect(lcov).toContain(`SF:${scriptRel}`);
  expect(lcov).toContain("DA:2,1");
  expect(lcov).toContain("DA:4,0");
  expect(lcov).toContain("DA:6,1");
  expect(lcov).toContain("LF:6");
  expect(lcov).toContain("LH:5");
});
