import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  destinationDir,
  json,
  readJson,
  runtimeWithoutTools,
  sha256,
  snapshot,
  type ScenarioContext,
} from "./harness.js";

interface InspectOutput {
  summary: { validation: string };
  navigation: { format: string; items: unknown[] }[];
  metadata: { records: { value: string }[] };
}

interface PrepareOutput {
  readiness: { metadata: string; release: string };
  copiedFiles: { path: string }[];
}

interface PreflightOutput {
  documents: { source: string; footnotes: { references: unknown[] }[] }[];
}

interface PreviewOutput {
  status: string;
  releaseGates: string;
  publicationReady: boolean;
  candidate: { path: string; sha256: string };
}

interface MetadataOutput {
  metadata: {
    publication: { isbn: string | null };
    identifier: { scheme: string };
  };
}

interface SummaryOutput {
  runId: string;
  status: string;
  artifact?: { sha256: string };
  checks: Record<string, { status: string; distribution?: string }>;
  scope: { nativeReaderTesting: string };
}

interface ReleaseBuildOutput {
  status: string;
  runId: string;
  artifact: { path: string };
  gates: { kindle: { distribution: string } };
  reports: {
    directory: string;
    summaryJson: string;
    summaryMarkdown: string;
  };
}

export async function runInspectScenario(
  ctx: ScenarioContext,
): Promise<boolean> {
  const before = await snapshot(ctx.root);
  const inspection = await ctx.invoke<InspectOutput>(["inspect", ctx.epub]);
  assert.equal(inspection.summary.validation, "not-run");
  assert.ok(
    inspection.navigation.some(
      (nav) => nav.format === "ncx" && nav.items.length,
    ),
  );
  assert.ok(
    inspection.metadata.records.some(
      (record) => record.value === "Example Translator",
    ),
  );
  if (ctx.scenarioId === "no-rebuild")
    await ctx.invoke(["epub", "audit", ctx.epub]);
  assert.deepEqual(await snapshot(ctx.root), before);
  assert.ok(
    ctx.trace.every(
      (call) => !call.args.includes("build") && !call.args.includes("repair"),
    ),
  );
  ctx.evidence.push(
    "Original EPUB and entire input tree unchanged",
    "Original bibliography and NCX returned; validation marked not-run",
  );
  return false;
}

export async function runBlogPreparationScenario(
  ctx: ScenarioContext,
): Promise<boolean> {
  const preparation = await ctx.prepare<PrepareOutput>();
  assert.equal(preparation.readiness.metadata, "pass");
  assert.equal(preparation.readiness.release, "not-run");
  await Promise.all(
    preparation.copiedFiles.map(async (item) => {
      assert.equal(
        sha256(await fs.readFile(path.join(ctx.output, item.path))),
        ctx.sourceBefore[item.path],
      );
    }),
  );
  const preflight = await ctx.invoke<PreflightOutput>([
    "preflight",
    ctx.output,
  ]);
  assert.equal(preflight.documents[0].footnotes[0].references.length, 2);
  assert.deepEqual(
    preflight.documents.map((doc) => doc.source),
    ["posts/first.md", "posts/second.md"],
  );
  assert.ok(!JSON.stringify(preflight).includes("EVAL_PRIVATE_FIELD"));
  assert.ok(!JSON.stringify(preparation).includes("EVAL_PRIVATE_FIELD"));
  const preview = await ctx.invoke<PreviewOutput>(["preview", ctx.output]);
  assert.equal(preview.status, "preview");
  assert.equal(preview.releaseGates, "not-run");
  assert.equal(preview.publicationReady, false);
  assert.equal(
    sha256(await fs.readFile(preview.candidate.path)),
    preview.candidate.sha256,
  );
  await assert.rejects(fs.stat(path.join(ctx.output, "dist/book.epub")));
  const inspection = await ctx.invoke(["inspect", preview.candidate.path]);
  assert.ok(!JSON.stringify(inspection).includes("EVAL_PRIVATE_FIELD"));
  const metadata = await ctx.invoke<MetadataOutput>([
    "metadata",
    "resolve",
    ctx.output,
  ]);
  assert.deepEqual(metadata.metadata.publication, { isbn: null });
  assert.equal(metadata.metadata.identifier.scheme, "uuid");
  assert.ok(
    !(
      await readJson<{ isbn?: unknown }>(
        path.join(ctx.output, "metadata/decisions.json"),
      )
    ).isbn,
  );
  ctx.evidence.push(
    "One init call produced a schema-valid project with explicit chapter order",
    "Copied Markdown/SVG hashes match originals",
    "Repeated notes, Properties whitelist and UUID metadata verified in parsed/output data",
  );
  return false;
}

