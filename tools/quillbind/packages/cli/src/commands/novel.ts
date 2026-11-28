import { fetchNovelBook, inspectNovel } from "@quillbind/core";
import { fail } from "@quillbind/core/errors";
import {
  qaOptions,
  required,
  type CliContext,
  type CommandResult,
} from "../args.js";

export const NOVEL_HELP = [
  "quillbind novel inspect <book-url>",
  "quillbind novel fetch <book-url> [--output new-directory] [--volumes 1-3,5] [--split-volumes] [--prepare-only]",
] as const;

export async function runNovelCommand(ctx: CliContext): Promise<CommandResult> {
  const { values, positionals, subcommand, third, jsonMode, signal } = ctx;
  if (positionals.length > 3)
    fail("ARGUMENT_CONFLICT", "novel accepts exactly one book URL");
  if (values.delay !== undefined && !/^\d+$/.test(values.delay))
    fail("NOVEL_OPTIONS", "--delay must be an integer number of milliseconds");
  if (
    [
      values.online,
      values.theme,
      values.plan,
      values.from,
      values.config,
      values.summary,
      values.purpose,
      values.reports,
      values.jobs,
    ].some((value) => value !== undefined)
  )
    fail("ARGUMENT_CONFLICT", "This option does not apply to novel collection");
  const network = {
    signal,
    delayMs: values.delay === undefined ? undefined : Number(values.delay),
    token: process.env.QUILLBIND_LIGHTNOVEL_TOKEN,
  };
  if (subcommand === "inspect") {
    if (
      [
        values.output,
        values.volumes,
        values["split-volumes"],
        values["prepare-only"],
        values.title,
        values.author,
        values.description,
        values.language,
      ].some((value) => value !== undefined)
    )
      fail(
        "ARGUMENT_CONFLICT",
        "novel inspect accepts a book URL and --delay; output/volume/metadata options belong to novel fetch",
      );
    return {
      output: await inspectNovel(required(third, "book URL"), network),
    };
  }
  if (subcommand === "fetch") {
    return {
      output: await fetchNovelBook(required(third, "book URL"), {
        ...network,
        output: values.output,
        volumes: values.volumes,
        splitVolumes: values["split-volumes"],
        prepareOnly: values["prepare-only"],
        title: values.title,
        authors: values.author,
        description: values.description,
        language: values.language,
        qa: qaOptions(values["qa-coverage"]),
        onProgress: jsonMode
          ? undefined
          : (message) => {
              process.stderr.write(message + "\n");
            },
      }),
    };
  }
  fail("COMMAND_UNKNOWN", "Use novel inspect or novel fetch");
}
