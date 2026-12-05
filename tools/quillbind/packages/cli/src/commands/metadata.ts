import {
  adoptCover,
  applyFileTags,
  auditFileBibliography,
  auditFileCover,
  auditFileRatings,
  auditFileSeries,
  auditFileTags,
  cleanBibliography,
  cleanRatings,
  conversionTarget,
  normalizeSeries,
  resolveBookWalker,
  resolveBookWalkerSearch,
  resolveCatalog,
  resolveCoverFetch,
  resolveEdition,
  resolveMetadata,
  resolveMetadataZhconvert,
  type TagsDecision,
} from "@quillbind/core";
import { fail } from "@quillbind/core/errors";
import { readJson } from "@quillbind/core/json";
import {
  assertOnlyOptions,
  required,
  type CliContext,
  type CommandResult,
} from "../args.js";

export const METADATA_HELP = [
  "quillbind metadata bookwalker SOURCES.json --output LOCK.json [--online]",
  "quillbind metadata bookwalker-search QUERY.json --output LOCK.json [--online]",
  "quillbind metadata catalog QUERY.json --output LOCK.json [--online]",
  "quillbind metadata edition SELECTION.json --output LOCK.json [--online|--page saved.html]",
  "quillbind metadata zhconvert INPUT.json [--to china|simplified|traditional|taiwan|hongkong] [--glossary FILE] --output LOCK.json [--online]",
  "quillbind metadata cover-fetch SELECTION.json --output cover.jpg|cover.png [--lock cover.lock.json] [--online]",
  "quillbind metadata resolve <book-directory> [--online]",
  "quillbind metadata bibliography-audit <file.epub|file.cbz> [--output plan.json]",
  "quillbind metadata bibliography-clean <file.epub|file.cbz> --plan plan.json --output clean.epub|clean.cbz",
  "quillbind metadata tags-audit <file.epub|file.cbz> [--vocabulary FILE] [--decisions FILE] [--output plan.json]",
  "quillbind metadata tags-apply <file.epub|file.cbz> --plan plan.json [--vocabulary FILE] --output clean.epub|clean.cbz",
  "quillbind metadata ratings-audit <file.epub|file.cbz> [--output plan.json]",
  "quillbind metadata ratings-clean <file.epub|file.cbz> [--plan plan.json] --output clean.epub|clean.cbz",
  "quillbind metadata series-audit <file.epub|file.cbz> [--output plan.json]",
  "quillbind metadata series-normalize <file.epub|file.cbz> --plan plan.json --output normalized.epub|normalized.cbz",
  "quillbind metadata cover-audit <file.epub|file.cbz> [--image original.jpg|original.png] [--output plan.json]",
  "quillbind metadata cover-adopt <file.epub|file.cbz> --image original.jpg|original.png --plan plan.json --output covered.epub|covered.cbz",
] as const;

const FILE_METADATA_SUBCOMMANDS = new Set([
  "bibliography-audit",
  "bibliography-clean",
  "tags-audit",
  "tags-apply",
  "ratings-audit",
  "ratings-clean",
  "series-audit",
  "series-normalize",
  "cover-audit",
  "cover-adopt",
]);

const FILE_METADATA_WRITE_SUBCOMMANDS = new Set([
  "bibliography-clean",
  "tags-apply",
  "ratings-clean",
  "series-normalize",
  "cover-adopt",
]);

