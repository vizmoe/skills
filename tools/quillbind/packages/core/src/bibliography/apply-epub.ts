import type { Element } from "@xmldom/xmldom";
import { fail } from "../errors.js";
import { readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { stable } from "../json.js";
import {
  children,
  deliverMetadata,
  metadataFormat,
  openMetadata,
  setModified,
  writeMetadata,
  type MetadataFile,
  type MetadataFormat,
} from "../metadata-file.js";
import { attr, elements, NS, removeNode, serialize } from "../xml.js";
import { applyBibliographyCbz } from "./apply-cbz.js";
import { auditBibliography } from "./audit.js";
import {
  normalizeDate,
  normalizeIsbn,
  normalizeLanguage,
} from "./normalize-fields.js";
import {
  buildBibliographyReport,
  comicRoleTarget,
  isCanonicalTitleSort,
  isbnOf,
  locate,
  planSchema,
  primaryId,
  refinementsOf,
  type BibliographyChange,
  type BibliographyPlan,
  type Field,
  type Finding,
  type Located,
  type Person,
} from "./shared.js";

function fieldOf(assignment: BibliographyPlan["assignments"][number]): Field[] {
  if (assignment.field === "contributors") return ["creator", "contributor"];
  if (assignment.field === "isbn") return ["identifier"];
  return [assignment.field];
}

const selfAuthoredSynopsisEvidence =
  /(?:curated\b|summariz(?:ed|ing)\b|distill(?:ed|ing)\b|rewrit(?:ten|e|ing)\b|paraphras(?:ed|ing)\b|synthesiz(?:ed|ing)\b|compos(?:ed|ing)\b|self[- ]authored\b|written from\b|grounded in\b|derived from opf\b|refined\b.*\bfrom opf\b|自行撰写|自行編寫|自行编写|自写|自寫|改写|改寫|改编|改編|浓缩|濃縮|提炼|提煉|概括|据本卷.*撰写|據本卷.*撰寫|依据.*撰写|依據.*撰寫)/iu;

function validateDescriptionAssignment(
  assignment: Extract<
    BibliographyPlan["assignments"][number],
    { field: "description" }
  >,
) {
  const isRemove = assignment.action === "remove";
  const hasValue = assignment.value !== undefined;
  if (isRemove === hasValue)
    fail(
      "BIBLIOGRAPHY_VALUE",
      'Description assignments require either value or action: "remove"',
    );
  if (!isRemove && selfAuthoredSynopsisEvidence.test(assignment.evidence))
    fail(
      "BIBLIOGRAPHY_SYNOPSIS_SELF_AUTHORED",
      "Description assignments must come verbatim from embedded OPF or verified upstream sources (or a faithful translation of a verified original-edition synopsis), never self-authored or rewritten",
    );
}

function validateAssignment(
  assignment: BibliographyPlan["assignments"][number],
  format: MetadataFormat,
) {
  if (assignment.field === "description") {
    validateDescriptionAssignment(assignment);
    return;
  }
  if (format === "cbz" && assignment.field === "isbn")
    fail(
      "COMICINFO_ISBN_UNSUPPORTED",
      "ComicInfo 2.0 has no ISBN field; leave CBZ without a fabricated ISBN element",
    );
  if (format === "epub" && assignment.field === "imprint")
    fail(
      "EPUB_IMPRINT_UNSUPPORTED",
      "EPUB bibliography plans assign publisher via dc:publisher; Imprint is ComicInfo-specific",
    );
  if (format === "cbz" && assignment.field === "contributors") {
    const unsupported = assignment.contributors.find(
      (person) => !comicRoleTarget[person.role],
    );
    if (unsupported)
      fail(
        "COMICINFO_ROLE_UNSUPPORTED",
        `ComicInfo 2.0 has no element for contributor role ${unsupported.role}; never flatten unsupported roles into Writer`,
      );
  }
  if (
    assignment.field === "date" &&
    normalizeDate(assignment.value) !== assignment.value
  )
    fail(
      "BIBLIOGRAPHY_VALUE",
      "Assigned dates use YYYY, YYYY-MM or YYYY-MM-DD",
    );
  if (
    assignment.field === "language" &&
    normalizeLanguage(assignment.value) !== assignment.value
  )
    fail("BIBLIOGRAPHY_VALUE", "Assigned languages use canonical BCP 47 tags");
  if (assignment.field === "isbn" && !normalizeIsbn(assignment.value))
    fail(
      "BIBLIOGRAPHY_VALUE",
      "Assigned ISBN fails syntax or checksum validation",
    );
}

function validatePlanDecisions(plan: BibliographyPlan) {
  if (!plan.reviewed)
    fail("BIBLIOGRAPHY_REVIEW", "Review every finding and set reviewed: true");
  for (const finding of plan.findings) {
    if (!finding.decision || !finding.evidence)
      fail(
        "BIBLIOGRAPHY_DECISION",
        `Decide ${finding.key} with apply or retain and explain the evidence`,
      );
    if (finding.decision === "apply" && !finding.proposed)
      fail(
        "BIBLIOGRAPHY_DECISION",
        `${finding.key} has no automatic correction; use an evidenced assignment instead`,
      );
  }
}

function validatePlanAssignmentsAndConflicts(plan: BibliographyPlan) {
  const assigned = new Set<Field>();
  const names = new Set<string>();
  for (const assignment of plan.assignments) {
    validateAssignment(assignment, plan.format);
    if (names.has(assignment.field))
      fail(
        "BIBLIOGRAPHY_CONFLICT",
        `Field ${assignment.field} is assigned more than once`,
      );
    names.add(assignment.field);
    for (const field of fieldOf(assignment)) assigned.add(field);
  }
  const applied = plan.findings.filter((item) => item.decision === "apply");
  for (const finding of applied) {
    const field = plan.inventory.find(
      (node) => node.key === finding.target,
    )!.field;
    if (assigned.has(field))
      fail(
        "BIBLIOGRAPHY_CONFLICT",
        `${finding.key} and an assignment both change ${field}`,
      );
  }
  return applied;
}

function validateBibliographyPlan(bytes: Buffer, value: unknown) {
  const parsed = planSchema.safeParse(value);
  if (!parsed.success)
    fail("BIBLIOGRAPHY_PLAN", "Invalid bibliography plan", parsed.error.issues);
  const plan = parsed.data;
  if (sha256(bytes) !== plan.sourceSha256)
    fail("METADATA_STALE", "Source hash differs from the bibliography plan");
  const actual = auditBibliography(bytes, {
    modified: plan.modified,
    format: plan.format,
  });
  const frozen = (findings: Finding[]) =>
    findings.map(({ key, target, rule, message, before, proposed }) => ({
      key,
      target,
      rule,
      message,
      before,
      proposed,
    }));
  if (
    actual.metadataSha256 !== plan.metadataSha256 ||
    stable(actual.inventory) !== stable(plan.inventory) ||
    stable(frozen(actual.findings)) !== stable(frozen(plan.findings))
  )
    fail(
      "BIBLIOGRAPHY_INVENTORY",
      "Do not edit the original inventory or findings; record decisions and assignments only",
    );
  validatePlanDecisions(plan);
  const applied = validatePlanAssignmentsAndConflicts(plan);
  return { plan, applied };
}

function createEpubIdReserver(file: MetadataFile) {
  const ids = new Set(
    elements(file.document)
      .map((node) => attr(node, "id"))
      .filter(Boolean),
  );
  return (base: string) => {
    let id = base;
    let n = 1;
    while (ids.has(id)) {
      id = `${base}-${n}`;
      n += 1;
    }
    ids.add(id);
    return id;
  };
}

function removeEpubMetadataNode(
  file: MetadataFile,
  node: Element,
  primary: string,
) {
  const id = attr(node, "id");
  if (id && id === primary)
    fail(
      "BIBLIOGRAPHY_PRIMARY",
      "The package unique-identifier is never removed",
    );
  const refinements = refinementsOf(file, node);
  if (
    id &&
    elements(file.document).some(
      (item) =>
        item !== node &&
        !refinements.includes(item) &&
        [attr(item, "refines"), attr(item, "idref")].includes(`#${id}`),
    )
  )
    fail("BIBLIOGRAPHY_REFERENCE", `Metadata ${id} is referenced elsewhere`);
  for (const item of refinements) removeNode(item);
  removeNode(node);
}

type EpubVersion = "2.0" | "3.0" | undefined;

function createEpubPerson(
  file: MetadataFile,
  entry: Person,
  before: Element,
  version: EpubVersion,
  reserveId: (base: string) => string,
) {
  const element = file.document.createElementNS(
    NS.dc,
    entry.role === "aut" ? "dc:creator" : "dc:contributor",
  );
  element.textContent = entry.name;
  file.metadata.insertBefore(element, before);
  if (version === "2.0") {
    element.setAttributeNS(NS.opf, "opf:role", entry.role);
    return;
  }
  const id = reserveId(entry.role === "aut" ? "creator" : "contributor");
  element.setAttribute("id", id);
  const meta = file.document.createElementNS(NS.opf, "meta");
  meta.setAttribute("refines", `#${id}`);
  meta.setAttribute("property", "role");
  meta.setAttribute("scheme", "marc:relators");
  meta.textContent = entry.role;
  file.metadata.insertBefore(meta, before);
}

function dropStaleTitleSortMetadata(
  file: MetadataFile,
  titleNode: Element,
  newTitle: string,
  retainedTargets: ReadonlySet<string>,
  primary: string,
  changes: BibliographyChange[],
) {
  for (const ref of refinementsOf(file, titleNode)) {
    if (
      attr(ref, "property") === "file-as" &&
      !isCanonicalTitleSort(ref.textContent ?? "", newTitle)
    ) {
      const before = ref.textContent ?? "";
      removeNode(ref);
      changes.push({
        target: "title/file-as",
        rule: "title-sort-stale",
        before,
        after: { action: "remove" },
      });
    }
  }
  for (const entry of locate(file)) {
    if (entry.field !== "title_sort" || retainedTargets.has(entry.key))
      continue;
    const before = attr(entry.node, "content");
    if (isCanonicalTitleSort(before, newTitle)) continue;
    removeEpubMetadataNode(file, entry.node, primary);
    changes.push({
      target: entry.key,
      rule: "title-sort-stale",
      before,
      after: { action: "remove" },
    });
  }
}

function applySingleEpubFinding(
  file: MetadataFile,
  finding: Finding,
  entry: Located,
  primary: string,
  version: EpubVersion,
  reserveId: (base: string) => string,
  retainedTargets: ReadonlySet<string>,
  changes: BibliographyChange[],
) {
  const { node, field } = entry;
  const proposal = finding.proposed!;
  if (proposal.action === "replace") {
    if (field === "identifier" && attr(node, "id") === primary)
      fail(
        "BIBLIOGRAPHY_PRIMARY",
        "The package unique-identifier is never edited",
      );
    node.textContent = proposal.value;
    if (field === "title")
      dropStaleTitleSortMetadata(
        file,
        node,
        proposal.value,
        retainedTargets,
        primary,
        changes,
      );
    return;
  }
  if (proposal.action === "remove") {
    removeEpubMetadataNode(file, node, primary);
    return;
  }
  for (const personEntry of proposal.contributors)
    createEpubPerson(file, personEntry, node, version, reserveId);
  removeEpubMetadataNode(file, node, primary);
}

function applyEpubFindings(
  file: MetadataFile,
  applied: Finding[],
  located: Map<string, Located>,
  primary: string,
  version: EpubVersion,
  reserveId: (base: string) => string,
  retainedTargets: ReadonlySet<string>,
  changes: BibliographyChange[],
) {
  for (const finding of applied) {
    const proposal = finding.proposed!;
    changes.push({
      target: finding.target,
      rule: finding.rule,
      before: finding.before,
      after: proposal.action === "replace" ? proposal.value : proposal,
    });
    applySingleEpubFinding(
      file,
      finding,
      located.get(finding.target)!,
      primary,
      version,
      reserveId,
      retainedTargets,
      changes,
    );
  }
}

function applyEpubIsbnAssignment(
  file: MetadataFile,
  current: Located[],
  value: string,
  primary: string,
  version: EpubVersion,
  reserveId: (base: string) => string,
  changes: BibliographyChange[],
) {
  const isbn = normalizeIsbn(value)!;
  const existing = current
    .filter((item) => item.field === "identifier")
    .map((item) => ({ ...item, isbn: isbnOf(file, item.node) }))
    .filter((item) => item.isbn);
  if (existing.some((item) => item.isbn === isbn)) return;
  const editable = existing.filter((item) => attr(item.node, "id") !== primary);
  if (editable.length > 1)
    fail(
      "METADATA_AMBIGUOUS",
      "Several ISBN identifiers require an explicit finding",
    );
  if (!editable.length && existing.length)
    fail(
      "BIBLIOGRAPHY_PRIMARY",
      "The only ISBN is the package unique-identifier; report the constraint instead",
    );
  if (editable.length) {
    const node = editable[0].node;
    const before = node.textContent ?? "";
    node.textContent =
      (/^urn:isbn:/i.test(before.trim()) ? "urn:isbn:" : "") + isbn;
    changes.push({ target: "isbn", rule: "assignment", before, after: isbn });
    return;
  }
  const node = file.document.createElementNS(NS.dc, "dc:identifier");
  const id = reserveId("isbn");
  node.setAttribute("id", id);
  node.textContent = isbn;
  file.metadata.appendChild(node);
  if (version === "2.0") {
    node.setAttributeNS(NS.opf, "opf:scheme", "ISBN");
  } else {
    const meta = file.document.createElementNS(NS.opf, "meta");
    meta.setAttribute("refines", `#${id}`);
    meta.setAttribute("property", "identifier-type");
    meta.setAttribute("scheme", "onix:codelist5");
    meta.textContent = "15";
    file.metadata.appendChild(meta);
  }
  changes.push({ target: "isbn", rule: "assignment", before: "", after: isbn });
}

function applyEpubAssignment(
  file: MetadataFile,
  assignment: BibliographyPlan["assignments"][number],
  primary: string,
  version: EpubVersion,
  reserveId: (base: string) => string,
  retainedTargets: ReadonlySet<string>,
  changes: BibliographyChange[],
) {
  const current = locate(file);
  if (assignment.field === "contributors") {
    const people = current.filter((item) =>
      ["creator", "contributor"].includes(item.field),
    );
    const anchor =
      people[0]?.node ??
      file.metadata.appendChild(file.document.createTextNode(""));
    for (const entry of assignment.contributors)
      createEpubPerson(file, entry, anchor as Element, version, reserveId);
    if (!people.length) removeNode(anchor);
    for (const item of people) removeEpubMetadataNode(file, item.node, primary);
    changes.push({
      target: "contributors",
      rule: "assignment",
      before: people.map((item) => item.node.textContent ?? "").join(" / "),
      after: assignment.contributors,
    });
    return;
  }
  if (assignment.field === "isbn") {
    applyEpubIsbnAssignment(
      file,
      current,
      assignment.value,
      primary,
      version,
      reserveId,
      changes,
    );
    return;
  }
  if (assignment.field === "description" && assignment.action === "remove") {
    const nodes = current.filter((item) => item.field === "description");
    if (!nodes.length) return;
    const before = nodes.map((item) => item.node.textContent ?? "").join("\n");
    for (const item of nodes) removeEpubMetadataNode(file, item.node, primary);
    changes.push({
      target: "description",
      rule: "assignment",
      before,
      after: { action: "remove" },
    });
    return;
  }
  const nodes = current.filter((item) => item.field === assignment.field);
  if (nodes.length > 1)
    fail(
      "METADATA_AMBIGUOUS",
      `Several dc:${assignment.field} elements require explicit findings`,
    );
  const node =
    nodes[0]?.node ??
    file.metadata.appendChild(
      file.document.createElementNS(NS.dc, `dc:${assignment.field}`),
    );
  const value = assignment.value!;
  const before = node.textContent ?? "";
  node.textContent = value;
  changes.push({
    target: assignment.field,
    rule: "assignment",
    before,
    after: value,
  });
  if (assignment.field === "title" && value !== before) {
    dropStaleTitleSortMetadata(
      file,
      node,
      value,
      retainedTargets,
      primary,
      changes,
    );
  }
}

function outsideMetadata(file: MetadataFile) {
  const copy = file.document.cloneNode(true) as typeof file.document;
  for (const node of elements(copy, "metadata", NS.opf)) removeNode(node);
  return serialize(copy);
}

function protectedEpubRecords(
  file: MetadataFile,
  targets: Set<string>,
  assignedFields: Set<Field>,
  retainedTargets: ReadonlySet<string>,
  isSource: boolean,
) {
  const skip = new Set<Element>();
  const titleUpdated =
    assignedFields.has("title") ||
    [...targets].some((key) => key.startsWith("title/"));
  if (isSource) {
    for (const { key, field, node } of locate(file)) {
      const staleSortDroppable =
        field === "title_sort" && titleUpdated && !retainedTargets.has(key);
      if (
        !targets.has(key) &&
        !assignedFields.has(field) &&
        !staleSortDroppable
      )
        continue;
      skip.add(node);
      for (const item of refinementsOf(file, node)) skip.add(item);
    }
  }
  return children(file.metadata)
    .filter((node) => !skip.has(node))
    .filter(
      (node) =>
        !(
          node.namespaceURI === NS.opf &&
          node.localName === "meta" &&
          attr(node, "property") === "dcterms:modified"
        ),
    )
    .map(serialize);
}

/** Readback: identity, structure and every unselected metadata record must survive. */
function verify(before: Buffer, after: Buffer, plan: BibliographyPlan) {
  const source = openMetadata(before, "epub", { preserveContent: true });
  const result = openMetadata(after, "epub", { preserveContent: true });
  if (
    outsideMetadata(source) !== outsideMetadata(result) ||
    result.version !== source.version
  )
    fail("METADATA_INTEGRITY", "Package structure outside metadata changed");
  const primary = primaryId(source);
  const identity = (file: MetadataFile) =>
    elements(file.metadata, "identifier", NS.dc)
      .filter((node) => attr(node, "id") === primary)
      .map(serialize);
  if (stable(identity(source)) !== stable(identity(result)))
    fail("METADATA_INTEGRITY", "The package unique-identifier changed");
  const targets = new Set(
    plan.findings
      .filter((item) => item.decision === "apply")
      .map((item) => item.target),
  );
  const retainedTargets = new Set(
    plan.findings
      .filter((item) => item.decision === "retain")
      .map((item) => item.target),
  );
  const assignedFields = new Set(plan.assignments.flatMap(fieldOf));
  const kept = protectedEpubRecords(
    source,
    targets,
    assignedFields,
    retainedTargets,
    true,
  );
  const remaining = new Set(
    protectedEpubRecords(
      result,
      targets,
      assignedFields,
      retainedTargets,
      false,
    ),
  );
  const missing = kept.filter((record) => !remaining.has(record));
  if (missing.length)
    fail(
      "METADATA_INTEGRITY",
      "Unselected metadata changed",
      missing.slice(0, 5),
    );
}

export function applyBibliography(bytes: Buffer, value: unknown) {
  const { plan, applied } = validateBibliographyPlan(bytes, value);
  if (plan.format === "cbz") return applyBibliographyCbz(bytes, plan, applied);

  const file = openMetadata(bytes, "epub", { preserveContent: true });
  const original = serialize(file.document);
  const located = new Map(locate(file).map((item) => [item.key, item]));
  const primary = primaryId(file);
  const reserveId = createEpubIdReserver(file);
  const retainedTargets = new Set(
    plan.findings
      .filter((item) => item.decision === "retain")
      .map((item) => item.target),
  );
  const changes: BibliographyChange[] = [];

  applyEpubFindings(
    file,
    applied,
    located,
    primary,
    plan.version,
    reserveId,
    retainedTargets,
    changes,
  );
  for (const assignment of plan.assignments)
    applyEpubAssignment(
      file,
      assignment,
      primary,
      plan.version,
      reserveId,
      retainedTargets,
      changes,
    );

  const changed = serialize(file.document) !== original;
  if (changed) setModified(file, plan.modified);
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
  verify(bytes, output.bytes, plan);
  return {
    ...output,
    report: buildBibliographyReport(plan, changed, changes, output.preserved),
  };
}

export async function cleanBibliography(
  file: string,
  options: { plan: unknown; output: string; signal?: AbortSignal },
) {
  const format = metadataFormat(file);
  if (
    options.plan &&
    typeof options.plan === "object" &&
    "format" in options.plan &&
    (options.plan as { format?: unknown }).format !== format
  )
    fail("METADATA_FORMAT", "Plan format must match the source file format");
  const bytes = await readSourceFile(file);
  const result = applyBibliography(bytes, options.plan);
  return deliverMetadata(file, {
    output: options.output,
    signal: options.signal,
    ...result,
    format,
    preserveContent: true,
    sourceSha256: sha256(bytes),
  });
}
