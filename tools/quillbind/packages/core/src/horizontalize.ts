import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { inspectBytes } from "./epub.js";
import { checkAbort, fail } from "./errors.js";
import { readSourceFile } from "./files.js";
import { sha256, sha256File } from "./hash.js";
import { json } from "./json.js";
import { checkEpubConformance, validateInternal } from "./validate.js";
import { runInspectedQa } from "./qa.js";
import {
  detectChineseScript,
  horizontalizeEpubBytes,
} from "./horizontalize-core.js";

export {
  detectChineseScript,
  detectVerticalLayout,
  horizontalizeEpubBytes,
  type ChineseScriptDetection,
  type VerticalLayoutReport,
} from "./horizontalize-core.js";

/** Convert a vertical-writing EPUB into a validated, idempotent horizontal EPUB 3.4 file. */
export async function horizontalizeEpub(
  file: string,
  options: { output: string; reports?: string; signal?: AbortSignal },
) {
  checkAbort(options.signal);
  const source = path.resolve(file);
  const output = path.resolve(options.output);
  if (
    source === output ||
    (await fs.lstat(output).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return false;
      },
    ))
  ) {
    fail(
      "OUTPUT_EXISTS",
      "Horizontalize output must be a new path; original EPUB is protected",
    );
  }
  const rawBytes = await readSourceFile(source);
  const inputSha256 = sha256(rawBytes);
  const result = horizontalizeEpubBytes(rawBytes);
  const repeated = horizontalizeEpubBytes(result.bytes);
  if (!repeated.bytes.equals(result.bytes)) {
    fail(
      "HORIZONTALIZE_NOT_IDEMPOTENT",
      "Repeated horizontalization changed output bytes",
    );
  }

  const reports = path.resolve(options.reports ?? `${output}.reports`);
  await fs.mkdir(reports, { recursive: true });
  await fs.mkdir(path.dirname(output), { recursive: true });
  const candidate = `${output}.${randomUUID()}.candidate.epub`;
  try {
    await fs.writeFile(candidate, result.bytes, { flag: "wx" });
    const inspected = inspectBytes(result.bytes, true);
    const internal = validateInternal(inspected);
    const [validation, qa] = await Promise.all([
      checkEpubConformance(candidate, { reports, signal: options.signal }),
      runInspectedQa(candidate, inspected, {
        coverage: "stratified",
        screenshots: "failures-only",
        preserveSourceStyles: true,
        reports: path.join(reports, "qa"),
        signal: options.signal,
      }),
    ]);
    if (validation.status !== "pass") {
      fail(
        "HORIZONTALIZE_VALIDATION",
        "Horizontalized EPUB failed EPUBCheck (EPUB 3.4) validation",
        validation,
      );
    }
    if (qa.status !== "pass") {
      fail(
        "HORIZONTALIZE_QA",
        "Horizontalized EPUB failed browser QA verification",
        qa.diagnostics,
      );
    }
    checkAbort(options.signal);
    if ((await sha256File(source)) !== inputSha256) {
      fail("SOURCE_CHANGED", "Source file changed during horizontalization");
    }
    await fs.link(candidate, output);
    const payload = {
      status: "pass" as const,
      operation: "horizontalize" as const,
      targetStandard: "EPUB 3.4",
      source,
      inputSha256,
      artifact: {
        path: output,
        sha256: inspected.sha256,
        size: result.bytes.length,
        mediaType: "application/epub+zip" as const,
      },
      changed: result.changed,
      changes: result.changes,
      verticalBefore: result.verticalBefore,
      verticalAfter: result.verticalAfter,
      chineseScript: detectChineseScript(inspected),
      idempotent: true,
      validation: {
        internal: internal.status,
        epubcheck: validation.status,
      },
      qa: {
        status: qa.status,
        cases: qa.cases.length,
        coverage: qa.coverage.strategy,
      },
      reports,
    };
    await json(path.join(reports, "summary.json"), payload);
    return payload;
  } finally {
    await fs.rm(candidate, { force: true });
  }
}
