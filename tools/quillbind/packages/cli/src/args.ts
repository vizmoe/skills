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
  verifier: { type: "string" },
  "tiles-reviewed": { type: "string" },
  notes: { type: "string" },
  merge: { type: "string" },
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
  vision: { type: "boolean" },
  "include-review": { type: "boolean" },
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

type CliOptionKey = keyof CliValues;

interface CrossCommandRule {
  readonly keys: readonly CliOptionKey[];
  readonly match: "truthy" | "defined";
  readonly allowCommands?: readonly string[];
  readonly allowSubcommands?: Readonly<Record<string, readonly string[]>>;
  readonly allowEpubTranslate?: boolean;
  readonly message: string;
}

const PRE_THEME_CROSS_COMMAND_RULES: readonly CrossCommandRule[] = [
  {
    keys: ["image"],
    match: "truthy",
    allowSubcommands: { metadata: ["cover-audit", "cover-adopt"] },
    message: "--image is supported by metadata cover-audit/cover-adopt only",
  },
  {
    keys: ["page"],
    match: "truthy",
    allowSubcommands: { metadata: ["edition"] },
    message: "--page is supported by metadata edition only",
  },
  {
    keys: ["lock"],
    match: "truthy",
    allowSubcommands: { metadata: ["cover-fetch"], epub: ["convert"] },
    message:
      "--lock is supported by metadata cover-fetch and epub convert only",
  },
  {
    keys: ["vocabulary"],
    match: "truthy",
    allowSubcommands: { metadata: ["tags-audit", "tags-apply"] },
    message: "--vocabulary is supported by metadata tags-audit/tags-apply only",
  },
  {
    keys: ["decisions"],
    match: "truthy",
    allowSubcommands: { metadata: ["tags-audit"] },
    message: "--decisions is supported by metadata tags-audit only",
  },
  {
    keys: [
      "volumes",
      "split-volumes",
      "prepare-only",
      "delay",
      "title",
      "author",
      "description",
      "language",
    ],
    match: "defined",
    allowCommands: ["novel"],
    message: "Novel options are supported by novel inspect/fetch only",
  },
  {
    keys: ["to"],
    match: "truthy",
    allowCommands: ["build", "preview"],
    allowSubcommands: {
      epub: ["convert"],
      pdf: ["build-epub"],
      metadata: ["zhconvert"],
    },
    message:
      "--to is supported by build, preview, epub convert, pdf build-epub and metadata zhconvert",
  },
  {
    keys: ["spec"],
    match: "truthy",
    allowSubcommands: {
      epub: ["convert"],
      pdf: ["repair-ocr", "ledger"],
    },
    message:
      "--spec is supported by epub convert, pdf repair-ocr and pdf ledger only",
  },
  {
    keys: ["glossary"],
    match: "defined",
    allowEpubTranslate: true,
    allowCommands: ["build", "preview"],
    allowSubcommands: {
      epub: ["convert"],
      pdf: ["build-epub"],
      metadata: ["zhconvert"],
    },
    message:
      "--glossary is supported by epub translate-*, build, preview, epub convert, pdf build-epub and metadata zhconvert only",
  },
  {
    keys: ["keep-vertical"],
    match: "defined",
    allowSubcommands: { epub: ["convert"] },
    message: "--keep-vertical is supported by epub convert only",
  },
  {
    keys: ["vision"],
    match: "defined",
    allowSubcommands: { epub: ["audit-ads"] },
    message: "--vision is supported by epub audit-ads only",
  },
  {
    keys: ["include-review"],
    match: "defined",
    allowSubcommands: { epub: ["audit-text"] },
    message: "--include-review is supported by epub audit-text only",
  },
  {
    keys: [
      "target-lang",
      "mode",
      "exclude-tags",
      "only-docs",
      "exclude-docs",
      "auto-classify",
      "translations",
    ],
    match: "defined",
    allowEpubTranslate: true,
    message:
      "Translation options are supported by epub translate-* commands only",
  },
  {
    keys: ["verification", "render-manifest"],
    match: "defined",
    allowCommands: ["pdf"],
    allowSubcommands: { epub: ["convert"] },
    allowEpubTranslate: true,
    message:
      "--verification and --render-manifest are supported by pdf commands, epub convert and epub translate-* only",
  },
  {
    keys: ["token-budget", "format", "shards", "release"],
    match: "defined",
    allowCommands: ["pdf"],
    allowEpubTranslate: true,
    message:
      "--token-budget, --format, --shards and --release are supported by pdf and epub translate-* commands only",
  },
  {
    keys: [
      "pages",
      "shard-size",
      "render-dir",
      "dpi",
      "tiles",
      "tile-mode",
      "preview-format",
      "force-render",
      "include-ocr-draft",
      "assets-dir",
      "deskew",
      "denoise",
      "sharpen",
      "normalize",
      "upscale",
      "verify-against",
      "backup",
      "chapter",
      "qa",
      "audit",
      "force",
      "blocked-pages",
      "verifier",
      "tiles-reviewed",
      "notes",
      "merge",
    ],
    match: "defined",
    allowCommands: ["pdf"],
    message: "PDF options are supported by pdf commands only",
  },
  {
    keys: ["bookwalker"],
    match: "truthy",
    allowSubcommands: { epub: ["enrich"], manga: ["package"] },
    message: "--bookwalker is supported by epub enrich and manga package",
  },
  {
    keys: ["page-order", "reading-direction"],
    match: "truthy",
    allowSubcommands: { manga: ["package"] },
    message: "Manga page options are supported by manga package only",
  },
  {
    keys: ["theme"],
    match: "defined",
    allowCommands: ["init"],
    allowSubcommands: {
      epub: ["convert"],
      pdf: ["init-spec", "build-epub", "check-chapter"],
    },
    message:
      "--theme is supported by init, epub convert (PDF/Kindle), pdf init-spec, pdf build-epub and pdf check-chapter",
  },
];

