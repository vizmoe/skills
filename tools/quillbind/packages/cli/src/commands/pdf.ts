import {
  buildEpubFromPdfSpec,
  checkPdfChapter,
  checkPdfSpec,
  cleanPdfWorkDir,
  conversionTarget,
  cropPdfFigures,
  enhancePdfImage,
  getPdfLedgerStatus,
  initPdfLedger,
  initPdfShards,
  initPdfSpec,
  inspectPdf,
  mergePdfShards,
  readZhconvertGlossaryFile,
  repairScannedPdf,
  signPdfVerification,
  syncPdfLedger,
  validatePdfShard,
  type PdfPreviewFormat,
  type PdfTileMode,
} from "@quillbind/core";
import { fail } from "@quillbind/core/errors";
import {
  parsePositiveInt,
  required,
  splitCsv,
  type CliContext,
  type CommandResult,
} from "../args.js";

export const PDF_HELP = [
  "quillbind pdf inspect <file.pdf> [--pages RANGE] [--shard-size N | --token-budget N] [--render-dir DIR] [--dpi N] [--tiles] [--tile-mode adaptive|full|none] [--preview-format webp|jpeg|png] [--jobs N] [--force-render]",
  "quillbind pdf init-spec <file.pdf> --output SPEC.json [--theme literature|technical] [--pages RANGE] [--shard-size N | --token-budget N] [--render-dir DIR] [--dpi N] [--tiles] [--tile-mode adaptive|full|none] [--preview-format webp|jpeg|png] [--jobs N] [--force-render] [--assets-dir DIR]",
  "quillbind pdf shard-init <base-spec.json> --output SHARDS_DIR [--format md|json] [--render-manifest MANIFEST.json] [--include-ocr-draft]",
  "quillbind pdf validate-shard <shard-or-page-file-or-dir>",
  "quillbind pdf check-spec <spec.json> [--pages RANGE] [--render-manifest MANIFEST.json] [--verification VERIFICATION.json]",
  "quillbind pdf check-chapter <spec.json> [--chapter N | --pages RANGE] [--theme literature|technical] [--qa] [--reports DIR]",
  "quillbind pdf merge-shards <base-spec.json> --shards PATHS --output MERGED.json",
  "quillbind pdf sign-verification <spec-or-shard-or-dir> --verifier ID --output VERIFICATION.json [--pages RANGE] [--render-manifest MANIFEST.json] [--tiles-reviewed IDS|all] [--notes TEXT] [--merge PATHS] [--force]",
  "quillbind pdf ledger <init|sync|status> <spec-or-ledger.json> [--output LEDGER.json] [--shards PATHS] [--spec SPEC.json] [--verification VER.json] [--render-manifest MANIFEST.json] [--blocked-pages RANGE]",
  "quillbind pdf crop-figures <crop-plan.json> --output DIR [--render-manifest MANIFEST.json]",
  "quillbind pdf enhance-image <input> --output <enhanced> [--deskew DEG] [--denoise] [--sharpen] [--normalize] [--upscale 1|2] [--verify-against SOURCE] [--reports DIR]",
  "quillbind pdf build-epub <spec.json> --output <book.epub> [--theme literature|technical] [--verification VER.json] [--render-manifest MANIFEST.json] [--release] [--to TARGET] [--online] [--reports DIR]",
  "quillbind pdf repair-ocr <file.pdf> --spec <spec.json> --output <repaired.pdf> [--verification VER.json] [--render-manifest MANIFEST.json] [--backup BAK.pdf] [--reports DIR]",
  "quillbind pdf clean-work <work-dir> [--audit DELIVERY_AUDIT.json | --force] [--dry-run]",
] as const;

function parseTileMode(
  raw: string | undefined,
  tilesFlag: boolean | undefined,
): PdfTileMode | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "adaptive" && raw !== "full" && raw !== "none") {
    fail("ARGUMENT_CONFLICT", "--tile-mode must be adaptive, full, or none");
  }
  if (tilesFlag && raw === "none") {
    fail("ARGUMENT_CONFLICT", "Cannot combine --tiles with --tile-mode none");
  }
  return raw;
}

function parsePreviewFormat(
  raw: string | undefined,
): PdfPreviewFormat | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "webp" && raw !== "jpeg" && raw !== "png") {
    fail("ARGUMENT_CONFLICT", "--preview-format must be webp, jpeg, or png");
  }
  return raw;
}

function parseShardFormat(raw: string = "md"): "md" | "json" {
  if (raw !== "md" && raw !== "json") {
    fail("ARGUMENT_CONFLICT", "--format must be md or json");
  }
  return raw;
}

function parseUpscale(raw: string | undefined): 1 | 2 | undefined {
  if (raw === undefined) return undefined;
  if (raw === "1") return 1;
  if (raw === "2") return 2;
  fail("ARGUMENT_CONFLICT", "--upscale supports 1 or 2 only");
}

function parseDeskew(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    fail("ARGUMENT_CONFLICT", "--deskew must be a number");
  }
  return value;
}

async function runPdfLedger(
  ctx: CliContext,
  action: string,
): Promise<CommandResult> {
  const { values, positionals } = ctx;
  const ledgerTarget = required(positionals[3], "base spec or ledger path");
  if (action === "init") {
    return {
      output: await initPdfLedger(
        ledgerTarget,
        required(values.output, "--output"),
        { renderManifest: values["render-manifest"] },
      ),
    };
  }
  if (action === "sync") {
    return {
      output: await syncPdfLedger(ledgerTarget, {
        shards: values.shards,
        spec: values.spec,
        verification: values.verification,
        renderManifest: values["render-manifest"],
        blockedPages: values["blocked-pages"],
        output: values.output,
      }),
    };
  }
  if (action === "status") {
    return { output: await getPdfLedgerStatus(ledgerTarget) };
  }
  return fail(
    "COMMAND_UNKNOWN",
    `Unknown pdf ledger action "${action}"; use init, sync or status`,
  );
}

