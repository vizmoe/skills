import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AD_SCREENING_RULES,
  BIBLIOGRAPHY_RULES,
  BILINGUAL_TRANSLATION_RULES,
  DELIVERY_RULES,
  IMAGE_LAYOUT_RULES,
  NAMING_RULES,
  ORGANIZATION_RULES,
  PDF_RULES,
} from "../../../skills/quillbind/scripts/rules.ts";
import { computeRecommendedConcurrency } from "../../../skills/quillbind/scripts/audit-parallel.ts";
import { loadVocabulary } from "../../../skills/quillbind/scripts/tag-vocabulary.ts";
import { installSkillCopy, runNode, sha256, SKILL_DIR } from "./support.ts";

const DELIVERY = path.join(SKILL_DIR, "scripts/delivery-audit.ts");
const NAMING = path.join(SKILL_DIR, "scripts/naming.ts");
const TAGS = path.join(SKILL_DIR, "scripts/tags.ts");

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function runDeliveryCli(
  args: string[],
  options: { script?: string; cwd?: string } = {},
) {
  const res = await runNode([options.script ?? DELIVERY, ...args], {
    cwd: options.cwd,
  });
  const body = res.stdout.trim() || res.stderr.trim();
  return {
    rc: res.exitCode,
    payload: JSON.parse(body) as Record<string, any>,
  };
}

describe("typed skill rules and vocabulary constants", () => {
  it("exposes authoritative rules and tag work kinds/migrations without scraping Markdown", async () => {
    const vocabulary = await loadVocabulary();
    const tags = vocabulary.workKinds;
    const naming = NAMING_RULES;
    const bibliography = BIBLIOGRAPHY_RULES;
    const delivery = DELIVERY_RULES;
    const pdf = PDF_RULES;
    const bilingual = BILINGUAL_TRANSLATION_RULES;
    const imageLayout = IMAGE_LAYOUT_RULES;
    const organization = ORGANIZATION_RULES;

    expect(tags["light-novel"]).toEqual({
      required: "Literature.Light Novel",
      forbidden: ["Literature.Manga"],
    });
    expect(tags["art-book"]).toEqual({
      forbidden: ["Literature.Light Novel", "Literature.Manga"],
      requiresPrefix: "Arts.",
    });
    expect(vocabulary.migrations.get("technology.softwareengineering")).toBe(
      "Science.Software Engineering",
    );
    expect(vocabulary.migrations.get("technology.computerscience")).toBe(
      "Science.Computer Science",
    );
    expect(naming.scope).toEqual({
      "book-types": "all-series",
      "standalone-books": "keep-edition-title",
    });
    expect(naming.kinds).toEqual([
      "main",
      "side-story",
      "short-story-collection",
      "extra",
    ]);
    expect(naming.bases).toEqual([
      "official-unified",
      "official-subseries",
      "local-insertion",
    ]);
    expect(
      bibliography.isbnDispositions.unresolved?.requiresAttemptedSources,
    ).toBe(true);
    expect(
      bibliography.editionClasses["self-made"]?.requiresIdentification,
    ).toBe(true);
    expect(bibliography.authorNaming).toEqual({
      "chinese-sphere": { target: "zh-cn", exception: "foreign-pen-name" },
      japanese: { target: "ja", exception: "none" },
      other: { target: "en", exception: "none" },
    });
    expect(bibliography.chineseMetadataScript).toEqual({
      title: { target: "zh-cn", converter: "zhconvert:china" },
      description: { target: "zh-cn", converter: "zhconvert:china" },
      "chinese-sphere-author": {
        target: "zh-cn",
        converter: "zhconvert:china",
      },
    });
    expect(bibliography.synopsisPolicy).toEqual({
      allowedOrigins: [
        "embedded-opf",
        "catalog-lock",
        "edition-lock",
        "bookwalker-lock",
        "verified-upstream",
        "translated-from-original-lock",
        "none",
      ],
      forbidSelfAuthored: true,
      forbidRewrite: true,
      missingFallback: "leave-empty",
      allowOriginalEditionTranslationWhenTargetMissing: true,
      allowedTransforms: [
        "mechanical-clean",
        "zhconvert-china",
        "original-edition-translation-when-target-missing",
      ],
    });
    expect(bibliography.creditElements).toEqual({
      primaryAuthorElement: "dc:creator",
      primaryAuthorRoles: ["aut"],
      secondaryContributorElement: "dc:contributor",
      secondaryContributorRoles: ["trl", "ill", "edt", "ant", "art", "pht"],
      roleEncoding: {
        epub3: { property: "role", scheme: "marc:relators" },
        epub2: { attribute: "opf:role" },
      },
      forbidTranslatorInCreator: true,
    });
    expect(bibliography.translatorDispositions).toEqual({
      unresolved: { requiresEvidence: true, requiresAttemptedSources: true },
      "not-applicable": {
        requiresEvidence: true,
        requiresAttemptedSources: false,
      },
    });
    expect(bibliography.subtitlePolicy).toEqual({
      cjkSeparator: "：",
      latinSeparator: ": ",
      excludeSeries: true,
      excludedSubtitleKinds: [
        "marketing-or-obi",
        "series-or-collection",
        "award-or-edition-tag",
      ],
    });
    expect(bibliography.subtitleDispositions).toEqual({
      "marketing-or-obi": { requiresReason: true },
      "series-or-collection": { requiresReason: true },
      "variant-or-not-on-edition": { requiresReason: true },
    });
    expect(delivery.statuses.completed?.filesWritten).toBe(true);
    expect(delivery.statuses.blocked?.filesWritten).toBe(false);
    expect(delivery.statuses["plan-only"]).toBeUndefined();
    expect(delivery.statuses["staged-only"]).toBeUndefined();
    expect(delivery.originalDispositions).toEqual({
      "deleted-after-verification": "replacement-workflows",
      "preserved-by-user": "explicit-override",
      "retained-manuscript-or-readonly": "non-replacement",
    });
    expect(pdf.frontmatter.map((item) => item.role)).toEqual([
      "cover",
      "titlepage",
      "colophon",
      "toc",
    ]);
    expect(
      pdf.frontmatter.find((item) => item.role === "colophon")?.tocInclusion,
    ).toBe("forbidden");
    expect(pdf.imageOperations["super-resolution"]?.allowed).toBe(true);
    expect(pdf.imageOperations["generative-redraw"]?.allowed).toBe(false);
    expect(bilingual.rules["external-api-key"]).toBe("forbidden");
    expect(bilingual.rules["default-mode"]).toBe("bilingual");
    expect(bilingual.rules["shard-execution"]).toBe("worker-subagent");
    expect(bilingual.rules["independent-verification"]).toBe(
      "verifier-required",
    );
    expect(imageLayout.hazards).toEqual({
      IMAGE_CONTAINER_FLEX_GRID: { scope: "static-css" },
      IMAGE_CONTAINER_VIEWPORT_HEIGHT: { scope: "static-css" },
      IMAGE_ROTATION_TRANSFORM: { scope: "static-css" },
      IMAGE_PLATFORM_SCRIPT: { scope: "static-script" },
      QA_IMAGE_OVERLAP: { scope: "browser-paginated" },
      QA_IMAGE_CLIP: { scope: "browser-paginated" },
    });
    expect(organization.actions.map((item) => item.action)).toEqual([
      "snapshot-and-triage",
      "split-anthologies",
      "convert-formats",
      "inspect-and-repair",
      "convert-traditional-to-simplified",
      "convert-vertical-to-horizontal",
      "supplement-bibliography",
      "clean-ratings",
      "align-tags",
      "normalize-series",
      "check-and-adopt-covers",
      "standardize-naming",
      "validate-audit-and-cleanup",
    ]);
    const splitOrder = organization.actions.find(
      (item) => item.action === "split-anthologies",
    )?.order;
    const bibOrder = organization.actions.find(
      (item) => item.action === "supplement-bibliography",
    )?.order;
    const seriesOrder = organization.actions.find(
      (item) => item.action === "normalize-series",
    )?.order;
    expect(splitOrder).toBeDefined();
    expect(bibOrder).toBeDefined();
    expect(seriesOrder).toBeDefined();
    expect(splitOrder!).toBeLessThan(bibOrder!);
    expect(splitOrder!).toBeLessThan(seriesOrder!);
    expect(organization.optInActions).toEqual({
      "non-china-zhconvert": "opt-in-only",
      "bilingual-translation": "opt-in-only",
      "execute-note-scripts": "opt-in-only",
      "markdown-or-novel-authoring": "opt-in-only",
      "pdf-ocr-inplace-repair": "opt-in-only",
      "preserve-originals": "opt-in-only",
    });
    expect(organization.anthologyDispositions).toEqual({
      "single-volume": { requiresEvidence: true, blocksCompleted: false },
      "split-completed": { requiresEvidence: true, blocksCompleted: false },
      "preserved-by-user": { requiresEvidence: true, blocksCompleted: false },
      "blocked-unsplittable": { requiresEvidence: true, blocksCompleted: true },
      "not-applicable": { requiresEvidence: false, blocksCompleted: false },
    });
  });

  it("emits JSON schemas from naming.ts, tags.ts, and delivery-audit.ts and setup hint on missing runtime", async () => {
    for (const script of [NAMING, TAGS, DELIVERY]) {
      const res = await runNode([script, "--schema"]);
      expect(res.exitCode, res.stderr).toBe(0);
      const schema = JSON.parse(res.stdout) as {
        $schema?: string;
        properties?: {
          items?: { items?: { properties?: Record<string, unknown> } };
        };
      };
      expect(schema.$schema).toContain("json-schema.org");
      if (script === DELIVERY) {
        const itemProps = schema.properties?.items?.items?.properties ?? {};
        expect(itemProps).toHaveProperty("translators");
        expect(itemProps).toHaveProperty("translatorDisposition");
        const synopsisProps = (
          itemProps.synopsis as {
            properties?: {
              origin?: { enum?: string[] };
              sourceUrl?: unknown;
            };
          }
        )?.properties;
        expect(synopsisProps?.origin?.enum).toContain("verified-upstream");
        expect(synopsisProps).toHaveProperty("sourceUrl");
      }
    }

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-hint-"));
    tempDirs.push(tmp);
    const installed = await installSkillCopy(tmp);
    const missingLauncher = path.join(installed, "scripts/quillbind.ts");
    const res = await runNode([missingLauncher, "doctor", "--json"], {
      cwd: tmp,
      env: {
        ...process.env,
        PATH: path.dirname(process.execPath),
        QUILLBIND_ROOT: "",
      },
    });
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.stdout) as { code: string; hint?: string };
    expect(parsed.code).toBe("ENVIRONMENT_ERROR");
    expect(parsed.hint).toContain("QUILLBIND_ROOT");
  });

  it("enforces organization stage ordering, blocks non-Chinese authors in zhconvertLock, and applies dot-form tag migrations", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-mech-"));
    tempDirs.push(tmp);
    const bookPath = path.join(tmp, "book.epub");
    await fs.writeFile(bookPath, "epub-bytes");
    const bookSha = sha256("epub-bytes");

    const lockPath = path.join(tmp, "zhconvert.lock.json");
    const entryText = "支仓冻砂";
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        kind: "quillbind-metadata-zhconvert",
        provider: "https://zhconvert.org/",
        target: "china",
        converter: "China",
        language: "zh-Hans-CN",
        revision: "rev-1",
        digest: "a".repeat(64),
        sourceFields: { author: "支倉凍砂" },
        fields: { author: entryText },
        entries: [{ text: entryText, outputSha256: sha256(entryText) }],
      }),
    );

    const badReport = path.join(tmp, "bad-order-and-author.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        actionsExecuted: [
          "snapshot-and-triage",
          "supplement-bibliography",
          "split-anthologies",
          "clean-ratings",
          "align-tags",
          "normalize-series",
          "standardize-naming",
          "validate-audit-and-cleanup",
        ],
        items: [
          {
            id: "ln-1",
            format: "epub",
            language: "zh-Hans",
            source: { path: bookPath, sha256: bookSha },
            final: { path: bookPath, sha256: bookSha },
            authors: [{ name: "支倉凍砂", origin: "japanese" }],
            zhconvertLock: lockPath,
            anthologyScreening: {
              disposition: "single-volume",
              evidence: "checked TOC",
            },
          },
        ],
      }),
    );
    const audited = await runDeliveryCli(["audit", "--input", badReport]);
    expect(audited.rc).toBe(1);
    const codes = new Set(
      (audited.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    expect(codes.has("ORGANIZATION_ACTION_ORDER_INVALID")).toBe(true);
    expect(codes.has("ZHCONVERT_NON_CHINESE_AUTHOR")).toBe(true);

    const invPath = path.join(tmp, "tags-inv.json");
    await fs.writeFile(
      invPath,
      JSON.stringify([
        {
          id: 1,
          title: "SE Book",
          tags: [
            "Technology.SoftwareEngineering",
            "Technology.ComputerScience",
          ],
        },
      ]),
    );
    const tagRes = await runNode([TAGS, "audit", "--input", invPath]);
    expect(tagRes.exitCode, tagRes.stderr).toBe(0);
    const tagPayload = JSON.parse(tagRes.stdout) as {
      books: Array<{ proposed: string[]; unresolved: unknown[] }>;
    };
    expect(tagPayload.books[0]?.proposed).toEqual([
      "Science.Software Engineering",
      "Science.Computer Science",
    ]);
    expect(tagPayload.books[0]?.unresolved).toEqual([]);
  });

  it("rejects bare Chinese dc:language without Hans/Hant script, flags orphaned conversion locks, and renders item.isbn.disposition in Markdown", async () => {
    const tmp = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-ablation-hardening-"),
    );
    tempDirs.push(tmp);
    const deletedSrc = path.join(tmp, "trad_ln.epub");
    const orphanedLock = path.join(
      tmp,
      "trad_ln.epub.china.conversion.lock.json",
    );
    const finalOut = path.join(tmp, "狼与香辛料 (01).epub");
    await fs.writeFile(
      orphanedLock,
      JSON.stringify({ kind: "quillbind-zhconvert-lock" }),
    );
    await fs.writeFile(finalOut, "final-epub-bytes");
    const srcSha = sha256("deleted-source-bytes");
    const finalSha = sha256("final-epub-bytes");

    const badReport = path.join(tmp, "bad-lang-and-orphan.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            id: "ln-1",
            format: "epub",
            language: "zh-CN",
            isbn: { disposition: "retained", value: "9789861745121" },
            source: { path: deletedSrc, sha256: srcSha },
            final: { path: finalOut, sha256: finalSha },
            originalDisposition: "deleted-after-verification",
          },
        ],
      }),
    );
    const badRes = await runDeliveryCli(["audit", "--input", badReport]);
    expect(badRes.rc).toBe(1);
    const badCodes = new Set(
      (badRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    expect(badCodes.has("CHINESE_LANGUAGE_SCRIPT_MISSING")).toBe(true);
    expect(badCodes.has("ORPHANED_CONVERSION_LOCK")).toBe(true);

    // Removing the orphaned lock and using explicit zh-Hans-CN passes cleanly and renders ISBN disposition in Markdown.
    await fs.rm(orphanedLock);
    const goodReport = path.join(tmp, "good-lang-clean.json");
    const reportMd = path.join(tmp, "audit.md");
    await fs.writeFile(
      goodReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            id: "ln-1",
            format: "epub",
            language: "zh-Hans-CN",
            isbn: { disposition: "retained", value: "9789861745121" },
            source: { path: deletedSrc, sha256: srcSha },
            final: { path: finalOut, sha256: finalSha },
            originalDisposition: "deleted-after-verification",
          },
        ],
      }),
    );
    const goodRes = await runDeliveryCli([
      "audit",
      "--input",
      goodReport,
      "--report-md",
      reportMd,
    ]);
    expect(goodRes.rc, JSON.stringify(goodRes.payload)).toBe(0);
    expect(goodRes.payload.ok).toBe(true);
    const md = await fs.readFile(reportMd, "utf8");
    expect(md).toContain(
      "| `ln-1` | epub | — | retained | deleted-after-verification |",
    );
  });
});

