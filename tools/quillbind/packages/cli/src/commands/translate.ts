import {
  buildBilingualEpub,
  checkTranslationMerged,
  createTranslationPlan,
  initTranslationShards,
  isTranslationMode,
  isTranslationStyle,
  mergeTranslationShards,
  validateTranslationShard,
} from "@quillbind/core";
import { fail } from "@quillbind/core/errors";
import {
  parsePositiveInt,
  required,
  splitCsv,
  type CliContext,
  type CommandResult,
} from "../args.js";

export const TRANSLATE_HELP = [
  "quillbind epub translate-plan <file.epub> --target-lang <bcp47> --output <plan.json> [--mode bilingual|target-only] [--exclude-tags sup,code,pre] [--only-docs PATHS] [--exclude-docs PATHS] [--token-budget N] [--auto-classify]",
  "quillbind epub translate-shard-init <plan.json> --output <shards-dir> [--format md|json] [--glossary GLOSSARY.json] [--token-budget N]",
  "quillbind epub translate-validate-shard <shard-file-or-dir> [--plan PLAN.json]",
  "quillbind epub translate-merge <plan.json> --shards <paths> --output <merged.json>",
  "quillbind epub translate-check <merged.json> [--plan PLAN.json] [--glossary GLOSSARY.json] [--verification VERIFICATION.json]",
  "quillbind epub translate-build <source.epub> --plan <plan.json> --translations <merged.json> --verification <verification.json> --output <bilingual.epub> [--style paired|plain] [--reports DIR] [--release]",
] as const;

const TRANSLATE_SUBCOMMAND_LIST = [
  "translate-plan",
  "translate-shard-init",
  "translate-validate-shard",
  "translate-merge",
  "translate-check",
  "translate-build",
] as const;

export type TranslateSubcommand = (typeof TRANSLATE_SUBCOMMAND_LIST)[number];

const TRANSLATE_SUBCOMMAND_SET: ReadonlySet<string> = new Set(
  TRANSLATE_SUBCOMMAND_LIST,
);

export function isTranslateSubcommand(
  subcommand: string | undefined,
): subcommand is TranslateSubcommand {
  return subcommand !== undefined && TRANSLATE_SUBCOMMAND_SET.has(subcommand);
}

function parseTranslationMode(raw: string | undefined) {
  if (raw === undefined) return undefined;
  if (isTranslationMode(raw)) return raw;
  fail("ARGUMENT_CONFLICT", "--mode must be bilingual or target-only");
}

function parseTranslationStyle(raw: string | undefined) {
  if (raw === undefined) return undefined;
  if (isTranslationStyle(raw)) return raw;
  fail("ARGUMENT_CONFLICT", "--style must be paired or plain");
}

export async function runTranslateCommand(
  ctx: CliContext,
  subcommand: TranslateSubcommand,
  file: string,
): Promise<CommandResult> {
  const { values, signal } = ctx;
  switch (subcommand) {
    case "translate-plan": {
      const parsedMode = parseTranslationMode(values.mode);
      const budget = parsePositiveInt(values["token-budget"], "--token-budget");
      return {
        output: await createTranslationPlan(
          file,
          required(values.output, "--output"),
          {
            targetLanguage: required(values["target-lang"], "--target-lang"),
            mode: parsedMode,
            excludeTags: splitCsv(values["exclude-tags"]),
            onlyDocs: splitCsv(values["only-docs"]),
            excludeDocs: splitCsv(values["exclude-docs"]),
            tokenBudget: budget,
            autoClassify: values["auto-classify"],
          },
        ),
      };
    }
    case "translate-shard-init": {
      const fmt = values.format ?? "md";
      if (fmt !== "md" && fmt !== "json")
        fail("ARGUMENT_CONFLICT", "--format must be md or json");
      const budget = parsePositiveInt(values["token-budget"], "--token-budget");
      return {
        output: await initTranslationShards(
          file,
          required(values.output, "--output"),
          {
            format: fmt,
            glossary: values.glossary,
            tokenBudget: budget,
          },
        ),
      };
    }
    case "translate-validate-shard":
      return {
        output: await validateTranslationShard(file, {
          plan: values.plan,
        }),
      };
    case "translate-merge":
      return {
        output: await mergeTranslationShards(
          file,
          required(values.shards, "--shards"),
          required(values.output, "--output"),
        ),
      };
    case "translate-check":
      return {
        output: await checkTranslationMerged(file, {
          plan: values.plan,
          glossary: values.glossary,
          verification: values.verification,
        }),
      };
    case "translate-build": {
      const parsedStyle = parseTranslationStyle(values.style);
      return {
        output: await buildBilingualEpub(
          file,
          required(values.output, "--output"),
          {
            plan: required(values.plan, "--plan"),
            translations: required(values.translations, "--translations"),
            verification: required(values.verification, "--verification"),
            style: parsedStyle,
            reports: values.reports,
            release: values.release,
            signal,
          },
        ),
      };
    }
  }
}