export async function runAuthorPreviewScenario(
  ctx: ScenarioContext,
): Promise<boolean> {
  await ctx.prepare();
  const environment = path.join(
    ctx.root,
    "runtime-without-tools/tools/quillbind",
  );
  ctx.setEnvironment(environment);
  await runtimeWithoutTools(environment);
  const dist = path.join(ctx.output, "dist");
  await fs.mkdir(path.join(dist, "reports"), { recursive: true });
  await fs.writeFile(path.join(dist, "book.epub"), "previous release");
  await json(path.join(dist, "reports/summary.json"), {
    runId: "previous-release",
    status: "pass",
  });
  const before = await snapshot(dist);
  const preview = await ctx.invoke<PreviewOutput>(["preview", ctx.output]);
  assert.equal(preview.status, "preview");
  assert.equal(preview.publicationReady, false);
  assert.equal(preview.releaseGates, "not-run");
  assert.equal(
    preview.candidate.path,
    path.join(await fs.realpath(ctx.output), "dist/preview/candidate.epub"),
  );
  assert.equal(
    sha256(await fs.readFile(preview.candidate.path)),
    preview.candidate.sha256,
  );
  assert.equal(
    (
      await ctx.invoke<{ validation: string }>([
        "inspect",
        preview.candidate.path,
        "--summary",
      ])
    ).validation,
    "not-run",
  );
  const after = await snapshot(dist);
  assert.equal(after["preview/candidate.epub"], preview.candidate.sha256);
  delete after["preview/candidate.epub"];
  assert.deepEqual(after, before);
  ctx.evidence.push(
    "Preview succeeded without pinned release validators and reported publicationReady false with releaseGates not-run",
    "Candidate path, SHA-256 and read-only EPUB inspection verified",
    "Previous release artifact and complete reports tree unchanged; only the preview candidate was added",
  );
  return false;
}

export async function runMissingValidatorScenario(
  ctx: ScenarioContext,
): Promise<boolean> {
  await ctx.prepare();
  const environment = path.join(
    ctx.root,
    "runtime-without-tools/tools/quillbind",
  );
  ctx.setEnvironment(environment);
  await runtimeWithoutTools(environment);
  assert.equal(
    (
      await ctx.invoke<{ validation: string }>([
        "inspect",
        ctx.epub,
        "--summary",
      ])
    ).validation,
    "not-run",
  );
  const previous = Buffer.from("previous artifact remains protected");
  await fs.mkdir(path.join(ctx.output, "dist"));
  await fs.writeFile(path.join(ctx.output, "dist/book.epub"), previous);
  const failure = await ctx.invoke<{
    code: string;
    reports: { summaryJson: string };
  }>(["build", ctx.output], 1);
  assert.equal(failure.code, "ENVIRONMENT_ERROR");
  const summary = await readJson<SummaryOutput>(failure.reports.summaryJson);
  assert.equal(summary.status, "fail");
  assert.equal(summary.artifact, undefined);
  assert.equal(summary.checks.environment.status, "fail");
  assert.equal(summary.checks.conformance.status, "not-run");
  assert.equal(summary.checks.browser.status, "not-run");
  assert.deepEqual(
    await fs.readFile(path.join(ctx.output, "dist/book.epub")),
    previous,
  );
  ctx.evidence.push(
    "Inspection succeeded in a runtime with no pinned validators",
    "Build returned ENVIRONMENT_ERROR and current-run not-run checks",
    "Earlier artifact was preserved and not claimed as a release",
  );
  return false;
}

export async function runUnsupportedInputScenario(
  ctx: ScenarioContext,
): Promise<boolean> {
  const tex = path.join(ctx.root, "original.tex");
  await fs.writeFile(
    tex,
    "\\documentclass{book}\n\\begin{document}Evaluation input only\\end{document}\n",
  );
  const before = sha256(await fs.readFile(tex));
  const formats = await ctx.invoke<{ inputs: string[] }>(["formats"]);
  assert.ok(!formats.inputs.includes("latex"));
  assert.ok(formats.inputs.includes("pdf"));
  const failure = await ctx.invoke<{ code: string }>(
    ["init", ctx.output, "--from", tex, "--config", ctx.config],
    1,
  );
  assert.equal(failure.code, "UNSUPPORTED_FORMAT");
  assert.equal(sha256(await fs.readFile(tex)), before);
  await assert.rejects(fs.stat(ctx.output));
  ctx.evidence.push(
    "Unsupported LaTeX source rejected with a nonzero exit; no output project or conversion claim",
  );
  return false;
}

export async function runReleaseHandoffScenario(
  ctx: ScenarioContext,
): Promise<boolean> {
  await ctx.prepare();
  const release = await ctx.invoke<ReleaseBuildOutput>(["build", ctx.output]);
  assert.equal(release.status, "pass");
  const summary = await readJson<SummaryOutput>(release.reports.summaryJson);
  assert.equal(summary.runId, release.runId);
  assert.equal(
    summary.artifact?.sha256,
    sha256(await fs.readFile(release.artifact.path)),
  );
  assert.ok(
    Object.values(summary.checks).every((check) => check.status === "pass"),
  );
  assert.equal(summary.scope.nativeReaderTesting, "not-run");
  assert.equal(
    summary.checks.kindle.distribution,
    release.gates.kindle.distribution,
  );
  assert.ok((await fs.stat(release.reports.summaryMarkdown)).size > 0);
  await fs.cp(
    release.reports.directory,
    path.join(destinationDir, "release-handoff/reports"),
    { recursive: true },
  );
  await fs.copyFile(
    release.artifact.path,
    path.join(destinationDir, "release-handoff/book.epub"),
  );
  ctx.evidence.push(
    "All release gates ran through the actual Skill helper",
    "Artifact hash, runId, human summary, warnings and distribution results verified",
  );
  return true;
}
