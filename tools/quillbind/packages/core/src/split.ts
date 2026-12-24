import fs from "node:fs/promises";
import path from "node:path";
import { splitSource, type SplitSource } from "./split-source.js";
import { splitPlanSchema } from "./split-model.js";
import { splitPackage } from "./split-package.js";
import { taxonomy } from "./config.js";
import { attr, elements, NS } from "./xml.js";
import { sha256, sha256File } from "./hash.js";
import { stable, json } from "./json.js";
import { checkAbort, fail } from "./errors.js";
import { atomicWrite, readSourceFile } from "./files.js";
import { inspectBytes } from "./epub.js";
import { isKindleBytes, isKindlePath, unpackKindle } from "./kindle.js";
import { checkEpubConformance } from "./validate.js";
import {
  createSharedBrowser,
  runInspectedQa,
  type SharedBrowserHandle,
} from "./qa.js";
import { coverQa } from "./cover-qa.js";
import { coverImage } from "./cover-image.js";
import type { z } from "zod";

export type SplitPlan = Omit<z.infer<typeof splitPlanSchema>, "inventory"> & {
  inventory: SplitSource["inventory"];
};
export async function auditSplit(
  bytes: Buffer,
  options: { modified?: string } = {},
): Promise<SplitPlan> {
  const epubBytes = isKindleBytes(bytes) ? unpackKindle(bytes).bytes : bytes;
  const source = splitSource(epubBytes),
    vocabulary = await taxonomy();
  return {
    schemaVersion: 1,
    operation: "split",
    sourceSha256: sha256(bytes),
    vocabularyVersion: vocabulary.version,
    modified:
      options.modified ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    inventory: source.inventory,
    volumes: [],
    omit: [],
    omitNotes: [],
    crossLinks: [],
  };
}
type ParsedSplitPlan = z.infer<typeof splitPlanSchema>;
type PackagedSplitVolume = ReturnType<typeof splitPackage>;

async function runSequential<T>(
  items: readonly T[],
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let chain = Promise.resolve();
  for (const item of items) chain = chain.then(() => fn(item));
  await chain;
}

interface VolumeSelectionState {
  source: SplitSource;
  labels: Set<string>;
  primary: string | undefined;
  identities: Set<string>;
  keys: Set<string>;
  assigned: Map<string, string>;
  previous: number;
}

function validateVolumeMetadataAndRange(
  volume: ParsedSplitPlan["volumes"][number],
  state: VolumeSelectionState,
) {
  const identity = volume.metadata.identifier.toLowerCase();
  if (state.identities.has(identity) || identity === state.primary)
    fail(
      "SPLIT_IDENTITY",
      "Each volume requires its own stable identifier, distinct from the bundle",
    );
  state.identities.add(identity);
  if (state.keys.has(volume.key))
    fail("SPLIT_KEY", "Duplicate volume output key");
  state.keys.add(volume.key);
  if (
    new Set(volume.metadata.tags).size !== volume.metadata.tags.length ||
    volume.metadata.tags.some((tag) => !state.labels.has(tag))
  )
    fail(
      "SPLIT_TAGS",
      "Use exact, distinct labels from the current library vocabulary",
    );
  const from = state.source.units.findIndex((unit) => unit.key === volume.from);
  const through = state.source.units.findIndex(
    (unit) => unit.key === volume.through,
  );
  if (from < 0 || through < from)
    fail("SPLIT_BOUNDARY", "Missing or reversed volume boundaries");
  if (from <= state.previous)
    fail(
      "SPLIT_OVERLAP",
      "Volume boundaries overlap or reverse source reading order",
    );
  state.previous = through;
  return { from, through };
}

function selectSingleVolumeUnits(
  volume: ParsedSplitPlan["volumes"][number],
  state: VolumeSelectionState,
) {
  const { from, through } = validateVolumeMetadataAndRange(volume, state);
  const { units } = state.source;
  if (
    !units[from].boundary ||
    (units[through + 1]?.path === units[through].path &&
      !units[through + 1].boundary)
  )
    fail(
      "SPLIT_BOUNDARY",
      "A shared-document cut requires a reliable block/container anchor; inspect and prepare the source boundary",
    );
  const selected = units.slice(from, through + 1);
  for (const unit of selected) {
    if (state.assigned.has(unit.key))
      fail("SPLIT_OVERLAP", `Duplicate content unit ${unit.key}`);
    state.assigned.set(unit.key, volume.key);
  }
  for (const cover of state.source.inspection.covers) {
    if (
      cover.target.path &&
      state.source.info.documents.has(cover.target.path) &&
      selected.some((unit) => unit.path === cover.target.path) &&
      volume.metadata.cover?.document !== cover.target.path
    )
      fail(
        "SPLIT_COVER",
        "Selected bundle cover needs per-volume evidence or an explicit unit exclusion",
      );
  }
  return selected;
}

