import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { VERSION, zhconvertNotice } from "@quillbind/core/runtime";
import { isBookTheme, type BookTheme } from "@quillbind/core/styles";
import { fail } from "@quillbind/core/errors";

export const CLI_OPTIONS = {
  json: { type: "boolean" },
  compact: { type: "boolean" },
  online: { type: "boolean" },
  "qa-coverage": { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
  theme: { type: "string" },
  output: { type: "string" },
  plan: { type: "string" },
  image: { type: "string" },
  lock: { type: "string" },
  vocabulary: { type: "string" },
  decisions: { type: "string" },
  bookwalker: { type: "string" },
  page: { type: "string" },
  "execute-scripts": { type: "boolean" },
  "dry-run": { type: "boolean" },
  cases: { type: "string" },
  "page-order": { type: "string" },
  "reading-direction": { type: "string" },
  from: { type: "string" },
  config: { type: "string" },
  summary: { type: "boolean" },
  reports: { type: "string" },
  to: { type: "string" },
  jobs: { type: "string" },
  volumes: { type: "string" },
  "split-volumes": { type: "boolean" },
  "prepare-only": { type: "boolean" },
  delay: { type: "string" },
  title: { type: "string" },
  author: { type: "string", multiple: true },
  description: { type: "string" },
  language: { type: "string" },
  pages: { type: "string" },
  "shard-size": { type: "string" },
  "token-budget": { type: "string" },
  "render-dir": { type: "string" },
  dpi: { type: "string" },
  tiles: { type: "boolean" },
  "tile-mode": { type: "string" },
  "preview-format": { type: "string" },
  "force-render": { type: "boolean" },
  "include-ocr-draft": { type: "boolean" },
  "assets-dir": { type: "string" },
  format: { type: "string" },
  "render-manifest": { type: "string" },
  verification: { type: "string" },
  shards: { type: "string" },
  chapter: { type: "string" },
  qa: { type: "boolean" },
  audit: { type: "string" },
  force: { type: "boolean" },
  "blocked-pages": { type: "string" },
  deskew: { type: "string" },
  denoise: { type: "boolean" },
  sharpen: { type: "boolean" },
  normalize: { type: "boolean" },
  upscale: { type: "string" },
  "verify-against": { type: "string" },
  spec: { type: "string" },
  backup: { type: "string" },
  release: { type: "boolean" },
  "target-lang": { type: "string" },
  mode: { type: "string" },
  "exclude-tags": { type: "string" },
  "only-docs": { type: "string" },
  "exclude-docs": { type: "string" },
  "auto-classify": { type: "boolean" },
  glossary: { type: "string" },
  "keep-vertical": { type: "boolean" },
  translations: { type: "string" },
  style: { type: "string" },
} as const satisfies ParseArgsOptionsConfig;

export function parseCliArgs(args?: string[]) {
  return parseArgs({
    ...(args ? { args } : {}),
    allowPositionals: true,
    options: CLI_OPTIONS,
  });
}

export type CliValues = ReturnType<typeof parseCliArgs>["values"];

export interface CliContext {
  values: CliValues;
  positionals: string[];
  command: string | undefined;
  subcommand: string | undefined;
  third: string | undefined;
  parsedTheme: BookTheme | undefined;
  jsonMode: boolean;
  signal: AbortSignal;
}

export interface CommandResult {
  output: unknown;
  humanOutput?: string;
}

export function required(value: string | undefined, label: string): string {
  return value ?? fail("ARGUMENT_REQUIRED", `Missing ${label}`);
}

export function parsePositiveInt(
  raw: string | undefined,
  label: string,
): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    fail("ARGUMENT_CONFLICT", `${label} must be a positive integer`);
  }
  return Number(raw);
}

export function splitCsv(raw: string | undefined): string[] | undefined {
  return raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
}

