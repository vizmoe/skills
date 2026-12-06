import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertOnlyOptions,
  buildHelp,
  parseCliArgs,
  parsePositiveInt,
  parseTheme,
  qaOptions,
  required,
  splitCsv,
  validateCrossCommandFlags,
} from "../packages/cli/src/args.js";
import { formatHuman } from "../packages/cli/src/human.js";
import { compactPayload, runCli } from "../packages/cli/src/runner.js";
import {
  isAuthoringCommand,
  runAuthoringCommand,
} from "../packages/cli/src/commands/authoring.js";
import { runEpubCommand } from "../packages/cli/src/commands/epub.js";
import { isTranslateSubcommand } from "../packages/cli/src/commands/translate.js";
import { candidate, copyBook } from "./helpers.js";
import { packArchive } from "../packages/core/src/zip.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function execCli(argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    signal: new AbortController().signal,
  });
  return { code, stdout, stderr };
}

async function makeFixtureEpub(): Promise<{ dir: string; epubPath: string }> {
  const dir = await copyBook("literature");
  tempDirs.push(dir);
  const bytes = await candidate(dir);
  const epubPath = path.join(dir, "sample.epub");
  await fs.writeFile(epubPath, bytes);
  return { dir, epubPath };
}

describe("CLI argument helpers and cross-command validation", () => {
  it("parses scalar helpers and rejects invalid values", () => {
    expect(required("ok", "field")).toBe("ok");
    expect(() => required(undefined, "field")).toThrow(/Missing field/u);

    expect(parsePositiveInt(undefined, "--jobs")).toBeUndefined();
    expect(parsePositiveInt("4", "--jobs")).toBe(4);
    expect(() => parsePositiveInt("0", "--jobs")).toThrow(/positive integer/u);
    expect(() => parsePositiveInt("abc", "--jobs")).toThrow(
      /positive integer/u,
    );

    expect(splitCsv(undefined)).toBeUndefined();
    expect(splitCsv("sup, code, , pre")).toEqual(["sup", "code", "pre"]);

    expect(qaOptions(undefined)).toBeUndefined();
    expect(qaOptions("full")).toEqual({ coverage: "full" });
    expect(qaOptions("stratified")).toEqual({ coverage: "stratified" });
    expect(() => qaOptions("partial")).toThrow(/full or stratified/u);

    expect(parseTheme(undefined)).toBeUndefined();
    expect(parseTheme("literature")).toBe("literature");
    expect(parseTheme("technical")).toBe("technical");
    expect(() => parseTheme("comic")).toThrow(/literature or technical/u);

    const parsed = parseCliArgs([
      "metadata",
      "series-audit",
      "a.epub",
      "--json",
    ]);
    expect(() =>
      assertOnlyOptions(
        parsed.values,
        parsed.positionals,
        3,
        new Set(["json"]),
        "bad",
      ),
    ).not.toThrow();
    expect(() =>
      assertOnlyOptions(
        parsed.values,
        parsed.positionals,
        2,
        new Set(["json"]),
        "wrong positional count",
      ),
    ).toThrow(/wrong positional count/u);

    const help = buildHelp(["quillbind demo"]);
    expect(help).toContain("quillbind demo");
    expect(help).toContain("--json writes JSON to stdout");
  });

  it("enforces cross-command option boundaries", () => {
    const allowedCases: string[][] = [
      ["metadata", "cover-audit", "a.epub", "--image", "c.jpg"],
      ["metadata", "edition", "sel.json", "--page", "p.html", "--output", "o"],
      [
        "metadata",
        "cover-fetch",
        "sel.json",
        "--lock",
        "l.json",
        "--output",
        "o",
      ],
      [
        "metadata",
        "tags-audit",
        "a.epub",
        "--vocabulary",
        "v.json",
        "--decisions",
        "d.json",
      ],
      [
        "novel",
        "fetch",
        "https://example.com",
        "--volumes",
        "1",
        "--delay",
        "0",
      ],
      [
        "epub",
        "convert",
        "a.epub",
        "--to",
        "china",
        "--glossary",
        "g.json",
        "--keep-vertical",
        "--output",
        "b.epub",
      ],
      [
        "epub",
        "translate-plan",
        "a.epub",
        "--target-lang",
        "zh-Hans",
        "--mode",
        "bilingual",
        "--token-budget",
        "1000",
        "--output",
        "p.json",
      ],
      [
        "pdf",
        "inspect",
        "a.pdf",
        "--pages",
        "1",
        "--dpi",
        "150",
        "--verification",
        "v.json",
      ],
      [
        "epub",
        "enrich",
        "a.epub",
        "--bookwalker",
        "bw.json",
        "--output",
        "b.epub",
      ],
      [
        "manga",
        "package",
        "dir",
        "--bookwalker",
        "bw.json",
        "--page-order",
        "o.json",
        "--output",
        "v.cbz",
      ],
      ["init", "dir", "--theme", "technical"],
      ["epub", "link-notes", "a.epub", "--dry-run"],
      ["epub", "check-notes", "a.epub", "--execute-scripts"],
      ["preflight", "dir", "--qa-coverage", "stratified"],
    ];
    for (const argv of allowedCases) {
      const { values, positionals } = parseCliArgs(argv);
      expect(() =>
        validateCrossCommandFlags(values, positionals[0], positionals[1]),
      ).not.toThrow();
    }

    const rejectedCases: [string[], RegExp][] = [
      [["init", "dir", "--image", "a.jpg"], /--image/u],
      [["init", "dir", "--page", "a.html"], /--page/u],
      [["init", "dir", "--lock", "a.json"], /--lock/u],
      [["init", "dir", "--vocabulary", "v.json"], /--vocabulary/u],
      [["init", "dir", "--decisions", "d.json"], /--decisions/u],
      [["init", "dir", "--volumes", "1"], /Novel options/u],
      [["init", "dir", "--to", "china"], /--to is supported/u],
      [["init", "dir", "--spec", "s.json"], /--spec is supported/u],
      [["init", "dir", "--glossary", "g.json"], /--glossary is supported/u],
      [["init", "dir", "--keep-vertical"], /--keep-vertical/u],
      [["init", "dir", "--target-lang", "zh"], /Translation options/u],
      [["init", "dir", "--verification", "v.json"], /--verification/u],
      [["init", "dir", "--token-budget", "100"], /--token-budget/u],
      [["init", "dir", "--pages", "1"], /PDF options/u],
      [["init", "dir", "--bookwalker", "b.json"], /--bookwalker/u],
      [["init", "dir", "--page-order", "o.json"], /Manga page options/u],
      [["doctor", "--theme", "literature"], /--theme is supported/u],
      [["doctor", "--dry-run"], /--dry-run/u],
      [["doctor", "--execute-scripts"], /--execute-scripts/u],
      [["doctor", "--qa-coverage", "full"], /--qa-coverage/u],
      [["--dry-run"], /--dry-run/u],
    ];
    for (const [argv, pattern] of rejectedCases) {
      const { values, positionals } = parseCliArgs(argv);
      expect(() =>
        validateCrossCommandFlags(values, positionals[0], positionals[1]),
      ).toThrow(pattern);
    }
  });
});

