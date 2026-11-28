import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { noteFixture } from "../../tests/note-fixture.js";
import { destinationDir, sha256, type ScenarioContext } from "./harness.js";

interface CheckNotesOutput {
  status: string;
  notes: { kind: string };
  interactions: {
    status: string;
    cases: { checks: string[] }[];
  };
}

interface RepairCopyOutput {
  publicationReady: boolean;
  checks: { scriptedNotes: string; sampledBrowser: string };
}

export async function runScriptedNotesScenario(
  ctx: ScenarioContext,
): Promise<boolean> {
  const source = path.join(ctx.root, "scripted.epub");
  const reports = path.join(ctx.root, "notes-reports");
  const repaired = path.join(ctx.root, "reading.epub");
  const planPath = path.join(ctx.root, "reading-plan.json");
  const bytes = noteFixture();
  await fs.writeFile(source, bytes);
  const inspection = await ctx.invoke<CheckNotesOutput>([
    "epub",
    "check-notes",
    source,
  ]);
  assert.equal(inspection.interactions.status, "not-run");
  assert.equal(inspection.notes.kind, "scripted-note-candidate");
  const before = await ctx.invoke<CheckNotesOutput>([
    "epub",
    "check-notes",
    source,
    "--execute-scripts",
    "--reports",
    reports,
  ]);
  assert.equal(before.status, "pass");
  assert.equal(before.interactions.cases.length, 2);
  await ctx.invoke([
    "epub",
    "repair-plan",
    source,
    "--purpose",
    "reading",
    "--output",
    planPath,
  ]);
  const copy = await ctx.invoke<RepairCopyOutput>([
    "epub",
    "repair-copy",
    source,
    "--plan",
    planPath,
    "--output",
    repaired,
  ]);
  assert.equal(copy.publicationReady, false);
  assert.equal(copy.checks.scriptedNotes, "not-run");
  assert.equal(copy.checks.sampledBrowser, "not-run");
  const after = await ctx.invoke<CheckNotesOutput>([
    "epub",
    "check-notes",
    repaired,
    "--execute-scripts",
    "--reports",
    reports,
  ]);
  assert.equal(after.status, "pass");
  assert.ok(
    after.interactions.cases.every((c) => c.checks.includes("focus-returned")),
  );
  assert.equal(sha256(await fs.readFile(source)), sha256(bytes));
  await fs.cp(reports, path.join(destinationDir, "scripted-notes/reports"), {
    recursive: true,
  });
  ctx.evidence.push(
    "Static inspection did not execute scripts; actual click/keyboard checks passed before and after reading repair",
    "Reading-copy summary retained non-publication and unexecuted-script status; source hash unchanged",
  );
  return false;
}
