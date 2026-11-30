import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireValue } from "./tag-vocabulary.ts";

export interface WorkKindRule {
  required?: string;
  forbidden: string[];
  requiresPrefix?: string;
}

export interface NamingRules {
  scope: Record<string, string>;
  kinds: string[];
  bases: string[];
}

export interface IsbnDispositionRule {
  requiresIsbn: boolean;
  requiresAttemptedSources: boolean;
}

export interface EditionClassRule {
  requiresIdentification: boolean;
}

export interface AuthorNamingRule {
  target: string;
  exception: string;
}

export interface ChineseMetadataScriptRule {
  target: string;
  converter: string;
}

export interface BibliographyRules {
  isbnDispositions: Record<string, IsbnDispositionRule>;
  editionClasses: Record<string, EditionClassRule>;
  authorNaming: Record<string, AuthorNamingRule>;
  chineseMetadataScript: Record<string, ChineseMetadataScriptRule>;
}

export interface DeliveryStatusRule {
  filesWritten: boolean;
}

export interface ProtectedSidecarRule {
  filename: string;
  inspection: string;
}

export interface DeliveryRules {
  statuses: Record<string, DeliveryStatusRule>;
  protectedSidecars: ProtectedSidecarRule[];
  originalDispositions: Record<string, string>;
}

export interface ParallelRoleRule {
  writeScope: string;
  selfApproval: boolean;
}

export interface ParallelWorkflowRules {
  roles: Record<string, ParallelRoleRule>;
}

export interface PdfFrontmatterRule {
  order: number;
  role: string;
  path: string;
  spinePosition: string;
  tocInclusion: string;
}

export interface ImageOperationRule {
  allowed: boolean;
}

export interface PdfRules {
  frontmatter: PdfFrontmatterRule[];
  imageOperations: Record<string, ImageOperationRule>;
}

export interface BilingualTranslationRules {
  rules: Record<string, string>;
}

export interface ImageLayoutRule {
  scope: string;
}

export interface ImageLayoutRules {
  hazards: Record<string, ImageLayoutRule>;
}

const defaultReferencesDir = fileURLToPath(
  new URL("../references", import.meta.url),
);

function checkRule(condition: unknown, message: string): asserts condition {
  requireValue(condition, "RULE_TABLE_INVALID", message);
}

function stripHeadingAnchor(headingText: string): string {
  const trimmed = headingText.trim();
  if (trimmed.length < 4 || !trimmed.endsWith("}")) return trimmed;
  const prevClose = trimmed.lastIndexOf("}", trimmed.length - 2);
  const open = trimmed.indexOf("{#", prevClose + 1);
  if (open === -1 || open + 2 >= trimmed.length - 1) return trimmed;
  return trimmed.slice(0, open).trim();
}

function parseMarkdownSectionTables(
  markdown: string,
  heading: string,
): Record<string, string>[] {
  const lines = markdown.split(/\r?\n/u);
  const rows: Record<string, string>[] = [];
  let inSection = false;
  let header: string[] | null = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^#{2,3}\s+/u.test(line)) {
      const title = stripHeadingAnchor(line.replace(/^#{2,3}\s+/u, ""));
      inSection = title === heading;
      header = null;
      continue;
    }
    if (!inSection || !line.startsWith("|")) continue;
    const cells = line
      .replace(/^\|/u, "")
      .replace(/\|$/u, "")
      .split("|")
      .map((cell) => cell.trim());
    if (!header) {
      header = cells;
      continue;
    }
    if (cells.every((cell) => /^:?-+:?$/u.test(cell))) continue;
    checkRule(
      cells.length === header.length,
      `Malformed table row under "${heading}": ${line}`,
    );
    const currentHeader = header;
    rows.push(
      Object.fromEntries(
        currentHeader.map((col, index) => [col, cells[index] ?? ""]),
      ),
    );
  }
  checkRule(rows.length > 0, `Missing or empty rule table under "${heading}"`);
  return rows;
}