function selectVolumeUnits(
  plan: ParsedSplitPlan,
  source: SplitSource,
  labels: Set<string>,
  primary: string | undefined,
) {
  const state: VolumeSelectionState = {
    source,
    labels,
    primary,
    identities: new Set<string>(),
    keys: new Set<string>(),
    assigned: new Map<string, string>(),
    previous: -1,
  };
  const selections = plan.volumes.map((volume) =>
    selectSingleVolumeUnits(volume, state),
  );
  return { selections, assigned: state.assigned };
}

function verifySplitOutcomes(
  plan: ParsedSplitPlan,
  source: SplitSource,
  volumes: PackagedSplitVolume[],
  assigned: Map<string, string>,
  decisions: Set<string>,
) {
  const usedNotes = new Set(volumes.flatMap((volume) => volume.report.notes));
  const omittedNotes = new Set<string>();
  for (const item of plan.omitNotes) {
    if (
      !source.notes.has(item.key) ||
      usedNotes.has(item.key) ||
      omittedNotes.has(item.key)
    )
      fail(
        "SPLIT_NOTE",
        "Note exclusions must identify unused source notes once",
      );
    omittedNotes.add(item.key);
  }
  for (const key of source.notes.keys()) {
    if (!usedNotes.has(key) && !omittedNotes.has(key))
      fail(
        "SPLIT_NOTE",
        `Unassigned source note requires an explicit exclusion: ${key}`,
      );
  }
  const usedLinks = new Set(
    volumes
      .flatMap((volume) => volume.report.crossLinks)
      .map((item) => stable([item.source, item.id, item.href])),
  );
  if ([...decisions].some((key) => !usedLinks.has(key)))
    fail(
      "SPLIT_LINK",
      "Unused cross-volume link decision does not match a removed target",
    );
  const actual = volumes.flatMap((volume) => volume.report.units);
  const duplicates = actual.filter(
    (key, index) => actual.indexOf(key) !== index,
  );
  if (
    duplicates.length ||
    actual.join("\n") !==
      source.units
        .filter((unit) => assigned.has(unit.key))
        .map((unit) => unit.key)
        .join("\n")
  )
    fail(
      "SPLIT_COVERAGE",
      "Independent output coverage/order differs from the source plan",
    );
  return duplicates;
}

export async function applySplit(bytes: Buffer, value: unknown) {
  const parsed = splitPlanSchema.safeParse(value);
  if (!parsed.success)
    fail("SPLIT_PLAN", "Invalid split plan", parsed.error.issues);
  const plan = parsed.data;
  if (plan.sourceSha256 !== sha256(bytes))
    fail("SPLIT_STALE", "Source hash differs from the split plan");
  const epubBytes = isKindleBytes(bytes) ? unpackKindle(bytes).bytes : bytes;
  const source = splitSource(epubBytes);
  const vocabulary = await taxonomy();
  if (plan.vocabularyVersion !== vocabulary.version)
    fail(
      "SPLIT_VOCABULARY",
      "Selected library vocabulary changed; audit and review tags again",
    );
  if (stable(plan.inventory) !== stable(source.inventory))
    fail("SPLIT_INVENTORY", "Source inventory must not be edited");
  const labels = new Set(
    vocabulary.subjects
      .filter((subject) => !subject.deprecated)
      .map((subject) => subject.id),
  );
  const sourceId = attr(
    source.info.packageDocument.documentElement!,
    "unique-identifier",
  );
  const primary = elements(source.info.packageDocument, "identifier", NS.dc)
    .find((node) => attr(node, "id") === sourceId)
    ?.textContent?.toLowerCase();
  const decisions = new Set<string>();
  for (const item of plan.crossLinks) {
    const key = stable([item.source, item.id, item.href]);
    if (decisions.has(key))
      fail("SPLIT_LINK", "Duplicate cross-volume link decision");
    decisions.add(key);
  }
  const { selections, assigned } = selectVolumeUnits(
    plan,
    source,
    labels,
    primary,
  );
  const omitted = new Set<string>();
  for (const item of plan.omit) {
    if (
      !source.units.some((unit) => unit.key === item.unit) ||
      assigned.has(item.unit) ||
      omitted.has(item.unit)
    )
      fail(
        "SPLIT_OMISSION",
        "Omissions must identify unique, unassigned source units",
      );
    omitted.add(item.unit);
  }
  const unassigned = source.units
    .filter((unit) => !assigned.has(unit.key) && !omitted.has(unit.key))
    .map((unit) => unit.key);
  if (unassigned.length)
    fail(
      "SPLIT_COVERAGE",
      "Unassigned content requires a volume or an explicit exclusion reason",
      unassigned,
    );
  const volumes = plan.volumes.map((volume, index) =>
    splitPackage(
      source,
      selections[index],
      volume,
      plan.crossLinks,
      plan.modified,
    ),
  );
  const duplicates = verifySplitOutcomes(
    plan,
    source,
    volumes,
    assigned,
    decisions,
  );
  return {
    volumes,
    report: {
      sourceSha256: plan.sourceSha256,
      planSha256: sha256(stable(plan)),
      vocabularyVersion: plan.vocabularyVersion,
      sourceOrder: source.units.map((unit) => unit.key),
      coverage: volumes.map((volume) => ({
        key: volume.key,
        units: volume.report.units,
        notes: volume.report.notes,
      })),
      omitted: plan.omit,
      omittedNotes: plan.omitNotes,
      unassigned,
      duplicates,
    },
  };
}
export async function auditFileSplit(
  file: string,
  options: { output?: string } = {},
) {
  if (path.extname(file).toLowerCase() !== ".epub" && !isKindlePath(file))
    fail("SPLIT_FORMAT", "Choose an existing EPUB, MOBI or AZW3");
  const plan = await auditSplit(await readSourceFile(file));
  if (options.output)
    await fs.writeFile(options.output, stable(plan), { flag: "wx" });
  return plan;
}

