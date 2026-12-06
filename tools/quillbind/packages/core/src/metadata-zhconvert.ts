import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { checkAbort, fail } from "./errors.js";
import { readSourceFile } from "./files.js";
import { sha256 } from "./hash.js";
import { stable } from "./json.js";
import {
  ZhconvertSession,
  conversionTarget,
  conversionTargets,
  normalizeZhconvertGlossary,
  readZhconvertGlossaryFile,
  type ConversionTarget,
  type ZhconvertGlossary,
} from "./zhconvert.js";

const han = /\p{Script=Han}/u;

export const metadataZhconvertInputSchema = z.strictObject({
  target: z.enum(conversionTargets).default("china"),
  fields: z.record(z.string().min(1), z.string()),
});

export type MetadataZhconvertInput = z.infer<
  typeof metadataZhconvertInputSchema
>;

export const metadataZhconvertLockSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("quillbind-metadata-zhconvert"),
  provider: z.literal("https://zhconvert.org/"),
  notice: z.string().min(1),
  target: z.enum(conversionTargets),
  converter: z.string().min(1),
  language: z.string().min(1),
  inputSha256: z.string().regex(/^[a-f0-9]{64}$/),
  glossarySha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  revision: z.string().min(1).nullable(),
  sourceFields: z.record(z.string().min(1), z.string()),
  fields: z.record(z.string().min(1), z.string()),
  entries: z.array(
    z.strictObject({
      sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
      outputSha256: z.string().regex(/^[a-f0-9]{64}$/),
      text: z.string(),
    }),
  ),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});

export type MetadataZhconvertLock = z.infer<typeof metadataZhconvertLockSchema>;

function normalizeInput(
  raw: unknown,
  overrideTarget?: ConversionTarget,
  glossary?: ZhconvertGlossary,
): {
  target: ConversionTarget;
  sourceFields: Record<string, string>;
  inputSha256: string;
  glossarySha256: string | null;
} {
  const parsed = metadataZhconvertInputSchema.safeParse(raw);
  if (!parsed.success) {
    fail(
      "ZHCONVERT_INPUT",
      "Supply fields (non-empty string map) and optional target (default: china)",
      parsed.error.issues,
    );
  }
  const keys = Object.keys(parsed.data.fields).sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  if (keys.length === 0) {
    fail("ZHCONVERT_INPUT", "Supply at least one metadata field to convert");
  }
  const target = overrideTarget
    ? conversionTarget(overrideTarget)
    : parsed.data.target;
  const sourceFields = Object.fromEntries(
    keys.map((key) => [key, parsed.data.fields[key]]),
  );
  const glossarySha256 = normalizeZhconvertGlossary(glossary).sha256;
  const inputSha256 = sha256(
    stable(
      glossarySha256
        ? { target, fields: sourceFields, glossarySha256 }
        : { target, fields: sourceFields },
    ),
  );
  return { target, sourceFields, inputSha256, glossarySha256 };
}

/** Convert metadata fields via https://zhconvert.org/ and return an immutable digest-bound lock. */
export async function collectMetadataZhconvert(
  input: unknown,
  options: {
    target?: ConversionTarget;
    glossary?: ZhconvertGlossary;
    signal?: AbortSignal;
    apiKey?: string;
    fetcher?: typeof fetch;
  } = {},
): Promise<MetadataZhconvertLock> {
  const { target, sourceFields, inputSha256, glossarySha256 } = normalizeInput(
    input,
    options.target,
    options.glossary,
  );
  const keys = Object.keys(sourceFields);
  const session = new ZhconvertSession({
    target,
    glossary: options.glossary,
    online: true,
    signal: options.signal,
    apiKey: options.apiKey,
    fetcher: options.fetcher,
  });
  const translatedValues = await session.translate(
    keys.map((key) => sourceFields[key]),
  );
  const fields = Object.fromEntries(
    keys.map((key, index) => [key, translatedValues[index]]),
  );
  const report = session.report();
  const content = {
    schemaVersion: 1 as const,
    kind: "quillbind-metadata-zhconvert" as const,
    provider: "https://zhconvert.org/" as const,
    notice: report.notice,
    target,
    converter: report.converter,
    language: report.language,
    inputSha256,
    ...(glossarySha256 ? { glossarySha256 } : {}),
    revision: report.revision,
    sourceFields,
    fields,
    entries: session.snapshot(),
  };
  return { ...content, digest: sha256(stable(content)) };
}

function indexVerifiedLockEntries(
  entries: MetadataZhconvertLock["entries"],
): Map<string, string> {
  const bySource = new Map<string, string>();
  for (const entry of entries) {
    if (bySource.has(entry.sourceSha256)) {
      fail(
        "ZHCONVERT_LOCK_INVALID",
        "Metadata zhconvert lock contains duplicate source hashes",
      );
    }
    if (sha256(entry.text) !== entry.outputSha256) {
      fail(
        "ZHCONVERT_LOCK_INVALID",
        "Metadata zhconvert lock entry output hash mismatch",
      );
    }
    bySource.set(entry.sourceSha256, entry.text);
  }
  return bySource;
}

