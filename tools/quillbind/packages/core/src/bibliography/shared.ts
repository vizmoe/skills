import { z } from "zod";
import type { Element } from "@xmldom/xmldom";
import { children, type MetadataFile } from "../metadata-file.js";
import { attr, NS } from "../xml.js";
import { normalizeDate, normalizeIsbn } from "./normalize-fields.js";

export const fields = [
  "title",
  "title_sort",
  "creator",
  "contributor",
  "publisher",
  "imprint",
  "date",
  "description",
  "language",
  "identifier",
] as const;
export type Field = (typeof fields)[number];

export const roles = ["aut", "trl", "ill", "edt", "ant", "art", "pht"] as const;
export type Role = (typeof roles)[number];

const person = z.strictObject({
  name: z.string().trim().min(1),
  role: z.enum(roles),
});
const nodeSchema = z.strictObject({
  key: z.string(),
  field: z.enum(fields),
  value: z.string(),
  role: z.string().nullable(),
  isbn: z.string().nullable(),
  primary: z.boolean(),
  record: z.string(),
});
const proposalSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("replace"), value: z.string().min(1) }),
  z.strictObject({ action: z.literal("remove") }),
  z.strictObject({
    action: z.literal("split"),
    contributors: z.array(person).min(1),
  }),
]);
const findingSchema = z.strictObject({
  key: z.string(),
  target: z.string(),
  rule: z.string(),
  message: z.string(),
  before: z.string(),
  proposed: proposalSchema.nullable(),
  decision: z.enum(["apply", "retain"]).nullable(),
  evidence: z.string().trim().min(1).nullable(),
});
const assignmentSchema = z.discriminatedUnion("field", [
  z.strictObject({
    field: z.enum([
      "title",
      "publisher",
      "imprint",
      "date",
      "language",
      "isbn",
    ]),
    value: z.string().trim().min(1),
    evidence: z.string().trim().min(1),
    source: z.string().trim().min(1).optional(),
  }),
  z.strictObject({
    field: z.literal("description"),
    action: z.literal("remove").optional(),
    value: z.string().trim().min(1).optional(),
    evidence: z.string().trim().min(1),
    source: z.string().trim().min(1).optional(),
  }),
  z.strictObject({
    field: z.literal("contributors"),
    contributors: z.array(person).min(1),
    evidence: z.string().trim().min(1),
    source: z.string().trim().min(1).optional(),
  }),
]);
export const planSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    operation: z.literal("bibliography"),
    format: z.enum(["epub", "cbz"]),
    version: z.enum(["2.0", "3.0"]).optional(),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    metadataSha256: z.string().regex(/^[a-f0-9]{64}$/),
    modified: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
      .refine(
        (value) =>
          !Number.isNaN(Date.parse(value)) &&
          new Date(value).toISOString().replace(".000Z", "Z") === value,
      ),
    inventory: z.array(nodeSchema),
    findings: z.array(findingSchema),
    assignments: z.array(assignmentSchema),
    reviewed: z.boolean(),
  })
  .refine(
    (data) => (data.format === "epub") === (data.version !== undefined),
    "EPUB plans require version; CBZ plans omit version",
  );

export type BibliographyPlan = z.infer<typeof planSchema>;
export type Finding = z.infer<typeof findingSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type Person = z.infer<typeof person>;

export type BibliographyChange = {
  target: string;
  rule: string;
  before: string;
  after: unknown;
};

export const comicCreditElements: Record<
  string,
  { field: "creator" | "contributor"; role: Role; acceptedRoles: Role[] }
> = {
  Writer: { field: "creator", role: "aut", acceptedRoles: ["aut", "ant"] },
  Penciller: { field: "contributor", role: "art", acceptedRoles: ["art"] },
  Inker: { field: "contributor", role: "art", acceptedRoles: ["art"] },
  Colorist: { field: "contributor", role: "art", acceptedRoles: ["art"] },
  Letterer: { field: "contributor", role: "art", acceptedRoles: ["art"] },
  CoverArtist: { field: "contributor", role: "ill", acceptedRoles: ["ill"] },
  Editor: { field: "contributor", role: "edt", acceptedRoles: ["edt"] },
};