export function qaOptions(
  coverage: string | undefined,
): { readonly coverage: "full" | "stratified" } | undefined {
  if (coverage === undefined) return undefined;
  if (coverage === "full" || coverage === "stratified") {
    return { coverage } as const;
  }
  fail("QA_OPTIONS", "Choose full or stratified browser coverage");
}

export function parseTheme(raw: string | undefined): BookTheme | undefined {
  if (raw === undefined) return undefined;
  if (isBookTheme(raw)) return raw;
  fail("THEME_INVALID", "Choose literature or technical");
}

export function assertOnlyOptions(
  values: CliValues,
  positionals: string[],
  expectedPositionals: number,
  allowed: ReadonlySet<string>,
  message: string,
): void {
  if (
    positionals.length !== expectedPositionals ||
    Object.entries(values).some(
      ([key, value]) =>
        value !== undefined && key !== "compact" && !allowed.has(key),
    )
  ) {
    fail("ARGUMENT_CONFLICT", message);
  }
}

export function validateCrossCommandFlags(
  values: CliValues,
  command: string | undefined,
  subcommand: string | undefined,
): BookTheme | undefined {
  if (
    values.image &&
    !(
      command === "metadata" &&
      ["cover-audit", "cover-adopt"].includes(subcommand ?? "")
    )
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--image is supported by metadata cover-audit/cover-adopt only",
    );
  if (values.page && !(command === "metadata" && subcommand === "edition"))
    fail("ARGUMENT_CONFLICT", "--page is supported by metadata edition only");
  if (
    values.lock &&
    !(command === "metadata" && subcommand === "cover-fetch") &&
    !(command === "epub" && subcommand === "convert")
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--lock is supported by metadata cover-fetch and epub convert only",
    );
  if (
    values.vocabulary &&
    !(
      command === "metadata" &&
      ["tags-audit", "tags-apply"].includes(subcommand ?? "")
    )
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--vocabulary is supported by metadata tags-audit/tags-apply only",
    );
  if (
    values.decisions &&
    !(command === "metadata" && subcommand === "tags-audit")
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--decisions is supported by metadata tags-audit only",
    );
  if (
    command !== "novel" &&
    [
      values.volumes,
      values["split-volumes"],
      values["prepare-only"],
      values.delay,
      values.title,
      values.author,
      values.description,
      values.language,
    ].some((value) => value !== undefined)
  )
    fail(
      "ARGUMENT_CONFLICT",
      "Novel options are supported by novel inspect/fetch only",
    );
  if (
    values.to &&
    command !== "build" &&
    command !== "preview" &&
    !(command === "epub" && subcommand === "convert") &&
    !(command === "pdf" && subcommand === "build-epub") &&
    !(command === "metadata" && subcommand === "zhconvert")
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--to is supported by build, preview, epub convert, pdf build-epub and metadata zhconvert",
    );
  if (
    values.spec &&
    !(command === "epub" && subcommand === "convert") &&
    !(command === "pdf" && ["repair-ocr", "ledger"].includes(subcommand ?? ""))
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--spec is supported by epub convert, pdf repair-ocr and pdf ledger only",
    );
  const isEpubTranslate =
    command === "epub" && (subcommand ?? "").startsWith("translate-");
  const supportsZhconvertGlossary =
    isEpubTranslate ||
    command === "build" ||
    command === "preview" ||
    (command === "epub" && subcommand === "convert") ||
    (command === "pdf" && subcommand === "build-epub") ||
    (command === "metadata" && subcommand === "zhconvert");
  if (values.glossary !== undefined && !supportsZhconvertGlossary)
    fail(
      "ARGUMENT_CONFLICT",
      "--glossary is supported by epub translate-*, build, preview, epub convert, pdf build-epub and metadata zhconvert only",
    );
  if (
    values["keep-vertical"] !== undefined &&
    !(command === "epub" && subcommand === "convert")
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--keep-vertical is supported by epub convert only",
    );
  if (
    !isEpubTranslate &&
    [
      values["target-lang"],
      values.mode,
      values["exclude-tags"],
      values["only-docs"],
      values["exclude-docs"],
      values["auto-classify"],
      values.translations,
      values.style,
    ].some((value) => value !== undefined)
  )
    fail(
      "ARGUMENT_CONFLICT",
      "Translation options are supported by epub translate-* commands only",
    );
  if (
    command !== "pdf" &&
    !(command === "epub" && subcommand === "convert") &&
    !isEpubTranslate &&
    (values.verification !== undefined ||
      values["render-manifest"] !== undefined)
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--verification and --render-manifest are supported by pdf commands, epub convert and epub translate-* only",
    );
  if (
    command !== "pdf" &&
    !isEpubTranslate &&
    [values["token-budget"], values.format, values.shards, values.release].some(
      (value) => value !== undefined,
    )
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--token-budget, --format, --shards and --release are supported by pdf and epub translate-* commands only",
    );
  if (
    command !== "pdf" &&
    [
      values.pages,
      values["shard-size"],
      values["render-dir"],
      values.dpi,
      values.tiles,
      values["tile-mode"],
      values["preview-format"],
      values["force-render"],
      values["include-ocr-draft"],
      values["assets-dir"],
      values.deskew,
      values.denoise,
      values.sharpen,
      values.normalize,
      values.upscale,
      values["verify-against"],
      values.backup,
      values.chapter,
      values.qa,
      values.audit,
      values.force,
      values["blocked-pages"],
    ].some((value) => value !== undefined)
  )
    fail("ARGUMENT_CONFLICT", "PDF options are supported by pdf commands only");
  if (
    values.bookwalker &&
    !(command === "epub" && subcommand === "enrich") &&
    !(command === "manga" && subcommand === "package")
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--bookwalker is supported by epub enrich and manga package",
    );
  if (
    (values["page-order"] || values["reading-direction"]) &&
    !(command === "manga" && subcommand === "package")
  )
    fail(
      "ARGUMENT_CONFLICT",
      "Manga page options are supported by manga package only",
    );
  if (
    values.theme !== undefined &&
    command !== "init" &&
    !(command === "epub" && subcommand === "convert") &&
    !(
      command === "pdf" &&
      ["init-spec", "build-epub", "check-chapter"].includes(subcommand ?? "")
    )
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--theme is supported by init, epub convert (PDF/Kindle), pdf init-spec, pdf build-epub and pdf check-chapter",
    );
  const parsedTheme = parseTheme(values.theme);
  if (
    values["dry-run"] &&
    !(command === "epub" && subcommand === "link-notes") &&
    !(command === "pdf" && subcommand === "clean-work")
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--dry-run is supported by epub link-notes and pdf clean-work only",
    );
  if (
    (values["execute-scripts"] || values.cases) &&
    !(command === "epub" && subcommand === "check-notes")
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--execute-scripts and --cases are supported by epub check-notes only",
    );
  if (
    values["qa-coverage"] &&
    !["preflight", "preview", "build", "qa"].includes(command ?? "") &&
    !(command === "novel" && subcommand === "fetch")
  )
    fail(
      "ARGUMENT_CONFLICT",
      "--qa-coverage is supported by preflight, preview, build, qa and novel fetch",
    );
  return parsedTheme;
}

export function buildHelp(commandLines: readonly string[]): string {
  return [
    `Quillbind ${VERSION} — EPUB 3.4 and manga CBZ`,
    "",
    ...commandLines,
    "",
    "--json writes JSON to stdout. Human logs go to stderr.",
    "inspect is read-only and does not run validators. No release gate can be skipped.",
    "Chinese conversion uses a saved lock; --online refreshes it through the zhconvert HTTPS API.",
    "build, preview, qa and novel fetch also accept --qa-coverage full|stratified; full is the default.",
    "novel fetch defaults to one merged EPUB; --prepare-only saves an offline Markdown book without release checks.",
    "novel accepts --delay milliseconds; fetch also accepts --title, --author (repeatable), --description and --language.",
    zhconvertNotice,
    "",
  ].join("\n");
}
