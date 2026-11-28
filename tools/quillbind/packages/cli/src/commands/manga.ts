import { packageManga } from "@quillbind/core";
import { fail } from "@quillbind/core/errors";
import { readJson } from "@quillbind/core/json";
import { required, type CliContext, type CommandResult } from "../args.js";

export const MANGA_HELP = [
  "quillbind manga package <scan-directory|file.zip|file.cbz> --bookwalker LOCK.json --output volume.cbz [--page-order ORDER.json] [--reading-direction rtl|ltr]",
] as const;

export async function runMangaCommand(ctx: CliContext): Promise<CommandResult> {
  const { values, subcommand, third, signal } = ctx;
  if (subcommand !== "package") fail("COMMAND_UNKNOWN", "Use manga package");
  return {
    output: await packageManga(required(third, "scan directory or archive"), {
      output: required(values.output, "--output"),
      bookwalker: required(values.bookwalker, "--bookwalker"),
      order: values["page-order"]
        ? await readJson<string[]>(values["page-order"])
        : undefined,
      direction: values["reading-direction"] as "rtl" | "ltr" | undefined,
      signal,
    }),
  };
}