export const comicScalarElements: Record<string, Field> = {
  Title: "title",
  Summary: "description",
  Publisher: "publisher",
  Imprint: "imprint",
  LanguageISO: "language",
};

export const comicRoleTarget: Partial<Record<Role, string>> = {
  aut: "Writer",
  ant: "Writer",
  art: "Penciller",
  ill: "CoverArtist",
  edt: "Editor",
};

export const refinementsOf = (file: MetadataFile, node: Element) => {
  const id = attr(node, "id");
  return id
    ? children(file.metadata).filter(
        (item) =>
          item.namespaceURI === NS.opf &&
          item.localName === "meta" &&
          attr(item, "refines") === `#${id}`,
      )
    : [];
};

export function roleOf(file: MetadataFile, node: Element) {
  const epub2 = node.getAttributeNS(NS.opf, "role") || attr(node, "opf:role");
  if (epub2) return epub2;
  const meta = refinementsOf(file, node).find(
    (item) => attr(item, "property") === "role",
  );
  return meta?.textContent?.trim() || null;
}

export function isbnOf(file: MetadataFile, node: Element) {
  const value = (node.textContent ?? "").trim();
  const scheme = (
    node.getAttributeNS(NS.opf, "scheme") || attr(node, "opf:scheme")
  ).toLowerCase();
  const type = refinementsOf(file, node).find(
    (item) =>
      attr(item, "property") === "identifier-type" &&
      attr(item, "scheme") === "onix:codelist5",
  )?.textContent;
  const declared =
    /^urn:isbn:/i.test(value) ||
    scheme === "isbn" ||
    ["15", "02"].includes(type ?? "");
  const normalized = normalizeIsbn(value);
  if (declared) return normalized ?? "invalid";
  return normalized && (type === "03" || !type) && !scheme ? normalized : null;
}

export interface Located {
  key: string;
  field: Field;
  node: Element;
  nodes?: Element[];
  comicName?: string;
}

function nextFieldKey(counts: Map<Field, number>, field: Field): string {
  const index = counts.get(field) ?? 0;
  counts.set(field, index + 1);
  return `${field}/${index}`;
}

function locateEpub(file: MetadataFile): Located[] {
  const counts = new Map<Field, number>();
  const found: Located[] = [];
  for (const node of children(file.metadata)) {
    if (
      node.namespaceURI === NS.opf &&
      node.localName === "meta" &&
      attr(node, "name") === "calibre:title_sort"
    ) {
      found.push({
        key: nextFieldKey(counts, "title_sort"),
        field: "title_sort",
        node,
      });
      continue;
    }
    if (node.namespaceURI !== NS.dc) continue;
    const field = node.localName as Field;
    if (
      !fields.includes(field) ||
      field === "imprint" ||
      field === "title_sort"
    )
      continue;
    found.push({ key: nextFieldKey(counts, field), field, node });
  }
  return found;
}

/** True when a sort value matches the title verbatim or via standard English leading-article inversion. */
export function isCanonicalTitleSort(
  sortValue: string,
  titleValue: string,
): boolean {
  const sort = sortValue.trim();
  const title = titleValue.trim();
  if (!sort || !title) return false;
  if (sort === title) return true;
  const article = /^(A|An|The)\s+(.+)$/i.exec(title);
  return Boolean(article && sort === `${article[2]}, ${article[1]}`);
}

function locateCbz(file: MetadataFile): Located[] {
  const counts = new Map<Field, number>();
  const found: Located[] = [];
  const metaChildren = children(file.metadata).filter((n) => !n.namespaceURI);
  const dateParts = ["Year", "Month", "Day"]
    .map((name) => metaChildren.find((n) => n.localName === name))
    .filter((n): n is Element => Boolean(n));
  let dateInserted = false;

  for (const node of metaChildren) {
    const local = node.localName ?? "";
    if (local === "Year" || local === "Month" || local === "Day") {
      if (!dateInserted && dateParts.length) {
        dateInserted = true;
        found.push({
          key: "date/0",
          field: "date",
          node: dateParts[0],
          nodes: dateParts,
          comicName: "Date",
        });
      }
      continue;
    }
    const field =
      comicCreditElements[local]?.field ?? comicScalarElements[local];
    if (field)
      found.push({
        key: nextFieldKey(counts, field),
        field,
        node,
        comicName: local,
      });
  }
  return found;
}