describe("delivery audit helper", () => {
  it("protects Calibre sidecars using stat-only inspection for metadata.db", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-delivery-sidecar-"),
    );
    tempDirs.push(root);
    const libraryDir = path.join(root, "Library");
    const bookDir = path.join(libraryDir, "Author Name", "Book Title (1)");
    await fs.mkdir(bookDir, { recursive: true });

    const dbFile = path.join(libraryDir, "metadata.db");
    await fs.writeFile(dbFile, "synthetic-calibre-db-placeholder");
    const opfFile = path.join(bookDir, "metadata.opf");
    await fs.writeFile(opfFile, "<package/>", "utf8");
    const coverFile = path.join(bookDir, "cover.jpg");
    await fs.writeFile(coverFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const bookFile = path.join(bookDir, "book.epub");
    const bookBytes = Buffer.from("synthetic-epub-archive");
    await fs.writeFile(bookFile, bookBytes);

    const snapPath = path.join(root, "before.json");
    const { rc, payload: snap } = await runDeliveryCli([
      "snapshot",
      "--path",
      bookFile,
      "--output",
      snapPath,
    ]);
    expect(rc).toBe(0);

    const [realDb, realOpf] = await Promise.all([
      fs.realpath(dbFile),
      fs.realpath(opfFile),
    ]);
    const byPath = Object.fromEntries(
      (snap.entries as Array<Record<string, any>>).map((e) => [e.path, e]),
    );
    expect(byPath[realDb]?.inspection).toBe("stat-only");
    expect(byPath[realDb]?.state).not.toHaveProperty("sha256");
    expect(byPath[realOpf]?.state?.sha256).toBe(sha256("<package/>"));

    const outFile = path.join(root, "out.epub");
    const outBytes = Buffer.from("verified-staged-and-final-epub");
    await fs.writeFile(outFile, outBytes);

    const report = {
      schemaVersion: 1,
      status: "completed",
      items: [
        {
          source: { path: bookFile, sha256: sha256(bookBytes) },
          staged: { path: outFile, sha256: sha256(outBytes) },
          final: { path: outFile, sha256: sha256(outBytes) },
          bookType: "light-novel",
          language: "zh-Hans",
          editionClass: "self-made",
          identificationEvidence: ["Title and colophon match Volume 1."],
          isbn: {
            disposition: "added",
            value: "9780306406157",
          },
          synopsis: {
            value: "少年与少女在边境重逢的故事。",
            sourceLanguage: "ja",
            translationSource:
              "https://bookwalker.jp/de00000000-0000-4000-8000-000000000001/",
          },
        },
      ],
    };
    const reportPath = path.join(root, "report.json");
    await fs.writeFile(reportPath, JSON.stringify(report), "utf8");
    const okRes = await runDeliveryCli([
      "audit",
      "--input",
      reportPath,
      "--before",
      snapPath,
    ]);
    expect(okRes.rc).toBe(0);
    expect(okRes.payload.ok).toBe(true);

    await fs.writeFile(opfFile, "<package modified='yes'/>", "utf8");
    const sidecarRes = await runDeliveryCli([
      "audit",
      "--input",
      reportPath,
      "--before",
      snapPath,
    ]);
    expect(sidecarRes.rc).toBe(1);
    expect(
      (sidecarRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
    ).toContain("CALIBRE_SIDECAR_MODIFIED");
  });

  it("catches in-place backup, ISBN, edition, and synopsis violations", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-delivery-violations-"),
    );
    tempDirs.push(root);
    const epub = path.join(root, "target.epub");
    const epubBytes = Buffer.from("updated-inplace-bytes");
    await fs.writeFile(epub, epubBytes);

    const badReport = {
      schemaVersion: 1,
      status: "completed",
      items: [
        {
          source: { path: epub, sha256: sha256("original-bytes") },
          final: { path: epub, sha256: sha256(epubBytes) },
          bookType: "light-novel",
          language: "zh-Hans",
          editionClass: "self-made",
          isbn: { disposition: "unresolved" },
          synopsis: {
            value: "自制录入本，未找到 ISBN。物語がはじまる。",
            sourceLanguage: "ja",
          },
        },
      ],
    };
    const reportPath = path.join(root, "bad-report.json");
    await fs.writeFile(reportPath, JSON.stringify(badReport), "utf8");
    const { rc, payload } = await runDeliveryCli([
      "audit",
      "--input",
      reportPath,
    ]);
    expect(rc).toBe(1);
    const codes = new Set(
      (payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    expect(codes).toEqual(
      new Set([
        "BACKUP_REQUIRED_FOR_INPLACE",
        "MISSING_ISBN_ATTEMPTED_SOURCES",
        "MISSING_IDENTIFICATION_EVIDENCE",
        "SYNOPSIS_CONTAINS_PROVENANCE",
        "MISSING_TRANSLATION_SOURCE",
        "UNTRANSLATED_JAPANESE_SYNOPSIS",
      ]),
    );
  });

  it("verifies real source hashes and destination collisions in naming plans", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-delivery-naming-"),
    );
    tempDirs.push(root);
    const vol1 = path.join(root, "raw-1.epub");
    const vol2 = path.join(root, "raw-2.epub");
    await fs.writeFile(vol1, "volume-1");
    await fs.writeFile(vol2, "volume-2");

    const inv = {
      schemaVersion: 1,
      series: { name: "某系列", edition: "台版", evidence: ["Catalog"] },
      coverage: {
        mainComplete: true,
        extrasComplete: true,
        evidence: ["Complete"],
      },
      chronology: null,
      books: [
        {
          id: "v1",
          edition: "台版",
          kind: "main",
          originalTitle: "某系列 1",
          volumeTitle: null,
          firstPublished: "2020",
          source: { path: vol1, sha256: sha256("volume-1") },
          evidence: ["Vol 1"],
          official: {
            unified: { number: "1", evidence: ["Vol 1"] },
            subseries: null,
            unavailableEvidence: [],
          },
        },
        {
          id: "v2",
          edition: "台版",
          kind: "main",
          originalTitle: "某系列 2",
          volumeTitle: null,
          firstPublished: "2021",
          source: { path: vol2, sha256: sha256("volume-2") },
          evidence: ["Vol 2"],
          official: {
            unified: { number: "2", evidence: ["Vol 2"] },
            subseries: null,
            unavailableEvidence: [],
          },
        },
      ],
    };
    const invPath = path.join(root, "inv.json");
    const planPath = path.join(root, "plan.json");
    await fs.writeFile(invPath, JSON.stringify(inv), "utf8");
    const planRes = await runNode([
      NAMING,
      "plan",
      "--input",
      invPath,
      "--output",
      planPath,
    ]);
    expect(planRes.exitCode).toBe(0);

    const okRes = await runDeliveryCli(["verify-naming", "--plan", planPath]);
    expect(okRes.rc).toBe(0);
    expect(okRes.payload.sourceVerification).toBe("verified-on-disk");

    const legacyPlanPath = path.join(root, "legacy-plan.json");
    const parsedPlan = JSON.parse(await fs.readFile(planPath, "utf8")) as {
      operation: string;
    };
    expect(parsedPlan.operation).toBe("series-naming-plan");
    await fs.writeFile(
      legacyPlanPath,
      JSON.stringify({ ...parsedPlan, operation: "light-novel-naming-plan" }),
      "utf8",
    );
    const legacyOkRes = await runDeliveryCli([
      "verify-naming",
      "--plan",
      legacyPlanPath,
    ]);
    expect(legacyOkRes.rc).toBe(0);
    expect(legacyOkRes.payload.sourceVerification).toBe("verified-on-disk");

    await fs.writeFile(
      path.join(root, "某系列 (01).epub"),
      "existing-collision",
    );
    await fs.writeFile(vol2, "mutated-volume-2");
    const badRes = await runDeliveryCli(["verify-naming", "--plan", planPath]);
    expect(badRes.rc).toBe(1);
    expect(
      new Set(
        (badRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
      ),
    ).toEqual(new Set(["DESTINATION_EXISTS", "SOURCE_HASH_MISMATCH"]));
  });

  it("audits on-disk PDF import, verification, enhance, and repair evidence reports", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-delivery-pdf-"),
    );
    tempDirs.push(root);

    const srcPdf = path.join(root, "scan.pdf");
    const outEpub = path.join(root, "rebuilt.epub");
    const outPdf = path.join(root, "repaired.pdf");
    const figOut = path.join(root, "fig-restored.png");
    const figCmp = path.join(root, "fig-restored.png.compare.png");
    await Promise.all([
      fs.writeFile(srcPdf, "%PDF-1.7\nsource-scan"),
      fs.writeFile(outEpub, "epub-bytes"),
      fs.writeFile(outPdf, "%PDF-1.7\nsource-scan\nrepaired"),
      fs.writeFile(figOut, "restored-figure-png"),
      fs.writeFile(figCmp, "compare-heatmap-png"),
    ]);
    const [srcSha, epubSha, repPdfSha, figSha, cmpSha] = await Promise.all([
      fs.readFile(srcPdf).then(sha256),
      fs.readFile(outEpub).then(sha256),
      fs.readFile(outPdf).then(sha256),
      fs.readFile(figOut).then(sha256),
      fs.readFile(figCmp).then(sha256),
    ]);

    const verPath = path.join(root, "verification.json");
    const verBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-pdf-verification",
        sourceSha256: srcSha,
        verifierId: "verifier-01",
        verifiedAt: "2026-11-21T00:00:00Z",
        pages: [
          {
            page: 1,
            renderSha256: "a".repeat(64),
            dpi: 300,
            tilesReviewed: ["p0001-band-01"],
            transcribedBy: "worker-01",
            verifiedBy: "verifier-01",
            contentSha256: "b".repeat(64),
            status: "verified",
            unresolved: [],
          },
        ],
      }),
    );
    await fs.writeFile(verPath, verBytes);
    const verSha = sha256(verBytes);

    const enhPath = path.join(root, "fig-restored.png.enhance.json");
    await fs.writeFile(
      enhPath,
      JSON.stringify({
        schemaVersion: 1,
        source: {
          path: srcPdf,
          sha256: srcSha,
          width: 100,
          height: 100,
          format: "png",
        },
        output: {
          path: figOut,
          sha256: figSha,
          width: 200,
          height: 200,
          format: "png",
        },
        comparisonImage: figCmp,
        comparisonImageSha256: cmpSha,
        operations: [
          "deskew:-1.2",
          "denoise:median3",
          "background-clean:normalize",
          "super-resolution:2x-lanczos3",
          "deblur:unsharp",
        ],
        multiScaleSsim: 0.92,
        edgeCorrelation: 0.9,
        aspectRatioDelta: 0.01,
        mode: "non-destructive-restoration",
        generativeRedraw: false,
      }),
    );

    const importRepPath = path.join(root, "pdf-import.json");
    await fs.writeFile(
      importRepPath,
      JSON.stringify({
        status: "pass",
        operation: "pdf-to-epub",
        source: srcPdf,
        sourceSha256: srcSha,
        output: outEpub,
        outputSha256: epubSha,
        frontmatterSpine: [
          "EPUB/cover.xhtml",
          "EPUB/titlepage.xhtml",
          "EPUB/colophon.xhtml",
          "EPUB/toc.xhtml",
        ],
        tocHrefs: ["EPUB/text/ch-001.xhtml"],
        colophonExcludedFromToc: true,
        figureProvenance: [
          { mode: "non-destructive-restoration", generativeRedraw: false },
        ],
        verification: {
          pagesRequiringVerification: [1],
          verifierId: "verifier-01",
          verificationFileSha256: verSha,
        },
        validation: { status: "pass" },
      }),
    );

    const repairRepPath = path.join(root, "pdf-repair.json");
    await fs.writeFile(
      repairRepPath,
      JSON.stringify({
        schemaVersion: 1,
        operation: "pdf-repair-ocr",
        status: "pass",
        source: { path: srcPdf, sha256: srcSha },
        output: { path: outPdf, sha256: repPdfSha },
        incrementalUpdate: true,
        ocrLayerVerified: true,
        preservedImageStreams: { count: 1, verifiedBitIdentical: true },
        verification: {
          pagesRequiringVerification: [1],
          verifierId: "verifier-01",
          verificationFileSha256: verSha,
        },
      }),
    );

    const goodDelivery = path.join(root, "good-pdf-delivery.json");
    await fs.writeFile(
      goodDelivery,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
            pdfImportReport: importRepPath,
            verificationReport: verPath,
            enhanceReports: [enhPath],
          },
          {
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outPdf, sha256: repPdfSha },
            pdfRepairReport: repairRepPath,
            verificationReport: verPath,
          },
        ],
      }),
    );
    const okRes = await runDeliveryCli(["audit", "--input", goodDelivery]);
    expect(okRes.rc, JSON.stringify(okRes.payload)).toBe(0);
    expect(okRes.payload.ok).toBe(true);

    // Negative cases: self-reported unbacked PDF claims, self-approval, colophon in TOC, forbidden op, non-incremental repair
    const badVerPath = path.join(root, "bad-ver.json");
    await fs.writeFile(
      badVerPath,
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-pdf-verification",
        sourceSha256: srcSha,
        verifierId: "worker-01",
        verifiedAt: "2026-11-21T00:00:00Z",
        pages: [
          {
            page: 1,
            renderSha256: "a".repeat(64),
            dpi: 300,
            tilesReviewed: [],
            transcribedBy: "worker-01",
            verifiedBy: "worker-01",
            contentSha256: "b".repeat(64),
            status: "verified",
            unresolved: [{ reason: "blur" }],
          },
        ],
      }),
    );
    const badEnhPath = path.join(root, "bad.enhance.json");
    await fs.writeFile(
      badEnhPath,
      JSON.stringify({
        output: { path: figOut, sha256: "0".repeat(64) },
        comparisonImage: path.join(root, "missing-compare.png"),
        comparisonImageSha256: cmpSha,
        operations: ["generative-redraw:ai"],
        mode: "generative",
        generativeRedraw: true,
      }),
    );
    const badImportPath = path.join(root, "bad-import.json");
    await fs.writeFile(
      badImportPath,
      JSON.stringify({
        status: "pass",
        operation: "pdf-to-epub",
        sourceSha256: srcSha,
        output: outEpub,
        outputSha256: epubSha,
        frontmatterSpine: ["EPUB/toc.xhtml", "EPUB/colophon.xhtml"],
        tocHrefs: ["EPUB/colophon.xhtml"],
        colophonExcludedFromToc: false,
        validation: { status: "pass" },
        verification: { pagesRequiringVerification: [1] },
      }),
    );
    const badRepairPath = path.join(root, "bad-repair.json");
    await fs.writeFile(
      badRepairPath,
      JSON.stringify({
        operation: "pdf-repair-ocr",
        status: "pass",
        source: { path: srcPdf, sha256: srcSha },
        output: { path: outPdf, sha256: repPdfSha },
        incrementalUpdate: false,
        ocrLayerVerified: false,
        preservedImageStreams: { count: 1, verifiedBitIdentical: false },
      }),
    );
    const badDelivery = path.join(root, "bad-pdf-delivery.json");
    await fs.writeFile(
      badDelivery,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
            pdfConversion: { ocrVerified: true },
          },
          {
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
            pdfImportReport: badImportPath,
            verificationReport: badVerPath,
            enhanceReports: [badEnhPath],
          },
          {
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outPdf, sha256: repPdfSha },
            pdfRepairReport: badRepairPath,
          },
        ],
      }),
    );
    const badRes = await runDeliveryCli(["audit", "--input", badDelivery]);
    expect(badRes.rc).toBe(1);
    const codes = new Set(
      (badRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    for (const expectedCode of [
      "PDF_EVIDENCE_REPORT_MISSING",
      "PDF_FRONTMATTER_ORDER_INVALID",
      "COLOPHON_IN_TOC",
      "PDF_SELF_APPROVAL_FORBIDDEN",
      "PDF_UNRESOLVED_ITEMS",
      "GENERATIVE_REDRAW_FORBIDDEN",
      "FORBIDDEN_IMAGE_OPERATION",
      "ENHANCE_OUTPUT_HASH_MISMATCH",
      "ENHANCE_COMPARISON_MISSING",
      "PDF_REPAIR_NOT_INCREMENTAL",
      "PDF_OCR_LAYER_UNVERIFIED",
      "PDF_IMAGE_STREAM_MUTATED",
    ]) {
      expect(
        codes.has(expectedCode),
        `Expected issue code ${expectedCode}`,
      ).toBe(true);
    }
  });

  it("validates hash-bound QA evidence reuse and rejects mode, hash, scenario, or version mismatches", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-delivery-qareuse-"),
    );
    tempDirs.push(root);

    const srcPdf = path.join(root, "book.pdf");
    const outEpub = path.join(root, "book.epub");
    await Promise.all([
      fs.writeFile(srcPdf, "%PDF-1.4\nsrc\n%%EOF\n"),
      fs.writeFile(outEpub, "PK\x03\x04epub-bytes"),
    ]);
    const [srcSha, epubSha] = await Promise.all([
      fs.readFile(srcPdf).then(sha256),
      fs.readFile(outEpub).then(sha256),
    ]);
    const scenarioHash = "d".repeat(64);
    const qaReportPath = path.join(root, "qa-report.json");
    await fs.writeFile(
      qaReportPath,
      JSON.stringify({ status: "pass", artifactSha256: epubSha }),
    );

    const fullImportPath = path.join(root, "full-import.json");
    await fs.writeFile(
      fullImportPath,
      JSON.stringify({
        status: "pass",
        operation: "pdf-to-epub",
        source: srcPdf,
        sourceSha256: srcSha,
        output: outEpub,
        outputSha256: epubSha,
        frontmatterSpine: ["EPUB/titlepage.xhtml", "EPUB/toc.xhtml"],
        tocHrefs: ["EPUB/text/ch-001.xhtml"],
        colophonExcludedFromToc: true,
        validation: { status: "pass" },
        qaEvidence: {
          outputSha256: epubSha,
          qaMode: "full",
          toolVersion: "0.1.0",
          epubcheckVersion: "5.3.0",
          chromiumVersion: "141.0.7390.37",
          scenarioSetHash: scenarioHash,
          reusable: true,
          reportPath: qaReportPath,
        },
      }),
    );

    const validDelivery = path.join(root, "valid-reuse.json");
    await fs.writeFile(
      validDelivery,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
            pdfImportReport: fullImportPath,
            qaReuse: {
              outputSha256: epubSha,
              toolVersion: "0.1.0",
              epubcheckVersion: "5.3.0",
              chromiumVersion: "141.0.7390.37",
              scenarioSetHash: scenarioHash,
            },
          },
        ],
      }),
    );
    const okRes = await runDeliveryCli(["audit", "--input", validDelivery]);
    expect(okRes.rc, JSON.stringify(okRes.payload)).toBe(0);
    expect(okRes.payload.ok).toBe(true);

    // Reject non-full QA mode, hash mismatch, scenarioSetHash mismatch, and version mismatch
    const readingOnlyImport = path.join(root, "reading-import.json");
    await fs.writeFile(
      readingOnlyImport,
      JSON.stringify({
        status: "pass",
        operation: "pdf-to-epub",
        source: srcPdf,
        sourceSha256: srcSha,
        output: outEpub,
        outputSha256: epubSha,
        frontmatterSpine: ["EPUB/titlepage.xhtml"],
        tocHrefs: ["EPUB/text/ch-001.xhtml"],
        colophonExcludedFromToc: true,
        validation: { status: "pass" },
        qaEvidence: {
          outputSha256: "e".repeat(64),
          qaMode: "stratified",
          toolVersion: "0.1.0",
          epubcheckVersion: "5.2.0",
          chromiumVersion: "140.0.0.0",
          scenarioSetHash: null,
          reusable: false,
        },
      }),
    );

    const badDelivery = path.join(root, "bad-reuse.json");
    await fs.writeFile(
      badDelivery,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
            pdfImportReport: readingOnlyImport,
            qaReuse: {
              outputSha256: epubSha,
              toolVersion: "0.1.0",
              epubcheckVersion: "5.3.0",
              chromiumVersion: "141.0.7390.37",
              scenarioSetHash: scenarioHash,
            },
          },
        ],
      }),
    );
    const badRes = await runDeliveryCli(["audit", "--input", badDelivery]);
    expect(badRes.rc).toBe(1);
    const codes = new Set(
      (badRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    for (const code of [
      "QA_REUSE_MODE_NOT_FULL",
      "QA_REUSE_HASH_MISMATCH",
      "QA_REUSE_CONFIG_MISMATCH",
      "QA_REUSE_VERSION_MISMATCH",
    ]) {
      expect(codes.has(code), `Expected ${code}`).toBe(true);
    }
  });

  it("audits on-disk bilingual EPUB translation and independent verification evidence", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-delivery-bilingual-"),
    );
    tempDirs.push(root);

    const srcEpub = path.join(root, "source.epub");
    const outEpub = path.join(root, "bilingual.epub");
    await Promise.all([
      fs.writeFile(srcEpub, "source-epub-bytes"),
      fs.writeFile(outEpub, "bilingual-epub-bytes"),
    ]);
    const [srcSha, outSha] = await Promise.all([
      fs.readFile(srcEpub).then(sha256),
      fs.readFile(outEpub).then(sha256),
    ]);
    const planSha = "c".repeat(64);

    const verPath = path.join(root, "translation-verification.json");
    const verBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-translation-verification",
        sourceSha256: srcSha,
        planSha256: planSha,
        verifierId: "verifier-01",
        verifiedAt: "2026-11-28T00:00:00Z",
        shards: [
          {
            shardId: "shard-001",
            translatedBy: "worker-01",
            verifiedBy: "verifier-01",
            contentSha256: "d".repeat(64),
            status: "verified",
            unresolved: [],
          },
        ],
      }),
    );
    await fs.writeFile(verPath, verBytes);
    const verSha = sha256(verBytes);

    const repPath = path.join(root, "translation.json");
    await fs.writeFile(
      repPath,
      JSON.stringify({
        status: "pass",
        operation: "epub-translate-build",
        source: srcEpub,
        sourceSha256: srcSha,
        output: outEpub,
        outputSha256: outSha,
        planSha256: planSha,
        reproducible: true,
        validation: { status: "pass" },
        verification: {
          verifierId: "verifier-01",
          verificationFileSha256: verSha,
          shardCount: 1,
        },
      }),
    );

    const goodDelivery = path.join(root, "good-bilingual.json");
    await fs.writeFile(
      goodDelivery,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: srcEpub, sha256: srcSha },
            final: { path: outEpub, sha256: outSha },
            translationReport: repPath,
            translationVerificationReport: verPath,
          },
        ],
      }),
    );
    const okRes = await runDeliveryCli(["audit", "--input", goodDelivery]);
    expect(okRes.rc, JSON.stringify(okRes.payload)).toBe(0);
    expect(okRes.payload.ok).toBe(true);

    // Negative cases: unbacked claim, self-approval, unresolved item, non-reproducible build
    const badVerPath = path.join(root, "bad-trans-ver.json");
    await fs.writeFile(
      badVerPath,
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-translation-verification",
        sourceSha256: srcSha,
        planSha256: planSha,
        verifierId: "worker-01",
        verifiedAt: "2026-11-28T00:00:00Z",
        shards: [
          {
            shardId: "shard-001",
            translatedBy: "worker-01",
            verifiedBy: "worker-01",
            contentSha256: "d".repeat(64),
            status: "rejected",
            unresolved: [{ reason: "idiom unclear" }],
          },
        ],
      }),
    );
    const badRepPath = path.join(root, "bad-translation.json");
    await fs.writeFile(
      badRepPath,
      JSON.stringify({
        status: "pass",
        operation: "epub-translate-build",
        source: srcEpub,
        sourceSha256: srcSha,
        output: outEpub,
        outputSha256: outSha,
        planSha256: planSha,
        reproducible: false,
        validation: { status: "fail" },
        verification: {
          verifierId: "worker-01",
          verificationFileSha256: "0".repeat(64),
        },
      }),
    );
    const badDelivery = path.join(root, "bad-bilingual.json");
    await fs.writeFile(
      badDelivery,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: srcEpub, sha256: srcSha },
            final: { path: outEpub, sha256: outSha },
            bilingualTranslation: { mode: "bilingual" },
          },
          {
            source: { path: srcEpub, sha256: srcSha },
            final: { path: outEpub, sha256: outSha },
            translationReport: badRepPath,
            translationVerificationReport: badVerPath,
          },
        ],
      }),
    );
    const badRes = await runDeliveryCli(["audit", "--input", badDelivery]);
    expect(badRes.rc).toBe(1);
    const badCodes = new Set(
      (badRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    for (const expectedCode of [
      "TRANSLATION_EVIDENCE_REPORT_MISSING",
      "TRANSLATION_NOT_REPRODUCIBLE",
      "TRANSLATION_VALIDATION_FAILED",
      "TRANSLATION_VERIFICATION_HASH_MISMATCH",
      "TRANSLATION_SELF_APPROVAL_FORBIDDEN",
      "TRANSLATION_SHARD_UNVERIFIED",
      "TRANSLATION_UNRESOLVED_ITEMS",
    ]) {
      expect(
        badCodes.has(expectedCode),
        `Expected issue code ${expectedCode}`,
      ).toBe(true);
    }
  });

  it("audits post-verification original and backup deletion strictly on completed deliveries", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-delivery-orig-cleanup-"),
    );
    tempDirs.push(root);

    // 1. Replacement workflow (new output path): original deleted after verification passes.
    const oldMobi = path.join(root, "book.mobi");
    const newEpub = path.join(root, "book.epub");
    const oldHash = sha256("mobi-source-bytes");
    await fs.writeFile(newEpub, "verified-epub-bytes");
    const okReplace = path.join(root, "ok-replace.json");
    await fs.writeFile(
      okReplace,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: oldMobi, sha256: oldHash },
            final: { path: newEpub, sha256: sha256("verified-epub-bytes") },
            originalDisposition: "deleted-after-verification",
          },
        ],
      }),
    );
    const okReplaceRes = await runDeliveryCli(["audit", "--input", okReplace]);
    expect(okReplaceRes.rc, JSON.stringify(okReplaceRes.payload)).toBe(0);

    // 2. In-place metadata replacement: verified backup deleted after verification passes.
    const inPlaceBook = path.join(root, "inplace.epub");
    const removedBackup = path.join(root, "inplace.backup.epub");
    await fs.writeFile(inPlaceBook, "updated-epub-bytes");
    const okInPlace = path.join(root, "ok-inplace.json");
    await fs.writeFile(
      okInPlace,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: inPlaceBook, sha256: sha256("orig-epub-bytes") },
            backup: { path: removedBackup, sha256: sha256("orig-epub-bytes") },
            final: {
              path: inPlaceBook,
              sha256: sha256("updated-epub-bytes"),
            },
            originalDisposition: "deleted-after-verification",
          },
        ],
      }),
    );
    const okInPlaceRes = await runDeliveryCli(["audit", "--input", okInPlace]);
    expect(okInPlaceRes.rc, JSON.stringify(okInPlaceRes.payload)).toBe(0);

    // 3. Rejects claiming deleted-after-verification on non-completed runs or when original/backup still exist.
    await fs.writeFile(oldMobi, "still-present");
    await fs.writeFile(removedBackup, "still-present-backup");
    const badCleanup = path.join(root, "bad-cleanup.json");
    await fs.writeFile(
      badCleanup,
      JSON.stringify({
        schemaVersion: 1,
        status: "partial",
        items: [
          {
            source: { path: oldMobi, sha256: oldHash },
            final: { path: newEpub, sha256: sha256("verified-epub-bytes") },
            originalDisposition: "deleted-after-verification",
          },
          {
            source: { path: inPlaceBook, sha256: sha256("orig-epub-bytes") },
            backup: { path: removedBackup, sha256: sha256("orig-epub-bytes") },
            final: {
              path: inPlaceBook,
              sha256: sha256("updated-epub-bytes"),
            },
            originalDisposition: "deleted-after-verification",
          },
          {
            source: { path: newEpub, sha256: sha256("verified-epub-bytes") },
            originalDisposition: "delete-immediately",
          },
        ],
      }),
    );
    const badRes = await runDeliveryCli(["audit", "--input", badCleanup]);
    expect(badRes.rc).toBe(1);
    const badCodes = new Set(
      (badRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    for (const expectedCode of [
      "ORIGINAL_DELETE_REQUIRES_COMPLETED",
      "ORIGINAL_NOT_DELETED",
      "BACKUP_NOT_DELETED",
      "UNKNOWN_ORIGINAL_DISPOSITION",
    ]) {
      expect(badCodes.has(expectedCode), `Expected ${expectedCode}`).toBe(true);
    }
  });

  it("audits author origin naming conventions, zh-cn metadata script, and zhconvert.org lock evidence", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-delivery-author-zhcn-"),
    );
    tempDirs.push(root);

    const srcEpub = path.join(root, "tw-edition.epub");
    const outEpub = path.join(root, "clean.epub");
    await fs.writeFile(srcEpub, "source-epub");
    await fs.writeFile(outEpub, "clean-epub");
    const [srcSha, outSha] = await Promise.all([
      fs.readFile(srcEpub).then(sha256),
      fs.readFile(outEpub).then(sha256),
    ]);

    const convertedTitle = "狼与辛香料";
    const goodLockPath = path.join(root, "zhconvert.lock.json");
    await fs.writeFile(
      goodLockPath,
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-metadata-zhconvert",
        provider: "https://zhconvert.org/",
        notice:
          "本程式使用了繁化姬的 API 服務；繁化姬商用必須付費。https://zhconvert.org/",
        target: "china",
        converter: "China",
        language: "zh-Hans-CN",
        inputSha256: "a".repeat(64),
        revision: "dict-2026-11",
        sourceFields: { title: "狼與辛香料" },
        fields: { title: convertedTitle },
        entries: [
          {
            sourceSha256: sha256("狼與辛香料"),
            outputSha256: sha256(convertedTitle),
            text: convertedTitle,
          },
        ],
        digest: "b".repeat(64),
      }),
    );

    const goodReport = path.join(root, "good-author-zhcn.json");
    await fs.writeFile(
      goodReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: srcEpub, sha256: srcSha },
            final: { path: outEpub, sha256: outSha },
            language: "zh-Hant",
            titleScript: "zh-cn",
            titleSourceScript: "zh-Hant",
            authors: [
              {
                name: "几米",
                origin: "chinese-sphere",
                script: "zh-cn",
                sourceScript: "zh-Hant",
              },
              {
                name: "Ken Liu",
                origin: "chinese-sphere",
                foreignPenName: true,
              },
              { name: "支倉凍砂", origin: "japanese" },
              { name: "George Orwell", origin: "other" },
            ],
            synopsis: {
              value: "旅行商人与贤狼的故事。",
              script: "zh-cn",
              sourceScript: "zh-Hant",
            },
            zhconvertLock: goodLockPath,
          },
        ],
      }),
    );
    const okRes = await runDeliveryCli(["audit", "--input", goodReport]);
    expect(okRes.rc, JSON.stringify(okRes.payload)).toBe(0);
    expect(okRes.payload.ok).toBe(true);

    const badLockPath = path.join(root, "bad-zhconvert.lock.json");
    await fs.writeFile(
      badLockPath,
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-metadata-zhconvert",
        provider: "https://zhconvert.org/",
        notice: "notice",
        target: "taiwan",
        converter: "Taiwan",
        language: "zh-Hant-TW",
        inputSha256: "a".repeat(64),
        revision: "dict-2026-11",
        sourceFields: { title: "狼与辛香料" },
        fields: { title: "狼與辛香料" },
        entries: [
          {
            sourceSha256: sha256("狼与辛香料"),
            outputSha256: "0".repeat(64),
            text: "狼與辛香料",
          },
        ],
        digest: "b".repeat(64),
      }),
    );

    const badReport = path.join(root, "bad-author-zhcn.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: srcEpub, sha256: srcSha },
            final: { path: outEpub, sha256: outSha },
            language: "zh-Hans",
            titleScript: "zh-Hant",
            titleSourceScript: "zh-Hant",
            authors: [
              { name: "乔治·奥威尔", origin: "other" },
              { name: "Keigo Higashino", origin: "japanese" },
              { name: "Jimmy Liao", origin: "chinese-sphere" },
              { name: "張愛玲", origin: "chinese-sphere", script: "zh-Hant" },
              { name: "Unknown", origin: "mars" },
            ],
            synopsis: {
              value: "故事簡介。",
              script: "zh-TW",
              sourceScript: "zh-Hant",
            },
          },
          {
            source: { path: srcEpub, sha256: srcSha },
            final: { path: outEpub, sha256: outSha },
            language: "zh-Hans",
            zhconvertLock: badLockPath,
          },
        ],
      }),
    );
    const badRes = await runDeliveryCli(["audit", "--input", badReport]);
    expect(badRes.rc).toBe(1);
    const badCodes = new Set(
      (badRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    for (const expectedCode of [
      "AUTHOR_NAME_SCRIPT_MISMATCH",
      "UNKNOWN_AUTHOR_ORIGIN",
      "CHINESE_METADATA_NOT_ZH_CN",
      "ZHCONVERT_LOCK_REQUIRED",
      "ZHCONVERT_TARGET_MISMATCH",
      "ZHCONVERT_EVIDENCE_INVALID",
    ]) {
      expect(badCodes.has(expectedCode), `Expected ${expectedCode}`).toBe(true);
    }
  });

  it("validates optional imageLayoutCheck evidence and rejects unresolved hazards, overlaps, clips, or unknown codes on completed items", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-img-layout-audit-"),
    );
    tempDirs.push(root);
    const srcEpub = path.join(root, "src.epub");
    const outEpub = path.join(root, "out.epub");
    await fs.writeFile(srcEpub, "src-epub");
    await fs.writeFile(outEpub, "out-epub");
    const srcSha = sha256("src-epub");
    const outSha = sha256("out-epub");

    const okReport = path.join(root, "ok.json");
    await fs.writeFile(
      okReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: srcEpub, sha256: srcSha },
            final: { path: outEpub, sha256: outSha },
            imageLayoutCheck: {
              status: "pass",
              hazards: [],
              paginatedOverlaps: 0,
              clippedImages: 0,
            },
          },
        ],
      }),
    );
    const okRes = await runDeliveryCli(["audit", "--input", okReport]);
    expect(okRes.rc, JSON.stringify(okRes.payload)).toBe(0);
    expect(okRes.payload.ok).toBe(true);

    const blockedReport = path.join(root, "blocked.json");
    await fs.writeFile(
      blockedReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "blocked",
        items: [
          {
            source: { path: srcEpub, sha256: srcSha },
            imageLayoutCheck: {
              status: "fail",
              hazards: ["IMAGE_CONTAINER_FLEX_GRID", "IMAGE_PLATFORM_SCRIPT"],
              paginatedOverlaps: 2,
              clippedImages: 1,
            },
          },
        ],
      }),
    );
    const blockedRes = await runDeliveryCli([
      "audit",
      "--input",
      blockedReport,
    ]);
    expect(blockedRes.rc, JSON.stringify(blockedRes.payload)).toBe(0);
    expect(blockedRes.payload.ok).toBe(true);

    const badReport = path.join(root, "bad.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: srcEpub, sha256: srcSha },
            final: { path: outEpub, sha256: outSha },
            imageLayoutCheck: {
              status: "fail",
              hazards: ["IMAGE_CONTAINER_FLEX_GRID", "BOGUS_HAZARD"],
              paginatedOverlaps: 3,
              clippedImages: 1,
            },
          },
        ],
      }),
    );
    const badRes = await runDeliveryCli(["audit", "--input", badReport]);
    expect(badRes.rc).toBe(1);
    const badCodes = new Set(
      (badRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    for (const expectedCode of [
      "IMAGE_LAYOUT_CHECK_INVALID",
      "IMAGE_LAYOUT_HAZARDS_UNRESOLVED",
      "IMAGE_LAYOUT_OVERLAP_UNRESOLVED",
      "IMAGE_LAYOUT_CLIP_UNRESOLVED",
      "IMAGE_LAYOUT_CHECK_FAILED",
    ]) {
      expect(badCodes.has(expectedCode), `Expected ${expectedCode}`).toBe(true);
    }
  });

  it("audits general-organization actions, anthology screening, and 1-to-N split finalOutputs", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-org-audit-"),
    );
    tempDirs.push(root);

    const boxsetPath = path.join(root, "trilogy-boxset.epub");
    const boxsetSha = sha256("trilogy-boxset-bytes");
    const vol1 = path.join(root, "trilogy-01.epub");
    const vol2 = path.join(root, "trilogy-02.epub");
    const singleSrc = path.join(root, "single.azw3");
    const singleOut = path.join(root, "single.epub");
    const cbzSrc = path.join(root, "manga-01.cbz");
    const cbzOut = path.join(root, "manga-01-clean.cbz");
    await fs.writeFile(vol1, "vol1-bytes");
    await fs.writeFile(vol2, "vol2-bytes");
    await fs.writeFile(singleOut, "single-epub-bytes");
    await fs.writeFile(cbzOut, "cbz-clean-bytes");

    const requiredActions = [
      "snapshot-and-triage",
      "split-anthologies",
      "convert-formats",
      "inspect-and-repair",
      "convert-traditional-to-simplified",
      "convert-vertical-to-horizontal",
      "supplement-bibliography",
      "clean-ratings",
      "align-tags",
      "normalize-series",
      "check-and-adopt-covers",
      "standardize-naming",
      "validate-audit-and-cleanup",
    ];

    const okReport = path.join(root, "org-ok.json");
    await fs.writeFile(
      okReport,
      JSON.stringify({
        schemaVersion: 1,
        workflow: "general-organization",
        status: "completed",
        actionsExecuted: [...requiredActions, "non-china-zhconvert"],
        explicitlyRequestedActions: ["non-china-zhconvert"],
        items: [
          {
            source: { path: boxsetPath, sha256: boxsetSha },
            finalOutputs: [
              { path: vol1, sha256: sha256("vol1-bytes") },
              { path: vol2, sha256: sha256("vol2-bytes") },
            ],
            originalDisposition: "deleted-after-verification",
            anthologyScreening: {
              disposition: "split-completed",
              evidence: ["Verified 2 volumes via NAV and copyright pages."],
            },
            scriptConversion: {
              disposition: "converted-to-china",
              provider: "https://zhconvert.org/",
              target: "china",
              glossarySha256: sha256("glossary"),
            },
            layoutConversion: {
              disposition: "converted-to-horizontal",
            },
          },
          {
            source: { path: singleSrc, sha256: sha256("single-azw3") },
            final: { path: singleOut, sha256: sha256("single-epub-bytes") },
            originalDisposition: "deleted-after-verification",
            anthologyScreening: {
              disposition: "single-volume",
              evidence: ["Confirmed one published volume with single ISBN."],
            },
          },
          {
            source: { path: cbzSrc, sha256: sha256("cbz-raw") },
            final: { path: cbzOut, sha256: sha256("cbz-clean-bytes") },
            originalDisposition: "deleted-after-verification",
            anthologyScreening: {
              disposition: "not-applicable",
            },
          },
        ],
      }),
    );
    const okRes = await runDeliveryCli(["audit", "--input", okReport]);
    expect(okRes.rc, JSON.stringify(okRes.payload)).toBe(0);
    expect(okRes.payload.ok).toBe(true);

    const blockedBoxset = path.join(root, "scripted-boxset.epub");
    await fs.writeFile(blockedBoxset, "scripted-boxset-bytes");
    const partialReport = path.join(root, "org-partial.json");
    await fs.writeFile(
      partialReport,
      JSON.stringify({
        schemaVersion: 1,
        workflow: "general-organization",
        status: "partial",
        actionsExecuted: [
          "snapshot-and-triage",
          "supplement-bibliography",
          "validate-audit-and-cleanup",
        ],
        items: [
          {
            source: {
              path: blockedBoxset,
              sha256: sha256("scripted-boxset-bytes"),
            },
            anthologyScreening: {
              disposition: "blocked-unsplittable",
              evidence: ["Scripted boxset rejected by epub split-plan."],
            },
          },
        ],
      }),
    );
    const partialRes = await runDeliveryCli([
      "audit",
      "--input",
      partialReport,
    ]);
    expect(partialRes.rc, JSON.stringify(partialRes.payload)).toBe(0);
    expect(partialRes.payload.ok).toBe(true);

    const unscreenedPath = path.join(root, "unscreened.epub");
    const dodgedPath = path.join(root, "dodged.mobi");
    const oneVolSplitPath = path.join(root, "one-vol-split.epub");
    await fs.writeFile(unscreenedPath, "unscreened-bytes");
    await fs.writeFile(dodgedPath, "dodged-bytes");
    await fs.writeFile(oneVolSplitPath, "one-vol-bytes");
    const badReport = path.join(root, "org-bad.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        workflow: "general-organization",
        status: "completed",
        actionsExecuted: [
          "snapshot-and-triage",
          "bilingual-translation",
          "bogus-action",
        ],
        items: [
          {
            source: {
              path: unscreenedPath,
              sha256: sha256("unscreened-bytes"),
            },
            final: { path: singleOut, sha256: sha256("single-epub-bytes") },
          },
          {
            source: { path: dodgedPath, sha256: sha256("dodged-bytes") },
            final: { path: singleOut, sha256: sha256("single-epub-bytes") },
            anthologyScreening: { disposition: "not-applicable" },
          },
          {
            source: {
              path: blockedBoxset,
              sha256: sha256("scripted-boxset-bytes"),
            },
            final: { path: singleOut, sha256: sha256("single-epub-bytes") },
            anthologyScreening: {
              disposition: "blocked-unsplittable",
              evidence: [],
            },
          },
          {
            source: { path: oneVolSplitPath, sha256: sha256("one-vol-bytes") },
            finalOutputs: [{ path: vol1, sha256: sha256("vol1-bytes") }],
            originalDisposition: "deleted-after-verification",
            anthologyScreening: {
              disposition: "split-completed",
              evidence: ["Split claimed with only one output."],
            },
            scriptConversion: {
              disposition: "converted-to-china",
              provider: "https://other.example/",
              target: "simplified",
              glossarySha256: "not-a-sha",
            },
            layoutConversion: {
              disposition: "bogus-layout",
            },
          },
        ],
      }),
    );
    const badRes = await runDeliveryCli(["audit", "--input", badReport]);
    expect(badRes.rc).toBe(1);
    const badCodes = new Set(
      (badRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    for (const expectedCode of [
      "UNREQUESTED_OPT_IN_ACTION",
      "UNKNOWN_ORGANIZATION_ACTION",
      "MISSING_REQUIRED_ORGANIZATION_ACTION",
      "ANTHOLOGY_SCREENING_MISSING",
      "INVALID_NOT_APPLICABLE_ANTHOLOGY_SCREENING",
      "MISSING_ANTHOLOGY_EVIDENCE",
      "ANTHOLOGY_SPLIT_BLOCKED",
      "INVALID_SPLIT_OUTPUTS",
      "ORIGINAL_NOT_DELETED",
      "INVALID_ZHCONVERT_PROVIDER",
      "INVALID_ZHCONVERT_TARGET",
      "INVALID_GLOSSARY_SHA256",
      "INVALID_LAYOUT_CONVERSION_DISPOSITION",
    ]) {
      expect(badCodes.has(expectedCode), `Expected ${expectedCode}`).toBe(true);
    }
  });
});

