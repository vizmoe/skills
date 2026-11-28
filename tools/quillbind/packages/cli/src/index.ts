#!/usr/bin/env node
import { VERSION } from "@quillbind/core";
import { fail } from "@quillbind/core/errors";
import { stable } from "@quillbind/core/json";
import {
  buildHelp,
  parseCliArgs,
  validateCrossCommandFlags,
  type CliContext,
  type CommandResult,
} from "./args.js";
import {
  AUTHORING_HELP,
  isAuthoringCommand,
  runAuthoringCommand,
} from "./commands/authoring.js";
import { EPUB_HELP, runEpubCommand } from "./commands/epub.js";
import { MANGA_HELP, runMangaCommand } from "./commands/manga.js";
import { METADATA_HELP, runMetadataCommand } from "./commands/metadata.js";
import { NOVEL_HELP, runNovelCommand } from "./commands/novel.js";
import { PDF_HELP, runPdfCommand } from "./commands/pdf.js";
import { TRANSLATE_HELP } from "./commands/translate.js";
import { formatHuman } from "./human.js";

const HELP = buildHelp([
  ...AUTHORING_HELP.setup,
  ...NOVEL_HELP,
  ...METADATA_HELP,
  ...AUTHORING_HELP.workflow,
  ...EPUB_HELP.core,
  ...MANGA_HELP,
  ...EPUB_HELP.transform,
  ...TRANSLATE_HELP,
  ...PDF_HELP,
  ...EPUB_HELP.readingRepair,
  ...AUTHORING_HELP.info,
]);

async function dispatch(ctx: CliContext): Promise<CommandResult> {
  const { command } = ctx;
  if (isAuthoringCommand(command)) return runAuthoringCommand(ctx, command);
  switch (command ?? "") {
    case "novel":
      return runNovelCommand(ctx);
    case "metadata":
      return runMetadataCommand(ctx);
    case "manga":
      return runMangaCommand(ctx);
    case "epub":
      return runEpubCommand(ctx);
    case "pdf":
      return runPdfCommand(ctx);
    default:
      fail("COMMAND_UNKNOWN", `Unknown command: ${command}`);
  }
}

function writeSuccess(
  command: string | undefined,
  result: CommandResult,
  jsonMode: boolean,
): void {
  const { output, humanOutput } = result;
  if (jsonMode) process.stdout.write(stable(output));
  else if (humanOutput) process.stderr.write(humanOutput);
  else if (
    output &&
    typeof output === "object" &&
    "reports" in output &&
    "artifact" in output
  ) {
    const release = output as {
      artifact: { path: string; sha256: string };
      reports: { summaryMarkdown: string };
    };
    process.stderr.write(
      `Released: ${release.artifact.path}\nSHA-256: ${release.artifact.sha256}\nSummary: ${release.reports.summaryMarkdown}\n`,
    );
  } else process.stderr.write(formatHuman(command ?? "quillbind", output));
  if (
    output &&
    typeof output === "object" &&
    "status" in output &&
    output.status === "fail"
  )
    process.exitCode = 1;
}

const abort = new AbortController();
process.once("SIGINT", () => abort.abort());
process.once("SIGTERM", () => abort.abort());
let jsonMode = process.argv.includes("--json");

try {
  const { values, positionals } = parseCliArgs();
  jsonMode = !!values.json;
  const [command, subcommand, third] = positionals;
  const parsedTheme = validateCrossCommandFlags(values, command, subcommand);
  let result: CommandResult;
  if (values.help || (!command && !values.version)) {
    if (jsonMode) result = { output: { version: VERSION, help: HELP } };
    else {
      process.stderr.write(HELP);
      process.exit(0);
    }
  } else if (values.version || command === "version") {
    result = { output: { version: VERSION } };
  } else {
    result = await dispatch({
      values,
      positionals,
      command,
      subcommand,
      third,
      parsedTheme,
      jsonMode,
      signal: abort.signal,
    });
  }
  writeSuccess(command, result, jsonMode);
} catch (error) {
  const e = error as Error & {
    code?: string;
    details?: unknown;
    reports?: unknown;
  };
  const output = {
    status: "fail",
    code: e.code ?? "QUILLBIND_ERROR",
    message: e.message,
    details: e.details,
    reports: e.reports,
  };
  if (jsonMode) process.stdout.write(stable(output));
  else process.stderr.write(formatHuman("quillbind", output));
  process.exitCode = 1;
}
