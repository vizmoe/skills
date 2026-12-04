import {
  auditEpub,
  auditFileSplit,
  checkNotes,
  conversionTarget,
  convertEpub,
  convertKindleToEpub,
  convertPdfToEpub,
  createRepairPlan,
  enrichEpub,
  formatInspection,
  inspectEpub,
  inspectionSummary,
  isKindlePath,
  isPdfPath,
  linkEpubNotes,
  repairDirectory,
  repairEpub,
  repairReadingCopy,
  splitEpub,
  type RepairPlan,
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
    "quillbind epub inspect|audit|repair-plan <file.epub> [--output plan.json]",
    "quillbind epub split-plan <file.epub|file.mobi|file.azw3> --output plan.json",
    "quillbind epub split <file.epub|file.mobi|file.azw3> --plan plan.json --output new-directory",
    "quillbind epub check-notes <file.epub> [--execute-scripts] [--cases CASES.json] [--reports DIRECTORY]",
    "quillbind epub link-notes <file.epub> [--output linked.epub] [--plan plan.json] [--dry-run] [--reports DIRECTORY]",
    "quillbind epub repair <file.epub> --plan plan.json --output repaired.epub",
  ],
  transform: [
    "quillbind epub enrich <file.epub> --bookwalker LOCK.json --output enriched.epub",
    "quillbind epub convert <file.epub|file.mobi|file.azw3|file.pdf> [--theme literature|technical] [--spec SPEC.json] [--verification VER.json] [--render-manifest MANIFEST.json] [--to simplified|traditional|china|taiwan|hongkong] --output converted.epub [--online]",
  ],
  readingRepair: [
    "quillbind epub repair-plan <file.epub> --purpose reading --output plan.json",
    "quillbind epub repair-copy <file.epub> --plan plan.json --output copy.epub [--reports directory]",
    "quillbind epub repair-directory <directory> --output <directory> [--jobs 2]",
  ],
} as const;

export async function runEpubCommand(ctx: CliContext): Promise<CommandResult> {
  const { values, positionals, subcommand, third, parsedTheme, signal } = ctx;
  const file = required(third, "EPUB file");
  if (subcommand === "split-plan" || subcommand === "split") {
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
    case "convert": {
      if (parsedTheme && !isPdfPath(file) && !isKindlePath(file))
        fail(
          "ARGUMENT_CONFLICT",
          "--theme applies only to PDF or CSS-less Kindle conversions; existing EPUBs preserve their stylesheets",
        );
      return {
        output: isPdfPath(file)
          ? await convertPdfToEpub(file, required(values.output, "--output"), {
              theme: parsedTheme,
              spec: values.spec,
              verification: values.verification,
              renderManifest: values["render-manifest"],
              to: values.to ? conversionTarget(values.to) : undefined,
              online: values.online,
              reports: values.reports,
              signal,
            })
          : isKindlePath(file) && !values.to
            ? await convertKindleToEpub(file, {
                output: required(values.output, "--output"),
                theme: parsedTheme,
                reports: values.reports,
                signal,
              })
            : await convertEpub(file, {
                target: conversionTarget(required(values.to, "--to")),
                output: required(values.output, "--output"),
                theme: parsedTheme,
                signal,
                online: values.online,
              }),
      };
    }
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
    case "repair-plan": {
      if (
        values.purpose &&
        !["reading", "publication"].includes(values.purpose)
      )
        fail("REPAIR_PURPOSE", "Choose reading or publication");
      return {
        output: await createRepairPlan(file, {
          output: values.output,
          purpose: values.purpose as RepairPlan["purpose"] | undefined,
        }),
      };
    }
    case "repair-copy":
      return {
        output: await repairReadingCopy(file, {
          plan: await readJson<RepairPlan>(required(values.plan, "--plan")),
          output: required(values.output, "--output"),
          reports: values.reports,
          signal,
        }),
      };
    case "repair":
      return {
        output: await repairEpub(file, {
          plan: await readJson<RepairPlan>(required(values.plan, "--plan")),
          output: required(values.output, "--output"),
          signal,
        }),
      };
    default:
      fail("COMMAND_UNKNOWN", "Unknown EPUB operation");
  }
}
