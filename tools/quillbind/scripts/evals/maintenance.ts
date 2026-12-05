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

interface RepairOutput {
  status: string;
  targetStandard: string;
  gates: { scriptedNotesPreserved?: boolean };
}

export async function runScriptedNotesScenario(
  ctx: ScenarioContext,
): Promise<boolean> {
  const source = path.join(ctx.root, "scripted.epub");
  const reports = path.join(ctx.root, "notes-reports");
  const repaired = path.join(ctx.root, "repaired.epub");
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
  const repairedResult = await ctx.invoke<RepairOutput>([
    "epub",
    "repair",
    source,
    "--output",
    repaired,
  ]);
  assert.equal(repairedResult.status, "pass");
  assert.equal(repairedResult.targetStandard, "EPUB 3.4");
  assert.equal(repairedResult.gates.scriptedNotesPreserved, true);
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
    "Static inspection did not execute scripts; actual click/keyboard checks passed before and after unified EPUB 3.4 repair",
    "Unified EPUB 3.4 repair preserved scripted dependencies without intermediate plan files; source hash unchanged",
  );
  return false;
}
