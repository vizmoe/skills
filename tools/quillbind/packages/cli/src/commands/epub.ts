import {
  auditEpub,
  auditEpubAds,
  auditEpubText,
  auditFileSplit,
  checkNotes,
  conversionTarget,
  convertEpub,
  convertKindleToEpub,
  convertPdfToEpub,
  enrichEpub,
  formatInspection,
  horizontalizeEpub,
  inspectEpub,
  inspectionSummary,
  isKindlePath,
  isPdfPath,
  linkEpubNotes,
  readZhconvertGlossaryFile,
  repairDirectory,
  repairEpub,
  splitEpub,
} from "@quillbind/core";
import { fail } from "@quillbind/core/errors";
import { readJson } from "@quillbind/core/json";
import {
  assertOnlyOptions,
  required,
  type CliContext,
  type CommandResult,
} from "../args.js";
import { isTranslateSubcommand, runTranslateCommand } from "./translate.js";

export const EPUB_HELP = {
  core: [
    "quillbind epub inspect|audit <file.epub>",
    "quillbind epub audit-ads <file.epub> [--vision]",
    "quillbind epub audit-text <file.epub> [--include-review]",
    "quillbind epub split-plan <file.epub|file.mobi|file.azw3> --output plan.json",
    "quillbind epub split <file.epub|file.mobi|file.azw3> --plan plan.json --output new-directory",
    "quillbind epub check-notes <file.epub> [--execute-scripts] [--cases CASES.json] [--reports DIRECTORY]",
    "quillbind epub link-notes <file.epub> [--output linked.epub] [--plan plan.json] [--dry-run] [--reports DIRECTORY]",
    "quillbind epub repair <file.epub> --output repaired.epub [--reports DIRECTORY]",
    "quillbind epub repair-directory <directory> --output <directory> [--jobs 2]",
    "quillbind epub horizontalize <file.epub> --output horizontal.epub [--reports DIRECTORY]",
  ],
  transform: [
    "quillbind epub enrich <file.epub> --bookwalker LOCK.json --output enriched.epub",
    "quillbind epub convert <file.epub|file.mobi|file.azw3|file.pdf> [--theme literature|technical] [--spec SPEC.json] [--verification VER.json] [--render-manifest MANIFEST.json] [--to china|simplified|traditional|taiwan|hongkong] [--glossary FILE] [--keep-vertical] --output converted.epub [--online]",
  ],
} as const;

function assertSplitOptions(ctx: CliContext): void {
  const { values, positionals, subcommand } = ctx;
  if (subcommand !== "split-plan" && subcommand !== "split") return;
  const allowed = new Set([
    "json",
    "output",
    ...(subcommand === "split" ? ["plan"] : []),
  ]);
  assertOnlyOptions(
    values,
    positionals,
    3,
    allowed,
    "Local splitting accepts one EPUB, --output and --plan for application only",
  );
}

async function runConvertSubcommand(
  ctx: CliContext,
  file: string,
): Promise<CommandResult> {
  const { values, parsedTheme, signal } = ctx;
  if (parsedTheme && !isPdfPath(file) && !isKindlePath(file)) {
    fail(
      "ARGUMENT_CONFLICT",
      "--theme applies only to PDF or CSS-less Kindle conversions; existing EPUBs preserve their stylesheets",
    );
  }
  const glossary = values.glossary
    ? await readZhconvertGlossaryFile(values.glossary)
    : undefined;
  if (isPdfPath(file)) {
    return {
      output: await convertPdfToEpub(
        file,
        required(values.output, "--output"),
        {
          theme: parsedTheme,
          spec: values.spec,
          verification: values.verification,
          renderManifest: values["render-manifest"],
          to: values.to ? conversionTarget(values.to) : undefined,
          glossary,
          online: values.online,
          reports: values.reports,
          signal,
        },
      ),
    };
  }
  if (isKindlePath(file) && !values.to) {
    return {
      output: await convertKindleToEpub(file, {
        output: required(values.output, "--output"),
        theme: parsedTheme,
        reports: values.reports,
        signal,
      }),
    };
  }
  return {
    output: await convertEpub(file, {
      target: conversionTarget(required(values.to, "--to")),
      glossary,
      lockPath: values.lock,
      horizontalize: values["keep-vertical"] ? false : undefined,
      output: required(values.output, "--output"),
      theme: parsedTheme,
      signal,
      online: values.online,
    }),
  };
}

export async function runEpubCommand(ctx: CliContext): Promise<CommandResult> {
  const { values, subcommand, third, signal } = ctx;
  const file = required(third, "EPUB file");
  assertSplitOptions(ctx);
  if (isTranslateSubcommand(subcommand)) {
    return runTranslateCommand(ctx, subcommand, file);
  }
  switch (subcommand ?? "") {
    case "split-plan":
      return {
        output: await auditFileSplit(file, {
          output: required(values.output, "--output"),
        }),
      };
    case "split":
      return {
        output: await splitEpub(file, {
          plan: await readJson(required(values.plan, "--plan")),
          output: required(values.output, "--output"),
          signal,
        }),
      };
    case "repair-directory":
      return {
        output: await repairDirectory(file, {
          output: required(values.output, "--output"),
          jobs: values.jobs === undefined ? undefined : Number(values.jobs),
          signal,
        }),
      };
    case "inspect": {
      const inspection = await inspectEpub(file);
      return {
        output: values.summary ? inspectionSummary(inspection) : inspection,
        humanOutput: formatInspection(inspection),
      };
    }
    case "check-notes":
      return {
        output: await checkNotes(file, {
          executeScripts: values["execute-scripts"],
          cases: values.cases ? await readJson(values.cases) : undefined,
          reports: values.reports,
          signal,
        }),
      };
    case "link-notes":
      return {
        output: await linkEpubNotes(file, {
          output: values.output,
          plan: values.plan,
          dryRun: values["dry-run"],
          reports: values.reports,
          signal,
        }),
      };
    case "horizontalize":
      return {
        output: await horizontalizeEpub(file, {
          output: required(values.output, "--output"),
          reports: values.reports,
          signal,
        }),
      };
    case "convert":
      return runConvertSubcommand(ctx, file);
    case "enrich":
      return {
        output: await enrichEpub(file, {
          output: required(values.output, "--output"),
          bookwalker: required(values.bookwalker, "--bookwalker"),
          signal,
        }),
      };
    case "audit":
      return { output: await auditEpub(file) };
    case "audit-ads":
      return {
        output: await auditEpubAds(file, {
          vision: values.vision,
          signal,
        }),
      };
    case "audit-text":
      return {
        output: await auditEpubText(file, {
          includeReview: values["include-review"],
          signal,
        }),
      };
    case "repair":
      return {
        output: await repairEpub(file, {
          output: required(values.output, "--output"),
          reports: values.reports,
          signal,
        }),
      };
    default:
      fail("COMMAND_UNKNOWN", "Unknown EPUB operation");
  }
}
