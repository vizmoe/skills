import fs from "node:fs/promises";
import path from "node:path";
import { conversionTarget, type ConversionOptions } from "./zhconvert.js";
import { convertChineseContent } from "./chinese-conversion.js";
import { convertWithLock } from "./conversion-lock.js";
import { horizontalizeEpubBytes } from "./horizontalize-core.js";
import { doctor, releaseGates } from "./pipeline.js";
import { ReleaseReporter } from "./reporting.js";
import { checkAbort, fail } from "./errors.js";
import { json } from "./json.js";
import { readSourceFile } from "./files.js";
import { sha256 } from "./hash.js";
import { isKindleBytes, unpackKindle } from "./kindle.js";
import type { BookTheme } from "./styles.js";

export async function convertEpub(
  file: string,
  options: ConversionOptions & {
    output: string;
    theme?: BookTheme;
    lockPath?: string;
    /** Convert vertical-writing layouts to horizontal-tb (defaults to true for target "china"). */
    horizontalize?: boolean;
  },
) {
  conversionTarget(options.target);
  checkAbort(options.signal);
  const output = path.resolve(options.output);
  if (
    path.resolve(file) === output ||
    (await fs.lstat(output).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return false;
      },
    ))
  )
    fail(
      "OUTPUT_EXISTS",
      "Conversion output must be a new path; original EPUB is protected",
    );
  const rawBytes = await readSourceFile(file);
  const unpackedBytes = isKindleBytes(rawBytes)
    ? unpackKindle(rawBytes, { theme: options.theme }).bytes
    : rawBytes;
  const shouldHorizontalize =
    options.horizontalize ?? options.target === "china";
  const horizontalized = shouldHorizontalize
    ? horizontalizeEpubBytes(unpackedBytes)
    : undefined;
  const bytes = horizontalized ? horizontalized.bytes : unpackedBytes;
  await fs.mkdir(path.dirname(output), { recursive: true });
  const lockfile = output + ".conversion.lock";
  const lock = await fs
    .open(lockfile, "wx")
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST")
        fail("CONVERSION_BUSY", "Another conversion owns the output lock");
      throw error;
    });
  const reports = output + ".reports";
  const summary = new ReleaseReporter(reports, "convert", path.resolve(file));
  const candidate = output + `.${summary.runId}.candidate.epub`;
  try {
    const environment = await summary.check("environment", () => doctor());
    if (environment.status === "fail")
      fail(
        "ENVIRONMENT_ERROR",
        "Required toolchain is unavailable",
        environment.checks,
      );
    const converted = await summary.check("conversion", async () =>
      convertWithLock(
        bytes,
        options,
        options.lockPath
          ? path.resolve(options.lockPath)
          : `${path.resolve(file)}.${options.target}.conversion.lock.json`,
      ),
    );
    checkAbort(options.signal);
    await fs.writeFile(candidate, converted.bytes, { flag: "wx" });
    const gates = await releaseGates(candidate, reports, {
      signal: options.signal,
      reporter: summary,
    });
    const firstSha256 = sha256(converted.bytes);
    const reproducibility = await summary.check("reproducibility", async () => {
      const repeated = await convertChineseContent(bytes, converted.session);
      const secondSha256 = sha256(repeated.bytes);
      const result = {
        status: firstSha256 === secondSha256 ? "pass" : "fail",
        firstSha256,
        secondSha256,
        conversion: "frozen API responses",
      };
      if (result.status === "fail")
        fail("NONDETERMINISTIC_BUILD", "Repeated converted EPUB bytes differ");
      return result;
    });
    checkAbort(options.signal);
    // A concurrent creator or dangling symlink must never be overwritten.
    await fs.link(candidate, output);
    const artifact = {
      path: output,
      sha256: firstSha256,
      size: converted.bytes.length,
      mediaType: "application/epub+zip",
    };
    const report = {
      status: "pass" as const,
      targetStandard: "EPUB 3.4",
      artifact,
      gates,
      conversion: {
        ...converted.report,
        ...(horizontalized
          ? {
              horizontalized: horizontalized.changed,
              horizontalizeChanges: horizontalized.changes,
            }
          : {}),
      },
      reproducibility,
      runId: summary.runId,
      reports: summary.paths,
    };
    await json(path.join(reports, "build.json"), report);
    await summary.finish(artifact);
    return report;
  } catch (error) {
    const e = error as Error & { code?: string; details?: unknown };
    await summary.finish(undefined, error);
    await json(path.join(reports, "build.json"), {
      status: "fail",
      code: e.code ?? "CONVERSION_FAILED",
      message: e.message,
      details: e.details,
      runId: summary.runId,
      reports: summary.paths,
    });
    throw error;
  } finally {
    await fs.rm(candidate, { force: true });
    await lock.close();
    await fs.unlink(lockfile);
  }
}