const POST_THEME_CROSS_COMMAND_RULES: readonly CrossCommandRule[] = [
  {
    keys: ["dry-run"],
    match: "truthy",
    allowSubcommands: { epub: ["link-notes"], pdf: ["clean-work"] },
    message:
      "--dry-run is supported by epub link-notes and pdf clean-work only",
  },
  {
    keys: ["execute-scripts", "cases"],
    match: "truthy",
    allowSubcommands: { epub: ["check-notes"] },
    message:
      "--execute-scripts and --cases are supported by epub check-notes only",
  },
  {
    keys: ["qa-coverage"],
    match: "truthy",
    allowCommands: ["preflight", "preview", "build", "qa"],
    allowSubcommands: { novel: ["fetch"] },
    message:
      "--qa-coverage is supported by preflight, preview, build, qa and novel fetch",
  },
];

function hasMatchingFlag(values: CliValues, rule: CrossCommandRule): boolean {
  if (rule.match === "defined") {
    return rule.keys.some((key) => values[key] !== undefined);
  }
  return rule.keys.some((key) => Boolean(values[key]));
}

function isRuleAllowed(
  rule: CrossCommandRule,
  command: string | undefined,
  subcommand: string | undefined,
): boolean {
  if (command === undefined) return false;
  if (rule.allowCommands?.includes(command)) return true;
  if (
    rule.allowEpubTranslate &&
    command === "epub" &&
    subcommand?.startsWith("translate-")
  ) {
    return true;
  }
  const subcommands = rule.allowSubcommands;
  if (!subcommands || !Object.hasOwn(subcommands, command)) return false;
  return (
    subcommand !== undefined &&
    Boolean(subcommands[command]?.includes(subcommand))
  );
}

function assertCrossCommandRules(
  rules: readonly CrossCommandRule[],
  values: CliValues,
  command: string | undefined,
  subcommand: string | undefined,
): void {
  for (const rule of rules) {
    if (
      hasMatchingFlag(values, rule) &&
      !isRuleAllowed(rule, command, subcommand)
    ) {
      fail("ARGUMENT_CONFLICT", rule.message);
    }
  }
}

export function validateCrossCommandFlags(
  values: CliValues,
  command: string | undefined,
  subcommand: string | undefined,
): BookTheme | undefined {
  assertCrossCommandRules(
    PRE_THEME_CROSS_COMMAND_RULES,
    values,
    command,
    subcommand,
  );
  const parsedTheme = parseTheme(values.theme);
  assertCrossCommandRules(
    POST_THEME_CROSS_COMMAND_RULES,
    values,
    command,
    subcommand,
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
