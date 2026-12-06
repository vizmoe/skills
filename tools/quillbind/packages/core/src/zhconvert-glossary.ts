import path from "node:path";
import { z } from "zod";
import { fail } from "./errors.js";
import { readSourceFile, safeRead } from "./files.js";
import { sha256 } from "./hash.js";
import { stable } from "./json.js";

/**
 * Custom proper-noun replacement glossary for https://zhconvert.org/ (`/convert`).
 * Maps cleanly onto ZhConvert's `userPreReplace`, `userPostReplace`, and `userProtectReplace` parameters.
 */
export interface ZhconvertGlossary {
  /** Applied before ZhConvert core conversion (`userPreReplace`: `source=target` lines). */
  preReplace?: Record<string, string>;
  /** Applied after ZhConvert core conversion (`userPostReplace`: `source=target` lines). */
  postReplace?: Record<string, string>;
  /** Protected terms that ZhConvert must leave unchanged (`userProtectReplace`: one term per line). */
  protect?: string[];
}

export interface NormalizedZhconvertGlossary {
  preReplace: Record<string, string>;
  postReplace: Record<string, string>;
  protect: string[];
  userPreReplace: string;
  userPostReplace: string;
  userProtectReplace: string;
  sha256: string | null;
  empty: boolean;
}

const glossaryJsonSchema = z.strictObject({
  preReplace: z.record(z.string(), z.string()).optional(),
  postReplace: z.record(z.string(), z.string()).optional(),
  protect: z.array(z.string()).optional(),
});

function validateReplacementMap(
  entries: Record<string, string> | undefined,
  field: "preReplace" | "postReplace",
): Record<string, string> {
  if (!entries) return {};
  const keys = Object.keys(entries).sort((a, b) => a.localeCompare(b, "en"));
  const normalized: Record<string, string> = {};
  for (const key of keys) {
    const value = entries[key];
    if (!key.length || /[\r\n=]/.test(key)) {
      fail(
        "ZHCONVERT_GLOSSARY_INVALID",
        `Invalid ${field} key "${key}": must be non-empty and must not contain "=", CR, or LF`,
      );
    }
    if (/[\r\n]/.test(value)) {
      fail(
        "ZHCONVERT_GLOSSARY_INVALID",
        `Invalid ${field} value for "${key}": must not contain CR or LF`,
      );
    }
    normalized[key] = value;
  }
  return normalized;
}

function validateProtectList(terms: string[] | undefined): string[] {
  if (!terms) return [];
  const unique = new Set<string>();
  for (const term of terms) {
    if (!term.length || /[\r\n]/.test(term)) {
      fail(
        "ZHCONVERT_GLOSSARY_INVALID",
        `Invalid protect term "${term}": must be non-empty and must not contain CR or LF`,
      );
    }
    unique.add(term);
  }
  return [...unique].sort((a, b) => a.localeCompare(b, "en"));
}

function serializeReplacementLines(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([source, target]) => `${source}=${target}`)
    .join("\n");
}

export function normalizeZhconvertGlossary(
  input?: ZhconvertGlossary,
): NormalizedZhconvertGlossary {
  const preReplace = validateReplacementMap(input?.preReplace, "preReplace");
  const postReplace = validateReplacementMap(input?.postReplace, "postReplace");
  const protect = validateProtectList(input?.protect);
  const empty =
    Object.keys(preReplace).length === 0 &&
    Object.keys(postReplace).length === 0 &&
    protect.length === 0;
  return {
    preReplace,
    postReplace,
    protect,
    userPreReplace: serializeReplacementLines(preReplace),
    userPostReplace: serializeReplacementLines(postReplace),
    userProtectReplace: protect.join("\n"),
    sha256: empty ? null : sha256(stable({ preReplace, postReplace, protect })),
    empty,
  };
}

function parseZhconvertGlossaryJson(raw: string): ZhconvertGlossary {
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(raw);
  } catch {
    fail("ZHCONVERT_GLOSSARY_INVALID", "Invalid ZhConvert glossary JSON");
  }
  const parsed = glossaryJsonSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    fail(
      "ZHCONVERT_GLOSSARY_INVALID",
      "ZhConvert glossary JSON must only contain preReplace, postReplace, or protect",
      parsed.error.issues,
    );
  }
  normalizeZhconvertGlossary(parsed.data);
  return parsed.data;
}

function parseGlossaryRuleLine(
  line: string,
  lineNumber: number,
  section: "pre" | "post",
): [string, string] {
  const eq = line.indexOf("=");
  if (eq <= 0) {
    fail(
      "ZHCONVERT_GLOSSARY_INVALID",
      `Glossary line ${lineNumber} in [${section}] must have "source=target" format`,
    );
  }
  const key = line.slice(0, eq).trim();
  const value = line.slice(eq + 1).trim();
  if (!key) {
    fail(
      "ZHCONVERT_GLOSSARY_INVALID",
      `Glossary line ${lineNumber} has an empty source key`,
    );
  }
  return [key, value];
}

function buildGlossaryFromParts(
  preReplace: Record<string, string>,
  postReplace: Record<string, string>,
  protect: string[],
): ZhconvertGlossary {
  const glossary: ZhconvertGlossary = {
    ...(Object.keys(preReplace).length ? { preReplace } : {}),
    ...(Object.keys(postReplace).length ? { postReplace } : {}),
    ...(protect.length ? { protect } : {}),
  };
  normalizeZhconvertGlossary(glossary);
  return glossary;
}

function parseZhconvertGlossaryPlainText(raw: string): ZhconvertGlossary {
  const preReplace: Record<string, string> = {};
  const postReplace: Record<string, string> = {};
  const protect: string[] = [];
  let section: "pre" | "post" | "protect" = "post";

  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    const clean = line.trim();
    if (!clean || clean.startsWith("#")) continue;
    const header = /^\[(pre|post|protect)\]$/i.exec(clean);
    if (header) {
      section = header[1].toLowerCase() as "pre" | "post" | "protect";
      continue;
    }
    if (section === "protect") {
      protect.push(clean);
      continue;
    }
    const [key, value] = parseGlossaryRuleLine(line, index + 1, section);
    const targetMap = section === "pre" ? preReplace : postReplace;
    targetMap[key] = value;
  }

  return buildGlossaryFromParts(preReplace, postReplace, protect);
}

/**
 * Parse a ZhConvert custom glossary from either JSON (`{ preReplace?, postReplace?, protect? }`)
 * or plain text (`#` comments, optional `[pre]`/`[post]`/`[protect]` section headers, default `[post]`,
 * `source=target` rules for pre/post and one term per line for protect).
 */
export function parseZhconvertGlossaryText(
  raw: string,
  filePath?: string,
): ZhconvertGlossary {
  const trimmed = raw.trim();
  const looksJson =
    trimmed.startsWith("{") ||
    (filePath?.toLowerCase().endsWith(".json") ?? false);
  return looksJson
    ? parseZhconvertGlossaryJson(raw)
    : parseZhconvertGlossaryPlainText(raw);
}

export async function readZhconvertGlossaryFile(
  filePath: string,
): Promise<ZhconvertGlossary> {
  const bytes = await readSourceFile(filePath);
  return parseZhconvertGlossaryText(bytes.toString("utf8"), filePath);
}

export async function resolveBookGlossary(
  bookRoot: string,
  glossaryPath: string,
): Promise<ZhconvertGlossary> {
  const bytes = await safeRead(bookRoot, glossaryPath);
  return parseZhconvertGlossaryText(
    bytes.toString("utf8"),
    path.basename(glossaryPath),
  );
}
