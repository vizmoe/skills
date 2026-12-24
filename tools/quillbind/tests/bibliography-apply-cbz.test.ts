import { describe, expect, it } from "vitest";
import { applyBibliographyCbz } from "../packages/core/src/bibliography/apply-cbz.js";
import type {
  BibliographyPlan,
  Finding,
} from "../packages/core/src/bibliography/shared.js";
import { openMetadata, children } from "../packages/core/src/metadata-file.js";
import { packArchive } from "../packages/core/src/zip.js";

function makeCbz(comicInfoXml: string): Buffer {
  return packArchive(
    new Map([
      ["ComicInfo.xml", Buffer.from(comicInfoXml, "utf8")],
      ["001.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xd9])],
    ]),
    946684800,
  );
}

function makePlan(
  assignments: BibliographyPlan["assignments"] = [],
): BibliographyPlan {
  return {
    schemaVersion: 1,
    operation: "bibliography",
    format: "cbz",
    sourceSha256: "0".repeat(64),
    metadataSha256: "1".repeat(64),
    modified: "2026-11-10T00:00:00Z",
    inventory: [],
    findings: [],
    assignments,
    reviewed: true,
  };
}

function makeFinding(
  target: string,
  rule: string,
  before: string,
  proposed: Finding["proposed"],
): Finding {
  return {
    key: `${rule}:${target}`,
    target,
    rule,
    message: `Apply ${rule}`,
    before,
    proposed,
    decision: "apply",
    evidence: "verified in test",
  };
}

function readComicField(bytes: Buffer, name: string): string | undefined {
  const file = openMetadata(bytes, "cbz", { preserveContent: true });
  const node = children(file.metadata).find(
    (n) => !n.namespaceURI && n.localName === name,
  );
  return node?.textContent ?? undefined;
}

describe("applyBibliographyCbz", () => {
  it("applies replace, remove, date, and split findings while preserving untouched fields", () => {
    const cbz = makeCbz(`<?xml version="1.0" encoding="utf-8"?>
<ComicInfo>
  <Title>【预售】星际漫画</Title>
  <Publisher>www.pirate.invalid</Publisher>
  <Writer>Alice / Bob</Writer>
  <Penciller>Existing Artist</Penciller>
  <Year>2020</Year>
  <Month>1</Month>
  <Day>2</Day>
  <Series>Untouched Series</Series>
</ComicInfo>`);

    const findings: Finding[] = [
      makeFinding("title/0", "title.strip-prefix", "【预售】星际漫画", {
        action: "replace",
        value: "星际漫画",
      }),
      makeFinding(
        "publisher/0",
        "publisher.remove-site",
        "www.pirate.invalid",
        {
          action: "remove",
        },
      ),
      makeFinding("date/0", "date.normalize", "2020-01-02", {
        action: "replace",
        value: "2024-07-15",
      }),
      makeFinding("creator/0", "contributors.split", "Alice / Bob", {
        action: "split",
        contributors: [
          { name: "Alice", role: "aut" },
          { name: "Bob", role: "art" },
          { name: "Existing Artist", role: "art" },
        ],
      }),
    ];

    const res = applyBibliographyCbz(cbz, makePlan(), findings);
    expect(res.report.changed).toBe(true);
    expect(res.report.changes).toHaveLength(4);
    expect(readComicField(res.bytes, "Title")).toBe("星际漫画");
    expect(readComicField(res.bytes, "Publisher")).toBeUndefined();
    expect(readComicField(res.bytes, "Writer")).toBe("Alice");
    expect(readComicField(res.bytes, "Penciller")).toBe("Existing Artist, Bob");
    expect(readComicField(res.bytes, "Year")).toBe("2024");
    expect(readComicField(res.bytes, "Month")).toBe("7");
    expect(readComicField(res.bytes, "Day")).toBe("15");
    expect(readComicField(res.bytes, "Series")).toBe("Untouched Series");
  });

  it("removes comic date nodes when a date finding proposes removal", () => {
    const cbz = makeCbz(
      `<ComicInfo><Title>A</Title><Year>1900</Year><Month>1</Month></ComicInfo>`,
    );
    const finding = makeFinding(
      "date/0",
      "date.remove-placeholder",
      "1900-01",
      { action: "remove" },
    );
    const res = applyBibliographyCbz(cbz, makePlan(), [finding]);
    expect(res.report.changed).toBe(true);
    expect(readComicField(res.bytes, "Year")).toBeUndefined();
    expect(readComicField(res.bytes, "Month")).toBeUndefined();
  });

  it("rejects split contributors whose role has no ComicInfo 2.0 element", () => {
    const cbz = makeCbz(
      `<ComicInfo><Title>A</Title><Writer>Alice</Writer></ComicInfo>`,
    );
    const badFinding = makeFinding("creator/0", "contributors.split", "Alice", {
      action: "split",
      contributors: [{ name: "Alice", role: "trl" }],
    });
    expect(() => applyBibliographyCbz(cbz, makePlan(), [badFinding])).toThrow(
      /COMICINFO_ROLE_UNSUPPORTED|no element for contributor role/u,
    );
  });

  it("applies scalar, date, and contributor assignments and handles no-op plans", () => {
    const cbz = makeCbz(`<ComicInfo>
  <Title>Old Title</Title>
  <Writer>Old Writer</Writer>
  <Year>2019</Year>
  <Notes>Keep me</Notes>
</ComicInfo>`);

    const noop = applyBibliographyCbz(cbz, makePlan(), []);
    expect(noop.report.changed).toBe(false);
    expect(noop.bytes.equals(cbz)).toBe(true);
    expect(noop.preserved).toHaveLength(2);

    const plan = makePlan([
      { field: "title", value: "New Title", evidence: "catalog" },
      { field: "description", value: "Fresh summary", evidence: "catalog" },
      { field: "publisher", value: "Good Press", evidence: "catalog" },
      { field: "imprint", value: "Line A", evidence: "catalog" },
      { field: "language", value: "zh-Hans", evidence: "catalog" },
      { field: "date", value: "2025-03-09", evidence: "catalog" },
      {
        field: "contributors",
        contributors: [
          { name: "Writer A", role: "aut" },
          { name: "Writer A", role: "aut" },
          { name: "Artist B", role: "art" },
          { name: "Editor C", role: "edt" },
        ],
        evidence: "catalog",
      },
    ]);
    const updated = applyBibliographyCbz(cbz, plan, []);
    expect(updated.report.changed).toBe(true);
    expect(readComicField(updated.bytes, "Title")).toBe("New Title");
    expect(readComicField(updated.bytes, "Summary")).toBe("Fresh summary");
    expect(readComicField(updated.bytes, "Publisher")).toBe("Good Press");
    expect(readComicField(updated.bytes, "Imprint")).toBe("Line A");
    expect(readComicField(updated.bytes, "LanguageISO")).toBe("zh-Hans");
    expect(readComicField(updated.bytes, "Year")).toBe("2025");
    expect(readComicField(updated.bytes, "Month")).toBe("3");
    expect(readComicField(updated.bytes, "Day")).toBe("9");
    expect(readComicField(updated.bytes, "Writer")).toBe("Writer A");
    expect(readComicField(updated.bytes, "Penciller")).toBe("Artist B");
    expect(readComicField(updated.bytes, "Editor")).toBe("Editor C");
    expect(readComicField(updated.bytes, "Notes")).toBe("Keep me");

    const removeSummaryPlan = makePlan([
      {
        field: "description",
        action: "remove",
        evidence: "No upstream synopsis; leave empty",
      },
    ]);
    const cleared = applyBibliographyCbz(updated.bytes, removeSummaryPlan, []);
    expect(cleared.report.changed).toBe(true);
    expect(readComicField(cleared.bytes, "Summary")).toBeUndefined();
    expect(readComicField(cleared.bytes, "Title")).toBe("New Title");
  });
});
