#!/usr/bin/env node
import { VERSION } from "@quillbind/core/runtime";
import { fail } from "@quillbind/core/errors";
import { stable } from "@quillbind/core/json";
import {
  buildHelp,
  parseCliArgs,
  validateCrossCommandFlags,
  type CliContext,
  type CommandResult,
} from "./args.js";
import { formatHuman } from "./human.js";

async function loadFullHelp(): Promise<string> {
  const [
    { AUTHORING_HELP },
    { EPUB_HELP },
    { MANGA_HELP },
    { METADATA_HELP },
    { NOVEL_HELP },
    { PDF_HELP },
    { TRANSLATE_HELP },
  ] = await Promise.all([
    import("./commands/authoring.js"),
    import("./commands/epub.js"),
    import("./commands/manga.js"),
    import("./commands/metadata.js"),
    import("./commands/novel.js"),
    import("./commands/pdf.js"),
    import("./commands/translate.js"),
  ]);
  return buildHelp([
    ...AUTHORING_HELP.setup,
    ...NOVEL_HELP,
    ...METADATA_HELP,
    ...AUTHORING_HELP.workflow,
    ...EPUB_HELP.core,
    ...MANGA_HELP,
    ...EPUB_HELP.transform,
    ...TRANSLATE_HELP,
    ...PDF_HELP,
    ...AUTHORING_HELP.info,
  ]);
}

const AUTHORING_COMMANDS = new Set([
  "init",
  "doctor",
  "preflight",
  "build",
  "preview",
  "validate",
  "qa",
  "inspect",
  "taxonomy",
  "schema",
  "formats",
]);

function compactPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactPayload);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (
      (key === "preserved" ||
        key === "unchangedResources" ||
        key === "references") &&
      Array.isArray(item)
    ) {
      out[`${key}Count`] = item.length;
      continue;
    }
    if (key === "cases" && Array.isArray(item)) {
      out.casesCount = item.length;
      continue;
    }
    out[key] = compactPayload(item);
  }
  return out;
}

async function runFastInspect(ctx: CliContext): Promise<CommandResult> {
  const { command, subcommand, third, values } = ctx;
  const file = command === "inspect" ? subcommand : third;
  if (!file) fail("ARGUMENT_REQUIRED", "Missing EPUB file");
  const [{ inspectEpub }, { formatInspection, inspectionSummary }] =
    await Promise.all([
      import("@quillbind/core/validate"),
      import("@quillbind/core/inspection"),
    ]);
  const inspection = await inspectEpub(file);
  return {
    output:
      values.summary || values.compact
        ? inspectionSummary(inspection)
        : inspection,
    humanOutput: formatInspection(inspection),
  };
}

async function runFastValidate(ctx: CliContext): Promise<CommandResult> {
  if (!ctx.subcommand) fail("ARGUMENT_REQUIRED", "Missing EPUB file");
  const { validateEpub } = await import("@quillbind/core/validate");
  return {
    output: await validateEpub(ctx.subcommand, {
      reports: ctx.values.reports,
      signal: ctx.signal,
    }),
  };
}

async function dispatch(ctx: CliContext): Promise<CommandResult> {
  const { command, subcommand } = ctx;
  // Fast lightweight paths that avoid importing heavy Playwright/Shiki/Sharp/MathJax bundles.
  if (
    command === "inspect" ||
    (command === "epub" && subcommand === "inspect")
  ) {
    return runFastInspect(ctx);
  }
  if (command === "validate") {
    return runFastValidate(ctx);
  }
  if (command && AUTHORING_COMMANDS.has(command)) {
    const { isAuthoringCommand, runAuthoringCommand } =
      await import("./commands/authoring.js");
    if (isAuthoringCommand(command)) return runAuthoringCommand(ctx, command);
  }
  switch (command ?? "") {
    case "novel": {
      const { runNovelCommand } = await import("./commands/novel.js");
      return runNovelCommand(ctx);
    }
    case "metadata": {
      const { runMetadataCommand } = await import("./commands/metadata.js");
      return runMetadataCommand(ctx);
    }
    case "manga": {
      const { runMangaCommand } = await import("./commands/manga.js");
      return runMangaCommand(ctx);
    }
    case "epub": {
      const { runEpubCommand } = await import("./commands/epub.js");
      return runEpubCommand(ctx);
    }
    case "pdf": {
      const { runPdfCommand } = await import("./commands/pdf.js");
      return runPdfCommand(ctx);
    }
    default:
      fail("COMMAND_UNKNOWN", `Unknown command: ${command}`);
  }
}

function writeSuccess(
  command: string | undefined,
  result: CommandResult,
  jsonMode: boolean,
  compactMode: boolean,
): void {
  const { output, humanOutput } = result;
  if (jsonMode) {
    if (compactMode) {
      process.stdout.write(JSON.stringify(compactPayload(output)) + "\n");
    } else {
      process.stdout.write(stable(output));
    }
  } else if (humanOutput) process.stderr.write(humanOutput);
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
  const compactMode = !!values.compact;
  const [command, subcommand, third] = positionals;
  const parsedTheme = validateCrossCommandFlags(values, command, subcommand);
  let result: CommandResult;
  if (values.help || (!command && !values.version)) {
    const help = await loadFullHelp();
    if (jsonMode) result = { output: { version: VERSION, help } };
    else {
      process.stderr.write(help);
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
  writeSuccess(command, result, jsonMode, compactMode);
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
