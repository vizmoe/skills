import { expect, it } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { repoRoot } from "../packages/core/src/runtime.js";

const INSTALL_STEP = "RUN node --import tsx scripts/install-tools.ts";
const FONTS_STEP = "RUN node scripts/install-qa-fonts.ts";
const REPO_PREFIX = "tools/quillbind/";

async function importClosure(entry: string): Promise<Set<string>> {
  const seen = new Set<string>();
  const visit = async (file: string): Promise<void> => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = await fs.readFile(path.join(repoRoot, file), "utf8");
    for (const match of source.matchAll(
      /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["'](\.{1,2}\/[^"']+)["']/gu,
    )) {
      const target = path.posix
        .normalize(path.posix.join(path.posix.dirname(file), match[1]!))
        .replace(/\.js$/u, ".ts");
      await visit(target);
    }
  };
  await visit(entry);
  return seen;
}

function copySources(lines: string[]): string[] {
  return lines.flatMap((line) => {
    const words = line.trim().split(/\s+/u);
    if (words[0] !== "COPY" || words.some((w) => w.startsWith("--from")))
      return [];
    return words.slice(1, -1);
  });
}

it("keeps core source out of the QA image until the pinned tool layers are built", async () => {
  const lines = (
    await fs.readFile(path.join(repoRoot, "Dockerfile.qa"), "utf8")
  ).split(/\r?\n/u);
  const installAt = lines.findIndex((line) => line.trim() === INSTALL_STEP);
  const fontsAt = lines.findIndex((line) => line.trim().startsWith(FONTS_STEP));
  expect(installAt, "install-tools step present").toBeGreaterThan(0);
  expect(fontsAt, "qa-fonts step present").toBeGreaterThan(0);

  const closure = await importClosure("scripts/install-tools.ts");
  const needed = [...closure].filter((file) => file.startsWith("packages/"));
  const lastToolStep = Math.max(installAt, fontsAt);
  const early = copySources(lines.slice(0, lastToolStep)).map((source) =>
    source.startsWith(REPO_PREFIX) ? source.slice(REPO_PREFIX.length) : source,
  );

  const extraneous = early.filter(
    (source) =>
      source.startsWith("packages/") &&
      !source.endsWith("/package.json") &&
      !closure.has(source),
  );
  expect(
    extraneous,
    "Copying more of packages/ before the tool layers invalidates their cache on unrelated source edits",
  ).toEqual([]);

  const beforeInstall = new Set(
    copySources(lines.slice(0, installAt)).map((source) =>
      source.startsWith(REPO_PREFIX)
        ? source.slice(REPO_PREFIX.length)
        : source,
    ),
  );
  expect(
    needed.filter((file) => !beforeInstall.has(file)),
    "install-tools imports files that are not copied before it runs",
  ).toEqual([]);
});