export function locate(file: MetadataFile): Located[] {
  return file.format === "epub" ? locateEpub(file) : locateCbz(file);
}

export const primaryId = (file: MetadataFile) =>
  file.format === "epub"
    ? attr(file.document.documentElement!, "unique-identifier")
    : "";

function parseComicIntPart(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return Number.NaN;
  return Number(trimmed);
}

function formatComicDateCandidate(
  y: number,
  m: number | undefined,
  d: number | undefined,
): string {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (d !== undefined && d > 0) return `${y}-${pad2(m!)}-${pad2(d)}`;
  if (m !== undefined && m > 0) return `${y}-${pad2(m)}`;
  return `${y}`;
}

function isCanonicalComicDateXml(
  byName: Map<string, string>,
  y: number,
  m: number | undefined,
  d: number | undefined,
): boolean {
  const monthOk =
    !byName.has("Month") ||
    (m !== undefined && m > 0 && byName.get("Month") === String(m));
  const dayOk =
    !byName.has("Day") ||
    (d !== undefined && d > 0 && byName.get("Day") === String(d));
  return byName.get("Year") === String(y) && monthOk && dayOk;
}

function isUndefinedComicDate(
  y: number | undefined,
  m: number | undefined,
  d: number | undefined,
): boolean {
  const present = [y, m, d].filter((v): v is number => v !== undefined);
  if (present.every((v) => v <= 0)) return true;
  return (
    y === 101 && (m === undefined || m === 1) && (d === undefined || d === 1)
  );
}

function hasInvalidComicDateParts(
  y: number | undefined,
  m: number | undefined,
  d: number | undefined,
): boolean {
  if (y === undefined || y < 1000 || y > 9999) return true;
  return d !== undefined && d > 0 && (m === undefined || m <= 0);
}

export function inspectComicDate(parts: Element[]): {
  value: string;
  state: "clean" | "undefined" | "format" | "unrecognized";
  normalized?: string;
} {
  const byName = new Map(
    parts.map((n) => [n.localName ?? "", n.textContent ?? ""]),
  );
  const rawDisplay = ["Year", "Month", "Day"]
    .filter((k) => byName.has(k))
    .map((k) => `${k}=${byName.get(k)}`)
    .join(", ");
  const y = parseComicIntPart(byName.get("Year"));
  const m = parseComicIntPart(byName.get("Month"));
  const d = parseComicIntPart(byName.get("Day"));

  if ([y, m, d].some((v) => v !== undefined && Number.isNaN(v)))
    return { value: rawDisplay, state: "unrecognized" };
  if (isUndefinedComicDate(y, m, d))
    return { value: rawDisplay, state: "undefined" };
  if (hasInvalidComicDateParts(y, m, d))
    return { value: rawDisplay, state: "unrecognized" };

  const candidate = formatComicDateCandidate(y!, m, d);
  const normalized = normalizeDate(candidate);
  if (!normalized || normalized !== candidate)
    return { value: rawDisplay, state: "unrecognized" };
  return isCanonicalComicDateXml(byName, y!, m, d)
    ? { value: normalized, state: "clean", normalized }
    : { value: rawDisplay, state: "format", normalized };
}

export function buildBibliographyReport(
  plan: BibliographyPlan,
  changed: boolean,
  changes: BibliographyChange[],
  preserved: { name: string; sha256: string; method: number }[],
) {
  return {
    sourceSha256: plan.sourceSha256,
    metadataSha256: plan.metadataSha256,
    changed,
    changes,
    retained: plan.findings
      .filter((item) => item.decision === "retain")
      .map(({ key, rule, before, evidence }) => ({
        key,
        rule,
        before,
        evidence,
      })),
    assignments: plan.assignments,
    preserved,
  };
}
