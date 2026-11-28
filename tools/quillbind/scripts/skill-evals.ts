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
    "# Skill workflow evaluation",
    "",
    `Result: ${report.status}`,
    "",
    "Executed the real Skill helper in isolated fixtures. Assertions inspect command exits, parsed artifacts, source hashes and current-run reports.",
    "",
    ...results.map(
      (result) =>
        `- ${result.id}: ${result.status} (${result.trace.length} helper calls)`,
    ),
    "",
    "Independent agent selection: NOT RUN. The scenario catalog can be used for a separate agent run; these scripted workflows do not establish autonomous task selection or answer quality.",
    "",
  ].join("\n"),
);
