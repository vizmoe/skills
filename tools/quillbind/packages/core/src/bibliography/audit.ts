import fs from "node:fs/promises";
import type { Element } from "@xmldom/xmldom";
import { readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { stable } from "../json.js";
import {
  metadataFormat,
  openMetadata,
  type MetadataFile,
  type MetadataFormat,
} from "../metadata-file.js";
import { attr, serialize } from "../xml.js";
import { isPlaceholder, parseContributors } from "./normalize-credits.js";
import {
  cleanDescription,
  cleanText,
  cleanTitle,
  isWatermark,
  normalizeDate,
  normalizeLanguage,
  normalizeSubtitleColon,
} from "./normalize-fields.js";
import {
  comicCreditElements,
  comicRoleTarget,
  inspectComicDate,
  isCanonicalTitleSort,
  isbnOf,
  locate,
  primaryId,
  roleOf,
  roles,
  type BibliographyPlan,
  type Field,
  type Finding,
  type Located,
  type Person,
  type Proposal,
  type Role,
} from "./shared.js";

function inventoryRole(
  file: MetadataFile,
  field: Field,
  node: Element,
  comicName: string | undefined,
): string | null {
  if (field !== "creator" && field !== "contributor") return null;
  if (file.format === "cbz")
    return comicCreditElements[comicName ?? ""]?.role ?? null;
  return roleOf(file, node);
}

function inventory(file: MetadataFile) {
  const primary = primaryId(file);
  return locate(file).map(({ key, field, node, nodes, comicName }) => {
    if (file.format === "cbz" && field === "date" && nodes) {
      const dateInfo = inspectComicDate(nodes);
      return {
        key,
        field,
        value: dateInfo.value,
        role: null,
        isbn: null,
        primary: false,
        record: nodes.map(serialize).join(""),
      };
    }
    return {
      key,
      field,
      value:
        field === "title_sort"
          ? attr(node, "content")
          : (node.textContent ?? ""),
      role: inventoryRole(file, field, node, comicName),
      isbn:
        file.format === "epub" && field === "identifier"
          ? isbnOf(file, node)
          : null,
      primary:
        file.format === "epub" &&
        field === "identifier" &&
        !!primary &&
        attr(node, "id") === primary,
      record: serialize(node),
    };
  });
}

type InventoryNode = ReturnType<typeof inventory>[number];
type AddFinding = (
  target: InventoryNode,
  rule: string,
  message: string,
  proposed: Proposal | null,
) => void;

function detectTitleFinding(node: InventoryNode, add: AddFinding) {
  const withoutExt = node.value
    .replace(/\.(?:epub|cbz|zip|txt|mobi|azw3?|pdf|docx?)$/i, "")
    .trim();
  const result = cleanTitle(withoutExt);
  const cleaned = result.value;
  if (cleaned !== node.value) {
    const onlyColon =
      withoutExt === node.value &&
      result.removed.length === 0 &&
      normalizeSubtitleColon(withoutExt) === cleaned;
    add(
      node,
      onlyColon ? "title-subtitle-colon" : "title-residue",
      onlyColon
        ? "Title subtitle colon does not match script convention (use fullwidth '：' with no spaces for CJK titles, ASCII ': ' for Latin titles)"
        : "Title contains storefront, marketing, format or file-name residue",
      cleaned ? { action: "replace", value: cleaned } : null,
    );
  }
}

function detectCbzCreditFinding(
  node: InventoryNode,
  parsed: Person[],
  locatedByKey: Map<string, Located>,
  add: AddFinding,
) {
  const comicName = locatedByKey.get(node.key)?.comicName ?? "Writer";
  const creditMeta = comicCreditElements[comicName];
  if (!parsed.length) {
    add(node, "credit-placeholder", "Credit is a placeholder, not a person", {
      action: "remove",
    });
    return;
  }
  if (parsed.some((c) => !comicRoleTarget[c.role])) {
    add(
      node,
      "credit-unsupported-role",
      "Credit includes translator or photographer role unsupported by ComicInfo 2.0; decide explicitly without flattening into Writer",
      null,
    );
    return;
  }
  const allAcceptedHere = parsed.every((c) =>
    creditMeta.acceptedRoles.includes(c.role),
  );
  if (!allAcceptedHere) {
    add(
      node,
      "credit-combined",
      "Credit combines roles belonging to separate ComicInfo 2.0 elements",
      { action: "split", contributors: parsed },
    );
    return;
  }
  const canonicalHere = [...new Set(parsed.map((c) => c.name))].join(", ");
  if (canonicalHere !== node.value)
    add(
      node,
      "credit-format",
      "Credit carries role markers, nationality prefixes, duplicates or non-canonical spacing",
      { action: "replace", value: canonicalHere },
    );
}

function detectEpubCreditFinding(
  node: InventoryNode,
  parsed: Person[],
  known: Role | undefined,
  normalizedRole: string | null,
  seenPeople: Set<string>,
  add: AddFinding,
) {
  const trimmed = node.value.trim();
  if (!parsed.length) {
    add(node, "credit-placeholder", "Credit is a placeholder, not a person", {
      action: "remove",
    });
    return;
  }
  const unchanged =
    parsed.length === 1 &&
    parsed[0].name === trimmed &&
    parsed[0].role === (known ?? "aut");
  if (!unchanged) {
    add(
      node,
      "credit-combined",
      "Credit combines several people, role markers or nationality prefixes",
      { action: "split", contributors: parsed },
    );
    return;
  }
  const key = `${trimmed}\u0000${normalizedRole ?? ""}`;
  if (seenPeople.has(key)) {
    add(node, "credit-duplicate", "Credit repeats an earlier person and role", {
      action: "remove",
    });
    return;
  }
  seenPeople.add(key);
  if (node.field === "creator" && known && known !== "aut") {
    add(
      node,
      "credit-element",
      `Secondary contributor role (${known}) belongs in dc:contributor, not dc:creator`,
      { action: "split", contributors: parsed },
    );
  }
}

function detectPublisherOrImprintFinding(node: InventoryNode, add: AddFinding) {
  const label = node.field === "imprint" ? "Imprint" : "Publisher";
  if (isPlaceholder(node.value) || isWatermark(node.value)) {
    add(
      node,
      `${node.field}-residue`,
      `${label} is a placeholder or a download-site watermark`,
      { action: "remove" },
    );
    return;
  }
  const cleaned = cleanText(
    node.value,
    node.field === "imprint"
      ? /^(?:レーベル|書系|丛书|叢書|imprint)\s*[:：]\s*/i
      : /^(?:出版社|publisher)\s*[:：]\s*/i,
  );
  if (cleaned !== node.value)
    add(
      node,
      `${node.field}-format`,
      `${label} has a label or irregular spacing`,
      { action: "replace", value: cleaned },
    );
}

function detectCbzDateFinding(
  node: InventoryNode,
  locatedByKey: Map<string, Located>,
  add: AddFinding,
) {
  const info = inspectComicDate(locatedByKey.get(node.key)?.nodes ?? []);
  if (info.state === "undefined")
    add(
      node,
      "date-undefined",
      "ComicInfo date uses default -1/0 values or Calibre's undefined-date placeholder",
      { action: "remove" },
    );
  else if (info.state === "unrecognized")
    add(
      node,
      "date-unrecognized",
      "ComicInfo Year/Month/Day is not a valid calendar date; replace it from a source",
      null,
    );
  else if (info.state === "format" && info.normalized)
    add(
      node,
      "date-format",
      "ComicInfo Year/Month/Day carries default -1/0 components or non-canonical integers",
      { action: "replace", value: info.normalized },
    );
}

function detectEpubDateFinding(node: InventoryNode, add: AddFinding) {
  const trimmed = node.value.trim();
  const date = normalizeDate(node.value);
  const time = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(
    trimmed,
  );
  if (/^0*101-01-01/.test(trimmed))
    add(
      node,
      "date-undefined",
      "Date is Calibre's undefined-date placeholder",
      {
        action: "remove",
      },
    );
  else if (!date)
    add(
      node,
      "date-unrecognized",
      "Date is not a recognizable publication date; replace it from a source",
      null,
    );
  else if (time?.slice(2).some((part) => part && Number(part) !== 0))
    add(
      node,
      "date-shifted",
      "Date carries a non-midnight time, usually a time-zone shifted day; replace it from a source",
      null,
    );
  else if (date !== node.value)
    add(node, "date-format", "Date has a non-standard or time-qualified form", {
      action: "replace",
      value: date,
    });
}

function detectLanguageFinding(node: InventoryNode, add: AddFinding) {
  const language = normalizeLanguage(node.value);
  if (!language)
    add(
      node,
      "language-undetermined",
      "Language is undetermined; set it from the book's actual text",
      null,
    );
  else if (language !== node.value)
    add(
      node,
      "language-format",
      "Language tag is not in canonical BCP 47 form",
      {
        action: "replace",
        value: language,
      },
    );
}

function detectIsbnFormatFinding(node: InventoryNode, add: AddFinding) {
  const trimmed = node.value.trim();
  const prefix = /^urn:isbn:/i.test(trimmed) ? "urn:isbn:" : "";
  const expected = prefix + node.isbn;
  if (trimmed === expected) return;
  add(
    node,
    "isbn-format",
    node.primary
      ? "Primary identifier ISBN is not normalized; the package identity is preserved"
      : "ISBN has separators or the ISBN-10 form",
    node.primary ? null : { action: "replace", value: expected },
  );
}

function detectIsbnFinding(
  node: InventoryNode,
  seenIsbn: Set<string>,
  add: AddFinding,
) {
  if (!node.isbn) return;
  if (node.isbn === "invalid") {
    add(
      node,
      "isbn-invalid",
      "Declared ISBN fails syntax or checksum validation; replace it only from a matched source",
      null,
    );
  } else if (seenIsbn.has(node.isbn) && !node.primary) {
    add(node, "isbn-duplicate", "ISBN repeats an earlier identifier", {
      action: "remove",
    });
  } else {
    detectIsbnFormatFinding(node, add);
  }
  seenIsbn.add(node.isbn);
}

function detectTitleSortFinding(
  node: InventoryNode,
  effectiveTitle: string,
  add: AddFinding,
) {
  if (!effectiveTitle || !isCanonicalTitleSort(node.value, effectiveTitle)) {
    add(
      node,
      "title-sort-stale",
      "calibre:title_sort does not match dc:title and overrides Calibre sorting",
      { action: "remove" },
    );
  }
}

function detectNodeFinding(
  file: MetadataFile,
  node: InventoryNode,
  effectiveTitle: string,
  locatedByKey: Map<string, Located>,
  seenPeople: Set<string>,
  seenIsbn: Set<string>,
  add: AddFinding,
) {
  switch (node.field) {
    case "title":
      detectTitleFinding(node, add);
      return;
    case "title_sort":
      detectTitleSortFinding(node, effectiveTitle, add);
      return;
    case "creator":
    case "contributor": {
      const normalizedRole = node.role?.trim().toLowerCase() ?? null;
      const known = roles.find((role) => role === normalizedRole);
      const parsed = parseContributors(node.value, known ?? "aut").contributors;
      if (file.format === "cbz")
        detectCbzCreditFinding(node, parsed, locatedByKey, add);
      else
        detectEpubCreditFinding(
          node,
          parsed,
          known,
          normalizedRole,
          seenPeople,
          add,
        );
      return;
    }
    case "publisher":
    case "imprint":
      detectPublisherOrImprintFinding(node, add);
      return;
    case "date":
      if (file.format === "cbz") detectCbzDateFinding(node, locatedByKey, add);
      else detectEpubDateFinding(node, add);
      return;
    case "description": {
      const cleaned = cleanDescription(node.value).value;
      if (cleaned !== node.value)
        add(
          node,
          "description-residue",
          "Description contains markup, interface text, section labels or watermarks",
          cleaned
            ? { action: "replace", value: cleaned }
            : { action: "remove" },
        );
      return;
    }
    case "language":
      detectLanguageFinding(node, add);
      return;
    case "identifier":
      detectIsbnFinding(node, seenIsbn, add);
      return;
  }
}

function detect(file: MetadataFile, nodes: ReturnType<typeof inventory>) {
  const findings: Omit<Finding, "key" | "decision" | "evidence">[] = [];
  const add: AddFinding = (target, rule, message, proposed) => {
    findings.push({
      target: target.key,
      rule,
      message,
      before: target.value,
      proposed,
    });
  };
  const seenPeople = new Set<string>();
  const seenIsbn = new Set<string>();
  const locatedByKey = new Map(locate(file).map((item) => [item.key, item]));
  const rawTitle = nodes.find((node) => node.field === "title")?.value ?? "";
  const cleanedTitle = rawTitle
    ? cleanTitle(
        rawTitle
          .replace(/\.(?:epub|cbz|zip|txt|mobi|azw3?|pdf|docx?)$/i, "")
          .trim(),
      ).value || rawTitle.trim()
    : "";
  for (const node of nodes)
    detectNodeFinding(
      file,
      node,
      cleanedTitle,
      locatedByKey,
      seenPeople,
      seenIsbn,
      add,
    );
  return findings.map((item, index) => ({
    key: `finding/${index}`,
    ...item,
    decision: null,
    evidence: null,
  }));
}

export function auditBibliography(
  bytes: Buffer,
  options: { modified?: string; format?: MetadataFormat } = {},
): BibliographyPlan {
  const format = options.format ?? "epub";
  const file = openMetadata(bytes, format, { preserveContent: true });
  const nodes = inventory(file);
  return {
    schemaVersion: 1,
    operation: "bibliography",
    format,
    ...(format === "epub" ? { version: file.version as "2.0" | "3.0" } : {}),
    sourceSha256: sha256(bytes),
    metadataSha256: sha256(file.entries.get(file.location)!.bytes),
    modified:
      options.modified ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    inventory: nodes,
    findings: detect(file, nodes),
    assignments: [],
    reviewed: false,
  };
}

export async function auditFileBibliography(
  file: string,
  options: { output?: string } = {},
) {
  const format = metadataFormat(file);
  const plan = auditBibliography(await readSourceFile(file), { format });
  if (options.output)
    await fs.writeFile(options.output, stable(plan), { flag: "wx" });
  return plan;
}