function verifyLockedFields(
  content: Omit<MetadataZhconvertLock, "digest">,
  bySource: ReadonlyMap<string, string>,
): void {
  const sourceKeys = Object.keys(content.sourceFields).sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  const outputKeys = Object.keys(content.fields).sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  if (stable(sourceKeys) !== stable(outputKeys)) {
    fail(
      "ZHCONVERT_LOCK_INVALID",
      "Metadata zhconvert lock field keys do not match sourceFields",
    );
  }
  for (const key of sourceKeys) {
    const src = content.sourceFields[key];
    const expected = han.test(src) ? bySource.get(sha256(src)) : src;
    if (expected === undefined || content.fields[key] !== expected) {
      fail(
        "ZHCONVERT_LOCK_INVALID",
        `Metadata zhconvert lock field "${key}" does not match locked response`,
      );
    }
  }
}

/** Parse and cryptographically verify an offline metadata zhconvert lock file. */
export function readMetadataZhconvertLock(
  source: string,
): MetadataZhconvertLock {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    fail("ZHCONVERT_LOCK_INVALID", "Invalid metadata zhconvert JSON lock");
  }
  const parsed = metadataZhconvertLockSchema.safeParse(raw);
  if (!parsed.success) {
    fail(
      "ZHCONVERT_LOCK_INVALID",
      "Invalid metadata zhconvert lock structure",
      parsed.error.issues,
    );
  }
  const { digest, ...content } = parsed.data;
  if (digest !== sha256(stable(content))) {
    fail(
      "ZHCONVERT_LOCK_INVALID",
      "Metadata zhconvert lock digest mismatch; regenerate with --online",
    );
  }
  const bySource = indexVerifiedLockEntries(content.entries);
  if (content.entries.length > 0 && content.revision === null) {
    fail(
      "ZHCONVERT_LOCK_INVALID",
      "Metadata zhconvert lock is missing dictionary revision",
    );
  }
  verifyLockedFields(content, bySource);
  return parsed.data;
}

export async function resolveMetadataZhconvert(
  inputFile: string,
  options: {
    output: string;
    target?: ConversionTarget;
    glossary?: string | ZhconvertGlossary;
    online?: boolean;
    signal?: AbortSignal;
    apiKey?: string;
    fetcher?: typeof fetch;
  },
) {
  let rawInput: unknown;
  try {
    rawInput = JSON.parse((await readSourceFile(inputFile)).toString("utf8"));
  } catch {
    fail("ZHCONVERT_INPUT", "Invalid metadata zhconvert input JSON");
  }
  const resolvedGlossary =
    typeof options.glossary === "string"
      ? await readZhconvertGlossaryFile(options.glossary)
      : options.glossary;
  const { target, inputSha256 } = normalizeInput(
    rawInput,
    options.target,
    resolvedGlossary,
  );
  const output = path.resolve(options.output);

  if (!options.online) {
    const lock = readMetadataZhconvertLock(
      (await readSourceFile(output)).toString("utf8"),
    );
    if (lock.target !== target || lock.inputSha256 !== inputSha256) {
      fail(
        "ZHCONVERT_LOCK_STALE",
        "Metadata zhconvert input, target, or glossary changed; create a new online lock",
      );
    }
    return {
      status: "pass" as const,
      operation: "metadata-zhconvert" as const,
      provider: lock.provider,
      notice: lock.notice,
      target: lock.target,
      converter: lock.converter,
      language: lock.language,
      revision: lock.revision,
      ...(lock.glossarySha256 ? { glossarySha256: lock.glossarySha256 } : {}),
      fields: lock.fields,
      lock: output,
      digest: lock.digest,
      mode: "offline" as const,
    };
  }

  const lock = await collectMetadataZhconvert(rawInput, {
    target,
    glossary: resolvedGlossary,
    signal: options.signal,
    apiKey: options.apiKey,
    fetcher: options.fetcher,
  });
  checkAbort(options.signal);
  await fs.mkdir(path.dirname(output), { recursive: true });
  const temporary = `${output}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, stable(lock) + "\n", { flag: "wx" });
    checkAbort(options.signal);
    await fs.link(temporary, output).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") {
        fail(
          "OUTPUT_EXISTS",
          "Metadata zhconvert locks are immutable; select a new output path for a refreshed lock",
        );
      }
      throw error;
    });
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return {
    status: "pass" as const,
    operation: "metadata-zhconvert" as const,
    provider: lock.provider,
    notice: lock.notice,
    target: lock.target,
    converter: lock.converter,
    language: lock.language,
    revision: lock.revision,
    ...(lock.glossarySha256 ? { glossarySha256: lock.glossarySha256 } : {}),
    fields: lock.fields,
    lock: output,
    digest: lock.digest,
    mode: "online" as const,
  };
}