describe("installed standalone delivery-audit helper", () => {
  it("runs standalone and refuses to overwrite existing snapshot outputs", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-installed-delivery-"),
    );
    tempDirs.push(root);
    const installed = await installSkillCopy(root);
    const helper = path.join(installed, "scripts/delivery-audit.ts");
    const book = path.join(root, "sample.cbz");
    await fs.writeFile(book, "cbz-bytes");
    const snap = path.join(root, "snap.json");

    const first = await runNode(
      [helper, "snapshot", "--path", book, "--output", snap],
      { cwd: root },
    );
    expect(first.exitCode).toBe(0);

    const second = await runNode(
      [helper, "snapshot", "--path", book, "--output", snap],
      { cwd: root },
    );
    expect(second.exitCode).toBe(2);
    expect((JSON.parse(second.stderr) as { code: string }).code).toBe(
      "OUTPUT_EXISTS",
    );

    const outEpub = path.join(root, "clean.epub");
    await fs.writeFile(outEpub, "clean-epub-bytes");
    const deliveryJson = path.join(root, "delivery.json");
    const reportMd = path.join(root, "delivery-report.md");
    await fs.writeFile(
      deliveryJson,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            source: { path: book, sha256: sha256("cbz-bytes") },
            final: { path: outEpub, sha256: sha256("clean-epub-bytes") },
          },
        ],
      }),
    );
    const audited = await runNode(
      [helper, "audit", "--input", deliveryJson, "--report-md", reportMd],
      { cwd: root },
    );
    expect(audited.exitCode, audited.stdout + audited.stderr).toBe(0);
    const md = await fs.readFile(reportMd, "utf8");
    expect(md).toContain("# ✅ PASS · Quillbind Delivery Audit");
    expect(md).toContain("clean.epub");
    const rerun = await runNode(
      [helper, "audit", "--input", deliveryJson, "--report-md", reportMd],
      { cwd: root },
    );
    expect(rerun.exitCode).toBe(2);
  });

  it("partitions an inbox strictly at book granularity with one Calibre snapshot and merges parallel worker reports", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-partition-merge-"),
    );
    tempDirs.push(root);
    const inbox = path.join(root, "inbox");
    const work = path.join(root, "work");
    const nested = path.join(inbox, "series");
    await fs.mkdir(nested, { recursive: true });
    await fs.mkdir(path.join(inbox, "ignored.epub.reports"), {
      recursive: true,
    });
    const bookA = path.join(inbox, "alpha.epub");
    const bookB = path.join(nested, "beta.pdf");
    await fs.writeFile(bookA, "alpha-epub-bytes");
    await fs.writeFile(bookB, "beta-pdf-bytes");
    await fs.writeFile(path.join(inbox, "metadata.db"), "sqlite-header");
    await fs.writeFile(path.join(inbox, "temp.candidate.epub"), "ignore");
    await fs.writeFile(
      path.join(inbox, "ignored.epub.reports", "extra.epub"),
      "ignore",
    );
    await fs.symlink(bookA, path.join(inbox, "link.epub"));

    const planPath = path.join(work, "partition.json");
    const snapPath = path.join(work, "sidecars.json");
    const partitioned = await runDeliveryCli([
      "partition",
      "--input-dir",
      inbox,
      "--work-dir",
      work,
      "--run-id",
      "batch-01",
      "--snapshot",
      snapPath,
      "--output",
      planPath,
      "--compact",
    ]);
    expect(partitioned.rc).toBe(0);
    expect(partitioned.payload.operation).toBe("book-partition");
    expect(partitioned.payload.granularity).toBe("book");
    expect(partitioned.payload.bookCount).toBe(2);
    expect(partitioned.payload.recommendedConcurrency).toBeGreaterThanOrEqual(
      1,
    );
    expect(partitioned.payload.recommendedConcurrency).toBeLessThanOrEqual(2);
    expect(partitioned.payload.resourceBudget).toMatchObject({
      perWorkerMemoryMiB: 768,
      maxWorkers: 4,
    });
    expect(partitioned.payload.sidecarSnapshot.path).toBe(
      path.resolve(snapPath),
    );
    const units = partitioned.payload.units as Array<Record<string, any>>;
    expect(units.map((u) => u.relativePath)).toEqual([
      "alpha.epub",
      "series/beta.pdf",
    ]);
    expect(units[0].reportsDir).not.toBe(units[1].reportsDir);
    expect(units[0].lockPath).not.toBe(units[1].lockPath);

    const outA = path.join(root, "out", "alpha.clean.epub");
    const outB = path.join(root, "out", "beta.clean.epub");
    await fs.mkdir(path.join(root, "out"), { recursive: true });
    await fs.writeFile(outA, "alpha-clean");
    await fs.writeFile(outB, "beta-clean");

    const workerReportA = units[0].workerReportPath as string;
    const workerReportB = units[1].workerReportPath as string;
    await fs.mkdir(path.dirname(workerReportA), { recursive: true });
    await fs.mkdir(path.dirname(workerReportB), { recursive: true });
    await fs.writeFile(
      workerReportA,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        actionsExecuted: ["clean-ratings", "snapshot-and-triage"],
        items: [
          {
            id: "alpha",
            format: "epub",
            source: units[0].source,
            final: { path: outA, sha256: sha256("alpha-clean") },
          },
        ],
      }),
    );
    await fs.writeFile(
      workerReportB,
      JSON.stringify({
        schemaVersion: 1,
        status: "partial",
        workflow: "general-organization",
        actionsExecuted: ["standardize-naming", "align-tags"],
        items: [
          {
            id: "beta",
            format: "pdf",
            source: units[1].source,
            final: { path: outB, sha256: sha256("beta-clean") },
          },
        ],
      }),
    );

    const mergedPath = path.join(work, "merged.json");
    const merged = await runDeliveryCli([
      "merge",
      "--plan",
      planPath,
      "--input",
      workerReportB,
      "--input",
      workerReportA,
      "--output",
      mergedPath,
      "--quiet",
    ]);
    expect(merged.rc).toBe(0);
    expect(merged.payload).toMatchObject({
      ok: true,
      status: "partial",
      output: path.resolve(mergedPath),
    });
    const mergedReport = JSON.parse(
      await fs.readFile(mergedPath, "utf8"),
    ) as Record<string, any>;
    expect(mergedReport.status).toBe("partial");
    expect(mergedReport.actionsExecuted).toEqual([
      "snapshot-and-triage",
      "clean-ratings",
      "align-tags",
      "standardize-naming",
    ]);
    expect(mergedReport.items.map((i: { id: string }) => i.id)).toEqual([
      "alpha",
      "beta",
    ]);

    // Reject duplicate source, case-colliding final outputs, and workflow mismatch across workers.
    const conflictReport = path.join(work, "conflict.json");
    await fs.writeFile(
      conflictReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "dup",
            format: "epub",
            source: units[0].source,
            final: {
              path: path.join(root, "out", "ALPHA.CLEAN.EPUB"),
              sha256: sha256("alpha-clean"),
            },
          },
        ],
      }),
    );
    const badOut = path.join(work, "should-not-exist.json");
    const conflict = await runDeliveryCli([
      "merge",
      "--plan",
      planPath,
      "--input",
      workerReportA,
      "--input",
      conflictReport,
      "--output",
      badOut,
    ]);
    expect(conflict.rc).toBe(1);
    const codes = new Set(
      (conflict.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    expect(codes.has("DUPLICATE_SOURCE_ITEM")).toBe(true);
    expect(codes.has("FINAL_OUTPUT_COLLISION")).toBe(true);
    expect(codes.has("WORKFLOW_MISMATCH")).toBe(true);
    await expect(fs.stat(badOut)).rejects.toThrow();
  });

  it("requires --plan on merge and rejects missing/empty shards, plan drift, while preserving case-sensitive source identity and 1-to-N outputs", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-merge-cov-"),
    );
    tempDirs.push(root);
    const inbox = path.join(root, "inbox");
    const work = path.join(root, "work");
    const outDir = path.join(root, "out");
    await fs.mkdir(inbox, { recursive: true });
    await fs.mkdir(work, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });

    await fs.writeFile(path.join(inbox, "alpha.epub"), "alpha-v1");
    await fs.writeFile(path.join(inbox, "beta.epub"), "beta-v1");

    const planPath = path.join(work, "partition.json");
    const part = await runDeliveryCli([
      "partition",
      "--input-dir",
      inbox,
      "--work-dir",
      work,
      "--run-id",
      "run-cov",
      "--output",
      planPath,
    ]);
    expect(part.rc).toBe(0);
    const plan = JSON.parse(await fs.readFile(planPath, "utf8")) as {
      runId: string;
      units: Array<{
        unitId: string;
        source: { path: string; sha256: string };
      }>;
    };
    const [unitA, unitB] = plan.units;

    const reportA = path.join(work, "worker-a.json");
    const reportB = path.join(work, "worker-b.json");
    const emptyReport = path.join(work, "worker-empty.json");

    await fs.writeFile(
      reportA,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        items: [
          {
            id: "alpha",
            unitId: unitA.unitId,
            format: "epub",
            source: unitA.source,
            final: {
              path: path.join(outDir, "alpha.clean.epub"),
              sha256: sha256("alpha-out"),
            },
          },
        ],
      }),
    );
    await fs.writeFile(
      reportB,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        items: [
          {
            id: "beta",
            unitId: unitB.unitId,
            format: "epub",
            source: unitB.source,
            final: {
              path: path.join(outDir, "beta.clean.epub"),
              sha256: sha256("beta-out"),
            },
          },
        ],
      }),
    );
    await fs.writeFile(
      emptyReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        items: [],
      }),
    );

    // 1. Missing --plan is rejected.
    const noPlan = await runDeliveryCli([
      "merge",
      "--input",
      reportA,
      "--input",
      reportB,
    ]);
    expect(noPlan.rc).toBe(2);

    // 2. Missing shard (only reportA supplied for a 2-unit plan).
    const missingShard = await runDeliveryCli([
      "merge",
      "--plan",
      planPath,
      "--input",
      reportA,
    ]);
    expect(missingShard.rc).toBe(1);
    expect(
      (
        missingShard.payload.issues as Array<{ code: string; unitId?: string }>
      ).some(
        (i) => i.code === "MISSING_PLANNED_UNIT" && i.unitId === unitB.unitId,
      ),
    ).toBe(true);

    // 3. Empty shard cannot merge as completed.
    const withEmpty = await runDeliveryCli([
      "merge",
      "--plan",
      planPath,
      "--input",
      reportA,
      "--input",
      emptyReport,
    ]);
    expect(withEmpty.rc).toBe(1);
    const emptyCodes = new Set(
      (withEmpty.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    expect(emptyCodes.has("EMPTY_WORKER_REPORT")).toBe(true);
    expect(emptyCodes.has("MISSING_PLANNED_UNIT")).toBe(true);

    // 4. Plan drift (source digest changed + extra unplanned unit + unitId/path swap).
    const mutatedPlanPath = path.join(work, "partition-mutated.json");
    const mutatedPlan = JSON.parse(
      await fs.readFile(planPath, "utf8"),
    ) as Record<string, any>;
    mutatedPlan.units[0].source.sha256 = sha256("alpha-v2-changed");
    await fs.writeFile(mutatedPlanPath, JSON.stringify(mutatedPlan));
    const staleDigest = await runDeliveryCli([
      "merge",
      "--plan",
      mutatedPlanPath,
      "--input",
      reportA,
      "--input",
      reportB,
    ]);
    expect(staleDigest.rc).toBe(1);
    expect(
      (staleDigest.payload.issues as Array<{ code: string }>).some(
        (i) => i.code === "STALE_SOURCE_DIGEST",
      ),
    ).toBe(true);

    const driftedWorker = path.join(work, "worker-drifted.json");
    await fs.writeFile(
      driftedWorker,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        runId: "wrong-run",
        planSha256: "f".repeat(64),
        items: [
          {
            id: "swapped",
            unitId: unitA.unitId,
            format: "epub",
            source: unitB.source,
            final: {
              path: path.join(outDir, "swapped.epub"),
              sha256: sha256("swapped"),
            },
          },
          {
            id: "unknown-unit",
            unitId: "book-999",
            format: "epub",
            source: {
              path: path.join(inbox, "extra.epub"),
              sha256: sha256("extra"),
            },
            final: {
              path: path.join(outDir, "extra.epub"),
              sha256: sha256("extra-out"),
            },
          },
          {
            id: "unplanned-src",
            format: "epub",
            source: {
              path: path.join(inbox, "ghost.epub"),
              sha256: sha256("ghost"),
            },
            final: {
              path: path.join(outDir, "ghost.epub"),
              sha256: sha256("ghost-out"),
            },
          },
        ],
      }),
    );
    const driftRes = await runDeliveryCli([
      "merge",
      "--plan",
      planPath,
      "--input",
      driftedWorker,
    ]);
    expect(driftRes.rc).toBe(1);
    const driftCodes = new Set(
      (driftRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    expect(driftCodes.has("PLAN_RUN_ID_MISMATCH")).toBe(true);
    expect(driftCodes.has("STALE_PLAN_REPORT")).toBe(true);
    expect(driftCodes.has("PLAN_UNIT_SOURCE_MISMATCH")).toBe(true);
    expect(driftCodes.has("UNKNOWN_PLAN_UNIT")).toBe(true);
    expect(driftCodes.has("UNPLANNED_SOURCE_ITEM")).toBe(true);

    // 5. Case-differing source paths remain distinct; only outputs use case-folded portability check.
    const casePlanPath = path.join(work, "case-plan.json");
    const upperSrc = {
      path: path.join(inbox, "Book.epub"),
      sha256: sha256("upper-book"),
    };
    const lowerSrc = {
      path: path.join(inbox, "book.epub"),
      sha256: sha256("lower-book"),
    };
    await fs.writeFile(
      casePlanPath,
      JSON.stringify({
        schemaVersion: 1,
        operation: "book-partition",
        granularity: "book",
        runId: "case-run",
        inputDir: inbox,
        workDir: work,
        sidecarSnapshot: null,
        bookCount: 2,
        recommendedConcurrency: 2,
        resourceBudget: {
          perWorkerMemoryMiB: 768,
          cpuCount: 4,
          usableMemoryMiB: 4096,
          maxWorkers: 4,
        },
        units: [
          {
            unitId: "book-001",
            relativePath: "Book.epub",
            format: "epub",
            source: upperSrc,
            workDir: path.join(work, "case-run", "book-001"),
            reportsDir: path.join(work, "case-run", "book-001", "reports"),
            lockPath: path.join(
              work,
              "case-run",
              "book-001",
              "conversion.lock.json",
            ),
            workerReportPath: path.join(
              work,
              "case-run",
              "book-001",
              "delivery-report.json",
            ),
          },
          {
            unitId: "book-002",
            relativePath: "book.epub",
            format: "epub",
            source: lowerSrc,
            workDir: path.join(work, "case-run", "book-002"),
            reportsDir: path.join(work, "case-run", "book-002", "reports"),
            lockPath: path.join(
              work,
              "case-run",
              "book-002",
              "conversion.lock.json",
            ),
            workerReportPath: path.join(
              work,
              "case-run",
              "book-002",
              "delivery-report.json",
            ),
          },
        ],
      }),
    );
    const caseWorker1 = path.join(work, "case-w1.json");
    const caseWorker2 = path.join(work, "case-w2.json");
    const caseWorker2Collide = path.join(work, "case-w2-collide.json");
    await fs.writeFile(
      caseWorker1,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            id: "upper",
            unitId: "book-001",
            format: "epub",
            source: upperSrc,
            final: {
              path: path.join(outDir, "Upper-Book.epub"),
              sha256: sha256("out-upper"),
            },
          },
        ],
      }),
    );
    await fs.writeFile(
      caseWorker2,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            id: "lower",
            unitId: "book-002",
            format: "epub",
            source: lowerSrc,
            final: {
              path: path.join(outDir, "lower-distinct.epub"),
              sha256: sha256("out-lower"),
            },
          },
        ],
      }),
    );
    await fs.writeFile(
      caseWorker2Collide,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            id: "lower",
            unitId: "book-002",
            format: "epub",
            source: lowerSrc,
            final: {
              path: path.join(outDir, "upper-book.epub"),
              sha256: sha256("out-lower"),
            },
          },
        ],
      }),
    );
    const caseOk = await runDeliveryCli([
      "merge",
      "--plan",
      casePlanPath,
      "--input",
      caseWorker1,
      "--input",
      caseWorker2,
    ]);
    expect(caseOk.rc).toBe(0);
    expect((caseOk.payload.items as unknown[]).length).toBe(2);

    const caseOutCollide = await runDeliveryCli([
      "merge",
      "--plan",
      casePlanPath,
      "--input",
      caseWorker1,
      "--input",
      caseWorker2Collide,
    ]);
    expect(caseOutCollide.rc).toBe(1);
    const caseCollideCodes = new Set(
      (caseOutCollide.payload.issues as Array<{ code: string }>).map(
        (i) => i.code,
      ),
    );
    expect(caseCollideCodes.has("FINAL_OUTPUT_COLLISION")).toBe(true);
    expect(caseCollideCodes.has("DUPLICATE_SOURCE_ITEM")).toBe(false);

    // 6. 1-source-to-multiple-outputs (finalOutputs) succeeds when outputs are portable-unique,
    // and rejects case-colliding outputs inside finalOutputs.
    const multiOutWorker = path.join(work, "worker-multi-out.json");
    const multiOutCollideWorker = path.join(
      work,
      "worker-multi-out-collide.json",
    );
    await fs.writeFile(
      multiOutWorker,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        items: [
          {
            id: "alpha-anthology",
            unitId: unitA.unitId,
            format: "epub",
            source: unitA.source,
            finalOutputs: [
              {
                path: path.join(outDir, "alpha-vol-01.epub"),
                sha256: sha256("vol1"),
              },
              {
                path: path.join(outDir, "alpha-vol-02.epub"),
                sha256: sha256("vol2"),
              },
            ],
          },
        ],
      }),
    );
    await fs.writeFile(
      multiOutCollideWorker,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        items: [
          {
            id: "alpha-anthology",
            unitId: unitA.unitId,
            format: "epub",
            source: unitA.source,
            finalOutputs: [
              {
                path: path.join(outDir, "Alpha-Vol-01.epub"),
                sha256: sha256("vol1"),
              },
              {
                path: path.join(outDir, "alpha-vol-01.epub"),
                sha256: sha256("vol2"),
              },
            ],
          },
        ],
      }),
    );
    const multiOk = await runDeliveryCli([
      "merge",
      "--plan",
      planPath,
      "--input",
      multiOutWorker,
      "--input",
      reportB,
    ]);
    expect(multiOk.rc).toBe(0);
    expect(multiOk.payload.status).toBe("completed");
    expect((multiOk.payload.items as unknown[]).length).toBe(2);

    const multiCollide = await runDeliveryCli([
      "merge",
      "--plan",
      planPath,
      "--input",
      multiOutCollideWorker,
      "--input",
      reportB,
    ]);
    expect(multiCollide.rc).toBe(1);
    expect(
      (multiCollide.payload.issues as Array<{ code: string }>).some(
        (i) => i.code === "FINAL_OUTPUT_COLLISION",
      ),
    ).toBe(true);
  });

  it("computes resource-budgeted concurrency recommendations and enforces --max-workers on partition", async () => {
    const high = computeRecommendedConcurrency(10, {
      cpuCount: 16,
      usableMemoryBytes: 16 * 1024 * 1024 * 1024,
    });
    expect(high.recommendedConcurrency).toBe(4);
    expect(high.resourceBudget).toEqual({
      perWorkerMemoryMiB: 768,
      cpuCount: 16,
      usableMemoryMiB: 16384,
      maxWorkers: 4,
    });

    // Low usable memory clamps to 1 worker even on many CPUs.
    const lowMem = computeRecommendedConcurrency(10, {
      cpuCount: 16,
      usableMemoryBytes: 1024 * 1024 * 1024,
    });
    expect(lowMem.recommendedConcurrency).toBe(1);

    // Low CPU count clamps to floor(cpuCount / 2).
    const lowCpu = computeRecommendedConcurrency(10, {
      cpuCount: 4,
      usableMemoryBytes: 16 * 1024 * 1024 * 1024,
    });
    expect(lowCpu.recommendedConcurrency).toBe(2);

    // Explicit maxWorkers overrides the default cap of 4 (up to resource & book limits).
    const customMax = computeRecommendedConcurrency(8, {
      maxWorkers: 6,
      cpuCount: 16,
      usableMemoryBytes: 16 * 1024 * 1024 * 1024,
    });
    expect(customMax.recommendedConcurrency).toBe(6);
    expect(customMax.resourceBudget.maxWorkers).toBe(6);

    expect(
      computeRecommendedConcurrency(0, {
        cpuCount: 8,
        usableMemoryBytes: 8 * 1024 * 1024 * 1024,
      }).recommendedConcurrency,
    ).toBe(0);

    expect(() => computeRecommendedConcurrency(2, { maxWorkers: 0 })).toThrow();
    expect(() =>
      computeRecommendedConcurrency(2, { maxWorkers: 1.5 }),
    ).toThrow();

    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-max-workers-"),
    );
    tempDirs.push(root);
    const inbox = path.join(root, "inbox");
    const work = path.join(root, "work");
    await fs.mkdir(inbox, { recursive: true });
    await fs.writeFile(path.join(inbox, "a.epub"), "a");
    await fs.writeFile(path.join(inbox, "b.epub"), "b");

    const capped = await runDeliveryCli([
      "partition",
      "--input-dir",
      inbox,
      "--work-dir",
      work,
      "--max-workers",
      "1",
    ]);
    expect(capped.rc).toBe(0);
    expect(capped.payload.recommendedConcurrency).toBe(1);
    expect(capped.payload.resourceBudget.maxWorkers).toBe(1);

    const invalid = await runDeliveryCli([
      "partition",
      "--input-dir",
      inbox,
      "--work-dir",
      work,
      "--max-workers",
      "0",
    ]);
    expect(invalid.rc).toBe(2);
    expect(invalid.payload.code).toBe("DELIVERY_INPUT");
  });

  it("records deterministic auditedSources in delivery-audit output for single and multi-book reports", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-audited-sources-"),
    );
    tempDirs.push(root);
    const srcA = path.join(root, "alpha.pdf");
    const srcB = path.join(root, "beta.pdf");
    const outA = path.join(root, "alpha.epub");
    const outB = path.join(root, "beta.epub");
    await fs.writeFile(srcA, "alpha-pdf");
    await fs.writeFile(srcB, "beta-pdf");
    await fs.writeFile(outA, "alpha-epub");
    await fs.writeFile(outB, "beta-epub");

    const reportPath = path.join(root, "report.json");
    await fs.writeFile(
      reportPath,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "beta",
            format: "pdf",
            source: { path: srcB, sha256: sha256("beta-pdf") },
            final: { path: outB, sha256: sha256("beta-epub") },
            originalDisposition: "preserved-by-user",
          },
          {
            id: "alpha",
            format: "pdf",
            source: { path: srcA, sha256: sha256("alpha-pdf") },
            final: { path: outA, sha256: sha256("alpha-epub") },
            originalDisposition: "preserved-by-user",
          },
        ],
      }),
    );

    const audited = await runDeliveryCli(["audit", "--input", reportPath]);
    expect(audited.rc).toBe(0);
    expect(audited.payload.ok).toBe(true);
    const expected = [
      { path: path.resolve(srcA), sha256: sha256("alpha-pdf") },
      { path: path.resolve(srcB), sha256: sha256("beta-pdf") },
    ].sort((a, b) => a.sha256.localeCompare(b.sha256, "en"));
    expect(audited.payload.auditedSources).toEqual(expected);
  });

  it("exposes AD_SCREENING_RULES and enforces adScreening evidence on completed deliveries", async () => {
    expect(AD_SCREENING_RULES.textFields).toContain("opf:dc:contributor");
    expect(AD_SCREENING_RULES.imageChecks).toContain("qr-ocr-vision");
    expect(AD_SCREENING_RULES.issueCodes).toEqual([
      "AD_SCREENING_INVALID",
      "AD_UNRESOLVED_TEXT",
      "AD_UNRESOLVED_IMAGE",
      "AD_UNRESOLVED_METADATA",
    ]);

    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-ad-screening-delivery-"),
    );
    tempDirs.push(root);
    const src = path.join(root, "book.epub");
    const out = path.join(root, "out.epub");
    await fs.writeFile(src, "src-epub");
    await fs.writeFile(out, "out-epub");

    const badReport = path.join(root, "bad-report.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "book-1",
            format: "epub",
            source: { path: src, sha256: sha256("src-epub") },
            final: { path: out, sha256: sha256("out-epub") },
            originalDisposition: "preserved-by-user",
            adScreening: {
              status: "fail",
              checkedTextFields: true,
              checkedImages: true,
              unresolvedTextAds: 1,
              unresolvedImageAds: 2,
              unresolvedMetadataPollution: 1,
            },
          },
        ],
      }),
    );

    const rejected = await runDeliveryCli(["audit", "--input", badReport]);
    expect(rejected.rc).toBe(1);
    expect(rejected.payload.ok).toBe(false);
    const issueCodes = (rejected.payload.issues as Array<{ code: string }>).map(
      (i) => i.code,
    );
    expect(issueCodes).toEqual(
      expect.arrayContaining([
        "AD_UNRESOLVED_TEXT",
        "AD_UNRESOLVED_IMAGE",
        "AD_UNRESOLVED_METADATA",
        "AD_SCREENING_INVALID",
      ]),
    );

    const goodReport = path.join(root, "good-report.json");
    await fs.writeFile(
      goodReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "narrow-request",
        items: [
          {
            id: "book-1",
            format: "epub",
            source: { path: src, sha256: sha256("src-epub") },
            final: { path: out, sha256: sha256("out-epub") },
            originalDisposition: "preserved-by-user",
            adScreening: {
              status: "pass",
              checkedTextFields: true,
              checkedImages: true,
              unresolvedTextAds: 0,
              unresolvedImageAds: 0,
              unresolvedMetadataPollution: 0,
              removedItems: ["EPUB/ad.xhtml", "EPUB/images/book-pirate.jpg"],
            },
          },
        ],
      }),
    );

    const accepted = await runDeliveryCli(["audit", "--input", goodReport]);
    expect(accepted.rc).toBe(0);
    expect(accepted.payload.ok).toBe(true);
  });

  it("enforces verbatim upstream-only synopsis policy and permits original-edition translation fallback for translated books", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-synopsis-policy-"),
    );
    tempDirs.push(root);
    const src = path.join(root, "book.epub");
    const out = path.join(root, "book-out.epub");
    await fs.writeFile(src, "src-bytes");
    await fs.writeFile(out, "out-bytes");
    const baseItem = {
      format: "epub",
      language: "zh-Hans-CN",
      source: { path: src, sha256: sha256("src-bytes") },
      final: { path: out, sha256: sha256("out-bytes") },
      originalDisposition: "preserved-by-user",
      anthologyScreening: {
        disposition: "single-volume",
        evidence: ["Single retail volume."],
      },
    };

    const cnLockPath = path.join(root, "douban.lock.json");
    await fs.writeFile(
      cnLockPath,
      JSON.stringify({
        schemaVersion: 1,
        digest: "a".repeat(64),
        metadata: {
          title: "远岸灯火",
          description: "这是豆瓣官方出版简介原文。",
        },
      }),
    );

    const enOrigLockPath = path.join(root, "orig-en.lock.json");
    await fs.writeFile(
      enOrigLockPath,
      JSON.stringify({
        schemaVersion: 1,
        digest: "b".repeat(64),
        metadata: {
          title: "Distant Lights",
          description: "Original English publisher blurb.",
        },
      }),
    );

    // 1. Rejects self-authored, rewritten, lock-mismatched, unexpected-value on none, and missing target attempts
    const badReport = path.join(root, "bad-synopsis.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        actionsExecuted: [
          "snapshot-and-triage",
          "supplement-bibliography",
          "clean-ratings",
          "align-tags",
          "normalize-series",
          "standardize-naming",
          "validate-audit-and-cleanup",
        ],
        items: [
          {
            ...baseItem,
            id: "self-authored",
            synopsis: {
              origin: "embedded-opf",
              value: "这是一段自己总结的简介。",
              evidence:
                "Curated zh-Hans-CN synopsis based on embedded chapters",
            },
          },
          {
            ...baseItem,
            id: "lock-mismatch",
            synopsis: {
              origin: "catalog-lock",
              lockPath: cnLockPath,
              value: "改写后的豆瓣简介。",
            },
          },
          {
            ...baseItem,
            id: "none-with-value",
            synopsis: {
              origin: "none",
              value: "不该存在的内容",
            },
          },
          {
            ...baseItem,
            id: "translated-missing-attempts",
            bookType: "ordinary",
            synopsis: {
              origin: "translated-from-original-lock",
              lockPath: enOrigLockPath,
              sourceLanguage: "en",
              translationSource: "https://openlibrary.org/works/OL1W",
              value: "原版英文出版社简介的中文译文。",
            },
          },
          {
            ...baseItem,
            id: "missing-origin",
            synopsis: {
              value: "未声明来源的简介。",
            },
          },
        ],
      }),
    );
    const badRes = await runDeliveryCli(["audit", "--input", badReport]);
    expect(badRes.rc).toBe(1);
    const badCodes = new Set(
      (badRes.payload.issues as Array<{ code: string }>).map((i) => i.code),
    );
    expect(badCodes).toEqual(
      new Set([
        "SYNOPSIS_SELF_AUTHORED_OR_REWRITTEN",
        "SYNOPSIS_LOCK_MISMATCH",
        "SYNOPSIS_UNEXPECTED_VALUE",
        "MISSING_TARGET_SYNOPSIS_ATTEMPTS",
        "SYNOPSIS_ORIGIN_REQUIRED",
      ]),
    );

    // 2. Accepts verbatim catalog-lock, none (empty), and translated-from-original-lock on ordinary translated books
    const goodReport = path.join(root, "good-synopsis.json");
    await fs.writeFile(
      goodReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        actionsExecuted: [
          "snapshot-and-triage",
          "supplement-bibliography",
          "clean-ratings",
          "align-tags",
          "normalize-series",
          "standardize-naming",
          "validate-audit-and-cleanup",
        ],
        items: [
          {
            ...baseItem,
            id: "verbatim-lock",
            synopsis: {
              origin: "catalog-lock",
              lockPath: cnLockPath,
              script: "zh-cn",
              value: "这是豆瓣官方出版简介原文。",
            },
          },
          {
            ...baseItem,
            id: "empty-none",
            synopsis: {
              origin: "none",
            },
          },
          {
            ...baseItem,
            id: "ordinary-translated-fallback",
            bookType: "ordinary",
            synopsis: {
              origin: "translated-from-original-lock",
              lockPath: enOrigLockPath,
              sourceLanguage: "en",
              script: "zh-cn",
              translated: true,
              translationSource: "https://openlibrary.org/works/OL1W",
              attemptedTargetSources: ["douban", "weread"],
              value: "原版英文出版社简介的中文译文。",
            },
          },
        ],
      }),
    );
    const goodRes = await runDeliveryCli(["audit", "--input", goodReport]);
    expect(goodRes.rc).toBe(0);
    expect(goodRes.payload.ok).toBe(true);
  });

  it("accepts verified-upstream bookstore/publisher synopses and flexible original-edition snapshots while still blocking self-authored or missing-URL entries", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-verified-upstream-"),
    );
    tempDirs.push(root);
    const src = path.join(root, "book.epub");
    const out = path.join(root, "book-out.epub");
    await fs.writeFile(src, "src-bytes");
    await fs.writeFile(out, "out-bytes");
    const baseItem = {
      format: "epub",
      language: "zh-Hans-CN",
      source: { path: src, sha256: sha256("src-bytes") },
      final: { path: out, sha256: sha256("out-bytes") },
      originalDisposition: "preserved-by-user",
      anthologyScreening: {
        disposition: "single-volume",
        evidence: ["Single retail volume."],
      },
    };
    const requiredActions = [
      "snapshot-and-triage",
      "supplement-bibliography",
      "clean-ratings",
      "align-tags",
      "normalize-series",
      "standardize-naming",
      "validate-audit-and-cleanup",
    ];

    const verbatimSnap = path.join(root, "books-tw-verbatim.json");
    await fs.writeFile(
      verbatimSnap,
      JSON.stringify({
        sourceUrl: "https://www.books.com.tw/products/0010893558",
        description: "这是博客来官方出版简介原文。",
      }),
    );

    const hantSnap = path.join(root, "bookrep-hant.json");
    await fs.writeFile(
      hantSnap,
      JSON.stringify({
        sourceUrl:
          "https://www.bookrep.com.tw/?md=gwindex&cl=book&at=bookcontent&id=15650",
        description: "這是繁體官方出版簡介原文。",
      }),
    );

    const simplifiedConverted = "这是繁体官方出版简介原文。";
    const zhconvertLockPath = path.join(root, "zhconvert.lock.json");
    await fs.writeFile(
      zhconvertLockPath,
      JSON.stringify({
        kind: "quillbind-metadata-zhconvert",
        provider: "https://zhconvert.org/",
        target: "china",
        converter: "China",
        language: "zh-Hans-CN",
        revision: "dict-test-r1",
        sourceFields: { description: "這是繁體官方出版簡介原文。" },
        fields: { description: simplifiedConverted },
        entries: [
          {
            field: "description",
            text: simplifiedConverted,
            outputSha256: sha256(simplifiedConverted),
          },
        ],
        digest: "c".repeat(64),
      }),
    );

    const origSnap = path.join(root, "publisher-orig-en.json");
    await fs.writeFile(
      origSnap,
      JSON.stringify({
        sourceUrl: "https://books.apple.com/us/book/dune/id597944491",
        description: "Original publisher blurb from Apple Books.",
      }),
    );

    // 1. Accepts verified-upstream (URL-only, URL + verbatim snapshot, URL + zh-Hant snapshot + zhconvertLock)
    //    and translated-from-original-lock backed by verified sourceUrl + saved original text snapshot
    const goodReport = path.join(root, "good-upstream.json");
    await fs.writeFile(
      goodReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        actionsExecuted: requiredActions,
        items: [
          {
            ...baseItem,
            id: "upstream-url-only",
            synopsis: {
              origin: "verified-upstream",
              sourceUrl: "https://readmoo.com/book/210123456000101",
              script: "zh-cn",
              value: "读墨官方出版简介原文。",
            },
          },
          {
            ...baseItem,
            id: "upstream-with-snapshot",
            synopsis: {
              origin: "verified-upstream",
              sourceUrl: "https://www.books.com.tw/products/0010893558",
              lockPath: verbatimSnap,
              script: "zh-cn",
              value: "这是博客来官方出版简介原文。",
            },
          },
          {
            ...baseItem,
            id: "upstream-zhconvert",
            zhconvertLock: zhconvertLockPath,
            synopsis: {
              origin: "verified-upstream",
              sourceUrl:
                "https://www.bookrep.com.tw/?md=gwindex&cl=book&at=bookcontent&id=15650",
              lockPath: hantSnap,
              sourceScript: "zh-Hant",
              script: "zh-cn",
              value: simplifiedConverted,
            },
          },
          {
            ...baseItem,
            id: "translated-from-upstream-snapshot",
            bookType: "ordinary",
            synopsis: {
              origin: "translated-from-original-lock",
              sourceUrl: "https://books.apple.com/us/book/dune/id597944491",
              lockPath: origSnap,
              sourceLanguage: "en",
              script: "zh-cn",
              translated: true,
              translationSource:
                "https://books.apple.com/us/book/dune/id597944491",
              attemptedTargetSources: ["douban", "weread", "eslite"],
              value: "原版出版社英文简介的忠实中译文。",
            },
          },
        ],
      }),
    );
    const goodRes = await runDeliveryCli(["audit", "--input", goodReport]);
    expect(goodRes.rc).toBe(0);
    expect(goodRes.payload.ok).toBe(true);

    // 2. Rejects missing sourceUrl, non-HTTPS/private sourceUrl, self-authored evidence,
    //    snapshot text mismatch, and unsigned original-edition snapshot without sourceUrl
    const badReport = path.join(root, "bad-upstream.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        workflow: "general-organization",
        actionsExecuted: requiredActions,
        items: [
          {
            ...baseItem,
            id: "missing-source-url",
            synopsis: {
              origin: "verified-upstream",
              value: "没有来源链接的简介。",
            },
          },
          {
            ...baseItem,
            id: "insecure-source-url",
            synopsis: {
              origin: "verified-upstream",
              sourceUrl: "http://127.0.0.1/local-book",
              value: "本地非公网链接的简介。",
            },
          },
          {
            ...baseItem,
            id: "self-authored-with-url",
            synopsis: {
              origin: "verified-upstream",
              sourceUrl: "https://www.books.com.tw/products/0010893558",
              evidence:
                "Summarized from publisher page and rewritten concisely",
              value: "自行浓缩改写的简介。",
            },
          },
          {
            ...baseItem,
            id: "snapshot-mismatch",
            synopsis: {
              origin: "verified-upstream",
              sourceUrl: "https://www.books.com.tw/products/0010893558",
              lockPath: verbatimSnap,
              value: "与快照原文不一致的简介。",
            },
          },
          {
            ...baseItem,
            id: "translated-unsigned-missing-url",
            bookType: "ordinary",
            synopsis: {
              origin: "translated-from-original-lock",
              lockPath: origSnap,
              sourceLanguage: "en",
              translated: true,
              translationSource: "Apple Books",
              attemptedTargetSources: ["douban", "weread", "eslite"],
              value: "缺少原版 sourceUrl 的译文。",
            },
          },
        ],
      }),
    );
    const badRes = await runDeliveryCli(["audit", "--input", badReport]);
    expect(badRes.rc).toBe(1);
    const badIssues = badRes.payload.issues as Array<{
      code: string;
      item?: string;
    }>;
    expect(new Set(badIssues.map((i) => i.code))).toEqual(
      new Set([
        "SYNOPSIS_SOURCE_URL_REQUIRED",
        "SYNOPSIS_SOURCE_URL_INVALID",
        "SYNOPSIS_SELF_AUTHORED_OR_REWRITTEN",
        "SYNOPSIS_LOCK_MISMATCH",
      ]),
    );
    expect(
      badIssues.filter((i) => i.code === "SYNOPSIS_SOURCE_URL_REQUIRED").length,
    ).toBe(2);
  });

  it("blocks raw local OCR assembly and requires signed visual verification for scanned PDFs", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-delivery-no-raw-ocr-"),
    );
    tempDirs.push(root);

    const srcPdf = path.join(root, "scan.pdf");
    const outEpub = path.join(root, "out.epub");
    await Promise.all([
      fs.writeFile(srcPdf, "%PDF-1.7\nscanned-book"),
      fs.writeFile(outEpub, "epub-bytes"),
    ]);
    const [srcSha, epubSha] = await Promise.all([
      fs.readFile(srcPdf).then(sha256),
      fs.readFile(outEpub).then(sha256),
    ]);

    const goodVerPath = path.join(root, "pdf-verification.json");
    const goodVerBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-pdf-verification",
        sourceSha256: srcSha,
        verifierId: "verifier-02",
        verifiedAt: "2026-12-25T00:00:00Z",
        pages: [
          {
            page: 1,
            renderSha256: "a".repeat(64),
            dpi: 300,
            tilesReviewed: ["p0001-band-01"],
            transcribedBy: "author-01",
            verifiedBy: "verifier-02",
            contentSha256: "b".repeat(64),
            status: "verified",
            unresolved: [],
          },
        ],
      }),
    );
    await fs.writeFile(goodVerPath, goodVerBytes);
    const goodVerSha = sha256(goodVerBytes);

    const emptyVerPath = path.join(root, "empty-verification.json");
    await fs.writeFile(
      emptyVerPath,
      JSON.stringify({
        schemaVersion: 1,
        kind: "quillbind-pdf-verification",
        sourceSha256: srcSha,
        verifierId: "verifier-02",
        verifiedAt: "2026-12-25T00:00:00Z",
        pages: [],
      }),
    );

    const scannedImportPath = path.join(root, "scanned-import.json");
    await fs.writeFile(
      scannedImportPath,
      JSON.stringify({
        status: "pass",
        operation: "pdf-to-epub",
        classification: "scanned",
        source: srcPdf,
        sourceSha256: srcSha,
        output: outEpub,
        outputSha256: epubSha,
        frontmatterSpine: ["EPUB/cover.xhtml", "EPUB/toc.xhtml"],
        tocHrefs: ["EPUB/text/ch-001.xhtml"],
        colophonExcludedFromToc: true,
        validation: { status: "pass" },
        verification: {
          pagesRequiringVerification: [1],
          verifierId: "verifier-02",
          verificationFileSha256: goodVerSha,
        },
      }),
    );

    const scannedNoPagesImportPath = path.join(
      root,
      "scanned-no-pages-import.json",
    );
    await fs.writeFile(
      scannedNoPagesImportPath,
      JSON.stringify({
        status: "pass",
        operation: "pdf-to-epub",
        classification: "scanned",
        source: srcPdf,
        sourceSha256: srcSha,
        output: outEpub,
        outputSha256: epubSha,
        frontmatterSpine: ["EPUB/cover.xhtml", "EPUB/toc.xhtml"],
        tocHrefs: ["EPUB/text/ch-001.xhtml"],
        colophonExcludedFromToc: true,
        validation: { status: "pass" },
      }),
    );

    const rawOcrImportPath = path.join(root, "raw-ocr-import.json");
    await fs.writeFile(
      rawOcrImportPath,
      JSON.stringify({
        status: "pass",
        operation: "pdf-to-epub",
        classification: "scanned",
        ocrEngine: "apple-vision",
        rawOcr: true,
        source: srcPdf,
        sourceSha256: srcSha,
        output: outEpub,
        outputSha256: epubSha,
        frontmatterSpine: ["EPUB/cover.xhtml", "EPUB/toc.xhtml"],
        tocHrefs: ["EPUB/text/ch-001.xhtml"],
        colophonExcludedFromToc: true,
        validation: { status: "pass" },
      }),
    );

    const bornDigitalImportPath = path.join(root, "born-digital-import.json");
    await fs.writeFile(
      bornDigitalImportPath,
      JSON.stringify({
        status: "pass",
        operation: "pdf-to-epub",
        classification: "text",
        source: srcPdf,
        sourceSha256: srcSha,
        output: outEpub,
        outputSha256: epubSha,
        frontmatterSpine: ["EPUB/cover.xhtml", "EPUB/toc.xhtml"],
        tocHrefs: ["EPUB/text/ch-001.xhtml"],
        colophonExcludedFromToc: true,
        validation: { status: "pass" },
      }),
    );

    const okReport = path.join(root, "ok-scanned-and-digital.json");
    await fs.writeFile(
      okReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            id: "scanned-signed",
            format: "pdf",
            pdfRoute: "scanned-visual",
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
            pdfImportReport: scannedImportPath,
            pdfVerification: goodVerPath,
          },
          {
            id: "born-digital",
            format: "pdf",
            pdfRoute: "born-digital",
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
            pdfImportReport: bornDigitalImportPath,
          },
        ],
      }),
    );
    const okRes = await runDeliveryCli(["audit", "--input", okReport]);
    expect(okRes.rc, JSON.stringify(okRes.payload)).toBe(0);
    expect(okRes.payload.ok).toBe(true);

    const badReport = path.join(root, "bad-scanned-ocr.json");
    await fs.writeFile(
      badReport,
      JSON.stringify({
        schemaVersion: 1,
        status: "completed",
        items: [
          {
            id: "raw-ocr-route",
            format: "pdf",
            pdfRoute: "raw-ocr",
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
          },
          {
            id: "raw-ocr-report",
            format: "pdf",
            pdfRoute: "scanned-visual",
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
            pdfImportReport: rawOcrImportPath,
            pdfVerification: goodVerPath,
          },
          {
            id: "scanned-missing-ver",
            format: "pdf",
            pdfRoute: "scanned-visual",
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
            pdfImportReport: scannedNoPagesImportPath,
          },
          {
            id: "no-text-layer-missing-ver",
            format: "pdf",
            hasTextLayer: false,
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
          },
          {
            id: "scanned-empty-ver",
            format: "pdf",
            pdfRoute: "scanned-visual",
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
            pdfImportReport: scannedNoPagesImportPath,
            pdfVerification: emptyVerPath,
          },
          {
            id: "invalid-route",
            format: "pdf",
            pdfRoute: "vision-fast",
            source: { path: srcPdf, sha256: srcSha },
            final: { path: outEpub, sha256: epubSha },
          },
        ],
      }),
    );
    const badRes = await runDeliveryCli(["audit", "--input", badReport]);
    expect(badRes.rc).toBe(1);
    const badIssues = badRes.payload.issues as Array<{
      code: string;
      item?: string;
    }>;
    const codes = new Set(badIssues.map((i) => i.code));
    for (const expectedCode of [
      "PDF_RAW_OCR_UNVERIFIED",
      "PDF_VERIFICATION_MISSING",
      "PDF_VERIFICATION_INCOMPLETE",
      "PDF_ROUTE_INVALID",
    ]) {
      expect(codes.has(expectedCode), `Expected ${expectedCode}`).toBe(true);
    }
    expect(
      badIssues.filter((i) => i.code === "PDF_RAW_OCR_UNVERIFIED").length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      badIssues.filter((i) => i.code === "PDF_VERIFICATION_MISSING").length,
    ).toBeGreaterThanOrEqual(2);
  });
});
