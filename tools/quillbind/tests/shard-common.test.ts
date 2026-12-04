import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertNewOutputDir,
  assertNewOutputPath,
  chooseColonFence,
  extractYamlFrontmatter,
  isDistinctActor,
  resolveShardInputFiles,
  stringifyYamlFrontmatter,
} from "../packages/core/src/shard-common.js";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("shard-common foundation primitives", () => {
  it("selects collision-free colon fences", () => {
    expect(chooseColonFence("plain text")).toBe(":::");
    expect(chooseColonFence("contains ::: fence")).toBe("::::");
    expect(chooseColonFence("contains ::::: five colons")).toBe("::::::");
  });

  it("round-trips YAML frontmatter with BOM/CRLF tolerance and reports invalid frontmatter", () => {
    const rendered =
      stringifyYamlFrontmatter({ shardId: "shard-001", count: 2 }) +
      "\nBody line\n";
    const parsed = extractYamlFrontmatter(
      `\uFEFF${rendered.replace(/\n/g, "\r\n")}`,
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.frontmatter).toEqual({ shardId: "shard-001", count: 2 });
      expect(parsed.body.trim()).toBe("Body line");
      expect(parsed.lineOffset).toBe(4);
    }

    const missing = extractYamlFrontmatter("# No frontmatter\n");
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.reason).toBe("missing");
      expect(missing.line).toBe(1);
    }

    const nonMapping = extractYamlFrontmatter("---\n- a\n- b\n---\n");
    expect(nonMapping.ok).toBe(false);
    if (!nonMapping.ok) {
      expect(nonMapping.reason).toBe("invalid");
      expect(nonMapping.line).toBe(2);
    }
  });

  it("enforces exclusive output paths and directories", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-shard-"));
    tempDirs.push(root);

    const outFile = await assertNewOutputPath(
      path.join(root, "nested/output.json"),
    );
    await fs.writeFile(outFile, "{}\n");
    await expect(assertNewOutputPath(outFile)).rejects.toThrow(
      /Refusing to overwrite/,
    );

    const outDir = await assertNewOutputDir(path.join(root, "shards"));
    await fs.mkdir(outDir);
    await expect(assertNewOutputDir(outDir)).rejects.toThrow(
      /Refusing to overwrite/,
    );
  });

  it("expands sorted shard files across directories while skipping shards-index.json", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-shards-"));
    tempDirs.push(root);
    await fs.mkdir(path.join(root, "sub"), { recursive: true });
    await fs.writeFile(path.join(root, "shards-index.json"), "{}");
    await fs.writeFile(path.join(root, "notes.txt"), "ignored");
    await fs.writeFile(path.join(root, "b.md"), "b");
    await fs.writeFile(path.join(root, "sub/a.json"), "{}");

    const files = await resolveShardInputFiles(root);
    expect(files.map((f) => path.relative(root, f))).toEqual([
      "b.md",
      path.join("sub", "a.json"),
    ]);

    await expect(
      resolveShardInputFiles(path.join(root, "missing")),
    ).rejects.toThrow(/does not exist/);
  });

  it("reads strictly from shards-index.json manifest when present and supports filenameFilter", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-manifest-shards-"),
    );
    tempDirs.push(root);
    const shardDir = path.join(root, "shard-01");
    await fs.mkdir(shardDir, { recursive: true });
    const p1 = path.join(shardDir, "p0001.md");
    const stray = path.join(shardDir, "p0617-notes.md");
    await fs.writeFile(p1, "page 1");
    await fs.writeFile(stray, "stray note copy");
    await fs.writeFile(
      path.join(root, "shards-index.json"),
      JSON.stringify({
        shards: [{ id: "shard-01", files: [p1] }],
      }),
    );

    const fromManifest = await resolveShardInputFiles(root);
    expect(fromManifest).toEqual([p1]);

    const fromSubdirFiltered = await resolveShardInputFiles(shardDir, {
      filenameFilter: /^(?:p\d+\.(?:md|json)|shard-[^/\\]+\.(?:md|json))$/iu,
    });
    expect(fromSubdirFiltered).toEqual([p1]);
  });

  it("checks producer/verifier actor distinctness case- and whitespace-insensitively", () => {
    expect(isDistinctActor("worker-1", "verifier-1")).toBe(true);
    expect(isDistinctActor("worker-1", " WORKER-1 ")).toBe(false);
    expect(isDistinctActor("", "verifier-1")).toBe(false);
    expect(isDistinctActor("worker-1", "  ")).toBe(false);
  });
});