describe("CLI runner, dispatch, and human formatter", () => {
  it("handles help, version, compactPayload, and unknown commands", async () => {
    const helpHuman = await execCli(["--help"]);
    expect(helpHuman.code).toBe(0);
    expect(helpHuman.stderr).toContain("Quillbind");

    const helpJson = await execCli(["--help", "--json"]);
    expect(helpJson.code).toBe(0);
    expect(JSON.parse(helpJson.stdout).help).toContain("quillbind init");

    const bare = await execCli([]);
    expect(bare.code).toBe(0);
    expect(bare.stderr).toContain("quillbind init");

    const ver = await execCli(["version", "--json"]);
    expect(ver.code).toBe(0);
    expect(JSON.parse(ver.stdout).version).toBeTruthy();

    const verFlag = await execCli(["--version"]);
    expect(verFlag.code).toBe(0);
    expect(verFlag.stderr).toContain("quillbind");

    const unknownJson = await execCli(["nope", "--json"]);
    expect(unknownJson.code).toBe(1);
    expect(JSON.parse(unknownJson.stdout).code).toBe("COMMAND_UNKNOWN");

    const unknownHuman = await execCli(["nope"]);
    expect(unknownHuman.code).toBe(1);
    expect(unknownHuman.stderr).toContain("COMMAND_UNKNOWN");

    expect(
      compactPayload({
        preserved: [1, 2],
        unchangedResources: ["a"],
        references: ["r1", "r2", "r3"],
        cases: [{ id: 1 }],
        nested: [{ kept: true }],
      }),
    ).toEqual({
      preservedCount: 2,
      unchangedResourcesCount: 1,
      referencesCount: 3,
      casesCount: 1,
      nested: [{ kept: true }],
    });
  });

  it("runs authoring, fast inspect, taxonomy, schema, formats, init, preview, and preflight", async () => {
    expect(isAuthoringCommand("init")).toBe(true);
    expect(isAuthoringCommand("nope")).toBe(false);
    expect(isTranslateSubcommand("translate-plan")).toBe(true);
    expect(isTranslateSubcommand("audit")).toBe(false);

    const schemaRes = await execCli(["schema"]);
    expect(schemaRes.code).toBe(0);
    expect(schemaRes.stderr).toContain("properties");

    const formatsRes = await execCli(["formats", "--json"]);
    expect(formatsRes.code).toBe(0);
    expect(JSON.parse(formatsRes.stdout).inputs).toContain("markdown-book");

    const formatsHuman = await execCli(["formats"]);
    expect(formatsHuman.code).toBe(0);
    expect(formatsHuman.stderr).toContain("Inputs:");

    const taxList = await execCli(["taxonomy", "list"]);
    expect(taxList.code).toBe(0);
    const taxListJson = await execCli(["taxonomy", "list", "--json"]);
    expect(taxListJson.code).toBe(0);
    const firstTagId = (
      JSON.parse(taxListJson.stdout).subjects as { id: string }[]
    )[0]!.id;

    const taxExplain = await execCli(["taxonomy", "explain", firstTagId]);
    expect(taxExplain.code).toBe(0);
    expect(taxExplain.stderr).toContain(firstTagId);

    expect(
      (await execCli(["taxonomy", "explain", "no-such-tag", "--json"])).code,
    ).toBe(1);
    expect((await execCli(["taxonomy", "bad", "--json"])).code).toBe(1);

    const work = await makeTempDir("qb-cli-init-");
    const initDir = path.join(work, "my-book");
    const initRes = await execCli([
      "init",
      initDir,
      "--theme",
      "technical",
      "--json",
    ]);
    expect(initRes.code).toBe(0);
    expect(JSON.parse(initRes.stdout).root).toBe(initDir);

    expect(
      (
        await execCli([
          "init",
          path.join(work, "bad-import"),
          "--from",
          initDir,
          "--config",
          path.join(initDir, "book.yaml"),
          "--theme",
          "literature",
          "--json",
        ])
      ).code,
    ).toBe(1);

    const prepDir = path.join(work, "prepared");
    const prepRes = await execCli([
      "init",
      prepDir,
      "--from",
      initDir,
      "--config",
      path.join(initDir, "book.yaml"),
      "--json",
    ]);
    expect(prepRes.code).toBe(0);

    const glossaryPath = path.join(work, "glossary.txt");
    await fs.writeFile(glossaryPath, "Foo=Bar\n", "utf8");
    const badBuild = await execCli([
      "build",
      initDir,
      "--glossary",
      glossaryPath,
      "--json",
    ]);
    expect(badBuild.code).toBe(1);
    expect(JSON.parse(badBuild.stdout).code).toBe("ARGUMENT_REQUIRED");

    const { dir: fixtureDir, epubPath } = await makeFixtureEpub();

    const preflightRes = await execCli([
      "preflight",
      fixtureDir,
      "--qa-coverage",
      "stratified",
    ]);
    expect(preflightRes.code).toBe(0);
    expect(preflightRes.stderr).toContain("QA projection");

    const previewRes = await execCli([
      "preview",
      fixtureDir,
      "--qa-coverage",
      "stratified",
    ]);
    expect(previewRes.code).toBe(0);
    expect(previewRes.stderr).toContain("Preview:");
    const inspectHuman = await execCli(["inspect", epubPath]);
    expect(inspectHuman.code).toBe(0);
    expect(inspectHuman.stderr).toBeTruthy();

    const inspectCompact = await execCli([
      "epub",
      "inspect",
      epubPath,
      "--compact",
      "--json",
    ]);
    expect(inspectCompact.code).toBe(0);
    const compactObj = JSON.parse(inspectCompact.stdout);
    expect(compactObj.operation).toBe("inspect");
    expect(compactObj.title).toBeTruthy();

    expect((await execCli(["inspect", "--json"])).code).toBe(1);
    expect((await execCli(["validate", "--json"])).code).toBe(1);

    const directInspect = await runAuthoringCommand(
      {
        values: { summary: true },
        positionals: ["inspect", epubPath],
        command: "inspect",
        subcommand: epubPath,
        third: undefined,
        parsedTheme: undefined,
        jsonMode: false,
        signal: new AbortController().signal,
      },
      "inspect",
    );
    expect(directInspect.humanOutput).toBeTruthy();
  });

  it("dispatches epub, translate, metadata, manga, novel, and pdf CLI handlers", async () => {
    const { dir, epubPath } = await makeFixtureEpub();

    // EPUB subcommands
    const auditRes = await execCli(["epub", "audit", epubPath, "--json"]);
    expect(auditRes.code).toBe(0);

    const splitPlanPath = path.join(dir, "split-plan.json");
    const splitPlanRes = await execCli([
      "epub",
      "split-plan",
      epubPath,
      "--output",
      splitPlanPath,
      "--json",
    ]);
    expect(splitPlanRes.code).toBe(0);

    expect(
      (
        await execCli([
          "epub",
          "split-plan",
          epubPath,
          "--output",
          splitPlanPath,
          "--online",
          "--json",
        ])
      ).code,
    ).toBe(1);

    const linkDry = await execCli([
      "epub",
      "link-notes",
      epubPath,
      "--dry-run",
      "--json",
    ]);
    expect(linkDry.code).toBe(0);

    const checkNotesRes = await execCli(["epub", "check-notes", epubPath]);
    expect(checkNotesRes.code).toBe(0);
    expect(checkNotesRes.stderr).toContain("Popup notes:");

    expect(
      (
        await execCli([
          "epub",
          "convert",
          epubPath,
          "--theme",
          "technical",
          "--to",
          "china",
          "--output",
          path.join(dir, "out.epub"),
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect((await execCli(["epub", "bogus", epubPath, "--json"])).code).toBe(1);

    const directEpubInspect = await runEpubCommand({
      values: { summary: true },
      positionals: ["epub", "inspect", epubPath],
      command: "epub",
      subcommand: "inspect",
      third: epubPath,
      parsedTheme: undefined,
      jsonMode: false,
      signal: new AbortController().signal,
    });
    expect(directEpubInspect.humanOutput).toBeTruthy();

    // Translate subcommands
    const planPath = path.join(dir, "t-plan.json");
    const tPlan = await execCli([
      "epub",
      "translate-plan",
      epubPath,
      "--target-lang",
      "en",
      "--mode",
      "bilingual",
      "--exclude-tags",
      "code,pre",
      "--token-budget",
      "4000",
      "--auto-classify",
      "--output",
      planPath,
      "--json",
    ]);
    expect(tPlan.code).toBe(0);

    const shardsDir = path.join(dir, "t-shards");
    const tShards = await execCli([
      "epub",
      "translate-shard-init",
      planPath,
      "--output",
      shardsDir,
      "--format",
      "md",
      "--json",
    ]);
    expect(tShards.code).toBe(0);

    const tVal = await execCli([
      "epub",
      "translate-validate-shard",
      shardsDir,
      "--plan",
      planPath,
      "--json",
    ]);
    expect([0, 1]).toContain(tVal.code);
    expect(JSON.parse(tVal.stdout).status).toBeDefined();

    expect(
      (
        await execCli([
          "epub",
          "translate-plan",
          epubPath,
          "--target-lang",
          "zh-Hans",
          "--mode",
          "bad",
          "--output",
          planPath,
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "epub",
          "translate-shard-init",
          planPath,
          "--format",
          "yaml",
          "--output",
          shardsDir,
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "epub",
          "translate-build",
          epubPath,
          "--style",
          "invalid",
          "--plan",
          planPath,
          "--translations",
          planPath,
          "--verification",
          planPath,
          "--output",
          path.join(dir, "bi.epub"),
          "--json",
        ])
      ).code,
    ).toBe(1);

    // Metadata subcommands
    for (const sub of [
      "bibliography-audit",
      "tags-audit",
      "ratings-audit",
      "series-audit",
      "cover-audit",
    ]) {
      const res = await execCli(["metadata", sub, epubPath, "--json"]);
      expect(res.code).toBe(0);
    }
    expect((await execCli(["metadata", "resolve", dir, "--json"])).code).toBe(
      0,
    );
    expect(
      (await execCli(["metadata", "unknown", epubPath, "--json"])).code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "metadata",
          "series-audit",
          epubPath,
          "--online",
          "--json",
        ])
      ).code,
    ).toBe(1);

    // Manga & Novel validation paths
    expect((await execCli(["manga", "unknown", dir, "--json"])).code).toBe(1);
    expect((await execCli(["manga", "package", "--json"])).code).toBe(1);

    expect(
      (await execCli(["novel", "inspect", "a", "extra", "--json"])).code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "novel",
          "inspect",
          "https://example.com",
          "--delay",
          "bad",
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "novel",
          "inspect",
          "https://example.com",
          "--online",
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "novel",
          "inspect",
          "https://example.com",
          "--volumes",
          "1",
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect(
      (await execCli(["novel", "bogus", "https://example.com", "--json"])).code,
    ).toBe(1);

    // PDF CLI option parsers and dispatch error paths
    expect((await execCli(["pdf", "unknown", "a.pdf", "--json"])).code).toBe(1);
    expect(
      (
        await execCli([
          "pdf",
          "inspect",
          "a.pdf",
          "--tile-mode",
          "bad",
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "pdf",
          "inspect",
          "a.pdf",
          "--tiles",
          "--tile-mode",
          "none",
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "pdf",
          "inspect",
          "a.pdf",
          "--preview-format",
          "gif",
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "pdf",
          "shard-init",
          "s.json",
          "--format",
          "xml",
          "--output",
          dir,
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "pdf",
          "enhance-image",
          "a.png",
          "--upscale",
          "4",
          "--output",
          path.join(dir, "o.png"),
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "pdf",
          "enhance-image",
          "a.png",
          "--deskew",
          "NaN",
          "--output",
          path.join(dir, "o.png"),
          "--json",
        ])
      ).code,
    ).toBe(1);
    expect(
      (await execCli(["pdf", "ledger", "bogus", "spec.json", "--json"])).code,
    ).toBe(1);

    const workDir = await makeTempDir("qb-pdf-clean-");
    const cleanDry = await execCli([
      "pdf",
      "clean-work",
      workDir,
      "--force",
      "--dry-run",
      "--json",
    ]);
    expect(cleanDry.code).toBe(0);

    // CBZ metadata audit sanity check
    const cbzPath = path.join(dir, "comic.cbz");
    await fs.writeFile(
      cbzPath,
      packArchive(
        new Map([
          [
            "ComicInfo.xml",
            Buffer.from("<ComicInfo><Title>Test Comic</Title></ComicInfo>"),
          ],
        ]),
        946684800,
      ),
    );
    expect(
      (await execCli(["metadata", "bibliography-audit", cbzPath, "--json"]))
        .code,
    ).toBe(0);
  });

  it("formats all human report variants cleanly", () => {
    expect(formatHuman("schema", { a: 1 })).toContain('"a": 1');
    expect(formatHuman("version", "plain")).toBe("plain\n");
    expect(
      formatHuman("novel", {
        operation: "novel-inspect",
        title: "Book",
        url: "https://example.com",
        volumes: [{ number: 1, title: "Vol 1", chapters: [{ id: 1 }] }],
      }),
    ).toContain("1. Vol 1 (1 chapters)");

    expect(
      formatHuman("novel", {
        operation: "novel-fetch",
        status: "pass",
        root: "/tmp/book",
        report: "/tmp/book/r.json",
        projects: [
          {
            artifact: { path: "/tmp/a.epub", sha256: "abc" },
            reports: { summaryMarkdown: "/tmp/s.md" },
          },
          { root: "/tmp/p", readiness: { metadata: "ok" } },
        ],
      }),
    ).toContain("Released: /tmp/a.epub");

    expect(
      formatHuman("manga", {
        operation: "manga-package",
        status: "pass",
        artifact: { path: "/tmp/v.cbz", sha256: "def" },
        pages: ["001.jpg"],
        metadata: { releaseDate: "2024-01-01" },
        reports: { json: "/tmp/r.json" },
        readerCompatibility: "CBZ",
      }),
    ).toContain("Pages: 1");

    expect(
      formatHuman("metadata", {
        operation: "bookwalker-metadata",
        lock: "l.json",
        metadata: { releaseDate: "2024-01-01", dateBasis: "ebook" },
      }),
    ).toContain("Original release date: 2024-01-01");

    expect(
      formatHuman("metadata", {
        operation: "bookwalker-search",
        lock: "s.json",
        candidates: [{ id: 1 }, { id: 2 }],
      }),
    ).toContain("Candidates: 2");

    expect(
      formatHuman("metadata", {
        operation: "cover-fetch",
        output: "c.jpg",
        lock: "c.lock.json",
      }),
    ).toContain("Cover: c.jpg");

    expect(
      formatHuman("metadata", {
        operation: "catalog-metadata",
        lock: "cat.json",
      }),
    ).toContain("Source lock: cat.json");

    const rich = formatHuman("pdf", {
      status: "pass",
      documents: ["ch1"],
      cases: [{ id: 1 }],
      root: "/tmp/r",
      metadata: { title: "My PDF" },
      classification: "born-digital",
      pageCount: 12,
      renderManifestPath: "/tmp/m.json",
      shards: ["s1", "s2"],
      targetLanguage: "zh-Hans",
      undecidedSignatures: 2,
      unverifiedPages: [3, 4],
      checks: [{ tool: "java", status: "ok", version: "21", detail: "ready" }],
      internal: { status: "pass" },
      epubcheck: { version: "5.4.0", exitCode: 0 },
      validation: { status: "pass" },
      actions: [
        {
          classification: "safe",
          ruleId: "R1",
          resource: "ch1.xhtml",
          message: "fixed",
        },
      ],
      diagnostics: [
        { severity: "warning", code: "W1", source: "ch1", message: "note" },
      ],
      operation: "repair-directory",
      repaired: 1,
      total: 1,
      failed: 0,
      reports: { markdown: "i.md", json: "i.json", summaryMarkdown: "s.md" },
      requiredFields: ["title"],
    });
    expect(rich).toContain("PDF classification: born-digital (12 pages)");
    expect(rich).toContain("Undecided signatures: 2");
    expect(rich).toContain("Pages requiring verification: 3, 4");
    expect(rich).toContain("EPUBCheck: 5.4.0 (exit 0)");
    expect(rich).toContain("[warning W1] ch1: note");
    expect(rich).toContain("Reading copies: 1/1; failed: 0");
    expect(rich).toContain("Required fields: title");

    expect(
      formatHuman("taxonomy", {
        id: "fiction",
        label: "Fiction",
        description: "Narrative prose",
      }),
    ).toContain("Narrative prose");
  });
});
