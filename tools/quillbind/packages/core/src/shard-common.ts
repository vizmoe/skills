import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { fail } from "./errors.js";
import { exists } from "./files.js";

/** Choose a colon fence (`:::` or longer) guaranteed not to collide with `text`. */
export function chooseColonFence(text: string): string {
  let maxColons = 2;
  for (const match of text.matchAll(/:{3,}/gu)) {
    if (match[0].length > maxColons) {
      maxColons = match[0].length;
    }
  }
  return ":".repeat(maxColons + 1);
}

export type FrontmatterExtraction =
  | {
      ok: true;
      frontmatter: Record<string, unknown>;
      body: string;
      lineOffset: number;
    }
  | {
      ok: false;
      reason: "missing" | "invalid";
      line: number;
      message: string;
    };

/** Extract and parse a leading YAML frontmatter mapping (`--- ... ---`) from Markdown. */
export function extractYamlFrontmatter(
  markdown: string,
): FrontmatterExtraction {
  const normalized = markdown.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/u.exec(normalized);
  if (!fmMatch) {
    return {
      ok: false,
      reason: "missing",
      line: 1,
      message: "Missing YAML frontmatter delimited by ---",
    };
  }
  try {
    const parsed: unknown = parseYaml(fmMatch[1]);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Frontmatter must be a YAML mapping");
    }
    return {
      ok: true,
      frontmatter: parsed as Record<string, unknown>,
      body: normalized.slice(fmMatch[0].length),
      lineOffset: fmMatch[0].split("\n").length - 1,
    };
  } catch (err) {
    return {
      ok: false,
      reason: "invalid",
      line: 2,
      message: `Invalid YAML frontmatter: ${String(err)}`,
    };
  }
}

/** Serialize a YAML frontmatter block delimited by `---`. */
export function stringifyYamlFrontmatter(
  fields: Record<string, unknown>,
): string {
  return `---\n${stringifyYaml(fields).trimEnd()}\n---\n`;
}

/** Assert an output file path does not exist yet and ensure its parent directory exists. */
export async function assertNewOutputPath(
  outputPath: string,
  errorMessage?: string,
): Promise<string> {
  const resolved = path.resolve(outputPath);
  if (await exists(resolved)) {
    fail(
      "OUTPUT_EXISTS",
      errorMessage ?? `Refusing to overwrite existing output: ${resolved}`,
    );
  }
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  return resolved;
}

/** Assert an output directory path does not exist yet. */
export async function assertNewOutputDir(
  outputDir: string,
  errorMessage?: string,
): Promise<string> {
  const resolved = path.resolve(outputDir);
  if (await exists(resolved)) {
    fail(
      "OUTPUT_EXISTS",
      errorMessage ??
        `Refusing to overwrite existing output directory: ${resolved}`,
    );
  }
  return resolved;
}

/** Expand comma-separated shard files or directories into sorted `.md`/`.json` paths. */
export async function resolveShardInputFiles(
  shardInput: string,
  options: {
    missingMessage?: (resolved: string) => string;
    emptyMessage?: string;
  } = {},
): Promise<string[]> {
  const parts = shardInput
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const files: string[] = [];

  const walk = async (dir: string): Promise<void> => {
    const entries = (await fs.readdir(dir, { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name, "en"),
    );
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (
        entry.isFile() &&
        entry.name !== "shards-index.json" &&
        (entry.name.endsWith(".md") || entry.name.endsWith(".json"))
      ) {
        files.push(full);
      }
    }
  };

  for (const part of parts) {
    const resolved = path.resolve(part);
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat) {
      fail(
        "SHARD_MISSING",
        options.missingMessage
          ? options.missingMessage(resolved)
          : `Shard input does not exist: ${resolved}`,
      );
    }
    if (stat.isDirectory()) await walk(resolved);
    else files.push(resolved);
  }
  if (files.length === 0) {
    fail(
      "SHARD_MISSING",
      options.emptyMessage ?? "No shard .md or .json files found",
    );
  }
  return files;
}

/** Return true when both worker identities are non-empty and distinct (case/whitespace normalized). */
export function isDistinctActor(producer: string, verifier: string): boolean {
  const p = producer.trim().toLowerCase();
  const v = verifier.trim().toLowerCase();
  return Boolean(p && v && p !== v);
}
