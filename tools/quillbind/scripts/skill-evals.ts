import fs from "node:fs/promises";
import path from "node:path";
import {
  destinationDir,
  json,
  readJson,
  repoRoot,
  runScenario,
  sha256,
  skillDir,
  type ScenarioHandler,
  type ScenarioResult,
} from "./evals/harness.js";
import {
  runAuthorPreviewScenario,
  runBlogPreparationScenario,
  runInspectScenario,
  runMissingValidatorScenario,
  runReleaseHandoffScenario,
  runUnsupportedInputScenario,
} from "./evals/authoring.js";
import { runScriptedNotesScenario } from "./evals/maintenance.js";
import { runPdfWorkflowScenario } from "./evals/pdf.js";
import { runBilingualTranslationScenario } from "./evals/bilingual.js";

const scenarioHandlers: Record<string, ScenarioHandler> = {
  "inspect-only": runInspectScenario,
  "no-rebuild": runInspectScenario,
  "blog-preparation": runBlogPreparationScenario,
  "properties-whitelist": runBlogPreparationScenario,
  "isbn-null": runBlogPreparationScenario,
  "author-preview": runAuthorPreviewScenario,
  "missing-validator": runMissingValidatorScenario,
  "unsupported-input": runUnsupportedInputScenario,
  "pdf-workflow": runPdfWorkflowScenario,
  "bilingual-translation": runBilingualTranslationScenario,
  "scripted-notes": runScriptedNotesScenario,
  "release-handoff": runReleaseHandoffScenario,
};

const catalog = await readJson<{
  scenarios: { id: string; prompt: string; expected: string[] }[];
}>(path.join(repoRoot, "tests/skill-evals/scenarios.json"));
await fs.mkdir(destinationDir, { recursive: true });
const results: ScenarioResult[] = [];

let scenarioChain = Promise.resolve();
for (const scenario of catalog.scenarios) {
  scenarioChain = scenarioChain.then(() =>
    runScenario(scenario, scenarioHandlers, results),
  );
}
await scenarioChain;

const report = {
  schemaVersion: 1,
  mode: "scripted-skill-workflows",
  helper: "../../skills/quillbind/scripts/quillbind.ts",
  node: process.versions.node,
  skillSha256: sha256(await fs.readFile(path.join(skillDir, "SKILL.md"))),
  status: process.exitCode ? "fail" : "pass",
  scenarios: results,
  independentAgentEvaluation: {
    status: "not-run",
    reason:
      "These runs execute explicit workflows; they do not measure an independent model choosing actions from the prompt.",
  },
};
await json(path.join(destinationDir, "report.json"), report);
await fs.writeFile(
  path.join(destinationDir, "report.md"),
  [
    `# ${report.status === "pass" ? "✅ PASS" : "❌ FAIL"} · Quillbind Skill Workflow Evaluation`,
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Status | ${report.status === "pass" ? "✅ PASS" : "❌ FAIL"} |`,
    `| Target Standard | EPUB 3.4 |`,
    `| Node | \`${report.node}\` |`,
    `| Scenarios | ${results.filter((r) => r.status === "pass").length} / ${results.length} passed |`,
    `| Skill SHA-256 | \`${report.skillSha256.slice(0, 12)}\` |`,
    "",
    "## Scenarios",
    "",
    "| Scenario | Status | Helper Calls |",
    "| --- | --- | ---: |",
    ...results.map(
      (result) =>
        `| \`${result.id}\` | ${result.status === "pass" ? "✅ Pass" : "❌ Fail"} | ${result.trace.length} |`,
    ),
    "",
    "> **Scope:** Executed the real Skill helper in isolated fixtures inspecting exit codes, parsed artifacts, source hashes, and reports. Independent agent selection: NOT RUN.",
    "",
  ].join("\n"),
);