export async function runMetadataCommand(
  ctx: CliContext,
): Promise<CommandResult> {
  const { values, positionals, subcommand, third, signal } = ctx;
  if (subcommand && FILE_METADATA_SUBCOMMANDS.has(subcommand)) {
    const allowed = new Set([
      "json",
      "output",
      ...(FILE_METADATA_WRITE_SUBCOMMANDS.has(subcommand) ? ["plan"] : []),
      ...(subcommand === "tags-audit" || subcommand === "tags-apply"
        ? ["vocabulary"]
        : []),
      ...(subcommand === "tags-audit" ? ["decisions"] : []),
      ...(subcommand === "cover-audit" || subcommand === "cover-adopt"
        ? ["image"]
        : []),
    ]);
    assertOnlyOptions(
      values,
      positionals,
      3,
      allowed,
      "File metadata operations accept one ebook, --output, --plan for writes, --vocabulary/--decisions for tags and --image for covers only",
    );
  }
  switch (subcommand ?? "") {
    case "bookwalker":
      return {
        output: await resolveBookWalker(required(third, "sources JSON file"), {
          output: required(values.output, "--output lock.json"),
          online: values.online,
          signal,
        }),
      };
    case "bookwalker-search":
      assertOnlyOptions(
        values,
        positionals,
        3,
        new Set(["json", "output", "online"]),
        "metadata bookwalker-search accepts one query file, --output and optional --online",
      );
      return {
        output: await resolveBookWalkerSearch(
          required(third, "query JSON file"),
          {
            output: required(values.output, "--output lock.json"),
            online: values.online,
            signal,
          },
        ),
      };
    case "catalog":
      assertOnlyOptions(
        values,
        positionals,
        3,
        new Set(["json", "output", "online"]),
        "metadata catalog accepts one query file, --output and optional --online",
      );
      return {
        output: await resolveCatalog(required(third, "query JSON file"), {
          output: required(values.output, "--output lock.json"),
          online: values.online,
          signal,
        }),
      };
    case "edition":
      assertOnlyOptions(
        values,
        positionals,
        3,
        new Set(["json", "output", "online", "page"]),
        "metadata edition accepts one selection file, --output and either --online or --page",
      );
      return {
        output: await resolveEdition(required(third, "selection JSON file"), {
          output: required(values.output, "--output lock.json"),
          online: values.online,
          page: values.page,
          signal,
        }),
      };
    case "zhconvert":
      assertOnlyOptions(
        values,
        positionals,
        3,
        new Set(["json", "output", "online", "to", "glossary"]),
        "metadata zhconvert accepts one input file, --output, optional --to, optional --glossary and optional --online",
      );
      return {
        output: await resolveMetadataZhconvert(
          required(third, "metadata zhconvert input JSON file"),
          {
            output: required(values.output, "--output lock.json"),
            target: values.to ? conversionTarget(values.to) : undefined,
            glossary: values.glossary,
            online: values.online,
            signal,
          },
        ),
      };
    case "cover-fetch":
      assertOnlyOptions(
        values,
        positionals,
        3,
        new Set(["json", "output", "lock", "online"]),
        "metadata cover-fetch accepts one selection file, --output, optional --lock and optional --online",
      );
      return {
        output: await resolveCoverFetch(
          required(third, "selection JSON file"),
          {
            output: required(values.output, "--output cover.jpg|cover.png"),
            lock: values.lock,
            online: values.online,
            signal,
          },
        ),
      };
    case "bibliography-audit":
      return {
        output: await auditFileBibliography(required(third, "ebook file"), {
          output: values.output,
        }),
      };
    case "bibliography-clean":
      return {
        output: await cleanBibliography(required(third, "ebook file"), {
          plan: await readJson(required(values.plan, "--plan")),
          output: required(values.output, "--output"),
          signal,
        }),
      };
    case "tags-audit":
      return {
        output: await auditFileTags(required(third, "ebook file"), {
          output: values.output,
          vocabulary: values.vocabulary,
          decision: values.decisions
            ? await readJson<Partial<TagsDecision>>(values.decisions)
            : undefined,
        }),
      };
    case "tags-apply":
      return {
        output: await applyFileTags(required(third, "ebook file"), {
          plan: await readJson(required(values.plan, "--plan")),
          output: required(values.output, "--output"),
          vocabulary: values.vocabulary,
          signal,
        }),
      };
    case "ratings-audit":
      return {
        output: await auditFileRatings(required(third, "ebook file"), {
          output: values.output,
        }),
      };
    case "ratings-clean":
      return {
        output: await cleanRatings(required(third, "ebook file"), {
          plan: values.plan ? await readJson(values.plan) : undefined,
          output: required(values.output, "--output"),
          signal,
        }),
      };
    case "series-audit":
      return {
        output: await auditFileSeries(required(third, "ebook file"), {
          output: values.output,
        }),
      };
    case "series-normalize":
      return {
        output: await normalizeSeries(required(third, "ebook file"), {
          plan: await readJson(required(values.plan, "--plan")),
          output: required(values.output, "--output"),
          signal,
        }),
      };
    case "cover-audit":
      return {
        output: await auditFileCover(required(third, "ebook file"), {
          image: values.image,
          output: values.output,
        }),
      };
    case "cover-adopt":
      return {
        output: await adoptCover(required(third, "ebook file"), {
          image: required(values.image, "--image"),
          plan: await readJson(required(values.plan, "--plan")),
          output: required(values.output, "--output"),
          signal,
        }),
      };
    case "resolve":
      return {
        output: await resolveMetadata(required(third, "book directory"), {
          online: values.online,
          signal,
        }),
      };
    default:
      fail(
        "COMMAND_UNKNOWN",
        "Use metadata resolve, bookwalker, bookwalker-search, catalog, edition, zhconvert, cover-fetch, bibliography-audit, bibliography-clean, tags-audit, tags-apply, ratings-audit, ratings-clean, series-audit, series-normalize, cover-audit or cover-adopt",
      );
  }
}
