import { fail } from "../errors.js";
import { sha256 } from "../hash.js";
import { stable } from "../json.js";
import {
  children,
  openMetadata,
  writeMetadata,
  type MetadataFile,
} from "../metadata-file.js";
import { insertComicElement } from "../tags-file.js";
import { removeNode, serialize } from "../xml.js";
import {
  buildBibliographyReport,
  comicCreditElements,
  comicRoleTarget,
  inspectComicDate,
  locate,
  type BibliographyChange,
  type BibliographyPlan,
  type Finding,
  type Located,
  type Person,
  type Proposal,
} from "./shared.js";

const comicScalarToElement: Record<string, string> = {
  title: "Title",
  description: "Summary",
  publisher: "Publisher",
  imprint: "Imprint",
  language: "LanguageISO",
};

function writeComicDate(file: MetadataFile, isoDate: string | null) {
  for (const node of children(file.metadata)) {
    if (
      !node.namespaceURI &&
      ["Year", "Month", "Day"].includes(node.localName ?? "")
    )
      removeNode(node);
  }
  if (!isoDate) return;
  const [year, month, day] = isoDate.split("-");
  insertComicElement(file, "Year", String(Number(year)));
  if (month !== undefined)
    insertComicElement(file, "Month", String(Number(month)));
  if (day !== undefined) insertComicElement(file, "Day", String(Number(day)));
}

function writeComicScalar(
  file: MetadataFile,
  elementName: string,
  value: string | null,
) {
  const existing = children(file.metadata).find(
    (node) => !node.namespaceURI && node.localName === elementName,
  );
  if (value === null) {
    removeNode(existing);
    return;
  }
  if (existing) existing.textContent = value;
  else insertComicElement(file, elementName, value);
}

function groupComicContributors(contributors: Person[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const c of contributors) {
    const targetEl = comicRoleTarget[c.role]!;
    const list = grouped.get(targetEl) ?? [];
    if (!list.includes(c.name)) list.push(c.name);
    grouped.set(targetEl, list);
  }
  return grouped;
}

function applyCbzScalarOrDateFinding(
  file: MetadataFile,
  entry: Located,
  proposal: Extract<Proposal, { action: "remove" | "replace" }>,
  touchedNames: Set<string>,
) {
  if (entry.field === "date") {
    for (const n of ["Year", "Month", "Day"]) touchedNames.add(n);
    writeComicDate(file, proposal.action === "replace" ? proposal.value : null);
    return;
  }
  touchedNames.add(entry.comicName!);
  if (proposal.action === "remove") {
    if (entry.node.parentNode === file.metadata) removeNode(entry.node);
  } else {
    entry.node.textContent = proposal.value;
  }
}