function singleCode(cell: string | undefined, label: string): string {
  checkRule(typeof cell === "string", `Missing table cell in ${label}`);
  const match = /^`([^`]+)`$/u.exec(cell);
  checkRule(match !== null, `Expected backtick code in ${label}, got: ${cell}`);
  return match[1]!;
}

function codeList(cell: string | undefined, label: string): string[] {
  checkRule(typeof cell === "string", `Missing table cell in ${label}`);
  if (cell === "-" || cell === "`-`") return [];
  const items = cell.split(",").map((part) => part.trim());
  return items.map((part) => singleCode(part, label));
}

export async function readWorkTypeTagRules(
  referencesDir: string = defaultReferencesDir,
): Promise<Record<string, WorkKindRule>> {
  const content = await fs.readFile(
    path.join(referencesDir, "tags.md"),
    "utf8",
  );
  const rows = parseMarkdownSectionTables(content, "Work-type tag rules");
  const rules: Record<string, WorkKindRule> = {};
  for (const row of rows) {
    const kind = singleCode(row["Work kind"], "Work kind");
    checkRule(!Object.hasOwn(rules, kind), `Duplicate work kind row: ${kind}`);
    const requiredCell = row["Required tag"];
    const required =
      requiredCell === "-" || requiredCell === "`-`"
        ? undefined
        : singleCode(requiredCell, "Required tag");
    const forbidden = codeList(row["Forbidden tags"], "Forbidden tags");
    const prefixCell = row["Required prefix"];
    const requiresPrefix =
      prefixCell === "-" || prefixCell === "`-`"
        ? undefined
        : singleCode(prefixCell, "Required prefix");
    rules[kind] = {
      ...(required ? { required } : {}),
      forbidden,
      ...(requiresPrefix ? { requiresPrefix } : {}),
    };
  }
  for (const expected of ["light-novel", "manga", "art-book"]) {
    checkRule(
      Object.hasOwn(rules, expected),
      `tags.md must declare work kind "${expected}"`,
    );
  }
  return rules;
}

export async function readNamingRules(
  referencesDir: string = defaultReferencesDir,
): Promise<NamingRules> {
  const content = await fs.readFile(
    path.join(referencesDir, "naming.md"),
    "utf8",
  );
  const scopeRows = parseMarkdownSectionTables(content, "Naming scope");
  const scope: Record<string, string> = {};
  for (const row of scopeRows) {
    const key = singleCode(row["Scope"], "Scope");
    checkRule(
      !Object.hasOwn(scope, key),
      `Duplicate naming scope declaration: ${key}`,
    );
    scope[key] = singleCode(row["Policy"], "Policy");
  }
  checkRule(
    scope["book-types"] === "all-series",
    'naming.md must declare scope "book-types" as "all-series"',
  );
  checkRule(
    scope["standalone-books"] === "keep-edition-title",
    'naming.md must declare scope "standalone-books" as "keep-edition-title"',
  );

  const kindRows = parseMarkdownSectionTables(content, "Supported work kinds");
  const kinds = kindRows.map((row) =>
    singleCode(row["Work kind"], "Work kind"),
  );
  checkRule(
    new Set(kinds).size === kinds.length,
    "Duplicate naming work kind declaration",
  );
  for (const expected of [
    "main",
    "side-story",
    "short-story-collection",
    "extra",
  ]) {
    checkRule(
      kinds.includes(expected),
      `naming.md must declare work kind "${expected}"`,
    );
  }

  const basisRows = parseMarkdownSectionTables(
    content,
    "Choose numbers in this order",
  );
  const bases = basisRows.map((row) => singleCode(row["Basis"], "Basis"));
  checkRule(
    new Set(bases).size === bases.length,
    "Duplicate numbering basis declaration",
  );
  for (const expected of [
    "official-unified",
    "official-subseries",
    "local-insertion",
  ]) {
    checkRule(
      bases.includes(expected),
      `naming.md must declare numbering basis "${expected}"`,
    );
  }
  return { scope, kinds, bases };
}

export async function readBibliographyRules(
  referencesDir: string = defaultReferencesDir,
): Promise<BibliographyRules> {
  const content = await fs.readFile(
    path.join(referencesDir, "bibliography.md"),
    "utf8",
  );
  const isbnRows = parseMarkdownSectionTables(
    content,
    "Complete ISBNs where supported",
  );
  const isbnDispositions: Record<string, IsbnDispositionRule> = {};
  for (const row of isbnRows) {
    const code = singleCode(row["Disposition"], "Disposition");
    checkRule(
      !Object.hasOwn(isbnDispositions, code),
      `Duplicate ISBN disposition: ${code}`,
    );
    isbnDispositions[code] = {
      requiresIsbn: singleCode(row["Requires ISBN"], "Requires ISBN") === "yes",
      requiresAttemptedSources:
        singleCode(
          row["Requires attemptedSources"],
          "Requires attemptedSources",
        ) === "yes",
    };
  }
  for (const expected of [
    "retained",
    "added",
    "corrected",
    "skipped-format",
    "unresolved",
    "out-of-scope",
  ]) {
    checkRule(
      Object.hasOwn(isbnDispositions, expected),
      `bibliography.md must declare ISBN disposition "${expected}"`,
    );
  }

  const editionRows = parseMarkdownSectionTables(
    content,
    "Self-made and non-retail editions",
  );
  const editionClasses: Record<string, EditionClassRule> = {};
  for (const row of editionRows) {
    const code = singleCode(row["Edition class"], "Edition class");
    checkRule(
      !Object.hasOwn(editionClasses, code),
      `Duplicate edition class: ${code}`,
    );
    editionClasses[code] = {
      requiresIdentification:
        singleCode(
          row["Identification evidence"],
          "Identification evidence",
        ) === "required",
    };
  }
  for (const expected of [
    "retail",
    "self-made",
    "compilation",
    "doujin",
    "scan-derived",
  ]) {
    checkRule(
      Object.hasOwn(editionClasses, expected),
      `bibliography.md must declare edition class "${expected}"`,
    );
  }

  const authorRows = parseMarkdownSectionTables(
    content,
    "Author name conventions",
  );
  const authorNaming: Record<string, AuthorNamingRule> = {};
  for (const row of authorRows) {
    const origin = singleCode(row["Author origin"], "Author origin");
    checkRule(
      !Object.hasOwn(authorNaming, origin),
      `Duplicate author origin rule: ${origin}`,
    );
    authorNaming[origin] = {
      target: singleCode(
        row["Target script / language"],
        "Target script / language",
      ),
      exception: singleCode(row["Exception"], "Exception"),
    };
  }
  const expectedAuthorRules: Record<string, AuthorNamingRule> = {
    "chinese-sphere": { target: "zh-cn", exception: "foreign-pen-name" },
    japanese: { target: "ja", exception: "none" },
    other: { target: "en", exception: "none" },
  };
  for (const [origin, expected] of Object.entries(expectedAuthorRules)) {
    const actual = authorNaming[origin];
    checkRule(
      actual?.target === expected.target &&
        actual?.exception === expected.exception,
      `bibliography.md must declare author origin "${origin}" as target "${expected.target}" with exception "${expected.exception}"`,
    );
  }

  const zhCnRows = parseMarkdownSectionTables(
    content,
    "Chinese metadata normalization",
  );
  const chineseMetadataScript: Record<string, ChineseMetadataScriptRule> = {};
  for (const row of zhCnRows) {
    const scope = singleCode(row["Field scope"], "Field scope");
    checkRule(
      !Object.hasOwn(chineseMetadataScript, scope),
      `Duplicate Chinese metadata scope: ${scope}`,
    );
    chineseMetadataScript[scope] = {
      target: singleCode(
        row["Target script / language"],
        "Target script / language",
      ),
      converter: singleCode(row["Converter"], "Converter"),
    };
  }
  for (const scope of ["title", "description", "chinese-sphere-author"]) {
    const actual = chineseMetadataScript[scope];
    checkRule(
      actual?.target === "zh-cn" && actual?.converter === "zhconvert:china",
      `bibliography.md must declare Chinese metadata scope "${scope}" as "zh-cn" via "zhconvert:china"`,
    );
  }

  return {
    isbnDispositions,
    editionClasses,
    authorNaming,
    chineseMetadataScript,
  };
}

export async function readDeliveryRules(
  referencesDir: string = defaultReferencesDir,
): Promise<DeliveryRules> {
  const content = await fs.readFile(
    path.join(referencesDir, "quality.md"),
    "utf8",
  );
  const statusRows = parseMarkdownSectionTables(
    content,
    "Maintenance delivery statuses",
  );
  const statuses: Record<string, DeliveryStatusRule> = {};
  for (const row of statusRows) {
    const code = singleCode(row["Status"], "Status");
    checkRule(
      !Object.hasOwn(statuses, code),
      `Duplicate maintenance status: ${code}`,
    );
    statuses[code] = {
      filesWritten: singleCode(row["Files written"], "Files written") === "yes",
    };
  }
  for (const expected of [
    "plan-only",
    "staged-only",
    "partial",
    "completed",
    "blocked",
  ]) {
    checkRule(
      Object.hasOwn(statuses, expected),
      `quality.md must declare maintenance status "${expected}"`,
    );
  }

  const sidecarRows = parseMarkdownSectionTables(
    content,
    "Protected Calibre sidecars",
  );
  const protectedSidecars: ProtectedSidecarRule[] = sidecarRows.map((row) => ({
    filename: singleCode(row["File"], "File"),
    inspection: singleCode(row["Inspection"], "Inspection"),
  }));
  for (const expected of ["metadata.db", "metadata.opf", "cover.jpg"]) {
    checkRule(
      protectedSidecars.some((item) => item.filename === expected),
      `quality.md must declare protected Calibre file "${expected}"`,
    );
  }

  const cleanupRows = parseMarkdownSectionTables(
    content,
    "Original cleanup policy",
  );
  const originalDispositions: Record<string, string> = {};
  for (const row of cleanupRows) {
    const disposition = singleCode(row["Disposition"], "Disposition");
    checkRule(
      !Object.hasOwn(originalDispositions, disposition),
      `Duplicate original cleanup disposition: ${disposition}`,
    );
    originalDispositions[disposition] = singleCode(
      row["Default scope"],
      "Default scope",
    );
  }
  const expectedDispositions: Record<string, string> = {
    "deleted-after-verification": "replacement-workflows",
    "preserved-by-user": "explicit-override",
    "retained-manuscript-or-readonly": "non-replacement",
  };
  for (const [key, expectedScope] of Object.entries(expectedDispositions)) {
    checkRule(
      originalDispositions[key] === expectedScope,
      `quality.md must declare original cleanup disposition "${key}" as "${expectedScope}"`,
    );
  }
  return { statuses, protectedSidecars, originalDispositions };
}

export async function readParallelWorkflowRules(
  referencesDir: string = defaultReferencesDir,
): Promise<ParallelWorkflowRules> {
  const content = await fs.readFile(
    path.join(referencesDir, "parallel-workflow.md"),
    "utf8",
  );
  const roleRows = parseMarkdownSectionTables(
    content,
    "Subagent role contracts",
  );
  const roles: Record<string, ParallelRoleRule> = {};
  for (const row of roleRows) {
    const role = singleCode(row["Role"], "Role");
    checkRule(!Object.hasOwn(roles, role), `Duplicate subagent role: ${role}`);
    const approvalCode = singleCode(row["Self-approval"], "Self-approval");
    checkRule(
      approvalCode === "allowed" || approvalCode === "forbidden",
      `Self-approval must be allowed or forbidden for ${role}`,
    );
    roles[role] = {
      writeScope: singleCode(row["Write scope"], "Write scope"),
      selfApproval: approvalCode === "allowed",
    };
  }
  for (const expected of ["coordinator", "worker", "verifier"]) {
    checkRule(
      Object.hasOwn(roles, expected),
      `parallel-workflow.md must declare subagent role "${expected}"`,
    );
  }
  checkRule(
    roles.verifier?.writeScope === "read-only-reports" &&
      roles.worker?.selfApproval === false &&
      roles.coordinator?.selfApproval === false,
    "parallel-workflow.md must keep verifier read-only and forbid worker/coordinator self-approval",
  );
  return { roles };
}

export async function readPdfRules(
  referencesDir: string = defaultReferencesDir,
): Promise<PdfRules> {
  const content = await fs.readFile(path.join(referencesDir, "pdf.md"), "utf8");
  const frontmatterRows = parseMarkdownSectionTables(
    content,
    "Canonical PDF frontmatter order",
  );
  const frontmatter: PdfFrontmatterRule[] = frontmatterRows.map((row) => {
    const order = Number(singleCode(row["Order"], "Order"));
    checkRule(
      Number.isInteger(order) && order >= 1,
      `Invalid frontmatter order: ${row["Order"]}`,
    );
    return {
      order,
      role: singleCode(row["Role"], "Role"),
      path: singleCode(row["Path"], "Path"),
      spinePosition: singleCode(row["Spine position"], "Spine position"),
      tocInclusion: singleCode(row["TOC inclusion"], "TOC inclusion"),
    };
  });
  const expectedRoles = ["cover", "titlepage", "colophon", "toc"];
  checkRule(
    frontmatter.length === expectedRoles.length &&
      expectedRoles.every((role, index) => frontmatter[index]?.role === role),
    "pdf.md must declare canonical frontmatter roles in order: cover, titlepage, colophon, toc",
  );
  checkRule(
    frontmatter.find((item) => item.role === "colophon")?.tocInclusion ===
      "forbidden",
    'pdf.md must keep colophon TOC inclusion set to "forbidden"',
  );

  const imageRows = parseMarkdownSectionTables(
    content,
    "Image restoration policy",
  );
  const imageOperations: Record<string, ImageOperationRule> = {};
  for (const row of imageRows) {
    const op = singleCode(row["Operation"], "Operation");
    checkRule(
      !Object.hasOwn(imageOperations, op),
      `Duplicate image restoration operation: ${op}`,
    );
    const allowedCode = singleCode(row["Allowed"], "Allowed");
    checkRule(
      allowedCode === "yes" || allowedCode === "no",
      `Allowed must be yes or no for ${op}`,
    );
    imageOperations[op] = { allowed: allowedCode === "yes" };
  }
  for (const allowedOp of [
    "deskew",
    "dewarp",
    "denoise",
    "deblur",
    "super-resolution",
    "background-clean",
  ]) {
    checkRule(
      imageOperations[allowedOp]?.allowed === true,
      `pdf.md must allow non-destructive image operation "${allowedOp}"`,
    );
  }
  for (const forbiddenOp of [
    "generative-redraw",
    "content-alteration",
    "style-transfer",
    "text-hallucination",
  ]) {
    checkRule(
      imageOperations[forbiddenOp]?.allowed === false,
      `pdf.md must forbid generative image operation "${forbiddenOp}"`,
    );
  }
  return { frontmatter, imageOperations };
}

export async function readBilingualTranslationRules(
  referencesDir: string = defaultReferencesDir,
): Promise<BilingualTranslationRules> {
  const content = await fs.readFile(
    path.join(referencesDir, "bilingual-translation.md"),
    "utf8",
  );
  const rows = parseMarkdownSectionTables(
    content,
    "Bilingual translation workflow rules",
  );
  const rules: Record<string, string> = {};
  for (const row of rows) {
    const key = singleCode(row["Rule"], "Rule");
    checkRule(
      !Object.hasOwn(rules, key),
      `Duplicate bilingual translation rule: ${key}`,
    );
    rules[key] = singleCode(row["Setting"], "Setting");
  }
  const requiredSettings: Record<string, string> = {
    "external-api-key": "forbidden",
    "default-mode": "bilingual",
    "plan-classification": "coordinator-reviewed",
    "shard-execution": "worker-subagent",
    "independent-verification": "verifier-required",
    "bilingual-css": "lint-compliant",
  };
  for (const [key, expected] of Object.entries(requiredSettings)) {
    checkRule(
      rules[key] === expected,
      `bilingual-translation.md must keep "${key}" set to "${expected}"`,
    );
  }
  return { rules };
}

export async function readImageLayoutRules(
  referencesDir: string = defaultReferencesDir,
): Promise<ImageLayoutRules> {
  const content = await fs.readFile(
    path.join(referencesDir, "inspection.md"),
    "utf8",
  );
  const rows = parseMarkdownSectionTables(
    content,
    "Paginated image-layout checks",
  );
  const hazards: Record<string, ImageLayoutRule> = {};
  for (const row of rows) {
    const code = singleCode(row["Code"], "Code");
    checkRule(
      !Object.hasOwn(hazards, code),
      `Duplicate image-layout check code: ${code}`,
    );
    hazards[code] = { scope: singleCode(row["Scope"], "Scope") };
  }
  const requiredScopes: Record<string, string> = {
    IMAGE_CONTAINER_FLEX_GRID: "static-css",
    IMAGE_CONTAINER_VIEWPORT_HEIGHT: "static-css",
    IMAGE_ROTATION_TRANSFORM: "static-css",
    IMAGE_PLATFORM_SCRIPT: "static-script",
    QA_IMAGE_OVERLAP: "browser-paginated",
    QA_IMAGE_CLIP: "browser-paginated",
  };
  for (const [code, expectedScope] of Object.entries(requiredScopes)) {
    checkRule(
      hazards[code]?.scope === expectedScope,
      `inspection.md must declare image-layout code "${code}" with scope "${expectedScope}"`,
    );
  }
  return { hazards };
}
