import {
  buildBook,
  conversionTarget,
  doctor,
  formatInspection,
  formats,
  initBook,
  inspectEpub,
  inspectionSummary,
  preflightBook,
  prepareBook,
  previewBook,
  readZhconvertGlossaryFile,
  runQa,
  schemaJson,
  taxonomy,
  validateEpub,
} from "@quillbind/core";
import { fail } from "@quillbind/core/errors";
import {
  parseTheme,
  qaOptions,
  required,
  type CliContext,
  type CommandResult,
} from "../args.js";

export const AUTHORING_HELP = {
  setup: [
    "quillbind init <directory> [--theme literature|technical]",
    "quillbind init <new-directory> --from <source-directory> --config <book.yaml>",
    "quillbind doctor",
  ],
  workflow: [
    "quillbind preflight <book-directory> [--qa-coverage full|stratified]",
    "quillbind build <book-directory> [--to china|simplified|traditional|taiwan|hongkong] [--glossary FILE] [--online]",
    "quillbind preview <book-directory> [--to TARGET] [--glossary FILE] [--online]",
    "quillbind inspect <file.epub> [--summary]",
    "quillbind validate|qa <file.epub>",
  ],
  info: [
    "quillbind taxonomy list|explain [tag]",
    "quillbind schema|formats|version",
  ],
} as const;

const AUTHORING_COMMAND_LIST = [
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
] as const;

export type AuthoringCommand = (typeof AUTHORING_COMMAND_LIST)[number];

const AUTHORING_COMMAND_SET: ReadonlySet<string> = new Set(
  AUTHORING_COMMAND_LIST,
);

export function isAuthoringCommand(
  command: string | undefined,
): command is AuthoringCommand {
  return command !== undefined && AUTHORING_COMMAND_SET.has(command);
}

export async function runAuthoringCommand(
  ctx: CliContext,
  command: AuthoringCommand,
): Promise<CommandResult> {
  const { values, subcommand, third, signal } = ctx;
  switch (command) {
    case "init": {
      const theme = parseTheme(values.theme);
      if (values.from || values.config) {
        if (values.theme)
          fail(
            "ARGUMENT_CONFLICT",
            "Set the theme in --config when importing sources",
          );
        return {
          output: await prepareBook(
            required(subcommand, "directory"),
            required(values.from, "--from source directory"),
            required(values.config, "--config book.yaml"),
          ),
        };
      }
      return {
        output: await initBook(required(subcommand, "directory"), { theme }),
      };
    }
    case "doctor":
      return { output: await doctor() };
    case "preflight":
      return {
        output: await preflightBook(required(subcommand, "book directory"), {
          qa: qaOptions(values["qa-coverage"]),
        }),
      };
    case "build":
    case "preview": {
      const glossary = values.glossary
        ? await readZhconvertGlossaryFile(values.glossary)
        : undefined;
      if (glossary && !values.to) {
        fail("ARGUMENT_REQUIRED", "--glossary requires --to TARGET");
      }
      return {
        output: await (command === "preview" ? previewBook : buildBook)(
          required(subcommand, "book directory"),
          {
            signal,
            online: values.online,
            qa: qaOptions(values["qa-coverage"]),
            ...(values.to
              ? {
                  conversion: {
                    target: conversionTarget(values.to),
                    ...(glossary ? { glossary } : {}),
                  },
                }
              : {}),
          },
        ),
      };
    }
    case "validate":
      return {
        output: await validateEpub(required(subcommand, "EPUB file"), {
          reports: values.reports,
          signal,
        }),
      };
    case "qa":
      return {
        output: await runQa(required(subcommand, "EPUB file"), {
          ...qaOptions(values["qa-coverage"]),
          reports: values.reports,
          signal,
        }),
      };
    case "inspect": {
      const inspection = await inspectEpub(required(subcommand, "EPUB file"));
      return {
        output: values.summary ? inspectionSummary(inspection) : inspection,
        humanOutput: formatInspection(inspection),
      };
    }
    case "taxonomy": {
      const data = await taxonomy();
      if (subcommand === "list") return { output: data };
      if (subcommand === "explain") {
        const match = data.subjects.find((t) => t.id === third);
        if (!match) return fail("UNKNOWN_TAG", third ?? "Specify a tag");
        return { output: match };
      }
      return fail("COMMAND_UNKNOWN", "Use taxonomy list or explain");
    }
    case "schema":
      return { output: schemaJson() };
    case "formats":
      return { output: formats };
  }
}