function applyCbzSplitFindings(
  file: MetadataFile,
  splitFindings: Finding[],
  located: Map<string, Located>,
  touchedNames: Set<string>,
) {
  if (!splitFindings.length) return;
  const splitContributors: Person[] = [];
  for (const finding of splitFindings) {
    const entry = located.get(finding.target)!;
    touchedNames.add(entry.comicName!);
    if (entry.node.parentNode === file.metadata) removeNode(entry.node);
    const proposal = finding.proposed as Extract<Proposal, { action: "split" }>;
    splitContributors.push(...proposal.contributors);
  }
  for (const [targetEl, names] of groupComicContributors(splitContributors)) {
    touchedNames.add(targetEl);
    const existingNode = children(file.metadata).find(
      (n) => !n.namespaceURI && n.localName === targetEl,
    );
    const existingNames = existingNode
      ? (existingNode.textContent ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const merged = [...new Set([...existingNames, ...names])];
    writeComicScalar(file, targetEl, merged.join(", "));
  }
}

function applyCbzFindings(
  file: MetadataFile,
  applied: Finding[],
  located: Map<string, Located>,
  touchedNames: Set<string>,
  changes: BibliographyChange[],
) {
  const splitFindings: Finding[] = [];
  for (const finding of applied) {
    const entry = located.get(finding.target)!;
    const proposal = finding.proposed!;
    if (proposal.action === "split") {
      const unsupported = proposal.contributors.find(
        (c) => !comicRoleTarget[c.role],
      );
      if (unsupported)
        fail(
          "COMICINFO_ROLE_UNSUPPORTED",
          `ComicInfo 2.0 has no element for contributor role ${unsupported.role}`,
        );
      splitFindings.push(finding);
    } else {
      applyCbzScalarOrDateFinding(file, entry, proposal, touchedNames);
    }
  }
  applyCbzSplitFindings(file, splitFindings, located, touchedNames);
  for (const finding of applied) {
    const proposal = finding.proposed!;
    changes.push({
      target: finding.target,
      rule: finding.rule,
      before: finding.before,
      after: proposal.action === "replace" ? proposal.value : proposal,
    });
  }
}

function applyCbzContributorsAssignment(
  file: MetadataFile,
  contributors: Person[],
  touchedNames: Set<string>,
  changes: BibliographyChange[],
) {
  const creditNames = Object.keys(comicCreditElements);
  const beforeNodes = children(file.metadata).filter(
    (n) => !n.namespaceURI && creditNames.includes(n.localName ?? ""),
  );
  const beforeSummary = beforeNodes
    .map((n) => `${n.localName}: ${n.textContent ?? ""}`)
    .join(" / ");
  for (const name of creditNames) touchedNames.add(name);
  for (const n of beforeNodes) removeNode(n);
  for (const [targetEl, names] of groupComicContributors(contributors))
    insertComicElement(file, targetEl, names.join(", "));
  changes.push({
    target: "contributors",
    rule: "assignment",
    before: beforeSummary,
    after: contributors,
  });
}

function applyCbzDateAssignment(
  file: MetadataFile,
  value: string,
  touchedNames: Set<string>,
  changes: BibliographyChange[],
) {
  const beforeParts = children(file.metadata).filter(
    (n) =>
      !n.namespaceURI && ["Year", "Month", "Day"].includes(n.localName ?? ""),
  );
  const before = beforeParts.length ? inspectComicDate(beforeParts).value : "";
  for (const n of ["Year", "Month", "Day"]) touchedNames.add(n);
  writeComicDate(file, value);
  changes.push({ target: "date", rule: "assignment", before, after: value });
}

function applyCbzAssignment(
  file: MetadataFile,
  assignment: BibliographyPlan["assignments"][number],
  touchedNames: Set<string>,
  changes: BibliographyChange[],
) {
  if (assignment.field === "contributors") {
    applyCbzContributorsAssignment(
      file,
      assignment.contributors,
      touchedNames,
      changes,
    );
    return;
  }
  if (assignment.field === "date") {
    applyCbzDateAssignment(file, assignment.value, touchedNames, changes);
    return;
  }
  if (assignment.field === "description" && assignment.action === "remove") {
    touchedNames.add("Summary");
    const existing = children(file.metadata).find(
      (n) => !n.namespaceURI && n.localName === "Summary",
    );
    if (!existing) return;
    const before = existing.textContent ?? "";
    writeComicScalar(file, "Summary", null);
    changes.push({
      target: "description",
      rule: "assignment",
      before,
      after: { action: "remove" },
    });
    return;
  }
  const elementName = comicScalarToElement[assignment.field];
  touchedNames.add(elementName);
  const existing = children(file.metadata).find(
    (n) => !n.namespaceURI && n.localName === elementName,
  );
  const value = assignment.value!;
  const before = existing?.textContent ?? "";
  writeComicScalar(file, elementName, value);
  changes.push({
    target: assignment.field,
    rule: "assignment",
    before,
    after: value,
  });
}

export function applyBibliographyCbz(
  bytes: Buffer,
  plan: BibliographyPlan,
  applied: Finding[],
) {
  const file = openMetadata(bytes, "cbz", { preserveContent: true });
  const original = serialize(file.document);
  const located = new Map(locate(file).map((item) => [item.key, item]));
  const changes: BibliographyChange[] = [];
  const touchedNames = new Set<string>();

  applyCbzFindings(file, applied, located, touchedNames, changes);
  for (const assignment of plan.assignments)
    applyCbzAssignment(file, assignment, touchedNames, changes);

  const changed = serialize(file.document) !== original;
  const output = changed
    ? writeMetadata(bytes, file)
    : {
        bytes,
        preserved: [...file.entries].map(([name, entry]) => ({
          name,
          sha256: sha256(entry.bytes),
          method: entry.method,
        })),
      };

  const source = openMetadata(bytes, "cbz", { preserveContent: true });
  const result = openMetadata(output.bytes, "cbz", { preserveContent: true });
  const protectedCbz = (doc: MetadataFile) =>
    children(doc.metadata)
      .filter((n) => !(!n.namespaceURI && touchedNames.has(n.localName ?? "")))
      .map(serialize);
  if (stable(protectedCbz(source)) !== stable(protectedCbz(result)))
    fail("METADATA_INTEGRITY", "Unselected ComicInfo metadata fields changed");

  return {
    ...output,
    report: buildBibliographyReport(plan, changed, changes, output.preserved),
  };
}
