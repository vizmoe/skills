import { VERSION } from "@quillbind/core/runtime";
import { fail } from "@quillbind/core/errors";
import { stable } from "@quillbind/core/json";
import {
  buildHelp,
  parseCliArgs,
  validateCrossCommandFlags,
  type CliContext,
  type CliValues,
  type CommandResult,
} from "./args.js";
import { formatHuman } from "./human.js";

export interface CliIo {
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly signal?: AbortSignal;
}

interface ResolvedIo {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
}

export async function loadFullHelp(): Promise<string> {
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

function formatCompactRangeList(pages: readonly unknown[]): string {
  const nums = [
    ...new Set(pages.filter((n): n is number => typeof n === "number")),
  ].sort((a, b) => a - b);
  if (nums.length === 0) return "";
  const ranges: string[] = [];
  let start = nums[0]!;
  let prev = start;
  for (let i = 1; i < nums.length; i++) {
    const cur = nums[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(",");
}

function isFlaggedPdfCheckPage(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const rec = entry as Record<string, unknown>;
  const errors = Array.isArray(rec.errors) ? rec.errors.length : 0;
  const warnings = Array.isArray(rec.warnings) ? rec.warnings.length : 0;
  return errors > 0 || warnings > 0;
}

function compactPdfField(
  record: Record<string, unknown>,
  key: string,
  item: unknown,
  out: Record<string, unknown>,
): boolean {
  if (!Array.isArray(item)) return false;
  if (record.operation === "pdf-check-spec" && key === "pages") {
    const flagged = item.filter(isFlaggedPdfCheckPage).map(compactPayload);
    out.cleanPageCount = item.length - flagged.length;
    out.flaggedPages = flagged;
    return true;
  }
  if (record.operation === "pdf-init-spec" && key === "unverifiedPages") {
    out.unverifiedPagesCount = item.length;
    out.unverifiedPageRanges = formatCompactRangeList(item);
    return true;
  }
  if (
    typeof record.pdfVersion === "string" &&
    (key === "pages" || key === "renderedPages" || key === "images")
  ) {
    out[`${key}Count`] = item.length;
    return true;
  }
  return false;
}

export function compactPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactPayload);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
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
    if (compactPdfField(record, key, item, out)) continue;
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

function isReleaseOutput(output: unknown): output is {
  artifact: { path: string; sha256: string };
  reports: { summaryMarkdown: string };
} {
  return (
    Boolean(output) &&
    typeof output === "object" &&
    "reports" in (output as Record<string, unknown>) &&
    "artifact" in (output as Record<string, unknown>)
  );
}

function isFailedOutput(output: unknown): boolean {
  return (
    Boolean(output) &&
    typeof output === "object" &&
    "status" in (output as Record<string, unknown>) &&
    (output as { status?: unknown }).status === "fail"
  );
}

function writeSuccess(args: {
  command: string | undefined;
  result: CommandResult;
  jsonMode: boolean;
  compactMode: boolean;
  io: ResolvedIo;
}): number {
  const { command, result, jsonMode, compactMode, io } = args;
  const { output, humanOutput } = result;
  if (jsonMode) {
    io.stdout(
      compactMode
        ? `${JSON.stringify(compactPayload(output))}\n`
        : stable(output),
    );
  } else if (humanOutput) {
    io.stderr(humanOutput);
  } else if (isReleaseOutput(output)) {
    io.stderr(
      `Released: ${output.artifact.path}\nSHA-256: ${output.artifact.sha256}\nSummary: ${output.reports.summaryMarkdown}\n`,
    );
  } else {
    io.stderr(formatHuman(command ?? "quillbind", output));
  }
  return isFailedOutput(output) ? 1 : 0;
}

function writeCliError(
  error: unknown,
  jsonMode: boolean,
  io: ResolvedIo,
): number {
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
  if (jsonMode) io.stdout(stable(output));
  else io.stderr(formatHuman("quillbind", output));
  return 1;
}

async function resolveCommandResult(args: {
  values: CliValues;
  positionals: string[];
  jsonMode: boolean;
  signal: AbortSignal;
  io: ResolvedIo;
}): Promise<CommandResult | null> {
  const { values, positionals, jsonMode, signal, io } = args;
  const [command, subcommand, third] = positionals;
  const parsedTheme = validateCrossCommandFlags(values, command, subcommand);
  if (values.help || (!command && !values.version)) {
    const help = await loadFullHelp();
    if (jsonMode) return { output: { version: VERSION, help } };
    io.stderr(help);
    return null;
  }
  if (values.version || command === "version") {
    return { output: { version: VERSION } };
  }
  return dispatch({
    values,
    positionals,
    command,
    subcommand,
    third,
    parsedTheme,
    jsonMode,
    signal,
  });
}

export async function runCli(argv?: string[], io?: CliIo): Promise<number> {
  const resolvedIo: ResolvedIo = {
    stdout:
      io?.stdout ??
      ((chunk: string) => {
        process.stdout.write(chunk);
      }),
    stderr:
      io?.stderr ??
      ((chunk: string) => {
        process.stderr.write(chunk);
      }),
  };
  const ownedAbort = io?.signal ? undefined : new AbortController();
  const signal = io?.signal ?? ownedAbort!.signal;
  const onSignal = () => ownedAbort?.abort();
  if (ownedAbort) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }
  const rawArgv = argv ?? process.argv.slice(2);
  let jsonMode = rawArgv.includes("--json");

  try {
    const { values, positionals } = parseCliArgs(argv);
    jsonMode = !!values.json;
    const result = await resolveCommandResult({
      values,
      positionals,
      jsonMode,
      signal,
      io: resolvedIo,
    });
    if (!result) return 0;
    return writeSuccess({
      command: positionals[0],
      result,
      jsonMode,
      compactMode: !!values.compact,
      io: resolvedIo,
    });
  } catch (error) {
    return writeCliError(error, jsonMode, resolvedIo);
  } finally {
    if (ownedAbort) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }
}