async function verifyStagedVolume(
  volume: PackagedSplitVolume,
  staging: string,
  reports: string,
  output: string,
  sharedBrowser: SharedBrowserHandle,
  signal?: AbortSignal,
) {
  checkAbort(signal);
  const candidate = path.join(staging, `${volume.key}.epub`);
  const volumeReports = path.join(reports, volume.key);
  await fs.mkdir(volumeReports);
  await fs.writeFile(candidate, volume.bytes, { flag: "wx" });
  const volumeInfo = inspectBytes(volume.bytes, true);
  const [validation, qa] = await Promise.all([
    checkEpubConformance(candidate, {
      reports: volumeReports,
      signal,
    }),
    runInspectedQa(candidate, volumeInfo, {
      coverage: "stratified",
      screenshots: "failures-only",
      preserveSourceStyles: true,
      reports: path.join(volumeReports, "qa"),
      sharedBrowser,
      signal,
    }),
  ]);
  if (validation.status !== "pass")
    fail(
      "SPLIT_VALIDATION",
      `Volume failed EPUBCheck (EPUB 3.4) validation: ${volume.key}`,
      validation,
    );
  if (qa.status !== "pass")
    fail("SPLIT_QA", `Volume failed browser QA: ${volume.key}`, qa.diagnostics);
  const actualSha = await sha256File(candidate);
  if (actualSha !== volumeInfo.sha256)
    fail("SPLIT_STALE", "Candidate changed during verification");
  const selectedCover = volume.report.metadata.cover;
  const cover = selectedCover
    ? await coverQa(
        candidate,
        {
          format: "epub",
          image: await coverImage(
            volumeInfo.entries.get(selectedCover.image)!.bytes,
          ),
          imagePath: selectedCover.image,
          documentPath: selectedCover.document,
        },
        path.join(volumeReports, "cover"),
        signal,
        { sharedBrowser, info: volumeInfo, allowSmallCover: true },
      )
    : null;
  return {
    key: volume.key,
    output: path.join(output, `${volume.key}.epub`),
    sha256: actualSha,
    validation,
    qa: { status: qa.status, cases: qa.cases.length },
    cover,
    metadata: volume.report,
  };
}

async function verifyStagedVolumes(
  packagedVolumes: readonly PackagedSplitVolume[],
  staging: string,
  reports: string,
  output: string,
  sharedBrowser: SharedBrowserHandle,
  signal?: AbortSignal,
) {
  type VerifiedVolume = Awaited<ReturnType<typeof verifyStagedVolume>>;
  const volumeSlots: (VerifiedVolume | undefined)[] = new Array(
    packagedVolumes.length,
  );
  let nextVolume = 0;
  const concurrency = Math.min(2, packagedVolumes.length);
  const batchAbort = new AbortController();
  const volumeSignal = signal
    ? AbortSignal.any([signal, batchAbort.signal])
    : batchAbort.signal;
  let firstError: Error | undefined;
  const volumeWorker = async (): Promise<void> => {
    if (nextVolume >= packagedVolumes.length) return;
    checkAbort(volumeSignal);
    const index = nextVolume++;
    volumeSlots[index] = await verifyStagedVolume(
      packagedVolumes[index]!,
      staging,
      reports,
      output,
      sharedBrowser,
      volumeSignal,
    );
    await volumeWorker();
  };
  const settledVolumes = await Promise.allSettled(
    Array.from({ length: concurrency }, () =>
      volumeWorker().catch((error: unknown) => {
        const err = error instanceof Error ? error : new Error(String(error));
        firstError ??= err;
        batchAbort.abort();
        throw err;
      }),
    ),
  );
  if (firstError !== undefined) throw firstError;
  for (const outcome of settledVolumes) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
  return volumeSlots.filter(
    (item): item is VerifiedVolume => item !== undefined,
  );
}