async function runBuildEpubFromPdf(
  ctx: CliContext,
  target: string,
): Promise<CommandResult> {
  const { values, parsedTheme, signal } = ctx;
  const glossary = values.glossary
    ? await readZhconvertGlossaryFile(values.glossary)
    : undefined;
  return {
    output: await buildEpubFromPdfSpec(
      target,
      required(values.output, "--output"),
      {
        theme: parsedTheme,
        verification: values.verification,
        renderManifest: values["render-manifest"],
        release: values.release,
        to: values.to ? conversionTarget(values.to) : undefined,
        glossary,
        online: values.online,
        reports: values.reports,
        signal,
      },
    ),
  };
}

export async function runPdfCommand(ctx: CliContext): Promise<CommandResult> {
  const { values, subcommand, third, parsedTheme, signal } = ctx;
  const target = required(
    third,
    "PDF, spec, ledger, crop-plan or work-dir path",
  );
  switch (subcommand ?? "") {
    case "inspect":
      return {
        output: await inspectPdf(target, {
          pages: values.pages,
          shardSize: parsePositiveInt(values["shard-size"], "--shard-size"),
          tokenBudget: parsePositiveInt(
            values["token-budget"],
            "--token-budget",
          ),
          renderDir: values["render-dir"],
          dpi: parsePositiveInt(values.dpi, "--dpi"),
          tiles: values.tiles,
          tileMode: parseTileMode(values["tile-mode"], values.tiles),
          previewFormat: parsePreviewFormat(values["preview-format"]),
          jobs: parsePositiveInt(values.jobs, "--jobs"),
          forceRender: values["force-render"],
          signal,
        }),
      };
    case "init-spec":
      return {
        output: await initPdfSpec(target, required(values.output, "--output"), {
          theme: parsedTheme,
          pages: values.pages,
          shardSize: parsePositiveInt(values["shard-size"], "--shard-size"),
          tokenBudget: parsePositiveInt(
            values["token-budget"],
            "--token-budget",
          ),
          renderDir: values["render-dir"],
          dpi: parsePositiveInt(values.dpi, "--dpi"),
          tiles: values.tiles,
          tileMode: parseTileMode(values["tile-mode"], values.tiles),
          previewFormat: parsePreviewFormat(values["preview-format"]),
          jobs: parsePositiveInt(values.jobs, "--jobs"),
          forceRender: values["force-render"],
          assetsDir: values["assets-dir"],
          signal,
        }),
      };
    case "shard-init": {
      const format = parseShardFormat(values.format);
      return {
        output: await initPdfShards(
          target,
          required(values.output, "--output"),
          {
            format,
            renderManifest: values["render-manifest"],
            includeOcrDraft: values["include-ocr-draft"],
          },
        ),
      };
    }
    case "validate-shard":
      return { output: await validatePdfShard(target) };
    case "check-spec":
      return {
        output: await checkPdfSpec(target, {
          pages: values.pages,
          renderManifest: values["render-manifest"],
          verification: values.verification,
        }),
      };
    case "check-chapter":
      return {
        output: await checkPdfChapter(target, {
          chapter: parsePositiveInt(values.chapter, "--chapter"),
          pages: values.pages,
          qa: values.qa,
          theme: parsedTheme,
          reports: values.reports,
          signal,
        }),
      };
    case "merge-shards":
      return {
        output: await mergePdfShards(
          target,
          required(values.shards, "--shards"),
          required(values.output, "--output"),
        ),
      };
    case "sign-verification":
      return {
        output: await signPdfVerification(target, {
          verifierId: required(values.verifier, "--verifier"),
          outputPath: required(values.output, "--output"),
          pages: values.pages,
          renderManifest: values["render-manifest"],
          tilesReviewed: values["tiles-reviewed"],
          notes: values.notes,
          mergePaths: splitCsv(values.merge),
          force: values.force,
        }),
      };
    case "ledger":
      return runPdfLedger(ctx, target);
    case "crop-figures":
      return {
        output: await cropPdfFigures(
          target,
          required(values.output, "--output"),
          {
            renderManifest: values["render-manifest"],
            signal,
          },
        ),
      };
    case "clean-work":
      return {
        output: await cleanPdfWorkDir(target, {
          audit: values.audit,
          force: values.force,
          dryRun: values["dry-run"],
        }),
      };
    case "enhance-image": {
      const upscaleVal = parseUpscale(values.upscale);
      const deskewVal = parseDeskew(values.deskew);
      return {
        output: await enhancePdfImage(
          target,
          required(values.output, "--output"),
          {
            deskew: deskewVal,
            denoise: values.denoise,
            sharpen: values.sharpen,
            normalize: values.normalize,
            upscale: upscaleVal,
            verifyAgainst: values["verify-against"],
            reports: values.reports,
            signal,
          },
        ),
      };
    }
    case "build-epub":
      return runBuildEpubFromPdf(ctx, target);
    case "repair-ocr":
      return {
        output: await repairScannedPdf(
          target,
          required(values.spec, "--spec"),
          required(values.output, "--output"),
          {
            verification: values.verification,
            renderManifest: values["render-manifest"],
            backup: values.backup,
            reports: values.reports,
            signal,
          },
        ),
      };
    default:
      fail(
        "COMMAND_UNKNOWN",
        "Use pdf inspect, init-spec, shard-init, validate-shard, check-spec, check-chapter, merge-shards, sign-verification, ledger, crop-figures, enhance-image, build-epub, repair-ocr or clean-work",
      );
  }
}
