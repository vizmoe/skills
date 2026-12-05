import fs from "node:fs/promises";
import path from "node:path";
import { digest, digestFile, object, requireValue } from "./tag-vocabulary.ts";

export interface CodedError extends Error {
  code?: string;
}

export interface AuditIssue {
  code: string;
  [key: string]: unknown;
}

export function check(condition: unknown, message: string): asserts condition {
  requireValue(condition, "DELIVERY_INPUT", message);
}

export async function writeExclusiveJson(
  outputPath: string | undefined,
  value: unknown,
): Promise<void> {
  const payload = JSON.stringify(value, null, 2) + "\n";
  if (!outputPath) {
    process.stdout.write(payload);
    return;
  }
  const resolved = path.resolve(outputPath);
  await fs
    .lstat(resolved)
    .then(() => {
      throw Object.assign(
        new Error(`Refusing to overwrite existing output: ${resolved}`),
        { code: "OUTPUT_EXISTS" },
      );
    })
    .catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, payload, { flag: "wx" });
  process.stdout.write(payload);
}

export async function writeExclusiveText(
  outputPath: string,
  payload: string,
): Promise<void> {
  const resolved = path.resolve(outputPath);
  await fs
    .lstat(resolved)
    .then(() => {
      throw Object.assign(
        new Error(`Refusing to overwrite existing output: ${resolved}`),
        { code: "OUTPUT_EXISTS" },
      );
    })
    .catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, payload, { flag: "wx" });
}

export async function lstatIfExists(filePath: string) {
  return fs.lstat(filePath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
}

export function formatUnknownValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  return JSON.stringify(value) ?? typeof value;
}

export async function readEvidenceJson(
  filePath: string,
): Promise<
  { ok: true; value: Record<string, unknown>; sha256: string } | { ok: false }
> {
  const bytes = await fs.readFile(path.resolve(filePath)).catch(() => null);
  if (!bytes) return { ok: false };
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (!object(parsed)) return { ok: false };
    return { ok: true, value: parsed, sha256: digest(bytes) };
  } catch {
    return { ok: false };
  }
}

export async function verifyDiskFileSha256(
  filePath: unknown,
  expectedSha: unknown,
): Promise<"ok" | "missing" | "mismatch"> {
  if (
    typeof filePath !== "string" ||
    typeof expectedSha !== "string" ||
    !/^[a-f0-9]{64}$/u.test(expectedSha)
  ) {
    return "mismatch";
  }
  const actual = await digestFile(path.resolve(filePath)).catch(() => null);
  if (!actual) return "missing";
  return actual === expectedSha ? "ok" : "mismatch";
}