async function assertPathDoesNotExist(target: string) {
  const existsAlready = await fs.lstat(target).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    },
  );
  if (existsAlready)
    fail(
      "OUTPUT_EXISTS",
      "Split output already exists; choose a new directory",
    );
}

export async function splitEpub(
  file: string,
  options: { plan: unknown; output: string; signal?: AbortSignal },
) {
  checkAbort(options.signal);
  if (path.extname(file).toLowerCase() !== ".epub" && !isKindlePath(file))
    fail("SPLIT_FORMAT", "Choose an existing EPUB, MOBI or AZW3");
  const bytes = await readSourceFile(file);
  const result = await applySplit(bytes, options.plan);
  const output = path.resolve(options.output);
  await assertPathDoesNotExist(output);
  await fs.mkdir(path.dirname(output), { recursive: true });
  const reports = output + ".reports";
  await fs.mkdir(reports);
  const staging = await fs.mkdtemp(
    path.join(path.dirname(output), ".quillbind-split-"),
  );
  const published: string[] = [];
  let claimed = false;
  const sharedBrowser = createSharedBrowser();
  try {
    await json(path.join(reports, "plan.json"), options.plan);
    await json(path.join(reports, "coverage.json"), result.report);
    const volumes = await verifyStagedVolumes(
      result.volumes,
      staging,
      reports,
      output,
      sharedBrowser,
      options.signal,
    );
    if ((await sha256File(file)) !== sha256(bytes))
      fail("SPLIT_STALE", "Source changed during verification");
    const stagedHashes = await Promise.all(
      volumes.map((volume) =>
        sha256File(path.join(staging, `${volume.key}.epub`)),
      ),
    );
    for (const [index, volume] of volumes.entries()) {
      if (stagedHashes[index] !== volume.sha256)
        fail(
          "SPLIT_STALE",
          `Candidate changed before batch delivery: ${volume.key}`,
        );
    }
    checkAbort(options.signal);
    await fs.mkdir(output);
    claimed = true;
    await runSequential(volumes, async (volume) => {
      checkAbort(options.signal);
      await fs.link(path.join(staging, `${volume.key}.epub`), volume.output);
      published.push(volume.output);
    });
    const delivered = {
      status: "pass" as const,
      targetStandard: "EPUB 3.4",
      source: path.resolve(file),
      sourceSha256: sha256(bytes),
      output,
      reports,
      volumes,
      coverage: result.report,
      nativeReaderVerification: "not-run",
    };
    await json(path.join(reports, "split.json"), delivered);
    await atomicWrite(
      path.join(reports, "summary.md"),
      [
        `# ✅ Quillbind Split — ${volumes.length} EPUB 3.4 Volume(s)`,
        "",
        `- **Source:** \`${delivered.source}\` (\`${delivered.sourceSha256.slice(0, 12)}\`)`,
        `- **Output:** \`${output}\``,
        "",
        "| Volume | Title | EPUB 3.4 | QA Cases | SHA-256 |",
        "| --- | --- | --- | ---: | --- |",
        ...volumes.map((v) => {
          const title = v.metadata.metadata.title.replaceAll(
            "|",
            String.raw`\|`,
          );
          return `| \`${v.key}.epub\` | ${title} | ✅ Pass | ${v.qa.cases} | \`${v.sha256.slice(0, 12)}\` |`;
        }),
        "",
      ].join("\n"),
    );
    return delivered;
  } catch (error) {
    await Promise.all(published.map((name) => fs.unlink(name)));
    if (claimed) await fs.rmdir(output).catch(() => {});
    await json(path.join(reports, "failure.json"), {
      status: "fail",
      message: (error as Error).message,
    });
    throw error;
  } finally {
    await sharedBrowser.close().catch(() => {});
    await fs.rm(staging, { recursive: true, force: true });
  }
}
