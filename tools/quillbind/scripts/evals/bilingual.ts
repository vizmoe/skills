import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  BILINGUAL_SCHEMA_VERSION,
  type TranslationMergedFile,
  type TranslationPlan,
  type TranslationVerificationFile,
} from "../../packages/core/src/index.js";
import { json, readJson, sha256, type ScenarioContext } from "./harness.js";

async function translateShardFile(
  file: string,
  workerIndex: number,
  unitById: ReadonlyMap<string, TranslationPlan["units"][number]>,
): Promise<void> {
  const original = await fs.readFile(file, "utf8");
  const updated = original
    .replace('translatedBy: ""', `translatedBy: "worker-eval-${workerIndex}"`)
    .replace(
      /^(:{3,})target\{id="([^"]+)"\}\n\1$/gmu,
      (_, fence: string, uid: string) => {
        const unit = unitById.get(uid)!;
        const markers = unit.markers.map((m) => m.token).join(" ");
        const markerSuffix = markers ? ` ${markers}` : "";
        return `${fence}target{id="${uid}"}\n中文双语译文（${uid}）${markerSuffix}。\n${fence}`;
      },
    );
  await fs.writeFile(file, updated, "utf8");
}

export async function runBilingualTranslationScenario(
  ctx: ScenarioContext,
): Promise<boolean> {
  await ctx.prepare();
  const prev = await ctx.invoke<{ candidate: { path: string } }>([
    "preview",
    ctx.output,
  ]);
  const srcEpub = prev.candidate.path;
  const srcBefore = sha256(await fs.readFile(srcEpub));

  const planPath = path.join(ctx.root, "translation-plan.json");
  const planOut = await ctx.invoke<{
    status: string;
    undecidedSignatures: number;
  }>([
    "epub",
    "translate-plan",
    srcEpub,
    "--target-lang",
    "zh-Hans",
    "--output",
    planPath,
  ]);
  assert.equal(planOut.status, "pass");
  assert.ok(planOut.undecidedSignatures > 0);

  const blockedShard = await ctx.invoke<{ code: string }>(
    [
      "epub",
      "translate-shard-init",
      planPath,
      "--output",
      path.join(ctx.root, "blocked-shards"),
    ],
    1,
  );
  assert.equal(blockedShard.code, "TRANSLATION_PLAN_UNDECIDED");

  const plan = await readJson<TranslationPlan>(planPath);
  for (const row of plan.ledger) {
    row.action = row.key.endsWith(" #num") ? "skip" : "translate";
    row.decidedBy = "agent";
    row.contentType = row.key.endsWith(" #num")
      ? "folio-number"
      : "book-content";
  }
  await json(planPath, plan);

  const shardsDir = path.join(ctx.root, "shards");
  const shardInit = await ctx.invoke<{
    status: string;
    shards: { file: string }[];
  }>([
    "epub",
    "translate-shard-init",
    planPath,
    "--format",
    "md",
    "--output",
    shardsDir,
  ]);
  assert.equal(shardInit.status, "pass");

  const unitById = new Map(plan.units.map((u) => [u.id, u]));
  await Promise.all(
    shardInit.shards.map((s, idx) =>
      translateShardFile(s.file, idx + 1, unitById),
    ),
  );

  const valOut = await ctx.invoke<{ status: string }>([
    "epub",
    "translate-validate-shard",
    shardsDir,
    "--plan",
    planPath,
  ]);
  assert.equal(valOut.status, "pass");

  const mergedPath = path.join(ctx.root, "translations.merged.json");
  const mergeOut = await ctx.invoke<{ status: string }>([
    "epub",
    "translate-merge",
    planPath,
    "--shards",
    shardsDir,
    "--output",
    mergedPath,
  ]);
  assert.equal(mergeOut.status, "pass");
  const merged = await readJson<TranslationMergedFile>(mergedPath);

  const selfVerPath = path.join(ctx.root, "self-ver.json");
  await json(selfVerPath, {
    schemaVersion: BILINGUAL_SCHEMA_VERSION,
    kind: "quillbind-translation-verification",
    sourceSha256: merged.sourceSha256,
    planSha256: merged.planSha256,
    verifierId: merged.shards[0].translatedBy,
    verifiedAt: "2026-11-28T00:00:00Z",
    shards: merged.shards.map((s) => ({
      shardId: s.shardId,
      translatedBy: s.translatedBy,
      verifiedBy: s.translatedBy,
      contentSha256: s.contentSha256,
      status: "verified",
      unresolved: [],
    })),
  } satisfies TranslationVerificationFile);
  const selfCheck = await ctx.invoke<{ status: string }>(
    [
      "epub",
      "translate-check",
      mergedPath,
      "--plan",
      planPath,
      "--verification",
      selfVerPath,
    ],
    1,
  );
  assert.equal(selfCheck.status, "fail");

  const verPath = path.join(ctx.root, "verification.json");
  await json(verPath, {
    schemaVersion: BILINGUAL_SCHEMA_VERSION,
    kind: "quillbind-translation-verification",
    sourceSha256: merged.sourceSha256,
    planSha256: merged.planSha256,
    verifierId: "verifier-eval",
    verifiedAt: "2026-11-28T00:00:00Z",
    shards: merged.shards.map((s) => ({
      shardId: s.shardId,
      translatedBy: s.translatedBy,
      verifiedBy: "verifier-eval",
      contentSha256: s.contentSha256,
      status: "verified",
      unresolved: [],
    })),
  } satisfies TranslationVerificationFile);
  const goodCheck = await ctx.invoke<{ status: string }>([
    "epub",
    "translate-check",
    mergedPath,
    "--plan",
    planPath,
    "--verification",
    verPath,
  ]);
  assert.equal(goodCheck.status, "pass");

  const outEpub = path.join(ctx.root, "bilingual.epub");
  const built = await ctx.invoke<{
    status: string;
    reproducible: boolean;
    validation: { status: string };
    qa: { status: string };
  }>([
    "epub",
    "translate-build",
    srcEpub,
    "--plan",
    planPath,
    "--translations",
    mergedPath,
    "--verification",
    verPath,
    "--output",
    outEpub,
  ]);
  assert.equal(built.status, "pass");
  assert.equal(built.reproducible, true);
  assert.equal(built.validation.status, "pass");
  assert.equal(built.qa.status, "pass");
  assert.equal(sha256(await fs.readFile(srcEpub)), srcBefore);

  ctx.evidence.push(
    "Undecided translation plan blocked before coordinator classification",
    "Worker Markdown shards round-tripped with atomic inline markers preserved",
    "Self-approved verification rejected; independent verifier record enabled verified bilingual EPUB build",
    "Bilingual EPUB passed internal validation, lintCss, EPUBCheck, and sampled reading QA with source unchanged",
  );
  return false;
}
