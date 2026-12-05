import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { AUTHORING_HELP } from "../../../tools/quillbind/packages/cli/src/commands/authoring.ts";
import { EPUB_HELP } from "../../../tools/quillbind/packages/cli/src/commands/epub.ts";
import { MANGA_HELP } from "../../../tools/quillbind/packages/cli/src/commands/manga.ts";
import { METADATA_HELP } from "../../../tools/quillbind/packages/cli/src/commands/metadata.ts";
import { NOVEL_HELP } from "../../../tools/quillbind/packages/cli/src/commands/novel.ts";
import { PDF_HELP } from "../../../tools/quillbind/packages/cli/src/commands/pdf.ts";
import { TRANSLATE_HELP } from "../../../tools/quillbind/packages/cli/src/commands/translate.ts";
import { REPO_ROOT, SKILL_DIR } from "./support.ts";

// An installed skill exposes the runtime only through this launcher; `quillbind` is not on PATH.
const BARE =
  /(?:^|[`\s])quillbind\s+(?:epub|pdf|metadata|manga|novel|init|doctor|inspect|build|preview|preflight|validate|qa|schema|formats|taxonomy|version)\b/u;

const SUBCOMMAND_REF =
  /(?:scripts\/quillbind\.ts\s+|`)(epub|pdf|metadata|manga|novel|taxonomy)\s+([a-z][a-z0-9-]*)(?![*\w-])/gu;

async function collectMarkdownFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectMarkdownFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(full);
    }
  }
  return files.sort();
}

function liveSubcommands(): Set<string> {
  const lines = [
    ...AUTHORING_HELP.setup,
    ...AUTHORING_HELP.workflow,
    ...AUTHORING_HELP.info,
    ...NOVEL_HELP,
    ...METADATA_HELP,
    ...EPUB_HELP.core,
    ...EPUB_HELP.transform,
    ...MANGA_HELP,
    ...TRANSLATE_HELP,
    ...PDF_HELP,
  ];
  const valid = new Set<string>();
  const re =
    /^\s*(?:quillbind\s+)?(epub|pdf|metadata|manga|novel|taxonomy)\s+([a-z][a-z0-9-|]*)/u;
  for (const line of lines) {
    const match = re.exec(line);
    if (!match) continue;
    for (const sub of match[2]!.split("|")) {
      if (sub) valid.add(`${match[1]} ${sub}`);
    }
  }
  return valid;
}

describe("documented runtime commands", () => {
  it("uses the installed launcher rather than bare quillbind commands", async () => {
    const offenders: string[] = [];
    for (const filePath of await collectMarkdownFiles(SKILL_DIR)) {
      const lines = (await fs.readFile(filePath, "utf8")).split(/\r?\n/u);
      lines.forEach((line, index) => {
        // Setup inside the runtime checkout legitimately runs `pnpm quillbind`.
        if (BARE.test(line.replaceAll("pnpm quillbind", ""))) {
          offenders.push(
            `${path.relative(REPO_ROOT, filePath)}:${index + 1}: ${line.trim()}`,
          );
        }
      });
    }
    expect(
      offenders,
      `Use node <skill-directory>/scripts/quillbind.ts:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  it("only documents quillbind subcommands that exist in the live CLI", async () => {
    const valid = liveSubcommands();
    expect(valid.size).toBeGreaterThan(40);
    const missing: string[] = [];
    for (const filePath of await collectMarkdownFiles(SKILL_DIR)) {
      const lines = (await fs.readFile(filePath, "utf8")).split(/\r?\n/u);
      lines.forEach((line, index) => {
        for (const match of line.matchAll(SUBCOMMAND_REF)) {
          const pair = `${match[1]} ${match[2]}`;
          if (!valid.has(pair)) {
            missing.push(
              `${path.relative(REPO_ROOT, filePath)}:${index + 1}: ${pair}`,
            );
          }
        }
      });
    }
    expect(
      missing,
      `Documented subcommands missing from live CLI:\n${missing.join("\n")}`,
    ).toEqual([]);
  });
});
